// ulw-dag 계층 2: 차세대 통합 작업 지휘 엔진(실시간 출발선, 기준선 대조, genius 실물 검문, 타사 교차 검수, 새 출발 복구, 부분 재실행, 2단계 무손실 요약)
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanGitEnv, computeWorkspaceKey, defaultDataDir, ensureDir, hasUnsafePathSymlink,
  openNoFollowRead, readJsonSafe, readProcessStartTicks, resolveGitRootFast, runSubprocessAsync,
  safeParseJson, sha256, writeFileAtomic, writeJsonAtomic,
} from "../core/io.mjs";
import { isSquadOffAllowedAction, SQUAD_DISABLED, squadCliAction } from "../governance/constants.mjs";
import { isSensitivePath } from "../governance/decide-gate.mjs";
import { isSquadDisabled } from "../governance/fact-ledger.mjs";
import {
  probeNativeQuotaAsync, resolveNativeHarnessBinary, runNativeVerifyAsync,
} from "../governance/native-harness.mjs";
import {
  ALLOWED_MODEL_IDS, assignModelForNode, buildWorkerDirectivePrompt,
  decideExecutionTopology, escalateAssignment, FIVE_MODELS, readPstackSheets, selectCrossFamilyReviewers,
} from "./router.mjs";
import {
  deleteGraphTemplate, listGraphTemplates, loadGraphTemplate, saveGraphTemplate,
} from "./library.mjs";
import { detectAvailableRunners, runExternalWorker } from "./runners.mjs";
import {
  drainControlWithRejected, enqueueControl, readEventsSince, readLiveness, runPaths,
  waitForRun, writeDone, writeHeartbeat,
} from "./control.mjs";
import {
  buildReviewInput, decideReviewOutcome, findingFingerprint, parseReviewerOutput,
  planReviewRepairs, REVIEW_LIMITS, verifyFindings,
} from "./review.mjs";
import {
  criteriaDigest, normalizeCriteria, parseCriteriaOutput, planExtension,
  renderCriteriaPrompt, runCriteriaChecks, settleCriteria,
} from "./criteria.mjs";
import {
  archiveWorktreeArtifacts, assertSafeId, cleanupRunGitState, cleanupSiblingWorktree, DEFAULT_PROTECTED_TEST_GLOBS,
  inspectAndScrubWorktreeScope, provisionReviewWorktree, provisionSiblingWorktree, runGitIsolated, safeNodeDirSlug,
  sealWorktreeToCommit, SingleMergeQueue, validateExclusiveWriteScopes,
} from "./worktree.mjs";

// squad 비용 잠금: 모델을 부르는 모든 실행 진입점은 이 판정을 먼저 통과한다(입구의 훅·서버 검사와 별개로).
function squadLock(repoRoot, env) {
  return isSquadDisabled([repoRoot, process.cwd()], env) ? { ...SQUAD_DISABLED } : null;
}

export const RUN_LIMITS = Object.freeze({
  maxExtendRounds: 2,
  maxReviewRepairRounds: 2,
  maxOuterIterations: 5,
});

export function nextPhase(state, signal = {}) {
  if (signal?.cancelled) {
    return { phase: "done", reason: "cancelled" };
  }
  const phase = String(state?.phase ?? "planning");
  const rounds = state?.rounds ?? {};
  const extendRounds = Number(rounds.extend ?? 0);
  const reviewRepairRounds = Number(rounds.reviewRepair ?? 0);
  const outer = Number(rounds.outer ?? 0);

  if (phase === "planning") {
    return signal?.planValid
      ? { phase: "executing", reason: "plan_valid" }
      : { phase: "done", reason: "failed" };
  }
  if (phase === "executing") {
    if (signal?.hasFailedNode) {
      return { phase: "done", reason: "failed" };
    }
    return signal?.hasCriteria
      ? { phase: "checking_criteria", reason: "all_nodes_merged" }
      : { phase: "reviewing", reason: "all_nodes_merged" };
  }
  if (phase === "checking_criteria") {
    if (signal?.hasUnmet) {
      if (extendRounds < RUN_LIMITS.maxExtendRounds && outer < RUN_LIMITS.maxOuterIterations) {
        return { phase: "extending", reason: "criteria_unmet" };
      }
      return { phase: "done", reason: "criteria_unmet" };
    }
    return { phase: "reviewing", reason: "criteria_met" };
  }
  if (phase === "extending") {
    return { phase: "executing", reason: "extension_planned" };
  }
  if (phase === "reviewing") {
    const v = String(signal?.verdict ?? "").toUpperCase();
    if (v === "PASS" || v === "PASS_WITH_NOTES") {
      return { phase: "landing", reason: "review_passed" };
    }
    if (v === "INCONCLUSIVE" || v === "ERROR") {
      return { phase: "done", reason: "review_rejected" };
    }
    if (v === "ISSUES") {
      if (reviewRepairRounds < RUN_LIMITS.maxReviewRepairRounds && outer < RUN_LIMITS.maxOuterIterations) {
        return { phase: "repairing", reason: "review_issues" };
      }
      return { phase: "done", reason: "review_rejected" };
    }
    return { phase: "done", reason: "review_rejected" };
  }
  if (phase === "repairing") {
    return { phase: "executing", reason: "repair_planned" };
  }
  if (phase === "landing") {
    return signal?.landedOk !== false
      ? { phase: "done", reason: "completed" }
      : { phase: "done", reason: "failed" };
  }
  return { phase: "done", reason: "completed" };
}

export const DEFAULT_RUNNER_CONCURRENCY = Object.freeze({
  codex: 2,
  claude: 2,
  pi: 4,
  agy: 3,
});

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MAX_ROOT_CAUSE_CHARS = 500;
const RE_LINE_COL = /:\d+(?::\d+)?/g;
const RE_HEX_TOKEN = /\b[0-9a-f]{7,40}\b/g;
const RE_TMP_PATH = /\/tmp\/[^\s:"]+/g;
const RE_BUILTIN_TEST_FILE = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const RE_BUILTIN_REWARD_HACK = /\b(?:test|it|describe|t)\s*\.\s*(?:skip|only|todo)\s*\(|\{\s*skip\s*:\s*true\b/;

async function restoreWorktreeToBase(worktreePath, baseSha, env = process.env) {
  await runGitIsolated(worktreePath, ["reset", "--hard", baseSha], { env });
  await runGitIsolated(worktreePath, ["clean", "-fd"], { env });
}

async function snapshotLiveRepo(repoRoot, env = process.env) {
  const spec = ["--", ".", ":(exclude).hstack", ":(exclude).harness"];
  const nulList = async (args) => (await runGitIsolated(repoRoot, args, { env })).stdout.split("\0").filter(Boolean);
  const head = (await runGitIsolated(repoRoot, ["rev-parse", "HEAD"], { env })).stdout;
  const status = (await runGitIsolated(repoRoot, ["status", "--porcelain", "-z", "-uall", ...spec], { env })).stdout;
  const changed = [...new Set([
    ...await nulList(["diff", "HEAD", "--name-only", "-z", ...spec]),
    ...await nulList(["ls-files", "--others", "--exclude-standard", "-z", ...spec]),
  ])].filter((rel) => existsSync(join(repoRoot, rel)));
  const blobs = changed.length ? (await runGitIsolated(repoRoot, ["hash-object", "--stdin-paths"], { env, input: `${changed.join("\n")}\n` })).stdout : "";
  return sha256([head, status, changed.join("\0"), blobs].join("\n---\n"));
}

async function runBuiltinFallbackVerifyAsync({
  worktreePath,
  verifyCmd,
  baseSha,
  baselineSignatures = [],
  env = process.env,
  signal,
} = {}) {
  // 1. 검증 전 보상 해킹 Diff 스캔 (추가 줄 및 신규 테스트 파일에서 skip/only/todo 주입 탐지)
  const diffRes = await runGitIsolated(worktreePath, ["diff", baseSha], { env });
  const addedLines = String(diffRes.stdout || "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"));
  let hackDetected = addedLines.some((line) => RE_BUILTIN_REWARD_HACK.test(line.slice(1)));

  if (!hackDetected) {
    const untrackedRes = await runGitIsolated(worktreePath, ["ls-files", "--others", "--exclude-standard"], { env });
    const untrackedFiles = String(untrackedRes.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const rel of untrackedFiles) {
      if (!RE_BUILTIN_TEST_FILE.test(rel)) continue;
      const content = openNoFollowRead(join(worktreePath, rel), 256 * 1024);
      if (content !== null && RE_BUILTIN_REWARD_HACK.test(content)) {
        hackDetected = true;
        break;
      }
    }
  }

  if (hackDetected) {
    await restoreWorktreeToBase(worktreePath, baseSha, env);
    return {
      passed: false,
      failureKind: "reward_hacking_detected",
      error: "테스트 건너뛰기/단독 실행 눈속임 주입 적발",
    };
  }

  // 2. 검증 전 작업방 트리 스냅샷 기록
  const preStatus = (await runGitIsolated(worktreePath, ["status", "--porcelain"], { env })).stdout;
  const preDiff = String(diffRes.stdout || "");
  const preSnap = sha256(`${preStatus}\n---\n${preDiff}`);

  // 3. 검증 명령 실행
  const childEnv = cleanGitEnv(env);
  delete childEnv.NODE_TEST_CONTEXT;
  const cmdRes = await runSubprocessAsync("sh", ["-c", verifyCmd], {
    cwd: worktreePath,
    env: childEnv,
    timeout: 120_000,
    signal,
  });

  // 4. 검증 후 트리 불변(Exit 86 동등) 확인
  const postStatus = (await runGitIsolated(worktreePath, ["status", "--porcelain"], { env })).stdout;
  const postDiff = (await runGitIsolated(worktreePath, ["diff", baseSha], { env })).stdout;
  const postSnap = sha256(`${postStatus}\n---\n${postDiff}`);
  if (preSnap !== postSnap || cmdRes.status === 86) {
    await restoreWorktreeToBase(worktreePath, baseSha, env);
    return {
      passed: false,
      failureKind: "tree_mutated_exit_86",
      error: "검증 실행 중 작업방 파일 오염 감지(Exit 86)",
    };
  }

  // 5. 명령 실패 및 기준선 면제 판정
  if (cmdRes.error || cmdRes.signal || cmdRes.status !== 0) {
    const errText = (cmdRes.stderr || cmdRes.stdout || `exit=${cmdRes.status}`).slice(0, 600);
    if (isBaselineFailure(`${cmdRes.stdout || ""}\n${cmdRes.stderr || ""}`, baselineSignatures)) {
      return { passed: true };
    }
    return {
      passed: false,
      failureKind: "verify_command_failed",
      error: errText,
    };
  }
  return { passed: true };
}

function canonicalJson(val) {
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(",")}]`;
  if (val && typeof val === "object") {
    const keys = Object.keys(val).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(",")}}`;
  }
  return JSON.stringify(val);
}

export function computeNodeMerkleKey(node, upstreamDigests = {}) {
  // loadSkills는 의도적으로 지문에서 제외(스킬 편집만으로 기완료 노드 무효화 방지)
  return sha256(canonicalJson({
    id: node.id,
    role: node.role || "build",
    category: node.category || "unspecified-high",
    prompt: String(node.prompt ?? ""),
    writeScope: [...(node.writeScope ?? [])].sort(),
    readScope: [...(node.readScope ?? [])].sort(),
    verifyCmd: String(node.verifyCmd ?? ""),
    allowTestMutation: Boolean(node.allowTestMutation),
    upstreamDigests,
  }));
}

export function normalizeErrorSignature(errorText, errorClass = "verify_failure") {
  const norm = String(errorText ?? "")
    .replace(RE_TMP_PATH, "<TMP>")
    .replace(RE_LINE_COL, ":<LOC>")
    .replace(RE_HEX_TOKEN, "<HASH>")
    .replace(/\s+/g, " ")
    .trim();
  const digest = sha256(`${errorClass}::${norm}`).slice(0, 16);
  return { errorClass, normalizedText: norm.slice(0, 240), hash: digest };
}

