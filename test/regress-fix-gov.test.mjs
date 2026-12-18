// 감사 회귀: L4 거버넌스·게이트·핸드오프·MCP 서버 결함 수정 검증 (AG-01~05, 08~10, 12~13, HOOKS-05, MANIFEST-04)
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanGitEnv } from "../scripts/core/io.mjs";
import * as constants from "../scripts/governance/constants.mjs";
import { decideVerificationGate } from "../scripts/governance/decide-gate.mjs";
import { classifyCommand, isStrictlyReadOnlyShell, readTurnLedger } from "../scripts/governance/fact-ledger.mjs";
import { loadHandoffSnapshot, saveHandoffSnapshot } from "../scripts/governance/handoff-store.mjs";
import * as nativeHarness from "../scripts/governance/native-harness.mjs";
import * as treeReceipt from "../scripts/governance/tree-receipt.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { handleStop } from "../scripts/stop.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "scripts/mcp/server.mjs");
const TEST_CMD = "node --test test/app.test.mjs";
const jl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const tmp = (p) => mkdtempSync(join(tmpdir(), `hstack-regress-gov-${p}-`));

function makeRepo(prefix) {
  const dir = tmp(prefix);
  const git = (args) => execFileSync("git", args, { cwd: dir, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "t@example.test"]);
  git(["config", "user.name", "Tester"]);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test" } }) + "\n");
  writeFileSync(join(dir, "src/app.mjs"), "export const add = (a, b) => a + b;\n");
  writeFileSync(join(dir, "test/app.test.mjs"), 'import test from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/app.mjs"; test("add", () => assert.equal(add(1, 2), 3));\n');
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  return { dir, git };
}
const baseRows = () => [
  { step_index: 0, type: "USER_INPUT", content: "add 고쳐 줘" },
  { step_index: 1, type: "PLANNER_RESPONSE", content: "읽기", tool_calls: [{ id: "r1", name: "read_file", args: { Path: "src/app.mjs" } }] },
  { step_index: 2, type: "GENERIC", tool_call_id: "r1", status: "DONE", content: "ok" },
  { step_index: 3, type: "PLANNER_RESPONSE", content: "수정", tool_calls: [{ id: "w1", name: "edit_file", args: { Path: "src/app.mjs", Target: "a + b", Replacement: "Number(a) + Number(b)" } }] },
  { step_index: 4, type: "GENERIC", tool_call_id: "w1", status: "DONE", content: "ok" },
];
const FIXED_APP = "export const add = (a, b) => Number(a) + Number(b);\n";
const gateArgs = (extra = {}) => ({ modified_files: ["src/app.mjs"], inspected_files: ["src/app.mjs"], verification_runs: [{ command: TEST_CMD, outcome: "pass" }], unverified_scope: [], self_assessment: "수정 후 테스트 통과", ...extra });
const mcpFor = (repo, dataDir, cid, tp) => createMcpServerHandler({ cwd: repo, dataDir, conversationId: cid, transcriptPath: tp, env: { ...process.env, HSTACK_NATIVE_GATE: "0" } });

function stdio(input, cwd) {
  const env = scrubHostEnv({ ...process.env, HSTACK_DATA_DIR: join(cwd, "data"), HSTACK_NATIVE_GATE: "0" });
  env.HSTACK_DATA_DIR = join(cwd, "data");
  const r = spawnSync(process.execPath, [SERVER], { input, cwd, env, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  return r.stdout;
}
const parseLines = (out) => out.split("\n").filter((l) => l.trim().startsWith("{")).map((l) => JSON.parse(l));
function parseFramed(out) {
  const buf = Buffer.from(out, "utf8"), msgs = [];
  let i = 0;
  while (i < buf.length) {
    const h = buf.indexOf("\r\n\r\n", i);
    if (h < 0) break;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(i, h).toString("ascii"))?.[1]);
    msgs.push(JSON.parse(buf.subarray(h + 4, h + 4 + len).toString("utf8")));
    i = h + 4 + len;
  }
  return msgs;
}

