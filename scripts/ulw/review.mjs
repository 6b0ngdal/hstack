// ulw-dag 심사 계층: 실제 변경분 기반 심사 입력 구성, 심사원 JSON 출력 해석, 인용 근거 검증, 수리 노드 편성
import { existsSync, lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  ensureDir,
  hasUnsafePathSymlink,
  openNoFollowRead,
  safeParseJson,
  sha256,
  writeFileAtomic,
} from "../core/io.mjs";
import { isSensitivePath } from "../governance/decide-gate.mjs";
import { isTestFilePath } from "../loop2/scope.mjs";
import {
  DEFAULT_PROTECTED_TEST_GLOBS,
  intersectGlobPatterns,
  matchAnyGlob,
  runGitIsolated,
} from "./worktree.mjs";

export const REVIEW_LIMITS = Object.freeze({
  inlineBytesDefault: 120_000,
  inlineBytesWide: 600_000,
  perFileBytes: 40_000,
});

const OMITTED_FILE_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|bun\.lockb?|go\.sum)$|(?:^|\/)(?:dist|build|coverage|\.next|out)\/|\.(?:min\.(?:js|css)|map|png|jpe?g|gif|webp|ico|pdf|zip|tar|gz|woff2?|ttf|eot|exe|dll|so|dylib|bin|wasm)$/i;
const VALID_VERDICTS = new Set(["PASS", "ISSUES"]);
const VALID_SEVERITIES = new Set(["blocker", "major", "minor"]);

function normalizePath(p) {
  return String(p ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function isOmittedFile(relPath, isBinary = false) {
  if (isBinary) return true;
  const norm = normalizePath(relPath);
  return !norm || OMITTED_FILE_RE.test(norm);
}

function parseNumstat(raw) {
  const out = [];
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [addRaw, remRaw, ...rest] = parts;
    const rawPath = rest.join("\t").trim();
    // rename 표기({old => new} 또는 old => new) 정규화
    const cleanPath = rawPath.includes(" => ")
      ? rawPath.replace(/\{[^{}]*? => ([^{}]*?)\}/g, "$1").split(" => ").pop().trim()
      : rawPath;
    const binary = addRaw === "-" || remRaw === "-";
    out.push({
      path: normalizePath(cleanPath),
      added: binary ? 0 : (Number.parseInt(addRaw, 10) || 0),
      removed: binary ? 0 : (Number.parseInt(remRaw, 10) || 0),
      binary,
    });
  }
  return out;
}

function truncateUtf8ByBytes(text, maxBytes) {
  const str = String(text ?? "");
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const buf = Buffer.from(str, "utf8");
  let end = Math.min(buf.length, maxBytes);
  // UTF-8 멀티바이트 연속 바이트(10xxxxxx) 경계 보존
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function truncatePerFileDiff(diffText, maxBytes) {
  const raw = String(diffText ?? "");
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) {
    return { text: raw, truncated: false };
  }
  const lines = raw.split(/\r?\n/);
  const hunkHeaders = lines.filter((l) => l.startsWith("@@ "));
  const suffix = [
    "",
    "... [파일 diff가 단일 상한을 초과해 앞부분만 포함했습니다. 전체는 파일별 diff 경로를 확인하세요.]",
    ...(hunkHeaders.length ? [`[변경 구간 머리줄 목록]\n${hunkHeaders.slice(0, 20).join("\n")}`] : []),
    "",
  ].join("\n");
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const headBudget = Math.max(0, maxBytes - suffixBytes);
  if (headBudget === 0) {
    return { text: truncateUtf8ByBytes(raw, maxBytes), truncated: true };
  }
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const piece = kept.length ? `\n${line}` : line;
    const b = Buffer.byteLength(piece, "utf8");
    if (used + b > headBudget) break;
    kept.push(line);
    used += b;
  }
  const combined = `${kept.join("\n")}${suffix}`;
  return {
    text: Buffer.byteLength(combined, "utf8") <= maxBytes ? combined : truncateUtf8ByBytes(combined, maxBytes),
    truncated: true,
  };
}