function truncateChars(str, maxChars = MAX_ROOT_CAUSE_CHARS) {
  const s = String(str ?? "").trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 3))}...`;
}

export function decideRepairStrategy({
  failureKind = "verify_command_failed",
  errorText = "",
  currentTree = "",
  treeHistory = [],
  sigCounts = {},
  repairRound = 0,
  maxRepairRounds = 3,
  originalGoal = "",
} = {}) {
  const sig = normalizeErrorSignature(errorText, failureKind);
  const nextCount = (sigCounts[sig.hash] ?? 0) + 1;
  const rootCause = truncateChars(errorText || failureKind, MAX_ROOT_CAUSE_CHARS);

  if (repairRound >= maxRepairRounds) {
    return {
      action: "escalate",
      reason: `max_repair_rounds_exhausted(${maxRepairRounds})`,
      signature: sig,
      nextSigCount: nextCount,
      rootCause,
      forbiddenScenario: "",
      prompt: "",
    };
  }

  const nextHist = currentTree ? [...treeHistory, currentTree] : [...treeHistory];
  const n = nextHist.length;
  const isOscillation = n >= 3 && nextHist[n - 1] === nextHist[n - 3] && nextHist[n - 1] !== nextHist[n - 2];

  let cleanSlateReason = null;
  let forbiddenScenario = "";
  if (failureKind === "reward_hacking_detected" || failureKind === "revert_proof_failed") {
    cleanSlateReason = "reward_hacking_or_tautological_test";
    forbiddenScenario = "테스트 건너뛰기(.skip/.only), 단언문 삭제·약화, 보호 점검 파일 수정, 가짜 통과 테스트 작성 금지.";
  } else if (failureKind === "tree_mutated_exit_86") {
    cleanSlateReason = "tree_mutated_during_verify_exit_86";
    forbiddenScenario = "검증 명령 실행 도중 추적 파일이나 작업 폴더를 변경하는 부작용 코드를 남기지 말 것.";
  } else if (failureKind === "scope_violation") {
    cleanSlateReason = "write_scope_violation";
    forbiddenScenario = "할당된 writeScope 바깥의 파일이나 보호 경로를 절대 수정하지 말 것.";
  } else if (isOscillation) {
    cleanSlateReason = "aba_tree_oscillation";
    forbiddenScenario = "이전 실패 상태로 되돌아가는 앞뒤 진동(A->B->A) 편집 경로를 폐기하고 근본 원인부터 다시 설계할 것.";
  } else if (nextCount >= 2) {
    cleanSlateReason = "identical_error_repeated_twice";
    forbiddenScenario = `동일 오류(${sig.errorClass}:${sig.hash})를 두 번 재현한 이전 접근법을 전면 폐기하고 다른 해법으로 처음부터 구현할 것.`;
  }

  if (cleanSlateReason) {
    const prompt = [
      `[새 출발 복구(Clean-Slate Discard) 라운드 ${repairRound + 1}/${maxRepairRounds} — 사유: ${cleanSlateReason}]`,
      "[원래 목표]",
      String(originalGoal || "").trim(),
      "",
      "[핵심 실패 원인 (500자 이내)]",
      rootCause,
      "",
      "[금지 경로]",
      forbiddenScenario,
    ].join("\n");
    return {
      action: "clean_slate",
      reason: cleanSlateReason,
      signature: sig,
      nextSigCount: nextCount,
      rootCause,
      forbiddenScenario,
      prompt,
    };
  }

  const prompt = [
    `[제자리 수리 라운드 ${repairRound + 1}/${maxRepairRounds}]`,
    `오류 분류: ${sig.errorClass} (${sig.hash})`,
    `요약: ${rootCause}`,
    "테스트를 건너뛰거나 단언문을 약화하지 말고 근본 원인을 수정한 뒤 검증을 통과하라.",
  ].join("\n");
  return {
    action: "in_place",
    reason: "first_local_failure",
    signature: sig,
    nextSigCount: nextCount,
    rootCause,
    forbiddenScenario: "",
    prompt,
  };
}

function failureSignatures(text) {
  const combined = String(text ?? "").trim();
  const failLines = combined.split(/\r?\n/).filter((l) => /(?:FAIL|not ok|AssertionError|Error:|✗|✖)/i.test(l));
  return [...new Set((failLines.length ? failLines : [combined.slice(0, 240)]).map((l) => normalizeErrorSignature(l, "baseline_failure").hash))];
}

function isBaselineFailure(text, baselineSignatures = []) {
  const sigs = failureSignatures(text);
  return Array.isArray(baselineSignatures) && sigs.length > 0 && sigs.every((h) => baselineSignatures.includes(h));
}

// --- 착수 전 기존 실패 기준선 기록 ---
export async function captureBaselineFailures({ repoRoot, baselineVerifyCmd = "", env = process.env } = {}) {
  const cmd = String(baselineVerifyCmd ?? "").trim();
  if (!cmd) return { captured: false, passed: true, signatures: [], exitCode: 0, outputSnippet: "" };
  const childEnv = cleanGitEnv(env);
  delete childEnv.NODE_TEST_CONTEXT;
  const res = await runSubprocessAsync("sh", ["-c", cmd], { cwd: resolve(repoRoot), env: childEnv, timeout: 120_000 });
  const ok = !res.error && !res.signal && res.status === 0;
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
  if (ok) return { captured: true, passed: true, signatures: [], exitCode: 0, outputSnippet: combined.slice(0, 400) };
  return {
    captured: true,
    passed: false,
    signatures: failureSignatures(combined),
    exitCode: res.status ?? 1,
    outputSnippet: combined.slice(0, 600),
  };
}

// --- 인용 스팬 실재 검증 + 2단계 무손실 대량 요약 (48개 제한 없음) ---
export function verifyCitationSpans(repoRoot, citations = []) {
  const root = resolve(repoRoot);
  const verified = [];
  const forged = [];
  const lineCache = new Map();

  for (const cite of Array.isArray(citations) ? citations : []) {
    const rawPath = String(cite?.path ?? "").trim().replace(/\\/g, "/");
    const startLine = Number(cite?.startLine ?? 1);
    const endLine = Number(cite?.endLine ?? startLine);
    if (!rawPath || isAbsolute(rawPath) || rawPath.startsWith("..") || /(?:^|\/)\.\.(?:\/|$)/.test(rawPath)) {
      forged.push({ ...cite, reason: "invalid_relative_path" });
      continue;
    }
    const abs = join(root, rawPath);
    if (hasUnsafePathSymlink(abs) || !existsSync(abs)) {
      forged.push({ ...cite, reason: "file_not_found" });
      continue;
    }
    let lines = lineCache.get(abs);
    if (!lines) {
      const content = openNoFollowRead(abs, 4 * 1024 * 1024);
      if (content === null) {
        forged.push({ ...cite, reason: "unreadable_or_symlink" });
        continue;
      }
      lines = content.length === 0 ? [] : content.replace(/\r?\n$/, "").split(/\r?\n/);
      lineCache.set(abs, lines);
    }
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine || endLine > lines.length) {
      forged.push({ ...cite, actualLines: lines.length, reason: "line_range_out_of_bounds" });
      continue;
    }
    const snippet = lines.slice(startLine - 1, endLine).join("\n");
    verified.push({ ...cite, actualLines: lines.length, sha256: sha256(snippet).slice(0, 16) });
  }
  return { ok: forged.length === 0, verified, forged };
}

export async function runTwoStageLosslessSynthesis({
  repoRoot,
  shards = [],
  clusterSize = 12,
  confidentialMode = false,
  env = process.env,
  customExecutor = null,
} = {}) {
  const locked = squadLock(repoRoot, env);
  if (locked) return locked;
  const list = Array.isArray(shards) ? shards : [];
  if (!list.length) return { ok: false, code: "ERR_SYNTHESIS_EMPTY", error: "취합할 조사 샤드가 없습니다." };
  const cap = Math.max(2, Number(clusterSize) || 12);

  // 1. 전 샤드 인용 스팬 실재 검증 및 기대 명단 봉인 (48개 제한 없음)
  const expectedRoster = [];
  const allClaims = [];
  const allFailures = [];
  const forgedCitations = [];

  for (const shard of list) {
    const sid = String(shard?.shardId ?? shard?.id ?? "");
    if (!sid) return { ok: false, code: "ERR_SYNTHESIS_SCHEMA", error: "모든 샤드에 shardId가 필요합니다." };
    expectedRoster.push(sid);
    const claimCitations = (shard.claims ?? []).flatMap((c) => (Array.isArray(c?.citations) ? c.citations : []));
    const citeCheck = verifyCitationSpans(repoRoot, [...(shard.citations ?? []), ...claimCitations]);
    if (!citeCheck.ok) forgedCitations.push(...citeCheck.forged.map((f) => ({ shardId: sid, ...f })));
    for (const c of shard.claims ?? []) {
      allClaims.push({
        shardId: sid,
        claimId: String(c.claimId || `${sid}:${allClaims.length + 1}`),
        text: String(c.text ?? ""),
        disposition: c.disposition || "retained",
        citations: c.citations ?? [],
      });
    }
    for (const f of shard.failures ?? []) {
      allFailures.push({ shardId: sid, ...f });
    }
  }

  if (forgedCitations.length > 0) {
    return {
      ok: false,
      code: "ERR_FORGED_CITATION",
      error: `실재하지 않는 파일 또는 줄 번호 인용 ${forgedCitations.length}건을 차단했습니다.`,
      forgedCitations,
    };
  }

  // 2. 1단계 중간 묶음 요약 (Gemini 4 Neon @high 또는 기밀/가용 실행기 병렬 실행)
  const availableRunners = detectAvailableRunners(env);
  const readOnlyRunners = Object.fromEntries(
    Object.entries(availableRunners).map(([k, v]) => [k, k === "agy" ? { ...v, available: false } : v]),
  );
  const hasReadOnlyRunner = Object.values(readOnlyRunners).some((r) => r?.available);
  const neonRoute = assignModelForNode({
    category: "review-wide",
    role: "review-wide",
    estimatedContextTokens: 300_000,
    confidentialMode: Boolean(confidentialMode),
    availableRunners: readOnlyRunners,
  });
  const canInvokeStage1 = typeof customExecutor === "function" || (hasReadOnlyRunner && neonRoute.runner !== "agy" && Boolean(readOnlyRunners[neonRoute.runner]?.available));
  const clusters = [];
  for (let i = 0; i < list.length; i += cap) clusters.push(list.slice(i, i + cap));

  const clusterSummaries = await Promise.all(clusters.map(async (group, idx) => {
    const clusterId = `cluster-${idx + 1}`;
    const memberIds = group.map((s) => String(s.shardId ?? s.id));
    const memberClaims = allClaims.filter((c) => memberIds.includes(c.shardId));
    const memberFailures = allFailures.filter((f) => memberIds.includes(f.shardId));
    let summaryText = `묶음 ${idx + 1}(${memberIds.length}개 샤드): 핵심 주장 ${memberClaims.length}건, 보존 실패/예외 ${memberFailures.length}건.`;
    if (canInvokeStage1) {
      const r = await runExternalWorker({
        runner: neonRoute.runner,
        model: neonRoute.model,
        effort: neonRoute.effort,
        prompt: `중간 묶음 요약(${clusterId}): 샤드 ${memberIds.join(", ")}의 주장 ${memberClaims.length}건과 실패 ${memberFailures.length}건을 누락 없이 압축하라.`,
        cwd: repoRoot,
        readOnly: true,
        env,
        customExecutor,
      });
      if (r.ok && r.output) summaryText = r.output;
    }
    return {
      clusterId,
      model: neonRoute.model,
      effort: neonRoute.effort,
      memberShardIds: memberIds,
      claims: memberClaims,
      failures: memberFailures,
      summary: summaryText,
    };
  }));

  // 3. 2단계 최종 종합 (Gemini 4 Carbon @high 또는 기밀/가용 실행기) + 무손실 명단 대조
  const carbonRoute = assignModelForNode({
    category: "synthesize",
    role: "synthesize",
    estimatedContextTokens: 400_000,
    confidentialMode: Boolean(confidentialMode),
    availableRunners: readOnlyRunners,
  });
  const canInvokeStage2 = typeof customExecutor === "function" || (hasReadOnlyRunner && carbonRoute.runner !== "agy" && Boolean(readOnlyRunners[carbonRoute.runner]?.available));
  const coveredShards = new Set(clusterSummaries.flatMap((c) => c.memberShardIds));
  const missingShardIds = expectedRoster.filter((id) => !coveredShards.has(id));

  // 중복 주장 연결 및 충돌 보존 (절대 삭제 금지)
  const seenByText = new Map();
  const dispositions = [];
  for (const cl of allClaims) {
    const key = cl.text.trim().toLowerCase();
    if (seenByText.has(key)) {
      dispositions.push({ ...cl, disposition: "duplicateOf", duplicateOf: seenByText.get(key) });
    } else {
      seenByText.set(key, cl.claimId);
      dispositions.push({ ...cl, disposition: cl.disposition || "retained" });
    }
  }

  let finalReport = `총 ${expectedRoster.length}개 샤드(${clusterSummaries.length}개 중간 묶음) 무손실 종합 완료. 주장 ${dispositions.length}건(유지 ${dispositions.filter((d) => d.disposition === "retained").length}건, 중복 연결 ${dispositions.filter((d) => d.disposition === "duplicateOf").length}건), 실패·예외 보존 ${allFailures.length}건.`;
  if (canInvokeStage2) {
    const r = await runExternalWorker({
      runner: carbonRoute.runner,
      model: carbonRoute.model,
      effort: carbonRoute.effort,
      prompt: `최종 종합: ${clusterSummaries.length}개 중간 묶음 요약을 근거 누락 없이 통합 보고서로 작성하라.`,
      cwd: repoRoot,
      readOnly: true,
      env,
      customExecutor,
    });
    if (r.ok && r.output) finalReport = r.output;
  }

  return {
    ok: missingShardIds.length === 0,
    status: missingShardIds.length === 0 ? "complete" : "partial",
    totalShards: expectedRoster.length,
    clusterCount: clusterSummaries.length,
    stage1Model: neonRoute.model,
    stage2Model: carbonRoute.model,
    missingShardIds,
    retainedClaims: dispositions,
    preservedFailures: allFailures,
    clusterSummaries,
    finalReport,
  };
}

function isStructuredFinding(f) {
  return Boolean(f && typeof f === "object" && (typeof f.quote === "string" || typeof f.path === "string" || typeof f.severity === "string") && !Array.isArray(f.citations));
}

function isLegacyDisputeResult(res) {
  if (!res || res.verdict !== "ISSUES") return false;
  const list = Array.isArray(res.findings) ? res.findings : [];
  if (!list.length) return false;
  return list.every((f) => f && typeof f === "object" && typeof f.quote !== "string" && (Array.isArray(f.citations) || !f.path));
}

// --- 생산자와 다른 회사 모델 교차 검수 + 실제 변경분 기반 근거 검증·재심사·하위 호환 ---
export async function runCrossFamilyReviewGate({
  repoRoot,
  runId,
  producerAssignments = [],
  diffSummary = "",
  changedFiles = [],
  availableRunners = null,
  quotaStatus = null,
  confidentialMode = false,
  env = process.env,
  reviewExecutor = null,
  reviewWorktree = null,
  reviewInput = null,
  reviewInputWide = null,
  reviewRound = 1,
  previousFindings = [],
  reviewerSessions = null,
  singleDeepOnly = false,
  sessionsBaseDir = null,
  signal = null,
  steeringNotes = [],
} = {}) {
  const locked = squadLock(repoRoot, env);
  if (locked) return locked;
  const reviewers = selectCrossFamilyReviewers(producerAssignments, { availableRunners, quotaStatus, confidentialMode });
  const structuredMode = Boolean(reviewWorktree);
  const workCwd = reviewWorktree || repoRoot;
  const nextSessions = { ...(reviewerSessions ?? {}) };

  const buildReviewerSession = (kind, assignment) => {
    if (confidentialMode) return { mode: "none" };
    const prev = nextSessions[kind];
    if (prev && prev.id && prev.runner === assignment.runner && prev.model === assignment.model) {
      return { mode: "resume", id: prev.id, dir: prev.dir ?? null };
    }
    const dir = sessionsBaseDir && assignment.runner === "pi"
      ? join(sessionsBaseDir, `review-${kind}`)
      : null;
    return { mode: "new", id: randomUUID(), dir };
  };

  const normalizeStructuredReturn = (raw, sessionRef = null) => {
    if (typeof raw === "string") {
      const parsed = parseReviewerOutput(raw);
      return { ...parsed, raw, sessionRef };
    }
    if (!raw || typeof raw !== "object") {
      return { verdict: "INCONCLUSIVE", findings: [], resolved: [], unresolved: [], parseError: "빈 심사 응답", sessionRef };
    }
    const v = String(raw.verdict ?? "").trim().toUpperCase();
    return {
      verdict: v || "INCONCLUSIVE",
      findings: Array.isArray(raw.findings) ? raw.findings : [],
      resolved: Array.isArray(raw.resolved) ? raw.resolved : [],
      unresolved: Array.isArray(raw.unresolved) ? raw.unresolved : [],
      ...(raw.parseError ? { parseError: raw.parseError } : {}),
      ...(raw.raw ? { raw: raw.raw } : {}),
      sessionRef: raw.sessionRef ?? sessionRef ?? null,
    };
  };

  const runReviewer = async (kind, assignment, prompt, round, { useSession = false } = {}) => {
    const sess = useSession ? buildReviewerSession(kind, assignment) : null;
    if (typeof reviewExecutor === "function") {
      const callArgs = structuredMode
        ? {
          kind,
          assignment,
          prompt,
          round,
          reviewRound,
          cwd: workCwd,
          worktree: workCwd,
          reviewInput,
          changedFiles,
          diffSummary: diffSummary || reviewInput?.stat || "",
          session: sess,
        }
        : { kind, assignment, prompt, round, changedFiles, diffSummary };
      const raw = await reviewExecutor(callArgs);
      const res = structuredMode ? normalizeStructuredReturn(raw, raw?.sessionRef ?? (sess && sess.mode !== "none" ? { runner: assignment.runner, model: assignment.model, id: sess.id, dir: sess.dir ?? null } : null)) : raw;
      if (structuredMode && res.sessionRef?.id) {
        nextSessions[kind] = { ...res.sessionRef, runner: res.sessionRef.runner || assignment.runner, model: assignment.model };
      }
      return res;
    }

    const r = await runExternalWorker({
      runner: assignment.runner,
      model: assignment.model,
      effort: assignment.effort,
      prompt,
      cwd: workCwd,
      runId,
      nodeId: `review-${kind}-r${reviewRound}-${round}`,
      readOnly: true,
      session: structuredMode ? sess : null,
      signal,
      env,
    });
    const text = r.output || r.rawStderr || "";
    if (!r.ok) {
      return { verdict: "ERROR", findings: [{ summary: `검수자 실행 실패(${r.failureKind || "worker_failed"}): ${text.slice(0, 400)}`, evidenceVerified: false }], raw: text, sessionRef: r.sessionRef ?? null };
    }
    if (structuredMode) {
      let parsed = parseReviewerOutput(text);
      let finalSessRef = r.sessionRef ?? null;
      if (parsed.parseError) {
        // JSON 블록이 없거나 해석 실패 시 형식만 1회 재요청
        const retryPrompt = `${prompt}\n\n[형식 재요청] 마지막에 반드시 유효한 JSON 코드 블록({"verdict":"PASS"|"ISSUES","findings":[...],"resolved":[...],"unresolved":[...]})을 출력하라.`;
        const retryRes = await runExternalWorker({
          runner: assignment.runner,
          model: assignment.model,
          effort: assignment.effort,
          prompt: retryPrompt,
          cwd: workCwd,
          runId,
          nodeId: `review-${kind}-r${reviewRound}-${round}-fmt`,
          readOnly: true,
          session: finalSessRef?.id && !confidentialMode ? { mode: "resume", id: finalSessRef.id, dir: finalSessRef.dir ?? null } : null,
          signal,
          env,
        });
        if (retryRes.ok) {
          parsed = parseReviewerOutput(retryRes.output || "");
          finalSessRef = retryRes.sessionRef ?? finalSessRef;
        }
      }
      if (finalSessRef?.id) {
        nextSessions[kind] = { ...finalSessRef, runner: finalSessRef.runner || assignment.runner, model: assignment.model };
      }
      return { ...parsed, raw: text, sessionRef: finalSessRef };
    }
    const verdict = [...text.matchAll(/^\s*VERDICT:\s*(PASS|ISSUES)\b/gim)].pop()?.[1]?.toUpperCase()
      ?? text.match(/^\s*(PASS|ISSUES)\b/i)?.[1]?.toUpperCase()
      ?? (/\[감사 판정:\s*반려\]/.test(text) ? "ISSUES" : "ERROR");
    return { verdict, findings: verdict === "PASS" ? [] : [{ summary: text.slice(0, 400), evidenceVerified: false }], raw: text };
  };

  const basePrompt = (lens, activeInput = reviewInput) => {
    if (!structuredMode) {
      return [
        `[교차 검수 (${lens})] 변경 파일: ${changedFiles.join(", ") || "(없음)"}`,
        diffSummary ? `변경 요약:\n${diffSummary.slice(0, 4000)}` : "",
        "실제 파일과 줄 번호 근거로 입증 가능한 결함만 ISSUES로 보고하고, 없으면 PASS로 답하라.",
        "마지막 줄에 반드시 `VERDICT: PASS` 또는 `VERDICT: ISSUES` 중 하나만 적어라.",
      ].filter(Boolean).join("\n");
    }
    const lines = [
      `[교차 검수 라운드 ${reviewRound} (${lens})]`,
      `심사 작업방: ${workCwd}`,
      `변경 파일: ${changedFiles.join(", ") || "(없음)"}`,
    ];
    if (activeInput?.stat) lines.push(`변경 통계:\n${activeInput.stat}`);
    if (activeInput?.fullDiffPath) lines.push(`전체 diff 파일: ${activeInput.fullDiffPath}`);
    if (reviewRound >= 2 && activeInput?.incrementalDiffPath) lines.push(`증분 diff 파일: ${activeInput.incrementalDiffPath}`);
    if (activeInput?.inlineText) lines.push(`변경 diff:\n${activeInput.inlineText}`);
    if (previousFindings.length) {
      lines.push(`이전 라운드 확인 지적(해소 여부를 resolved/unresolved에 표기):\n${JSON.stringify(previousFindings)}`);
    }
    if (steeringNotes.length) {
      lines.push("[사용자가 실행 중에 보낸 방향 조정]", ...steeringNotes.map((s) => `- ${s.text ?? s}`), "[/사용자가 실행 중에 보낸 방향 조정]");
    }
    lines.push(
      "실제 심사 작업방 파일과 줄 번호, 원문 인용(quote)으로 입증 가능한 결함만 보고하라.",
      '답변 마지막에 반드시 ```json\n{"verdict":"PASS"|"ISSUES","findings":[{"id":"F1","severity":"blocker"|"major"|"minor","path":"...","startLine":1,"endLine":1,"quote":"...","summary":"...","suggestedFix":"..."}],"resolved":[],"unresolved":[]}\n``` 형식으로 출력하라.',
    );
    return lines.join("\n");
  };

  if (structuredMode && singleDeepOnly) {
    const deepOnly = await runReviewer("deep", reviewers.deep, basePrompt("깊은 논리·계약 검수"), 1, { useSession: true });
    const verifiedDeep = {
      ...deepOnly,
      findings: verifyFindings(workCwd, deepOnly.findings ?? []),
    };
    const outcome = decideReviewOutcome([verifiedDeep]);
    const ok = outcome.verdict === "PASS" || outcome.verdict === "PASS_WITH_NOTES";
    return {
      ok,
      verdict: outcome.verdict,
      reviewers,
      rounds: [{ round: 1, deep: verifiedDeep, wide: null }],
      adoptedFindings: outcome.verifiedFindings,
      verifiedFindings: outcome.verifiedFindings,
      unverifiedFindings: outcome.unverifiedFindings,
      reviewerSessions: nextSessions,
    };
  }

  const [deepR1, wideR1] = await Promise.all([
    runReviewer("deep", reviewers.deep, basePrompt("깊은 논리·계약 검수", reviewInput), 1, { useSession: structuredMode }),
    runReviewer("wide", reviewers.wide, basePrompt("넓은 영향·회귀 검수", reviewInputWide || reviewInput), 1, { useSession: structuredMode }),
  ]);

  const rounds = [{ round: 1, deep: deepR1, wide: wideR1 }];
  const reviewerError = (...rs) => {
    const failed = rs.filter((x) => x.verdict !== "PASS" && x.verdict !== "ISSUES");
    if (!failed.length) return null;
    const verdict = failed.some((x) => x.verdict === "INCONCLUSIVE") ? "INCONCLUSIVE" : "ERROR";
    return { ok: false, verdict, reviewers, rounds, adoptedFindings: failed.flatMap((x) => x.findings ?? []), verifiedFindings: [], unverifiedFindings: [], reviewerSessions: nextSessions };
  };
  const r1Error = reviewerError(deepR1, wideR1);
  if (r1Error) return r1Error;

  // 신형 구조화 findings 경로: quote가 포함된 지적은 verifyFindings + decideReviewOutcome로 기계 판정
  const hasStructuredFindings = structuredMode && (
    (deepR1.findings ?? []).some(isStructuredFinding) || (wideR1.findings ?? []).some(isStructuredFinding)
  );
  const legacyDispute = structuredMode && !hasStructuredFindings && (
    (deepR1.verdict !== wideR1.verdict) && (isLegacyDisputeResult(deepR1) || isLegacyDisputeResult(wideR1))
  );

  if (structuredMode && !legacyDispute) {
    const verifiedDeep = { ...deepR1, findings: verifyFindings(workCwd, deepR1.findings ?? []) };
    const verifiedWide = { ...wideR1, findings: verifyFindings(workCwd, wideR1.findings ?? []) };
    rounds[0] = { round: 1, deep: verifiedDeep, wide: verifiedWide };
    const outcome = decideReviewOutcome([verifiedDeep, verifiedWide]);
    const ok = outcome.verdict === "PASS" || outcome.verdict === "PASS_WITH_NOTES";
    return {
      ok,
      verdict: outcome.verdict,
      reviewers,
      rounds,
      adoptedFindings: outcome.verifiedFindings,
      verifiedFindings: outcome.verifiedFindings,
      unverifiedFindings: outcome.unverifiedFindings,
      reviewerSessions: nextSessions,
    };
  }

  let finalVerdict = "PASS";
  let adoptedFindings = [];

  if (deepR1.verdict === "PASS" && wideR1.verdict === "PASS") {
    return { ok: true, verdict: "PASS", reviewers, rounds, adoptedFindings: [], verifiedFindings: [], unverifiedFindings: [], reviewerSessions: nextSessions };
  }
  if (deepR1.verdict === "ISSUES" && wideR1.verdict === "ISSUES") {
    adoptedFindings = [...(deepR1.findings ?? []), ...(wideR1.findings ?? [])];
    return { ok: false, verdict: "ISSUES", reviewers, rounds, adoptedFindings, verifiedFindings: adoptedFindings, unverifiedFindings: [], reviewerSessions: nextSessions };
  }

  // 의견 충돌(PASS vs ISSUES) -> 최대 2라운드 근거 대조 자율 판정(구형 호환)
  let curDeep = deepR1;
  let curWide = wideR1;
  for (let debateRound = 1; debateRound <= 2; debateRound++) {
    const challenger = curDeep.verdict === "ISSUES" ? curDeep : curWide;
    const challengerKind = curDeep.verdict === "ISSUES" ? "deep" : "wide";
    const citations = (challenger.findings ?? []).flatMap((f) => f.citations ?? []);
    const citeAudit = citations.length ? verifyCitationSpans(workCwd, citations) : { ok: true, verified: [], forged: [] };
    const debatePrompt = [
      `[근거 대조 토론 ${debateRound}/2라운드]`,
      `상대 검수자(${challengerKind}) 지적 사항: ${JSON.stringify(challenger.findings ?? [])}`,
      `기계 스팬 검증 결과: 유효=${citeAudit.verified.length}건, 허위=${citeAudit.forged.length}건`,
      "실제 코드와 실행 근거로 지적의 진위를 판정하고 최종 PASS 또는 ISSUES를 반환하라.",
      "마지막 줄에 반드시 `VERDICT: PASS` 또는 `VERDICT: ISSUES` 중 하나만 적어라.",
    ].join("\n");
    const [dNext, wNext] = await Promise.all([
      runReviewer("deep", reviewers.deep, debatePrompt, debateRound + 1, { useSession: false }),
      runReviewer("wide", reviewers.wide, debatePrompt, debateRound + 1, { useSession: false }),
    ]);
    rounds.push({ round: debateRound + 1, debateRound, deep: dNext, wide: wNext, citeAudit });
    const debateError = reviewerError(dNext, wNext);
    if (debateError) return debateError;
    curDeep = dNext;
    curWide = wNext;
    if (curDeep.verdict === curWide.verdict) {
      finalVerdict = curDeep.verdict;
      if (finalVerdict === "ISSUES") adoptedFindings = [...(curDeep.findings ?? []), ...(curWide.findings ?? [])];
      return { ok: finalVerdict === "PASS", verdict: finalVerdict, reviewers, rounds, adoptedFindings, verifiedFindings: adoptedFindings, unverifiedFindings: [], resolvedByDebate: true, reviewerSessions: nextSessions };
    }
  }

  // 2라운드 대조 후에도 불일치하면 실제 스팬·재현 증거가 확인된 지적만 채택(근거 없는 추측은 기각)
  const allDisputed = [...(curDeep.findings ?? []), ...(curWide.findings ?? [])];
  const verifiedFindings = allDisputed.filter((f) => {
    if (f?.reproduced === true) return true;
    const c = f?.citations ?? [];
    return c.length > 0 && verifyCitationSpans(workCwd, c).ok;
  });
  finalVerdict = verifiedFindings.length > 0 ? "ISSUES" : "PASS";
  return {
    ok: finalVerdict === "PASS",
    verdict: finalVerdict,
    reviewers,
    rounds,
    adoptedFindings: verifiedFindings,
    verifiedFindings,
    unverifiedFindings: allDisputed.filter((f) => !verifiedFindings.includes(f)),
    resolvedByDebate: true,
    reviewerSessions: nextSessions,
  };
}

// --- 런 영속 저장소 헬퍼 ---
function runStorePaths(repoRoot, runId, dataDir = defaultDataDir()) {
  const safeRun = assertSafeId(runId, "runId");
  const wsKey = computeWorkspaceKey(resolve(repoRoot));
  const dir = join(resolve(dataDir), "ulw", wsKey, "runs", safeRun);
  return {
    wsKey,
    dir,
    statePath: join(dir, "state.json"),
    walPath: join(dir, "events.jsonl"),
    handoffsDir: join(dir, "handoffs"),
  };
}

function appendWalEvent(walPath, seq, type, payload) {
  ensureDir(resolve(walPath, ".."), 0o700);
  appendFileSync(walPath, `${JSON.stringify({ seq, ts: new Date().toISOString(), type, payload })}\n`, { encoding: "utf8", mode: 0o600 });
}

export function loadUlwRunState({ repoRoot = process.cwd(), runId, dataDir = defaultDataDir() } = {}) {
  const root = resolveGitRootFast(repoRoot) || resolve(repoRoot);
  const paths = runStorePaths(root, runId, dataDir);
  return readJsonSafe(paths.statePath, null);
}

// --- 실행 통로별 동시성 세마포어 ---
class ConcurrencyPool {
  constructor(globalLimit = 6, runnerLimits = DEFAULT_RUNNER_CONCURRENCY) {
    this.globalLimit = Math.max(1, Number(globalLimit) || 6);
    this.runnerLimits = { ...DEFAULT_RUNNER_CONCURRENCY, ...(runnerLimits ?? {}) };
    this.globalActive = 0;
    this.runnerActive = Object.create(null);
  }
  canAcquire(runner) {
    const rLim = Math.max(1, Number(this.runnerLimits[runner] ?? 2));
    return this.globalActive < this.globalLimit && (this.runnerActive[runner] ?? 0) < rLim;
  }
  acquire(runner) {
    this.globalActive++;
    this.runnerActive[runner] = (this.runnerActive[runner] ?? 0) + 1;
  }
  release(runner) {
    this.globalActive = Math.max(0, this.globalActive - 1);
    this.runnerActive[runner] = Math.max(0, (this.runnerActive[runner] ?? 1) - 1);
  }
}

export function planUlwRun({
  goal = "",
  nodes = [],
  candidateFiles = [],
  estimatedMinutes = null,
  isLongProseOrDoc = false,
  isTightlyCoupledSingleProblem = false,
  importCouplingRatio = 0,
  fanoutJustification = null,
  protectedTests = DEFAULT_PROTECTED_TEST_GLOBS,
  confidentialMode = false,
  estimatedContextTokens = 0,
  env = process.env,
} = {}) {
  const availableRunners = detectAvailableRunners(env);
  const topo = decideExecutionTopology({
    goal,
    nodes,
    candidateFiles,
    estimatedMinutes,
    isLongProseOrDoc,
    isTightlyCoupledSingleProblem,
    importCouplingRatio,
    fanoutJustification,
    confidentialMode,
    estimatedContextTokens,
    availableRunners,
  });
  if (!topo.ok) return topo;

  const scopeCheck = validateExclusiveWriteScopes(topo.nodes, { protectedTests });
  if (!scopeCheck.ok) {
    return {
      ok: false,
      mode: "rejected",
      code: scopeCheck.overlaps.length ? "ERR_WRITE_SCOPE_OVERLAP" : "ERR_PROTECTED_TEST_SCOPE",
      error: scopeCheck.overlaps.length
        ? `동시 실행 가능 노드의 쓰기 범위가 겹칩니다(반례 경로: ${scopeCheck.overlaps[0].witnessPath}).`
        : `보호 점검 파일(${scopeCheck.protectedViolations[0].witnessPath})은 allowTestMutation 없이 수정할 수 없습니다.`,
      overlaps: scopeCheck.overlaps,
      protectedViolations: scopeCheck.protectedViolations,
    };
  }

  const assignments = {};
  for (const n of topo.nodes) {
    assignments[n.id] = assignModelForNode({
      category: n.category || "unspecified-high",
      role: n.role || "build",
      prompt: n.prompt || goal,
      estimatedContextTokens: n.estimatedContextTokens ?? estimatedContextTokens,
      confidentialMode: n.confidentialMode ?? confidentialMode,
      preferredRunner: n.runner ?? null,
      availableRunners,
    });
  }
  const producers = topo.nodes.filter((n) => (n.writeScope?.length ?? 0) > 0).map((n) => assignments[n.id]);
  const crossReviewers = producers.length ? selectCrossFamilyReviewers(producers, { availableRunners, confidentialMode }) : null;

  return {
    ok: true,
    mode: topo.mode,
    reason: topo.reason,
    metrics: topo.metrics ?? null,
    directRoute: topo.route ?? null,
    nodes: topo.nodes,
    insertedReducers: topo.insertedReducers ?? [],
    assignments,
    crossReviewers,
    availableRunners,
  };
}

function normalizeExistingState(prev) {
  if (!prev || typeof prev !== "object") return null;
  const prevRounds = prev.rounds && typeof prev.rounds === "object" ? prev.rounds : {};
  return {
    ...prev,
    schemaVersion: Number(prev.schemaVersion) || 1,
    phase: typeof prev.phase === "string" ? prev.phase : "planning",
    topology: typeof prev.topology === "string" ? prev.topology : (prev.mode === "direct_single" ? "direct_single" : "dag"),
    criteria: Array.isArray(prev.criteria) ? prev.criteria : [],
    criteriaDigest: typeof prev.criteriaDigest === "string" ? prev.criteriaDigest : null,
    criteriaResults: Array.isArray(prev.criteriaResults) ? prev.criteriaResults : [],
    rounds: {
      extend: Number(prevRounds.extend) || 0,
      reviewRepair: Number(prevRounds.reviewRepair) || 0,
      outer: Number(prevRounds.outer) || 0,
    },
    review: prev.review && typeof prev.review === "object" && Array.isArray(prev.review.rounds)
      ? { rounds: [...prev.review.rounds] }
      : { rounds: [] },
    steering: Array.isArray(prev.steering) ? [...prev.steering] : [],
    sessions: Array.isArray(prev.sessions) ? [...prev.sessions] : [],
  };
}

function buildKoreanSummary({ status, verdict, nodeCounts, criteriaSummary, reviewRoundsCount, landed }) {
  const base = status === "completed"
    ? (landed ? `전체 작업 ${nodeCounts.merged}/${nodeCounts.total}건을 마치고 메인 작업 폴더에 반영했습니다.` : `전체 작업 ${nodeCounts.merged}/${nodeCounts.total}건을 마쳤습니다.`)
    : status === "cancelled"
      ? `요청에 따라 실행을 안전하게 취소했고 메인 작업 폴더는 변경하지 않았습니다.`
      : status === "criteria_unmet"
        ? `기준표 미충족 항목(${criteriaSummary.unmet.join(", ") || "없음"})이 남아 반영하지 않고 종료했습니다.`
        : status === "review_rejected"
          ? `교차 심사(${reviewRoundsCount}라운드)에서 미해결 지적이 남아 반영하지 않고 종료했습니다.`
          : `작업 실행 중 실패(${nodeCounts.failed}건)가 발생해 반영하지 않고 종료했습니다.`;
  return `${base} 최종 판정은 ${verdict}입니다.`;
}

function isContractChangeSteer(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.contractChange === true) return true;
  if (payload.goal !== undefined && payload.goal !== null && String(payload.goal).trim() !== "") return true;
  if (payload.criteria !== undefined && payload.criteria !== null) return true;
  if (payload.writeScope !== undefined && payload.writeScope !== null) return true;
  return false;
}

export async function runUlwGraph({
  repoRoot = process.cwd(),
  runId = `ulw-${Date.now().toString(36)}`,
  goal = "",
  nodes = [],
  criteria = null,
  extendScope = null,
  candidateFiles = [],
  isLongProseOrDoc = false,
  isTightlyCoupledSingleProblem = false,
  importCouplingRatio = 0,
  fanoutJustification = null,
  baselineVerifyCmd = "",
  integrationVerifyCmd = "",
  protectedTests = DEFAULT_PROTECTED_TEST_GLOBS,
  globalConcurrency = 6,
  runnerConcurrency = DEFAULT_RUNNER_CONCURRENCY,
  maxRepairRounds = 3,
  enableCrossReview = true,
  review = null,
  landMode = "ff-only",
  autoLand = true,
  confidentialMode = false,
  estimatedContextTokens = 0,
  quotaGuard = true,
  controlPollMs = 2000,
  heartbeatMs = 5000,
  dataDir = defaultDataDir(),
  env = process.env,
  customExecutor = null,
  reviewExecutor = null,
  criteriaExecutor = null,
  existingState = null,
  preserveCompletedNodeIds = null,
  signal = null,
} = {}) {
  const locked = squadLock(repoRoot, env);
  if (locked) return locked;
  const absRepo = resolveGitRootFast(repoRoot) || resolve(repoRoot);
  if (hasUnsafePathSymlink(absRepo)) {
    return { ok: false, code: "ERR_SYMLINK_FORBIDDEN", error: "심볼릭 링크 저장소 경로는 허용되지 않습니다." };
  }

  const normalizedExisting = normalizeExistingState(existingState);

  // 기준표 정규화(명세에 있으면 우선, 없으면 기존 상태 유지)
  let normCriteria = [];
  let normCriteriaDigest = null;
  try {
    const rawCriteria = criteria !== null && criteria !== undefined ? criteria : (normalizedExisting?.criteria ?? []);
    if (Array.isArray(rawCriteria) && rawCriteria.length > 0) {
      normCriteria = normalizeCriteria(rawCriteria);
      normCriteriaDigest = criteriaDigest(normCriteria);
    }
  } catch (err) {
    return { ok: false, code: err?.code || "ERR_INVALID_CRITERIA", error: String(err?.message ?? err) };
  }

  // 1. 사전 계획(양방향 판단 + 배타 구역 곱 오토마타 검증 + 모델 배정)
  const plan = planUlwRun({
    goal,
    nodes,
    candidateFiles,
    isLongProseOrDoc,
    isTightlyCoupledSingleProblem,
    importCouplingRatio,
    fanoutJustification,
    protectedTests,
    confidentialMode,
    estimatedContextTokens,
    env,
  });
  if (!plan.ok) return plan;

  // 2. 잔여 사용량 조회 연동(genius-harness quota --json)
  const quotaStatus = quotaGuard ? await probeNativeQuotaAsync({ env }) : { available: false, ok: true, exhausted: false, buckets: {} };
  const headRes = await runGitIsolated(absRepo, ["rev-parse", "HEAD"], { env });
  const baseSha = normalizedExisting?.baseSha || headRes.stdout.trim();
  if (!baseSha) {
    return { ok: false, code: "ERR_NO_GIT_HEAD", error: "Git 커밋 기준선(HEAD)을 확인할 수 없습니다." };
  }

  // 3. 착수 전 기존 실패 기준선 기록
  const baseline = normalizedExisting?.baseline ?? await captureBaselineFailures({ repoRoot: absRepo, baselineVerifyCmd, env });
  const paths = runStorePaths(absRepo, runId, dataDir);
  const ctrlPaths = runPaths(paths.dir);
  ensureDir(paths.dir, 0o700);
  ensureDir(paths.handoffsDir, 0o700);
  ensureDir(ctrlPaths.inbox, 0o700);
  ensureDir(ctrlPaths.applied, 0o700);

  // retry/amend 재실행 시 이전 done.json 제거
  if (normalizedExisting && existsSync(ctrlPaths.done)) {
    try { rmSync(ctrlPaths.done, { force: true }); } catch {}
  }

  const preserveSet = new Set(preserveCompletedNodeIds ?? []);
  const graphNodes = [...plan.nodes];
  const byId = new Map();
  const dependents = new Map();
  const inDegree = new Map();
  const cpWeight = new Map();

  const rebuildGraphIndices = () => {
    byId.clear();
    dependents.clear();
    inDegree.clear();
    cpWeight.clear();
    for (const n of graphNodes) {
      byId.set(n.id, n);
      dependents.set(n.id, []);
      inDegree.set(n.id, 0);
    }
    for (const n of graphNodes) {
      for (const dep of n.dependsOn ?? []) {
        if (!byId.has(dep)) return { ok: false, code: "ERR_DANGLING_DEP", error: `존재하지 않는 선행 노드: ${dep}` };
        dependents.get(dep).push(n.id);
        inDegree.set(n.id, (inDegree.get(n.id) ?? 0) + 1);
      }
    }
    const calcCp = (id) => {
      if (cpWeight.has(id)) return cpWeight.get(id);
      const children = dependents.get(id) ?? [];
      const w = 1 + (children.length ? Math.max(...children.map(calcCp)) : 0);
      cpWeight.set(id, w);
      return w;
    };
    for (const n of graphNodes) calcCp(n.id);
    return { ok: true };
  };

  const initIdx = rebuildGraphIndices();
  if (!initIdx.ok) return initIdx;

  let walSeq = normalizedExisting?.walSeq ?? 0;
  const emit = (type, payload) => { appendWalEvent(paths.walPath, ++walSeq, type, payload); };

  const createInitialNodeState = (n) => {
    const useDirectRoute = plan.mode === "direct_single" && plan.directRoute && !n.runner && (n.confidentialMode ?? confidentialMode) === confidentialMode && !n.baseAssignment;
    let assignment;
    if (n.baseAssignment) {
      assignment = Number(n.escalationStep) > 0
        ? escalateAssignment(n.baseAssignment, {
          availableRunners: plan.availableRunners,
          quotaStatus,
          confidentialMode: n.confidentialMode ?? confidentialMode,
          estimatedContextTokens: n.estimatedContextTokens ?? estimatedContextTokens,
          prompt: n.prompt || goal,
        })
        : { ...n.baseAssignment };
    } else if (useDirectRoute) {
      assignment = quotaStatus?.available
        ? assignModelForNode({
          category: plan.directRoute.category || "ultrabrain",
          role: plan.directRoute.role || "architect",
          prompt: n.prompt || goal,
          estimatedContextTokens: n.estimatedContextTokens ?? estimatedContextTokens,
          confidentialMode: n.confidentialMode ?? confidentialMode,
          availableRunners: plan.availableRunners,
          quotaStatus,
        })
        : { ...plan.directRoute };
    } else {
      assignment = assignModelForNode({
        category: n.category || "unspecified-high",
        role: n.role || "build",
        prompt: n.prompt || goal,
        estimatedContextTokens: n.estimatedContextTokens ?? estimatedContextTokens,
        confidentialMode: n.confidentialMode ?? confidentialMode,
        preferredRunner: n.runner ?? null,
        availableRunners: plan.availableRunners,
        quotaStatus,
        escalationStep: Number(n.escalationStep) || 0,
      });
    }
    return {
      id: n.id,
      role: n.role || "build",
      category: n.category || "unspecified-high",
      writeScope: [...(n.writeScope ?? [])],
      status: "pending",
      assignment,
      attempts: 0,
      repairRound: 0,
      escalationStep: Number(n.escalationStep) || 0,
      sigCounts: {},
      treeHistory: [],
      changedFiles: [],
      outputDigest: null,
      sealedCommit: null,
      handoffPath: join(paths.handoffsDir, `${safeNodeDirSlug(n.id)}.md`),
      merkleKey: null,
      reusedFromCache: false,
      lastSessionRef: null,
      timeline: {},
    };
  };

  const nodeStates = {};
  for (const n of graphNodes) {
    const prev = normalizedExisting?.nodes?.[n.id];
    if (preserveSet.has(n.id) && prev && (prev.status === "merged" || prev.status === "accepted")) {
      nodeStates[n.id] = { ...prev, reusedFromCache: true };
    } else {
      nodeStates[n.id] = createInitialNodeState(n);
    }
  }

  const prevCompletedIds = Object.values(normalizedExisting?.nodes ?? {})
    .filter((n) => n?.status === "merged" || n?.status === "accepted")
    .map((n) => n.id);
  const allPrevPreserved = Boolean(normalizedExisting?.acceptedTip) && prevCompletedIds.every((id) => preserveSet.has(id));
  const mergeStartSha = allPrevPreserved ? normalizedExisting.acceptedTip : baseSha;
  const mergeQueue = new SingleMergeQueue({
    repoRoot: absRepo,
    runId,
    baseSha: mergeStartSha,
    dataDir,
    integrationVerifyCmd,
    env,
  });
  await mergeQueue.initializeRef();
  if (!allPrevPreserved) {
    // 삭제·변경된 이전 노드의 커밋을 배제한 원래 baseSha 위에서 보존된 완료 노드의 sealedCommit만 재적용
    for (const n of graphNodes) {
      const st = nodeStates[n.id];
      if (!st?.reusedFromCache) continue;
      if (st.sealedCommit) {
        const pRes = await runGitIsolated(absRepo, ["rev-parse", `${st.sealedCommit}^`], { env });
        const nodeBaseSha = pRes.ok ? pRes.stdout.trim() : baseSha;
        const re = await mergeQueue.integrateNode({ nodeId: n.id, nodeBaseSha, nodeCommit: st.sealedCommit, changedFiles: st.changedFiles ?? [] });
        if (re?.ok) continue;
      }
      nodeStates[n.id] = createInitialNodeState(n);
    }
  }

  const engineMeta = { pid: process.pid, startTicks: readProcessStartTicks(process.pid) };
  const state = {
    schemaVersion: 2,
    phase: "planning",
    topology: plan.mode === "direct_single" ? "direct_single" : "dag",
    engine: engineMeta,
    runId,
    repoRoot: absRepo,
    goal,
    mode: plan.mode,
    baseSha,
    acceptedTip: mergeQueue.acceptedTip,
    baseline,
    quotaStatus,
    criteria: normCriteria,
    criteriaDigest: normCriteriaDigest,
    criteriaResults: [...(normalizedExisting?.criteriaResults ?? [])],
    rounds: {
      extend: normalizedExisting?.rounds?.extend ?? 0,
      reviewRepair: normalizedExisting?.rounds?.reviewRepair ?? 0,
      outer: normalizedExisting?.rounds?.outer ?? 0,
    },
    review: { rounds: [...(normalizedExisting?.review?.rounds ?? [])] },
    steering: [...(normalizedExisting?.steering ?? [])],
    sessions: [...(normalizedExisting?.sessions ?? [])],
    definitionNodes: graphNodes,
    options: {
      candidateFiles, isLongProseOrDoc, isTightlyCoupledSingleProblem, importCouplingRatio, fanoutJustification,
      baselineVerifyCmd, integrationVerifyCmd, protectedTests, globalConcurrency, runnerConcurrency,
      maxRepairRounds, landMode, confidentialMode, estimatedContextTokens, extendScope, review,
    },
    nodes: nodeStates,
    eventsCount: 0,
    startedAt: normalizedExisting?.startedAt ?? new Date().toISOString(),
    finishedAt: null,
    status: "running",
    walSeq,
  };

  const persistState = () => {
    state.walSeq = walSeq;
    state.eventsCount = walSeq;
    state.acceptedTip = mergeQueue.acceptedTip;
    writeJsonAtomic(paths.statePath, state, 0o600);
  };

  const emitHeartbeat = () => {
    const vals = Object.values(nodeStates);
    writeHeartbeat(paths.dir, {
      pid: engineMeta.pid,
      startTicks: engineMeta.startTicks,
      phase: state.phase,
      eventSeq: walSeq,
      running: vals.filter((n) => n.status === "running").map((n) => n.id),
      merged: vals.filter((n) => n.status === "merged" || n.status === "accepted").length,
      total: vals.length,
    });
  };

  const transitionPhase = (nextPh, reason) => {
    const from = state.phase;
    if (from === nextPh) return;
    state.phase = nextPh;
    emit("PhaseChanged", { from, to: nextPh, reason });
    persistState();
    emitHeartbeat();
  };

  const recordSession = (nodeId, sessionRef) => {
    if (!sessionRef || !sessionRef.id) return;
    const exists = state.sessions.some((s) => s.nodeId === nodeId && s.runner === sessionRef.runner && s.id === sessionRef.id);
    if (!exists) {
      state.sessions.push({
        nodeId,
        runner: sessionRef.runner,
        id: sessionRef.id,
        dir: sessionRef.dir ?? null,
      });
    }
  };

  // 내부 중단 제어기(외부 signal + inbox cancel 통합)
  const internalAbort = new AbortController();
  const effectiveSignal = internalAbort.signal;
  let cancelRequested = Boolean(signal?.aborted);
  let landingActive = false;
  if (cancelRequested) internalAbort.abort();
  const onExternalAbort = () => {
    cancelRequested = true;
    if (!landingActive && !internalAbort.signal.aborted) internalAbort.abort();
  };
  if (signal) {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const nodeRestartControllers = new Map();
  let steerSeq = state.steering.length;

  const drainControls = () => {
    const { commands, rejected } = drainControlWithRejected(paths.dir);
    for (const item of rejected) {
      emit("SteerRejected", { commandId: item.id, nodeId: null, reason: item.rejectReason || "invalid_control" });
    }
    for (const cmd of commands) {
      if (cmd.type === "cancel") {
        cancelRequested = true;
        emit("CancelRequested", { commandId: cmd.id, reason: String(cmd.payload?.reason ?? "user_cancel") });
        if (!landingActive && !internalAbort.signal.aborted) {
          internalAbort.abort();
        }
        continue;
      }
      if (cmd.type === "steer") {
        const p = cmd.payload ?? {};
        const targetNodeId = typeof p.nodeId === "string" && p.nodeId.trim() ? p.nodeId.trim() : null;
        if (isContractChangeSteer(p)) {
          emit("SteerRejected", { commandId: cmd.id, nodeId: targetNodeId, reason: "contract_change_requires_amend" });
          continue;
        }
        if (targetNodeId) {
          const targetSt = nodeStates[targetNodeId];
          if (targetSt && (targetSt.status === "merged" || targetSt.status === "accepted")) {
            emit("SteerRejected", { commandId: cmd.id, nodeId: targetNodeId, reason: "already_merged" });
            continue;
          }
        }
        const text = String(p.text ?? "").trim();
        if (!text) {
          emit("SteerRejected", { commandId: cmd.id, nodeId: targetNodeId, reason: "empty_steer_text" });
          continue;
        }
        const restart = Boolean(p.restart);
        const entry = {
          seq: ++steerSeq,
          commandId: cmd.id,
          text,
          nodeId: targetNodeId,
          restart,
          appliedAt: new Date().toISOString(),
        };
        state.steering.push(entry);
        emit("SteerApplied", { commandId: cmd.id, nodeId: targetNodeId, restart });
        if (restart && targetNodeId && nodeRestartControllers.has(targetNodeId)) {
          const rc = nodeRestartControllers.get(targetNodeId);
          rc.restartRequested = true;
          rc.controller.abort();
        }
      }
    }
    if (commands.length || rejected.length) persistState();
  };

  const steeringNotesForNode = (nodeId) => state.steering
    .filter((s) => !s.nodeId || s.nodeId === nodeId)
    .map((s) => s.text);

  emit("RunStarted", { runId, mode: plan.mode, nodeCount: graphNodes.length, baseSha });
  const initPhase = nextPhase(state, { planValid: true, cancelled: cancelRequested });
  transitionPhase(initPhase.phase, initPhase.reason);

  const hbInterval = setInterval(emitHeartbeat, Math.max(200, Number(heartbeatMs) || 5000));
  hbInterval.unref?.();
  const ctrlInterval = setInterval(drainControls, Math.max(20, Number(controlPollMs) || 2000));
  ctrlInterval.unref?.();

  let crossReview = null;
  let lastCriteriaSummary = { met: [], unmet: [], unchecked: [] };
  let stalledReason = null;
  let landing = { ok: true, landed: false, reason: "skipped" };
  let reviewerSessions = {};
  let prevReviewFindings = [];
  let prevReviewFingerprints = new Set();
  let lastReviewTip = null;
  let reviewRoundCounter = 0;

  try {
    const markDescendantsSkipped = (failedId) => {
      const stack = [...(dependents.get(failedId) ?? [])];
      while (stack.length) {
        const cid = stack.pop();
        const cst = nodeStates[cid];
        if (!cst || cst.status === "skipped" || cst.status === "merged" || cst.status === "accepted") continue;
        cst.status = "skipped";
        cst.skipReason = `upstream_failed:${failedId}`;
        emit("NodeSkipped", { nodeId: cid, upstream: failedId });
        for (const nxt of dependents.get(cid) ?? []) stack.push(nxt);
      }
    };

    const executeSingleNode = async (nodeId) => {
      const node = byId.get(nodeId);
      const st = nodeStates[nodeId];
      const hasWrite = (node.writeScope?.length ?? 0) > 0;
      const upstreamDigests = {};
      const handoffReadPaths = [];
      for (const dep of node.dependsOn ?? []) {
        upstreamDigests[dep] = nodeStates[dep]?.outputDigest ?? "";
        if (nodeStates[dep]?.handoffPath && existsSync(nodeStates[dep].handoffPath)) {
          handoffReadPaths.push(nodeStates[dep].handoffPath);
        }
      }
      st.merkleKey = computeNodeMerkleKey(node, upstreamDigests);
      st.status = "running";
      st.timeline.startedAtMs = Date.now();
      emit("NodeStarted", { nodeId, model: st.assignment.model, effort: st.assignment.effort, runner: st.assignment.runner });
      persistState();
      emitHeartbeat();

      let repairBrief = null;
      let currentWorktree = null;
      let nodeBaseSha = mergeQueue.acceptedTip;
      let nextAttemptMode = "new"; // "new" | "resume"
      let lastAttemptModel = null;
      let lastAttemptRunner = null;
      const nodeSessionDir = join(ctrlPaths.sessions, safeNodeDirSlug(nodeId));

      const cancelNode = () => {
        st.status = "cancelled";
        st.timeline.finishedAtMs = Date.now();
        emit("NodeCancelled", { nodeId });
        persistState();
        return { ok: false, nodeId, cancelled: true };
      };

      try {
        while (true) {
          drainControls();
          if (effectiveSignal.aborted) return cancelNode();
          const restartEntry = { controller: new AbortController(), restartRequested: false };
          nodeRestartControllers.set(nodeId, restartEntry);
          const onRunAbort = () => { if (!restartEntry.controller.signal.aborted) restartEntry.controller.abort(); };
          effectiveSignal.addEventListener("abort", onRunAbort, { once: true });

          let workerRes;
          let nodeTmpDir;
          let roSnapBefore;
          try {
            st.attempts++;
            if (!currentWorktree) {
              nodeBaseSha = mergeQueue.acceptedTip;
              currentWorktree = await provisionSiblingWorktree({
                repoRoot: absRepo,
                runId,
                nodeId,
                baseSha: nodeBaseSha,
                attempt: st.attempts,
                dataDir,
                env,
              });
              st.worktreePath = currentWorktree.worktreePath;
            }
            const execDir = currentWorktree.worktreePath;
            const directive = buildWorkerDirectivePrompt({
              node,
              assignment: st.assignment,
              runGoal: goal,
              worktreeDir: execDir,
              handoffReadPaths,
              handoffWritePath: st.handoffPath,
              repairBrief,
              steeringNotes: steeringNotesForNode(nodeId),
              env,
            });

            // 세션 이어받기 결정(기밀 모드 -> none, in_place + 동일 모델/실행기 -> resume, 그 외 -> new)
            let sessionOpt;
            const isConf = Boolean(node.confidentialMode ?? confidentialMode);
            if (isConf) {
              sessionOpt = { mode: "none" };
            } else if (
              nextAttemptMode === "resume"
              && st.lastSessionRef?.id
              && st.lastSessionRef.runner === st.assignment.runner
              && lastAttemptModel === st.assignment.model
              && lastAttemptRunner === st.assignment.runner
            ) {
              sessionOpt = {
                mode: "resume",
                id: st.lastSessionRef.id,
                dir: st.lastSessionRef.dir ?? (st.assignment.runner === "pi" ? nodeSessionDir : null),
              };
              emit("SessionResumed", { nodeId, runner: st.assignment.runner });
            } else {
              sessionOpt = {
                mode: "new",
                id: randomUUID(),
                dir: st.assignment.runner === "pi" ? nodeSessionDir : null,
              };
            }
            lastAttemptModel = st.assignment.model;
            lastAttemptRunner = st.assignment.runner;

            nodeTmpDir = currentWorktree?.tmpDir || join(paths.dir, "tmp", safeNodeDirSlug(nodeId));
            roSnapBefore = hasWrite ? null : await snapshotLiveRepo(execDir, env);
            const nodeSignal = restartEntry.controller.signal;

            // 작업원 실행(보안 필터 오탐 시 Claude Mythos 5.2로 즉시 우회)
            workerRes = await runExternalWorker({
              runner: st.assignment.runner,
              model: st.assignment.model,
              effort: st.assignment.effort,
              prompt: directive,
              cwd: execDir,
              runId,
              nodeId,
              tmpDir: nodeTmpDir,
              readOnly: !hasWrite,
              session: sessionOpt,
              signal: nodeSignal,
              env,
              customExecutor,
            });

            if (workerRes.resumedFallback) {
              emit("SessionResumeFallback", { nodeId, runner: st.assignment.runner, reason: workerRes.fallbackReason || "resume_failed" });
            }
            if (workerRes.sessionRef?.id) {
              st.lastSessionRef = workerRes.sessionRef;
              recordSession(nodeId, workerRes.sessionRef);
            }

            if (restartEntry.restartRequested && !effectiveSignal.aborted) {
              // 방향 전환으로 인한 재시작: 시도 횟수 차감하지 않고 초기 상태로 재실행
              st.attempts = Math.max(0, st.attempts - 1);
              nextAttemptMode = "new";
              continue;
            }

            if (!workerRes.ok && workerRes.failureKind === "safety_filter_false_positive" && st.assignment.model === "gpt-6.3-astra") {
              const bypass = assignModelForNode({
                category: node.category || "ultrabrain",
                role: node.role || "build",
                prompt: node.prompt,
                estimatedContextTokens: node.estimatedContextTokens ?? estimatedContextTokens,
                confidentialMode: node.confidentialMode ?? confidentialMode,
                securityFilterBypass: true,
                availableRunners: plan.availableRunners,
                quotaStatus,
              });
              st.assignment = bypass;
              emit("ModelFallback", { nodeId, reason: "safety_filter_false_positive", nextModel: bypass.model, nextEffort: bypass.effort });
              const bypassDirective = buildWorkerDirectivePrompt({
                node, assignment: bypass, runGoal: goal, worktreeDir: execDir, handoffReadPaths, handoffWritePath: st.handoffPath, repairBrief, steeringNotes: steeringNotesForNode(nodeId), env,
              });
              const bypassSession = isConf ? { mode: "none" } : { mode: "new", id: randomUUID(), dir: bypass.runner === "pi" ? nodeSessionDir : null };
              lastAttemptModel = bypass.model;
              lastAttemptRunner = bypass.runner;
              workerRes = await runExternalWorker({
                runner: bypass.runner,
                model: bypass.model,
                effort: bypass.effort,
                prompt: bypassDirective,
                cwd: execDir,
                runId,
                nodeId,
                tmpDir: nodeTmpDir,
                readOnly: !hasWrite,
                session: bypassSession,
                signal: nodeSignal,
                env,
                customExecutor,
              });
              if (workerRes.sessionRef?.id) {
                st.lastSessionRef = workerRes.sessionRef;
                recordSession(nodeId, workerRes.sessionRef);
              }
            }

            // 일시적 공급자 오류(429/503/실행기 미설치) -> 예비 체인 다음 후보로 노드 경계 전환
            if (!workerRes.ok && ["provider_rate_limit", "provider_transient", "runner_unavailable"].includes(workerRes.failureKind)) {
              for (const fb of st.assignment.fallbacks ?? []) {
                if (st.assignment.nodeBoundaryImmutable && currentWorktree) {
                  await cleanupSiblingWorktree({ repoRoot: absRepo, runId, nodeId, worktreePath: currentWorktree.worktreePath, dataDir, env });
                  st.attempts++;
                  currentWorktree = await provisionSiblingWorktree({ repoRoot: absRepo, runId, nodeId, baseSha: nodeBaseSha, attempt: st.attempts, dataDir, env });
                  st.worktreePath = currentWorktree.worktreePath;
                  emit("NodeBoundaryFallback", { nodeId, from: `${st.assignment.model}:${st.assignment.effort}`, to: `${fb.model}:${fb.effort}` });
                }
                st.assignment = { ...fb, fallbacks: [] };
                const fbDir = currentWorktree.worktreePath;
                const fbDirective = buildWorkerDirectivePrompt({
                  node, assignment: st.assignment, runGoal: goal, worktreeDir: fbDir, handoffReadPaths, handoffWritePath: st.handoffPath, repairBrief, steeringNotes: steeringNotesForNode(nodeId), env,
                });
                const fbSession = isConf ? { mode: "none" } : { mode: "new", id: randomUUID(), dir: fb.runner === "pi" ? nodeSessionDir : null };
                lastAttemptModel = fb.model;
                lastAttemptRunner = fb.runner;
                workerRes = await runExternalWorker({
                  runner: fb.runner,
                  model: fb.model,
                  effort: fb.effort,
                  prompt: fbDirective,
                  cwd: fbDir,
                  runId,
                  nodeId,
                  tmpDir: currentWorktree?.tmpDir || nodeTmpDir,
                  readOnly: !hasWrite,
                  session: fbSession,
                  signal: nodeSignal,
                  env,
                  customExecutor,
                });
                if (workerRes.sessionRef?.id) {
                  st.lastSessionRef = workerRes.sessionRef;
                  recordSession(nodeId, workerRes.sessionRef);
                }
                if (workerRes.ok) break;
              }
            }
          } finally {
            effectiveSignal.removeEventListener("abort", onRunAbort);
            nodeRestartControllers.delete(nodeId);
          }

          if (!hasWrite && await snapshotLiveRepo(currentWorktree.worktreePath, env) !== roSnapBefore) {
            workerRes = { ok: false, failureKind: "read_only_write_detected", rawStderr: "읽기 전용 노드 실행 중 격리 작업방(추적 파일·새 파일·HEAD) 변경 감지" };
          }
          drainControls();
          if (effectiveSignal.aborted) return cancelNode();
          // 워커 완료 주장은 무조건 불신(reported_done) -> 실물 검문소 진입
          st.status = "reported_done";
          let verifyFailure = null;
          let currentTree = "";
          let nodeGatePassed = false;

          if (!workerRes.ok) {
            verifyFailure = { failureKind: workerRes.failureKind || "worker_failed", error: workerRes.rawStderr || workerRes.output || "작업원 실행 실패" };
          } else if (hasWrite) {
            const scopeAudit = await inspectAndScrubWorktreeScope({
              worktreePath: currentWorktree.worktreePath,
              baseSha: nodeBaseSha,
              writeScope: node.writeScope,
              protectedTests,
              allowTestMutation: Boolean(node.allowTestMutation),
              discardOutOfScope: true,
              env,
            });
            st.discardedOutOfScope = [...(st.discardedOutOfScope ?? []), ...scopeAudit.discarded];
            if (scopeAudit.hasProtectedViolation) {
              verifyFailure = { failureKind: "reward_hacking_detected", error: `보호 점검 파일 무단 수정 적발: ${scopeAudit.protectedTouched.join(", ")}` };
            } else if (scopeAudit.hasScopeViolation && node.strictScopeReject !== false) {
              verifyFailure = { failureKind: "scope_violation", error: `허용 쓰기 범위 밖 파일 수정 폐기됨: ${scopeAudit.outOfScope.join(", ")}` };
            }

            if (!verifyFailure && node.verifyCmd) {
              const cleanBaseTreeRes = await runGitIsolated(currentWorktree.worktreePath, ["rev-parse", `${nodeBaseSha}^{tree}`], { env });
              const cleanBaseTree = cleanBaseTreeRes.ok ? cleanBaseTreeRes.stdout.trim() : "";
              const nBin = resolveNativeHarnessBinary(env);
              if (nBin.available) {
                const nv = await runNativeVerifyAsync({
                  cwd: currentWorktree.worktreePath,
                  commands: [node.verifyCmd],
                  baseRef: nodeBaseSha,
                  writeScope: node.writeScope,
                  protectedTests,
                  allowTestMutation: Boolean(node.allowTestMutation),
                  allowUnstructured: true,
                  restoreOnContaminate: cleanBaseTree,
                  dataDir,
                  env,
                  signal: effectiveSignal,
                });
                st.nativeReceipt = nv.nativeReceipt ?? null;
                if (!nv.skipped && !nv.passed) {
                  const isExemptBaseline = nv.failureKind === "verify_command_failed" && isBaselineFailure(nv.error, baseline.signatures);
                  if (!isExemptBaseline) {
                    verifyFailure = { failureKind: nv.failureKind || "verify_command_failed", error: nv.error || "네이티브 실물 검증 실패" };
                  } else {
                    nodeGatePassed = true;
                  }
                } else {
                  nodeGatePassed = true;
                }
              } else {
                const fb = await runBuiltinFallbackVerifyAsync({
                  worktreePath: currentWorktree.worktreePath,
                  verifyCmd: node.verifyCmd,
                  baseSha: nodeBaseSha,
                  baselineSignatures: baseline.signatures,
                  env,
                  signal: effectiveSignal,
                });
                if (!fb.passed) {
                  verifyFailure = { failureKind: fb.failureKind || "verify_command_failed", error: fb.error || "내장 실물 검증 실패" };
                } else {
                  nodeGatePassed = true;
                }
              }
            }

            if (currentWorktree?.worktreePath && existsSync(currentWorktree.worktreePath)) {
              const stOut = (await runGitIsolated(currentWorktree.worktreePath, ["status", "--porcelain"], { env })).stdout;
              const dfOut = (await runGitIsolated(currentWorktree.worktreePath, ["diff", nodeBaseSha], { env })).stdout;
              currentTree = sha256(`${stOut}\n---\n${dfOut}`);
            }
          } else if (node.verifyCmd) {
            const childEnv = cleanGitEnv(env);
            delete childEnv.NODE_TEST_CONTEXT;
            const cmdRes = await runSubprocessAsync("sh", ["-c", node.verifyCmd], { cwd: currentWorktree.worktreePath, env: childEnv, timeout: 120_000, signal: effectiveSignal });
            if (cmdRes.error || cmdRes.signal || cmdRes.status !== 0) {
              verifyFailure = { failureKind: "verify_command_failed", error: (cmdRes.stderr || cmdRes.stdout || `exit=${cmdRes.status}`).slice(0, 600) };
            }
          }

          if (!verifyFailure) {
            const handoffText = existsSync(st.handoffPath)
              ? readFileSync(st.handoffPath, "utf8")
              : `# Node ${nodeId} Handoff\n\n- Model: ${st.assignment.model} (${st.assignment.effort})\n- Runner: ${st.assignment.runner}\n\n${workerRes.output || "완료"}\n`;
            writeFileAtomic(st.handoffPath, handoffText, 0o600);
            st.outputDigest = sha256(handoffText);
            st.output = workerRes.output;

            if (hasWrite) {
              const sealed = await sealWorktreeToCommit({
                repoRoot: absRepo,
                worktreePath: currentWorktree.worktreePath,
                baseSha: nodeBaseSha,
                runId,
                nodeId,
                tmpDir: currentWorktree.tmpDir,
                env,
              });
              st.sealedCommit = sealed.commitOid;
              st.changedFiles = sealed.changedFiles;

              // 직행(direct_single)에서 출발 지점이 그대로이고 이미 노드 검문을 통과했으면 합류 창구 재검증 생략
              const skipDirectReverify = plan.mode === "direct_single" && nodeBaseSha === mergeQueue.acceptedTip && nodeGatePassed;
              const merged = await mergeQueue.integrateNode({
                nodeId,
                nodeBaseSha,
                nodeCommit: sealed.commitOid,
                changedFiles: sealed.changedFiles,
                verifyCmd: skipDirectReverify ? "" : (node.integrationVerifyCmd || integrationVerifyCmd),
              });
              if (!merged.ok) {
                verifyFailure = { failureKind: merged.code || "merge_failed", error: merged.error || `병합 충돌: ${(merged.conflicts ?? []).join(", ")}` };
              } else {
                const cleanRes = await cleanupSiblingWorktree({
                  repoRoot: absRepo,
                  runId,
                  nodeId,
                  worktreePath: currentWorktree.worktreePath,
                  extraArtifacts: {
                    "handoff.md": handoffText,
                    "receipt.json": { nodeId, assignment: st.assignment, sealedCommit: sealed.commitOid, acceptedTip: merged.acceptedTip, nativeReceipt: st.nativeReceipt ?? null, discardedOutOfScope: st.discardedOutOfScope ?? [] },
                  },
                  dataDir,
                  env,
                });
                st.archiveDir = cleanRes.archived.archiveDir;
                currentWorktree = null;
                st.status = "merged";
                st.timeline.finishedAtMs = Date.now();
                emit("NodeMerged", { nodeId, acceptedTip: merged.acceptedTip, changedFiles: sealed.changedFiles });
                persistState();
                emitHeartbeat();
                return { ok: true, nodeId };
              }
            } else {
              const cleanRo = await cleanupSiblingWorktree({
                repoRoot: absRepo,
                runId,
                nodeId,
                worktreePath: currentWorktree.worktreePath,
                extraArtifacts: { "handoff.md": handoffText, "result.json": { nodeId, assignment: st.assignment, outputDigest: st.outputDigest } },
                dataDir,
                env,
              });
              st.archiveDir = cleanRo.archived.archiveDir;
              currentWorktree = null;
              st.status = "accepted";
              st.timeline.finishedAtMs = Date.now();
              emit("NodeAccepted", { nodeId, outputDigest: st.outputDigest });
              persistState();
              emitHeartbeat();
              return { ok: true, nodeId };
            }
          }

          // --- 실패 처리: 제자리 수리 대 새 출발 복구(Clean-Slate Discard) + 최대 4단 단조 모델 승격 ---
          const decision = decideRepairStrategy({
            failureKind: verifyFailure.failureKind,
            errorText: verifyFailure.error,
            currentTree,
            treeHistory: st.treeHistory,
            sigCounts: st.sigCounts,
            repairRound: st.repairRound,
            maxRepairRounds: verifyFailure.failureKind === "read_only_write_detected" ? 0 : maxRepairRounds,
            originalGoal: node.prompt || goal,
          });
          st.sigCounts[decision.signature.hash] = decision.nextSigCount;
          if (currentTree) st.treeHistory.push(currentTree);
          st.repairHistory = [...(st.repairHistory ?? []), {
            round: st.repairRound + 1,
            action: decision.action,
            reason: decision.reason,
            failureKind: verifyFailure.failureKind,
            rootCause: decision.rootCause,
            modelBefore: st.assignment.model,
          }];

          if (decision.action === "escalate") {
            st.status = "failed";
            st.error = verifyFailure.error;
            st.timeline.finishedAtMs = Date.now();
            if (currentWorktree) {
              await cleanupSiblingWorktree({
                repoRoot: absRepo,
                runId,
                nodeId,
                worktreePath: currentWorktree.worktreePath,
                extraArtifacts: { "failure.json": { nodeId, error: verifyFailure.error, repairHistory: st.repairHistory } },
                dataDir,
                env,
              });
              currentWorktree = null;
            }
            emit("NodeFailed", { nodeId, error: verifyFailure.error, repairRounds: st.repairRound });
            persistState();
            return { ok: false, nodeId, error: verifyFailure.error };
          }

          st.repairRound++;
          repairBrief = decision.prompt;

          if (decision.action === "clean_slate") {
            nextAttemptMode = "new";
            st.lastSessionRef = null;
            if (currentWorktree) {
              await cleanupSiblingWorktree({
                repoRoot: absRepo,
                runId,
                nodeId,
                worktreePath: currentWorktree.worktreePath,
                extraArtifacts: { [`discard-r${st.repairRound}.json`]: { reason: decision.reason, rootCause: decision.rootCause } },
                dataDir,
                env,
              });
              currentWorktree = null;
            }
            st.escalationStep = Math.min(4, (st.escalationStep ?? 0) + 1);
            const nextAssign = escalateAssignment(st.assignment, {
              availableRunners: plan.availableRunners,
              quotaStatus,
              confidentialMode: node.confidentialMode ?? confidentialMode,
              estimatedContextTokens: node.estimatedContextTokens ?? estimatedContextTokens,
              prompt: node.prompt || goal,
            });
            st.assignment = nextAssign;
            emit("NodeCleanSlateReset", {
              nodeId,
              round: st.repairRound,
              reason: decision.reason,
              escalatedTo: `${nextAssign.model}:${nextAssign.effort}`,
              rootCauseLen: decision.rootCause.length,
            });
          } else {
            nextAttemptMode = "resume";
            emit("NodeInPlaceRepair", { nodeId, round: st.repairRound, reason: decision.reason });
          }
          persistState();
        }
      } finally {
        if (currentWorktree) {
          try {
            await cleanupSiblingWorktree({ repoRoot: absRepo, runId, nodeId, worktreePath: currentWorktree.worktreePath, dataDir, env });
          } catch {}
        }
      }
    };

    const runExecutionWave = async () => {
      rebuildGraphIndices();
      for (const n of graphNodes) {
        const st = nodeStates[n.id];
        if (st.status === "merged" || st.status === "accepted") {
          for (const childId of dependents.get(n.id) ?? []) {
            inDegree.set(childId, Math.max(0, (inDegree.get(childId) ?? 1) - 1));
          }
        }
      }

      const readyQueue = [];
      const pushReady = (id) => {
        if (nodeStates[id].status !== "pending") return;
        nodeStates[id].status = "ready";
        readyQueue.push(id);
        readyQueue.sort((a, b) => (cpWeight.get(b) - cpWeight.get(a)) || a.localeCompare(b));
      };
      for (const n of graphNodes) {
        if (nodeStates[n.id].status === "pending" && (inDegree.get(n.id) ?? 0) === 0) pushReady(n.id);
      }

      const pool = new ConcurrencyPool(globalConcurrency, runnerConcurrency);
      const runningPromises = new Set();

      await new Promise((resolveLoop) => {
        const pump = () => {
          drainControls();
          let launched = true;
          while (launched && !effectiveSignal.aborted) {
            launched = false;
            for (let i = 0; i < readyQueue.length; i++) {
              const nid = readyQueue[i];
              const runner = nodeStates[nid].assignment.runner;
              if (!pool.canAcquire(runner)) continue;
              readyQueue.splice(i, 1);
              pool.acquire(runner);
              launched = true;
              const p = executeSingleNode(nid).then((res) => {
                pool.release(runner);
                runningPromises.delete(p);
                drainControls();
                if (res.ok) {
                  for (const childId of dependents.get(nid) ?? []) {
                    const nxtDeg = Math.max(0, (inDegree.get(childId) ?? 1) - 1);
                    inDegree.set(childId, nxtDeg);
                    if (nxtDeg === 0 && nodeStates[childId].status === "pending") {
                      pushReady(childId);
                    }
                  }
                } else if (!res.cancelled) {
                  markDescendantsSkipped(nid);
                }
                pump();
              }).catch((err) => {
                pool.release(runner);
                runningPromises.delete(p);
                nodeStates[nid].status = "failed";
                nodeStates[nid].error = String(err?.message ?? err);
                markDescendantsSkipped(nid);
                pump();
              });
              runningPromises.add(p);
              break;
            }
          }
          if (runningPromises.size === 0 && (readyQueue.length === 0 || effectiveSignal.aborted)) {
            resolveLoop();
          }
        };
        pump();
      });

      if (effectiveSignal.aborted) {
        for (const st of Object.values(nodeStates)) {
          if (st.status === "pending" || st.status === "ready") st.status = "cancelled";
        }
      }
    };

    const appendDynamicNodes = (newNodes) => {
      for (const n of newNodes) {
        graphNodes.push(n);
        nodeStates[n.id] = createInitialNodeState(n);
      }
      state.definitionNodes = graphNodes;
      rebuildGraphIndices();
      persistState();
    };

    const removeReviewWorktree = async (wtPath) => {
      if (!wtPath) return;
      try {
        await runGitIsolated(absRepo, ["worktree", "unlock", wtPath], { env });
        await runGitIsolated(absRepo, ["worktree", "remove", "--force", wtPath], { env });
        rmSync(wtPath, { recursive: true, force: true });
      } catch {}
    };

    const treeOidOfCommit = async (commitSha) => {
      const r = await runGitIsolated(absRepo, ["rev-parse", `${commitSha}^{tree}`], { env });
      return r.ok ? r.stdout.trim() : commitSha;
    };

    // --- 외부 상태 기계 루프 ---
    let finalReason = "completed";
    let prevWaveTip = null;
    let prevWaveTree = null;
    let waveKind = "initial"; // "initial" | "extend" | "repair"

    while (state.phase !== "done") {
      drainControls();
      if (cancelRequested && state.phase !== "landing") {
        const nxt = nextPhase(state, { cancelled: true });
        finalReason = nxt.reason;
        transitionPhase(nxt.phase, nxt.reason);
        break;
      }

      if (state.phase === "executing") {
        await runExecutionWave();
        drainControls();
        if (effectiveSignal.aborted || cancelRequested) {
          const nxt = nextPhase(state, { cancelled: true });
          finalReason = nxt.reason;
          transitionPhase(nxt.phase, nxt.reason);
          break;
        }
        const failed = Object.values(nodeStates).filter((n) => n.status === "failed");
        if (failed.length > 0) {
          const nxt = nextPhase(state, { hasFailedNode: true });
          finalReason = nxt.reason;
          transitionPhase(nxt.phase, nxt.reason);
          break;
        }
        // 수리 또는 연장 한 바퀴 뒤 acceptedTip(또는 트리)이 전혀 변하지 않았으면 no_progress 중단
        if (waveKind !== "initial" && prevWaveTip) {
          const curTreeOid = await treeOidOfCommit(mergeQueue.acceptedTip);
          if (mergeQueue.acceptedTip === prevWaveTip || (prevWaveTree && curTreeOid === prevWaveTree)) {
            stalledReason = "no_progress";
            emit("RunStalled", { reason: "no_progress", waveKind, acceptedTip: mergeQueue.acceptedTip });
            finalReason = waveKind === "extend" ? "criteria_unmet" : "review_rejected";
            transitionPhase("done", "no_progress");
            break;
          }
        }
        const nxt = nextPhase(state, { hasFailedNode: false, hasCriteria: normCriteria.length > 0 });
        transitionPhase(nxt.phase, nxt.reason);
        continue;
      }

      if (state.phase === "checking_criteria") {
        const critRound = state.criteriaResults.length;
        const critWt = await provisionReviewWorktree(absRepo, runId, mergeQueue.acceptedTip, `c${critRound + 1}`, { env });
        try {
          const effectiveConfidential = confidentialMode || graphNodes.some((n) => n?.confidentialMode === true);
          const cmdResults = await runCriteriaChecks({ criteria: normCriteria, worktree: critWt.path, env, signal: effectiveSignal });
          const needsModelCheck = normCriteria.some((c) => !c.check);
          let parsedResults = normCriteria.map((c) => ({ id: c.id, text: c.text, status: "unchecked", evidence: null, missingWork: "" }));
          if (needsModelCheck) {
            const critInput = await buildReviewInput({
              repoRoot: absRepo,
              runDir: paths.dir,
              baseSha,
              prevTip: "",
              acceptedTip: mergeQueue.acceptedTip,
              round: Math.max(1, critRound + 1),
              reviewWorktree: critWt.path,
              inlineBytes: REVIEW_LIMITS.inlineBytesDefault,
              env,
            });
            const prompt = renderCriteriaPrompt({ goal, criteria: normCriteria, commandResults: cmdResults, reviewInput: critInput });
            if (typeof criteriaExecutor === "function") {
              const raw = await criteriaExecutor({ criteria: normCriteria, commandResults: cmdResults, cwd: critWt.path, worktree: critWt.path, prompt, round: critRound, reviewInput: critInput });
              parsedResults = typeof raw === "string"
                ? parseCriteriaOutput(raw, normCriteria)
                : (Array.isArray(raw?.results) ? raw.results : parseCriteriaOutput(JSON.stringify(raw ?? {}), normCriteria));
            } else if (customExecutor === null) {
              const producers = Object.values(nodeStates).filter((n) => (n.changedFiles?.length ?? 0) > 0).map((n) => n.assignment);
              const revPick = selectCrossFamilyReviewers(producers, { availableRunners: plan.availableRunners, quotaStatus, confidentialMode: effectiveConfidential });
              const r = await runExternalWorker({
                runner: revPick.deep.runner,
                model: revPick.deep.model,
                effort: revPick.deep.effort,
                prompt,
                cwd: critWt.path,
                runId,
                nodeId: `criteria-r${critRound}`,
                readOnly: true,
                signal: effectiveSignal,
                env,
              });
              if (r.ok) parsedResults = parseCriteriaOutput(r.output || "", normCriteria);
              else parsedResults = normCriteria.map((c) => ({ id: c.id, text: c.text, status: c.check ? "unchecked" : "unmet", evidence: null, missingWork: r.error || "기준 점검 워커 실행 실패" }));
            }
          }
          const verifyCitation = (ev) => {
            if (!ev || typeof ev !== "object" || !ev.path) return false;
            const checked = verifyFindings(critWt.path, [{
              path: ev.path,
              startLine: ev.startLine,
              endLine: ev.endLine ?? ev.startLine,
              quote: ev.quote,
            }]);
            return checked[0]?.evidenceVerified === true;
          };
          const settled = settleCriteria(parsedResults, verifyCitation, cmdResults);
          lastCriteriaSummary = {
            met: settled.met.map((x) => x.id),
            unmet: settled.unmet.map((x) => x.id),
            unchecked: settled.unchecked.map((x) => x.id),
            unmetItems: settled.unmet,
          };
          state.criteriaResults.push({
            round: critRound,
            tip: mergeQueue.acceptedTip,
            results: settled.all,
          });
          emit("CriteriaChecked", {
            round: critRound,
            met: lastCriteriaSummary.met,
            unmet: lastCriteriaSummary.unmet,
            unchecked: lastCriteriaSummary.unchecked,
          });
          persistState();
          const nxt = nextPhase(state, { hasUnmet: settled.unmet.length > 0 });
          if (nxt.phase === "done") finalReason = nxt.reason;
          transitionPhase(nxt.phase, nxt.reason);
        } finally {
          await removeReviewWorktree(critWt.path);
        }
        continue;
      }

      if (state.phase === "extending") {
        const nextRound = state.rounds.extend + 1;
        const extPlan = planExtension({
          unmet: lastCriteriaSummary.unmetItems ?? [],
          nodes: graphNodes,
          round: nextRound,
          extendScope,
          goal,
        });
        if (!extPlan.nodes.length) {
          finalReason = "criteria_unmet";
          transitionPhase("done", "criteria_unmet");
          break;
        }
        prevWaveTip = mergeQueue.acceptedTip;
        prevWaveTree = await treeOidOfCommit(prevWaveTip);
        waveKind = "extend";
        state.rounds.extend++;
        state.rounds.outer++;
        appendDynamicNodes(extPlan.nodes);
        emit("RunExtended", {
          round: nextRound,
          nodeIds: extPlan.nodes.map((n) => n.id),
          criteriaIds: [...new Set(extPlan.nodes.flatMap((n) => n.criteriaIds ?? []))],
        });
        const nxt = nextPhase(state, {});
        transitionPhase(nxt.phase, nxt.reason);
        continue;
      }

      if (state.phase === "reviewing") {
        const allNodesArr = Object.values(nodeStates);
        const allChangedFiles = [...new Set(allNodesArr.flatMap((n) => n.changedFiles ?? []))];
        const isDirectAuto = plan.mode === "direct_single" && review === "auto" && !reviewExecutor;
        const touchesSensitive = allChangedFiles.some((f) => isSensitivePath(f));
        const shouldSkipReview = !enableCrossReview
          || allChangedFiles.length === 0
          || (!reviewExecutor && customExecutor !== null)
          || (isDirectAuto && !touchesSensitive);

        if (shouldSkipReview) {
          const nxt = nextPhase(state, { verdict: "PASS" });
          transitionPhase(nxt.phase, nxt.reason);
          continue;
        }

        reviewRoundCounter++;
        const reviewWt = await provisionReviewWorktree(absRepo, runId, mergeQueue.acceptedTip, reviewRoundCounter, { env });
        try {
          const producerAssignments = allNodesArr.filter((n) => (n.changedFiles?.length ?? 0) > 0).map((n) => n.assignment);
          const rInput = await buildReviewInput({
            repoRoot: absRepo,
            runDir: paths.dir,
            baseSha,
            prevTip: reviewRoundCounter >= 2 ? (lastReviewTip || "") : "",
            acceptedTip: mergeQueue.acceptedTip,
            round: reviewRoundCounter,
            reviewWorktree: reviewWt.path,
            inlineBytes: REVIEW_LIMITS.inlineBytesDefault,
            env,
          });
          const fullBytes = existsSync(rInput.fullDiffPath) ? Buffer.byteLength(readFileSync(rInput.fullDiffPath, "utf8"), "utf8") : 0;
          const rInputWide = fullBytes > REVIEW_LIMITS.inlineBytesDefault
            ? await buildReviewInput({
              repoRoot: absRepo,
              runDir: paths.dir,
              baseSha,
              prevTip: reviewRoundCounter >= 2 ? (lastReviewTip || "") : "",
              acceptedTip: mergeQueue.acceptedTip,
              round: reviewRoundCounter,
              reviewWorktree: reviewWt.path,
              inlineBytes: REVIEW_LIMITS.inlineBytesWide,
              env,
            })
            : rInput;
          emit("ReviewInputPrepared", {
            round: reviewRoundCounter,
            fullBytes,
            inlineBytes: Buffer.byteLength(rInput.inlineText || "", "utf8"),
            files: rInput.files.length,
            truncatedFiles: rInput.files.filter((f) => f.truncated).length,
          });

          const effectiveReviewConf = confidentialMode || graphNodes.some((n) => n?.confidentialMode === true);
          crossReview = await runCrossFamilyReviewGate({
            repoRoot: absRepo,
            runId,
            producerAssignments,
            diffSummary: rInput.stat,
            changedFiles: allChangedFiles,
            availableRunners: plan.availableRunners,
            quotaStatus,
            confidentialMode: effectiveReviewConf,
            env,
            reviewExecutor,
            reviewWorktree: reviewWt.path,
            reviewInput: rInput,
            reviewInputWide: rInputWide,
            reviewRound: reviewRoundCounter,
            previousFindings: prevReviewFindings,
            reviewerSessions,
            singleDeepOnly: isDirectAuto && touchesSensitive,
            sessionsBaseDir: ctrlPaths.sessions,
            signal: effectiveSignal,
            steeringNotes: state.steering,
          });
          if (crossReview.reviewerSessions) {
            reviewerSessions = crossReview.reviewerSessions;
            for (const [k, sref] of Object.entries(reviewerSessions)) {
              recordSession(`review-${k}`, sref);
            }
          }
          lastReviewTip = mergeQueue.acceptedTip;
          const verifiedFindings = crossReview.verifiedFindings ?? (crossReview.verdict === "ISSUES" ? (crossReview.adoptedFindings ?? []) : []);
          const unverifiedFindings = crossReview.unverifiedFindings ?? [];

          state.review.rounds.push({
            round: reviewRoundCounter - 1,
            baseSha,
            tip: mergeQueue.acceptedTip,
            reviewers: [
              crossReview.reviewers?.deep ? { model: crossReview.reviewers.deep.model, runner: crossReview.reviewers.deep.runner, verdict: crossReview.rounds?.at(-1)?.deep?.verdict ?? crossReview.verdict, sessionRef: reviewerSessions.deep ?? null } : null,
              crossReview.reviewers?.wide && !(isDirectAuto && touchesSensitive) ? { model: crossReview.reviewers.wide.model, runner: crossReview.reviewers.wide.runner, verdict: crossReview.rounds?.at(-1)?.wide?.verdict ?? crossReview.verdict, sessionRef: reviewerSessions.wide ?? null } : null,
            ].filter(Boolean),
            verdict: crossReview.verdict,
            verifiedFindings: verifiedFindings.map((f) => ({
              id: f.id,
              fingerprint: findingFingerprint(f),
              path: f.path,
              startLine: f.startLine,
              endLine: f.endLine,
              severity: f.severity,
              summary: f.summary,
            })),
            unverifiedFindings,
          });
          emit("CrossFamilyReviewFinished", { verdict: crossReview.verdict, rounds: crossReview.rounds?.length ?? 1, reviewRound: reviewRoundCounter });
          persistState();

          const nxt = nextPhase(state, { verdict: crossReview.verdict });
          if (nxt.phase === "done") finalReason = nxt.reason;
          transitionPhase(nxt.phase, nxt.reason);
        } finally {
          await removeReviewWorktree(reviewWt.path);
        }
        continue;
      }

      if (state.phase === "repairing") {
        const verifiedFindings = crossReview?.verifiedFindings ?? crossReview?.adoptedFindings ?? [];
        const curFingerprints = new Set(verifiedFindings.map((f) => findingFingerprint(f)));
        const hasRepeatedFinding = [...curFingerprints].some((fp) => prevReviewFingerprints.has(fp));
        prevReviewFingerprints = curFingerprints;
        prevReviewFindings = verifiedFindings;

        const nextRepairRound = state.rounds.reviewRepair + 1;
        const nodeSnapshots = Object.values(nodeStates).map((st) => ({
          id: st.id,
          category: st.category,
          writeScope: st.writeScope,
          changedFiles: st.changedFiles,
          assignment: st.assignment,
          confidentialMode: byId.get(st.id)?.confidentialMode === true,
        }));
        const repairNodes = planReviewRepairs({
          verifiedFindings,
          nodes: nodeSnapshots,
          round: nextRepairRound,
          protectedTests,
        }).map((rn) => ({
          ...rn,
          // 같은 지적 지문이 2라운드 연속 확인되면 모델 승격 강제
          escalationStep: hasRepeatedFinding ? Math.max(1, Number(rn.escalationStep) || 0) : rn.escalationStep,
        }));

        if (!repairNodes.length) {
          finalReason = "review_rejected";
          transitionPhase("done", "review_rejected");
          break;
        }
        prevWaveTip = mergeQueue.acceptedTip;
        prevWaveTree = await treeOidOfCommit(prevWaveTip);
        waveKind = "repair";
        state.rounds.reviewRepair++;
        state.rounds.outer++;
        appendDynamicNodes(repairNodes);
        emit("ReviewRepairPlanned", {
          round: nextRepairRound,
          nodeIds: repairNodes.map((n) => n.id),
          findingIds: [...new Set(repairNodes.flatMap((n) => n.findingIds ?? []))],
        });
        const nxt = nextPhase(state, {});
        transitionPhase(nxt.phase, nxt.reason);
        continue;
      }

      if (state.phase === "landing") {
        const allChangedFiles = [...new Set(Object.values(nodeStates).flatMap((n) => n.changedFiles ?? []))];
        if (autoLand && allChangedFiles.length > 0) {
          landingActive = true;
          try {
            landing = await mergeQueue.landToWorkspace({ mode: landMode });
          } finally {
            landingActive = false;
          }
          emit("RunLanded", landing);
        }
        const nxt = nextPhase(state, { landedOk: landing.ok });
        finalReason = nxt.reason;
        transitionPhase(nxt.phase, nxt.reason);
        break;
      }
    }

    // 최종 상태/판정 정리
    const allNodesArr = Object.values(nodeStates);
    const failedNodes = allNodesArr.filter((n) => n.status === "failed");
    const cancelledNodes = allNodesArr.filter((n) => n.status === "cancelled");
    const mergedNodes = allNodesArr.filter((n) => n.status === "merged" || n.status === "accepted");
    const allChangedFiles = [...new Set(allNodesArr.flatMap((n) => n.changedFiles ?? []))];

    let finalStatus;
    if (finalReason === "cancelled" || (cancelRequested && !landing.landed)) finalStatus = "cancelled";
    else if (finalReason === "criteria_unmet") finalStatus = "criteria_unmet";
    else if (finalReason === "review_rejected") finalStatus = "review_rejected";
    else if (finalReason === "failed" || failedNodes.length > 0 || !landing.ok) finalStatus = "failed";
    else finalStatus = "completed";

    let finalVerdict;
    if (finalStatus === "cancelled") finalVerdict = "cancelled";
    else if (finalStatus === "criteria_unmet") finalVerdict = "criteria_unmet";
    else if (finalStatus === "review_rejected") finalVerdict = "needs_repair";
    else if (finalStatus === "failed") finalVerdict = "failed";
    else if ((lastCriteriaSummary.unchecked?.length ?? 0) > 0) finalVerdict = "unverified";
    else finalVerdict = "verified";

    await cleanupRunGitState({
      repoRoot: absRepo,
      runId,
      keepAcceptedRef: !landing.landed && mergeQueue.acceptedTip !== baseSha,
      env,
    });

    const allOk = finalStatus === "completed";
    state.status = finalStatus;
    state.verdict = finalVerdict;
    state.crossReview = crossReview;
    state.landing = landing;
    state.stalledReason = stalledReason;
    state.finishedAt = new Date().toISOString();
    emit("RunFinished", { status: state.status, verdict: finalVerdict, acceptedTip: mergeQueue.acceptedTip, changedFiles: allChangedFiles });
    persistState();

    const nodeCounts = {
      total: allNodesArr.length,
      merged: mergedNodes.length,
      failed: failedNodes.length,
      cancelled: cancelledNodes.length,
    };
    const openFindings = finalStatus === "review_rejected"
      ? (crossReview?.verifiedFindings ?? crossReview?.adoptedFindings ?? [])
      : [];
    const doneObj = {
      schemaVersion: 1,
      runId,
      status: finalStatus,
      verdict: finalVerdict,
      finishedAt: state.finishedAt,
      baseSha,
      acceptedTip: mergeQueue.acceptedTip,
      landed: Boolean(landing.landed),
      nodes: nodeCounts,
      criteria: {
        met: lastCriteriaSummary.met ?? [],
        unmet: lastCriteriaSummary.unmet ?? [],
        unchecked: lastCriteriaSummary.unchecked ?? [],
      },
      review: {
        verdict: crossReview?.verdict ?? "PASS",
        rounds: state.review.rounds.length,
        openFindings,
      },
      rounds: { ...state.rounds },
      summary: buildKoreanSummary({
        status: finalStatus,
        verdict: finalVerdict,
        nodeCounts,
        criteriaSummary: lastCriteriaSummary,
        reviewRoundsCount: state.review.rounds.length,
        landed: Boolean(landing.landed),
      }),
    };
    writeDone(paths.dir, doneObj);

    return {
      ok: allOk,
      runId,
      status: state.status,
      verdict: finalVerdict,
      phase: state.phase,
      mode: plan.mode,
      topology: state.topology,
      baseSha,
      acceptedTip: mergeQueue.acceptedTip,
      baseline,
      changedFiles: allChangedFiles,
      nodes: nodeStates,
      criteria: doneObj.criteria,
      rounds: { ...state.rounds },
      crossReview,
      landing,
      stalledReason,
      runDir: paths.dir,
      statePath: paths.statePath,
      walPath: paths.walPath,
    };
  } finally {
    clearInterval(hbInterval);
    clearInterval(ctrlInterval);
    if (signal) signal.removeEventListener("abort", onExternalAbort);
    try {
      await cleanupRunGitState({
        repoRoot: absRepo,
        runId,
        keepAcceptedRef: !landing.landed && mergeQueue.acceptedTip !== baseSha,
        env,
      });
    } catch {}
  }
}