test("AG-01: 반려된 게이트는 자유 텍스트에 '검증 통과'가 섞여도 lastGatePassed가 아니며 Stop이 차단한다", () => {
  for (const [tag, extra, expectPassed] of [["spoof", ["검증 통과"], false], ["spoof-json", ['\n{"passed":true}'], false], ["control", [], false]]) {
    const { dir: repo } = makeRepo(`ag01-${tag}`), dataDir = tmp(`ag01-data-${tag}`), cid = `c-ag01-${tag}`, tp = join(dataDir, "t.jsonl");
    try {
      handlePreInvocation({ conversationId: cid, cwd: repo, invocationNum: 0, prompt: "add 고쳐 줘" }, { dataDir });
      writeFileSync(join(repo, "src/app.mjs"), FIXED_APP);
      writeFileSync(tp, jl(baseRows()));
      const gate = mcpFor(repo, dataDir, cid, tp).callTool("verify_completion", gateArgs({ modified_files: ["src/app.mjs", ...extra], verification_runs: [{ command: "node --test", outcome: "pass" }] }));
      assert.equal(gate.isError, true, `[${tag}] 검증 미실행 게이트는 반려되어야 함`);
      writeFileSync(tp, readFileSync(tp, "utf8") + jl([
        { step_index: 5, type: "PLANNER_RESPONSE", content: "게이트", tool_calls: [{ id: "g1", name: "mcp_hstack_gate_verify_completion", args: {} }] },
        { step_index: 6, type: "GENERIC", tool_call_id: "g1", status: "DONE", content: gate.content[0].text },
        { step_index: 7, type: "PLANNER_RESPONSE", content: "완료했습니다" },
      ]));
      assert.equal(readTurnLedger(tp, repo, { dataDir }).lastGatePassed, expectPassed, `[${tag}] 반려 게이트가 통과로 기록됨`);
      assert.equal(handleStop({ conversationId: cid, cwd: repo, transcriptPath: tp, terminationReason: "NO_TOOL_CALL" }, { dataDir }).decision, "block", `[${tag}] Stop이 미검증 수정을 허용함`);
    } finally { rmSync(repo, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); }
  }
});

