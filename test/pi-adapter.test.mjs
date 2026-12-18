// S5: Pi 패키지와 어댑터(I1~I12, S5-1 ~ S5-13) 검증
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPiAdapter, installHstackPi, isPiSubSession, PI_RESERVED_NAMES, resolvePiAgentDir, resolvePiDataDir } from "../scripts/hooks/pi.mjs";
import { buildHamAgentCommandSpec } from "../scripts/hooks/pi-agent.mjs";
import hstackPiEntry from "../pi/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function makeFakePi() {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const entries = [];
  const sentMessages = [];
  const statuses = new Map();
  const pi = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(msg, opts) {
      sentMessages.push({ msg, opts });
    },
    getThinkingLevel() {
      return "medium";
    },
    _handlers: handlers,
    _tools: tools,
    _commands: commands,
    _entries: entries,
    _sentMessages: sentMessages,
    _statuses: statuses,
  };
  return pi;
}

function makeFakeCtx(cwd, sessionId = "pi-sess-1", sessionFile = null, extra = {}) {
  const notifications = [];
  const statuses = new Map();
  return {
    cwd,
    hasUI: true,
    mode: "interactive",
    model: { provider: "anthropic", id: "claude-opus-5-5" },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getEntries: async () => extra.entries ?? [],
    },
    ui: {
      notify: (msg, level) => notifications.push({ msg, level }),
      setStatus: (key, val) => statuses.set(key, val),
    },
    _notifications: notifications,
    _statuses: statuses,
    ...extra,
  };
}

