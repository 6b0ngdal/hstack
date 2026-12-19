// ulw-dag 계층 2: 5대 모델 파레토 최적 배정기, 양방향 작업 방식 판단기, pstack 시트·스킬 자동 주입기
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { openNoFollowRead, resolveClaudeConfigDir } from "../core/io.mjs";
import { discoverPstackRoot } from "../pstack/catalog.mjs";

export const FIVE_MODELS = Object.freeze({
  "gpt-6.3-astra": Object.freeze({
    id: "gpt-6.3-astra",
    displayName: "GPT-6.3 Astra",
    family: "openai",
    defaultRunner: "codex",
    fallbackRunners: Object.freeze(["pi"]),
    allowedEfforts: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
    paretoEfforts: Object.freeze(["high", "xhigh", "max"]),
    defaultEffort: "max",
    surchargeThresholdTokens: 272_000,
    maxContextTokens: 1_050_000,
    nodeBoundaryImmutable: false,
    costPerTaskMaxUsd: 6.13,
    guardrail: "과잉 설계와 프로젝트 규칙 이탈을 피하고, 실행 로그나 자동 테스트로 확인되지 않은 사실은 추측하지 말고 미확인으로 명시하라.",
  }),
  "claude-mythos-5-2": Object.freeze({
    id: "claude-mythos-5-2",
    displayName: "Claude Mythos 5.2",
    family: "anthropic",
    defaultRunner: "claude",
    fallbackRunners: Object.freeze(["pi"]),
    allowedEfforts: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
    paretoEfforts: Object.freeze(["high", "max"]),
    defaultEffort: "high",
    surchargeThresholdTokens: 1_000_000,
    maxContextTokens: 1_000_000,
    weeklyCapProtected: true,
    nodeBoundaryImmutable: false,
    costPerTaskMaxUsd: 26.54,
    guardrail: "통합 테스트와 검증 명령을 실제로 끝까지 실행해 통과를 확인하기 전에는 절대로 완료를 선언하지 말고, 근거 없는 사실 단정을 금지하라.",
  }),
  "claude-opus-5-5": Object.freeze({
    id: "claude-opus-5-5",
    displayName: "Claude Opus 5.5",
    family: "anthropic",
    defaultRunner: "claude",
    fallbackRunners: Object.freeze(["pi", "agy"]),
    allowedEfforts: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
    paretoEfforts: Object.freeze(["low", "medium", "high"]),
    defaultEffort: "medium",
    surchargeThresholdTokens: 1_000_000,
    maxContextTokens: 1_000_000,
    nodeBoundaryImmutable: false,
    costPerTaskMaxUsd: 14.3,
    guardrail: "배정된 단위 범위와 명시된 수정 경계에만 집중하고, 범위 밖 파일 편집이나 과도한 자기 의심 반복을 피하라.",
  }),
  "gemini-4-carbon": Object.freeze({
    id: "gemini-4-carbon",
    displayName: "Gemini 4 Carbon",
    family: "google",
    defaultRunner: "pi",
    fallbackRunners: Object.freeze(["agy"]),
    allowedEfforts: Object.freeze(["low", "medium", "high"]),
    paretoEfforts: Object.freeze(["high"]),
    defaultEffort: "high",
    surchargeThresholdTokens: 1_048_576,
    maxContextTokens: 1_048_576,
    longContextPreferred: true,
    nodeBoundaryImmutable: true,
    costPerTaskMaxUsd: 4.0,
    guardrail: "근거 없는 추측은 기권으로 명시하되, 범위가 확정된 작업에서는 불필요한 이론적 엣지 케이스 과잉 탐색을 억제하고 완결된 산출물을 제출하라.",
  }),
  "gemini-4-neon": Object.freeze({
    id: "gemini-4-neon",
    displayName: "Gemini 4 Neon",
    family: "google",
    defaultRunner: "pi",
    fallbackRunners: Object.freeze(["agy"]),
    allowedEfforts: Object.freeze(["low", "medium", "high", "xhigh"]),
    paretoEfforts: Object.freeze(["low", "medium", "high"]),
    defaultEffort: "high",
    surchargeThresholdTokens: 1_048_576,
    maxContextTokens: 1_048_576,
    longContextPreferred: true,
    nodeBoundaryImmutable: true,
    costPerTaskMaxUsd: 0.88,
    guardrail: "빠르게 끝내려 서두르지 말고 제출 직전에 경계 조건 3종(빈 입력·경로 탈출·실패 분기)과 수정 영향 범위를 반드시 재점검하라.",
  }),
});

export const ALLOWED_MODEL_IDS = Object.freeze(Object.keys(FIVE_MODELS));
export const LONG_CONTEXT_SURCHARGE_THRESHOLD = 272_000;

