// 회귀: loop2 감사-봉인 바이트 일치(L2U-14), 저장소별 고아 워크트리 정리(L2U-15), run CLI 무효 플래그 제거(L2U-16),
// 거버넌스 배선 봉인 범위(AG-06), require_regex 규칙 실질 고정·0건 매칭 실패(AUDIT-PROMPTS-01)
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cleanGitEnv, computeWorkspaceKey, sha256 } from "../scripts/core/io.mjs";
import { collectAuditableFiles, inspectTreeSealStatus, loadTreeSeal, writeTreeSeal } from "../scripts/loop2/scope.mjs";
import { cleanupOrphanLoop2Worktrees, runCliLoop2, runLoop2 } from "../scripts/loop2/runner.mjs";
import { runDeclarativeRules } from "../scripts/loop2/evaluator.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const GOVERNANCE_RE = /^(?:\.claude-plugin\/)?(?:hooks|mcp|mcp_config|plugin|marketplace)\.json$|^(?:\.claude-plugin\/)?agents\/[^/]+\.md$|^skills\/[^/]+\/SKILL\.md$|^rules\/AGENTS\.md$|^\.hstack\/rules\/[^/]+\.json$|^test\/tiers\.mjs$/;

function makeRepo(prefix, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), `hstack-rfl2-${prefix}-`));
  const git = (args) => execFileSync("git", args, { cwd: dir, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "n@example.test"]);
  git(["config", "user.name", "Tester"]);
  const files = { "src/a.mjs": "export const a = 1;\n", "src/b.mjs": "export const b = 1;\n", ...extra };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  return { dir, git };
}

const GOVERNANCE_FILES = {
  "hooks.json": "{\"hstack-guard\":{\"PreToolUse\":[]}}\n",
  "mcp_config.json": "{}\n",
  "plugin.json": "{}\n",
  ".claude-plugin/hooks.json": "{\"hooks\":{\"Stop\":[]}}\n",
  ".claude-plugin/mcp.json": "{}\n",
  ".claude-plugin/plugin.json": "{}\n",
  ".claude-plugin/marketplace.json": "{}\n",
  "agents/ham-auditor.md": "auditor\n",
  ".claude-plugin/agents/ham-auditor.md": "auditor\n",
  "skills/ham-mode/SKILL.md": "skill\n",
  "rules/AGENTS.md": "rules\n",
  ".hstack/rules/forbid-x.json": "{\"id\":\"forbid-x\",\"kind\":\"forbid_regex\",\"pattern\":\"ZZZ_NEVER\",\"fileGlobs\":[\"src/**\"]}\n",
  "test/tiers.mjs": "process.exit(1);\n",
};

