// 계층 3 훅: Claude Code 4대 이벤트 통합 어댑터 (SessionStart/UserPromptSubmit/PreToolUse/Stop)
import { defaultDataDir, isMainModule, resolveGitRootFast, runHookCli } from "../core/io.mjs";
import { claudeContext, HOSTS, normalizeHookInput } from "../host/host.mjs";
import { UI_LABEL_TOOL_NAMES } from "../governance/constants.mjs";
import { readTurnLedger } from "../governance/fact-ledger.mjs";
import { readTurnBaseline, replaceTurnBaseline } from "../governance/tree-receipt.mjs";
import { handlePreInvocation } from "../prompt-router.mjs";
import { handlePreToolUse } from "../pre-tool-use.mjs";
import { handlePreToolGate } from "../pre-tool-gate.mjs";
import { buildSessionStartText } from "../session-start.mjs";
import { handleStop } from "../stop.mjs";
export function handleClaude(eventArg, rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, HOSTS.CLAUDE);
  const event = String(eventArg || input.eventName || "").trim();
  const hookOpts = {
    host: HOSTS.CLAUDE,
    ...(opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
  };
  if (event === "SessionStart") return claudeContext("SessionStart", buildSessionStartText(rawInput, hookOpts));
  if (event === "UserPromptSubmit") {
    const prompt = String(input.prompt ?? "").normalize("NFC");
    if (prompt.trim() !== "[hstack:doctor-probe]" && input.baselineKey && !prompt.trimStart().startsWith("<task-notification>")) {
      try {
        const dataDir = opts.dataDir ?? defaultDataDir();
        let priorUnverified = false;
        const curBase = readTurnBaseline(input.baselineKey, dataDir);
        if (curBase.exists && !curBase.pendingUnverified && input.transcriptPath) {
          const prev = readTurnLedger(input.transcriptPath, input.cwd, { dataDir, previousIfEmpty: true });
          const inGit = Boolean(resolveGitRootFast(input.cwd));
          const prevLastWrite = inGit ? prev.lastInRepoWriteStepIndex : prev.lastWriteStepIndex;
          const prevWrote = Boolean(inGit ? prev.hasInRepoNonExemptWrite : prev.hasNonExemptWrite) || prevLastWrite >= 0;
          if (prev?.available && prevWrote && !(prev.lastGatePassed && prev.lastGateStepIndex >= prevLastWrite)) {
            priorUnverified = true;
          }
        }
        replaceTurnBaseline(input.baselineKey, input.cwd, dataDir, { turnKey: input.raw?.prompt_id ?? null, force: true, priorUnverified });
      } catch {}
    }
    return handlePreInvocation(rawInput, hookOpts);
  }
  if (event === "PreToolUse") {
    if (UI_LABEL_TOOL_NAMES.has(input.toolName) || UI_LABEL_TOOL_NAMES.has(input.rawToolName)) {
      return handlePreToolUse(rawInput, hookOpts);
    }
    return handlePreToolGate(rawInput, hookOpts);
  }
  if (event === "Stop") {
    return handleStop(rawInput, hookOpts);
  }
  return {};
}
// 예전 매니페스트가 이 파일을 직접 실행하던 세션을 위한 호환 진입점. 새 매니페스트는 hooks/entry.mjs를 쓴다.
if (isMainModule(import.meta.url)) {
  const eventArg = process.argv[2] ?? "";
  runHookCli((raw) => handleClaude(eventArg, raw), { failClosedDeny: eventArg === "PreToolUse", host: HOSTS.CLAUDE });
}
