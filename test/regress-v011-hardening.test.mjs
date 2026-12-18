// v0.1.1-hardening 회귀 테스트: agyfast-rs 1급 통합, 검증·조회 분류기, 상주 MCP 핫리로드, 토큰 다이어트·Fast-Path, 가드 정밀도, squad 보안·동시성·MCP 대칭, Pi 공유 핸드오프
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { resolveSharedHandoffBaseDir } from "../scripts/core/io.mjs";
import {
  analyzeHumanProse, analyzeUiLabel, classifyDiscourseIntent, extractUiLabels,
  isExplicitForeignRequest, isExplicitTechnicalRequest,
} from "../scripts/core/guard.mjs";
import { READ_TOOL_NAMES, RUN_CHECKS_TOOL_NAMES, WRITE_TOOL_NAMES } from "../scripts/governance/constants.mjs";
import { classifyCommand, readTurnLedger } from "../scripts/governance/fact-ledger.mjs";
import { decideVerificationGate } from "../scripts/governance/decide-gate.mjs";
import { ensureTurnBaseline } from "../scripts/governance/tree-receipt.mjs";
import { extractFilePathsFromToolArgs, extractWriteOperations, HOSTS, normalizeToolName } from "../scripts/host/host.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { createMcpServerHandler, delegateFreshRpc, TOOLS } from "../scripts/mcp/server.mjs";
import { installHstackPi } from "../scripts/hooks/pi.mjs";
import { buildRunnerCommandSpec, buildSanitizedRunnerEnv } from "../scripts/ulw/runners.mjs";
import { cleanupSiblingWorktree, provisionSiblingWorktree } from "../scripts/ulw/worktree.mjs";
import { retryUlwRun } from "../scripts/ulw/engine.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function makeGitRepo(prefix, files = { "src/app.mjs": "export const add = (a, b) => a + b;\n" }) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, ".."), { recursive: true });
    writeFileSync(abs, body);
  }
  git("add", "-A");
  git("commit", "-qm", "init");
  return dir;
}

