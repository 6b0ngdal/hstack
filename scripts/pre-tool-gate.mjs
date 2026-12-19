// 계층 3 훅: PreToolUse 게이트 (1회용 MCP 컨텍스트 주입, 기준선/검증 트리 기록, 파괴적 편집 서킷브레이커, 선제 핸드오프)
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  defaultDataDir, isMainModule, normalizeRelPath, openNoFollowRead, readJsonSafe, resolveGitRootFast, resolvePathRealOrMissing, runGit, runHookCli,
  sha256, writeJsonAtomic,
} from "./core/io.mjs";
import {
  extractFilePathsFromToolArgs, extractWriteOperations, formatPreToolResponse, HOSTS, issueMcpContext,
  normalizeHookInput, queueAgyContext, resolveToolArgBaseDir, shortMcpToolName,
} from "./host/host.mjs";
import { ALL_HSTACK_MCP_TOOLS, HANDOFF_TOOL_NAMES, isExemptDocOrAssetPath, isSquadOffAllowedAction, resolveEffectiveSquadMode, RUN_CHECKS_TOOL_NAMES, squadCliAction, SHELL_TOOL_NAMES, ULW_TOOL_NAMES, WRITE_TOOL_NAMES } from "./governance/constants.mjs";
import { classifyCommand, isShellWriteCommand, isStrictlyReadOnlyShell, loadProjectConfig, readTurnLedger, shellTouchesOutsideOnly, splitShellSegments, tokenizeShellSegment } from "./governance/fact-ledger.mjs";
import { detectDestructiveEdit, isSensitivePath } from "./governance/decide-gate.mjs";
import { readSessionState, saveHandoffSnapshot, updateSessionState } from "./governance/handoff-store.mjs";
import {
  computeWorktreeFingerprint, ensureTurnBaseline, filterGitIgnoredFiles, recordIgnoredWriteBaseline, recordSessionWrites, recordVerifyTree,
  resolveGitPathsAndHead, resolveGitTopFast,
} from "./governance/tree-receipt.mjs";
import { hashFileSha256, isAuditOrBugHuntPrompt, isTestFilePath, loadTreeSeal } from "./loop2/scope.mjs";
import { checkUiLabelsForInput } from "./pre-tool-use.mjs";
import { guardBuiltinSubagentCall } from "./governance/builtin-subagent.mjs";

const AUTO_HANDOFF_TOKENS = 150_000;
const RELAY_TOKENS = 380_000;
const VIRTUAL_FS_RE = /^\/(?:dev|proc|sys)(?:\/|$)/;

function nearestDir(p, fallback = null) {
  let cur = resolve(p);
  for (let i = 0; i < 64; i++) {
    try { if (existsSync(cur)) { const r = realpathSync(cur); return statSync(r).isDirectory() ? r : dirname(r); } } catch {}
    const par = dirname(cur);
    if (par === cur) break;
    cur = par;
  }
  return fallback ? resolve(fallback) : null;
}
function gitDirCand(raw, base) {
  const t = typeof raw === "string" ? raw.trim() : "";
  if (!t || VIRTUAL_FS_RE.test(t)) return null;
  const ex = nearestDir(resolve(base, t));
  if (!ex) return null;
  if (basename(ex) === ".git") { const p = dirname(ex); return resolveGitRootFast(p) || p; }
  return resolveGitRootFast(ex) || null;
}
const isRelCand = (tok, base) => Boolean(tok && !tok.startsWith("-") && !tok.includes("://") && tok.includes("/") && (tok.startsWith("./") || tok.startsWith("../") || existsSync(resolve(base, tok)) || existsSync(dirname(resolve(base, tok)))));