export const CATEGORY_CHAINS = Object.freeze({
  quick: Object.freeze([
    Object.freeze({ model: "gemini-4-neon", effort: "low" }),
    Object.freeze({ model: "claude-opus-5-5", effort: "low" }),
  ]),
  "simple-work": Object.freeze([
    Object.freeze({ model: "gemini-4-neon", effort: "low" }),
    Object.freeze({ model: "claude-opus-5-5", effort: "low" }),
  ]),
  swarm: Object.freeze([
    Object.freeze({ model: "gemini-4-neon", effort: "low" }),
    Object.freeze({ model: "claude-opus-5-5", effort: "low" }),
  ]),
  "unspecified-low": Object.freeze([
    Object.freeze({ model: "gemini-4-neon", effort: "medium" }),
    Object.freeze({ model: "claude-opus-5-5", effort: "low" }),
    Object.freeze({ model: "gemini-4-neon", effort: "low" }),
  ]),
  "google-search": Object.freeze([
    Object.freeze({ model: "gemini-4-neon", effort: "medium" }),
    Object.freeze({ model: "gemini-4-carbon", effort: "high" }),
    Object.freeze({ model: "claude-opus-5-5", effort: "medium" }),
  ]),
  "unspecified-high": Object.freeze([
    Object.freeze({ model: "claude-opus-5-5", effort: "medium" }),
    Object.freeze({ model: "gemini-4-neon", effort: "high" }),
    Object.freeze({ model: "gpt-6.3-astra", effort: "high" }),
  ]),
  "visual-engineering": Object.freeze([
    Object.freeze({ model: "claude-opus-5-5", effort: "medium" }),
    Object.freeze({ model: "claude-mythos-5-2", effort: "high" }),
    Object.freeze({ model: "gemini-4-neon", effort: "high" }),
  ]),
  artistry: Object.freeze([
    Object.freeze({ model: "claude-opus-5-5", effort: "medium" }),
    Object.freeze({ model: "claude-mythos-5-2", effort: "high" }),
    Object.freeze({ model: "gemini-4-neon", effort: "high" }),
  ]),
  deep: Object.freeze([
    Object.freeze({ model: "gemini-4-neon", effort: "high" }),
    Object.freeze({ model: "gpt-6.3-astra", effort: "high" }),
    Object.freeze({ model: "claude-opus-5-5", effort: "medium" }),
  ]),
  capable: Object.freeze([
    Object.freeze({ model: "gemini-4-neon", effort: "high" }),
    Object.freeze({ model: "claude-opus-5-5", effort: "medium" }),
    Object.freeze({ model: "gpt-6.3-astra", effort: "high" }),
  ]),
  "x-search": Object.freeze([
    Object.freeze({ model: "gemini-4-neon", effort: "high" }),
    Object.freeze({ model: "gemini-4-carbon", effort: "high" }),
    Object.freeze({ model: "claude-opus-5-5", effort: "medium" }),
  ]),
  "deep-work": Object.freeze([
    Object.freeze({ model: "gemini-4-carbon", effort: "high" }),
    Object.freeze({ model: "gpt-6.3-astra", effort: "max" }),
    Object.freeze({ model: "claude-mythos-5-2", effort: "high" }),
  ]),
  architect: Object.freeze([
    Object.freeze({ model: "claude-mythos-5-2", effort: "high" }),
    Object.freeze({ model: "gemini-4-carbon", effort: "high" }),
    Object.freeze({ model: "gpt-6.3-astra", effort: "xhigh" }),
  ]),
  ultrabrain: Object.freeze([
    Object.freeze({ model: "gpt-6.3-astra", effort: "max" }),
    Object.freeze({ model: "claude-mythos-5-2", effort: "high" }),
    Object.freeze({ model: "gemini-4-carbon", effort: "high" }),
  ]),
  forensics: Object.freeze([
    Object.freeze({ model: "gpt-6.3-astra", effort: "max" }),
    Object.freeze({ model: "claude-mythos-5-2", effort: "high" }),
    Object.freeze({ model: "gemini-4-carbon", effort: "high" }),
  ]),
  writing: Object.freeze([
    Object.freeze({ model: "gemini-4-carbon", effort: "high" }),
    Object.freeze({ model: "gemini-4-neon", effort: "medium" }),
    Object.freeze({ model: "claude-opus-5-5", effort: "medium" }),
  ]),
  synthesize: Object.freeze([
    Object.freeze({ model: "gemini-4-carbon", effort: "high" }),
    Object.freeze({ model: "gemini-4-neon", effort: "high" }),
    Object.freeze({ model: "claude-opus-5-5", effort: "high" }),
  ]),
  "review-deep": Object.freeze([
    Object.freeze({ model: "gpt-6.3-astra", effort: "xhigh" }),
    Object.freeze({ model: "gemini-4-neon", effort: "high" }),
    Object.freeze({ model: "claude-mythos-5-2", effort: "high" }),
  ]),
  "review-wide": Object.freeze([
    Object.freeze({ model: "gemini-4-neon", effort: "high" }),
    Object.freeze({ model: "gemini-4-carbon", effort: "high" }),
    Object.freeze({ model: "claude-opus-5-5", effort: "high" }),
  ]),
});

export const ESCALATION_LADDER = Object.freeze([
  Object.freeze({ step: 1, category: "quick", model: "gemini-4-neon", effort: "low" }),
  Object.freeze({ step: 2, category: "unspecified-low", model: "gemini-4-neon", effort: "medium" }),
  Object.freeze({ step: 3, category: "unspecified-high", model: "claude-opus-5-5", effort: "medium" }),
  Object.freeze({ step: 4, category: "ultrabrain", model: "gpt-6.3-astra", effort: "max" }),
]);

const ROLE_SKILL_MAP = Object.freeze({
  architect: Object.freeze(["architect", "blast-radius"]),
  plan: Object.freeze(["architect", "interrogate"]),
  arena: Object.freeze(["arena", "architect"]),
  review: Object.freeze(["interrogate", "blast-radius"]),
  "review-deep": Object.freeze(["interrogate", "blast-radius"]),
  "review-wide": Object.freeze(["blast-radius", "interrogate"]),
  build: Object.freeze(["deslop", "blast-radius"]),
  write: Object.freeze(["deslop", "blast-radius"]),
  verify: Object.freeze(["principle-prove-it-works"]),
  baseline: Object.freeze(["principle-prove-it-works"]),
  writing: Object.freeze(["unslop", "technical-writing"]),
  synthesize: Object.freeze(["unslop"]),
  swarm: Object.freeze(["swarm"]),
  scout: Object.freeze(["how"]),
});

const SECURITY_LOW_LEVEL_RE = /(?:exploit|shellcode|kernel\s+panic|memory\s+corruption|buffer\s+overflow|use-after-free|cve-\d{4}|취약점\s*재현|보안\s*오탐|저수준\s*메모리|포렌식)/i;

