// 계층 4 서버/CLI: MCP 게이트(verify_completion, manage_handoff) + CLI(verify, relay, gc, handoff, loop2)
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDataDir, hasUnsafePathSymlink, isMainModule, isSymlink, normalizeRelPath, resolveGitRootFast, resolveSharedHandoffBaseDir, runSubprocessAsync, safeParseJson, writeFileAtomic } from "../core/io.mjs";
import { consumeMcpContext, HOSTS, translateHostToolNames } from "../host/host.mjs";
import { isExemptDocOrAssetPath, isSquadOffAllowedAction, SQUAD_DISABLED, squadCliAction } from "../governance/constants.mjs";
import { classifyCommand, detectTestInfrastructure, isSquadDisabled, loadProjectConfig, readGitLedger, readTurnLedger } from "../governance/fact-ledger.mjs";
import { clearHandoffSnapshots, computeWorkspaceKey, listHandoffSnapshots, loadHandoffSnapshot, saveHandoffSnapshot, setHandoffPin } from "../governance/handoff-store.mjs";
import { applyNativeVerificationToDecision, decideVerificationGate } from "../governance/decide-gate.mjs";
import {
  formatNativeFailureMessage, resolveNativeGateMode, resolveNativeHarnessBinary,
  resolveNativeVerifyTimeoutMs, resolveSafeBaseRefForNative, runNativeVerify,
} from "../governance/native-harness.mjs";
import { resolveFastTargetTests } from "../loop2/scope.mjs";
import { resolveNarrowedNativeCommands } from "../loop2/evaluator.mjs";
import {
  inspectUlwReadiness, loadUlwRunState, planUlwRun, spawnDetachedUlwRun, verifyCitationSpans,
} from "../ulw/engine.mjs";
import {
  deleteGraphTemplate, listGraphTemplates, loadGraphTemplate, saveGraphTemplate,
} from "../ulw/library.mjs";
import {
  enqueueControl, markNotified, readEventsSince, readLiveness, subscribeNotice, waitForRun,
} from "../ulw/control.mjs";
import { assertSafeId } from "../ulw/worktree.mjs";
import {
  computeRuntimeCodeHash, computeWorktreeFingerprint, diffHeadChangedFiles, diffStatLinesForTrees, diffTreesChangedFiles,
  findUnverifiedIgnoredWrites, foreignSessionFiles, hasTreeReceipt, markIgnoredWritesVerified, readLatestVerifyTree, readTurnBaseline,
  readVerifyTree, recordTurnGateOutcome, recordVerifiedWrites, resolveGitPathsAndHead, runStorageGc, SESSION_CHANGE, sessionChangeState, sessionWritesIn,
  writeTreeReceiptForOid, writeWorkerTreeReceiptForOid,
} from "../governance/tree-receipt.mjs";

const SERVER_INFO = { name: "hstack-gate", version: "0.1.1" };
const SERVER_FILE_PATH = resolve(fileURLToPath(import.meta.url));
export const BOOT_RUNTIME_HASH = computeRuntimeCodeHash();
const MAX_FRAME = 4 * 1024 * 1024;
const MAX_RELAY_DEPTH = 3;
const LOOPBACK_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/i;

