// 회귀: 진입점 심링크 판별(AUDIT-MANIFEST-01), 티어 격리·결함 주입 티어(AUDIT-TESTS-01/02/04), 미검증 출력 경로(AUDIT-TESTS-05), loop2 라우터 안내
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cleanGitEnv } from "../scripts/core/io.mjs";
import { claudeStopBlock } from "../scripts/host/host.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { handlePreToolUse } from "../scripts/pre-tool-use.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { buildRunnerCommandSpec } from "../scripts/ulw/runners.mjs";
import { validateDeclarativeRule } from "../scripts/loop2/evaluator.mjs";
import { resolveNativeHarnessBinary } from "../scripts/governance/native-harness.mjs";
import { listGraphTemplates, saveGraphTemplate } from "../scripts/ulw/library.mjs";
import { readPstackSheets } from "../scripts/ulw/router.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "..");
const ROOT = mkdtempSync(join(tmpdir(), "hstack-regress-integrate-"));
process.env.HOME = join(ROOT, "home");
mkdirSync(process.env.HOME, { recursive: true });
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;
const tmp = (name) => { const d = join(ROOT, `${name}-${++seq}`); mkdirSync(d, { recursive: true }); return d; };
const ENTRY_FILES = [
  "scripts/setup.mjs", "scripts/hooks/claude.mjs", "scripts/mcp/server.mjs", "scripts/pre-tool-gate.mjs",
  "scripts/session-start.mjs", "scripts/pre-tool-use.mjs", "scripts/prompt-router.mjs", "scripts/stop.mjs",
  "scripts/post-invocation.mjs", "test/tiers.mjs",
];
const fakeBin = (dir, name, body = "#!/bin/sh\nexit 0\n") => { mkdirSync(dir, { recursive: true }); const p = join(dir, name); writeFileSync(p, body); chmodSync(p, 0o755); return p; };

test("AUDIT-MANIFEST-01: 심링크로 닿은 플러그인 루트에서도 모든 진입점이 실제로 실행된다", () => {
  const base = tmp("link");
  const home = join(base, "home"); mkdirSync(home, { recursive: true });
  const link = join(base, "plugin-link"); symlinkSync(REPO_ROOT, link);
  const env = { PATH: process.env.PATH, HOME: home, AGY_CONFIG_DIR: join(home, ".gemini/config"), CLAUDE_CONFIG_DIR: join(home, ".claude"), HSTACK_NO_DEFAULT_NATIVE_BIN: "1", LANG: "C.UTF-8" };
  const ws = join(base, "ws"); mkdirSync(ws);
  execFileSync("git", ["init", "-q"], { cwd: ws, env: cleanGitEnv(env) });
  symlinkSync("loopb", join(ws, "loopa")); symlinkSync("loopa", join(ws, "loopb"));
  const run = (rel, args = [], input = "") => {
    const r = spawnSync(process.execPath, [join(link, rel), ...args], { input, encoding: "utf8", env, cwd: base, timeout: 60_000 });
    return { status: r.status, out: String(r.stdout ?? "").trim(), err: String(r.stderr ?? "") };
  };
  const preTool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", cwd: ws, tool_name: "Write", tool_input: { file_path: join(ws, "loopa"), content: "x" } });
  const gate = run("scripts/hooks/claude.mjs", ["PreToolUse"], preTool);
  assert.ok(gate.out.includes("\"deny\""), `심링크 경유 Claude PreToolUse 거부 필요: ${JSON.stringify(gate)}`);
  const probe = run("scripts/hooks/claude.mjs", ["UserPromptSubmit"], JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "d", cwd: ws, prompt: "[hstack:doctor-probe]" }));
  assert.ok(probe.out.includes("doctor-ok"), JSON.stringify(probe));
  const mcp = run("scripts/mcp/server.mjs", [], JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
  assert.ok(mcp.out.includes("verify_completion"), JSON.stringify(mcp));
  const doctor = run("scripts/setup.mjs", ["doctor"]);
  assert.ok(doctor.out.includes("\"action\": \"doctor\""), JSON.stringify(doctor));
  for (const rel of ["scripts/pre-tool-gate.mjs", "scripts/session-start.mjs", "scripts/pre-tool-use.mjs", "scripts/prompt-router.mjs", "scripts/stop.mjs", "scripts/post-invocation.mjs"]) {
    const r = run(rel, [], JSON.stringify({ cwd: ws }));
    assert.notEqual(r.out, "", `${rel} 심링크 경유 실행 시 빈 출력: ${JSON.stringify(r)}`);
  }
  const tier = run("test/tiers.mjs", ["no-such-tier"]);
  assert.equal(tier.status, 2, JSON.stringify(tier));
  assert.ok(tier.err.includes("지원하지 않는 티어"));
  for (const rel of ENTRY_FILES) {
    const src = readFileSync(join(REPO_ROOT, rel), "utf8");
    assert.ok(src.includes("isMainModule(import.meta.url)"), `${rel}: isMainModule 미사용`);
    assert.equal(/===\s*process\.argv\[1\]/.test(src), false, `${rel}: 경로 문자열 직접 비교 잔존`);
  }
});

