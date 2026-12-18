// 계층 3 훅: PostInvocation (한국어 사고·응답 비중, 인간 전문가 문체 및 답변 구성 비차단 점검)
import { defaultDataDir, isMainModule, runHookCli } from "./core/io.mjs";
import {
  analyzeDiscourseStructure, analyzeField, analyzeHumanProse, formatDiscourseFeedback,
  formatProseFeedback, isExplicitForeignRequest, resolveEffectiveProseMode,
} from "./core/guard.mjs";
import { agyContext, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { loadProjectConfig, readTurnLedger } from "./governance/fact-ledger.mjs";
import { computeWorktreeFingerprint, recordVerifyTree, resolveGitPathsAndHead } from "./governance/tree-receipt.mjs";
export function handlePostInvocation(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  if (input.host === HOSTS.CLAUDE) return {};
  const cfg = loadProjectConfig(input.cwd);
  if (cfg.language !== "ko" || !input.transcriptPath) return {};
  const dataDir = opts.dataDir !== undefined ? opts.dataDir : defaultDataDir();
  const ledger = readTurnLedger(input.transcriptPath, input.cwd, { dataDir });
  if (!ledger?.available) return {};
  if (ledger.lastVerifyIsPostEdit && ledger.lastVerifyStepIndex > ledger.lastWriteStepIndex && input.conversationId && ledger.lastPassVerifyKey) {
    try {
      const scopeKey = input.baselineKey || input.conversationId;
      const meta = resolveGitPathsAndHead(input.cwd);
      const tree = computeWorktreeFingerprint(input.cwd, dataDir, meta ? { scopeKey, gitPaths: meta } : { scopeKey });
      recordVerifyTree(input.conversationId, ledger.lastPassVerifyKey, tree, dataDir, input.cwd, { gitTop: meta?.top ?? null });
    } catch {}
  }
  const msgs = [];
  if (ledger.lastPlannerThinking) {
    const thinkCheck = analyzeField("thinking", ledger.lastPlannerThinking);
    if (thinkCheck.status === "drifted") {
      msgs.push("[한국어 사고 점검] 방금 내부 추론에서 영어 문장 비중이 높게 감지되었습니다. 속생각은 영어 문장 대신 한국어 문장으로 사고하되(숫자·영문 고유명사·약어·식별자 표기는 그대로 허용), 마지막 문장에서 답변 그릇을 먼저 설계하세요.");
    }
  }
  if (ledger.lastPlannerReply && !isExplicitForeignRequest(ledger.lastUserPrompt)) {
    const check = analyzeField("content", ledger.lastPlannerReply);
    if (check.status === "drifted") {
      msgs.push("[한국어 응답 점검] 방금 응답에서 영어 문장 비중이 높게 감지되었습니다. 다음 단계부터 자연스러운 한국어로 유지하세요.");
    }
    const proseMode = resolveEffectiveProseMode(cfg, ledger.lastUserPrompt, opts.env ?? process.env);
    if (proseMode !== "off") {
      const prose = analyzeHumanProse(ledger.lastPlannerReply, { prompt: ledger.lastUserPrompt });
      if (prose.status === "slop_detected") msgs.push(formatProseFeedback(prose, { blocking: false }));
      const structure = analyzeDiscourseStructure(ledger.lastPlannerReply, { prompt: ledger.lastUserPrompt });
      if (structure.status === "structure_needs_polish") msgs.push(formatDiscourseFeedback(structure, { blocking: false }));
    }
  }
  return msgs.length ? agyContext(msgs.join("\n")) : {};
}
// 예전 매니페스트가 이 파일을 직접 실행하던 세션을 위한 호환 진입점. 새 매니페스트는 hooks/entry.mjs를 쓴다.
if (isMainModule(import.meta.url)) {
  runHookCli((raw) => handlePostInvocation(raw));
}