export function planNativeVerifyExecution({ repoRoot = "", changedFiles = [], commands = [], baseRef = "", env = process.env, config = {}, explicitTimeoutMs = null } = {}) {
  const cleanCmds = (Array.isArray(commands) ? commands : [commands]).map((c) => String(c ?? "").trim()).filter(Boolean);
  const normChanged = [...new Set((Array.isArray(changedFiles) ? changedFiles : []).map((f) => String(f ?? "").trim().replace(/\\/g, "/")).filter((f) => f && !isExemptDocOrAssetPath(f)))];
  let effectiveCommands = cleanCmds, narrowed = false, matchedTests = [], fallbackReason = null;
  if (repoRoot && normChanged.length && cleanCmds.length) {
    const t = resolveFastTargetTests(repoRoot, normChanged);
    if (t.complete) {
      const fast = resolveNarrowedNativeCommands(cleanCmds, t.matchedTests, repoRoot);
      const same = Boolean(fast && fast.length === cleanCmds.length && fast.every((c, i) => c.trim() === cleanCmds[i].trim()));
      if (fast?.length && !same) { effectiveCommands = fast; narrowed = true; matchedTests = t.matchedTests; }
      else if (!fast) fallbackReason = "verify_cmd_not_narrowable";
    } else fallbackReason = t.fallbackReason || "unmapped_changed_files";
  }
  const timeoutMs = resolveNativeVerifyTimeoutMs({ commands: effectiveCommands, baseRef, explicitTimeoutMs, env, config });
  return { effectiveCommands, narrowed, matchedTests, fallbackReason, timeoutMs };
}
const SQUAD_INPUT_SCHEMA = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["plan", "start_detached", "retry", "amend", "status", "runners", "verify_citations", "library_save", "library_load", "library_list", "library_delete", "wait", "events", "cancel", "steer"],
    },
    run_id: { type: "string" },
    name: { type: "string" },
    scope: { type: "string", enum: ["project", "user"] },
    suffix: { type: "string" },
    vars: { type: "object" },
    spec: { type: "object" },
    node_ids: { type: "array", items: { type: "string" } },
    citations: { type: "array", items: { type: "object" } },
    timeout_ms: { type: "number" },
    since_seq: { type: "number" },
    limit: { type: "number" },
    reason: { type: "string" },
    text: { type: "string" },
    node_id: { type: "string" },
    restart: { type: "boolean" },
    _hstack_context_token: { type: "string" },
  },
};
export const TOOLS = [
  { name: "verify_completion", description: "수정한 파일, 읽은 파일, 실행한 검증 명령을 실제 작업 기록과 대조해 완료 보고 정확성을 확인한다.", inputSchema: { type: "object", required: ["modified_files", "inspected_files", "verification_runs", "unverified_scope", "self_assessment"], properties: { modified_files: { type: "array", items: { type: "string" } }, inspected_files: { type: "array", items: { type: "string" } }, verification_runs: { type: "array", items: { type: "object", required: ["command", "outcome"], properties: { command: { type: "string" }, outcome: { type: "string", enum: ["pass", "fail", "expected_fail", "not_applicable"] }, reason_if_na: { type: "string" } } } }, unverified_scope: { type: "array", items: { type: "string" } }, self_assessment: { type: "string" }, _hstack_context_token: { type: "string" } } } },
  { name: "manage_handoff", description: "검증된 팩트와 남은 작업을 기계 증거와 결합해 저장·조회·불러오기·보존·정리한다.", inputSchema: { type: "object", required: ["action"], properties: { action: { type: "string", enum: ["save", "load", "list", "pin", "unpin", "list_pinned", "clear"] }, snapshot_id: { type: "string" }, objective: { type: "string" }, pin_owner: { type: "string" }, verified_facts: { type: "array", items: { type: "string" } }, remaining_tasks: { type: "array", items: { type: "string" } }, failed_approaches: { type: "array", items: { type: "string" } }, open_risks: { type: "array", items: { type: "string" } }, _hstack_context_token: { type: "string" } } } },
  { name: "manage_squad", description: "5대 모델 파레토 최적 배정과 외부 임시 작업방·실물 검문·타사 교차 검수·작업 흐름 보관함을 결합한 정예 합동 분업 스킬(squad) 엔진을 계획·배경 기동·조회·보관한다.", inputSchema: SQUAD_INPUT_SCHEMA },
  { name: "manage_ulw", description: "manage_squad의 하위 호환 별칭 도구. 5대 모델 정예 합동 분업 엔진을 계획·배경 기동·조회·보관한다.", inputSchema: SQUAD_INPUT_SCHEMA },
];
function resolveCallContext(toolName, args, defaults = {}, callContext = null) {
  if (callContext && typeof callContext === "object" && !Array.isArray(callContext)) {
    const cid = String(callContext.conversationId ?? "");
    return {
      host: callContext.host ?? defaults.host ?? HOSTS.PI,
      conversationId: cid,
      baselineKey: String(callContext.baselineKey ?? cid),
      cwd: resolve(callContext.cwd || defaults.cwd || process.cwd()),
      transcriptPath: callContext.transcriptPath ? resolve(callContext.transcriptPath) : "",
      dataDir: callContext.dataDir ?? defaults.dataDir ?? defaultDataDir(defaults.env ?? process.env),
      handoffDataDir: Object.hasOwn(callContext, "handoffDataDir") ? callContext.handoffDataDir : (callContext.dataDir ?? defaults.dataDir ?? null),
    };
  }
  const env = defaults.env ?? process.env;
  const dataDir = defaults.dataDir ?? defaultDataDir(env), handoffDataDir = defaults.dataDir ?? null;
  const explicitHost = defaults.host || env.HSTACK_HOST || "";
  const isClaude = !defaults.cliMode && (explicitHost === HOSTS.CLAUDE || (!explicitHost && Boolean(env.CLAUDE_PLUGIN_ROOT)));
  if (typeof args?._hstack_context_token === "string" && args._hstack_context_token) {
    const c = consumeMcpContext(toolName, args._hstack_context_token, dataDir);
    if (c === false) return { error: "만료된 MCP 컨텍스트 토큰입니다. 도구를 다시 호출해 새 토큰을 발급받으세요." };
    if (c === null) return { error: "유효하지 않은 MCP 컨텍스트 토큰입니다." };
    return { ...c, baselineKey: c.conversationId, host: HOSTS.CLAUDE, dataDir, handoffDataDir };
  }
  if (isClaude) return { error: "Claude 호스트에서는 PreToolUse 훅이 발급한 1회용 _hstack_context_token이 필수입니다." };
  const s = args?._session && typeof args._session === "object" ? args._session : {};
  const cid = String(s.conversationId ?? defaults.conversationId ?? env.HSTACK_CONVERSATION_ID ?? "");
  return {
    conversationId: cid, baselineKey: String(s.baselineKey ?? s.rootConversationId ?? defaults.baselineKey ?? defaults.rootConversationId ?? cid),
    cwd: String((typeof s.cwd === "string" && isAbsolute(s.cwd) && !isSymlink(s.cwd) && !hasUnsafePathSymlink(s.cwd) ? s.cwd : undefined) ?? defaults.cwd ?? env.HSTACK_CWD ?? process.cwd()),
    transcriptPath: String((typeof s.transcriptPath === "string" && isAbsolute(s.transcriptPath) && !isSymlink(s.transcriptPath) && !hasUnsafePathSymlink(s.transcriptPath) ? s.transcriptPath : undefined) ?? defaults.transcriptPath ?? env.HSTACK_TRANSCRIPT_PATH ?? ""),
    host: explicitHost || HOSTS.ANTIGRAVITY, dataDir, handoffDataDir,
  };
}
function collectRepoVerificationDelta({ cwd, dataDir, baseKey, baseline, meta, curTree, isWorker, objOpts }) {
  const curTop = meta?.top ?? null;
  const curFpUnavail = Boolean(meta && !curTree) || Boolean(baseline?.exists && curTop && (baseline.failedTrees ?? []).includes(curTop) && !baseline.matchedTree);
  let fpUnavail = curFpUnavail;
  const extraFailedTops = [];
  const diffCh = (baseline?.matchedTree && curTree && baseline.matchedTree !== curTree) ? (diffTreesChangedFiles(cwd, baseline.matchedTree, curTree, dataDir, { scopeKey: baseKey }) ?? []) : [];
  const headCh = baseline?.matchedHead ? diffHeadChangedFiles(cwd, baseline.matchedHead, meta?.head) : [];
  const extraUnrec = [], extraRepos = [], seenTops = new Set(), missingTops = [];
  for (const [rt, bt] of Object.entries(baseline?.trees ?? {})) {
    if (!rt || !bt || (curTop && rt === curTop)) continue;
    seenTops.add(rt);
    // 기준선 이후 디스크에서 사라진 저장소는 지문을 낼 수 없다. 지문 실패로 섞지 않고 따로 알린다.
    if (!existsSync(rt)) { missingTops.push(rt); continue; }
    const rTree = computeWorktreeFingerprint(rt, dataDir, objOpts);
    if (!rTree) extraFailedTops.push(rt);
    const rDiff = (rTree && rTree !== bt) ? (diffTreesChangedFiles(rt, bt, rTree, dataDir, { scopeKey: baseKey }) ?? []) : [];
    const rHead = baseline.heads?.[rt] ? diffHeadChangedFiles(rt, baseline.heads[rt]) : [];
    const rDirty = !rTree ? readGitLedger(rt).allDirtyFiles.filter((f) => !f.endsWith("/") && !isExemptDocOrAssetPath(f)) : [];
    const hasRec = Boolean(rTree && hasTreeReceipt(baseKey, rTree, dataDir));
    if (!hasRec) for (const rel of new Set([...rDiff, ...rHead, ...rDirty])) if (!isExemptDocOrAssetPath(rel)) extraUnrec.push(join(rt, rel));
    extraRepos.push({ repoTop: rt, baseTree: bt, repoTree: rTree, repoDiff: rDiff, repoHeadDiff: rHead, repoHasReceipt: hasRec });
  }
  for (const ft of baseline?.failedTrees ?? []) {
    if (!ft || seenTops.has(ft) || (curTop && ft === curTop)) continue;
    extraFailedTops.push(ft);
    for (const rel of readGitLedger(ft).allDirtyFiles.filter((f) => !f.endsWith("/") && !isExemptDocOrAssetPath(f))) extraUnrec.push(join(ft, rel));
  }
  const ignCh = baseline?.exists ? findUnverifiedIgnoredWrites(baseline, { allowWorkerVerified: isWorker }).changedEntries : [];
  const localIgn = ignCh.filter((e) => !curTop || !e.gitTop || e.gitTop === curTop);
  const extraIgn = ignCh.filter((e) => Boolean(curTop && e.gitTop && e.gitTop !== curTop));
  for (const e of extraIgn) extraUnrec.push(e.absPath);
  const scopedLines = (baseline?.matchedTree && curTree) ? diffStatLinesForTrees(cwd, baseline.matchedTree, curTree, dataDir, { scopeKey: baseKey }) : null;
  if (extraFailedTops.length) fpUnavail = true;
  return { curTop, fpUnavail, curFpUnavail, extraFailedTops, diffCh, headCh, extraUnrec, extraRepos, missingTops, localIgn, extraIgn, scopedLines };
}
function withExtraViolations(decision, extra) {
  const vs = [...(decision.violations ?? []), ...extra];
  return { ...decision, passed: false, violations: vs, receiptText: `[완료 검증 반려] 위반 ${vs.length}건:\n${vs.map((v) => `- [${v.rule}] ${v.message}`).join("\n")}` };
}
function filterOwnedExtraRepos({ extraRepos = [], extraUnrec = [], extraIgn = [], transcriptPath = "", curTop = null, curCwd = null, curLedger = null, claimedModRaw = [], dataDir, baseline = null }) {
  // 상대 경로 주장은 세션 작업 폴더 기준과 저장소 기준 해석을 모두 소유 후보로 본다(소유를 넓히는 쪽이 보수적이다).
  const claimBases = [...new Set([curCwd, curTop].filter(Boolean))];
  if (!claimBases.length) claimBases.push(process.cwd());
  const inRepoClaimed = (repoTop) => {
    if (!repoTop) return [];
    return [...new Set((Array.isArray(claimedModRaw) ? claimedModRaw : [])
      .flatMap((f) => {
        const s = String(f ?? "").trim();
        if (!s) return [];
        return (isAbsolute(s) ? [s] : claimBases.map((b) => resolve(b, s))).map((abs) => normalizeRelPath(abs, repoTop));
      })
      .filter((r) => r && !isAbsolute(r) && !r.startsWith("/") && r !== ".." && !r.startsWith("../")))];
  };
  const repoLedgerCache = new Map();
  const ledgerForExtraRepo = (repoTop) => {
    if (!curLedger?.available || !transcriptPath) return null;
    if (curTop && repoTop === curTop) return curLedger;
    if (!repoLedgerCache.has(repoTop)) repoLedgerCache.set(repoTop, readTurnLedger(transcriptPath, repoTop, { dataDir }));
    return repoLedgerCache.get(repoTop);
  };
  // 이 세션의 변경이 남았거나(Stop과 같은 판정) 보고에 그 저장소 파일을 적었으면 그 저장소의 현재 트리는 이 세션의 몫이다.
  const ownsRepo = (repoTop) => sessionChangeState({ ledger: ledgerForExtraRepo(repoTop), baseline, repoTop, dataDir }) !== SESSION_CHANGE.UNTOUCHED || inRepoClaimed(repoTop).length > 0;
  const activeExtraRepos = extraRepos.filter((r) => ownsRepo(r.repoTop));
  const activeExtraTops = new Set(activeExtraRepos.map((r) => r.repoTop));
  const extraIgnPaths = new Set((extraIgn ?? []).map((e) => e.absPath));
  const filteredExtraUnrec = extraUnrec.filter((p) => {
    if (!curLedger?.available || extraIgnPaths.has(p)) return true;
    for (const r of extraRepos) {
      if (p.startsWith(`${r.repoTop}/`) && !activeExtraTops.has(r.repoTop)) return false;
    }
    return true;
  });
  // 기준선에 기록된 다른 저장소에 마지막으로 쓴 단계: 검증·감사가 낡았는지 볼 때 이 저장소의 쓰기와 함께 센다.
  const extraRepoWriteStepIndex = Math.max(-1, ...activeExtraRepos.map((r) => ledgerForExtraRepo(r.repoTop)?.lastInRepoWriteStepIndex ?? -1));
  return { inRepoClaimed, ledgerForExtraRepo, ownsRepo, activeExtraRepos, filteredExtraUnrec, extraRepoWriteStepIndex };
}
export async function delegateFreshRpc(msg, { host = "" } = {}) {
  try {
    const r = await runSubprocessAsync(process.execPath, [SERVER_FILE_PATH, "--cli", "__mcp-rpc"], {
      input: JSON.stringify(msg),
      env: { ...process.env, ...(host ? { HSTACK_HOST: host } : {}), HSTACK_MCP_DELEGATED: "1" },
      timeout: 55_000,
    });
    if (r.status === 0 && r.stdout.trim()) {
      const parsed = safeParseJson(r.stdout.trim().split(/\r?\n/).pop(), null);
      if (parsed && typeof parsed === "object" && parsed.jsonrpc === "2.0") return parsed;
    }
  } catch {}
  return null;
}