export function normalizeEffortForModel(modelId, requestedEffort, { allowExtremeMax = false } = {}) {
  const spec = FIVE_MODELS[modelId];
  if (!spec) throw Object.assign(new Error(`허용되지 않는 모델입니다(5대 모델 고정): ${modelId}`), { code: "ERR_UNSUPPORTED_MODEL" });
  const raw = String(requestedEffort || spec.defaultEffort).trim().toLowerCase();
  if (raw === "off" || raw === "none" || raw === "minimal") {
    return { effort: spec.paretoEfforts[0], adjusted: true, reason: "floor_raised" };
  }
  // 5대 파레토 배제 정리 자동 적용
  if (modelId === "claude-mythos-5-2") {
    if (raw === "xhigh") return { effort: "high", adjusted: true, reason: "pareto_dominated_mythos_xhigh" };
    if (raw === "low" || raw === "medium") return { effort: "high", adjusted: true, reason: "pareto_dominated_mythos_low_medium" };
    if (raw === "max" && !allowExtremeMax) return { effort: "high", adjusted: true, reason: "mythos_weekly_cap_guard" };
    return { effort: raw === "max" ? "max" : "high", adjusted: false, reason: null };
  }
  if (modelId === "claude-opus-5-5") {
    if (raw === "max" || raw === "xhigh") return { effort: "high", adjusted: true, reason: "pareto_excluded_opus_max_bloat" };
    return { effort: spec.paretoEfforts.includes(raw) ? raw : "medium", adjusted: !spec.paretoEfforts.includes(raw), reason: null };
  }
  if (modelId === "gpt-6.3-astra") {
    if (raw === "low" || raw === "medium") return { effort: "high", adjusted: true, reason: "pareto_excluded_astra_low_dropoff" };
    return { effort: spec.paretoEfforts.includes(raw) ? raw : "max", adjusted: !spec.paretoEfforts.includes(raw), reason: null };
  }
  if (modelId === "gemini-4-carbon") {
    if (raw !== "high") return { effort: "high", adjusted: true, reason: "pareto_carbon_high_only" };
    return { effort: "high", adjusted: false, reason: null };
  }
  if (modelId === "gemini-4-neon") {
    if (raw === "xhigh" || raw === "max") return { effort: "high", adjusted: true, reason: "pareto_excluded_neon_xhigh" };
    return { effort: spec.paretoEfforts.includes(raw) ? raw : "high", adjusted: !spec.paretoEfforts.includes(raw), reason: null };
  }
  return { effort: spec.defaultEffort, adjusted: false, reason: null };
}

export function pickRunnerForModel(modelId, { preferredRunner = null, availableRunners = null } = {}) {
  const spec = FIVE_MODELS[modelId];
  if (!spec) throw Object.assign(new Error(`알 수 없는 모델: ${modelId}`), { code: "ERR_UNSUPPORTED_MODEL" });
  const candidates = [
    ...(preferredRunner ? [preferredRunner] : []),
    spec.defaultRunner,
    ...spec.fallbackRunners,
  ].filter((v, i, a) => Boolean(v) && a.indexOf(v) === i);
  if (!availableRunners) return candidates[0];
  for (const r of candidates) {
    if (availableRunners[r]?.available) return r;
  }
  return candidates[0];
}

