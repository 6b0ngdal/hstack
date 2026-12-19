// 계층 3 Pi 직결 어댑터 (A1): 프로세스 안 순수 훅 핸들러·게이트 도구·배경 완료 감시 통합
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeWorkspaceKey, resolvePiAgentDir as resolvePiAgentDirCore, safeParseJson } from "../core/io.mjs";
import { HOSTS, normalizePiEvent } from "../host/host.mjs";
import { buildSessionStartText } from "../session-start.mjs";
import { handlePreInvocation } from "../prompt-router.mjs";
import { handlePreToolGate } from "../pre-tool-gate.mjs";
import { handlePreToolUse } from "../pre-tool-use.mjs";
import { handleStop } from "../stop.mjs";
import { createMcpServerHandler, TOOLS } from "../mcp/server.mjs";
import { resolveEffectiveSquadMode } from "../governance/constants.mjs";
import { loadProjectConfig } from "../governance/fact-ledger.mjs";
import { replaceTurnBaseline } from "../governance/tree-receipt.mjs";
import { isRunNotified, markNotified, readDone, readLiveness } from "../ulw/control.mjs";
import { HAM_AGENT_TOOL_SCHEMA, runHamAgentForeground } from "./pi-agent.mjs";

const DEFAULT_PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Pi에 등록하는 모든 이름의 유일한 출처. 진단과 테스트가 이 상수를 읽는다.
export const PI_RESERVED_NAMES = Object.freeze({
  tools: Object.freeze(["verify_completion", "manage_handoff", "manage_squad", "ham_agent"]),
  commands: Object.freeze(["hstack"]),
  sections: Object.freeze(["hstack-session", "hstack-agents"]),
  customTypes: Object.freeze(["hstack-turn", "hstack-gate", "hstack-prose", "hstack-squad-run", "hstack-squad-done"]),
  statusKeys: Object.freeze(["hstack-squad"]),
  events: Object.freeze([
    "session_start",
    "before_agent_start",
    "tool_call",
    "tool_result",
    "agent_before_settle",
    "agent_settled",
    "session_shutdown",
  ]),
});

export function resolvePiAgentDir(env = process.env) {
  return resolvePiAgentDirCore(env);
}

export function resolvePiDataDir(env = process.env) {
  const explicit = env?.HSTACK_DATA_DIR?.trim();
  if (explicit) return resolve(explicit);
  return join(resolvePiAgentDir(env), "hstack");
}

export function isPiSubSession(env = process.env) {
  return String(env?.HSTACK_ULW_WORKER ?? "").trim() === "1" || Boolean(String(env?.PI_SUBAGENT_PARENT_SESSION ?? "").trim());
}

function extractContextText(res) {
  return String(res?.injectSteps?.[0]?.systemMessage?.systemMessage ?? res?.hookSpecificOutput?.additionalContext ?? "").trim();
}

const PI_AGENTS_SECTION_TEXT = [
  "[hstack Pi 전담 요원 안내]",
  "- 착수 전 사전 반론(읽기 전용): `ham_agent` 도구에 `role: \"ham-challenger\"`로 호출한다.",
  "- 완료 전 독립 감사(읽기 전용): `ham_agent` 도구에 `role: \"ham-auditor\"`로 호출한다.",
  "- 격리 단위 실행: 짧은 작업은 `ham_agent`(`role: \"ham-agent\"`), 다중 파일 병렬 작업은 `manage_squad`를 사용한다.",
  "- 완료 검증은 `verify_completion`, 기억 인계는 `manage_handoff`를 직접 호출한다.",
].join("\n");
const PI_AGENTS_SECTION_TEXT_NO_SQUAD = [
  "[hstack Pi 전담 요원 안내]",
  "- 착수 전 사전 반론(읽기 전용): `ham_agent` 도구에 `role: \"ham-challenger\"`로 호출한다.",
  "- 완료 전 독립 감사(읽기 전용): `ham_agent` 도구에 `role: \"ham-auditor\"`로 호출한다.",
  "- 격리 단위 실행: `ham_agent`(`role: \"ham-agent\"`)를 사용한다 (`manage_squad` 합동 분업은 비활성 상태이므로 호출 금지).",
  "- 완료 검증은 `verify_completion`, 기억 인계는 `manage_handoff`를 직접 호출한다.",
].join("\n");

