// hstack 내장 pstack 일심동체 흡수·동기화 및 Antigravity Gemini 4 역할·난이도별 자동 모델 배차 통합 테스트
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CURATED_PSTACK_CATALOG, discoverPstackRoot, inspectPstackHealth } from "../scripts/pstack/catalog.mjs";
import { routePstackPrompt } from "../scripts/pstack/router.mjs";
import { runCliPstack } from "../scripts/pstack/sync.mjs";
import { guardBuiltinSubagentCall } from "../scripts/governance/builtin-subagent.mjs";
import { loadProjectConfig } from "../scripts/governance/fact-ledger.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { buildSessionStartText } from "../scripts/session-start.mjs";
import { runSetup } from "../scripts/setup.mjs";
import { HOSTS } from "../scripts/host/host.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

async function loadNewModules() {
  const agyMod = await import("../scripts/pstack/agy-models.mjs");
  const upMod = await import("../scripts/pstack/upstream-sync.mjs");
  return { ...agyMod, ...upMod };
}

function makeMockSeedAndUpstream(tmp) {
  const seed = join(tmp, "seed-pstack");
  mkdirSync(join(seed, "skills", "poteto-mode", "playbooks"), { recursive: true });
  mkdirSync(join(seed, "skills", "poteto-mode", "references", "agents"), { recursive: true });
  mkdirSync(join(seed, "skills", "poteto-mode", "scripts"), { recursive: true });
  writeFileSync(join(seed, "skills", "poteto-mode", "scripts", "check-playbooks.mjs"), "// mock check-playbooks\nexport const ok = true;\n");
  writeFileSync(join(seed, "skills", "poteto-mode", "worker.md"), "# Seed Worker\n");
  writeFileSync(join(seed, "skills", "poteto-mode", "references", "agents", "comment-sicko.md"), "# Seed Comment Sicko\n");
  for (const [id, meta] of Object.entries(CURATED_PSTACK_CATALOG)) {
    if (meta.kind === "playbook") {
      const stem = id.replace(/^playbooks\//, "");
      writeFileSync(join(seed, "skills", "poteto-mode", "playbooks", `${stem}.md`), `### ${stem}\n\nSeed playbook ${stem}.\n`);
    } else {
      const dir = join(seed, "skills", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: Seed ${id}\n---\n# ${id}\n`);
    }
  }

  const upstream = join(tmp, "mock-cursor-plugins");
  mkdirSync(join(upstream, "pstack", "skills", "poteto-mode", "playbooks"), { recursive: true });
  mkdirSync(join(upstream, "pstack", "skills", "make-bot-ui"), { recursive: true });
  mkdirSync(join(upstream, "pstack", "skills", "statechart", "scripts", "test", "corpus", "Fake"), { recursive: true });
  mkdirSync(join(upstream, "pstack", "docs", "guide", "images"), { recursive: true });
  mkdirSync(join(upstream, "pstack", "agents"), { recursive: true });
  mkdirSync(join(upstream, "thermos", "skills", "thermos"), { recursive: true });
  mkdirSync(join(upstream, "thermos", "skills", "thermo-nuclear-review"), { recursive: true });
  mkdirSync(join(upstream, "thermos", "skills", "thermo-nuclear-code-quality-review"), { recursive: true });
  writeFileSync(join(upstream, "pstack", "plugin.json"), JSON.stringify({ name: "pstack", version: "0.15.99" }, null, 2));
  writeFileSync(join(upstream, "pstack", "LICENSE"), "MIT License\nCopyright (c) 2026 Lauren Tan\n");
  writeFileSync(join(upstream, "pstack", "skills", "poteto-mode", "SKILL.md"), "---\nname: poteto-mode\ndescription: Upstream poteto\n---\n# Upstream Poteto\n");
  writeFileSync(join(upstream, "pstack", "skills", "poteto-mode", "worker.md"), "# Upstream Worker\n");
  writeFileSync(join(upstream, "pstack", "skills", "poteto-mode", "playbooks", "eval.md"), "### eval\n\nUpstream eval controls.\n");
  writeFileSync(join(upstream, "pstack", "agents", "comment-sicko.md"), "# Upstream Comment Sicko\n");
  writeFileSync(join(upstream, "pstack", "skills", "make-bot-ui", "SKILL.md"), "---\nname: make-bot-ui\ndescription: Cursor bot UI\n---\n");
  writeFileSync(join(upstream, "pstack", "skills", "statechart", "SKILL.md"), "---\nname: statechart\ndescription: Upstream statechart\n---\n# Statechart\n");
  writeFileSync(join(upstream, "pstack", "skills", "statechart", "scripts", "test", "corpus", "Fake", "sany.out"), "BIG_CORPUS");
  writeFileSync(join(upstream, "pstack", "docs", "guide", "images", "huge.jpg"), "FAKE_JPG");
  writeFileSync(join(upstream, "thermos", "skills", "thermos", "SKILL.md"), "---\nname: thermos\ndescription: Upstream thermos\n---\n# Upstream Thermos\n");
  writeFileSync(join(upstream, "thermos", "skills", "thermo-nuclear-review", "SKILL.md"), "---\nname: thermo-nuclear-review\ndescription: Upstream TNR\n---\n# Upstream TNR\n");
  writeFileSync(join(upstream, "thermos", "skills", "thermo-nuclear-code-quality-review", "SKILL.md"), "---\nname: thermo-nuclear-code-quality-review\ndescription: Upstream TNCQR\n---\n# Upstream TNCQR\n");

  return { seed, upstream };
}

test("G1: 내장 hstack/pstack 일심동체 코어가 외부 pstack 없이 91개 전체로 자체 완결 동작한다", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-bundled-pstack-"));
  const dataDir = join(tmp, "data");
  try {
    const bundledEnv = { ...process.env, HSTACK_BUNDLED_PSTACK: "on", AGY_CONFIG_DIR: join(tmp, "empty-agy"), CLAUDE_CONFIG_DIR: join(tmp, "empty-claude"), PI_CODING_AGENT_DIR: join(tmp, "empty-pi") };
    const root = discoverPstackRoot(bundledEnv, { host: HOSTS.ANTIGRAVITY });
    assert.equal(root, join(REPO_ROOT, "pstack"));

    const health = inspectPstackHealth({ env: bundledEnv, dataDir, forceRefresh: true });
    assert.equal(health.installed, true);
    assert.equal(health.bundled, true);
    assert.equal(health.ok, true, JSON.stringify(health));
    assert.equal(health.totalCount, 91);
    assert.deepEqual(health.addedIds, []);
    assert.deepEqual(health.removedIds, []);
    assert.deepEqual(health.missingAgentDocs, []);
    assert.match(health.pstackVersion, /^0\.15\.\d+-hstack\./);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("G2: pull-upstream 동기화기가 make-bot-ui·테스트 코퍼스·이미지를 제외하고 hstack 오버레이와 원조 최신본을 무손실 결합한다", async () => {
  const { pullUpstreamPstack } = await loadNewModules();
  const tmp = mkdtempSync(join(tmpdir(), "hstack-upstream-sync-"));
  try {
    const { seed, upstream } = makeMockSeedAndUpstream(tmp);
    const targetDir = join(tmp, "out-pstack");
    const res = pullUpstreamPstack({ targetDir, sourceDir: upstream, seedDir: seed, dataDir: join(tmp, "data") });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.upstreamVersion, "0.15.99");
    assert.equal(res.version, "0.15.99-hstack.1");
    assert.equal(existsSync(join(targetDir, "skills", "make-bot-ui")), false);
    assert.equal(existsSync(join(targetDir, "skills", "statechart", "scripts", "test")), false);
    assert.equal(existsSync(join(targetDir, "docs")), false);
    assert.equal(existsSync(join(targetDir, "skills", "deslop", "SKILL.md")), true);
    assert.equal(existsSync(join(targetDir, "skills", "poteto-mode", "scripts", "check-playbooks.mjs")), true);
    assert.match(readFileSync(join(targetDir, "skills", "poteto-mode", "SKILL.md"), "utf8"), /hstack Integrated Core/);
    assert.match(readFileSync(join(targetDir, "skills", "poteto-mode", "references", "agy-tools.md"), "utf8"), /Gemini Neon \(XHigh\)/);
    assert.match(readFileSync(join(targetDir, "skills", "poteto-mode", "playbooks", "eval.md"), "utf8"), /Upstream eval controls/);
    assert.match(readFileSync(join(targetDir, "skills", "thermos", "SKILL.md"), "utf8"), /Upstream Thermos/);
    assert.equal(res.health.ok, true);
    assert.equal(res.health.totalCount, 91);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("G3: agyModelRouting=gemini4 역할별 자동 모델 배차, 3인 패널 교차 배정, 명시 모델 보존, 특수 내장 에이전트 보호", async () => {
  const { normalizeAgySubagentModel } = await loadNewModules();
  const tmp = mkdtempSync(join(tmpdir(), "hstack-g4-guard-"));
  const dataDir = join(tmp, "data");
  try {
    assert.equal(normalizeAgySubagentModel("gemini-4-neon-xhigh"), "Gemini Neon (XHigh)");
    assert.equal(normalizeAgySubagentModel("carbon-high"), "Gemini Carbon (High)");
    assert.equal(normalizeAgySubagentModel("opus"), null);

    const g4Cfg = { agyModelRouting: "gemini4", builtinSubagentGuard: "on" };
    const env = { ...process.env, HOME: tmp, HSTACK_BUNDLED_PSTACK: "on", HSTACK_AGY_MODEL_ROUTING: "gemini4" };

    // 1. 기본값(미설정)에서는 기존 null 반환 계약 유지
    const defaultNoOp = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY,
      toolName: "invoke_subagent",
      toolArgs: { TypeName: "research", Role: "탐색", Prompt: "확인" },
    }, { env: { ...process.env, HSTACK_AGY_MODEL_ROUTING: "inherit" } });
    assert.equal(defaultNoOp, null);

    // 2. 전담 에이전트 역할별 모델 배차
    const chal = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent",
      toolArgs: { TypeName: "hstack:ham-challenger", Role: "사전 반론", Prompt: "설계 검토" },
    }, { env, config: g4Cfg });
    assert.equal(chal.updatedInput.TypeName, "research");
    assert.equal(chal.updatedInput.Model, "Gemini Neon (XHigh)");

    const aud = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent",
      toolArgs: { TypeName: "ham-auditor", Role: "독립 감사", Prompt: "보안 감사" },
    }, { env, config: g4Cfg });
    assert.equal(aud.updatedInput.Model, "Gemini Neon (XHigh)");

    const tnr = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent",
      toolArgs: { TypeName: "thermo-nuclear-review-subagent", Role: "보안 검토", Prompt: "변경 검토" },
    }, { env, config: g4Cfg });
    assert.equal(tnr.updatedInput.Model, "Gemini Neon (XHigh)");

    const tncq = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent",
      toolArgs: { TypeName: "thermo-nuclear-code-quality-review-subagent", Role: "품질 검토", Prompt: "구조 검토" },
    }, { env, config: g4Cfg });
    assert.equal(tncq.updatedInput.Model, "Gemini Carbon (High)");

    const sicko = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent",
      toolArgs: { TypeName: "pstack:comment-sicko", Role: "주석 정리", Prompt: "주석 정리" },
    }, { env, config: g4Cfg });
    assert.equal(sicko.updatedInput.Model, "Gemini Helium (High)");

    const poteto = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent",
      toolArgs: { TypeName: "pstack:poteto-agent", Role: "기능 구현", Prompt: "모듈 구현" },
    }, { env, config: g4Cfg });
    assert.equal(poteto.updatedInput.Model, "Gemini Neon (High)");

    // 3. 내장 research 의미 분기 (탐색=Helium, 설계=Carbon, 감사=Neon XHigh)
    const rExplore = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent",
      toolArgs: { TypeName: "research", Role: "자료 조사", Prompt: "파일 목록과 호출 흐름을 빠르게 조사해 줘" },
    }, { env, config: g4Cfg });
    assert.equal(rExplore.updatedInput.Model, "Gemini Helium (High)");

    const rArch = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent",
      toolArgs: { TypeName: "research", Role: "구조 설계 검토", Prompt: "이 모듈의 아키텍처 경계와 영향 범위를 분석해 줘" },
    }, { env, config: g4Cfg });
    assert.equal(rArch.updatedInput.Model, "Gemini Carbon (High)");

    // 4. 명시 Gemini 4 모델 보존 + browser/image-generator 보호 + 무효 Claude 슬러그 제거
    const explicitKeep = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent",
      toolArgs: { TypeName: "research", Role: "자료 조사", Prompt: "조사", Model: "Gemini Carbon (High)" },
    }, { env, config: g4Cfg });
    assert.equal(explicitKeep, null);

    const imgKeep = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent",
      toolArgs: { TypeName: "image-generator", Role: "이미지 생성", Prompt: "아이콘 그려 줘" },
    }, { env, config: g4Cfg });
    assert.equal(imgKeep, null);

    const badSlug = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent",
      toolArgs: { TypeName: "browser", Role: "화면 확인", Prompt: "열어 봐", Model: "opus" },
    }, { env, config: g4Cfg });
    assert.equal(Object.hasOwn(badSlug.updatedInput, "Model"), false);

    // 5. handlePreToolGate 3인 교차 패널 라운드로빈 (Carbon High -> Neon High -> Neon XHigh)
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, ".hstack"), { recursive: true });
    writeFileSync(join(repo, ".hstack", "config.json"), JSON.stringify({ agyModelRouting: "gemini4" }));
    const panelModels = [];
    for (let i = 1; i <= 3; i++) {
      const gate = handlePreToolGate({
        hookEventName: "PreToolUse",
        conversationId: "panel-conv-1",
        cwd: repo,
        toolCall: { name: "invoke_subagent", args: { TypeName: "research", Role: `경쟁 후보 ${i}`, Prompt: `interrogate adversarial candidate #${i}` } },
      }, { env, dataDir });
      panelModels.push(gate.overwrite?.Model);
    }
    assert.deepEqual(panelModels, ["Gemini Carbon (High)", "Gemini Neon (High)", "Gemini Neon (XHigh)"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("G4: Antigravity 라우터·세션 시작에는 Gemini 4 배차 안내가 나오고 Claude·Pi에는 절대 누수되지 않는다", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-g4-host-"));
  const dataDir = join(tmp, "data");
  try {
    mkdirSync(join(tmp, ".hstack"), { recursive: true });
    writeFileSync(join(tmp, ".hstack", "config.json"), JSON.stringify({ agyModelRouting: "gemini4" }));
    const env = { ...process.env, HOME: tmp, HSTACK_BUNDLED_PSTACK: "on", HSTACK_AGY_MODEL_ROUTING: "gemini4" };

    const freshDir = join(tmp, "no-cfg-dir");
    mkdirSync(freshDir, { recursive: true });
    const cleanEnv = { ...process.env, HOME: tmp };
    delete cleanEnv.HSTACK_AGY_MODEL_ROUTING;
    assert.equal(loadProjectConfig(freshDir, freshDir, cleanEnv).agyModelRouting, "gemini4");

    const cfg = loadProjectConfig(tmp, tmp, env);
    assert.equal(cfg.agyModelRouting, "gemini4");

    const agyRoute = routePstackPrompt({ prompt: "이 저장소 전체 적대적으로 감사하고 맹점 찾아줘", cwd: tmp, host: HOSTS.ANTIGRAVITY, config: cfg, env, dataDir });
    assert.match(agyRoute.hint, /\[Gemini 4 보조 모델 배차\]/);
    assert.deepEqual(agyRoute.agyModels.panel, ["Gemini Carbon (High)", "Gemini Neon (High)", "Gemini Neon (XHigh)"]);

    const agyStart = buildSessionStartText({ host: HOSTS.ANTIGRAVITY, conversationId: "s1", cwd: tmp }, { env, dataDir });
    assert.match(agyStart, /Gemini 4 역할별 자동 배차 활성/);

    const claudeRoute = routePstackPrompt({ prompt: "이 저장소 전체 적대적으로 감사하고 맹점 찾아줘", cwd: tmp, host: HOSTS.CLAUDE, config: cfg, env, dataDir });
    assert.equal(claudeRoute.agyModels, null);
    assert.doesNotMatch(claudeRoute.hint, /Gemini 4 보조 모델 배차|Gemini Neon|Gemini Carbon/);

    const piRoute = routePstackPrompt({ prompt: "이 저장소 전체 적대적으로 감사하고 맹점 찾아줘", cwd: tmp, host: HOSTS.PI, config: cfg, env, dataDir });
    assert.equal(piRoute.agyModels, null);
    assert.doesNotMatch(piRoute.hint, /Gemini 4 보조 모델 배차|Gemini Neon|Gemini Carbon/);

    const pre = handlePreInvocation({ hookEventName: "PreInvocation", conversationId: "pre-1", invocationNum: 0, cwd: tmp, lastUserInput: "새 기능 아키텍처 설계부터 잡아줘" }, { env, dataDir });
    const msg = pre?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(msg, /\[Gemini 4 보조 모델 배차\]/);

    const cliStatus = runCliPstack(["status", "--cwd", tmp, "--data-dir", dataDir], { env });
    assert.equal(cliStatus.code, 0);
    assert.equal(cliStatus.json.bundled, true);
    assert.equal(cliStatus.json.agyModelRouting, "gemini4");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("G5: setup --absorb-pstack이 외부 중복 plugins/pstack을 삭제 없이 archived-plugins로 안전 보관하고 내장 코어를 배포한다", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-absorb-"));
  try {
    const agyDir = join(tmp, "agy-cfg");
    const extPstack = join(agyDir, "plugins", "pstack");
    mkdirSync(join(extPstack, "skills", "poteto-mode"), { recursive: true });
    writeFileSync(join(extPstack, "skills", "poteto-mode", "SKILL.md"), "# external\n");

    const env = { ...process.env, HOME: tmp, AGY_CONFIG_DIR: agyDir, CLAUDE_CONFIG_DIR: join(tmp, "empty-claude"), PI_CODING_AGENT_DIR: join(tmp, "empty-pi") };
    const res = runSetup({ env, hosts: ["antigravity"], absorbPstack: true });
    assert.equal(res.ok, true);
    assert.equal(existsSync(extPstack), false);
    assert.ok(res.absorbedExternalPstack && existsSync(res.absorbedExternalPstack));
    assert.equal(existsSync(join(agyDir, "plugins", "hstack", "pstack", "skills", "poteto-mode", "SKILL.md")), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("G6: 감사 보안 회귀 방어(tar 옵션 주입·글롭·심링크 차단 및 pull-upstream --target-dir 보호 설정 덮어쓰기 차단)", async () => {
  const { pullUpstreamPstack, validateAndExtractTarball } = await loadNewModules();
  const tmp = mkdtempSync(join(tmpdir(), "hstack-sec-audit-"));
  try {
    // 1. tar 멤버에 선두 '-', 글롭 '*', 심링크가 들어가면 추출 전에 즉시 거부
    const badDashDir = join(tmp, "bad-dash");
    mkdirSync(join(badDashDir, "--to-command=id #", "pstack"), { recursive: true });
    writeFileSync(join(badDashDir, "--to-command=id #", "pstack", "a.md"), "evil\n");
    const badDashTar = join(tmp, "bad-dash.tar.gz");
    execFileSync("tar", ["-czf", badDashTar, "-C", badDashDir, "--", "--to-command=id #"]);
    assert.throws(() => validateAndExtractTarball(badDashTar, join(tmp, "out-dash")), /Unsafe tar entry/);

    const badLinkDir = join(tmp, "bad-link");
    mkdirSync(join(badLinkDir, "repo", "pstack"), { recursive: true });
    symlinkSync("/etc/passwd", join(badLinkDir, "repo", "pstack", "leak"));
    const badLinkTar = join(tmp, "bad-link.tar.gz");
    execFileSync("tar", ["-czf", badLinkTar, "-C", badLinkDir, "repo"]);
    assert.throws(() => validateAndExtractTarball(badLinkTar, join(tmp, "out-link")), /Unsafe tar link/);

    // 2. pullUpstreamPstack이 .hstack 또는 .hstack을 품은 상위 디렉터리를 대상으로 삼으면 거부
    const { seed, upstream } = makeMockSeedAndUpstream(tmp);
    const protectedParent = join(tmp, "proj");
    mkdirSync(join(protectedParent, ".hstack"), { recursive: true });
    writeFileSync(join(protectedParent, ".hstack", "config.json"), JSON.stringify({ squadMode: "off" }));

    const rDir = pullUpstreamPstack({ targetDir: join(protectedParent, ".hstack"), sourceDir: upstream, seedDir: seed });
    assert.equal(rDir.ok, false);
    assert.match(rDir.error, /protected/i);

    const rAnc = pullUpstreamPstack({ targetDir: protectedParent, sourceDir: upstream, seedDir: seed });
    assert.equal(rAnc.ok, false);
    assert.equal(existsSync(join(protectedParent, ".hstack", "config.json")), true);

    // 3. pre-tool-gate가 --target-dir ~/.hstack 셸 실행을 즉시 차단
    const denyRes = handlePreToolGate({
      hookEventName: "PreToolUse",
      conversationId: "sec-1",
      cwd: protectedParent,
      toolCall: { name: "run_command", args: { CommandLine: `node scripts/mcp/server.mjs --cli pstack pull-upstream --source-dir ${upstream} --target-dir ~/.hstack` } },
    }, { env: process.env, dataDir: join(tmp, "data") });
    assert.equal(denyRes.decision, "deny");
    assert.match(denyRes.reason, /설정 파일 보호/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