export function assignModelForNode({
  category = "unspecified-high",
  role = "build",
  prompt = "",
  estimatedContextTokens = 0,
  confidentialMode = false,
  securityFilterBypass = false,
  preferredRunner = null,
  availableRunners = null,
  quotaStatus = null,
  allowExtremeMax = false,
  excludeFamilies = [],
  escalationStep = 0,
} = {}) {
  const cat = CATEGORY_CHAINS[category] ? category : "unspecified-high";
  const excluded = new Set((excludeFamilies ?? []).map((f) => String(f).toLowerCase()));
  const reasons = [];

  // 1. 4단 단조 승격 사다리 반영
  let chain = [...CATEGORY_CHAINS[cat]];
  if (escalationStep > 0) {
    const clampedStep = Math.min(ESCALATION_LADDER.length, Math.max(1, Math.floor(escalationStep)));
    const curLadderIdx = ESCALATION_LADDER.findIndex((e) => e.category === cat);
    const targetIdx = curLadderIdx >= 0
      ? Math.min(ESCALATION_LADDER.length - 1, curLadderIdx + clampedStep)
      : Math.min(ESCALATION_LADDER.length - 1, clampedStep);
    const target = ESCALATION_LADDER[targetIdx];
    chain = [
      { model: target.model, effort: target.effort },
      ...CATEGORY_CHAINS[target.category].filter((x) => x.model !== target.model || x.effort !== target.effort),
      ...chain,
    ];
    reasons.push(`monotonic_escalation_step_${clampedStep}`);
  }

  // 2. 272K 초과 장문 할증 회피 (기밀 모드가 아닌 경우 Gemini 4 Neon / Carbon 우선)
  const isLongContext = Number(estimatedContextTokens) > LONG_CONTEXT_SURCHARGE_THRESHOLD;
  if (isLongContext && !confidentialMode) {
    const preferCarbon = ["writing", "synthesize", "architect", "deep-work"].includes(cat) || role === "synthesize";
    const longChain = preferCarbon
      ? [{ model: "gemini-4-carbon", effort: "high" }, { model: "gemini-4-neon", effort: "high" }]
      : [{ model: "gemini-4-neon", effort: "high" }, { model: "gemini-4-carbon", effort: "high" }];
    chain = [...longChain, ...chain.filter((c) => FIVE_MODELS[c.model]?.surchargeThresholdTokens > LONG_CONTEXT_SURCHARGE_THRESHOLD)];
    reasons.push("avoid_272k_surcharge_via_gemini4");
  }

  // 3. 보안·저수준 안전 필터 오탐 우회 (GPT-6.3 Astra -> Claude Mythos 5.2)
  const needsMythosBypass = Boolean(securityFilterBypass) || SECURITY_LOW_LEVEL_RE.test(String(prompt ?? ""));
  if (needsMythosBypass && !excluded.has("anthropic")) {
    chain = [{ model: "claude-mythos-5-2", effort: "high" }, ...chain.filter((c) => c.model !== "gpt-6.3-astra")];
    reasons.push("security_filter_bypass_to_mythos");
  }

  // 4. 기밀 모드 비Google 3모델 축소
  if (confidentialMode) {
    excluded.add("google");
    reasons.push("confidential_non_google_mode");
  }

  // 5. 쿼터 부족 버킷 회피
  const isFamilyQuotaLow = (family) => {
    if (!quotaStatus || !quotaStatus.buckets) return false;
    const floor = Number(quotaStatus.floorPct ?? 10);
    const keys = family === "google" ? ["gemini-5h", "gemini-weekly"] : ["3p-5h", "3p-weekly"];
    return keys.some((k) => Object.hasOwn(quotaStatus.buckets, k) && Number(quotaStatus.buckets[k]) <= floor);
  };

  const contextTokens = Number(estimatedContextTokens) || 0;
  const fitsWindow = (modelId) => Boolean(FIVE_MODELS[modelId]) && !excluded.has(FIVE_MODELS[modelId].family) && FIVE_MODELS[modelId].maxContextTokens >= contextTokens;
  if (!chain.some((c) => fitsWindow(c.model))) {
    const wider = ALLOWED_MODEL_IDS.filter(fitsWindow);
    if (wider.length) {
      chain = [...chain, ...wider.map((id) => ({ model: id, effort: FIVE_MODELS[id].defaultEffort }))];
      reasons.push("context_window_wider_model");
    } else {
      reasons.push("context_window_exceeded");
    }
  }
  const enforceWindow = !reasons.includes("context_window_exceeded");

  const filtered = [];
  const seen = new Set();
  for (const item of chain) {
    const spec = FIVE_MODELS[item.model];
    if (!spec) continue;
    if (excluded.has(spec.family)) continue;
    if (enforceWindow && spec.maxContextTokens < contextTokens) continue;
    const norm = normalizeEffortForModel(item.model, item.effort, { allowExtremeMax });
    const key = `${item.model}:${norm.effort}`;
    if (seen.has(key)) continue;
    seen.add(key);
    filtered.push({
      model: item.model,
      displayName: spec.displayName,
      family: spec.family,
      effort: norm.effort,
      effortAdjusted: norm.adjusted,
      effortAdjustReason: norm.reason,
      runner: pickRunnerForModel(item.model, { preferredRunner, availableRunners }),
      quotaLow: isFamilyQuotaLow(spec.family),
      guardrail: spec.guardrail,
      nodeBoundaryImmutable: spec.nodeBoundaryImmutable,
    });
  }

  // 쿼터 여유 있는 후보 우선 정렬(순서 안정 보존)
  const ordered = [
    ...filtered.filter((c) => !c.quotaLow),
    ...filtered.filter((c) => c.quotaLow),
  ];

  // 최후 예비(비제외 5대 모델에서 안전 착지)
  if (!ordered.length) {
    const fallbackModel = !excluded.has("anthropic") ? "claude-opus-5-5" : (!excluded.has("google") ? "gemini-4-neon" : "gpt-6.3-astra");
    const spec = FIVE_MODELS[fallbackModel];
    ordered.push({
      model: fallbackModel,
      displayName: spec.displayName,
      family: spec.family,
      effort: spec.defaultEffort,
      effortAdjusted: false,
      effortAdjustReason: null,
      runner: pickRunnerForModel(fallbackModel, { preferredRunner, availableRunners }),
      quotaLow: isFamilyQuotaLow(spec.family),
      guardrail: spec.guardrail,
      nodeBoundaryImmutable: spec.nodeBoundaryImmutable,
    });
    reasons.push("last_resort_safe_landing");
  }

  const primary = ordered[0];
  if (primary.quotaLow) reasons.push("all_candidates_quota_low");

  return {
    category: cat,
    role,
    model: primary.model,
    displayName: primary.displayName,
    family: primary.family,
    effort: primary.effort,
    runner: primary.runner,
    guardrail: primary.guardrail,
    nodeBoundaryImmutable: primary.nodeBoundaryImmutable,
    fallbacks: ordered.slice(1),
    reasons,
    contextWindowExceeded: reasons.includes("context_window_exceeded"),
  };
}

const MODEL_RANK_ORDER = Object.freeze(["gemini-4-neon", "gemini-4-carbon", "claude-opus-5-5", "gpt-6.3-astra", "claude-mythos-5-2"]);
const EFFORT_RANK_ORDER = Object.freeze(["low", "medium", "high", "xhigh", "max"]);

function assignmentRank(assignment) {
  return MODEL_RANK_ORDER.indexOf(assignment?.model) * EFFORT_RANK_ORDER.length + EFFORT_RANK_ORDER.indexOf(assignment?.effort);
}

export function escalateAssignment(current, {
  availableRunners = null,
  quotaStatus = null,
  confidentialMode = false,
  estimatedContextTokens = 0,
  prompt = "",
} = {}) {
  const curRank = assignmentRank(current);
  const rung = ESCALATION_LADDER.find((e) => assignmentRank(e) > curRank);
  const next = rung
    ? assignModelForNode({
      category: rung.category,
      role: current?.role ?? "build",
      prompt,
      estimatedContextTokens,
      confidentialMode,
      availableRunners,
      quotaStatus,
      escalationStep: 0,
    })
    : null;
  const candidates = next ? [next, ...next.fallbacks].filter((c) => assignmentRank(c) >= curRank) : [];
  if (!candidates.length) {
    const spec = FIVE_MODELS[current?.model];
    if (!spec) throw Object.assign(new Error(`알 수 없는 모델: ${current?.model}`), { code: "ERR_UNSUPPORTED_MODEL" });
    return {
      ...current,
      displayName: spec.displayName,
      family: spec.family,
      runner: current.runner ?? pickRunnerForModel(current.model, { availableRunners }),
      guardrail: spec.guardrail,
      nodeBoundaryImmutable: spec.nodeBoundaryImmutable,
      fallbacks: (current.fallbacks ?? []).filter((c) => assignmentRank(c) >= curRank),
      reasons: [...(current.reasons ?? []), "escalation_ceiling_hold"],
    };
  }
  if (candidates[0] === next) return { ...next, fallbacks: candidates.slice(1) };
  const primary = candidates[0];
  return {
    ...next,
    model: primary.model,
    displayName: primary.displayName,
    family: primary.family,
    effort: primary.effort,
    runner: primary.runner,
    guardrail: primary.guardrail,
    nodeBoundaryImmutable: primary.nodeBoundaryImmutable,
    fallbacks: candidates.slice(1),
    reasons: [...next.reasons, "escalation_monotonic_floor"],
  };
}