export function createPiAdapter(opts = {}) {
  const pluginRoot = resolve(opts.pluginRoot || DEFAULT_PLUGIN_ROOT);
  const env = opts.env ?? process.env;
  const dataDir = resolve(opts.dataDir || resolvePiDataDir(env));
  const piApi = opts.pi ?? null;
  const handlers = {
    buildSessionStartText,
    handlePreInvocation,
    handlePreToolGate,
    handlePreToolUse,
    handleStop,
    replaceTurnBaseline,
    ...(opts.handlers ?? {}),
  };
  const gate = opts.gate ?? createMcpServerHandler({ host: HOSTS.PI, dataDir, env });

  const state = {
    sessionId: "",
    sessionFile: null,
    cwd: process.cwd(),
    turnModified: false,
    settleBlocks: 0,
    settleSeen: false,
    settleWarned: false,
    watchedRuns: new Map(), // runId -> { runId, runDir, cwd, notified }
    watchTimer: null,
    lastCtx: null,
  };

  const sessionInfo = (ctx) => {
    const sid = ctx?.sessionManager?.getSessionId?.() ?? state.sessionId ?? "";
    const sfile = ctx?.sessionManager?.getSessionFile?.() ?? state.sessionFile ?? null;
    const cwd = ctx?.cwd || state.cwd || process.cwd();
    state.sessionId = sid;
    state.sessionFile = sfile;
    state.cwd = cwd;
    if (ctx) state.lastCtx = ctx;
    return { sessionId: sid, sessionFile: sfile, cwd };
  };

  const updateSquadStatus = (ctx) => {
    const ui = ctx?.ui ?? state.lastCtx?.ui;
    if (!ui?.setStatus) return;
    const active = [...state.watchedRuns.values()].filter((r) => !r.notified);
    ui.setStatus("hstack-squad", active.length ? `squad 실행 중 ${active.length}건` : undefined);
  };

  const stopWatchTimer = () => {
    if (state.watchTimer) {
      clearInterval(state.watchTimer);
      state.watchTimer = null;
    }
  };

  const checkWatchedRuns = () => {
    if (!state.watchedRuns.size) {
      stopWatchTimer();
      return;
    }
    let pending = 0;
    for (const item of state.watchedRuns.values()) {
      if (item.notified) continue;
      const done = readDone(item.runDir);
      const liveness = done ? { state: "finished", done } : readLiveness(item.runDir);
      if (done || liveness.state === "dead") {
        item.notified = true;
        if (state.sessionId && item.cwd) {
          try { markNotified(dataDir, computeWorkspaceKey(item.cwd), state.sessionId, item.runId); } catch {}
        }
        const summary = done?.summary
          || (done ? `배경 분업 실행(${item.runId})이 ${done.status}(${done.verdict ?? "done"}) 상태로 완료되었습니다.`
            : `배경 분업 실행(${item.runId}) 프로세스가 비정상 종료(dead)되었습니다. retry로 이어서 실행할 수 있습니다.`);
        if (piApi?.appendEntry) {
          try { piApi.appendEntry("hstack-squad-done", { runId: item.runId }); } catch {}
        }
        if (piApi?.sendMessage) {
          try {
            piApi.sendMessage(
              { customType: "hstack-squad-done", content: `[hstack squad 완료 알림] ${summary}`, display: true, details: { runId: item.runId } },
              { triggerTurn: true, deliverAs: "followUp" },
            );
          } catch {}
        }
      } else {
        pending++;
      }
    }
    updateSquadStatus(state.lastCtx);
    if (pending === 0) stopWatchTimer();
  };

  const ensureWatchTimer = () => {
    if (state.watchTimer || !state.watchedRuns.size) return;
    state.watchTimer = setInterval(checkWatchedRuns, 2000);
    if (typeof state.watchTimer.unref === "function") state.watchTimer.unref();
  };

  const trackDetachedRun = (runId, runDir, cwd, ctx, persistEntry = true) => {
    if (!runId || !runDir) return;
    state.watchedRuns.set(runId, { runId, runDir, cwd, notified: false });
    if (persistEntry && piApi?.appendEntry) {
      try { piApi.appendEntry("hstack-squad-run", { runId, runDir, cwd }); } catch {}
    }
    updateSquadStatus(ctx);
    ensureWatchTimer();
  };

  async function onSessionStart(event, ctx) {
    const info = sessionInfo(ctx);
    // 변형 Pi는 getEntries()가 Promise를 돌려줄 수 있으므로 항상 await 처리 (10-2절 6번)
    let entries = [];
    try {
      const raw = ctx?.sessionManager?.getEntries?.();
      entries = Array.isArray(raw) ? raw : (raw && typeof raw.then === "function" ? (await raw) ?? [] : []);
    } catch {
      entries = [];
    }
    const doneIds = new Set();
    const runs = [];
    for (const e of entries) {
      if ((e?.type === "custom_message" || e?.type === "custom") && e?.customType === "hstack-squad-done") {
        const rid = e?.details?.runId ?? e?.data?.runId ?? e?.message?.details?.runId;
        if (rid) doneIds.add(rid);
      }
      if (e?.type === "custom" && e?.customType === "hstack-squad-run" && e?.data?.runId && e?.data?.runDir) {
        runs.push(e.data);
      }
    }
    for (const r of runs) {
      const targetCwd = r.cwd || info.cwd;
      const alreadyNotified = Boolean(info.sessionId && targetCwd && isRunNotified(dataDir, computeWorkspaceKey(targetCwd), info.sessionId, r.runId));
      if (!doneIds.has(r.runId) && !alreadyNotified && existsSync(r.runDir)) {
        trackDetachedRun(r.runId, r.runDir, targetCwd, ctx, false);
      }
    }
  }

  async function onBeforeAgentStart(event, ctx) {
    const info = sessionInfo(ctx);
    const subSession = isPiSubSession(env);
    const isUserTurn = !event?.messageType || event.messageType === "user";
    if (isUserTurn) {
      state.turnModified = false;
      state.settleBlocks = 0;
      if (!subSession && info.sessionId) {
        try { handlers.replaceTurnBaseline(info.sessionId, info.cwd, dataDir, { force: true }); } catch {}
      }
    }

    const sessionEv = normalizePiEvent("SessionStart", event, info);
    const sessionText = handlers.buildSessionStartText(sessionEv, { host: HOSTS.PI, dataDir, env });
    const hstackSections = {};
    if (sessionText) hstackSections["hstack-session"] = sessionText;
    if (!subSession) {
      const squadOff = resolveEffectiveSquadMode(loadProjectConfig(info.cwd, null, env), env) === "off";
      hstackSections["hstack-agents"] = squadOff ? PI_AGENTS_SECTION_TEXT_NO_SQUAD : PI_AGENTS_SECTION_TEXT;
    }

    const promptEv = normalizePiEvent("UserPromptSubmit", event, info);
    const turnText = extractContextText(handlers.handlePreInvocation(promptEv, { host: HOSTS.PI, dataDir, env, skipStaticAnchor: Boolean(sessionText) }));
    const message = turnText ? { customType: "hstack-turn", content: turnText, display: false } : undefined;

    const targetSections = event?.systemPromptOptions?.sections;
    if (targetSections && typeof targetSections === "object") {
      Object.assign(targetSections, hstackSections);
      return message ? { message } : undefined;
    }
    // 구역 맵이 없는 변형 Pi 폴백 (I2, 10-2절 6번)
    const extraBlocks = Object.values(hstackSections).filter(Boolean);
    const systemPrompt = extraBlocks.length
      ? [String(event?.systemPrompt ?? ""), ...extraBlocks].filter(Boolean).join("\n\n")
      : undefined;
    if (!message && !systemPrompt) return undefined;
    return { ...(message ? { message } : {}), ...(systemPrompt ? { systemPrompt } : {}) };
  }

  async function onToolCall(event, ctx) {
    const info = sessionInfo(ctx);
    // event.input 절대 불변 보장 (I3) — normalizePiEvent가 새 객체로 정규화함
    const hookInput = normalizePiEvent("PreToolUse", event, info);
    const gateRes = handlers.handlePreToolGate(hookInput, { host: HOSTS.PI, dataDir, env });
    if (gateRes?.block) return { block: true, reason: String(gateRes.reason ?? "") };
    const uiRes = handlers.handlePreToolUse(hookInput, { host: HOSTS.PI, dataDir, env });
    if (uiRes?.block) return { block: true, reason: String(uiRes.reason ?? "") };
    steerContext(gateRes);
    if (uiRes?.context && uiRes.context !== gateRes?.context) steerContext(uiRes);
    return undefined;
  }

  // Pi의 tool_call은 막기만 돌려줄 수 있으므로, 게이트 안내문은 다음 모델 호출 전에 끼워 넣는다.
  function steerContext(res) {
    const text = typeof res?.context === "string" ? res.context.trim() : "";
    if (!text || !piApi?.sendMessage) return;
    try { piApi.sendMessage({ customType: "hstack-gate", content: text, display: false }, { deliverAs: "steer" }); } catch {}
  }

  async function onToolResult(event, _ctx) {
    if (!event?.isError && ["edit", "write", "bash"].includes(String(event?.toolName ?? ""))) {
      state.turnModified = true;
    }
    return undefined; // I4: 항상 undefined 반환
  }

  async function onAgentBeforeSettle(event, ctx) {
    state.settleSeen = true;
    const info = sessionInfo(ctx);
    if (isPiSubSession(env)) return undefined;
    if (state.settleBlocks >= 3) return undefined;
    const extractLastAssistant = () => {
      if (typeof event?.lastAssistantText === "string" && event.lastAssistantText.trim()) return event.lastAssistantText;
      const msgs = Array.isArray(event?.context?.contextMessages) ? event.context.contextMessages : [];
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m?.role !== "assistant") continue;
        if (typeof m.content === "string" && m.content.trim()) return m.content;
        if (Array.isArray(m.content)) {
          const txt = m.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n").trim();
          if (txt) return txt;
        }
      }
      return "";
    };
    const stopEv = normalizePiEvent("Stop", event, { ...info, lastAssistantText: extractLastAssistant() });
    const res = handlers.handleStop(stopEv, { host: HOSTS.PI, dataDir, env });
    if (res?.decision === "block" && res.reason) {
      state.settleBlocks++;
      const existingEntries = Array.isArray(event?.entries) ? [...event.entries] : [];
      existingEntries.push({
        type: "custom_message",
        customType: "hstack-gate",
        content: String(res.reason),
        display: false,
      });
      return { entries: existingEntries, continue: true };
    }
    return undefined;
  }

  // Pi 이벤트와 ctx에는 버전이 없다. Pi는 중단되지 않은 실행마다 agent_settled 전에 agent_before_settle을 보내므로
  // (0.87.0부터), 그것 없이 끝난 실행을 보면 완료 게이트가 돌지 않았다고 한 번 알린다.
  async function onAgentSettled(event, ctx) {
    if (!state.settleSeen && !state.settleWarned && event?.aborted !== true && !isPiSubSession(env)) {
      state.settleWarned = true;
      ctx?.ui?.notify?.("[hstack] 이번 실행은 Pi가 agent_before_settle을 보내지 않아 완료 점검 없이 끝났습니다. 이 Pi가 그 이벤트를 지원하지 않으면 완료 게이트가 동작하지 않습니다. 도구 전 차단은 그대로 유지됩니다.", "warning");
    }
    state.turnModified = false;
    state.settleBlocks = 0;
  }

  async function onSessionShutdown() {
    stopWatchTimer();
    state.watchedRuns.clear();
  }

  const gateToolNames = new Set(["verify_completion", "manage_handoff", "manage_squad"]);
  const gateTools = TOOLS
    .filter((t) => gateToolNames.has(t.name))
    .map((t) => ({
      name: t.name,
      label: t.name,
      exposure: "model-only",
      description: t.description,
      parameters: t.inputSchema,
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const info = sessionInfo(ctx);
        const piDefaultDir = resolve(resolvePiAgentDir(env), "hstack");
        const callContext = {
          host: HOSTS.PI,
          conversationId: info.sessionId,
          baselineKey: info.sessionId,
          cwd: info.cwd,
          transcriptPath: info.sessionFile ?? "",
          dataDir,
          handoffDataDir: (opts.dataDir && resolve(opts.dataDir) !== piDefaultDir) ? dataDir : null,
        };
        const out = await gate.callTool(t.name, params ?? {}, callContext);
        let text = out?.content?.[0]?.text ?? "";
        if (t.name === "manage_squad" && ["start_detached", "retry", "amend"].includes(params?.action) && !out?.isError) {
          const parsed = safeParseJson(text, null);
          if (parsed?.ok && parsed.runId && parsed.runDir) {
            const oneShot = ctx?.mode === "print" || ctx?.mode === "json";
            if (oneShot) {
              text += "\n\n[일회성 실행 안내] 현재 실행 모드는 턴이 끝나면 프로세스가 종료되어 배경 알림이 닿지 않습니다. 결과가 필요하면 `manage_squad`의 `wait` 동작을 사용하세요.";
            } else {
              trackDetachedRun(parsed.runId, parsed.runDir, info.cwd, ctx, true);
            }
          }
        }
        return {
          content: [{ type: "text", text }],
          details: { tool: t.name, isError: Boolean(out?.isError) },
          ...(out?.isError ? { isError: true } : {}),
        };
      },
    }));

  const hamAgentTool = {
    name: "ham_agent",
    label: "ham 전담 요원",
    exposure: "model-only",
    description: "hstack 전담 요원(ham-challenger 사전 반론, ham-auditor 독립 감사, ham-agent 격리 실행)을 전경 1회 실행한다.",
    parameters: HAM_AGENT_TOOL_SCHEMA,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const info = sessionInfo(ctx);
      const thinkingLevel = typeof piApi?.getThinkingLevel === "function" ? piApi.getThinkingLevel() : "";
      const res = await runHamAgentForeground({
        role: params.role,
        prompt: params.prompt,
        cwd: info.cwd,
        pluginRoot,
        model: ctx?.model ?? null,
        thinkingLevel,
        signal,
        env,
      });
      return {
        content: [{ type: "text", text: res.text }],
        details: { role: res.role, exitCode: res.exitCode },
        ...(res.isError ? { isError: true } : {}),
      };
    },
  };

  return {
    onSessionStart,
    onBeforeAgentStart,
    onToolCall,
    onToolResult,
    onAgentBeforeSettle,
    onAgentSettled,
    onSessionShutdown,
    tools: [...gateTools, hamAgentTool],
  };
}

