// 계층 3 훅: UI 도구(update_steps, ask_question 등) 한국어 라벨 강제 (2회 거부 후 교착 방지 캡)
import { defaultDataDir, isMainModule, runHookCli } from "./core/io.mjs";
import { analyzeUiLabel, extractUiLabels } from "./core/guard.mjs";
import { formatPreToolResponse, HOSTS, normalizeHookInput } from "./host/host.mjs";
import { UI_LABEL_TOOL_NAMES } from "./governance/constants.mjs";
import { loadProjectConfig } from "./governance/fact-ledger.mjs";
import { resetSessionFieldIfPresent, updateSessionState } from "./governance/handoff-store.mjs";
const MAX_UI_DENIES = 2;
export function checkUiLabelsForInput(input, opts = {}) {
  const cfg = loadProjectConfig(input.cwd);
  if (cfg.language !== "ko") return null;
  const uiArgs = (input.host === HOSTS.PI && input.toolName === "ask_question" && !Array.isArray(input.toolArgs?.questions) && (input.toolArgs?.question || input.toolArgs?.options))
    ? { questions: [input.toolArgs] }
    : input.toolArgs;
  const labels = extractUiLabels(input.toolName, uiArgs);
  if (!labels.length) return null;
  const bad = labels.filter((label) => analyzeUiLabel(label).status === "drifted");
  const dataDir = opts.dataDir ?? defaultDataDir();
  if (!bad.length) {
    if (input.conversationId) {
      try { resetSessionFieldIfPresent(input.conversationId, "uiDenyCount", 0, dataDir); } catch {}
    }
    return null;
  }
  let denyCount = 0;
  if (input.conversationId) {
    try {
      const st = updateSessionState(input.conversationId, (prev) => {
        prev.uiDenyCount = Number(prev.uiDenyCount ?? 0) + 1;
        denyCount = prev.uiDenyCount;
        return prev;
      }, dataDir);
      denyCount = st?.uiDenyCount ?? denyCount;
    } catch {}
  }
  if (denyCount > MAX_UI_DENIES) return null;
  return formatPreToolResponse({
    decision: "deny",
    reason: `[한국어 UI 라벨 위반] 사용자 화면 라벨은 자연스러운 한국어로 작성해야 합니다. 수정 대상: ${bad.slice(0, 3).map((s) => `"${s.slice(0, 50)}"`).join(", ")}`,
  }, input.host);
}
export function handlePreToolUse(rawInput, opts = {}) {
  const input = normalizeHookInput(rawInput, opts.host);
  if (!UI_LABEL_TOOL_NAMES.has(input.toolName) && !UI_LABEL_TOOL_NAMES.has(input.rawToolName)) {
    return formatPreToolResponse({ decision: "allow" }, input.host);
  }
  const denied = checkUiLabelsForInput(input, opts);
  return denied ?? formatPreToolResponse({ decision: "allow" }, input.host);
}
// 예전 매니페스트가 이 파일을 직접 실행하던 세션을 위한 호환 진입점. 새 매니페스트는 hooks/entry.mjs를 쓴다.
if (isMainModule(import.meta.url)) {
  runHookCli((raw) => handlePreToolUse(raw), { failClosedDeny: true, host: HOSTS.ANTIGRAVITY });
}
