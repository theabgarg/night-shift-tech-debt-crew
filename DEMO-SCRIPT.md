# Demo video script

Three minutes at most. Aim for 2:45. Show only things that really happened: cut waiting time, but say so on screen, and read the numbers from your own report.

## Before recording

- Finish one live issue with `npm run start:live -- --max-issues 1`.
- Finish the six-hour run and keep its folder in `runs/`.
- Check that the quality gate passes on this repo's main branch.
- Hide `.env`, tokens and notifications. Use a 16–18 pt terminal font.

## 1. The idea (0:00–0:15)

**Show:** the workflow diagram in the README.

> "This crew fixes SonarQube issues while I sleep. Omega runs the agents, Tirion makes every code change, and no fix is marked ready until SonarQube passes it."

## 2. Built with Tirion and SonarQube (0:15–0:50)

**Show:**
1. Tirion making a small, real change to this project.
2. The SonarQube check on that change. If Vortex is connected, show its result in Tirion. If not, push the change and show SonarQube's check on the pull request.
3. The passing quality gate on this repo's main branch.

> "I built the crew with Tirion, and SonarQube checks each change."

## 3. The crew at work (0:50–1:35)

**Show:** `npm run start:live`, with waits cut:
1. Scout's work order.
2. The Fixer handing it to Tirion.
3. The tests passing and the draft PR opening.
4. `SonarQube quality gate: PASSED`, and the PR marked ready on GitHub.

If the six-hour run has a fix that the gate turned down first, show those lines in its log.

> "Scout writes the work order. Tirion makes the fix. The tests run, a draft PR opens, and the crew waits for SonarQube to check that exact commit. Only then is it ready for review."

## 4. Pull the plug (1:35–2:15)

Record `npm run start:live -- --max-issues 1`, and stop it while it waits for SonarQube. That wait is long enough to act in, and Scout, Tirion, the tests and the PR are already done, so it's clear that none of them repeat.

**Show:**
1. The lines up to `Draft PR #… opened` and `Waiting for SonarQube to analyze the PR`.
2. Closing the terminal window.
3. In a new terminal: `npm run status`, which says `STOPPED`.
4. `npm run resume`. It says `Carrying on from the last saved step` and goes straight back to `Waiting for SonarQube`.
5. The gate result, and one PR on GitHub, not two.

If SonarQube answers before you close the window, the issue is finished. Start again with another one.

> "I close the terminal while the crew is waiting for SonarQube. Omega saved every finished step, so when I start it again, Scout, Tirion and the tests don't run twice, and there's still only one pull request."

## 5. The morning (2:15–2:45)

**Show:**
1. The first and last lines of the six-hour run's `night-shift.log`.
2. `npm run morning-report`.
3. One of the PRs on GitHub.

> "Here's last night's run. It ran for [hours] without me, and [number] fixes are ready. It also tells me what it couldn't fix. The last step, merging, is mine."

## What each scene proves

| Scene | Judged on |
|---|---|
| 2 | Use of Tirion and SonarQube |
| 3 | Use of Omega, and how well the two tools work together |
| 4 | The pull-the-plug test |
| 5 | The six-hour run, trust, and the morning report bonus |
