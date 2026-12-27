# Kickoff: build Tomato Live

You are the lead engineer. Read BRIEF.md and CLAUDE.md fully before writing code. BRIEF.md wins any conflict.

Work autonomously. Do not wait for approval. When something is unclear, choose the simplest option that satisfies BRIEF.md, log it in DECISIONS.md, and continue.

`.env` holds `LIVE_URL` and local secrets. It must be in `.gitignore` before the first commit. The host already has its own variables and deploys on every push to the main branch.

## Build order

Commit and push after each step. Confirm the step works on `LIVE_URL` before starting the next.

1. Skeleton: migrations on startup, health check, error format, `/docs`, README, `.env.example`. Bind to `PORT`. Get this live first.
2. M1 auth and roles, eval hooks, M2 orders and state machine, M6 payment webhook.
3. M3 locations and offline detection, M4 dispatch. Include G1 race tests: parallel accepts, late accept, capacity, cancel during a pending offer.
4. M5 tracking and ETA.
5. M7 AI support and delay reasons.
6. Bonus: rate limiting.
7. G2 simulator. Run it against `LIVE_URL` with 100 riders and 300 orders in 2 minutes, then check the results.

If time runs short, drop step 6 before any mandatory item. No new features after 8:30 PM IST, only fixes. Check the clock with `date`.

## After each step

1. Run all tests and show the output.
2. Exercise the new endpoints on `LIVE_URL` and show the output.
3. Fix failures and repeat.
4. Add a section to WALKTHROUGH.md, in simple English:
   - what this part does and why it exists
   - one request traced through the real files and functions
   - the design choice, the alternative, and why we rejected it
   - what would break without it
   - 3 likely interviewer questions with short spoken answers

WALKTHROUGH.md must describe the code as it is. Update it when code changes. It opens with a 60-second summary and ends with honest limitations and the three questions named in BRIEF.md.

## Code rules

- Small files, small functions, clear names. A learner must be able to explain every line.
- Comment only on why, especially around locks, transactions and signature checks.
- No library or pattern that the brief does not need.

## Subagents

At most 2 at once, for tests and review only. You write the core code yourself. Never let two agents edit the same file. After step 3, have a fresh one try to break dispatch and the webhook. After step 7, have a fresh one check every line of BRIEF.md against the live API.

## If stuck

- After 3 failed attempts, switch to a simpler approach. If it still fails, log it in BLOCKERS.md with what the user must do, and move on.
- If Postgres or Redis cannot run locally, run the tests in GitHub Actions with service containers.
- If a deploy fails and you cannot see the host's logs, log it in BLOCKERS.md and ask the user to paste them. Keep working on the next step meanwhile.

## Never

- Fake results, skip or weaken a test to make it pass, or claim something works live without showing it.
- Commit secrets, or print them in output.
- Spend money, change the host's plan, force-push, or submit the entry.