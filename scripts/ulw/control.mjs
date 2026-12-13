// ulw-dag 계층 2: 배경 실행 제어(생존 표지, 명령 받은편지함, 배타 완료 표지, 대기, 알림 구독)
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConst,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  ensureDir,
  openNoFollowRead,
  readJsonSafe,
  readProcessStartTicks,
  safeParseJson,
  sha256,
  withFileLock,
  writeJsonAtomic,
} from "../core/io.mjs";

export const MAX_CONTROL_BYTES = 16 * 1024;
export const DEFAULT_STALE_MS = 20_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 25_000;
export const DEFAULT_EVENTS_LIMIT = 100;
export const ALLOWED_CONTROL_TYPES = Object.freeze(["cancel", "steer"]);

const ALLOWED_CONTROL_TYPE_SET = new Set(ALLOWED_CONTROL_TYPES);
const MAX_EVENTS_FILE_BYTES = 8 * 1024 * 1024;
const POLL_INTERVAL_MS = 100;

export function runPaths(runDir) {
  const base = resolve(runDir);
  const controlDir = join(base, "control");
  return {
    state: join(base, "state.json"),
    events: join(base, "events.jsonl"),
    heartbeat: join(base, "heartbeat.json"),
    lock: join(base, "engine.lock"),
    done: join(base, "done.json"),
    inbox: join(controlDir, "inbox"),
    applied: join(controlDir, "applied"),
    review: join(base, "review"),
    sessions: join(base, "sessions"),
  };
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function writeHeartbeat(runDir, snapshot = {}) {
  const paths = runPaths(runDir);
  ensureDir(resolve(runDir), 0o700);
  const hasExplicitPid = snapshot && Object.hasOwn(snapshot, "pid") && snapshot.pid !== undefined;
  const pid = hasExplicitPid ? Number(snapshot.pid) : process.pid;
  const hasExplicitTicks = snapshot && Object.hasOwn(snapshot, "startTicks") && snapshot.startTicks !== undefined;
  const startTicks = hasExplicitTicks
    ? (snapshot.startTicks === null ? null : String(snapshot.startTicks))
    : readProcessStartTicks(pid);
  const record = {
    ...snapshot,
    schemaVersion: 1,
    pid,
    startTicks,
    ts: typeof snapshot?.ts === "string" && snapshot.ts ? snapshot.ts : new Date().toISOString(),
  };
  writeJsonAtomic(paths.heartbeat, record, 0o600);
}

export function readDone(runDir) {
  const paths = runPaths(runDir);
  const parsed = readJsonSafe(paths.done, null);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
}

export function writeDone(runDir, done) {
  const paths = runPaths(runDir);
  ensureDir(resolve(runDir), 0o700);
  const payload = `${JSON.stringify({ schemaVersion: 1, ...(done && typeof done === "object" ? done : {}) }, null, 2)}\n`;
  let fd = -1;
  try {
    fd = openSync(
      paths.done,
      fsConst.O_WRONLY | fsConst.O_CREAT | fsConst.O_EXCL | (fsConst.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(fd, payload, "utf8");
    return true;
  } catch (err) {
    if (err?.code === "EEXIST" || err?.code === "ELOOP") return false;
    throw err;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function readLiveness(runDir, opts = {}) {
  const staleMs = Number.isFinite(Number(opts?.staleMs)) ? Math.max(0, Number(opts.staleMs)) : DEFAULT_STALE_MS;
  const done = readDone(runDir);
  if (done) {
    return {
      state: "finished",
      done,
      phase: typeof done.status === "string" ? done.status : "finished",
    };
  }

  const paths = runPaths(runDir);
  const hb = readJsonSafe(paths.heartbeat, null);
  if (!hb || typeof hb !== "object") {
    return { state: "unknown" };
  }

  const pid = Number(hb.pid);
  const phase = typeof hb.phase === "string" ? hb.phase : undefined;
  const parsedTs = typeof hb.ts === "string" ? Date.parse(hb.ts) : Number.NaN;
  const ageMs = Number.isFinite(parsedTs) ? Math.max(0, Date.now() - parsedTs) : Number.POSITIVE_INFINITY;

  if (!isPidAlive(pid)) {
    return { state: "dead", pid, phase, ageMs };
  }

  if (process.platform === "linux" && hb.startTicks !== null && hb.startTicks !== undefined && hb.startTicks !== "") {
    const curTicks = readProcessStartTicks(pid);
    if (curTicks !== null && curTicks !== String(hb.startTicks)) {
      return { state: "dead", pid, phase, ageMs };
    }
  }

  if (ageMs > staleMs) {
    return { state: "dead", pid, phase, ageMs };
  }

  return { state: "alive", pid, phase, ageMs };
}

function compactIsoStamp(now = new Date()) {
  const y = String(now.getUTCFullYear()).padStart(4, "0");
  const mo = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  const h = String(now.getUTCHours()).padStart(2, "0");
  const mi = String(now.getUTCMinutes()).padStart(2, "0");
  const s = String(now.getUTCSeconds()).padStart(2, "0");
  const ms = String(now.getUTCMilliseconds()).padStart(3, "0");
  return `${y}${mo}${d}T${h}${mi}${s}${ms}Z`;
}

let lastEnqueueMs = 0;
let enqueueSeqInMs = 0;

function nextOrderedStamp() {
  const nowMs = Date.now();
  if (nowMs <= lastEnqueueMs) {
    enqueueSeqInMs += 1;
  } else {
    lastEnqueueMs = nowMs;
    enqueueSeqInMs = 0;
  }
  const now = new Date(lastEnqueueMs);
  const stamp = compactIsoStamp(now);
  const seq = String(enqueueSeqInMs).padStart(6, "0");
  return { createdAt: now.toISOString(), prefix: `${stamp}-${seq}` };
}

export function enqueueControl(runDir, { type, payload = {}, by = null } = {}) {
  const paths = runPaths(runDir);
  ensureDir(paths.inbox, 0o700);
  const { createdAt, prefix } = nextOrderedStamp();

  for (let attempt = 0; attempt < 16; attempt++) {
    const rand = randomBytes(6).toString("hex");
    const commandId = `c-${prefix}-${rand}`;
    const filePath = join(paths.inbox, `${prefix}-${rand}.json`);
    const record = {
      schemaVersion: 1,
      id: commandId,
      type,
      createdAt,
      by: by && typeof by === "object" ? by : null,
      payload: payload && typeof payload === "object" ? payload : {},
    };
    const serialized = `${JSON.stringify(record, null, 2)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAX_CONTROL_BYTES) {
      throw Object.assign(new Error(`명령 크기가 상한(${MAX_CONTROL_BYTES}B)을 넘었습니다.`), { code: "ERR_CONTROL_OVERSIZE" });
    }

    let fd = -1;
    try {
      fd = openSync(
        filePath,
        fsConst.O_WRONLY | fsConst.O_CREAT | fsConst.O_EXCL | (fsConst.O_NOFOLLOW ?? 0),
        0o600,
      );
      writeFileSync(fd, serialized, "utf8");
      return { commandId, path: filePath };
    } catch (err) {
      if (err?.code === "EEXIST") continue;
      throw err;
    } finally {
      if (fd >= 0) {
        try { closeSync(fd); } catch {}
      }
    }
  }
  throw Object.assign(new Error("명령 파일 생성에 실패했습니다."), { code: "ERR_CONTROL_CONFLICT" });
}

function moveToApplied(srcPath, appliedDir, fileName) {
  ensureDir(appliedDir, 0o700);
  const dstBase = join(appliedDir, fileName);
  try {
    renameSync(srcPath, dstBase);
    return dstBase;
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    const alt = join(appliedDir, `${Date.now()}-${randomBytes(4).toString("hex")}-${fileName}`);
    try {
      renameSync(srcPath, alt);
      return alt;
    } catch {
      try { unlinkSync(srcPath); } catch {}
      return null;
    }
  }
}

function readControlFileStrict(filePath) {
  let fd = -1;
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { ok: false, rejectReason: "invalid_file", raw: null, parsed: null };
    }
    if (lst.size > MAX_CONTROL_BYTES) {
      return { ok: false, rejectReason: "oversize", raw: null, parsed: null };
    }
    fd = openSync(filePath, fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0) | (fsConst.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, rejectReason: "invalid_file", raw: null, parsed: null };
    }
    if (st.size > MAX_CONTROL_BYTES) {
      return { ok: false, rejectReason: "oversize", raw: null, parsed: null };
    }
    const raw = readFileSync(fd, "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_CONTROL_BYTES) {
      return { ok: false, rejectReason: "oversize", raw: null, parsed: null };
    }
    const parsed = safeParseJson(raw, null);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, rejectReason: "invalid_json", raw, parsed: null };
    }
    if (typeof parsed.type !== "string" || !ALLOWED_CONTROL_TYPE_SET.has(parsed.type)) {
      return { ok: false, rejectReason: "unknown_type", raw, parsed };
    }
    return { ok: true, rejectReason: null, raw, parsed };
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: false, missing: true, rejectReason: "missing", raw: null, parsed: null };
    if (err?.code === "ELOOP") return { ok: false, rejectReason: "invalid_file", raw: null, parsed: null };
    return { ok: false, rejectReason: "read_error", raw: null, parsed: null };
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function drainControlWithRejected(runDir) {
  const paths = runPaths(runDir);
  if (!existsSync(paths.inbox)) {
    return { commands: [], rejected: [] };
  }
  let entries;
  try {
    entries = readdirSync(paths.inbox)
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return { commands: [], rejected: [] };
  }

  const commands = [];
  const rejected = [];

  for (const name of entries) {
    const srcPath = join(paths.inbox, name);
    const res = readControlFileStrict(srcPath);
    if (res.missing) continue;
    const appliedPath = moveToApplied(srcPath, paths.applied, name);
    if (appliedPath === null) continue;

    if (!res.ok) {
      rejected.push({
        id: typeof res.parsed?.id === "string" ? res.parsed.id : name.replace(/\.json$/, ""),
        type: typeof res.parsed?.type === "string" ? res.parsed.type : null,
        file: name,
        appliedPath,
        rejected: true,
        rejectReason: res.rejectReason,
      });
      continue;
    }

    const cmd = res.parsed;
    commands.push({
      schemaVersion: cmd.schemaVersion ?? 1,
      id: typeof cmd.id === "string" && cmd.id ? cmd.id : name.replace(/\.json$/, ""),
      type: cmd.type,
      createdAt: typeof cmd.createdAt === "string" ? cmd.createdAt : null,
      by: cmd.by && typeof cmd.by === "object" ? cmd.by : null,
      payload: cmd.payload && typeof cmd.payload === "object" ? cmd.payload : {},
      file: name,
      appliedPath,
    });
  }

  return { commands, rejected };
}

export function drainControl(runDir, opts = {}) {
  const { commands, rejected } = drainControlWithRejected(runDir);
  if (typeof opts?.onReject === "function") {
    for (const item of rejected) {
      opts.onReject(item);
    }
  }
  return commands;
}

export function readEventsSince(runDir, sinceSeq = 0, limit = DEFAULT_EVENTS_LIMIT) {
  const since = Number.isFinite(Number(sinceSeq)) ? Number(sinceSeq) : 0;
  const maxItems = Number.isFinite(Number(limit)) ? Math.max(1, Math.floor(Number(limit))) : DEFAULT_EVENTS_LIMIT;
  const paths = runPaths(runDir);
  const raw = openNoFollowRead(paths.events, MAX_EVENTS_FILE_BYTES);
  if (!raw) {
    return { events: [], nextSeq: since };
  }

  const events = [];
  let nextSeq = since;
  let lineIndex = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = safeParseJson(trimmed, null);
    if (!parsed || typeof parsed !== "object") continue;
    lineIndex++;
    const seq = Number.isFinite(Number(parsed.seq)) ? Number(parsed.seq) : lineIndex;
    if (seq <= since) continue;
    events.push({ ...parsed, seq });
    if (seq > nextSeq) nextSeq = seq;
    if (events.length >= maxItems) break;
  }

  return { events, nextSeq };
}

function buildProgressSnapshot(runDir, doneObj) {
  const paths = runPaths(runDir);
  const hb = readJsonSafe(paths.heartbeat, null);
  const running = Array.isArray(hb?.running) ? hb.running.filter((x) => typeof x === "string") : [];
  if (doneObj && doneObj.nodes && typeof doneObj.nodes === "object") {
    return {
      merged: Number(doneObj.nodes.merged) || 0,
      total: Number(doneObj.nodes.total) || 0,
      running: [],
    };
  }
  if (hb && typeof hb === "object" && (Number.isFinite(Number(hb.merged)) || Number.isFinite(Number(hb.total)))) {
    return {
      merged: Number(hb.merged) || 0,
      total: Number(hb.total) || 0,
      running,
    };
  }
  const st = readJsonSafe(paths.state, null);
  if (st && st.nodes && typeof st.nodes === "object") {
    const vals = Object.values(st.nodes);
    const merged = vals.filter((n) => n?.status === "merged").length;
    const runningFromState = vals.filter((n) => n?.status === "running").map((n) => n.id).filter(Boolean);
    return {
      merged,
      total: vals.length,
      running: running.length ? running : runningFromState,
    };
  }
  return { merged: 0, total: 0, running };
}

function buildWaitResult(runDir, sinceSeq, liveness) {
  const { events, nextSeq } = readEventsSince(runDir, sinceSeq, DEFAULT_EVENTS_LIMIT);
  if (liveness.state === "finished" && liveness.done) {
    const done = liveness.done;
    return {
      done: true,
      liveness: "finished",
      status: typeof done.status === "string" ? done.status : "completed",
      verdict: typeof done.verdict === "string" ? done.verdict : undefined,
      phase: typeof done.status === "string" ? done.status : "done",
      progress: buildProgressSnapshot(runDir, done),
      events,
      nextSeq,
      summary: typeof done.summary === "string" ? done.summary : undefined,
    };
  }
  return {
    done: false,
    liveness: liveness.state,
    phase: liveness.phase,
    progress: buildProgressSnapshot(runDir, null),
    events,
    nextSeq,
  };
}

export async function waitForRun(runDir, opts = {}) {
  const untilDone = Boolean(opts?.untilDone);
  const hasExplicitTimeout = opts && Object.hasOwn(opts, "timeoutMs") && opts.timeoutMs !== undefined && opts.timeoutMs !== null;
  const timeoutMs = hasExplicitTimeout
    ? Math.max(0, Number(opts.timeoutMs) || 0)
    : (untilDone ? Number.POSITIVE_INFINITY : DEFAULT_WAIT_TIMEOUT_MS);
  const sinceSeq = Number.isFinite(Number(opts?.sinceSeq)) ? Number(opts.sinceSeq) : 0;
  const staleMs = Number.isFinite(Number(opts?.staleMs)) ? Number(opts.staleMs) : DEFAULT_STALE_MS;
  const signal = opts?.signal ?? null;

  const initial = readLiveness(runDir, { staleMs });
  if (initial.state === "finished" || signal?.aborted || timeoutMs === 0) {
    return buildWaitResult(runDir, sinceSeq, initial);
  }

  const deadline = Number.isFinite(timeoutMs) ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY;

  return new Promise((resolveWait) => {
    let settled = false;
    let pollTimer = null;
    let timeoutTimer = null;
    let keepAliveTimer = null;
    const keepAlive = opts?.keepAlive !== false;

    const finish = (liveness) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (keepAliveTimer) clearInterval(keepAliveTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolveWait(buildWaitResult(runDir, sinceSeq, liveness));
    };

    const check = () => {
      const live = readLiveness(runDir, { staleMs });
      if (live.state === "finished") {
        finish(live);
        return;
      }
      if (untilDone && live.state === "dead") {
        finish(live);
        return;
      }
      if (Date.now() >= deadline) {
        finish(live);
      }
    };

    const onAbort = () => {
      finish(readLiveness(runDir, { staleMs }));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    pollTimer = setInterval(check, POLL_INTERVAL_MS);
    pollTimer.unref?.();

    if (Number.isFinite(timeoutMs)) {
      timeoutTimer = setTimeout(() => {
        finish(readLiveness(runDir, { staleMs }));
      }, timeoutMs);
      if (!keepAlive) timeoutTimer.unref?.();
    } else if (keepAlive) {
      keepAliveTimer = setInterval(() => {}, 60_000);
    }
  });
}

function safeNotifyFileId(conversationId) {
  const raw = String(conversationId ?? "default").trim() || "default";
  const slug = raw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 48) || "conv";
  return `${slug}-${sha256(raw).slice(0, 12)}`;
}

function notifyFilePaths(dataDir, wsKey, conversationId) {
  const safeWs = String(wsKey ?? "default").replace(/[^A-Za-z0-9._-]/g, "_") || "default";
  const notifyDir = join(resolve(dataDir), "ulw", safeWs, "notify");
  const safeId = safeNotifyFileId(conversationId);
  return {
    notifyDir,
    runsRoot: join(resolve(dataDir), "ulw", safeWs, "runs"),
    filePath: join(notifyDir, `${safeId}.json`),
    lockPath: join(notifyDir, `.${safeId}.lock`),
  };
}

function readNotifyRecord(filePath) {
  const parsed = readJsonSafe(filePath, null);
  if (!parsed || typeof parsed !== "object") {
    return { schemaVersion: 1, runs: {} };
  }
  const runs = parsed.runs && typeof parsed.runs === "object" && !Array.isArray(parsed.runs) ? parsed.runs : {};
  return { schemaVersion: 1, runs };
}

export function subscribeNotice(dataDir, wsKey, conversationId, runId) {
  if (!runId || typeof runId !== "string") return;
  const { notifyDir, filePath, lockPath } = notifyFilePaths(dataDir, wsKey, conversationId);
  ensureDir(notifyDir, 0o700);
  withFileLock(lockPath, () => {
    const rec = readNotifyRecord(filePath);
    if (!rec.runs[runId]) {
      rec.runs[runId] = {
        subscribedAt: new Date().toISOString(),
        notifiedAt: null,
      };
      writeJsonAtomic(filePath, rec, 0o600);
    }
  });
}

export function listUnnotifiedFinishedRuns(dataDir, wsKey, conversationId, opts = {}) {
  const { runsRoot, filePath } = notifyFilePaths(dataDir, wsKey, conversationId);
  const rec = readNotifyRecord(filePath);
  const results = [];
  for (const [runId, meta] of Object.entries(rec.runs)) {
    if (!meta || meta.notifiedAt) continue;
    const runDir = join(runsRoot, runId);
    const liveness = readLiveness(runDir, opts);
    if (liveness.state === "finished") {
      results.push({ runId, done: liveness.done ?? readDone(runDir), liveness });
    } else if (liveness.state === "dead") {
      results.push({ runId, done: null, liveness });
    }
  }
  return results;
}

export function isRunNotified(dataDir, wsKey, conversationId, runId) {
  if (!runId || typeof runId !== "string" || !conversationId) return false;
  const { filePath } = notifyFilePaths(dataDir, wsKey, conversationId);
  if (!existsSync(filePath)) return false;
  const rec = readNotifyRecord(filePath);
  return Boolean(rec.runs?.[runId]?.notifiedAt);
}

export function markNotified(dataDir, wsKey, conversationId, runId) {
  if (!runId || typeof runId !== "string") return;
  const { notifyDir, filePath, lockPath } = notifyFilePaths(dataDir, wsKey, conversationId);
  ensureDir(notifyDir, 0o700);
  withFileLock(lockPath, () => {
    const rec = readNotifyRecord(filePath);
    if (!rec.runs[runId]) {
      rec.runs[runId] = { subscribedAt: new Date().toISOString(), notifiedAt: new Date().toISOString() };
    } else if (!rec.runs[runId].notifiedAt) {
      rec.runs[runId] = { ...rec.runs[runId], notifiedAt: new Date().toISOString() };
    }
    writeJsonAtomic(filePath, rec, 0o600);
  });
}