export function createMcpServerHandler(defaults = {}) {
  const textResult = (text, isError = false, host = HOSTS.ANTIGRAVITY) => ({ content: [{ type: "text", text: translateHostToolNames(String(text), host) }], ...(isError ? { isError: true } : {}) });
  const ctrl = {
    enqueueControl,
    markNotified,
    readEventsSince,
    readLiveness,
    subscribeNotice,
    waitForRun,
    ...(defaults.control && typeof defaults.control === "object" ? defaults.control : {}),
  };
  const runDirInfo = (ctx, runId) => {
    const absRoot = resolveGitRootFast(ctx.cwd) || resolve(ctx.cwd);
    const wsKey = computeWorkspaceKey(absRoot);
    const safeRunId = assertSafeId(runId, "runId");
    return { absRoot, wsKey, safeRunId, runDir: join(resolve(ctx.dataDir), "ulw", wsKey, "runs", safeRunId) };
  };
  function callTool(name, args = {}, callContext = null) {
    const ctx = resolveCallContext(name, args, defaults, callContext);
    if (ctx.error) return textResult(`[MCP 컨텍스트 거부] ${ctx.error}`, true, defaults.host ?? HOSTS.ANTIGRAVITY);
    if (name === "verify_completion") {
      const sEnv = defaults.env ?? process.env;
      const cfg = loadProjectConfig(ctx.cwd, null, sEnv), gitLedger = readGitLedger(ctx.cwd), testInfra = detectTestInfrastructure(ctx.cwd);
      const ledger = ctx.transcriptPath ? readTurnLedger(ctx.transcriptPath, ctx.cwd, { dataDir: ctx.dataDir }) : null;
      const baseKey = ctx.baselineKey || ctx.conversationId, baseline = baseKey ? readTurnBaseline(baseKey, ctx.dataDir, ctx.cwd) : null;
      const objOpts = baseKey ? { scopeKey: baseKey } : { ephemeral: true };
      const meta = resolveGitPathsAndHead(ctx.cwd);
      const curTree = computeWorktreeFingerprint(ctx.cwd, ctx.dataDir, meta ? { ...objOpts, gitPaths: meta } : objOpts);
      const isWorker = ctx.host === HOSTS.ANTIGRAVITY && Boolean(baseKey && ctx.conversationId && ctx.conversationId !== baseKey);
      const { curTop, curFpUnavail, extraFailedTops, diffCh, headCh, extraUnrec, extraRepos, missingTops, localIgn, extraIgn, scopedLines } = collectRepoVerificationDelta({ cwd: ctx.cwd, dataDir: ctx.dataDir, baseKey, baseline, meta, curTree, isWorker, objOpts });
      const claimedModRaw = Array.isArray(args?.modified_files) ? args.modified_files : [];
      const { inRepoClaimed, ledgerForExtraRepo, ownsRepo, activeExtraRepos, filteredExtraUnrec, extraRepoWriteStepIndex } = filterOwnedExtraRepos({
        extraRepos, extraUnrec, extraIgn, transcriptPath: ctx.transcriptPath, curTop, curCwd: ctx.cwd, curLedger: ledger, claimedModRaw, dataDir: ctx.dataDir, baseline,
      });
      const activeExtraTopSet = new Set(activeExtraRepos.map((r) => r.repoTop));
      const ownedExtraFailed = (extraFailedTops ?? []).some((ft) => activeExtraTopSet.has(ft) || (existsSync(ft) && ownsRepo(ft)));
      const fpUnavail = Boolean(curFpUnavail || ownedExtraFailed);
      const curClaimedInRepo = inRepoClaimed(curTop);
      // 하위 에이전트의 쓰기 기록이나 이전 턴에서 이어진 미검증 표시가 있으면 이번 턴 대화 기록에 쓰기가 없어도 손대지 않은 저장소가 아니다.
      const untouchedCurRepo = Boolean(curTop) && !ownsRepo(curTop) && localIgn.length === 0;
      const preVKeys = [...new Set([ledger?.lastFailedVerifyKey, ledger?.lastFailedPlannerVerifyKey, ledger?.lastPassVerifyKey, ledger?.lastPassPlannerVerifyKey, ledger?.lastVerifyKey].filter(Boolean))];
      const preLastFail = (ledger?.lastFailedVerifyStepIndex ?? -1) >= 0 && (ledger?.lastFailedVerifyStepIndex ?? -1) >= (ledger?.lastVerifyStepIndex ?? -1);
      const preHasPassExec = Boolean(ledger?.available && (ledger.verificationCommands?.length ?? 0) > 0 && !preLastFail);
      const resolveVerifiedDiffForCurRepo = () => {
        if (untouchedCurRepo) return [];
        if (!curTree || !baseline?.matchedTree || !ctx.conversationId || !ledger?.available) return diffCh;
        if (!ledger.hasInRepoNonExemptWrite || ledger.lastInRepoWriteStepIndex < 0 || (ledger.lastVerifyStepIndex ?? -1) <= ledger.lastInRepoWriteStepIndex) return diffCh;
        let rec = { found: false, tree: null };
        for (const vk of preVKeys) { const f = readVerifyTree(ctx.conversationId, vk, ctx.dataDir, ctx.cwd); if (f.found) { rec = f; break; } }
        if (!rec.found && preHasPassExec) rec = readLatestVerifyTree(ctx.conversationId, ctx.dataDir, ctx.cwd);
        if (!rec.found || !rec.tree || rec.tree === curTree) return diffCh;
        const changedSinceVerify = diffTreesChangedFiles(ctx.cwd, rec.tree, curTree, ctx.dataDir, { scopeKey: baseKey });
        if (!Array.isArray(changedSinceVerify) || !changedSinceVerify.length) return diffCh;
        const owned = new Set([...(ledger.inRepoModifiedFiles ?? []), ...curClaimedInRepo].filter((f) => !isExemptDocOrAssetPath(f)));
        if (!owned.size) return diffCh;
        const nonExSince = changedSinceVerify.filter((f) => !isExemptDocOrAssetPath(f));
        if (!nonExSince.length || !nonExSince.every((f) => !owned.has(f))) return diffCh;
        const upToVerify = diffTreesChangedFiles(ctx.cwd, baseline.matchedTree, rec.tree, ctx.dataDir, { scopeKey: baseKey }) ?? [];
        return [...new Set([...upToVerify, ...owned])];
      };
      const effDiffCh = resolveVerifiedDiffForCurRepo();
      const effHeadCh = untouchedCurRepo ? [] : headCh;
      const effLocalIgn = untouchedCurRepo ? [] : localIgn;
      const curNonEx = [...new Set([...effDiffCh, ...effHeadCh])].filter((f) => !isExemptDocOrAssetPath(f));
      const claimedRuns = Array.isArray(args?.verification_runs) ? args.verification_runs : [];
      const hasClaim = claimedRuns.some((r) => (r?.outcome === "pass" || r?.outcome === "expected_fail") && String(r?.command ?? "").trim());
      const incExtra = !curTop || activeExtraRepos.length > 0 || !curNonEx.length || !hasClaim || fpUnavail;
      const carriedNonGitFiles = !curTop && baseline?.carried
        ? Object.entries(baseline.writes ?? {}).flatMap(([top, w]) => (w?.files ?? []).map((rel) => join(top, rel)))
        : [];
      const carriedNonGitWrite = Boolean(!curTop && baseline?.carried);
      const baseChanged = [...new Set([...effDiffCh, ...effHeadCh, ...effLocalIgn.map((e) => (curTop && e.gitTop === curTop ? e.relPath : e.absPath)), ...carriedNonGitFiles, ...(incExtra ? filteredExtraUnrec : [])])];
      const effGit = untouchedCurRepo
        ? (gitLedger?.available ? { ...gitLedger, modifiedFiles: [], untrackedFiles: [], allDirtyFiles: [], diffStatLines: 0 } : gitLedger)
        : (scopedLines !== null && gitLedger?.available ? { ...gitLedger, diffStatLines: scopedLines } : gitLedger);
      const ownFiles = new Set([...sessionWritesIn(baseline, curTop).files, ...(ledger?.inRepoModifiedFiles ?? []).map((f) => normalizeRelPath(f, curTop))]);
      const foreignFiles = curTop && baseKey ? [...foreignSessionFiles(baseKey, curTop, ctx.dataDir)].filter((f) => !ownFiles.has(f)).map((f) => join(curTop, f)) : [];
      const gateDecision = decideVerificationGate({ claim: args, ledger, gitLedger: effGit, baselineChangedFiles: baseChanged, fingerprintUnavailable: untouchedCurRepo ? false : fpUnavail, carriedUnverifiedWrite: carriedNonGitWrite, config: cfg, testInfra, cwd: ctx.cwd, foreignFiles, extraRepoWriteStepIndex, hasSideWrite: sessionWritesIn(baseline).sideAtMs > 0 });
      // 이 세션이 쓴 저장소가 사라졌으면 그 안의 변경은 확인할 수 없다. unverified_scope에 그 경로를 적어 공개해야 통과한다.
      const scope = (Array.isArray(args?.unverified_scope) ? args.unverified_scope : []).map((x) => String(x ?? ""));
      const missingUndisclosed = missingTops.filter((rt) => (sessionWritesIn(baseline, rt).lastAtMs > 0 || inRepoClaimed(rt).length > 0) && !scope.some((x) => x.includes(rt)));
      const decision = missingUndisclosed.length ? withExtraViolations(gateDecision, missingUndisclosed.map((rt) => ({ rule: "R6", message: `이 세션이 쓴 저장소가 디스크에서 사라졌습니다: ${rt}. 그 안에서 바꾼 내용은 더 이상 확인할 수 없습니다. 의도한 삭제라면 unverified_scope에 이 경로를 적어 공개하세요.` }))) : gateDecision;
      const workerDefer = !decision.passed && isWorker && decision.violations.length > 0 && decision.violations.every((v) => v.rule === "R9");
      let finalDecision = decision;
      if (decision.passed || workerDefer) {
        const isRed = decision.verificationMode === "expected_fail";
        const hasExec = Boolean(ledger?.available && (isRed ? ((ledger.failedVerifyCommands?.length ?? 0) + (ledger.verificationCommands?.length ?? 0)) > 0 : (ledger.verificationCommands?.length ?? 0) > 0));
        const vKeys = [...new Set((isRed ? [ledger?.lastFailedVerifyKey, ledger?.lastFailedPlannerVerifyKey] : []).concat([ledger?.lastPassVerifyKey, ledger?.lastPassPlannerVerifyKey, ledger?.lastVerifyKey]).filter(Boolean))];
        const lastFail = (ledger?.lastFailedVerifyStepIndex ?? -1) >= 0 && (ledger?.lastFailedVerifyStepIndex ?? -1) >= (ledger?.lastVerifyStepIndex ?? -1);
        const allowLatest = isRed ? hasExec : (hasExec && !lastFail);
        const pending = [];
        const checkRepo = (tCwd, tTree, nonEx, isExtra, issue, repoLedger = ledger) => {
          let rec = { found: false, tree: null }, hasOther = false;
          if (ctx.conversationId) {
            for (const vk of vKeys) { const f = readVerifyTree(ctx.conversationId, vk, ctx.dataDir, tCwd); if (f.found) { rec = f; break; } }
            if (!rec.found && allowLatest) { const l = readLatestVerifyTree(ctx.conversationId, ctx.dataDir, tCwd); rec = l; hasOther = Boolean(l.hasOtherRepo); }
          }
          if (rec.found) {
            if (rec.tree === null) return false;
            const changedSinceVerify = (tTree && rec.tree !== tTree) ? diffTreesChangedFiles(tCwd, rec.tree, tTree, ctx.dataDir, { scopeKey: baseKey }) : [];
            const onlyEx = Array.isArray(changedSinceVerify) && changedSinceVerify.length > 0 && changedSinceVerify.every((f) => isExemptDocOrAssetPath(f));
            const foreignOnly = (() => {
              if (!Array.isArray(changedSinceVerify) || !changedSinceVerify.length) return false;
              if (!repoLedger?.available || !repoLedger.hasInRepoNonExemptWrite || repoLedger.lastInRepoWriteStepIndex < 0) return false;
              if ((repoLedger.lastVerifyStepIndex ?? -1) <= repoLedger.lastInRepoWriteStepIndex) return false;
              const owned = new Set([...(repoLedger.inRepoModifiedFiles ?? []), ...inRepoClaimed(tCwd)].filter((f) => !isExemptDocOrAssetPath(f)));
              if (!owned.size) return false;
              const nonExSince = changedSinceVerify.filter((f) => !isExemptDocOrAssetPath(f));
              return nonExSince.length > 0 && nonExSince.every((f) => !owned.has(f));
            })();
            if (tTree && (rec.tree === tTree || onlyEx)) { if (issue) pending.push({ tree: tTree, diag: { conversationId: ctx.conversationId, tier: decision.tier, host: ctx.host } }); return true; }
            if (tTree && foreignOnly) return true;
            return !tTree;
          }
          if (hasExec && hasOther) return false;
          if (hasExec && repoLedger?.lastVerifyIsPostEdit && (repoLedger.lastVerifyStepIndex ?? -1) > (repoLedger.lastWriteStepIndex ?? -1) && tTree) {
            if (issue) pending.push({ tree: tTree, diag: { conversationId: ctx.conversationId, tier: decision.tier, host: ctx.host, postEditVerify: true } });
            return true;
          }
          if (!hasExec && tTree && nonEx.length) {
            if (isExtra || decision.verificationMode !== "not_applicable") return false;
            if (issue) pending.push({ tree: tTree, diag: { conversationId: ctx.conversationId, tier: decision.tier, host: ctx.host, fallback: true } });
          }
          return true;
        };
        let treeMis = untouchedCurRepo ? false : Boolean(curTree && !checkRepo(curTop || ctx.cwd, curTree, curNonEx, false, true, ledger)), fpFail = untouchedCurRepo ? false : fpUnavail;
        for (const r of activeExtraRepos) {
          if (!r.repoTree) { fpFail = true; continue; }
          if (r.repoTree === r.baseTree || r.repoHasReceipt || (r.repoDiff.length && r.repoDiff.every((f) => isExemptDocOrAssetPath(f)))) continue;
          const nonEx = [...new Set([...r.repoDiff, ...r.repoHeadDiff])].filter((f) => !isExemptDocOrAssetPath(f));
          if (!checkRepo(r.repoTop, r.repoTree, nonEx, true, true, ledgerForExtraRepo(r.repoTop))) treeMis = true;
        }
        const canMarkIgn = !hasExec || !curTree || pending.length > 0 || !treeMis;
        let nativeRes = null;
        const env = defaults.env ?? process.env, nMode = resolveNativeGateMode(env, cfg);
        const hasWork = !untouchedCurRepo && (curNonEx.length > 0 || (decision.risk?.nonExemptFiles?.length ?? 0) > 0);
        if (!treeMis && !fpFail && decision.verificationMode === "pass" && curTop && curTree && hasWork) {
          const cmds = claimedRuns.filter((r) => r?.outcome === "pass" && String(r?.command ?? "").trim()).map((r) => String(r.command).trim());
          const invoke = nMode === "force" || (nMode === "auto" && resolveNativeHarnessBinary(env, cfg).available && cmds.length > 0 && cmds.every((c) => classifyCommand(c) === "verification"));
          if (invoke && cmds.length) {
            const baseRef = resolveSafeBaseRefForNative(curTop, baseline);
            const plan = planNativeVerifyExecution({ repoRoot: curTop, changedFiles: curNonEx.length ? curNonEx : (decision.risk?.nonExemptFiles ?? []), commands: cmds, baseRef, env, config: cfg });
            nativeRes = runNativeVerify({ cwd: curTop, commands: plan.effectiveCommands, baseRef, dataDir: ctx.dataDir, env, config: cfg, allowTestMutation: true, allowUnstructured: true, timeoutMs: plan.timeoutMs });
            if (!nativeRes.skipped && !nativeRes.passed && nMode === "auto" && !testInfra?.detected && nativeRes.failureKind === "verify_command_failed" && /\b(?:NO TESTS RAN|collected 0 items|no test files)\b/i.test(String(nativeRes.error ?? ""))) {
              nativeRes = { ...nativeRes, skipped: true, passed: true, reason: "empty_runner_auto_fallback" };
            }
          }
        }
        if (nativeRes && !nativeRes.skipped && !nativeRes.passed) {
          finalDecision = applyNativeVerificationToDecision(workerDefer ? { ...decision, violations: [] } : decision, { ...nativeRes, formattedMessage: formatNativeFailureMessage(nativeRes) });
        } else if (!treeMis && !fpFail) {
          const nDiag = nativeRes?.passed && nativeRes.nativeReceipt ? { nativeReceipt: nativeRes.nativeReceipt } : {};
          for (const it of pending) { try { (workerDefer ? writeWorkerTreeReceiptForOid : writeTreeReceiptForOid)(baseKey, it.tree, ctx.dataDir, { ...it.diag, ...nDiag }); } catch {} }
          // 영수증이 덮은 이 세션의 쓰기를 남겨, 이 세션이 끝나 기준선이 지워져도 다른 세션이 이 파일을 떠안지 않게 한다.
          if (!workerDefer && baseKey && curTop && curTree && pending.some((it) => it.tree === curTree)) recordVerifiedWrites(baseKey, curTop, [...ownFiles, ...curClaimedInRepo], ctx.dataDir);
          if (baseKey && effLocalIgn.length && canMarkIgn) { try { markIgnoredWritesVerified(baseKey, effLocalIgn.map((e) => e.absPath), ctx.dataDir, workerDefer ? { workerOnly: true } : {}); } catch {} }
          finalDecision = workerDefer
            ? applyNativeVerificationToDecision({ ...decision, passed: true, violations: [], auditDeferredToParent: true, receiptText: `[완료 검증 통과 (감사 부모 이관)] 위험 등급 ${decision.tier}, 워커 검증(R1~R8) 확인 완료.` }, nativeRes)
            : (nativeRes && !nativeRes.skipped ? applyNativeVerificationToDecision(decision, nativeRes) : decision);
        } else {
          finalDecision = withExtraViolations(workerDefer ? { ...decision, violations: [] } : decision, [{ rule: "R6", message: fpFail ? "작업 트리 지문을 계산할 수 없어 검증 시점 트리와 현재 트리의 일치를 증명할 수 없습니다." : "마지막 검증 뒤 작업 트리가 바뀌었다. 검증이 추적 파일을 고쳤거나 검증 뒤 수정했다. 다시 실행하라" }]);
        }
      }
      const dh = computeRuntimeCodeHash(), drifted = Boolean(BOOT_RUNTIME_HASH && dh && BOOT_RUNTIME_HASH !== dh);
      if (baseKey) { try { recordTurnGateOutcome(baseKey, { passed: finalDecision.passed, clearCarried: !finalDecision.auditDeferredToParent, rules: [...new Set((finalDecision.violations ?? []).map((v) => v?.rule).filter(Boolean))], summary: (finalDecision.violations ?? []).map((v) => `[${v.rule}] ${v.message}`).join("; "), serverRuntimeHash: BOOT_RUNTIME_HASH, diskRuntimeHash: dh, codeDrifted: drifted }, ctx.dataDir); } catch {} }
      const notice = drifted ? `\n[자가 진단] 상주 MCP 서버 코드 불일치(server=${BOOT_RUNTIME_HASH}, disk=${dh}).` : "";
      return textResult(`${finalDecision.receiptText}${notice}\n${JSON.stringify({ passed: finalDecision.passed, tier: finalDecision.tier, violations: finalDecision.violations, ...(finalDecision.auditDeferredToParent ? { auditDeferredToParent: true } : {}), ...(finalDecision.nativeGate ? { nativeGate: finalDecision.nativeGate } : {}) })}`, !finalDecision.passed, ctx.host);
    }
    if (name === "manage_handoff") {
      const act = String(args.action ?? ""), gl = readGitLedger(ctx.cwd), hEnv = defaults.env ?? process.env;
      const ledger = ctx.transcriptPath ? readTurnLedger(ctx.transcriptPath, ctx.cwd, { dataDir: ctx.dataDir }) : null;
      if (act === "save") {
        const s = saveHandoffSnapshot({ cwd: ctx.cwd, gitRoot: gl.gitRoot, gitLedger: gl, ledger, objective: args.objective, verifiedFacts: args.verified_facts, remainingTasks: args.remaining_tasks, failedApproaches: args.failed_approaches, openRisks: args.open_risks, pinOwner: args.pin_owner, host: ctx.host, dataDir: ctx.handoffDataDir, env: hEnv });
        return s.ok ? textResult(`${s.message}\n${JSON.stringify({ ok: true, snapshotId: s.snapshotId })}`, false, ctx.host) : textResult(`[핸드오프 저장 실패] ${s.error}`, true, ctx.host);
      }
      if (act === "load") { const l = loadHandoffSnapshot({ cwd: ctx.cwd, gitRoot: gl.gitRoot, snapshotId: args.snapshot_id, gitLedger: gl, dataDir: ctx.handoffDataDir, env: hEnv }); return l.ok ? textResult(l.formattedText, false, ctx.host) : textResult(`[핸드오프 불러오기 실패] ${l.error}`, true, ctx.host); }
      if (act === "list" || act === "list_pinned") return textResult(JSON.stringify(listHandoffSnapshots({ cwd: ctx.cwd, gitRoot: gl.gitRoot, dataDir: ctx.handoffDataDir, pinnedOnly: act === "list_pinned", env: hEnv }), null, 2), false, ctx.host);
      if (act === "pin" || act === "unpin") { const r = setHandoffPin({ cwd: ctx.cwd, gitRoot: gl.gitRoot, snapshotId: args.snapshot_id, pinned: act === "pin", pinOwner: args.pin_owner, dataDir: ctx.handoffDataDir, env: hEnv }); return textResult(JSON.stringify(r, null, 2), !r.ok, ctx.host); }
      if (act === "clear") return textResult(JSON.stringify(clearHandoffSnapshots({ cwd: ctx.cwd, gitRoot: gl.gitRoot, dataDir: ctx.handoffDataDir, env: hEnv }), null, 2), false, ctx.host);
      return textResult(`지원하지 않는 manage_handoff action: ${act}`, true, ctx.host);
    }
    if (name === "manage_squad" || name === "manage_ulw") {
      const act = String(args.action ?? "");
      const sEnv = defaults.env ?? process.env;
      try {
        if (act === "runners") return textResult(JSON.stringify(inspectUlwReadiness({ env: sEnv, root: ctx.cwd }), null, 2), false, ctx.host);
        if (!isSquadOffAllowedAction(act) && isSquadDisabled([ctx.cwd, defaults.cwd ?? process.cwd()], sEnv)) return textResult(JSON.stringify(SQUAD_DISABLED), true, ctx.host);
        if (act === "plan") {
          const res = planUlwRun({ ...(args.spec ?? {}), env: defaults.env ?? process.env });
          return textResult(JSON.stringify(res, null, 2), !res.ok, ctx.host);
        }
        if (act === "start_detached") {
          const spec = args.spec ?? {};
          const p = planUlwRun({ ...spec, env: defaults.env ?? process.env });
          if (!p.ok) return textResult(JSON.stringify(p, null, 2), true, ctx.host);
          const bg = spawnDetachedUlwRun({ repoRoot: ctx.cwd, specObj: spec, runId: args.run_id || spec.runId || `ulw-${Date.now().toString(36)}`, dataDir: ctx.dataDir, env: defaults.env ?? process.env });
          if (!bg.ok) return textResult(JSON.stringify(bg, null, 2), true, ctx.host);
          const { absRoot, wsKey, safeRunId, runDir } = runDirInfo(ctx, bg.runId);
          if (ctx.conversationId) {
            try { ctrl.subscribeNotice(ctx.dataDir, wsKey, ctx.conversationId, safeRunId); } catch {}
          }
          const enriched = {
            ...bg,
            runDir,
            notify: {
              command: `node ${SERVER_FILE_PATH} --cli squad wait --cwd ${absRoot} --run-id ${safeRunId} --until-done`,
            },
          };
          return textResult(JSON.stringify(enriched, null, 2), false, ctx.host);
        }
        if (act === "retry" || act === "amend") {
          const safeRunId = assertSafeId(args.run_id || "", "run_id");
          const st = loadUlwRunState({ repoRoot: ctx.cwd, runId: safeRunId, dataDir: ctx.dataDir });
          if (!st) return textResult(JSON.stringify({ ok: false, code: "ERR_RUN_NOT_FOUND" }), true, ctx.host);
          const { absRoot, wsKey, runDir } = runDirInfo(ctx, safeRunId);
          const lv = ctrl.readLiveness(runDir);
          if (st.status === "running" && lv.state === "alive") {
            return textResult(JSON.stringify({ ok: false, code: "ERR_RUN_STILL_ACTIVE", error: "실행 중인 작업은 정착 후 retry/amend할 수 있습니다." }), true, ctx.host);
          }
          const cliArgs = [SERVER_FILE_PATH, "--cli", "squad", act, "--cwd", absRoot, "--run-id", safeRunId, "--data-dir", ctx.dataDir];
          if (act === "retry" && Array.isArray(args.node_ids) && args.node_ids.length) {
            cliArgs.push("--nodes", args.node_ids.map((x) => String(x)).join(","));
          }
          if (act === "amend") {
            if (!args.spec || typeof args.spec !== "object") {
              return textResult(JSON.stringify({ ok: false, code: "ERR_SPEC_REQUIRED", error: "amend에는 spec 객체가 필요합니다." }), true, ctx.host);
            }
            const specPath = join(runDir, `amend-spec-${Date.now().toString(36)}.json`);
            writeFileAtomic(specPath, JSON.stringify(args.spec, null, 2), 0o600);
            cliArgs.push("--spec", specPath);
          }
          const child = spawn(process.execPath, cliArgs, { cwd: absRoot, detached: true, stdio: "ignore", env: defaults.env ?? process.env });
          child.unref();
          if (ctx.conversationId) {
            try { ctrl.subscribeNotice(ctx.dataDir, wsKey, ctx.conversationId, safeRunId); } catch {}
          }
          const enriched = {
            ok: true,
            action: act,
            detached: true,
            pid: child.pid ?? null,
            runId: safeRunId,
            runDir,
            notify: {
              command: `node ${SERVER_FILE_PATH} --cli squad wait --cwd ${absRoot} --run-id ${safeRunId} --until-done`,
            },
          };
          return textResult(JSON.stringify(enriched, null, 2), false, ctx.host);
        }
        if (act === "status") {
          const st = loadUlwRunState({ repoRoot: ctx.cwd, runId: args.run_id, dataDir: ctx.dataDir });
          if (!st) return textResult(JSON.stringify({ ok: false, code: "ERR_RUN_NOT_FOUND" }), true, ctx.host);
          const { runDir } = runDirInfo(ctx, args.run_id);
          const lv = ctrl.readLiveness(runDir);
          const payload = {
            ok: true,
            liveness: lv.state,
            livenessDetail: lv,
            ...(lv.state === "dead" ? { hint: "엔진이 종료되었습니다. retry로 이어서 실행할 수 있습니다." } : {}),
            state: st,
          };
          return textResult(JSON.stringify(payload, null, 2), false, ctx.host);
        }
        if (act === "wait") {
          const { wsKey, safeRunId, runDir } = runDirInfo(ctx, args.run_id);
          const rawTo = args.timeout_ms === undefined || args.timeout_ms === null ? 25_000 : Number(args.timeout_ms);
          const timeoutMs = Math.min(50_000, Math.max(10, Number.isFinite(rawTo) ? rawTo : 25_000));
          const sinceSeq = Number(args.since_seq ?? 0);
          return Promise.resolve(ctrl.waitForRun(runDir, { timeoutMs, sinceSeq })).then(
            (res) => {
              if (res?.done && ctx.conversationId) {
                try { ctrl.markNotified(ctx.dataDir, wsKey, ctx.conversationId, safeRunId); } catch {}
              }
              return textResult(JSON.stringify({ ok: true, ...res }, null, 2), false, ctx.host);
            },
            (e) => textResult(JSON.stringify({ ok: false, code: e?.code || "ERR_ULW", error: String(e?.message ?? e) }), true, ctx.host),
          );
        }
        if (act === "events") {
          const { runDir } = runDirInfo(ctx, args.run_id);
          const res = ctrl.readEventsSince(runDir, Number(args.since_seq ?? 0), Number(args.limit ?? 100));
          return textResult(JSON.stringify({ ok: true, ...res }, null, 2), false, ctx.host);
        }
        if (act === "cancel") {
          const { runDir } = runDirInfo(ctx, args.run_id);
          const queued = ctrl.enqueueControl(runDir, {
            type: "cancel",
            payload: { reason: String(args.reason ?? "") },
            by: { host: ctx.host, conversationId: ctx.conversationId },
          });
          return textResult(JSON.stringify({ ok: true, accepted: true, commandId: queued.commandId }, null, 2), false, ctx.host);
        }
        if (act === "steer") {
          const { runDir } = runDirInfo(ctx, args.run_id);
          const queued = ctrl.enqueueControl(runDir, {
            type: "steer",
            payload: {
              text: String(args.text ?? ""),
              nodeId: args.node_id ?? null,
              restart: Boolean(args.restart),
            },
            by: { host: ctx.host, conversationId: ctx.conversationId },
          });
          return textResult(JSON.stringify({ ok: true, accepted: true, commandId: queued.commandId }, null, 2), false, ctx.host);
        }
        if (act === "verify_citations") {
          const vc = verifyCitationSpans(ctx.cwd, args.citations ?? []);
          return textResult(JSON.stringify(vc, null, 2), !vc.ok, ctx.host);
        }
        if (act === "library_list") return textResult(JSON.stringify(listGraphTemplates({ cwd: ctx.cwd, env: defaults.env ?? process.env }), null, 2), false, ctx.host);
        if (act === "library_save") return textResult(JSON.stringify(saveGraphTemplate({ name: args.name, definition: args.spec, scope: args.scope || "project", cwd: ctx.cwd, env: defaults.env ?? process.env }), null, 2), false, ctx.host);
        if (act === "library_load") return textResult(JSON.stringify(loadGraphTemplate({ name: args.name, vars: args.vars ?? {}, suffix: args.suffix, cwd: ctx.cwd, env: defaults.env ?? process.env }), null, 2), false, ctx.host);
        if (act === "library_delete") {
          const del = deleteGraphTemplate({ name: args.name, scope: args.scope || "project", cwd: ctx.cwd, env: defaults.env ?? process.env });
          return textResult(JSON.stringify(del, null, 2), !del.ok, ctx.host);
        }
        return textResult(`지원하지 않는 ${name} action: ${act}`, true, ctx.host);
      } catch (e) {
        return textResult(JSON.stringify({ ok: false, code: e?.code || "ERR_ULW", error: String(e?.message ?? e) }), true, ctx.host);
      }
    }
    return textResult(`알 수 없는 도구: ${name}`, true, ctx.host);
  }
  const canHotDelegate = Object.keys(defaults).every((k) => k === "host") && String(process.env.HSTACK_MCP_DELEGATED ?? "") !== "1";
  function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return null;
    const { id, method, params } = msg;
    if (typeof method !== "string") return { jsonrpc: "2.0", id: id ?? null, error: { code: -32600, message: "Invalid Request" } };
    if (id === undefined) return null;
    if (canHotDelegate && (method === "tools/call" || method === "tools/list")) {
      const dh = computeRuntimeCodeHash();
      if (BOOT_RUNTIME_HASH && dh && BOOT_RUNTIME_HASH !== dh) {
        return delegateFreshRpc(msg, { host: defaults.host ?? "" }).then((delegated) => delegated ?? handleMessageLocal(msg));
      }
    }
    return handleMessageLocal(msg);
  }
  function handleMessageLocal(msg) {
    const { id, method, params } = msg;
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: SERVER_INFO } };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    if (method === "tools/call") {
      try {
        const res = callTool(params?.name, params?.arguments ?? {});
        if (res && typeof res.then === "function") {
          return res.then(
            (resolved) => ({ jsonrpc: "2.0", id, result: resolved }),
            (e) => ({ jsonrpc: "2.0", id, result: textResult(`[MCP 내부 오류] ${String(e?.message ?? e).slice(0, 300)}`, true, defaults.host ?? HOSTS.ANTIGRAVITY) }),
          );
        }
        return { jsonrpc: "2.0", id, result: res };
      } catch (e) {
        return { jsonrpc: "2.0", id, result: textResult(`[MCP 내부 오류] ${String(e?.message ?? e).slice(0, 300)}`, true, defaults.host ?? HOSTS.ANTIGRAVITY) };
      }
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
  const fn = (m) => handleMessage(m);
  return Object.assign(fn, { handleMessage, callTool, tools: TOOLS });
}