test("AUDIT-TESTS-01/02: 티어 실행 환경은 호스트 genius-harness·HOME·hstack 워커 변수와 분리된다", async () => {
  const tiers = await import("./tiers.mjs");
  assert.equal(typeof tiers.buildTierEnv, "function");
  const base = tmp("host");
  const fakeHome = join(base, "home"), binDir = join(base, "bin"), lib = join(base, "lib"), repo = join(base, "plain");
  mkdirSync(repo, { recursive: true });
  fakeBin(binDir, "genius-harness");
  fakeBin(join(fakeHome, ".local", "bin"), "genius-harness");
  mkdirSync(join(fakeHome, ".claude"), { recursive: true });
  writeFileSync(join(fakeHome, ".claude", "pstack-models.md"), "architect: gemini-4-neon\n");
  const def = { key: "k", goal: "g", nodes: [{ id: "n", category: "quick", prompt: "p", writeScope: [] }] };
  assert.equal(saveGraphTemplate({ name: "user-tpl", scope: "user", cwd: repo, env: { HOME: fakeHome }, definition: def }).ok, true);
  assert.equal(saveGraphTemplate({ name: "env-tpl", scope: "env", cwd: repo, env: { HOME: fakeHome, HSTACK_ULW_LIBRARY: lib }, definition: def }).ok, true);
  const hostEnv = { ...process.env, HOME: fakeHome, PATH: `${binDir}${delimiter}${process.env.PATH}`, HSTACK_ULW_WORKER: "1", HSTACK_ULW_LIBRARY: lib, HSTACK_ULW_RUN_ID: "r", HSTACK_ULW_NODE_ID: "n", CLAUDE_CONFIG_DIR: join(fakeHome, ".claude") };
  delete hostEnv.HSTACK_NO_DEFAULT_NATIVE_BIN;
  delete hostEnv.HSTACK_NATIVE_BIN;
  // 전제: 이 호스트 상태가 그대로 새면 각 판정이 실제로 달라진다
  assert.equal(resolveNativeHarnessBinary(hostEnv).available, true);
  assert.equal(listGraphTemplates({ cwd: repo, env: hostEnv }).templates.length, 2);
  assert.equal(readPstackSheets(hostEnv).sheets.claude.exists, true);

  const scrubbed = tiers.scrubHostEnv({ ...hostEnv });
  for (const k of ["HSTACK_ULW_WORKER", "HSTACK_ULW_LIBRARY", "HSTACK_ULW_RUN_ID", "HSTACK_ULW_NODE_ID", "CLAUDE_CONFIG_DIR"]) assert.equal(scrubbed[k], undefined, k);
  assert.equal(scrubbed.PATH, hostEnv.PATH);
  assert.equal(resolveNativeHarnessBinary(scrubbed).available, false);
  assert.equal(scrubbed.HSTACK_NO_DEFAULT_NATIVE_BIN, "1");

  const tierHome = join(base, "tier-home"); mkdirSync(tierHome);
  const env = tiers.buildTierEnv(hostEnv, tierHome);
  assert.equal(env.HOME, tierHome);
  const probe = join(base, "probe.mjs");
  const u = (p) => pathToFileURL(join(REPO_ROOT, p)).href;
  writeFileSync(probe, [
    `import { resolveNativeHarnessBinary } from ${JSON.stringify(u("scripts/governance/native-harness.mjs"))};`,
    `import { listGraphTemplates } from ${JSON.stringify(u("scripts/ulw/library.mjs"))};`,
    `import { readPstackSheets } from ${JSON.stringify(u("scripts/ulw/router.mjs"))};`,
    `import { resolveEffectiveHamMode } from ${JSON.stringify(u("scripts/governance/constants.mjs"))};`,
    `console.log(JSON.stringify({ native: resolveNativeHarnessBinary(process.env).available, templates: listGraphTemplates({ cwd: process.argv[2] }).templates.length, claudeSheet: readPstackSheets(process.env).sheets.claude.exists, ham: resolveEffectiveHamMode(undefined, process.env) }));`,
  ].join("\n"));
  const r = spawnSync(process.execPath, [probe, repo], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { native: false, templates: 0, claudeSheet: false, ham: "on" });
});

