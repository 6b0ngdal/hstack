// 계층 4 Setup: 3대 호스트(Antigravity, Claude Code, Pi) 조건부 setup / doctor(D0~D14 + --live L1~L7) / uninstall
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  cleanGitEnv, defaultDataDir, ensureDir, hasUnsafePathSymlink, isMainModule, isSymlink,
  openNoFollowRead, readJsonSafe, resolveClaudeConfigDir, resolvePiAgentDir, safeParseJson, sha256,
} from "./core/io.mjs";
import { handlePreInvocation } from "./prompt-router.mjs";
import { createMcpServerHandler } from "./mcp/server.mjs";
import { runNativeDoctor } from "./governance/native-harness.mjs";
import { inspectUlwReadiness } from "./ulw/engine.mjs";
import { findBinaryInPath } from "./ulw/runners.mjs";
import { PI_RESERVED_NAMES } from "./hooks/pi.mjs";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SYNC_ITEMS = [
  "package.json", "plugin.json", "hooks.json", "mcp_config.json", ".claude-plugin",
  "pi", "scripts", "rules", "agents", "skills", "pstack", "assets", "LICENSE", "README.md", "README.ko.md",
];
const ALLOWED_TOOLS = new Set([
  "read_file", "edit_file", "write_file", "run_command", "manage_task", "search_web", "send_message", "update_steps", "ask_question", "schedule",
  "Read", "Edit", "MultiEdit", "Write", "Bash", "Grep", "Glob", "LS", "WebSearch", "WebFetch",
  "mcp_agyfast-rs_code_search", "mcp_agyfast-rs_code_outline", "mcp_agyfast-rs_code_edit", "mcp_agyfast-rs_code_check",
  "mcp__plugin_agyfast-rs_code__search", "mcp__plugin_agyfast-rs_code__outline", "mcp__plugin_agyfast-rs_code__edit", "mcp__plugin_agyfast-rs_code__check",
  "mcp_hstack_gate_verify_completion", "mcp_hstack_gate_manage_handoff", "mcp_hstack_gate_manage_squad", "mcp_hstack_gate_manage_ulw",
  "mcp__plugin_hstack_gate__verify_completion", "mcp__plugin_hstack_gate__manage_handoff", "mcp__plugin_hstack_gate__manage_squad", "mcp__plugin_hstack_gate__manage_ulw",
]);
const READONLY_AGENTS = new Set(["ham-auditor.md", "ham-challenger.md", "hstack-auditor.md", "hstack-challenger.md"]);
const WRITE_SHELL_TOOLS = new Set([
  "edit_file", "write_file", "run_command", "manage_task", "Edit", "MultiEdit", "Write", "NotebookEdit", "Bash", "PowerShell",
  "mcp_agyfast-rs_code_edit", "mcp_agyfast-rs_code_check", "mcp__plugin_agyfast-rs_code__edit", "mcp__plugin_agyfast-rs_code__check",
  "mcp_hstack_gate_verify_completion", "mcp_hstack_gate_manage_handoff", "mcp_hstack_gate_manage_squad", "mcp_hstack_gate_manage_ulw",
  "mcp__plugin_hstack_gate__verify_completion", "mcp__plugin_hstack_gate__manage_handoff", "mcp__plugin_hstack_gate__manage_squad", "mcp__plugin_hstack_gate__manage_ulw",
]);
const LEGACY_CORE_STATIC_IDS = new Set([
  "D1_node_version", "D2_plugin_manifest", "D3_hooks_manifests", "D4_mcp_config", "D5_entrypoints", "D6_syntax_check",
  "D7_agy_installed", "D8_data_dir_safe", "D9_router_probe", "D10_mcp_tools", "D11_claude_hook_cli", "D12_ulw_readiness",
]);
const LEGACY_CORE_LIVE_IDS = new Set([
  ...LEGACY_CORE_STATIC_IDS,
  "L1_agy_hook_spawn", "L2_handoff_cli_spawn", "L3_mcp_stdio_spawn", "L4_git_available", "L5_ulw_cli_spawn",
]);

function parseTools(content) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(content ?? ""));
  if (!fm) return null;
  const lines = fm[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const inl = /^\s*tools\s*:\s*\[([^\]]*)\]\s*$/.exec(lines[i]);
    if (inl) return inl[1].split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
    if (/^\s*tools\s*:\s*$/.test(lines[i])) {
      const out = [];
      for (let j = i + 1; j < lines.length; j++) { const m = /^\s*-\s+(.+?)\s*$/.exec(lines[j]); if (!m) break; out.push(m[1].trim().replace(/^['"]|['"]$/g, "")); }
      return out;
    }
    const sc = /^\s*tools\s*:\s*(.+?)\s*$/.exec(lines[i]);
    if (sc) return sc[1].split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
  }
  return [];
}

export function validateAgentFrontmatterTools(root) {
  const issues = [];
  for (const [dir, pre] of [[join(root, "agents"), ""], [join(root, ".claude-plugin", "agents"), ".claude-plugin/"]]) {
    if (!existsSync(dir)) continue;
    if (isSymlink(dir)) { issues.push(`${pre}agents: symlink`); continue; }
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith(".md")) continue;
      const full = join(dir, e.name), lbl = `${pre}${e.name}`;
      if (isSymlink(full)) { issues.push(`${lbl}: symlink`); continue; }
      const tools = parseTools(readFileSync(full, "utf8"));
      if (tools === null) { issues.push(`${lbl}: missing frontmatter`); continue; }
      for (const t of tools) {
        if (!ALLOWED_TOOLS.has(t)) issues.push(`${lbl}: disallowed tool ${t}`);
        if (READONLY_AGENTS.has(e.name) && WRITE_SHELL_TOOLS.has(t)) issues.push(`${lbl}: write/shell ${t} forbidden`);
      }
    }
  }
  return { ok: issues.length === 0, issues };
}

const agyConfigDir = (env = process.env) => resolve(env.AGY_CONFIG_DIR?.trim() || join(resolve(env.HOME?.trim() || homedir()), ".gemini", "config"));
const agyPluginDir = (env = process.env) => join(agyConfigDir(env), "plugins", "hstack");
const isHostOwned = (name) => name.startsWith(".") && !SYNC_ITEMS.includes(name);