const outJson = (obj, code = 0) => { process.stdout.write(JSON.stringify(obj) + "\n"); return code; };
const parseCsv = (s) => String(s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

function runCliVerify(argv) {
  let cwd = process.cwd(), dataDir, verifyCmd = "", assessment = "", cid = "", rootCid = "", tp = "";
  const mod = [], insp = [];
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (v === undefined) return outJson({ ok: false, passed: false, error: `옵션 값 누락: ${k}` }, 1);
    if (k === "--cwd") cwd = v; else if (k === "--data-dir") dataDir = v; else if (k === "--modified") mod.push(...parseCsv(v));
    else if (k === "--inspected") insp.push(...parseCsv(v)); else if (k === "--verify-cmd") verifyCmd = v; else if (k === "--assessment") assessment = v;
    else if (k === "--conversation-id") cid = v; else if (k === "--root-conversation-id") rootCid = v; else if (k === "--transcript") tp = v;
    else return outJson({ ok: false, passed: false, error: `알 수 없는 옵션: ${k}` }, 1);
    i++;
  }
  const rCwd = resolve(cwd), dDir = dataDir ? resolve(dataDir) : defaultDataDir();
  if (hasUnsafePathSymlink(rCwd) || hasUnsafePathSymlink(dDir) || (tp && hasUnsafePathSymlink(tp))) return outJson({ ok: false, passed: false, error: "심볼릭 링크 경로는 허용되지 않습니다." }, 1);
  if (!verifyCmd.trim() || classifyCommand(verifyCmd) !== "verification") return outJson({ ok: false, passed: false, error: "허용되지 않는 검증 명령입니다.", violations: [{ rule: "R5", message: "허용되지 않는 검증 명령입니다." }] }, 1);
  const baseKey = rootCid || cid || "", isWorker = Boolean(rootCid && cid && rootCid !== cid), objOpts = baseKey ? { scopeKey: baseKey } : { ephemeral: true };
  const preTree = computeWorktreeFingerprint(rCwd, dDir, objOpts);
  const rawTo = Number(process.env.HSTACK_VERIFY_TIMEOUT_MS), expTo = Number.isFinite(rawTo) && rawTo >= 1000 ? rawTo : null;
  const cfg = loadProjectConfig(rCwd), meta = resolveGitPathsAndHead(rCwd), curTop = meta?.top ?? null;
  const baseline = baseKey ? readTurnBaseline(baseKey, dDir, rCwd) : null;
  const nMode = resolveNativeGateMode(process.env, cfg), nBin = resolveNativeHarnessBinary(process.env, cfg);
  if (nMode === "force" && !nBin.available) return outJson({ ok: false, passed: false, exitCode: 1, error: `genius-harness 바이너리 없음(${nBin.reason})`, violations: [{ rule: "R6", message: "네이티브 검증 바이너리 누락" }] }, 1);
  const runShell = (toMs) => { const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; return spawnSync("sh", ["-c", verifyCmd], { cwd: rCwd, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: toMs }); };
  let nativeRes = null, nativeFail = null, executed = false;
  if (nMode !== "off" && nBin.available && curTop) {
    const baseRef = resolveSafeBaseRefForNative(curTop, baseline);
    const dCh = (baseline?.matchedTree && preTree && baseline.matchedTree !== preTree) ? (diffTreesChangedFiles(rCwd, baseline.matchedTree, preTree, dDir, { scopeKey: baseKey }) ?? []) : [];
    const hCh = baseline?.matchedHead ? diffHeadChangedFiles(rCwd, baseline.matchedHead, meta?.head) : [];
    const preNonEx = [...new Set([...dCh, ...hCh, ...mod])].filter((f) => !isExemptDocOrAssetPath(f));
    const plan = planNativeVerifyExecution({ repoRoot: curTop, changedFiles: preNonEx, commands: [verifyCmd], baseRef, env: process.env, config: cfg, explicitTimeoutMs: expTo });
    if (plan.narrowed) {
      const fr = runShell(Math.max(expTo ?? 120_000, plan.timeoutMs));
      if (fr.error || fr.signal || fr.status !== 0) return outJson({ ok: false, passed: false, exitCode: fr.status ?? 1, error: "검증 명령 실패", violations: [{ rule: "R7", message: `검증 명령 실패(exit=${fr.status ?? 1})` }] }, 1);
      const midTree = computeWorktreeFingerprint(rCwd, dDir, objOpts);
      if (!preTree || !midTree || preTree !== midTree) return outJson({ ok: false, passed: false, exitCode: 86, error: "전체 검증 중 트리 변조", violations: [{ rule: "R6", message: "검증 도중 추적 파일이 변경되었습니다." }] }, 1);
      executed = true;
    }
    nativeRes = runNativeVerify({ cwd: rCwd, commands: plan.effectiveCommands, baseRef, dataDir: dDir, env: process.env, config: cfg, allowTestMutation: true, allowUnstructured: true, timeoutMs: plan.timeoutMs });
    if (nativeRes.executed) executed = true;
    if (!nativeRes.skipped && !nativeRes.passed) {
      nativeFail = nativeRes;
      if (["tree_mutated_exit_86", "verify_command_failed", "native_reentrant_blocked", "native_setup_error"].includes(nativeRes.failureKind)) {
        const m = formatNativeFailureMessage(nativeRes);
        return outJson({ ok: false, passed: false, exitCode: nativeRes.exitCode ?? 1, nativeExitCode: nativeRes.exitCode ?? 1, failureKind: nativeRes.failureKind, error: m, violations: [{ rule: nativeRes.rule || "R7", message: m }] }, 1);
      }
    } else if (nativeRes.skipped && nMode === "force") return outJson({ ok: false, passed: false, exitCode: 1, error: `강제 모드 네이티브 건너뜀(${nativeRes.reason})`, violations: [{ rule: "R6", message: "네이티브 검증 건너뜀" }] }, 1);
  }
  if (!executed && !nativeFail) {
    const r = runShell(expTo ?? 120_000);
    if (r.error || r.signal || r.status !== 0) return outJson({ ok: false, passed: false, exitCode: r.status ?? 1, error: "검증 명령 실패", violations: [{ rule: "R7", message: `검증 명령 실패(exit=${r.status ?? 1})` }] }, 1);
  }
  const postTree = computeWorktreeFingerprint(rCwd, dDir, objOpts);
  if (!preTree || !postTree || preTree !== postTree) return outJson({ ok: false, passed: false, error: "검증 전후 작업 트리 지문 불일치", violations: [{ rule: "R6", message: "검증 도중 추적 파일이 변경되었습니다." }] }, 1);
  const gl = readGitLedger(rCwd), testInfra = detectTestInfrastructure(rCwd);
  const { fpUnavail, diffCh: dCh, headCh: hCh, extraUnrec, extraRepos, missingTops, localIgn, extraIgn, scopedLines } = collectRepoVerificationDelta({ cwd: rCwd, dataDir: dDir, baseKey, baseline, meta, curTree: postTree, isWorker, objOpts });
  const fbDirty = ((!baseline?.exists || fpUnavail) && gl?.available) ? gl.allDirtyFiles.filter((f) => !f.endsWith("/")) : [];
  const baseChanged = [...new Set([...dCh, ...hCh, ...fbDirty, ...localIgn.map((e) => (curTop && e.gitTop === curTop ? e.relPath : e.absPath)).filter(Boolean)])];
  const ledger = tp
    ? (() => { const r = readTurnLedger(tp, rCwd, { dataDir: dDir }); const next = Math.max(r.lastWriteStepIndex ?? 0, r.lastVerifyStepIndex ?? 0, r.lastFailedVerifyStepIndex ?? 0) + 1; return { ...r, verificationCommands: [...(r.verificationCommands ?? []), { command: verifyCmd, stepIndex: next, outcome: "pass" }], lastVerifyStepIndex: next }; })()
    : { available: true, host: HOSTS.ANTIGRAVITY, cwd: rCwd, modifiedFiles: [...new Set([...mod, ...baseChanged])], inspectedFiles: [...insp], verificationCommands: [{ command: verifyCmd, stepIndex: 2, outcome: "pass" }], failedVerifyCommands: [], destructiveSignals: [], lastWriteStepIndex: 1, lastVerifyStepIndex: 2, lastFailedVerifyStepIndex: -1, auditVerdict: null, lastAuditStepIndex: -1 };
  const owned = tp ? filterOwnedExtraRepos({ extraRepos, extraUnrec, extraIgn, transcriptPath: tp, curTop, curCwd: rCwd, curLedger: ledger, claimedModRaw: mod, dataDir: dDir, baseline }) : null;
  const cliExtraUnrec = owned ? owned.filteredExtraUnrec : extraUnrec;
  const missingWritten = missingTops.filter((rt) => sessionWritesIn(baseline, rt).lastAtMs > 0);
  const extraVs = [
    ...(cliExtraUnrec.length ? [{ rule: "R2", message: `추가 저장소/무시 파일 미검증 변경: ${cliExtraUnrec.slice(0, 5).join(", ")}` }] : []),
    ...missingWritten.map((rt) => ({ rule: "R6", message: `이 세션이 쓴 저장소가 디스크에서 사라졌습니다: ${rt}. 그 안에서 바꾼 내용은 확인할 수 없습니다.` })),
  ];
  const decision = decideVerificationGate({ claim: { modified_files: mod, inspected_files: insp, verification_runs: [{ command: verifyCmd, outcome: "pass" }], unverified_scope: [], self_assessment: assessment || `CLI verify 통과: ${verifyCmd}` }, ledger, gitLedger: scopedLines !== null && gl?.available ? { ...gl, diffStatLines: scopedLines } : gl, baselineChangedFiles: baseChanged, fingerprintUnavailable: fpUnavail, config: cfg, testInfra, cwd: rCwd, extraRepoWriteStepIndex: owned?.extraRepoWriteStepIndex ?? -1 });
  const vs = [...(decision.violations ?? []), ...extraVs, ...(nativeFail ? [{ rule: nativeFail.rule || "R7", message: formatNativeFailureMessage(nativeFail) }] : [])];
  const ok = decision.passed && !extraVs.length && !fpUnavail && !nativeFail;
  const defer = !ok && !extraVs.length && !fpUnavail && !nativeFail && isWorker && vs.length > 0 && vs.every((v) => v.rule === "R9");
  if (!ok && !defer) return outJson({ ok: false, passed: false, tier: decision.tier, violations: vs, receiptText: decision.receiptText, ...(nativeFail ? { exitCode: nativeFail.exitCode ?? 1, failureKind: nativeFail.failureKind, error: formatNativeFailureMessage(nativeFail) } : {}) }, 1);
  const nRec = nativeRes?.passed && nativeRes.nativeReceipt ? nativeRes.nativeReceipt : null;
  const nSum = nRec ? { backend: nRec.backend, diffGuardClean: nRec.diffGuardClean, revertProved: nRec.revertProved, receiptHash: nRec.receiptHash, receiptId: nRec.receiptId, policyHash: nRec.policyHash } : undefined;
  const diag = { conversationId: cid || "cli-verify", tier: decision.tier, host: HOSTS.ANTIGRAVITY, via: "cli-verify", ...(nRec ? { nativeReceipt: nRec } : {}) };
  const receipt = (defer ? writeWorkerTreeReceiptForOid : writeTreeReceiptForOid)(baseKey, postTree, dDir, diag);
  if (baseKey && localIgn.length) { try { markIgnoredWritesVerified(baseKey, localIgn.map((e) => e.absPath), dDir, defer ? { workerOnly: true } : {}); } catch {} }
  if (baseKey && !defer) { try { recordTurnGateOutcome(baseKey, { passed: true }, dDir); } catch {} }
  return outJson({ ok: true, passed: true, tier: decision.tier, treeOid: postTree, receiptKind: receipt ? (defer ? "worker" : "tree") : "none", ...(defer ? { auditDeferredToParent: true } : {}), violations: [], ...(nSum ? { nativeGate: nSum } : {}) }, 0);
}

