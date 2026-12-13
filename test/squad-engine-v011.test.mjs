// 슬라이스 S9: squad v0.1.1 엔진 통합(상태 기계, 심사-수리 루프, 기준표-연장 루프, 제어/취소/방향전환, 세션 이어받기, 직행 최적화, v1 호환) 검증
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanGitEnv, computeWorkspaceKey, writeJsonAtomic } from "../scripts/core/io.mjs";
import { enqueueControl, readDone, readEventsSince, readLiveness } from "../scripts/ulw/control.mjs";
import { siblingWorktreePath } from "../scripts/ulw/worktree.mjs";
import * as engineMod from "../scripts/ulw/engine.mjs";

const {
  planUlwRun,
  retryUlwRun,
  runCliUlw,
  runUlwGraph,
  spawnDetachedUlwRun,
} = engineMod;

const OUTERS = [];
const NODE_ONLY_BIN = mkdtempSync(join(tmpdir(), "hstack-s9-nodebin-"));
symlinkSync(process.execPath, join(NODE_ONLY_BIN, "node"));
OUTERS.push(NODE_ONLY_BIN);
const BARE_ENV = { ...process.env, PATH: `${NODE_ONLY_BIN}:/usr/bin:/bin` };
test.after(() => {
  for (const d of OUTERS) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function makeRepo(prefix, files = {}) {
  const outer = mkdtempSync(join(tmpdir(), `hstack-s9-${prefix}-`));
  OUTERS.push(outer);
  const repo = join(outer, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync("git", args, {
    cwd: repo,
    env: cleanGitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "s9@example.test");
  git("config", "user.name", "S9 Tester");
  const all = {
    "src/a.mjs": "export const a = () => 1;\n",
    "src/b.mjs": "export const b = () => 2;\n",
    "test/a.test.mjs": 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/a.mjs"; test("a", () => assert.equal(typeof a(), "number"));\n',
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), body);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return { outer, repo, dataDir: join(outer, "data"), git };
}

function getRunDir(dataDir, repo, runId) {
  return join(dataDir, "ulw", computeWorkspaceKey(repo), "runs", runId);
}

test("S9-1: RUN_LIMITS 상수와 nextPhase 전이표 15개 경로가 청사진 6-1절과 정확히 일치한다", () => {
  const { RUN_LIMITS, nextPhase } = engineMod;
  assert.deepEqual(RUN_LIMITS, {
    maxExtendRounds: 2,
    maxReviewRepairRounds: 2,
    maxOuterIterations: 5,
  });
  assert.equal(typeof nextPhase, "function");

  const mkState = (phase, rounds = {}) => ({
    phase,
    rounds: { extend: 0, reviewRepair: 0, outer: 0, ...rounds },
  });

  // 1. planning -> executing (planValid) / done(failed)
  assert.deepEqual(nextPhase(mkState("planning"), { planValid: true }), { phase: "executing", reason: "plan_valid" });
  assert.deepEqual(nextPhase(mkState("planning"), { planValid: false }), { phase: "done", reason: "failed" });

  // 2. executing -> failed / checking_criteria / reviewing
  assert.deepEqual(nextPhase(mkState("executing"), { hasFailedNode: true }), { phase: "done", reason: "failed" });
  assert.deepEqual(nextPhase(mkState("executing"), { hasCriteria: true }), { phase: "checking_criteria", reason: "all_nodes_merged" });
  assert.deepEqual(nextPhase(mkState("executing"), { hasCriteria: false }), { phase: "reviewing", reason: "all_nodes_merged" });

  // 3. checking_criteria -> extending / done(criteria_unmet) / reviewing
  assert.deepEqual(nextPhase(mkState("checking_criteria", { extend: 0, outer: 0 }), { hasUnmet: true }), { phase: "extending", reason: "criteria_unmet" });
  assert.deepEqual(nextPhase(mkState("checking_criteria", { extend: 2, outer: 2 }), { hasUnmet: true }), { phase: "done", reason: "criteria_unmet" });
  assert.deepEqual(nextPhase(mkState("checking_criteria", { extend: 0, outer: 5 }), { hasUnmet: true }), { phase: "done", reason: "criteria_unmet" });
  assert.deepEqual(nextPhase(mkState("checking_criteria"), { hasUnmet: false }), { phase: "reviewing", reason: "criteria_met" });

  // 4. extending -> executing
  assert.deepEqual(nextPhase(mkState("extending"), {}), { phase: "executing", reason: "extension_planned" });

  // 5. reviewing -> landing / repairing / done(review_rejected)
  assert.deepEqual(nextPhase(mkState("reviewing"), { verdict: "PASS" }), { phase: "landing", reason: "review_passed" });
  assert.deepEqual(nextPhase(mkState("reviewing"), { verdict: "PASS_WITH_NOTES" }), { phase: "landing", reason: "review_passed" });
  assert.deepEqual(nextPhase(mkState("reviewing", { reviewRepair: 0, outer: 0 }), { verdict: "ISSUES" }), { phase: "repairing", reason: "review_issues" });
  assert.deepEqual(nextPhase(mkState("reviewing", { reviewRepair: 2, outer: 2 }), { verdict: "ISSUES" }), { phase: "done", reason: "review_rejected" });
  assert.deepEqual(nextPhase(mkState("reviewing", { reviewRepair: 0, outer: 5 }), { verdict: "ISSUES" }), { phase: "done", reason: "review_rejected" });
  assert.deepEqual(nextPhase(mkState("reviewing"), { verdict: "INCONCLUSIVE" }), { phase: "done", reason: "review_rejected" });
  assert.deepEqual(nextPhase(mkState("reviewing"), { verdict: "ERROR" }), { phase: "done", reason: "review_rejected" });

  // 6. repairing -> executing
  assert.deepEqual(nextPhase(mkState("repairing"), {}), { phase: "executing", reason: "repair_planned" });

  // 7. landing -> done(completed) / done(failed)
  assert.deepEqual(nextPhase(mkState("landing"), { landedOk: true }), { phase: "done", reason: "completed" });
  assert.deepEqual(nextPhase(mkState("landing"), { landedOk: false }), { phase: "done", reason: "failed" });

  // 8. 어느 단계든 cancelled -> done(cancelled)
  for (const ph of ["planning", "executing", "checking_criteria", "extending", "reviewing", "repairing", "landing"]) {
    assert.deepEqual(nextPhase(mkState(ph), { cancelled: true }), { phase: "done", reason: "cancelled" });
  }
});

test("S9-2: 심사원 확인 지적 1건 -> 자동 수리 노드 편성·실행 -> 재심사 PASS -> 착륙 및 completed/verified", async () => {
  const { repo, dataDir } = makeRepo("review-repair-ok");
  const executed = [];
  let reviewRoundSeen = 0;

  const res = await runUlwGraph({
    repoRoot: repo,
    runId: "s9-2",
    goal: "심사 지적 자동 수리 후 착륙",
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: true,
    autoLand: true,
    nodes: [
      { id: "n1", category: "quick", prompt: "a 수정", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "b 수정", writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      executed.push(nodeId);
      if (nodeId === "n1") {
        writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 10; // BUG_HERE\n");
      } else if (nodeId === "n2") {
        writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 20;\n");
      } else if (nodeId.startsWith("repair-")) {
        writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 100;\n");
      }
      return { ok: true, output: `${nodeId} ok` };
    },
    reviewExecutor: async ({ kind, cwd, reviewRound }) => {
      assert.ok(cwd.includes("_review-r"), `심사원 cwd가 심사 작업방이어야 함: ${cwd}`);
      reviewRoundSeen = Math.max(reviewRoundSeen, reviewRound);
      const content = readFileSync(join(cwd, "src/a.mjs"), "utf8");
      if (content.includes("BUG_HERE")) {
        if (kind === "deep") {
          return {
            verdict: "ISSUES",
            findings: [{
              id: "F1",
              severity: "blocker",
              path: "src/a.mjs",
              startLine: 1,
              endLine: 1,
              quote: "BUG_HERE",
              summary: "임시 버그 표지가 남아 있습니다.",
              suggestedFix: "정상 값 100을 반환하도록 수정",
            }],
          };
        }
        return { verdict: "PASS", findings: [] };
      }
      return { verdict: "PASS", findings: [], resolved: ["F1"], unresolved: [] };
    },
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.status, "completed");
  assert.equal(res.verdict, "verified");
  assert.equal(res.landing.landed, true);
  assert.ok(executed.some((id) => id.startsWith("repair-r1-n1")), `수리 노드 실행 누락: ${executed.join(",")}`);
  assert.ok(reviewRoundSeen >= 2);
  assert.ok(readFileSync(join(repo, "src/a.mjs"), "utf8").includes("100"));

  const done = readDone(getRunDir(dataDir, repo, "s9-2"));
  assert.ok(done);
  assert.equal(done.status, "completed");
  assert.equal(done.verdict, "verified");
  assert.equal(done.rounds.reviewRepair, 1);
});

test("S9-3: 심사원이 3회 연속 같은 지적을 내면 수리 2라운드 후 review_rejected/needs_repair로 미착륙 종료", async () => {
  const { repo, dataDir, git } = makeRepo("review-reject");
  const headBefore = git("rev-parse", "HEAD");
  const origA = readFileSync(join(repo, "src/a.mjs"), "utf8");
  let repairTick = 0;

  const res = await runUlwGraph({
    repoRoot: repo,
    runId: "s9-3",
    goal: "계속 실패하는 심사 지적 상한 확인",
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: true,
    autoLand: true,
    nodes: [
      { id: "n1", category: "quick", prompt: "a 수정", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "b 수정", writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      if (nodeId === "n1") {
        writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 1; // PERSIST_BUG v0\n");
      } else if (nodeId === "n2") {
        writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 22;\n");
      } else if (nodeId.startsWith("repair-")) {
        repairTick++;
        // acceptedTip이 전진하도록 파일은 바꾸되 버그는 남겨둠
        writeFileSync(join(cwd, "src/a.mjs"), `export const a = () => ${repairTick + 1}; // PERSIST_BUG v${repairTick}\n`);
      }
      return { ok: true, output: "done" };
    },
    reviewExecutor: async ({ kind }) => {
      if (kind === "deep") {
        return {
          verdict: "ISSUES",
          findings: [{
            id: "F-PERSIST",
            severity: "blocker",
            path: "src/a.mjs",
            startLine: 1,
            endLine: 1,
            quote: "PERSIST_BUG",
            summary: "지속되는 결함입니다.",
          }],
        };
      }
      return { verdict: "PASS", findings: [] };
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, "review_rejected");
  assert.equal(res.verdict, "needs_repair");
  assert.equal(res.landing.landed, false);
  assert.equal(git("rev-parse", "HEAD"), headBefore);
  assert.equal(readFileSync(join(repo, "src/a.mjs"), "utf8"), origA);

  const done = readDone(getRunDir(dataDir, repo, "s9-3"));
  assert.equal(done.status, "review_rejected");
  assert.equal(done.verdict, "needs_repair");
  assert.equal(done.rounds.reviewRepair, 2);
  assert.ok((done.review?.openFindings?.length ?? 0) >= 1);
});

test("S9-4: 기준 2개 중 1개 미충족 -> 연장 노드 편성·실행 -> 다음 대조 충족 -> verified 완료", async () => {
  const { repo, dataDir } = makeRepo("criteria-ok");
  const executed = [];

  const res = await runUlwGraph({
    repoRoot: repo,
    runId: "s9-4",
    goal: "기준표 대조 및 동적 연장 통과",
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: false,
    autoLand: true,
    extendScope: ["src/**"],
    criteria: [
      { id: "C1", text: "src/a.mjs에 READY_A 표지가 있다", check: "node -e 'process.exit(require(\"fs\").readFileSync(\"src/a.mjs\",\"utf8\").includes(\"READY_A\")?0:1)'" },
      { id: "C2", text: "src/b.mjs에 READY_B 표지가 있다", check: "node -e 'process.exit(require(\"fs\").readFileSync(\"src/b.mjs\",\"utf8\").includes(\"READY_B\")?0:1)'" },
    ],
    nodes: [
      { id: "n1", category: "quick", prompt: "a 구현", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "b 구현", writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      executed.push(nodeId);
      if (nodeId === "n1") {
        writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 'READY_A';\n");
      } else if (nodeId === "n2") {
        // 첫 실행에서는 READY_B를 누락
        writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 'MISSING';\n");
      } else if (nodeId.startsWith("extend-")) {
        writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 'READY_B';\n");
      }
      return { ok: true, output: `${nodeId} ok` };
    },
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.status, "completed");
  assert.equal(res.verdict, "verified");
  assert.equal(res.landing.landed, true);
  assert.ok(executed.some((id) => id.startsWith("extend-r1-")), `연장 노드 실행 누락: ${executed.join(",")}`);
  assert.ok(readFileSync(join(repo, "src/b.mjs"), "utf8").includes("READY_B"));

  const done = readDone(getRunDir(dataDir, repo, "s9-4"));
  assert.equal(done.verdict, "verified");
  assert.equal(done.rounds.extend, 1);
  assert.deepEqual(done.criteria.unmet, []);
  assert.deepEqual(done.criteria.met.sort(), ["C1", "C2"]);
});

test("S9-5: 기준이 계속 미충족이면 연장 2라운드 후 criteria_unmet으로 미착륙 종료", async () => {
  const { repo, dataDir, git } = makeRepo("criteria-unmet");
  const headBefore = git("rev-parse", "HEAD");
  let extTick = 0;

  const res = await runUlwGraph({
    repoRoot: repo,
    runId: "s9-5",
    goal: "연장 상한 소진 시 criteria_unmet 확인",
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: false,
    autoLand: true,
    extendScope: ["src/**"],
    criteria: [
      { id: "C1", text: "src/a.mjs에 NEVER_READY 표지가 있어야 한다", check: "node -e 'process.exit(require(\"fs\").readFileSync(\"src/a.mjs\",\"utf8\").includes(\"NEVER_READY\")?0:1)'" },
    ],
    nodes: [
      { id: "n1", category: "quick", prompt: "a 구현", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "b 구현", writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      if (nodeId === "n1") {
        writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 'v0';\n");
      } else if (nodeId === "n2") {
        writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 'v0';\n");
      } else if (nodeId.startsWith("extend-")) {
        extTick++;
        writeFileSync(join(cwd, "src/a.mjs"), `export const a = () => 'still-not-ready-${extTick}';\n`);
      }
      return { ok: true, output: "done" };
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, "criteria_unmet");
  assert.equal(res.verdict, "criteria_unmet");
  assert.equal(res.landing.landed, false);
  assert.equal(git("rev-parse", "HEAD"), headBefore);

  const done = readDone(getRunDir(dataDir, repo, "s9-5"));
  assert.equal(done.status, "criteria_unmet");
  assert.equal(done.verdict, "criteria_unmet");
  assert.equal(done.rounds.extend, 2);
});

test("S9-6: 수리 한 바퀴 뒤 acceptedTip이 변하지 않으면 RunStalled(no_progress)로 즉시 중단한다", async () => {
  const { repo, dataDir } = makeRepo("stalled");
  let repairCalls = 0;

  const res = await runUlwGraph({
    repoRoot: repo,
    runId: "s9-6",
    goal: "무진전 수리 즉시 중단 확인",
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: true,
    autoLand: true,
    nodes: [
      { id: "n1", category: "quick", prompt: "a 수정", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "b 수정", writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      if (nodeId === "n1") {
        writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 1; // STALL_BUG\n");
      } else if (nodeId === "n2") {
        writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 2;\n");
      } else if (nodeId.startsWith("repair-")) {
        repairCalls++;
        // 아무 파일도 바꾸지 않아 acceptedTip의 트리가 전진하지 않음
      }
      return { ok: true, output: "no-op" };
    },
    reviewExecutor: async ({ kind }) => {
      if (kind === "deep") {
        return {
          verdict: "ISSUES",
          findings: [{
            id: "F-STALL",
            severity: "blocker",
            path: "src/a.mjs",
            startLine: 1,
            endLine: 1,
            quote: "STALL_BUG",
            summary: "진전 없는 결함",
          }],
        };
      }
      return { verdict: "PASS", findings: [] };
    },
  });

  assert.equal(res.ok, false);
  assert.equal(repairCalls, 1, "첫 수리 후 무진전이면 2라운드로 넘어가지 않고 즉시 멈춰야 함");
  const { events } = readEventsSince(getRunDir(dataDir, repo, "s9-6"), 0, 200);
  const stalled = events.find((e) => e.type === "RunStalled");
  assert.ok(stalled, `RunStalled 이벤트 누락: ${JSON.stringify(events.map((e) => e.type))}`);
  assert.equal(stalled.payload.reason, "no_progress");
});

test("S9-7: 엔진 중단 후 retry로 재시작해도 rounds 카운터가 0으로 초기화되지 않고 유지된다", async () => {
  const { repo, dataDir } = makeRepo("retry-rounds");
  const runId = "s9-7";

  // 1차 실행에서 n2가 실패해 중단
  const r1 = await runUlwGraph({
    repoRoot: repo,
    runId,
    goal: "retry 시 rounds 보존",
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: false,
    autoLand: false,
    maxRepairRounds: 0,
    nodes: [
      { id: "n1", category: "quick", prompt: "a", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "b", writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      if (nodeId === "n1") {
        writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 9;\n");
        return { ok: true, output: "ok" };
      }
      return { ok: false, rawStderr: "fail once" };
    },
  });
  assert.equal(r1.ok, false);

  // 저장된 state.json에 이전 rounds 값(extend: 1, reviewRepair: 1, outer: 2)을 기록해 재시작 보존 검증
  const runDir = getRunDir(dataDir, repo, runId);
  const statePath = join(runDir, "state.json");
  const saved = JSON.parse(readFileSync(statePath, "utf8"));
  saved.rounds = { extend: 1, reviewRepair: 1, outer: 2 };
  writeJsonAtomic(statePath, saved, 0o600);

  const r2 = await retryUlwRun({
    repoRoot: repo,
    runId,
    dataDir,
    env: BARE_ENV,
    enableCrossReview: false,
    autoLand: false,
    customExecutor: async ({ nodeId, cwd }) => {
      if (nodeId === "n2") writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 99;\n");
      return { ok: true, output: "ok" };
    },
  });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(after.rounds.extend, 1);
  assert.equal(after.rounds.reviewRepair, 1);
  assert.ok(after.rounds.outer >= 2);
});

test("S9-8: 직행(direct_single) 명세에서는 노드 2개가 접혀 작업방 1회·작업원 1회만 실행된다", async () => {
  const { repo, dataDir } = makeRepo("direct-single");
  const worktrees = new Set();
  let calls = 0;

  const res = await runUlwGraph({
    repoRoot: repo,
    runId: "s9-8",
    goal: "단일 고난도 작업 직행",
    isTightlyCoupledSingleProblem: true,
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: false,
    autoLand: true,
    nodes: [
      { id: "n1", category: "quick", prompt: "a 고치기", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "b 고치기", writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ cwd }) => {
      calls++;
      worktrees.add(cwd);
      writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 11;\n");
      writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 22;\n");
      return { ok: true, output: "single shot" };
    },
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.mode, "direct_single");
  assert.equal(calls, 1);
  assert.equal(worktrees.size, 1);
  assert.equal(Object.keys(res.nodes).length, 1);
});

test("S9-9: 노드도 목표도 없는 명세는 nodes_or_goal_required로 거절된다", async () => {
  const { repo, dataDir } = makeRepo("empty-spec");
  const p = planUlwRun({ goal: "", nodes: [], env: BARE_ENV });
  assert.equal(p.ok, false);
  assert.equal(p.code, "nodes_or_goal_required");

  const r = await runUlwGraph({
    repoRoot: repo,
    runId: "s9-9",
    goal: "",
    nodes: [],
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: false,
    customExecutor: async () => ({ ok: true }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, "nodes_or_goal_required");
});

test("S9-10: 실행 중 cancel 명령 수신 시 작업원이 중단되고 done.json이 cancelled이며 본 저장소/HEAD가 보존된다", async () => {
  const { repo, dataDir, git } = makeRepo("cancel");
  const headBefore = git("rev-parse", "HEAD");
  const origA = readFileSync(join(repo, "src/a.mjs"), "utf8");
  const runId = "s9-10";
  const runDir = getRunDir(dataDir, repo, runId);
  let abortSeen = false;

  const res = await runUlwGraph({
    repoRoot: repo,
    runId,
    goal: "실행 중 취소 테스트",
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: false,
    autoLand: true,
    controlPollMs: 40,
    globalConcurrency: 1,
    nodes: [
      { id: "n1", category: "quick", prompt: "긴 작업", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "후속 작업", dependsOn: ["n1"], writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, signal, cwd }) => {
      if (nodeId === "n1") {
        writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 999;\n");
        enqueueControl(runDir, { type: "cancel", payload: { reason: "사용자 취소" } });
        await new Promise((resolveWait) => {
          if (signal?.aborted) { abortSeen = true; resolveWait(); return; }
          const t = setTimeout(resolveWait, 3000);
          signal?.addEventListener("abort", () => {
            abortSeen = true;
            clearTimeout(t);
            resolveWait();
          }, { once: true });
        });
        return { ok: false, failureKind: "aborted", error: "cancelled" };
      }
      return { ok: true };
    },
  });

  assert.equal(abortSeen, true, "cancel 명령 수신 시 작업원 signal이 중단되어야 함");
  assert.equal(res.ok, false);
  assert.equal(res.status, "cancelled");
  assert.equal(res.verdict, "cancelled");
  assert.equal(res.landing.landed, false);
  assert.equal(git("rev-parse", "HEAD"), headBefore);
  assert.equal(readFileSync(join(repo, "src/a.mjs"), "utf8"), origA);

  const done = readDone(runDir);
  assert.ok(done);
  assert.equal(done.status, "cancelled");
  assert.equal(done.verdict, "cancelled");
  const { events } = readEventsSince(runDir, 0, 200);
  assert.ok(events.some((e) => e.type === "CancelRequested"));
});

test("S9-11: 아직 시작하지 않은 노드에 대한 steer가 지시서에 들어가고 SteerApplied 이벤트가 남는다", async () => {
  const { repo, dataDir } = makeRepo("steer-apply", { "src/c.mjs": "export const c = () => 3;\n" });
  const runId = "s9-11";
  const runDir = getRunDir(dataDir, repo, runId);
  let n3Prompt = "";

  const res = await runUlwGraph({
    repoRoot: repo,
    runId,
    goal: "방향 전환 적용 확인",
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: false,
    autoLand: false,
    controlPollMs: 30,
    nodes: [
      { id: "n1", category: "quick", prompt: "선행 작업 1", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "선행 작업 2", writeScope: ["src/b.mjs"] },
      { id: "n3", category: "quick", prompt: "후행 작업", dependsOn: ["n1", "n2"], writeScope: ["src/c.mjs"] },
    ],
    customExecutor: async ({ nodeId, prompt, cwd }) => {
      if (nodeId === "n1") {
        enqueueControl(runDir, {
          type: "steer",
          payload: { text: "오류 메시지는 한국어로 통일해 줘", nodeId: "n3" },
        });
        writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 2;\n");
      } else if (nodeId === "n2") {
        writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 3;\n");
      } else if (nodeId === "n3") {
        n3Prompt = prompt;
        writeFileSync(join(cwd, "src/c.mjs"), "export const c = () => 4;\n");
      }
      return { ok: true, output: "ok" };
    },
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(n3Prompt.includes("오류 메시지는 한국어로 통일해 줘"), `steer 문구 미반영: ${n3Prompt}`);
  assert.ok(n3Prompt.includes("[사용자가 실행 중에 보낸 방향 조정]"));
  const { events } = readEventsSince(runDir, 0, 200);
  assert.ok(events.some((e) => e.type === "SteerApplied"));
});

test("S9-12: 목표(goal)를 바꾸려는 steer는 SteerRejected(contract_change_requires_amend)로 거절된다", async () => {
  const { repo, dataDir } = makeRepo("steer-reject");
  const runId = "s9-12";
  const runDir = getRunDir(dataDir, repo, runId);

  const res = await runUlwGraph({
    repoRoot: repo,
    runId,
    goal: "원래 목표",
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: false,
    autoLand: false,
    controlPollMs: 30,
    nodes: [
      { id: "n1", category: "quick", prompt: "작업1", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "작업2", dependsOn: ["n1"], writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      if (nodeId === "n1") {
        enqueueControl(runDir, {
          type: "steer",
          payload: { text: "목표를 바꿔줘", goal: "전혀 다른 목표" },
        });
        writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 2;\n");
      } else {
        writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 3;\n");
      }
      return { ok: true, output: "ok" };
    },
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  const { events } = readEventsSince(runDir, 0, 200);
  const rej = events.find((e) => e.type === "SteerRejected");
  assert.ok(rej, `SteerRejected 이벤트 누락: ${JSON.stringify(events.map((e) => e.type))}`);
  assert.equal(rej.payload.reason, "contract_change_requires_amend");
});

test("S9-13: 제자리 수리(같은 모델)는 session.mode=resume, 새 출발 복구(clean_slate)는 session.mode=new로 호출된다", async () => {
  const { repo, dataDir } = makeRepo("session-resume");
  const seenSessions = [];
  let attempt = 0;

  const res = await runUlwGraph({
    repoRoot: repo,
    runId: "s9-13",
    goal: "제자리 수리 세션 이어받기 vs 새 출발 새 세션",
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: false,
    autoLand: false,
    maxRepairRounds: 3,
    nodes: [
      { id: "n1", category: "quick", prompt: "a 수정", writeScope: ["src/a.mjs", "test/a.test.mjs"], allowTestMutation: true, verifyCmd: "node --test test/a.test.mjs" },
      { id: "n2", category: "quick", prompt: "b 수정", writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, cwd, session }) => {
      if (nodeId !== "n1") {
        writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 20;\n");
        return { ok: true };
      }
      attempt++;
      seenSessions.push({ attempt, session });
      if (attempt === 1) {
        // 1차: 단순 테스트 실패 -> in_place 수리 유도
        writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 'not-a-number';\n");
        return { ok: true, output: "try 1", sessionRef: { runner: "pi", id: "sess-n1-first", dir: "/tmp/s" } };
      }
      if (attempt === 2) {
        // 2차(in_place): 눈속임(.skip) 주입 -> clean_slate 유도
        const skipWord = "test" + "." + "skip";
        writeFileSync(join(cwd, "test/a.test.mjs"), `import test from "node:test"; ${skipWord}("a", () => {});\n`);
        return { ok: true, output: "try 2", sessionRef: { runner: "pi", id: "sess-n1-first", dir: "/tmp/s" } };
      }
      // 3차(clean_slate): 정상 통과
      writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 42;\n");
      return { ok: true, output: "try 3" };
    },
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(seenSessions.length, 3);
  assert.equal(seenSessions[0].session?.mode, "new");
  assert.equal(seenSessions[1].session?.mode, "resume");
  assert.equal(seenSessions[1].session?.id, "sess-n1-first");
  assert.equal(seenSessions[2].session?.mode, "new");
  assert.notEqual(seenSessions[2].session?.id, "sess-n1-first");
});

test("S9-14: 재심사(2라운드)에서는 같은 심사원이 직전 sessionRef로 resume 호출된다", async () => {
  const { repo, dataDir } = makeRepo("review-resume");
  const reviewSessions = [];

  const res = await runUlwGraph({
    repoRoot: repo,
    runId: "s9-14",
    goal: "재심사 세션 이어받기 확인",
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: true,
    autoLand: true,
    nodes: [
      { id: "n1", category: "quick", prompt: "a", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "b", writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      if (nodeId === "n1") writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 1; // FIX_ME\n");
      else if (nodeId === "n2") writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 2;\n");
      else if (nodeId.startsWith("repair-")) writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 2;\n");
      return { ok: true };
    },
    reviewExecutor: async ({ kind, cwd, reviewRound, session }) => {
      reviewSessions.push({ kind, reviewRound, session });
      const txt = readFileSync(join(cwd, "src/a.mjs"), "utf8");
      if (txt.includes("FIX_ME")) {
        if (kind === "deep") {
          return {
            verdict: "ISSUES",
            sessionRef: { runner: "codex", id: "rev-deep-sess-1", dir: null },
            findings: [{ id: "F1", severity: "major", path: "src/a.mjs", startLine: 1, endLine: 1, quote: "FIX_ME", summary: "수정 필요" }],
          };
        }
        return { verdict: "PASS", sessionRef: { runner: "pi", id: "rev-wide-sess-1", dir: null }, findings: [] };
      }
      return { verdict: "PASS", findings: [], resolved: ["F1"] };
    },
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  const r2Deep = reviewSessions.find((s) => s.reviewRound === 2 && s.kind === "deep");
  assert.ok(r2Deep, `2라운드 deep 호출 누락: ${JSON.stringify(reviewSessions)}`);
  assert.equal(r2Deep.session?.mode, "resume");
  assert.equal(r2Deep.session?.id, "rev-deep-sess-1");
});

test("S9-15: 완료, 실패, 취소, 반려 모든 종료 경로에서 done.json이 정확히 생성된다", async () => {
  const { repo, dataDir } = makeRepo("done-all");

  // 1) 완료
  await runUlwGraph({
    repoRoot: repo, runId: "done-ok", goal: "ok", dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: false,
    nodes: [{ id: "n1", prompt: "a", writeScope: ["src/a.mjs"] }],
    customExecutor: async ({ cwd }) => { writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 10;\n"); return { ok: true }; },
  });
  assert.equal(readDone(getRunDir(dataDir, repo, "done-ok"))?.status, "completed");

  // 2) 실패
  await runUlwGraph({
    repoRoot: repo, runId: "done-fail", goal: "fail", dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: false, maxRepairRounds: 0,
    nodes: [{ id: "n1", prompt: "a", writeScope: ["src/a.mjs"] }],
    customExecutor: async () => ({ ok: false, rawStderr: "boom" }),
  });
  assert.equal(readDone(getRunDir(dataDir, repo, "done-fail"))?.status, "failed");

  // 3) 취소
  const ac = new AbortController();
  ac.abort();
  await runUlwGraph({
    repoRoot: repo, runId: "done-cancel", goal: "cancel", dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: false, signal: ac.signal,
    nodes: [{ id: "n1", prompt: "a", writeScope: ["src/a.mjs"] }],
    customExecutor: async () => ({ ok: true }),
  });
  assert.equal(readDone(getRunDir(dataDir, repo, "done-cancel"))?.status, "cancelled");

  // 4) 반려
  await runUlwGraph({
    repoRoot: repo, runId: "done-reject", goal: "reject", dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: true, autoLand: false,
    nodes: [
      { id: "n1", prompt: "a", writeScope: ["src/a.mjs"] },
      { id: "n2", prompt: "b", writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      if (nodeId === "n1") writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 2;\n");
      else writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 3;\n");
      return { ok: true };
    },
    reviewExecutor: async () => ({ verdict: "INCONCLUSIVE", findings: [] }),
  });
  assert.equal(readDone(getRunDir(dataDir, repo, "done-reject"))?.status, "review_rejected");
});

test("S9-16: 버전 1 형식의 state.json으로도 retryUlwRun이 호환 동작한다", async () => {
  const { repo, dataDir, git } = makeRepo("v1-compat");
  const baseSha = git("rev-parse", "HEAD");
  const runId = "s9-16-v1";
  const runDir = getRunDir(dataDir, repo, runId);
  mkdirSync(join(runDir, "handoffs"), { recursive: true });

  // schemaVersion 1 최소 상태 파일(rounds/review/steering/criteria/phase 없음)
  writeJsonAtomic(join(runDir, "state.json"), {
    schemaVersion: 1,
    runId,
    repoRoot: repo,
    goal: "v1 호환 재실행",
    mode: "dag_graph",
    baseSha,
    acceptedTip: baseSha,
    baseline: { captured: false, passed: true, signatures: [] },
    definitionNodes: [
      { id: "n1", category: "quick", prompt: "a", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "b", writeScope: ["src/b.mjs"] },
    ],
    options: { maxRepairRounds: 0, confidentialMode: false },
    nodes: {
      n1: { id: "n1", status: "accepted", outputDigest: "d1", changedFiles: [] },
      n2: { id: "n2", status: "failed", error: "old fail", changedFiles: [] },
    },
    startedAt: "2026-12-13T00:00:00.000Z",
    finishedAt: "2026-12-13T00:01:00.000Z",
    status: "failed",
    walSeq: 3,
  }, 0o600);

  const r = await retryUlwRun({
    repoRoot: repo,
    runId,
    dataDir,
    env: BARE_ENV,
    enableCrossReview: false,
    autoLand: false,
    customExecutor: async ({ nodeId, cwd }) => {
      if (nodeId === "n2") writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 77;\n");
      return { ok: true, output: "v1 recovered" };
    },
  });

  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.status, "completed");
  const upgraded = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8"));
  assert.equal(upgraded.schemaVersion, 2);
  assert.ok(upgraded.rounds && typeof upgraded.rounds.outer === "number");
});

test("S9-17: 실행 종료 후 심사 작업방(_review-*)이 하나도 남아 있지 않고 CLI/notify 계약이 동작한다", async () => {
  const { repo, dataDir } = makeRepo("review-cleanup");
  const runId = "s9-17";
  const wtInfo = siblingWorktreePath(repo, runId, "probe");

  const res = await runUlwGraph({
    repoRoot: repo,
    runId,
    goal: "심사 작업방 정리 확인",
    dataDir,
    env: BARE_ENV,
    quotaGuard: false,
    enableCrossReview: true,
    autoLand: false,
    nodes: [
      { id: "n1", category: "quick", prompt: "a", writeScope: ["src/a.mjs"] },
      { id: "n2", category: "quick", prompt: "b", writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      if (nodeId === "n1") writeFileSync(join(cwd, "src/a.mjs"), "export const a = () => 12;\n");
      else writeFileSync(join(cwd, "src/b.mjs"), "export const b = () => 23;\n");
      return { ok: true };
    },
    reviewExecutor: async ({ cwd }) => {
      assert.ok(existsSync(cwd), "심사 중에는 심사 작업방이 존재해야 함");
      return { verdict: "PASS", findings: [] };
    },
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  if (existsSync(wtInfo.runDir)) {
    const leftover = readdirSync(wtInfo.runDir).filter((n) => n.startsWith("_review-"));
    assert.deepEqual(leftover, [], `심사 작업방 잔존: ${leftover.join(",")}`);
  }
  assert.equal(existsSync(wtInfo.runDir), false);

  // CLI status(liveness 포함), events, wait, cancel, steer 및 spawnDetachedUlwRun notify 필드 확인
  const stCli = await runCliUlw(["status", "--cwd", repo, "--data-dir", dataDir, "--run-id", runId], { silent: true, env: BARE_ENV });
  assert.equal(stCli.code, 0);
  assert.equal(stCli.payload.liveness?.state, "finished");

  const evCli = await runCliUlw(["events", "--cwd", repo, "--data-dir", dataDir, "--run-id", runId, "--since-seq", "0"], { silent: true, env: BARE_ENV });
  assert.equal(evCli.code, 0);
  assert.ok(Array.isArray(evCli.payload.events) && evCli.payload.events.length > 0);

  const waitCli = await runCliUlw(["wait", "--cwd", repo, "--data-dir", dataDir, "--run-id", runId, "--timeout-ms", "100"], { silent: true, env: BARE_ENV });
  assert.equal(waitCli.code, 0);
  assert.equal(waitCli.payload.done, true);

  const steerCli = await runCliUlw(["steer", "--cwd", repo, "--data-dir", dataDir, "--run-id", runId, "--text", "안내"], { silent: true, env: BARE_ENV });
  assert.equal(steerCli.code, 0);
  assert.equal(steerCli.payload.accepted, true);

  const cancelCli = await runCliUlw(["cancel", "--cwd", repo, "--data-dir", dataDir, "--run-id", runId, "--reason", "테스트"], { silent: true, env: BARE_ENV });
  assert.equal(cancelCli.code, 0);
  assert.equal(cancelCli.payload.accepted, true);

  assert.equal(readLiveness(getRunDir(dataDir, repo, runId)).state, "finished");
});
