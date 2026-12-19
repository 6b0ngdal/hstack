// 계층 2 거버넌스: 위험도 분류기, 파괴적 편집 탐지기, 완료 검증 게이트(R1~R9), 네이티브 영수증 결합
import { isAbsolute, posix, resolve } from "node:path";
import { DEFAULT_CONFIG, DEFAULT_SENSITIVE_PATTERNS, isExemptDocOrAssetPath, isSafeCustomRegex, MARKERS, RISK_REASON_LABELS } from "./constants.mjs";
import { normalizeRelPath } from "../core/io.mjs";
import { classifyCommand, splitShellSegments, stripLeadingEnv, tokenizeShellSegment } from "./fact-ledger.mjs";

const DESTRUCTIVE = [
  { id: "try_catch_removed", test: (t, r) => /\btry\s*\{/.test(t) && !/\btry\s*\{/.test(r) },
  { id: "auth_check_removed", test: (t, r) => /\b(authorize|authenticate|requireAuth|isAdmin|checkPermission|verifyToken)\b/.test(t) && !/\b(authorize|authenticate|requireAuth|isAdmin|checkPermission|verifyToken)\b/.test(r) },
  { id: "test_skip_added", test: (t, r) => !/\.(?:skip|only)\s*\(/.test(t) && /\.(?:skip|only)\s*\(/.test(r) },
  { id: "lint_disable_added", test: (t, r) => !/(?:@ts-ignore|@ts-nocheck|eslint-disable)/.test(t) && /(?:@ts-ignore|@ts-nocheck|eslint-disable)/.test(r) },
];
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\/|\.(?:test|spec)\.[a-z0-9]+$|(?:^|\/)test_[^/]+\.py$/i;
const RED_REASON_RE = /(?:expected|red|tdd|의도|회귀|실패\s*테스트|failing\s*test)/i;
const SYNTAX_ONLY_RE = /^\s*(?:(?:ba)?sh\s+-n\b|node\s+--check\b|python3?\s+-m\s+(?:py_compile|compileall)\b)/i;

function isSyntaxOnlyVerifyChain(cmd) {
  const segs = splitShellSegments(String(cmd ?? "")).filter((r) => { const t = r.trim(); return t && !/^cd\s+/i.test(t) && classifyCommand(t) === "verification"; })
    .map((r) => { const w = stripLeadingEnv(r); return stripLeadingEnv(tokenizeShellSegment(w).join(" ") || w); });
  return segs.length > 0 && segs.every((s) => SYNTAX_ONLY_RE.test(s));
}

export function isSensitivePath(filePath, customPatterns = []) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  const norm = posix.normalize(filePath.replace(/\\/g, "/")).replace(/^\.\//, "");
  if (isExemptDocOrAssetPath(norm)) return false;
  const list = [...DEFAULT_SENSITIVE_PATTERNS, ...(Array.isArray(customPatterns) ? customPatterns.filter(isSafeCustomRegex).map((s) => new RegExp(s, "i")) : [])];
  return list.some((re) => re.test(norm));
}
export function detectDestructiveEdit({ target = "", replacement = "", filePath = "", customSensitivePatterns = [] } = {}) {
  const t = String(target ?? ""), r = String(replacement ?? ""), signals = DESTRUCTIVE.filter((p) => p.test(t, r)).map((p) => p.id);
  const tL = t ? t.split("\n").length : 0, rL = r ? r.split("\n").length : 0;
  if (isSensitivePath(filePath, customSensitivePatterns) && tL >= 60 && rL < tL * 0.4) signals.push("sensitive_mass_delete");
  return { detected: signals.length > 0, signals };
}
export function classifyRisk({ modifiedFiles = [], diffStatLines = 0, customSensitivePatterns = [], destructiveSignals = [] } = {}) {
  const nonExempt = modifiedFiles.filter((f) => !isExemptDocOrAssetPath(f));
  const sensitiveHits = nonExempt.filter((f) => isSensitivePath(f, customSensitivePatterns));
  const reasons = [...(sensitiveHits.length ? ["sensitive_path"] : []), ...(destructiveSignals.length ? ["destructive_edit"] : []), ...(diffStatLines >= 250 ? ["large_diff"] : []), ...(nonExempt.length >= 6 ? ["multi_file"] : [])];
  const tier = (sensitiveHits.length || destructiveSignals.length) ? "TIER_0" : ((diffStatLines >= 250 || nonExempt.length >= 6) ? "TIER_1" : (nonExempt.length ? "TIER_2" : "TIER_EXEMPT"));
  return { tier, reasons, reasonLabels: reasons.map((r) => RISK_REASON_LABELS[r] ?? r), sensitiveHits, nonExemptFiles: nonExempt };
}
const normCmd = (c) => String(c ?? "").trim().replace(/\s+/g, " ");
function cmdKeys(cmd) {
  const full = normCmd(cmd);
  if (!full) return [];
  const keys = new Set([full, normCmd(stripLeadingEnv(full))]);
  const parts = full.split(/\s*&&\s*/).map(normCmd).filter(Boolean);
  const hasCd = parts.some((p) => /^cd\s+/i.test(p));
  if (!hasCd) {
    for (const n of parts) {
      if (classifyCommand(n) === "verification") {
        keys.add(n);
        keys.add(normCmd(stripLeadingEnv(n)));
      }
      if (/(?:^|\s)(?:[A-Za-z0-9_./~-]*\/)?agyfast-rs\s+cli\s+check\b/i.test(n)) {
        for (const m of n.matchAll(/["']([^"']{3,200})["']/g)) {
          const inner = normCmd(m[1]);
          if (inner && classifyCommand(inner) === "verification") keys.add(inner);
        }
      }
    }
  }
  return [...keys].filter(Boolean);
}
const matchesVerify = (claimed, exec) => { const ek = cmdKeys(exec), ck = cmdKeys(claimed); return ck.length > 0 && (ck.every((k) => ek.includes(k)) || ek.includes(normCmd(claimed))); };

// 주장 경로의 상대 경로는 세션 작업 폴더 기준으로 먼저 풀고, 그 해석이 실제 기록에 없고 저장소 기준 해석이 있으면 저장소 기준으로 돌아간다.
export function resolveClaimedPath(file, { root, cwd = null, known = new Set() } = {}) {
  const s = String(file ?? "").trim(), rootRel = normalizeRelPath(s, root);
  if (!s || isAbsolute(s) || !cwd || resolve(cwd) === resolve(root)) return rootRel;
  const cwdRel = normalizeRelPath(resolve(cwd, s), root);
  return known.has(cwdRel) || !known.has(rootRel) ? cwdRel : rootRel;
}
export function decideVerificationGate({ claim = {}, ledger = null, gitLedger = null, baselineChangedFiles = [], fingerprintUnavailable = false, carriedUnverifiedWrite = false, config = DEFAULT_CONFIG, testInfra = null, cwd = null, foreignFiles = [], extraRepoWriteStepIndex = -1, hasSideWrite = false } = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config ?? {}) }, root = gitLedger?.gitRoot || ledger?.cwd || process.cwd();
  // 검증·감사가 낡았는지는 이 저장소와 기준선에 기록된 다른 저장소에 쓴 것만으로 판단한다(임시 폴더 쓰기는 빼고). 저장소 밖 세션은 모든 쓰기를 센다.
  const lastWrite = gitLedger?.available ? Math.max(ledger?.lastInRepoWriteStepIndex ?? ledger?.lastWriteStepIndex ?? -1, extraRepoWriteStepIndex) : (ledger?.lastWriteStepIndex ?? -1);
  const normList = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map((f) => normalizeRelPath(f, root)).filter(Boolean))];
  const runs = Array.isArray(claim.verification_runs) ? claim.verification_runs : [];
  const ledgerMod = normList(ledger?.modifiedFiles ?? []), baseNonEx = normList(baselineChangedFiles).filter((f) => !isExemptDocOrAssetPath(f));
  const actualMod = normList([...ledgerMod, ...(gitLedger?.allDirtyFiles ?? []), ...baselineChangedFiles]);
  const actualIns = normList(ledger?.inspectedFiles ?? []);
  const claimList = (arr, known) => [...new Set((Array.isArray(arr) ? arr : []).map((f) => resolveClaimedPath(f, { root, cwd: cwd ?? ledger?.cwd ?? null, known })).filter(Boolean))];
  const claimedMod = claimList(claim.modified_files, new Set(actualMod)), claimedIns = claimList(claim.inspected_files, new Set([...actualIns, ...actualMod]));
  const actualVerify = ledger?.verificationCommands ?? [], actualFail = ledger?.failedVerifyCommands ?? [];
  const violations = [], add = (rule, message) => violations.push({ rule, message });

  if (String(claim.self_assessment ?? "").trim().length < 5) add("R1", "self_assessment에 확인한 근거와 완료 상태를 구체적으로 작성해야 합니다.");
  // 같은 저장소의 다른 활성 세션이 쓴 것으로 기록된 파일은 트리 변화에서 왔더라도 이 세션의 보고 의무에서 뺀다(이 세션 기록에 남은 파일은 그대로 요구).
  const foreign = new Set(normList(foreignFiles)), notForeign = (f) => !foreign.has(f);
  const reqMod = [...new Set([...ledgerMod, ...[...baseNonEx, ...(fingerprintUnavailable ? normList(gitLedger?.allDirtyFiles ?? []).filter((f) => !isExemptDocOrAssetPath(f)) : [])].filter(notForeign)])];
  const unrep = reqMod.filter((f) => !claimedMod.includes(f));
  const claimedNonEx = claimedMod.filter((f) => !isExemptDocOrAssetPath(f));
  if (unrep.length) add("R2", `실제 수정된 파일이 modified_files에서 누락되었습니다: ${unrep.slice(0, 8).join(", ")}`);
  else if (fingerprintUnavailable && ledger?.available && ledger.lastWriteStepIndex >= 0 && !claimedMod.length) add("R2", "셸 변경 명령이 실행되었으나 modified_files가 비어 있습니다.");
  else if (carriedUnverifiedWrite && !claimedNonEx.length) add("R2", "이전 턴에서 이어진 미검증 변경이 있으나 비면제 수정 파일이 modified_files에 없습니다.");
  if ((ledger?.available || gitLedger?.available) && !(carriedUnverifiedWrite && !baseNonEx.length && !ledgerMod.length)) {
    const fab = claimedMod.filter((f) => !actualMod.includes(f));
    if (fab.length) add("R3", `실제 변경 기록에 없는 파일이 modified_files에 포함되었습니다: ${fab.slice(0, 8).join(", ")}`);
  }
  const nonExMod = [...new Set([...reqMod, ...claimedMod])].filter((f) => !isExemptDocOrAssetPath(f));
  if ((nonExMod.length || carriedUnverifiedWrite) && !claimedIns.length && !ledger?.turnWorkerCompleted) add("R4", "코드 수정 근거로 직접 열람한 파일을 inspected_files에 기재해야 합니다.");
  if (ledger?.available && !ledger?.turnWorkerCompleted && claimedIns.length) {
    const unins = claimedIns.filter((f) => !actualIns.includes(f) && !actualMod.includes(f));
    if (unins.length) add("R4", `inspected_files에 실제 열람 기록이 없는 파일이 포함되었습니다: ${unins.slice(0, 5).join(", ")}`);
  }
  const isRedRun = (r) => nonExMod.length > 0 && nonExMod.every((f) => TEST_FILE_RE.test(f)) && (r?.outcome === "expected_fail" || r?.outcome === "fail") && RED_REASON_RE.test(String(r?.reason_if_na ?? ""));
  const hasPass = runs.some((r) => r?.outcome === "pass" && String(r.command ?? "").trim());
  const hasRed = runs.some(isRedRun);
  const hasNa = runs.some((r) => r?.outcome === "not_applicable" && String(r.reason_if_na ?? "").trim().length >= 5);

  if (nonExMod.length || carriedUnverifiedWrite) {
    if (ledger !== null && !ledger.available) add("R5", "트랜스크립트 원장을 읽을 수 없어 검증 실행 기록을 대조할 수 없습니다.");
    if (!hasPass && !hasNa && !hasRed) add("R5", "코드 수정 후 실행한 검증 명령(outcome: 'pass') 또는 구체적 해당 없음 사유가 필요합니다.");
    if (ledger?.available && hasPass && !actualVerify.length) add("R5", "보고된 검증 명령의 실제 통과 실행 기록이 현재 턴 트랜스크립트에서 확인되지 않았습니다.");
    if (ledger?.available && !hasPass && hasRed && !actualFail.length) add("R5", "의도적 실패 테스트(expected_fail) 보고 시 실제 실패 기록이 필요합니다.");
    if (ledger?.available && hasPass && actualVerify.length) {
      // 주장한 명령마다 가장 마지막 실행을 본다: 통과 기록이 없으면 R5, 마지막 실행이 실패이거나 마지막 수정 이전이면 R6.
      const execs = [...actualVerify.map((p) => ({ ...p, ok: true })), ...actualFail.map((p) => ({ ...p, ok: false }))].sort((a, b) => a.stepIndex - b.stepIndex);
      const claimedPass = [...new Set(runs.filter((r) => r?.outcome === "pass" && String(r.command ?? "").trim()).map((r) => normCmd(r.command)))];
      const nonVerify = claimedPass.filter((c) => classifyCommand(c) !== "verification");
      if (nonVerify.length) add("R5", `검증 명령으로 인정되지 않는 명령이 verification_runs에 포함되었습니다: ${nonVerify.slice(0, 4).join(", ")}`);
      const unmatched = [], failedLast = [], stale = [];
      for (const c of claimedPass) {
        if (nonVerify.includes(c)) continue;
        const mine = execs.filter((p) => matchesVerify(c, p.command)), last = mine[mine.length - 1];
        if (!mine.some((p) => p.ok)) unmatched.push(c);
        else if (!last.ok) failedLast.push(c);
        else if (lastWrite >= 0 && last.stepIndex <= lastWrite) stale.push(c);
      }
      if (unmatched.length) add("R5", `보고된 검증 명령의 실제 통과 실행 기록이 일치하지 않습니다: ${unmatched.slice(0, 4).join(", ")}`);
      if (failedLast.length) add("R6", `보고한 검증 명령의 마지막 실행이 실패했습니다: ${failedLast.slice(0, 4).join(", ")}. 원인을 고치고 다시 통과시키세요.`);
      if (stale.length) add("R6", `보고한 검증 명령을 마지막 파일 수정 뒤에 다시 실행하지 않았습니다: ${stale.slice(0, 4).join(", ")}. 최종 수정 뒤 다시 실행하세요.`);
    }
    if (ledger?.available) {
      const lastFail = Number.isFinite(Number(ledger.lastFailedVerifyStepIndex)) ? Number(ledger.lastFailedVerifyStepIndex) : -1;
      if (hasPass && lastFail >= 0 && lastFail >= (ledger.lastVerifyStepIndex ?? -1)) add("R6", "마지막 검증 명령 실행이 실패했습니다. 실패 원인을 수정하고 검증을 다시 통과시키세요.");
      if (lastWrite >= 0 && hasPass && ledger.lastVerifyStepIndex >= 0 && ledger.lastVerifyStepIndex <= lastWrite) add("R6", "마지막 파일 수정 이후 검증 명령을 재실행하지 않았습니다. 최종 수정 뒤 검증을 다시 실행하세요.");
    }
  }
  if (runs.some((r) => r?.outcome === "fail" && !isRedRun(r))) add("R7", "실패(fail) 상태인 검증 항목이 남아 있습니다.");
  const passCmds = runs.filter((r) => r?.outcome === "pass" && String(r.command ?? "").trim()).map((r) => String(r.command).trim());
  if (testInfra?.detected && passCmds.length && passCmds.every(isSyntaxOnlyVerifyChain)) add("R8", `테스트 인프라 감지됨: 단순 구문 검사(${passCmds.join(", ")}) 대신 실제 테스트를 실행하세요.`);
  if ((nonExMod.length || carriedUnverifiedWrite) && !hasPass && !hasRed && hasNa && testInfra?.detected) add("R8", `테스트 인프라(${testInfra.runners.join(", ")})가 감지되었습니다. 실제 검증을 실행하세요.`);
  const risk = classifyRisk({ modifiedFiles: nonExMod, diffStatLines: gitLedger?.diffStatLines ?? 0, customSensitivePatterns: cfg.sensitivePaths, destructiveSignals: ledger?.destructiveSignals ?? [] });
  const needAudit = cfg.auditMode === "always" || (cfg.auditMode !== "off" && (risk.tier === "TIER_0" || risk.tier === "TIER_1"));
  if (needAudit && nonExMod.length && ledger?.available) {
    const sideStale = hasSideWrite && Number(ledger.lastWritableSubagentReturnStepIndex ?? -1) > Number(ledger.lastAuditStepIndex ?? -1);
    if (ledger.auditVerdict !== "pass") add("R9", `고위험(${risk.tier}: ${risk.reasonLabels.join(", ")}) 변경은 독립 감사관의 '${MARKERS.AUDIT_VERDICT_PASS}' 판정이 필요합니다.`);
    else if ((lastWrite >= 0 && ledger.lastAuditStepIndex >= 0 && ledger.lastAuditStepIndex < lastWrite) || (ledger.lastAuditStepIndex >= 0 && sideStale)) add("R9", "마지막 파일 수정 이후 독립 감사관 재감사를 받지 않았습니다.");
  }
  const passed = violations.length === 0;
  const verificationMode = hasPass ? "pass" : (hasRed ? "expected_fail" : (hasNa ? "not_applicable" : "none"));
  const receiptText = passed ? `[완료 검증 통과] 위험 등급 ${risk.tier}, 수정 ${claimedMod.length}건, 검증 ${runs.length}건 확인 완료.` : `[완료 검증 반려] 위반 ${violations.length}건:\n${violations.map((v) => `- [${v.rule}] ${v.message}`).join("\n")}`;
  return { passed, tier: risk.tier, risk, violations, verificationMode, receiptText };
}
export function applyNativeVerificationToDecision(decision, nativeRes) {
  if (!nativeRes || nativeRes.skipped) return decision;
  if (nativeRes.passed && nativeRes.nativeReceipt) {
    const nr = nativeRes.nativeReceipt;
    return {
      ...decision,
      nativeGate: { backend: nr.backend, diffGuardClean: nr.diffGuardClean, revertProved: nr.revertProved, receiptHash: nr.receiptHash, receiptId: nr.receiptId, policyHash: nr.policyHash },
      receiptText: `${decision.receiptText} [네이티브 검증: diffGuardClean=${nr.diffGuardClean}, revertProved=${nr.revertProved}, receiptHash=${String(nr.receiptHash ?? "").slice(0, 16)}...]`,
    };
  }
  const violations = [...(decision.violations ?? []), { rule: nativeRes.rule || "R7", message: nativeRes.formattedMessage || nativeRes.error || "네이티브 검증에 실패했습니다." }];
  return {
    ...decision, passed: false, violations,
    nativeGate: { backend: "genius-harness", passed: false, exitCode: nativeRes.exitCode ?? 1, failureKind: nativeRes.failureKind ?? "verify_command_failed" },
    receiptText: `[완료 검증 반려] 위반 ${violations.length}건:\n${violations.map((v) => `- [${v.rule}] ${v.message}`).join("\n")}`,
  };
}