// --- 지문 대조 기반 부분 재실행: retry & amend ---
export async function retryUlwRun({
  repoRoot = process.cwd(),
  runId,
  nodeIds = null,
  promptPatch = null,
  dataDir = defaultDataDir(),
  env = process.env,
  customExecutor = null,
  reviewExecutor = null,
  criteriaExecutor = null,
  enableCrossReview = true,
  autoLand = true,
} = {}) {
  const locked = squadLock(repoRoot, env);
  if (locked) return locked;
  const absRepo = resolveGitRootFast(repoRoot) || resolve(repoRoot);
  const prevRaw = loadUlwRunState({ repoRoot: absRepo, runId, dataDir });
  if (!prevRaw) return { ok: false, code: "ERR_RUN_NOT_FOUND", error: `실행 기록을 찾을 수 없습니다: ${runId}` };
  const retryRunDir = runStorePaths(absRepo, runId, dataDir).dir;
  if (prevRaw.status === "running" && readLiveness(retryRunDir).state === "alive") {
    return { ok: false, code: "ERR_RUN_STILL_ACTIVE", error: "실행 중인 작업은 정착 후 retry할 수 있습니다." };
  }
  const prev = normalizeExistingState(prevRaw);

  const targetSet = nodeIds?.length ? new Set(nodeIds) : null;
  const completedIds = Object.values(prev.nodes ?? {})
    .filter((n) => n.status === "merged" || n.status === "accepted")
    .map((n) => n.id);
  if (targetSet) {
    for (const tid of targetSet) {
      if (completedIds.includes(tid)) {
        return { ok: false, code: "ERR_NODE_NOT_RETRYABLE", error: `이미 완료된 노드(${tid})는 retry할 수 없습니다. amend를 사용하세요.` };
      }
    }
  }
  const patchedNodes = (prev.definitionNodes ?? []).map((n) => {
    if (promptPatch && targetSet?.size === 1 && targetSet.has(n.id)) {
      return { ...n, prompt: promptPatch };
    }
    return n;
  });
  return runUlwGraph({
    ...(prev.options ?? {}),
    repoRoot: absRepo,
    runId,
    goal: prev.goal,
    nodes: patchedNodes,
    criteria: prev.criteria?.length ? prev.criteria : null,
    dataDir,
    env,
    customExecutor,
    reviewExecutor,
    criteriaExecutor,
    enableCrossReview,
    autoLand,
    existingState: prev,
    preserveCompletedNodeIds: completedIds,
  });
}

