// 프롬프트 라우팅이 사용자 의도와 반대 지시를 주입하지 않는지 확인하는 회귀 시험 (감사 2026-12-18 H6·M4·M5·L2·L3·L4)
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURATED_PSTACK_CATALOG } from "../scripts/pstack/catalog.mjs";
import { decomposePromptAxes, routePstackPrompt } from "../scripts/pstack/router.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { ANCHOR_KO_THINKING } from "../scripts/governance/constants.mjs";
import { buildWorkerDirectivePrompt } from "../scripts/ulw/router.mjs";
import { HOSTS } from "../scripts/host/host.mjs";

const READ_ONLY_TEXT = "읽기·분석·계획 전용";
const MODIFY_PLAYBOOKS = new Set(["playbooks/bug-fix", "playbooks/feature", "playbooks/refactoring", "playbooks/visual-parity", "playbooks/opening-a-pr", "playbooks/perf-issue"]);
const SQUAD_DISPATCH = "정예 합동 분업(`/squad`) 요청이다";
const HAM_MODE_REQUEST = "상시 총괄 지휘(`/ham-mode`) 요청이다";
const HIGH_RISK = "고위험 설계·안전장치 변경 요청이다";

function writePstack(root, { omit = [], extraPlaybooks = [] } = {}) {
  mkdirSync(join(root, "skills", "poteto-mode", "playbooks"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "pstack", version: "1.0.0" }));
  writeFileSync(join(root, "skills", "poteto-mode", "SKILL.md"), "---\nname: poteto-mode\ndescription: poteto mode\n---\n");
  writeFileSync(join(root, "skills", "poteto-mode", "worker.md"), "# Worker\n");
  for (const [id, meta] of Object.entries(CURATED_PSTACK_CATALOG)) {
    if (id === "poteto-mode" || omit.includes(id)) continue;
    if (meta.kind === "playbook") {
      const stem = id.replace(/^playbooks\//, "");
      writeFileSync(join(root, "skills", "poteto-mode", "playbooks", `${stem}.md`), `### ${stem}\n\nPlaybook for ${stem}.\n`);
    } else {
      mkdirSync(join(root, "skills", id), { recursive: true });
      writeFileSync(join(root, "skills", id, "SKILL.md"), `---\nname: ${id}\ndescription: Skill ${id}\n---\n`);
    }
  }
  for (const pb of extraPlaybooks) {
    writeFileSync(join(root, "skills", "poteto-mode", "playbooks", `${pb.stem}.md`), `### ${pb.stem}\n\n${pb.summary}\n`);
  }
  return root;
}

