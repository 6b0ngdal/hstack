// 슬라이스 S3: 훅의 Pi 분기 및 미통지 squad 완료 안전망 점검
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanGitEnv, computeWorkspaceKey } from "../scripts/core/io.mjs";
import { HOSTS, normalizePiEvent } from "../scripts/host/host.mjs";
import { readTurnBaseline, readVerifyTree } from "../scripts/governance/tree-receipt.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { handleStop } from "../scripts/stop.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { buildSessionStartText } from "../scripts/session-start.mjs";
import { handlePreToolUse } from "../scripts/pre-tool-use.mjs";
import { subscribeNotice, writeDone, writeHeartbeat } from "../scripts/ulw/control.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "hstack-s3-pi-hooks-"));
process.env.HOME = join(ROOT, "home");
mkdirSync(process.env.HOME, { recursive: true });
test.after(() => rmSync(ROOT, { recursive: true, force: true }));

let seq = 0;
const tmp = (name) => {
  const d = join(ROOT, `${name}-${++seq}`);
  mkdirSync(d, { recursive: true });
  return d;
};

function makeRepo(files) {
  const dir = tmp("repo");
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  const git = (args) => execFileSync("git", args, { cwd: dir, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "t@example.test"]);
  git(["config", "user.name", "Tester"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  return dir;
}

const jsonl = (p, rows) => {
  writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return p;
};

const userRow = (sid, content, uuid = "u1") => ({
  type: "user",
  sessionId: sid,
  uuid,
  message: { role: "user", content },
});

test("S3-1: Pi 입력으로 봉인된 코드 파일을 고치려는 edit 호출이 거부되고 안전장치 제거 edit도 차단된다", () => {
  const appSrc = "export const x = 1;\n";
  const authSrc = "export function guard(u) {\n  requireAuth(u);\n  return true;\n}\n";
  const repo = makeRepo({
    "src/app.mjs": appSrc,
    "src/auth.mjs": authSrc,
    ".hstack/seal.json": JSON.stringify({
      schemaVersion: 1,
      files: { "src/app.mjs": createHash("sha256").update(appSrc).digest("hex") },
    }),
  });
  const dataDir = tmp("data");
  const tp = jsonl(join(tmp("t"), "audit.jsonl"), [userRow("pi-s1", "저장소 전체 점검해서 버그 찾아 줘")]);

  // 1) normalizePiEvent 형태 입력
  const piEv = normalizePiEvent("PreToolUse", {
    toolName: "edit",
    toolCallId: "tc-1",
    input: { path: "src/app.mjs", edits: [{ oldText: "export const x = 1;", newText: "export const x = 2;" }] },
  }, { sessionId: "pi-s1", sessionFile: tp, cwd: repo });
  const r1 = handlePreToolGate(piEv.raw, { host: HOSTS.PI, dataDir });
  assert.equal(r1?.block, true, JSON.stringify(r1));
  assert.match(r1.reason, /봉인/);

  // 2) 직접 Pi 입력 객체 형태({ host: "pi", tool_name: "edit", tool_input: { path, edits: [{ oldText, newText }] } })
  const r2 = handlePreToolGate({
    host: HOSTS.PI,
    session_id: "pi-s1",
    transcript_path: tp,
    cwd: repo,
    tool_name: "edit",
    tool_use_id: "tc-2",
    tool_input: { path: "src/app.mjs", edits: [{ oldText: "export const x = 1;", newText: "export const x = 2;" }] },
  }, { dataDir });
  assert.equal(r2?.block, true, JSON.stringify(r2));
  assert.match(r2.reason, /봉인/);

  // 3) 민감 경로 안전장치 제거 edit 차단 및 안내 문구가 ham_agent(role: "ham-challenger")를 가리키는지 확인
  const r3 = handlePreToolGate({
    host: HOSTS.PI,
    session_id: "pi-s1b",
    cwd: repo,
    tool_name: "edit",
    tool_use_id: "tc-3",
    tool_input: { path: "src/auth.mjs", edits: [{ oldText: "  requireAuth(u);\n", newText: "" }] },
  }, { dataDir });
  assert.equal(r3?.block, true, JSON.stringify(r3));
  assert.match(r3.reason, /`ham_agent`\(`role: "ham-challenger"`\)/);
});

test("S3-2: Pi 입력의 bash 호출에서 민감 경로를 덮어쓰는 명령이 거부되고 읽기 전용 요원 보호(I12)가 작동한다", () => {
  const authSrc = "export function guard(u) {\n  requireAuth(u);\n  return true;\n}\n";
  const repo = makeRepo({ "src/auth.mjs": authSrc, "src/app.mjs": "export const x = 1;\n" });
  const dataDir = tmp("data");

  const denied = handlePreToolGate({
    host: HOSTS.PI,
    session_id: "pi-s2",
    cwd: repo,
    tool_name: "bash",
    tool_use_id: "tc-bash-1",
    tool_input: { command: "echo broken > src/auth.mjs" },
  }, { dataDir });
  assert.equal(denied?.block, true, JSON.stringify(denied));
  assert.match(denied.reason, /서킷브레이커/);
  assert.match(denied.reason, /ham_agent/);

  // 읽기 전용 명령은 허용(undefined)
  const allowed = handlePreToolGate({
    host: HOSTS.PI,
    session_id: "pi-s2",
    cwd: repo,
    tool_name: "bash",
    tool_use_id: "tc-bash-2",
    tool_input: { command: "cat src/auth.mjs" },
  }, { dataDir });
  assert.equal(allowed, undefined);

  // I12: HSTACK_READONLY_AGENT=1이면 일반 파일 수정과 셸 명령까지 즉시 거부, read는 허용
  const roEnv = { ...process.env, HSTACK_READONLY_AGENT: "1" };
  const roWrite = handlePreToolGate({
    host: HOSTS.PI,
    session_id: "pi-ro",
    cwd: repo,
    tool_name: "edit",
    tool_use_id: "tc-ro-1",
    tool_input: { path: "src/app.mjs", edits: [{ oldText: "1", newText: "2" }] },
  }, { dataDir, env: roEnv });
  assert.equal(roWrite?.block, true, JSON.stringify(roWrite));
  assert.match(roWrite.reason, /읽기 전용 요원 보호/);

  const roShell = handlePreToolGate({
    host: HOSTS.PI,
    session_id: "pi-ro",
    cwd: repo,
    tool_name: "bash",
    tool_use_id: "tc-ro-2",
    tool_input: { command: "ls -la" },
  }, { dataDir, env: roEnv });
  assert.equal(roShell?.block, true, JSON.stringify(roShell));
  assert.match(roShell.reason, /읽기 전용 요원 보호/);

  const roRead = handlePreToolGate({
    host: HOSTS.PI,
    session_id: "pi-ro",
    cwd: repo,
    tool_name: "read",
    tool_use_id: "tc-ro-3",
    tool_input: { path: "src/app.mjs" },
  }, { dataDir, env: roEnv });
  assert.equal(roRead, undefined);
});

test("S3-3: Pi에서 hstack 게이트 도구 호출은 토큰 발급이나 _session 덮어쓰기 없이 undefined로 통과한다", () => {
  const repo = makeRepo({ "src/app.mjs": "export const x = 1;\n" });
  const dataDir = tmp("data");
  const tp = jsonl(join(tmp("t"), "gate.jsonl"), [userRow("pi-s3", "작업 완료해 줘")]);

  for (const tool of ["verify_completion", "manage_handoff", "manage_squad"]) {
    const res = handlePreToolGate({
      host: HOSTS.PI,
      session_id: "pi-s3",
      transcript_path: tp,
      cwd: repo,
      tool_name: tool,
      tool_use_id: `tc-${tool}`,
      tool_input: { self_assessment: "ok" },
    }, { dataDir, env: { ...process.env } });
    assert.equal(res, undefined, `${tool} should return undefined for Pi`);
  }
  assert.equal(existsSync(join(dataDir, "mcp-context")), false, "Pi에서는 1회용 MCP 토큰 저장소가 생성되지 않아야 한다");
});

test("S3-4: HSTACK_ULW_WORKER=1 또는 PI_SUBAGENT_PARENT_SESSION이 있는 Pi 입력은 완료 게이트가 꺼지고 사전 차단은 유지된다", () => {
  const authSrc = "export function guard(u) {\n  requireAuth(u);\n  return true;\n}\n";
  const repo = makeRepo({ "src/auth.mjs": authSrc, "src/app.mjs": "export const x = 1;\n" });
  const dataDir = tmp("data");

  // 기준선 생성 후 미검증 파일 수정
  handlePreToolGate({
    host: HOSTS.PI,
    session_id: "pi-sub-1",
    cwd: repo,
    tool_name: "read",
    tool_use_id: "tc-r1",
    tool_input: { path: "src/app.mjs" },
  }, { dataDir });
  writeFileSync(join(repo, "src/app.mjs"), "export const x = 99;\n");

  // 일반 Pi 세션은 미검증 수정이 있으므로 차단되고, Pi 도구 이름(verify_completion)으로 번역된다
  const normalStop = handleStop({
    host: HOSTS.PI,
    session_id: "pi-sub-1",
    cwd: repo,
  }, { dataDir, env: {} });
  assert.equal(normalStop.decision, "block", JSON.stringify(normalStop));
  assert.match(normalStop.reason, /verify_completion/);
  assert.doesNotMatch(normalStop.reason, /mcp_hstack_gate_verify_completion/);

  // HSTACK_ULW_WORKER=1 이면 완료 게이트 꺼짐(즉시 {})
  const workerStop = handleStop({
    host: HOSTS.PI,
    session_id: "pi-sub-1",
    cwd: repo,
  }, { dataDir, env: { HSTACK_ULW_WORKER: "1" } });
  assert.deepEqual(workerStop, {});

  // PI_SUBAGENT_PARENT_SESSION이 있으면 완료 게이트 꺼짐(즉시 {})
  const subStop = handleStop({
    host: HOSTS.PI,
    session_id: "pi-sub-1",
    cwd: repo,
  }, { dataDir, env: { PI_SUBAGENT_PARENT_SESSION: "parent-session-123" } });
  assert.deepEqual(subStop, {});

  // 하지만 사전 차단은 여전히 유지된다
  const preBlock = handlePreToolGate({
    host: HOSTS.PI,
    session_id: "pi-sub-1",
    cwd: repo,
    tool_name: "bash",
    tool_use_id: "tc-sub-bash",
    tool_input: { command: "echo bad > src/auth.mjs" },
  }, { dataDir, env: { HSTACK_ULW_WORKER: "1" } });
  assert.equal(preBlock?.block, true, JSON.stringify(preBlock));
});

test("S3-5: 끝났거나 중단(dead)된 미통지 squad 실행이 있을 때 handleStop이 한 번 붙잡고 요약을 돌려주며 두 번째에는 붙잡지 않는다", () => {
  const repo = makeRepo({ "src/app.mjs": "export const x = 1;\n" });
  const dataDir = tmp("data");
  const wsKey = computeWorkspaceKey(repo);
  const cid = "pi-notify-conv";

  // 1) 실제 control.mjs 스토어를 사용한 완료 실행 알림 테스트
  const runIdDone = "run-done-001";
  const runDirDone = join(dataDir, "ulw", wsKey, "runs", runIdDone);
  subscribeNotice(dataDir, wsKey, cid, runIdDone);
  writeDone(runDirDone, {
    runId: runIdDone,
    status: "completed",
    verdict: "verified",
    finishedAt: new Date().toISOString(),
    summary: "전체 작업이 검증을 통과해 정상 반영되었습니다.",
  });

  const first = handleStop({
    host: HOSTS.PI,
    session_id: cid,
    cwd: repo,
  }, { dataDir, env: {} });
  assert.equal(first.decision, "block", JSON.stringify(first));
  assert.match(first.reason, /run-done-001/);
  assert.match(first.reason, /전체 작업이 검증을 통과해 정상 반영되었습니다/);

  // 두 번째 호출에서는 이미 markNotified 되어 붙잡지 않는다
  const second = handleStop({
    host: HOSTS.PI,
    session_id: cid,
    cwd: repo,
  }, { dataDir, env: {} });
  assert.notEqual(second.decision, "block", JSON.stringify(second));

  // 2) dead 실행도 1회 알림 후 두 번째에는 붙잡지 않는다
  const runIdDead = "run-dead-002";
  const runDirDead = join(dataDir, "ulw", wsKey, "runs", runIdDead);
  subscribeNotice(dataDir, wsKey, cid, runIdDead);
  writeHeartbeat(runDirDead, { pid: 99999999, phase: "executing" });

  const deadFirst = handleStop({
    host: HOSTS.PI,
    session_id: cid,
    cwd: repo,
  }, { dataDir, env: {} });
  assert.equal(deadFirst.decision, "block", JSON.stringify(deadFirst));
  assert.match(deadFirst.reason, /run-dead-002/);
  assert.match(deadFirst.reason, /중단|retry|재시도/);

  const deadSecond = handleStop({
    host: HOSTS.PI,
    session_id: cid,
    cwd: repo,
  }, { dataDir, env: {} });
  assert.notEqual(deadSecond.decision, "block", JSON.stringify(deadSecond));

  // 3) 주입 옵션(opts.listUnnotifiedFinishedRuns / opts.markNotified)도 정상 작동한다
  const marked = [];
  let remaining = [{ runId: "inj-run-1", done: { status: "completed", summary: "주입 요약 완료" } }];
  const injFirst = handleStop({
    host: HOSTS.PI,
    session_id: "pi-inj-conv",
    cwd: repo,
  }, {
    dataDir,
    env: {},
    listUnnotifiedFinishedRuns: () => remaining,
    markNotified: (_d, _w, _c, id) => {
      marked.push(id);
      remaining = remaining.filter((r) => r.runId !== id);
    },
  });
  assert.equal(injFirst.decision, "block");
  assert.match(injFirst.reason, /주입 요약 완료/);
  assert.deepEqual(marked, ["inj-run-1"]);

  const injSecond = handleStop({
    host: HOSTS.PI,
    session_id: "pi-inj-conv",
    cwd: repo,
  }, {
    dataDir,
    env: {},
    listUnnotifiedFinishedRuns: () => remaining,
    markNotified: () => {},
  });
  assert.notEqual(injSecond.decision, "block");
});

test("S3-6: 요원 호출 안내 문구(prompt-router, session-start)가 Pi에서는 ham_agent를 가리키고 하위 세션에서는 ham-mode 지침이 빠진다", () => {
  const repo = makeRepo({ "src/app.mjs": "export const x = 1;\n" });
  const dataDir = tmp("data");

  // prompt-router: /preflight 및 고위험 요청 시 ham_agent(role: "ham-challenger") 안내
  const prRes = handlePreInvocation({
    host: HOSTS.PI,
    session_id: "pi-s6",
    cwd: repo,
    prompt: "/preflight 안전장치 제거 검토해 줘",
  }, { dataDir, env: {} });
  const prText = prRes?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
  assert.match(prText, /`ham_agent`\(`role: "ham-challenger"`\)/);
  assert.doesNotMatch(prText, /invoke_subagent/);
  assert.match(prText, /ham-mode 상시 지휘/);

  // prompt-router: Pi 하위 세션(PI_SUBAGENT_PARENT_SESSION)에서는 HAM_MODE_TURN_REMINDER 제외(I7)
  const prSubRes = handlePreInvocation({
    host: HOSTS.PI,
    session_id: "pi-s6-sub",
    cwd: repo,
    prompt: "확인",
  }, { dataDir, env: { PI_SUBAGENT_PARENT_SESSION: "parent-1" } });
  const prSubText = prSubRes?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
  assert.doesNotMatch(prSubText, /ham-mode 상시 지휘/);

  // session-start: Pi 호스트에서 SESSION_AUTONOMOUS_CONTRACT가 ham_agent를 가리킴
  const ssPi = buildSessionStartText({
    host: HOSTS.PI,
    session_id: "pi-s6",
    cwd: repo,
  }, { dataDir, env: {} });
  assert.match(ssPi, /ham_agent/);
  assert.match(ssPi, /ham-auditor/);
  assert.match(ssPi, /ham-challenger/);
  assert.match(ssPi, /상시 ham-mode 총감독 활성/);
  assert.doesNotMatch(ssPi, /내장 research\(/);

  // session-start: Pi 하위 세션(PI_SUBAGENT_PARENT_SESSION 또는 HSTACK_ULW_WORKER=1)에서는 HAM_MODE_SESSION_CONTEXT 제외(I7)
  const ssSub = buildSessionStartText({
    host: HOSTS.PI,
    session_id: "pi-s6-sub",
    cwd: repo,
  }, { dataDir, env: { PI_SUBAGENT_PARENT_SESSION: "parent-1" } });
  assert.doesNotMatch(ssSub, /상시 ham-mode 총감독 활성/);

  const ssWorker = buildSessionStartText({
    host: HOSTS.PI,
    session_id: "pi-s6-worker",
    cwd: repo,
  }, { dataDir, env: { HSTACK_ULW_WORKER: "1" } });
  assert.doesNotMatch(ssWorker, /상시 ham-mode 총감독 활성/);

  // pre-tool-use: Pi의 ask_user_question이 영어 UI 라벨이면 { block: true, reason }, 한국어면 undefined
  const uiDeny = handlePreToolUse({
    host: HOSTS.PI,
    session_id: "pi-s6-ui",
    cwd: repo,
    tool_name: "ask_user_question",
    tool_input: {
      questions: [{ question: "Please select the deployment mode", options: ["Run fast check"] }],
    },
  }, { dataDir });
  assert.equal(uiDeny?.block, true, JSON.stringify(uiDeny));
  assert.match(uiDeny.reason, /한국어 UI 라벨 위반/);

  const uiAllow = handlePreToolUse({
    host: HOSTS.PI,
    session_id: "pi-s6-ui",
    cwd: repo,
    tool_name: "ask_user_question",
    tool_input: {
      questions: [{ question: "어떤 방식으로 진행할까요?", options: ["빠르게 확인", "꼼꼼하게 확인"] }],
    },
  }, { dataDir });
  assert.equal(uiAllow, undefined);
});

test("S3-동시성(10-2절 9번): Pi 도구 호출에서 toolUseId 기반 검증 트리 기록과 동시 기준선·검증 기록이 파일 잠금으로 안전하게 유지된다", async () => {
  const repo = makeRepo({
    "src/app.mjs": "export const x = 1;\n",
    "test/app.test.mjs": "import test from 'node:test';\ntest('ok', () => {});\n",
  });
  const dataDir = tmp("data");
  const sid = "pi-concurrent-1";

  // 여러 bash 검증 호출을 동시에 실행해도 기준선과 검증 트리 기록이 깨지지 않고 toolUseId별로 모두 기록된다
  const calls = Array.from({ length: 6 }, (_, i) => Promise.resolve().then(() => handlePreToolGate({
    host: HOSTS.PI,
    session_id: sid,
    cwd: repo,
    tool_name: "bash",
    tool_use_id: `pi-tc-${i + 1}`,
    tool_input: { command: "node --test test/app.test.mjs" },
  }, { dataDir })));

  const results = await Promise.all(calls);
  for (const res of results) assert.equal(res, undefined);

  const baseline = readTurnBaseline(sid, dataDir, repo);
  assert.equal(baseline.exists, true);
  assert.ok(baseline.matchedTree, "기준선 트리 지문이 기록되어야 한다");

  for (let i = 1; i <= 6; i++) {
    const vt = readVerifyTree(sid, `pi-tc-${i}`, dataDir, repo);
    assert.equal(vt.found, true, `toolUseId pi-tc-${i}의 검증 트리가 누락되지 않아야 한다`);
    assert.ok(vt.tree, `toolUseId pi-tc-${i}의 트리 지문이 비어 있지 않아야 한다`);
  }

  // 실제 병렬 자식 프로세스 4개가 동시에 기준선·검증 트리를 기록해도 파일 잠금으로 손상 없이 보존된다
  const multiSid = "pi-concurrent-proc";
  const gateUrl = new URL("../scripts/pre-tool-gate.mjs", import.meta.url).href;
  const script = `
    import { handlePreToolGate } from ${JSON.stringify(gateUrl)};
    const idx = process.env.TEST_IDX;
    const res = handlePreToolGate({
      host: "pi",
      session_id: ${JSON.stringify(multiSid)},
      cwd: ${JSON.stringify(repo)},
      tool_name: "bash",
      tool_use_id: "proc-tc-" + idx,
      tool_input: { command: "node --test test/app.test.mjs" },
    }, { dataDir: ${JSON.stringify(dataDir)} });
    if (res !== undefined) process.exit(2);
  `;
  const children = Array.from({ length: 4 }, (_, i) => new Promise((resolveChild, rejectChild) => {
    const cp = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: repo,
      env: { ...process.env, TEST_IDX: String(i + 1) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    cp.stderr.on("data", (d) => { stderr += String(d); });
    cp.on("error", rejectChild);
    cp.on("close", (code) => {
      if (code === 0) resolveChild();
      else rejectChild(new Error(`child ${i + 1} failed (${code}): ${stderr}`));
    });
  }));
  await Promise.all(children);

  const multiBase = readTurnBaseline(multiSid, dataDir, repo);
  assert.equal(multiBase.exists, true);
  assert.ok(multiBase.matchedTree);
  for (let i = 1; i <= 4; i++) {
    const vt = readVerifyTree(multiSid, `proc-tc-${i}`, dataDir, repo);
    assert.equal(vt.found, true, `병렬 프로세스 proc-tc-${i}의 검증 트리가 손실되지 않아야 한다`);
    assert.ok(vt.tree);
  }
});