test("S5-1: 가짜 pi 객체로 pi/index.js를 실행하면 등록된 이벤트·도구·명령이 PI_RESERVED_NAMES와 정확히 같다", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-s5-1-"));
  const prevHost = process.env.HSTACK_HOST;
  const prevData = process.env.HSTACK_DATA_DIR;
  try {
    process.env.HSTACK_DATA_DIR = join(tmp, "data");
    const pi = makeFakePi();
    await hstackPiEntry(pi);
    assert.deepEqual([...pi._tools.keys()].sort(), [...PI_RESERVED_NAMES.tools].sort());
    assert.deepEqual([...pi._commands.keys()].sort(), [...PI_RESERVED_NAMES.commands].sort());
    assert.deepEqual([...pi._handlers.keys()].sort(), [...PI_RESERVED_NAMES.events].sort());
  } finally {
    if (prevHost === undefined) delete process.env.HSTACK_HOST; else process.env.HSTACK_HOST = prevHost;
    if (prevData === undefined) delete process.env.HSTACK_DATA_DIR; else process.env.HSTACK_DATA_DIR = prevData;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("S5-2: PI_RESERVED_NAMES의 이름이 4-1절 pstack 등록 이름과 하나도 겹치지 않는다 (I1)", () => {
  const pstackTools = new Set(["agent", "send_message", "list_agents", "stop_agent", "ask_user_question", "schedule_wakeup"]);
  const pstackCommands = new Set(["pstack-agents", "loop"]);
  const pstackSections = new Set(["pstack-session-start", "pstack-models", "pstack-parallel-calls", "pstack-pi-tools"]);
  const pstackStatusKeys = new Set(["pstack-agents"]);

  for (const t of PI_RESERVED_NAMES.tools) assert.equal(pstackTools.has(t), false, `tool conflict: ${t}`);
  for (const c of PI_RESERVED_NAMES.commands) assert.equal(pstackCommands.has(c), false, `command conflict: ${c}`);
  for (const s of PI_RESERVED_NAMES.sections) assert.equal(pstackSections.has(s), false, `section conflict: ${s}`);
  for (const k of PI_RESERVED_NAMES.statusKeys) assert.equal(pstackStatusKeys.has(k), false, `status conflict: ${k}`);
  for (const ct of PI_RESERVED_NAMES.customTypes) assert.ok(ct.startsWith("hstack-"), `I6 customType prefix: ${ct}`);
});

test("S5-3: before_agent_start 뒤 구역 맵에 hstack-session·hstack-agents가 생기고 pstack-* 구역은 보존되며 systemPrompt를 반환하지 않는다 (I2)", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-s5-3-"));
  try {
    const adapter = createPiAdapter({ pluginRoot: REPO_ROOT, dataDir: join(tmp, "data"), env: { ...process.env, HOME: tmp } });
    const ctx = makeFakeCtx(REPO_ROOT, "s5-3");
    await adapter.onSessionStart({}, ctx);
    const sections = { "pstack-session-start": "keep-mandate", "pstack-models": "keep-sheet" };
    const res = await adapter.onBeforeAgentStart({
      messageType: "user",
      prompt: "작업 정리해 줘",
      systemPrompt: "BASE",
      systemPromptOptions: { sections },
    }, ctx);
    assert.equal(res?.systemPrompt, undefined, "구역 맵이 있으면 systemPrompt를 반환하면 안 됨");
    assert.equal(sections["pstack-session-start"], "keep-mandate");
    assert.equal(sections["pstack-models"], "keep-sheet");
    assert.ok(typeof sections["hstack-session"] === "string" && sections["hstack-session"].length > 0);
    assert.ok(typeof sections["hstack-agents"] === "string" && sections["hstack-agents"].includes("ham_agent"));
    assert.equal(res?.message?.customType, "hstack-turn");

    // 변형 Pi(sections 맵 없음) 폴백도 확인
    const resFork = await adapter.onBeforeAgentStart({
      messageType: "user",
      prompt: "작업 정리해 줘",
      systemPrompt: "BASE_FORK",
      systemPromptOptions: {},
    }, ctx);
    assert.ok(typeof resFork?.systemPrompt === "string" && resFork.systemPrompt.startsWith("BASE_FORK"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("S5-4: tool_call 처리 전후로 event.input이 깊게 동일하다 (I3)", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-s5-4-"));
  try {
    const adapter = createPiAdapter({ pluginRoot: REPO_ROOT, dataDir: join(tmp, "data"), env: { ...process.env, HOME: tmp } });
    const ctx = makeFakeCtx(REPO_ROOT, "s5-4");
    await adapter.onSessionStart({}, ctx);
    const input = { path: "scripts/core/io.mjs", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] };
    const snap = structuredClone(input);
    await adapter.onToolCall({ toolCallId: "tc-1", toolName: "edit", input }, ctx);
    assert.deepEqual(input, snap);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("S5-5: tool_result 처리기가 항상 undefined를 돌려준다 (I4)", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-s5-5-"));
  try {
    const adapter = createPiAdapter({ pluginRoot: REPO_ROOT, dataDir: join(tmp, "data"), env: { ...process.env, HOME: tmp } });
    const ctx = makeFakeCtx(REPO_ROOT, "s5-5");
    await adapter.onSessionStart({}, ctx);
    const out = await adapter.onToolResult({ toolCallId: "tc-2", toolName: "edit", input: { path: "a.mjs" }, isError: false, content: [{ type: "text", text: "ok" }] }, ctx);
    assert.equal(out, undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("S5-6: agent_before_settle에서 게이트가 막으면 기존 entries 보존 후 hstack-gate 추가 및 continue:true, 4번째에는 붙잡지 않는다 (I5)", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-s5-6-"));
  try {
    let stopCalls = 0;
    const adapter = createPiAdapter({
      pluginRoot: REPO_ROOT,
      dataDir: join(tmp, "data"),
      env: { ...process.env, HOME: tmp },
      handlers: {
        handleStop: () => {
          stopCalls++;
          return { decision: "block", reason: `미검증 수정 ${stopCalls}회` };
        },
      },
    });
    const ctx = makeFakeCtx(REPO_ROOT, "s5-6");
    await adapter.onSessionStart({}, ctx);
    const existing = [{ customType: "other-ext", content: "keep" }];
    for (let i = 1; i <= 3; i++) {
      const res = await adapter.onAgentBeforeSettle({ entries: [...existing] }, ctx);
      assert.equal(res?.continue, true, `${i}회차는 continue:true`);
      assert.equal(res.entries.length, 2);
      assert.deepEqual(res.entries[0], existing[0]);
      assert.equal(res.entries[1].customType, "hstack-gate");
    }
    const fourth = await adapter.onAgentBeforeSettle({ entries: [...existing] }, ctx);
    assert.equal(fourth, undefined, "4번째에는 상한 도달로 붙잡지 않아야 함");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("S5-7: 가짜 pstack 처리기를 앞에 둔 경우와 뒤에 둔 경우의 결과가 같다 (I8)", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-s5-7-"));
  try {
    async function runOrder(pstackFirst) {
      const adapter = createPiAdapter({
        pluginRoot: REPO_ROOT,
        dataDir: join(tmp, pstackFirst ? "d-pf" : "d-hf"),
        env: { ...process.env, HOME: tmp },
        handlers: {
          handlePreToolGate: () => ({ block: true, reason: "민감 경로 차단" }),
          handlePreToolUse: () => undefined,
          handleStop: () => ({ decision: "block", reason: "게이트 차단" }),
        },
      });
      const ctx = makeFakeCtx(REPO_ROOT, `s5-7-${pstackFirst}`);
      await adapter.onSessionStart({}, ctx);
      const sections = {};
      const pstackBefore = (ev) => { ev.systemPromptOptions.sections["pstack-models"] = "models-v1"; };
      const pstackToolCall = () => undefined;
      const pstackSettle = async () => undefined;

      const beforeEv = { messageType: "user", prompt: "구현해 줘", systemPrompt: "S", systemPromptOptions: { sections } };
      const toolEv = { toolCallId: "t1", toolName: "edit", input: { path: "a.mjs", edits: [{ oldText: "a", newText: "b" }] } };
      const settleEv = { entries: [] };

      let toolRes, settleRes;
      if (pstackFirst) {
        pstackBefore(beforeEv);
        await adapter.onBeforeAgentStart(beforeEv, ctx);
        toolRes = pstackToolCall(toolEv) || await adapter.onToolCall(toolEv, ctx);
        await pstackSettle(settleEv);
        settleRes = await adapter.onAgentBeforeSettle(settleEv, ctx);
      } else {
        await adapter.onBeforeAgentStart(beforeEv, ctx);
        pstackBefore(beforeEv);
        toolRes = await adapter.onToolCall(toolEv, ctx) || pstackToolCall(toolEv);
        settleRes = await adapter.onAgentBeforeSettle(settleEv, ctx);
        await pstackSettle(settleEv);
      }
      return { sectionKeys: Object.keys(sections).sort(), blocked: Boolean(toolRes?.block), cont: Boolean(settleRes?.continue) };
    }
    const r1 = await runOrder(true);
    const r2 = await runOrder(false);
    assert.deepEqual(r1, r2);
    assert.equal(r1.blocked, true);
    assert.equal(r1.cont, true);
    assert.ok(r1.sectionKeys.includes("pstack-models") && r1.sectionKeys.includes("hstack-session"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("S5-8: PI_SUBAGENT_PARENT_SESSION이 있으면 ham-mode 구역이 없고 사전 차단은 동작한다 (I7)", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-s5-8-"));
  try {
    const subEnv = { ...process.env, HOME: tmp, PI_SUBAGENT_PARENT_SESSION: "parent-sess-9" };
    assert.equal(isPiSubSession(subEnv), true);
    const adapter = createPiAdapter({
      pluginRoot: REPO_ROOT,
      dataDir: join(tmp, "data"),
      env: subEnv,
      handlers: {
        handlePreToolGate: () => ({ block: true, reason: "민감 경로 차단" }),
        handleStop: () => ({ decision: "block", reason: "호출되면 안 됨" }),
      },
    });
    const ctx = makeFakeCtx(REPO_ROOT, "sub-1");
    await adapter.onSessionStart({}, ctx);
    const sections = {};
    await adapter.onBeforeAgentStart({ messageType: "user", prompt: "검토", systemPrompt: "S", systemPromptOptions: { sections } }, ctx);
    assert.equal(String(sections["hstack-session"] ?? "").includes("상시 ham-mode 총감독"), false);
    const blocked = await adapter.onToolCall({ toolCallId: "t1", toolName: "edit", input: { path: "scripts/pre-tool-gate.mjs", edits: [] } }, ctx);
    assert.equal(blocked?.block, true);
    const settled = await adapter.onAgentBeforeSettle({ entries: [] }, ctx);
    assert.equal(settled, undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("S5-9: ham_agent의 읽기 전용 역할이 만드는 실행 인자에 edit, write, bash가 없다 (I12)", () => {
  for (const role of ["ham-challenger", "ham-auditor"]) {
    const spec = buildHamAgentCommandSpec({
      role,
      prompt: "변경분 감사",
      pluginRoot: REPO_ROOT,
      model: { provider: "anthropic", id: "claude-opus-5-5" },
      thinkingLevel: "high",
      env: process.env,
    });
    const toolsIdx = spec.args.indexOf("--tools");
    assert.ok(toolsIdx >= 0, `${role}는 --tools 제한이 필수`);
    const toolList = spec.args[toolsIdx + 1].split(",");
    assert.equal(toolList.includes("edit"), false);
    assert.equal(toolList.includes("write"), false);
    assert.equal(toolList.includes("bash"), false);
    assert.equal(spec.env.HSTACK_READONLY_AGENT, "1");
    assert.equal(spec.env.HSTACK_ULW_WORKER, "1");
    assert.equal(spec.env.HSTACK_HAM_MODE, "off");
    assert.equal(spec.env.PSTACK_SESSION_HOOK, "off");
    assert.ok(spec.args.includes("--append-system-prompt"));
  }
});

test("S5-10: installHstackPi가 바꾸는 환경 변수가 HSTACK_HOST와 HSTACK_DATA_DIR뿐이다 (I9)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-s5-10-"));
  const env = { HOME: tmp, PATH: process.env.PATH, PSTACK_TEST: "stay", PI_TEST: "stay" };
  try {
    const pi = makeFakePi();
    installHstackPi(pi, { env, pluginRoot: REPO_ROOT });
    assert.equal(env.HSTACK_HOST, "pi");
    assert.equal(env.HSTACK_DATA_DIR, resolvePiDataDir(env));
    assert.equal(env.PSTACK_TEST, "stay");
    assert.equal(env.PI_TEST, "stay");
    assert.deepEqual(Object.keys(env).sort(), ["HOME", "HSTACK_DATA_DIR", "HSTACK_HOST", "PATH", "PI_TEST", "PSTACK_TEST"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("S5-11: process의 exit와 SIGINT 처리기 수가 설치 전후로 같다 (I10)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-s5-11-"));
  const beforeExit = process.listenerCount("exit");
  const beforeSigint = process.listenerCount("SIGINT");
  try {
    const pi = makeFakePi();
    installHstackPi(pi, { env: { HOME: tmp, HSTACK_DATA_DIR: join(tmp, "d") }, pluginRoot: REPO_ROOT });
    assert.equal(process.listenerCount("exit"), beforeExit);
    assert.equal(process.listenerCount("SIGINT"), beforeSigint);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("S5-12: package.json에 dependencies, peerDependencies, devDependencies가 없고 Pi 패키지 선언이 올바르다", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "hstack");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.license, "MIT");
  assert.equal("dependencies" in pkg, false);
  assert.equal("peerDependencies" in pkg, false);
  assert.equal("devDependencies" in pkg, false);
  assert.deepEqual(pkg.pi?.extensions, ["./pi/index.js"]);
  assert.deepEqual(pkg.pi?.skills, ["./skills"]);
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes("pi-package"));
  assert.equal(existsSync(join(REPO_ROOT, "pi/index.js")), true);
});

test("S5-13: 실제 Pi 1.10.0에서 -e <저장소> --mode rpc --no-session get_commands로 hstack 명령이 보인다", () => {
  const which = spawnSync("which", ["pi"], { encoding: "utf8" });
  if (which.status !== 0) return;
  const r = spawnSync("pi", ["-e", REPO_ROOT, "--mode", "rpc", "--no-session"], {
    input: JSON.stringify({ id: "s5-13", type: "get_commands" }) + "\n",
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, HSTACK_HOST: "pi" },
  });
  const lines = String(r.stdout ?? "").split(/\r?\n/).filter(Boolean);
  const resp = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((j) => j?.id === "s5-13");
  assert.ok(resp && resp.success === true, `RPC 실패: stdout=${r.stdout.slice(0, 400)} stderr=${r.stderr.slice(0, 400)}`);
  const names = (resp.data?.commands ?? []).map((c) => c.name);
  assert.ok(names.includes("hstack"), `hstack 명령 누락: ${names.join(",")}`);
});

test("S5-9 보강(감사 결함 1): 완료 알림 발송 후 세션을 재개해도 완료된 배경 실행 알림이 반복 발송되지 않는다", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-s5-audit1-"));
  const runDir = join(tmp, "run-done-1");
  const dataDir = join(tmp, "data");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  try {
    const pi1 = makeFakePi();
    const gate = {
      async callTool(name, params) {
        if (name === "manage_squad" && params?.action === "start_detached") {
          return {
            content: [{ type: "text", text: JSON.stringify({ ok: true, detached: true, runId: "run-done-1", runDir }) }],
            isError: false,
          };
        }
        return { content: [{ type: "text", text: "{}" }], isError: false };
      },
    };
    const adapter1 = createPiAdapter({ pi: pi1, gate, dataDir, pluginRoot: REPO_ROOT, env: { HOME: tmp } });
    const ctx1 = makeFakeCtx(tmp, "pi-resume-sess");
    const squadTool = adapter1.tools.find((t) => t.name === "manage_squad");
    await squadTool.execute("c1", { action: "start_detached", spec: {} }, null, null, ctx1);

    // 배경 실행 완료 기록 생성 후 타이머 1회 감지 대기
    writeFileSync(join(runDir, "done.json"), JSON.stringify({ status: "completed", verdict: "verified", summary: "완료됨" }));
    await new Promise((r) => setTimeout(r, 2300));
    await adapter1.onSessionShutdown();

    assert.equal(pi1._sentMessages.length, 1, "최초 완료 알림 1회가 발송되어야 한다");
    assert.equal(pi1._sentMessages[0].msg.details?.runId, "run-done-1", "완료 메시지에 runId가 포함되어야 한다");

    // 세션 재개 시뮬레이션: pi1이 남긴 entries + sendMessage(custom_message)를 그대로 복원
    const persistedEntries = [
      ...pi1._entries,
      ...pi1._sentMessages.map(({ msg }) => ({ type: "custom_message", ...msg })),
    ];
    const pi2 = makeFakePi();
    const adapter2 = createPiAdapter({ pi: pi2, gate, dataDir, pluginRoot: REPO_ROOT, env: { HOME: tmp } });
    const ctx2 = makeFakeCtx(tmp, "pi-resume-sess", null, { entries: persistedEntries });
    await adapter2.onSessionStart({}, ctx2);
    await new Promise((r) => setTimeout(r, 2300));
    await adapter2.onSessionShutdown();

    assert.equal(pi2._sentMessages.length, 0, "세션 재개 시 이미 알린 완료 실행의 알림이 다시 발송되면 안 된다");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("S5-14: 문맥이 15만을 넘은 Pi 세션에서 파일을 고치면 자동 기록을 저장하고, 그 사실을 다음 모델 호출 전에 알린다", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-s5-14-"));
  try {
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    const git = (...args) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo, encoding: "utf8" });
    writeFileSync(join(repo, "a.txt"), "hello\n");
    git("init", "-q"); git("add", "."); git("commit", "-qm", "init");
    const edit = { path: "a.txt", edits: [{ oldText: "hello", newText: "hi" }] };
    const sessionFile = join(tmp, "session.jsonl");
    const rows = [
      { type: "session", version: 3, id: "s5-14", timestamp: "2026-12-13T00:00:00.000Z", cwd: repo },
      { type: "message", id: "m1", parentId: null, message: { role: "user", content: [{ type: "text", text: "a.txt 인사말 바꿔" }] } },
      { type: "message", id: "m2", parentId: "m1", message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "edit", arguments: edit }], usage: { input: 200000, output: 10, cacheRead: 0, cacheWrite: 0 } } },
    ];
    writeFileSync(sessionFile, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const pi = makeFakePi();
    const adapter = createPiAdapter({ pi, pluginRoot: REPO_ROOT, dataDir: join(tmp, "data"), env: { ...process.env, HOME: tmp } });
    const ctx = makeFakeCtx(repo, "s5-14", sessionFile);
    await adapter.onSessionStart({}, ctx);
    const out = await adapter.onToolCall({ toolCallId: "tc-1", toolName: "edit", input: edit }, ctx);
    assert.equal(out, undefined, "자동 기록은 편집을 막지 않는다");
    assert.equal(pi._sentMessages.length, 1);
    const { msg, opts } = pi._sentMessages[0];
    assert.equal(msg.customType, "hstack-gate");
    assert.match(msg.content, /자동 스냅샷을 저장했습니다/);
    assert.equal(opts.deliverAs, "steer");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