function safeDiffFileName(relPath) {
  return `${normalizePath(relPath).replace(/\//g, "__").replace(/[^A-Za-z0-9._-]/g, "_")}.diff`;
}

export async function buildReviewInput({
  repoRoot,
  runDir,
  baseSha,
  prevTip = "",
  acceptedTip,
  round = 1,
  reviewWorktree = "",
  inlineBytes = REVIEW_LIMITS.inlineBytesDefault,
  perFileBytes = REVIEW_LIMITS.perFileBytes,
  env = process.env,
} = {}) {
  const absRepo = resolve(repoRoot);
  const absRunDir = resolve(runDir);
  const safeRound = Number.isInteger(Number(round)) && Number(round) >= 1 ? Number(round) : 1;
  const roundDir = ensureDir(join(absRunDir, "review", `r${safeRound}`), 0o700);
  const filesDir = ensureDir(join(roundDir, "files"), 0o700);
  const fullDiffPath = join(roundDir, "full.diff");
  const incrementalDiffPath = join(roundDir, "incremental.diff");

  const useIncremental = safeRound >= 2 && Boolean(String(prevTip ?? "").trim());
  const fullRange = `${baseSha}..${acceptedTip}`;
  const activeRange = useIncremental ? `${prevTip}..${acceptedTip}` : fullRange;

  const [fullDiffRes, incDiffRes, statRes, numstatRes] = await Promise.all([
    runGitIsolated(absRepo, ["diff", "--no-color", fullRange], { env }),
    useIncremental
      ? runGitIsolated(absRepo, ["diff", "--no-color", activeRange], { env })
      : Promise.resolve(null),
    runGitIsolated(absRepo, ["diff", "--stat", activeRange], { env }),
    runGitIsolated(absRepo, ["diff", "--numstat", activeRange], { env }),
  ]);

  const fullDiffText = fullDiffRes.ok ? fullDiffRes.stdout : "";
  const incrementalDiffText = useIncremental ? (incDiffRes?.ok ? incDiffRes.stdout : "") : fullDiffText;
  const stat = statRes.ok ? statRes.stdout.trim() : "";

  writeFileAtomic(fullDiffPath, fullDiffText, 0o600);
  writeFileAtomic(incrementalDiffPath, incrementalDiffText, 0o600);

  const parsedEntries = parseNumstat(numstatRes.ok ? numstatRes.stdout : "");
  const omitted = [];
  const candidates = [];

  for (const entry of parsedEntries) {
    if (isOmittedFile(entry.path, entry.binary)) {
      omitted.push(entry.path);
      continue;
    }
    const sensitive = isSensitivePath(entry.path);
    const churn = entry.added + entry.removed;
    candidates.push({ ...entry, sensitive, churn });
  }

  // 우선순위: 민감 경로 먼저, 그다음 변경 줄 수 큰 순, 동률이면 경로 사전순
  candidates.sort((a, b) => {
    if (a.sensitive !== b.sensitive) return a.sensitive ? -1 : 1;
    if (b.churn !== a.churn) return b.churn - a.churn;
    return a.path.localeCompare(b.path);
  });

  const maxInline = Math.max(0, Number(inlineBytes) || REVIEW_LIMITS.inlineBytesDefault);
  const maxPerFile = Math.max(256, Math.min(maxInline || REVIEW_LIMITS.perFileBytes, Number(perFileBytes) || REVIEW_LIMITS.perFileBytes));

  const files = [];
  const inlineParts = [];
  let usedBytes = 0;

  for (const item of candidates) {
    const fDiffRes = await runGitIsolated(absRepo, ["diff", "--no-color", activeRange, "--", item.path], { env });
    const fDiff = fDiffRes.ok ? fDiffRes.stdout : "";
    const bytes = Buffer.byteLength(fDiff, "utf8");
    const diffPath = join(filesDir, safeDiffFileName(item.path));
    writeFileAtomic(diffPath, fDiff, 0o600);

    const separator = inlineParts.length ? "\n" : "";
    const sepBytes = Buffer.byteLength(separator, "utf8");
    const remaining = maxInline - usedBytes - sepBytes;

    let inline = false;
    let truncated = false;
    if (fDiff && remaining > 0) {
      if (bytes <= maxPerFile && bytes <= remaining) {
        inlineParts.push(`${separator}${fDiff}`);
        usedBytes += sepBytes + bytes;
        inline = true;
      } else if (bytes > maxPerFile && remaining >= 256) {
        const cap = Math.min(maxPerFile, remaining);
        const cut = truncatePerFileDiff(fDiff, cap);
        const cutBytes = Buffer.byteLength(cut.text, "utf8");
        if (cutBytes > 0 && cutBytes <= remaining) {
          inlineParts.push(`${separator}${cut.text}`);
          usedBytes += sepBytes + cutBytes;
          inline = true;
          truncated = cut.truncated;
        }
      } else if (remaining >= 256 && inlineParts.length === 0) {
        const cut = truncatePerFileDiff(fDiff, remaining);
        const cutBytes = Buffer.byteLength(cut.text, "utf8");
        if (cutBytes > 0 && cutBytes <= remaining) {
          inlineParts.push(`${separator}${cut.text}`);
          usedBytes += sepBytes + cutBytes;
          inline = true;
          truncated = true;
        }
      }
    }

    files.push({
      path: item.path,
      added: item.added,
      removed: item.removed,
      bytes,
      inline,
      diffPath,
      truncated,
    });
  }

  let inlineText = inlineParts.join("");
  if (Buffer.byteLength(inlineText, "utf8") > maxInline) {
    inlineText = truncateUtf8ByBytes(inlineText, maxInline);
  }

  return {
    round: safeRound,
    baseSha,
    tip: acceptedTip,
    worktree: reviewWorktree,
    fullDiffPath,
    incrementalDiffPath,
    stat,
    files,
    inlineText,
    omitted,
  };
}

