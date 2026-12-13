// S8: 실행기 세션 이어받기·시스템 프롬프트 추가(runners.mjs) 및 단일 노드 접기·캐시 일치 지시서(router.mjs) 검증
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildRunnerCommandSpec, extractFinalText, runExternalWorker } from "../scripts/ulw/runners.mjs";
import {
  assignModelForNode,
  buildWorkerDirectivePrompt,
  collapseToSingleNode,
  decideExecutionTopology,
} from "../scripts/ulw/router.mjs";

function makeFakeBinEnv(scripts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hstack-s8-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const defaults = {
    codex: "cat >/dev/null\necho '{\"type\":\"thread.started\",\"thread_id\":\"codex-th-1\"}'\necho '{\"type\":\"item.completed\",\"item\":{\"text\":\"codex ok\"}}'\n",
    claude: "cat >/dev/null\necho '{\"type\":\"result\",\"result\":\"claude ok\"}'\n",
    pi: "echo '{\"type\":\"result\",\"result\":\"pi ok\"}'\n",
    agy: "cat >/dev/null\necho '{\"conversation_id\":\"agy-conv-1\",\"result\":\"agy ok\"}'\n",
  };
  for (const [name, body] of Object.entries({ ...defaults, ...scripts })) {
    const file = join(binDir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  }
  return { dir, binDir, env: { ...process.env, HOME: dir, PATH: `${binDir}:/usr/bin:/bin` } };
}

test("S8-1: buildRunnerCommandSpec이 4대 실행 통로의 session.mode(new/resume/none) 인자를 규격대로 생성한다", () => {
  const { dir, env } = makeFakeBinEnv();
  try {
    const sessionDir = join(dir, "sessions", "n1");
    const prompt = "작업 본문";

    // pi: new & resume
    const piNew = buildRunnerCommandSpec({
      runner: "pi", model: "gemini-4-neon", effort: "high", prompt, cwd: dir, env,
      session: { mode: "new", id: "pi-sess-1", dir: sessionDir },
    });
    assert.equal(piNew.args.includes("--no-session"), false);
    assert.equal(piNew.args[piNew.args.indexOf("--session-id") + 1], "pi-sess-1");
    assert.equal(piNew.args[piNew.args.indexOf("--session-dir") + 1], resolve(sessionDir));
    assert.equal(piNew.args.at(-1), prompt);

    const piResume = buildRunnerCommandSpec({
      runner: "pi", model: "gemini-4-neon", effort: "high", prompt, cwd: dir, env,
      session: { mode: "resume", id: "pi-sess-1", dir: sessionDir },
    });
    assert.equal(piResume.args.includes("--no-session"), false);
    assert.equal(piResume.args[piResume.args.indexOf("--session-id") + 1], "pi-sess-1");
    assert.equal(piResume.args[piResume.args.indexOf("--session-dir") + 1], resolve(sessionDir));
    assert.deepEqual(piResume.args, piNew.args);

    // claude: new & resume
    const claudeNew = buildRunnerCommandSpec({
      runner: "claude", model: "claude-opus-5-5", effort: "medium", prompt, cwd: dir, env,
      session: { mode: "new", id: "cl-sess-1" },
    });
    assert.equal(claudeNew.args.includes("--no-session-persistence"), false);
    assert.equal(claudeNew.args.includes("--resume"), false);
    assert.equal(claudeNew.args[claudeNew.args.indexOf("--session-id") + 1], "cl-sess-1");

    const claudeResume = buildRunnerCommandSpec({
      runner: "claude", model: "claude-opus-5-5", effort: "medium", prompt, cwd: dir, env,
      session: { mode: "resume", id: "cl-sess-1" },
    });
    assert.equal(claudeResume.args.includes("--no-session-persistence"), false);
    assert.equal(claudeResume.args.includes("--session-id"), false);
    assert.equal(claudeResume.args[claudeResume.args.indexOf("--resume") + 1], "cl-sess-1");

    // codex: new & resume (실물 확인 2번 반영: resume은 -s/-C/--color 없음, readOnly 시 -c sandbox_mode="read-only")
    const codexNew = buildRunnerCommandSpec({
      runner: "codex", model: "gpt-6.3-astra", effort: "max", prompt, cwd: dir, env,
      session: { mode: "new" },
    });
    assert.equal(codexNew.args.includes("--ephemeral"), false);
    assert.equal(codexNew.args[0], "exec");
    assert.ok(codexNew.args.includes("-s") && codexNew.args.includes("-C") && codexNew.args.includes("--color"));

    const codexResume = buildRunnerCommandSpec({
      runner: "codex", model: "gpt-6.3-astra", effort: "max", prompt, cwd: dir, env,
      session: { mode: "resume", id: "th-999" },
    });
    assert.deepEqual(codexResume.args, [
      "exec", "resume", "--skip-git-repo-check",
      "-m", "gpt-6.3-astra",
      "-c", 'model_reasoning_effort="max"',
      "--json", "th-999", "-",
    ]);
    assert.equal(codexResume.args.includes("-s"), false);
    assert.equal(codexResume.args.includes("-C"), false);
    assert.equal(codexResume.args.includes("--color"), false);

    const codexResumeRo = buildRunnerCommandSpec({
      runner: "codex", model: "gpt-6.3-astra", effort: "xhigh", prompt, cwd: dir, env, readOnly: true,
      session: { mode: "resume", id: "th-ro" },
    });
    assert.deepEqual(codexResumeRo.args, [
      "exec", "resume", "--skip-git-repo-check",
      "-c", 'sandbox_mode="read-only"',
      "-m", "gpt-6.3-astra",
      "-c", 'model_reasoning_effort="xhigh"',
      "--json", "th-ro", "-",
    ]);

    // agy: new & resume
    const agyNone = buildRunnerCommandSpec({
      runner: "agy", model: "gemini-4-carbon", effort: "high", prompt, cwd: dir, env,
      session: { mode: "none" },
    });
    const agyNew = buildRunnerCommandSpec({
      runner: "agy", model: "gemini-4-carbon", effort: "high", prompt, cwd: dir, env,
      session: { mode: "new" },
    });
    assert.deepEqual(agyNew.args, agyNone.args);
    assert.equal(agyNew.args.includes("--conversation"), false);

    const agyResume = buildRunnerCommandSpec({
      runner: "agy", model: "gemini-4-carbon", effort: "high", prompt, cwd: dir, env,
      session: { mode: "resume", id: "conv-777" },
    });
    assert.equal(agyResume.args[agyResume.args.indexOf("--conversation") + 1], "conv-777");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S8-2: session 미지정 및 session.mode === none일 때 v0.1.0과 인자가 한 글자도 다르지 않다", () => {
  const { dir, env } = makeFakeBinEnv();
  try {
    const prompt = "고정 프롬프트";
    const expected = {
      codex: [
        "exec", "--ephemeral", "--skip-git-repo-check",
        "-s", "workspace-write", "-C", resolve(dir),
        "-m", "gpt-6.3-astra", "-c", 'model_reasoning_effort="high"',
        "--color", "never", "--json", "-",
      ],
      claude: [
        "-p", "--no-session-persistence", "--output-format", "json",
        "--model", "claude-opus-5-5", "--effort", "medium",
        "--permission-prompts", "none", "--dangerously-skip-permissions",
      ],
      pi: [
        "-p", "--no-session", "--no-approve", "--mode", "json",
        "--model", "google-ai-ultra/gemini-4-neon", "--thinking", "low",
        "--", prompt,
      ],
      agy: [
        "-p", "--dangerously-skip-permissions", "--disable-slash-commands",
        "--output-format", "json", "--model", "gemini-4-carbon-high", "--effort", "high",
      ],
    };

    const cases = [
      { runner: "codex", model: "gpt-6.3-astra", effort: "high" },
      { runner: "claude", model: "claude-opus-5-5", effort: "medium" },
      { runner: "pi", model: "gemini-4-neon", effort: "low" },
      { runner: "agy", model: "gemini-4-carbon", effort: "high" },
    ];
    for (const c of cases) {
      const omit = buildRunnerCommandSpec({ ...c, prompt, cwd: dir, env });
      const none = buildRunnerCommandSpec({ ...c, prompt, cwd: dir, env, session: { mode: "none" } });
      assert.deepEqual(omit.args, expected[c.runner], `${c.runner} omit mismatch`);
      assert.deepEqual(none.args, expected[c.runner], `${c.runner} none mismatch`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S8-1 보강: runExternalWorker가 4대 통로 sessionRef를 추출하고 resume 실패 시 1회 new 폴백을 수행한다", async () => {
  const { dir, env } = makeFakeBinEnv();
  try {
    const sessDir = join(dir, "pi-sess");

    // 1. pi/claude/codex/agy 각각의 sessionRef 추출
    const piRes = await runExternalWorker({
      runner: "pi", model: "gemini-4-neon", effort: "high", prompt: "hi", cwd: dir, env,
      session: { mode: "new", id: "pi-id-1", dir: sessDir },
    });
    assert.equal(piRes.ok, true);
    assert.deepEqual(piRes.sessionRef, { runner: "pi", id: "pi-id-1", dir: resolve(sessDir) });

    const clRes = await runExternalWorker({
      runner: "claude", model: "claude-opus-5-5", effort: "medium", prompt: "hi", cwd: dir, env,
      session: { mode: "new", id: "cl-id-1" },
    });
    assert.equal(clRes.ok, true);
    assert.deepEqual(clRes.sessionRef, { runner: "claude", id: "cl-id-1", dir: null });

    const cxRes = await runExternalWorker({
      runner: "codex", model: "gpt-6.3-astra", effort: "max", prompt: "hi", cwd: dir, env,
      session: { mode: "new" },
    });
    assert.equal(cxRes.ok, true);
    assert.deepEqual(cxRes.sessionRef, { runner: "codex", id: "codex-th-1", dir: null });

    const agyRes = await runExternalWorker({
      runner: "agy", model: "gemini-4-carbon", effort: "high", prompt: "hi", cwd: dir, env,
      session: { mode: "new" },
    });
    assert.equal(agyRes.ok, true);
    assert.deepEqual(agyRes.sessionRef, { runner: "agy", id: "agy-conv-1", dir: null });

    // 2. customExecutor에 session, appendSystemPrompt 전달 및 sessionRef 생성 확인
    let seenExecArgs = null;
    const customRes = await runExternalWorker({
      runner: "pi", model: "gemini-4-neon", effort: "high", prompt: "hi", cwd: dir, env,
      session: { mode: "new", id: "custom-1", dir: sessDir },
      appendSystemPrompt: "추가 지침",
      customExecutor: async (a) => {
        seenExecArgs = a;
        return { ok: true, output: "custom ok" };
      },
    });
    assert.equal(seenExecArgs.appendSystemPrompt, "추가 지침");
    assert.equal(seenExecArgs.session.id, "custom-1");
    assert.deepEqual(customRes.sessionRef, { runner: "pi", id: "custom-1", dir: sessDir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 3. resume 실패 시 자동으로 mode: "new" 1회 폴백 재시도
  const fbLog = join(tmpdir(), `hstack-s8-fb-${Date.now()}.log`);
  const { dir: dir2, env: env2 } = makeFakeBinEnv({
    claude: [
      "cat >/dev/null",
      `printf '%s\\n' "$*" >> '${fbLog}'`,
      'case "$*" in',
      '  *"--resume"*) echo "session not found" >&2; exit 1 ;;',
      '  *) echo \'{"type":"result","result":"recovered"}\'; exit 0 ;;',
      "esac",
    ].join("\n"),
    codex: [
      "cat >/dev/null",
      'case "$*" in',
      '  *"resume"*) echo \'{"type":"item.completed","item":{"text":"no thread id"}}\'; exit 0 ;;',
      '  *) echo \'{"type":"thread.started","thread_id":"fresh-th-2"}\'; echo \'{"type":"item.completed","item":{"text":"codex recovered"}}\'; exit 0 ;;',
      "esac",
    ].join("\n"),
  });
  try {
    const fbClaude = await runExternalWorker({
      runner: "claude", model: "claude-opus-5-5", effort: "medium", prompt: "fix", cwd: dir2, env: env2,
      session: { mode: "resume", id: "stale-cl-id" },
    });
    assert.equal(fbClaude.ok, true);
    assert.equal(fbClaude.resumedFallback, true);
    assert.ok(typeof fbClaude.fallbackReason === "string" && fbClaude.fallbackReason.length > 0);
    assert.ok(fbClaude.sessionRef && fbClaude.sessionRef.id && fbClaude.sessionRef.id !== "stale-cl-id");
    const calls = readFileSync(fbLog, "utf8").trim().split("\n");
    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes("--resume stale-cl-id"));
    assert.ok(calls[1].includes("--session-id"));

    // 식별자 추출 실패(codex resume 응답에 thread_id 누락) 시에도 1회 new 폴백
    const fbCodex = await runExternalWorker({
      runner: "codex", model: "gpt-6.3-astra", effort: "max", prompt: "fix", cwd: dir2, env: env2,
      session: { mode: "resume", id: "missing-th" },
    });
    assert.equal(fbCodex.ok, true);
    assert.equal(fbCodex.resumedFallback, true);
    assert.equal(fbCodex.sessionRef?.id, "fresh-th-2");
  } finally {
    rmSync(dir2, { recursive: true, force: true });
    rmSync(fbLog, { force: true });
  }
});

test("S8-3: collapseToSingleNode가 노드 3개를 하나로 접고 쓰기 범위 합집합과 최고 난도를 유지한다", () => {
  const merged = collapseToSingleNode([
    { id: "step-1", role: "build", category: "quick", prompt: "첫째 작업", writeScope: ["src/a.mjs", "src/common.mjs"], readScope: ["src/**"], dependsOn: [] },
    { id: "step-2", role: "build", category: "ultrabrain", prompt: "둘째 작업", writeScope: ["src/b.mjs", "src/common.mjs"], readScope: ["test/**"], dependsOn: ["step-1"], verifyCmd: "node --test test/a.test.mjs" },
    { id: "step-3", role: "build", category: "unspecified-high", prompt: "셋째 작업", writeScope: ["src/c.mjs"], readScope: ["src/**"], dependsOn: ["step-2"], allowTestMutation: true },
  ], "전체 목표");

  assert.equal(merged.id, "step-1");
  assert.equal(merged.category, "ultrabrain");
  assert.deepEqual(merged.dependsOn, []);
  assert.deepEqual(merged.writeScope, ["src/a.mjs", "src/common.mjs", "src/b.mjs", "src/c.mjs"]);
  assert.deepEqual(merged.readScope, ["src/**", "test/**"]);
  assert.ok(merged.prompt.indexOf("첫째 작업") < merged.prompt.indexOf("둘째 작업"));
  assert.ok(merged.prompt.indexOf("둘째 작업") < merged.prompt.indexOf("셋째 작업"));
  assert.equal(merged.verifyCmd, "node --test test/a.test.mjs");
  assert.equal(merged.allowTestMutation, true);
});

test("S8-4: decideExecutionTopology가 direct_single의 3개 분기 모두에서 nodes.length === 1을 반환한다", () => {
  const threeNodes = [
    { id: "n1", prompt: "작업 1", writeScope: ["src/a.mjs"] },
    { id: "n2", prompt: "작업 2", writeScope: ["src/b.mjs"], dependsOn: ["n1"] },
    { id: "n3", prompt: "작업 3", writeScope: ["src/c.mjs"], dependsOn: ["n2"] },
  ];

  // 분기 1: 긴 산문/문서
  const docTopo = decideExecutionTopology({ goal: "문서 작성", nodes: threeNodes, isLongProseOrDoc: true });
  assert.equal(docTopo.ok, true);
  assert.equal(docTopo.mode, "direct_single");
  assert.equal(docTopo.nodes.length, 1);
  assert.deepEqual(docTopo.nodes[0].writeScope, ["src/a.mjs", "src/b.mjs", "src/c.mjs"]);

  // 분기 2: 강하게 얽힌 단일 고난도 문제
  const coupledTopo = decideExecutionTopology({ goal: "얽힌 문제", nodes: threeNodes, isTightlyCoupledSingleProblem: true });
  assert.equal(coupledTopo.ok, true);
  assert.equal(coupledTopo.mode, "direct_single");
  assert.equal(coupledTopo.nodes.length, 1);
  assert.deepEqual(coupledTopo.nodes[0].writeScope, ["src/a.mjs", "src/b.mjs", "src/c.mjs"]);

  // 분기 3: 1~2개 파일 단순 순차 작업
  const smallNodes = [
    { id: "s1", prompt: "준비", writeScope: ["src/x.mjs"] },
    { id: "s2", prompt: "마무리", writeScope: ["src/y.mjs"], dependsOn: ["s1"] },
  ];
  const smallTopo = decideExecutionTopology({ goal: "단순 수정", nodes: smallNodes });
  assert.equal(smallTopo.ok, true);
  assert.equal(smallTopo.mode, "direct_single");
  assert.equal(smallTopo.nodes.length, 1);
  assert.deepEqual(smallTopo.nodes[0].writeScope, ["src/x.mjs", "src/y.mjs"]);
});

test("S8-5: 노드가 0개이고 목표만 있는 명세에서 노드 1개가 만들어지고, 둘 다 비면 nodes_or_goal_required로 거부된다", () => {
  const goalOnly = decideExecutionTopology({ goal: "단독 목표 완수", nodes: [] });
  assert.equal(goalOnly.ok, true);
  assert.equal(goalOnly.mode, "direct_single");
  assert.equal(goalOnly.nodes.length, 1);
  assert.equal(goalOnly.nodes[0].id, "direct");
  assert.equal(goalOnly.nodes[0].prompt, "단독 목표 완수");
  assert.deepEqual(goalOnly.nodes[0].writeScope, []);
  assert.deepEqual(goalOnly.nodes[0].readScope, ["."]);

  const empty = decideExecutionTopology({ goal: "   ", nodes: [] });
  assert.equal(empty.ok, false);
  assert.equal(empty.mode, "rejected");
  assert.equal(empty.code, "nodes_or_goal_required");
});

test("S8-6: 같은 모델을 쓰는 두 노드의 지시서가 공통 가드레일 길이만큼 앞부분이 바이트 단위로 일치하고 steeringNotes가 끝에 붙는다", () => {
  const assignment = assignModelForNode({ category: "unspecified-high", role: "build" });
  const p1 = buildWorkerDirectivePrompt({
    node: { id: "node-a", role: "build", category: "unspecified-high", prompt: "A 모듈 구현", writeScope: ["src/a.mjs"] },
    assignment,
    runGoal: "목표 알파",
    worktreeDir: "/tmp/wt-a",
  });
  const p2 = buildWorkerDirectivePrompt({
    node: { id: "node-b", role: "build", category: "unspecified-high", prompt: "B 모듈 구현", writeScope: ["src/b.mjs"] },
    assignment,
    runGoal: "전혀 다른 목표 베타",
    worktreeDir: "/tmp/wt-b",
    steeringNotes: ["오류 메시지는 한국어로 통일하라"],
  });

  const guardMarker = `[MODEL GUARDRAIL] ${assignment.guardrail}`;
  const end1 = p1.indexOf(guardMarker) + guardMarker.length;
  const end2 = p2.indexOf(guardMarker) + guardMarker.length;
  assert.ok(end1 > guardMarker.length, "공통 가드레일이 지시서에 포함되어야 한다");
  assert.equal(end1, end2, "두 노드의 공통 가드레일 종료 위치가 같아야 한다");
  assert.equal(p1.slice(0, end1), p2.slice(0, end2), "공통 가드레일까지 앞부분이 바이트 단위로 일치해야 한다");
  assert.ok(p1.indexOf("[RUN GOAL]") > end1, "[RUN GOAL]은 공통 앞부분 뒤에 와야 한다");
  assert.ok(p2.includes("[사용자가 실행 중에 보낸 방향 조정]"));
  assert.ok(p2.includes("오류 메시지는 한국어로 통일하라"));
  assert.ok(p2.indexOf("[사용자가 실행 중에 보낸 방향 조정]") > p2.indexOf("STOP WHEN:"));
});

test("S8-7: Pi 실행 인자에 --append-system-prompt가 요청했을 때만 들어간다", () => {
  const { dir, env } = makeFakeBinEnv();
  try {
    const without = buildRunnerCommandSpec({
      runner: "pi", model: "gemini-4-neon", effort: "high", prompt: "본문", cwd: dir, env,
    });
    assert.equal(without.args.includes("--append-system-prompt"), false);

    const blank = buildRunnerCommandSpec({
      runner: "pi", model: "gemini-4-neon", effort: "high", prompt: "본문", cwd: dir, env,
      appendSystemPrompt: "   ",
    });
    assert.equal(blank.args.includes("--append-system-prompt"), false);

    const withSys = buildRunnerCommandSpec({
      runner: "pi", model: "gemini-4-neon", effort: "high", prompt: "본문", cwd: dir, env,
      appendSystemPrompt: "당신은 감사 요원입니다.",
    });
    const idx = withSys.args.indexOf("--append-system-prompt");
    assert.ok(idx >= 0);
    assert.equal(withSys.args[idx + 1], "당신은 감사 요원입니다.");
    assert.ok(idx < withSys.args.indexOf("--"), "--append-system-prompt는 -- 앞에 와야 한다");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S8-7 보강: extractFinalText가 Pi --mode json의 message_end/agent_end에서 마지막 assistant 텍스트를 추출한다", () => {
  const piJsonl = [
    JSON.stringify({ type: "session", version: 3, id: "s1" }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "검토 중" }, { type: "text", text: '```json\n{"verdict":"PASS","findings":[]}\n```' }] } }),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n");
  const out = extractFinalText(piJsonl);
  assert.ok(out.includes('"verdict":"PASS"'), out);
  assert.equal(out.includes("agent_settled"), false);

  const agentEndOnly = [
    JSON.stringify({ type: "agent_end", messages: [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "text", text: '{"verdict":"ISSUES","findings":[]}' }] }] }),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n");
  assert.equal(extractFinalText(agentEndOnly), '{"verdict":"ISSUES","findings":[]}');
});
