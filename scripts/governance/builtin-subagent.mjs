// Antigravity 4배 과금 방지 내장 서브에이전트 보호 가드 (self, research, browser, image-generator 전용 + 플러그인 지침 자동 변환)
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hasUnsafePathSymlink, openNoFollowRead } from "../core/io.mjs";
import { HOSTS } from "../host/host.mjs";
import { discoverPstackRoot } from "../pstack/catalog.mjs";
import { resolveEffectiveAgyModelRouting, selectAgySubagentModelForCall } from "../pstack/agy-models.mjs";

const HSTACK_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const BUILTIN_SUBAGENTS = new Set(["self", "research", "browser", "image-generator"]);
const WRITE_OR_EXEC_TOOL_RE = /^(?:write|write_file|write_to_file|edit|edit_file|multiedit|notebookedit|replace_file_content|multi_replace_file_content|bash|powershell|run_command|manage_task|schedule|invoke_subagent|mcp_.*(?:edit|check|verify|handoff|squad|ulw)|mcp__.*(?:edit|check|verify|handoff|squad|ulw))$/i;
const PURE_READ_TOOL_RE = /^(?:read|read_file|view_file|view_file_outline|view_code_item|grep|glob|ls|search|search_web|webfetch|websearch|send_message|mcp_.*(?:search|outline|slices)|mcp__.*(?:search|outline|slices))$/i;