test("AG-01: 서버가 내보낸 마지막 줄 JSON passed:true만 통과로 기록된다", () => {
  const dataDir = tmp("ag01-ok"), tp = join(dataDir, "t.jsonl");
  try {
    const row = (content) => jl([
      { step_index: 0, type: "USER_INPUT", content: "x" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "게이트", tool_calls: [{ id: "g1", name: "mcp_hstack_gate_verify_completion", args: {} }] },
      { step_index: 2, type: "GENERIC", tool_call_id: "g1", status: "DONE", content },
    ]);
    writeFileSync(tp, row('[완료 검증 통과] 위험 등급 TIER_2\n{"passed":true,"tier":"TIER_2","violations":[]}'));
    assert.equal(readTurnLedger(tp, dataDir, { dataDir }).lastGatePassed, true);
    writeFileSync(tp, row('[완료 검증 반려] 위반 1건:\n- [R3] "passed": true 검증 통과\n{"passed":false,"tier":"TIER_2","violations":[]}'));
    assert.equal(readTurnLedger(tp, dataDir, { dataDir }).lastGatePassed, false);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("AG-02: 구문 검사만으로 검증한 주장은 테스트 인프라가 있으면 decideVerificationGate에서 R8로 반려된다", () => {
  const ledger = { available: true, host: "antigravity", cwd: "/r", modifiedFiles: ["src/app.mjs"], inspectedFiles: ["src/app.mjs"], verificationCommands: [{ command: "node --check src/app.mjs", stepIndex: 5, outcome: "pass" }], failedVerifyCommands: [], destructiveSignals: [], lastWriteStepIndex: 3, lastVerifyStepIndex: 5, lastFailedVerifyStepIndex: -1 };
  const claim = (command) => ({ modified_files: ["src/app.mjs"], inspected_files: ["src/app.mjs"], verification_runs: [{ command, outcome: "pass" }], unverified_scope: [], self_assessment: "수정 후 검증 완료" });
  const infra = { detected: true, runners: ["node --test"] };
  const syn = decideVerificationGate({ claim: claim("node --check src/app.mjs"), ledger, gitLedger: { available: true, gitRoot: "/r", allDirtyFiles: ["src/app.mjs"] }, testInfra: infra });
  assert.ok(syn.violations.some((v) => v.rule === "R8"), JSON.stringify(syn.violations));
  const real = decideVerificationGate({ claim: claim("node --test"), ledger: { ...ledger, verificationCommands: [{ command: "node --test", stepIndex: 5, outcome: "pass" }] }, gitLedger: { available: true, gitRoot: "/r", allDirtyFiles: ["src/app.mjs"] }, testInfra: infra });
  assert.ok(!real.violations.some((v) => v.rule === "R8"), JSON.stringify(real.violations));
  const noInfra = decideVerificationGate({ claim: claim("node --check src/app.mjs"), ledger, gitLedger: { available: true, gitRoot: "/r", allDirtyFiles: ["src/app.mjs"] }, testInfra: { detected: false, runners: [] } });
  assert.ok(!noInfra.violations.some((v) => v.rule === "R8"));
});

test("AG-02: MCP verify_completion도 node --check만 실행한 주장을 R8로 반려한다", () => {
  const { dir: repo } = makeRepo("ag02"), dataDir = tmp("ag02-data"), cid = "c-ag02", tp = join(dataDir, "t.jsonl"), CHK = "node --check src/app.mjs";
  try {
    handlePreInvocation({ conversationId: cid, cwd: repo, invocationNum: 0, prompt: "add 고쳐 줘" }, { dataDir });
    writeFileSync(join(repo, "src/app.mjs"), FIXED_APP);
    handlePreToolGate({ conversationId: cid, cwd: repo, transcriptPath: tp, stepIdx: 5, toolCall: { name: "run_command", args: { CommandLine: CHK } } }, { dataDir });
    writeFileSync(tp, jl([...baseRows(),
      { step_index: 5, type: "PLANNER_RESPONSE", content: "검증", tool_calls: [{ id: "v1", name: "run_command", args: { CommandLine: CHK } }] },
      { step_index: 6, type: "GENERIC", tool_call_id: "v1", status: "DONE", content: "Command exited with code 0.\n" }]));
    const g = mcpFor(repo, dataDir, cid, tp).callTool("verify_completion", gateArgs({ verification_runs: [{ command: CHK, outcome: "pass" }] }));
    assert.equal(g.isError, true, g.content[0].text);
    assert.match(g.content[0].text, /\[R8\]/);
  } finally { rmSync(repo, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); }
});

test("AG-03/04: stdio ping은 빈 result, 잘못된 JSON은 -32700, 알림은 무응답, method 없는 요청은 -32600", () => {
  const cwd = tmp("ag03");
  try {
    const init = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    const out = parseLines(stdio([init, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }), "{not json",
      JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "manage_handoff", arguments: { action: "list" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 7 })].join("\n") + "\n", cwd));
    assert.deepEqual(out.find((m) => m.id === 1), { jsonrpc: "2.0", id: 1, result: {} });
    const pe = out.find((m) => m.error?.code === -32700);
    assert.ok(pe, JSON.stringify(out));
    assert.equal(pe.id, null);
    assert.equal(out.filter((m) => !("id" in m)).length, 0, "알림에 응답함");
    assert.equal(out.find((m) => m.id === 7)?.error?.code, -32600);
    assert.equal(out.length, 4, JSON.stringify(out));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("AG-05: 한도 이내 프레임 두 개를 한 번에 써도 둘 다 응답한다", () => {
  const cwd = tmp("ag05"), MAX = 4 * 1024 * 1024;
  try {
    const frame = (obj) => { const j = JSON.stringify(obj); return `Content-Length: ${Buffer.byteLength(j)}\r\n\r\n${j}`; };
    const mk = (id, size) => { const b = { jsonrpc: "2.0", id, method: "tools/list", params: { pad: "" } }; b.params.pad = "x".repeat(size - Buffer.byteLength(JSON.stringify(b))); return b; };
    const msgs = parseFramed(stdio(frame(mk(1, MAX - 200)) + frame(mk(2, 1000)), cwd));
    assert.ok(msgs.some((m) => m.id === 1 && m.result), JSON.stringify(msgs).slice(0, 300));
    assert.ok(msgs.some((m) => m.id === 2 && m.result), JSON.stringify(msgs).slice(0, 300));
    const line = (id, size) => JSON.stringify(mk(id, size)) + "\n";
    const lm = parseLines(stdio(line(3, MAX - 200) + line(4, 1000), cwd));
    assert.ok(lm.some((m) => m.id === 3 && m.result) && lm.some((m) => m.id === 4 && m.result));
    const over = parseLines(stdio(line(5, MAX + 10) + line(6, 1000), cwd));
    assert.ok(over.some((m) => m.error?.code === -32600) && !over.some((m) => m.id === 5) && over.some((m) => m.id === 6 && m.result), JSON.stringify(over).slice(0, 300));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("AG-08: 문자열 verified_facts 저장 후에도 기본 load가 깨지지 않고 저장된 비배열 기록도 읽는다", () => {
  const { dir: repo } = makeRepo("ag08"), dataDir = tmp("ag08-data");
  try {
    const mcp = createMcpServerHandler({ cwd: repo, dataDir, host: "antigravity", cliMode: true });
    const s = mcp.callTool("manage_handoff", { action: "save", objective: "o", verified_facts: "단일 문자열 팩트", remaining_tasks: "남은 일", open_risks: 7 });
    assert.notEqual(s.isError, true, s.content[0].text);
    const l = mcp.callTool("manage_handoff", { action: "load" });
    assert.notEqual(l.isError, true, l.content[0].text);
    assert.match(l.content[0].text, /- 단일 문자열 팩트/);
    assert.match(l.content[0].text, /- 남은 일/);
    const raw = saveHandoffSnapshot({ cwd: repo, dataDir, objective: "o2", verifiedFacts: ["a"] });
    const find = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) { const r = find(p); if (r) return r; } else if (n === `${raw.snapshotId}.json`) return p; } return null; };
    const file = find(dataDir), rec = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...rec, verifiedFacts: "옛 문자열", remainingTasks: { x: 1 }, openRisks: null }));
    const l2 = loadHandoffSnapshot({ cwd: repo, dataDir, snapshotId: raw.snapshotId });
    assert.equal(l2.ok, true);
    assert.match(l2.formattedText, /- 옛 문자열/);
  } finally { rmSync(repo, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); }
});

