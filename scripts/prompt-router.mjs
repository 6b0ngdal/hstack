// 계층 3 훅: PreInvocation / UserPromptSubmit 라우터 (한국어 사고 규칙, 고위험 사전 검토 지시, Doctor 탐침)
import { defaultDataDir, isMainModule, runHookCli } from "./core/io.mjs";
import { agyContext, claudeContext, HOSTS, normalizeHookInput, translateHostToolNames } from "./host/host.mjs";
import {
  ANCHOR_KO_THINKING, HAM_MODE_TURN_REMINDER, HAM_MODE_TURN_REMINDER_NO_SQUAD,
  resolveEffectiveHamMode, resolveEffectiveSquadMode,
} from "./governance/constants.mjs";
import { buildDiscourseBlueprintHint, isExplicitForeignRequest } from "./core/guard.mjs";
import { findLastUserInputStepIndex, loadProjectConfig, readTurnLedger } from "./governance/fact-ledger.mjs";
import { updateSessionState } from "./governance/handoff-store.mjs";
import { readTurnBaseline, replaceTurnBaseline } from "./governance/tree-receipt.mjs";
import { inspectTreeSealStatus, isAuditOrBugHuntPrompt } from "./loop2/scope.mjs";
import { runDeclarativeRules } from "./loop2/evaluator.mjs";
import { routePstackPrompt, stripNegatedClauses } from "./pstack/router.mjs";
const EXPLICIT_PREFLIGHT_SLASH_RE = /(?:^|\s)\/(?:hstack:)?preflight\b/i;
const EXPLICIT_LOOP2_SLASH_RE = /(?:^|\s)\/(?:hstack:)?loop2\b/i;
const EXPLICIT_HANDOFF_SLASH_RE = /(?:^|\s)\/(?:hstack:)?handoff\b/i;
// 명시 지시는 슬래시 형태와 "squad로 (…)해 줘" 명령형만 인정한다(질문·언급은 제외, 부정절은 판정 전에 지운다)
const EXPLICIT_SQUAD_RE = /(?:^|\s)\/(?:hstack:)?(?:squad|ulw-dag|dag-ulw|mass-ulw)\b|squad\s*(?:로|으로)\s*(?:[^\s,.!?]+\s+){0,2}?[^\s,.!?]*?(?:해|돌려)\s*(?:줘|주세요|줄래|라)?(?=$|[\s.,!?~])/i;
const EXPLICIT_HAM_MODE_RE = /(?:^|\s)\/(?:hstack:)?(?:ham-mode|ham-agent)\b/i;
const HIGH_RISK_PREFLIGHT_RE = /(?:안전장치\s*제거|게이트\s*(?:끄|비활성|제거)|전면\s*(?:교체|재작성|리팩터링)|아키텍처\s*교체)/i;
export function handlePreInvocation(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  const dataDir = opts.dataDir ?? defaultDataDir();
  const env = opts.env ?? process.env;
  const isWorker = Boolean(input.rootConversationId && input.conversationId && input.conversationId !== input.rootConversationId);
  const isPiSub = input.host === HOSTS.PI && (
    String(env.HSTACK_ULW_WORKER ?? "").trim() === "1"
    || Boolean(String(env.PI_SUBAGENT_PARENT_SESSION ?? "").trim())
  );
  const cfg = loadProjectConfig(input.cwd, null, env);
  const squadOff = resolveEffectiveSquadMode(cfg, env) === "off";
  const prompt = String(input.prompt ?? "").normalize("NFC");
  // Doctor 라이브 탐침 응답(프롬프트 전체가 탐침 문구일 때만; 붙여넣은 글 속 문구는 무시)
  if (prompt.trim() === "[hstack:doctor-probe]") {
    const line = "[hstack:doctor-ok]";
    return input.host === HOSTS.CLAUDE ? claudeContext("UserPromptSubmit", line) : agyContext(line);
  }
  if (input.host === HOSTS.ANTIGRAVITY && typeof input.invocationNum === "number" && input.invocationNum >= 1 && !prompt.trim()) {
    return {};
  }
  let cachedLedger = null;
  const getLedger = () => {
    if (cachedLedger !== null) return cachedLedger;
    if (!input.transcriptPath) { cachedLedger = { available: false }; return cachedLedger; }
    try { cachedLedger = readTurnLedger(input.transcriptPath, input.cwd, { dataDir }) ?? { available: false }; }
    catch { cachedLedger = { available: false }; }
    return cachedLedger;
  };
  if (input.host === HOSTS.ANTIGRAVITY && input.baselineKey && input.invocationNum === 0) {
    if (!isWorker) {
      try {
        const l = getLedger();
        const turnKey = l?.available ? l.lastUserStepIndex : (input.transcriptPath ? findLastUserInputStepIndex(input.transcriptPath) : null);
        const cur = readTurnBaseline(input.baselineKey, dataDir);
        if (!cur.exists || (turnKey !== null && cur.turnKey !== turnKey)) {
          replaceTurnBaseline(input.baselineKey, input.cwd, dataDir, { turnKey, force: true });
        }
      } catch {}
    }
  }
  const staticAnchor = cfg.language === "ko" && !opts.skipStaticAnchor ? ANCHOR_KO_THINKING : "";
  const toHost = (text) => {
    if (input.host === HOSTS.CLAUDE) return claudeContext("UserPromptSubmit", text);
    if (input.host === HOSTS.PI) return agyContext(translateHostToolNames(text, HOSTS.PI));
    return agyContext(text);
  };
  // 백그라운드 작업 완료 보고는 사용자 요청이 아니므로 본문으로 라우팅하지 않고 정적 기준만 남긴다
  if (prompt.trimStart().startsWith("<task-notification>")) return toHost(staticAnchor);
  // 부정절("squad로 하지 말고", "전면 재작성은 하지 말고")을 지운 문장으로만 명시 지시·고위험을 판정
  const intentText = stripNegatedClauses(prompt);
  const parts = [];
  if (cfg.language === "ko") {
    if (staticAnchor && !isExplicitForeignRequest(prompt)) parts.push(staticAnchor);
    if (prompt.trim()) {
      let ctxHint = "";
      if (input.transcriptPath) {
        try {
          const prev = getLedger();
          if (prev?.available) {
            const bits = [];
            if (prev.modifiedFiles.length) bits.push(`최근 수정 ${prev.modifiedFiles.length}건`);
            if (prev.failedVerifyCommands.length) bits.push(`직전 검증 실패 ${prev.failedVerifyCommands.length}건`);
            ctxHint = bits.join(", ");
          }
        } catch {}
      }
      parts.push(buildDiscourseBlueprintHint(prompt, ctxHint));
    }
  }
  if (!isWorker && !isPiSub && resolveEffectiveHamMode(cfg, env) !== "off") {
    parts.push(squadOff ? HAM_MODE_TURN_REMINDER_NO_SQUAD : HAM_MODE_TURN_REMINDER);
  }
  const challengerRef = input.host === HOSTS.PI
    ? "`ham_agent`(`role: \"ham-challenger\"`)"
    : (input.host === HOSTS.CLAUDE
      ? "`Agent`(`ham-challenger`)"
      : "`invoke_subagent`(`TypeName: \"research\"`, 프롬프트에 `agents/ham-challenger.md` 포인터 명시 또는 `ham-challenger`)");
  if (EXPLICIT_PREFLIGHT_SLASH_RE.test(intentText)) {
    parts.push(`사전 반론 검토 요청(\`ham-mode\` 내장 구 \`/preflight\` 호환)이다. 코드를 고치기 전에 ${challengerRef} 반론 검토를 받는다. 재설계 권고 판정이 나오면 사용자에게 묻지 말고 반론의 \`파일:줄\` 결함을 반영해 더 안전한 최소 변경안으로 재설계한 뒤 2라운드 재검토로 수렴해 구현한다.`);
  } else if (HIGH_RISK_PREFLIGHT_RE.test(intentText)) {
    parts.push(`고위험 설계·안전장치 변경 요청이다. 코드를 고치기 전에 ${challengerRef} 사전 검토를 받는다. 진행 가능 또는 조건부 진행이면 지적 사항을 반영해 진행하고, 재설계 권고이면 반론을 수용해 최대 2라운드 자율 재설계로 수렴한다.`);
  }
  if (EXPLICIT_LOOP2_SLASH_RE.test(intentText)) {
    parts.push("변경분 정밀 수렴·봉인 점검 요청(`ham-mode` 내장 구 `/loop2` 호환)이다. `skills/ham-mode/SKILL.md`의 마감 봉인 절차에 따라 `server.mjs --cli loop2 dry-run`으로 변경분을 확인하고(`run`은 봉인 일치 여부만 점검하며 워커를 띄우지 않는다), 수정이 있으면 실물 검증 뒤 `verify_completion`으로 완료 영수증을 마감하고 `server.mjs --cli loop2 seal`로 봉인을 갱신한다.");
  }
  if (EXPLICIT_HANDOFF_SLASH_RE.test(intentText)) {
    parts.push("기억 인수인계·격리 위임 요청(`ham-mode` 내장 구 `/handoff` 호환)이다. `skills/ham-mode/SKILL.md` 절차에 따라 `manage_handoff`(또는 `server.mjs --cli handoff|relay`)로 검증된 사실을 저장·복원하고 격리 실행은 `ham-agent`에게 위임한다.");
  }
  if (EXPLICIT_SQUAD_RE.test(intentText) && !squadOff) {
    parts.push("정예 합동 분업(`/squad`) 요청이다. `skills/squad/SKILL.md` 절차에 따라 `manage_squad`(또는 `server.mjs --cli squad`) 및 `ham-agent` 작업원으로 5대 모델 파레토 최적 배정, 외부 옆자리 임시 작업방 격리, `genius-harness` 실물 검문, 타사 교차 검수, 단일 직렬 합류까지 일괄 수행한다.");
  }
  if (EXPLICIT_HAM_MODE_RE.test(intentText)) {
    parts.push(squadOff
      ? "상시 총괄 지휘(`/ham-mode`) 요청이다. 합동 분업(squad)은 사용자 설정으로 비활성(off) 상태이므로 절대 호출하지 말고, 사전 반론(`ham-challenger`), 최상위 단일 모델 직행, 기본 내장 격리 작업원 위임, 봉인 점검 및 독립 감사(`ham-auditor`)를 자율 지휘한다."
      : "상시 총괄 지휘(`/ham-mode`) 요청이다. `skills/ham-mode/SKILL.md` 헌법에 따라 사전 반론(`ham-challenger`), 5대 모델 분업(`skills/squad/SKILL.md`, `manage_squad` / `server.mjs --cli squad`) 또는 단일 직행, 격리 위임(`ham-agent`), 봉인 점검 및 독립 감사(`ham-auditor`)를 자율 지휘한다.");
  }
  if (isAuditOrBugHuntPrompt(intentText)) {
    try {
      const st = inspectTreeSealStatus(input.cwd);
      if (st.sealed) {
        const rules = runDeclarativeRules(st.repoRoot);
        if (st.allHashesMatch && rules.passed) {
          parts.push(`[봉인 무결성 판정: 변경 0건] 현재 저장소의 감사 대상 모듈(${st.auditableCount}개)이 마지막 봉인(.hstack/seal.json) 이후 수정되지 않았고 선언적 규칙(${rules.totalRules}건)도 통과했습니다. 봉인 일치는 "마지막 기록 이후 변경 없음"을 뜻할 뿐 숨은 결함 부재를 보장하지 않습니다. 추측성 방어 코드 덧대기나 재현 없는 코드 수정은 금지하되, 사용자가 감사·결함 탐색을 요청했으면 실제 코드 근거와 실행 재현으로 입증되는 결함을 자유롭게 탐색해 보고하세요.`);
        } else {
          const driftedText = st.driftedFiles.length ? st.driftedFiles.join(", ") : "없음";
          parts.push(`[봉인 변경 감지] 봉인(.hstack/seal.json) 이후 해시가 변경된 모듈: [${driftedText}] (규칙 위반 ${rules.violations.length}건). 무변경 봉인 모듈에 대한 추측성 지적은 금지하고 변경된 모듈과 1-hop 연결 경로의 실제 재현 결함만 점검하라.`);
        }
      }
    } catch {}
  }
  try {
    const pstackRoute = routePstackPrompt({
      prompt,
      cwd: input.cwd,
      host: input.host,
      invocationNum: input.invocationNum,
      isWorker: isWorker || isPiSub,
      isSealedCleanAudit: false,
      config: cfg,
      env,
      dataDir,
    });
    if (pstackRoute?.matched && pstackRoute.hint) parts.push(pstackRoute.hint);
    if (input.host === HOSTS.ANTIGRAVITY && input.conversationId && pstackRoute?.agyModels) {
      try {
        updateSessionState(input.conversationId, (prev) => ({
          ...prev,
          agyRouteContext: {
            goal: pstackRoute.axes?.goal ?? "general",
            primary: pstackRoute.agyModels.primary,
            panel: pstackRoute.agyModels.panel,
            updatedStep: input.invocationNum ?? 0,
          },
          agyPanelCursor: 0,
        }), dataDir);
      } catch {}
    }
  } catch {}
  return toHost(parts.join("\n"));
}
if (isMainModule(import.meta.url)) {
  runHookCli((raw) => handlePreInvocation(raw));
}
