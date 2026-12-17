# Night Shift: Tech Debt Crew

A crew of AI agents that fixes SonarQube issues overnight. [Omega](https://github.com/future-agi/omega) runs the crew, [Tirion](https://tirioncode.com) makes every code change, and SonarQube decides whether a fix is good enough to show you. In the morning you get a short report and pull requests to review. The crew never merges.

Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift), December 17–23, 2026.

## How it works

Each issue goes through one Omega workflow:

```
Scout → Fixer → tests → Publisher → draft PR → SonarQube gate → ready for review
          ↑                                          |
          └────────── Checker's repair note ─────────┘   at most twice, then the PR is closed
```

| Role | What it does |
|---|---|
| **Scout** | Reads the most severe open issue and the code around it, then writes a work order or skips it with a reason |
| **Fixer** | Tirion, run with `tirion --prompt` in the target repo. It can read, search and edit files, and nothing else |
| **Checker** | Runs the tests and reads the gate. If either fails, it writes a repair note for the Fixer |
| **Publisher** | Writes the pull request text, pushes the branch and opens a draft PR |

Scout, Checker and Publisher are Omega agents. Their model is Tirion with every tool turned off, so the whole crew uses the model you set up in Tirion.

Code makes the pass or fail decision, not a model. A PR is marked ready only when the tests passed and SonarQube's gate passed for that exact commit. If SonarQube gives no result within 15 minutes, the PR stays a draft and the report asks you to look at it.

### What it won't do

- Merge anything, or push to a branch that doesn't start with `night-shift/`
- Publish a change to files under `.github/`
- Touch the target repo if it has uncommitted changes of yours
- Give Tirion or the test suite your GitHub or SonarQube token

### Limits

- The gate checks the new code in the PR. It doesn't prove that the original issue is gone, so check that in your review.
- Fixes are separate PRs from the same default branch. Two fixes in one file can conflict when you merge them.

## Setup