async function runCliRelay(argv) {
  let cwd = process.cwd(), dataDir, objective = "자동 세대 교체 인수인계", pinOwner = "relay", model = "inherit", title = "", archive = false, depth = 0;
  const facts = [], tasks = [], failed = [], risks = [];
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--archive-current") { archive = true; continue; }
    const v = argv[i + 1];
    if (v === undefined) return outJson({ ok: false, relayed: false, error: `옵션 값 누락: ${k}` }, 1);
    if (k === "--cwd") cwd = v; else if (k === "--data-dir") dataDir = v; else if (k === "--objective") objective = v;
    else if (k === "--fact") facts.push(v); else if (k === "--task") tasks.push(v); else if (k === "--failed") failed.push(v);
    else if (k === "--risk") risks.push(v); else if (k === "--pin-owner") pinOwner = v; else if (k === "--relay-depth") depth = Math.max(0, Math.floor(Number(v) || 0));
    else if (k === "--model") model = v; else if (k === "--title") title = v; else return outJson({ ok: false, relayed: false, error: `알 수 없는 옵션: ${k}` }, 1);
    i++;
  }
  const rCwd = resolve(cwd), dDir = dataDir ? resolve(dataDir) : defaultDataDir();
  if (hasUnsafePathSymlink(rCwd) || hasUnsafePathSymlink(dDir)) return outJson({ ok: false, relayed: false, error: "심볼릭 링크 경로 금지" }, 1);
  const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS ?? "").trim();
  if (lsAddr && (!LOOPBACK_RE.test(lsAddr) || Number(LOOPBACK_RE.exec(lsAddr)[1]) > 65535)) return outJson({ ok: false, relayed: false, error: "루프백 호스트:포트만 허용됩니다." }, 1);
  let activeDepth = 0;
  try { const l = listHandoffSnapshots({ cwd: rCwd, dataDir: dataDir ?? null }).snapshots; activeDepth = Math.max(0, Math.floor(Number((l.find((s) => !s.auto) ?? l[0])?.relayDepth ?? 0) || 0)); } catch {}
  const effDepth = Math.max(depth, activeDepth);
  if (effDepth >= MAX_RELAY_DEPTH) return outJson({ ok: false, relayed: false, relayDepth: effDepth, error: `relayDepth 상한(${MAX_RELAY_DEPTH}) 도달` }, 1);
  const nextDepth = lsAddr ? effDepth + 1 : effDepth;
  const hoDir = join(resolveSharedHandoffBaseDir(dataDir ?? null), computeWorkspaceKey(rCwd)), latestP = join(hoDir, "latest.json");
  const prevLatest = existsSync(latestP) && !isSymlink(latestP) ? (() => { try { return readFileSync(latestP, "utf8"); } catch { return null; } })() : null;
  const saved = saveHandoffSnapshot({ cwd: rCwd, objective, verifiedFacts: facts, remainingTasks: tasks, failedApproaches: failed, openRisks: risks, pinOwner, host: process.env.HSTACK_HOST || HOSTS.ANTIGRAVITY, dataDir: dataDir ?? null, relayDepth: nextDepth });
  if (!saved.ok) return outJson({ ok: false, relayed: false, error: saved.error }, 1);
  if (!lsAddr) return outJson({ ok: true, relayed: false, snapshotId: saved.snapshotId, relayDepth: nextDepth, message: "핀 고정 스냅샷 저장 완료(LS 주소 미설정)." }, 0);
  const rollback = () => { try { rmSync(join(hoDir, `${saved.snapshotId}.json`), { force: true }); if (prevLatest !== null) writeFileAtomic(latestP, prevLatest, 0o600); else rmSync(latestP, { force: true }); } catch {} };
  const headers = { "Content-Type": "application/json", "Connect-Protocol-Version": "1", ...(process.env.ANTIGRAVITY_CSRF_TOKEN ? { "x-antigravity-csrf-token": process.env.ANTIGRAVITY_CSRF_TOKEN.trim() } : {}) };
  let created = false, nextCid = "", archived = false;
  try {
    const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
      method: "POST", headers, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ ...(process.env.ANTIGRAVITY_PROJECT_ID ? { projectId: process.env.ANTIGRAVITY_PROJECT_ID.trim() } : {}), title: title || `Relay(${nextDepth}): ${objective.slice(0, 60)}`, ...(model !== "inherit" ? { model } : {}), tags: ["hstack-relay"], prompt: [{ text: `자동 세대 교체(depth=${nextDepth}): 먼저 manage_handoff(action:"load", snapshot_id:"${saved.snapshotId}")를 호출한 뒤 목표(${objective})를 완수하세요.` }] }),
    });
    if (!res.ok) { rollback(); return outJson({ ok: false, relayed: false, relayDepth: effDepth, error: `CreateConversation 실패(${res.status})` }, 1); }
    const j = await res.json().catch(() => ({}));
    nextCid = String(j?.conversation?.id ?? j?.id ?? ""); created = true;
    if (archive && process.env.ANTIGRAVITY_CONVERSATION_ID) {
      try { archived = (await fetch(`http://${lsAddr}/product.v1.ConversationService/UpdateConversation`, { method: "POST", headers, body: JSON.stringify({ conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID.trim(), annotations: { archived: true } }), signal: AbortSignal.timeout(10_000) })).ok; } catch {}
    }
  } catch (e) { if (!created) rollback(); return outJson({ ok: false, relayed: false, relayDepth: created ? nextDepth : effDepth, error: String(e?.message ?? e).slice(0, 200) }, 1); }
  return outJson({ ok: true, relayed: true, snapshotId: saved.snapshotId, relayDepth: nextDepth, nextConversationId: nextCid, archivedPrevious: archived }, 0);
}

