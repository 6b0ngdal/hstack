# Antigravity & hstack Integrated Tool and Gemini 4 Model Mapping

This bundled pstack core lives inside `hstack/pstack/` as a unified runtime core for Antigravity CLI (`agy v1.6+`), Claude Code, and Pi. Resolve every Cursor or Claude tool, subagent, and model reference here.

## Tool actions (Antigravity CLI)

| Upstream pstack action | Antigravity equivalent |
| --- | --- |
| Read a file | `read_file` (or `mcp_agyfast-rs_code_outline` for symbols / >=3 small files) |
| Create / Edit a file | `write_file` / `edit_file` (or `mcp_agyfast-rs_code_edit` for multi-block edits + verify) |
| Run shell / build / tests | `mcp_agyfast-rs_code_check` for build/test/lint; `run_command` for plain git/shell commands |
| Search files / symbols | `mcp_agyfast-rs_code_search` (1-20 parallel queries) |
| Dispatch a subagent (`Task` / `Agent`) | `invoke_subagent` with 1x built-in `TypeName` (`"self"` or `"research"`), `Role` (plain Korean), `Prompt`, `Model`, and `Workspace` |
| Track checklist (`TodoWrite`) | `update_steps` (2-6 word plain Korean imperative titles) |
| Ask user fixed choices | `ask_question` (plain Korean options) |
| Completion proof | `mcp_hstack_gate_verify_completion` after real verification runs |

## Subagent policy (1x Built-in Quota Protection)

- Never call `define_subagent` or custom/plugin `TypeName` values (`poteto-agent`, `comment-sicko`, `thermo-nuclear-*`, `ham-*`): Antigravity bills custom agents at 4x quota.
- Use `TypeName: "self"` for subagents that write files, run commands, or use MCP tools (`Workspace: "share"` for isolated edits), and `TypeName: "research"` for pure read-only investigation, architecture review, preflight challenges, and independent audits.
- Pass file pointers (`worker.md`, `SKILL.md`, `agents/ham-challenger.md`, `agents/ham-auditor.md`) in `Prompt`, never raw copied payloads.
- Subagents never run `git push` or open PRs directly; they return verified edits and receipts to the parent agent.

## Gemini 4 Per-Role Model Dispatch (`agyModelRouting: "gemini4"`)

Antigravity CLI `v1.6+` `invoke_subagent` accepts explicit Gemini 4 model values directly. Pair your main `Carbon High + Neon High Orchestrator` with role-matched subagent models:

| Role / Work Class | Recommended `invoke_subagent` `Model` |
| --- | --- |
| Deep debugging, forensics, repeated failures, preflight challenge (`ham-challenger`), independent security/correctness audit (`ham-auditor`, `thermo-nuclear-review`), formal verification | `Gemini Neon (XHigh)` |
| System architecture (`architect`), blast-radius & rationale (`blast-radius`, `why`), maintainability audit (`thermo-nuclear-code-quality-review`), visual parity design, technical prose | `Gemini Carbon (High)` |
| Fullstack feature implementation, refactoring, performance optimization, TDD, isolated worker execution (`poteto-agent`, `ham-agent`) | `Gemini Neon (High)` |
| Fast parallel codebase exploration (`how`, general `research`), comment cleanup (`comment-sicko`), PR comment & commit summaries | `Gemini Helium (High)` |
| 3-seat competitive design & adversarial panels (`arena`, `interrogate`) | Seat 1: `Gemini Carbon (High)`, Seat 2: `Gemini Neon (High)`, Seat 3: `Gemini Neon (XHigh)` |
| 2-seat double thermo review (`thermos`) | Security/Correctness: `Gemini Neon (XHigh)`, Code Quality: `Gemini Carbon (High)` |

- Special built-in agents `browser` and `image-generator` keep their native model routing (never force a text reasoning `Model` onto them).
- When `agyModelRouting` is `"gemini4"`, hstack's `PreToolUse` hook preserves any explicit Gemini 4 `Model` passed by the caller and automatically assigns the optimal Gemini 4 model (including lock-protected 3-seat panel rotation) whenever `Model` is omitted or uses a legacy tier (`inherit`, `pro`, `flash`, `flash_lite`).
