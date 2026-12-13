// S7 기준표 대조·동적 연장 모듈(criteria.mjs) 단위 검증 스위트 (S7-8 ~ S7-11)
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import {
  criteriaDigest,
  normalizeCriteria,
  parseCriteriaOutput,
  planExtension,
  renderCriteriaPrompt,
  runCriteriaChecks,
  settleCriteria,
} from "../scripts/ulw/criteria.mjs";

test("S7-8: settleCriteria가 증거 없는 met를 unchecked로 내리고 인용 검증을 통과한 met만 인정한다", () => {
  const results = [
    { id: "C1", status: "met", evidence: { path: "src/a.mjs", startLine: 1, endLine: 3, quote: "export const a = 1;" } },
    { id: "C2", status: "met", evidence: null },
    { id: "C3", status: "met", evidence: { path: "src/fake.mjs", startLine: 1, endLine: 1, quote: "nope" } },
    { id: "C4", status: "unmet", missingWork: "문서 보강 필요", targetScope: ["docs/a.md"] },
  ];

  const verifyCitation = (ev) => Boolean(ev && ev.path === "src/a.mjs" && ev.quote === "export const a = 1;");
  const settled = settleCriteria(results, verifyCitation, []);

  assert.deepEqual(settled.met.map((x) => x.id), ["C1"]);
  assert.deepEqual(settled.unchecked.map((x) => x.id), ["C2", "C3"]);
  assert.deepEqual(settled.unmet.map((x) => x.id), ["C4"]);
  assert.equal(settled.all.length, 4);
});

test("S7-9: check 명령이 실패한 기준은 모델이 met라고 답해도 무조건 unmet이고, 성공하면 met이다", async () => {
  const criteria = normalizeCriteria([
    { id: "C1", text: "단위 점검 통과", check: "echo ok" },
    { id: "C2", text: "실패하는 점검", check: "exit 1" },
  ]);
  assert.equal(criteria.length, 2);
  const digest = criteriaDigest(criteria);
  assert.ok(digest.startsWith("sha256:"));
  assert.equal(digest, criteriaDigest(criteria));

  const commandResults = await runCriteriaChecks({
    criteria,
    worktree: process.cwd(),
    exec: async (cmd) => (cmd.includes("ok")
      ? { status: 0, stdout: "ok\n", stderr: "" }
      : { status: 1, stdout: "", stderr: "failed\n" }),
  });
  assert.equal(commandResults.length, 2);
  assert.equal(commandResults[0].passed, true);
  assert.equal(commandResults[1].passed, false);

  const prompt = renderCriteriaPrompt({
    goal: "기능 완성",
    criteria,
    commandResults,
    reviewInput: { stat: "1 file changed", files: [] },
  });
  assert.ok(prompt.includes("C1") && prompt.includes("C2") && prompt.includes("기능 완성"));

  const modelOutput = [
    "검토 결과입니다.",
    "```json",
    JSON.stringify({
      results: [
        { id: "C1", status: "unmet", missingWork: "모델이 오판함" },
        { id: "C2", status: "met", evidence: { command: "exit 1", exitCode: 0 } },
      ],
    }),
    "```",
  ].join("\n");
  const parsed = parseCriteriaOutput(modelOutput, criteria);
  const settled = settleCriteria(parsed, () => true, commandResults);

  assert.deepEqual(settled.met.map((x) => x.id), ["C1"]);
  assert.deepEqual(settled.unmet.map((x) => x.id), ["C2"]);
  assert.equal(settled.unchecked.length, 0);
});

test("S7-10: planExtension이 extendScope 밖을 요구하는 과제를 노드로 만들지 않고 outOfScope로 따로 돌려준다", () => {
  const nodes = [
    { id: "n1", writeScope: ["src/**"], prompt: "원래 작업" },
  ];
  const unmet = [
    { id: "C1", text: "API 보완", missingWork: "src/api.mjs 에 빈 배열 처리 추가", targetScope: ["src/api.mjs"] },
    { id: "C2", text: "인프라 변경", missingWork: "infra/deploy.yaml 수정 필요", targetScope: ["infra/deploy.yaml"] },
  ];

  const plan = planExtension({
    unmet,
    nodes,
    round: 1,
    extendScope: ["src/**", "test/**"],
    goal: "API 안정화",
  });

  assert.equal(plan.nodes.length, 1);
  assert.equal(plan.nodes[0].id, "extend-r1-C1");
  assert.deepEqual(plan.nodes[0].writeScope, ["src/api.mjs"]);
  assert.ok(plan.nodes[0].prompt.includes("빈 배열 처리 추가"));
  assert.equal(plan.outOfScope.length, 1);
  assert.equal(plan.outOfScope[0].id, "C2");
  assert.deepEqual(plan.outOfScope[0].requestedScope, ["infra/deploy.yaml"]);
  assert.ok(plan.outOfScope[0].reason);
});

test("S7-11: 범위가 겹치는 연장 과제 두 개가 노드 하나로 합쳐지고 normalizeCriteria가 20개 초과·중복 id를 거부한다", () => {
  const nodes = [
    { id: "n1", writeScope: ["src/**", "docs/**"] },
  ];
  const unmet = [
    { id: "C1", text: "오류 처리", missingWork: "src/api.mjs 오류 메시지 추가", targetScope: ["src/api.mjs"] },
    { id: "C2", text: "재시도 로직", missingWork: "src/** 재시도 추가", targetScope: ["src/**"] },
    { id: "C3", text: "문서 반영", missingWork: "docs/guide.md 업데이트", targetScope: ["docs/guide.md"] },
  ];

  const plan = planExtension({ unmet, nodes, round: 2, goal: "기능 마무리" });
  assert.equal(plan.outOfScope.length, 0);
  // C1(src/api.mjs)와 C2(src/**)는 겹치므로 한 노드로 합쳐지고, C3(docs/guide.md)는 별도 노드
  assert.equal(plan.nodes.length, 2);
  const mergedNode = plan.nodes.find((n) => n.writeScope.includes("src/**"));
  assert.ok(mergedNode);
  assert.ok(mergedNode.prompt.includes("src/api.mjs 오류 메시지 추가"));
  assert.ok(mergedNode.prompt.includes("src/** 재시도 추가"));
  assert.deepEqual(mergedNode.criteriaIds.sort(), ["C1", "C2"]);

  const docsNode = plan.nodes.find((n) => n.writeScope.includes("docs/guide.md"));
  assert.ok(docsNode);
  assert.equal(docsNode.id, "extend-r2-C3");

  // normalizeCriteria 중복 id 및 20개 초과 거부 확인
  assert.throws(() => normalizeCriteria([
    { id: "C1", text: "a" },
    { id: "C1", text: "b" },
  ]));
  const tooMany = Array.from({ length: 21 }, (_, i) => ({ id: `C${i + 1}`, text: `항목 ${i + 1}` }));
  assert.throws(() => normalizeCriteria(tooMany));
});

test("S7-9 보강(감사 결함 2): 코드 펜스 없는 기준표 JSON 문자열에 이스케이프 따옴표와 중괄호가 함께 있어도 정상 파싱한다", () => {
  const raw = '대조 결과입니다. {"results":[{"id":"C1","status":"met","evidence":{"path":"src/a.mjs","startLine":1,"endLine":1,"quote":"const s = \\"}\\";"}}]}';
  const rows = parseCriteriaOutput(raw, [{ id: "C1", text: "정상 동작" }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "met");
  assert.equal(rows[0].evidence?.quote, 'const s = "}";');
});