You need macOS or Linux, Node.js 22.18 or later, git, [Tirion](https://tirioncode.com/docs/) with a model set up, and a [SonarQube Cloud](https://www.sonarsource.com/products/sonarqube/cloud/signup-free/) account.

1. Install this project:
   ```bash
   git clone https://github.com/theabgarg/night-shift-tech-debt-crew.git
   cd night-shift-tech-debt-crew
   npm install
   ```
2. Pick a repo on your GitHub account for the crew to work on, such as a fork. Import it into SonarQube Cloud with automatic analysis on, so pull requests are analyzed.
3. Clone it and install its dependencies. `npm test` must pass there, and `git push` must work without asking for a password.
   ```bash
   git clone git@github.com:OWNER/REPO.git target-repo
   (cd target-repo && npm install && npm test)
   ```
4. Copy the settings file and fill it in:
   ```bash
   cp .env.example .env
   ```
5. Check that everything is ready. This changes nothing, and each problem comes with its fix:
   ```bash
   npm run check
   ```

| Variable | Value |
|---|---|
| `GITHUB_TOKEN` | Fine-grained token for the target repo only, with "Pull requests: Read and write" and "Contents: Read and write" (to mark a draft PR ready) |
| `GITHUB_OWNER`, `GITHUB_REPO` | The target repo |
| `SONARQUBE_TOKEN` | SonarQube Cloud token |
| `SONARQUBE_PROJECT_KEY` | The target repo's project key |
| `TARGET_REPO_PATH` | Path of the clone, such as `./target-repo` |
| `DISCORD_WEBHOOK_URL` | Optional. Posts the morning report to a Discord channel. Create it in the channel's settings > Integrations > Webhooks > New Webhook > Copy Webhook URL. Keep it secret: anyone with the URL can post to the channel |
| `TIRION_BIN` | Optional. Full path of `tirion`, if it isn't in `~/.local/bin`, `/usr/local/bin` or `/opt/homebrew/bin` |

Vortex is optional. If `tirion vortex status` says it is ready in the target repo, Tirion can also check its edits with SonarQube as it works. Without it, SonarQube checks each PR.

## Run it

| Command | What it does |
|---|---|
| `npm run check` | Checks the whole setup and lists every problem with its fix. Changes nothing and uses no model |
| `npm start` | Dry run: Scout plans one issue. No edits, pushes or PRs. Uses your model plan for one Scout answer |
| `npm run start:live -- --max-issues 1` | One real issue, then stops. Start here |
| `npm run start:live` | The night shift: at least 6 hours |
| `npm run start:live -- --new` | Gives up a stopped run and starts a new one. Without `--new`, a stopped run blocks a new one |
| `npm run resume` | Carries on after a stop or a crash |
| `npm run status` | Shows progress, from another terminal |
| `npm run morning-report` | Prints the report and saves it in the run's folder. A live run also saves it by itself when it ends |
| `npm run morning-report -- --send` | Also posts the short version to Discord, for example after a failed delivery |
| `npm test` | Runs this project's tests, with fakes for SonarQube, GitHub and Tirion |

On a Mac, keep the machine awake for the night. Plug it in, leave the lid open, and run:

```bash
caffeinate -is npm run start:live
```

`npm start`, `npm run start:live` and `npm run resume` run the same checks first, and stop before any work if something isn't ready. A dry run skips the checks for pushing, pull requests, tests and Discord, and a resume skips the tests. A Discord problem is only a warning.

During the night it never asks for input:

- **Queue empty:** it logs that, waits 10 minutes and looks again.
- **Model usage limit reached:** it waits for the reset, then repeats the step.
- **An API or network error:** it logs the error, waits and retries. An error never counts as "no issues".

## Pull the plug

1. Run `npm run start:live`.
2. In the middle of a step, close the terminal window, or kill it: `kill -9 $(node -p "JSON.parse(fs.readFileSync('runs/.lock')).pid")`
3. Run `npm run resume`. If you run `npm run start:live` by mistake, it stops and points you to `resume`.

Omega saves a checkpoint after every step, so finished steps don't run again. The step that was cut off starts over: a half-finished edit is discarded, and a PR that was already opened is reused. The six hours still count from the first start, and the report shows how long the crew was down.

With Discord set up, a message that the shift stopped early arrives within seconds of step 2. The final report follows when the resumed run ends. A small separate process, the watcher, sends the first message, so it works even after `kill -9`. A computer that shuts down, crashes or goes offline can't send anything.

`test/resume.test.mjs` does this with a real `kill -9` during a fix, just after a PR is opened, and while waiting for SonarQube.

## Logs

Each live run has a folder in `runs/`, kept in git:

- `night-shift.log`: timestamped lines for each step, for people
- `events.jsonl`: the same entries as JSON
- `morning-report.md`: the report, written when the run finishes or stops on an error. With `DISCORD_WEBHOOK_URL` set, it is also written when the run is stopped or killed, and replaced when a resumed run ends

With `DISCORD_WEBHOOK_URL` set, a short version goes to Discord each time. The log says whether it was sent, and a failed delivery never changes the run's result.

The crew's tokens and the webhook URL are removed before anything is written. Progress files for `resume` are in `runs/<run-id>/.state/`, which git ignores.

## Code map

| File | Contents |
|---|---|
| `src/index.mjs`, `src/setup.mjs` | Start, and what a run is built from |
| `src/check.mjs`, `src/preflight.mjs`, `src/requirements.mjs` | `npm run check` and the checks before every run |
| `src/crew.mjs` | The night loop: queue, waits, retries, six-hour limit |
| `src/workflow.mjs`, `src/agents.mjs` | The Omega workflow and its agents |
| `src/tirion.mjs`, `src/run-worker.mjs`, `src/worker.mjs` | Tirion as Fixer and as model, run as a supervised worker |
| `src/sonar.mjs`, `src/github.mjs`, `src/target-repo.mjs` | SonarQube, GitHub and git |
| `src/run-store.mjs`, `src/run-log.mjs`, `src/report.mjs` | Progress, logs and reports |
| `src/deliver-report.mjs`, `src/discord.mjs`, `src/morning-report.mjs` | Saving the morning report and sending it to Discord |
| `src/start-watcher.mjs`, `src/watcher.mjs` | The watcher: delivers the report when the crew is stopped or killed |

## AI tools used

- **Tirion** built the current version, and makes the crew's fixes.
- **Claude Code** built the first version, which the current one replaced, and later `npm run check` and the startup checks.

## License

[MIT](LICENSE)
