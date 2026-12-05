# Swarm board

Work the owner approves, run by an orchestrator and fresh workers, with one durable record of who owes what. Code in `src/board/`; design and its reasons in the owner's design notes (swarm-board-2026-12-05).

## Layers
owner ↔ main chat (the lead) ↔ orchestrator ↔ fresh workers. Workers and reviewers report to the board, never to the main chat. The lead gets only escalations, "authorization done" notes and owner to-dos; to-dos show at the start of every main-chat turn and on the status line.

## Use (the lead)
- `swarm authorize` with the owner's words quoted exactly (checked against his messages), a scope and operations: `research`, `build` (repository work), `push` (landing), `plan` (the orchestrator may plan new work itself: only when the owner asked it to keep going).
- `swarm task` adds work under it: goal, deps, owned/derived paths, repo + branch (+ remote for landing), skill, worker/reviewer model, `cap_usd`.
- Landing destination (repo + branch + remote, `destination.ts`): under a push authorization a task without one is filled from the repo's tracked upstream, or refused before it is recorded. Integrate fills a legacy gap the same way, and a reviewed commit already on the destination is recorded as landed (no merge, no push).
- `swarm status`; `accept` / `send_back` / `cancel`; `hold` / `resume` / `cancel_auth` / `supersede`; `resolve` an owner to-do.
- View: **Alt+S** (or `/optchat swarm`; `OPTCHAT_SWARM_KEY` picks another key), laid out like agy's board: one header line (done/total, blocked, spend, each service's usage windows), owner to-dos and problems under it, then one line per task (status dot ● working ○ waiting ■ blocked ✓ finished, title, model, what it does now, run time, cost). Finished and cancelled hide behind `f` (Show finished (N)); ↑↓ select, Enter opens details (ID, goal, latest report, commits, spend), Esc back. IDs and hashes only in details. One row under the prompt sums it up (Done when all finished). Outside Pi, the same lines: `node --import tsx scripts/swarm-status.ts <profile> [--watch|--json|--all|--width=N]`; as a Rex tab: `scripts/swarm-board-tab.sh <profile> [rex session]`; a fixture render with the keys walked: `scripts/swarm-board-demo.ts [80 160]`. All read-only. The lead's `swarm status` text keeps IDs (it acts on them).

## Settings: `<profile>/swarm/settings.json` (all optional)
`relay` {model, thinking} (default newest Opus, medium; set it from `/optchat settings` → Orchestrator model, or `/optchat swarm model`, which write this key and keep the others) · `worker` / `reviewer` {model, thinking} (the model for a worker or reviewer whose task and start set none; default anthropic/claude-sonnet-5-5, medium; applies to queued tasks too, and never falls back to the profile's subagent model; precedence: start/task model, then this setting, then the default; a present object needs both a provider/id model and a thinking level, else the file is refused before any claim or spawn) · `capUsd`, `reserveUsd` · `quotaCommand` (prints `{"ts": ISO, "windows": {"<service>.<window>": {"percent": n}}}`), `quotaServices` (model provider -> service; default `{"anthropic": "claude", "opencode-go": "go", "openai-codex": "plus"}`, replaced whole when set), `quotaStopPercent` (90), `quotaMaxAgeMinutes` (30) · `minFreeGb` (3) · `cloneRoot` (/mnt/data/swarm-clones) · `silentMinutes` (20), `fenceMinutes` (90), `watchSeconds` (60) · `repos` {"/path": {bootstrap, derive, test, timeoutMinutes}}.

## What the limit sees
Every model request of a board run (worker, reviewer, orchestrator, and their in-session compaction) passes a gated model runtime: a denied request never goes out. Admission checks disk, quota, swarm and task caps before any run starts. Quota is per service: a run is stopped only when its own model's service (`quotaServices`) has a window at or over `quotaStopPercent`, so Go at 94% never stops a Claude worker. A provider with no service, or a service with no window in the reading, blocks as `meter_unreadable`, never runs unmetered. A reading with one plain top-level `percent` (no windows) gates every run. With no `quotaCommand`, quota is not metered. The board shows each service's windows (`claude 5h 41% wk 17%`). Not seen: the main chat, and anything a shell starts (`pi -p`, agy, opencode). Cost is Pi's normalized public price, not a bill; unpriced tokens are counted as unknown.

## Files
`swarm/board.jsonl` (the record; append-only), `swarm/tasks.json` (derived view), `swarm/relay/` (the orchestrator's memory), `swarm/settings.json`.

## Free opencode workers

A task whose worker model is `opencode/<id>` runs as a headless `opencode run -m opencode/<id>#<variant> --format json --auto <brief>` (variant: the task's thinking, else `max`) with cwd = the task's clone. Opt-in per task; repository tasks only.

- Only an exact free model runs: id ends `-free`, or is in settings `freeModels` (list of ids), and `opencode models` lists exactly `opencode/<id>`. Anything else is refused before claim; no paid substitute.
- The worker has no board tools. It commits in its clone; when the process exits 0 the board submits that commit itself (same evidence checks as a Pi worker). Exit non-zero or no commit: the attempt fails and the task goes back to the orchestrator.
- Free runs skip the subscription quota stop only. Disk stop, swarm and task caps, silent/fence timers and the clone rules still apply.
- Cost: $0, tier `free`; input/output tokens are summed from opencode's `step_finish` events and kept in `swarm/opencode-receipts.jsonl`. No count in the output: shown as unknown, never zero.
- `opencodeConcurrency` (default 2) caps running opencode workers; it is not raised automatically.
- Live check 2026-12-05 (synthetic repo, two at once, tinsel-alpha-free#max): both committed and submitted in 13 s, about 26.5k input / 100 output tokens each, no rate limit seen.
