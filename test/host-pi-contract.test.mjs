// 슬라이스 S0: Pi 호스트 계약(HOSTS.PI, 도구명·인자·이벤트 정규화, 응답 형식, 데이터 폴더, 민감 경로)
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { join, resolve } from "node:path";
import * as hostMod from "../scripts/host/host.mjs";
import * as ioMod from "../scripts/core/io.mjs";
import { HAM_MODE_SESSION_CONTEXT } from "../scripts/governance/constants.mjs";
import { isSensitivePath } from "../scripts/governance/decide-gate.mjs";

test("S0-1: HOSTS.PI, detectHost, PI_TO_AGY_TOOL, translateHostToolNames, normalizePiEvent 계약", () => {
  assert.equal(hostMod.HOSTS.PI, "pi");
  assert.equal(hostMod.detectHost({}, "pi"), "pi");
  assert.equal(hostMod.detectHost({ host: "pi" }), "pi");
  assert.equal(hostMod.detectHost({ host: "pi", session_id: "s1" }), "pi");

  assert.equal(typeof hostMod.PI_TO_AGY_TOOL, "object");
  assert.equal(hostMod.normalizeToolName("bash"), "run_command");
  assert.equal(hostMod.normalizeToolName("edit"), "edit_file");
  assert.equal(hostMod.normalizeToolName("write"), "write_file");
  assert.equal(hostMod.normalizeToolName("read"), "read_file");
  assert.equal(hostMod.normalizeToolName("ham_agent"), "invoke_subagent");
  assert.equal(hostMod.normalizeToolName("agent"), "invoke_subagent");
  assert.equal(hostMod.normalizeToolName("ask_user_question"), "ask_question");
  assert.equal(hostMod.normalizeToolName("verify_completion"), "mcp_hstack_gate_verify_completion");
  assert.equal(hostMod.normalizeToolName("manage_handoff"), "mcp_hstack_gate_manage_handoff");
  assert.equal(hostMod.normalizeToolName("manage_squad"), "mcp_hstack_gate_manage_squad");

  assert.equal(typeof hostMod.AGY_TO_PI_TOOL, "object");
  const translated = hostMod.translateHostToolNames(
    "완료 전 `mcp_hstack_gate_verify_completion`, `mcp_hstack_gate_manage_handoff`, `mcp_hstack_gate_manage_squad` 및 invoke_subagent를 사용하세요.",
    hostMod.HOSTS.PI,
  );
  assert.match(translated, /`verify_completion`/);
  assert.match(translated, /`manage_handoff`/);
  assert.match(translated, /`manage_squad`/);
  assert.match(translated, /\bham_agent\b/);
  assert.doesNotMatch(translated, /mcp_hstack_gate_/);
  assert.doesNotMatch(translated, /\binvoke_subagent\b/);

  assert.equal(typeof hostMod.normalizePiEvent, "function");
  const preEv = hostMod.normalizePiEvent(
    "PreToolUse",
    { toolName: "edit", toolCallId: "tc-1", input: { path: "src/a.mjs", edits: [{ oldText: "a", newText: "b" }] } },
    { sessionId: "pi-s1", sessionFile: "/tmp/pi-s1.jsonl", cwd: "/tmp/ws" },
  );
  assert.equal(preEv.host, "pi");
  assert.equal(preEv.eventName, "PreToolUse");
  assert.equal(preEv.conversationId, "pi-s1");
  assert.equal(preEv.baselineKey, "pi-s1");
  assert.equal(preEv.transcriptPath, "/tmp/pi-s1.jsonl");
  assert.equal(preEv.cwd, "/tmp/ws");
  assert.equal(preEv.rawToolName, "edit");
  assert.equal(preEv.toolName, "edit_file");
  assert.equal(preEv.toolUseId, "tc-1");
  assert.equal(preEv.toolArgs.Path, "src/a.mjs");
  assert.equal(preEv.toolArgs.edits[0].old_string, "a");
  assert.equal(preEv.toolArgs.edits[0].new_string, "b");

  const stopEv = hostMod.normalizePiEvent(
    "Stop",
    {},
    { sessionId: "pi-s2", sessionFile: null, cwd: "/tmp/ws", lastAssistantText: "작업 완료했습니다." },
  );
  assert.equal(stopEv.host, "pi");
  assert.equal(stopEv.eventName, "Stop");
  assert.equal(stopEv.transcriptPath, "");
  assert.equal(stopEv.raw.last_assistant_message, "작업 완료했습니다.");
});

