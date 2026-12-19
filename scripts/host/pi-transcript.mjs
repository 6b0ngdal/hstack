// Pi 코딩 에이전트 세션 JSONL 트랜스크립트 디코더
import { closeSync, constants as fsConst, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { safeParseJson } from "../core/io.mjs";
import { MAX_TRANSCRIPT_BYTES, normalizePiToolArgs, normalizeToolName } from "./host.mjs";

const HEADER_PROBE_BYTES = 8192;

function extractTextBlocks(content, blockType = "text", key = "text") {
  if (typeof content === "string") return blockType === "text" ? content : "";
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const b of content) {
    if (b && typeof b === "object" && b.type === blockType && typeof b[key] === "string") parts.push(b[key]);
  }
  return parts.join("\n");
}

function normalizePiUsage(u) {
  if (!u || typeof u !== "object") return null;
  const input = Number(u.input_tokens ?? u.input ?? 0) || 0;
  const cacheRead = Number(u.cache_read_tokens ?? u.cache_read_input_tokens ?? u.cacheRead ?? 0) || 0;
  const cacheCreation = Number(u.cache_creation_tokens ?? u.cache_creation_input_tokens ?? u.cacheWrite ?? 0) || 0;
  return { input_tokens: input, cache_read_tokens: cacheRead, cache_creation_tokens: cacheCreation };
}

export function isPiSessionHeader(firstLine) {
  if (typeof firstLine !== "string" || !firstLine.trim()) return false;
  const row = safeParseJson(firstLine.trim(), null);
  return Boolean(row && typeof row === "object" && row.type === "session" && typeof row.version === "number" && Number.isFinite(row.version));
}

export function selectActiveBranch(entries, leafId = null) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const byId = new Map();
  let lastNonSessionNode = null;
  let lastAnyIdNode = null;
  let hasTreeMetadata = false;

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const isSession = entry.type === "session";
    if (!isSession && (typeof entry.id === "string" || "parentId" in entry)) hasTreeMetadata = true;
    if (typeof entry.id === "string" && entry.id.length > 0) {
      byId.set(entry.id, entry);
      lastAnyIdNode = entry;
      if (!isSession) lastNonSessionNode = entry;
    }
  }

  const leaf = (typeof leafId === "string" && leafId && byId.has(leafId)) ? byId.get(leafId) : (lastNonSessionNode ?? lastAnyIdNode);
  if (!hasTreeMetadata || !leaf) return entries.slice();

  const chain = [];
  const visited = new Set();
  let cur = leaf;
  while (cur) {
    const id = typeof cur.id === "string" ? cur.id : "";
    if (id) {
      if (visited.has(id)) break;
      visited.add(id);
    }
    chain.push(cur);
    const pid = typeof cur.parentId === "string" && cur.parentId.length > 0 ? cur.parentId : "";
    if (!pid || !byId.has(pid)) break;
    cur = byId.get(pid);
  }

  chain.reverse();
  const header = entries[0];
  if (header && header.type === "session" && chain[0] !== header) chain.unshift(header);
  return chain;
}

function readFirstNonEmptyLine(fd, fileSize) {
  let offset = 0;
  let acc = "";
  const buf = Buffer.allocUnsafe(HEADER_PROBE_BYTES);
  while (offset < fileSize) {
    const toRead = Math.min(HEADER_PROBE_BYTES, fileSize - offset);
    const n = readSync(fd, buf, 0, toRead, offset);
    if (n <= 0) break;
    acc += buf.subarray(0, n).toString("utf8");
    offset += n;
    const lines = acc.split(/\r?\n/);
    const completeCount = offset < fileSize ? lines.length - 1 : lines.length;
    for (let i = 0; i < completeCount; i++) {
      if (lines[i].trim()) return lines[i];
    }
    if (offset >= 65_536) return "";
  }
  return acc.trim();
}

export function parsePiSessionTranscript(filePath, opts = {}) {
  if (!filePath || typeof filePath !== "string") return null;
  const maxBytes = Number.isFinite(Number(opts?.maxBytes)) && Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_TRANSCRIPT_BYTES;
  let fd = -1;
  let raw = "";
  try {
    fd = openSync(filePath, fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return null;
    const firstLine = readFirstNonEmptyLine(fd, st.size);
    if (!isPiSessionHeader(firstLine)) return null;
    if (st.size > maxBytes) {
      const len = Math.min(st.size, maxBytes);
      const buf = Buffer.allocUnsafe(len);
      const n = readSync(fd, buf, 0, len, st.size - len);
      raw = buf.subarray(0, n).toString("utf8");
      const nl = raw.indexOf("\n");
      raw = `${firstLine}\n${nl >= 0 ? raw.slice(nl + 1) : ""}`;
    } else {
      raw = readFileSync(fd, "utf8");
    }
  } catch {
    return null;
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch {}
  }

  const parsedEntries = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = safeParseJson(line, null);
    if (row && typeof row === "object") parsedEntries.push(row);
  }
  if (parsedEntries.length === 0) return [];

  const active = selectActiveBranch(parsedEntries);
  const events = [];
  let stepIndex = 0;

  for (const row of active) {
    const type = row?.type;
    if (type === "message") {
      const msg = row.message;
      if (!msg || typeof msg !== "object") continue;
      if (msg.role === "user") {
        events.push({ type: "USER_INPUT", stepIndex: stepIndex++, content: extractTextBlocks(msg.content) });
      } else if (msg.role === "assistant") {
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        const toolCalls = [];
        for (const b of blocks) {
          if (!b || typeof b !== "object" || b.type !== "toolCall") continue;
          const rawName = typeof b.name === "string" ? b.name : "";
          const rawArgs = b.arguments ?? b.input ?? {};
          toolCalls.push({
            id: typeof b.id === "string" ? b.id : "",
            name: normalizeToolName(rawName),
            args: normalizePiToolArgs(rawName, rawArgs),
          });
        }
        events.push({
          type: "PLANNER_RESPONSE",
          stepIndex: stepIndex++,
          content: extractTextBlocks(msg.content, "text", "text"),
          thinking: extractTextBlocks(msg.content, "thinking", "thinking"),
          toolCalls,
          usage: normalizePiUsage(msg.usage),
        });
      } else if (msg.role === "toolResult") {
        events.push({
          type: "TOOL_RESULT",
          stepIndex: stepIndex++,
          toolUseId: typeof msg.toolCallId === "string" ? msg.toolCallId : (typeof msg.toolUseId === "string" ? msg.toolUseId : ""),
          toolName: normalizeToolName(typeof msg.toolName === "string" ? msg.toolName : ""),
          status: msg.isError ? "ERROR" : "DONE",
          content: extractTextBlocks(msg.content),
        });
      }
    } else if (type === "compaction") {
      const postTokens = Math.max(0, Number(row.tokensAfter ?? row.postTokens ?? 0) || 0);
      if (postTokens > 0) {
        events.push({
          type: "COMPACT_BOUNDARY",
          stepIndex: stepIndex++,
          summary: typeof row.summary === "string" ? row.summary : "",
          postTokens,
        });
      }
    } else if (type === "custom_message" && row.customType === "hstack-squad-done") {
      events.push({
        type: "BG_TASK_RESULT",
        stepIndex: stepIndex++,
        content: extractTextBlocks(row.content),
      });
    }
  }

  return events;
}