function extractLastJsonCandidate(text) {
  const src = String(text ?? "");
  let best = null;
  let bestEnd = -1;
  const fenceMatches = [...src.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (const m of fenceMatches) {
    const body = m[1].trim();
    if (body.startsWith("{") && body.endsWith("}")) {
      const end = (m.index ?? 0) + m[0].length;
      if (end > bestEnd && safeParseJson(body, null)) { best = body; bestEnd = end; }
    }
  }
  const trimmed = src.trim();
  const lastClose = trimmed.lastIndexOf("}");
  if (lastClose !== -1 && lastClose + 1 > bestEnd) {
    let depth = 0, inString = false;
    for (let i = lastClose; i >= 0; i--) {
      const ch = trimmed[i];
      if (ch === '"') {
        let bs = 0;
        while (i - 1 - bs >= 0 && trimmed[i - 1 - bs] === "\\") bs++;
        if (bs % 2 === 0) inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === "}") depth++;
      else if (ch === "{") {
        depth--;
        if (depth === 0) {
          const cand = trimmed.slice(i, lastClose + 1);
          if (safeParseJson(cand, null)) { best = cand; bestEnd = lastClose + 1; }
          break;
        }
      }
    }
  }
  return best;
}

export function parseReviewerOutput(text) {
  const candidate = extractLastJsonCandidate(text);
  if (!candidate) {
    return {
      verdict: "INCONCLUSIVE",
      findings: [],
      resolved: [],
      unresolved: [],
      parseError: "심사원 출력에서 JSON 블록을 찾지 못했습니다.",
    };
  }
  const parsed = safeParseJson(candidate, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      verdict: "INCONCLUSIVE",
      findings: [],
      resolved: [],
      unresolved: [],
      parseError: "심사원 출력 JSON 구문 해석에 실패했습니다.",
    };
  }
  const verdict = String(parsed.verdict ?? "").trim().toUpperCase();
  if (!VALID_VERDICTS.has(verdict)) {
    return {
      verdict: "INCONCLUSIVE",
      findings: [],
      resolved: [],
      unresolved: [],
      parseError: `유효하지 않은 심사 판정 값입니다: ${parsed.verdict ?? ""}`,
    };
  }
  const findings = Array.isArray(parsed.findings)
    ? parsed.findings.filter((f) => f && typeof f === "object").map((f, idx) => {
      const sev = String(f.severity ?? "major").trim().toLowerCase();
      return {
        id: String(f.id ?? `F${idx + 1}`).trim() || `F${idx + 1}`,
        severity: VALID_SEVERITIES.has(sev) ? sev : "major",
        path: normalizePath(f.path),
        startLine: Number(f.startLine),
        endLine: Number(f.endLine ?? f.startLine),
        quote: typeof f.quote === "string" ? f.quote : "",
        summary: String(f.summary ?? "").trim(),
        suggestedFix: String(f.suggestedFix ?? "").trim(),
      };
    })
    : [];
  const resolved = Array.isArray(parsed.resolved) ? parsed.resolved.map((x) => String(x)).filter(Boolean) : [];
  const unresolved = Array.isArray(parsed.unresolved) ? parsed.unresolved.map((x) => String(x)).filter(Boolean) : [];
  return { verdict, findings, resolved, unresolved };
}

