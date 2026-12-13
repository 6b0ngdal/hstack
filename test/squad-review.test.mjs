// S7 심사 모듈(review.mjs) 및 심사용 작업방(worktree.mjs) 단위·통합 검증 스위트 (S7-1 ~ S7-7)
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanGitEnv } from "../scripts/core/io.mjs";
import {
  cleanupRunGitState,
  provisionReviewWorktree,
  siblingWorktreePath,
  validateExclusiveWriteScopes,
} from "../scripts/ulw/worktree.mjs";
import {
  buildReviewInput,
  decideReviewOutcome,
  findingFingerprint,
  parseReviewerOutput,
  planReviewRepairs,
  REVIEW_LIMITS,
  verifyFindings,
} from "../scripts/ulw/review.mjs";

function makeTempGitRepo(prefix) {
  const outer = mkdtempSync(join(tmpdir(), `hstack-s7-review-${prefix}-`));
  const repo = join(outer, "repo");
  const runDir = join(outer, "run");
  mkdirSync(join(repo, "scripts/governance"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  const git = (args) => execFileSync("git", args, {
    cwd: repo,
    env: cleanGitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "s7@example.test"]);
  git(["config", "user.name", "S7 Tester"]);
  writeFileSync(join(repo, "src/feature.mjs"), "export function calc(x) {\n  return x + 1;\n}\n");
  writeFileSync(join(repo, "scripts/governance/auth.mjs"), "export function checkAuth(u) {\n  return Boolean(u);\n}\n");
  writeFileSync(join(repo, "package-lock.json"), '{"name":"sample","lockfileVersion":3}\n');
  writeFileSync(join(repo, "test/feature.test.mjs"), 'import test from "node:test";\n');
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  const baseSha = git(["rev-parse", "HEAD"]);
  return { outer, repo, runDir, baseSha, git };
}

test("S7-1: buildReviewInput이 상한 이하 diff를 전문으로 넣고 잠금 파일은 omitted로 제외한다", async () => {
  const { outer, repo, runDir, baseSha, git } = makeTempGitRepo("s7-1");
  try {
    writeFileSync(join(repo, "src/feature.mjs"), "export function calc(x) {\n  if (x < 0) return 0;\n  return x + 2;\n}\n");
    writeFileSync(join(repo, "package-lock.json"), '{"name":"sample","lockfileVersion":3,"packages":{"a":{}}}\n');
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "r1"]);
    const acceptedTip = git(["rev-parse", "HEAD"]);

    assert.equal(REVIEW_LIMITS.inlineBytesDefault, 120_000);
    assert.equal(REVIEW_LIMITS.inlineBytesWide, 600_000);
    assert.equal(REVIEW_LIMITS.perFileBytes, 40_000);

    const out = await buildReviewInput({
      repoRoot: repo,
      runDir,
      baseSha,
      acceptedTip,
      round: 1,
      reviewWorktree: repo,
    });

    assert.equal(out.round, 1);
    assert.equal(out.baseSha, baseSha);
    assert.equal(out.tip, acceptedTip);
    assert.equal(out.worktree, repo);
    assert.ok(existsSync(out.fullDiffPath));
    assert.ok(existsSync(out.incrementalDiffPath));
    assert.ok(out.omitted.includes("package-lock.json"));
    assert.equal(out.files.some((f) => f.path === "package-lock.json"), false);
    const feat = out.files.find((f) => f.path === "src/feature.mjs");
    assert.ok(feat);
    assert.equal(feat.inline, true);
    assert.equal(feat.truncated, false);
    assert.ok(existsSync(feat.diffPath));
    assert.ok(out.inlineText.includes("if (x < 0) return 0;"));
    assert.equal(out.inlineText.includes("lockfileVersion"), false);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("S7-2: 상한 초과 diff에서 파일별 diff 생성, inlineBytes 상한 준수, 민감 경로 파일 우선 포함", async () => {
  const { outer, repo, runDir, baseSha, git } = makeTempGitRepo("s7-2");
  try {
    const bigLines = Array.from({ length: 400 }, (_, i) => `export const line_${i} = "${"x".repeat(40)}_${i}";`).join("\n") + "\n";
    writeFileSync(join(repo, "src/feature.mjs"), bigLines);
    writeFileSync(join(repo, "scripts/governance/auth.mjs"), "export function checkAuth(u) {\n  return Boolean(u && u.verified === true);\n}\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "big"]);
    const acceptedTip = git(["rev-parse", "HEAD"]);

    const inlineLimit = 2500;
    const out = await buildReviewInput({
      repoRoot: repo,
      runDir,
      baseSha,
      acceptedTip,
      round: 1,
      inlineBytes: inlineLimit,
    });

    assert.ok(Buffer.byteLength(out.inlineText, "utf8") <= inlineLimit);
    assert.equal(out.files[0].path, "scripts/governance/auth.mjs");
    assert.equal(out.files[0].inline, true);
    assert.ok(out.inlineText.includes("u.verified === true"));
    for (const f of out.files) {
      assert.ok(existsSync(f.diffPath), `파일별 diff가 존재해야 함: ${f.path}`);
    }
    const feat = out.files.find((f) => f.path === "src/feature.mjs");
    assert.ok(feat);
    assert.ok(feat.inline === false || feat.truncated === true);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("S7-3: 2라운드 입력이 prevTip..acceptedTip 증분 diff를 우선 전문으로 담는다", async () => {
  const { outer, repo, runDir, baseSha, git } = makeTempGitRepo("s7-3");
  try {
    writeFileSync(join(repo, "src/feature.mjs"), "export function calc(x) {\n  const r1OnlyMarker = 111;\n  return x + r1OnlyMarker;\n}\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "r1"]);
    const prevTip = git(["rev-parse", "HEAD"]);

    writeFileSync(join(repo, "src/extra.mjs"), "export const r2DeltaMarker = 222;\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "r2"]);
    const acceptedTip = git(["rev-parse", "HEAD"]);

    const out = await buildReviewInput({
      repoRoot: repo,
      runDir,
      baseSha,
      prevTip,
      acceptedTip,
      round: 2,
    });

    assert.equal(out.round, 2);
    assert.ok(out.inlineText.includes("r2DeltaMarker"));
    assert.equal(out.inlineText.includes("r1OnlyMarker"), false);
    const fullText = readFileSync(out.fullDiffPath, "utf8");
    const incText = readFileSync(out.incrementalDiffPath, "utf8");
    assert.ok(fullText.includes("r1OnlyMarker") && fullText.includes("r2DeltaMarker"));
    assert.ok(incText.includes("r2DeltaMarker") && !incText.includes("r1OnlyMarker"));
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("S7-4: provisionReviewWorktree가 합류 지점을 격리 체크아웃하고 본 저장소 작업 폴더를 보존하며 cleanupRunGitState가 정리한다", async () => {
  const { outer, repo, baseSha, git } = makeTempGitRepo("s7-4");
  const runId = "s7-review-wt-run";
  try {
    // 커밋 하나 만든 뒤 본 저장소는 baseSha로 되돌려 합류 ref만 앞서 있게 구성
    writeFileSync(join(repo, "src/feature.mjs"), "export function calc(x) {\n  return x * 99;\n}\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "accepted-tip"]);
    const tip = git(["rev-parse", "HEAD"]);
    git(["update-ref", `refs/hstack-ulw/${runId}/accepted`, tip]);
    git(["reset", "--hard", baseSha]);
    // 본 저장소 작업 폴더에 미커밋 내용 유지
    writeFileSync(join(repo, "src/local-uncommitted.txt"), "keep-me\n");

    const { path: wtPath } = await provisionReviewWorktree(repo, runId, tip, 1);
    assert.ok(wtPath.endsWith("_review-r1"));
    assert.ok(existsSync(wtPath));
    assert.ok(readFileSync(join(wtPath, "src/feature.mjs"), "utf8").includes("return x * 99;"));
    // 본 저장소는 그대로 유지
    assert.ok(readFileSync(join(repo, "src/feature.mjs"), "utf8").includes("return x + 1;"));
    assert.equal(readFileSync(join(repo, "src/local-uncommitted.txt"), "utf8"), "keep-me\n");

    // 위험 14번: cleanupRunGitState가 _review-* 잔여 작업방까지 깨끗이 정리
    const cleanup = await cleanupRunGitState({ repoRoot: repo, runId, keepAcceptedRef: false });
    assert.equal(cleanup.ok, true);
    assert.equal(existsSync(wtPath), false);
    const { runDir } = siblingWorktreePath(repo, runId, "review");
    assert.equal(existsSync(runDir), false);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("S7-5: verifyFindings가 실재 줄과 인용문에만 참을 주고 없는 파일·범위 초과·오인용·경로 탈출·심링크는 거짓을 준다", () => {
  const outer = mkdtempSync(join(tmpdir(), "hstack-s7-verify-"));
  const wt = join(outer, "wt");
  mkdirSync(join(wt, "src"), { recursive: true });
  writeFileSync(join(outer, "outside.mjs"), "export const secret = 1;\n");
  writeFileSync(join(wt, "src/a.mjs"), [
    "export function greet(name) {",
    "  if (!name) return 'anon';",
    "  const trimmed = name.trim();",
    "  return `hi ${trimmed}`;",
    "}",
  ].join("\n") + "\n");
  symlinkSync(join(outer, "outside.mjs"), join(wt, "src/link.mjs"));

  try {
    const findings = [
      { id: "F1", severity: "blocker", path: "src/a.mjs", startLine: 2, endLine: 3, quote: "if (!name) return 'anon';", summary: "ok exact" },
      // 앞뒤 3줄 여유 안의 인용
      { id: "F2", severity: "major", path: "src/a.mjs", startLine: 1, endLine: 1, quote: "const trimmed = name.trim();", summary: "ok within +-3" },
      // 없는 파일
      { id: "F3", severity: "blocker", path: "src/missing.mjs", startLine: 1, endLine: 1, quote: "x", summary: "missing" },
      // 줄 범위 초과
      { id: "F4", severity: "blocker", path: "src/a.mjs", startLine: 1, endLine: 99, quote: "greet", summary: "oob" },
      // 틀린 인용문
      { id: "F5", severity: "blocker", path: "src/a.mjs", startLine: 2, endLine: 3, quote: "totally nonexistent text", summary: "bad quote" },
      // 경로 탈출
      { id: "F6", severity: "blocker", path: "../outside.mjs", startLine: 1, endLine: 1, quote: "secret", summary: "traversal" },
      // 심볼릭 링크
      { id: "F7", severity: "blocker", path: "src/link.mjs", startLine: 1, endLine: 1, quote: "secret", summary: "symlink" },
      // 빈 인용문
      { id: "F8", severity: "blocker", path: "src/a.mjs", startLine: 1, endLine: 2, quote: "   ", summary: "empty quote" },
    ];

    const verified = verifyFindings(wt, findings);
    const byId = Object.fromEntries(verified.map((f) => [f.id, f.evidenceVerified]));
    assert.equal(byId.F1, true);
    assert.equal(byId.F2, true);
    assert.equal(byId.F3, false);
    assert.equal(byId.F4, false);
    assert.equal(byId.F5, false);
    assert.equal(byId.F6, false);
    assert.equal(byId.F7, false);
    assert.equal(byId.F8, false);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("S7-6: parseReviewerOutput과 decideReviewOutcome이 PASS_WITH_NOTES, INCONCLUSIVE, ISSUES, PASS를 정확히 판정한다", () => {
  // JSON 블록 없는 평문 -> INCONCLUSIVE
  const badParsed = parseReviewerOutput("그냥 문제 없어 보입니다. VERDICT: PASS");
  assert.equal(badParsed.verdict, "INCONCLUSIVE");
  assert.ok(badParsed.parseError);

  // 마지막 JSON 블록 파싱
  const goodText = [
    "검토 초안:",
    "```json",
    '{"verdict":"PASS","findings":[]}',
    "```",
    "최종 결론:",
    "```json",
    '{"verdict":"ISSUES","findings":[{"id":"F1","severity":"blocker","path":"src/a.mjs","startLine":1,"endLine":2,"quote":"x","summary":"버그"}],"resolved":[],"unresolved":["F1"]}',
    "```",
  ].join("\n");
  const goodParsed = parseReviewerOutput(goodText);
  assert.equal(goodParsed.verdict, "ISSUES");
  assert.equal(goodParsed.findings.length, 1);
  assert.deepEqual(goodParsed.unresolved, ["F1"]);

  // 확인된 지적이 0건인 ISSUES -> PASS_WITH_NOTES
  const notes = decideReviewOutcome([
    { verdict: "PASS", findings: [] },
    { verdict: "ISSUES", findings: [{ id: "F1", severity: "blocker", evidenceVerified: false }] },
  ]);
  assert.equal(notes.verdict, "PASS_WITH_NOTES");
  assert.equal(notes.verifiedFindings.length, 0);
  assert.equal(notes.unverifiedFindings.length, 1);

  // minor만 확인된 ISSUES -> PASS_WITH_NOTES
  const minorOnly = decideReviewOutcome([
    { verdict: "ISSUES", findings: [{ id: "F2", severity: "minor", evidenceVerified: true }] },
  ]);
  assert.equal(minorOnly.verdict, "PASS_WITH_NOTES");
  assert.equal(minorOnly.verifiedFindings.length, 1);

  // 확인된 major/blocker 1건 이상 -> ISSUES
  const issues = decideReviewOutcome([
    { verdict: "ISSUES", findings: [{ id: "F3", severity: "major", evidenceVerified: true }] },
  ]);
  assert.equal(issues.verdict, "ISSUES");
  assert.equal(issues.verifiedFindings.length, 1);

  // 하나라도 INCONCLUSIVE면 INCONCLUSIVE
  const inc = decideReviewOutcome([
    { verdict: "PASS", findings: [] },
    badParsed,
  ]);
  assert.equal(inc.verdict, "INCONCLUSIVE");

  // 모두 PASS면 PASS
  const pass = decideReviewOutcome([
    { verdict: "PASS", findings: [] },
    { verdict: "PASS", findings: [] },
  ]);
  assert.equal(pass.verdict, "PASS");

  // findingFingerprint 결정론 및 공백 정규화
  const fp1 = findingFingerprint({ path: "src/a.mjs", startLine: 10, endLine: 12, summary: "  널   체크 누락 " });
  const fp2 = findingFingerprint({ path: "src/a.mjs", startLine: 10, endLine: 12, summary: "널 체크 누락" });
  assert.equal(fp1.length, 16);
  assert.equal(fp1, fp2);
});

test("S7-7: planReviewRepairs가 원래 노드별로 묶고 writeScope를 축소하며 orphan 분리·보호파일 제외·겹침 순서화를 보장한다", () => {
  const nodes = [
    {
      id: "api",
      category: "unspecified-high",
      writeScope: ["src/api/**", "test/api.test.mjs"],
      changedFiles: ["src/api/handler.mjs", "src/api/util.mjs"],
      assignment: { model: "claude-opus-5-5", effort: "medium" },
    },
    {
      id: "ui",
      category: "quick",
      writeScope: ["src/ui/**", "test/ui.test.mjs"],
      changedFiles: ["src/ui/view.mjs"],
      assignment: { model: "gemini-4-neon", effort: "low" },
    },
  ];
  const verifiedFindings = [
    { id: "F1", severity: "blocker", path: "src/api/handler.mjs", startLine: 5, endLine: 7, quote: "x", summary: "입력 검증 누락", suggestedFix: "검사 추가", evidenceVerified: true },
    { id: "F2", severity: "major", path: "src/api/util.mjs", startLine: 2, endLine: 3, quote: "y", summary: "예외 미처리", suggestedFix: "try 추가", evidenceVerified: true },
    // 주인 없는 파일 -> orphan
    { id: "F3", severity: "major", path: "src/orphan.mjs", startLine: 1, endLine: 2, quote: "z", summary: "누수", suggestedFix: "정리", evidenceVerified: true },
    // 보호 파일(위험 16번) -> 제외
    { id: "F4", severity: "blocker", path: "test/tiers.mjs", startLine: 1, endLine: 2, quote: "t", summary: "보호 파일 지적", suggestedFix: "수정", evidenceVerified: true },
    { id: "F5", severity: "blocker", path: ".hstack/seal.json", startLine: 1, endLine: 1, quote: "{", summary: "봉인 파일 지적", suggestedFix: "수정", evidenceVerified: true },
  ];

  const r1 = planReviewRepairs({ verifiedFindings, nodes, round: 1 });
  assert.equal(r1.length, 2);
  const apiRepair = r1.find((n) => n.id === "repair-r1-api");
  const orphanRepair = r1.find((n) => n.id === "repair-r1-orphan");
  assert.ok(apiRepair);
  assert.ok(orphanRepair);
  // 보호 파일은 어떤 수리 노드에도 포함되지 않음
  assert.equal(r1.some((n) => n.writeScope.some((p) => p.includes("tiers.mjs") || p.includes(".hstack"))), false);
  // 원래 노드 writeScope 안에서 지적 파일과 매칭 테스트로 축소
  assert.ok(apiRepair.writeScope.includes("src/api/handler.mjs"));
  assert.ok(apiRepair.writeScope.includes("src/api/util.mjs"));
  assert.ok(apiRepair.writeScope.includes("test/api.test.mjs"));
  assert.equal(apiRepair.writeScope.includes("src/api/**"), false);
  // orphan은 지적 파일만으로 한정
  assert.deepEqual(orphanRepair.writeScope, ["src/orphan.mjs"]);
  // 배타 범위 검증 통과
  assert.equal(validateExclusiveWriteScopes(r1).ok, true);

  // 2라운드 승격 힌트 + 겹치는 수리 노드 순서 간선 확인
  const overlapNodes = [
    { id: "n1", writeScope: ["src/shared.mjs", "test/shared.test.mjs"], changedFiles: ["src/shared.mjs"] },
    { id: "n2", writeScope: ["src/other.mjs", "test/shared.test.mjs"], changedFiles: ["src/other.mjs"] },
  ];
  const r2 = planReviewRepairs({
    verifiedFindings: [
      { id: "F9", severity: "blocker", path: "src/shared.mjs", startLine: 1, endLine: 2, quote: "a", summary: "중복 파일", evidenceVerified: true },
      { id: "F10", severity: "major", path: "src/other.mjs", startLine: 1, endLine: 2, quote: "b", summary: "다른 파일", evidenceVerified: true },
    ],
    nodes: overlapNodes,
    round: 2,
  });
  assert.equal(r2.length, 2);
  assert.ok(r2.every((n) => n.escalationStep >= 1));
  assert.ok(r2[1].dependsOn.includes(r2[0].id));
  assert.equal(validateExclusiveWriteScopes(r2).ok, true);
});

test("S7-6 보강(감사 결함 2): 코드 펜스 없는 JSON 문자열 안에 이스케이프 따옴표와 중괄호가 섞여 있어도 정확히 파싱한다", () => {
  const raw = '심사 결과를 보고합니다. {"verdict":"ISSUES","findings":[{"id":"F1","severity":"major","path":"src/a.mjs","startLine":1,"endLine":1,"quote":"const s = \\"}\\" + \\"{\\";","summary":"따옴표와 중괄호 포함"}],"resolved":[],"unresolved":["F1"]}';
  const parsed = parseReviewerOutput(raw);
  assert.equal(parsed.parseError, undefined);
  assert.equal(parsed.verdict, "ISSUES");
  assert.equal(parsed.findings.length, 1);
  assert.equal(parsed.findings[0].quote, 'const s = "}" + "{";');

  // 짝수 백슬래시 뒤 따옴표(\\")도 문자열 경계로 정확히 해석해야 한다
  const rawEven = '끝 {"verdict":"PASS","findings":[],"resolved":[],"unresolved":[],"note":"trail\\\\"}';
  const parsedEven = parseReviewerOutput(rawEven);
  assert.equal(parsedEven.parseError, undefined);
  assert.equal(parsedEven.verdict, "PASS");
});
