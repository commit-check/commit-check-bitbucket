const JiraChecker = require('./jira')
const report = require('./report')
const cli = require('./cli')

/**
 * Bitbucket Cloud merge checks: the verdict Bitbucket shows, as
 * `{ success, message }`.
 *
 * Bitbucket gives a merge check 25 seconds and no checkout, so the commits
 * come from the REST API and the commit-check CLI runs in Pyodide with git
 * answered from them (see cli.js). The report text and the checks the CLI
 * does not make (Jira, the rebase target) are in report.js and jira.js, and
 * read the same as the GitHub App's.
 *
 * Two triggers:
 * - `on-code-pushed` (and `on-reviewer-status-changed`): every commit of the
 *   pull request, the branch name on the head, and the description's AI
 *   rules when the config asks for them. The verdict is the head's, with the
 *   earlier commits' failures folded in, as on GitHub.
 * - `on-merge`: the message a squash merge is about to land, which Bitbucket
 *   hands over in the event. Other strategies land the commits already
 *   checked before the merge, so there is nothing new to check.
 *
 * The rules come from the config file on the destination branch, not the
 * pull request's own: a merge check gates what reaches that branch, and a
 * pull request must not be able to loosen the rules it is checked against.
 */

const SQUASH_STRATEGIES = new Set(['squash', 'squash_fast_forward'])
// Where the CLI looks for its config, in its order.
const CONFIG_PATHS = ['cchk.toml', 'commit-check.toml', '.github/cchk.toml', '.github/commit-check.toml']
// One page of Bitbucket's commit listing. A pull request with more has its
// newest ones checked, and the verdict says so.
const DEFAULT_MAX_COMMITS = 100
const JSON_ARGS = ['--format', 'json', '--no-banner']
// Where an empty squash message is written for the CLI: with nothing piped
// it would check the head commit's message instead.
const MESSAGE_FILE = '.commit-check-message'
// Empty to the CLI is empty to Python's str.strip(), which also drops these
// five characters that trim() keeps.
const PYTHON_ONLY_SPACE = new Set(['\x1c', '\x1d', '\x1e', '\x1f', '\x85'])
const isBlank = (text) => [...text].every((ch) => ch.trim() === '' || PYTHON_ONLY_SPACE.has(ch))
const DESCRIPTION_SCOPE = 'PR description'

class ConfigFileError extends Error {
  constructor (message, path) {
    super(message)
    this.name = 'ConfigFileError'
    this.path = path
  }
}

/**
 * Verdict for an event.
 * @param {object} params - { event, client, maxCommits, logger }: the merge
 *   check's event ({ workspace, repository, pullrequest, trigger,
 *   mergeProperties }) and a BitbucketClient
 * @returns {Promise<object>} - { success, message }
 */