test("RD-04: node와 genius-harness가 같은 디렉터리에 있어도 티어 환경은 PATH를 지우지 않고 node를 실행한다", async () => {
  const tiers = await import("./tiers.mjs");
  const shared = tmp("shared-bin");
  symlinkSync(process.execPath, join(shared, "node"));
  fakeBin(shared, "genius-harness");
  const env = tiers.buildTierEnv({ PATH: shared }, tmp("rd04-home"));
  assert.equal(env.PATH, shared);
  assert.equal(resolveNativeHarnessBinary(env).available, false);
  const r = spawnSync("node", ["-e", "process.stdout.write('ok')"], { env, encoding: "utf8" });
  assert.equal(r.stdout, "ok", JSON.stringify({ error: r.error?.code, stderr: r.stderr }));
});

test("AUDIT-TESTS-04: fault 티어는 결함 주입 테스트만 고르고 CI는 같은 테스트를 두 번 돌리지 않는다", async () => {
  const tiers = await import("./tiers.mjs");
  assert.equal(typeof tiers.tierArgs, "function");
  const args = tiers.tierArgs("fault");
  const pat = args.find((a) => a.startsWith("--test-name-pattern="));
  assert.ok(pat, JSON.stringify(args));
  const re = new RegExp(pat.slice("--test-name-pattern=".length));
  const titles = tiers.TIERS.fault.flatMap((f) => [...readFileSync(join(TEST_DIR, f), "utf8").matchAll(/^test\("([^"]+)"/gm)].map((m) => m[1]));
  const picked = titles.filter((t) => re.test(t));
  assert.ok(picked.length >= 1 && picked.length < titles.length, JSON.stringify({ picked, total: titles.length }));
  assert.ok(titles.filter((t) => t.includes("(fault)")).every((t) => re.test(t)));
  assert.equal(tiers.tierArgs("full").some((a) => a.startsWith("--test-name-pattern")), false);
  assert.equal(readFileSync(join(TEST_DIR, "tiers.mjs"), "utf8").includes("HSTACK_FAULT_ONLY"), false);
  assert.equal(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8").includes("tiers.mjs fault"), false);
  for (const f of readdirSync(TEST_DIR).filter((n) => /^regress-.*\.test\.mjs$/.test(n))) {
    assert.ok(tiers.TIERS.fast.includes(f) && tiers.TIERS.full.includes(f), `${f}: fast/full 미등록`);
  }
});

test("AUDIT-TESTS-05: Claude Stop 차단 출력은 미검증 수정을 막고 도구 이름을 Claude 표기로 바꾼다", () => {
  const out = claudeStopBlock("`invoke_subagent`로 위임 후 `verify_completion`");
  assert.equal(out.decision, "block");
  assert.ok(out.reason.includes("`Agent`") && !out.reason.includes("invoke_subagent"), out.reason);
  const repo = tmp("stop-repo");
  writeFileSync(join(repo, "app.mjs"), "export const x = 1;\n");
  const git = (a) => execFileSync("git", a, { cwd: repo, env: cleanGitEnv(), stdio: "ignore" });
  git(["init", "-q", "-b", "main"]); git(["config", "user.email", "t@example.test"]); git(["config", "user.name", "T"]); git(["add", "-A"]); git(["commit", "-qm", "init"]);
  const dataDir = tmp("stop-data"), sid = "s-stop", tp = join(tmp("stop-t"), "t.jsonl");
  const rows = [
    { type: "user", sessionId: sid, uuid: "u1", message: { role: "user", content: "app 수정" } },
    { type: "assistant", sessionId: sid, uuid: "a1", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: join(repo, "app.mjs"), old_string: "1", new_string: "2" } }] } },
    { type: "user", sessionId: sid, uuid: "r1", sourceToolAssistantUUID: "a1", toolUseResult: {}, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
  ];
  writeFileSync(tp, JSON.stringify(rows[0]) + "\n");
  handleClaude("UserPromptSubmit", { session_id: sid, transcript_path: tp, cwd: repo, hook_event_name: "UserPromptSubmit", prompt: "app 수정" }, { dataDir });
  writeFileSync(join(repo, "app.mjs"), "export const x = 2;\n");
  writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const stop = handleClaude("Stop", { session_id: sid, transcript_path: tp, cwd: repo, hook_event_name: "Stop", stop_hook_active: false }, { dataDir });
  assert.equal(stop.decision, "block", JSON.stringify(stop));
  assert.ok(String(stop.reason).length > 0 && !String(stop.reason).includes("invoke_subagent"));
});

