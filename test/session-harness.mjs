// 실제 Claude 형식 대화 기록을 훅(UserPromptSubmit·PreToolUse·Stop)과 verify_completion에 끝까지 흘려 보내는 시험용 세션
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanGitEnv } from "../scripts/core/io.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";

export const APP_TEST = 'import test from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/app.mjs"; test("add", () => assert.equal(add(1, 2), 3));\n';
export const APP_OK = "export const add = (a, b) => Number(a) + Number(b);\n";
export const APP_BROKEN = "export const add = (a, b) => a - b;\n";

export function createSandbox(prefix = "hstack-session") {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  let seq = 0;
  const dir = (name) => { const d = join(root, `${name}-${++seq}`); mkdirSync(d, { recursive: true }); return d; };
  const git = (cwd, args) => execFileSync("git", args, { cwd, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const makeRepo = (files = null) => {
    const repo = dir("repo");
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "t@example.test"]);
    git(repo, ["config", "user.name", "Tester"]);
    const f = files ?? { "src/app.mjs": "export const add = (a, b) => a + b;\n", "test/app.test.mjs": APP_TEST, "package.json": JSON.stringify({ name: "x", type: "module" }) + "\n" };
    for (const [rel, body] of Object.entries(f)) { mkdirSync(join(repo, rel, ".."), { recursive: true }); writeFileSync(join(repo, rel), body); }
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-qm", "init"]);
    return repo;
  };
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  return { root, dir, git, makeRepo, cleanup };
}

export class ClaudeSession {
  constructor(sandbox, { cwd, sid = `s-${Math.random().toString(16).slice(2, 10)}`, dataDir = null }) {
    this.cwd = cwd; this.sid = sid; this.dataDir = dataDir ?? sandbox.dir("data");
    this.env = { ...process.env, HSTACK_NATIVE_GATE: "0" };
    this.tp = join(sandbox.dir("tr"), `${sid}.jsonl`);
    writeFileSync(this.tp, "");
    this.n = 0;
    this.mcp = createMcpServerHandler({ dataDir: this.dataDir, host: "claude", env: this.env });
  }
  row(r) { appendFileSync(this.tp, JSON.stringify({ sessionId: this.sid, ...r }) + "\n"); }
  hook(event, extra = {}) {
    return handleClaude(event, { session_id: this.sid, transcript_path: this.tp, cwd: this.cwd, hook_event_name: event, ...extra }, { dataDir: this.dataDir, env: this.env });
  }
  prompt(text) {
    this.row({ type: "user", uuid: `u${++this.n}`, message: { role: "user", content: text } });
    return this.hook("UserPromptSubmit", { prompt: text, prompt_id: `p${this.n}` });
  }
  // run(pre) => { out, isError, toolUseResult? }. Denied calls are recorded as errors and run is skipped.
  tool(name, input, run, { sidechain = false, agentId = null, agentType = "general-purpose" } = {}) {
    const id = `t${++this.n}`, au = `a${this.n}`;
    const pre = this.hook("PreToolUse", { tool_name: name, tool_input: input, tool_use_id: id, ...(agentId ? { agent_id: agentId, agent_type: agentType } : {}) });
    const denied = pre?.hookSpecificOutput?.permissionDecision === "deny";
    this.row({ type: "assistant", uuid: au, ...(sidechain ? { isSidechain: true } : {}), message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
    const res = denied ? { out: `denied: ${pre.hookSpecificOutput.permissionDecisionReason}`, isError: true } : (run ? run(pre) : { out: "", isError: false });
    this.row({ type: "user", uuid: `r${this.n}`, ...(sidechain ? { isSidechain: true } : {}), sourceToolAssistantUUID: au, toolUseResult: res.toolUseResult ?? {}, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: res.out, is_error: res.isError }] } });
    return { id, pre, res };
  }
  bash(command, opts = {}) {
    return this.tool("Bash", { command }, () => {
      const r = spawnSync("bash", ["-c", command], { cwd: this.cwd, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
      return { out: `${r.stdout}${r.stderr}`.slice(-2000) || "(no output)", isError: r.status !== 0 };
    }, opts);
  }
  read(file, opts = {}) { return this.tool("Read", { file_path: file }, () => ({ out: "1\tcontent", isError: false }), opts); }
  write(file, content, opts = {}) {
    return this.tool("Write", { file_path: file, content }, () => { writeFileSync(file, content); return { out: "File created", isError: false }; }, opts);
  }
  // 동기 하위 에이전트: 그 안의 도구 호출은 부모 세션 ID와 agent_id로 PreToolUse를 거치고 기록은 sidechain 행으로 남는다.
  agent(subagentType, inner) {
    const agentId = `agent-${this.n + 1}`, side = { sidechain: true, agentId, agentType: subagentType };
    return this.tool("Agent", { subagent_type: subagentType, description: "하위 작업", prompt: "작업하라" }, () => {
      inner({ write: (file, content) => this.write(file, content, side), bash: (cmd) => this.bash(cmd, side), read: (file) => this.read(file, side) });
      return { out: `작업을 마쳤습니다.\nagentId: ${agentId}`, isError: false, toolUseResult: { status: "completed", agentId } };
    });
  }
  verify(claim) {
    let text = "";
    const r = this.tool("mcp__plugin_hstack_gate__verify_completion", claim, (pre) => {
      const out = this.mcp.callTool("verify_completion", { ...claim, ...(pre?.hookSpecificOutput?.updatedInput ?? {}) });
      text = out.content[0].text;
      return { out: text, isError: Boolean(out.isError) };
    });
    const last = (() => { try { return JSON.parse(text.trimEnd().split("\n").pop()); } catch { return null; } })();
    return { passed: last?.passed === true, rules: (last?.violations ?? []).map((v) => v.rule), text, denied: r.res.isError && !text };
  }
  stop(extra = {}) { return this.hook("Stop", { stop_hook_active: false, ...extra }); }
}
export const claimFor = (modified, command, extra = {}) => ({
  modified_files: modified, inspected_files: modified, verification_runs: [{ command, outcome: "pass" }], unverified_scope: [], self_assessment: "수정 후 검증 명령 통과를 확인했다", ...extra,
});