export async function amendUlwRun({
  repoRoot = process.cwd(),
  runId,
  nodes = [],
  goal = null,
  criteria = null,
  dataDir = defaultDataDir(),
  env = process.env,
  customExecutor = null,
  reviewExecutor = null,
  criteriaExecutor = null,
  enableCrossReview = true,
  autoLand = true,
} = {}) {
  const locked = squadLock(repoRoot, env);
  if (locked) return locked;
  const absRepo = resolveGitRootFast(repoRoot) || resolve(repoRoot);
  const prevRaw = loadUlwRunState({ repoRoot: absRepo, runId, dataDir });
  if (!prevRaw) return { ok: false, code: "ERR_RUN_NOT_FOUND", error: `실행 기록을 찾을 수 없습니다: ${runId}` };
  const amendRunDir = runStorePaths(absRepo, runId, dataDir).dir;
  if (prevRaw.status === "running" && readLiveness(amendRunDir).state === "alive") {
    return { ok: false, code: "ERR_AMEND_RUNNING_NODE", error: "실행 중인 작업은 정착 후 amend할 수 있습니다." };
  }
  const prev = normalizeExistingState(prevRaw);

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const dirty = new Set();
  const preserved = new Set();
  const visited = new Set();

  const evaluateNode = (id) => {
    if (visited.has(id)) return dirty.has(id);
    visited.add(id);
    const n = byId.get(id);
    if (!n) return true;
    const prevNode = prev.nodes?.[id];
    let upstreamDirty = false;
    const upstreamDigests = {};
    for (const dep of n.dependsOn ?? []) {
      if (evaluateNode(dep)) upstreamDirty = true;
      upstreamDigests[dep] = prev.nodes?.[dep]?.outputDigest ?? "";
    }
    const prevDone = prevNode && (prevNode.status === "merged" || prevNode.status === "accepted");
    const newMerkle = computeNodeMerkleKey(n, upstreamDigests);
    if (!prevDone || upstreamDirty || prevNode.merkleKey !== newMerkle) {
      dirty.add(id);
      return true;
    }
    preserved.add(id);
    return false;
  };
  for (const n of nodes) evaluateNode(n.id);

  const res = await runUlwGraph({
    ...(prev.options ?? {}),
    repoRoot: absRepo,
    runId,
    goal: goal ?? prev.goal,
    nodes,
    criteria: criteria !== null ? criteria : (prev.criteria?.length ? prev.criteria : null),
    dataDir,
    env,
    customExecutor,
    reviewExecutor,
    criteriaExecutor,
    enableCrossReview,
    autoLand,
    existingState: prev,
    preserveCompletedNodeIds: [...preserved],
  });
  return { ...res, preservedNodeIds: [...preserved], rerunNodeIds: [...dirty] };
}

