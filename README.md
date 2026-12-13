# hstack

[한국어](README.ko.md)

## Overview

`hstack` is a lean, zero-dependency Korean-native governance plugin for Antigravity CLI, Claude Code, and Pi 1.5.0+ (verified on Pi 1.10.0, Node.js 18+ ESM). It verifies completion reports against actual file/command ledgers, binds `git write-tree` receipts to verified worktrees, enforces preflight review and independent audit on high-risk edits, shares cross-host handoff snapshots, and seals verified codebases via `.hstack/seal.json` (Tree-Hash Epoch Seal).

## Architecture

| Layer | Paths | Role |
| --- | --- | --- |
| Core | `scripts/core/{io,guard}.mjs`, `scripts/host/{host,pi-transcript}.mjs` | Atomic I/O, symlink/lock guards, async process-group runner, Korean thought-to-discourse bridge (copyable prompt block exemption, `proseMode`), 3-host normalization (Antigravity/Claude/Pi), Pi session decoder, 1-time MCP tokens |
| Governance | `scripts/governance/{constants,fact-ledger,tree-receipt,decide-gate,handoff-store,native-harness}.mjs` | Shell classifier, incremental transcript ledger, worktree fingerprints & GC, R1~R9 gate, shared handoff store, `genius-harness` bridge (1-hop RevertProof narrowing & dynamic timeout) |
| Hooks & Server | `pi/index.js`, `scripts/hooks/{claude,pi,pi-agent}.mjs`, `scripts/{session-start,prompt-router,pre-tool-use,pre-tool-gate,post-invocation,stop,setup}.mjs`, `scripts/mcp/server.mjs` | Antigravity 5 hooks, Claude Code 4 hooks, Pi in-process extension (`ham_agent` + direct gate tools, pstack coexistence), MCP/Pi `verify_completion` / `manage_handoff` / `manage_squad`, CLI `verify|relay|gc|handoff|loop2|squad` |
| Convergence | `scripts/loop2/{scope,evaluator,runner}.mjs`, `.hstack/rules/*.json`, `.hstack/seal.json` | Tree-Hash Epoch Seal (0-worker instant `converged` when unchanged), declarative invariant rules, Shadow Worktree verification API (`runLoop2` with a `workerExecutor`; the `loop2 run` CLI is check-only) |
| Squad Engine | `scripts/ulw/{control,review,criteria,router,worktree,runners,library,engine}.mjs`, `skills/squad/SKILL.md` | 5-model Pareto-optimal routing, 4-runner isolated dispatch with session resume, phase state machine (`schemaVersion: 2`), criteria checks & extension, real-diff review worktrees & auto-repair, detached heartbeat/inbox control (`wait`/`events`/`cancel`/`steer`) |
| Agents & Skills | `agents/`, `.claude-plugin/agents/`, `skills/{ham-mode,squad}/SKILL.md`, `rules/AGENTS.md` | Always-on `ham-mode` + `squad` 2-skill architecture, read-only `ham-auditor` & `ham-challenger` (1x `research` pointers on Antigravity), unified isolated executor `ham-agent` |

## Usage

```sh
# Install from Claude Code marketplace or Pi package manager
/plugin install hstack --marketplace 6b0ngdal/hstack
pi install git:github.com/6b0ngdal/hstack

# Sync plugin to detected hosts (Antigravity + Claude Code + Pi)
node scripts/setup.mjs setup

# Static diagnostics (D0~D14) + live end-to-end checks (L1~L7) + native & ULW doctor
node scripts/setup.mjs doctor --live

# 5-model squad delegation readiness & planning (--cli ham and --cli ulw aliases also supported)
node scripts/mcp/server.mjs --cli squad runners --cwd .
node scripts/mcp/server.mjs --cli squad plan --cwd . --spec spec.json

# Declarative rules check, seal verified tree, and seal-match check
node scripts/mcp/server.mjs --cli loop2 rules check --cwd .
node scripts/mcp/server.mjs --cli loop2 seal --cwd .
node scripts/mcp/server.mjs --cli loop2 run --cwd .   # check only, runs no worker: converged when the tree matches the seal, drifted_unsealed otherwise

# High-density invariant, property-fuzzing, and fault test suites
node test/tiers.mjs fast && node test/tiers.mjs full && node test/tiers.mjs fault
```

## Always-On Mode & Prose Settings (`.hstack/config.json`)

- `"hamMode": "on"` (default): Automatically activates always-on `ham-mode` at `SessionStart` and every prompt to coordinate `ham-challenger` preflight review, `squad` 5-model delegation (or direct single-model execution), `ham-agent` handoff isolation, and `ham-auditor` seal/audit closure. Set `"off"` or `HSTACK_HAM_MODE=off` to disable.
- `"proseMode": "advisory"` (default): Non-blocking human-prose feedback via `PostInvocation` (Antigravity) and `Stop` `systemMessage` (Claude) whenever robotic phrasing, non-Korean typography symbols, calques, or unrequested technical jargon leak.
- `"proseMode": "strict"` (or `HSTACK_PROSE_MODE=strict`, or explicit per-turn humanize prompt): After all code-verification gates pass, blocks at most once per turn for targeted local refinement when decisive AI tells are detected.
- `"proseMode": "off"`: Disables prose inspection.
- **Pi support & session cleanup**: Pi requires v1.5.0+ (`agent_before_settle`; verified on v1.10.0). Older Pi versions keep pre-tool guards active while disabling the settle gate with a notice. Non-confidential `squad` runs record resumed runner session IDs in `state.sessions` for cleanup; confidential runs never persist runner sessions.