function isSafePathInsideWorktree(absRoot, relPath) {
  if (!relPath || isAbsolute(relPath) || relPath.startsWith("..") || /(?:^|\/)\.\.(?:\/|$)/.test(relPath)) {
    return null;
  }
  const abs = resolve(absRoot, relPath);
  const rel = relative(absRoot, abs).replace(/\\/g, "/");
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return null;
  if (!existsSync(abs)) return null;
  // 작업방 내부의 모든 경로 조각에 심볼릭 링크가 없는지 검사
  let cur = abs;
  while (cur !== absRoot && cur.startsWith(`${absRoot}/`)) {
    try {
      if (lstatSync(cur).isSymbolicLink()) return null;
    } catch {
      return null;
    }
    cur = resolve(cur, "..");
  }
  try {
    if (!lstatSync(abs).isFile()) return null;
  } catch {
    return null;
  }
  return abs;
}

export function verifyFindings(reviewWorktree, findings = [], changedRanges = null) {
  const absRoot = resolve(reviewWorktree || ".");
  const rootUnsafe = hasUnsafePathSymlink(absRoot);
  const lineCache = new Map();

  return (Array.isArray(findings) ? findings : []).map((raw) => {
    const f = { ...(raw ?? {}) };
    if (rootUnsafe) return { ...f, evidenceVerified: false };
    const relPath = normalizePath(f.path);
    const abs = isSafePathInsideWorktree(absRoot, relPath);
    if (!abs) return { ...f, evidenceVerified: false };

    let lines = lineCache.get(abs);
    if (!lines) {
      const content = openNoFollowRead(abs, 4 * 1024 * 1024);
      if (content === null) return { ...f, evidenceVerified: false };
      lines = content.length === 0 ? [] : content.replace(/\r?\n$/, "").split(/\r?\n/);
      lineCache.set(abs, lines);
    }

    const startLine = Number(f.startLine);
    const endLine = Number(f.endLine ?? f.startLine);
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine || endLine > lines.length) {
      return { ...f, evidenceVerified: false };
    }

    const quote = typeof f.quote === "string" ? f.quote.trim() : "";
    if (!quote) return { ...f, evidenceVerified: false };

    const winStart = Math.max(1, startLine - 3);
    const winEnd = Math.min(lines.length, endLine + 3);
    const windowLines = lines.slice(winStart - 1, winEnd);
    const windowRaw = windowLines.join("\n");
    const windowTrimmed = windowLines.map((l) => l.trim()).join("\n");
    const quoteTrimmedLines = quote.split(/\r?\n/).map((l) => l.trim()).join("\n");

    const quoteFound = windowRaw.includes(quote) || windowTrimmed.includes(quoteTrimmedLines);
    if (!quoteFound) return { ...f, evidenceVerified: false };

    // 선택적으로 변경 범위 맵이 주어진 경우 참고 메타데이터만 기록(인용 실재 조건 3가지를 통과했으면 참)
    if (changedRanges && typeof changedRanges === "object") {
      const ranges = changedRanges instanceof Map ? changedRanges.get(relPath) : changedRanges[relPath];
      if (Array.isArray(ranges) && ranges.length > 0) {
        const inChangedRange = ranges.some(([s, e]) => startLine <= e && endLine >= s);
        return { ...f, evidenceVerified: true, inChangedRange };
      }
    }
    return { ...f, evidenceVerified: true };
  });
}

