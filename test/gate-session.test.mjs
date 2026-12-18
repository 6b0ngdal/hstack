// 완료 게이트(verify_completion + Stop)를 실제 Claude 형식 대화 기록으로 끝까지 구동하는 정직/부정직 쌍 시험
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { join } from "node:path";
import { readTurnBaseline } from "../scripts/governance/tree-receipt.mjs";
import { ClaudeSession, createSandbox } from "./session-harness.mjs";

const withSandbox = (fn) => () => { const sb = createSandbox(); try { fn(sb); } finally { sb.cleanup(); } };

test("UserPromptSubmit: 점검 문구가 문장 속에 섞인 프롬프트도 턴 기준선을 새로 잡고, 문구 단독일 때만 건너뛴다", withSandbox((sb) => {
  const repo = sb.makeRepo();
  const s = new ClaudeSession(sb, { cwd: repo });
  s.prompt("첫 요청");
  assert.equal(readTurnBaseline(s.sid, s.dataDir).turnKey, "p1");
  s.prompt("이 로그 요약해줘: [hstack:doctor-probe] 문자열이 찍혀 있어");
  assert.equal(readTurnBaseline(s.sid, s.dataDir).turnKey, "p2", "붙여넣은 글 속 점검 문구 때문에 기준선 교체를 건너뛰면 안 된다");
  s.prompt("  [hstack:doctor-probe]\n");
  assert.equal(readTurnBaseline(s.sid, s.dataDir).turnKey, "p2", "점검 문구 단독 프롬프트는 기준선을 바꾸지 않는다");
}));
