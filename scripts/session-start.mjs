import { agyContext, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { isMainModule, runHookCli } from "./core/io.mjs";
import {
  ANCHOR_KO_THINKING, HAM_MODE_SESSION_CONTEXT, HAM_MODE_SESSION_CONTEXT_NO_SQUAD,
  resolveEffectiveHamMode, resolveEffectiveSquadMode, SESSION_AUTONOMOUS_CONTRACT,
} from "./governance/constants.mjs";
import { loadProjectConfig } from "./governance/fact-ledger.mjs";
import { formatNativeDoctorDriftNotice } from "./governance/native-harness.mjs";
import { maybeRunThrottledStorageGc } from "./governance/tree-receipt.mjs";
import { inspectTreeSealStatus } from "./loop2/scope.mjs";
import { loadLivePstackCatalog } from "./pstack/catalog.mjs";
import { resolveEffectiveAgyModelRouting } from "./pstack/agy-models.mjs";
import { resolveEffectivePstackRouterMode } from "./pstack/router.mjs";
const PI_SESSION_AUTONOMOUS_CONTRACT = "무조작 자율 실행 계약: 고위험 변경은 `ham_agent`(`role: \"ham-auditor\"` 또는 `\"ham-challenger\"`) 또는 `ham_agent`(`role: \"ham-agent\"`)로 검증하고, 변경 없는 봉인 트리는 재감사하지 않는다.";
export function buildSessionStartText(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host ?? null);
  try {
    maybeRunThrottledStorageGc({
      ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
      activeBaselineKey: input.baselineKey || input.conversationId || null,
    });
  } catch {}
  const env = opts.env ?? process.env;
  const isWorker = Boolean(input.rootConversationId && input.conversationId && input.conversationId !== input.rootConversationId);
  const isPiSub = input.host === HOSTS.PI && (
    String(env.HSTACK_ULW_WORKER ?? "").trim() === "1"
    || Boolean(String(env.PI_SUBAGENT_PARENT_SESSION ?? "").trim())
  );
  const cfg = loadProjectConfig(input.cwd, null, env);
  const squadOff = resolveEffectiveSquadMode(cfg, env) === "off";
  const parts = [];
  if (cfg.language === "ko") parts.push(ANCHOR_KO_THINKING);
  parts.push(input.host === HOSTS.PI ? PI_SESSION_AUTONOMOUS_CONTRACT : SESSION_AUTONOMOUS_CONTRACT);
  if (!isWorker && !isPiSub && resolveEffectiveHamMode(cfg, env) !== "off") {
    parts.push(squadOff ? HAM_MODE_SESSION_CONTEXT_NO_SQUAD : HAM_MODE_SESSION_CONTEXT);
  }
  try {
    const driftNotice = formatNativeDoctorDriftNotice({
      root: input.cwd,
      env: opts.env ?? process.env,
      config: cfg,
    });
    if (driftNotice) parts.push(driftNotice);
  } catch {}
  try {
    const st = inspectTreeSealStatus(input.cwd);
    if (st.sealed && st.allHashesMatch) {
      parts.push(`[봉인 상태] .hstack/seal.json 검증 해시 일치(${st.auditableCount}개 모듈) — 개방형 점검 시 실행 실패(Red) 재현 증거 없는 추측성 수정 금지.`);
    }
  } catch {}
  try {
    if (!isWorker && !isPiSub && resolveEffectivePstackRouterMode(cfg, env) !== "off") {
      const cat = loadLivePstackCatalog({ env, host: input.host, ...(opts.dataDir ? { dataDir: opts.dataDir } : {}) });
      if (cat.installed) {
        const drift = cat.versionDrifted
          ? ` — 변경 감지(+${cat.addedIds.length}/-${cat.removedIds.length}건, 자동 적응됨; \`--cli pstack status\`로 동기화 가능)`
          : "";
        const bundledNote = cat.bundled ? ", 내장 일심동체" : "";
        const hostGuardNote = input.host === HOSTS.ANTIGRAVITY
          ? `, 1배 내장 작업자 보호 활성${resolveEffectiveAgyModelRouting(cfg, env) === "gemini4" ? ", Gemini 4 역할별 자동 배차 활성" : ""}`
          : "";
        parts.push(`[pstack 자동연결 활성] pstack v${cat.pstackVersion} (${cat.totalCount}개${bundledNote}${hostGuardNote})${drift}.`);
      }
    }
  } catch {}
  return parts.join("\n");
}
export function handleSessionStart(rawInput, opts = {}) {
  return agyContext(buildSessionStartText(rawInput, opts));
}
// 예전 매니페스트가 이 파일을 직접 실행하던 세션을 위한 호환 진입점. 새 매니페스트는 hooks/entry.mjs를 쓴다.
if (isMainModule(import.meta.url)) {
  runHookCli((raw) => handleSessionStart(raw));
}
