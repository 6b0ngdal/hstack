# hstack

[한국어](README.ko.md)

## Overview

`hstack` is a lean, zero-dependency Korean-native governance plugin for Antigravity CLI, Claude Code, and Pi (verified on Pi 1.10.0, Node.js 18+ ESM). It verifies completion reports against actual file/command ledgers, binds `git write-tree` receipts to verified worktrees, enforces preflight review and independent audit on high-risk edits, shares cross-host handoff snapshots, and seals verified codebases via `.hstack/seal.json` (Tree-Hash Epoch Seal).

## Architecture

| Layer | Paths | Role |
| --- | --- | --- |
| Core | `scripts/core/{io,guard}.mjs`, `scripts/host/{host,pi-transcript}.mjs` | Atomic I/O, symlink/lock guards, async process-group runner, Korean thought-to-discourse bridge (copyable prompt block exemption, `proseMode`), 3-host normalization (Antigravity/Claude/Pi), Pi session decoder, 1-time MCP tokens |
| Governance | `scripts/governance/{constants,builtin-subagent,fact-ledger,tree-receipt,decide-gate,handoff-store,native-harness}.mjs` | Antigravity 1x built-in subagent guard (4x custom-agent block + plugin prompt rewrite), shell classifier, incremental transcript ledger, worktree fingerprints & GC, R1~R9 gate, shared handoff store, `genius-harness` bridge |
| pstack Router | `scripts/pstack/{catalog,router,sync}.mjs`, `skills/pstack-router/SKILL.md` | 6-axis prompt decomposition & constitutional routing across all installed pstack skills/playbooks/principles, live version/fingerprint auto-adaptation on pstack updates, CLI `pstack status|sync|route|catalog` |
| Hooks & Server | `pi/index.js`, `scripts/hooks/{entry,claude,pi,pi-agent}.mjs`, `scripts/{session-start,prompt-router,pre-tool-use,pre-tool-gate,post-invocation,stop,setup}.mjs`, `scripts/mcp/server.mjs` | Antigravity 5 hooks, Claude Code 4 hooks, Pi in-process extension (`ham_agent` + direct gate tools, pstack coexistence), MCP/Pi `verify_completion` / `manage_handoff` / `manage_squad`, CLI `verify|relay|gc|handoff|loop2|pstack|squad` |
| Convergence | `scripts/loop2/{scope,evaluator,runner}.mjs`, `.hstack/rules/*.json`, `.hstack/seal.json` | Tree-Hash Epoch Seal (0-worker instant `converged` when unchanged), declarative invariant rules, Shadow Worktree verification API (`runLoop2` with a `workerExecutor`; the `loop2 run` CLI is check-only) |
| Squad Engine | `scripts/ulw/{control,review,criteria,router,worktree,runners,library,engine}.mjs`, `skills/squad/SKILL.md` | 5-model Pareto-optimal routing, 4-runner isolated dispatch with session resume, phase state machine (`schemaVersion: 2`), criteria checks & extension, real-diff review worktrees & auto-repair, detached heartbeat/inbox control (`wait`/`events`/`cancel`/`steer`) |
| Agents & Skills | `agents/`, `.claude-plugin/agents/`, `skills/{ham-mode,squad,pstack-router}/SKILL.md`, `rules/AGENTS.md` | Always-on `ham-mode`, `squad`, and `pstack-router` skills, read-only `ham-auditor` & `ham-challenger` (1x `research` pointers on Antigravity), unified isolated executor `ham-agent` |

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

# Inspect or refresh live pstack version sync and test prompt routing
node scripts/mcp/server.mjs --cli pstack status --cwd .
node scripts/mcp/server.mjs --cli pstack sync --cwd .

