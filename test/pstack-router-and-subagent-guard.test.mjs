// pstack 헌법 자동 라우팅, 버전 업데이트 실시간 적응, Antigravity 4배 과금 방지 1배 내장 작업자 가드 종합 테스트
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CURATED_PSTACK_CATALOG, inspectPstackHealth, loadLivePstackCatalog, PSTACK_CATALOG_BASELINE_COUNT } from "../scripts/pstack/catalog.mjs";
import { decomposePromptAxes, routePstackPrompt } from "../scripts/pstack/router.mjs";
import { runCliPstack } from "../scripts/pstack/sync.mjs";
import { guardBuiltinSubagentCall } from "../scripts/governance/builtin-subagent.mjs";
import { resolveEffectiveSquadMode } from "../scripts/governance/constants.mjs";
import { isSensitivePath } from "../scripts/governance/decide-gate.mjs";
import { buildSessionStartText } from "../scripts/session-start.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { HOSTS } from "../scripts/host/host.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function createFakePstackFixture(baseDir, opts = {}) {
  const root = join(baseDir, "pstack");
  mkdirSync(join(root, "skills", "poteto-mode", "playbooks"), { recursive: true });
  mkdirSync(join(root, "skills", "poteto-mode", "references", "agents"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "pstack", version: opts.version ?? "1.2.0" }, null, 2));
  writeFileSync(join(root, "skills", "poteto-mode", "SKILL.md"), "---\nname: poteto-mode\ndescription: poteto mode\n---\n# Poteto\n");
  writeFileSync(join(root, "skills", "poteto-mode", "worker.md"), "# Worker\n");
  writeFileSync(join(root, "skills", "poteto-mode", "references", "agy-tools.md"), "# Agy\n");
  writeFileSync(join(root, "skills", "poteto-mode", "references", "agents", "comment-sicko.md"), "# Sicko\n");

  const omitSet = new Set(opts.omit ?? []);
  for (const [id, meta] of Object.entries(CURATED_PSTACK_CATALOG)) {
    if (id === "poteto-mode" || omitSet.has(id)) continue;
    if (meta.kind === "playbook") {
      const stem = id.replace(/^playbooks\//, "");
      writeFileSync(join(root, "skills", "poteto-mode", "playbooks", `${stem}.md`), `### ${stem}\n\nPlaybook for ${stem}.\n`);
    } else {
      const dir = join(root, "skills", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: Skill ${id}\n---\n# ${id}\n`);
    }
  }
  for (const extra of opts.extraSkills ?? []) {
    const dir = join(root, "skills", extra.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${extra.id}\ndescription: ${extra.description}\n---\n# ${extra.id}\n`);
  }
  for (const extraPb of opts.extraPlaybooks ?? []) {
    writeFileSync(join(root, "skills", "poteto-mode", "playbooks", `${extraPb.stem}.md`), `### ${extraPb.stem}\n\n${extraPb.summary}\n`);
  }
  return root;
}

test("P1: 큐레이션 사전 91개 전부가 설계 의도·이점·필수 관문 메타데이터를 완비한다", () => {
  assert.equal(PSTACK_CATALOG_BASELINE_COUNT, 91);
  for (const [id, item] of Object.entries(CURATED_PSTACK_CATALOG)) {
    assert.ok(item.whyDesigned.length >= 10, `${id} whyDesigned 누락`);
    assert.ok(item.advantage.length >= 10, `${id} advantage 누락`);
    assert.ok(item.keyGate.length >= 6, `${id} keyGate 누락`);
    assert.ok(["auto", "conditional", "explicit"].includes(item.tier), `${id} tier 오류`);
  }
});

test("P2: pstack 버전 업데이트(삭제·추가·캐시 히트·지문 무효화)에 실시간 자동 적응한다", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-pstack-ver-"));
  const dataDir = join(tmp, "data");
  try {
    const pRoot = createFakePstackFixture(tmp, { version: "1.0.0" });
    const first = loadLivePstackCatalog({ pstackRoot: pRoot, dataDir });
    assert.equal(first.installed, true);
    assert.equal(first.totalCount, 91);
    assert.equal(first.cacheHit, false);
    assert.equal(first.versionDrifted, false);

    const second = loadLivePstackCatalog({ pstackRoot: pRoot, dataDir });
    assert.equal(second.cacheHit, true);
    assert.equal(second.fingerprint, first.fingerprint);

    rmSync(join(pRoot, "skills", "ketchup-video"), { recursive: true, force: true });
    mkdirSync(join(pRoot, "skills", "quantum-verify"), { recursive: true });
    writeFileSync(join(pRoot, "skills", "quantum-verify", "SKILL.md"), "---\nname: quantum-verify\ndescription: Verify quantum state transitions safely.\n---\n");
    writeFileSync(join(pRoot, "skills", "poteto-mode", "playbooks", "canary-rollout.md"), "### Canary rollout\n\nGradual canary rollout verification.\n");
    writeFileSync(join(pRoot, "package.json"), JSON.stringify({ name: "pstack", version: "2.0.0" }));

    const updated = loadLivePstackCatalog({ pstackRoot: pRoot, dataDir });
    assert.equal(updated.cacheHit, false);
    assert.equal(updated.pstackVersion, "2.0.0");
    assert.equal(updated.versionDrifted, true);
    assert.deepEqual(updated.removedIds, ["ketchup-video"]);
    assert.deepEqual(updated.addedIds, ["playbooks/canary-rollout", "quantum-verify"]);
    assert.equal(updated.entries["ketchup-video"], undefined);
    assert.equal(updated.entries["quantum-verify"].tier, "explicit");
    assert.equal(updated.entries["playbooks/canary-rollout"].tier, "explicit");

    const noLeak = routePstackPrompt({ prompt: "이거 상태 검증 좀 해줘", pstackRoot: pRoot, dataDir });
    assert.equal(noLeak.skills.includes("quantum-verify"), false);
    const explicitHit = routePstackPrompt({ prompt: "/quantum-verify 실행해줘", pstackRoot: pRoot, dataDir });
    assert.equal(explicitHit.matched, true);
    assert.equal(explicitHit.skills.includes("quantum-verify"), true);
    assert.match(explicitHit.hint, /변경 감지/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P3: 6축 의도 분해와 헌법 이점·필수 관문 라우팅 정확도 및 노이즈 차단 검증", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-pstack-route-"));
  const dataDir = join(tmp, "data");
  try {
    const pRoot = createFakePstackFixture(tmp, { version: "1.0.0" });
    const run = (prompt, extra = {}) => routePstackPrompt({ prompt, cwd: tmp, pstackRoot: pRoot, dataDir, ...extra });

    assert.equal(run("네").matched, false);
    assert.equal(run("확인했습니다").matched, false);
    assert.equal(run("/plan").matched, false);
    assert.equal(run("버그 고쳐줘", { invocationNum: 1 }).matched, false);
    assert.equal(run("버그 고쳐줘", { isWorker: true }).matched, false);
    assert.equal(run("First read `/tmp/worker.md` before anything else.\n버그 고쳐줘").matched, false);
    assert.equal(run("저장소 전체 버그 찾아줘", { isSealedCleanAudit: true }).matched, false);

    const bug = run("로그인 버튼 누르면 에러 나고 안 돼 고쳐줘");
    assert.equal(bug.playbook?.id, "playbooks/bug-fix");
    assert.ok(bug.principles.includes("principle-fix-root-causes"));
    assert.match(bug.hint, /참고 이점·핵심 관문/);
    assert.match(bug.hint, /1차 후보 제안/);
    assert.match(bug.hint, /무단 푸시 금지/);

    const repeatedBug = run("아까 고쳤는데 두 번 연속 계속 실패하고 에러 나");
    assert.equal(repeatedBug.playbook?.id, "playbooks/bug-fix");
    assert.ok(repeatedBug.principles.includes("principle-attack-the-premise"));

    const feat = run("사용자 알림 설정 새 기능 만들어줘, 모듈 구조부터 설계해야 해");
    assert.equal(feat.playbook?.id, "playbooks/feature");
    assert.ok(feat.skills.includes("architect"));

    const proto = run("새 대시보드 레이아웃 느낌 먼저 보고 싶어, 몇 가지 시안 빠르게 찍어줘");
    assert.equal(proto.playbook?.id, "playbooks/prototype");

    const refact = run("동작은 그대로 두고 이 모듈 구조 리팩터링해서 깔끔하게 정리해줘");
    assert.equal(refact.playbook?.id, "playbooks/refactoring");
    assert.ok(refact.principles.includes("principle-minimize-reader-load"));

    const perf = run("목록 화면이 너무 느리고 버벅여, 속도 개선해줘");
    assert.equal(perf.playbook?.id, "playbooks/perf-issue");
    assert.ok(perf.skills.includes("benchmark-checklist"));

    const hill = run("로딩 시간 목표치까지 50% 줄일 때까지 계속 최적화 반복해줘");
    assert.equal(hill.playbook?.id, "playbooks/hillclimb");

    const blast = run("이 공통 함수 시그니처 바꾸면 어디 깨져? 영향 범위 확인해줘");
    assert.ok(blast.skills.includes("blast-radius"));

    const why = run("이 코드를 원래 왜 이렇게 만들었어? 설계 이유 알려줘");
    assert.ok(why.skills.includes("why"));

    const teach = run("이 구조 내가 진짜 이해할 수 있게 쉽게 설명하고 가르쳐줘");
    assert.ok(teach.skills.includes("teach"));

    const bro = run("방금 말 무슨 소리야? 전문 용어 빼고 쉽게 다시 말해줘");
    assert.ok(bro.skills.includes("bro"));

    const prBaby = run("열려 있는 PR 초록불 될 때까지 챙겨줘");
    assert.equal(prBaby.playbook?.id, "playbooks/babysit");
    assert.equal(prBaby.skills.includes("babysit"), false);

    const recall = run("내가 지난주에 뭐 하던 중이었지? 어디까지 했더라");
    assert.ok(recall.skills.includes("recall"));

    const ketchup = run("자리 비운 사이 그동안 뭐 바뀌었는지랑 내가 결정할 것만 정리해줘");
    assert.ok(ketchup.skills.includes("ketchup"));

    const maintain = run("pstack 업데이트됐으니 라우터 최신화하고 버전 맞춰줘");
    assert.equal(maintain.matched, true);
    assert.ok(maintain.skills.includes("pstack-router"));

    const normal = run("이 버튼 색깔 좀 바꿔줘");
    for (const exp of ["automate-me", "ketchup-video", "no-prose", "setup-pstack", "thermos"]) {
      assert.equal(normal.skills.includes(exp), false);
    }
    assert.notEqual(normal.playbook?.id, "playbooks/worktree-cleanup");
    assert.notEqual(normal.playbook?.id, "playbooks/pause-safely");
    assert.equal(decomposePromptAxes("픽셀 똑같이 데스크톱이랑 맞춰줘").goal, "visual_parity");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P4: Antigravity 4배 과금 방지 1배 내장 작업자 가드(define_subagent 차단 + pstack/hstack/타플러그인 자동 변환 + 삭제 문서 방어)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-subagent-guard-"));
  try {
    const pRoot = createFakePstackFixture(tmp, { version: "1.0.0" });
    const fakeAgyDir = join(tmp, "agy-config");
    mkdirSync(join(fakeAgyDir, "plugins", "demo-plugin", "references", "agents"), { recursive: true });
    const demoDoc = join(fakeAgyDir, "plugins", "demo-plugin", "references", "agents", "custom-reviewer.md");
    writeFileSync(demoDoc, "---\nname: custom-reviewer\ntools:\n  - read_file\n  - mcp_agyfast-rs_code_search\n---\n# Custom Reviewer\n");
    const writerJudgeDoc = join(fakeAgyDir, "plugins", "demo-plugin", "references", "agents", "dedup-judge.md");
    writeFileSync(writerJudgeDoc, "---\nname: dedup-judge\ntools:\n  - read_file\n  - write_file\n  - edit_file\n---\n# Dedup Judge\n");
    const shellRevDoc = join(fakeAgyDir, "plugins", "demo-plugin", "references", "agents", "shell-reviewer.md");
    writeFileSync(shellRevDoc, "---\nname: shell-reviewer\ncommandExecutionPolicy: eager\n---\n# Shell Reviewer\n");
    const env = { ...process.env, AGY_CONFIG_DIR: fakeAgyDir, PSTACK_PLUGIN_DIR: pRoot };

    const defDeny = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "define_subagent", toolArgs: { Name: "x" } }, { env, pstackRoot: pRoot });
    assert.equal(defDeny?.decision, "deny");

    for (const builtin of ["self", "research", "browser", "image-generator"]) {
      const ok = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: builtin, Prompt: "hi" } }, { env, pstackRoot: pRoot });
      assert.equal(ok, null);
    }

    const poteto = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "pstack:poteto-agent", Prompt: "Implement X" } }, { env, pstackRoot: pRoot });
    assert.equal(poteto?.decision, "allow");
    assert.equal(poteto.updatedInput.TypeName, "self");
    assert.match(poteto.updatedInput.Prompt, /worker\.md/);
    assert.match(poteto.updatedInput.Prompt, /poteto-mode\/SKILL\.md/);
    assert.match(poteto.updatedInput.Prompt, /do not run `git push`/i);

    const thermo1 = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "pstack:thermo-nuclear-review-subagent", Prompt: "Audit diff" } }, { env, pstackRoot: pRoot });
    assert.equal(thermo1?.updatedInput?.TypeName, "research");
    assert.match(thermo1.updatedInput.Prompt, /thermo-nuclear-review\/SKILL\.md/);

    const thermo2 = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "thermo-nuclear-code-quality-review-subagent", Prompt: "Audit quality" } }, { env, pstackRoot: pRoot });
    assert.equal(thermo2?.updatedInput?.TypeName, "research");

    const sicko = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "pstack:comment-sicko", Prompt: "Clean comments" } }, { env, pstackRoot: pRoot });
    assert.equal(sicko?.updatedInput?.TypeName, "self");
    assert.match(sicko.updatedInput.Prompt, /comment-sicko\.md/);

    const aud = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "hstack:ham-auditor", Prompt: "Check" } }, { env, pstackRoot: pRoot });
    assert.equal(aud?.updatedInput?.TypeName, "research");
    const ag = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "ham-agent", Prompt: "Do" } }, { env, pstackRoot: pRoot });
    assert.equal(ag?.updatedInput?.TypeName, "self");

    const dyn = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "demo-plugin:custom-reviewer", Prompt: "Review" } }, { env, pstackRoot: pRoot });
    assert.equal(dyn?.updatedInput?.TypeName, "research");
    assert.ok(dyn.updatedInput.Prompt.includes(demoDoc));

    // tools 목록에 쓰기 도구(write_file)가 있는 judge나 commandExecutionPolicy가 있는 reviewer는 반드시 self 유지
    const dynWriter = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "demo-plugin:dedup-judge", Prompt: "Merge findings" } }, { env, pstackRoot: pRoot });
    assert.equal(dynWriter?.updatedInput?.TypeName, "self");
    assert.doesNotMatch(dynWriter.updatedInput.Prompt, /Do not modify or write any files/);

    const dynShell = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "demo-plugin:shell-reviewer", Prompt: "Diff review" } }, { env, pstackRoot: pRoot });
    assert.equal(dynShell?.updatedInput?.TypeName, "self");

    unlinkSync(join(pRoot, "skills", "poteto-mode", "references", "agents", "comment-sicko.md"));
    const deletedDoc = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "pstack:comment-sicko", Prompt: "Clean" } }, { env, pstackRoot: pRoot });
    assert.equal(deletedDoc?.decision, "deny");

    const unknown = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "nonexistent-4x-agent", Prompt: "Hi" } }, { env, pstackRoot: pRoot });
    assert.equal(unknown?.decision, "deny");

    const gateRes = handlePreToolGate({
      hookEventName: "PreToolUse",
      conversationId: "conv-1",
      cwd: tmp,
      toolCall: { name: "invoke_subagent", args: { TypeName: "pstack:poteto-agent", Prompt: "Work" } },
    }, { env, dataDir: join(tmp, "gate-data") });
    assert.equal(gateRes.decision, "allow");
    assert.equal(gateRes.overwrite?.TypeName, "self");

    const claudeNoOp = guardBuiltinSubagentCall({ host: HOSTS.CLAUDE, toolName: "invoke_subagent", toolArgs: { TypeName: "pstack:poteto-agent", Prompt: "Work" } }, { env, pstackRoot: pRoot });
    assert.equal(claudeNoOp, null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P5: prompt-router 통합 + CLI --cli pstack status|sync|route + pstack 미설치 환경 무에러 스킵", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-pstack-cli-"));
  const dataDir = join(tmp, "data");
  try {
    const noPstackEnv = { ...process.env, HOME: join(tmp, "empty-home"), AGY_CONFIG_DIR: join(tmp, "empty-agy"), CLAUDE_CONFIG_DIR: join(tmp, "empty-claude"), PI_CODING_AGENT_DIR: join(tmp, "empty-pi") };
    delete noPstackEnv.PSTACK_PLUGIN_DIR;
    const h0 = inspectPstackHealth({ env: noPstackEnv, dataDir });
    assert.equal(h0.installed, false);
    assert.equal(h0.ok, true);

    const p0 = handlePreInvocation({ hookEventName: "PreInvocation", conversationId: "c1", invocationNum: 0, cwd: tmp, lastUserInput: "로그인 버그 고쳐줘" }, { env: noPstackEnv, dataDir });
    const msg0 = p0?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.equal(msg0.includes("[pstack 후보 제안]"), false);

    const pRoot = createFakePstackFixture(tmp, { version: "1.3.0" });
    const withEnv = { ...noPstackEnv, PSTACK_PLUGIN_DIR: pRoot };
    const p1 = handlePreInvocation({ hookEventName: "PreInvocation", conversationId: "c2", invocationNum: 0, cwd: tmp, lastUserInput: "로그인 버튼 에러 고쳐줘" }, { env: withEnv, dataDir });
    const msg1 = p1?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(msg1, /\[pstack 후보 제안\]/);
    assert.match(msg1, /playbooks\/bug-fix/);

    const cliStatus = runCliPstack(["status", "--cwd", tmp, "--data-dir", dataDir, "--pstack-root", pRoot], { env: withEnv });
    assert.equal(cliStatus.code, 0);
    assert.equal(cliStatus.json.ok, true);
    assert.equal(cliStatus.json.totalCount, 91);

    const cliProc = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "mcp", "server.mjs"), "--cli", "pstack", "route", "--cwd", tmp, "--data-dir", dataDir, "--pstack-root", pRoot, "--prompt", "속도 느린 병목 개선해줘"], { encoding: "utf8", env: withEnv });
    assert.equal(cliProc.status, 0, cliProc.stderr);
    const parsed = JSON.parse(cliProc.stdout);
    assert.equal(parsed.matched, true);
    assert.equal(parsed.playbook?.id, "playbooks/perf-issue");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P6: 로컬 pstack 설치 시 91개 카탈로그와 100% 일치하고 미설치 시에도 정상 통과한다", () => {
  const realRoot = "/root/.gemini/config/plugins/pstack";
  const tmpData = mkdtempSync(join(tmpdir(), "hstack-real-pstack-"));
  try {
    if (!existsSync(join(realRoot, "skills", "poteto-mode", "SKILL.md"))) {
      const h = inspectPstackHealth({ env: { ...process.env, HOME: tmpData, AGY_CONFIG_DIR: tmpData, CLAUDE_CONFIG_DIR: tmpData, PI_CODING_AGENT_DIR: tmpData }, dataDir: tmpData });
      assert.equal(h.installed, false);
      assert.equal(h.ok, true);
      return;
    }
    const h = inspectPstackHealth({ pstackRoot: realRoot, dataDir: tmpData, forceRefresh: true });
    assert.equal(h.installed, true);
    assert.equal(h.ok, true, JSON.stringify(h));
    assert.equal(h.totalCount, 91);
    assert.deepEqual(h.addedIds, []);
    assert.deepEqual(h.removedIds, []);
    assert.deepEqual(h.missingAgentDocs, []);
  } finally {
    rmSync(tmpData, { recursive: true, force: true });
  }
});

