// ulw-dag 기준표 계층: 기준 정규화, 지문 계산, 점검 명령 실행, 모델 대조 프롬프트·해석, 판정 정산, 동적 연장 노드 편성
import { resolve } from "node:path";
import { cleanGitEnv, runSubprocessAsync, safeParseJson, sha256 } from "../core/io.mjs";
import { intersectGlobPatterns, matchAnyGlob, normalizeScopePattern } from "./worktree.mjs";

export const MAX_CRITERIA = 20;

export function normalizeCriteria(specCriteria = []) {
  if (specCriteria === undefined || specCriteria === null) return [];
  if (!Array.isArray(specCriteria)) {
    throw Object.assign(new Error("기준표(criteria)는 배열이어야 합니다."), { code: "ERR_INVALID_CRITERIA" });
  }
  if (specCriteria.length > MAX_CRITERIA) {
    throw Object.assign(new Error(`기준표는 최대 ${MAX_CRITERIA}개까지 허용됩니다(현재 ${specCriteria.length}개).`), { code: "ERR_CRITERIA_LIMIT" });
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < specCriteria.length; i++) {
    const raw = specCriteria[i];
    if (!raw || typeof raw !== "object") {
      throw Object.assign(new Error(`기준 항목 #${i + 1}이 객체가 아닙니다.`), { code: "ERR_INVALID_CRITERIA" });
    }
    const id = String(raw.id ?? `C${i + 1}`).trim();
    const text = String(raw.text ?? "").trim();
    if (!id) {
      throw Object.assign(new Error(`기준 항목 #${i + 1}의 id가 비어 있습니다.`), { code: "ERR_INVALID_CRITERIA" });
    }
    if (seen.has(id)) {
      throw Object.assign(new Error(`중복된 기준 id입니다: ${id}`), { code: "ERR_DUPLICATE_CRITERIA_ID" });
    }
    if (!text) {
      throw Object.assign(new Error(`기준 ${id}의 설명(text)이 비어 있습니다.`), { code: "ERR_INVALID_CRITERIA" });
    }
    seen.add(id);
    const item = { id, text };
    if (typeof raw.check === "string" && raw.check.trim()) {
      item.check = raw.check.trim();
    }
    out.push(item);
  }
  return out;
}

export function criteriaDigest(criteria = []) {
  const norm = normalizeCriteria(criteria);
  const canonical = norm.map((c) => ({
    id: c.id,
    text: c.text,
    ...(c.check ? { check: c.check } : {}),
  }));
  return `sha256:${sha256(JSON.stringify(canonical))}`;
}

export async function runCriteriaChecks({ criteria = [], worktree = process.cwd(), exec = null, env = process.env, timeout = 120_000, signal = null } = {}) {
  const norm = normalizeCriteria(criteria);
  const absWt = resolve(worktree);
  const results = [];
  for (const c of norm) {
    if (!c.check) continue;
    let res;
    if (typeof exec === "function") {
      res = await exec(c.check, { cwd: absWt, criterion: c, signal });
    } else {
      const childEnv = cleanGitEnv(env);
      delete childEnv.NODE_TEST_CONTEXT;
      res = await runSubprocessAsync("sh", ["-c", c.check], { cwd: absWt, env: childEnv, timeout, signal });
    }
    const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : (Number.isInteger(res?.status) ? res.status : 1);
    const passed = !res?.error && !res?.signal && exitCode === 0;
    results.push({
      id: c.id,
      command: c.check,
      exitCode,
      passed,
      stdout: String(res?.stdout ?? ""),
      stderr: String(res?.stderr ?? ""),
    });
  }
  return results;
}

