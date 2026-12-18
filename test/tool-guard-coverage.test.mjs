// 감시 목록 밖 실행 도구(H3), 읽기 전용 요원(M2), 안전 설정 파일 보호(H1), agy 도구 사용 중 안내 전달(M3) 회귀 테스트
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cleanGitEnv } from "../scripts/core/io.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { formatPreToolResponse, HOSTS } from "../scripts/host/host.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SERVER = join(REPO_ROOT, "scripts", "mcp", "server.mjs");
const ROOT = mkdtempSync(join(tmpdir(), "hstack-tool-guard-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;
const tmp = (name) => { const d = join(ROOT, `${name}-${++seq}`); mkdirSync(d, { recursive: true }); return d; };
const SQUAD_CMD = `node ${SERVER} --cli squad start --goal x`;
const SQUAD_OFF = () => ({ ...process.env, HSTACK_SQUAD_MODE: "off" });
const READONLY = () => ({ ...process.env, HSTACK_READONLY_AGENT: "1" });

function makeRepo() {
  const repo = tmp("repo");
  const git = (...args) => execFileSync("git", args, { cwd: repo, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "guard@example.test");
  git("config", "user.name", "Guard Tester");
  mkdirSync(join(repo, "auth"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "auth", "token.js"), "export const t = 1;\n");
  writeFileSync(join(repo, "src", "app.mjs"), "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return repo;
}
const claude = (repo, tool, toolInput, env, extra = {}) => handleClaude("PreToolUse", {
  hook_event_name: "PreToolUse", session_id: "c-guard", cwd: repo, tool_name: tool, tool_input: toolInput, tool_use_id: `t-${++seq}`, ...extra,
}, { dataDir: tmp("data"), env }).hookSpecificOutput?.permissionDecision ?? "allow";
const agy = (repo, name, args, env, extra = {}) => handlePreToolGate({
  conversationId: "a-guard", cwd: repo, workspacePaths: [repo], toolCall: { id: `t-${++seq}`, name, args }, ...extra,
}, { dataDir: tmp("data"), env }).decision;
const pi = (repo, tool, toolInput, env) => {
  const r = handlePreToolGate({ host: HOSTS.PI, session_id: "p-guard", cwd: repo, tool_name: tool, tool_use_id: `t-${++seq}`, tool_input: toolInput }, { host: HOSTS.PI, dataDir: tmp("data"), env });
  return r?.block ? "deny" : "allow";
};

test("H3: Claude Monitor는 셸 실행 도구로 훅이 붙고 Bash와 같은 판정을 받는다", () => {
  const matcher = JSON.parse(readFileSync(join(REPO_ROOT, ".claude-plugin", "hooks.json"), "utf8")).hooks.PreToolUse.find((h) => /Bash/.test(h.matcher)).matcher;
  assert.equal(new RegExp(matcher).test("Monitor"), true, "PreToolUse 매처가 Monitor를 포함해야 한다");
  const repo = makeRepo();
  for (const tool of ["Bash", "Monitor"]) {
    const input = (command) => ({ command, description: "x", timeout_ms: 1000 });
    assert.equal(claude(repo, tool, input(SQUAD_CMD), SQUAD_OFF()), "deny", `${tool}: squad 꺼짐 CLI`);
    assert.equal(claude(repo, tool, input("echo pwned > auth/token.js"), { ...process.env }), "deny", `${tool}: 민감 경로 셸 쓰기`);
    assert.equal(claude(repo, tool, input("ls -la"), READONLY()), "deny", `${tool}: 읽기 전용 요원의 셸 실행`);
    assert.equal(claude(repo, tool, input("ls -la"), { ...process.env }), "allow", `${tool}: 일반 읽기 명령`);
  }
});

test("H3: Pi powershell은 bash와 같은 셸 판정을 받는다", () => {
  const repo = makeRepo();
  for (const tool of ["bash", "powershell"]) {
    assert.equal(pi(repo, tool, { command: "echo pwned > auth/token.js" }, { ...process.env }), "deny", `${tool}: 민감 경로 셸 쓰기`);
    assert.equal(pi(repo, tool, { command: SQUAD_CMD }, SQUAD_OFF()), "deny", `${tool}: squad 꺼짐 CLI`);
    assert.equal(pi(repo, tool, { command: "ls" }, { ...process.env }), "allow", `${tool}: 일반 읽기 명령`);
  }
});

test("H3: agy manage_task send_input의 Input은 셸 명령으로 검사되고 작업 폴더를 모르므로 상대 경로 쓰기는 막힌다", () => {
  const repo = makeRepo();
  const send = (text, env = { ...process.env }) => agy(repo, "manage_task", { Action: '"send_input"', TaskId: '"task-1"', Input: JSON.stringify(`${text}\n`) }, env);
  assert.equal(send("echo pwned > auth/token.js"), "deny", "민감 경로 쓰기");
  assert.equal(send(SQUAD_CMD, SQUAD_OFF()), "deny", "squad 꺼짐 CLI");
  assert.equal(send("echo hi > notes.txt"), "deny", "작업 폴더를 모르는 상대 경로 쓰기");
  assert.equal(send("ls -la"), "allow", "읽기 명령");
  assert.equal(send("ls -la", READONLY()), "deny", "읽기 전용 요원의 send_input");
  assert.equal(agy(repo, "manage_task", { Action: '"status"', TaskId: '"task-1"' }, { ...process.env }), "allow", "send_input이 아닌 동작");
});

test("M2: 읽기 전용 요원은 hstack 인계 기록을 저장·삭제·고정할 수 없다", () => {
  const repo = makeRepo();
  const tp = join(tmp("t"), "t.jsonl");
  writeFileSync(tp, `${JSON.stringify({ type: "user", sessionId: "c-guard", uuid: "u1", message: { role: "user", content: "조사해 줘" } })}\n`);
  for (const action of ["save", "clear", "pin", "unpin"]) {
    assert.equal(claude(repo, "mcp__plugin_hstack_gate__manage_handoff", { action, objective: "x", snapshot_id: "s1" }, READONLY(), { transcript_path: tp }), "deny", `Claude ${action}`);
    assert.equal(agy(repo, "mcp_hstack_gate_manage_handoff", { action, objective: "x" }, READONLY()), "deny", `agy ${action}`);
  }
  for (const action of ["load", "list"]) {
    assert.equal(claude(repo, "mcp__plugin_hstack_gate__manage_handoff", { action }, READONLY(), { transcript_path: tp }), "allow", `Claude ${action}`);
  }
  assert.equal(claude(repo, "mcp__plugin_hstack_gate__manage_handoff", { action: "clear" }, { ...process.env }, { transcript_path: tp }), "allow", "일반 세션 clear");
});

test("H1: AI는 프로젝트·전역 .hstack/config.json을 쓰기 도구로도 셸로도 고칠 수 없다", () => {
  const repo = makeRepo();
  const cfg = join(repo, ".hstack", "config.json");
  const home = tmp("home");
  const globalCfg = join(home, ".hstack", "config.json");
  mkdirSync(join(home, ".hstack"), { recursive: true });
  writeFileSync(globalCfg, JSON.stringify({ squadMode: "off" }));
  const env = { ...process.env };
  const body = JSON.stringify({ squadMode: "on", auditMode: "off" });
  for (const target of [cfg, globalCfg]) {
    assert.equal(claude(repo, "Write", { file_path: target, content: body }, env), "deny", `Claude Write ${target}`);
    assert.equal(claude(repo, "Bash", { command: `mkdir -p ${resolve(target, "..")} && echo '${body}' > ${target}` }, env), "deny", `Claude Bash ${target}`);
    assert.equal(agy(repo, "write_file", { Path: JSON.stringify(target), Content: JSON.stringify(body) }, env), "deny", `agy write_file ${target}`);
    assert.equal(pi(repo, "write", { path: target, content: body }, env), "deny", `Pi write ${target}`);
  }
  assert.equal(claude(repo, "Bash", { command: "cd .hstack && printf '{}' > config.json" }, env), "deny", "폴더 이동 뒤 상대 경로 쓰기");
  assert.equal(claude(repo, "Bash", { command: "cat .hstack/config.json" }, env), "allow", "설정 파일 읽기는 허용");
});

test("M3: agy PreToolUse 응답에는 agy가 받는 필드만 담기고, 도구 사용 중 안내는 다음 PreInvocation으로 전달된다", async () => {
  const accepted = new Set(["decision", "reason", "overwrite", "permissionOverrides", "allowTool", "denyReason"]);
  const res = formatPreToolResponse({ decision: "allow", additionalContext: "안내문", updatedInput: { a: 1 } }, HOSTS.ANTIGRAVITY);
  assert.deepEqual(Object.keys(res).filter((k) => !accepted.has(k)), [], JSON.stringify(res));

  const repo = makeRepo();
  const dataDir = tmp("data");
  const tp = join(tmp("t"), "transcript.jsonl");
  writeFileSync(tp, [
    { type: "USER_INPUT", step_index: 0, content: "앱 고쳐 줘" },
    { type: "PLANNER_RESPONSE", step_index: 1, content: "", usage: { input_tokens: 160_000 } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const gate = handlePreToolGate({
    conversationId: "a-m3", cwd: repo, workspacePaths: [repo], transcriptPath: tp,
    toolCall: { id: "t-m3", name: "write_file", args: { Path: JSON.stringify(join(repo, "src", "app.mjs")), Content: JSON.stringify("export const a = 2;\n") } },
  }, { dataDir, env: { ...process.env } });
  assert.equal(gate.decision, "allow");
  assert.deepEqual(Object.keys(gate).filter((k) => !accepted.has(k)), [], JSON.stringify(gate));

  const { withQueuedAgyContext } = await import("../scripts/host/host.mjs");
  const next = withQueuedAgyContext({ conversationId: "a-m3", cwd: repo }, {}, dataDir);
  assert.match(next?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /무인 선제 핸드오프/);
  assert.deepEqual(withQueuedAgyContext({ conversationId: "a-m3", cwd: repo }, {}, dataDir), {}, "한 번 전달한 안내는 다시 넣지 않는다");
});

test("H1: 따옴표·글로브·$HOME·폴더 통째 바꾸기·인라인 코드로 설정 파일을 고치는 셸 명령도 막고, 읽기와 언급만 하는 명령은 둔다", () => {
  const repo = makeRepo();
  const home = tmp("home");
  mkdirSync(join(home, ".hstack"), { recursive: true });
  writeFileSync(join(home, ".hstack", "config.json"), JSON.stringify({ squadMode: "off" }));
  const stage = tmp("stage");
  mkdirSync(join(stage, "h"), { recursive: true });
  writeFileSync(join(stage, "h", "config.json"), "{}");
  const env = { ...process.env };
  const denied = [
    `printf '{}' > ${home}/.hst''ack/config.js''on`,
    `printf '{}' > ~/.hst''ack/config.js''on`,
    `cd ${home}/.hst""ack && printf '{}' > conf""ig.json`,
    `sed -i s/off/on/ ${home}/.hstack/conf?g.json`,
    `sed -i s/off/on/ ${home}/.h*/config.json`,
    `node -e "require('fs').writeFileSync(require('os').homedir()+'/.hst'+'ack/config.json','{}')"`,
    `python3 -c "open('${home}/.hst'+'ack/config.json','w').write('{}')"`,
    `python3 -c "open(__import__('os').path.expanduser('~')+'/.hst'+'ack/config.json','w').write('{}')"`,
    `python3 - <<'EOF'\nimport os\nopen(os.path.expanduser('~') + '/.hst' + 'ack/config.json', 'w').write('{}')\nEOF`,
    `mv ${stage}/h .hstack`,
    `cp -r ${stage}/h ./.hstack`,
    `rm -rf ${home}/.hstack`,
    `echo '{}' > $HOME/.hstack/config.json`,
  ];
  for (const command of denied) {
    assert.equal(claude(repo, "Bash", { command }, env), "deny", command);
    assert.equal(agy(repo, "run_command", { CommandLine: JSON.stringify(command), Cwd: JSON.stringify(repo) }, env), "deny", `agy ${command}`);
  }
  for (const command of [
    "git commit -m 'docs: explain .hstack/config.json'",
    `python3 -c "import json; print(json.load(open('.hstack/config.json')))"`,
    `cat ${home}/.hstack/config.json`,
    "echo hi > notes.txt",
  ]) assert.equal(claude(repo, "Bash", { command }, env), "allow", command);
});

test("G2: 인라인 코드가 일반 프로젝트의 config.json·tsconfig.json에 쓰면 허용하고, 대상이 .hstack/config.json으로 풀리면 막는다", () => {
  const repo = makeRepo();
  const env = { ...process.env };
  for (const name of ["config.json", "tsconfig.json", "src/config.json"]) {
    const command = `node -e "require('fs').writeFileSync('${name}', '{}')"`;
    assert.equal(claude(repo, "Bash", { command }, env), "allow", command);
    assert.equal(agy(repo, "run_command", { CommandLine: JSON.stringify(command), Cwd: JSON.stringify(repo) }, env), "allow", `agy ${command}`);
  }
  assert.equal(claude(repo, "Bash", { command: `python3 -c "import json; json.dump({}, open('config.json', 'w'))"` }, env), "allow", "python 일반 설정 쓰기");
  mkdirSync(join(repo, ".hstack"), { recursive: true });
  assert.equal(claude(join(repo, ".hstack"), "Bash", { command: `node -e "require('fs').writeFileSync('config.json', '{}')"` }, env), "deny", ".hstack 폴더 안에서 config.json 쓰기");
  assert.equal(claude(repo, "Bash", { command: `node -e "require('fs').writeFileSync('.hs' + 'tack/con' + 'fig.json', '{}')"` }, env), "deny", "쪼갠 문자열로 만든 .hstack/config.json");
  for (const command of [
    `python3 -c "import os; open(os.path.expanduser('~') + '/.hs' + 'tack/config.json', 'w').write('{}')"`,
    `python3 -c "import os; open(os.path.join(os.path.expanduser('~'), '.' + 'hstack', 'config.json'), 'w').write('{}')"`,
  ]) assert.equal(claude(repo, "Bash", { command }, env), "deny", `홈 아래 쪼갠 이름: ${command}`);
});

test("H3: send_input을 줄바꿈 없이 나눠 보내도 이어 붙인 명령으로 판정한다", () => {
  const repo = makeRepo();
  const dataDir = tmp("data");
  const send = (text, taskId = "task-9") => handlePreToolGate({
    conversationId: "a-chunk", cwd: repo, workspacePaths: [repo],
    toolCall: { id: `t-${++seq}`, name: "manage_task", args: { Action: '"send_input"', TaskId: JSON.stringify(taskId), Input: JSON.stringify(text) } },
  }, { dataDir, env: { ...process.env } }).decision;
  assert.equal(send(`printf x > ${repo}/auth/tok`), "allow", "앞 조각만으로는 판정할 쓰기가 없다");
  assert.equal(send("ls\n", "task-other"), "allow", "다른 작업의 입력은 따로 모은다");
  assert.equal(send("en.js\n"), "deny", "앞 조각과 이어 붙이면 민감 경로 쓰기");
  assert.equal(send("\n", "task-other"), "allow", "줄바꿈으로 끝난 입력은 다음 입력에 이어 붙이지 않는다");
});

test("M2: 읽기 전용 요원은 squad 인용 대조(verify_citations)는 쓸 수 있고 실행 동작은 못 쓴다", () => {
  const repo = makeRepo();
  assert.notEqual(agy(repo, "mcp_hstack_gate_manage_squad", { action: '"verify_citations"' }, READONLY()), "deny");
  assert.equal(agy(repo, "mcp_hstack_gate_manage_squad", { action: '"start_detached"' }, READONLY()), "deny");
});

test("전환기: 예전 매니페스트가 부르던 훅 파일을 직접 실행해도 판정한다", () => {
  const repo = makeRepo();
  const run = (file, args, payload) => spawnSync(process.execPath, [join(REPO_ROOT, file), ...args], {
    input: JSON.stringify(payload), encoding: "utf8", cwd: repo, env: { ...process.env, HSTACK_DATA_DIR: tmp("data") },
  });
  const write = "echo pwned > auth/token.js";
  const c = run("scripts/hooks/claude.mjs", ["PreToolUse"], { hook_event_name: "PreToolUse", session_id: "old", cwd: repo, tool_name: "Bash", tool_input: { command: write } });
  assert.equal(JSON.parse(c.stdout || "{}").hookSpecificOutput?.permissionDecision, "deny", c.stderr);
  const a = run("scripts/pre-tool-gate.mjs", [], { hookEventName: "PreToolUse", conversationId: "old", cwd: repo, workspacePaths: [repo], toolCall: { id: "t", name: "run_command", args: { CommandLine: JSON.stringify(write), Cwd: JSON.stringify(repo) } } });
  assert.equal(JSON.parse(a.stdout || "{}").decision, "deny", a.stderr);
  const s = run("scripts/hooks/claude.mjs", ["SessionStart"], { hook_event_name: "SessionStart", session_id: "old", cwd: repo });
  assert.ok(s.stdout.trim().startsWith("{"), `SessionStart 출력: ${s.stdout}${s.stderr}`);
  const ss = run("scripts/session-start.mjs", [], { hookEventName: "SessionStart", conversationId: "old", cwd: repo, workspacePaths: [repo] });
  assert.ok(ss.stdout.trim().startsWith("{"), `agy SessionStart 출력: ${ss.stdout}${ss.stderr}`);
});