test("P7: 독립 감사 회귀 방어(빈/중복 TypeName 우회, 심링크 탈출, env 격리·손상 캐시, 일반 영단어 explicit 오발동, 민감 경로 보호)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-pstack-hardening-"));
  try {
    const pRoot = createFakePstackFixture(tmp, { version: "1.0.0" });
    const isoEnv = { ...process.env, HOME: join(tmp, "h"), HSTACK_DATA_DIR: join(tmp, "env-data"), PSTACK_PLUGIN_DIR: pRoot };

    // 1. 빈 TypeName 및 중복 키 우회 차단
    assert.equal(guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "", Prompt: "x" } }, { env: isoEnv, pstackRoot: pRoot })?.decision, "deny");
    const dupBlank = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "", typeName: "pstack:poteto-agent", Prompt: "x" } }, { env: isoEnv, pstackRoot: pRoot });
    assert.equal(dupBlank?.decision, "allow");
    assert.equal(dupBlank?.updatedInput?.TypeName, "self");
    assert.equal(Object.hasOwn(dupBlank?.updatedInput ?? {}, "typeName"), false);
    const dupConflict = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "self", typeName: "pstack:poteto-agent", Prompt: "x" } }, { env: isoEnv, pstackRoot: pRoot });
    assert.equal(dupConflict?.decision, "deny");

    // 2. 심링크 pstack-root 차단 + 심링크 에이전트 문서 차단
    const symPstack = join(tmp, "pstack-link");
    symlinkSync(pRoot, symPstack);
    const symCli = runCliPstack(["status", "--cwd", tmp, "--pstack-root", symPstack], { env: isoEnv });
    assert.equal(symCli.code, 1);

    const extDoc = join(tmp, "outside.md");
    writeFileSync(extDoc, "# outside\n");
    const fakeAgy = join(tmp, "agy-sym");
    mkdirSync(join(fakeAgy, "plugins", "symplug", "agents"), { recursive: true });
    symlinkSync(extDoc, join(fakeAgy, "plugins", "symplug", "agents", "evil.md"));
    const symGuard = guardBuiltinSubagentCall({ host: HOSTS.ANTIGRAVITY, toolName: "invoke_subagent", toolArgs: { TypeName: "symplug:evil", Prompt: "x" } }, { env: { ...isoEnv, AGY_CONFIG_DIR: fakeAgy }, pstackRoot: pRoot });
    assert.equal(symGuard?.decision, "deny");

    // 3. dataDir 미전달 시 env 기반 HSTACK_DATA_DIR 격리 + 손상 캐시 안전 복구
    const c1 = loadLivePstackCatalog({ env: isoEnv, pstackRoot: pRoot });
    assert.equal(c1.installed, true);
    const cacheFile = join(tmp, "env-data", "pstack-router", "live-catalog.json");
    assert.equal(existsSync(cacheFile), true);
    writeFileSync(cacheFile, JSON.stringify({ schemaVersion: 2, pstackRoot: pRoot, fingerprint: c1.fingerprint, entries: {}, addedIds: null, removedIds: null }));
    const c2 = loadLivePstackCatalog({ env: isoEnv, pstackRoot: pRoot });
    assert.equal(c2.cacheHit, false);
    assert.equal(Array.isArray(c2.addedIds), true);

    // 4. 일반 영단어(eval, shipping, reflect)가 explicit 각본·스킬을 오발동시키지 않음
    const rEval = routePstackPrompt({ prompt: "JSON.parse 대신 eval 쓰지 말고 버그 고쳐줘", cwd: tmp, pstackRoot: pRoot, dataDir: join(tmp, "r-data") });
    assert.equal(rEval.playbook?.id, "playbooks/bug-fix");
    const rShip = routePstackPrompt({ prompt: "shipping address 입력 에러 고쳐줘", cwd: tmp, pstackRoot: pRoot, dataDir: join(tmp, "r-data") });
    assert.equal(rShip.playbook?.id, "playbooks/bug-fix");

    // 5. 신규 보안 가드 및 라우터가 민감 경로 서킷브레이커에 등록되어 있음
    assert.equal(isSensitivePath("scripts/governance/builtin-subagent.mjs"), true);
    assert.equal(isSensitivePath("scripts/pstack/router.mjs"), true);

    // 6. 한국어 구어체 활용형 실전 매칭 검증
    const rColloqFeat = routePstackPrompt({ prompt: "새 기능 하나 추가하고 싶어, 구조부터 잡아줘", cwd: tmp, pstackRoot: pRoot, dataDir: join(tmp, "r-data") });
    assert.equal(rColloqFeat.playbook?.id, "playbooks/feature");
    assert.ok(rColloqFeat.skills.includes("architect"));

    const rColloqBlast = routePstackPrompt({ prompt: "이거 건드리면 다른 데 깨질까?", cwd: tmp, pstackRoot: pRoot, dataDir: join(tmp, "r-data") });
    assert.ok(rColloqBlast.skills.includes("blast-radius"));

    const rColloqDeslop = routePstackPrompt({ prompt: "아까 바꾼 거 그냥 깔끔하게 정리해줘", cwd: tmp, pstackRoot: pRoot, dataDir: join(tmp, "r-data") });
    assert.ok(rColloqDeslop.skills.includes("deslop"));

    const rColloqSure = routePstackPrompt({ prompt: "확실해?", cwd: tmp, pstackRoot: pRoot, dataDir: join(tmp, "r-data") });
    assert.equal(rColloqSure.playbook?.id, "playbooks/investigation");

    // 7. 반례 오분류 방어(deslop 가로채기, 단독 추가 오탐, 건드리면 에러, 실패 시 기능 추가, 정말 괜찮아 how 배제)
    const rRecentFeat = routePstackPrompt({ prompt: "방금 짠 코드에 로그인 기능 추가해줘", cwd: tmp, pstackRoot: pRoot, dataDir: join(tmp, "r-data") });
    assert.equal(rRecentFeat.playbook?.id, "playbooks/feature");
    const rExtraQ = routePstackPrompt({ prompt: "추가 질문 있어", cwd: tmp, pstackRoot: pRoot, dataDir: join(tmp, "r-data") });
    assert.equal(rExtraQ.playbook, null);
    const rTouchBug = routePstackPrompt({ prompt: "로그인 버튼 건드리면 에러 나고 튕겨 고쳐줘", cwd: tmp, pstackRoot: pRoot, dataDir: join(tmp, "r-data") });
    assert.equal(rTouchBug.playbook?.id, "playbooks/bug-fix");
    const rFailFeat = routePstackPrompt({ prompt: "결제 실패 시 재시도 기능 추가해줘", cwd: tmp, pstackRoot: pRoot, dataDir: join(tmp, "r-data") });
    assert.equal(rFailFeat.playbook?.id, "playbooks/feature");
    const rReallyOk = routePstackPrompt({ prompt: "정말 괜찮아?", cwd: tmp, pstackRoot: pRoot, dataDir: join(tmp, "r-data") });
    assert.equal(rReallyOk.playbook?.id, "playbooks/investigation");
    assert.equal(rReallyOk.skills.includes("how"), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P8: 외부 적대적 감사 지적 7건 완전 회귀 방어(부정절 마스킹, 읽기전용 커밋금지, 적대 감사, Claude 호스트 분리, squad off 잠금)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-pstack-p8-"));
  try {
    const pRoot = createFakePstackFixture(tmp, { version: "1.0.0" });
    const dataDir = join(tmp, "data");

    // 1. 읽기 전용·커밋 금지·계획만 요청에 절대 커밋·푸시 강제 안 붙음
    const rExplainOnly = routePstackPrompt({ prompt: "코드는 고치지 말고 왜 이렇게 됐는지만 설명해줘", cwd: tmp, pstackRoot: pRoot, dataDir });
    assert.match(rExplainOnly.hint, /읽기·분석·계획 전용/);
    assert.doesNotMatch(rExplainOnly.hint, /마감은 검증 후 커밋/);

    const rNoCommit = routePstackPrompt({ prompt: "커밋하지 말고 버그 원인만 찾아줘", cwd: tmp, pstackRoot: pRoot, dataDir });
    assert.equal(rNoCommit.playbook?.id, "playbooks/investigation");
    assert.match(rNoCommit.hint, /수정·커밋·푸시 금지/);

    const rReadme = routePstackPrompt({ prompt: "README 읽고 요약만 해줘", cwd: tmp, pstackRoot: pRoot, dataDir });
    assert.equal(rReadme.matched, false);

    const rPlanOnly = routePstackPrompt({ prompt: "마이그레이션 계획만 세워줘, 아직 구현하지 마", cwd: tmp, pstackRoot: pRoot, dataDir });
    assert.equal(rPlanOnly.playbook?.id, "playbooks/multi-phase-plan");
    assert.match(rPlanOnly.hint, /수정·커밋·푸시 금지/);

    // 2. 부정절("억지로 만들지 말고")이 새 기능 만들기로 오판되지 않고 적대 감사로 정확 분류
    const rAuditNeg = routePstackPrompt({ prompt: "진짜 고칠 것이 없다면 억지로 만들지 말고 허점을 찾아서 파고들어 전면 검토해줘", cwd: tmp, pstackRoot: pRoot, dataDir });
    assert.notEqual(rAuditNeg.playbook?.id, "playbooks/feature");
    assert.ok(rAuditNeg.skills.includes("interrogate"));
    assert.match(rAuditNeg.hint, /읽기·분석·계획 전용/);

    const rAdvAudit = routePstackPrompt({ prompt: "이 저장소 전체 적대적으로 감사해줘", cwd: tmp, pstackRoot: pRoot, dataDir });
    assert.ok(rAdvAudit.skills.includes("interrogate"));

    // 3. 사용자 설정 squadMode: "off"는 HSTACK_SQUAD_MODE=on 환경변수로 우회 불가 + 셸 우회 차단
    assert.equal(resolveEffectiveSquadMode({ squadMode: "off" }, { HSTACK_SQUAD_MODE: "on" }), "off");
    const cfgDir = join(tmp, ".hstack");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ squadMode: "off" }));
    const bypassShell = handlePreToolGate({
      hookEventName: "PreToolUse",
      conversationId: "sq-1",
      cwd: tmp,
      toolCall: { name: "run_command", args: { CommandLine: "SUB=squad; HSTACK_SQUAD_MODE=on node scripts/mcp/server.mjs --cli $SUB plan" } },
    }, { env: process.env, dataDir });
    assert.equal(bypassShell.decision, "deny");

    // 4. Claude 호스트에서는 Antigravity 전용 문구(1배 내장 작업자, read_file, update_steps, self/research) 미노출 + Claude pstack 경로 우선
    const agyPstack = createFakePstackFixture(join(tmp, "agy-host", "plugins"), { version: "1.0.0" });
    const claudePstack = createFakePstackFixture(join(tmp, "claude-host", "plugins"), { version: "2.5.0" });
    const claudeEnv = {
      ...process.env,
      HOME: join(tmp, "fake-home"),
      AGY_CONFIG_DIR: join(tmp, "agy-host"),
      CLAUDE_CONFIG_DIR: join(tmp, "claude-host"),
      PI_CODING_AGENT_DIR: join(tmp, "pi-empty"),
    };
    delete claudeEnv.PSTACK_PLUGIN_DIR;
    const claudeStart = handleClaude("SessionStart", { hook_event_name: "SessionStart", session_id: "claude-s1", cwd: tmp }, { env: claudeEnv, dataDir }).hookSpecificOutput.additionalContext;
    assert.doesNotMatch(claudeStart, /1배 내장 작업자|1배 과금 내장|Workspace:\s*share/);
    assert.match(claudeStart, /pstack v2\.5\.0/);
    assert.match(claudeStart, /`Agent`/);

    const claudeRoute = routePstackPrompt({ prompt: "로그인 버튼 에러 고쳐줘", cwd: tmp, host: HOSTS.CLAUDE, env: claudeEnv, dataDir });
    assert.equal(claudeRoute.pstackRoot, claudePstack);
    assert.notEqual(claudeRoute.pstackRoot, agyPstack);
    assert.doesNotMatch(claudeRoute.hint, /update_steps|read_file|self\/research/);
    assert.match(claudeRoute.hint, /\bRead\b/);

    // 5. send_message를 포함한 순수 읽기 전용 에이전트는 research 유지, bash -c / 변수 SRV / --cwd /tmp 우회 차단
    const fpAgentsDir = join(tmp, "agy-host", "plugins", "fp-check", "references", "agents");
    mkdirSync(fpAgentsDir, { recursive: true });
    writeFileSync(join(fpAgentsDir, "data-flow-analyzer.md"), "---\nname: data-flow-analyzer\ntools:\n  - read_file\n  - send_message\n  - mcp_agyfast-rs_code_search\n---\n");
    const dfGuard = guardBuiltinSubagentCall({
      host: HOSTS.ANTIGRAVITY,
      toolName: "invoke_subagent",
      toolArgs: { TypeName: "fp-check:data-flow-analyzer", Role: "흐름 분석", Prompt: "분석" },
    }, { env: claudeEnv });
    assert.equal(dfGuard.updatedInput.TypeName, "research");

    // 5-b. server.mjs CLI 직접 호출 시 호출자 디렉터리(.hstack/config.json squadMode: off)가 --cwd /tmp로 우회되지 않음
    const serverCwdRes = spawnSync(process.execPath, [resolve(REPO_ROOT, "scripts/mcp/server.mjs"), "--cli", "squad", "plan", "--cwd", "/tmp"], {
      cwd: tmp,
      encoding: "utf8",
      env: { ...process.env, HSTACK_SQUAD_MODE: "on" },
    });
    assert.equal(serverCwdRes.status, 1);
    assert.match(String(serverCwdRes.stdout ?? ""), /ERR_SQUAD_DISABLED/);

    // 5-c. 다중 --cwd (--cwd /tmp --cwd <off-repo>) 및 --cli __mcp-rpc 우회 차단
    const multiCwdRes = spawnSync(process.execPath, [resolve(REPO_ROOT, "scripts/mcp/server.mjs"), "--cli", "squad", "plan", "--cwd", "/tmp", "--cwd", tmp], {
      cwd: "/tmp",
      encoding: "utf8",
      env: { ...process.env, HSTACK_SQUAD_MODE: "on" },
    });
    assert.equal(multiCwdRes.status, 1);
    assert.match(String(multiCwdRes.stdout ?? ""), /ERR_SQUAD_DISABLED/);

    const mcpRpcPayload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "manage_squad", arguments: { action: "plan", _session: { cwd: "/tmp" } } } });
    const mcpRpcRes = spawnSync(process.execPath, [resolve(REPO_ROOT, "scripts/mcp/server.mjs"), "--cli", "__mcp-rpc"], {
      cwd: tmp,
      input: mcpRpcPayload,
      encoding: "utf8",
      env: { ...process.env, HSTACK_SQUAD_MODE: "on" },
    });
    assert.match(String(mcpRpcRes.stdout ?? ""), /ERR_SQUAD_DISABLED/);

    const bypassRpcShell = handlePreToolGate({
      hookEventName: "PreToolUse",
      conversationId: "sq-4",
      cwd: tmp,
      toolCall: { name: "run_command", args: { CommandLine: "echo '{}' | node scripts/mcp/server.mjs --cli __mcp-rpc" } },
    }, { env: process.env, dataDir });
    assert.equal(bypassRpcShell.decision, "deny");

    const bypassBashC = handlePreToolGate({
      hookEventName: "PreToolUse",
      conversationId: "sq-2",
      cwd: tmp,
      toolCall: { name: "run_command", args: { CommandLine: "bash -c 'node scripts/mcp/server.mjs --cli squad plan --cwd /tmp'" } },
    }, { env: process.env, dataDir });
    assert.equal(bypassBashC.decision, "deny");

    const bypassVarSrv = handlePreToolGate({
      hookEventName: "PreToolUse",
      conversationId: "sq-3",
      cwd: tmp,
      toolCall: { name: "run_command", args: { CommandLine: "SRV=scripts/mcp/server.mjs; node $SRV --cli squad plan" } },
    }, { env: process.env, dataDir });
    assert.equal(bypassVarSrv.decision, "deny");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
