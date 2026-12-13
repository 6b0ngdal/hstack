// 슬라이스 S2 테스트: Pi 세션 트랜스크립트 디코더 및 fact-ledger 통합
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isPiSessionHeader, parsePiSessionTranscript, selectActiveBranch } from "../scripts/host/pi-transcript.mjs";
import { classifySubagentRole, readTurnLedger } from "../scripts/governance/fact-ledger.mjs";

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures");

test("S2-1: 기본 Pi 견본 세션이 표준 이벤트로 풀리고 도구 이름과 인자가 정규화된다", () => {
  const fixture = join(FIXTURES, "pi-session-basic.jsonl");
  assert.equal(isPiSessionHeader('{"type":"session","version":3,"id":"s1"}'), true);
  assert.equal(isPiSessionHeader('{"type":"session","version":"3"}'), false);
  assert.equal(isPiSessionHeader('{"type":"USER_INPUT","content":"hi"}'), false);
  assert.equal(isPiSessionHeader("not-json"), false);

  const events = parsePiSessionTranscript(fixture);
  assert.ok(Array.isArray(events), "표준 이벤트 배열을 반환해야 한다");
  assert.equal(events.length, 5);
  assert.deepEqual(events.map((e) => e.type), [
    "USER_INPUT",
    "PLANNER_RESPONSE",
    "TOOL_RESULT",
    "TOOL_RESULT",
    "PLANNER_RESPONSE",
  ]);
  assert.equal(events[0].content, "src/app.mjs 파일을 읽고 인사말을 수정해 줘");
  assert.equal(events[1].thinking, "먼저 파일을 확인하고 수정한다.");
  assert.equal(events[1].content, "파일을 확인하고 수정하겠습니다.");
  assert.equal(events[1].toolCalls.length, 2);
  assert.equal(events[1].toolCalls[0].id, "tc-read-1");
  assert.equal(events[1].toolCalls[0].name, "read_file");
  assert.equal(events[1].toolCalls[0].args.Path, "src/app.mjs");
  assert.equal(events[1].toolCalls[1].id, "tc-edit-1");
  assert.equal(events[1].toolCalls[1].name, "edit_file");
  assert.equal(events[1].toolCalls[1].args.edits[0].old_string, "hello");
  assert.equal(events[1].toolCalls[1].args.edits[0].new_string, "hi");
  assert.equal(events[2].toolUseId, "tc-read-1");
  assert.equal(events[2].toolName, "read_file");
  assert.equal(events[2].status, "DONE");
  assert.equal(events[3].toolUseId, "tc-edit-1");
  assert.equal(events[3].toolName, "edit_file");
  assert.equal(events[3].status, "DONE");
  assert.equal(events[4].content, "인사말을 수정했습니다.");

  const dir = mkdtempSync(join(tmpdir(), "hstack-s2-basic-"));
  try {
    const ledger = readTurnLedger(fixture, dir, { dataDir: null });
    assert.equal(ledger.available, true);
    assert.equal(ledger.host, "pi");
    assert.equal(ledger.turnIndex, 1);
    assert.ok(ledger.inspectedFiles.includes("src/app.mjs"));
    assert.ok(ledger.modifiedFiles.includes("src/app.mjs"));
    assert.equal(ledger.lastPlannerReply, "인사말을 수정했습니다.");
    assert.equal(ledger.latestContextTokens, 1900);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S2-2: 가지가 갈린 견본에서 마지막 항목이 속한 활성 가지만 읽는다", () => {
  const fixture = join(FIXTURES, "pi-session-branched.jsonl");
  const events = parsePiSessionTranscript(fixture);
  assert.ok(Array.isArray(events));
  assert.deepEqual(events.map((e) => e.type), [
    "USER_INPUT",
    "PLANNER_RESPONSE",
    "USER_INPUT",
    "PLANNER_RESPONSE",
  ]);
  assert.deepEqual(events.map((e) => e.content), [
    "공통 시작 질문",
    "첫 번째 답변",
    "활성 가지의 질문",
    "활성 가지의 답변",
  ]);
  assert.equal(events.some((e) => String(e.content ?? "").includes("버려진")), false);

  const dir = mkdtempSync(join(tmpdir(), "hstack-s2-branch-"));
  try {
    const ledger = readTurnLedger(fixture, dir, { dataDir: null });
    assert.equal(ledger.host, "pi");
    assert.equal(ledger.lastUserPrompt, "활성 가지의 질문");
    assert.deepEqual(ledger.modifiedFiles, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // id/parentId 없는 단순 배열은 순서를 유지한다
  const plain = [{ type: "session", version: 3 }, { type: "message", message: { role: "user", content: "a" } }];
  assert.deepEqual(selectActiveBranch(plain), plain);

  // 순환 참조가 있어도 무한 루프에 빠지지 않는다
  const cyc = [
    { type: "session", version: 3 },
    { id: "n1", parentId: "n2", type: "message" },
    { id: "n2", parentId: "n1", type: "message" },
  ];
  const branch = selectActiveBranch(cyc);
  assert.ok(branch.length <= 3);
});

test("S2-3: 압축 항목이 COMPACT_BOUNDARY가 되고 그 뒤의 사용자 요청이 턴 시작으로 잡힌다", () => {
  const fixture = join(FIXTURES, "pi-session-compaction.jsonl");
  const events = parsePiSessionTranscript(fixture);
  assert.ok(Array.isArray(events));

  const cmp = events.find((e) => e.type === "COMPACT_BOUNDARY");
  assert.ok(cmp, "COMPACT_BOUNDARY 이벤트가 있어야 한다");
  assert.equal(cmp.summary, "이전 작업 요약");
  assert.equal(cmp.postTokens, 12345);

  const userEvents = events.filter((e) => e.type === "USER_INPUT");
  assert.equal(userEvents.length, 2);
  assert.equal(userEvents[1].content, "압축 뒤 실제 사용자 요청");
  assert.ok(userEvents[1].stepIndex > cmp.stepIndex);

  const dir = mkdtempSync(join(tmpdir(), "hstack-s2-compact-"));
  try {
    const ledger = readTurnLedger(fixture, dir, { dataDir: null });
    assert.equal(ledger.host, "pi");
    assert.equal(ledger.turnIndex, 2);
    assert.equal(ledger.lastUserPrompt, "압축 뒤 실제 사용자 요청");
    assert.equal(ledger.lastUserStepIndex, userEvents[1].stepIndex);
    assert.equal(ledger.latestContextTokens, 12345);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S2-4: hstack-gate custom_message와 시스템·메타 항목은 무시하고 hstack-squad-done은 BG_TASK_RESULT로 변환한다", () => {
  const fixture = join(FIXTURES, "pi-session-compaction.jsonl");
  const events = parsePiSessionTranscript(fixture);
  assert.ok(Array.isArray(events));

  assert.deepEqual(events.map((e) => e.type), [
    "USER_INPUT",
    "PLANNER_RESPONSE",
    "COMPACT_BOUNDARY",
    "BG_TASK_RESULT",
    "USER_INPUT",
    "PLANNER_RESPONSE",
  ]);
  const bg = events.find((e) => e.type === "BG_TASK_RESULT");
  assert.equal(bg?.content, "분업 작업이 완료되었습니다.");
  assert.equal(events.some((e) => String(e.content ?? "").includes("게이트")), false);
  assert.equal(events.some((e) => String(e.content ?? "").includes("내부 시스템")), false);
});

test("S2-5: ham_agent 호출과 [감사 판정: 통과] 결과가 감사 통과 증거로 분류되고 셸 검증 키가 toolUseId로 기록된다", () => {
  const fixture = join(FIXTURES, "pi-session-audit.jsonl");
  assert.equal(classifySubagentRole("", "점검해 줘", "", { role: "ham-auditor" }), "auditor");
  assert.equal(classifySubagentRole("", "반론해 줘", "", { role: "ham-challenger" }), "challenger");
  assert.equal(classifySubagentRole("", "구현해 줘", "", { role: "ham-agent" }), "worker");
  assert.equal(classifySubagentRole("general", "점검", "", { subagent_type: "ham-auditor" }), "auditor");

  const dir = mkdtempSync(join(tmpdir(), "hstack-s2-audit-"));
  try {
    const ledger = readTurnLedger(fixture, dir, { dataDir: null });
    assert.equal(ledger.available, true);
    assert.equal(ledger.host, "pi");
    assert.equal(ledger.auditVerdict, "pass");
    assert.ok(ledger.lastAuditStepIndex >= 0);
    assert.ok(ledger.modifiedFiles.includes("src/auth.mjs"));
    assert.equal(ledger.verificationCommands.length, 1);
    assert.equal(ledger.verificationCommands[0].command, "node --test test/auth.test.mjs");
    assert.equal(ledger.lastPassVerifyKey, "tc-sh");
    assert.equal(ledger.lastVerifyKey, "tc-sh");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S2-6: Claude 형식과 Antigravity 형식 견본의 해석 결과가 바뀌지 않는다", () => {
  const dir = mkdtempSync(join(tmpdir(), "hstack-s2-compat-"));
  try {
    const claudePath = join(dir, "claude.jsonl");
    writeFileSync(claudePath, [
      JSON.stringify({ type: "user", sessionId: "c1", uuid: "u1", message: { role: "user", content: "파일 수정해 줘" } }),
      JSON.stringify({
        type: "assistant", sessionId: "c1", uuid: "a1",
        message: { role: "assistant", content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "node --test test/a.test.mjs" } }] },
      }),
      JSON.stringify({
        type: "user", sessionId: "c1", uuid: "u2", sourceToolAssistantUUID: "a1",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", content: "pass", is_error: false }] },
      }),
    ].join("\n") + "\n");

    const agyPath = join(dir, "transcript.jsonl");
    writeFileSync(agyPath, [
      JSON.stringify({ type: "USER_INPUT", stepIndex: 0, content: "테스트 돌려 줘" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", stepIndex: 1, content: "진행합니다.", toolCalls: [{ id: "ag-1", name: "run_command", args: { CommandLine: "node --test test/b.test.mjs" } }] }),
      JSON.stringify({ type: "TOOL_RESULT", stepIndex: 2, toolUseId: "ag-1", toolName: "run_command", status: "DONE", content: "Command exited with code 0.\nCommand output:\nok" }),
    ].join("\n") + "\n");

    const claudeLedger = readTurnLedger(claudePath, dir, { dataDir: null });
    assert.equal(claudeLedger.available, true);
    assert.equal(claudeLedger.host, "claude");
    assert.equal(claudeLedger.lastUserPrompt, "파일 수정해 줘");
    assert.equal(claudeLedger.verificationCommands.length, 1);
    assert.equal(claudeLedger.lastVerifyKey, "tu-1");

    const agyLedger = readTurnLedger(agyPath, dir, { dataDir: null });
    assert.equal(agyLedger.available, true);
    assert.equal(agyLedger.host, "antigravity");
    assert.equal(agyLedger.lastUserPrompt, "테스트 돌려 줘");
    assert.equal(agyLedger.verificationCommands.length, 1);
    assert.equal(agyLedger.lastVerifyKey, "2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S2-7: 첫 줄이 Pi 머리말이 아닌 파일과 심볼릭 링크에는 null을 돌려준다", () => {
  const dir = mkdtempSync(join(tmpdir(), "hstack-s2-null-"));
  try {
    const agyFile = join(dir, "agy.jsonl");
    writeFileSync(agyFile, '{"type":"USER_INPUT","content":"hello"}\n');
    assert.equal(parsePiSessionTranscript(agyFile), null);

    const claudeFile = join(dir, "claude.jsonl");
    writeFileSync(claudeFile, '{"type":"user","sessionId":"s1","message":{"role":"user","content":"hi"}}\n');
    assert.equal(parsePiSessionTranscript(claudeFile), null);

    const emptyFile = join(dir, "empty.jsonl");
    writeFileSync(emptyFile, "\n  \n");
    assert.equal(parsePiSessionTranscript(emptyFile), null);

    const linkPath = join(dir, "link-session.jsonl");
    symlinkSync(join(FIXTURES, "pi-session-basic.jsonl"), linkPath);
    assert.equal(parsePiSessionTranscript(linkPath), null);

    assert.equal(parsePiSessionTranscript(join(dir, "missing.jsonl")), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
