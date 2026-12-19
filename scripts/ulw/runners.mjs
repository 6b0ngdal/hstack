// ulw-dag 계층 2: 4대 실행 통로(codex, claude, pi, agy) 환경 정화 + 프로세스 그룹 격리 비동기 구동
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConst, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { cleanGitEnv, ensureDir, runSubprocessAsync, safeParseJson, writeFileAtomic } from "../core/io.mjs";
import { FIVE_MODELS, normalizeEffortForModel } from "./router.mjs";

export const RUNNER_BINARIES = Object.freeze({
  codex: "codex",
  claude: "claude",
  pi: "pi",
  agy: "agy",
});

export const SCRUBBED_PARENT_HOOK_ENV_KEYS = Object.freeze([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_PLUGIN_DATA",
  "PLUGIN_ROOT",
  "PLUGIN_DATA",
  "AGY_PLUGIN_DATA",
  "HSTACK_CONVERSATION_ID",
  "HSTACK_TRANSCRIPT_PATH",
  "HSTACK_IN_NATIVE_VERIFY",
  "HSTACK_PROSE_MODE",
  "HSTACK_HAM_MODE",
  "NODE_TEST_CONTEXT",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
]);

function isExecutableFile(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  const abs = resolve(filePath);
  try {
    const st = statSync(abs);
    if (!st.isFile()) return false;
    accessSync(abs, fsConst.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findBinaryInPath(binName, env = process.env) {
  const dirs = String(env?.PATH ?? "").split(delimiter).map((d) => d.trim()).filter(Boolean);
  for (const d of dirs) {
    if (!isAbsolute(d)) continue;
    const cand = join(d, binName);
    if (isExecutableFile(cand)) return cand;
  }
  const home = env?.HOME?.trim() || homedir();
  const localBin = join(home, ".local", "bin", binName);
  if (isExecutableFile(localBin)) return localBin;
  return null;
}

export function detectAvailableRunners(env = process.env) {
  const result = {};
  for (const [id, binName] of Object.entries(RUNNER_BINARIES)) {
    const found = findBinaryInPath(binName, env);
    result[id] = { id, binName, available: Boolean(found), path: found };
  }
  return result;
}

export function buildSanitizedRunnerEnv(baseEnv = process.env, { runId = "", nodeId = "", tmpDir = "", readOnly = false } = {}) {
  const env = cleanGitEnv(baseEnv);
  for (const k of SCRUBBED_PARENT_HOOK_ENV_KEYS) delete env[k];
  env.CI = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.HSTACK_ULW_WORKER = "1";
  env.HSTACK_HAM_MODE = "off";
  env.PSTACK_SESSION_HOOK = "off";
  if (readOnly) env.HSTACK_READONLY_AGENT = "1";
  if (runId) env.HSTACK_ULW_RUN_ID = String(runId);
  if (nodeId) env.HSTACK_ULW_NODE_ID = String(nodeId);
  if (tmpDir) {
    const absTmp = resolve(tmpDir);
    ensureDir(absTmp, 0o700);
    env.TMPDIR = absTmp;
    env.npm_config_cache = join(absTmp, "npm-cache");
    env.XDG_CACHE_HOME = join(absTmp, "xdg-cache");
  }
  return env;
}

function toAgyModelSlug(modelId, effort) {
  const norm = normalizeEffortForModel(modelId, effort).effort;
  if (modelId === "gemini-4-carbon") return `gemini-4-carbon-${norm}`;
  if (modelId === "gemini-4-neon") return `gemini-4-neon-${norm}`;
  if (modelId === "claude-opus-5-5") return `claude-opus-5-5-${norm}`;
  return modelId;
}

function toPiModelSlug(modelId) {
  const spec = FIVE_MODELS[modelId];
  if (!spec) return modelId;
  if (spec.family === "google") return `google-ai-ultra/${modelId}`;
  if (spec.family === "anthropic") return `anthropic/${modelId}`;
  if (spec.family === "openai") return `openai/${modelId}`;
  return modelId;
}

function normalizeSessionOpt(session) {
  if (!session || typeof session !== "object") return { mode: "none", id: null, dir: null };
  const mode = session.mode === "new" || session.mode === "resume" ? session.mode : "none";
  const id = typeof session.id === "string" && session.id.trim() ? session.id.trim() : null;
  const dir = typeof session.dir === "string" && session.dir.trim() ? session.dir.trim() : null;
  return { mode, id, dir };
}

export function buildRunnerCommandSpec({
  runner,
  model,
  effort,
  prompt,
  cwd,
  tmpDir = "",
  env = process.env,
  readOnly = false,
  session = null,
  appendSystemPrompt = "",
} = {}) {
  const normEffort = normalizeEffortForModel(model, effort).effort;
  const binPath = findBinaryInPath(RUNNER_BINARIES[runner] || runner, env);
  if (!binPath) {
    throw Object.assign(new Error(`외부 실행기(${runner})를 찾을 수 없습니다.`), { code: "ERR_RUNNER_UNAVAILABLE", runner });
  }
  const sess = normalizeSessionOpt(session);
  const sysAppend = typeof appendSystemPrompt === "string" && appendSystemPrompt.trim() ? appendSystemPrompt : "";

  if (runner === "codex") {
    if (sess.mode === "resume") {
      if (!sess.id) {
        throw Object.assign(new Error("codex 세션 이어받기에는 session.id가 필요합니다."), { code: "ERR_SESSION_ID_REQUIRED", runner });
      }
      return {
        bin: binPath,
        args: [
          "exec",
          "resume",
          "--skip-git-repo-check",
          ...(readOnly ? ["-c", 'sandbox_mode="read-only"'] : []),
          "-m", model,
          "-c", `model_reasoning_effort="${normEffort}"`,
          "--json",
          sess.id,
          "-",
        ],
        stdinInput: String(prompt ?? ""),
      };
    }
    const sandbox = readOnly ? "read-only" : "workspace-write";
    return {
      bin: binPath,
      args: [
        "exec",
        ...(sess.mode === "new" ? [] : ["--ephemeral"]),
        "--skip-git-repo-check",
        "-s", sandbox,
        "-C", resolve(cwd),
        "-m", model,
        "-c", `model_reasoning_effort="${normEffort}"`,
        "--color", "never",
        "--json",
        "-",
      ],
      stdinInput: String(prompt ?? ""),
    };
  }
  if (runner === "claude") {
    const args = ["-p"];
    if (sess.mode === "new") {
      if (!sess.id) {
        throw Object.assign(new Error("claude 세션 시작에는 session.id가 필요합니다."), { code: "ERR_SESSION_ID_REQUIRED", runner });
      }
      args.push("--session-id", sess.id);
    } else if (sess.mode === "resume") {
      if (!sess.id) {
        throw Object.assign(new Error("claude 세션 이어받기에는 session.id가 필요합니다."), { code: "ERR_SESSION_ID_REQUIRED", runner });
      }
      args.push("--resume", sess.id);
    } else {
      args.push("--no-session-persistence");
    }
    args.push(
      "--output-format", "json",
      "--model", model,
      "--effort", normEffort,
      "--permission-prompts", "none",
      "--dangerously-skip-permissions",
    );
    // 읽기 전용은 허용 목록으로 연다. 새 내장 도구나 MCP 도구가 저절로 열리지 않는다(2.1.352 init 도구 목록: Glob, Grep, Read).
    if (readOnly) args.push("--tools", "Read,Grep,Glob", "--strict-mcp-config");
    return {
      bin: binPath,
      args,
      stdinInput: String(prompt ?? ""),
    };
  }
  if (runner === "pi") {
    const args = ["-p"];
    if (sess.mode === "new" || sess.mode === "resume") {
      if (!sess.id) {
        throw Object.assign(new Error("pi 세션 모드에는 session.id가 필요합니다."), { code: "ERR_SESSION_ID_REQUIRED", runner });
      }
      args.push("--session-id", sess.id);
      if (sess.dir) args.push("--session-dir", resolve(sess.dir));
    } else {
      args.push("--no-session");
    }
    args.push(
      "--no-approve",
      "--mode", "json",
      "--model", toPiModelSlug(model),
      "--thinking", normEffort,
    );
    if (readOnly) args.push("--tools", "read,grep,find,ls");
    if (sysAppend) args.push("--append-system-prompt", sysAppend);
    const rawPrompt = String(prompt ?? "");
    if ((Buffer.byteLength(rawPrompt, "utf8") > 48 * 1024 || rawPrompt.startsWith("@")) && tmpDir) {
      const pFile = join(ensureDir(resolve(tmpDir), 0o700), "prompt.txt");
      writeFileAtomic(pFile, rawPrompt, 0o600);
      args.push("--", `@${pFile}`);
    } else {
      args.push("--", rawPrompt.startsWith("@") ? ` ${rawPrompt}` : rawPrompt);
    }
    return { bin: binPath, args, stdinInput: "" };
  }
  if (runner === "agy") {
    if (readOnly) {
      throw Object.assign(new Error("agy 실행 통로는 읽기 전용 모드를 지원하지 않습니다."), { code: "ERR_RUNNER_READONLY_UNSUPPORTED", runner });
    }
    const args = [
      "-p",
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
      "--output-format", "json",
      "--model", toAgyModelSlug(model, normEffort),
      "--effort", normEffort,
    ];
    if (sess.mode === "resume") {
      if (!sess.id) {
        throw Object.assign(new Error("agy 세션 이어받기에는 session.id가 필요합니다."), { code: "ERR_SESSION_ID_REQUIRED", runner });
      }
      args.push("--conversation", sess.id);
    }
    return {
      bin: binPath,
      args,
      stdinInput: String(prompt ?? ""),
    };
  }
  throw Object.assign(new Error(`지원하지 않는 실행 통로입니다: ${runner}`), { code: "ERR_UNSUPPORTED_RUNNER", runner });
}

const providerStatusRe = (codes) => new RegExp(`(?:\\bHTTP(?:\\/[\\d.]+)?|\\bstatus(?:[_\\s-]?code)?|\\bAPI\\s+Error|"code")["':=\\s]*(?:${codes})\\b`, "i");
const SAFETY_FAILURE_RE = /\b(?:content_filter|content[_\s-]policy[_\s-]violation|invalid_prompt|blocked\s+by\s+(?:the\s+)?safety\s+(?:filter|system)|finish_?reason["':=\s]*safety)\b/i;
const RATE_LIMIT_FAILURE_RE = /\b(?:too\s+many\s+requests|rate_limit_error|rate_limit_exceeded|RateLimitError|rate\s+limit\s+(?:exceeded|reached)|RESOURCE_EXHAUSTED|insufficient_quota|quota\s+exceeded|exceeded\s+your\s+current\s+quota)\b/i;
const TRANSIENT_FAILURE_RE = /\b(?:502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Time-?out|overloaded_error|service\s+unavailable|ETIMEDOUT)\b|"status"\s*:\s*"(?:UNAVAILABLE|DEADLINE_EXCEEDED)"/i;
const AUTH_FAILURE_RE = /\b(?:401\s+Unauthorized|403\s+Forbidden|authentication_error|permission_error|invalid[_\s-]?api[_\s-]?key|invalid\s+x-api-key)\b/i;

function stdoutErrorRows(stdout) {
  return String(stdout ?? "").split(/\r?\n/).filter((line) => {
    const row = safeParseJson(line.trim(), null);
    return Boolean(row && typeof row === "object" && (row.is_error === true || row.type === "error" || row.error));
  }).join("\n");
}

function classifyProviderFailure(status, stdout, stderr) {
  const blob = `${stderr || ""}\n${stdoutErrorRows(stdout)}`;
  if (providerStatusRe("400").test(blob) || SAFETY_FAILURE_RE.test(blob)) return "safety_filter_false_positive";
  if (providerStatusRe("429").test(blob) || RATE_LIMIT_FAILURE_RE.test(blob)) return "provider_rate_limit";
  if (providerStatusRe("50[234]|529").test(blob) || TRANSIENT_FAILURE_RE.test(blob)) return "provider_transient";
  if (providerStatusRe("40[13]").test(blob) || AUTH_FAILURE_RE.test(blob)) return "provider_auth";
  return status === 0 ? null : "execution_error";
}

function extractAssistantContentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

export function extractFinalText(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return "";
  const direct = safeParseJson(trimmed, null);
  if (direct && typeof direct === "object") {
    if (typeof direct.result === "string") return direct.result;
    if (typeof direct.response === "string") return direct.response;
    if (typeof direct.output === "string") return direct.output;
    if (typeof direct.text === "string") return direct.text;
  }
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const row = safeParseJson(lines[i], null);
    if (!row || typeof row !== "object") continue;
    if (typeof row.result === "string") return row.result;
    if (typeof row.text === "string") return row.text;
    if (row.item?.text) return String(row.item.text);
    // Pi --mode json JSONL: message_end / agent_end 의 마지막 assistant 텍스트 블록 추출
    if (row.type === "message_end" && row.message?.role === "assistant") {
      const txt = extractAssistantContentText(row.message.content);
      if (txt) return txt;
    }
    if (row.type === "agent_end" && Array.isArray(row.messages)) {
      for (let j = row.messages.length - 1; j >= 0; j--) {
        const m = row.messages[j];
        if (m?.role === "assistant") {
          const txt = extractAssistantContentText(m.content);
          if (txt) return txt;
        }
      }
    }
  }
  return trimmed;
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
function sanitizeSessionId(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  return SAFE_SESSION_ID_RE.test(s) ? s : null;
}
function extractSessionId(runner, stdout, effectiveSession) {
  if (!effectiveSession || effectiveSession.mode === "none") return null;
  if (runner === "pi" || runner === "claude") {
    return sanitizeSessionId(effectiveSession.id);
  }
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return null;
  const direct = safeParseJson(trimmed, null);
  if (runner === "codex") {
    if (direct && typeof direct === "object") { const s = sanitizeSessionId(direct.thread_id); if (s) return s; }
    for (const line of trimmed.split(/\r?\n/)) {
      const row = safeParseJson(line.trim(), null);
      if (row && typeof row === "object") { const s = sanitizeSessionId(row.thread_id); if (s) return s; }
    }
    return null;
  }
  if (runner === "agy") {
    if (direct && typeof direct === "object") { const s = sanitizeSessionId(direct.conversation_id); if (s) return s; }
    for (const line of trimmed.split(/\r?\n/)) {
      const row = safeParseJson(line.trim(), null);
      if (row && typeof row === "object") { const s = sanitizeSessionId(row.conversation_id); if (s) return s; }
    }
    return null;
  }
  return null;
}

function prepareEffectiveSession(runner, session) {
  const norm = normalizeSessionOpt(session);
  if (norm.mode === "none") return norm;
  if (norm.mode === "new" && !norm.id && (runner === "pi" || runner === "claude")) {
    return { ...norm, id: randomUUID() };
  }
  return norm;
}

export async function runExternalWorker({
  runner,
  model,
  effort,
  prompt,
  cwd,
  runId = "",
  nodeId = "",
  tmpDir = "",
  timeoutMs = 300_000,
  readOnly = false,
  signal = null,
  env = process.env,
  customExecutor = null,
  session = null,
  appendSystemPrompt = "",
} = {}) {
  const startedAt = Date.now();
  const childEnv = buildSanitizedRunnerEnv(env, { runId, nodeId, tmpDir, readOnly });
  const initialSession = prepareEffectiveSession(runner, session);

  if (typeof customExecutor === "function") {
    const res = await customExecutor({
      runner, model, effort, prompt, cwd, runId, nodeId, tmpDir, readOnly,
      env: childEnv, signal, session, appendSystemPrompt,
    });
    const status = res?.ok === false ? (res?.exitCode ?? 1) : 0;
    const sessionRef = res?.sessionRef !== undefined
      ? res.sessionRef
      : (initialSession.mode !== "none" && initialSession.id
        ? { runner, id: initialSession.id, dir: initialSession.dir ?? null }
        : null);
    return {
      ok: res?.ok !== false,
      runner,
      model,
      effort,
      exitCode: status,
      timedOut: Boolean(res?.timedOut),
      failureKind: res?.failureKind ?? (res?.ok === false ? "execution_error" : null),
      output: String(res?.output ?? res?.summary ?? ""),
      rawStdout: String(res?.rawStdout ?? res?.output ?? ""),
      rawStderr: String(res?.rawStderr ?? res?.error ?? ""),
      durationMs: Date.now() - startedAt,
      meta: res?.meta ?? null,
      sessionRef,
    };
  }

  const executeOnce = async (effectiveSession) => {
    if (runner === "pi" && effectiveSession.mode !== "none" && effectiveSession.dir) {
      ensureDir(resolve(effectiveSession.dir), 0o700);
    }
    let spec;
    try {
      spec = buildRunnerCommandSpec({
        runner, model, effort, prompt, cwd, tmpDir, env: childEnv, readOnly,
        session: effectiveSession, appendSystemPrompt,
      });
    } catch (err) {
      return {
        ok: false,
        runner,
        model,
        effort,
        exitCode: 127,
        timedOut: false,
        failureKind: ["ERR_RUNNER_UNAVAILABLE", "ERR_RUNNER_READONLY_UNSUPPORTED"].includes(err?.code) ? "runner_unavailable" : "runner_config_error",
        output: "",
        rawStdout: "",
        rawStderr: String(err?.message ?? err),
        durationMs: Date.now() - startedAt,
        sessionRef: null,
        specError: err?.code || "runner_config_error",
      };
    }

    const res = await runSubprocessAsync(spec.bin, spec.args, {
      cwd: resolve(cwd),
      env: childEnv,
      input: spec.stdinInput,
      timeout: timeoutMs,
      maxBuffer: 12 * 1024 * 1024,
      signal,
    });

    const ok = !res.error && !res.signal && res.status === 0;
    const failureKind = ok
      ? null
      : (res.timedOut ? "timeout" : classifyProviderFailure(res.status, res.stdout, res.stderr));
    const extractedId = effectiveSession.mode === "none" ? null : extractSessionId(runner, res.stdout, effectiveSession);
    const sessionRef = extractedId
      ? { runner, id: extractedId, dir: effectiveSession.dir ? resolve(effectiveSession.dir) : null }
      : null;

    return {
      ok,
      runner,
      model,
      effort,
      exitCode: res.status ?? 1,
      timedOut: Boolean(res.timedOut),
      failureKind,
      output: extractFinalText(res.stdout),
      rawStdout: res.stdout,
      rawStderr: res.stderr || (res.error ? String(res.error.message ?? res.error) : ""),
      durationMs: Date.now() - startedAt,
      sessionRef,
    };
  };

  const first = await executeOnce(initialSession);
  if (
    initialSession.mode === "resume"
    && !signal?.aborted
    && first.failureKind !== "runner_unavailable"
    && (!first.ok || !first.sessionRef)
  ) {
    const fallbackReason = !first.ok
      ? (first.failureKind || "resume_failed")
      : "session_id_extraction_failed";
    const freshSession = prepareEffectiveSession(runner, {
      mode: "new",
      id: randomUUID(),
      dir: initialSession.dir,
    });
    const retried = await executeOnce(freshSession);
    return {
      ...retried,
      durationMs: Date.now() - startedAt,
      resumedFallback: true,
      fallbackReason,
    };
  }

  return first;
}