export function renderCriteriaPrompt({ goal = "", criteria = [], commandResults = [], reviewInput = null } = {}) {
  const norm = normalizeCriteria(criteria);
  const cmdMap = new Map((Array.isArray(commandResults) ? commandResults : []).map((r) => [r.id, r]));
  const lines = [
    "[기준표 대조 점검]",
    goal ? `전체 목표: ${goal}` : "",
    "",
    "기준 목록:",
    ...norm.map((c) => {
      const cmdRes = cmdMap.get(c.id);
      const cmdNote = cmdRes
        ? ` | 자동 점검 명령(${cmdRes.command}): exitCode=${cmdRes.exitCode}, passed=${cmdRes.passed}`
        : (c.check ? ` | 자동 점검 명령: ${c.check}` : "");
      return `- ${c.id}: ${c.text}${cmdNote}`;
    }),
  ];
  if (reviewInput?.stat) {
    lines.push("", "변경 요약:", reviewInput.stat);
  }
  if (reviewInput?.inlineText) {
    lines.push("", "변경 diff:", reviewInput.inlineText);
  }
  lines.push(
    "",
    "각 기준의 충족 여부를 실제 파일 인용(path, startLine, endLine, quote) 또는 실행 결과 근거와 함께 마지막 JSON 코드 블록으로만 답하라.",
    '형식: ```json\n{"results":[{"id":"C1","status":"met|unmet|unchecked","evidence":{"path":"...","startLine":1,"endLine":2,"quote":"..."},"missingWork":"미충족 시 필요한 작업","targetScope":["경로"]}]}\n```',
  );
  return lines.filter((l) => l !== undefined).join("\n").trim();
}

function extractLastJsonBlock(text) {
  const src = String(text ?? "");
  const fenceMatches = [...src.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i--) {
    const body = fenceMatches[i][1].trim();
    if (body.startsWith("{") && body.endsWith("}")) return body;
  }
  const trimmed = src.trim();
  const lastClose = trimmed.lastIndexOf("}");
  if (lastClose === -1) return null;
  let depth = 0;
  let inStr = false;
  for (let i = lastClose; i >= 0; i--) {
    const ch = trimmed[i];
    if (ch === '"') {
      let bs = 0;
      while (i - 1 - bs >= 0 && trimmed[i - 1 - bs] === "\\") bs++;
      if (bs % 2 === 0) inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === "}") depth++;
    else if (ch === "{") {
      depth--;
      if (depth === 0) return trimmed.slice(i, lastClose + 1);
    }
  }
  return null;
}

export function parseCriteriaOutput(text, criteria = []) {
  const norm = normalizeCriteria(criteria);
  const block = extractLastJsonBlock(text);
  const parsed = block ? safeParseJson(block, null) : null;
  const rawList = Array.isArray(parsed?.results) ? parsed.results : [];
  const byId = new Map();
  for (const r of rawList) {
    if (r && typeof r === "object" && r.id) byId.set(String(r.id).trim(), r);
  }
  if (!norm.length) {
    return rawList.filter((r) => r && typeof r === "object" && r.id).map((r) => ({
      id: String(r.id).trim(),
      status: ["met", "unmet", "unchecked"].includes(String(r.status ?? "").toLowerCase()) ? String(r.status).toLowerCase() : "unchecked",
      evidence: r.evidence ?? null,
      missingWork: String(r.missingWork ?? "").trim(),
      ...(Array.isArray(r.targetScope) ? { targetScope: r.targetScope } : {}),
    }));
  }
  return norm.map((c) => {
    const hit = byId.get(c.id);
    if (!hit) {
      return { id: c.id, text: c.text, status: "unchecked", evidence: null, missingWork: "" };
    }
    const status = ["met", "unmet", "unchecked"].includes(String(hit.status ?? "").toLowerCase())
      ? String(hit.status).toLowerCase()
      : "unchecked";
    return {
      id: c.id,
      text: c.text,
      status,
      evidence: hit.evidence ?? null,
      missingWork: String(hit.missingWork ?? "").trim(),
      ...(Array.isArray(hit.targetScope) ? { targetScope: hit.targetScope } : {}),
    };
  });
}