# High-density invariant, property-fuzzing, and fault test suites
node test/tiers.mjs fast && node test/tiers.mjs full && node test/tiers.mjs fault
```

## Always-On Mode & Prose Settings (`.hstack/config.json`)

- `"hamMode": "on"` (default): Automatically activates always-on `ham-mode` at `SessionStart` and every prompt to coordinate `ham-challenger` preflight review, `squad` 5-model delegation (or direct single-model execution), `ham-agent` handoff isolation, and `ham-auditor` seal/audit closure. Set `"off"` or `HSTACK_HAM_MODE=off` to disable.
- `"pstackRouter": "on"` (default): Ships a slimmed, integrated `hstack/pstack/` core (upstream `cursor/plugins` `pstack` v0.15.51 + `thermos` + 7 git/PR skills, 91 items total) with zero permanent `<skills>` catalog bloat. Automatically decomposes prompts across 6 axes, adapts live to changes, and supports one-command upstream sync via `node scripts/mcp/server.mjs --cli pstack pull-upstream --cwd .` and external Antigravity duplicate archival via `node scripts/setup.mjs setup --absorb-pstack`. Set `"off"` or `HSTACK_PSTACK_ROUTER=off` to disable.
- `"builtinSubagentGuard": "on"` (default): On Antigravity, blocks `define_subagent` and rewrites custom/plugin subagents to 1x built-in `self`/`research` with verified instruction pointers to avoid 4x quota billing. Set `"off"` or `HSTACK_BUILTIN_SUBAGENT_GUARD=off` to disable.
- `"agyModelRouting": "gemini4"` (default; set `"inherit"`/`"off"` or `HSTACK_AGY_MODEL_ROUTING=inherit` to disable): On Antigravity CLI `v1.6+`, pairs your main Orchestrator with role-matched Gemini 4 subagent dispatch (`Gemini Neon (XHigh)` for deep bugs/preflight/audits, `Gemini Carbon (High)` for architecture/blast-radius/code quality, `Gemini Neon (High)` for fullstack implementation/refactoring/perf, `Gemini Helium (High)` for fast parallel exploration/comment cleanup, and lock-protected 3-seat rotation across `Carbon High`/`Neon High`/`Neon XHigh` for `arena`/`interrogate`). Preserves explicit Gemini 4 `Model` choices and never injects reasoning models into `browser` or `image-generator`.
- `"proseMode": "advisory"` (default): Non-blocking human-prose feedback via `PostInvocation` (Antigravity) and `Stop` `systemMessage` (Claude) whenever robotic phrasing, non-Korean typography symbols, calques, or unrequested technical jargon leak.
- `"proseMode": "strict"` (or `HSTACK_PROSE_MODE=strict`, or explicit per-turn humanize prompt): After all code-verification gates pass, blocks at most once per turn for targeted local refinement when decisive AI tells are detected.
- `"proseMode": "off"`: Disables prose inspection.
- `"squadMode": "off"`: Turns off `squad` model dispatch. Squad is off when the global `~/.hstack/config.json`, the project `.hstack/config.json` or `HSTACK_SQUAD_MODE=off` says so. A project config can only turn squad off, never back on. Hosts read the global file from the OS account's home directory, so changing `HOME` does not move it. The engine checks the lock where it dispatches (`run`, `start_detached`, `retry`, `amend`, synthesis, the review gate and detached runs), so importing the engine directly is blocked too. `runners` stays available, and so do `status`, `wait`, `events`, `cancel` and `library list`, so a run started before squad was turned off can still be watched and stopped. `steer`, template changes and anything that starts work stay blocked. Code that calls the engine in-process with its own `env` object can still point it at another global config file. That is the test seam, and it gives no more access than running a model CLI directly.
- **Additional `.hstack/config.json` keys**: `"auditMode"` (`"auto" | "always" | "off"`), `"sensitivePaths"` (custom regex array), `"nativeGate"` (`"auto" | "force" | "off"`), `"nativeVerifyTimeoutMs"`, and `"language"` (`"ko"` default).
- **Hook load failures**: If a hook cannot load its hstack modules, Claude `PreToolUse` exits 2 and blocks, and Antigravity pre-tool hooks deny. Pi blocks every tool except `read`, `grep`, `find` and `ls`. Other events pass with an empty result.
- **Config protection**: Write tools cannot write either `.hstack/config.json`. Shell commands are denied when they write the file or move, copy or delete a `.hstack` folder. This includes names split with quotes, globs, `~` and `$HOME`, and inline interpreter code that names the file and writes. A shell running as your user can still build the path in ways these checks cannot see, so this stops ordinary edits but is not a sandbox. Edit these files yourself.
- **Guarded tools**: Shell checks cover Claude `Bash`, `PowerShell` and `Monitor`, Antigravity `run_command` and `manage_task` `send_input`, and Pi `bash` and `powershell`. The working folder of a `send_input` target shell is unknown, so input that writes to a relative path is denied. Read-only agents may only load or list handoffs and read squad state. Read-only Claude squad workers run with `--tools Read,Grep,Glob --strict-mcp-config`.
- **Pi support & session cleanup**: The Pi completion gate needs `agent_before_settle` (Pi 0.87.0+; only 1.10.0 is verified). Pi reports no version to extensions, so after a run settles without that event, hstack warns once that the run ended unchecked. Pi older than 0.80.4 gets no warning. Pre-tool guards stay active on every version. Non-confidential `squad` runs record resumed runner session IDs in `state.sessions` for cleanup; confidential runs never persist runner sessions.