function walkShellSegments(cmd, initBase, onSeg) {
  let curBase = resolve(initBase);
  const stack = [];
  for (const rawSeg of splitShellSegments(String(cmd ?? ""))) {
    const opens = (/^\(+/.exec(rawSeg)?.[0] ?? "").length, closes = (/\)+$/.exec(rawSeg)?.[0] ?? "").length;
    for (let i = 0; i < opens; i++) stack.push(curBase);
    const tokens = tokenizeShellSegment(rawSeg.replace(/^\(+/, "").replace(/\)+$/, "").trim());
    if (tokens.length) {
      let idx = 0; const env = [];
      while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) { const eq = tokens[idx].indexOf("="); env.push([tokens[idx].slice(0, eq), tokens[idx].slice(eq + 1)]); idx++; }
      let cdNext = null;
      if (tokens[idx] === "cd" && tokens[idx + 1]) {
        const next = resolve(curBase, tokens[idx + 1]);
        try { if (existsSync(next) && statSync(next).isDirectory()) { cdNext = next; curBase = next; } } catch {}
      }
      onSeg({ tokens, idx, env, curBase, isCd: tokens[idx] === "cd", cdNext });
    }
    for (let i = 0; i < closes; i++) if (stack.length) curBase = stack.pop();
  }
}
function shellDirs(cmd, baseCwd) {
  const dirs = new Set(), gitDirs = new Set();
  walkShellSegments(cmd, baseCwd, ({ tokens, idx, env, curBase, isCd, cdNext }) => {
    const add = (p, g = false) => { const r = gitDirCand(p, curBase); if (r) { dirs.add(r); if (g) gitDirs.add(r); } };
    for (const [k, v] of env) { if (k === "GIT_WORK_TREE" || k === "GIT_DIR") add(v, true); else if ((v.startsWith("/") && !v.startsWith("//")) || isRelCand(v, curBase)) add(v); }
    if (isCd) { if (cdNext) dirs.add(cdNext); return; }
    if (idx >= tokens.length) return;
    const isGit = tokens[idx] === "git" || tokens[idx].endsWith("/git");
    for (let i = idx; i < tokens.length; i++) {
      const t = tokens[i];
      if (i > idx && isGit) {
        if ((t === "-C" || t === "--git-dir" || t === "--work-tree") && tokens[i + 1]) { add(tokens[++i], true); continue; }
        if (t.startsWith("-C") && t.length > 2) { add(t.slice(2), true); continue; }
        if (t.startsWith("--git-dir=")) { add(t.slice(10), true); continue; }
        if (t.startsWith("--work-tree=")) { add(t.slice(12), true); continue; }
      }
      const rm = /^(?:\d*>>?|<|&>>?)(.+)$/.exec(t), pt = rm ? rm[1] : t;
      if (i === idx && !rm) continue;
      if ((pt.startsWith("/") && !pt.startsWith("//")) || isRelCand(pt, curBase)) add(pt);
      else if (t.startsWith("-") && t.includes("=")) { const v = t.slice(t.indexOf("=") + 1); if ((v.startsWith("/") && !v.startsWith("//")) || isRelCand(v, curBase)) add(v); }
    }
  });
  return { dirs: [...dirs], gitDirs: [...gitDirs] };
}
function firstCdCwd(baseCwd, cmd) {
  const toks = tokenizeShellSegment((splitShellSegments(String(cmd ?? ""))[0] ?? "").replace(/^\(+/, "").replace(/\)+$/, "").trim());
  if (toks[0] !== "cd" || !toks[1]) return baseCwd;
  const t = resolve(baseCwd, toks[1]);
  try { return existsSync(t) && statSync(t).isDirectory() ? t : baseCwd; } catch { return baseCwd; }
}
function resolveShellCwds(toolName, args, baseCwd) {
  const argBase = resolveToolArgBaseDir(args, baseCwd) || resolve(baseCwd);
  const items = RUN_CHECKS_TOOL_NAMES.has(toolName) && Array.isArray(args?.commands)
    ? args.commands.map((c) => ({ cmd: String(c?.command ?? ""), base: typeof c?.cwd === "string" && c.cwd.trim() ? resolve(argBase, c.cwd.trim()) : argBase }))
    : [{ cmd: String(args?.CommandLine ?? args?.command ?? ""), base: argBase }];
  const bSet = new Set(), vSet = new Set();
  for (const { cmd, base } of items) {
    const ro = isStrictlyReadOnlyShell(cmd), eff = firstCdCwd(base, cmd);
    bSet.add(ro ? base : eff);
    const extra = ro ? { dirs: [], gitDirs: [] } : shellDirs(cmd, base);
    for (const d of extra.dirs) bSet.add(d);
    if (classifyCommand(cmd) === "verification") { vSet.add(eff); for (const d of extra.gitDirs) vSet.add(d); }
  }
  if (!bSet.size) bSet.add(argBase);
  return { baselineCwds: [...bSet], verifyCwds: [...vSet], isVerifyCall: vSet.size > 0, items };
}
function recordIgnoredBatch(baselineKey, byRepo, dataDir) {
  const entries = [];
  for (const [gitRoot, map] of byRepo.entries()) {
    for (const rel of filterGitIgnoredFiles(gitRoot, [...map.keys()])) { const e = map.get(rel); if (e) entries.push(e); }
  }
  if (entries.length) recordIgnoredWriteBaseline(baselineKey, entries, dataDir);
}
// 셸 쓰기 대상 판정: 쓰기 연산자(리다이렉트, sed/perl/awk 제자리 편집, tee, rm, mv, cp/install/ln/rsync 대상, dd of=, git 경로 쓰기,
// 패치, xargs/find 쓰기 명령, 인라인 인터프리터 쓰기)의 대상만 모은다. 경로를 언급만 하는 읽기·빌드 명령은 대상이 없다.
const NULL_SINK_RE = /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/;
const PWD_RE = /^(?:\$PWD|\$\{PWD\}|~\+)(?=\/|$)/;
const SHELL_RE = /^(?:ba|da|z|k|a)?sh$/;
const INTERP_RE = /^(?:python[\d.]*|node(?:js)?|bun|ruby|perl|php)$/;
const INLINE_WRITE_RE = /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|unlinkSync|rmSync|rmdirSync|renameSync|truncateSync|copyFileSync|cpSync|symlinkSync|chmodSync|write_text|write_bytes|sysopen|unlink)\b|\b(?:fs|fsp|promises|os|shutil)\.(?:rm|rmdir|rename|replace|remove|removedirs|truncate|copy\w*|move|cp|symlink|chmod|rmtree)\s*\(|\.(?:touch|rmdir)\s*\(|\bopen(?:Sync)?\s*\([^)]*,\s*['"][^'"]*[wax+]|\bopen\s*\(\s*\w+\s*,\s*['"]\s*(?:\+?>|\+<)|\bFile\.(?:write|delete)\b/;
const KEYWORDS = new Set(["if", "then", "do", "else", "elif", "while", "until", "!", "{", "}"]);
const WRAPPERS = {
  command: {}, builtin: {}, exec: { takes: "a" }, nohup: {}, setsid: {}, chronic: {}, doas: { takes: "uC" }, ionice: { takes: "cnp" },
  time: { takes: "fo", long: ["format", "output"] }, nice: { takes: "n", long: ["adjustment"] }, timeout: { takes: "sk", long: ["signal", "kill-after"], skip: 1 },
  stdbuf: { takes: "ioe", long: ["input", "output", "error"] }, sudo: { takes: "ugCDhpTrtU", long: ["user", "group", "chdir", "host", "prompt", "role", "type", "other-user", "close-from", "command-timeout"] },
};
function parseArgs(args, { takes = "", attached = "", digits = "", long = [], stop = false } = {}) {
  const pos = [], flags = new Set(), vals = {};
  const put = (k, v) => { (vals[k] ??= []).push(v ?? ""); flags.add(k); };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { pos.push(...args.slice(i + 1)); break; }
    if (a === "-" || !a.startsWith("-")) { if (stop) { pos.push(...args.slice(i)); break; } pos.push(a); continue; }
    if (a.startsWith("--")) { const eq = a.indexOf("="), name = eq < 0 ? a.slice(2) : a.slice(2, eq); if (eq >= 0) put(name, a.slice(eq + 1)); else if (long.includes(name)) put(name, args[++i]); else flags.add(name); continue; }
    for (let j = 1; j < a.length; j++) {
      const c = a[j]; flags.add(c);
      if (takes.includes(c)) { put(c, j + 1 < a.length ? a.slice(j + 1) : args[++i]); break; }
      if (attached.includes(c)) { put(c, a.slice(j + 1)); break; }
      if (digits.includes(c)) { const m = /^\d*/.exec(a.slice(j + 1))[0]; put(c, m); j += m.length; }
    }
  }
  return { pos, flags, vals, val: (...ks) => ks.flatMap((k) => vals[k] ?? []) };
}
function subEnd(s, i) {
  if (s[i] === "`") { for (let j = i + 1; j < s.length; j++) { if (s[j] === "\\") j++; else if (s[j] === "`") return j; } return s.length - 1; }
  let depth = 0, q = "";
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (q) { if (c === q) q = ""; else if (c === "\\" && q === '"') j++; continue; }
    if (c === "'" || c === '"') q = c;
    else if (c === "\\") j++;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return j;
  }
  return s.length - 1;
}
function parenBalance(s) {
  let o = 0, c = 0, q = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === q) q = ""; else if (ch === "\\" && q === '"') i++; continue; }
    if (ch === "'" || ch === '"') q = ch;
    else if (ch === "\\") i++;
    else if ((ch === "$" && s[i + 1] === "(") || ch === "`") i = subEnd(s, i);
    else if (ch === "(") o++;
    else if (ch === ")") c++;
  }
  return c - o;
}
function stripHeredocs(cmd) {
  const out = []; let term = null, tabs = false;
  for (const l of cmd.split("\n")) {
    if (term !== null) { if ((tabs ? l.replace(/^\t+/, "") : l) === term) term = null; continue; }
    out.push(l);
    const m = /<<(-?)\s*(['"]?)([A-Za-z0-9_]+)\2/.exec(l.replace(/<<</g, "   "));
    if (m) { term = m[3]; tabs = m[1] === "-"; }
  }
  return out.join("\n");
}
function shellPipelines(cmd) {
  const lines = [[]]; let cur = "", q = "";
  const cut = (newLine) => { if (cur.trim()) lines.at(-1).push(cur.trim()); cur = ""; if (newLine && lines.at(-1).length) lines.push([]); };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i], nx = cmd[i + 1], pv = cmd[i - 1];
    if (q === "'") { cur += ch; if (ch === "'") q = ""; continue; }
    if ((ch === "$" && nx === "(") || ch === "`") { const e = subEnd(cmd, i); cur += cmd.slice(i, e + 1); i = e; continue; }
    if (q) { cur += ch; if (ch === "\\" && nx !== undefined) cur += cmd[++i]; else if (ch === q) q = ""; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === "\\" && nx !== undefined) { cur += ch + cmd[++i]; continue; }
    if (ch === "#" && (!cur.trim() || /\s/.test(pv ?? " "))) { while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++; continue; }
    if ((ch === "&" && nx === "&") || (ch === "|" && nx === "|")) { cut(true); i++; continue; }
    if (ch === ";" || ch === "\n" || (ch === "&" && nx !== ">" && pv !== ">" && pv !== "<")) { cut(true); continue; }
    if (ch === "|" && pv !== ">") { cut(false); continue; }
    cur += ch;
  }
  cut(false);
  return lines.filter((l) => l.length);
}
function stageWords(stage) {
  const words = [], outs = [], ins = [], here = [], subs = [];
  let cur = "", q = "", inTok = false, pend = null;
  const flush = () => {
    if (inTok) { const dst = pend === ">" ? outs : pend === "<" ? ins : pend === "<<<" ? here : pend === "<<" ? null : words; if (dst) dst.push(cur); pend = null; }
    cur = ""; inTok = false;
  };
  for (let i = 0; i < stage.length; i++) {
    const ch = stage[i];
    if (q === "'") { if (ch === "'") q = ""; else cur += ch; continue; }
    if ((ch === "$" && stage[i + 1] === "(") || ch === "`") { const e = subEnd(stage, i); subs.push(stage.slice(i + (ch === "`" ? 1 : 2), e)); cur += stage.slice(i, e + 1); inTok = true; i = e; continue; }
    if (q === '"') { if (ch === '"') q = ""; else if (ch === "\\" && /[\\"$`\n]/.test(stage[i + 1] ?? "")) cur += stage[++i]; else cur += ch; continue; }
    if (ch === "'" || ch === '"') { q = ch; inTok = true; continue; }
    if (ch === "\\" && i + 1 < stage.length) { cur += stage[++i]; inTok = true; continue; }
    if (ch === ">" || ch === "<" || (ch === "&" && stage[i + 1] === ">")) {
      if (/^(?:\d+|\{[A-Za-z_]\w*\})$/.test(cur)) { cur = ""; inTok = false; } else flush();
      let op = ch;
      while (i + 1 < stage.length && /[<>&|]/.test(stage[i + 1])) op += stage[++i];
      if (/[<>]&$/.test(op) && /[\d-]/.test(stage[i + 1] ?? "")) { while (/[\d-]/.test(stage[i + 1] ?? "")) i++; continue; }
      pend = op.startsWith("<<<") ? "<<<" : op.startsWith("<<") ? "<<" : op.includes(">") ? ">" : "<";
      continue;
    }
    if (/\s/.test(ch)) { flush(); continue; }
    cur += ch; inTok = true;
  }
  flush();
  return { words, outs, ins, here, subs };
}
function expandBraces(s, n = 0) {
  if (n > 8) return [s];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "{") continue;
    let depth = 0, last = i + 1; const parts = [];
    for (let j = i; j < s.length; j++) {
      if (s[j] === "{") depth++;
      else if (s[j] === "," && depth === 1) { parts.push(s.slice(last, j)); last = j + 1; }
      else if (s[j] === "}" && --depth === 0) {
        parts.push(s.slice(last, j));
        let alts = parts.length > 1 ? parts : null;
        const r = parts.length === 1 && /^(-?\d+)\.\.(-?\d+)$/.exec(parts[0]);
        if (r) { const [a, b] = [Number(r[1]), Number(r[2])], st = a <= b ? 1 : -1; alts = []; for (let k = a; alts.length < 256; k += st) { alts.push(String(k)); if (k === b) break; } }
        if (alts) return alts.flatMap((alt) => expandBraces(s.slice(0, i) + alt + s.slice(j + 1), n + 1)).slice(0, 512);
        break;
      }
    }
  }
  return [s];
}
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const safeCharClass = (p) => { const cls = p.replace(/^\[!/, "[^"); try { new RegExp(cls); return cls; } catch { return escapeRegex(p); } };
const globRe = (abs) => new RegExp(`^${abs.split(/(\*\*\/|\*\*|\*|\?|\[!?[^\]]*\])/).map((p, i) => (i % 2 ? (p === "**/" ? "(?:.*/)?" : p === "**" ? ".*" : p === "*" ? "[^/]*" : p === "?" ? "[^/]" : safeCharClass(p)) : escapeRegex(p))).join("")}$`);
const nameRe = (p, ci) => new RegExp(`^${p.split(/(\*|\?|\[!?[^\]]*\])/).map((x, i) => (i % 2 ? (x === "*" ? ".*" : x === "?" ? "." : safeCharClass(x)) : escapeRegex(x))).join("")}$`, ci ? "i" : "");
function readSmall(abs) { try { return openNoFollowRead(abs, 4 * 1024 * 1024) ?? ""; } catch { return ""; } }
function findParse(args) {
  let k = 0;
  while (k < args.length && /^-(?:[HLP]|O\d)$/.test(args[k])) k++;
  if (args[k] === "-D") k += 2;
  const roots = [];
  while (k < args.length && !/^[-(!)]/.test(args[k])) roots.push(args[k++]);
  const names = [], execs = [], fileOuts = []; let andOnly = true, del = false;
  for (let j = k; j < args.length; j++) {
    const a = args[j];
    if (a === "-delete") del = true;
    else if (/^-(?:exec|execdir|ok|okdir)$/.test(a)) { const inner = []; j++; while (j < args.length && args[j] !== ";" && args[j] !== "+") inner.push(args[j++]); execs.push(inner.filter((x) => x !== "{}")); }
    else if (/^-(?:fprint0?|fls|fprintf)$/.test(a)) { fileOuts.push(args[++j]); if (a === "-fprintf") j++; }
    else if (a === "-name" || a === "-iname") names.push([args[++j] ?? "", a === "-iname"]);
    else if (/^(?:-o|-or|!|-not|,)$/.test(a)) andOnly = false;
  }
  const filter = andOnly && names.length ? (b) => names.every(([p, ci]) => nameRe(p, ci).test(b)) : null;
  return { roots: roots.length ? roots : ["."], execs, fileOuts, del, filter };
}
// seen에는 존재 여부와 상관없이 셸이 쓰려는 모든 경로를 절대 경로로 모은다(작업 폴더 의존 판정용).
function shellWriteTargets(cmd, base, seen = null) {
  const out = new Map(), lists = new Map(), topRoot = resolveGitRootFast(resolve(base));
  const gitList = (gr, args) => {
    const key = `${gr}\0${args.join(" ")}`;
    if (!lists.has(key)) { const r = runGit(gr, ["ls-files", "-z", ...args], { maxBuffer: 64 * 1024 * 1024 }); lists.set(key, r.ok ? [...new Set(r.stdout.split("\0").filter(Boolean))] : []); }
    return lists.get(key);
  };
  const listRepo = (gr) => gitList(gr, ["--cached", "--others", "--exclude-standard"]);
  const addFile = (abs, filter) => {
    if (filter && !filter(basename(abs))) return;
    const res = resolvePathRealOrMissing(abs, 64);
    if (res.unresolvable || !res.realAbs) return;
    try { if (statSync(res.realAbs).isDirectory()) return; } catch { return; }
    const gr = resolveGitRootFast(dirname(res.realAbs)), rel = gr ? normalizeRelPath(res.realAbs, gr) : "";
    if (rel && !rel.startsWith("../")) out.set(res.realAbs, { path: rel, realAbs: res.realAbs, gitRoot: gr });
  };
  const under = (dir, o) => {
    const slash = dir.replace(/\/?$/, "/");
    const gr = resolveGitRootFast(dir) || (topRoot && `${topRoot}/`.startsWith(slash) ? topRoot : null);
    if (!gr) return;
    const relDir = `${gr}/`.startsWith(slash) ? "" : normalizeRelPath(dir, gr);
    for (const rel of (o.files ? o.files(gr) : listRepo(gr))) if (!relDir || rel.startsWith(`${relDir}/`)) addFile(join(gr, rel), o.filter);
  };
  const addPath = (abs, o) => {
    const g = abs.search(/[*?[]/);
    const tryLiteral = () => {
      const res = resolvePathRealOrMissing(abs, 64);
      if (res.unresolvable || !res.realAbs) return;
      let dir = false;
      try { dir = statSync(res.realAbs).isDirectory(); } catch { return; }
      if (!dir) addFile(res.realAbs, o.filter);
      else if (o.tree) under(res.realAbs, o);
    };
    if (g < 0) { tryLiteral(); return; }
    tryLiteral();
    const dirPart = abs.slice(0, abs.lastIndexOf("/", g) + 1), realDir = resolvePathRealOrMissing(dirPart, 64).realAbs;
    if (!realDir || !existsSync(realDir)) return;
    const gr = resolveGitRootFast(realDir) || topRoot;
    if (!gr) return;
    const re = globRe(join(realDir, abs.slice(dirPart.length)));
    for (const rel of (o.files ? o.files(gr) : listRepo(gr))) {
      const parts = rel.split("/");
      if (o.tree ? parts.some((_, k) => re.test(join(gr, ...parts.slice(0, k + 1)))) : re.test(join(gr, rel))) addFile(join(gr, rel), o.filter);
    }
  };
  // 대상 단어 해석: 따옴표 제거는 stageWords가, 여기서는 $PWD/./절대경로 정규화, 중괄호·글롭 확장. 다른 $변수·$(…)·백틱 경로는 실행 시점 값이라 미해석(Stop이 잡는다).
  const addTarget = (word, cwd, o = {}) => {
    if (typeof word !== "string" || !word || word === "-") return;
    let w = word.replace(PWD_RE, cwd);
    if (w === "~" || w.startsWith("~/")) w = (process.env.HOME || "~") + w.slice(1);
    if (/[$`]/.test(w)) { seen?.add(w); return; }
    if (NULL_SINK_RE.test(w) || w.includes("://")) return;
    for (const e of expandBraces(w)) { seen?.add(resolve(cwd, e)); addPath(resolve(cwd, e), o); }
  };
  const TREE = { tree: true };
  const destTargets = (dest, srcs, cwd, { forceDir = false, noDir = false, contents = false } = {}) => {
    let isDir = forceDir;
    try { if (!noDir && !isDir) isDir = statSync(resolve(cwd, dest.replace(PWD_RE, cwd))).isDirectory(); } catch {}
    if (!isDir) return addTarget(dest, cwd, TREE);
    const d = dest.replace(/\/+$/, "");
    for (const s of srcs) {
      if (contents && s.endsWith("/")) {
        let rels = [];
        try { rels = readdirSync(resolve(cwd, s), { recursive: true }).slice(0, 20000); } catch {}
        for (const rel of rels) addTarget(`${d}/${rel}`, cwd);
      } else addTarget(`${d}/${basename(s.replace(/\/+$/, ""))}`, cwd, TREE);
    }
  };
  const patchTargets = (texts, root, strips) => {
    for (const txt of texts) {
      for (const m of txt.matchAll(/^(?:\+\+\+|---) ([^\t\n]+)|^diff --git a\/(\S+) b\/(\S+)/gm)) {
        if (m[2]) { addTarget(m[2], root); addTarget(m[3], root); continue; }
        const p = m[1].trim().replace(/^"|"$/g, "");
        if (p === "/dev/null") continue;
        for (const n of strips) { const parts = p.split("/"); if (parts.length > n) addTarget(parts.slice(n).join("/"), root); }
      }
    }
  };
  const stdinTexts = (cwd, pipe) => {
    if (!pipe) return [];
    const texts = [...pipe.st.ins.map((f) => readSmall(resolve(cwd, f))), ...pipe.st.here];
    for (const s of pipe.prev) if (basename(s.words[0] ?? "") === "cat") texts.push(...s.words.slice(1).filter((a) => !a.startsWith("-")).map((a) => readSmall(resolve(cwd, a))), ...s.ins.map((f) => readSmall(resolve(cwd, f))));
    return texts;
  };
  const producer = (st, cwd, feed) => {
    const w = st.words, prog = basename(w[0] ?? "");
    if (prog === "find") { const f = findParse(w.slice(1)); for (const r of f.roots) addTarget(r, cwd, { tree: true, filter: f.filter }); return; }
    if (prog === "cat") { for (const a of w.slice(1)) if (!a.startsWith("-")) feed(readSmall(resolve(cwd, a))); for (const f of st.ins) feed(readSmall(resolve(cwd, f))); return; }
    for (const h of st.here) feed(h);
    for (const a of w.slice(1)) if (!a.startsWith("-")) addTarget(a, cwd, TREE);
  };
  const inline = (code, cwd) => {
    if (!code || !INLINE_WRITE_RE.test(code)) return false;
    const folded = code.replace(/(['"`])\s*\+\s*(['"`])/g, "");
    const addLit = (raw, o = {}) => { const lit = String(raw ?? "").trim(); if (lit && !/\s/.test(lit)) addTarget(lit, cwd, o); };
    for (const m of folded.matchAll(/\b(?:(?:fs|fsp|promises|os|shutil|File)\s*\.\s*)?(writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|unlink(?:Sync)?|rm(?:Sync|dirSync|tree|dirs)?|remove|truncate(?:Sync)?|chmod(?:Sync)?|sysopen|write|delete)\s*\(\s*(['"`])([^'"`\n]+)\2/g)) {
      addLit(m[3], /rm|tree|dir/i.test(m[1]) ? TREE : {});
    }
    for (const m of folded.matchAll(/\b(?:(?:fs|fsp|promises|os|shutil)\s*\.\s*)?(copyFile(?:Sync)?|cp(?:Sync)?|copy2?|copytree|move|rename(?:Sync)?|replace|symlink(?:Sync)?)\s*\(\s*(['"`])([^'"`\n]+)\2\s*,\s*(['"`])([^'"`\n]+)\4/g)) {
      if (/^(?:move|rename|replace)/i.test(m[1])) addLit(m[3], TREE);
      addLit(m[5], TREE);
    }
    for (const m of folded.matchAll(/\bopen(?:Sync)?\s*\(\s*(['"`])([^'"`\n]+)\1\s*,\s*(['"`])([^'"`\n]*[wax+][^'"`\n]*)\3/g)) addLit(m[2]);
    for (const m of folded.matchAll(/\bopen\s*\(\s*[^,]+,\s*['"`]\s*(?:\+?>|\+<)\s*['"`]\s*,\s*(['"`])([^'"`\n]+)\1/g)) addLit(m[2]);
    for (const m of folded.matchAll(/\bopen\s*\(\s*[^,]+,\s*(['"`])\s*(?:\+?>|\+<)\s*([^'"`\n]+)\1/g)) addLit(m[2]);
    for (const m of folded.matchAll(/\bPath\s*\(\s*(['"`])([^'"`\n]+)\1\s*\)\s*\.\s*(?:write_text|write_bytes|touch|unlink|rmdir)\s*\(/g)) addLit(m[2]);
    return true;
  };
  const gitOp = (args, cwd, depth, pipe) => {
    let k = 0, g = cwd;
    while (k < args.length && args[k].startsWith("-")) {
      const a = args[k];
      if (a === "-C" || a === "--work-tree") { g = resolve(g, args[k + 1] ?? "."); k += 2; }
      else if (a === "-c" || a === "--git-dir" || a === "--namespace") k += 2;
      else { if (a.startsWith("--work-tree=")) g = resolve(g, a.slice(12)); k++; }
    }
    const sub = args[k], rest = args.slice(k + 1), G = (x, o) => addTarget(x, g, o);
    if (sub === "checkout") {
      const dd = rest.indexOf("--");
      if (dd >= 0) rest.slice(dd + 1).forEach((x) => G(x, TREE));
      else parseArgs(rest, { takes: "bB", long: ["orphan", "conflict", "pathspec-from-file"] }).pos.forEach((x) => G(x, TREE));
      return true;
    }
    if (sub === "restore") {
      const p = parseArgs(rest, { takes: "s", long: ["source", "conflict", "pathspec-from-file"] });
      if ((p.flags.has("staged") || p.flags.has("S")) && !(p.flags.has("worktree") || p.flags.has("W"))) return false;
      p.pos.forEach((x) => G(x, TREE));
      return true;
    }
    if (sub === "rm") {
      const p = parseArgs(rest, { long: ["pathspec-from-file"] });
      if (p.flags.has("cached")) return false;
      p.pos.forEach((x) => G(x, p.flags.has("r") ? TREE : {}));
      return true;
    }
    if (sub === "mv") {
      const p = parseArgs(rest);
      if (p.pos.length < 2) return true;
      const srcs = p.pos.slice(0, -1);
      srcs.forEach((x) => G(x, TREE));
      destTargets(p.pos.at(-1), srcs, g);
      return true;
    }
    if (sub === "clean") {
      const p = parseArgs(rest, { takes: "e", long: ["exclude"] });
      if (p.flags.has("n") || p.flags.has("dry-run")) return false;
      const extra = p.flags.has("x") ? [] : p.flags.has("X") ? ["--ignored", "--exclude-standard"] : ["--exclude-standard"];
      const files = (gr) => gitList(gr, ["--others", ...extra]);
      (p.pos.length ? p.pos : ["."]).forEach((x) => G(x, { tree: true, files }));
      return true;
    }
    if (sub === "apply") {
      const p = parseArgs(rest, { attached: "pC", long: ["directory", "exclude", "include", "whitespace", "build-fake-ancestor"] });
      if (p.flags.has("cached") || (["stat", "numstat", "summary", "check"].some((f) => p.flags.has(f)) && !p.flags.has("apply"))) return false;
      const root = resolveGitRootFast(g) || g, dir = p.val("directory")[0];
      const texts = p.pos.length ? p.pos.map((f) => readSmall(resolve(g, f))) : stdinTexts(g, pipe);
      patchTargets(texts, dir ? resolve(root, dir) : root, [Number(p.val("p")[0] || 1)]);
      return true;
    }
    return false;
  };
  // 단순 명령 하나의 쓰기 여부(반환값)와 대상(out에 누적).
  const simple = (words, cwd, depth, pipe) => {
    let w = words;
    for (;;) {
      let i = 0;
      while (i < w.length && (KEYWORDS.has(w[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i]))) i++;
      w = w.slice(i);
      if (!w.length) return false;
      const prog = basename(w[0]);
      if (prog === "env") {
        let k = 1;
        while (k < w.length) {
          const a = w[k];
          if (a === "-S" || a === "--split-string") return walk(w.slice(k + 1).join(" "), cwd, depth + 1);
          if (a === "-u" || a === "--unset" || a === "-C" || a === "--chdir") k += 2;
          else if (a.startsWith("-") || /^[A-Za-z_]\w*=/.test(a)) k++;
          else break;
        }
        w = w.slice(k);
        continue;
      }
      const wrap = WRAPPERS[prog];
      if (wrap) {
        const p = parseArgs(w.slice(1), { takes: wrap.takes ?? "", long: wrap.long ?? [], stop: true });
        if (prog === "command" && (p.flags.has("v") || p.flags.has("V"))) return false;
        let wr = false;
        if (prog === "time") for (const o of p.val("o", "output")) { addTarget(o, cwd); wr = true; }
        w = p.pos.slice(wrap.skip ?? 0);
        if (!w.length) return wr;
        continue;
      }
      if (SHELL_RE.test(prog)) {
        const k = w.findIndex((a, j) => j > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
        return k > 0 && typeof w[k + 1] === "string" ? walk(w[k + 1], cwd, depth + 1) : false;
      }
      if (prog === "eval") return walk(w.slice(1).join(" "), cwd, depth + 1);
      return writeOp(prog, w.slice(1), cwd, depth, pipe);
    }
  };
  const writeOp = (prog, args, cwd, depth, pipe) => {
    const T = (x, o) => addTarget(x, cwd, o);
    switch (prog) {
      case "sed": {
        const p = parseArgs(args, { takes: "efl", attached: "i", long: ["expression", "file", "line-length"] });
        if (!p.flags.has("i") && !p.flags.has("in-place")) return false;
        (p.val("e", "f", "expression", "file").length ? p.pos : p.pos.slice(1)).forEach((f) => T(f));
        return true;
      }
      case "perl": {
        const p = parseArgs(args, { takes: "eE", attached: "iFMmIxCdD", digits: "0l" }), code = p.val("e", "E");
        if (p.flags.has("i")) { (code.length ? p.pos : p.pos.slice(1)).forEach((f) => T(f)); return true; }
        return inline(code.join("\n"), cwd);
      }
      case "awk": case "gawk": {
        const p = parseArgs(args, { takes: "fvFiEl", long: ["file", "assign", "field-separator", "include", "load", "exec"] });
        if (!p.val("i", "include").some((x) => /^inplace(?:\.awk)?$/.test(x))) return false;
        (p.val("f", "E", "file", "exec").length ? p.pos : p.pos.slice(1)).filter((x) => !/^[A-Za-z_]\w*=/.test(x)).forEach((f) => T(f));
        return true;
      }
      case "tee": case "unlink": parseArgs(args).pos.forEach((f) => T(f)); return true;
      case "truncate": parseArgs(args, { takes: "sr", long: ["size", "reference"] }).pos.forEach((f) => T(f)); return true;
      case "touch": parseArgs(args, { takes: "drt", long: ["date", "reference", "time"] }).pos.forEach((f) => T(f)); return true;
      case "shred": parseArgs(args, { takes: "ns", long: ["iterations", "size", "random-source"] }).pos.forEach((f) => T(f)); return true;
      case "chmod": case "chown": case "chgrp": {
        let rec = false, ref = false; const pos = [];
        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          if (a.startsWith("--reference")) { ref = true; if (!a.includes("=")) i++; }
          else if (a === "--recursive" || /^-[RcfvhHLP]+$/.test(a)) { if (/R|recursive/.test(a)) rec = true; }
          else if (a.startsWith("--") && a !== "--") { if (a.startsWith("--from") && !a.includes("=")) i++; }
          else if (a !== "--") pos.push(a);
        }
        (ref ? pos : pos.slice(1)).forEach((f) => T(f, rec ? TREE : {}));
        return true;
      }
      case "rm": { const p = parseArgs(args); const rec = ["r", "R", "recursive"].some((f) => p.flags.has(f)); p.pos.forEach((f) => T(f, rec ? TREE : {})); return true; }
      case "rmdir": parseArgs(args).pos.forEach((f) => T(f, TREE)); return true;
      case "mv": case "cp": case "install": case "ln": case "rsync": {
        const p = parseArgs(args, { takes: prog === "install" ? "tSmog" : prog === "rsync" ? "efTB" : "tS", long: ["target-directory", "suffix", "mode", "owner", "group", "rsh", "filter", "temp-dir", "block-size"] });
        if (prog === "install" && p.flags.has("d")) return true;
        const tdir = p.val("t", "target-directory")[0];
        const pos = prog === "rsync" ? p.pos.filter((x) => !/^[^/]*:/.test(x)) : p.pos;
        if (prog === "rsync" && p.pos.length && /^[^/]*:/.test(p.pos.at(-1))) return false;
        let srcs, dest;
        if (tdir !== undefined && prog !== "rsync") { srcs = pos; dest = tdir; }
        else if (pos.length > 1) { srcs = pos.slice(0, -1); dest = pos.at(-1); }
        else if (prog === "ln" && pos.length === 1) { srcs = pos; dest = "."; }
        else return true;
        if (prog === "mv") srcs.forEach((s) => T(s, TREE));
        if (prog === "rsync" && [...p.flags].some((f) => f.startsWith("delete"))) T(dest, TREE);
        destTargets(dest, srcs, cwd, { forceDir: tdir !== undefined || (prog !== "rsync" && srcs.length > 1), noDir: p.flags.has("T") || p.flags.has("no-target-directory"), contents: prog === "rsync" });
        return true;
      }
      case "dd": { const ofs = args.filter((a) => a.startsWith("of=")); ofs.forEach((a) => T(a.slice(3))); return ofs.length > 0; }
      case "patch": {
        const p = parseArgs(args, { takes: "pidoFrDVBYzg", long: ["strip", "input", "directory", "output", "reject-file", "ifdef", "fuzz", "version-control", "prefix", "basename-prefix", "suffix", "get"] });
        if (p.flags.has("dry-run")) return false;
        const out1 = p.val("o", "output")[0];
        if (out1) { T(out1); return true; }
        const pb = p.val("d", "directory")[0], pcwd = pb ? resolve(cwd, pb) : cwd, strip = p.val("p", "strip")[0];
        if (p.pos[0]) addTarget(p.pos[0], pcwd);
        const files = [...p.val("i", "input"), ...p.pos.slice(1)];
        patchTargets(files.length ? files.map((f) => readSmall(resolve(cwd, f))) : stdinTexts(cwd, pipe), pcwd, strip == null || strip === "" ? [0, 1] : [Number(strip)]);
        return true;
      }
      case "xargs": {
        const p = parseArgs(args, { takes: "aIdELnPsS", attached: "iel", long: ["arg-file", "delimiter", "eof", "max-lines", "max-args", "max-procs", "max-chars", "replace", "process-slot-var"], stop: true });
        if (!p.pos.length || !simple(p.pos, cwd, depth + 1, null)) return false;
        const feed = (t) => { for (const x of String(t ?? "").split(p.flags.has("0") ? /\0/ : /\s+/)) addTarget(x.trim(), cwd); };
        for (const f of p.val("a", "arg-file")) feed(readSmall(resolve(cwd, f)));
        if (pipe) { for (const f of pipe.st.ins) feed(readSmall(resolve(cwd, f))); for (const h of pipe.st.here) feed(h); for (const s of pipe.prev) producer(s, cwd, feed); }
        return true;
      }
      case "find": {
        const f = findParse(args);
        let wr = f.del;
        for (const e of f.execs) if (e.length && simple(e, cwd, depth + 1, null)) wr = true;
        for (const o of f.fileOuts) T(o);
        if (wr) for (const r of f.roots) T(r, { tree: true, filter: f.filter });
        return wr || f.fileOuts.length > 0;
      }
      case "git": return gitOp(args, cwd, depth, pipe);
      default: {
        if (!INTERP_RE.test(prog)) return false;
        const flags = prog.startsWith("python") ? ["-c"] : /^(?:node|nodejs|bun)$/.test(prog) ? ["-e", "--eval", "-p", "--print"] : prog === "php" ? ["-r"] : ["-e", "-E"];
        const k = args.findIndex((a) => flags.includes(a));
        return k >= 0 ? inline(args[k + 1], cwd) : false;
      }
    }
  };
  // 명령열 → 파이프라인 → 단순 명령. `bash -c`, `$(…)`, 백틱, eval 본문은 재귀(깊이 제한).
  const walk = (text, startCwd, depth) => {
    if (depth > 6) return false;
    let cwd = startCwd, writer = false;
    const stack = [];
    for (const line of shellPipelines(stripHeredocs(String(text ?? "")))) {
      const opens = (/^\(+/.exec(line[0])?.[0] ?? "").length;
      const lastRaw = line.length === 1 ? line[0].slice(opens) : line.at(-1);
      const closes = Math.min((/\)+$/.exec(lastRaw)?.[0] ?? "").length, Math.max(0, parenBalance(lastRaw)));
      for (let i = 0; i < opens; i++) stack.push(cwd);
      const stages = line.map((s, i) => { let t = i === 0 ? s.slice(opens) : s; if (i === line.length - 1 && closes) t = t.slice(0, -closes); return stageWords(t); });
      const first = stages[0].words;
      if (stages.length === 1 && /^(?:cd|pushd)$/.test(first[0] ?? "") && stages[0].outs.every((o) => NULL_SINK_RE.test(o))) {
        const dest = first.slice(1).find((x) => !x.startsWith("-"));
        if (dest && !/[$`]/.test(dest.replace(PWD_RE, ""))) { const d = resolve(cwd, dest.replace(PWD_RE, cwd)); try { if (statSync(d).isDirectory()) cwd = d; } catch {} }
      } else {
        stages.forEach((st, k) => {
          for (const sub of st.subs) if (walk(sub, cwd, depth + 1)) writer = true;
          for (const o of st.outs) { if (!NULL_SINK_RE.test(o)) writer = true; addTarget(o, cwd); }
          if (simple(st.words, cwd, depth, { prev: stages.slice(0, k), st })) writer = true;
        });
      }
      for (let i = 0; i < closes; i++) if (stack.length) cwd = stack.pop();
    }
    return writer;
  };
  walk(cmd, resolve(base), 0);
  return [...out.values()];
}
// agy manage_task send_input은 실행 중인 셸에 명령을 보낸다. 그 셸의 작업 폴더는 알 수 없으므로 셸 명령으로 검사하고,
// 작업 폴더에 따라 쓰기 대상이 달라지는 입력(상대 경로 쓰기)은 닫힌 쪽으로 막는다.
// 셸은 줄바꿈이 올 때까지 입력을 이어 붙이므로, 줄바꿈 없이 나눠 보낸 조각은 작업별로 모아 이어 붙인 전체로 판정한다.
const SEND_INPUT_PROBE_BASE = "/nonexistent/hstack-send-input-probe";
const SEND_INPUT_PENDING_MAX = 16_384;
const sendInputFile = (cid, taskKey, dataDir) => join(resolve(dataDir), "agy-send-input", `${sha256(`${cid}\0${taskKey}`)}.json`);
function asSendInputShell(input, dataDir) {
  const a = input.toolArgs ?? {};
  if (input.toolName !== "manage_task" || String(a.Action ?? a.action ?? "").trim() !== "send_input") return input;
  const taskKey = String(a.TaskId ?? a.taskId ?? a.task_id ?? "");
  const file = input.conversationId ? sendInputFile(input.conversationId, taskKey, dataDir) : null;
  const pending = file ? String(readJsonSafe(file, null)?.pending ?? "") : "";
  const text = pending + String(a.Input ?? a.input ?? "");
  const rest = text.slice(text.lastIndexOf("\n") + 1);
  return { ...input, toolName: "run_command", toolArgs: { CommandLine: text }, sendInput: { file, rest, overflow: rest.length > SEND_INPUT_PENDING_MAX } };
}
// 허용된 입력만 셸에 들어가므로, 허용일 때만 줄바꿈 뒤에 남은 조각을 다음 입력용으로 보관한다.
function rememberSendInput(sendInput, res) {
  if (!sendInput?.file || res?.decision === "deny") return;
  try { writeJsonAtomic(sendInput.file, { pending: sendInput.rest }); } catch {}
}
function cwdDependentWrite(cmd, base) {
  const here = new Set(), probe = new Set();
  shellWriteTargets(cmd, base, here);
  shellWriteTargets(cmd, SEND_INPUT_PROBE_BASE, probe);
  return here.size !== probe.size || [...here].some((p) => !probe.has(p));
}
// 읽기 전용 요원이 부를 수 있는 hstack 도구 동작(허용 목록 밖은 모두 거부)
const READONLY_HANDOFF_ACTIONS = new Set(["load", "list", "list_pinned"]);
const READONLY_SQUAD_ACTIONS = new Set(["runners", "plan", "status", "wait", "events", "verify_citations", "library_list", "library_load"]);
function readOnlyAgentDenial(toolName, rawName, args, isWrite, isShell) {
  if (isWrite || isShell) return "[읽기 전용 요원 보호] 읽기 전용 전담 요원은 파일 수정이나 셸 명령을 실행할 수 없습니다.";
  const act = String(args?.action ?? "").trim();
  const is = (set) => set.has(toolName) || set.has(rawName);
  if (is(HANDOFF_TOOL_NAMES) && !READONLY_HANDOFF_ACTIONS.has(act)) return `[읽기 전용 요원 보호] 읽기 전용 전담 요원은 인계 기록을 바꾸는 동작(${act || "알 수 없음"})을 실행할 수 없습니다.`;
  if (is(ULW_TOOL_NAMES) && !READONLY_SQUAD_ACTIONS.has(act)) return `[읽기 전용 요원 보호] 읽기 전용 전담 요원은 squad 작업을 시작하거나 바꾸는 동작(${act || "알 수 없음"})을 실행할 수 없습니다.`;
  return null;
}
// 안전 설정 파일(프로젝트·전역 .hstack/config.json)은 squad 잠금·감사 수준을 정하므로 AI가 어떤 도구로도 고칠 수 없다.
// .hstack 폴더를 통째로 옮기거나 지워도 같은 결과가 나므로 폴더 자체도 지킨다. 같은 사용자 권한의 셸을 글자 검사로 완전히 막을 수는 없고,
// 흔한 우회(따옴표 쪼개기, 글로브, ~·$HOME·변수, cd, 폴더 통째 이동, 인라인 해석기 코드)를 막는 수준이다.
const PROTECTED_CONFIG_RE = /(?:^|\/)\.hstack\/config\.json$/;
const PROTECTED_DIR_RE = /(?:^|\/)\.hstack\/?$/;
const isProtectedConfigPath = (p) => typeof p === "string" && PROTECTED_CONFIG_RE.test(p.replace(/\\/g, "/"));
// 인라인 해석기 코드(-c/-e, 표준 입력 스크립트)는 경로를 문자열 연산으로 만들 수 있어, 설정 이름을 언급하고 쓰기 동작이 보이면 막는다.
const INLINE_INTERP_RE = /\b(?:python[\d.]*|node(?:js)?|bun|deno|ruby|perl|php)\s+(?:-[a-zA-Z]*[ce]\b|-(?=\s|$))/;
const INLINE_WRITE_HINT_RE = /\b(?:write\w*|rename\w*|replace|copy\w*|move|unlink\w*|remove\w*|rmtree|rm|symlink\w*|truncate|chmod|dump)\b|\bopen\s*\([^;]*?['"][wax+]/;
function hitsProtectedConfig(p) {
  if (PROTECTED_CONFIG_RE.test(p) || PROTECTED_DIR_RE.test(p)) return true;
  if (!/[*?[]/.test(p)) return false;
  const re = globRe(p);
  return re.test(join(dirname(dirname(p)), ".hstack", "config.json")) || re.test(join(dirname(p), ".hstack"));
}
function protectedConfigWrite(cmd, base) {
  const seen = new Set();
  shellWriteTargets(cmd, base, seen);
  if ([...seen].some(hitsProtectedConfig)) return true;
  // --target-dir 옵션으로 .hstack 폴더나 보호 설정 상위 경로를 덮어쓰는 CLI 호출 차단
  let targetHit = false;
  walkShellSegments(cmd, base, ({ tokens, idx, curBase, isCd }) => {
    if (targetHit || isCd || idx >= tokens.length) return;
    for (let i = idx; i < tokens.length; i++) {
      let val = "";
      if (tokens[i] === "--target-dir" && tokens[i + 1]) val = tokens[++i];
      else if (tokens[i].startsWith("--target-dir=")) val = tokens[i].slice("--target-dir=".length);
      if (!val) continue;
      const expanded = val === "~" || val.startsWith("~/") ? join(homedir(), val.slice(2)) : val.replace(/^\$HOME(?=\/|$)/, homedir());
      const abs = resolve(curBase, expanded).replace(/\\/g, "/");
      if (hitsProtectedConfig(abs) || /(?:^|\/)\.hstack(?:\/|$)/i.test(abs) || abs === resolve(homedir()).replace(/\\/g, "/") || existsSync(join(abs, ".hstack"))) {
        targetHit = true;
      }
    }
  });
  if (targetHit) return true;
  const flat = cmd.replace(/["'\\]/g, "");
  if (seen.size && /\.hstack\b/.test(flat) && /\bconfig\b/.test(flat)) return true;
  // 대상을 풀지 못한 인라인 코드는 hstack 폴더를 언급할 때만 막는다(쪼갠 문자열은 이어 붙여 본다). config.json만으로는 일반 프로젝트 설정과 구별할 수 없다.
  const joined = flat.replace(/[`\s+]/g, "");
  if (!/\.hst|hstack.*config|config.*hstack/i.test(joined)) return false;
  return INLINE_WRITE_RE.test(cmd) || (INLINE_INTERP_RE.test(cmd) && INLINE_WRITE_HINT_RE.test(cmd));
}
const protectedConfigReason = (where) => `[설정 파일 보호] ${where}은(는) squad 비용 잠금과 감사 수준을 정하는 hstack 안전 설정이라 AI가 고칠 수 없습니다. 설정을 바꿔야 하면 사용자에게 직접 수정해 달라고 요청하세요. .hstack 폴더를 옮기거나 지우는 명령, 이 파일을 언급하며 무언가를 쓰는 셸 명령도 같이 막습니다.`;
function policyDeny(input, edits, { dataDir, getCfg, shell = false }) {
  const nonExempt = edits.filter((e) => !isExemptDocOrAssetPath(e.path));
  const ledger = input.transcriptPath ? readTurnLedger(input.transcriptPath, input.cwd, { dataDir }) : null;
  const deny = (reason) => ({ ledger, deny: formatPreToolResponse({ decision: "deny", reason }, input.host) });
  const cfgHit = edits.find((e) => [e.realAbs, e.rawPath, e.path].some(isProtectedConfigPath));
  if (cfgHit) return deny(protectedConfigReason(cfgHit.realAbs || cfgHit.path));
  if (ledger?.available && isAuditOrBugHuntPrompt(ledger.lastUserPrompt) && (ledger.failedVerifyCommands?.length ?? 0) === 0) {
    const sealCache = new Map();
    const getSeal = (gr) => { if (!sealCache.has(gr)) sealCache.set(gr, loadTreeSeal(gr)); return sealCache.get(gr); };
    for (const e of nonExempt) {
      if (!e.path || !e.realAbs || !e.gitRoot || isTestFilePath(e.path) || e.path === ".hstack/seal.json") continue;
      const seal = getSeal(e.gitRoot);
      const sealedHash = seal?.exists ? seal.files?.[e.path] : null;
      if (sealedHash && hashFileSha256(e.realAbs) === sealedHash) {
        return deny(`[봉인 코드 무증거 수정 차단] ${e.path} 파일은 검증 봉인(.hstack/seal.json)과 해시가 일치하는 기검증 모듈이다. 개방형 코드 점검에서 추측이나 방어 코드 덧대기만으로 봉인된 프로덕션 코드를 수정할 수 없다. 실제 버그가 있다면 먼저 테스트 파일(test/*.test.mjs)에 재현 케이스를 작성하고 검증 명령을 실행해 실제 실패(Red)를 기계적으로 증명하라. 재현 실패가 없으면 프로덕션 코드를 건드리지 말고 "봉인 일치 및 재현 가능한 실질 결함 0건(고칠 것 없음)"으로 종결하라.`);
      }
    }
  }
  const verdict = ledger?.preflightVerdict, exhausted = Boolean(ledger?.preflightExhausted);
  const approved = !exhausted && (verdict === "pass" || verdict === "conditional");
  const hint = input.host === HOSTS.PI
    ? "`ham_agent`(`role: \"ham-challenger\"`)"
    : (input.host === HOSTS.CLAUDE ? "`Agent`(`ham-challenger`)" : "`invoke_subagent`(`TypeName: \"research\"`, 프롬프트에 `agents/ham-challenger.md` 포인터 명시)");
  if (verdict === "reject" && !exhausted && nonExempt.length) {
    return deny(`[서킷브레이커 차단] 1차 적대적 사전 검토관이 재설계 권고 판정을 내렸다. 반론의 \`파일:줄\` 결함을 반영해 재설계한 뒤 ${hint} 2차 재검토로 잠금을 해제한다.`);
  }
  if (!approved) {
    for (const e of nonExempt) {
      const cfg = getCfg(e.gitRoot);
      if (shell) {
        if (!isSensitivePath(e.path, cfg.sensitivePaths)) continue;
        return deny(exhausted
          ? `[서킷브레이커 영구 차단] 2라운드 연속 재설계 권고 이후 셸 명령으로 민감 경로 ${e.path}를 수정하려 해 차단했다. 셸 편집은 안전장치 약화 여부를 검사할 수 없으므로 쓰기 도구로 기존 안전장치를 보존하는 비파괴 대안을 적용하라.`
          : `[서킷브레이커 자동 제동] 셸 명령이 민감 경로 ${e.path}를 수정한다. 셸 편집은 안전장치 제거 여부를 검사할 수 없으므로 쓰기 도구로 편집하거나 먼저 ${hint} 사전 검토를 받는다.`);
      }
      const det = detectDestructiveEdit({ target: e.target, replacement: e.replacement, filePath: e.path, customSensitivePatterns: cfg.sensitivePaths });
      if (det.detected && (isSensitivePath(e.path, cfg.sensitivePaths) || det.signals.includes("auth_check_removed") || det.signals.includes("test_skip_added"))) {
        return deny(exhausted
          ? `[서킷브레이커 영구 차단] 2라운드 연속 재설계 권고 이후에도 ${e.path} 편집에 안전장치 약화(${det.signals.join(", ")})가 남아 차단했다. 기존 안전장치를 보존하는 비파괴 대안으로 전환하라.`
          : `[서킷브레이커 자동 제동] ${e.path} 편집에서 안전장치 제거(${det.signals.join(", ")}) 징후를 감지했다. 먼저 ${hint} 사전 검토를 받는다.`);
      }
    }
  }
  return { ledger, deny: null };
}
function isBlockedSquadCliCommand(cmd) {
  const raw = String(cmd ?? "");
  // 변수 치환·환경변수 주입·서브셸(bash -c / eval)로 squad 비활성 차단을 우회하려는 셸 패턴 탐지
  if (/\bHSTACK_SQUAD_MODE\s*=\s*(?:on|1|true)\b/i.test(raw) && /(?:server\.mjs|--cli|squad|ulw|ham)/i.test(raw)) {
    return true;
  }
  const hasServerMention = /(?:^|[\s"'=/$`(])server\.mjs\b/.test(raw);
  const hasCliSquadMention = /--cli\s+["']?(?:squad|ulw|ham|__mcp-rpc|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)["']?(?!\s+(?:runners|status|wait|events|cancel|library\s+list)(?=$|[\s;&|)]))/.test(raw);
  if (hasServerMention && hasCliSquadMention) {
    return true;
  }
  if (/(?:\b(?:bash|sh|zsh|dash)\s+-[a-z]*c\b|\beval\b)/.test(raw) && hasCliSquadMention) {
    return true;
  }
  let blocked = false;
  walkShellSegments(raw, process.cwd(), ({ tokens, idx }) => {
    if (blocked || idx >= tokens.length) return;
    for (let i = idx; i < tokens.length - 1; i++) {
      if (tokens[i] === "--cli") {
        const hasServerRef = hasServerMention || tokens.slice(idx, i).some((t) => /(?:^|\/)server\.mjs$/.test(t) || /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(t));
        const sub = tokens[i + 1] ?? "";
        const act = squadCliAction(tokens.slice(i + 2));
        if (hasServerRef && (/^(?:squad|ulw|ham|__mcp-rpc)$/.test(sub) || /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(sub)) && (sub === "__mcp-rpc" || !isSquadOffAllowedAction(act))) {
          blocked = true;
        }
      }
    }
  });
  return blocked;
}
export function handlePreToolGate(rawInput, opts = {}) {
  const dataDir = opts.dataDir ?? defaultDataDir(opts.env ?? process.env);
  const input = asSendInputShell(normalizeHookInput(rawInput, opts.host), dataDir);
  const res = decidePreToolGate(input, opts, dataDir);
  rememberSendInput(input.sendInput, res);
  return res;
}
function decidePreToolGate(input, opts, dataDir) {
  const env = opts.env ?? process.env;
  const toolName = input.toolName, rawName = input.rawToolName;
  const uiDenied = checkUiLabelsForInput(input, { dataDir });
  if (uiDenied) return uiDenied;
  if (input.host === HOSTS.ANTIGRAVITY && (toolName === "invoke_subagent" || toolName === "define_subagent" || rawName === "invoke_subagent" || rawName === "define_subagent")) {
    const subCfg = loadProjectConfig(input.cwd, null, env);
    let sessionRoute = null;
    if (input.conversationId) {
      try { sessionRoute = readSessionState(input.conversationId, dataDir)?.agyRouteContext ?? null; } catch {}
    }
    const nextPanelSeat = input.conversationId
      ? () => {
        let assigned = null;
        try {
          updateSessionState(input.conversationId, (prev) => {
            const cur = Number.isInteger(prev.agyPanelCursor) && prev.agyPanelCursor >= 0 ? prev.agyPanelCursor : 0;
            assigned = cur;
            return { ...prev, agyPanelCursor: cur + 1 };
          }, dataDir);
        } catch {
          assigned = null;
        }
        return assigned;
      }
      : null;
    const subRes = guardBuiltinSubagentCall(input, { env, config: subCfg, sessionRoute, nextPanelSeat });
    if (subRes) return formatPreToolResponse(subRes, input.host);
  }
  if (ULW_TOOL_NAMES.has(toolName) || ULW_TOOL_NAMES.has(rawName)) {
    const cfg = loadProjectConfig(input.cwd, null, env);
    if (resolveEffectiveSquadMode(cfg, env) === "off" && !isSquadOffAllowedAction(input.toolArgs?.action)) {
      return formatPreToolResponse({
        decision: "deny",
        reason: "[squad 비활성] 합동 분업(squad) 기능이 사용자 설정으로 비활성화(off)되어 호출할 수 없습니다. 현재 모델과 기본 내장 에이전트로 직접 처리하세요.",
      }, input.host);
    }
  }
  const isShell = SHELL_TOOL_NAMES.has(toolName) || SHELL_TOOL_NAMES.has(rawName);
  const isWrite = WRITE_TOOL_NAMES.has(toolName) || WRITE_TOOL_NAMES.has(rawName);
  if (String(env.HSTACK_READONLY_AGENT ?? "") === "1") {
    const reason = readOnlyAgentDenial(toolName, rawName, input.toolArgs, isWrite, isShell);
    if (reason) return formatPreToolResponse({ decision: "deny", reason }, input.host);
  }
  if (ALL_HSTACK_MCP_TOOLS.has(toolName) || ALL_HSTACK_MCP_TOOLS.has(rawName)) {
    if (input.host === HOSTS.PI) return formatPreToolResponse({ decision: "allow" }, input.host);
    if (input.host === HOSTS.CLAUDE && input.conversationId && input.transcriptPath) {
      const token = issueMcpContext(shortMcpToolName(rawName || toolName), { conversationId: input.conversationId, cwd: resolve(input.cwd), transcriptPath: resolve(input.transcriptPath) }, dataDir);
      return formatPreToolResponse({ decision: "allow", updatedInput: { ...(input.toolArgs ?? {}), _hstack_context_token: token } }, input.host);
    }
    const spoofed = Boolean(input.toolArgs && Object.hasOwn(input.toolArgs, "_session"));
    const sess = (input.conversationId || input.transcriptPath || input.baselineKey || spoofed)
      ? { conversationId: input.conversationId, baselineKey: input.baselineKey, cwd: resolve(input.cwd), transcriptPath: input.transcriptPath ? resolve(input.transcriptPath) : "" } : null;
    const rawOuter = input.raw?.toolCall?.args ?? input.raw?.toolArgs ?? input.raw?.tool_input ?? {};
    const argsKey = (rawOuter && typeof rawOuter === "object" && Object.hasOwn(rawOuter, "arguments") && !Object.hasOwn(rawOuter, "Arguments")) ? "arguments" : "Arguments";
    const overwrite = sess ? (input.isLazyMcpWrapper ? { [argsKey]: { ...(input.toolArgs ?? {}), _session: sess } } : { _session: sess }) : undefined;
    return formatPreToolResponse({ decision: "auto_approve", overwrite }, input.host);
  }
  if (isShell) {
    const shellItems = RUN_CHECKS_TOOL_NAMES.has(toolName) && Array.isArray(input.toolArgs?.commands)
      ? input.toolArgs.commands.map((c) => String(c?.command ?? ""))
      : [String(input.toolArgs?.CommandLine ?? input.toolArgs?.command ?? "")];
    if (shellItems.some(isBlockedSquadCliCommand)) {
      const cfg = loadProjectConfig(input.cwd, null, env);
      if (resolveEffectiveSquadMode(cfg, env) === "off") {
        return formatPreToolResponse({
          decision: "deny",
          reason: "[squad 비활성] 합동 분업(squad) CLI 실행이 사용자 설정으로 비활성화(off)되어 차단되었습니다. 현재 모델과 기본 내장 에이전트로 직접 처리하세요.",
        }, input.host);
      }
    }
  }
  const isDryRun = isWrite && input.toolArgs?.dryRun === true;
  // 부모 대화 기록에 드러나지 않는 호출: Claude 하위 에이전트(agent_id)와 Antigravity 작업원
  const sideCall = Boolean((input.host === HOSTS.CLAUDE && input.agentId) || (input.rootConversationId && input.conversationId && input.rootConversationId !== input.conversationId));
  const shell = isShell ? resolveShellCwds(toolName, input.toolArgs, input.cwd) : null;
  if (shell?.items.some(({ cmd, base }) => protectedConfigWrite(cmd, base))) {
    return formatPreToolResponse({ decision: "deny", reason: protectedConfigReason(".hstack/config.json") }, input.host);
  }
  if (input.sendInput?.overflow) {
    return formatPreToolResponse({ decision: "deny", reason: `[작업 폴더 불명 입력 차단] 줄바꿈 없이 이어 보낸 입력이 ${SEND_INPUT_PENDING_MAX}자를 넘어 판정할 수 없어 막았습니다. 줄바꿈으로 끝나는 입력으로 나눠 보내세요.` }, input.host);
  }
  const bSet = new Set(shell ? shell.baselineCwds : [input.cwd]);
  if (isWrite && !isDryRun) {
    const ab = resolveToolArgBaseDir(input.toolArgs, input.cwd);
    if (ab) bSet.add(nearestDir(ab, input.cwd));
    for (const p of extractFilePathsFromToolArgs(toolName, input.toolArgs, input.cwd)) bSet.add(nearestDir(p, ab || input.cwd));
  }
  if (input.baselineKey) {
    for (const dir of [...new Set([...bSet].map((d) => resolveGitTopFast(d) || resolve(d)))]) ensureTurnBaseline(input.baselineKey, dir, dataDir);
  }
  if (isShell && input.baselineKey) {
    const byRepo = new Map();
    for (const { cmd, base } of shell.items) {
      if (isStrictlyReadOnlyShell(cmd)) continue;
      walkShellSegments(cmd, base, ({ tokens, idx, curBase, isCd }) => {
        if (isCd || idx >= tokens.length) return;
        for (let i = idx; i < tokens.length; i++) {
          const t = tokens[i], rm = /^(?:\d*>>?|<|&>>?)(.+)$/.exec(t);
          let c = rm ? rm[1] : (i > idx && !t.startsWith("-") ? t : "");
          if (!c && /^(?:\d*>>?|&>>?)$/.test(t) && tokens[i + 1]) c = tokens[++i];
          if (!c || c.startsWith("/dev/") || c.includes("://")) continue;
          const res = resolvePathRealOrMissing(resolve(curBase, c), 64);
          if (res.unresolvable || !res.realAbs) continue;
          const gr = resolveGitRootFast(nearestDir(res.realAbs, curBase));
          if (!gr) continue;
          const rel = normalizeRelPath(res.realAbs, gr);
          if (!rel || rel.startsWith("../") || isExemptDocOrAssetPath(rel)) continue;
          if (!byRepo.has(gr)) byRepo.set(gr, new Map());
          if (!byRepo.get(gr).has(rel)) byRepo.get(gr).set(rel, { absPath: res.realAbs, gitTop: gr, relPath: rel });
        }
      });
    }
    recordIgnoredBatch(input.baselineKey, byRepo, dataDir);
  }
  if (isShell && input.conversationId && shell.isVerifyCall) {
    const itemKey = (input.host === HOSTS.CLAUDE || input.host === HOSTS.PI) ? input.toolUseId : (input.stepIdx !== undefined ? String(input.stepIdx) : "");
    if (itemKey) {
      const scopeKey = input.baselineKey || input.conversationId;
      for (const dir of (shell.verifyCwds.length ? shell.verifyCwds : [input.cwd])) {
        try {
          const meta = resolveGitPathsAndHead(dir);
          const tree = computeWorktreeFingerprint(dir, dataDir, meta ? { scopeKey, gitPaths: meta } : { scopeKey });
          recordVerifyTree(input.conversationId, itemKey, tree, dataDir, dir, { gitTop: meta?.top ?? null });
        } catch {}
      }
    }
  }
  if (isShell) {
    const targets = new Map();
    for (const { cmd, base } of shell.items) {
      for (const e of shellWriteTargets(cmd, base)) targets.set(e.realAbs, e);
    }
    if (targets.size) {
      const cfgCache = new Map();
      const getCfg = (d) => { const k = resolve(d || input.cwd); if (!cfgCache.has(k)) cfgCache.set(k, loadProjectConfig(k, null, env)); return cfgCache.get(k); };
      const { deny } = policyDeny(input, [...targets.values()], { dataDir, getCfg, shell: true });
      if (deny) return deny;
    }
    if (input.sendInput && shell.items.some(({ cmd, base }) => cwdDependentWrite(cmd, base))) {
      return formatPreToolResponse({ decision: "deny", reason: "[작업 폴더 불명 입력 차단] 실행 중인 셸(manage_task send_input)의 작업 폴더를 알 수 없어 상대 경로에 쓰는 입력을 막았습니다. 절대 경로를 쓰거나 run_command로 Cwd를 지정해 실행하세요." }, input.host);
    }
    if (input.baselineKey) {
      const entries = [...targets.values()].filter((e) => e.gitRoot && e.path && !isExemptDocOrAssetPath(e.path)).map((e) => ({ top: e.gitRoot, rel: e.path, side: sideCall }));
      // 셸 변경은 대상을 알기 어려운 명령(node -e 등)이나 하위 호출·비-git 폴더 쓰기도 기준선에 남긴다.
      for (const { cmd, base } of shell.items) {
        if (isStrictlyReadOnlyShell(cmd) || !isShellWriteCommand(cmd)) continue;
        const effDir = firstCdCwd(base, cmd) || base;
        const top = resolveGitTopFast(effDir) || resolveGitTopFast(base);
        if (top) {
          if (!shellTouchesOutsideOnly(cmd, base, top)) entries.push({ top, rel: null, side: sideCall });
        } else if (effDir) {
          entries.push({ top: resolve(effDir), rel: null, side: sideCall });
        }
      }
      if (entries.length) recordSessionWrites(input.baselineKey, entries, dataDir);
    }
  }
  if (isWrite && !isDryRun) {
    const effBase = resolveToolArgBaseDir(input.toolArgs, input.cwd) || resolve(input.cwd);
    const defGit = resolveGitRootFast(effBase) || resolveGitRootFast(input.cwd) || effBase;
    const fileCache = new Map(), cfgCache = new Map();
    const readCur = (abs) => { if (!fileCache.has(abs)) { let s = ""; try { s = openNoFollowRead(abs, 512 * 1024) ?? ""; } catch {} fileCache.set(abs, s); } return fileCache.get(abs); };
    const getCfg = (d) => { const k = resolve(d || input.cwd); if (!cfgCache.has(k)) cfgCache.set(k, loadProjectConfig(k, null, env)); return cfgCache.get(k); };
    const edits = extractWriteOperations(toolName, input.toolArgs, input.cwd).map((op) => {
      const abs = resolve(effBase, op.path), res = resolvePathRealOrMissing(abs, 64);
      if (res.unresolvable || !res.realAbs) return { path: normalizeRelPath(abs, defGit), rawPath: normalizeRelPath(abs, defGit), gitRoot: defGit, unresolvable: true };
      const gr = resolveGitRootFast(nearestDir(res.realAbs, effBase)) || defGit;
      const cur = op.kind === "overwrite" || op.kind === "append" ? readCur(res.realAbs) : null;
      return { path: normalizeRelPath(res.realAbs, gr), rawPath: normalizeRelPath(abs, defGit), realAbs: res.realAbs, gitRoot: gr, target: cur !== null ? cur : op.target, replacement: op.kind === "append" ? cur + op.replacement : op.replacement, unresolvable: false };
    });
    for (const e of edits) if (e.unresolvable) return formatPreToolResponse({ decision: "deny", reason: `[서킷브레이커 차단] 쓰기 대상 심볼릭 링크(${e.rawPath || e.path})의 실제 경로를 확인할 수 없어 편집을 차단했다.` }, input.host);
    const { ledger, deny } = policyDeny(input, edits, { dataDir, getCfg });
    if (deny) return deny;
    if (typeof input.toolArgs?.verify === "string" && input.toolArgs.verify.trim()) {
      if (protectedConfigWrite(input.toolArgs.verify, effBase)) return formatPreToolResponse({ decision: "deny", reason: protectedConfigReason(".hstack/config.json") }, input.host);
      const vTargets = shellWriteTargets(input.toolArgs.verify, effBase);
      if (vTargets.length) {
        const { deny: vDeny } = policyDeny(input, vTargets, { dataDir, getCfg, shell: true });
        if (vDeny) return vDeny;
      }
    }
    if (input.baselineKey) {
      const byRepo = new Map();
      for (const e of edits) {
        if (e.unresolvable || !e.realAbs || !e.gitRoot || !e.path || isExemptDocOrAssetPath(e.path)) continue;
        if (!byRepo.has(e.gitRoot)) byRepo.set(e.gitRoot, new Map());
        if (!byRepo.get(e.gitRoot).has(e.path)) byRepo.get(e.gitRoot).set(e.path, { absPath: e.realAbs, gitTop: e.gitRoot, relPath: e.path });
      }
      recordIgnoredBatch(input.baselineKey, byRepo, dataDir);
      recordSessionWrites(input.baselineKey, edits.filter((e) => !e.unresolvable && e.gitRoot && e.path && !e.path.startsWith("../") && !isExemptDocOrAssetPath(e.path)).map((e) => ({ top: e.gitRoot, rel: e.path, side: sideCall })), dataDir);
    }
    const isWorker = Boolean(input.rootConversationId && input.conversationId && input.rootConversationId !== input.conversationId);
    const tokens = Number(ledger?.latestContextTokens ?? 0);
    if (!isWorker && ledger?.available && (tokens >= AUTO_HANDOFF_TOKENS || Boolean(ledger.isThrashing))) {
      const tk = `${ledger.turnIndex}:${ledger.lastUserStepIndex ?? "none"}`;
      let shouldSave = true;
      if (input.conversationId) {
        try { updateSessionState(input.conversationId, (p) => { if (p.autoHandoffTurnKey === tk) { shouldSave = false; return p; } return { ...p, autoHandoffTurnKey: tk }; }, dataDir); } catch {}
      }
      if (shouldSave) {
        const tag = tokens >= RELAY_TOKENS ? `컨텍스트 포화(${tokens} 토큰)` : (tokens >= AUTO_HANDOFF_TOKENS ? `컨텍스트 임계 초과(${tokens} 토큰)` : "반복 실패 스래싱 감지");
        let sid = "";
        try { const s = saveHandoffSnapshot({ cwd: input.cwd, ledger, objective: ledger.lastUserPrompt || `선제 자동 인수인계 (${tag})`, verifiedFacts: [`감지 사유: ${tag}`], remainingTasks: [tokens >= RELAY_TOKENS ? "자동 세대 교체(--cli relay) 또는 격리 작업원(ham-agent)으로 남은 작업을 완수하라." : "격리 작업원(ham-agent 또는 self + Workspace: share)으로 남은 작업을 완수하라."], host: input.host, dataDir: opts.dataDir ?? null, env, auto: true }); if (s?.ok) sid = s.snapshotId; } catch {}
        const note = `[무인 선제 핸드오프${sid ? `:${sid}` : ""}] ${tag}로 자동 스냅샷을 저장했습니다. 격리 작업자나 --cli relay로 작업을 이어가세요.`;
        // agy PreToolUse는 안내문 필드를 받지 않으므로 다음 PreInvocation에서 전달한다.
        if (input.host === HOSTS.ANTIGRAVITY) { try { queueAgyContext(input.conversationId, note, dataDir); } catch {} }
        return formatPreToolResponse({ decision: "allow", additionalContext: note }, input.host);
      }
    }
  }
  return formatPreToolResponse({ decision: "allow" }, input.host);
}
// 예전 매니페스트가 이 파일을 직접 실행하던 세션을 위한 호환 진입점. 새 매니페스트는 hooks/entry.mjs를 쓴다.
if (isMainModule(import.meta.url)) runHookCli((raw) => handlePreToolGate(raw), { failClosedDeny: true, host: HOSTS.ANTIGRAVITY });