function inspectAgentDocPermissions(docPath) {
  const text = openNoFollowRead(docPath, 64 * 1024) ?? "";
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!fm) return { type: "self", readOnlyHint: false };
  const body = fm[1];
  // 셸 실행 정책이 명시되어 있으면 반드시 self (research는 셸 실행 불가)
  if (/^\s*commandExecutionPolicy\s*:/m.test(body)) {
    return { type: "self", readOnlyHint: false };
  }
  const lines = body.split(/\r?\n/);
  let tools = null;
  for (let i = 0; i < lines.length; i++) {
    const inl = /^\s*tools\s*:\s*\[([^\]]*)\]\s*$/.exec(lines[i]);
    if (inl) {
      tools = inl[1].split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
      break;
    }
    if (/^\s*tools\s*:\s*$/.test(lines[i])) {
      tools = [];
      for (let j = i + 1; j < lines.length; j++) {
        const item = /^\s*-\s+(.+?)\s*$/.exec(lines[j]);
        if (!item) break;
        tools.push(item[1].trim().replace(/^['"]|['"]$/g, ""));
      }
      break;
    }
    const sc = /^\s*tools\s*:\s*(.+?)\s*$/.exec(lines[i]);
    if (sc) {
      tools = sc[1].split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
      break;
    }
  }
  // tools 목록이 생략되면 전체 도구를 상속하므로 안전하게 self 유지(쓰기/셸 깨짐 방지)
  if (!Array.isArray(tools) || tools.length === 0) {
    return { type: "self", readOnlyHint: false };
  }
  const hasWriteOrExec = tools.some((t) => WRITE_OR_EXEC_TOOL_RE.test(t) || !PURE_READ_TOOL_RE.test(t));
  if (hasWriteOrExec) {
    return { type: "self", readOnlyHint: false };
  }
  return { type: "research", readOnlyHint: true };
}

export function resolveEffectiveBuiltinSubagentGuard(config = {}, env = process.env) {
  const envVal = String(env?.HSTACK_BUILTIN_SUBAGENT_GUARD ?? "").trim().toLowerCase();
  if (envVal === "off" || envVal === "0" || envVal === "false") return "off";
  if (envVal === "on" || envVal === "1" || envVal === "true") return "on";
  return String(config?.builtinSubagentGuard ?? "on").trim().toLowerCase() === "off" ? "off" : "on";
}

function isWithinRealBase(filePath, baseDir) {
  try {
    const rBase = realpathSync(baseDir);
    const rFile = realpathSync(filePath);
    return rFile === rBase || rFile.startsWith(`${rBase}/`);
  } catch {
    return false;
  }
}

function existingDocs(paths, allowedBaseDir) {
  const out = [];
  if (!allowedBaseDir || hasUnsafePathSymlink(allowedBaseDir)) return out;
  for (const p of paths) {
    if (typeof p !== "string" || !p) continue;
    if (!existsSync(p) || hasUnsafePathSymlink(p)) continue;
    if (!isWithinRealBase(p, allowedBaseDir)) continue;
    out.push(p);
  }
  return out;
}

function resolvePluginsBaseDir(env = process.env) {
  const home = resolve(env?.HOME?.trim() || homedir());
  const agyDir = resolve(env?.AGY_CONFIG_DIR?.trim() || join(home, ".gemini", "config"));
  return join(agyDir, "plugins");
}

function buildCoreAgentRewrite(rawName, { env = process.env, hstackRoot = HSTACK_ROOT, pstackRoot = undefined } = {}) {
  const key = String(rawName ?? "").trim().toLowerCase();
  const bare = key.includes(":") ? key.slice(key.indexOf(":") + 1) : key;
  const ns = key.includes(":") ? key.slice(0, key.indexOf(":")) : "";

  if (!ns || ns === "hstack") {
    if (bare === "ham-auditor" || bare === "hstack-auditor") {
      return { type: "research", docs: existingDocs([join(hstackRoot, "agents", "ham-auditor.md")], hstackRoot) };
    }
    if (bare === "ham-challenger" || bare === "hstack-challenger") {
      return { type: "research", docs: existingDocs([join(hstackRoot, "agents", "ham-challenger.md")], hstackRoot) };
    }
    if (bare === "ham-agent" || bare === "hstack-agent" || bare === "hstack-worker") {
      return { type: "self", docs: existingDocs([join(hstackRoot, "agents", "ham-agent.md")], hstackRoot) };
    }
  }

  const pRoot = pstackRoot === undefined ? discoverPstackRoot(env) : pstackRoot;
  if (pRoot && (!ns || ns === "pstack")) {
    if (bare === "poteto-agent") {
      return {
        type: "self",
        docs: existingDocs([
          join(pRoot, "skills", "poteto-mode", "worker.md"),
          join(pRoot, "skills", "poteto-mode", "SKILL.md"),
        ], pRoot),
        extraNote: "Subagent isolation boundary: work only within your assigned scope or isolated workspace, do not run `git push` or open a PR directly, and return verified changes and results to the parent agent so the parent handles final integration.",
      };
    }
    if (bare === "comment-sicko") {
      return {
        type: "self",
        docs: existingDocs([join(pRoot, "skills", "poteto-mode", "references", "agents", "comment-sicko.md")], pRoot),
      };
    }
    if (bare === "thermo-nuclear-review-subagent") {
      return {
        type: "research",
        docs: existingDocs([join(pRoot, "skills", "thermo-nuclear-review", "SKILL.md")], pRoot),
        readOnlyHint: true,
      };
    }
    if (bare === "thermo-nuclear-code-quality-review-subagent") {
      return {
        type: "research",
        docs: existingDocs([join(pRoot, "skills", "thermo-nuclear-code-quality-review", "SKILL.md")], pRoot),
        readOnlyHint: true,
      };
    }
  }

  // 다른 설치 플러그인의 agents/*.md 또는 references/agents/*.md 동적 탐색 (안전한 이름 및 경계 검증)
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(bare)) return null;
  if (ns && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(ns)) return null;
  const pluginsDir = resolvePluginsBaseDir(env);
  if (!existsSync(pluginsDir) || hasUnsafePathSymlink(pluginsDir)) return null;

  const pluginNames = ns
    ? [ns]
    : readdirSync(pluginsDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink()).map((d) => d.name).sort();

  for (const pName of pluginNames) {
    const pDir = join(pluginsDir, pName);
    if (!existsSync(pDir) || hasUnsafePathSymlink(pDir) || !isWithinRealBase(pDir, pluginsDir)) continue;
    const found = existingDocs([
      join(pDir, "references", "agents", `${bare}.md`),
      join(pDir, "agents", `${bare}.md`),
    ], pDir);
    if (found.length) {
      const perms = inspectAgentDocPermissions(found[0]);
      return {
        type: perms.type,
        docs: [found[0]],
        readOnlyHint: perms.readOnlyHint,
      };
    }
  }
  return null;
}

