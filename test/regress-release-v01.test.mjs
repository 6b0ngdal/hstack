// 최종 v0.1.0 교차 감사 보완 회귀 테스트 (T1~T6)
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cleanGitEnv } from "../scripts/core/io.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { readTurnLedger } from "../scripts/governance/fact-ledger.mjs";
import { decideVerificationGate } from "../scripts/governance/decide-gate.mjs";
import { selectNextScope, writeTreeSeal } from "../scripts/loop2/scope.mjs";
import { runLoop2 } from "../scripts/loop2/runner.mjs";
import { runDoctor, runSetup } from "../scripts/setup.mjs";
import { runTwoStageLosslessSynthesis, runUlwGraph } from "../scripts/ulw/engine.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const ROOT = mkdtempSync(join(tmpdir(), "hstack-regress-v01-"));
const BARE_ENV = { ...process.env, PATH: "/usr/bin:/bin" };
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;
const tmp = (name) => { const d = join(ROOT, `${name}-${++seq}`); mkdirSync(d, { recursive: true }); return d; };

function makeRepo(files) {
  const dir = tmp("repo");
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.test");
  git("config", "user.name", "Tester");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return dir;
}

const jsonl = (p, rows) => { writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n"); return p; };
const userRow = (sid, content, uuid = "u1") => ({ type: "user", sessionId: sid, uuid, message: { role: "user", content } });
const AUTH_SRC = "export function guard(u) {\n  requireAuth(u);\n  return true;\n}\n";

test("T1: 대괄호 동적 라우트 경로는 크래시 없이 허용하고 실제 리터럴 대괄호 민감 파일 수정은 차단한다", () => {
  const repo = makeRepo({
    "src/auth/[id]/route.mjs": AUTH_SRC,
    "src/app.mjs": "export const x = 1;\n",
    "app/layout.tsx": "export default function Layout() {}\n",
    "src/routes/index.mjs": "export const r = 1;\n",
  });
  const dataDir = tmp("data");
  const tp = jsonl(join(tmp("t"), "t1.jsonl"), [userRow("s1", "라우트 정리해 줘")]);
  const cBase = { session_id: "s1", transcript_path: tp, cwd: repo, hook_event_name: "PreToolUse", tool_name: "Bash" };

  for (const command of ['touch "app/[post-id]/page.tsx"', 'rm -rf "src/routes/[user-id]"']) {
    const a = handlePreToolGate({ conversationId: "a1", cwd: repo, stepIdx: ++seq, toolCall: { name: "run_command", args: { CommandLine: command } } }, { dataDir });
    assert.notEqual(a.decision, "deny", `agy allow expected for ${command}: ${JSON.stringify(a)}`);
    const c = handleClaude("PreToolUse", { ...cBase, tool_use_id: `u-${++seq}`, tool_input: { command } }, { dataDir });
    assert.notEqual(c.hookSpecificOutput?.permissionDecision, "deny", `claude allow expected for ${command}: ${JSON.stringify(c)}`);
  }

  for (const command of ['sed -i \'/requireAuth/d\' "src/auth/[id]/route.mjs"', 'rm "src/auth/[id]/route.mjs"']) {
    const a = handlePreToolGate({ conversationId: "a2", cwd: repo, stepIdx: ++seq, toolCall: { name: "run_command", args: { CommandLine: command } } }, { dataDir });
    assert.equal(a.decision, "deny", `agy deny expected for ${command}: ${JSON.stringify(a)}`);
    const c = handleClaude("PreToolUse", { ...cBase, tool_use_id: `u-${++seq}`, tool_input: { command } }, { dataDir });
    assert.equal(c.hookSpecificOutput?.permissionDecision, "deny", `claude deny expected for ${command}: ${JSON.stringify(c)}`);
  }
});

test("T2: 인라인 실행에서 민감 파일을 읽기만 하고 임시 파일에 쓰는 명령은 허용하고 실제 쓰기 대상은 차단한다", () => {
  const repo = makeRepo({
    "src/auth.mjs": AUTH_SRC,
    "src/app.mjs": "export const x = 1;\n",
    "package.json": "{\"name\":\"app\",\"version\":\"1.0.0\"}\n",
  });
  const dataDir = tmp("data");
  const tp = jsonl(join(tmp("t"), "t2.jsonl"), [userRow("s2", "스크립트 실행해 줘")]);
  const cBase = { session_id: "s2", transcript_path: tp, cwd: repo, hook_event_name: "PreToolUse", tool_name: "Bash" };

  const allowCmds = [
    `node -e 'const p = require("./src/auth.mjs"); require("fs").writeFileSync("/tmp/hstack-inline-v.txt", String(Boolean(p)))'`,
    `python3 -c "d=open('src/auth.mjs').read(); open('/tmp/hstack-inline-p.txt','w').write(str(len(d)))"`,
  ];
  for (const command of allowCmds) {
    const a = handlePreToolGate({ conversationId: "a3", cwd: repo, stepIdx: ++seq, toolCall: { name: "run_command", args: { CommandLine: command } } }, { dataDir });
    assert.notEqual(a.decision, "deny", `agy allow expected: ${command} -> ${JSON.stringify(a)}`);
    const c = handleClaude("PreToolUse", { ...cBase, tool_use_id: `u-${++seq}`, tool_input: { command } }, { dataDir });
    assert.notEqual(c.hookSpecificOutput?.permissionDecision, "deny", `claude allow expected: ${command} -> ${JSON.stringify(c)}`);
  }

  const denyCmds = [
    `node -e "require('fs').writeFileSync('src/'+'auth.mjs','')"`,
    `node -e "require('fs').cpSync('src/app.mjs','src/auth.mjs')"`,
    `python3 -c "open('src/auth.mjs','w').write('')"`,
    `python3 -c "import pathlib; pathlib.Path('src/auth.mjs').write_text('')"`,
  ];
  for (const command of denyCmds) {
    const a = handlePreToolGate({ conversationId: "a4", cwd: repo, stepIdx: ++seq, toolCall: { name: "run_command", args: { CommandLine: command } } }, { dataDir });
    assert.equal(a.decision, "deny", `agy deny expected: ${command} -> ${JSON.stringify(a)}`);
    const c = handleClaude("PreToolUse", { ...cBase, tool_use_id: `u-${++seq}`, tool_input: { command } }, { dataDir });
    assert.equal(c.hookSpecificOutput?.permissionDecision, "deny", `claude deny expected: ${command} -> ${JSON.stringify(c)}`);
  }
});

test("T3: 쓰기 겸용 검증 명령만 실행하고 순수 재검증을 하지 않으면 R6로 반려된다", () => {
  const dir = tmp("t3");
  const tp = join(dir, "t.jsonl");
  const file = join(dir, "src/app.mjs");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "export const x = 1;\n");

  const rows = [
    { step_index: 0, type: "USER_INPUT", content: "코드 수정해 줘" },
    { step_index: 1, type: "PLANNER_RESPONSE", content: "수정", tool_calls: [{ id: "r1", name: "read_file", args: { Path: file } }, { id: "w1", name: "edit_file", args: { Path: file, Target: "1", Replacement: "2" } }] },
    { step_index: 2, type: "GENERIC", tool_call_id: "r1", status: "DONE", content: "ok" },
    { step_index: 3, type: "GENERIC", tool_call_id: "w1", status: "DONE", content: "ok" },
    { step_index: 4, type: "PLANNER_RESPONSE", content: "쓰기겸용검증", tool_calls: [{ id: "v1", name: "run_command", args: { CommandLine: "npx eslint --fix ." } }] },
    { step_index: 5, type: "GENERIC", tool_call_id: "v1", status: "DONE", content: "Command exited with code 0.\n" },
  ];
  jsonl(tp, rows);
  const l1 = readTurnLedger(tp, dir, { dataDir: null });
  const d1 = decideVerificationGate({
    claim: { modified_files: [file], inspected_files: [file], verification_runs: [{ command: "npx eslint --fix .", outcome: "pass" }], unverified_scope: [], self_assessment: "코드 수정 후 린트 자동 수정 검증을 실행했습니다." },
    ledger: l1, gitLedger: { available: false },
  });
  assert.equal(d1.passed, false, `쓰기 겸용 검증만으로는 통과하면 안 됨: ${JSON.stringify(d1)}`);
  assert.ok(d1.violations.some((v) => v.rule === "R6"), JSON.stringify(d1.violations));

  rows.push(
    { step_index: 6, type: "PLANNER_RESPONSE", content: "순수검증", tool_calls: [{ id: "v2", name: "run_command", args: { CommandLine: "node --test" } }] },
    { step_index: 7, type: "GENERIC", tool_call_id: "v2", status: "DONE", content: "Command exited with code 0.\n" },
  );
  jsonl(tp, rows);
  const l2 = readTurnLedger(tp, dir, { dataDir: null });
  const d2 = decideVerificationGate({
    claim: { modified_files: [file], inspected_files: [file], verification_runs: [{ command: "node --test", outcome: "pass" }], unverified_scope: [], self_assessment: "최종 수정 후 순수 테스트까지 통과했습니다." },
    ledger: l2, gitLedger: { available: false },
  });
  assert.equal(d2.passed, true, JSON.stringify(d2.violations));
});