async function runMergeCheck ({ event, client, maxCommits = DEFAULT_MAX_COMMITS, logger = console }) {
  const workspace = event.workspace && event.workspace.uuid
  const repository = event.repository && event.repository.uuid
  const id = event.pullrequest && event.pullrequest.id
  const onMerge = event.trigger && event.trigger.type === 'on-merge'
  const strategy = event.mergeProperties && event.mergeProperties.mergeStrategy

  if (onMerge && !SQUASH_STRATEGIES.has(strategy)) {
    return {
      success: true,
      message: `Nothing new to check: a ${strategy ? strategy.replace(/_/g, ' ') : 'non-squash'} merge lands the commits the pull request check already checked.`
    }
  }

  const pr = await client.pullRequest(workspace, repository, id)
  const [config, listed] = await Promise.all([
    client.configFile(workspace, repository, pr.destinationHash || pr.destinationBranch, CONFIG_PATHS),
    client.pullRequestCommits(workspace, repository, id, { max: maxCommits })
  ])
  const commits = listed.commits
  if (commits.length === 0) return { success: true, message: 'Nothing to check: the pull request has no commits.' }

  let parsed = {}
  if (config) {
    const read = await cli.parseConfig(config.text)
    if (read.error) return configError(config.path, read.error)
    parsed = read.config
    const refused = jiraPatternError(parsed.jira)
    if (refused) return configError(config.path, refused)
  }
  const configured = config !== null
  const head = commits[commits.length - 1]
  const files = config ? [config] : []
  // What the CLI says of the config file along with its report: a setting
  // it does not know, a value it cannot use. Every run reads the same file
  // and says the same, so each is kept once.
  const notices = new Map()
  const check = async (argv, extra = {}) => {
    const result = await run({
      argv: [...argv, ...JSON_ARGS],
      files,
      commits,
      head: head.sha,
      branch: pr.sourceBranch || `pull-request-${id}`,
      ...extra
    }, { config, logger })
    for (const notice of result.notices || []) notices.set(notice.message, notice)
    return result
  }

  try {
    if (onMerge) {
      // Bitbucket cuts the message at 1000 characters; the subject and the
      // trailers that matter are well inside that.
      const message = String(event.mergeProperties.commitMessage || '').replace(/\r\n/g, '\n')
      // Piped, the message is checked as typed. From a message file the CLI
      // drops the lines that start with `#`, which git does for a message
      // written in its editor: nothing does that to a squash message, so
      // "#42 fix it" would pass as an empty one.
      const given = isBlank(message)
        ? { argv: [MESSAGE_FILE], extra: { files: [...files, { path: MESSAGE_FILE, text: message }] } }
        : { argv: [], extra: { stdin: message } }
      let checks = (await check([...given.argv, '-m', '-n', '-e', '-b'], given.extra)).checks
      checks = await withAppChecks({ checks, parsed, message, client, workspace, repository, pr, headSha: head.sha, logger })
      return verdict(report.buildPlainReport(checks, { configured, squash: { note: '' }, parentLeftOut: report.inherits(parsed), notices: [...notices.values()] }))
    }

    if (report.pullRequestMode(parsed) === 'squash') {
      return {
        success: true,
        message: 'Checked at merge: this repository checks the squash message (check = "squash"), so enable the Commit Check merge-message check.'
      }
    }

    const results = new Map()
    for (const commit of commits) {
      const isHead = commit === head
      let checks = (await check(['--rev', commit.sha, '-m', '-n', '-e', ...(isHead ? ['-b'] : [])])).checks
      if (isHead) {
        checks = await withAppChecks({ checks, parsed, message: commit.message, merge: isMerge(commit), client, workspace, repository, pr, headSha: commit.sha, logger })
      } else if (parsed.jira && parsed.jira.required) {
        checks.push(jiraCheck(commit.message, parsed.jira, isMerge(commit)))
      }
      results.set(commit.sha, checks)
    }

    let headChecks = results.get(head.sha)
    if (report.checksDescription(parsed)) {
      const body = pr.description.replace(/\r\n/g, '\n').trim()
      const described = await check(['--ai-attribution-only'], { stdin: body })
      headChecks = [...headChecks, ...described.checks.map((check) => ({ ...check, scope: DESCRIPTION_SCOPE }))]
    }

    const earlier = commits.filter((c) => c !== head).map((c, i) => ({
      sha: c.sha,
      position: i + 1,
      total: commits.length,
      subject: String(c.message || '').split('\n')[0].trim(),
      checks: results.get(c.sha),
      error: false
    }))
    return verdict(report.buildPlainReport(headChecks, {
      configured,
      earlier,
      headSha: head.sha,
      headSubject: head.message,
      newestOnly: listed.more ? maxCommits : 0,
      parentLeftOut: report.inherits(parsed),
      notices: [...notices.values()]
    }))
  } catch (error) {
    if (error instanceof ConfigFileError) return configError(error.path, error.message)
    throw error
  }
}

/**
 * One CLI run, as its parsed JSON report: the `checks`, and the `notices`
 * for the settings that are not in force. A CLI that refuses to start
 * (`Error: ...`, exit 2) is refusing the config file, which is the
 * repository's to fix and not an outage.
 */