async function runCliSquadControl(argv) {
  const act = argv[0] ?? "";
  let cwd = process.cwd(), dataDir, runId = "", untilDone = false, timeoutMs = null, sinceSeq = 0, limit = 100, reason = "", text = "", nodeId = null, restart = false, cid = process.env.HSTACK_CONVERSATION_ID || "";
  for (let i = 1; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--until-done") { untilDone = true; continue; }
    if (k === "--restart") { restart = true; continue; }
    const v = argv[i + 1];
    if (v === undefined) return outJson({ ok: false, error: `옵션 값 누락: ${k}` }, 1);
    if (k === "--cwd") cwd = v;
    else if (k === "--data-dir") dataDir = v;
    else if (k === "--run-id" || k === "--run") runId = v;
    else if (k === "--timeout-ms") timeoutMs = Number(v);
    else if (k === "--since-seq") sinceSeq = Number(v);
    else if (k === "--limit") limit = Number(v);
    else if (k === "--reason") reason = v;
    else if (k === "--text") text = v;
    else if (k === "--node-id") nodeId = v;
    else if (k === "--conversation-id") cid = v;
    else return outJson({ ok: false, error: `알 수 없는 옵션: ${k}` }, 1);
    i++;
  }
  if (!runId) return outJson({ ok: false, error: "--run-id가 필요합니다." }, 1);
  const rCwd = resolve(cwd), dDir = dataDir ? resolve(dataDir) : defaultDataDir();
  if (hasUnsafePathSymlink(rCwd) || hasUnsafePathSymlink(dDir)) return outJson({ ok: false, error: "심볼릭 링크 경로는 허용되지 않습니다." }, 1);
  try {
    const absRoot = resolveGitRootFast(rCwd) || rCwd;
    const wsKey = computeWorkspaceKey(absRoot);
    const safeRunId = assertSafeId(runId, "runId");
    const runDir = join(dDir, "ulw", wsKey, "runs", safeRunId);
    if (act === "wait") {
      const opts = {
        untilDone,
        sinceSeq: Number.isFinite(sinceSeq) ? sinceSeq : 0,
        ...(timeoutMs !== null && Number.isFinite(timeoutMs) ? { timeoutMs: Math.max(0, timeoutMs) } : {}),
      };
      const res = await waitForRun(runDir, opts);
      if (res?.done && cid) { try { markNotified(dDir, wsKey, cid, safeRunId); } catch {} }
      return outJson({ ok: true, ...res }, 0);
    }
    if (act === "events") {
      const res = readEventsSince(runDir, Number.isFinite(sinceSeq) ? sinceSeq : 0, Number.isFinite(limit) ? limit : 100);
      return outJson({ ok: true, ...res }, 0);
    }
    if (act === "cancel") {
      const queued = enqueueControl(runDir, {
        type: "cancel",
        payload: { reason: String(reason) },
        by: { host: process.env.HSTACK_HOST || HOSTS.ANTIGRAVITY, conversationId: cid },
      });
      return outJson({ ok: true, accepted: true, commandId: queued.commandId }, 0);
    }
    if (act === "steer") {
      const queued = enqueueControl(runDir, {
        type: "steer",
        payload: { text: String(text), nodeId: nodeId ?? null, restart },
        by: { host: process.env.HSTACK_HOST || HOSTS.ANTIGRAVITY, conversationId: cid },
      });
      return outJson({ ok: true, accepted: true, commandId: queued.commandId }, 0);
    }
    return outJson({ ok: false, error: `지원하지 않는 squad 제어 동작: ${act}` }, 1);
  } catch (e) {
    return outJson({ ok: false, code: e?.code || "ERR_ULW_CLI", error: String(e?.message ?? e) }, 1);
  }
}