export function decideReviewOutcome(perReviewer = []) {
  const list = Array.isArray(perReviewer) ? perReviewer : [];
  if (!list.length) {
    return { verdict: "INCONCLUSIVE", verifiedFindings: [], unverifiedFindings: [] };
  }
  for (const r of list) {
    const v = String(r?.verdict ?? "").trim().toUpperCase();
    if (!r || r.parseError || v === "INCONCLUSIVE" || v === "ERROR" || !VALID_VERDICTS.has(v)) {
      return { verdict: "INCONCLUSIVE", verifiedFindings: [], unverifiedFindings: [] };
    }
  }
  if (list.every((r) => String(r.verdict).toUpperCase() === "PASS")) {
    return { verdict: "PASS", verifiedFindings: [], unverifiedFindings: [] };
  }
  const allFindings = list.flatMap((r) => (Array.isArray(r.findings) ? r.findings : []));
  const verifiedFindings = allFindings.filter((f) => f?.evidenceVerified === true);
  const unverifiedFindings = allFindings.filter((f) => f?.evidenceVerified !== true);
  const hasActionable = verifiedFindings.some((f) => {
    const sev = String(f?.severity ?? "major").toLowerCase();
    return sev === "blocker" || sev === "major";
  });
  return {
    verdict: hasActionable ? "ISSUES" : "PASS_WITH_NOTES",
    verifiedFindings,
    unverifiedFindings,
  };
}