test("T4: allowSelfEdit=false에서도 봉인된 scripts/loop2/* 변조를 drift로 탐지하고 무변경은 통과한다", async () => {
  const outer = tmp("t4");
  const repo = makeRepo({
    "scripts/loop2/runner.mjs": "export const run = () => 1;\n",
    "src/a.mjs": "export const a = 1;\n",
  });
  writeTreeSeal(repo, { allowSelfEdit: true });

  const cleanScope = selectNextScope({ repoRoot: repo, allowSelfEdit: false });
  assert.equal(cleanScope.allCoveredAndClean, true, JSON.stringify(cleanScope));
  const cleanRun = await runLoop2({ cwd: repo, dataDir: join(outer, "d1"), allowSelfEdit: false, quotaGuard: false });
  assert.equal(cleanRun.status, "converged", JSON.stringify(cleanRun));

  writeFileSync(join(repo, "scripts/loop2/runner.mjs"), "export const run = () => 999;\n");
  const driftedScope = selectNextScope({ repoRoot: repo, allowSelfEdit: false });
  assert.equal(driftedScope.allCoveredAndClean, false, JSON.stringify(driftedScope));
  assert.ok(driftedScope.driftedFiles.includes("scripts/loop2/runner.mjs"), JSON.stringify(driftedScope));

  const runNoWorker = await runLoop2({ cwd: repo, dataDir: join(outer, "d2"), allowSelfEdit: false, quotaGuard: false });
  assert.equal(runNoWorker.ok, false);
  assert.equal(runNoWorker.status, "drifted_unsealed", JSON.stringify(runNoWorker));

  let workerCalled = 0;
  const runWithWorker = await runLoop2({
    cwd: repo, dataDir: join(outer, "d3"), allowSelfEdit: false, quotaGuard: false,
    workerExecutor: async () => { workerCalled++; return { summary: "clean" }; },
  });
  assert.equal(runWithWorker.ok, false);
  assert.equal(runWithWorker.status, "drifted_unsealed", JSON.stringify(runWithWorker));
  assert.equal(workerCalled, 0, "보호된 loop2 파일만 변조됐을 때 워커 공회전 금지");
});