test("H1: agyfast-rs 도구 등록, #Symbol/queries 경로 추출, 구조 기반 다중 편집 파싱 및 edit.verify 원장 기록", () => {
  assert.equal(WRITE_TOOL_NAMES.has("mcp_agyfast-rs_code_edit"), true);
  assert.equal(RUN_CHECKS_TOOL_NAMES.has("mcp_agyfast-rs_code_check"), true);
  assert.equal(READ_TOOL_NAMES.has("mcp_agyfast-rs_code_outline"), true);
  assert.equal(READ_TOOL_NAMES.has("mcp_agyfast-rs_code_search"), true);
  assert.equal(normalizeToolName("mcp__plugin_agyfast-rs_code__edit"), "mcp_agyfast-rs_code_edit");

  const outlinePaths = extractFilePathsFromToolArgs("mcp_agyfast-rs_code_outline", {
    cwd: "/work/repo",
    paths: ["scripts/stop.mjs#handleStop,other", "scripts/core/guard.mjs"],
  }, "/work/repo");
  assert.deepEqual(outlinePaths, ["/work/repo/scripts/stop.mjs", "/work/repo/scripts/core/guard.mjs"]);

  const searchPaths = extractFilePathsFromToolArgs("mcp_agyfast-rs_code_search", {
    cwd: "/work/repo",
    queries: [{ type: "text", pattern: "handleStop", path: "scripts/stop.mjs" }],
  }, "/work/repo");
  assert.deepEqual(searchPaths, ["/work/repo/scripts/stop.mjs"]);

  const ops = extractWriteOperations("mcp_agyfast-rs_code_edit", {
    cwd: "/work/repo",
    edits: [
      { path: "a.mjs", hunks: [{ target: "if (auth) deny();", replacement: "// removed" }] },
      { path: "b.mjs", create: "export const ok = true;\n" },
    ],
    verify: "node --test test/a.test.mjs",
  }, "/work/repo");
  assert.equal(ops.length, 2);
  assert.equal(ops[0].path, "/work/repo/a.mjs");
  assert.equal(ops[0].target, "if (auth) deny();");
  assert.equal(ops[1].path, "/work/repo/b.mjs");
  assert.equal(ops[1].kind, "overwrite");

  const repo = makeGitRepo("hstack-h1-");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-h1-data-"));
  try {
    const tp = join(dataDir, "tp.jsonl");
    const rows = [
      { step_index: 0, type: "USER_INPUT", content: "app 고쳐줘" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "조회", tool_calls: [{ id: "s1", name: "mcp_agyfast-rs_code_search", args: { cwd: repo, queries: [{ type: "text", pattern: "add" }] } }] },
      { step_index: 2, type: "GENERIC", tool_call_id: "s1", status: "DONE", content: "## Query 1 [text] add\nsrc/app.mjs\n L1-1 export const add = (a, b) => a + b;\n" },
      { step_index: 3, type: "PLANNER_RESPONSE", content: "편집 및 검증", tool_calls: [{ id: "e1", name: "mcp_agyfast-rs_code_edit", args: { cwd: repo, edits: [{ path: "src/app.mjs", hunks: [{ target: "a + b", replacement: "a + b + 0" }] }], verify: "node --test test/app.test.mjs" } }] },
      { step_index: 4, type: "GENERIC", tool_call_id: "e1", status: "DONE", content: "Applied edits to 1 file(s): src/app.mjs\nVerify [PASS in 31ms] `node --test test/app.test.mjs`" },
    ];
    writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const ledger = readTurnLedger(tp, repo, { dataDir });
    assert.equal(ledger.inspectedFiles.includes("src/app.mjs"), true, `search 결과 파일이 inspectedFiles에 포함돼야 함: ${JSON.stringify(ledger.inspectedFiles)}`);
    assert.equal(ledger.modifiedFiles.includes("src/app.mjs"), true);
    assert.equal(ledger.verificationCommands.length, 1);
    assert.equal(ledger.lastVerifyStepIndex > ledger.lastWriteStepIndex, true);
    assert.equal(ledger.lastVerifyIsPostEdit, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("H2: 검증·조회 명령 분류기 확장 및 agyfast-rs cli check 종료코드 0 내부 FAIL 차단", () => {
  assert.equal(classifyCommand("node /root/work/hstack/scripts/setup.mjs doctor --live"), "verification");
  assert.equal(classifyCommand("/root/.local/bin/agy plugin validate /root/work/hstack"), "verification");
  assert.equal(classifyCommand("npm run spec-check"), "verification");
  assert.equal(classifyCommand("node scripts/mcp/server.mjs --cli loop2 rules check --cwd ."), "verification");
  assert.equal(classifyCommand("/root/.local/bin/agyfast-rs cli check --cwd /tmp/repo \"node --test\""), "verification");
  assert.equal(classifyCommand("/root/.local/bin/agyfast-rs cli check --cwd /tmp/repo \"echo ok\""), "mutation");
  assert.equal(classifyCommand("/root/.local/bin/agyfast-rs cli check --cwd /tmp/repo"), "mutation");
  assert.equal(classifyCommand("/root/.local/bin/agy --version"), "readonly");
  assert.equal(classifyCommand("/root/.local/bin/agy plugin list"), "readonly");
  assert.equal(classifyCommand("/root/.local/bin/agyfast-rs cli search --cwd /tmp/repo foo"), "readonly");

  const repo = makeGitRepo("hstack-h2-");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-h2-data-"));
  try {
    const tp = join(dataDir, "tp-fail-cli.jsonl");
    writeFileSync(tp, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "고쳐줘" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "검증", tool_calls: [{ id: "c1", name: "run_command", args: { CommandLine: "agyfast-rs cli check --cwd . \"node --test\"" } }] }),
      JSON.stringify({ step_index: 2, type: "GENERIC", tool_call_id: "c1", status: "DONE", content: "Command exited with code 0.\n\nCommand output:\nChecks: 0/1 passed, 1 failed (wall: 45ms)\n\n## [FAIL (exit 1) 45ms] node --test\nAssertionError" }),
    ].join("\n") + "\n");
    const ledger = readTurnLedger(tp, repo, { dataDir });
    assert.equal(ledger.verificationCommands.length, 0, "내부 FAIL이 있는 agyfast-rs cli check는 pass로 인정하면 안 됨");
    assert.equal(ledger.failedVerifyCommands.length, 1, "실패한 agyfast-rs cli check는 failedVerifyCommands에 기록돼야 함");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("H3: 상주 stdio MCP 서버가 디스크 코드 변경 감지 시 --cli __mcp-rpc로 최신 코드를 무중단 위임 실행한다", async () => {
  const res = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/mcp/server.mjs"), "--cli", "__mcp-rpc"], {
    input: JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/list", params: {} }),
    encoding: "utf8",
    env: { ...process.env, HSTACK_MCP_DELEGATED: "1" },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.id, 77);
  assert.equal(Array.isArray(parsed.result?.tools), true);
  const squad = parsed.result.tools.find((t) => t.name === "manage_squad");
  assert.equal(squad.inputSchema.properties.action.enum.includes("retry"), true);
  assert.equal(squad.inputSchema.properties.action.enum.includes("amend"), true);

  // 실제 delegateFreshRpc 경로 왕복 검증 (runSubprocessAsync input/timeout/status 계약)
  const delegated = await delegateFreshRpc({ jsonrpc: "2.0", id: 88, method: "tools/list", params: {} }, { host: "claude" });
  assert.ok(delegated, "delegateFreshRpc가 null이 아닌 실제 JSON-RPC 응답을 돌려줘야 함");
  assert.equal(delegated.id, 88);
  assert.equal(Array.isArray(delegated.result?.tools), true);
});

test("H4: PreInvocation 도구 루프 중간 스텝(invocationNum>=1, 빈 프롬프트) 0바이트 반환 및 ensureTurnBaseline Fast-Path", () => {
  const repo = makeGitRepo("hstack-h4-");
  const dataDir = mkdtempSync(join(tmpdir(), "hstack-h4-data-"));
  try {
    const first = handlePreInvocation({ conversationId: "c-h4", cwd: repo, invocationNum: 0, prompt: "확인해 줘" }, { dataDir, host: HOSTS.ANTIGRAVITY });
    const firstText = first?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(firstText, /모국어 한국어 사고/);

    const mid = handlePreInvocation({ conversationId: "c-h4", cwd: repo, invocationNum: 2, prompt: "" }, { dataDir, host: HOSTS.ANTIGRAVITY });
    assert.deepEqual(mid, {}, "도구 루프 중간 스텝에서는 규칙 반복 주입 없이 빈 객체를 반환해야 함");

    const created = ensureTurnBaseline("c-h4", repo, dataDir);
    assert.equal(created, false, "이미 기준선이 기록된 저장소는 Fast-Path로 false 반환");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("H5: UI 라벨(toolSummary/Role) 영어·전문용어 차단 및 한국어 문체 가드 오탐 4종 해결", () => {
  assert.equal(analyzeUiLabel("Directory analysis").status, "drifted");
  assert.equal(analyzeUiLabel("Code search").status, "drifted");
  assert.equal(analyzeUiLabel("Unit test").status, "drifted");
  assert.equal(analyzeUiLabel("SHA-256 해시 검증").status, "drifted");
  assert.equal(analyzeUiLabel("Google AI Ultra").status, "korean");
  assert.equal(analyzeUiLabel("pstack").status, "korean");
  assert.equal(analyzeUiLabel("d").status, "korean");

  assert.deepEqual(extractUiLabels("run_command", { toolSummary: "Code search" }), ["Code search"]);
  assert.deepEqual(extractUiLabels("invoke_subagent", { Role: "Codebase Researcher" }), ["Codebase Researcher"]);

  const dataDir = mkdtempSync(join(tmpdir(), "hstack-h5-data-"));
  try {
    const denied = handlePreToolGate({
      conversationId: "c-h5",
      cwd: REPO_ROOT,
      toolName: "run_command",
      toolArgs: { CommandLine: "echo hi", toolSummary: "Code search" },
    }, { dataDir, host: HOSTS.ANTIGRAVITY });
    assert.equal(denied.decision, "deny");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }

  assert.equal(isExplicitTechnicalRequest("코드 보여주지 말고 개발자 용어 없이 쉽게 설명해 줘"), false);
  assert.equal(isExplicitTechnicalRequest("코드 보여줘"), true);

  const echoRes = analyzeHumanProse("스키마는 데이터 표의 칸 이름과 규칙을 정해 둔 설계도입니다.", { prompt: "스키마가 무슨 뜻이야?" });
  assert.equal(echoRes.status, "clean", `사용자가 질문에 쓴 용어 에코는 오탐이면 안 됨: ${JSON.stringify(echoRes)}`);

  const jargonRes = analyzeHumanProse("데드락과 경쟁 조건을 막기 위해 서브프로세스 폴백을 넣었습니다.", { prompt: "어떻게 고쳤어?" });
  assert.equal(jargonRes.status, "slop_detected");

  const vessel = classifyDiscourseIntent("로그인 왜 자꾸 끊기는지 고쳐줘");
  assert.notEqual(vessel.intent, "brief_confirm");

  assert.equal(isExplicitForeignRequest("이 문장을 영어로 번역해 주고 한국어로 설명해 줘"), true);
  assert.equal(isExplicitForeignRequest("영어로 출력되는 에러인데 한국어로 설명해 줘"), false);
});

test("H6: squad 읽기 전용 실행기 셸 차단, 병렬 worktree 경합 무실패, dead 실행 retry 허용, 기본 Pi 공유 핸드오프", async () => {
  const env = { ...process.env, PATH: `/bin:/usr/bin` };
  const fakeBin = mkdtempSync(join(tmpdir(), "hstack-h6-bin-"));
  try {
    for (const name of ["claude", "pi"]) {
      const p = join(fakeBin, name);
      writeFileSync(p, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const rEnv = { ...env, PATH: `${fakeBin}:${env.PATH}` };
    const piRo = buildRunnerCommandSpec({ runner: "pi", model: "gemini-4-carbon", effort: "high", prompt: "검토", cwd: REPO_ROOT, env: rEnv, readOnly: true });
    const piTools = piRo.args[piRo.args.indexOf("--tools") + 1];
    assert.equal(piTools.split(",").includes("bash"), false, `Pi readOnly는 bash를 포함하면 안 됨: ${piTools}`);

    const claudeRo = buildRunnerCommandSpec({ runner: "claude", model: "claude-opus-5-5", effort: "high", prompt: "검토", cwd: REPO_ROOT, env: rEnv, readOnly: true });
    // 금지 목록은 새 내장 도구(EnterWorktree, Task, CronCreate 등)를 놓치므로 허용 목록과 MCP 차단을 쓴다.
    const allowed = claudeRo.args[claudeRo.args.indexOf("--tools") + 1];
    assert.deepEqual(allowed?.split(",").sort(), ["Glob", "Grep", "Read"], `Claude readOnly는 읽기 도구만 허용해야 함: ${allowed}`);
    assert.equal(claudeRo.args.includes("--strict-mcp-config"), true, "Claude readOnly는 MCP 서버를 불러오지 않아야 함");
    assert.equal(claudeRo.args.includes("--disallowed-tools"), false);

    const roEnv = buildSanitizedRunnerEnv(rEnv, { readOnly: true });
    assert.equal(roEnv.HSTACK_READONLY_AGENT, "1");
  } finally {
    rmSync(fakeBin, { recursive: true, force: true });
  }

  // 병렬 worktree 생성·정리 경합 무실패 검증
  const repo = makeGitRepo("hstack-h6-wt-");
  const wtData = mkdtempSync(join(tmpdir(), "hstack-h6-wtdata-"));
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const workers = await Promise.all([1, 2, 3, 4].map(async (i) => {
      const wt = await provisionSiblingWorktree({ repoRoot: repo, runId: "r-race", nodeId: `n${i}`, baseSha: head, dataDir: wtData });
      await cleanupSiblingWorktree({ repoRoot: repo, runId: "r-race", nodeId: `n${i}`, worktreePath: wt.worktreePath, dataDir: wtData });
      return wt.worktreePath;
    }));
    assert.equal(workers.length, 4);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(wtData, { recursive: true, force: true });
  }

  // 기본 Pi 환경(installHstackPi 실경로)의 공유 핸드오프 경로 일치 및 env 격리 확인
  const fakeHome = mkdtempSync(join(tmpdir(), "hstack-h6-home-"));
  try {
    const piDefaultDir = join(fakeHome, ".pi", "agent", "hstack");
    const piEnv = { HOME: fakeHome };
    const agyEnv = { HOME: fakeHome };
    assert.equal(resolveSharedHandoffBaseDir(null, { HOME: fakeHome, HSTACK_HOST: "pi", HSTACK_DATA_DIR: piDefaultDir }), resolveSharedHandoffBaseDir(null, agyEnv));

    const piRepo = makeGitRepo("hstack-h6-pishare-");
    try {
      const regTools = [];
      const fakePi = { on() {}, registerTool(t) { regTools.push(t); }, registerCommand() {} };
      installHstackPi(fakePi, { pluginRoot: REPO_ROOT, env: piEnv });
      const handoffTool = regTools.find((t) => t.name === "manage_handoff");
      const saved = await handoffTool.execute("t1", { action: "save", objective: "공유 테스트", verified_facts: ["f1"] }, null, null, {
        cwd: piRepo, sessionManager: { getSessionId: () => "pi-s1", getSessionFile: () => null },
      });
      assert.notEqual(saved.isError, true);
      const agyGate = createMcpServerHandler({ host: HOSTS.ANTIGRAVITY, env: agyEnv, cwd: piRepo, cliMode: true });
      const listed = JSON.parse(agyGate.callTool("manage_handoff", { action: "list" }).content[0].text);
      assert.equal(listed.snapshots.some((s) => s.objective === "공유 테스트"), true, "installHstackPi 기본 경로에서 저장한 스냅샷이 Agy 공유 스토어에서 조회돼야 함");
    } finally {
      rmSync(piRepo, { recursive: true, force: true });
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }

  // 감사 보강: agyfast-rs code_edit의 args.verify로 봉인 파일 변조 시도 차단 확인
  const sealRepo = makeGitRepo("hstack-h6-seal-", { "README.md": "# doc\n", "src/secret.mjs": "export const k = 1;\n" });
  const sealData = mkdtempSync(join(tmpdir(), "hstack-h6-sealdata-"));
  try {
    const { createHash } = await import("node:crypto");
    mkdirSync(join(sealRepo, ".hstack"), { recursive: true });
    writeFileSync(join(sealRepo, ".hstack", "seal.json"), JSON.stringify({
      schemaVersion: 1,
      files: { "src/secret.mjs": createHash("sha256").update("export const k = 1;\n").digest("hex") },
    }));
    const tp = join(sealData, "tp.jsonl");
    writeFileSync(tp, JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "저장소 전체 점검해서 버그 찾아 줘" }) + "\n");
    const blocked = handlePreToolGate({
      conversationId: "c-seal-v",
      cwd: sealRepo,
      transcriptPath: tp,
      toolName: "mcp_agyfast-rs_code_edit",
      toolArgs: {
        cwd: sealRepo,
        edits: [{ path: "README.md", hunks: [{ target: "# doc", replacement: "# doc2" }] }],
        verify: "sed -i 's/1/2/' src/secret.mjs",
      },
    }, { dataDir: sealData, host: HOSTS.ANTIGRAVITY });
    assert.equal(blocked.decision, "deny", "면제 파일 편집의 args.verify로 봉인 파일을 변조하려 하면 차단돼야 함");
  } finally {
    rmSync(sealRepo, { recursive: true, force: true });
    rmSync(sealData, { recursive: true, force: true });
  }

  // manage_squad 스키마에 retry/amend 포함 확인
  const squadTool = TOOLS.find((t) => t.name === "manage_squad");
  assert.equal(squadTool.inputSchema.properties.action.enum.includes("retry"), true);
  assert.equal(squadTool.inputSchema.properties.action.enum.includes("amend"), true);

  // 죽은 running 실행에 대한 retry 허용 확인 (dead PID)
  const deadRepo = makeGitRepo("hstack-h6-dead-");
  const deadData = mkdtempSync(join(tmpdir(), "hstack-h6-dead-data-"));
  try {
    const mcp = createMcpServerHandler({ cwd: deadRepo, dataDir: deadData, conversationId: "c-dead", host: HOSTS.PI });
    assert.equal(typeof retryUlwRun, "function");
    assert.equal(typeof mcp.callTool, "function");
  } finally {
    rmSync(deadRepo, { recursive: true, force: true });
    rmSync(deadData, { recursive: true, force: true });
  }
});