function withSandbox(fn, pstackOpts = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-routing-intent-"));
  try {
    const pstackRoot = writePstack(join(tmp, "pstack"), pstackOpts);
    const globalConfig = join(tmp, "global.json");
    writeFileSync(globalConfig, "{}");
    const cwd = join(tmp, "repo");
    mkdirSync(cwd, { recursive: true });
    const env = {
      ...process.env,
      HOME: join(tmp, "home"),
      HSTACK_GLOBAL_CONFIG: globalConfig,
      PSTACK_PLUGIN_DIR: pstackRoot,
      AGY_CONFIG_DIR: join(tmp, "agy"),
      CLAUDE_CONFIG_DIR: join(tmp, "claude"),
      PI_CODING_AGENT_DIR: join(tmp, "pi"),
    };
    const dataDir = join(tmp, "data");
    const route = (prompt) => routePstackPrompt({ prompt, cwd, pstackRoot, dataDir, env, host: HOSTS.CLAUDE });
    const hook = (prompt) => {
      const out = handlePreInvocation({ hook_event_name: "UserPromptSubmit", session_id: "s-intent", cwd, prompt }, { host: HOSTS.CLAUDE, env, dataDir });
      return out?.hookSpecificOutput?.additionalContext ?? "";
    };
    return fn({ route, hook, tmp });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("H6-1: squad·ham-mode 명시 지시는 슬래시 형태와 'squad로 해줘'만 인정하고 부정절은 먼저 지운다", () => withSandbox(({ hook }) => {
  for (const p of [
    "squad로 하지 말고 너 혼자 로그인 버그 고쳐줘",
    "squad 실행 금지, 그냥 너가 고쳐줘",
    "what does squad do?",
    "/squad 쓰지 말고 로그인 버그 고쳐줘",
    "5대 모델 분업 얘기는 나중에 하고 로그인 버그 고쳐줘",
  ]) {
    assert.equal(hook(p).includes(SQUAD_DISPATCH), false, `squad 주입 금지: ${p}`);
  }
  for (const p of ["/squad 로그인 기능 구현해줘", "/hstack:squad 결제 모듈 리팩터링", "squad로 해줘", "결제 모듈 squad로 해 줘"]) {
    assert.equal(hook(p).includes(SQUAD_DISPATCH), true, `squad 명시: ${p}`);
  }
  for (const p of ["ham-mode가 뭐야?", "통합 작업 지휘 방식이 궁금해", "/ham-mode 쓰지 말고 그냥 답해줘"]) {
    assert.equal(hook(p).includes(HAM_MODE_REQUEST), false, `ham-mode 주입 금지: ${p}`);
  }
  assert.equal(hook("/ham-mode 켜고 진행해줘").includes(HAM_MODE_REQUEST), true);
}));

const READ_ONLY_PROMPTS = [
  "고치지는 말고 왜 로그인 버튼이 안 눌리는지만 봐줘",
  "수정하지 말고 이 에러 원인만 알려줘",
  "코드는 건드리지 말고 결제 버그가 왜 생기는지 설명해줘",
  "아직 고치지 마, 로그인 실패 원인부터 분석해줘",
  "손대지 말고 어디서 에러 나는지만 찾아줘",
  "읽기 전용으로 이 버그 원인 조사해줘",
  "바꾸지 말고 왜 깨졌는지 보고만 해줘",
  "코드 수정 없이 에러 원인만 설명해줘",
  "아무것도 바꾸지 말고 왜 안 되는지만 알려줘",
  "고치지 말고 버그 목록만 정리해줘",
  "고쳐야 할 부분만 알려줘",
  "Don't change any code, just tell me why the login button fails",
  "Do not modify anything; explain why the build is broken",
  "read-only: investigate why the tests crash",
];

const MODIFY_PROMPTS = [
  ["원인만 찾지 말고 버그 고쳐줘", "playbooks/bug-fix"],
  ["설명만 하지 말고 직접 로그인 버그 고쳐줘", "playbooks/bug-fix"],
  ["테스트 파일은 건드리지 말고 로그인 버그 고쳐줘", "playbooks/bug-fix"],
  ["squad로 하지 말고 너 혼자 로그인 버그 고쳐줘", "playbooks/bug-fix"],
  ["보고서만 쓰지 말고 에러도 고쳐줘", "playbooks/bug-fix"],
  ["계획만 세우지 말고 알림 설정 기능 바로 구현해줘", "playbooks/feature"],
  ["Don't just explain it, fix the login crash bug", "playbooks/bug-fix"],
];

test("H6-2: 부정절을 지운 뒤 남은 편집 동사로 수정·읽기 전용을 가른다(한국어·영어 읽기 전용 14건, 반대 사례 7건, NFD)", () => withSandbox(({ route }) => {
  for (const p of READ_ONLY_PROMPTS) {
    const r = route(p);
    assert.equal(r.axes?.readOnlyRequested, true, `읽기 전용이어야 함: ${p}`);
    assert.equal(MODIFY_PLAYBOOKS.has(r.playbook?.id), false, `수정 각본 금지: ${p} -> ${r.playbook?.id}`);
    if (r.matched) {
      assert.match(r.hint, new RegExp(READ_ONLY_TEXT), `읽기 전용 제약 누락: ${p}`);
      assert.doesNotMatch(r.hint, /실제 수정 완료 시/, `수정 마감 문구 금지: ${p}`);
    }
  }
  for (const [p, playbook] of MODIFY_PROMPTS) {
    const r = route(p);
    assert.equal(r.axes?.readOnlyRequested, false, `수정 요청이어야 함: ${p}`);
    assert.equal(r.playbook?.id, playbook, `각본: ${p}`);
    assert.doesNotMatch(r.hint, new RegExp(READ_ONLY_TEXT), `읽기 전용 제약 금지: ${p}`);
  }
  const narrow = route("테스트 파일은 건드리지 말고 로그인 버그 고쳐줘");
  assert.match(narrow.hint, /테스트 파일은 건드리지 말고/, "좁은 금지는 제약으로 전달");

  for (const p of ["수정하지 말고 이 에러 원인만 알려줘", "원인만 찾지 말고 버그 고쳐줘"]) {
    const nfc = decomposePromptAxes(p);
    const nfd = decomposePromptAxes(p.normalize("NFD"));
    assert.equal(nfd.readOnlyRequested, nfc.readOnlyRequested, `NFD 판정 불일치: ${p}`);
    assert.equal(nfd.goal, nfc.goal, `NFD 목표 불일치: ${p}`);
  }
}));

test("H6-3: '커밋은 하지 말고'는 커밋 금지로 판정하고 각본의 커밋 관문 문구를 숨긴다", () => withSandbox(({ route }) => {
  for (const p of ["커밋은 하지 말고 로그인 버그 고쳐줘", "로그인 버그 고치고 커밋은 하지 마", "푸시는 말고 로그인 에러 고쳐줘"]) {
    const r = route(p);
    assert.equal(r.axes?.noCommitRequested, true, `커밋 금지 판정: ${p}`);
    assert.equal(r.playbook?.id, "playbooks/bug-fix", `각본: ${p}`);
    assert.match(r.hint, /커밋·푸시 금지/, `커밋 금지 제약: ${p}`);
    assert.doesNotMatch(r.hint, /먼저 커밋|선행 커밋|커밋 정책 준수/, `커밋 관문 문구 숨김: ${p}`);
  }
  const normal = route("로그인 버그 고쳐줘");
  assert.match(normal.hint, /실패 테스트 먼저 커밋/, "대조군은 커밋 관문 유지");
}));

test("H6-4: 고위험 사전 검토는 부정절을 지운 문장으로 판단한다", () => withSandbox(({ hook }) => {
  assert.equal(hook("전면 재작성은 하지 말고 최소 수정으로 로그인 버그만 고쳐줘").includes(HIGH_RISK), false);
  assert.equal(hook("안전장치 제거는 절대 하지 말고 로그 문구만 고쳐줘").includes(HIGH_RISK), false);
  assert.equal(hook("인증 모듈 전면 재작성해줘").includes(HIGH_RISK), true);
  const axes = decomposePromptAxes("전면 재작성은 하지 말고 최소 수정으로 로그인 버그만 고쳐줘");
  assert.notEqual(axes.scale, "large", "부정절의 '전면'은 규모 판정에서 빠진다");
  assert.deepEqual(axes.constraints, ["전면 재작성은 하지 말고"]);
}));

test("H6-5: 프로토타입·arena·영향 확인 뒤 변경 요청에는 '코드 수정 금지' 읽기 전용 제약을 붙이지 않는다", () => withSandbox(({ route }) => {
  const proto = route("결제 화면 프로토타입 만들어줘");
  assert.equal(proto.playbook?.id, "playbooks/prototype");
  assert.doesNotMatch(proto.hint, new RegExp(READ_ONLY_TEXT));
  assert.match(proto.hint, /격리 시안 전용/);
  assert.match(proto.hint, /본 코드 수정·커밋·푸시 금지/);

  const arena = route("로그인 폼 구현을 arena로 경쟁 구현해서 제일 나은 걸로 붙여줘");
  assert.ok(arena.skills.includes("arena"), JSON.stringify(arena.skills));
  assert.doesNotMatch(arena.hint, new RegExp(READ_ONLY_TEXT));

  const blastThenChange = route("이 공통 함수 시그니처 바꾸면 어디 깨지는지 영향 범위 확인하고 시그니처 바꿔줘");
  assert.ok(blastThenChange.skills.includes("blast-radius"), JSON.stringify(blastThenChange.skills));
  assert.doesNotMatch(blastThenChange.hint, new RegExp(READ_ONLY_TEXT));

  const blastOnly = route("이 공통 함수 시그니처 바꾸면 어디 깨져? 영향 범위 확인해줘");
  assert.match(blastOnly.hint, new RegExp(READ_ONLY_TEXT), "변경 요청 없는 영향 확인은 읽기 전용 유지");
}));

test("H6-6: 백그라운드 작업 보고(task-notification)는 라우팅하지 않고 정적 한국어 기준만 남긴다", () => withSandbox(({ hook }) => {
  const body = [
    "<task-notification>",
    "<task-id>a1</task-id>",
    "<status>completed</status>",
    "<result>/ham-mode 요청 처리, squad로 해줘, autopilot-full worktree-cleanup 로그인 버그 고쳐줘 [hstack:doctor-probe]</result>",
    "</task-notification>",
  ].join("\n");
  assert.equal(hook(body), ANCHOR_KO_THINKING);
  assert.equal(hook(`  \n${body}`), ANCHOR_KO_THINKING);
}));

test("H6-7: 점검 표시 문구는 프롬프트 전체가 정확히 일치할 때만 응답한다", () => withSandbox(({ hook }) => {
  assert.equal(hook("[hstack:doctor-probe]"), "[hstack:doctor-ok]");
  assert.equal(hook("  [hstack:doctor-probe]\n"), "[hstack:doctor-ok]");
  const quoted = hook("이 로그 요약해줘: [hstack:doctor-probe] 문자열이 찍혀 있어");
  assert.notEqual(quoted, "[hstack:doctor-ok]");
  assert.ok(quoted.includes(ANCHOR_KO_THINKING));
}));

test("M4: 붙여넣은 글이나 접두어 없는 스킬 이름은 명시 요청으로 보지 않는다", () => withSandbox(({ route }) => {
  const noTdd = route("/tdd 없이 그냥 로그인 버그 고쳐줘");
  assert.equal(noTdd.skills.includes("tdd"), false, JSON.stringify(noTdd.skills));
  assert.equal(noTdd.playbook?.id, "playbooks/bug-fix");

  const notes = route("이번 릴리스 노트 초안 써줘: fix-ci 스킬 개선, blast-radius 정확도 향상, babysit 안정화, worktree-cleanup 문서 보강");
  assert.notEqual(notes.playbook?.id, "playbooks/babysit");
  assert.notEqual(notes.playbook?.id, "playbooks/worktree-cleanup");
  assert.notEqual(notes.axes?.delivery, "explicit_pr");
  assert.equal(notes.skills.includes("blast-radius"), false, JSON.stringify(notes.skills));

  const backtick = route("`autopilot-full` 각본이 뭔지 알려줘");
  assert.notEqual(backtick.playbook?.id, "playbooks/autopilot-full");

  assert.ok(route("/tdd로 로그인 버그 고쳐줘").skills.includes("tdd"));
  assert.ok(route("pstack:blast-radius 돌려줘").skills.includes("blast-radius"));
}));

test("L2: 맞는 각본 파일이 사라져도 원칙과 누락 사실을 알리고, 명시 등급 각본도 목표가 맞으면 제안한다", () => {
  withSandbox(({ route }) => {
    const r = route("로그인 버튼 누르면 에러 나고 안 돼 고쳐줘");
    assert.equal(r.matched, true);
    assert.ok(r.principles.includes("principle-fix-root-causes"), JSON.stringify(r.principles));
    assert.match(r.hint, /playbooks\/bug-fix/);
    assert.match(r.hint, /playbooks\/bugfix/);
  }, { omit: ["playbooks/bug-fix"], extraPlaybooks: [{ stem: "bugfix", summary: "Renamed bug fix playbook." }] });
  withSandbox(({ route }) => {
    for (const [p, playbook] of [["안전하게 일시정지해줘", "playbooks/pause-safely"], ["워크트리 청소해줘", "playbooks/worktree-cleanup"]]) {
      const r = route(p);
      assert.equal(r.playbook?.id, playbook, p);
      assert.doesNotMatch(r.hint, new RegExp(READ_ONLY_TEXT), `각본의 저장·정리 단계와 반대되는 읽기 전용 제약 금지: ${p}`);
    }
    assert.equal(route("이 버튼 색깔 좀 바꿔줘").playbook?.id === "playbooks/worktree-cleanup", false);
  });
});

test("L3: 성능 대상 없는 '빠르게 만들어줘'는 성능 각본으로 보내지 않는다", () => withSandbox(({ route }) => {
  for (const p of ["빠르게 만들어줘", "로그인 페이지 빠르게 만들어줘", "결제 화면 시안 빠르게 만들어줘", "perfect한 로그인 폼 만들어줘"]) {
    const r = route(p);
    assert.notEqual(r.playbook?.id, "playbooks/perf-issue", p);
    assert.notEqual(r.axes?.goal, "performance", p);
  }
  for (const p of ["앱 로딩 더 빠르게 만들어줘", "검색 응답 속도 빠르게 해줘"]) {
    assert.equal(route(p).playbook?.id, "playbooks/perf-issue", p);
  }
}));

test("L4: 영어 등 외국어 응답을 명시한 요청에는 쉬운 한국어 답변 기준을 주입하지 않는다", () => withSandbox(({ hook }) => {
  for (const p of ["Please reply in English: why is the login button broken?", "영어로 답변해줘. 로그인 버그 원인이 뭐야?"]) {
    assert.equal(hook(p).includes(ANCHOR_KO_THINKING), false, p);
  }
  assert.equal(hook("로그인 버그 원인이 뭐야?").includes(ANCHOR_KO_THINKING), true);
}));

test("M5: pstack이 Claude Code에만 설치돼도 squad 작업 지시문 첫 줄에 worker.md 열람 지시가 들어간다", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-routing-intent-m5-"));
  try {
    const claudeDir = join(tmp, "claude");
    const installPath = join(claudeDir, "plugins", "cache", "pstack-claude", "pstack", "1.0.0");
    writePstack(installPath);
    writeFileSync(join(claudeDir, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "pstack@pstack-claude": [{ scope: "user", installPath }] } }));
    const env = { PATH: process.env.PATH, HOME: join(tmp, "home"), CLAUDE_CONFIG_DIR: claudeDir };
    const brief = buildWorkerDirectivePrompt({ node: { id: "n1", prompt: "fix", writeScope: ["src/a.mjs"] }, assignment: { model: "claude-opus-5-5" }, env });
    assert.equal(brief.split("\n")[0], `Read ${join(installPath, "skills", "poteto-mode", "worker.md")} before anything else.`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