export function settleCriteria(results = [], verifyCitation = null, commandResults = []) {
  const cmdMap = new Map((Array.isArray(commandResults) ? commandResults : []).map((r) => [r.id, r]));
  const resList = Array.isArray(results) ? results : [];
  const seen = new Set();
  const settledAll = [];

  for (const item of resList) {
    if (!item || typeof item !== "object" || !item.id) continue;
    const id = String(item.id).trim();
    seen.add(id);
    const cmd = cmdMap.get(id);
    if (cmd) {
      if (cmd.exitCode === 0 && cmd.passed !== false) {
        settledAll.push({
          ...item,
          id,
          status: "met",
          evidence: { command: cmd.command, exitCode: cmd.exitCode },
        });
      } else {
        settledAll.push({
          ...item,
          id,
          status: "unmet",
          evidence: { command: cmd.command, exitCode: cmd.exitCode },
          missingWork: item.missingWork || `점검 명령 실패(${cmd.command}, exitCode=${cmd.exitCode})`,
        });
      }
      continue;
    }

    const rawStatus = String(item.status ?? "unchecked").toLowerCase();
    if (rawStatus === "met") {
      const ev = item.evidence;
      const citedOk = Boolean(ev && typeof ev === "object" && typeof verifyCitation === "function" && verifyCitation(ev, item) === true);
      settledAll.push({
        ...item,
        id,
        status: citedOk ? "met" : "unchecked",
        ...(citedOk ? {} : { downgradeReason: "unverified_evidence" }),
      });
    } else if (rawStatus === "unmet") {
      settledAll.push({ ...item, id, status: "unmet" });
    } else {
      settledAll.push({ ...item, id, status: "unchecked" });
    }
  }

  // 결과 목록에 빠진 check 명령 기준도 누락 없이 정산
  for (const [id, cmd] of cmdMap.entries()) {
    if (seen.has(id)) continue;
    if (cmd.exitCode === 0 && cmd.passed !== false) {
      settledAll.push({ id, status: "met", evidence: { command: cmd.command, exitCode: cmd.exitCode } });
    } else {
      settledAll.push({
        id,
        status: "unmet",
        evidence: { command: cmd.command, exitCode: cmd.exitCode },
        missingWork: `점검 명령 실패(${cmd.command}, exitCode=${cmd.exitCode})`,
      });
    }
  }

  return {
    met: settledAll.filter((x) => x.status === "met"),
    unmet: settledAll.filter((x) => x.status === "unmet"),
    unchecked: settledAll.filter((x) => x.status === "unchecked"),
    all: settledAll,
  };
}

function extractRequestedScope(item) {
  if (Array.isArray(item?.targetScope) && item.targetScope.length) {
    return item.targetScope.map((s) => normalizeScopePattern(s)).filter(Boolean);
  }
  if (Array.isArray(item?.writeScope) && item.writeScope.length) {
    return item.writeScope.map((s) => normalizeScopePattern(s)).filter(Boolean);
  }
  if (item?.evidence?.path) {
    const p = normalizeScopePattern(item.evidence.path);
    if (p) return [p];
  }
  // missingWork 문장에서 명시적 파일 경로 추출(예: docs/options.md, src/api.mjs)
  const text = String(item?.missingWork ?? "");
  const matches = [...text.matchAll(/\b([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._*-]+)+)\b/g)]
    .map((m) => m[1])
    .filter((p) => !p.startsWith("http"));
  const cleaned = [];
  for (const m of matches) {
    try {
      const n = normalizeScopePattern(m);
      if (n) cleaned.push(n);
    } catch {}
  }
  return [...new Set(cleaned)];
}

function isPatternAllowed(pattern, allowedScope) {
  if (!allowedScope.length) return false;
  // 리터럴 경로도 worktree.mjs에서 디렉터리 접두사(pattern/**)로 확장될 수 있으므로 하위 트리 허용까지 함께 확인
  if (!/[*?]/.test(pattern)) {
    const looksLikeFile = /\/[^/]+\.[^/]+$/.test(pattern) || /^[^/]+\.[^/]+$/.test(pattern);
    if (looksLikeFile) return matchAnyGlob(allowedScope, pattern);
    return allowedScope.some((allowed) => {
      if (allowed === "**" || allowed === pattern) return true;
      const prefix = allowed.endsWith("/**") ? allowed.slice(0, -3) : null;
      return Boolean(prefix && (pattern === prefix || pattern.startsWith(`${prefix}/`)));
    });
  }
  // 글롭 패턴은 허용 범위와 동일하거나 허용 범위 하위 접두사에 속해야 함
  return allowedScope.some((allowed) => {
    if (allowed === "**" || allowed === pattern) return true;
    const prefix = allowed.endsWith("/**") ? allowed.slice(0, -3) : null;
    if (prefix && (pattern === prefix || pattern.startsWith(`${prefix}/`))) return true;
    return false;
  });
}

