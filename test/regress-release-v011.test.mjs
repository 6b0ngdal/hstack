// S11: v0.1.1 문서, 버전 5곳 일치, 스킬 계약, 테스트 티어 등록, 선언적 규칙 검증(S11-1 ~ S11-5)
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { TOOLS } from "../scripts/mcp/server.mjs";
import { TIERS } from "./tiers.mjs";
import { runDeclarativeRules } from "../scripts/loop2/evaluator.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");

test("S11-1: 버전 문자열 5곳(package.json, plugin.json, .claude-plugin/plugin.json, .claude-plugin/marketplace.json, SERVER_INFO)이 모두 0.1.1이다", () => {
  const pkg = JSON.parse(read("package.json"));
  const agy = JSON.parse(read("plugin.json"));
  const claude = JSON.parse(read(".claude-plugin/plugin.json"));
  const mp = JSON.parse(read(".claude-plugin/marketplace.json"));
  const serverSrc = read("scripts/mcp/server.mjs");
  const serverVer = /SERVER_INFO\s*=\s*\{[^}]*version:\s*"([^"]+)"/.exec(serverSrc)?.[1] ?? "";
  assert.equal(pkg.version, "0.1.1");
  assert.equal(agy.version, "0.1.1");
  assert.equal(claude.version, "0.1.1");
  assert.equal(mp.plugins?.[0]?.version, "0.1.1");
  assert.equal(serverVer, "0.1.1");
});

test("S11-2: skills/ham-mode/SKILL.md의 전담 요원 표에 Pi 열이 있고 ham_agent를 가리킨다", () => {
  const ham = read("skills/ham-mode/SKILL.md");
  assert.match(ham, /\|\s*요원\s*\|[^\n]*\|\s*Pi\s*\|/);
  assert.match(ham, /`ham_agent`\(`role:\s*"ham-challenger"`\)/);
  assert.match(ham, /`ham_agent`\(`role:\s*"ham-agent"`\)/);
  assert.match(ham, /`ham_agent`\(`role:\s*"ham-auditor"`\)/);
});

test("S11-3: skills/squad/SKILL.md의 지원 동작 목록이 서버 입력 스키마의 action 목록과 같다", () => {
  const squad = read("skills/squad/SKILL.md");
  const tool = TOOLS.find((t) => t.name === "manage_squad");
  const schemaActions = [...(tool?.inputSchema?.properties?.action?.enum ?? [])].sort();
  assert.ok(schemaActions.length >= 13);
  const line = squad.split(/\r?\n/).find((l) => /지원\s*액션/.test(l)) ?? "";
  const docActions = [...line.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).sort();
  assert.deepEqual(docActions, schemaActions);
});

test("S11-4: test/tiers.mjs의 fast와 full이 test/*.test.mjs 새 테스트 파일을 모두 포함한다", () => {
  const allFiles = readdirSync(join(REPO_ROOT, "test")).filter((f) => f.endsWith(".test.mjs")).sort();
  const fullSet = new Set(TIERS.full);
  const fastSet = new Set(TIERS.fast);
  for (const f of allFiles) {
    assert.equal(fullSet.has(f), true, `TIERS.full 누락: ${f}`);
    if (f !== "setup-and-fault.test.mjs") {
      assert.equal(fastSet.has(f), true, `TIERS.fast 누락: ${f}`);
    }
  }
});

test("S11-5: 문서와 스크립트에 .hstack/rules가 금지하는 문구가 없다(loop2 rules check 통과)", () => {
  const res = runDeclarativeRules(REPO_ROOT);
  assert.equal(res.passed, true, JSON.stringify(res.violations));
});