export function selectCrossFamilyReviewers(producerAssignments = [], opts = {}) {
  const producerFamilies = new Set(
    (Array.isArray(producerAssignments) ? producerAssignments : [producerAssignments])
      .map((a) => String(a?.family ?? FIVE_MODELS[a?.model]?.family ?? "").toLowerCase())
      .filter(Boolean),
  );
  // 깊은 논리 검수(기본 GPT-6.3 Astra @xhigh, 생산자가 openai 단독이면 Claude Mythos 5.2 @high)
  const deepExclude = producerFamilies.has("openai") ? ["openai"] : [];
  const deepReviewer = assignModelForNode({
    category: "review-deep",
    role: "review-deep",
    excludeFamilies: deepExclude,
    availableRunners: opts.availableRunners,
    quotaStatus: opts.quotaStatus,
    confidentialMode: opts.confidentialMode,
  });
  // 넓은 영향 검수(기본 Gemini 4 Neon @high, 생산자가 google이거나 기밀모드면 deep과 다른 비생산자 계열)
  const wideExclude = [];
  if (producerFamilies.has("google")) wideExclude.push("google");
  if (deepReviewer.family && wideExclude.length === 0 && producerFamilies.size > 0 && producerFamilies.has(deepReviewer.family)) {
    wideExclude.push(deepReviewer.family);
  }
  let wideReviewer = assignModelForNode({
    category: "review-wide",
    role: "review-wide",
    excludeFamilies: wideExclude,
    availableRunners: opts.availableRunners,
    quotaStatus: opts.quotaStatus,
    confidentialMode: opts.confidentialMode,
  });
  // 두 검수자가 동일 계열이면 다양성 확보
  if (wideReviewer.family === deepReviewer.family) {
    wideReviewer = assignModelForNode({
      category: "review-wide",
      role: "review-wide",
      excludeFamilies: [...new Set([...wideExclude, deepReviewer.family])],
      availableRunners: opts.availableRunners,
      quotaStatus: opts.quotaStatus,
      confidentialMode: opts.confidentialMode,
    });
  }
  return {
    producerFamilies: [...producerFamilies],
    deep: deepReviewer,
    wide: wideReviewer,
    crossFamilyVerified: !producerFamilies.has(deepReviewer.family) || !producerFamilies.has(wideReviewer.family),
  };
}

// pstack 카탈로그와 같은 탐색(HSTACK_HOST 우선 설치본, Claude installed_plugins.json, Pi 패키지)으로 skills 폴더를 찾는다. 없으면 null
export function resolvePstackRoot(env = process.env) {
  const root = discoverPstackRoot(env);
  return root ? join(root, "skills") : null;
}

export function readPstackSheets(env = process.env) {
  const home = resolve(env.HOME?.trim() || homedir());
  const agyDir = resolve(env.AGY_CONFIG_DIR?.trim() || join(home, ".gemini", "config"));
  const claudeDir = resolveClaudeConfigDir(env);
  const codexDir = resolve(env.CODEX_HOME?.trim() || join(home, ".codex"));
  const piDir = resolve(env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent"));
  const sheetSpecs = [
    { runtime: "pi", path: join(piDir, "pstack-models.md") },
    { runtime: "agy", path: join(agyDir, "pstack-models.md") },
    { runtime: "codex", path: join(codexDir, "pstack-models.md") },
    { runtime: "claude", path: join(claudeDir, "pstack-models.md") },
  ];
  const sheets = {};
  let presentCount = 0;
  for (const s of sheetSpecs) {
    const raw = openNoFollowRead(s.path, 64 * 1024);
    if (raw === null) {
      sheets[s.runtime] = { runtime: s.runtime, path: s.path, exists: false, roles: {}, aligned: false };
      continue;
    }
    presentCount++;
    const roles = {};
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([a-z][a-z0-9, -]+?)\s*:\s*(.+?)\s*$/i.exec(line);
      if (m && !line.trimStart().startsWith("#")) roles[m[1].trim().toLowerCase()] = m[2].trim();
    }
    const aligned = Object.keys(roles).length >= 8 && Boolean(roles["feature, refactoring"]) && Boolean(roles["swarm workers"]);
    sheets[s.runtime] = { runtime: s.runtime, path: s.path, exists: true, roles, aligned };
  }
  return {
    sheets,
    presentCount,
    totalCount: sheetSpecs.length,
    allAligned: Object.values(sheets).every((s) => s.exists && s.aligned),
  };
}

