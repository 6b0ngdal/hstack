// squad 비용 잠금: 전역·프로젝트 설정 병합(H1)과 엔진 실행 지점 잠금(H2) 회귀 테스트
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { cleanGitEnv, computeWorkspaceKey } from "../scripts/core/io.mjs";
import { HOSTS } from "../scripts/host/host.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import {
  amendUlwRun, retryUlwRun, runCliUlw, runCrossFamilyReviewGate, runTwoStageLosslessSynthesis, runUlwGraph, spawnDetachedUlwRun,
} from "../scripts/ulw/engine.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SERVER = join(REPO_ROOT, "scripts", "mcp", "server.mjs");
const ENGINE_URL = new URL("../scripts/ulw/engine.mjs", import.meta.url).href;
const ROOT = mkdtempSync(join(tmpdir(), "hstack-squad-lock-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;
const tmp = (name) => { const d = join(ROOT, `${name}-${++seq}`); mkdirSync(d, { recursive: true }); return d; };
const NODES = [{ id: "n1", category: "quick", prompt: "edit a", writeScope: ["src/a.mjs"] }];

function makeRepo(projectConfig = null) {
  const repo = tmp("repo");
  const git = (...args) => execFileSync("git", args, { cwd: repo, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "lock@example.test");
  git("config", "user.name", "Lock Tester");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "a.mjs"), "export const a = 1;\n");
  if (projectConfig) {
    mkdirSync(join(repo, ".hstack"), { recursive: true });
    writeFileSync(join(repo, ".hstack", "config.json"), JSON.stringify(projectConfig));
  }
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return repo;
}
function globalConfig(cfg) {
  const home = tmp("home");
  mkdirSync(join(home, ".hstack"), { recursive: true });
  const p = join(home, ".hstack", "config.json");
  writeFileSync(p, JSON.stringify(cfg));
  return { home, path: p };
}
const OFF_GLOBAL = () => ({ HSTACK_GLOBAL_CONFIG: globalConfig({ squadMode: "off" }).path });
const isDisabled = (res) => res?.ok === false && res?.code === "ERR_SQUAD_DISABLED";

test("H1: 전역 squadMode off는 저장소의 .hstack/config.json squadMode on으로 풀리지 않는다", () => {
  const repoOn = makeRepo({ squadMode: "on" });
  const env = OFF_GLOBAL();
  const dataDir = tmp("data");
  const handler = createMcpServerHandler({ cwd: repoOn, dataDir, host: HOSTS.ANTIGRAVITY, env });
  const res = handler.callTool("manage_squad", { action: "plan", spec: { goal: "x", nodes: NODES } }, { host: HOSTS.ANTIGRAVITY, cwd: repoOn, dataDir });
  assert.equal(res.isError, true, res.content?.[0]?.text);
  assert.equal(JSON.parse(res.content[0].text).code, "ERR_SQUAD_DISABLED");
  const hook = handlePreToolGate({ conversationId: "c1", cwd: repoOn, toolCall: { name: "mcp_hstack_gate_manage_squad", args: { action: "plan", spec: {} } } }, { dataDir, env });
  assert.equal(hook.decision, "deny");
});

test("H1: 프로젝트 설정은 squad를 끄는 방향으로만 작동한다 (전역 on + 프로젝트 off = off)", async () => {
  const repoOff = makeRepo({ squadMode: "off" });
  const env = { HSTACK_GLOBAL_CONFIG: globalConfig({ squadMode: "on" }).path };
  const calls = [];
  const res = await runUlwGraph({
    repoRoot: repoOff, runId: "proj-off", dataDir: tmp("data"), env, quotaGuard: false, enableCrossReview: false, autoLand: false, nodes: NODES,
    customExecutor: async () => { calls.push(1); return { ok: true, output: "done" }; },
  });
  assert.ok(isDisabled(res), JSON.stringify(res).slice(0, 200));
  assert.equal(calls.length, 0);
});

test("H2: 엔진 모듈을 직접 불러와도 모든 실행 진입점이 squad off에서 막힌다", async () => {
  const repo = makeRepo();
  const env = OFF_GLOBAL();
  const dataDir = tmp("data");
  const calls = [];
  const exec = async () => { calls.push(1); return { ok: true, output: "done" }; };
  const common = { repoRoot: repo, dataDir, env, customExecutor: exec, reviewExecutor: exec, criteriaExecutor: exec };
  assert.ok(isDisabled(await runUlwGraph({ ...common, runId: "g1", nodes: NODES, quotaGuard: false, enableCrossReview: false, autoLand: false })), "runUlwGraph");
  assert.ok(isDisabled(await retryUlwRun({ ...common, runId: "g1" })), "retryUlwRun");
  assert.ok(isDisabled(await amendUlwRun({ ...common, runId: "g1", nodes: NODES })), "amendUlwRun");
  assert.ok(isDisabled(await runTwoStageLosslessSynthesis({ repoRoot: repo, env, customExecutor: exec, shards: [{ shardId: "s1", claims: [] }, { shardId: "s2", claims: [] }] })), "runTwoStageLosslessSynthesis");
  assert.ok(isDisabled(await runCrossFamilyReviewGate({ repoRoot: repo, runId: "g1", env, reviewExecutor: exec, producerAssignments: [{ nodeId: "n1", model: "claude-opus-5-5" }] })), "runCrossFamilyReviewGate");
  const bg = spawnDetachedUlwRun({ repoRoot: repo, specObj: { goal: "x", nodes: NODES }, runId: "bg1", dataDir, env });
  assert.ok(isDisabled(bg), "spawnDetachedUlwRun");
  assert.equal(existsSync(join(dataDir, "ulw", computeWorkspaceKey(repo), "runs", "bg1")), false, "막힌 배경 실행은 실행 폴더를 만들지 않는다");
  assert.equal(calls.length, 0, "어떤 실행기도 호출되지 않는다");
  const spec = join(tmp("spec"), "spec.json");
  writeFileSync(spec, JSON.stringify({ goal: "x", nodes: NODES, shards: [{ shardId: "s1", claims: [] }] }));
  for (const verb of ["plan", "run", "retry", "amend", "synthesize"]) {
    const out = await runCliUlw([verb, "--cwd", repo, "--data-dir", dataDir, "--run-id", "g1", "--spec", spec], { silent: true, env });
    assert.equal(out.code, 1, verb);
    assert.equal(out.payload.code, "ERR_SQUAD_DISABLED", `${verb}: ${JSON.stringify(out.payload).slice(0, 160)}`);
  }
  const runners = await runCliUlw(["runners", "--cwd", repo, "--no-quota-guard"], { silent: true, env });
  assert.notEqual(runners.payload.code, "ERR_SQUAD_DISABLED", "runners 진단은 계속 허용");
});

test("H2: 실제 프로세스에서는 HOME, HSTACK_GLOBAL_CONFIG, NODE_TEST_CONTEXT 환경변수로 전역 설정을 바꿀 수 없다", () => {
  const repo = makeRepo();
  const spec = join(tmp("spec"), "spec.json");
  writeFileSync(spec, JSON.stringify({ goal: "x", nodes: NODES }));
  const base = { ...process.env, HSTACK_DATA_DIR: tmp("data") };
  delete base.NODE_TEST_CONTEXT;
  const offHome = globalConfig({ squadMode: "off" });
  const overrides = {
    "turn-on": { HOME: tmp("empty-home"), HSTACK_GLOBAL_CONFIG: "/dev/null", NODE_TEST_CONTEXT: "1" },
    "turn-off": { HOME: offHome.home, HSTACK_GLOBAL_CONFIG: offHome.path },
  };
  const outcome = (argv, extra) => {
    const r = spawnSync(process.execPath, argv, { cwd: repo, encoding: "utf8", env: { ...base, ...extra }, timeout: 30_000 });
    return /ERR_SQUAD_DISABLED/.test(r.stdout) ? "blocked" : (/"mode"\s*:\s*"(?:direct_single|dag_graph)"/.test(r.stdout) ? "planned" : `other:${r.status}:${r.stdout.slice(0, 80)}${r.stderr.slice(0, 80)}`);
  };
  const realGlobal = join(userInfo().homedir, ".hstack", "config.json");
  let realOff = false;
  try { realOff = JSON.parse(readFileSync(realGlobal, "utf8"))?.squadMode === "off"; } catch {}
  const routes = {
    "server CLI": [SERVER, "--cli", "squad", "plan", "--spec", spec, "--cwd", repo],
    "direct engine import": ["--input-type=module", "-e", `const m = await import(${JSON.stringify(ENGINE_URL)}); const r = await m.runCliUlw(["plan", "--spec", ${JSON.stringify(spec)}, "--cwd", ${JSON.stringify(repo)}]); process.exit(r.code);`],
  };
  for (const [route, argv] of Object.entries(routes)) {
    const baseline = outcome(argv, {});
    assert.ok(baseline === "blocked" || baseline === "planned", `${route}: ${baseline}`);
    if (realOff) assert.equal(baseline, "blocked", `${route}: 실제 사용자 전역 설정(${realGlobal})이 off이면 막혀야 한다`);
    for (const [label, extra] of Object.entries(overrides)) {
      assert.equal(outcome(argv, extra), baseline, `${route} / ${label}: 환경변수 덮어쓰기가 잠금 판정을 바꿨다`);
    }
  }
});
