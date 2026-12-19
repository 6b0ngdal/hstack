// Antigravity CLI v1.6+ Gemini 4 역할·난이도별 보조 작업원 자동 모델 배차 엔진
import { sha256 } from "../core/io.mjs";

export const AGY_MODELS = Object.freeze({
  NEON_XHIGH: "Gemini Neon (XHigh)",
  NEON_HIGH: "Gemini Neon (High)",
  CARBON_HIGH: "Gemini Carbon (High)",
  HELIUM_HIGH: "Gemini Helium (High)",
  HYDROGEN_HIGH: "Gemini Hydrogen (High)",
});

export const AGY_TIER_MODELS = new Set(["inherit", "flash_lite", "flash", "pro"]);

export const AGY_EXPLICIT_MODELS = new Set([
  "Gemini Neon (High)", "Gemini Neon (XHigh)", "Gemini Neon (Medium)", "Gemini Neon (Low)",
  "Gemini Carbon (Medium)", "Gemini Carbon (High)", "Gemini Carbon (Low)",
  "Gemini Helium (High)", "Gemini Helium (XHigh)", "Gemini Helium (Medium)", "Gemini Helium (Low)",
  "Gemini Hydrogen (High)", "Gemini Hydrogen (XHigh)", "Gemini Hydrogen (Medium)", "Gemini Hydrogen (Low)",
  "Orchestrator (Neon)", "Orchestrator (Carbon)",
]);

export const AGY_PANEL_ROTATION = Object.freeze([
  AGY_MODELS.CARBON_HIGH,
  AGY_MODELS.NEON_HIGH,
  AGY_MODELS.NEON_XHIGH,
]);

const EXACT_LOOKUP = new Map(
  [...AGY_TIER_MODELS, ...AGY_EXPLICIT_MODELS].map((m) => [m.toLowerCase(), m]),
);

const ALIAS_LOOKUP = new Map([
  ["inherit-parent", "inherit"],
  ["auto", "inherit"],
  ["gemini-4-neon-xhigh", AGY_MODELS.NEON_XHIGH],
  ["gemini-4-neon-extra", AGY_MODELS.NEON_XHIGH],
  ["neon-xhigh", AGY_MODELS.NEON_XHIGH],
  ["neon @xhigh", AGY_MODELS.NEON_XHIGH],
  ["neon extra", AGY_MODELS.NEON_XHIGH],
  ["gemini-4-neon-high", AGY_MODELS.NEON_HIGH],
  ["neon-high", AGY_MODELS.NEON_HIGH],
  ["neon @high", AGY_MODELS.NEON_HIGH],
  ["neon", AGY_MODELS.NEON_HIGH],
  ["gemini-4-neon-medium", "Gemini Neon (Medium)"],
  ["gemini-4-neon-low", "Gemini Neon (Low)"],
  ["gemini-4-carbon-high", AGY_MODELS.CARBON_HIGH],
  ["carbon-high", AGY_MODELS.CARBON_HIGH],
  ["carbon @high", AGY_MODELS.CARBON_HIGH],
  ["carbon", AGY_MODELS.CARBON_HIGH],
  ["gemini-4-carbon-medium", "Gemini Carbon (Medium)"],
  ["gemini-4-carbon-low", "Gemini Carbon (Low)"],
  ["gemini-helium-high", AGY_MODELS.HELIUM_HIGH],
  ["gemini-4-helium-high", AGY_MODELS.HELIUM_HIGH],
  ["helium-high", AGY_MODELS.HELIUM_HIGH],
  ["helium @high", AGY_MODELS.HELIUM_HIGH],
  ["helium", AGY_MODELS.HELIUM_HIGH],
  ["gemini-helium-xhigh", "Gemini Helium (XHigh)"],
  ["gemini-helium-medium", "Gemini Helium (Medium)"],
  ["gemini-helium-low", "Gemini Helium (Low)"],
  ["gemini-4-hydrogen-high", AGY_MODELS.HYDROGEN_HIGH],
  ["hydrogen-high", AGY_MODELS.HYDROGEN_HIGH],
  ["hydrogen @high", AGY_MODELS.HYDROGEN_HIGH],
  ["hydrogen", AGY_MODELS.HYDROGEN_HIGH],
  ["gemini-4-hydrogen-xhigh", "Gemini Hydrogen (XHigh)"],
  ["gemini-4-hydrogen-medium", "Gemini Hydrogen (Medium)"],
  ["gemini-4-hydrogen-low", "Gemini Hydrogen (Low)"],
  ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)"],
  ["gemini-pro-orchestrator", "Orchestrator (Carbon)"],
]);