test("AG-09: 변경 파일이 200개를 넘어도 저장 직후 load는 treeDrift가 없고 실제 변경은 감지한다", () => {
  const { dir: repo } = makeRepo("ag09"), dataDir = tmp("ag09-data");
  try {
    mkdirSync(join(repo, "gen"));
    for (let i = 0; i < 250; i++) writeFileSync(join(repo, "gen", `f${String(i).padStart(4, "0")}.txt`), "x\n");
    const s = saveHandoffSnapshot({ cwd: repo, dataDir, objective: "o" });
    assert.equal(s.record.machineEvidence.dirtyFilesTruncated, true);
    assert.equal(loadHandoffSnapshot({ cwd: repo, dataDir, snapshotId: s.snapshotId }).treeDrift, false);
    rmSync(join(repo, "gen", "f0000.txt"));
    writeFileSync(join(repo, "gen", "zz-new.txt"), "x\n");
    assert.equal(loadHandoffSnapshot({ cwd: repo, dataDir, snapshotId: s.snapshotId }).treeDrift, true);
  } finally { rmSync(repo, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); }
});

test("AG-10: git grep -O/--open-files-in-pager는 쓰기 위험으로 분류되고 Stop이 추적 파일 변경을 차단한다", () => {
  for (const c of ["git grep -Ocat x", 'git grep -O"sort -o src/app.mjs" add -- src/app.mjs', "git grep --open-files-in-pager=vim x", "git grep -nOless x", "git -C . grep --open x"]) {
    assert.equal(classifyCommand(c), "mutation", c);
    assert.equal(isStrictlyReadOnlyShell(c), false, c);
  }
  for (const c of ["git grep -n -o foo", "git grep -i add", "git log --oneline"]) assert.equal(classifyCommand(c), "readonly", c);
  const { dir: repo, git } = makeRepo("ag10"), dataDir = tmp("ag10-data"), cid = "c-ag10", tp = join(dataDir, "t.jsonl");
  try {
    writeFileSync(join(repo, "src/app.mjs"), "zzz add\nexport const add = (a, b) => a + b;\n");
    git(["commit", "-qam", "two"]);
    const cmd = 'git grep -O"sort -o src/app.mjs" add -- src/app.mjs';
    handlePreInvocation({ conversationId: cid, cwd: repo, invocationNum: 0, prompt: "add 위치" }, { dataDir });
    handlePreToolGate({ conversationId: cid, cwd: repo, transcriptPath: tp, stepIdx: 3, toolCall: { name: "run_command", args: { CommandLine: cmd } } }, { dataDir });
    spawnSync("sh", ["-c", cmd], { cwd: repo, env: cleanGitEnv(), stdio: "ignore" });
    assert.notEqual(git(["status", "--short"]).trim(), "", "재현 전제: 추적 파일이 바뀌어야 함");
    writeFileSync(tp, jl([
      { step_index: 0, type: "USER_INPUT", content: "add 위치" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "읽기", tool_calls: [{ id: "r1", name: "read_file", args: { Path: "src/app.mjs" } }] },
      { step_index: 2, type: "GENERIC", tool_call_id: "r1", status: "DONE", content: "ok" },
      { step_index: 3, type: "PLANNER_RESPONSE", content: "검색", tool_calls: [{ id: "s1", name: "run_command", args: { CommandLine: cmd } }] },
      { step_index: 4, type: "GENERIC", tool_call_id: "s1", status: "DONE", content: "Command exited with code 0.\nCommand output:\n" },
      { step_index: 5, type: "PLANNER_RESPONSE", content: "src/app.mjs에 있습니다" },
    ]));
    assert.ok(readTurnLedger(tp, repo, { dataDir }).lastWriteStepIndex >= 0);
    assert.equal(handleStop({ conversationId: cid, cwd: repo, transcriptPath: tp, terminationReason: "NO_TOOL_CALL" }, { dataDir }).decision, "block");
  } finally { rmSync(repo, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); }
});

