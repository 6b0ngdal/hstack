// 감사 회귀: ulw 배정기(router)·실행 통로(runners) 결함 수정 검증
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assignModelForNode, buildWorkerDirectivePrompt, CATEGORY_CHAINS, decideExecutionTopology, escalateAssignment, FIVE_MODELS,
} from "../scripts/ulw/router.mjs";
import { buildRunnerCommandSpec, runExternalWorker } from "../scripts/ulw/runners.mjs";
import { planUlwRun, runUlwGraph } from "../scripts/ulw/engine.mjs";

const CYCLIC = [
  { id: "a", prompt: "a", writeScope: ["src/a.mjs"], dependsOn: ["b"] },
  { id: "b", prompt: "b", writeScope: ["src/b.mjs"], dependsOn: ["a"] },
];

function fakeBinDir(scripts) {
  const dir = mkdtempSync(join(tmpdir(), "hstack-regress-ulw-router-bin-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const [name, body] of Object.entries(scripts)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return { dir, env: { ...process.env, HOME: dir, PATH: `${bin}:/usr/bin:/bin` } };
}

test("L2U-01: 순환 의존 그래프는 direct_single 분기에서도 ERR_GRAPH_CYCLE로 거부", async () => {
  for (const flags of [{ isTightlyCoupledSingleProblem: true }, { importCouplingRatio: 0.9 }, { isLongProseOrDoc: true }, {}]) {
    const topo = decideExecutionTopology({ nodes: CYCLIC, ...flags });
    assert.equal(topo.ok, false, JSON.stringify(flags));
    assert.equal(topo.code, "ERR_GRAPH_CYCLE", JSON.stringify(flags));
    assert.equal(planUlwRun({ nodes: CYCLIC, ...flags, env: { PATH: "/usr/bin:/bin" } }).code, "ERR_GRAPH_CYCLE");
  }
  const outer = mkdtempSync(join(tmpdir(), "hstack-regress-ulw-router-cycle-"));
  try {
    const repo = join(outer, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "a.mjs"), "export const a = 1;\n");
    const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@t", "add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    const r = await runUlwGraph({
      repoRoot: repo, runId: "cyc", nodes: CYCLIC, isTightlyCoupledSingleProblem: true, dataDir: join(outer, "data"),
      quotaGuard: false, enableCrossReview: false, env: { ...process.env, PATH: "/usr/bin:/bin" },
      customExecutor: async () => ({ ok: true }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, "ERR_GRAPH_CYCLE");
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

const MODEL_TIER = ["gemini-4-neon", "gemini-4-carbon", "claude-opus-5-5", "gpt-6.3-astra", "claude-mythos-5-2"];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const rank = (a) => MODEL_TIER.indexOf(a.model) * EFFORTS.length + EFFORTS.indexOf(a.effort);

test("L2U-03: 모든 CATEGORY_CHAINS 1순위에서 승격은 모델·강도 순위를 낮추지 않음", () => {
  const out = [];
  for (const category of Object.keys(CATEGORY_CHAINS)) {
    let cur = assignModelForNode({ category, prompt: "refactor module" });
    for (let step = 1; step <= 4; step++) {
      const next = escalateAssignment(cur, { prompt: "refactor module" });
      if (rank(next) < rank(cur)) out.push(`${category}#${step}: ${cur.model}@${cur.effort} -> ${next.model}@${next.effort}`);
      for (const fb of next.fallbacks ?? []) {
        if (rank(fb) < rank(cur)) out.push(`${category}#${step} fallback: ${cur.model}@${cur.effort} -> ${fb.model}@${fb.effort}`);
      }
      cur = next;
    }
  }
  assert.deepEqual(out, []);
  const ladder = [assignModelForNode({ category: "quick" })];
  for (let s = 2; s <= 4; s++) ladder.push(escalateAssignment(ladder.at(-1)));
  assert.deepEqual(ladder.map((a) => `${a.model}:${a.effort}`), ["gemini-4-neon:low", "gemini-4-neon:medium", "claude-opus-5-5:medium", "gpt-6.3-astra:max"]);
});

test("L2U-08: 컨텍스트 창보다 큰 작업은 창 미달 후보를 거르고, 맞는 후보가 없으면 표시", () => {
  const conf = assignModelForNode({ category: "ultrabrain", estimatedContextTokens: 1_040_000, confidentialMode: true });
  for (const c of [conf, ...conf.fallbacks]) {
    assert.ok(FIVE_MODELS[c.model].maxContextTokens >= 1_040_000, `${c.model} window too small`);
  }
  assert.equal(conf.model, "gpt-6.3-astra");
  const neonWindow = assignModelForNode({ category: "quick", estimatedContextTokens: 1_049_000 });
  for (const c of [neonWindow, ...neonWindow.fallbacks]) {
    assert.ok(FIVE_MODELS[c.model].maxContextTokens >= 1_049_000, `${c.model} window too small`);
  }
  const ok = assignModelForNode({ category: "unspecified-high", estimatedContextTokens: 500_000 });
  assert.equal(ok.reasons.includes("context_window_exceeded"), false);
  const huge = assignModelForNode({ category: "unspecified-high", estimatedContextTokens: 5_000_000 });
  assert.ok(huge.reasons.includes("context_window_exceeded"));
  assert.equal(huge.contextWindowExceeded, true);
});

test("L2U-10: 작업 실패 출력의 일반 단어는 공급자·안전 필터 실패로 분류하지 않음", async () => {
  const cases = [
    ["codex", "gpt-6.3-astra", "max", "cat >/dev/null\necho 'AssertionError at src/parse.mjs line 400: expected 3' >&2\nexit 1", "execution_error"],
    ["pi", "gemini-4-neon", "high", "echo 'TypeError: cannot read quota of undefined' >&2\nexit 1", "execution_error"],
    ["pi", "gemini-4-neon", "high", "echo 'safety check failed in test/safety.test.mjs' >&2\nexit 1", "execution_error"],
    ["pi", "gemini-4-neon", "high", "echo '{\"type\":\"message\",\"text\":\"handled 429 and 503 retries\"}'\nexit 1", "execution_error"],
    ["codex", "gpt-6.3-astra", "max", "cat >/dev/null\necho 'stream error: unexpected status 400 Bad Request: {\"error\":{\"code\":\"invalid_prompt\"}}' >&2\nexit 1", "safety_filter_false_positive"],
    ["codex", "gpt-6.3-astra", "max", "cat >/dev/null\necho 'ERROR: unexpected status 429 Too Many Requests' >&2\nexit 1", "provider_rate_limit"],
    ["pi", "gemini-4-neon", "high", "echo 'Error: 429 RESOURCE_EXHAUSTED: Quota exceeded for model' >&2\nexit 1", "provider_rate_limit"],
    ["claude", "claude-opus-5-5", "medium", "cat >/dev/null\necho '{\"type\":\"result\",\"is_error\":true,\"result\":\"API Error: 429 {\\\"type\\\":\\\"error\\\",\\\"error\\\":{\\\"type\\\":\\\"rate_limit_error\\\"}}\"}'\nexit 1", "provider_rate_limit"],
    ["claude", "claude-opus-5-5", "medium", "cat >/dev/null\necho 'API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}' >&2\nexit 1", "provider_transient"],
    ["claude", "claude-opus-5-5", "medium", "cat >/dev/null\necho 'API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"invalid x-api-key\"}}' >&2\nexit 1", "provider_auth"],
    ["pi", "gemini-4-neon", "high", "echo '{\"error\":{\"code\":503,\"message\":\"The model is overloaded. Please try again later.\",\"status\":\"UNAVAILABLE\"}}' >&2\nexit 1", "provider_transient"],
    ["pi", "gemini-4-neon", "high", "echo '{\"error\":{\"message\":\"Deadline expired before operation could complete.\",\"status\":\"DEADLINE_EXCEEDED\"}}' >&2\nexit 1", "provider_transient"],
    ["pi", "gemini-4-neon", "high", "echo '{\"error\": {\"code\": 503, \"message\": \"Try again later\"}}'\nexit 1", "provider_transient"],
    ["pi", "gemini-4-neon", "high", "echo '{\"error\":{\"code\":429,\"message\":\"Rate exceeded.\"}}' >&2\nexit 1", "provider_rate_limit"],
    ["pi", "gemini-4-neon", "high", "echo '{\"error\":{\"code\":429,\"message\":\"Resource has been exhausted (e.g. check quota).\",\"status\":\"RESOURCE_EXHAUSTED\"}}' >&2\nexit 1", "provider_rate_limit"],
    ["pi", "gemini-4-neon", "high", "echo 'expected error code 503 but got UNAVAILABLE status from mock' >&2\nexit 1", "execution_error"],
    ["pi", "gemini-4-neon", "high", "echo '{\"type\":\"message\",\"text\":\"mock returns {\\\"code\\\": 503, \\\"status\\\": \\\"UNAVAILABLE\\\"}\"}'\nexit 1", "execution_error"],
  ];
  const seen = [];
  for (const [runner, model, effort, body, expected] of cases) {
    const { dir, env } = fakeBinDir({ [runner]: body });
    try {
      const r = await runExternalWorker({ runner, model, effort, prompt: "p", cwd: dir, env });
      seen.push([body.split("\n").find((l) => l.startsWith("echo")), r.failureKind, expected]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.deepEqual(seen.map((s) => s[1]), seen.map((s) => s[2]), JSON.stringify(seen, null, 1));
});

test("L2U-06: agy 실행 통로는 readOnly를 조용히 무시하지 않고 거부", async () => {
  const { dir, env } = fakeBinDir({ agy: "cat >/dev/null\nexit 0" });
  try {
    const rw = buildRunnerCommandSpec({ runner: "agy", model: "gemini-4-neon", effort: "high", prompt: "p", cwd: dir, env, readOnly: false });
    assert.ok(rw.args.includes("--dangerously-skip-permissions"));
    assert.throws(
      () => buildRunnerCommandSpec({ runner: "agy", model: "gemini-4-neon", effort: "high", prompt: "p", cwd: dir, env, readOnly: true }),
      (e) => e?.code === "ERR_RUNNER_READONLY_UNSUPPORTED",
    );
    const res = await runExternalWorker({ runner: "agy", model: "gemini-4-neon", effort: "high", prompt: "p", cwd: dir, env, readOnly: true });
    assert.equal(res.ok, false);
    assert.equal(res.failureKind, "runner_unavailable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AUDIT-PROMPTS-05: pstack 미설치 환경의 작업원 지시문은 없는 worker.md를 읽으라 하지 않음", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-regress-ulw-router-home-"));
  try {
    const env = { PATH: "/usr/bin:/bin", HOME: home };
    const node = { id: "n1", prompt: "fix", writeScope: ["src/a.mjs"] };
    const brief = buildWorkerDirectivePrompt({ node, assignment: { model: "claude-opus-5-5" }, env });
    assert.equal(brief.includes("poteto-mode/worker.md"), false);
    assert.ok(brief.includes("TASK: fix"));
    const skills = join(home, ".gemini", "config", "plugins", "pstack", "skills");
    mkdirSync(join(skills, "poteto-mode"), { recursive: true });
    writeFileSync(join(skills, "poteto-mode", "SKILL.md"), "---\nname: poteto-mode\n---\n");
    writeFileSync(join(skills, "poteto-mode", "worker.md"), "# worker\n");
    const withPstack = buildWorkerDirectivePrompt({ node, assignment: { model: "claude-opus-5-5" }, env });
    assert.equal(withPstack.split("\n")[0], `Read ${join(skills, "poteto-mode", "worker.md")} before anything else.`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