export function installHstackPi(pi, opts = {}) {
  const env = opts.env ?? process.env;
  env.HSTACK_HOST = HOSTS.PI;
  if (!env.HSTACK_DATA_DIR?.trim()) {
    env.HSTACK_DATA_DIR = resolvePiDataDir(env);
  }
  const adapter = createPiAdapter({ ...opts, pi, env, dataDir: opts.dataDir || env.HSTACK_DATA_DIR });
  pi.on("session_start", (event, ctx) => adapter.onSessionStart(event, ctx));
  pi.on("before_agent_start", (event, ctx) => adapter.onBeforeAgentStart(event, ctx));
  pi.on("tool_call", (event, ctx) => adapter.onToolCall(event, ctx));
  pi.on("tool_result", (event, ctx) => adapter.onToolResult(event, ctx));
  pi.on("agent_before_settle", (event, ctx) => adapter.onAgentBeforeSettle(event, ctx));
  pi.on("agent_settled", (event, ctx) => adapter.onAgentSettled(event, ctx));
  pi.on("session_shutdown", (event, ctx) => adapter.onSessionShutdown(event, ctx));
  for (const tool of adapter.tools) pi.registerTool(tool);
  pi.registerCommand("hstack", {
    description: "hstack 거버넌스 상태와 등록 도구·규칙 요약을 표시한다",
    async handler(_args, ctx) {
      const msg = [
        "hstack Pi 확장 활성 상태",
        `- 데이터 폴더: ${env.HSTACK_DATA_DIR}`,
        `- 등록 도구: ${PI_RESERVED_NAMES.tools.join(", ")}`,
        `- 하위 세션 여부: ${isPiSubSession(env) ? "예(게이트 비활성)" : "아니오(상시 보호)"}`,
      ].join("\n");
      ctx?.ui?.notify?.(msg, "info");
    },
  });
  return adapter;
}