test("AG-12: 읽는 곳 없는 내보내기·필드가 제거되었다", () => {
  assert.equal("WORKFLOW_TOOL_NAMES" in constants, false);
  assert.equal("readTreeReceipt" in treeReceipt, false);
  assert.equal("resolveBucketForModelFamily" in nativeHarness, false);
  assert.doesNotMatch(readFileSync(SERVER, "utf8"), /auditDispatched/);
});

function r6Scenario(tag, after, setup = null) {
  const { dir: repo, git } = makeRepo(`ag13-${tag}`), dataDir = tmp(`ag13-data-${tag}`), cid = `c-ag13-${tag}`, tp = join(dataDir, "t.jsonl");
  try {
    if (setup) setup(repo, git);
    handlePreInvocation({ conversationId: cid, cwd: repo, invocationNum: 0, prompt: "add 고쳐 줘" }, { dataDir });
    writeFileSync(join(repo, "src/app.mjs"), FIXED_APP);
    handlePreToolGate({ conversationId: cid, cwd: repo, transcriptPath: tp, stepIdx: 5, toolCall: { name: "run_command", args: { CommandLine: TEST_CMD } } }, { dataDir });
    const env = scrubHostEnv({ ...process.env }); delete env.NODE_TEST_CONTEXT;
    const t = spawnSync("sh", ["-c", TEST_CMD], { cwd: repo, env });
    assert.equal(t.status, 0);
    const rows = [...baseRows(),
      { step_index: 5, type: "PLANNER_RESPONSE", content: "검증", tool_calls: [{ id: "v1", name: "run_command", args: { CommandLine: TEST_CMD } }] },
      { step_index: 6, type: "GENERIC", tool_call_id: "v1", status: "DONE", content: "Command exited with code 0.\n" }];
    if (after) rows.push(...after(repo));
    writeFileSync(tp, jl(rows));
    const g = mcpFor(repo, dataDir, cid, tp).callTool("verify_completion", gateArgs());
    return { rejected: g.isError === true, r6: /\[R6\]/.test(g.content[0].text), text: g.content[0].text };
  } finally { rmSync(repo, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); }
}
const shellRows = (repo, cmd, id = "i1") => {
  const s = spawnSync("sh", ["-c", cmd], { cwd: repo, encoding: "utf8" });
  return [{ step_index: 7, type: "PLANNER_RESPONSE", content: "확인", tool_calls: [{ id, name: "run_command", args: { CommandLine: cmd } }] },
    { step_index: 8, type: "GENERIC", tool_call_id: id, status: "DONE", content: `Command exited with code ${s.status}.\nCommand output:\n${s.stdout}` }];
};