test("AUDIT-TESTS-05: Antigravity UI 라벨 훅은 영어 라벨을 두 번 거부한 뒤 교착 방지로 허용한다", () => {
  const cwd = tmp("ui"); mkdirSync(join(cwd, ".hstack")); writeFileSync(join(cwd, ".hstack", "config.json"), JSON.stringify({ language: "ko" }));
  const dataDir = tmp("ui-data");
  const call = (title) => handlePreToolUse({ conversationId: "c-ui", cwd, toolName: "update_steps", toolArgs: { steps: [{ title }] } }, { dataDir });
  const first = call("Refactor the authentication module now");
  assert.equal(first.decision, "deny", JSON.stringify(first));
  assert.ok(first.reason.includes("한국어 UI 라벨"));
  assert.equal(call("Refactor the authentication module now").decision, "deny");
  assert.notEqual(call("Refactor the authentication module now").decision, "deny");
  assert.notEqual(call("인증 모듈 정리").decision, "deny");
  const other = tmp("ui-en"); mkdirSync(join(other, ".hstack")); writeFileSync(join(other, ".hstack", "config.json"), JSON.stringify({ language: "en" }));
  assert.notEqual(handlePreToolUse({ conversationId: "c-en", cwd: other, toolName: "update_steps", toolArgs: { steps: [{ title: "Refactor the authentication module now" }] } }, { dataDir }).decision, "deny");
});