export function buildWorkerDirectivePrompt({
  node,
  assignment,
  runGoal = "",
  worktreeDir = "",
  handoffReadPaths = [],
  handoffWritePath = "",
  repairBrief = null,
  steeringNotes = [],
  env = process.env,
} = {}) {
  const skillsRoot = resolvePstackRoot(env);
  const workerMd = skillsRoot ? join(skillsRoot, "poteto-mode", "worker.md") : "";
  const roleSkills = new Set([
    ...(ROLE_SKILL_MAP[node?.role] ?? []),
    ...(ROLE_SKILL_MAP[node?.category] ?? []),
    ...(Array.isArray(node?.loadSkills) ? node.loadSkills : []),
  ]);
  const skillPointers = skillsRoot
    ? [...roleSkills].map((name) => join(skillsRoot, name, "SKILL.md")).filter((p) => existsSync(p))
    : [];

  // 캐시 일치 고정 앞부분(모든 노드 동일 구역)
  const lines = [
    ...(workerMd && existsSync(workerMd) ? [`Read ${workerMd} before anything else.`, ""] : []),
    `[ASSIGNED MODEL] ${assignment?.displayName || assignment?.model || "auto"} (${assignment?.effort || "medium"}) via ${assignment?.runner || "auto"}`,
  ];
  if (assignment?.guardrail) {
    lines.push(`[MODEL GUARDRAIL] ${assignment.guardrail}`);
  }

  // 노드별 가변 뒷부분
  lines.push(
    "",
    `[RUN GOAL] ${runGoal || node?.label || node?.id || "작업 완수"}`,
  );
  if (skillPointers.length) {
    lines.push("[PSTACK SKILLS]");
    for (const sp of skillPointers) lines.push(`- Read ${sp}`);
  }
  lines.push(
    "",
    `TASK: ${String(node?.prompt ?? "").trim()}`,
    `DELIVERABLE: ${String(node?.deliverable || (handoffWritePath ? `요약 보고서를 ${handoffWritePath}에 기록하고 지정된 범위 변경을 완수하라.` : "지정된 범위의 변경과 검증 근거를 제출하라."))}`,
    `SCOPE: 작업방=${worktreeDir || "."} | 읽기=${(node?.readScope ?? ["."]).join(", ")} | 쓰기=${(node?.writeScope ?? []).join(", ") || "(읽기 전용)"}`,
    `VERIFY: ${String(node?.verifyCmd || "변경 대상 테스트 및 구문 점검 실행 후 exit 0 확인")}`,
    `STOP WHEN: ${String(node?.stopWhen || "모든 범위 내 산출물 작성과 검증 명령 exit 0이 확인되면 종료하라.")}`,
  );
  if (handoffReadPaths.length) {
    lines.push("", "[UPSTREAM HANDOFF FILES — 선행 노드 산출물]");
    for (const hp of handoffReadPaths) lines.push(`- ${hp}`);
  }
  if (handoffWritePath) {
    lines.push("", `[HANDOFF OUTPUT PATH] ${handoffWritePath}`);
  }
  const homeDir = resolve(process.env?.HOME?.trim() || homedir());
  const fastBin = [join(homeDir, ".gemini", "config", "plugins", "agyfast-rs", "bin", "agyfast-rs"), join(homeDir, ".local", "bin", "agyfast-rs")].find((p) => existsSync(p));
  if (fastBin) {
    lines.push("", `[FAST CLI] 배치 검색·편집·점검이 필요하면 "${fastBin}" cli <search|outline|edit|check> --cwd "${worktreeDir || "."}" 를 활용하라.`);
  }
  if (repairBrief) {
    lines.push("", repairBrief);
  }
  const cleanSteering = (Array.isArray(steeringNotes) ? steeringNotes : [])
    .map((s) => (typeof s === "string" ? s.trim() : String(s?.text ?? "").trim()))
    .filter(Boolean);
  if (cleanSteering.length) {
    lines.push("", "[사용자가 실행 중에 보낸 방향 조정]");
    for (const note of cleanSteering) lines.push(`- ${note}`);
    lines.push("[/사용자가 실행 중에 보낸 방향 조정]");
  }
  return lines.join("\n");
}

function computeGraphMetrics(nodes = []) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const inDeg = new Map(nodes.map((n) => [n.id, 0]));
  const adj = new Map(nodes.map((n) => [n.id, []]));
  let edgeCount = 0;
  for (const n of nodes) {
    for (const dep of n.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      adj.get(dep).push(n.id);
      inDeg.set(n.id, (inDeg.get(n.id) ?? 0) + 1);
      edgeCount++;
    }
  }
  // 위상 계층(depth) 계산으로 최대 병렬 폭(maxParallelWidth) 측정
  const level = new Map();
  const queue = [];
  for (const [id, deg] of inDeg.entries()) {
    if (deg === 0) { level.set(id, 0); queue.push(id); }
  }
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    for (const v of adj.get(u) ?? []) {
      level.set(v, Math.max(level.get(v) ?? 0, (level.get(u) ?? 0) + 1));
      inDeg.set(v, inDeg.get(v) - 1);
      if (inDeg.get(v) === 0) queue.push(v);
    }
  }
  const hasCycle = queue.length !== nodes.length;
  const widthByLevel = new Map();
  for (const lv of level.values()) widthByLevel.set(lv, (widthByLevel.get(lv) ?? 0) + 1);
  const maxParallelWidth = widthByLevel.size ? Math.max(...widthByLevel.values()) : 0;
  const depth = widthByLevel.size ? Math.max(...widthByLevel.keys()) + 1 : 0;
  return { nodeCount: nodes.length, edgeCount, depth, maxParallelWidth, hasCycle, level };
}

