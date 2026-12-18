// 회귀(H4): 거버넌스 모듈 하나가 깨지거나 처리기가 예외를 던져도 세 호스트의 훅 진입이 닫힌 상태로 실패한다.
// 호스트가 실제로 부르는 방식대로 매니페스트에서 명령을 읽어 실행한다.
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const ROOT = mkdtempSync(join(tmpdir(), "hstack-hook-entry-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));

const PLUGIN_ITEMS = ["package.json", "hooks.json", ".claude-plugin", "pi", "scripts"];
function copyPlugin(name) {
  const dst = join(ROOT, name);
  for (const it of PLUGIN_ITEMS) cpSync(join(REPO_ROOT, it), join(dst, it), { recursive: true });
  return dst;
}
const BROKEN = copyPlugin("broken");
appendFileSync(join(BROKEN, "scripts/governance/decide-gate.mjs"), "\nexport const broken = ;\n");
const THROWING = copyPlugin("throwing");
writeFileSync(join(THROWING, "scripts/pre-tool-gate.mjs"), 'export function handlePreToolGate() { throw new Error("boom"); }\n');
writeFileSync(join(THROWING, "scripts/stop.mjs"), 'export function handleStop() { throw new Error("boom"); }\n');

const HOME = join(ROOT, "home");
const WS = join(ROOT, "ws");
mkdirSync(join(WS, "auth"), { recursive: true });
writeFileSync(join(WS, "auth/token.js"), "export const t = 1;\n");
const ENV = {
  PATH: process.env.PATH, HOME, LANG: "C.UTF-8", HSTACK_NO_DEFAULT_NATIVE_BIN: "1",
  HSTACK_DATA_DIR: join(ROOT, "data"), CLAUDE_CONFIG_DIR: join(HOME, ".claude"),
  AGY_CONFIG_DIR: join(HOME, ".gemini/config"), PI_CODING_AGENT_DIR: join(HOME, ".pi/agent"),
};
mkdirSync(HOME, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: WS, env: ENV });

const SENSITIVE = "echo x > auth/token.js";
const pickGroup = (groups, toolName) => groups.find((g) => !g.matcher || new RegExp(g.matcher).test(toolName ?? ""));
const runShell = (command, input, cwd, extraEnv = {}) => {
  const r = spawnSync("/bin/sh", ["-c", command], { input, cwd, env: { ...ENV, ...extraEnv }, encoding: "utf8", timeout: 60_000 });
  return { status: r.status, out: String(r.stdout ?? "").trim(), err: String(r.stderr ?? "") };
};

function runClaude(root, event, payload) {
  const groups = JSON.parse(readFileSync(join(root, ".claude-plugin/hooks.json"), "utf8")).hooks[event];
  const command = pickGroup(groups, payload.tool_name).hooks[0].command.replaceAll("${CLAUDE_PLUGIN_ROOT}", root);
  return runShell(command, JSON.stringify({ hook_event_name: event, session_id: "s1", cwd: WS, ...payload }), WS, { CLAUDE_PLUGIN_ROOT: root });
}
function runAgy(root, event, payload) {
  const entries = JSON.parse(readFileSync(join(root, "hooks.json"), "utf8"))["hstack-guard"][event];
  const entry = pickGroup(entries, payload.toolCall?.name);
  const command = (entry.hooks ? entry.hooks[0] : entry).command;
  return runShell(command, JSON.stringify({ conversationId: "a1", cwd: WS, workspacePaths: [WS], ...payload }), root);
}
const claudeBash = { tool_name: "Bash", tool_input: { command: SENSITIVE } };
const agyRun = { toolCall: { id: "t1", name: "run_command", args: { CommandLine: SENSITIVE, Cwd: WS } } };
const agyUi = { toolCall: { id: "t2", name: "update_steps", args: { Steps: [{ title: "Fixing it" }] } } };
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

function makeFakePi() {
  const handlers = new Map(), tools = [], notes = [];
  const pi = {
    on(ev, fn) { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev).push(fn); },
    registerTool(def) { tools.push(def.name); },
    registerCommand() {},
    appendEntry() {},
    sendMessage() {},
    getThinkingLevel() { return "medium"; },
  };
  const ctx = {
    cwd: WS,
    ui: { notify: (msg, level) => notes.push({ msg, level }), setStatus() {} },
    sessionManager: { getSessionId: () => "p1", getSessionFile: () => null, getEntries: () => [] },
  };
  const fire = async (ev, event) => {
    let res;
    for (const fn of handlers.get(ev) ?? []) { res = await fn(event, ctx); if (res?.block) break; }
    return res;
  };
  return { pi, fire, tools, notes };
}
async function loadPi(root) {
  const fake = makeFakePi();
  const mod = await import(pathToFileURL(join(root, "pi/index.js")).href);
  await mod.default(fake.pi);
  return fake;
}