test("AG-06: 봉인은 거버넌스 배선(훅·MCP·플러그인 매니페스트, 에이전트 프롬프트, 스킬, 규칙, 검증 스위트)을 포함하고 변조 시 drift로 판정", () => {
  const repo = makeRepo("ag06", GOVERNANCE_FILES);
  try {
    const sealed = writeTreeSeal(repo.dir, { allowSelfEdit: true });
    for (const rel of Object.keys(GOVERNANCE_FILES)) {
      assert.ok(Object.hasOwn(sealed.files, rel), `봉인 누락: ${rel}`);
    }
    assert.equal(inspectTreeSealStatus(repo.dir).allHashesMatch, true);
    assert.deepEqual(collectAuditableFiles(repo.dir), ["src/a.mjs", "src/b.mjs"], "loop2 코드 감사 슬라이싱 대상은 코드 파일 그대로여야 함");
    for (const rel of Object.keys(GOVERNANCE_FILES)) {
      const orig = readFileSync(join(repo.dir, rel), "utf8");
      writeFileSync(join(repo.dir, rel), "tampered\n");
      const st = inspectTreeSealStatus(repo.dir);
      assert.equal(st.allHashesMatch, false, `${rel} 변조가 봉인 일치로 통과됨`);
      assert.deepEqual(st.driftedFiles, [rel]);
      writeFileSync(join(repo.dir, rel), orig);
    }
    rmSync(join(repo.dir, "hooks.json"));
    assert.equal(inspectTreeSealStatus(repo.dir).allHashesMatch, false, "봉인된 거버넌스 파일 삭제가 봉인 일치로 통과됨");
    writeFileSync(join(repo.dir, "hooks.json"), GOVERNANCE_FILES["hooks.json"]);
    rmSync(join(repo.dir, "src/a.mjs"));
    const del = inspectTreeSealStatus(repo.dir);
    assert.equal(del.allHashesMatch, false, "봉인된 코드 모듈 삭제가 봉인 일치로 통과됨");
    assert.deepEqual(del.driftedFiles, ["src/a.mjs"]);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("AG-06: 실제 저장소의 추적 거버넌스 배선 파일이 전부 봉인 대상", () => {
  const dir = mkdtempSync(join(tmpdir(), "hstack-rfl2-real-"));
  try {
    cpSync(REPO_ROOT, dir, { recursive: true, filter: (src) => !/[\\/](?:\.git|node_modules)$/.test(src) });
    const git = (args) => execFileSync("git", args, { cwd: dir, env: cleanGitEnv(), encoding: "utf8" });
    git(["init", "-q"]);
    git(["add", "-A"]);
    const want = git(["ls-files"]).split("\n").filter((f) => GOVERNANCE_RE.test(f));
    assert.ok(want.length >= 15, `거버넌스 파일 목록이 비정상적으로 적음: ${want.length}`);
    const sealed = writeTreeSeal(dir, { allowSelfEdit: true });
    assert.deepEqual(Object.keys(sealed.files).filter((f) => GOVERNANCE_RE.test(f)).sort(), [...want].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L2U-14: 워커는 봉인될 작업 트리 바이트(미커밋 변경 포함)를 감사하고, 감사한 바이트만 봉인", async () => {
  const outer = mkdtempSync(join(tmpdir(), "hstack-rfl2-l14-"));
  const repo = makeRepo("l14");
  try {
    writeTreeSeal(repo.dir, { allowSelfEdit: true });
    const payload = "export const a = eval(process.argv[2]);\n";
    writeFileSync(join(repo.dir, "src/a.mjs"), payload);
    writeFileSync(join(repo.dir, "src/new.mjs"), "export const n = 1;\n");
    const seen = {};
    const r = await runLoop2({
      cwd: repo.dir, dataDir: join(outer, "data"), quotaGuard: false, maxRounds: 1,
      workerExecutor: async ({ cwd, targetFiles }) => {
        for (const f of targetFiles) seen[f] = existsSync(join(cwd, f)) ? readFileSync(join(cwd, f), "utf8") : null;
        return { summary: "clean" };
      },
    });
    assert.equal(seen["src/a.mjs"], payload, `워커가 미커밋 변경을 보지 못함: ${JSON.stringify(seen)}`);
    assert.equal(seen["src/new.mjs"], "export const n = 1;\n");
    assert.equal(r.status, "converged", JSON.stringify(r));
    assert.equal(loadTreeSeal(repo.dir).files["src/a.mjs"], sha256(payload));
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("L2U-14: 감사 중 루트 파일이 바뀌면 감사하지 않은 바이트를 봉인하지 않음", async () => {
  const outer = mkdtempSync(join(tmpdir(), "hstack-rfl2-l14b-"));
  const repo = makeRepo("l14b");
  try {
    writeTreeSeal(repo.dir, { allowSelfEdit: true });
    writeFileSync(join(repo.dir, "src/a.mjs"), "export const a = 2;\n");
    const r = await runLoop2({
      cwd: repo.dir, dataDir: join(outer, "data"), quotaGuard: false, maxRounds: 1,
      workerExecutor: async () => { writeFileSync(join(repo.dir, "src/a.mjs"), "export const a = eval('x');\n"); return { summary: "clean" }; },
    });
    assert.notEqual(r.status, "converged");
    assert.notEqual(loadTreeSeal(repo.dir).files["src/a.mjs"], sha256("export const a = eval('x');\n"), "감사 중 바뀐 루트 바이트가 봉인됨");
    assert.equal(inspectTreeSealStatus(repo.dir).allHashesMatch, false);
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("L2U-15: 다른 저장소의 loop2 시작이 실행 중인 섀도 워크트리를 지우지 않음", async () => {
  const outer = mkdtempSync(join(tmpdir(), "hstack-rfl2-l15-"));
  const A = makeRepo("l15a"), B = makeRepo("l15b");
  const dataDir = join(outer, "shared-data");
  try {
    writeTreeSeal(A.dir, { allowSelfEdit: true });
    writeFileSync(join(A.dir, "src/a.mjs"), "export const a = 11;\n");
    let before = null, after = null;
    await runLoop2({
      cwd: A.dir, dataDir, quotaGuard: false, maxRounds: 1,
      workerExecutor: async ({ cwd }) => {
        before = existsSync(cwd);
        await runLoop2({ cwd: B.dir, dataDir, quotaGuard: false, maxRounds: 1 });
        await cleanupOrphanLoop2Worktrees(B.dir, dataDir);
        after = existsSync(cwd);
        return { summary: "clean" };
      },
    });
    assert.equal(before, true);
    assert.equal(after, true, "저장소 B의 loop2가 저장소 A의 실행 중 워크트리를 삭제함");
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(A.dir, { recursive: true, force: true });
    rmSync(B.dir, { recursive: true, force: true });
  }
});

test("L2U-15: 정리는 이 저장소 네임스페이스의 소유 프로세스가 죽은 wt-* 워크트리만 제거", async () => {
  const outer = mkdtempSync(join(tmpdir(), "hstack-rfl2-l15b-"));
  const A = makeRepo("l15c");
  const dataDir = join(outer, "data");
  try {
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    const deadPid = Number(dead.stdout);
    assert.ok(deadPid > 0);
    const base = join(dataDir, "loop2-worktrees");
    const ns = join(base, computeWorkspaceKey(A.dir));
    mkdirSync(ns, { recursive: true });
    const deadWt = join(ns, `wt-${deadPid}-0-x-1`);
    A.git(["worktree", "add", "--detach", deadWt, "HEAD"]);
    const liveWt = join(ns, `wt-${process.pid}-0-x-1`);
    mkdirSync(liveWt);
    const foreign = ["rg-1", "audit-1", "obj-1", "wt-legacy-1"].map((n) => join(base, n));
    for (const f of foreign) mkdirSync(f);
    await cleanupOrphanLoop2Worktrees(A.dir, dataDir);
    assert.equal(existsSync(deadWt), false, "소유자가 죽은 자기 워크트리는 제거되어야 함");
    assert.equal(A.git(["worktree", "list", "--porcelain"]).includes(deadWt), false, "git 워크트리 등록도 정리되어야 함");
    assert.equal(existsSync(liveWt), true, "살아 있는 소유자의 워크트리는 보존되어야 함");
    for (const f of foreign) assert.equal(existsSync(f), true, `네임스페이스 밖 디렉터리 삭제됨: ${f}`);
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(A.dir, { recursive: true, force: true });
  }
});

test("L2U-16: loop2 run CLI는 무효 플래그(--probe-width, --strict-red-green)를 받지 않고 상태/봉인 전용으로 동작", async () => {
  const outer = mkdtempSync(join(tmpdir(), "hstack-rfl2-l16-"));
  const repo = makeRepo("l16");
  const dataDir = join(outer, "data");
  try {
    writeTreeSeal(repo.dir, { allowSelfEdit: true });
    for (const argv of [["--probe-width", "3"], ["--strict-red-green"]]) {
      const res = await runCliLoop2(["run", ...argv, "--cwd", repo.dir, "--data-dir", dataDir, "--no-quota-guard"], { silent: true });
      assert.equal(res.code, 1, JSON.stringify(res.payload));
      assert.match(String(res.payload.error ?? ""), new RegExp(argv[0]), `무효 플래그가 조용히 수용됨: ${JSON.stringify(res.payload)}`);
    }
    const ok = await runCliLoop2(["run", "--cwd", repo.dir, "--data-dir", dataDir, "--no-quota-guard"], { silent: true });
    assert.equal(ok.payload.status, "converged", JSON.stringify(ok.payload));
    writeFileSync(join(repo.dir, "src/a.mjs"), "export const a = 3;\n");
    const drift = await runCliLoop2(["run", "--cwd", repo.dir, "--data-dir", dataDir, "--no-quota-guard"], { silent: true });
    assert.equal(drift.payload.status, "drifted_unsealed");
    assert.equal(drift.payload.roundsExecuted, 0);
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("AUDIT-PROMPTS-01: require-case-sensitive-git-c-block은 실제 정규식 리터럴을 고정하고, 매칭 파일 0건이면 실패", () => {
  const RULE = "require-case-sensitive-git-c-block";
  const FL = "scripts/governance/fact-ledger.mjs";
  const ORIG = /const GIT_CONFIG_EXEC_RE = \/(.*)\/;\n/;
  const src = readFileSync(join(REPO_ROOT, FL), "utf8");
  assert.ok(ORIG.test(src));
  const real = runDeclarativeRules(REPO_ROOT);
  assert.equal(real.passed, true, JSON.stringify(real.violations));
  const trial = (mutate) => {
    const d = mkdtempSync(join(tmpdir(), "hstack-rfl2-ap01-"));
    try {
      mkdirSync(join(d, "scripts/governance"), { recursive: true });
      cpSync(join(REPO_ROOT, ".hstack/rules"), join(d, ".hstack/rules"), { recursive: true });
      writeFileSync(join(d, FL), src);
      mutate(d);
      return runDeclarativeRules(d).violations.filter((v) => v.ruleId === RULE).length;
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  };
  assert.equal(trial(() => {}), 0, "원본 fact-ledger.mjs는 규칙을 통과해야 함");
  assert.ok(trial((d) => writeFileSync(join(d, FL), src.replace(ORIG, (m, b) => `const GIT_CONFIG_EXEC_RE = /${b}/i;\n`))) > 0, "/i 플래그 추가가 통과됨");
  assert.ok(trial((d) => writeFileSync(join(d, FL), src.replace(ORIG, "const GIT_CONFIG_EXEC_RE = /(?!)/;\n"))) > 0, "무력화된 정규식이 통과됨");
  assert.ok(trial((d) => renameSync(join(d, FL), join(d, "scripts/governance/fact-ledger2.mjs"))) > 0, "대상 파일 이동이 공허하게 통과됨");
  const zd = mkdtempSync(join(tmpdir(), "hstack-rfl2-ap01z-"));
  try {
    const zero = runDeclarativeRules(zd, [{ id: "req-x", kind: "require_regex", pattern: "x", fileGlobs: ["nope/**"] }]);
    assert.equal(zero.passed, false, "매칭 파일 0건 require_regex 규칙이 통과됨");
  } finally {
    rmSync(zd, { recursive: true, force: true });
  }
});

test("L5: 규칙 폴더의 깨진 JSON 규칙 파일은 조용히 빠지지 않고 loop2 rules check를 실패시킨다", async () => {
  const d = mkdtempSync(join(tmpdir(), "hstack-rfl2-l5-"));
  try {
    mkdirSync(join(d, ".hstack/rules"), { recursive: true });
    mkdirSync(join(d, "src"), { recursive: true });
    writeFileSync(join(d, "src/a.mjs"), "export const a = 1;\n");
    writeFileSync(join(d, ".hstack/rules/ok.json"), JSON.stringify({ id: "forbid-x", kind: "forbid_regex", pattern: "FORBIDDEN_TOKEN", fileGlobs: ["src/**"] }));
    assert.equal(runDeclarativeRules(d).passed, true);
    writeFileSync(join(d, ".hstack/rules/broken.json"), '{ "id": "broken", "kind": "forbid_regex",, }');
    const res = runDeclarativeRules(d);
    assert.equal(res.passed, false, "깨진 규칙 파일을 건너뛰고 통과하면 안 된다");
    assert.ok(res.violations.some((v) => String(v.file).endsWith("broken.json")), JSON.stringify(res.violations));
    const cli = await runCliLoop2(["rules", "check", "--cwd", d, "--data-dir", join(d, ".data")], { silent: true });
    assert.equal(cli.code, 1);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