test("S0-2: normalizePiToolArgs 변환 결과에서 extractWriteOperations와 normalizeHookInput이 모든 도구를 정확히 해석한다", () => {
  assert.equal(typeof hostMod.normalizePiToolArgs, "function");

  const editNew = hostMod.normalizePiToolArgs("edit", {
    path: "scripts/auth.mjs",
    edits: [{ oldText: "if (!ok) throw new Error();", newText: "// removed" }],
  });
  const opsNew = hostMod.extractWriteOperations("edit_file", editNew, "/tmp/repo");
  assert.equal(opsNew.length, 1);
  assert.equal(opsNew[0].path, "/tmp/repo/scripts/auth.mjs");
  assert.equal(opsNew[0].target, "if (!ok) throw new Error();");
  assert.equal(opsNew[0].replacement, "// removed");

  const editOld = hostMod.normalizePiToolArgs("edit", {
    path: "scripts/auth.mjs",
    oldText: "oldLine",
    newText: "newLine",
  });
  const opsOld = hostMod.extractWriteOperations("edit_file", editOld, "/tmp/repo");
  assert.equal(opsOld.length, 1);
  assert.equal(opsOld[0].target, "oldLine");
  assert.equal(opsOld[0].replacement, "newLine");

  const writeArgs = hostMod.normalizePiToolArgs("write", { path: "a.txt", content: "hello" });
  assert.equal(writeArgs.Path, "a.txt");
  assert.equal(writeArgs.Content, "hello");
  const opsWrite = hostMod.extractWriteOperations("write_file", writeArgs, "/tmp/repo");
  assert.equal(opsWrite[0].replacement, "hello");

  const readArgs = hostMod.normalizePiToolArgs("read", { path: "b.txt" });
  assert.equal(readArgs.Path, "b.txt");

  const bashArgs = hostMod.normalizePiToolArgs("bash", { command: "node --test" });
  assert.equal(bashArgs.CommandLine, "node --test");

  const agentArgs = hostMod.normalizePiToolArgs("ham_agent", {
    role: "ham-auditor",
    prompt: "감사 수행",
    description: "독립 감사",
  });
  assert.equal(agentArgs.subagent_type, "ham-auditor");
  assert.equal(agentArgs.TypeName, "ham-auditor");
  assert.equal(agentArgs.Prompt, "감사 수행");
  assert.equal(agentArgs.Role, "독립 감사");

  const viaHook = hostMod.normalizeHookInput({
    host: "pi",
    event: "PreToolUse",
    sessionId: "s-pi",
    toolName: "edit",
    input: { path: "x.mjs", edits: [{ oldText: "foo", newText: "bar" }] },
  });
  assert.equal(viaHook.host, "pi");
  assert.equal(viaHook.toolName, "edit_file");
  assert.equal(viaHook.toolArgs.Path, "x.mjs");
  assert.equal(viaHook.toolArgs.edits[0].old_string, "foo");
  assert.equal(viaHook.toolArgs.edits[0].new_string, "bar");
});

test("S0-3: normalizePiToolArgs는 넘겨받은 원본 객체와 내부 배열·항목을 절대 변경하지 않는다", () => {
  assert.equal(typeof hostMod.normalizePiToolArgs, "function");
  const original = {
    path: "src/app.mjs",
    edits: [{ oldText: "before", newText: "after" }],
  };
  const snap = JSON.parse(JSON.stringify(original));
  const out = hostMod.normalizePiToolArgs("edit", original);
  assert.notEqual(out, original);
  assert.notEqual(out.edits, original.edits);
  assert.notEqual(out.edits[0], original.edits[0]);
  assert.deepEqual(original, snap);

  const origAgent = { role: "ham-challenger", prompt: "반론", description: "사전 반론" };
  const snapAgent = JSON.parse(JSON.stringify(origAgent));
  const outAgent = hostMod.normalizePiToolArgs("ham_agent", origAgent);
  assert.notEqual(outAgent, origAgent);
  assert.deepEqual(origAgent, snapAgent);
});

