import test from "node:test";
import assert from "node:assert/strict";
import * as guard from "../scripts/core/guard.mjs";

const { analyzeHumanProse, isExplicitTechnicalRequest } = guard;

test("S1-1: 복사용 프롬프트 작성 요청 시 코드 블록만 unrequested_code_block에서 면제된다", () => {
  assert.equal(typeof guard.isExplicitCopyablePromptRequest, "function");

  const positivePrompts = [
    "다음 대화창에 붙여넣을 프롬프트 작성해 줘",
    "다른 도구에 복사할 지시문 만들어 줘",
    "시스템 프롬프트 정리해 줘",
    "인계문 다듬어 줘",
    "요청문 뽑아 줘",
    "명령문 써 줘",
    "프롬프트 짜줘",
    "지시문 짜서 줘",
    "프롬프트 복사할 수 있게 써달라",
    "시스템프롬프트 작성",
  ];
  for (const p of positivePrompts) {
    assert.equal(
      guard.isExplicitCopyablePromptRequest(p),
      true,
      `복사용 지시문 요청 미인식: ${p}`,
    );
  }

  const replyWithBlock = [
    "아래 지시문을 그대로 복사해 사용하시면 됩니다.",
    "```text",
    "역할: 한국어 요약 전문가",
    "조건: 핵심만 3줄로 정리하세요.",
    "```",
  ].join("\n");

  const res = analyzeHumanProse(replyWithBlock, {
    prompt: "다음 대화창에 붙여넣을 프롬프트 작성해 줘",
  });
  assert.equal(res.status, "clean", `코드 블록 면제 실패: ${JSON.stringify(res)}`);
  assert.equal(
    res.findings.some((f) => f.id === "unrequested_code_block"),
    false,
  );

  // allowCopyBlock 옵션 직접 전달 시에도 unrequested_code_block 면제
  const optRes = analyzeHumanProse(replyWithBlock, {
    prompt: "일반 요청",
    allowCopyBlock: true,
  });
  assert.equal(optRes.status, "clean");
  assert.equal(
    optRes.findings.some((f) => f.id === "unrequested_code_block"),
    false,
  );
});

test("S1-2: 복사용 프롬프트 요청이어도 코드 블록 바깥 산문의 긴 줄표·세미콜론·전문 용어·명령어 점검은 유지된다", () => {
  const prompt = "다음 대화창에 붙여넣을 프롬프트 작성해 줘";

  const withEmDash = [
    "아래 지시문을 사용하세요 — 그대로 붙여넣으면 됩니다.",
    "```text",
    "간결하게 요약해 주세요.",
    "```",
  ].join("\n");
  const rDash = analyzeHumanProse(withEmDash, { prompt });
  assert.equal(rDash.status, "slop_detected");
  assert.equal(rDash.findings.some((f) => f.id === "unrequested_code_block"), false);
  assert.equal(rDash.findings.some((f) => f.id === "em_dash_or_semicolon"), true);

  const withSemicolon = [
    "아래 지시문을 복사하세요; 바로 실행됩니다.",
    "```text",
    "간결하게 요약해 주세요.",
    "```",
  ].join("\n");
  const rSemi = analyzeHumanProse(withSemicolon, { prompt });
  assert.equal(rSemi.status, "slop_detected");
  assert.equal(rSemi.findings.some((f) => f.id === "unrequested_code_block"), false);
  assert.equal(rSemi.findings.some((f) => f.id === "em_dash_or_semicolon"), true);

  const withJargon = [
    "아래 프롬프트는 TOCTOU 뮤텍스와 SHA-256 검증을 반영했습니다.",
    "```text",
    "간결하게 요약해 주세요.",
    "```",
  ].join("\n");
  const rJargon = analyzeHumanProse(withJargon, { prompt });
  assert.equal(rJargon.status, "slop_detected");
  assert.equal(rJargon.findings.some((f) => f.id === "unrequested_code_block"), false);
  assert.equal(rJargon.findings.some((f) => f.id === "unrequested_jargon"), true);

  const withInlineCmd = [
    "적용 전에 `git status`로 먼저 확인하세요.",
    "```text",
    "간결하게 요약해 주세요.",
    "```",
  ].join("\n");
  const rCmd = analyzeHumanProse(withInlineCmd, { prompt });
  assert.equal(rCmd.status, "slop_detected");
  assert.equal(rCmd.findings.some((f) => f.id === "unrequested_code_block"), false);
  assert.equal(rCmd.findings.some((f) => f.id === "unrequested_command"), true);
});

test("S1-3: 대상 낱말만 있고 만드는 행위가 없는 문장은 면제되지 않는다", () => {
  assert.equal(typeof guard.isExplicitCopyablePromptRequest, "function");

  const negativePrompts = [
    "이 프롬프트가 왜 느린지 설명해 줘",
    "이 프롬프트가 왜 느려",
    "지시문이 자꾸 안 먹히는데 원인이 뭐야",
    "시스템 프롬프트 길이가 얼마나 돼?",
    "프롬프트 짜증나게 왜 이래",
    "오늘 회의 내용 정리해 줘",
    "",
    "   ",
    null,
    undefined,
  ];
  for (const p of negativePrompts) {
    assert.equal(
      guard.isExplicitCopyablePromptRequest(p),
      false,
      `오탐 발생: ${String(p)}`,
    );
  }

  const replyWithBlock = [
    "아래처럼 확인해 보았습니다.",
    "```text",
    "예시 내용",
    "```",
  ].join("\n");
  const res = analyzeHumanProse(replyWithBlock, {
    prompt: "이 프롬프트가 왜 느린지 설명해 줘",
  });
  assert.equal(res.status, "slop_detected");
  assert.equal(res.severity, "S1");
  assert.equal(res.findings.some((f) => f.id === "unrequested_code_block"), true);
});

test("S1-4: 기존 isExplicitTechnicalRequest 판정 결과는 변하지 않는다", () => {
  assert.equal(isExplicitTechnicalRequest("코드 보여줘"), true);
  assert.equal(isExplicitTechnicalRequest("실행할 명령어 알려줘"), true);
  assert.equal(isExplicitTechnicalRequest("터미널 명령어 제공해 줘"), true);
  assert.equal(isExplicitTechnicalRequest("개발자 용어로 설명해 줘"), true);
  assert.equal(isExplicitTechnicalRequest("show me the code"), true);

  assert.equal(isExplicitTechnicalRequest("다음 대화창에 붙여넣을 프롬프트 작성해 줘"), false);
  assert.equal(isExplicitTechnicalRequest("이 프롬프트가 왜 느린지 설명해 줘"), false);
  assert.equal(isExplicitTechnicalRequest("결과만 쉽게 알려줘"), false);
  assert.equal(isExplicitTechnicalRequest(""), false);
});