const DEEP_VERIFY_SKILLS = new Set([
  "fp-check", "rust-review", "sharp-edges", "insecure-defaults-cmd-audit",
  "create-formal-verification-skill", "maintain-formal-verification-skill", "statechart",
  "thermo-nuclear-review",
]);

const DESIGN_ARCH_SKILLS = new Set([
  "architect", "blast-radius", "why", "technical-writing", "unslop",
  "spec-to-code-compliance", "thermo-nuclear-code-quality-review", "reframe",
]);

const FAST_EXPLORE_SKILLS = new Set([
  "how", "teach", "recall", "ketchup", "get-pr-comments", "what-did-i-get-done", "bro",
]);

const PANEL_SIGNAL_RE = /\b(?:arena|interrogate|adversar(?:y|ial)|candidate\s*#?[1-9a-d]|seat\s*#?[1-3])\b|(?:경쟁|시안)\s*후보|적대적\s*(?:검토|반론|리뷰|감사)|반론\s*검토원|맹점\s*(?:추적|탐색|찾기)/i;
const DEEP_AUDIT_SIGNAL_RE = /ham-auditor|ham-challenger|thermo-nuclear-review|사전\s*반론|독립\s*감사|보안\s*(?:감사|검토|취약)|취약점|경쟁\s*조건|레이스|정형\s*검증|근본\s*원인|반복\s*실패|\b(?:audit|security|vulnerability|race\s*condition|formal\s*verif|challenger|root\s*cause|forensics)\b/i;
const ARCH_DESIGN_SIGNAL_RE = /thermo-nuclear-code-quality-review|아키텍처|구조\s*(?:설계|검토|분석|개편)|영향\s*범위|파급\s*범위|디자인\s*시스템|기술\s*문서|\b(?:architect|blast[\s-]?radius|design\s*system|maintainability|code\s*quality|rationale|why\s+was)\b/i;

export function resolveEffectiveAgyModelRouting(config, env = process.env) {
  if (String(env?.HSTACK_ULW_WORKER ?? "").trim() === "1") return "inherit";
  const envVal = String(env?.HSTACK_AGY_MODEL_ROUTING ?? "").trim().toLowerCase();
  if (envVal === "gemini4" || envVal === "on" || envVal === "1" || envVal === "true") return "gemini4";
  if (envVal === "inherit" || envVal === "off" || envVal === "0" || envVal === "false") return "inherit";
  // config를 넘기지 않은 순수 단위 호출(하위 호환 테스트 등)은 보수적으로 inherit 유지
  if (!config || typeof config !== "object") return "inherit";
  const cfgVal = String(config.agyModelRouting ?? "gemini4").trim().toLowerCase();
  if (cfgVal === "inherit" || cfgVal === "off" || cfgVal === "0" || cfgVal === "false") return "inherit";
  return "gemini4";
}

export function normalizeAgySubagentModel(raw) {
  if (raw === undefined || raw === null) return "inherit";
  const s = String(raw).trim();
  if (!s) return "inherit";
  const lower = s.toLowerCase().replace(/\s+/g, " ");
  if (EXACT_LOOKUP.has(lower)) return EXACT_LOOKUP.get(lower);
  if (ALIAS_LOOKUP.has(lower)) return ALIAS_LOOKUP.get(lower);
  return null;
}

export function recommendAgySubagentModels({ axes = {}, playbookId = "", skillIds = [] } = {}) {
  const goal = String(axes?.goal ?? "general");
  const scale = String(axes?.scale ?? "standard");
  const delivery = String(axes?.delivery ?? "modify");
  const uncs = Array.isArray(axes?.uncertainties) ? axes.uncertainties : [];
  const skills = Array.isArray(skillIds) ? skillIds : [];

  let panel = null;
  if (skills.includes("thermos")) {
    panel = [AGY_MODELS.NEON_XHIGH, AGY_MODELS.CARBON_HIGH];
  } else if (skills.includes("arena") || skills.includes("interrogate") || goal === "review" || goal === "design_explore") {
    panel = [...AGY_PANEL_ROTATION];
  }

  let primary = AGY_MODELS.NEON_HIGH;
  const hasDeepSkill = skills.some((s) => DEEP_VERIFY_SKILLS.has(s));
  const hasArchSkill = skills.some((s) => DESIGN_ARCH_SKILLS.has(s));
  const hasExploreSkill = skills.some((s) => FAST_EXPLORE_SKILLS.has(s));

  if (
    goal === "forensics"
    || uncs.includes("repeated_fail")
    || (goal === "bug_fix" && (uncs.includes("cause") || scale === "large"))
    || hasDeepSkill
  ) {
    primary = AGY_MODELS.NEON_XHIGH;
  } else if (
    goal === "design_explore"
    || goal === "visual_parity"
    || goal === "blast_radius"
    || goal === "plan_only"
    || playbookId === "playbooks/prototype"
    || playbookId === "playbooks/visual-parity"
    || playbookId === "playbooks/multi-phase-plan"
    || hasArchSkill
  ) {
    primary = AGY_MODELS.CARBON_HIGH;
  } else if (
    (delivery === "readonly" || delivery === "answer")
    && (playbookId === "playbooks/investigation" || hasExploreSkill)
    && goal !== "review"
    && goal !== "blast_radius"
  ) {
    primary = AGY_MODELS.HELIUM_HIGH;
  }

  const explorer = AGY_MODELS.HELIUM_HIGH;
  const reviewer = AGY_MODELS.NEON_XHIGH;
  const summary = panel
    ? `교차 패널=${panel.join(" / ")} | 주력=${primary} | 고속 탐색=${explorer} | 심층 감사·반론=${reviewer}`
    : `주력=${primary} | 고속 탐색=${explorer} | 심층 감사·반론=${reviewer}`;

  return { primary, explorer, reviewer, panel, summary };
}

function deterministicPanelSeat(conversationId, role, prompt) {
  const h = sha256(`${conversationId || "panel"}:${role || ""}:${String(prompt || "").slice(0, 200)}`);
  return parseInt(h.slice(0, 8), 16) % AGY_PANEL_ROTATION.length;
}

export function selectAgySubagentModelForCall({
  rawTypeName = "",
  resolvedType = "",
  role = "",
  prompt = "",
  currentModel = undefined,
  routingMode = "inherit",
  sessionRoute = null,
  nextPanelSeat = null,
  conversationId = "",
} = {}) {
  const hasCurrent = currentModel !== undefined && currentModel !== null && String(currentModel).trim() !== "";
  const normalizedCurrent = hasCurrent ? normalizeAgySubagentModel(currentModel) : null;

  // browser와 image-generator는 전용 모델 경로를 쓰므로 추론 모델을 주입하지 않는다.
  if (resolvedType === "browser" || resolvedType === "image-generator") {
    if (hasCurrent && normalizedCurrent === null) return { action: "strip" };
    return { action: "keep" };
  }

  // 호출자가 구체적인 Gemini 4 세부 모델(또는 그 약칭)을 직접 명시했다면 덮어쓰지 않고 보존한다.
  if (hasCurrent && normalizedCurrent && AGY_EXPLICIT_MODELS.has(normalizedCurrent)) {
    if (normalizedCurrent !== String(currentModel).trim()) {
      return { action: "set", model: normalizedCurrent };
    }
    return { action: "keep" };
  }

  // 비활성(inherit) 모드에서는 비허용 Claude 슬러그(opus 등)만 안전 제거해 런타임 에러를 방지한다.
  if (routingMode !== "gemini4") {
    if (hasCurrent && normalizedCurrent === null) return { action: "strip" };
    return { action: "keep" };
  }

  const rawKey = String(rawTypeName || "").trim().toLowerCase();
  const bare = rawKey.includes(":") ? rawKey.slice(rawKey.indexOf(":") + 1) : rawKey;

  if (
    bare === "ham-challenger" || bare === "hstack-challenger"
    || bare === "ham-auditor" || bare === "hstack-auditor"
    || bare === "thermo-nuclear-review-subagent"
  ) {
    return { action: "set", model: AGY_MODELS.NEON_XHIGH };
  }
  if (bare === "thermo-nuclear-code-quality-review-subagent") {
    return { action: "set", model: AGY_MODELS.CARBON_HIGH };
  }
  if (bare === "comment-sicko") {
    return { action: "set", model: AGY_MODELS.HELIUM_HIGH };
  }

  const text = `${String(role || "")}\n${String(prompt || "").slice(0, 1200)}`;
  if (/agents\/ham-(?:challenger|auditor)\.md|thermo-nuclear-review\/SKILL\.md/i.test(text)) {
    return { action: "set", model: AGY_MODELS.NEON_XHIGH };
  }
  if (/thermo-nuclear-code-quality-review\/SKILL\.md/i.test(text)) {
    return { action: "set", model: AGY_MODELS.CARBON_HIGH };
  }
  if (/comment-sicko\.md/i.test(text)) {
    return { action: "set", model: AGY_MODELS.HELIUM_HIGH };
  }

  if (PANEL_SIGNAL_RE.test(text)) {
    let seat = null;
    if (typeof nextPanelSeat === "function") {
      try {
        const v = nextPanelSeat();
        if (Number.isInteger(v) && v >= 0) seat = v;
      } catch {
        seat = null;
      }
    }
    if (seat === null) seat = deterministicPanelSeat(conversationId, role, prompt);
    return { action: "set", model: AGY_PANEL_ROTATION[seat % AGY_PANEL_ROTATION.length] };
  }

  if (resolvedType === "research") {
    if (DEEP_AUDIT_SIGNAL_RE.test(text)) return { action: "set", model: AGY_MODELS.NEON_XHIGH };
    if (ARCH_DESIGN_SIGNAL_RE.test(text)) return { action: "set", model: AGY_MODELS.CARBON_HIGH };
    return { action: "set", model: AGY_MODELS.HELIUM_HIGH };
  }

  if (bare === "poteto-agent" || bare === "ham-agent" || bare === "hstack-agent" || bare === "hstack-worker") {
    if (DEEP_AUDIT_SIGNAL_RE.test(text)) return { action: "set", model: AGY_MODELS.NEON_XHIGH };
    if (ARCH_DESIGN_SIGNAL_RE.test(text)) return { action: "set", model: AGY_MODELS.CARBON_HIGH };
    return { action: "set", model: AGY_MODELS.NEON_HIGH };
  }

  // 기본 self 작업원
  if (DEEP_AUDIT_SIGNAL_RE.test(text)) return { action: "set", model: AGY_MODELS.NEON_XHIGH };
  if (ARCH_DESIGN_SIGNAL_RE.test(text)) return { action: "set", model: AGY_MODELS.CARBON_HIGH };
  if (sessionRoute?.primary === AGY_MODELS.NEON_XHIGH || sessionRoute?.primary === AGY_MODELS.CARBON_HIGH) {
    return { action: "set", model: sessionRoute.primary };
  }
  return { action: "set", model: AGY_MODELS.NEON_HIGH };
}
