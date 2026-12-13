# Changelog

## 0.1.1 (2026-12-13)

### Pi 3-Host Integration
- Added zero-dependency Pi package manifest (`package.json`, `pi/index.js`) and in-process direct adapter (`scripts/hooks/pi.mjs`) supporting Pi 1.5.0+ (verified on Pi 1.10.0) with full pstack coexistence (zero tool/command/section/skill name collisions).
- Added dedicated foreground `ham_agent` tool (`scripts/hooks/pi-agent.mjs`) with enforced read-only restrictions (`--tools read,grep,find,ls` + pre-tool guard) for `ham-challenger` and `ham-auditor`.
- Added Pi session JSONL decoder (`scripts/host/pi-transcript.mjs`) with active-branch reconstruction, compaction boundary tracking, and audit verdict recognition.
- Added copyable prompt request exemption in `scripts/core/guard.mjs` so requested copy-ready prompt blocks do not trigger false `unrequested_code_block` warnings while preserving prose checks outside code fences.
- Upgraded `scripts/setup.mjs` to 3-host conditional `setup`, `uninstall`, and `doctor` (`D0`, `D13`, `D14`, `L6`, `L7`, `--require-host`) with explicit skip accounting and zero access to credential files.

### Squad Engine Reliability & Acceleration
- Added engine-internal phase state machine (`planning`, `executing`, `checking_criteria`, `extending`, `reviewing`, `repairing`, `landing`, `done`) with `schemaVersion: 2` state persistence and v1 backward compatibility.
- Added isolated review worktrees (`provisionReviewWorktree`), size-tiered real diff review inputs (`scripts/ulw/review.mjs`), mechanical line/quote citation verification, and automatic review-repair rounds (up to 2 rounds).
- Added criteria verification and bounded dynamic extension (`scripts/ulw/criteria.mjs`, up to 2 rounds) with command-first truth enforcement.
- Collapsed `direct_single` execution to a single node/worktree/worker run and rejected empty specs without nodes or goal.
- Added background run liveness heartbeat, inbox control (`cancel`, `steer`), exclusive `done.json`, `wait`/`events`/`cancel`/`steer` actions in `manage_squad` and CLI, and cross-host completion notifications (`scripts/ulw/control.mjs`).
- Added session resumption for same-node in-place repairs and re-reviews (`scripts/ulw/runners.mjs`) plus cache-friendly stable prompt prefix ordering (`scripts/ulw/router.mjs`).

## 0.1.0

- Initial release for Antigravity CLI and Claude Code.