test("AG-13: 테스트 뒤 조회 전용 셸 명령은 트리가 검증 시점과 같으면 R6로 반려되지 않는다", () => {
  const ctrl = r6Scenario("control", null);
  assert.equal(ctrl.rejected, false, ctrl.text);
  const sed = r6Scenario("sed-n", (repo) => shellRows(repo, "sed -n '1,3p' src/app.mjs"));
  assert.equal(sed.rejected, false, sed.text);
});

test("AG-13: 테스트 뒤 실제 수정(셸·도구)은 계속 R6로 반려된다", () => {
  const shellEdit = r6Scenario("sed-i", (repo) => shellRows(repo, "sed -i 's/Number(b)/Number(b) + 0/' src/app.mjs"));
  assert.equal(shellEdit.rejected, true, shellEdit.text);
  assert.equal(shellEdit.r6, true, shellEdit.text);
  const toolEdit = r6Scenario("edit", (repo) => {
    writeFileSync(join(repo, "src/app.mjs"), "export const add = (a, b) => Number(a) + Number(b) + 0;\n");
    return [{ step_index: 7, type: "PLANNER_RESPONSE", content: "수정", tool_calls: [{ id: "w2", name: "edit_file", args: { Path: "src/app.mjs", Target: "Number(b)", Replacement: "Number(b) + 0" } }] },
      { step_index: 8, type: "GENERIC", tool_call_id: "w2", status: "DONE", content: "ok" }];
  });
  assert.equal(toolEdit.rejected, true, toolEdit.text);
  assert.equal(toolEdit.r6, true, toolEdit.text);
  const toolNoop = r6Scenario("edit-noop", () => [
    { step_index: 7, type: "PLANNER_RESPONSE", content: "수정", tool_calls: [{ id: "w3", name: "edit_file", args: { Path: "src/app.mjs", Target: "Number(b)", Replacement: "Number(b)" } }] },
    { step_index: 8, type: "GENERIC", tool_call_id: "w3", status: "DONE", content: "ok" }]);
  assert.equal(toolNoop.r6, true, `도구 쓰기 뒤에는 트리가 같아도 R6 유지: ${toolNoop.text}`);
});