export function detectAndOptimizeBipartiteFanout(nodes = []) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  // 동일한 선행 노드 집합(크기 >= 2)을 공유하는 후행 노드 집합(크기 >= 2) 탐지
  const groups = new Map();
  for (const n of nodes) {
    const deps = [...new Set(n.dependsOn ?? [])].filter((d) => byId.has(d)).sort();
    if (deps.length < 2) continue;
    const key = deps.join("|");
    if (!groups.has(key)) groups.set(key, { deps, consumers: [] });
    groups.get(key).consumers.push(n.id);
  }
  const optimizedNodes = nodes.map((n) => ({ ...n, dependsOn: [...(n.dependsOn ?? [])] }));
  const optById = new Map(optimizedNodes.map((n) => [n.id, n]));
  const insertedReducers = [];
  let idx = 1;
  for (const { deps, consumers } of groups.values()) {
    if (consumers.length < 2) continue;
    // N * M >= 6 (또는 N >= 2 && M >= 2 완전 이분 연결) -> N + M 중간 취합 노드 자동 삽입
    if (deps.length * consumers.length < 4) continue;
    while (optById.has(`ulw-reducer-${idx}`)) idx++;
    const reducerId = `ulw-reducer-${idx++}`;
    const isConf = deps.some((d) => optById.get(d)?.confidentialMode === true) || consumers.some((cid) => optById.get(cid)?.confidentialMode === true);
    const reducerNode = {
      id: reducerId,
      role: "synthesize",
      category: "unspecified-low",
      label: `중간 취합 (${deps.length}→${consumers.length})`,
      prompt: `선행 노드(${deps.join(", ")})의 핸드오프 산출물을 중복 제거 및 핵심 근거 중심으로 취합해 후속 노드(${consumers.join(", ")})가 읽을 단일 통합 요약을 작성하라.`,
      dependsOn: [...deps],
      writeScope: [],
      autoInserted: true,
      ...(isConf ? { confidentialMode: true } : {}),
    };
    optById.set(reducerId, reducerNode);
    optimizedNodes.push(reducerNode);
    for (const cid of consumers) {
      const c = optById.get(cid);
      c.dependsOn = [...c.dependsOn.filter((d) => !deps.includes(d)), reducerId];
    }
    insertedReducers.push({ reducerId, upstream: deps, downstream: consumers, edgesBefore: deps.length * consumers.length, edgesAfter: deps.length + consumers.length });
  }
  return { nodes: optimizedNodes, insertedReducers };
}

const FANOUT_FIELDS = Object.freeze(["whyParallel", "whyNotSingleUnit", "independence", "expectedEvidenceShape"]);

export function validateFanoutJustification(fanoutJustification) {
  const missing = [];
  const tooLong = [];
  for (const f of FANOUT_FIELDS) {
    const v = typeof fanoutJustification?.[f] === "string" ? fanoutJustification[f].trim() : "";
    if (!v) missing.push(f);
    else if (v.length > 280) tooLong.push(f);
  }
  return { ok: missing.length === 0 && tooLong.length === 0, missing, tooLong };
}

const CATEGORY_DIFFICULTY_RANK = Object.freeze({
  quick: 1,
  "simple-work": 1,
  swarm: 1,
  "unspecified-low": 2,
  "google-search": 2,
  writing: 3,
  synthesize: 3,
  "unspecified-high": 4,
  "visual-engineering": 4,
  artistry: 4,
  "review-wide": 4,
  deep: 5,
  capable: 5,
  "x-search": 5,
  "review-deep": 5,
  "deep-work": 6,
  architect: 7,
  ultrabrain: 8,
  forensics: 8,
});

function categoryDifficulty(category) {
  return CATEGORY_DIFFICULTY_RANK[category] ?? 4;
}

export function collapseToSingleNode(nodes = [], goal = "") {
  const rawList = Array.isArray(nodes) ? nodes.filter(Boolean) : [];
  const trimmedGoal = String(goal ?? "").trim();
  if (rawList.length === 0) {
    return {
      id: "direct",
      role: "build",
      category: "unspecified-high",
      prompt: trimmedGoal,
      writeScope: [],
      readScope: ["."],
      dependsOn: [],
    };
  }
  // 선행 노드가 후행 노드보다 먼저 오도록 위상 정렬
  const byId = new Map(rawList.map((n) => [n.id, n]));
  const inDeg = new Map(rawList.map((n) => [n.id, 0]));
  const adj = new Map(rawList.map((n) => [n.id, []]));
  for (const n of rawList) {
    for (const d of n.dependsOn ?? []) {
      if (!byId.has(d)) continue;
      adj.get(d).push(n.id);
      inDeg.set(n.id, (inDeg.get(n.id) ?? 0) + 1);
    }
  }
  const q = rawList.filter((n) => (inDeg.get(n.id) ?? 0) === 0).map((n) => n.id);
  const ordered = [];
  for (let i = 0; i < q.length; i++) {
    const id = q[i];
    ordered.push(byId.get(id));
    for (const nxt of adj.get(id) ?? []) {
      const d = (inDeg.get(nxt) ?? 1) - 1;
      inDeg.set(nxt, d);
      if (d === 0) q.push(nxt);
    }
  }
  const list = ordered.length === rawList.length ? ordered : rawList;

  const prompts = list
    .map((n) => String(n?.prompt ?? "").trim())
    .filter(Boolean);
  const writeScope = [...new Set(list.flatMap((n) => (Array.isArray(n?.writeScope) ? n.writeScope : [])).filter(Boolean))];
  const rawReadScope = [...new Set(list.flatMap((n) => (Array.isArray(n?.readScope) ? n.readScope : [])).filter(Boolean))];
  const readScope = rawReadScope.length ? rawReadScope : ["."];

  let bestCategory = list[0]?.category || "unspecified-high";
  let bestRank = categoryDifficulty(bestCategory);
  for (const n of list.slice(1)) {
    if (!n?.category) continue;
    const r = categoryDifficulty(n.category);
    if (r > bestRank) {
      bestRank = r;
      bestCategory = n.category;
    }
  }

  const verifyCmds = [...new Set(list.map((n) => String(n?.verifyCmd ?? "").trim()).filter(Boolean))];
  const loadSkills = [...new Set(list.flatMap((n) => (Array.isArray(n?.loadSkills) ? n.loadSkills : [])).filter(Boolean))];
  const maxCtx = Math.max(0, ...list.map((n) => Number(n?.estimatedContextTokens) || 0));

  const collapsed = {
    id: list[0]?.id || "direct",
    role: list[0]?.role || "build",
    category: bestCategory,
    prompt: prompts.length ? prompts.join("\n\n") : trimmedGoal,
    writeScope,
    readScope,
    dependsOn: [],
  };
  if (list[0]?.label) collapsed.label = list[0].label;
  if (verifyCmds.length === 1) collapsed.verifyCmd = verifyCmds[0];
  else if (verifyCmds.length > 1) collapsed.verifyCmd = verifyCmds.join(" && ");
  if (list.some((n) => n?.allowTestMutation === true)) collapsed.allowTestMutation = true;
  if (list.some((n) => n?.confidentialMode === true)) collapsed.confidentialMode = true;
  if (list.some((n) => n?.strictScopeReject === false)) collapsed.strictScopeReject = false;
  if (maxCtx > 0) collapsed.estimatedContextTokens = maxCtx;
  if (loadSkills.length) collapsed.loadSkills = loadSkills;
  if (list[0]?.runner) collapsed.runner = list[0].runner;
  if (list[0]?.deliverable) collapsed.deliverable = list[0].deliverable;
  if (list[0]?.stopWhen) collapsed.stopWhen = list[0].stopWhen;
  return collapsed;
}

