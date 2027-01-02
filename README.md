<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/commit-check/.github/main/branding/banner-dark.png">
  <img src="https://raw.githubusercontent.com/commit-check/.github/main/branding/banner-light.png" alt="Commit Check">
</picture>

**Commit policy as code on Bitbucket Cloud pull requests, run entirely on Atlassian.**

[![CI](https://img.shields.io/github/actions/workflow/status/commit-check/commit-check-bitbucket/ci.yml?branch=main&labelColor=0b1620&label=CI)](https://github.com/commit-check/commit-check-bitbucket/actions/workflows/ci.yml)

[Docs](https://commit-check.com/guides/other-ci/#bitbucket-merge-check) ·
[Rules](https://commit-check.com/rules/) ·
[CLI](https://github.com/commit-check/commit-check) ·
[GitHub Action](https://github.com/commit-check/commit-check-action) ·
[GitHub App](https://github.com/apps/commit-check)

</div>

A [Forge](https://developer.atlassian.com/platform/forge/) app that adds two
[custom merge checks](https://support.atlassian.com/bitbucket-cloud/docs/set-up-and-use-custom-merge-checks/)
to Bitbucket Cloud pull requests. It runs entirely on Atlassian: the
commit-check CLI runs inside the Forge function in
[Pyodide](https://pyodide.org/) (Python compiled to WebAssembly), and the pull
request is read through Forge. Nothing is sent anywhere else, and there is no
server of ours to keep running. It is the same CLI release as the GitHub App,
the Action and the pre-commit hook, so the rules and the config file are the
same everywhere.

| Check | Runs | Checks |
|---|---|---|
| **Commit Check** | on every push to the pull request | every commit's message and author, the branch name on the head, and the description's AI rules when `[pull_request] body_ai_attribution = true` |
| **Commit Check merge message** | when someone presses Merge | the message a squash merge is about to land (other strategies land the commits already checked) |

The rules come from `cchk.toml` (or `commit-check.toml`, `.github/cchk.toml`,
`.github/commit-check.toml`) on the **destination** branch, so a pull request
cannot loosen the rules it is checked against. Without a config file the
defaults apply and nothing is blocked. `[jira]` and `require_rebase_target`
work as on GitHub, except that a merge commit is not asked for a Jira ticket;
`require_verified` shows as skipped, since Bitbucket does not tell apps
whether a commit is verified. `[pull_request] check = "squash"`
leaves the pull request check passing and checks the squash message at merge.
`inherit_from` cannot fetch a parent config here, since the app makes no
outside requests; the check says so and runs on the file's own settings.
A setting the CLI does not know (a misspelt one, say) or a value it cannot
use is not in force: the verdict names it, on a pass too.
The description's issue and length rules (CC502, CC503) and the pull request
size caps (CC504, CC505) are not checked here; the
[pipe](https://commit-check.com/guides/other-ci/#bitbucket-pipelines) checks them.

**Blocking a merge needs Bitbucket Premium.** On other plans a failed check is
shown on the pull request but does not stop the merge (Atlassian's rule for
every custom merge check).

## Install

1. [Install Commit Check][install] on your Bitbucket Cloud workspace.
   A workspace admin approves it.
2. Turn on custom merge checks for the workspace, once: **Workspace
   settings** > **Custom merge checks** (under **Workflow**) > **Enable**.
3. In each repository: **Repository settings** > **Custom merge checks** >
   **Add check** next to Commit Check, pick a check and the target branch,
   and **Save**. Add both checks to cover the squash message too. On Premium,
   a project admin can add them once for every repository in the project and
   mark them **required**, which is what makes a failure block the merge.

Then open a pull request: the result shows in its merge checks within a few
seconds of each push. Running the checks in Pipelines instead? The
[Commit Check pipe](https://commit-check.com/guides/other-ci/#bitbucket-pipelines)
is the same CLI in a step; [which one to use](https://commit-check.com/guides/other-ci/#pipe-or-merge-check).

## How it works

```
Bitbucket ──event──▶ Forge function (src/index.js)
                       │ read the PR, its commits and the config (requestBitbucket, as the app)
                       │ run commit-check in Pyodide for each commit (src/cli.js)
                       │   git questions answered from those commits (python/commit_check_forge.py)
                       │ add Jira and the rebase target, write the verdict (src/report.js)
          ◀──────────── { success, message }
```

A merge check has 25 seconds and no checkout. The CLI asks git about each
commit (`git log --pretty=format:%s`, `git branch --show-current`, ...), so
`python/commit_check_forge.py` answers those questions from the commits
Bitbucket's API returned and runs the CLI's own `main()`. A git command it
does not know fails as git fails on a missing object and is logged, and the
tests run every case through the real CLI on a real repository as well, so a
CLI release that asks git something new shows up there first.

Loading Pyodide and the CLI takes about two seconds on a cold start; after
that a commit takes a few milliseconds. The function answers within 20
seconds; a check that cannot finish, or cannot run at all, fails and says to
re-run it.

## Developing

```
npm ci
npm test                     # downloads the pinned CLI wheel, runs jest
npm run lint
npm run build                # lays out out/, the package `forge deploy` uploads
```

With the pinned CLI on `PATH` (`pipx install commit-check==<version>`), the
tests also compare every case with the real CLI.

The CLI version is `commitCheck.version` in `package.json`, with the wheel's
sha256 from PyPI next to it; bump both together. A new CLI release changes
what the checks report, so it is bumped by hand.

## Deploying

Deploys run from GitHub Actions: the **Deploy** workflow, started by hand
from the Actions tab. It builds the package, runs `forge lint` and
`forge deploy`, and can then install the app on a workspace.

Once, before the first deploy:

1. Register the app with the Forge CLI (`npm install -g @forge/cli`,
   `forge login`, then `forge register "Commit Check"` in this directory).
   It prints the app id (`ari:cloud:ecosystem::app/...`) and writes it into
   your local `manifest.yml`. Do not commit that line: the repository keeps a
   placeholder, so a fork cannot deploy over the real app.
2. In the repository's **Settings > Secrets and variables > Actions**, add the
   variable `FORGE_APP_ID` (the app id) and the secrets `FORGE_EMAIL` and
   `FORGE_API_TOKEN` (an Atlassian API token from
   [id.atlassian.com](https://id.atlassian.com/manage-profile/security/api-tokens)).

Each deploy:

1. Run **Deploy** with the environment (development, staging or production).
   Code changes reach existing installations on their own.
2. The first time in an environment, set **install** to `install` and
   **workspace** to `bitbucket.org/<workspace>`. After a change to the
   manifest's scopes, run it with `upgrade` so installations accept them.
3. In Bitbucket, a workspace admin turns on **Custom merge checks** in the
   workspace settings; then a repository admin enables **Commit Check** (and
   **Commit Check merge message** for squash merges) under the repository's
   merge checks. On Premium, tick **Required** to block merges.
4. Open a pull request and push a commit. `forge logs` shows
   `Merge check {repo}#1 (on-code-pushed): pass`.

The package is built by hand (`app.package.bundler: manual@2026`, a Forge
preview feature), because Forge's default bundler cannot ship Pyodide's
WebAssembly. To deploy from a laptop instead: `npm ci`, `npm run build`,
`forge deploy`, `forge install`.

Atlassian lists Bitbucket Forge apps on the Marketplace as information only
(no install button, no billing); installs go through the app's distribution
link in the developer console. The Forge CLI's eligibility check shows whether the app
qualifies for Runs on Atlassian.

## Community

Questions and ideas go to [Discussions](https://github.com/commit-check/commit-check/discussions),
bugs to [Issues](https://github.com/commit-check/commit-check-bitbucket/issues).
Released under the
[MIT License](https://github.com/commit-check/commit-check-bitbucket/blob/main/LICENSE).

[install]: https://developer.atlassian.com/console/install/a9880bba-775a-4485-b085-00a72f522fcb?signature=AYABeD%2FhFZA0htN%2Faiya4gn6oHsAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBBL1kOqPNkaNyQ2CFZNDaVQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDOYdImsgATwiGkvirgIBEIA7Af0ISl%2FxTv9msY2bjp%2F9fpk7z3gs%2BMMJyEk9SNdgyZGFlmsfmK4wtCO5qpqWEXKHy4ASOnSEW%2FOhs9UAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgH042LtrJ00tEXsNVoG7Af8AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMpep4%2BKfmJEsdx9gkAgEQgDtugcGNXH7R9cPC0kxhNVASoRnATVnoS2x2xEhqsNTUjQO97QlQBPnBwRzB0YeMN61UACLIqhXVtLnVMwAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAa0qiMmsRxZI0QhuL7Nwij4AAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxMZTUrPiBHdFIsHe4CARCAOwVgBkuHWgvy2go9Gr%2FUKB0JxaF7gDL%2BEJvUzz95Qt64dHmOG7N48bJCFD9xVbBV198YOKzO9RcznBiIAgAAAAAMAAAQAAAAAAAAAAAAAAAAABkLcrcJ50cl7kZfJt5W44D%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADLH6nF3cAK8i6xDvra%2Fo41EmPIoBsRLz7H1OxRmbYWw8QlIrdisdCpt44sV9xgCqccRAXtRxvn0JRq9e%2Bgh%2FkSp9e8%3D&product=bitbucket
