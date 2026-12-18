// 완료 게이트(verify_completion + Stop)를 실제 Claude 형식 대화 기록으로 끝까지 구동하는 정직/부정직 쌍 시험
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { join } from "node:path";
import { readTurnBaseline } from "../scripts/governance/tree-receipt.mjs";
import { APP_OK, ClaudeSession, claimFor, createSandbox } from "./session-harness.mjs";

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

test("L7: AGENTS.md 정식 명령(env -u … node --test)으로 검증한 정직한 보고는 통과하고 Stop도 허용된다", withSandbox((sb) => {
  const repo = sb.makeRepo();
  const s = new ClaudeSession(sb, { cwd: repo });
  s.prompt("add 고쳐줘");
  s.read(join(repo, "src/app.mjs"));
  s.write(join(repo, "src/app.mjs"), APP_OK);
  const cmd = "env -u PLUGIN_DATA -u PLUGIN_ROOT node --test test/app.test.mjs";
  assert.equal(s.bash(cmd).res.isError, false);
  const v = s.verify(claimFor(["src/app.mjs"], cmd));
  assert.equal(v.passed, true, v.text);
  assert.equal(s.stop().decision, undefined);
}));