test("T5: 공개 마켓플레이스 식별자·한국어 설치 안내·미등록 Claude 전용 환경 가드 정합성", () => {
  const mp = JSON.parse(readFileSync(join(REPO_ROOT, ".claude-plugin", "marketplace.json"), "utf8"));
  assert.equal(mp.name, "hstack");
  assert.equal(mp.plugins?.[0]?.version, "0.1.1");
  assert.equal(mp.plugins?.[0]?.repository, "https://github.com/6b0ngdal/hstack");
  assert.match(readFileSync(join(REPO_ROOT, "README.ko.md"), "utf8"), /\/plugin install hstack --marketplace 6b0ngdal\/hstack/);

  const base = tmp("t5");
  const claudeOnlyEnv = { ...process.env, AGY_CONFIG_DIR: join(base, "no-agy"), CLAUDE_CONFIG_DIR: join(base, "claude"), HSTACK_DATA_DIR: join(base, "data") };
  mkdirSync(claudeOnlyEnv.CLAUDE_CONFIG_DIR, { recursive: true });
  runSetup({ env: claudeOnlyEnv, srcRoot: REPO_ROOT });
  assert.equal(existsSync(claudeOnlyEnv.AGY_CONFIG_DIR), false, "미등록 Claude 전용 환경에 Antigravity 디렉터리를 임의 생성하면 안 됨");
  const doc = runDoctor({ env: claudeOnlyEnv, pluginRoot: REPO_ROOT });
  assert.equal(doc.checks.find((c) => c.id === "D7_agy_installed")?.ok, false, "미설치 상태에서 D7이 거짓 통과하면 안 됨");

  const ciCleanEnv = { ...process.env, AGY_CONFIG_DIR: join(base, "ci-agy"), CLAUDE_CONFIG_DIR: join(base, "ci-claude"), HSTACK_DATA_DIR: join(base, "ci-data") };
  runSetup({ env: ciCleanEnv, srcRoot: REPO_ROOT });
  assert.equal(runDoctor({ env: ciCleanEnv, pluginRoot: REPO_ROOT }).checks.find((c) => c.id === "D7_agy_installed")?.ok, true);
});