export function guardBuiltinSubagentCall(input, opts = {}) {
  if (!input || input.host !== HOSTS.ANTIGRAVITY) return null;
  const env = opts.env ?? process.env;
  if (resolveEffectiveBuiltinSubagentGuard(opts.config, env) === "off") return null;

  const toolName = String(input.toolName || input.rawToolName || "").trim();
  if (toolName === "define_subagent") {
    return {
      decision: "deny",
      reason: "할당량 4배 소모를 방지하기 위해 커스텀 에이전트 생성(define_subagent)은 차단되어 있습니다. 반드시 기본 내장 에이전트(self 또는 research)에 지침 문서 경로를 전달해 invoke_subagent로 호출하세요.",
    };
  }
  if (toolName !== "invoke_subagent") return null;

  const args = input.toolArgs && typeof input.toolArgs === "object" ? { ...input.toolArgs } : {};
  const hasUpper = Object.hasOwn(args, "TypeName");
  const hasLower = Object.hasOwn(args, "typeName");
  const upperVal = hasUpper ? String(args.TypeName ?? "").trim() : "";
  const lowerVal = hasLower ? String(args.typeName ?? "").trim() : "";

  // 중복 키(TypeName + typeName)가 서로 다른 값을 갖거나, 둘 다 비어 있으면 우회 시도로 차단
  if (hasUpper && hasLower && upperVal && lowerVal && upperVal !== lowerVal) {
    return {
      decision: "deny",
      reason: `중복된 에이전트 지정 키(TypeName="${upperVal}", typeName="${lowerVal}") 충돌이 감지되어 호출을 차단했습니다. 단일 TypeName에 기본 내장 에이전트(self 또는 research)만 지정하세요.`,
    };
  }
  const typeVal = upperVal || lowerVal;
  if (!typeVal) {
    return {
      decision: "deny",
      reason: "에이전트 종류(TypeName)가 비어 있어 호출이 차단되었습니다. 할당량 4배 소모 방지를 위해 반드시 기본 내장 에이전트(self, research, browser, image-generator)를 명시하세요.",
    };
  }

  const typeKey = hasLower && !hasUpper ? "typeName" : "TypeName";
  const otherTypeKey = typeKey === "TypeName" ? "typeName" : "TypeName";
  const promptKey = Object.hasOwn(args, "prompt") && !Object.hasOwn(args, "Prompt") ? "prompt" : "Prompt";
  const roleKey = Object.hasOwn(args, "role") && !Object.hasOwn(args, "Role") ? "role" : "Role";
  const hasModelUpper = Object.hasOwn(args, "Model");
  const hasModelLower = Object.hasOwn(args, "model");
  const currentModel = hasModelUpper ? args.Model : (hasModelLower ? args.model : undefined);
  const routingMode = resolveEffectiveAgyModelRouting(opts.config, env);

  const applyModelSelection = (baseObj, resolvedType, rawName) => {
    const sel = selectAgySubagentModelForCall({
      rawTypeName: rawName,
      resolvedType,
      role: String(baseObj[roleKey] ?? ""),
      prompt: String(baseObj[promptKey] ?? ""),
      currentModel,
      routingMode,
      sessionRoute: opts.sessionRoute ?? null,
      nextPanelSeat: opts.nextPanelSeat ?? null,
      conversationId: input.conversationId || "",
    });
    if (sel.action === "set") {
      const next = { ...baseObj, Model: sel.model };
      if (Object.hasOwn(next, "model")) delete next.model;
      return { changed: true, obj: next };
    }
    if (sel.action === "strip") {
      const next = { ...baseObj };
      delete next.Model;
      delete next.model;
      return { changed: true, obj: next };
    }
    return { changed: false, obj: baseObj };
  };

  if (BUILTIN_SUBAGENTS.has(typeVal)) {
    let changed = false;
    let next = { ...args };
    // 중복 빈 키가 섞여 있으면 제거해 단일 키로 정규화
    if (hasUpper && hasLower) {
      next = { ...next, [typeKey]: typeVal };
      delete next[otherTypeKey];
      changed = true;
    }
    const mRes = applyModelSelection(next, typeVal, typeVal);
    if (mRes.changed) {
      next = mRes.obj;
      changed = true;
    }
    return changed ? { decision: "allow", updatedInput: next } : null;
  }

  const rewrite = buildCoreAgentRewrite(typeVal, {
    env,
    hstackRoot: opts.hstackRoot ?? HSTACK_ROOT,
    pstackRoot: opts.pstackRoot,
  });

  if (rewrite && rewrite.docs.length > 0) {
    const origPrompt = String(args[promptKey] ?? "");
    const missingDocs = rewrite.docs.filter((d) => !origPrompt.includes(d));
    const lines = [];
    if (missingDocs.length) {
      const list = missingDocs.map((d) => `\`${d}\``).join(" and ");
      lines.push(`First read ${list} in full with \`read_file\` and follow those instructions strictly.${rewrite.readOnlyHint ? " Do not modify or write any files." : ""}`);
    }
    if (rewrite.extraNote && !origPrompt.includes(rewrite.extraNote)) {
      lines.push(rewrite.extraNote);
    }
    const header = lines.length ? `${lines.join("\n")}\n\n` : "";
    let updated = {
      ...args,
      [typeKey]: rewrite.type,
      [promptKey]: header + origPrompt,
    };
    delete updated[otherTypeKey];
    const mRes = applyModelSelection(updated, rewrite.type, typeVal);
    if (mRes.changed) updated = mRes.obj;
    return {
      decision: "allow",
      updatedInput: updated,
    };
  }

  return {
    decision: "deny",
    reason: `커스텀 에이전트("${typeVal}")는 할당량이 4배 소모되므로 호출이 차단되었습니다. 반드시 기본 내장 에이전트(TypeName: "self" 또는 읽기 전용 "research")로 바꾸고 지침 파일이나 역할을 Prompt로 전달해 호출하세요.`,
  };
}
