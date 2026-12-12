// ulw 엔진·작업방 감사 결함(L2U-02/04/05/06/07/09/11/12/17/18) 회귀 테스트
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cleanGitEnv } from "../scripts/core/io.mjs";
import {
  amendUlwRun, inspectUlwReadiness, planUlwRun, retryUlwRun, runCliUlw, runCrossFamilyReviewGate, runUlwGraph,
} from "../scripts/ulw/engine.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const BARE_ENV = { ...process.env, PATH: "/usr/bin:/bin" };
const OUTERS = [];
test.after(() => { for (const d of OUTERS) rmSync(d, { recursive: true, force: true }); });

function makeRepo(prefix, files = {}) {
  const outer = mkdtempSync(join(tmpdir(), `hstack-regress-ulw-${prefix}-`));
  OUTERS.push(outer);
  const repo = join(outer, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: repo, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "ulw@example.test");
  git("config", "user.name", "ULW Tester");
  const all = { "src/a.mjs": "export const a = 1;\n", "src/b.mjs": "export const b = 2;\n", ...files };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), body);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return { outer, repo, dataDir: join(outer, "data"), git };
}

const TWO_NODES = [
  { id: "n1", category: "quick", prompt: "edit a", writeScope: ["src/a.mjs"] },
  { id: "n2", category: "quick", prompt: "edit b", writeScope: ["src/b.mjs"] },
];
const writeOwn = (nodeId, cwd) => writeFileSync(join(cwd, nodeId === "n1" ? "src/a.mjs" : "src/b.mjs"), `export const v = "${nodeId}";\n`);

test("L2U-02: direct_single 판정 시 모든 작업원이 plan.directRoute 모델로 실행된다", async () => {
  const { repo, dataDir } = makeRepo("direct");
  const plan = planUlwRun({ nodes: TWO_NODES, isTightlyCoupledSingleProblem: true, env: BARE_ENV });
  assert.equal(plan.mode, "direct_single");
  const calls = [];
  const r = await runUlwGraph({
    repoRoot: repo, runId: "direct1", dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: false,
    isTightlyCoupledSingleProblem: true, nodes: TWO_NODES,
    customExecutor: async ({ nodeId, model, effort, cwd }) => { calls.push({ model, effort }); writeOwn(nodeId, cwd); return { ok: true, output: "done" }; },
  });
  assert.equal(r.ok, true);
  assert.equal(r.mode, "direct_single");
  assert.ok(calls.length >= 1);
  for (const c of calls) assert.deepEqual(c, { model: plan.directRoute.model, effort: plan.directRoute.effort });
});

test("L2U-04: 중단 신호 이후 새 작업원·라운드·노드를 시작하지 않고 cancelled로 끝난다", async () => {
  const { repo, dataDir } = makeRepo("abort");
  const ac = new AbortController();
  const calls = [];
  const r = await runUlwGraph({
    repoRoot: repo, runId: "abort1", dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: false,
    globalConcurrency: 1, maxRepairRounds: 3, nodes: TWO_NODES, signal: ac.signal,
    customExecutor: async ({ nodeId }) => { calls.push(nodeId); ac.abort(); return { ok: false, failureKind: "aborted", error: "Aborted by user" }; },
  });
  assert.equal(calls.length, 1);
  assert.equal(r.ok, false);
  assert.equal(r.status, "cancelled");
  assert.ok(Object.values(r.nodes).every((n) => n.status === "cancelled"), JSON.stringify(Object.values(r.nodes).map((n) => n.status)));
  assert.equal(r.landing.landed, false);
});

async function failFirstRun(repo, dataDir, runId, gateFile) {
  const firstModels = [];
  const r = await runUlwGraph({
    repoRoot: repo, runId, dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: false,
    confidentialMode: true, maxRepairRounds: 0, integrationVerifyCmd: `echo ran >> '${gateFile}'`, nodes: TWO_NODES,
    customExecutor: async ({ model }) => { firstModels.push(model); return { ok: false, failureKind: "execution_error", error: "boom" }; },
  });
  assert.equal(r.ok, false);
  assert.ok(firstModels.every((m) => !m.startsWith("gemini")), firstModels.join(","));
}
const gateRuns = (f) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).length : 0);

