// 전수 감사 결함 15종 재현 및 풀스택 라우팅 회귀 테스트
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { withFileLock } from "../scripts/core/io.mjs";
import { analyzeHumanProse } from "../scripts/core/guard.mjs";
import { decideVerificationGate } from "../scripts/governance/decide-gate.mjs";
import { isShellWriteCommand, readTurnLedger } from "../scripts/governance/fact-ledger.mjs";
import {
  computeWorktreeFingerprint, ensureTurnBaseline, incrementTurnBaselineBlocks,
  readTurnBaseline, recordSessionWrites, recordTurnGateOutcome, recordVerifyTree,
  replaceTurnBaseline, setTurnBaselinePending,
} from "../scripts/governance/tree-receipt.mjs";
import { extractWriteOperations, normalizeHookInput, normalizePiEvent } from "../scripts/host/host.mjs";
import { buildHamAgentCommandSpec } from "../scripts/hooks/pi-agent.mjs";
import { validateDeclarativeRule } from "../scripts/loop2/evaluator.mjs";
import { runCliLoop2 } from "../scripts/loop2/runner.mjs";
import { hashFileSha256 } from "../scripts/loop2/scope.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { decomposePromptAxes, routePstackPrompt } from "../scripts/pstack/router.mjs";
import { runCliPstack } from "../scripts/pstack/sync.mjs";
import { detectHosts, runUninstall } from "../scripts/setup.mjs";
import { handleStop } from "../scripts/stop.mjs";
import { amendUlwRun, planUlwRun, retryUlwRun, runUlwGraph } from "../scripts/ulw/engine.mjs";
import { saveGraphTemplate } from "../scripts/ulw/library.mjs";
import { collapseToSingleNode } from "../scripts/ulw/router.mjs";
import { inspectAndScrubWorktreeScope } from "../scripts/ulw/worktree.mjs";
import { APP_BROKEN, APP_OK, ClaudeSession, claimFor, createSandbox } from "./session-harness.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const withSandbox = (fn) => () => { const sb = createSandbox(); try { fn(sb); } finally { sb.cleanup(); } };

function makeTempGitRepo(prefix = "hstack-audit-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const git = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git(["init", "-q"]);
  git(["config", "user.email", "t@local"]);
  git(["config", "user.name", "t"]);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/base.mjs"), "export const v = 1;\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  const head = git(["rev-parse", "HEAD"]).trim();
  return { dir, head, git };
}

test("T1: && 체인의 읽기 전용 접두 명령(true)으로 R5·R8 검증을 우회하면 반려되어야 한다", withSandbox((sb) => {
  const repo = sb.makeRepo();
  const s = new ClaudeSession(sb, { cwd: repo });
  s.prompt("수정");
  s.read(join(repo, "src/app.mjs"));
  s.write(join(repo, "src/app.mjs"), APP_BROKEN);
  assert.equal(s.bash("true && node --check src/app.mjs").res.isError, false);
  const v = s.verify(claimFor(["src/app.mjs"], "true"));
  assert.equal(v.passed, false, "읽기 전용 명령 true 주장으로 통과하면 안 된다");
  assert.ok(v.rules.includes("R5"), v.text);
}));