if (isMainModule(import.meta.url)) {
  if (process.argv[2] === "--cli") {
    const sub = process.argv[3], argv = process.argv.slice(4);
    if (sub === "__mcp-rpc") {
      const rawIn = readFileSync(0, "utf8").trim();
      const msg = safeParseJson(rawIn, null);
      if (!msg || typeof msg !== "object") process.exit(1);
      const explicitHost = Object.values(HOSTS).includes(process.env.HSTACK_HOST) ? process.env.HSTACK_HOST : undefined;
      const resp = await Promise.resolve(createMcpServerHandler({ ...(explicitHost ? { host: explicitHost } : {}) }).handleMessage(msg));
      process.stdout.write(JSON.stringify(resp ?? null) + "\n");
      process.exit(0);
    }
    if (sub === "verify") process.exit(runCliVerify(argv));
    if (sub === "relay") process.exit(await runCliRelay(argv));
    if (sub === "loop2") { const { runCliLoop2 } = await import("../loop2/runner.mjs"); process.exit((await runCliLoop2(argv)).code ?? 1); }
    if (sub === "pstack") {
      const { runCliPstack } = await import("../pstack/sync.mjs");
      const r = runCliPstack(argv);
      process.exit(outJson(r.json, r.code));
    }
    if (sub === "squad" || sub === "ham" || sub === "ulw") {
      const candidateCwds = new Set([resolve(process.cwd())]);
      for (let i = 0; i < argv.length - 1; i++) {
        if (argv[i] === "--cwd" && argv[i + 1]) candidateCwds.add(resolve(argv[i + 1]));
      }
      if (!isSquadOffAllowedAction(squadCliAction(argv)) && isSquadDisabled([...candidateCwds], process.env)) process.exit(outJson(SQUAD_DISABLED, 1));
      if (["wait", "events", "cancel", "steer"].includes(argv[0])) process.exit(await runCliSquadControl(argv));
      const { runCliUlw } = await import("../ulw/engine.mjs");
      process.exit((await runCliUlw(argv)).code ?? 1);
    }
    if (sub === "gc") {
      const o = { dryRun: false };
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--dry-run") { o.dryRun = true; continue; }
        const v = argv[i + 1]; if (v === undefined) process.exit(4);
        if (argv[i] === "--data-dir") o.dataDir = resolve(v);
        else if (argv[i] === "--max-age-hours") { const h = Math.max(1, Number(v) || 48); o.baselineTtlMs = h * 3600e3; o.checkpointTtlMs = h * 3600e3; }
        else if (argv[i] === "--max-checkpoints") { o.maxCheckpoints = Math.max(1, Number(v) || 100); }
        else if (argv[i] === "--max-runs") { o.maxRuns = Math.max(1, Number(v) || 50); }
        else if (argv[i] !== "--cwd") process.exit(4);
        i++;
      }
      if (hasUnsafePathSymlink(o.dataDir ?? defaultDataDir())) process.exit(4);
      const r = runStorageGc(o);
      process.stdout.write(JSON.stringify(r, null, 2) + "\n");
      process.exit(r.ok ? 0 : 1);
    }
    if (sub === "handoff") {
      const act = argv[0] ?? "", args = { action: act, verified_facts: [], remaining_tasks: [], failed_approaches: [], open_risks: [] };
      if (!["save", "load", "list", "list_pinned", "pin", "unpin", "clear"].includes(act)) process.exit(outJson({ ok: false, error: `지원하지 않는 handoff action: ${act}` }, 1));
      let cwd = process.cwd(), dataDir;
      for (let i = 1; i < argv.length; i++) {
        const k = argv[i], v = argv[i + 1]; if (v === undefined) process.exit(outJson({ ok: false, error: `옵션 값 누락: ${k}` }, 1));
        if (k === "--cwd") cwd = v; else if (k === "--data-dir") dataDir = v; else if (k === "--id") args.snapshot_id = v;
        else if (k === "--objective") args.objective = v; else if (k === "--fact") args.verified_facts.push(v);
        else if (k === "--task") args.remaining_tasks.push(v); else if (k === "--failed") args.failed_approaches.push(v);
        else if (k === "--risk") args.open_risks.push(v); else if (k === "--pin-owner") args.pin_owner = v; else process.exit(outJson({ ok: false, error: `알 수 없는 옵션: ${k}` }, 1));
        i++;
      }
      if (hasUnsafePathSymlink(resolve(cwd)) || hasUnsafePathSymlink(dataDir ? resolve(dataDir) : defaultDataDir())) process.exit(outJson({ ok: false, error: "심볼릭 링크 경로는 허용되지 않습니다." }, 1));
      const res = createMcpServerHandler({ cwd: resolve(cwd), host: process.env.HSTACK_HOST || HOSTS.ANTIGRAVITY, cliMode: true, ...(dataDir ? { dataDir: resolve(dataDir) } : {}) }).callTool("manage_handoff", args);
      process.stdout.write((res?.content?.[0]?.text ?? "") + "\n");
      process.exit(res?.isError ? 1 : 0);
    }
    process.exit(1);
  }
  const explicitBootHost = Object.values(HOSTS).includes(process.env.HSTACK_HOST) ? process.env.HSTACK_HOST : undefined;
  const handler = createMcpServerHandler({ ...(explicitBootHost ? { host: explicitBootHost } : {}) });
  const send = (p, framed) => { const j = JSON.stringify(p); process.stdout.write(framed ? `Content-Length: ${Buffer.byteLength(j, "utf8")}\r\n\r\n${j}` : `${j}\n`); };
  const dispatch = (raw, framed) => {
    const bad = {}, req = safeParseJson(raw, bad);
    if (req === bad) { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, framed); return; }
    try {
      const r = handler.handleMessage(req);
      if (r && typeof r.then === "function") {
        r.then(
          (resolved) => { if (resolved) send(resolved, framed); },
          (e) => { if (req?.id !== undefined) send({ jsonrpc: "2.0", id: req.id, error: { code: -32603, message: String(e?.message ?? e).slice(0, 300) } }, framed); },
        );
      } else if (r) send(r, framed);
    } catch (e) {
      if (req?.id !== undefined) send({ jsonrpc: "2.0", id: req.id, error: { code: -32603, message: String(e?.message ?? e).slice(0, 300) } }, framed);
    }
  };
  let buf = Buffer.alloc(0);
  const drain = (flush = false) => {
    while (buf.length > 0) {
      let s = 0; while (s < buf.length && (buf[s] === 0x20 || buf[s] === 0x09 || buf[s] === 0x0d || buf[s] === 0x0a)) s++;
      if (s > 0) buf = buf.subarray(s);
      if (!buf.length) break;
      const nl = buf.indexOf(0x0a), probe = buf.subarray(0, nl >= 0 ? Math.min(nl, 1024) : Math.min(buf.length, 1024)).toString("ascii");
      if (/^[A-Za-z][A-Za-z0-9-]*\s*:/.test(probe)) {
        const crlf = buf.indexOf("\r\n\r\n"), lf = buf.indexOf("\n\n");
        const sep = crlf >= 0 && (lf < 0 || crlf < lf) ? [crlf, 4] : (lf >= 0 ? [lf, 2] : [-1, 0]);
        if (sep[0] < 0) { if (buf.length > MAX_FRAME) { buf = Buffer.alloc(0); send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Frame exceeds maximum allowed size" } }, false); } break; }
        const cls = buf.subarray(0, sep[0]).toString("ascii").split(/\r?\n/).map((l) => /^Content-Length\s*:\s*(.*)$/i.exec(l.trim())?.[1]?.trim()).filter((v) => v !== undefined);
        if (!cls.length) { buf = buf.subarray(sep[0] + sep[1]); continue; }
        const okCl = cls.length === 1 && /^\d+$/.test(cls[0]), len = okCl ? Number(cls[0]) : -1;
        if (!okCl || !Number.isSafeInteger(len) || len < 0 || len > MAX_FRAME) {
          const rest = buf.subarray(sep[0] + sep[1]);
          const nextMatch = /Content-Length\s*:/i.exec(rest.toString("latin1"));
          buf = nextMatch ? rest.subarray(nextMatch.index) : Buffer.alloc(0);
          send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid or oversized Content-Length" } }, true);
          if (!nextMatch) break; continue;
        }
        if (buf.length < sep[0] + sep[1] + len) break;
        const body = buf.subarray(sep[0] + sep[1], sep[0] + sep[1] + len).toString("utf8");
        buf = buf.subarray(sep[0] + sep[1] + len);
        dispatch(body, true); continue;
      }
      if (nl < 0 ? buf.length > MAX_FRAME : nl > MAX_FRAME) {
        buf = nl < 0 ? Buffer.alloc(0) : buf.subarray(nl + 1);
        send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Frame exceeds maximum allowed size" } }, false);
        if (nl < 0) break; continue;
      }
      if (nl < 0) { if (flush) { dispatch(buf.toString("utf8"), false); buf = Buffer.alloc(0); } break; }
      dispatch(buf.subarray(0, nl).toString("utf8"), false); buf = buf.subarray(nl + 1);
    }
  };
  process.stdin.on("data", (c) => { buf = Buffer.concat([buf, Buffer.isBuffer(c) ? c : Buffer.from(c, "utf8")]); drain(false); });
  process.stdin.on("end", () => drain(true));
}