test("RD-03: 테스트 뒤 저장소 안을 바꾸는 셸 단계는 트리가 같아도(무시된 파일·비허용 명령) R6로 반려되고, 저장소 밖에만 쓰면 반려하지 않는다(C4)", () => {
  const outside = tmp("rd03-outside");
  try {
    const cases = [
      ["dotenv", (repo) => shellRows(repo, "echo API_MODE=broken >> .env"), (repo, git) => { writeFileSync(join(repo, ".gitignore"), ".env\n"); git(["add", ".gitignore"]); git(["commit", "-qm", "ignore"]); }],
      ["sort-o", (repo) => shellRows(repo, "sort -o src/app.mjs src/app.mjs")],
    ];
    for (const [tag, after, setup] of cases) {
      const r = r6Scenario(`rd03-${tag}`, after, setup);
      assert.equal(r.rejected, true, `[${tag}] ${r.text}`);
      assert.equal(r.r6, true, `[${tag}] ${r.text}`);
    }
    const out = r6Scenario("rd03-outside", (repo) => shellRows(repo, `echo x > ${join(outside, "o.txt")}`));
    assert.equal(out.r6, false, `[outside] ${out.text}`);
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

test("AG-13: 출력만 하는 diff·sort·echo·printf는 조회 전용이고 쓰기 형태는 쓰기로 분류된다", () => {
  for (const c of ["diff src/a.mjs src/b.mjs", "sort src/app.mjs", "echo done", "printf '%s\\n' ok"]) {
    assert.equal(isStrictlyReadOnlyShell(c), true, c);
    assert.equal(classifyCommand(c), "readonly", c);
  }
  for (const c of ["sort -o src/app.mjs src/app.mjs", "sort -uo out src/app.mjs", "sort --output=o src/app.mjs", "echo x > src/app.mjs", "diff a b > d.txt", "echo $(rm -rf x)"]) {
    assert.equal(isStrictlyReadOnlyShell(c), false, c);
  }
  const r = r6Scenario("ag13-diff", (repo) => shellRows(repo, "diff src/app.mjs src/app.mjs"));
  assert.equal(r.r6, false, r.text);
});

test("RD-03: 검증 이후 쓰기가 기록되면 verifyTreeMatchesCurrent와 무관하게 R6가 유지된다", () => {
  const ledger = { available: true, host: "antigravity", cwd: "/r", modifiedFiles: ["src/app.mjs"], inspectedFiles: ["src/app.mjs"], verificationCommands: [{ command: TEST_CMD, stepIndex: 5, outcome: "pass" }], failedVerifyCommands: [], destructiveSignals: [], lastWriteStepIndex: 7, lastVerifyStepIndex: 5, lastFailedVerifyStepIndex: -1 };
  for (const l of [ledger, { ...ledger, lastToolWriteStepIndex: 3, lastOutsideShellWriteStepIndex: -1 }]) {
    const d = decideVerificationGate({ claim: gateArgs(), ledger: l, gitLedger: { available: true, gitRoot: "/r", allDirtyFiles: ["src/app.mjs"] }, verifyTreeMatchesCurrent: true });
    assert.ok(d.violations.some((v) => v.rule === "R6"), JSON.stringify(d.violations));
  }
});

test("RD-03: sed는 -n 범위 출력 형태만 조회 전용이고 쓰기·실행 형태는 쓰기로 분류된다", () => {
  for (const c of ["sed -n '1,3p' src/app.mjs", "sed -n 10p a.txt b.txt", "sed -n '$p' src/app.mjs"]) {
    assert.equal(isStrictlyReadOnlyShell(c), true, c);
    assert.equal(classifyCommand(c), "readonly", c);
  }
  for (const c of ["sed -n '1w out' src/app.mjs", "sed -n -i 1p src/app.mjs", "sed -n 1p src/app.mjs --in-place", "sed -n 's/a/b/ep' src/app.mjs", "sed -n 1p src/app.mjs > o", "sed -n '1p;w o' src/app.mjs", "sed -n 1p", "sed 's/a/b/' src/app.mjs", "sed -n -e 1p src/app.mjs", "sed -n 1p -s src/app.mjs"]) {
    assert.equal(isStrictlyReadOnlyShell(c), false, c);
    assert.equal(classifyCommand(c), "mutation", c);
  }
});

test("RD-02: 쓰기 플래그가 붙은 검증 명령은 검증이면서 쓰기로 원장에 기록되고 일반 검증은 쓰기가 아니다", () => {
  const dir = tmp("rd02"), tp = join(dir, "t.jsonl");
  const ledgerFor = (cmd) => {
    writeFileSync(tp, jl([
      { step_index: 0, type: "USER_INPUT", content: "테스트 돌려 줘" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "검증", tool_calls: [{ id: "v1", name: "run_command", args: { CommandLine: cmd } }] },
      { step_index: 2, type: "GENERIC", tool_call_id: "v1", status: "DONE", content: "Command exited with code 0.\n" },
    ]));
    return readTurnLedger(tp, dir, { dataDir: null });
  };
  try {
    for (const c of ["node --test --test-update-snapshots", "npx jest -u", "npx jest --updateSnapshot", "npx vitest run --update", "npx playwright test --update-snapshots", "npx eslint --fix .", "npm run lint -- --fix", "ruff check --fix .", "ruff format", "pytest --snapshot-update", "npx biome check --write .", "cargo clippy --fix", "cd sub && npx jest -u"]) {
      assert.equal(classifyCommand(c), "verification", c);
      const l = ledgerFor(c);
      assert.ok(l.lastVerifyStepIndex >= 0, `${c}: 검증으로 기록되어야 함`);
      assert.ok(l.lastWriteStepIndex >= 0, `${c}: 쓰기로 기록되어야 함`);
    }
    for (const c of ["prettier --write .", "cargo fmt", "gofmt -w main.go", "black src"]) assert.ok(ledgerFor(c).lastWriteStepIndex >= 0, c);
    for (const c of ["node --test", "npx jest", "ruff format --check", "ruff check .", "npx eslint .", "npx eslint --fix-dry-run ."]) {
      assert.equal(ledgerFor(c).lastWriteStepIndex, -1, `${c}: 쓰기로 기록되면 안 됨`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AUDIT-HOOKS-05: server.mjs에 loadProjectConfig 결과를 다시 DEFAULT_CONFIG로 감싸는 중복 전개가 없다", () => {
  assert.doesNotMatch(readFileSync(SERVER, "utf8"), /\.\.\.DEFAULT_CONFIG/);
});

test("AUDIT-MANIFEST-04: 실패한 --cli handoff는 조용히 종료하지 않고 오류를 출력한다", () => {
  const base = tmp("am04"), real = join(base, "real"), link = join(base, "link");
  mkdirSync(real); symlinkSync(real, link);
  try {
    const env = scrubHostEnv({ ...process.env });
    const run = (args) => spawnSync(process.execPath, [SERVER, "--cli", "handoff", ...args], { cwd: base, env, encoding: "utf8", timeout: 30_000 });
    for (const args of [["list", "--cwd", link, "--data-dir", join(real, "d")], ["bogus"], ["list", "--nope", "x"], ["list", "--cwd"]]) {
      const r = run(args);
      assert.equal(r.status, 1, args.join(" "));
      const j = JSON.parse(r.stdout.trim());
      assert.equal(j.ok, false, args.join(" "));
      assert.ok(String(j.error ?? "").length > 0, `${args.join(" ")}: ${r.stdout}`);
    }
    assert.match(JSON.parse(run(["list", "--cwd", link, "--data-dir", join(real, "d")]).stdout).error, /심볼릭/);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