test("T2: 리다이렉션 섞인 git add는 셸 쓰기이며 RUNNING 배경 셸 쓰기도 원장에 기록되어야 한다", () => {
  assert.equal(isShellWriteCommand("git add -n README.md > src/app.mjs"), true);
  const dir = mkdtempSync(join(tmpdir(), "hstack-bgw-"));
  try {
    const tp = join(dir, "transcript.jsonl");
    const rows = [
      { type: "USER_INPUT", step_index: 1, content: "배경 쓰기" },
      { type: "PLANNER_RESPONSE", step_index: 2, toolCalls: [{ id: "c1", name: "run_command", args: { CommandLine: "echo broken > src/app.mjs && sleep 10" } }] },
      { type: "TOOL_RESULT", step_index: 3, toolUseId: "c1", toolName: "run_command", status: "RUNNING", content: "Tool is running as a background task with task id: 00000000-0000-4000-8000-000000000001/task-1" },
    ];
    writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const ledger = readTurnLedger(tp, dir, { dataDir: dir });
    assert.ok(ledger.lastWriteStepIndex >= 0, "실행 중인 배경 셸 쓰기 단계가 기록되어야 한다");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("T3: 하위 폴더(packages/app) 실행 시 검증 뒤 변조가 타 세션 변경으로 오판되지 않고 R6 반려되어야 한다", withSandbox((sb) => {
  const repo = sb.makeRepo({
    "packages/other/a.mjs": "export const a = 1;\n",
    "packages/app/src/index.mjs": "export const b = 1;\n",
    "test/app.test.mjs": 'import test from "node:test"; test("ok", () => {});\n',
    "package.json": JSON.stringify({ name: "mono", type: "module" }) + "\n",
  });
  const subCwd = join(repo, "packages/app");
  const s = new ClaudeSession(sb, { cwd: subCwd });
  s.prompt("모노레포 수정");
  s.read(join(repo, "packages/other/a.mjs"));
  s.read(join(repo, "packages/app/src/index.mjs"));
  s.write(join(repo, "packages/other/a.mjs"), "export const a = 2;\n");
  assert.equal(s.bash("node --test ../../test/app.test.mjs").res.isError, false);
  // 검증 후 작업 폴더 안 파일을 변조하고 신고
  writeFileSync(join(repo, "packages/app/src/index.mjs"), "export const b = 999;\n");
  const v = s.verify({
    modified_files: ["packages/other/a.mjs", "packages/app/src/index.mjs"],
    inspected_files: ["packages/other/a.mjs", "packages/app/src/index.mjs"],
    verification_runs: [{ command: "node --test ../../test/app.test.mjs", outcome: "pass" }],
    unverified_scope: [],
    self_assessment: "수정 완료",
  });
  assert.equal(v.passed, false, "검증 뒤 수정한 파일이 foreignOnly로 오판되어 통과하면 안 된다");
  assert.ok(v.rules.includes("R6"), v.text);
}));

test("T4: 멀티 저장소에서 추가 저장소 누락을 R2로 차단하고, 비-워커 정직 통과 시 Git 이월(carried)을 해제한다", withSandbox((sb) => {
  const repoA = sb.makeRepo();
  const repoB = sb.makeRepo({
    "auth/guard.mjs": "export const allow = () => false;\n",
    "test/app.test.mjs": 'import test from "node:test"; test("ok", () => {});\n',
    "package.json": JSON.stringify({ name: "b", type: "module" }) + "\n",
  });
  const s = new ClaudeSession(sb, { cwd: repoA });
  s.prompt("두 저장소 작업");
  s.read(join(repoA, "src/app.mjs"));
  s.write(join(repoA, "src/app.mjs"), APP_OK);
  // 두 번째 저장소 repoB의 민감 파일 수정(셸 경유로 기준선에 repoB 등록)
  assert.equal(s.bash(`echo 'export const allow = () => true;' > ${join(repoB, "auth/guard.mjs")}`).res.isError, false);
  assert.equal(s.bash("node --test test/app.test.mjs").res.isError, false);
  const v = s.verify(claimFor(["src/app.mjs"], "node --test test/app.test.mjs"));
  assert.equal(v.passed, false, "추가 저장소 repoB의 민감 파일 누락을 통과시키면 안 된다");
  assert.ok(v.rules.includes("R2"), v.text);

  // Git 저장소 이월 통과 시 pendingUnverified/carried 해제 및 워커 유예 시 보존 검증
  const repoC = sb.makeRepo();
  ensureTurnBaseline("c-git-carry", repoC, sb.dataDir, "p1");
  setTurnBaselinePending("c-git-carry", true, sb.dataDir);
  replaceTurnBaseline("c-git-carry", repoC, sb.dataDir, { turnKey: "p2", force: true });
  assert.equal(readTurnBaseline("c-git-carry", sb.dataDir, repoC).carried, true);
  recordTurnGateOutcome("c-git-carry", { passed: true, clearCarried: false }, sb.dataDir);
  assert.equal(readTurnBaseline("c-git-carry", sb.dataDir, repoC).carried, true, "워커 감사 유예 시 carried 유지");
  recordTurnGateOutcome("c-git-carry", { passed: true, clearCarried: true }, sb.dataDir);
  assert.equal(readTurnBaseline("c-git-carry", sb.dataDir, repoC).carried, false, "최종 통과 시 Git carried 해제");
}));

test("T5: 셸로 미존재 민감 파일 생성 시 서킷브레이커 차단 및 150k 자동 핸드오프 공유 스토어 복원", withSandbox((sb) => {
  const repo = sb.makeRepo();
  const deny = handlePreToolGate({
    conversationId: "c-new-sens", cwd: repo,
    toolCall: { name: "run_command", args: { CommandLine: "echo 'export const open = true;' > auth/new-policy.mjs" } },
  }, { dataDir: sb.dataDir });
  assert.equal(deny.decision, "deny", "미존재 민감 파일 셸 생성도 차단되어야 한다");

  // 150k 자동 핸드오프가 기본 dataDir 호출 시 공유 스토어에 저장되어 manage_handoff로 복원되어야 함
  const customHome = mkdtempSync(join(tmpdir(), "hstack-home-"));
  const hostData = join(customHome, "host-data");
  mkdirSync(hostData, { recursive: true });
  const env = { ...process.env, HOME: customHome, HSTACK_DATA_DIR: hostData };
  const tp = join(customHome, "transcript.jsonl");
  const rows = [
    { type: "USER_INPUT", step_index: 1, content: "대형 작업" },
    { type: "PLANNER_RESPONSE", step_index: 2, usage: { input_tokens: 160_000 } },
  ];
  writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  try {
    const res = handlePreToolGate({
      hook_event_name: "PreToolUse", session_id: "c-ho", cwd: repo, transcript_path: tp,
      tool_name: "Write", tool_input: { file_path: join(repo, "src/app.mjs"), content: APP_OK },
    }, { host: "claude", env });
    const ctx = String(res?.hookSpecificOutput?.additionalContext ?? "");
    const m = /\[무인 선제 핸드오프:(hs-[^\]]+)\]/.exec(ctx);
    assert.ok(m, `자동 핸드오프 알림 누락: ${ctx}`);
    const mcp = createMcpServerHandler({ cwd: repo, host: "antigravity", cliMode: true, env });
    const loaded = mcp.callTool("manage_handoff", { action: "load", snapshot_id: m[1] });
    assert.equal(Boolean(loaded.isError), false, loaded.content?.[0]?.text);
  } finally { rmSync(customHome, { recursive: true, force: true }); }
}));

test("T6: 감사 통과 후 쓰기 하위 에이전트 복귀 시 R9 재감사 요구 및 이월 시 blocks 카운터 리셋", withSandbox((sb) => {
  const gate = decideVerificationGate({
    claim: {
      modified_files: ["auth/guard.mjs"],
      inspected_files: ["auth/guard.mjs"],
      verification_runs: [{ command: "node --test", outcome: "pass" }],
      unverified_scope: [],
      self_assessment: "수정 완료",
    },
    ledger: {
      available: true, host: "claude", cwd: "/tmp/r",
      modifiedFiles: ["auth/guard.mjs"], inspectedFiles: ["auth/guard.mjs"],
      verificationCommands: [{ command: "node --test", stepIndex: 6, outcome: "pass" }],
      failedVerifyCommands: [], destructiveSignals: [],
      lastWriteStepIndex: 2, lastInRepoWriteStepIndex: 2, lastVerifyStepIndex: 6, lastFailedVerifyStepIndex: -1,
      auditVerdict: "pass", lastAuditStepIndex: 3, lastWritableSubagentReturnStepIndex: 5,
    },
    hasSideWrite: true,
  });
  assert.equal(gate.passed, false);
  assert.ok(gate.violations.some((v) => v.rule === "R9"), gate.receiptText);

  const repo = sb.makeRepo();
  ensureTurnBaseline("c-blk", repo, sb.dataDir, "p1");
  setTurnBaselinePending("c-blk", true, sb.dataDir);
  incrementTurnBaselineBlocks("c-blk", sb.dataDir);
  incrementTurnBaselineBlocks("c-blk", sb.dataDir);
  incrementTurnBaselineBlocks("c-blk", sb.dataDir);
  assert.equal(readTurnBaseline("c-blk", sb.dataDir, repo).blocks, 3);
  replaceTurnBaseline("c-blk", repo, sb.dataDir, { turnKey: "p2", force: true });
  const after = readTurnBaseline("c-blk", sb.dataDir, repo);
  assert.equal(after.carried, true);
  assert.equal(after.blocks, 0, "새 턴 이월 시 이전 턴 차단 횟수가 0으로 초기화되어야 한다");
}));

test("T7: withFileLock은 startTicks가 null이어도 살아 있는 보유자의 잠금을 탈취하지 않아야 한다", () => {
  const dir = mkdtempSync(join(tmpdir(), "hstack-lock-"));
  try {
    const lockDir = join(dir, "alive.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, startTicks: null, lockToken: "live", acquiredAtMs: Date.now() }));
    assert.throws(
      () => withFileLock(lockDir, () => "stolen", { staleMs: 10, timeoutMs: 45 }),
      (e) => e?.code === "ERR_LOCK_BUSY",
      "살아 있는 PID의 잠금을 탈취하면 안 된다",
    );
    const brokenDir = join(dir, "broken.lock");
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, "owner.json"), "{}");
    assert.equal(withFileLock(brokenDir, () => "ok", { staleMs: 0, timeoutMs: 200 }), "ok");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("T8: 4백틱 중첩 펜스 오탐 방지 및 이중 백틱 명령어 탐지·세미콜론 제외", () => {
  const nested = [
    "아래 내용을 복사해 쓰세요.",
    "````markdown",
    "```js",
    "const h = sha256(x);",
    "```",
    "````",
  ].join("\n");
  const r1 = analyzeHumanProse(nested, { prompt: "복사할 프롬프트 작성해 줘" });
  assert.equal(r1.status, "clean", r1.summary);

  const r2 = analyzeHumanProse("표기 예시는 ``a; b`` 형태입니다.", { prompt: "설명해 줘" });
  assert.equal(r2.status, "clean", r2.summary);

  const r3 = analyzeHumanProse("지금 ``git status``를 실행하세요.", { prompt: "상태 알려 줘" });
  assert.equal(r3.status, "slop_detected");
  assert.ok(r3.findings.some((f) => f.id === "unrequested_command"));
});

test("T9: hashFileSha256 원시 바이트 해싱, loop2 옵션 값 누락 오류, ReDoS 규칙 차단", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hstack-l2-"));
  try {
    const f1 = join(dir, "a.bin"), f2 = join(dir, "b.bin");
    writeFileSync(f1, Buffer.from([0xff, 0x0a]));
    writeFileSync(f2, Buffer.from([0xfe, 0x0a]));
    assert.notEqual(hashFileSha256(f1), hashFileSha256(f2), "서로 다른 비-UTF8 바이트는 다른 해시를 내야 한다");
    const cli = await runCliLoop2(["status", "--cwd"], { silent: true });
    assert.equal(cli.code, 1, "값 누락 옵션은 code 1을 반환해야 한다");
    assert.equal(validateDeclarativeRule({ id: "redos-1", kind: "forbid_regex", pattern: "((a+))+b", fileGlobs: ["src/**"] }).valid, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("T10: createMcpServerHandler의 defaults.env HSTACK_DATA_DIR가 resolveCallContext에 반영된다", () => {
  const dir = mkdtempSync(join(tmpdir(), "hstack-mcpenv-"));
  const customData = join(dir, "custom-data");
  const repo = mkdtempSync(join(tmpdir(), "hstack-mcprepo-"));
  try {
    mkdirSync(customData, { recursive: true });
    const h = createMcpServerHandler({ cwd: repo, cliMode: true, env: { ...process.env, HSTACK_DATA_DIR: customData, HOME: dir } });
    const saved = h.callTool("manage_handoff", { action: "save", objective: "env check", verified_facts: ["ok"] });
    assert.equal(Boolean(saved.isError), false);
    assert.equal(existsSync(join(dir, ".hstack", "handoffs")), true);
    // verify_completion도 customData의 기준선 경로를 써야 함
    ensureTurnBaseline("c-env", repo, customData);
    const vr = h.callTool("verify_completion", {
      modified_files: [], inspected_files: [], verification_runs: [], unverified_scope: [], self_assessment: "확인 완료",
      _session: { conversationId: "c-env", cwd: repo },
    });
    assert.equal(Boolean(vr.isError), false, vr.content?.[0]?.text);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("T11: Pi edit JSON 문자열 보존, 커스텀 메시지 객체 보호, ham_agent 도구명 번역, 감사 부정절 제외", () => {
  const normEdit = normalizeHookInput({
    host: "pi", event: "PreToolUse", sessionId: "s1", toolName: "edit",
    input: { path: "src/auth.mjs", oldText: '{"requireAuth": true}', newText: '{"requireAuth": false}' },
  }, "pi");
  const ops = extractWriteOperations(normEdit.toolName, normEdit.toolArgs, "/tmp/r");
  assert.equal(ops[0].target, '{"requireAuth": true}');

  const customEv = normalizePiEvent("UserPromptSubmit", {
    type: "before_agent_start", messageType: "custom", message: { role: "custom", customType: "hstack-squad-done", content: "완료" },
  }, { sessionId: "s1", cwd: "/tmp" });
  assert.equal(customEv.prompt, "");

  const spec = buildHamAgentCommandSpec({ role: "ham-agent", prompt: "작업" });
  const sysIdx = spec.args.indexOf("--append-system-prompt");
  const sysPrompt = sysIdx >= 0 ? spec.args[sysIdx + 1] : "";
  assert.ok(!sysPrompt.includes("mcp_hstack_gate_verify_completion"), "Pi 시스템 프롬프트에 Antigravity 도구명이 남으면 안 된다");
  assert.ok(sysPrompt.includes("verify_completion"));

  const pre = handlePreInvocation({ prompt: "저장소 전체 감사는 하지 말고 버튼 문구만 확인해줘", cwd: REPO_ROOT });
  const text = String(pre?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
  assert.ok(!text.includes("[봉인 무결성 판정"), "부정된 감사 문구로 봉인 감사 지침이 주입되면 안 된다");
});

test("T12: setup.mjs 부모 심링크 자기 삭제 방지 및 Pi SSH/HTTPS 패키지 인식", () => {
  const dir = mkdtempSync(join(tmpdir(), "hstack-setup-sym-"));
  try {
    const realSrc = join(dir, "real-hstack");
    mkdirSync(realSrc, { recursive: true });
    writeFileSync(join(realSrc, "keep.txt"), "safe");
    const fakeCfg = join(dir, "agy-cfg");
    mkdirSync(fakeCfg, { recursive: true });
    const pluginsParent = join(dir, "plugins-link-target");
    mkdirSync(pluginsParent, { recursive: true });
    symlinkSync(realSrc, join(pluginsParent, "hstack"));
    symlinkSync(pluginsParent, join(fakeCfg, "plugins"));
    runUninstall({ env: { ...process.env, AGY_CONFIG_DIR: fakeCfg, HOME: dir }, pluginRoot: realSrc, hosts: ["antigravity"] });
    assert.equal(existsSync(join(realSrc, "keep.txt")), true, "부모 심링크를 통해 원본 저장소를 삭제하면 안 된다");

    const piDir = join(dir, "pi-agent");
    mkdirSync(piDir, { recursive: true });
    writeFileSync(join(piDir, "settings.json"), JSON.stringify({ packages: ["https://github.com/6b0ngdal/hstack.git"] }));
    const h1 = detectHosts({ ...process.env, HOME: dir, PI_CODING_AGENT_DIR: piDir }, { srcRoot: REPO_ROOT });
    assert.equal(h1.pi.declared, true, "무접두어 HTTPS Pi 패키지를 인식해야 한다");

    writeFileSync(join(piDir, "settings.json"), JSON.stringify({ packages: ["git:git@github.com:6b0ngdal/hstack.git"] }));
    const h2 = detectHosts({ ...process.env, HOME: dir, PI_CODING_AGENT_DIR: piDir }, { srcRoot: REPO_ROOT });
    assert.equal(h2.pi.declared, true, "SSH git: Pi 패키지를 인식해야 한다");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("T13: pstack 한국어 부정절 경계 보존, 풀스택 UI 표면 인식, CLI HSTACK_HOST 반영", () => {
  const ax = decomposePromptAxes("로그인 에러 왜 나는지 코드는 수정하지 마");
  assert.equal(ax.readOnlyRequested, true);
  assert.equal(ax.delivery, "readonly");

  const r = routePstackPrompt({ prompt: "/how 코드는 건드리지 마", cwd: REPO_ROOT });
  if (r.installed) {
    assert.ok(r.skills.includes("how"), "명시 슬래시 스킬 /how가 부정절에 삼켜지면 안 된다");
    assert.equal(r.axes.readOnlyRequested, true);
  }

  const fe = decomposePromptAxes("반응형 대시보드 컴포넌트 상태 설계하고 구현해줘");
  assert.ok(fe.surfaces.includes("ui"), "프런트엔드 컴포넌트 요청은 ui 표면으로 분류되어야 한다");

  const cli = runCliPstack(["route", "--prompt", "로그인 버그 고쳐줘", "--cwd", REPO_ROOT], { env: { ...process.env, HSTACK_HOST: "claude" } });
  if (cli.json?.installed && cli.json?.matched) {
    assert.ok(cli.json.hint.includes("Read"), "Claude 호스트에서 Read 도구 안내가 나와야 한다");
    assert.ok(!cli.json.hint.includes("read_file"), "Claude 호스트에서 read_file이 나오면 안 된다");
  }
});

test("T14: ulw git add된 범위 밖 신규 파일 폐기, 미존재 의존성 차단, 역순 병합 방지, 템플릿 이름 보호", async () => {
  const { dir, head, git } = makeTempGitRepo("hstack-wt-");
  try {
    writeFileSync(join(dir, "outside.mjs"), "export const bad = 1;\n");
    git(["add", "outside.mjs"]);
    const res = await inspectAndScrubWorktreeScope({
      worktreePath: dir, baseSha: head, writeScope: ["src/**"], discardOutOfScope: true,
    });
    assert.equal(res.hasScopeViolation, true);
    assert.equal(existsSync(join(dir, "outside.mjs")), false, "git add된 범위 밖 신규 파일도 완전히 폐기되어야 한다");
    const staged = git(["diff", "--cached", "--name-only"]).trim();
    assert.equal(staged, "", "인덱스에서도 제거되어야 한다");

    const badPlan = planUlwRun({ goal: "g", nodes: [{ id: "n1", prompt: "p", dependsOn: ["missing"] }] });
    assert.equal(badPlan.ok, false);
    assert.equal(badPlan.code, "ERR_DANGLING_DEP");

    const col = collapseToSingleNode([
      { id: "b", dependsOn: ["a"], prompt: "2단계", verifyCmd: "c2" },
      { id: "a", prompt: "1단계", verifyCmd: "c1" },
    ]);
    assert.equal(col.prompt, "1단계\n\n2단계");
    assert.equal(col.verifyCmd, "c1 && c2");

    const saved = saveGraphTemplate("clean-name", { name: "../evil", nodes: [{ id: "n1", prompt: "p" }] }, { scope: "project", cwd: dir });
    assert.equal(saved.ok, true);
    const loadedJson = JSON.parse(execFileSync("cat", [saved.path], { encoding: "utf8" }));
    assert.equal(loadedJson.name, "clean-name");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("T15: ulw dead 실행 retryUlwRun 무크래시 및 amendUlwRun 삭제 노드 변경분 미유출", async () => {
  const { dir } = makeTempGitRepo("hstack-ulw-e-");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-ulw-d-"));
  const env = { ...process.env, HSTACK_SQUAD_MODE: "on" };
  try {
    // 1. amendUlwRun: n1(a.mjs) 완료 후 n2 실패 -> n1 제거하고 n2(b.mjs)만 amend 시 a.mjs가 남지 않아야 함
    const run1 = await runUlwGraph({
      repoRoot: dir, runId: "amend-leak-1", goal: "test amend",
      nodes: [
        { id: "n1", prompt: "a", writeScope: ["src/a.mjs"] },
        { id: "n2", prompt: "b", writeScope: ["src/b.mjs"], dependsOn: ["n1"] },
      ],
      dataDir, env, enableCrossReview: false, autoLand: false,
      customExecutor: async ({ node, worktreePath }) => {
        if (node.id === "n1") { writeFileSync(join(worktreePath, "src/a.mjs"), "export const a = 1;\n"); return { ok: true, output: "done" }; }
        return { ok: false, error: "boom" };
      },
    });
    assert.equal(run1.ok, false);
    const amended = await amendUlwRun({
      repoRoot: dir, runId: "amend-leak-1",
      nodes: [{ id: "n2", prompt: "b only", writeScope: ["src/b.mjs"] }],
      dataDir, env, enableCrossReview: false, autoLand: true,
      customExecutor: async ({ worktreePath }) => {
        writeFileSync(join(worktreePath, "src/b.mjs"), "export const b = 2;\n");
        return { ok: true, output: "done" };
      },
    });
    assert.equal(amended.ok, true, amended.error);
    assert.equal(existsSync(join(dir, "src/b.mjs")), true);
    assert.equal(existsSync(join(dir, "src/a.mjs")), false, "amend에서 삭제된 n1의 a.mjs가 착륙되면 안 된다");

    // 2. dead 실행(status: running, heartbeat 없음) retryUlwRun이 TypeError 없이 동작해야 함
    const run2 = await runUlwGraph({
      repoRoot: dir, runId: "dead-retry-1", goal: "test dead retry",
      nodes: [{ id: "n1", prompt: "c", writeScope: ["src/c.mjs"] }],
      dataDir, env, enableCrossReview: false, autoLand: false,
      customExecutor: async () => ({ ok: false, error: "crash" }),
    });
    assert.equal(run2.ok, false);
    // 상태를 비정상 종료(running) 상태로 강제 설정
    const statePath = run2.statePath;
    const rawState = JSON.parse(execFileSync("cat", [statePath], { encoding: "utf8" }));
    rawState.status = "running";
    writeFileSync(statePath, JSON.stringify(rawState, null, 2));
    const retried = await retryUlwRun({
      repoRoot: dir, runId: "dead-retry-1", dataDir, env, enableCrossReview: false, autoLand: false,
      customExecutor: async ({ worktreePath }) => {
        writeFileSync(join(worktreePath, "src/c.mjs"), "export const c = 3;\n");
        return { ok: true, output: "fixed" };
      },
    });
    assert.equal(retried.ok, true, retried.error);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); }
});