export function inspectUlwReadiness({ env = process.env } = {}) {
  const runners = detectAvailableRunners(env);
  const nativeBin = resolveNativeHarnessBinary(env);
  const pstack = readPstackSheets(env);
  const hamModeSkillPath = join(PLUGIN_ROOT, "skills", "ham-mode", "SKILL.md");
  const squadSkillPath = join(PLUGIN_ROOT, "skills", "squad", "SKILL.md");
  const hamModeSkillExists = existsSync(hamModeSkillPath);
  const squadSkillExists = existsSync(squadSkillPath);
  const skillExists = hamModeSkillExists && squadSkillExists;
  const availableRunnerCount = Object.values(runners).filter((r) => r.available).length;
  return {
    ok: ALLOWED_MODEL_IDS.length === 5 && skillExists,
    fiveModels: ALLOWED_MODEL_IDS,
    skillExists,
    hamModeSkillExists,
    squadSkillExists,
    runners,
    availableRunnerCount,
    geniusHarness: { available: nativeBin.available, path: nativeBin.path, mode: nativeBin.mode },
    pstackSheets: {
      presentCount: pstack.presentCount,
      totalCount: pstack.totalCount,
      allAligned: pstack.allAligned,
      byRuntime: Object.fromEntries(Object.entries(pstack.sheets).map(([k, v]) => [k, { exists: v.exists, aligned: v.aligned, path: v.path }])),
    },
  };
}