export function decideExecutionTopology({
  goal = "",
  nodes = [],
  candidateFiles = [],
  estimatedMinutes = null,
  isLongProseOrDoc = false,
  isTightlyCoupledSingleProblem = false,
  importCouplingRatio = 0,
  fanoutJustification = null,
  autoOptimizeBipartite = true,
  confidentialMode = false,
  estimatedContextTokens = 0,
  availableRunners = null,
  quotaStatus = null,
} = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (list.length === 0 && !String(goal ?? "").trim()) {
    return {
      ok: false,
      mode: "rejected",
      code: "nodes_or_goal_required",
      error: "노드 목록 또는 목표(goal) 중 하나는 필요합니다.",
    };
  }
  const fileCount = Array.isArray(candidateFiles) && candidateFiles.length
    ? candidateFiles.length
    : new Set(list.flatMap((n) => n.writeScope ?? [])).size;
  const nodeIdSet = new Set(list.map((n) => n.id));
  for (const n of list) {
    for (const dep of n.dependsOn ?? []) {
      if (!nodeIdSet.has(dep)) {
        return { ok: false, mode: "rejected", code: "ERR_DANGLING_DEP", error: `존재하지 않는 선행 노드: ${dep}` };
      }
    }
  }
  const preMetrics = computeGraphMetrics(list);
  if (preMetrics.hasCycle) {
    return { ok: false, mode: "rejected", code: "ERR_GRAPH_CYCLE", error: "작업 그래프에 순환 의존성이 존재합니다." };
  }

  // 1. 긴 단일 산문·문서 작성은 억지로 쪼개지 않고 단일 최상위 모델 직행
  if (isLongProseOrDoc) {
    const route = assignModelForNode({
      category: "writing",
      role: "writing",
      prompt: goal,
      estimatedContextTokens,
      confidentialMode,
      availableRunners,
      quotaStatus,
    });
    return {
      ok: true,
      mode: "direct_single",
      reason: "long_prose_or_document_coherence",
      route,
      nodes: [collapseToSingleNode(list, goal)],
      insertedReducers: [],
    };
  }

  // 2. 강하게 얽힌 단일 극고난도 문제는 단일 최상위 모델(GPT-6.3 Astra max / Claude Mythos 5.2 high) 직행
  if (isTightlyCoupledSingleProblem || Number(importCouplingRatio) > 0.7) {
    const route = assignModelForNode({
      category: "ultrabrain",
      role: "build",
      prompt: goal,
      estimatedContextTokens,
      confidentialMode,
      availableRunners,
      quotaStatus,
    });
    return {
      ok: true,
      mode: "direct_single",
      reason: "tightly_coupled_single_hard_problem",
      route,
      nodes: [collapseToSingleNode(list, goal)],
      insertedReducers: [],
    };
  }

  // 3. 1~2개 파일 단순 작업(노드 1~2개 이하이고 병렬 분업 이득 없음)은 단일 직행
  if (list.length <= 1 || (fileCount > 0 && fileCount <= 2 && list.length <= 2 && preMetrics.maxParallelWidth <= 1)) {
    const soloCat = list[0]?.category || (Number(estimatedMinutes) >= 20 ? "deep" : "unspecified-high");
    const route = assignModelForNode({
      category: soloCat,
      role: list[0]?.role || "build",
      prompt: goal || list[0]?.prompt || "",
      estimatedContextTokens,
      confidentialMode,
      availableRunners,
      quotaStatus,
    });
    return {
      ok: true,
      mode: "direct_single",
      reason: "small_single_unit_no_fanout_gain",
      route,
      nodes: [collapseToSingleNode(list, goal)],
      insertedReducers: [],
    };
  }

  // 4. 다대다 연결 중간 취합 단계 삽입으로 N*M -> N+M 축소
  const { nodes: finalNodes, insertedReducers } = autoOptimizeBipartite
    ? detectAndOptimizeBipartiteFanout(list)
    : { nodes: list, insertedReducers: [] };
  const metrics = computeGraphMetrics(finalNodes);

  // 5. 병렬 작업 4개 초과 시 병렬화 근거 4종 필수 검증
  if (metrics.maxParallelWidth > 4) {
    const fj = validateFanoutJustification(fanoutJustification);
    if (!fj.ok) {
      return {
        ok: false,
        mode: "rejected",
        code: "ERR_FANOUT_JUSTIFICATION_REQUIRED",
        error: `병렬 작업 폭(${metrics.maxParallelWidth})이 4를 초과할 때는 4대 병렬화 근거(whyParallel, whyNotSingleUnit, independence, expectedEvidenceShape, 각 280자 이내)가 필수입니다. 누락=${fj.missing.join(",") || "없음"}, 길이초과=${fj.tooLong.join(",") || "없음"}`,
        missing: fj.missing,
        tooLong: fj.tooLong,
        metrics,
      };
    }
  }

  return {
    ok: true,
    mode: "dag_graph",
    reason: "parallel_or_staged_decomposition_justified",
    metrics,
    nodes: finalNodes,
    insertedReducers,
  };
}