async function run (request, { config, logger }) {
  const res = await cli.runCli(request)
  if (res.unsupported.length > 0) {
    logger.warn(`commit-check asked git what this app cannot answer: ${res.unsupported.join('; ')}`)
  }
  let printed
  try {
    const data = JSON.parse(res.stdout)
    // A CLI that says in the JSON as well why it checked nothing.
    if (!data || data.status !== 'error') return data
    printed = `Error: ${data.error}`
  } catch (err) {
    printed = [res.stderr, res.stdout].map((s) => s.trim()).find(Boolean) || ''
  }
  if (printed.startsWith('Error:')) throw new ConfigFileError(printed.slice(0, 500), config && config.path)
  throw new Error(`commit-check produced no parsable JSON (exit ${res.code}): ${printed.slice(0, 500)}`)
}

// A merge commit is one with more than one parent, whatever its message
// says, which is how the CLI tells one too.
const isMerge = (commit) => commit.parents.length > 1

/**
 * The Jira reference of one message, as a check entry. A merge commit is
 * skipped: git or Bitbucket wrote it to bring another branch in ("Merged
 * main into feature/x"), so it has no ticket of its own and nobody can add
 * one without rewriting the merge. The CLI's subject rules leave those
 * commits alone for the same reason. A squash message is no merge commit:
 * it is typed by whoever merges, and is always asked.
 */
function jiraCheck (message, jira, merge) {
  return report.jiraToCheck(merge ? { valid: true, skipped: 'merge commit' } : JiraChecker.check(message, jira))
}

/**
 * The checks the CLI cannot make here, added to the head's (or the squash
 * message's) entries: the Jira reference, the rebase rule decided from
 * Bitbucket's own history, and a skip for `require_verified`, which
 * Bitbucket gives apps no verdict for.
 */
async function withAppChecks ({ checks, parsed, message, merge = false, client, workspace, repository, pr, headSha, logger }) {
  let out = checks
  if (parsed.jira && parsed.jira.required) out = [...out, jiraCheck(message, parsed.jira, merge)]
  const target = report.rebaseTarget(parsed)
  if (target) {
    try {
      const behind = await client.behindBy(workspace, repository, target, headSha)
      if (behind !== null) {
        const entry = report.mergeBaseCheck({ target, branch: pr.sourceBranch, behindBy: behind })
        out = report.applyMergeBase(out, entry, { warned: report.isWarned(parsed, ['CC202', 'merge_base']) })
      }
    } catch (error) {
      logger.warn(`Could not compare ${headSha} with ${target}: ${error.message}`)
    }
  }
  if (parsed.commit && parsed.commit.require_verified === true) {
    out = [...out, {
      rule_id: 'VERIFIED',
      check: 'verified_commit',
      status: 'skip',
      value: '',
      error: 'Bitbucket does not tell apps whether a commit is verified',
      suggest: '',
      docs_url: ''
    }]
  }
  return out
}

/**
 * Why `[jira] pattern` cannot be used, or null when it can. The pattern is
 * the app's to read, so a value that is not a regular expression is the
 * config file's to fix, like a setting the CLI refuses: left to throw where
 * it is used, it would read as the check failing to run.
 */
function jiraPatternError (jira) {
  if (!jira || !jira.required || !jira.pattern) return null
  try {
    new RegExp(jira.pattern) // eslint-disable-line no-new
    return null
  } catch (error) {
    return `[jira] pattern is not a valid regular expression: ${error.message.replace(/^Invalid regular expression: /, '')}`
  }
}

function verdict ({ conclusion, message }) {
  return { success: conclusion !== 'failure', message }
}

function configError (file, reason) {
  const first = String(reason).trim().split('\n')[0].replace(/:$/, '')
  return {
    success: false,
    message: `Config file could not be parsed: ${file || 'the config file'}: ${first}`.slice(0, 1000)
  }
}

module.exports = { runMergeCheck, CONFIG_PATHS, SQUASH_STRATEGIES, DEFAULT_MAX_COMMITS }
