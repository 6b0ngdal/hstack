import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { computeWorkspaceKey, resolveGitRootFast } from "../scripts/core/io.mjs";
import { userGlobalSquadOff } from "./tiers.mjs";
import { HOSTS } from "../scripts/host/host.mjs";
import * as serverMod from "../scripts/mcp/server.mjs";
import { createMcpServerHandler } from "../scripts/mcp/server.mjs";
import {
  listUnnotifiedFinishedRuns,
  runPaths,
  subscribeNotice,
  writeDone,
  writeHeartbeat,
} from "../scripts/ulw/control.mjs";

const SERVER_PATH = resolve("scripts/mcp/server.mjs");

function makeTempDir(prefix = "hstack-s4-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeTempGitRepo() {
  const dir = makeTempDir("hstack-s4-repo-");
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
  spawnSync("git", ["add", "README.md"], { cwd: dir });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function makeRunDir(repoRoot, dataDir, runId) {
  const absRoot = resolveGitRootFast(repoRoot) || resolve(repoRoot);
  const wsKey = computeWorkspaceKey(absRoot);
  const dir = join(resolve(dataDir), "ulw", wsKey, "runs", runId);
  mkdirSync(dir, { recursive: true });
  return { dir, wsKey, absRoot };
}

test("S4-1: callTool에 직접 전달된 Pi callContext는 토큰 없이 verify_completion과 TOOLS export가 동작한다", () => {
  assert.ok(Array.isArray(serverMod.TOOLS), "TOOLS가 export되어야 한다");
  assert.ok(serverMod.TOOLS.some((t) => t.name === "verify_completion"));
  assert.ok(serverMod.TOOLS.some((t) => t.name === "manage_squad"));

  const repo = makeTempGitRepo();
  const dataDir = makeTempDir("hstack-s4-data-");
  try {
    // Claude 환경 변수가 있어도 callContext로 Pi를 넘기면 1회용 토큰을 요구하지 않고 동작해야 한다.
    const handler = createMcpServerHandler({
      cwd: repo,
      dataDir,
      env: { CLAUDE_PLUGIN_ROOT: "/fake/claude/plugin" },
    });
    const res = handler.callTool(
      "verify_completion",
      {
        modified_files: [],
        inspected_files: ["README.md"],
        verification_runs: [{ command: "none", outcome: "not_applicable", reason_if_na: "문서만 조회" }],
        unverified_scope: [],
        self_assessment: "Pi 직접 문맥 점검",
      },
      {
        host: HOSTS.PI,
        conversationId: "pi-sess-1",
        cwd: repo,
        transcriptPath: "",
        dataDir,
      },
    );
    assert.equal(res.isError, undefined, `Pi 직접 callContext는 토큰 거부 없이 실행되어야 한다: ${res?.content?.[0]?.text}`);
    assert.ok(!String(res?.content?.[0]?.text ?? "").includes("컨텍스트 거부"));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("S4-2: 표준 입출력 JSON-RPC 호출은 arguments 안에 callContext나 host를 넣어도 문맥으로 인정하지 않는다 (I11)", () => {
  const repo = makeTempGitRepo();
  const dataDir = makeTempDir("hstack-s4-data-");
  try {
    // 1) handleMessage 직접 호출 시 Claude 호스트에서 arguments에 callContext를 위조해도 거부되어야 한다.
    const handler = createMcpServerHandler({
      cwd: repo,
      dataDir,
      host: HOSTS.CLAUDE,
      env: { CLAUDE_PLUGIN_ROOT: "/fake/claude/plugin" },
    });
    const rpcRes = handler.handleMessage({
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: {
        name: "verify_completion",
        arguments: {
          modified_files: [],
          inspected_files: [],
          verification_runs: [],
          unverified_scope: [],
          self_assessment: "위조 시도",
          callContext: { host: HOSTS.PI, conversationId: "spoof", cwd: repo, dataDir },
          host: HOSTS.PI,
        },
      },
    });
    assert.equal(rpcRes?.result?.isError, true);
    assert.ok(String(rpcRes?.result?.content?.[0]?.text ?? "").includes("_hstack_context_token"));

    // 2) 실제 표준 입출력(stdio) 서버 프로세스에 JSON-RPC 요청을 보내도 동일하게 차단되어야 한다.
    const req = JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: {
        name: "verify_completion",
        arguments: {
          modified_files: [],
          inspected_files: [],
          verification_runs: [],
          unverified_scope: [],
          self_assessment: "stdio 위조 시도",
          callContext: { host: HOSTS.PI, conversationId: "spoof-stdio", cwd: repo, dataDir },
          host: HOSTS.PI,
        },
      },
    }) + "\n";
    const child = spawnSync(process.execPath, [SERVER_PATH], {
      input: req,
      encoding: "utf8",
      env: {
        ...process.env,
        HSTACK_HOST: HOSTS.CLAUDE,
        CLAUDE_PLUGIN_ROOT: "/fake/claude/plugin",
        HSTACK_DATA_DIR: dataDir,
      },
      timeout: 10_000,
    });
    assert.equal(child.status, 0, child.stderr);
    const parsed = JSON.parse(child.stdout.trim().split(/\r?\n/)[0]);
    assert.equal(parsed.id, 99);
    assert.equal(parsed.result?.isError, true);
    assert.ok(String(parsed.result?.content?.[0]?.text ?? "").includes("_hstack_context_token"));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("S4-3: HSTACK_HOST=pi 또는 defaults.host=pi가 명시되면 CLAUDE_PLUGIN_ROOT가 함께 있어도 Claude로 판정하지 않는다", () => {
  const repo = makeTempGitRepo();
  const dataDir = makeTempDir("hstack-s4-data-");
  const prevPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  const prevHost = process.env.HSTACK_HOST;
  try {
    process.env.CLAUDE_PLUGIN_ROOT = "/fake/claude/plugin";
    process.env.HSTACK_HOST = HOSTS.PI;
    const hProc = createMcpServerHandler({ cwd: repo, dataDir });
    const rProc = hProc.callTool("manage_squad", { action: "runners" });
    assert.notEqual(rProc.isError, true, rProc?.content?.[0]?.text);
    assert.ok(!String(rProc?.content?.[0]?.text ?? "").includes("_hstack_context_token"));

    const hEnv = createMcpServerHandler({
      cwd: repo,
      dataDir,
      env: { HSTACK_HOST: HOSTS.PI, CLAUDE_PLUGIN_ROOT: "/fake/claude/plugin" },
    });
    const rEnv = hEnv.callTool("manage_squad", { action: "runners" });
    assert.notEqual(rEnv.isError, true, rEnv?.content?.[0]?.text);
    assert.ok(!String(rEnv?.content?.[0]?.text ?? "").includes("_hstack_context_token"));

    const hDefault = createMcpServerHandler({
      cwd: repo,
      dataDir,
      host: HOSTS.PI,
      env: { CLAUDE_PLUGIN_ROOT: "/fake/claude/plugin" },
    });
    const rDefault = hDefault.callTool("manage_squad", { action: "runners" });
    assert.notEqual(rDefault.isError, true, rDefault?.content?.[0]?.text);

    // 반대로 explicitHost가 없고 CLAUDE_PLUGIN_ROOT만 있으면 Claude로 판정해 토큰을 요구해야 한다.
    const hClaudeOnly = createMcpServerHandler({
      cwd: repo,
      dataDir,
      env: { CLAUDE_PLUGIN_ROOT: "/fake/claude/plugin" },
    });
    const rClaudeOnly = hClaudeOnly.callTool("manage_squad", { action: "runners" });
    assert.equal(rClaudeOnly.isError, true);
    assert.ok(String(rClaudeOnly?.content?.[0]?.text ?? "").includes("_hstack_context_token"));
  } finally {
    if (prevPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
    else process.env.CLAUDE_PLUGIN_ROOT = prevPluginRoot;
    if (prevHost === undefined) delete process.env.HSTACK_HOST;
    else process.env.HSTACK_HOST = prevHost;
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("S4-4: manage_squad wait는 제한 시간 뒤 done: false와 진행 상황을 돌려주고, 완료 시 알림 처리한다", async () => {
  const repo = makeTempGitRepo();
  const dataDir = makeTempDir("hstack-s4-data-");
  try {
    const runId = "run-wait-1";
    const { dir: runDir, wsKey } = makeRunDir(repo, dataDir, runId);
    writeHeartbeat(runDir, { pid: process.pid, phase: "executing", merged: 1, total: 3, running: ["n2"] });
    writeFileSync(
      runPaths(runDir).events,
      `${JSON.stringify({ seq: 1, type: "NodeStarted", nodeId: "n2" })}\n`,
      "utf8",
    );

    const handler = createMcpServerHandler({ cwd: repo, dataDir, host: HOSTS.PI, env: { ...process.env } });
    const waitPromise = handler.callTool(
      "manage_squad",
      { action: "wait", run_id: runId, timeout_ms: 80, since_seq: 0 },
      { host: HOSTS.PI, conversationId: "conv-w1", cwd: repo, dataDir },
    );
    assert.equal(typeof waitPromise?.then, "function", "wait 액션은 Promise를 반환해야 한다");
    const res = await waitPromise;
    assert.notEqual(res.isError, true, res?.content?.[0]?.text);
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.ok, true);
    assert.equal(body.done, false);
    assert.equal(body.liveness, "alive");
    assert.deepEqual(body.progress, { merged: 1, total: 3, running: ["n2"] });
    assert.equal(body.events.length, 1);
    assert.equal(body.nextSeq, 1);

    // events 동작도 새 이벤트만 기다리지 않고 반환해야 한다.
    const evRes = handler.callTool(
      "manage_squad",
      { action: "events", run_id: runId, since_seq: 0, limit: 10 },
      { host: HOSTS.PI, conversationId: "conv-w1", cwd: repo, dataDir },
    );
    assert.equal(typeof evRes?.then, "undefined", "events는 동기 객체여야 한다");
    const evBody = JSON.parse(evRes.content[0].text);
    assert.equal(evBody.ok, true);
    assert.equal(evBody.events.length, 1);
    assert.equal(evBody.nextSeq, 1);

    // 완료된 실행을 wait하면 markNotified가 호출되어 미통지 목록에서 제거되어야 한다.
    subscribeNotice(dataDir, wsKey, "conv-w1", runId);
    writeDone(runDir, { status: "completed", verdict: "PASS", nodes: { merged: 3, total: 3 }, summary: "완료됨" });
    assert.equal(listUnnotifiedFinishedRuns(dataDir, wsKey, "conv-w1").length, 1);

    const doneRes = await handler.callTool(
      "manage_squad",
      { action: "wait", run_id: runId, timeout_ms: 50 },
      { host: HOSTS.PI, conversationId: "conv-w1", cwd: repo, dataDir },
    );
    const doneBody = JSON.parse(doneRes.content[0].text);
    assert.equal(doneBody.ok, true);
    assert.equal(doneBody.done, true);
    assert.equal(doneBody.status, "completed");
    assert.equal(listUnnotifiedFinishedRuns(dataDir, wsKey, "conv-w1").length, 0);

    // 표준 입출력 JSON-RPC 경로에서도 비동기 wait가 정상 응답되어야 한다.
    const rpcWait = JSON.stringify({
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: {
        name: "manage_squad",
        arguments: { action: "wait", run_id: runId, timeout_ms: 50 },
      },
    }) + "\n";
    const child = spawnSync(process.execPath, [SERVER_PATH], {
      input: rpcWait,
      encoding: "utf8",
      env: { ...process.env, HSTACK_HOST: HOSTS.PI, HSTACK_CWD: repo, HSTACK_DATA_DIR: dataDir },
      timeout: 10_000,
    });
    assert.equal(child.status, 0, child.stderr);
    const parsedRpc = JSON.parse(child.stdout.trim().split(/\r?\n/)[0]);
    assert.equal(parsedRpc.id, 77);
    // 하위 프로세스는 사용자 전역 설정을 따른다(전역 squadMode off이면 잠금으로 막힌다)
    if (userGlobalSquadOff()) {
      assert.equal(JSON.parse(parsedRpc.result.content[0].text).code, "ERR_SQUAD_DISABLED");
    } else {
      assert.notEqual(parsedRpc.result?.isError, true);
      assert.equal(JSON.parse(parsedRpc.result.content[0].text).done, true);
    }

    // defaults.control 주입과 timeout_ms 클램프(기본 25000, 최소 10, 최대 50000) 검증
    const seenTimeouts = [];
    const injected = createMcpServerHandler({
      cwd: repo,
      dataDir,
      host: HOSTS.PI,
      env: { ...process.env },
      control: {
        waitForRun: async (_dir, opts) => {
          seenTimeouts.push(opts.timeoutMs);
          return { done: false, liveness: "alive", progress: { merged: 0, total: 1, running: [] }, events: [], nextSeq: 0 };
        },
      },
    });
    await injected.callTool("manage_squad", { action: "wait", run_id: runId });
    await injected.callTool("manage_squad", { action: "wait", run_id: runId, timeout_ms: 1 });
    await injected.callTool("manage_squad", { action: "wait", run_id: runId, timeout_ms: 999_999 });
    assert.deepEqual(seenTimeouts, [25_000, 10, 50_000]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("S4-5: manage_squad cancel과 steer가 받은편지함에 형식에 맞는 파일을 만든다", () => {
  const repo = makeTempGitRepo();
  const dataDir = makeTempDir("hstack-s4-data-");
  try {
    const runId = "run-ctrl-1";
    const { dir: runDir } = makeRunDir(repo, dataDir, runId);
    const handler = createMcpServerHandler({ cwd: repo, dataDir, host: HOSTS.PI, env: { ...process.env } });
    const ctx = { host: HOSTS.PI, conversationId: "conv-ctrl", cwd: repo, dataDir };

    const cRes = handler.callTool("manage_squad", { action: "cancel", run_id: runId, reason: "사용자 중단" }, ctx);
    assert.notEqual(cRes.isError, true, cRes?.content?.[0]?.text);
    const cBody = JSON.parse(cRes.content[0].text);
    assert.equal(cBody.ok, true);
    assert.equal(cBody.accepted, true);
    assert.ok(typeof cBody.commandId === "string" && cBody.commandId.startsWith("c-"));

    const sRes = handler.callTool(
      "manage_squad",
      { action: "steer", run_id: runId, text: "테스트 먼저 보강해 줘", node_id: "n2", restart: true },
      ctx,
    );
    assert.notEqual(sRes.isError, true, sRes?.content?.[0]?.text);
    const sBody = JSON.parse(sRes.content[0].text);
    assert.equal(sBody.ok, true);
    assert.equal(sBody.accepted, true);
    assert.ok(typeof sBody.commandId === "string" && sBody.commandId.startsWith("c-"));

    const inboxDir = runPaths(runDir).inbox;
    const files = readdirSync(inboxDir).filter((f) => f.endsWith(".json")).sort();
    assert.equal(files.length, 2);
    const cancelRec = JSON.parse(readFileSync(join(inboxDir, files[0]), "utf8"));
    const steerRec = JSON.parse(readFileSync(join(inboxDir, files[1]), "utf8"));
    assert.equal(cancelRec.type, "cancel");
    assert.equal(cancelRec.payload.reason, "사용자 중단");
    assert.equal(cancelRec.by.host, HOSTS.PI);
    assert.equal(cancelRec.by.conversationId, "conv-ctrl");
    assert.equal(steerRec.type, "steer");
    assert.equal(steerRec.payload.text, "테스트 먼저 보강해 줘");
    assert.equal(steerRec.payload.nodeId, "n2");
    assert.equal(steerRec.payload.restart, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("S4-6: status가 엔진이 죽은 실행에 대해 state.json을 고치지 않고 liveness: dead와 retry 안내를 돌려준다", () => {
  const repo = makeTempGitRepo();
  const dataDir = makeTempDir("hstack-s4-data-");
  try {
    const runId = "run-dead-1";
    const { dir: runDir } = makeRunDir(repo, dataDir, runId);
    const stateBefore = { runId, status: "running", nodes: { n1: { id: "n1", status: "running" } } };
    writeFileSync(runPaths(runDir).state, JSON.stringify(stateBefore, null, 2), "utf8");
    // 존재하지 않는 PID로 heartbeat를 기록해 dead 상태를 재현한다.
    writeHeartbeat(runDir, { pid: 999999, startTicks: "12345", phase: "executing", ts: new Date().toISOString() });

    const handler = createMcpServerHandler({ cwd: repo, dataDir, host: HOSTS.PI, env: { ...process.env } });
    const res = handler.callTool("manage_squad", { action: "status", run_id: runId });
    assert.equal(typeof res?.then, "undefined", "status는 동기 객체여야 한다");
    assert.notEqual(res.isError, true, res?.content?.[0]?.text);
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.ok, true);
    assert.equal(body.liveness, "dead");
    assert.equal(body.livenessDetail?.state, "dead");
    assert.ok(String(body.hint ?? "").includes("retry"));
    assert.equal(body.state?.status, "running");

    // state.json 파일은 읽기 측에서 수정하지 않아야 한다.
    const stateAfter = JSON.parse(readFileSync(runPaths(runDir).state, "utf8"));
    assert.deepEqual(stateAfter, stateBefore);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("S4-7: 입력 스키마의 action 목록에 새 동작 4개와 관련 인자 속성이 있으며 CLI 4종도 동작한다", () => {
  const handler = createMcpServerHandler();
  const listRes = handler.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(typeof listRes?.then, "undefined", "tools/list는 동기 객체여야 한다");
  const squadTool = listRes.result.tools.find((t) => t.name === "manage_squad");
  const ulwTool = listRes.result.tools.find((t) => t.name === "manage_ulw");
  assert.ok(squadTool && ulwTool);

  for (const act of ["wait", "events", "cancel", "steer"]) {
    assert.ok(squadTool.inputSchema.properties.action.enum.includes(act), `manage_squad action에 ${act}가 있어야 한다`);
    assert.ok(ulwTool.inputSchema.properties.action.enum.includes(act), `manage_ulw action에 ${act}가 있어야 한다`);
  }
  for (const prop of ["timeout_ms", "since_seq", "limit", "reason", "text", "node_id", "restart"]) {
    assert.ok(squadTool.inputSchema.properties[prop], `속성 ${prop}이 스키마에 있어야 한다`);
  }

  // CLI --cli squad wait|events|cancel|steer 점검
  const repo = makeTempGitRepo();
  const dataDir = makeTempDir("hstack-s4-cli-");
  try {
    const runId = "run-cli-1";
    const { dir: runDir } = makeRunDir(repo, dataDir, runId);
    writeFileSync(
      runPaths(runDir).events,
      `${JSON.stringify({ seq: 1, type: "RunStarted" })}\n`,
      "utf8",
    );

    // 실제 하위 프로세스는 사용자 전역 설정을 따르며 환경변수로 덮어쓸 수 없다. 전역 squadMode off인 컴퓨터에서는 4종 모두 잠금으로 막힌다.
    const globalOff = userGlobalSquadOff();
    const cli = (args) => {
      const r = spawnSync(process.execPath, [SERVER_PATH, "--cli", "squad", ...args], { encoding: "utf8", timeout: 10_000 });
      if (globalOff) {
        assert.equal(r.status, 1, r.stderr || r.stdout);
        assert.equal(JSON.parse(r.stdout).code, "ERR_SQUAD_DISABLED");
        return null;
      }
      assert.equal(r.status, 0, r.stderr || r.stdout);
      return JSON.parse(r.stdout);
    };
    const cliCancel = cli(["cancel", "--cwd", repo, "--data-dir", dataDir, "--run-id", runId, "--reason", "cli-stop"]);
    if (cliCancel) assert.equal(cliCancel.accepted, true);
    const cliSteer = cli(["steer", "--cwd", repo, "--data-dir", dataDir, "--run-id", runId, "--text", "조정", "--node-id", "n1", "--restart"]);
    if (cliSteer) assert.equal(cliSteer.accepted, true);
    const cliEvents = cli(["events", "--cwd", repo, "--data-dir", dataDir, "--run-id", runId, "--since-seq", "0", "--limit", "5"]);
    if (cliEvents) assert.equal(cliEvents.events.length, 1);
    writeDone(runDir, { status: "completed", verdict: "PASS", nodes: { merged: 1, total: 1 }, summary: "cli done" });
    const cliWait = cli(["wait", "--cwd", repo, "--data-dir", dataDir, "--run-id", runId, "--until-done", "--timeout-ms", "500"]);
    if (cliWait) assert.equal(cliWait.done, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("S4-7: squadMode off(전역 ~/.hstack/config.json, 프로젝트 설정, 환경변수)에서 모든 squad 유도·도구·CLI 실행이 차단되고 runners 진단만 허용된다", async () => {
  const { buildSessionStartText } = await import("../scripts/session-start.mjs");
  const { handlePreInvocation } = await import("../scripts/prompt-router.mjs");
  const { handlePreToolGate } = await import("../scripts/pre-tool-gate.mjs");
  const repo = makeTempGitRepo();
  const dataDir = makeTempDir("hstack-s4-off-data-");
  const fakeHome = makeTempDir("hstack-s4-off-home-");
  try {
    mkdirSync(join(fakeHome, ".hstack"), { recursive: true });
    writeFileSync(join(fakeHome, ".hstack", "config.json"), JSON.stringify({ squadMode: "off" }), "utf8");
    const env = { HOME: fakeHome };

    const sessText = buildSessionStartText({ conversationId: "c1", cwd: repo }, { dataDir, env });
    assert.doesNotMatch(sessText, /skills\/squad\/SKILL\.md/);
    assert.match(sessText, /squad 비활성/);

    const promptRes = handlePreInvocation({ conversationId: "c1", cwd: repo, prompt: "/squad 이거 분업해서 처리해줘" }, { dataDir, env });
    const promptText = promptRes?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.doesNotMatch(promptText, /정예 합동 분업\(`\/squad`\) 요청이다/);
    assert.doesNotMatch(promptText, /skills\/squad\/SKILL\.md/);

    // PreToolGate 차단 (Antigravity / Claude / Pi + 셸 --cli squad)
    const agyDeny = handlePreToolGate({
      conversationId: "c1",
      cwd: repo,
      toolCall: { name: "mcp_hstack_gate_manage_squad", args: { action: "plan", spec: {} } },
    }, { dataDir, env });
    assert.equal(agyDeny.decision, "deny");

    const piDeny = handlePreToolGate({
      sessionId: "p1",
      cwd: repo,
      toolName: "manage_squad",
      toolArgs: { action: "start_detached", spec: {} },
    }, { host: HOSTS.PI, dataDir, env });
    assert.equal(piDeny.block, true);

    const shellDeny = handlePreToolGate({
      conversationId: "c1",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: `node ${SERVER_PATH} --cli squad run --cwd ${repo} --spec s.json` } },
    }, { dataDir, env });
    assert.equal(shellDeny.decision, "deny");

    const shellRunnersAllow = handlePreToolGate({
      conversationId: "c1",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: `node ${SERVER_PATH} --cli squad runners --cwd ${repo}` } },
    }, { dataDir, env });
    assert.notEqual(shellRunnersAllow.decision, "deny");

    // MCP 서버 직접 호출 차단 (단 runners 진단은 통과)
    const handler = createMcpServerHandler({ cwd: repo, dataDir, host: HOSTS.PI, env });
    const mcpPlan = handler.callTool("manage_squad", { action: "plan", spec: {} }, { host: HOSTS.PI, conversationId: "p1", cwd: repo, dataDir });
    assert.equal(mcpPlan.isError, true);
    assert.equal(JSON.parse(mcpPlan.content[0].text).code, "ERR_SQUAD_DISABLED");

    const mcpRunners = handler.callTool("manage_squad", { action: "runners" }, { host: HOSTS.PI, conversationId: "p1", cwd: repo, dataDir });
    assert.notEqual(mcpRunners.isError, true);

    // 엔진 직접 호출도 같은 잠금으로 막힌다 (테스트는 env 객체로 전역 설정을 주입한다)
    const { runCliUlw } = await import("../scripts/ulw/engine.mjs");
    const engineBlocked = await runCliUlw(["plan", "--cwd", repo], { silent: true, env });
    assert.equal(engineBlocked.payload.code, "ERR_SQUAD_DISABLED");

    // CLI 서브프로세스는 전역 설정을 환경변수로 바꿀 수 없으므로 끄는 방향의 HSTACK_SQUAD_MODE=off로 차단을 확인한다
    const cliEnv = { ...process.env, HSTACK_SQUAD_MODE: "off", HSTACK_DATA_DIR: dataDir };
    const cliBlocked = spawnSync(process.execPath, [SERVER_PATH, "--cli", "squad", "plan", "--cwd", repo], { encoding: "utf8", env: cliEnv, timeout: 10_000 });
    assert.equal(cliBlocked.status, 1);
    assert.equal(JSON.parse(cliBlocked.stdout).code, "ERR_SQUAD_DISABLED");

    const cliRunners = spawnSync(process.execPath, [SERVER_PATH, "--cli", "squad", "runners", "--no-quota-guard", "--cwd", repo], { encoding: "utf8", env: cliEnv, timeout: 10_000 });
    assert.equal(cliRunners.status, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

// squad를 꺼도 이미 띄운 실행을 조회·대기·중단할 수 있어야 한다. 새 실행·지시·재시도는 계속 막는다.
test("P1: squadMode off에서도 실행 조회(status·events·wait)·중단(cancel)·템플릿 목록은 허용되고 새 실행·지시는 차단된다", async () => {
  const { handlePreToolGate } = await import("../scripts/pre-tool-gate.mjs");
  const { runCliUlw } = await import("../scripts/ulw/engine.mjs");
  const repo = makeTempGitRepo();
  const dataDir = makeTempDir("hstack-p1-data-");
  const home = makeTempDir("hstack-p1-home-");
  try {
    mkdirSync(join(home, ".hstack"), { recursive: true });
    writeFileSync(join(home, ".hstack", "config.json"), JSON.stringify({ squadMode: "off" }), "utf8");
    const env = { HOME: home };
    const runId = "run-off-1";
    const { dir: runDir } = makeRunDir(repo, dataDir, runId);
    writeFileSync(runPaths(runDir).events, `${JSON.stringify({ seq: 1, type: "RunStarted" })}\n`, "utf8");
    const locked = (payload) => payload?.code === "ERR_SQUAD_DISABLED";

    // 훅: MCP 도구와 셸 CLI
    const hookTool = (action) => handlePreToolGate({ conversationId: "c1", cwd: repo, toolCall: { name: "mcp_hstack_gate_manage_squad", args: { action, run_id: runId } } }, { dataDir, env }).decision;
    for (const act of ["status", "events", "wait", "cancel", "library_list"]) assert.notEqual(hookTool(act), "deny", `도구 ${act}`);
    for (const act of ["steer", "start_detached", "retry"]) assert.equal(hookTool(act), "deny", `도구 ${act}`);
    const hookShell = (cmd) => handlePreToolGate({ conversationId: "c1", cwd: repo, toolCall: { name: "run_command", args: { CommandLine: cmd } } }, { dataDir, env }).decision;
    for (const tail of [`cancel --cwd ${repo} --run-id ${runId}`, `status --cwd ${repo} --run-id ${runId}`, `library list --cwd ${repo}`]) {
      assert.notEqual(hookShell(`node ${SERVER_PATH} --cli squad ${tail}`), "deny", tail);
    }
    assert.equal(hookShell(`node ${SERVER_PATH} --cli squad steer --cwd ${repo} --run-id ${runId} --text x`), "deny");
    assert.equal(hookShell(`node ${SERVER_PATH} --cli squad status --run-id ${runId} && node ${SERVER_PATH} --cli squad run --spec s.json`), "deny");

    // MCP 서버
    const handler = createMcpServerHandler({ cwd: repo, dataDir, host: HOSTS.PI, env });
    const call = async (args) => { const r = await handler.callTool("manage_squad", { run_id: runId, ...args }, { host: HOSTS.PI, conversationId: "p1", cwd: repo, dataDir }); return JSON.parse(r.content[0].text); };
    const ev = await call({ action: "events", since_seq: 0 });
    assert.equal(ev.events?.length, 1, JSON.stringify(ev));
    assert.equal(locked(await call({ action: "status" })), false);
    assert.equal(locked(await call({ action: "library_list" })), false);
    assert.equal((await call({ action: "cancel", reason: "끄기 전에 띄운 실행 정리" })).accepted, true);
    for (const act of ["steer", "start_detached", "retry", "library_save"]) assert.equal(locked(await call({ action: act, text: "x", spec: {} })), true, `MCP ${act}`);

    // 엔진 CLI 함수
    const eng = async (args) => (await runCliUlw([...args, "--cwd", repo, "--data-dir", dataDir], { silent: true, env })).payload;
    assert.equal((await eng(["cancel", "--run-id", runId])).accepted, true);
    assert.equal((await eng(["events", "--run-id", runId])).events?.length, 1);
    assert.equal(locked(await eng(["library", "list"])), false);
    assert.equal(locked(await eng(["steer", "--run-id", runId, "--text", "x"])), true);

    // 서버 CLI 하위 프로세스(끄는 방향의 환경변수로 off)
    writeDone(runDir, { status: "cancelled", verdict: "CANCELLED", nodes: { merged: 0, total: 1 }, summary: "stopped" });
    const cliEnv = { ...process.env, HSTACK_SQUAD_MODE: "off", HSTACK_DATA_DIR: dataDir };
    const cli = (args) => { const r = spawnSync(process.execPath, [SERVER_PATH, "--cli", "squad", ...args, "--cwd", repo, "--data-dir", dataDir], { encoding: "utf8", env: cliEnv, timeout: 10_000 }); return { status: r.status, payload: JSON.parse(r.stdout || "{}") }; };
    const cCancel = cli(["cancel", "--run-id", runId]);
    assert.equal(cCancel.status, 0, JSON.stringify(cCancel.payload));
    assert.equal(cli(["events", "--run-id", runId]).payload.events?.length, 1);
    assert.equal(cli(["wait", "--run-id", runId, "--until-done", "--timeout-ms", "500"]).payload.done, true);
    assert.equal(locked(cli(["status", "--run-id", runId]).payload), false);
    const cSteer = cli(["steer", "--run-id", runId, "--text", "x"]);
    assert.equal(cSteer.status, 1);
    assert.equal(locked(cSteer.payload), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