export function findingFingerprint(f) {
  const path = normalizePath(f?.path);
  const start = Number.isInteger(Number(f?.startLine)) ? Number(f.startLine) : 0;
  const end = Number.isInteger(Number(f?.endLine)) ? Number(f.endLine) : start;
  const summary = String(f?.summary ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  return sha256(`${path}|${start}-${end}|${summary}`).slice(0, 16);
}

function buildRepairPrompt(findings, round, origNode) {
  const header = origNode
    ? `[심사 수리 라운드 ${round} - 원래 작업 ${origNode.id}] 아래 근거가 확인된 심사 지적을 최소 범위로 수정하고 관련 검증을 통과시켜라.`
    : `[심사 수리 라운드 ${round} - 미소속 파일] 아래 근거가 확인된 심사 지적을 지정 파일 범위 안에서만 수정하라.`;
  const items = findings.map((f, i) => {
    const fix = f.suggestedFix ? ` | 제안: ${f.suggestedFix}` : "";
    return `${i + 1}. [${f.id || `F${i + 1}`}][${f.severity || "major"}] ${f.path}:${f.startLine}-${f.endLine} | ${f.summary}${fix}`;
  });
  return [header, ...items].join("\n");
}

function isProtectedPath(relPath, protectedTests) {
  const norm = normalizePath(relPath);
  if (!norm) return true;
  if (norm === ".hstack" || norm.startsWith(".hstack/")) return true;
  return matchAnyGlob(protectedTests, norm);
}

function narrowWriteScopeForNode(origNode, findingPaths, protectedTests) {
  const origScope = Array.isArray(origNode?.writeScope) ? origNode.writeScope.filter(Boolean) : [];
  const kept = new Set();
  for (const fp of findingPaths) {
    if (isProtectedPath(fp, protectedTests)) continue;
    if (!origScope.length || matchAnyGlob(origScope, fp)) kept.add(fp);
  }
  // 원래 노드 writeScope 안의 테스트 파일 패턴은 수리 검증을 위해 함께 포함(단, 보호 파일 패턴은 제외)
  for (const pat of origScope) {
    if (isTestFilePath(pat) && !protectedTests.some((prot) => intersectGlobPatterns(pat, prot) !== null)) {
      kept.add(pat);
    }
  }
  return [...kept];
}

function scopesOverlap(scopeA = [], scopeB = []) {
  for (const a of scopeA) {
    for (const b of scopeB) {
      if (intersectGlobPatterns(a, b) !== null) return true;
    }
  }
  return false;
}

export function planReviewRepairs({
  verifiedFindings = [],
  nodes = [],
  round = 1,
  protectedTests = DEFAULT_PROTECTED_TEST_GLOBS,
} = {}) {
  const safeRound = Number.isInteger(Number(round)) && Number(round) >= 1 ? Number(round) : 1;
  const nodeList = Array.isArray(nodes) ? nodes : [];
  const findings = (Array.isArray(verifiedFindings) ? verifiedFindings : [])
    .filter((f) => f && f.path && !isProtectedPath(f.path, protectedTests));

  if (!findings.length) return [];

  const grouped = new Map();
  const orphanFindings = [];

  for (const f of findings) {
    const fPath = normalizePath(f.path);
    const owner = nodeList.find((n) => Array.isArray(n?.changedFiles) && n.changedFiles.map(normalizePath).includes(fPath));
    if (owner) {
      if (!grouped.has(owner.id)) grouped.set(owner.id, { origNode: owner, findings: [] });
      grouped.get(owner.id).findings.push({ ...f, path: fPath });
    } else {
      orphanFindings.push({ ...f, path: fPath });
    }
  }

  const escalationStep = safeRound >= 2 ? 1 : 0;
  const repairNodes = [];

  for (const [origId, { origNode, findings: groupFindings }] of grouped.entries()) {
    const findingPaths = [...new Set(groupFindings.map((f) => f.path))];
    const writeScope = narrowWriteScopeForNode(origNode, findingPaths, protectedTests);
    if (!writeScope.length) continue;
    repairNodes.push({
      id: `repair-r${safeRound}-${origId}`,
      role: "repair",
      category: origNode.category || "unspecified-high",
      originNodeId: origId,
      round: safeRound,
      escalationStep,
      ...(origNode.assignment ? { baseAssignment: origNode.assignment } : {}),
      ...(origNode.confidentialMode ? { confidentialMode: true } : {}),
      writeScope,
      dependsOn: [origId],
      findingIds: groupFindings.map((f) => f.id).filter(Boolean),
      findings: groupFindings,
      prompt: buildRepairPrompt(groupFindings, safeRound, origNode),
    });
  }

  if (orphanFindings.length) {
    const orphanScope = [...new Set(orphanFindings.map((f) => f.path))].filter((p) => !isProtectedPath(p, protectedTests));
    if (orphanScope.length) {
      const priorDeps = nodeList.filter((n) => n?.id && scopesOverlap(n.writeScope ?? [], orphanScope)).map((n) => n.id);
      repairNodes.push({
        id: `repair-r${safeRound}-orphan`,
        role: "repair",
        category: "unspecified-high",
        originNodeId: null,
        round: safeRound,
        escalationStep,
        writeScope: orphanScope,
        dependsOn: priorDeps,
        findingIds: orphanFindings.map((f) => f.id).filter(Boolean),
        findings: orphanFindings,
        prompt: buildRepairPrompt(orphanFindings, safeRound, null),
      });
    }
  }

  // 수리 노드끼리 쓰기 범위가 겹치면 순서 간선(dependsOn)을 추가해 validateExclusiveWriteScopes 통과를 보장
  for (let i = 0; i < repairNodes.length; i++) {
    for (let j = i + 1; j < repairNodes.length; j++) {
      if (scopesOverlap(repairNodes[i].writeScope, repairNodes[j].writeScope)) {
        if (!repairNodes[j].dependsOn.includes(repairNodes[i].id)) {
          repairNodes[j].dependsOn.push(repairNodes[i].id);
        }
      }
    }
  }

  return repairNodes;
}