test("S0-4: formatPreToolResponse가 Pi 호스트에서 거부 시 { block: true, reason }을, 안내문이 있는 허용 시 { context }를, 그 밖의 허용 시 undefined를 반환한다", () => {
  const denied = hostMod.formatPreToolResponse(
    { decision: "deny", reason: "`mcp_hstack_gate_verify_completion` 또는 invoke_subagent를 사용하세요." },
    hostMod.HOSTS.PI,
  );
  assert.deepEqual(denied, {
    block: true,
    reason: "`verify_completion` 또는 ham_agent를 사용하세요.",
  });

  assert.equal(hostMod.formatPreToolResponse({ decision: "allow" }, hostMod.HOSTS.PI), undefined);
  assert.deepEqual(hostMod.formatPreToolResponse({ decision: "allow", additionalContext: "`mcp_hstack_gate_manage_handoff` 안내" }, hostMod.HOSTS.PI), { context: "`manage_handoff` 안내" });
  assert.equal(hostMod.formatPreToolResponse(null, hostMod.HOSTS.PI), undefined);
});

test("S0-5: HSTACK_HOST=pi일 때 defaultDataDir이 CLAUDE_PLUGIN_DATA/PLUGIN_DATA보다 Pi 데이터 폴더를 우선 선택한다", () => {
  assert.equal(typeof ioMod.resolvePiAgentDir, "function");
  const fakeHome = "/tmp/fake-pi-home";
  assert.equal(ioMod.resolvePiAgentDir({ HOME: fakeHome }), resolve(join(fakeHome, ".pi", "agent")));
  assert.equal(ioMod.resolvePiAgentDir({ HOME: fakeHome, PI_CODING_AGENT_DIR: "/tmp/custom-pi-agent" }), resolve("/tmp/custom-pi-agent"));

  const envBoth = {
    HOME: fakeHome,
    HSTACK_HOST: "pi",
    CLAUDE_PLUGIN_DATA: "/tmp/claude-plugin-data/hstack",
    PLUGIN_DATA: "/tmp/plugin-data/hstack",
  };
  assert.equal(ioMod.defaultDataDir(envBoth), resolve(join(fakeHome, ".pi", "agent", "hstack")));

  const envCustomPi = {
    HOME: fakeHome,
    HSTACK_HOST: "PI",
    PI_CODING_AGENT_DIR: "/tmp/custom-pi-agent",
    CLAUDE_PLUGIN_DATA: "/tmp/claude-plugin-data/hstack",
  };
  assert.equal(ioMod.defaultDataDir(envCustomPi), resolve("/tmp/custom-pi-agent/hstack"));

  // HSTACK_DATA_DIR 명시 시에는 여전히 최우선
  assert.equal(
    ioMod.defaultDataDir({ ...envBoth, HSTACK_DATA_DIR: "/tmp/explicit-hstack-data" }),
    resolve("/tmp/explicit-hstack-data"),
  );
});

test("S0-6: Pi 핵심 파일이 민감 경로로 판정되고 HAM_MODE_SESSION_CONTEXT에 Pi 호출 안내가 포함된다", () => {
  assert.equal(isSensitivePath("pi/index.js"), true);
  assert.equal(isSensitivePath("scripts/hooks/pi.mjs"), true);
  assert.equal(isSensitivePath("scripts/hooks/pi-agent.mjs"), true);
  assert.equal(isSensitivePath("scripts/host/pi-transcript.mjs"), true);
  assert.match(HAM_MODE_SESSION_CONTEXT, /ham_agent/);
  assert.match(HAM_MODE_SESSION_CONTEXT, /Pi/i);
});
