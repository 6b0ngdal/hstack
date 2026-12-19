// 계층 3 Pi 전담 요원 실행기: ham_agent 전경 1회 실행 (ham-challenger / ham-auditor 읽기 전용 강제)
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runSubprocessAsync, safeParseJson } from "../core/io.mjs";
import { HOSTS, translateHostToolNames } from "../host/host.mjs";
import { buildSanitizedRunnerEnv, findBinaryInPath } from "../ulw/runners.mjs";

const DEFAULT_PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ALLOWED_ROLES = Object.freeze(["ham-challenger", "ham-auditor", "ham-agent"]);
const READONLY_ROLES = new Set(["ham-challenger", "ham-auditor"]);

export const HAM_AGENT_TOOL_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["role", "prompt"],
  properties: {
    role: { type: "string", enum: [...ALLOWED_ROLES] },
    prompt: { type: "string" },
    description: { type: "string" },
  },
});

export function stripMarkdownFrontmatter(text) {
  const norm = String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!norm.startsWith("---\n")) return norm.trim();
  const end = norm.indexOf("\n---", 4);
  return end < 0 ? norm.trim() : norm.slice(end + 4).trim();
}

export function loadHamAgentPromptBody(role, pluginRoot = DEFAULT_PLUGIN_ROOT) {
  if (!ALLOWED_ROLES.includes(role)) {
    throw new Error(`허용되지 않는 전담 요원 역할입니다: ${role}`);
  }
  const filePath = join(resolve(pluginRoot), "agents", `${role}.md`);
  if (!existsSync(filePath)) return "";
  return translateHostToolNames(stripMarkdownFrontmatter(readFileSync(filePath, "utf8")), HOSTS.PI);
}

export function buildHamAgentCommandSpec({
  role,
  prompt,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  model = null,
  thinkingLevel = "",
  env = process.env,
  piBin = "",
} = {}) {
  if (!ALLOWED_ROLES.includes(role)) {
    throw new Error(`허용되지 않는 전담 요원 역할입니다: ${role}`);
  }
  const readOnly = READONLY_ROLES.has(role);
  const bin = piBin || findBinaryInPath("pi", env) || "pi";
  const body = loadHamAgentPromptBody(role, pluginRoot);
  const args = ["-p", "--no-session", "--no-approve", "--mode", "json"];
  if (model && typeof model === "object" && model.provider && model.id) {
    args.push("--model", `${model.provider}/${model.id}`);
  } else if (typeof model === "string" && model.trim()) {
    args.push("--model", model.trim());
  }
  if (typeof thinkingLevel === "string" && thinkingLevel.trim()) {
    args.push("--thinking", thinkingLevel.trim());
  }
  if (readOnly) {
    args.push("--tools", "read,grep,find,ls");
  }
  if (body) {
    args.push("--append-system-prompt", body);
  }
  args.push("--", String(prompt ?? ""));

  const childEnv = buildSanitizedRunnerEnv(env, { nodeId: role });
  if (readOnly) childEnv.HSTACK_READONLY_AGENT = "1";
  return { bin, args, env: childEnv, readOnly };
}

export function extractPiFinalAssistantText(stdout) {
  const raw = String(stdout ?? "").trim();
  if (!raw) return "";
  let lastText = "";
  const extractBlocks = (content) => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n")
      .trim();
  };
  for (const line of raw.split(/\r?\n/)) {
    const row = safeParseJson(line.trim(), null);
    if (!row || typeof row !== "object") continue;
    if (row.type === "message_end" && row.message?.role === "assistant") {
      const t = extractBlocks(row.message.content);
      if (t) lastText = t;
    } else if (row.type === "agent_end" && Array.isArray(row.messages)) {
      for (let i = row.messages.length - 1; i >= 0; i--) {
        if (row.messages[i]?.role === "assistant") {
          const t = extractBlocks(row.messages[i].content);
          if (t) { lastText = t; break; }
        }
      }
    } else if (row.type === "message" && row.message?.role === "assistant") {
      const t = extractBlocks(row.message.content);
      if (t) lastText = t;
    } else if (typeof row.result === "string" && row.result.trim()) {
      lastText = row.result.trim();
    }
  }
  return lastText || raw;
}

export async function runHamAgentForeground({
  role,
  prompt,
  cwd = process.cwd(),
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  model = null,
  thinkingLevel = "",
  signal = null,
  env = process.env,
  timeoutMs = 300_000,
  piBin = "",
  exec = null,
} = {}) {
  const spec = buildHamAgentCommandSpec({ role, prompt, pluginRoot, model, thinkingLevel, env, piBin });
  const res = typeof exec === "function"
    ? await exec(spec, { cwd, signal, timeout: timeoutMs })
    : await runSubprocessAsync(spec.bin, spec.args, { cwd: resolve(cwd), env: spec.env, timeout: timeoutMs, signal });
  const text = extractPiFinalAssistantText(res.stdout);
  const ok = !res.error && !res.signal && res.status === 0;
  const finalText = text || String(res.stderr ?? "").trim() || (ok ? "(출력 없음)" : `전담 요원 실행 실패(status=${res.status ?? 1})`);
  return {
    ok,
    role,
    text: finalText,
    exitCode: res.status ?? 1,
    isError: !ok,
  };
}