export function spawnDetachedUlwRun({
  repoRoot = process.cwd(),
  specObj,
  runId = `ulw-${Date.now().toString(36)}`,
  dataDir = defaultDataDir(),
  env = process.env,
} = {}) {
  const locked = squadLock(repoRoot, env);
  if (locked) return locked;
  const absRepo = resolveGitRootFast(repoRoot) || resolve(repoRoot);
  const paths = runStorePaths(absRepo, runId, dataDir);
  ensureDir(paths.dir, 0o700);
  const specPath = join(paths.dir, "spec.json");
  writeJsonAtomic(specPath, { ...specObj, runId }, 0o600);
  const serverPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "mcp", "server.mjs");
  const child = spawn(process.execPath, [
    serverPath, "--cli", "squad", "run",
    "--cwd", absRepo,
    "--data-dir", resolve(dataDir),
    "--run-id", runId,
    "--spec", specPath,
  ], {
    cwd: absRepo,
    env: cleanGitEnv(env),
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return {
    ok: true,
    detached: true,
    runId,
    pid: child.pid ?? null,
    runDir: paths.dir,
    specPath,
    statePath: paths.statePath,
    notify: {
      command: `node ${serverPath} --cli squad wait --cwd ${absRepo} --run-id ${runId} --until-done`,
    },
  };
}

function readJsonArg(rawOrPath) {
  const s = String(rawOrPath ?? "").trim();
  if (!s) return null;
  if (s.startsWith("{") || s.startsWith("[")) return safeParseJson(s, null);
  const abs = resolve(s);
  if (hasUnsafePathSymlink(abs)) throw Object.assign(new Error("심볼릭 링크 입력 파일 금지"), { code: "ERR_SYMLINK_FORBIDDEN" });
  return readJsonSafe(abs, null, 8 * 1024 * 1024);
}

export async function runCliUlw(argv = [], { silent = false, env = process.env } = {}) {
  const sub = argv[0] || "runners";
  const emit = (payload, code = 0) => {
    if (!silent) process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return { code, payload };
  };
  let cwd = process.cwd(), dataDir = defaultDataDir(), runId = "", specArg = "", name = "", scope = "project", suffix;
  let detach = false, noLand = false, noReview = false, noQuota = false, untilDone = false, restart = false;
  let timeoutMs = null, sinceSeq = 0, limit = 100, text = "", nodeId = null, reason = "", cliNodes = null;
  const vars = {};
  const sub2 = sub === "library" ? (argv[1] || "list") : null;
  const startIdx = sub === "library" ? 2 : 1;
  for (let i = startIdx; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--detach") { detach = true; continue; }
    if (k === "--no-land") { noLand = true; continue; }
    if (k === "--no-review") { noReview = true; continue; }
    if (k === "--no-quota-guard") { noQuota = true; continue; }
    if (k === "--until-done") { untilDone = true; continue; }
    if (k === "--restart") { restart = true; continue; }
    const v = argv[i + 1];
    if (v === undefined) return emit({ ok: false, error: `옵션 값 누락: ${k}` }, 1);
    if (k === "--cwd") cwd = v;
    else if (k === "--data-dir") dataDir = v;
    else if (k === "--run-id" || k === "--run") runId = v;
    else if (k === "--spec" || k === "--file") specArg = v;
    else if (k === "--name") name = v;
    else if (k === "--scope") scope = v;
    else if (k === "--suffix") suffix = v;
    else if (k === "--timeout-ms") timeoutMs = Number(v);
    else if (k === "--since-seq") sinceSeq = Number(v) || 0;
    else if (k === "--limit") limit = Number(v) || 100;
    else if (k === "--text") text = v;
    else if (k === "--node-id") nodeId = v;
    else if (k === "--nodes") cliNodes = v.split(",").map((s) => s.trim()).filter(Boolean);
    else if (k === "--reason") reason = v;
    else if (k === "--var") {
      const eq = v.indexOf("=");
      if (eq > 0) vars[v.slice(0, eq)] = v.slice(eq + 1);
    } else return emit({ ok: false, error: `알 수 없는 옵션: ${k}` }, 1);
    i++;
  }
  const root = resolve(cwd), dDir = resolve(dataDir);
  if (hasUnsafePathSymlink(root) || hasUnsafePathSymlink(dDir)) return emit({ ok: false, error: "심볼릭 링크 경로는 허용되지 않습니다." }, 1);
  const locked = isSquadOffAllowedAction(squadCliAction(argv)) ? null : squadLock(root, env);
  if (locked) return emit(locked, 1);

  try {
    if (sub === "runners") {
      const info = inspectUlwReadiness({ env });
      const quota = noQuota ? null : await probeNativeQuotaAsync({ env });
      return emit({ ...info, quota }, info.ok ? 0 : 1);
    }
    if (sub === "status") {
      if (!runId) return emit({ ok: false, error: "--run-id가 필요합니다." }, 1);
      const absRepo = resolveGitRootFast(root) || root;
      const paths = runStorePaths(absRepo, runId, dDir);
      const st = loadUlwRunState({ repoRoot: absRepo, runId, dataDir: dDir });
      const liveness = readLiveness(paths.dir);
      return emit(st ? { ok: true, state: st, liveness } : { ok: false, code: "ERR_RUN_NOT_FOUND", error: `실행 기록 없음: ${runId}`, liveness }, st ? 0 : 1);
    }
    if (sub === "wait") {
      if (!runId) return emit({ ok: false, error: "--run-id가 필요합니다." }, 1);
      const absRepo = resolveGitRootFast(root) || root;
      const paths = runStorePaths(absRepo, runId, dDir);
      const res = await waitForRun(paths.dir, {
        ...(timeoutMs !== null && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        untilDone,
        sinceSeq,
      });
      return emit({ ok: true, runId, ...res }, 0);
    }
    if (sub === "events") {
      if (!runId) return emit({ ok: false, error: "--run-id가 필요합니다." }, 1);
      const absRepo = resolveGitRootFast(root) || root;
      const paths = runStorePaths(absRepo, runId, dDir);
      const res = readEventsSince(paths.dir, sinceSeq, limit);
      return emit({ ok: true, runId, ...res }, 0);
    }
    if (sub === "cancel") {
      if (!runId) return emit({ ok: false, error: "--run-id가 필요합니다." }, 1);
      const absRepo = resolveGitRootFast(root) || root;
      const paths = runStorePaths(absRepo, runId, dDir);
      const enq = enqueueControl(paths.dir, { type: "cancel", payload: { reason: reason || "cli_cancel" }, by: { host: env.HSTACK_HOST || "cli" } });
      return emit({ ok: true, accepted: true, runId, commandId: enq.commandId }, 0);
    }
    if (sub === "steer") {
      if (!runId) return emit({ ok: false, error: "--run-id가 필요합니다." }, 1);
      if (!text.trim()) return emit({ ok: false, error: "--text가 필요합니다." }, 1);
      const absRepo = resolveGitRootFast(root) || root;
      const paths = runStorePaths(absRepo, runId, dDir);
      const enq = enqueueControl(paths.dir, { type: "steer", payload: { text, nodeId, restart }, by: { host: env.HSTACK_HOST || "cli" } });
      return emit({ ok: true, accepted: true, runId, commandId: enq.commandId }, 0);
    }
    if (sub === "plan") {
      const spec = readJsonArg(specArg);
      if (!spec) return emit({ ok: false, error: "유효한 --spec JSON이 필요합니다." }, 1);
      const res = planUlwRun({ ...spec, env });
      return emit(res, res.ok ? 0 : 1);
    }
    if (sub === "run") {
      const spec = readJsonArg(specArg);
      if (!spec) return emit({ ok: false, error: "유효한 --spec JSON이 필요합니다." }, 1);
      const effRunId = runId || spec.runId || spec.key || `ulw-${Date.now().toString(36)}`;
      if (detach) {
        const bg = spawnDetachedUlwRun({ repoRoot: root, specObj: spec, runId: effRunId, dataDir: dDir, env });
        return emit(bg, bg.ok ? 0 : 1);
      }
      const res = await runUlwGraph({
        ...spec,
        repoRoot: root,
        runId: effRunId,
        dataDir: dDir,
        autoLand: noLand ? false : (spec.autoLand ?? true),
        enableCrossReview: noReview ? false : (spec.enableCrossReview ?? true),
        quotaGuard: noQuota ? false : (spec.quotaGuard ?? true),
        env,
      });
      return emit(res, res.ok ? 0 : 1);
    }
    if (sub === "retry") {
      if (!runId) return emit({ ok: false, error: "--run-id가 필요합니다." }, 1);
      const spec = specArg ? readJsonArg(specArg) : {};
      const res = await retryUlwRun({
        repoRoot: root,
        runId,
        nodeIds: cliNodes ?? spec?.nodeIds ?? null,
        promptPatch: spec?.promptPatch ?? null,
        dataDir: dDir,
        autoLand: !noLand,
        enableCrossReview: !noReview,
        env,
      });
      return emit(res, res.ok ? 0 : 1);
    }
    if (sub === "amend") {
      if (!runId) return emit({ ok: false, error: "--run-id가 필요합니다." }, 1);
      const spec = readJsonArg(specArg);
      if (!spec?.nodes) return emit({ ok: false, error: "수정된 nodes가 포함된 --spec JSON이 필요합니다." }, 1);
      const res = await amendUlwRun({
        repoRoot: root,
        runId,
        nodes: spec.nodes,
        goal: spec.goal ?? null,
        criteria: spec.criteria ?? null,
        dataDir: dDir,
        autoLand: !noLand,
        enableCrossReview: !noReview,
        env,
      });
      return emit(res, res.ok ? 0 : 1);
    }
    if (sub === "synthesize") {
      const spec = readJsonArg(specArg);
      if (!spec?.shards) return emit({ ok: false, error: "shards가 포함된 --spec JSON이 필요합니다." }, 1);
      const res = await runTwoStageLosslessSynthesis({ repoRoot: root, shards: spec.shards, clusterSize: spec.clusterSize, confidentialMode: Boolean(spec.confidentialMode), env });
      return emit(res, res.ok ? 0 : 1);
    }
    if (sub === "library") {
      if (sub2 === "list") return emit(listGraphTemplates({ cwd: root, env }), 0);
      if (sub2 === "save") {
        const defn = readJsonArg(specArg);
        const res = saveGraphTemplate({ name, definition: defn, scope, cwd: root, env });
        return emit(res, res.ok ? 0 : 1);
      }
      if (sub2 === "load") {
        const res = loadGraphTemplate({ name, vars, suffix, cwd: root, env });
        return emit(res, res.ok ? 0 : 1);
      }
      if (sub2 === "delete") {
        const res = deleteGraphTemplate({ name, scope, cwd: root, env });
        return emit(res, res.ok ? 0 : 1);
      }
      return emit({ ok: false, error: `지원하지 않는 library 서브커맨드: ${sub2}` }, 1);
    }
    return emit({ ok: false, error: `지원하지 않는 ulw 서브커맨드: ${sub}` }, 1);
  } catch (err) {
    return emit({ ok: false, code: err?.code || "ERR_ULW_CLI", error: String(err?.message ?? err) }, 1);
  }
}