function isLegacyTwoHostSandbox(env = process.env, opts = {}) {
  if (opts.hosts || opts.requireHosts?.length) return false;
  if (env?.PI_CODING_AGENT_DIR?.trim()) return false;
  if (!env?.AGY_CONFIG_DIR?.trim() || !env?.CLAUDE_CONFIG_DIR?.trim()) return false;
  return resolve(env.HOME?.trim() || homedir()) === resolve(homedir());
}

function copyTreeSafe(src, dst) {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) return;
  let dstSt = null; try { dstSt = lstatSync(dst); } catch {}
  if (dstSt && (dstSt.isSymbolicLink() || st.isDirectory() !== dstSt.isDirectory())) rmSync(dst, { recursive: true, force: true });
  if (st.isDirectory()) {
    ensureDir(dst, 0o755);
    const keep = new Set();
    for (const e of readdirSync(src, { withFileTypes: true })) { if (!e.isSymbolicLink()) { keep.add(e.name); copyTreeSafe(join(src, e.name), join(dst, e.name)); } }
    for (const e of readdirSync(dst, { withFileTypes: true })) if (!keep.has(e.name)) rmSync(join(dst, e.name), { recursive: true, force: true });
    return;
  }
  cpSync(src, dst, { force: true, verbatimSymlinks: true });
}

function isSameRealPath(a, b) {
  const ra = resolve(a), rb = resolve(b);
  if (ra === rb) return true;
  try { if (existsSync(ra) && existsSync(rb) && realpathSync(ra) === realpathSync(rb)) return true; } catch {}
  return false;
}

function syncDir(srcRoot, dstRoot) {
  if (isSameRealPath(srcRoot, dstRoot)) return;
  if (isSymlink(dstRoot) || hasUnsafePathSymlink(dstRoot)) throw new Error(`Refusing to sync into symlink target: ${dstRoot}`);
  ensureDir(dstRoot, 0o755);
  if (isSymlink(dstRoot) || hasUnsafePathSymlink(dstRoot)) throw new Error(`Refusing to sync into symlink target: ${dstRoot}`);
  const keep = new Set();
  for (const item of SYNC_ITEMS) {
    const s = join(srcRoot, item);
    if (existsSync(s) && !isSymlink(s)) { keep.add(item); copyTreeSafe(s, join(dstRoot, item)); }
  }
  for (const name of readdirSync(dstRoot)) if (!keep.has(name) && !isHostOwned(name)) rmSync(join(dstRoot, name), { recursive: true, force: true });
}

function inspectClaudeInstalls(env = process.env) {
  const base = resolve(join(resolveClaudeConfigDir(env), "plugins")), valid = [], broken = [];
  if (!existsSync(base) || isSymlink(base)) return { valid, broken };
  let realBase; try { realBase = realpathSync(base); } catch { return { valid, broken }; }
  const inst = readJsonSafe(join(base, "installed_plugins.json"), null);
  for (const [k, entries] of Object.entries(inst?.plugins ?? {})) {
    if (!k.startsWith("hstack@")) continue;
    for (const e of Array.isArray(entries) ? entries : []) {
      if (typeof e?.installPath !== "string") continue;
      const ri = resolve(e.installPath);
      if (!ri.startsWith(`${base}/`)) continue;
      let par = dirname(ri); while (par !== dirname(par) && !existsSync(par)) par = dirname(par);
      try { const rp = realpathSync(par); if (rp !== realBase && !rp.startsWith(`${realBase}/`)) continue; } catch { continue; }
      if (!existsSync(ri) || isSymlink(ri)) { broken.push(ri); continue; }
      try { if (realpathSync(ri).startsWith(`${realBase}/`)) valid.push(ri); } catch { broken.push(ri); }
    }
  }
  return { valid, broken };
}