test("L2U-05: retry는 confidentialMode와 integrationVerifyCmd를 유지한다", async () => {
  const { repo, dataDir, outer } = makeRepo("retry");
  const gateFile = join(outer, "gate-retry.txt");
  await failFirstRun(repo, dataDir, "conf1", gateFile);
  const models = [];
  const rr = await retryUlwRun({
    repoRoot: repo, runId: "conf1", dataDir, env: BARE_ENV, enableCrossReview: false, autoLand: false,
    customExecutor: async ({ model, nodeId, cwd }) => { models.push(model); writeOwn(nodeId, cwd); return { ok: true, output: "ok" }; },
  });
  assert.equal(rr.ok, true, JSON.stringify(rr.nodes));
  assert.ok(models.length > 0 && models.every((m) => !m.startsWith("gemini")), models.join(","));
  assert.equal(gateRuns(gateFile), 2);
});

test("L2U-05: amend도 confidentialMode와 integrationVerifyCmd를 유지한다", async () => {
  const { repo, dataDir, outer } = makeRepo("amend");
  const gateFile = join(outer, "gate-amend.txt");
  await failFirstRun(repo, dataDir, "conf2", gateFile);
  const models = [];
  const ar = await amendUlwRun({
    repoRoot: repo, runId: "conf2", dataDir, env: BARE_ENV, enableCrossReview: false, autoLand: false, nodes: TWO_NODES,
    customExecutor: async ({ model, nodeId, cwd }) => { models.push(model); writeOwn(nodeId, cwd); return { ok: true, output: "ok" }; },
  });
  assert.equal(ar.ok, true, JSON.stringify(ar.nodes));
  assert.ok(models.length > 0 && models.every((m) => !m.startsWith("gemini")), models.join(","));
  assert.equal(gateRuns(gateFile), 2);
});