function scopesOverlap(scopeA = [], scopeB = []) {
  for (const a of scopeA) {
    for (const b of scopeB) {
      if (intersectGlobPatterns(a, b) !== null) return true;
    }
  }
  return false;
}

function buildExtensionPrompt(items, round, goal) {
  const header = `[기준 연장 라운드 ${round}]${goal ? ` 원래 목표: ${goal}` : ""}`;
  const body = items.map((x, idx) => `${idx + 1}. [${x.id}] ${x.missingWork || x.text || "미충족 기준 해결"}`);
  return [header, "아래 미충족 기준을 해결하고 검증하라:", ...body].join("\n");
}

export function planExtension({ unmet = [], nodes = [], round = 1, extendScope = null, goal = "" } = {}) {
  const safeRound = Number.isInteger(Number(round)) && Number(round) >= 1 ? Number(round) : 1;
  const unmetList = Array.isArray(unmet) ? unmet : [];
  const nodeList = Array.isArray(nodes) ? nodes : [];

  const allowedScope = Array.isArray(extendScope) && extendScope.length > 0
    ? [...new Set(extendScope.map((s) => normalizeScopePattern(s)).filter(Boolean))]
    : [...new Set(nodeList.flatMap((n) => (Array.isArray(n?.writeScope) ? n.writeScope : [])).map((s) => normalizeScopePattern(s)).filter(Boolean))];

  const rawExtendNodes = [];
  const outOfScope = [];

  for (const item of unmetList) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id ?? "C").trim();
    const missingWork = String(item.missingWork ?? item.text ?? "").trim();
    const requested = extractRequestedScope(item);
    const effectiveScope = requested.length > 0 ? requested : allowedScope;

    if (!effectiveScope.length || !effectiveScope.every((p) => isPatternAllowed(p, allowedScope))) {
      outOfScope.push({
        id,
        missingWork,
        requestedScope: effectiveScope,
        reason: "허용된 쓰기 범위(extendScope) 밖의 경로를 요구해 자동 연장하지 않았습니다.",
      });
      continue;
    }

    rawExtendNodes.push({
      id: `extend-r${safeRound}-${id}`,
      role: "extend",
      category: "unspecified-high",
      round: safeRound,
      criteriaIds: [id],
      items: [{ id, text: item.text ?? "", missingWork }],
      writeScope: [...new Set(effectiveScope)],
      dependsOn: [],
    });
  }

  // 쓰기 범위가 겹치는 연장 노드끼리 하나의 노드로 병합(연결 요소 단위)
  const mergedGroups = [];
  for (const node of rawExtendNodes) {
    const overlappingIndices = [];
    for (let i = 0; i < mergedGroups.length; i++) {
      if (scopesOverlap(mergedGroups[i].writeScope, node.writeScope)) {
        overlappingIndices.push(i);
      }
    }
    if (!overlappingIndices.length) {
      mergedGroups.push(node);
      continue;
    }
    const base = mergedGroups[overlappingIndices[0]];
    const combinedItems = [...base.items, ...node.items];
    const combinedIds = [...new Set([...base.criteriaIds, ...node.criteriaIds])];
    const combinedScope = [...new Set([...base.writeScope, ...node.writeScope])];
    for (let k = overlappingIndices.length - 1; k >= 1; k--) {
      const extra = mergedGroups.splice(overlappingIndices[k], 1)[0];
      combinedItems.push(...extra.items);
      for (const cid of extra.criteriaIds) if (!combinedIds.includes(cid)) combinedIds.push(cid);
      for (const pat of extra.writeScope) if (!combinedScope.includes(pat)) combinedScope.push(pat);
    }
    base.items = combinedItems;
    base.criteriaIds = combinedIds;
    base.writeScope = combinedScope;
  }

  const priorNodeIds = nodeList.map((n) => n?.id).filter(Boolean);
  const finalNodes = mergedGroups.map((g) => ({
    id: g.id,
    role: g.role,
    category: g.category,
    round: g.round,
    criteriaIds: g.criteriaIds,
    writeScope: g.writeScope,
    dependsOn: [...priorNodeIds],
    prompt: buildExtensionPrompt(g.items, safeRound, goal),
  }));

  return { nodes: finalNodes, outOfScope };
}