function resolvePiPackageRoot(agentDir, rawSource) {
  const src = String(rawSource ?? "").trim();
  if (!src) return null;
  if (src.startsWith("git:") || /^https?:\/\//i.test(src) || /^ssh:\/\//i.test(src) || /^git@/i.test(src)) {
    const stripped = src.replace(/^git:/i, "").replace(/^(?:https?|ssh):\/\//i, "").replace(/^[^/@]+@/, "").replace(/^([^/:]+):([^/])/, "$1/$2");
    const cleaned = stripped.replace(/[@#][^/]*$/, "").replace(/\.git$/i, "");
    const gitPath = join(agentDir, "git", cleaned);
    if (existsSync(gitPath)) return gitPath;
    return null;
  }
  if (src.startsWith("npm:")) {
    const name = src.slice(4).replace(/@[^@/]+$/, "");
    const npmPath = join(agentDir, "npm", "node_modules", name);
    if (existsSync(npmPath)) return npmPath;
    return null;
  }
  if (src === "~" || src.startsWith("~/")) {
    const homeAbs = resolve(join(homedir(), src.slice(2)));
    return existsSync(homeAbs) ? homeAbs : null;
  }
  const abs = isAbsolute(src) ? resolve(src) : resolve(agentDir, src);
  return existsSync(abs) ? abs : null;
}

function readPiPackagesList(agentDir) {
  const settingsPath = join(agentDir, "settings.json");
  const raw = openNoFollowRead(settingsPath, 256 * 1024);
  if (raw === null) return { hasSettings: false, packages: [] };
  const parsed = safeParseJson(raw, {});
  const list = Array.isArray(parsed?.packages) ? parsed.packages : [];
  const entries = list.map((item) => (typeof item === "string" ? item : (typeof item?.source === "string" ? item.source : ""))).filter(Boolean);
  return { hasSettings: true, packages: entries };
}

export function detectHosts(env = process.env, opts = {}) {
  const root = resolve(opts.srcRoot || opts.pluginRoot || PLUGIN_ROOT);
  let realRoot = root;
  try { realRoot = realpathSync(root); } catch {}
  const agyDir = agyConfigDir(env);
  const claudeDir = resolveClaudeConfigDir(env);
  const { valid: claudeInstalls } = inspectClaudeInstalls(env);
  const legacyTwoHost = isLegacyTwoHostSandbox(env, opts);

  const piAgentDir = resolvePiAgentDir(env);
  const piBin = legacyTwoHost ? null : findBinaryInPath("pi", env);
  const piSettings = legacyTwoHost ? { hasSettings: false, packages: [] } : readPiPackagesList(piAgentDir);
  const declarations = [];
  if (!legacyTwoHost) {
    for (const pkgSrc of piSettings.packages) {
      const candRoot = resolvePiPackageRoot(piAgentDir, pkgSrc);
      let realCand = candRoot;
      if (candRoot) { try { realCand = realpathSync(candRoot); } catch {} }
      const isSameLocal = Boolean(realCand && (realCand === realRoot || candRoot === root));
      const isGitHstack = /^(?:git:|https?:\/\/|ssh:\/\/|git@).*[:/]hstack(?:\.git)?(?:[@#].*)?$/i.test(pkgSrc);
      const candPkg = candRoot ? readJsonSafe(join(candRoot, "package.json"), null) : null;
      const isHstackName = candPkg?.name === "hstack";
      if (isSameLocal || isGitHstack || isHstackName) declarations.push({ source: pkgSrc, resolvedRoot: candRoot });
    }
  }
  const [first] = declarations;
  const piPresent = !legacyTwoHost && (piSettings.hasSettings || Boolean(piBin));

  return {
    antigravity: { present: existsSync(agyDir), dir: agyDir },
    claude: { present: existsSync(claudeDir) || claudeInstalls.length > 0, installs: claudeInstalls },
    pi: { present: piPresent, agentDir: piAgentDir, bin: piBin, declared: Boolean(first), source: first?.source ?? null, resolvedRoot: first?.resolvedRoot ?? null, sources: declarations.map((d) => d.source) },
  };
}

const VM_SCRIPT = 'import vm from "node:vm";import fs from "node:fs";const b=[];for(const[r,a]of JSON.parse(fs.readFileSync(0,"utf8"))){try{new vm.SourceTextModule(fs.readFileSync(a,"utf8").replace(/^#![^\\r\\n]*/,""),{identifier:a});}catch{b.push(r);}}process.stdout.write(JSON.stringify(b));';

export function checkMjsSyntaxBatch(root, targets = []) {
  if (!targets.length) return { syntaxBad: [], usedBatch: true };
  const r = spawnSync(process.execPath, ["--experimental-vm-modules", "--no-warnings", "--input-type=module", "-e", VM_SCRIPT], { input: JSON.stringify(targets.map((rel) => [rel, join(root, rel)])), encoding: "utf8", timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
  if (r.status === 0 && !r.error) { const p = safeParseJson(r.stdout, null); if (Array.isArray(p)) return { syntaxBad: p, usedBatch: true }; }
  return { syntaxBad: targets.filter((rel) => spawnSync(process.execPath, ["--check", join(root, rel)], { encoding: "utf8" }).status !== 0), usedBatch: false };
}

function collectMjs(dir, base = dir) {
  const out = [];
  if (!existsSync(dir) || isSymlink(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...collectMjs(full, base));
    else if (e.isFile() && (e.name.endsWith(".mjs") || e.name.endsWith(".js"))) out.push(full.slice(base.length + 1).replace(/\\/g, "/"));
  }
  return out;
}

function manifestHashes(root, recSym = false) {
  const map = new Map();
  const walk = (abs, rel) => {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) { if (recSym) map.set(rel, "SYMLINK"); return; }
    if (st.isDirectory()) { for (const e of readdirSync(abs, { withFileTypes: true })) walk(join(abs, e.name), `${rel}/${e.name}`); return; }
    if (st.isFile()) map.set(rel, sha256(readFileSync(abs)));
  };
  for (const it of SYNC_ITEMS) { const f = join(root, it); if (existsSync(f) && !isSymlink(f)) walk(f, it); }
  return map;
}

// allowedTop이 null이면 최상위 이름은 보지 않는다. Pi가 git·npm으로 받은 사본은 .git, test/ 같은 항목을 더 가진다.
function matchManifest(srcH, dstRoot, allowedTop) {
  if (!existsSync(dstRoot) || isSymlink(dstRoot)) return false;
  if (allowedTop) for (const n of readdirSync(dstRoot)) if (!allowedTop.has(n) && !isHostOwned(n)) return false;
  const dstH = manifestHashes(dstRoot, true);
  if (srcH.size !== dstH.size) return false;
  for (const [k, v] of srcH.entries()) if (dstH.get(k) !== v) return false;
  return true;
}

function hostSelected(hostsOpt, hostName, detected) {
  if (Array.isArray(hostsOpt) && hostsOpt.length) return hostsOpt.includes(hostName);
  return detected;
}

export function absorbExternalAntigravityPstack(env = process.env) {
  const cfgDir = agyConfigDir(env);
  const extDir = join(cfgDir, "plugins", "pstack");
  const bundledMarker = join(cfgDir, "plugins", "hstack", "pstack", "skills", "poteto-mode", "SKILL.md");
  if (!existsSync(extDir) || isSymlink(extDir) || hasUnsafePathSymlink(extDir)) return null;
  if (!existsSync(bundledMarker) || hasUnsafePathSymlink(bundledMarker)) return null;
  const archiveBase = join(cfgDir, "archived-plugins");
  if (hasUnsafePathSymlink(archiveBase)) return null;
  ensureDir(archiveBase, 0o755);
  let dst = join(archiveBase, "pstack-superseded-by-hstack");
  if (existsSync(dst)) dst = join(archiveBase, `pstack-superseded-by-hstack-${Date.now()}`);
  renameSync(extDir, dst);
  return dst;
}

export function runSetup(opts = {}) {
  const env = opts.env ?? process.env, srcRoot = resolve(opts.srcRoot ?? PLUGIN_ROOT), agyDst = agyPluginDir(env), dataDir = defaultDataDir(env);
  ensureDir(dataDir, 0o700);
  const hosts = detectHosts(env, { srcRoot, hosts: opts.hosts });
  const explicitHosts = Array.isArray(opts.hosts) ? opts.hosts : null;

  const shouldSyncAgy = Boolean(opts.forceAntigravity)
    || (explicitHosts ? explicitHosts.includes("antigravity") : (hosts.antigravity.present || (!hosts.claude.present && !hosts.pi.present)));
  if (shouldSyncAgy && !isSameRealPath(srcRoot, agyDst)) syncDir(srcRoot, agyDst);
  const absorbedExternalPstack = opts.absorbPstack && shouldSyncAgy
    ? absorbExternalAntigravityPstack(env)
    : null;

  const claudeSynced = hostSelected(explicitHosts, "claude", hosts.claude.present)
    ? hosts.claude.installs.map((p) => { syncDir(srcRoot, p); return p; })
    : [];
  if (claudeSynced.length) {
    try {
      const regPath = join(resolveClaudeConfigDir(env), "plugins", "installed_plugins.json");
      const srcVer = readJsonSafe(join(srcRoot, "plugin.json"), null)?.version;
      const reg = existsSync(regPath) && !isSymlink(regPath) ? readJsonSafe(regPath, null) : null;
      if (srcVer && reg?.plugins && typeof reg.plugins === "object") {
        let dirty = false;
        const syncedSet = new Set(claudeSynced.map((p) => resolve(p)));
        for (const [k, entries] of Object.entries(reg.plugins)) {
          if (!k.startsWith("hstack@") || !Array.isArray(entries)) continue;
          for (const e of entries) {
            if (typeof e?.installPath === "string" && syncedSet.has(resolve(e.installPath)) && e.version !== srcVer) {
              e.version = srcVer;
              dirty = true;
            }
          }
        }
        if (dirty) writeFileSync(regPath, JSON.stringify(reg, null, 2) + "\n", "utf8");
      }
    } catch {}
  }

  let piInstalled = false, piSkipped = false, piError = null;
  if (hostSelected(explicitHosts, "pi", hosts.pi.present)) {
    if (hosts.pi.declared) {
      piSkipped = true;
    } else if (hosts.pi.bin) {
      const r = spawnSync(hosts.pi.bin, ["install", srcRoot], {
        encoding: "utf8",
        timeout: 30_000,
        env: { ...env, PI_CODING_AGENT_DIR: hosts.pi.agentDir },
      });
      if (r.status === 0 && !r.error) piInstalled = true;
      else piError = (r.stderr || r.stdout || String(r.error ?? "pi install failed")).trim();
    } else {
      piError = "pi 실행 파일을 찾을 수 없습니다.";
    }
  }

  return {
    ok: !piError,
    action: "setup",
    source: srcRoot,
    antigravityDir: agyDst,
    antigravitySynced: shouldSyncAgy,
    absorbedExternalPstack,
    claudeSynced,
    pi: { present: hosts.pi.present, installed: piInstalled, skipped: piSkipped, source: hosts.pi.source || (piInstalled ? srcRoot : null), error: piError },
    dataDir,
  };
}

export function runUninstall(opts = {}) {
  const env = opts.env ?? process.env, root = resolve(opts.pluginRoot ?? PLUGIN_ROOT), agyDst = agyPluginDir(env);
  const hosts = detectHosts(env, { pluginRoot: root, hosts: opts.hosts });
  const explicitHosts = Array.isArray(opts.hosts) ? opts.hosts : null;

  let removed = false;
  if (hostSelected(explicitHosts, "antigravity", true) && !isSameRealPath(agyDst, root)) {
    if (isSymlink(agyDst)) { unlinkSync(agyDst); removed = true; }
    else if (hasUnsafePathSymlink(agyDst)) { removed = false; }
    else if (existsSync(agyDst)) { rmSync(agyDst, { recursive: true, force: true }); removed = true; }
  }

  let piRemoved = false, piError = null;
  if (hostSelected(explicitHosts, "pi", hosts.pi.present) && hosts.pi.declared) {
    if (hosts.pi.bin) {
      for (const src of hosts.pi.sources) {
        const r = spawnSync(hosts.pi.bin, ["remove", src], {
          encoding: "utf8",
          timeout: 30_000,
          env: { ...env, PI_CODING_AGENT_DIR: hosts.pi.agentDir },
        });
        if (r.status === 0 && !r.error) piRemoved = true;
        else { piError = (r.stderr || r.stdout || String(r.error ?? "pi remove failed")).trim(); break; }
      }
    } else {
      piError = "pi 실행 파일을 찾을 수 없습니다.";
    }
  }

  return {
    ok: !piError,
    action: "uninstall",
    antigravityDir: agyDst,
    removed,
    piRemoved,
    piError,
    claudeRemaining: hosts.claude.installs.length,
  };
}

function runD13PiExtensionProbe(root) {
  const entry = join(root, "pi", "index.js");
  if (!existsSync(entry)) return { ok: false, detail: "pi/index.js missing" };
  const probe = `
    import { pathToFileURL } from "node:url";
    const entryUrl = pathToFileURL(process.argv[1]).href;
    const mod = await import(entryUrl);
    const tools = [], commands = [], events = [];
    const pi = {
      on(ev) { events.push(ev); },
      registerTool(def) { if (def?.name) tools.push(def.name); },
      registerCommand(name) { commands.push(name); },
      appendEntry() {},
      sendMessage() {},
      getThinkingLevel() { return "medium"; },
    };
    const fn = typeof mod.default === "function" ? mod.default : null;
    if (!fn) { process.stdout.write(JSON.stringify({ ok: false, error: "no default export" })); process.exit(0); }
    await fn(pi);
    process.stdout.write(JSON.stringify({ ok: true, tools, commands, events }));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", probe, entry], {
    encoding: "utf8",
    timeout: 10_000,
    env: { HOME: tmpdir(), PATH: process.env.PATH, HSTACK_DATA_DIR: join(tmpdir(), "hstack-d13-probe") },
  });
  if (r.status !== 0 || r.error) return { ok: false, detail: `probe failed: ${(r.stderr || String(r.error)).slice(0, 160)}` };
  const parsed = safeParseJson(r.stdout.trim(), null);
  if (!parsed?.ok) return { ok: false, detail: parsed?.error || "invalid probe output" };
  const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  const toolsOk = same(parsed.tools, PI_RESERVED_NAMES.tools);
  const cmdsOk = same(parsed.commands, PI_RESERVED_NAMES.commands);
  const evsOk = same(parsed.events, PI_RESERVED_NAMES.events);
  const ok = toolsOk && cmdsOk && evsOk;
  return {
    ok,
    detail: ok
      ? `tools=${parsed.tools.length}, commands=${parsed.commands.length}, events=${parsed.events.length}`
      : `mismatch tools=${parsed.tools.join(",")} cmds=${parsed.commands.join(",")} events=${parsed.events.join(",")}`,
  };
}

function scanPstackPiNames(piAgentDir) {
  const { packages } = readPiPackagesList(piAgentDir);
  const pstackRoots = [];
  for (const src of packages) {
    if (!/pstack/i.test(src)) continue;
    const r = resolvePiPackageRoot(piAgentDir, src);
    if (r) pstackRoots.push(r);
  }
  if (!pstackRoots.length) return { found: false, conflicts: [] };

  const names = { tools: new Set(), commands: new Set(), sections: new Set(), skills: new Set() };
  for (const base of pstackRoots) {
    const piDirs = [join(base, "pi"), join(base, "plugins", "pstack", "pi")];
    for (const d of piDirs) {
      if (!existsSync(d) || isSymlink(d)) continue;
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (!e.isFile() || !/\.(?:ts|js|mjs)$/.test(e.name)) continue;
        const txt = openNoFollowRead(join(d, e.name), 512 * 1024);
        if (!txt) continue;
        for (const m of txt.matchAll(/registerTool\s*\(\s*\{[\s\S]{0,160}?name\s*:\s*["']([^"']+)["']/g)) names.tools.add(m[1]);
        for (const m of txt.matchAll(/registerCommand\s*\(\s*["']([^"']+)["']/g)) names.commands.add(m[1]);
        for (const m of txt.matchAll(/["'](pstack-[a-z0-9-]+)["']/g)) names.sections.add(m[1]);
      }
    }
    const skillDirs = [join(base, "skills"), join(base, "plugins", "pstack", "skills")];
    for (const sd of skillDirs) {
      if (!existsSync(sd) || isSymlink(sd)) continue;
      for (const e of readdirSync(sd, { withFileTypes: true })) {
        if (e.isDirectory()) names.skills.add(e.name);
      }
    }
  }
  const conflicts = [];
  for (const t of PI_RESERVED_NAMES.tools) if (names.tools.has(t)) conflicts.push(`tool:${t}`);
  for (const c of PI_RESERVED_NAMES.commands) if (names.commands.has(c)) conflicts.push(`command:${c}`);
  for (const s of PI_RESERVED_NAMES.sections) if (names.sections.has(s)) conflicts.push(`section:${s}`);
  for (const sk of ["ham-mode", "squad"]) if (names.skills.has(sk)) conflicts.push(`skill:${sk}`);
  return { found: true, conflicts };
}

function runL7PiCliVerify(root, env) {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-l7-"));
  const repo = join(tmp, "repo");
  const dDir = join(tmp, "data");
  const sessionFile = join(tmp, "pi-l7-session.jsonl");
  try {
    ensureDir(repo, 0o700);
    const git = (...a) => execFileSync("git", a, { cwd: repo, env: cleanGitEnv(env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "l7@example.test");
    git("config", "user.name", "L7");
    writeFileSync(join(repo, "app.mjs"), "export const v = 1;\n");
    writeFileSync(join(repo, "app.test.mjs"), 'import test from "node:test"; test("ok", () => {});\n');
    git("add", "-A");
    git("commit", "-qm", "init");
    writeFileSync(join(repo, "app.mjs"), "export const v = 2;\n");

    const piLines = [
      { type: "session", version: 3, id: "pi-l7-session", timestamp: new Date().toISOString(), cwd: repo },
      { type: "message", id: "l1", parentId: null, message: { role: "user", content: [{ type: "text", text: "app.mjs 수정 후 테스트 검증" }] } },
      {
        type: "message",
        id: "l2",
        parentId: "l1",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "tc-r", name: "read", arguments: { path: "app.mjs" } },
            { type: "toolCall", id: "tc-e", name: "edit", arguments: { path: "app.mjs", edits: [{ oldText: "v = 1", newText: "v = 2" }] } },
            { type: "toolCall", id: "tc-b", name: "bash", arguments: { command: "node --test app.test.mjs" } },
          ],
        },
      },
      { type: "message", id: "l3", parentId: "l2", message: { role: "toolResult", toolCallId: "tc-r", toolName: "read", content: [{ type: "text", text: "export const v = 1;" }], isError: false } },
      { type: "message", id: "l4", parentId: "l3", message: { role: "toolResult", toolCallId: "tc-e", toolName: "edit", content: [{ type: "text", text: "Edited app.mjs" }], isError: false } },
      { type: "message", id: "l5", parentId: "l4", message: { role: "toolResult", toolCallId: "tc-b", toolName: "bash", content: [{ type: "text", text: "ok 1 - ok" }], isError: false } },
    ];
    writeFileSync(sessionFile, piLines.map((o) => JSON.stringify(o)).join("\n") + "\n");

    const r = spawnSync(process.execPath, [
      join(root, "scripts", "mcp", "server.mjs"),
      "--cli", "verify",
      "--cwd", repo,
      "--data-dir", dDir,
      "--modified", "app.mjs",
      "--inspected", "app.mjs",
      "--verify-cmd", "node --test app.test.mjs",
      "--conversation-id", "pi-l7-session",
      "--transcript", sessionFile,
    ], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...env, HSTACK_HOST: "pi", HSTACK_DATA_DIR: dDir, HSTACK_NATIVE_BIN: "/dev/null", HSTACK_NO_DEFAULT_NATIVE_BIN: "1" },
    });
    const parsed = safeParseJson(r.stdout.trim(), null);
    const ok = r.status === 0 && parsed?.passed === true && Boolean(parsed?.treeOid);
    return { ok, detail: ok ? `treeOid=${String(parsed.treeOid).slice(0, 12)}` : `exit=${r.status} ${(r.stdout || r.stderr).slice(0, 160)}` };
  } catch (e) {
    return { ok: false, detail: String(e?.message ?? e) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function runDoctor(opts = {}) {
  const env = opts.env ?? process.env, root = resolve(opts.pluginRoot ?? PLUGIN_ROOT), agyDst = agyPluginDir(env), dataDir = defaultDataDir(env);
  const legacyTwoHost = isLegacyTwoHostSandbox(env, opts);
  const requireSet = new Set((Array.isArray(opts.requireHosts) ? opts.requireHosts : []).map((h) => String(h).trim().toLowerCase()).filter(Boolean));
  const hosts = detectHosts(env, { pluginRoot: root, hosts: opts.hosts, requireHosts: opts.requireHosts });

  const checks = [];
  const add = (id, statusOrBool, detail, host = "common") => {
    let status = typeof statusOrBool === "string" ? statusOrBool : (statusOrBool ? "pass" : "fail");
    if (status === "skip" && requireSet.has(host)) {
      status = "fail";
      detail = `${detail} (필수 호스트 ${host} 미설치)`;
    }
    checks.push({ id, host, status, ok: status !== "fail", detail });
  };

  // D0: 감지된 호스트가 1개 이상
  const detectedList = [
    ...(hosts.antigravity.present ? ["antigravity"] : []),
    ...(hosts.claude.present ? ["claude"] : []),
    ...(hosts.pi.present ? ["pi"] : []),
  ];
  add("D0_hosts_detected", detectedList.length > 0, detectedList.length ? `hosts: ${detectedList.join(", ")}` : "감지된 호스트 0개 (setup 실행 필요)", "common");

  // D1
  add("D1_node_version", Number(process.versions.node.split(".")[0]) >= 18, `Node ${process.versions.node}`, "common");

  // D2: 버전 일치 대상에 package.json 포함(4곳 매니페스트 + SERVER_INFO)
  const rootPkg = readJsonSafe(join(root, "package.json"), null);
  const pkg = readJsonSafe(join(root, "plugin.json"), null);
  const cPkg = readJsonSafe(join(root, ".claude-plugin", "plugin.json"), null);
  const mp = readJsonSafe(join(root, ".claude-plugin", "marketplace.json"), null);
  const sVer = /version:\s*"([^"]+)"/.exec(existsSync(join(root, "scripts/mcp/server.mjs")) ? readFileSync(join(root, "scripts/mcp/server.mjs"), "utf8") : "")?.[1] ?? "";
  const aTools = validateAgentFrontmatterTools(root);
  const cAgentsOk = Array.isArray(cPkg?.agents) && cPkg.agents.length > 0 && cPkg.agents.every((rel) => typeof rel === "string" && existsSync(join(root, rel)));
  const mpEntry = Array.isArray(mp?.plugins) ? mp.plugins.find((p) => p?.name === pkg?.name) : null;
  const mpVerOk = (!mpEntry?.version || mpEntry.version === pkg?.version) && (!mp?.metadata?.version || mp.metadata.version === pkg?.version);
  const agyAgentNames = existsSync(join(root, "agents")) ? readdirSync(join(root, "agents")).filter((f) => f.endsWith(".md")).sort() : [];
  const claudeAgentNames = existsSync(join(root, ".claude-plugin", "agents")) ? readdirSync(join(root, ".claude-plugin", "agents")).filter((f) => f.endsWith(".md")).sort() : [];
  const agentParityOk = agyAgentNames.length > 0 && agyAgentNames.join(",") === claudeAgentNames.join(",");
  const rootPkgVerOk = Boolean(rootPkg?.name && rootPkg?.version && rootPkg.version === pkg?.version);
  const mOk = Boolean(pkg?.name && cPkg?.name && pkg.version && pkg.version === cPkg.version && pkg.version === sVer && rootPkgVerOk && mp?.name?.trim() && mpEntry && mpVerOk && aTools.ok && cAgentsOk && agentParityOk);
  add("D2_plugin_manifest", mOk, mOk ? `${pkg.name}@${pkg.version}` : (!aTools.ok ? `agent tools invalid: ${aTools.issues.join("; ")}` : (!rootPkgVerOk ? `package.json version mismatch (${rootPkg?.version} vs ${pkg?.version})` : (!cAgentsOk ? "claude manifest agents missing" : "manifest mismatch"))), "common");

  // D3: Antigravity + Claude hooks + Pi package manifest(의존성 0개)
  const ah = readJsonSafe(join(root, "hooks.json"), null), ch = readJsonSafe(join(root, ".claude-plugin", "hooks.json"), null);
  const piExtOk = Array.isArray(rootPkg?.pi?.extensions) && rootPkg.pi.extensions.length > 0 && rootPkg.pi.extensions.every((rel) => existsSync(join(root, rel)));
  const piSkillOk = Array.isArray(rootPkg?.pi?.skills) && rootPkg.pi.skills.length > 0 && rootPkg.pi.skills.every((rel) => existsSync(join(root, rel)));
  const zeroDepsOk = rootPkg !== null && !("dependencies" in rootPkg) && !("peerDependencies" in rootPkg) && !("devDependencies" in rootPkg);
  const d3Ok = Boolean(ah?.["hstack-guard"]?.SessionStart && ah?.["hstack-guard"]?.PreToolUse && ah?.["hstack-guard"]?.Stop && ch?.hooks?.SessionStart && ch?.hooks?.PreToolUse && ch?.hooks?.Stop && piExtOk && piSkillOk && zeroDepsOk);
  add("D3_hooks_manifests", d3Ok, d3Ok ? "Antigravity + Claude hooks + Pi manifest (0 deps)" : `manifest check failed (piExt=${piExtOk}, piSkill=${piSkillOk}, zeroDeps=${zeroDepsOk})`, "common");

  // D4
  const mc = readJsonSafe(join(root, "mcp_config.json"), null), cm = readJsonSafe(join(root, ".claude-plugin", "mcp.json"), null);
  add("D4_mcp_config", Boolean(mc?.mcpServers?.gate && cm?.mcpServers?.gate), "MCP config valid", "common");

  // D5: 진입점에 pi/index.js 및 신규 모듈 포함
  const req = [
    "pi/index.js", "scripts/hooks/pi.mjs", "scripts/hooks/pi-agent.mjs", "scripts/host/pi-transcript.mjs",
    "scripts/session-start.mjs", "scripts/prompt-router.mjs", "scripts/pre-tool-use.mjs", "scripts/pre-tool-gate.mjs",
    "scripts/post-invocation.mjs", "scripts/stop.mjs", "scripts/hooks/entry.mjs", "scripts/hooks/claude.mjs", "scripts/mcp/server.mjs",
    "scripts/loop2/runner.mjs", "scripts/ulw/control.mjs", "scripts/ulw/review.mjs", "scripts/ulw/criteria.mjs",
    "scripts/ulw/router.mjs", "scripts/ulw/worktree.mjs", "scripts/ulw/runners.mjs", "scripts/ulw/library.mjs", "scripts/ulw/engine.mjs",
    "scripts/governance/builtin-subagent.mjs", "scripts/pstack/catalog.mjs", "scripts/pstack/router.mjs", "scripts/pstack/sync.mjs",
    "scripts/setup.mjs",
  ];
  const miss = req.filter((p) => !existsSync(join(root, p)));
  add("D5_entrypoints", !miss.length, miss.length ? `missing: ${miss.join(",")}` : `${req.length} entrypoints ok`, "common");

  // D6: scripts/ + pi/ 구문 검사
  const targets = [...collectMjs(join(root, "scripts"), root), ...collectMjs(join(root, "pi"), root)];
  const { syntaxBad } = checkMjsSyntaxBatch(root, targets.length ? targets : req);
  add("D6_syntax_check", !syntaxBad.length, syntaxBad.length ? `syntax error: ${syntaxBad.join(",")}` : `${targets.length} modules ok`, "common");

  // D7: 호스트별 설치 동기화 판정 (D7_agy_installed ID 하위 호환 유지)
  const srcH = manifestHashes(root), allowedTop = new Set(SYNC_ITEMS.filter((it) => existsSync(join(root, it)) && !isSymlink(join(root, it))));
  const agyOk = existsSync(join(agyDst, "scripts", "prompt-router.mjs")) && !isSymlink(agyDst) && (resolve(root) === resolve(agyDst) || matchManifest(srcH, agyDst, allowedTop));
  const { valid: cValid, broken: cBroken } = inspectClaudeInstalls(env);
  const claudeOk = !cBroken.length && cValid.length > 0 && cValid.every((p) => resolve(root) === resolve(p) || matchManifest(srcH, p, allowedTop));
  const piRoot = hosts.pi.resolvedRoot;
  const piPkg = piRoot ? readJsonSafe(join(piRoot, "package.json"), null) : null;
  const realOrSelf = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const piIsCheckout = Boolean(piRoot && realOrSelf(piRoot) === realOrSelf(root));
  const piOk = Boolean(hosts.pi.present && hosts.pi.declared && piRoot && (piIsCheckout || matchManifest(srcH, piRoot, null)));

  const anyHostInstalled = agyOk || claudeOk || piOk;
  if (hosts.antigravity.present || resolve(root) === resolve(agyDst)) {
    add("D7_agy_installed", agyOk ? "pass" : "fail", agyOk ? agyDst : `missing or drifted: ${agyDst}`, "antigravity");
  } else if (!anyHostInstalled) {
    // 어느 호스트에도 유효 설치본이 없을 때 기존 테스트(d7.ok === false)와 거짓 통과 금지 동시 보장
    add("D7_agy_installed", "fail", `no host installation synced: ${agyDst}`, "antigravity");
  } else {
    add("D7_agy_installed", "skip", "antigravity 미설치", "antigravity");
  }

  if (hosts.claude.present) {
    if (cValid.length === 0 && !cBroken.length) {
      add("D7_claude_installed", "fail", "Claude 설정 폴더가 있으나 hstack 플러그인 미등록", "claude");
    } else {
      add("D7_claude_installed", claudeOk ? "pass" : "fail", claudeOk ? `claude: ${cValid.join(",")}` : "claude-cache missing or drifted", "claude");
    }
  } else {
    add("D7_claude_installed", "skip", "claude 미설치", "claude");
  }

  if (hosts.pi.present) {
    if (!hosts.pi.declared) {
      add("D7_pi_installed", "fail", "Pi에 hstack 패키지가 선언되지 않음 (node scripts/setup.mjs setup 실행 필요)", "pi");
    } else if (hosts.pi.sources.length > 1) {
      add("D7_pi_installed", "fail", `Pi에 hstack이 ${hosts.pi.sources.length}번 선언되어 도구 이름 충돌로 pi가 시작되지 않음: ${hosts.pi.sources.join(", ")} (하나만 남기고 pi remove <출처> 실행)`, "pi");
    } else if (!piOk) {
      add("D7_pi_installed", "fail", `Pi 설치본 내용이 체크아웃과 다름: ${piRoot ?? hosts.pi.source} (Pi 패키지 ${piPkg?.version ?? "unknown"}, 체크아웃 ${rootPkg?.version ?? "unknown"}; pi update 또는 setup 재실행 필요)`, "pi");
    } else {
      add("D7_pi_installed", "pass", `pi: ${hosts.pi.source} (${piPkg?.version ?? "unknown"}, ${piIsCheckout ? "체크아웃 직접 참조" : "내용 일치"})`, "pi");
    }
  } else {
    add("D7_pi_installed", "skip", "pi 미설치", "pi");
  }

  // D8
  let dSafe = false;
  const dLink = hasUnsafePathSymlink(dataDir);
  if (!dLink) {
    try {
      if (existsSync(dataDir)) {
        const st = lstatSync(dataDir), mcDir = join(dataDir, "mcp-context");
        dSafe = st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o002) === 0 && (!existsSync(mcDir) || (!isSymlink(mcDir) && lstatSync(mcDir).isDirectory() && (lstatSync(mcDir).mode & 0o077) === 0));
      } else {
        let cur = dirname(resolve(dataDir)); while (cur !== dirname(cur) && !existsSync(cur)) cur = dirname(cur);
        const st = lstatSync(cur); dSafe = st.isDirectory() && !st.isSymbolicLink() && ((st.mode & 0o002) === 0 || (st.mode & 0o1000) !== 0);
      }
    } catch { dSafe = false; }
  }
  add("D8_data_dir_safe", dSafe, dLink ? `심볼릭 링크 경로 포함: ${dataDir}` : dataDir, "common");

  // D9, D10
  add("D9_router_probe", String(handlePreInvocation({ prompt: "[hstack:doctor-probe]", cwd: root }, { dataDir })?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").includes("[hstack:doctor-ok]"), "PreInvocation probe", "common");
  const tNames = (createMcpServerHandler({ cwd: root, dataDir }).handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })?.result?.tools ?? []).map((t) => t.name);
  add("D10_mcp_tools", ["verify_completion", "manage_handoff", "manage_squad", "manage_ulw"].every((t) => tNames.includes(t)), tNames.join(","), "common");

  // D11: Claude 없으면 skip (레거시 2호스트 샌드박스는 기존 동작 유지)
  if (hosts.claude.present || legacyTwoHost) {
    const cProbe = spawnSync(process.execPath, [join(root, "scripts/hooks/entry.mjs"), "claude", "UserPromptSubmit"], { input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "doc", cwd: root, prompt: "[hstack:doctor-probe]" }), encoding: "utf8", env: { ...env, HSTACK_DATA_DIR: dataDir } });
    add("D11_claude_hook_cli", String(safeParseJson(cProbe.stdout, {})?.hookSpecificOutput?.additionalContext ?? "").includes("[hstack:doctor-ok]"), "Claude hook CLI probe", "claude");
  } else {
    add("D11_claude_hook_cli", "skip", "claude 미설치", "claude");
  }

  // D12
  const ulwDoctor = inspectUlwReadiness({ env, root });
  add("D12_ulw_readiness", ulwDoctor.ok, `models=${ulwDoctor.fiveModels.length}, runners=${ulwDoctor.availableRunnerCount}/4, genius=${ulwDoctor.geniusHarness.available}, pstack=${ulwDoctor.pstackSheets.presentCount}/4`, "common");

  // D13: 가짜 pi 객체로 pi/index.js 실행 검증 (Pi 미설치 환경에서도 모델 호출 0회로 실행)
  const d13 = runD13PiExtensionProbe(root);
  add("D13_pi_extension_contract", d13.ok, d13.detail, "common");

  // D14: pstack Pi 패키지 공존 이름 충돌 0건 검증
  if (hosts.pi.present) {
    const pstackScan = scanPstackPiNames(hosts.pi.agentDir);
    if (pstackScan.found) {
      add("D14_pi_pstack_coexistence", pstackScan.conflicts.length === 0, pstackScan.conflicts.length ? `conflicts: ${pstackScan.conflicts.join(", ")}` : "pstack name conflicts: 0", "pi");
    } else {
      add("D14_pi_pstack_coexistence", "skip", "pstack Pi 패키지 미설치", "pi");
    }
  } else {
    add("D14_pi_pstack_coexistence", "skip", "pi 미설치", "pi");
  }

  // --live 점검 (L1~L7)
  if (opts.live) {
    const l1 = spawnSync(process.execPath, [join(root, "scripts/hooks/entry.mjs"), "agy", "prompt-router"], { cwd: root, input: JSON.stringify({ prompt: "[hstack:doctor-probe]", cwd: root }), encoding: "utf8", env: { ...env, HSTACK_DATA_DIR: dataDir } });
    add("L1_agy_hook_spawn", l1.status === 0 && l1.stdout.includes("[hstack:doctor-ok]"), `exit=${l1.status}`, "common");
    const l2 = spawnSync(process.execPath, [join(root, "scripts/mcp/server.mjs"), "--cli", "handoff", "list", "--cwd", root], { encoding: "utf8", env: { ...env, HSTACK_DATA_DIR: dataDir } });
    add("L2_handoff_cli_spawn", l2.status === 0 && l2.stdout.includes("snapshots"), `exit=${l2.status}`, "common");
    const l3 = spawnSync(process.execPath, [join(root, "scripts/mcp/server.mjs")], { input: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n", encoding: "utf8" });
    add("L3_mcp_stdio_spawn", l3.status === 0 && l3.stdout.includes("verify_completion") && l3.stdout.includes("manage_squad") && l3.stdout.includes("manage_ulw"), `exit=${l3.status}`, "common");
    let gOk = false; try { execFileSync("git", ["--version"], { stdio: "ignore" }); gOk = true; } catch {}
    add("L4_git_available", gOk, gOk ? "git ok" : "git missing", "common");
    const l5 = spawnSync(process.execPath, [join(root, "scripts/mcp/server.mjs"), "--cli", "squad", "runners", "--no-quota-guard", "--cwd", root], { encoding: "utf8", env: { ...env, HSTACK_DATA_DIR: dataDir } });
    add("L5_ulw_cli_spawn", l5.status === 0 && l5.stdout.includes("gpt-6.3-astra"), `exit=${l5.status}`, "common");

    if (hosts.pi.present && hosts.pi.bin) {
      const l6 = spawnSync(hosts.pi.bin, ["-e", root, "--mode", "rpc", "--no-session"], {
        input: JSON.stringify({ id: "l6", type: "get_commands" }) + "\n",
        encoding: "utf8",
        timeout: 15_000,
        env: { ...env, PI_CODING_AGENT_DIR: hosts.pi.agentDir, HSTACK_HOST: "pi" },
      });
      const l6Resp = String(l6.stdout ?? "").split(/\r?\n/).map((l) => safeParseJson(l, null)).find((j) => j?.id === "l6");
      const l6HasHstack = Boolean(l6Resp?.success && (l6Resp.data?.commands ?? []).some((c) => c?.name === "hstack"));
      add("L6_pi_rpc_commands", l6HasHstack, l6HasHstack ? "hstack command visible via pi rpc" : `exit=${l6.status} ${(l6.stderr || l6.stdout).slice(0, 120)}`, "pi");

      const l7 = runL7PiCliVerify(root, env);
      add("L7_pi_cli_verify", l7.ok, l7.detail, "pi");
    } else {
      add("L6_pi_rpc_commands", "skip", "pi 미설치", "pi");
      add("L7_pi_cli_verify", "skip", "pi 미설치", "pi");
    }
  }

  const nativeDoctor = runNativeDoctor({ root: opts.cwd ?? root, env });
  const passedCount = checks.filter((c) => c.status === "pass").length;
  const failedCount = checks.filter((c) => c.status === "fail").length;
  const skippedCount = checks.filter((c) => c.status === "skip").length;
  const summary = `통과 ${passedCount}, 실패 ${failedCount}, 건너뜀 ${skippedCount}(호스트 미설치)`;

  // 레거시 v0.1.0 2호스트 샌드박스 호출(test/setup-and-fault.test.mjs 42~49행) 호환 카운터 유지
  const coreIds = opts.live ? LEGACY_CORE_LIVE_IDS : LEGACY_CORE_STATIC_IDS;
  const legacyCoreChecks = checks.filter((c) => coreIds.has(c.id));
  const legacyPassed = legacyCoreChecks.filter((c) => c.ok).length;

  return {
    ok: failedCount === 0,
    action: "doctor",
    hosts,
    passed: legacyTwoHost ? legacyPassed : passedCount,
    failed: failedCount,
    skipped: skippedCount,
    total: legacyTwoHost ? legacyCoreChecks.length : checks.length,
    passedCount,
    failedCount,
    skippedCount,
    allTotal: checks.length,
    summary,
    checks,
    nativeDoctor,
    ulwDoctor,
  };
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2), sub = args[0] || "doctor", ci = args.indexOf("--cwd");
  const requireHosts = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--require-host" && args[i + 1]) { requireHosts.push(args[++i]); }
  }
  let res;
  try {
    if (sub === "setup") res = runSetup({ absorbPstack: args.includes("--absorb-pstack") });
    else if (sub === "uninstall") res = runUninstall();
    else if (sub === "doctor") res = runDoctor({ live: args.includes("--live"), ...(requireHosts.length ? { requireHosts } : {}), ...(ci >= 0 && args[ci + 1] ? { cwd: resolve(args[ci + 1]) } : {}) });
    else res = { ok: false, action: sub, error: `지원하지 않는 서브커맨드: ${sub}` };
  } catch (e) { res = { ok: false, action: sub, error: String(e?.message ?? e) }; }
  process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  process.exit(res.ok ? 0 : 1);
}