test("L2U-06: 읽기 전용 노드가 실제 저장소에 쓰면 노드가 실패한다", async () => {
  const { repo, dataDir } = makeRepo("ro");
  const r = await runUlwGraph({
    repoRoot: repo, runId: "ro1", dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: false,
    nodes: [
      { id: "scan1", category: "quick", role: "review", prompt: "review only" },
      { id: "scan2", category: "quick", role: "review", prompt: "review only", dependsOn: ["scan1"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      if (nodeId === "scan1") writeFileSync(join(cwd, "src/a.mjs"), "export const a = 'tampered';\n");
      return { ok: true, output: "ok" };
    },
  });
  assert.equal(r.nodes.scan1.status, "failed");
  assert.equal(r.nodes.scan2.status, "skipped");
  assert.equal(r.ok, false);
});

test("L2U-06: 읽기 전용 노드의 커밋·새 파일도 적발하고, 쓰지 않는 노드는 통과한다", async () => {
  const { repo, dataDir } = makeRepo("ro2");
  const r = await runUlwGraph({
    repoRoot: repo, runId: "ro2", dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: false,
    nodes: [
      { id: "clean", category: "quick", role: "review", prompt: "review only" },
      { id: "committer", category: "quick", role: "review", prompt: "review only", dependsOn: ["clean"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      if (nodeId === "committer") {
        writeFileSync(join(cwd, "new.txt"), "x\n");
        const g = (...a) => execFileSync("git", a, { cwd, env: cleanGitEnv(), stdio: "ignore" });
        g("add", "new.txt");
        g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "sneaky");
      }
      return { ok: true, output: "ok" };
    },
  });
  assert.equal(r.nodes.clean.status, "accepted");
  assert.equal(r.nodes.committer.status, "failed");
});

test("L2U-07: 준비 상태 점검은 --cwd와 무관하게 플러그인 루트의 스킬을 본다", async () => {
  const { repo } = makeRepo("ready");
  assert.equal(inspectUlwReadiness({ env: BARE_ENV, root: repo }).skillExists, true);
  const cli = await runCliUlw(["runners", "--cwd", repo, "--no-quota-guard"], { silent: true, env: BARE_ENV });
  assert.equal(cli.payload.skillExists, true);
  assert.equal(cli.payload.hamModeSkillExists, true);
  assert.equal(cli.payload.squadSkillExists, true);
  assert.equal(inspectUlwReadiness({ env: BARE_ENV, root: REPO_ROOT }).skillExists, true);
});

test("L2U-09: 정수형 노드 id가 있어도 생산자 계열은 쓰기 노드 기준으로 고른다", () => {
  const p = planUlwRun({
    env: BARE_ENV,
    nodes: [
      { id: "writer", category: "ultrabrain", prompt: "change core", writeScope: ["src/a.mjs"] },
      { id: "1", category: "quick", prompt: "read only scan", writeScope: [] },
    ],
  });
  assert.equal(p.ok, true);
  assert.notEqual(p.assignments.writer.family, p.assignments["1"].family);
  assert.deepEqual(p.crossReviewers.producerFamilies, [p.assignments.writer.family]);
});

async function baselineRun(prefix, checkBody, nodeCheckBody = checkBody) {
  const { repo, dataDir } = makeRepo(prefix, { "check.sh": checkBody });
  return runUlwGraph({
    repoRoot: repo, runId: prefix, dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: false, maxRepairRounds: 0,
    baselineVerifyCmd: "sh check.sh",
    nodes: [
      { id: "n1", category: "quick", prompt: "edit a", writeScope: ["src/a.mjs", "check.sh"], verifyCmd: "sh check.sh" },
      { id: "n2", category: "quick", prompt: "edit b", writeScope: ["src/b.mjs"] },
    ],
    customExecutor: async ({ nodeId, cwd }) => {
      writeOwn(nodeId, cwd);
      if (nodeId === "n1" && nodeCheckBody !== checkBody) writeFileSync(join(cwd, "check.sh"), nodeCheckBody);
      return { ok: true };
    },
  });
}

test("L2U-11: 여러 줄 기존 실패도 기준선과 같으면 면제되고, 새 실패는 면제되지 않는다", async () => {
  const legacy = "#!/bin/sh\necho 'Error: legacy test broken' >&2\necho '    at legacy.mjs' >&2\nexit 1\n";
  const same = await baselineRun("base-multi", legacy);
  assert.equal(same.baseline.passed, false);
  assert.equal(same.nodes.n1.status, "merged", same.nodes.n1.error);
  const extra = "#!/bin/sh\necho 'Error: legacy test broken' >&2\necho 'not ok 2 - brand new failure' >&2\nexit 1\n";
  const worse = await baselineRun("base-new", legacy, extra);
  assert.equal(worse.nodes.n1.status, "failed");
});

test("L2U-12: 끝난 실행은 refs/hstack-ulw/<run>/ 와 빈 옆자리 폴더를 남기지 않는다", async () => {
  const { repo, dataDir, git, outer } = makeRepo("leak");
  const r = await runUlwGraph({
    repoRoot: repo, runId: "leak1", dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: true, nodes: TWO_NODES,
    customExecutor: async ({ nodeId, cwd }) => { writeOwn(nodeId, cwd); return { ok: true }; },
  });
  assert.equal(r.ok, true);
  assert.equal(r.landing.landed, true);
  assert.equal(git("for-each-ref", "--format=%(refname)", "refs/hstack-ulw/"), "");
  assert.equal(existsSync(join(outer, "repo.hstack-wt")), false);

  // 착륙하지 않은 실행은 accepted 통합 ref만 보존(후속 retry/수동 반영용), 노드 고정 ref는 정리
  const r2 = await runUlwGraph({
    repoRoot: repo, runId: "keep1", dataDir, env: BARE_ENV, quotaGuard: false, enableCrossReview: false, autoLand: false, nodes: TWO_NODES,
    customExecutor: async ({ nodeId, cwd }) => { writeFileSync(join(cwd, nodeId === "n1" ? "src/a.mjs" : "src/b.mjs"), "export const k = 3;\n"); return { ok: true }; },
  });
  assert.equal(r2.ok, true);
  assert.equal(git("for-each-ref", "--format=%(refname)", "refs/hstack-ulw/"), "refs/hstack-ulw/keep1/accepted");
  assert.equal(git("rev-parse", "refs/hstack-ulw/keep1/accepted"), r2.acceptedTip);
  assert.equal(existsSync(join(outer, "repo.hstack-wt")), false);
});

function fakeReviewerBin(outer, answer) {
  const bin = mkdtempSync(join(outer, "bin-"));
  for (const b of ["codex", "pi", "agy", "claude"]) {
    writeFileSync(join(bin, b), `#!/bin/sh\ncat >/dev/null 2>&1\necho '${JSON.stringify({ result: answer })}'\n`);
    chmodSync(join(bin, b), 0o755);
  }
  return bin;
}

test("L2U-17: 검수자 실행 실패 시 교차 검수는 닫힌 채 실패하고, 구조화 판정을 읽는다", async () => {
  const { repo, outer } = makeRepo("review");
  const home = mkdtempSync(join(outer, "home-"));
  const producer = [{ model: "claude-opus-5-5", family: "anthropic", effort: "medium", runner: "claude" }];
  const gate = (PATH) => runCrossFamilyReviewGate({
    repoRoot: repo, runId: "rv", producerAssignments: producer, changedFiles: ["src/a.mjs"], env: { ...BARE_ENV, HOME: home, PATH },
  });
  const noCli = await gate("/usr/bin:/bin");
  assert.equal(noCli.ok, false);
  assert.notEqual(noCli.verdict, "PASS");
  const wordy = await gate(`${fakeReviewerBin(outer, "PASS - no ISSUES found")}:/usr/bin:/bin`);
  assert.equal(wordy.verdict, "PASS");
  assert.equal(wordy.ok, true);
  const structured = await gate(`${fakeReviewerBin(outer, "src/a.mjs:1 broken contract\nVERDICT: ISSUES")}:/usr/bin:/bin`);
  assert.equal(structured.verdict, "ISSUES");
  assert.equal(structured.ok, false);
  const passToken = await gate(`${fakeReviewerBin(outer, "checked everything, ISSUES none\nVERDICT: PASS")}:/usr/bin:/bin`);
  assert.equal(passToken.verdict, "PASS");
  const garbled = await gate(`${fakeReviewerBin(outer, "rate limited, try later")}:/usr/bin:/bin`);
  assert.equal(garbled.ok, false);
});

test("L2U-17: 검수자 실행 실패 시 runUlwGraph는 착륙하지 않는다", async () => {
  const { repo, dataDir, outer, git } = makeRepo("review-run");
  const head = git("rev-parse", "HEAD");
  const r = await runUlwGraph({
    repoRoot: repo, runId: "rvrun", dataDir, env: { ...BARE_ENV, HOME: mkdtempSync(join(outer, "home-")) }, quotaGuard: false, autoLand: true, nodes: TWO_NODES,
    customExecutor: async ({ nodeId, cwd }) => { writeOwn(nodeId, cwd); return { ok: true }; },
    reviewExecutor: async ({ kind }) => (kind === "deep" ? { verdict: "PASS", findings: [] } : { verdict: "ERROR", findings: [{ summary: "reviewer crashed" }] }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.crossReview.ok, false);
  assert.equal(r.landing.landed, false);
  assert.equal(git("rev-parse", "HEAD"), head);
});

test("L2U-18: 같은 배정을 두 번 넘기는 무의미한 불변성 검사 호출과 그 죽은 export가 없다", () => {
  for (const rel of ["scripts/ulw/engine.mjs", "scripts/ulw/router.mjs"]) {
    assert.equal(readFileSync(join(REPO_ROOT, rel), "utf8").includes("assertImmutableMidNodeTransition"), false, rel);
  }
});