test("AUDIT-TESTS-05: 실제 실행기 명령 사양은 모델과 프롬프트를 담는다", () => {
  const binDir = tmp("runners");
  for (const b of ["codex", "claude", "pi", "agy"]) fakeBin(binDir, b);
  const env = { PATH: binDir, HOME: tmp("runner-home") };
  const prompt = "작업 지시 본문 PROMPT-MARK";
  const all = (s) => [...s.args, s.stdinInput].join("\n");
  const codex = buildRunnerCommandSpec({ runner: "codex", model: "gpt-6.3-astra", effort: "high", prompt, cwd: binDir, env });
  assert.equal(codex.bin, join(binDir, "codex"));
  assert.ok(codex.args.includes("gpt-6.3-astra") && codex.args.includes("workspace-write") && codex.stdinInput === prompt);
  assert.ok(buildRunnerCommandSpec({ runner: "codex", model: "gpt-6.3-astra", effort: "high", prompt, cwd: binDir, env, readOnly: true }).args.includes("read-only"));
  const claude = buildRunnerCommandSpec({ runner: "claude", model: "claude-opus-5-5", effort: "medium", prompt, cwd: binDir, env });
  assert.ok(claude.args.includes("claude-opus-5-5") && claude.stdinInput === prompt);
  assert.ok(buildRunnerCommandSpec({ runner: "claude", model: "claude-opus-5-5", effort: "medium", prompt, cwd: binDir, env, readOnly: true }).args.includes("--disallowed-tools"));
  const pi = buildRunnerCommandSpec({ runner: "pi", model: "gemini-4-neon", effort: "low", prompt, cwd: binDir, env });
  assert.ok(pi.args.includes("google-ai-ultra/gemini-4-neon") && pi.args.at(-1) === prompt);
  const agy = buildRunnerCommandSpec({ runner: "agy", model: "gemini-4-carbon", effort: "high", prompt, cwd: binDir, env });
  assert.ok(agy.args.some((a) => a.startsWith("gemini-4-carbon")) && all(agy).includes("PROMPT-MARK"));
  assert.throws(() => buildRunnerCommandSpec({ runner: "codex", model: "gpt-6.3-astra", prompt, cwd: binDir, env: { PATH: tmp("empty"), HOME: tmp("h") } }), (e) => e?.code === "ERR_RUNNER_UNAVAILABLE");
});

test("AUDIT-TESTS-05: 선언적 규칙 검증기는 형식 오류와 위험한 정규식을 거부한다", () => {
  const ok = { id: "rule-1", kind: "forbid_regex", pattern: "spawnSync\\(", fileGlobs: ["scripts/**/*.mjs"] };
  assert.equal(validateDeclarativeRule(ok).valid, true);
  for (const bad of [
    null, [], { ...ok, id: "x" }, { ...ok, id: "../escape" }, { ...ok, kind: "maybe" }, { ...ok, pattern: "" },
    { ...ok, pattern: "(a+)+$" }, { ...ok, pattern: "a".repeat(5000) }, { ...ok, pattern: "(" }, { ...ok, flags: "x" },
    { ...ok, fileGlobs: [] }, { ...ok, fileGlobs: [" "] }, { ...ok, fileGlobs: "scripts/**" },
  ]) assert.equal(validateDeclarativeRule(bad).valid, false, JSON.stringify(bad));
  const rulesDir = join(REPO_ROOT, ".hstack", "rules");
  for (const f of readdirSync(rulesDir).filter((n) => n.endsWith(".json"))) {
    assert.equal(validateDeclarativeRule(JSON.parse(readFileSync(join(rulesDir, f), "utf8"))).valid, true, f);
  }
});

test("교차 범위(L2U-16): /loop2 라우터 안내는 점검 전용 run으로 수렴한다고 약속하지 않는다", () => {
  const res = handlePreInvocation({ prompt: "/loop2 변경분 점검", cwd: tmp("router") }, { dataDir: tmp("router-data") });
  const msg = String(res?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
  assert.ok(msg.includes("/loop2") || msg.includes("loop2"), msg);
  assert.equal(msg.includes("`run`으로 무변경 0초 수렴"), false, msg);
  assert.ok(msg.includes("loop2 dry-run") && msg.includes("loop2 seal"), msg);
});