test("H4-1: 모듈이 깨진 사본에서 Claude PreToolUse는 exit 2로 막고 나머지 이벤트는 {}로 지나간다", () => {
  const pre = runClaude(BROKEN, "PreToolUse", claudeBash);
  assert.equal(pre.status, 2, JSON.stringify(pre));
  assert.match(pre.err, /\[hstack:훅로드실패차단\]/);
  for (const [event, payload] of [["SessionStart", {}], ["UserPromptSubmit", { prompt: "안녕" }], ["Stop", {}]]) {
    const r = runClaude(BROKEN, event, payload);
    assert.equal(r.status, 0, `${event}: ${JSON.stringify(r)}`);
    assert.equal(r.out, "{}", `${event}: ${JSON.stringify(r)}`);
  }
});

test("H4-2: 모듈이 깨진 사본에서 Antigravity 도구 전 훅 둘은 deny, 나머지 이벤트는 {}로 지나간다", () => {
  for (const payload of [agyRun, agyUi]) {
    const r = runAgy(BROKEN, "PreToolUse", payload);
    assert.equal(r.status, 0, JSON.stringify(r));
    const out = parse(r.out);
    assert.equal(out?.decision, "deny", `${payload.toolCall.name}: ${JSON.stringify(r)}`);
    assert.match(out.reason, /\[hstack:훅로드실패차단\]/);
  }
  for (const event of ["SessionStart", "PreInvocation", "PostInvocation", "Stop"]) {
    const r = runAgy(BROKEN, event, {});
    assert.equal(r.status, 0, `${event}: ${JSON.stringify(r)}`);
    assert.equal(r.out, "{}", `${event}: ${JSON.stringify(r)}`);
  }
});

test("H4-3: 모듈이 깨진 사본의 Pi 확장은 읽기 전용 도구만 허용하고 세션 시작 때 한 번 알린다", async () => {
  const fake = await loadPi(BROKEN);
  const bash = await fake.fire("tool_call", { type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command: SENSITIVE } });
  assert.equal(bash?.block, true, JSON.stringify(bash));
  assert.match(bash.reason, /\[hstack:훅로드실패차단\]/);
  for (const toolName of ["write", "edit", "powershell"]) {
    assert.equal((await fake.fire("tool_call", { type: "tool_call", toolCallId: "t2", toolName, input: {} }))?.block, true, toolName);
  }
  for (const toolName of ["read", "grep", "find", "ls"]) {
    assert.equal((await fake.fire("tool_call", { type: "tool_call", toolCallId: "t3", toolName, input: {} }))?.block, undefined, toolName);
  }
  await fake.fire("session_start", { type: "session_start", reason: "startup" });
  await fake.fire("session_start", { type: "session_start", reason: "reload" });
  assert.equal(fake.notes.length, 1, JSON.stringify(fake.notes));
  assert.match(fake.notes[0].msg, /\[hstack:훅로드실패차단\]/);
});

test("H4-4: 처리기가 예외를 던지면 도구 전 훅은 막고 Stop은 {}로 지나간다", () => {
  const pre = runClaude(THROWING, "PreToolUse", claudeBash);
  assert.equal(pre.status, 2, JSON.stringify(pre));
  assert.match(pre.err, /\[hstack:훅오류차단\]/);
  const stop = runClaude(THROWING, "Stop", {});
  assert.equal(stop.status, 0, JSON.stringify(stop));
  assert.equal(stop.out, "{}");
  const agy = parse(runAgy(THROWING, "PreToolUse", agyRun).out);
  assert.equal(agy?.decision, "deny", JSON.stringify(agy));
  assert.match(agy.reason, /\[hstack:훅오류차단\]/);
  const agyStop = runAgy(THROWING, "Stop", {});
  assert.equal(agyStop.out, "{}", JSON.stringify(agyStop));
});

test("H4-5: 멀쩡한 체크아웃은 세 호스트 모두 민감 경로 셸 쓰기를 그대로 막는다", async () => {
  const claude = runClaude(REPO_ROOT, "PreToolUse", claudeBash);
  assert.equal(claude.status, 0, JSON.stringify(claude));
  assert.equal(parse(claude.out)?.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(claude));
  const agy = runAgy(REPO_ROOT, "PreToolUse", agyRun);
  assert.equal(parse(agy.out)?.decision, "deny", JSON.stringify(agy));
  const prevData = process.env.HSTACK_DATA_DIR, prevHost = process.env.HSTACK_HOST;
  process.env.HSTACK_DATA_DIR = join(ROOT, "pi-data");
  try {
    const fake = await loadPi(REPO_ROOT);
    assert.ok(fake.tools.includes("verify_completion"), JSON.stringify(fake.tools));
    const bash = await fake.fire("tool_call", { type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command: SENSITIVE } });
    assert.equal(bash?.block, true, JSON.stringify(bash));
    assert.doesNotMatch(bash.reason, /훅로드실패차단/);
  } finally {
    if (prevData === undefined) delete process.env.HSTACK_DATA_DIR; else process.env.HSTACK_DATA_DIR = prevData;
    if (prevHost === undefined) delete process.env.HSTACK_HOST; else process.env.HSTACK_HOST = prevHost;
  }
});