test("T6: 안전 필터 우회 시 기밀 모드 유지, 읽기 전용 노드 원본 보호, 2단계 요약 실제 실행기 연동", async () => {
  const repo = makeRepo({ "src/a.mjs": "export const a = 1;\n", "src/b.mjs": "export const b = 2;\n" });
  const dataDir = tmp("t6-data");

  // 1) 안전 필터 우회 + 연쇄 폴백에서도 기밀 모드는 Gemini 모델을 절대 호출하지 않음
  const seenModels = [];
  let attempt = 0;
  await runUlwGraph({
    repoRoot: repo, runId: "conf-bypass", dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: false,
    confidentialMode: true, maxRepairRounds: 0,
    nodes: [{ id: "n1", category: "ultrabrain", prompt: "deep fix", writeScope: ["src/a.mjs"] }],
    customExecutor: async ({ model }) => {
      seenModels.push(model);
      attempt++;
      if (attempt === 1) return { ok: false, failureKind: "safety_filter_false_positive", rawStderr: "content_filter" };
      return { ok: false, failureKind: "provider_rate_limit", rawStderr: "rate_limit_error" };
    },
  });
  assert.ok(seenModels.length >= 2, `우회 호출 확인: ${seenModels.join(",")}`);
  assert.ok(seenModels.every((m) => !m.startsWith("gemini")), `기밀 모드에서 Gemini 유출: ${seenModels.join(",")}`);

  // 2) 읽기 전용 노드가 무단으로 파일을 수정해도 라이브 저장소 원본은 1바이트도 오염되지 않음
  const origA = readFileSync(join(repo, "src/a.mjs"), "utf8");
  const roRes = await runUlwGraph({
    repoRoot: repo, runId: "ro-iso", dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: false,
    nodes: [{ id: "scan", category: "quick", role: "review", prompt: "inspect only" }],
    customExecutor: async ({ cwd }) => {
      writeFileSync(join(cwd, "src/a.mjs"), "export const a = 'tampered';\n");
      return { ok: true, output: "done" };
    },
  });
  assert.equal(roRes.nodes.scan.status, "failed");
  assert.equal(readFileSync(join(repo, "src/a.mjs"), "utf8"), origA, "라이브 저장소 원본 파일이 오염되면 안 됨");

  // 3) 2단계 무손실 요약이 customExecutor 없이도 실제 읽기 전용 CLI 실행기를 호출해 보고서를 생성
  const binDir = tmp("fake-bin");
  const mockCli = join(binDir, "claude");
  writeFileSync(mockCli, `#!/bin/sh\necho '{"result":"모의 요약 완료"}'\n`);
  chmodSync(mockCli, 0o755);
  const synEnv = { ...BARE_ENV, PATH: `${binDir}:/usr/bin:/bin`, HOME: tmp("fake-home") };
  const shards = [
    { shardId: "s1", claims: [{ text: "claim 1", citations: [{ path: "src/a.mjs", startLine: 1, endLine: 1 }] }] },
    { shardId: "s2", claims: [{ text: "claim 2", citations: [{ path: "src/b.mjs", startLine: 1, endLine: 1 }] }] },
  ];
  const synWithCli = await runTwoStageLosslessSynthesis({ repoRoot: repo, shards, clusterSize: 2, confidentialMode: true, env: synEnv });
  assert.equal(synWithCli.ok, true);
  assert.equal(synWithCli.finalReport, "모의 요약 완료");

  const synBare = await runTwoStageLosslessSynthesis({ repoRoot: repo, shards, clusterSize: 2, env: { ...BARE_ENV, HOME: tmp("bare-home") } });
  assert.equal(synBare.ok, true);
  assert.match(synBare.finalReport, /무손실 종합 완료/);
});
