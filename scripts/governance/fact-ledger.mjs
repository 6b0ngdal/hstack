// 계층 2 거버넌스: 선언적 쉘 명령 분류기, Git 원장, 증분 체크포인트 트랜스크립트 팩트 원장, 설정 로더
import { closeSync, constants as fsConst, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { defaultDataDir, isSymlink, normalizeRelPath, readJsonSafe, resolveGitRootFast, resolvePathRealOrMissing, runGit, safeParseJson, sha256, writeFileAtomic } from "../core/io.mjs";
import { CONFIG_DIR_NAME, CONFIG_FILE_NAME, DEFAULT_CONFIG, isExemptDocOrAssetPath, resolveEffectiveSquadMode, MARKERS, READ_TOOL_NAMES, RUN_CHECKS_TOOL_NAMES, sanitizePlainObject, SHELL_TOOL_NAMES, SUBAGENT_TOOL_NAMES, VERIFICATION_TOOL_NAMES, WRITE_TOOL_NAMES } from "./constants.mjs";
import { extractFilePathsFromToolArgs, extractWriteOperations, findSubagentPrompt, findSubagentType, MAX_TRANSCRIPT_BYTES, normalizeToolName, parseClaudeTranscript, resolveToolArgBaseDir, unwrapLazyMcpCall } from "../host/host.mjs";
import { isPiSessionHeader, parsePiSessionTranscript } from "../host/pi-transcript.mjs";
import { detectDestructiveEdit } from "./decide-gate.mjs";

const VERIFY_CMD_RE = /^\s*(?:(?:\.\/)?node_modules\/\.bin\/)?(?:node\s+(?:--test\b|--check\b|(?:[A-Za-z0-9_./~-]*\/)?test\/tiers\.mjs\b|(?:[A-Za-z0-9_./~-]*\/)?(?:tests?|scripts|bin)\/[A-Za-z0-9_./-]*(?:test|check|verify|validate|lint|tiers)[A-Za-z0-9_./-]*\.m?js\b|(?:[A-Za-z0-9_./~-]*\/)?setup\.m?js\s+doctor\b|(?:[A-Za-z0-9_./~-]*\/)?server\.m?js\s+--cli\s+(?:verify\b|loop2\s+(?:rules\s+check|dry-run|run|status)\b))|(?:npm|pnpm|yarn|bun|deno)\s+(?:(?:--prefix|--filter|--cwd|-[Cc])\s+\S+\s+)*(?:exec\s+|run\s+)?(?:[A-Za-z0-9_.-]+[-_:])?(?:test|lint|check|typecheck|build|verify|validate|doctor|vitest|tsc|eslint|playwright)(?:[-_:][A-Za-z0-9_.-]+)?\b|npx\s+(?:tsc|eslint|vitest|jest|playwright|biome)\b|playwright\s+test\b|python3?\s+-m\s+(?:unittest|pytest|py_compile|compileall|doctest|mypy|ruff|flake8)\b|(?:uv\s+run|uvx|poetry\s+run|pipenv\s+run)\s+(?:pytest|ruff|mypy|flake8|python3?\s+-m\s+unittest)\b|(?:pytest|vitest|jest|mocha|phpunit|rspec|ctest|shellcheck|tsc|eslint|ruff|mypy|flake8)\b|(?:cargo|go|dotnet|swift|flutter|mix|gradle|mvn|make)\s+(?:test|check|clippy|vet|build|analyze)\b|(?:ba)?sh\s+-n\b|(?:[A-Za-z0-9_./~-]*\/)?(?:agy|claude)\s+plugins?\s+validate\b|(?:[A-Za-z0-9_./~-]*\/)?genius-harness\s+doctor\b|(?:[A-Za-z0-9_./~-]*\/)?agyfast-rs\s+cli\s+check\b)/i;
const STRICT_READONLY_RE = /^\s*(?:git(?:\s+-C\s+[^\s;&|<>`$()]+)*\s+(?:status|diff|log|show|rev-parse|ls-files|describe|blame|grep|shortlog|branch(?:\s+(?:-[alrv]+|--list|--show-current|--all|--remotes|--verbose))*\s*$|tag(?:\s+(?:-l|--list)(?:\s+\S+)*)?\s*$|remote(?:\s+(?:-v|--verbose|show\s+\S+|get-url\s+\S+))?\s*$)|(?:hermes|omh)\s+(?:auth\s+status|status|config\s+(?:check|show|get|list)|version)\b|(?:[A-Za-z0-9_./~-]*\/)?agy\s+(?:--version|-v|--help|help|plugins?\s+list|mcp\s+list|agents?|models|usage)\b|(?:[A-Za-z0-9_./~-]*\/)?claude\s+(?:--version|-v|--help|plugins?\s+list|mcp\s+list)\b|(?:[A-Za-z0-9_./~-]*\/)?agyfast-rs\s+cli\s+(?:--help|search|outline|slices|snapshot|worker-brief)\b|(?:[A-Za-z0-9_./~-]*\/)?sha256sum\b|gh\s+(?:run|workflow|pr|issue|repo|release)\s+(?:list|view|status)\b|true\s*$|ls\b|cat\b|diff\b|echo\b|printf\b|sort\b(?![^|;&]*\s-[a-zA-Z]*o)|head\b|tail\b|wc\b|stat\b|file\b|pwd\b|which\b|env\s*$|printenv\b|id\b|whoami\b|uname\b|rg\b|grep\b|find\b|du\b|df\b|ps\b|jq\b|node\s+(?:-v|--version)\b|sed\s+-n\s+(?:\d+|\$)(?:,(?:\d+|\$))?p(?:\s+[^\s-]\S*)+\s*$)/i;
const VERIFY_WRITE_RE = /(?:^|\s)(?:--fix|--write|--apply(?:-unsafe)?|-u|--update|--update-?snapshots?|--snapshot-update|--test-update-snapshots)(?==|\s|$)|\bruff\s+format\b(?!.*\s--(?:check|diff)(?=\s|$))/i;
const SAFE_CD_RE = /^\s*cd\s+[^;&|<>`$()]+$/i;
const LEADING_ENV_RE = /^\s*(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)+/i;
// env 명령 접두어: 환경을 지우거나(-i, -u, --unset) 변수만 넣는 형태만 벗긴다. -S·-C 같은 실행을 바꾸는 옵션은 남겨 검증으로 인정하지 않는다.
const ENV_CMD_PREFIX_RE = /^\s*env(?:\s+(?:-i|-|--ignore-environment|-u\s*[A-Z_][A-Z0-9_]*|--unset(?:=|\s+)[A-Z_][A-Z0-9_]*|[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)))*\s+/i;
export const stripLeadingEnv = (part) => String(part ?? "").replace(ENV_CMD_PREFIX_RE, "").replace(LEADING_ENV_RE, "").trim();
const DANGEROUS_LEADING_ENV_RE = /(?:^|\s)(?:PYTHONSTARTUP|PYTHONPATH|RUBYOPT|PERL5OPT|JAVA_TOOL_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|BASH_ENV|ENV|GIT_SSH_COMMAND|NPM_CONFIG_SCRIPT_SHELL|NODE_OPTIONS)=/i;
const WRITE_HAZARD_RE = /(?:[\r\n]|\$\(|`|[()]|>>?|(?:^|\s)--(?:output|pre|ext-diff)(?==|\s|$)|\b(?:tee|rm|mv|cp|chmod|chown|mkdir|touch|ln|dd|install|truncate|curl|wget|eval)\b|\bsed\s+(?:-[a-z]*i|--in-place)\b|\bperl\b[^|;&]*\s-[a-z]*i(?:\S|\s|$)|\bfind\b[^|;&]*\s-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)(?=\s|$)|\bgit\s+(?:add|commit|push|checkout|switch|reset|restore|clean|rm|mv|apply|merge|rebase|cherry-pick|stash)\b|\bpython3?\s+[^\s|;&]*-c(?=\s|$)|\bnode\b[^|;&]*\s-(?:[a-z]*[ep](?=\s|$)|-eval|-print)|<<['"]?\w)/i;
const GIT_CONFIG_EXEC_RE = /\bgit\b[^|;&]*(?:\s-c(?:\S|\s|$)|\s--config-env(?==|\s|$))/;
const GIT_PAGER_EXEC_RE = /\bgit\b[^|;&]*\sgrep\b[^|;&]*\s(?:-[A-Za-z]*O|--op)/;
const VERIFY_EXEC_INJECTION_RE = /(?:^|\s)(?:--import|--require|-r|--loader|--experimental-loader|--eval|--version|--help|-h|-V|--dry-run|--collect-only|--co|--no-run|--list|--list-tests|--listTests|--show-only)(?==|\s|$)|\bnode\b[^|;&]*\s-[a-z]*r(?=\s|$)|\bmake\b[^|;&]*\s-(?:[a-z]*[nfq](?=\s|$)|-just-print|--file(?==|\s|$))|\bgo\s+test\b[^|;&]*\s-list(?==|\s|$)|\bctest\b[^|;&]*\s-N(?=\s|$)|\bvitest\s+list\b/i;
const SAFE_REDIR_RE = /(?:^|\s)(?:2>&1|1>&2|(?:[12]|&)?>\s*\/dev\/null)(?=$|\s|&&|\|\||;|\||&)/g;
const LOOPBACK_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?(?:[/?#][^\s]*)?$/i;
const CURL_SAFE_SHORT_RE = /^-[sSiILfkv]+$/;
const CURL_SAFE_LONG_FLAGS = new Set(["--silent", "--show-error", "--location", "--fail", "--fail-with-body", "--head", "--include", "--insecure", "--verbose", "--ipv4", "--ipv6"]);
const CURL_NUM_OPT_FLAGS = new Set(["-m", "--max-time", "--connect-timeout"]);
const CURL_NUM_OPT_EQ_RE = /^--(?:max-time|connect-timeout)=\d+(?:\.\d+)?$/;
const NUM_SECONDS_RE = /^\d+(?:\.\d+)?$/;
const FILE_OP_BINS = new Set(["mkdir", "touch", "rm", "rmdir", "cp", "mv", "ln"]);
const OUTSIDE_REDIR_RE = /(^|\s)(?:\d|&)?>>?\s*(\/[^\s;&|<>`$()'"\\]+)(?=$|\s|;|&|\|)/g;

function isPathInsideRoot(filePath, rootDir) {
  if (!filePath || !rootDir) return false;
  const rel = normalizeRelPath(filePath, rootDir);
  return Boolean(rel && !isAbsolute(rel) && !rel.startsWith("/") && rel !== ".." && !rel.startsWith("../"));
}
function isLoopbackReadOnlyCurlPart(part) {
  const toks = tokenizeShellSegment(part);
  if (!toks.length) return false;
  let idx = 0;
  while (idx < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[idx])) {
    if (DANGEROUS_LEADING_ENV_RE.test(toks[idx])) return false;
    idx++;
  }
  if (toks[idx] !== "curl" && !toks[idx]?.endsWith("/curl")) return false;
  let hasUrl = false;
  for (let i = idx + 1; i < toks.length; i++) {
    const t = toks[i];
    if (CURL_SAFE_SHORT_RE.test(t) || CURL_SAFE_LONG_FLAGS.has(t) || CURL_NUM_OPT_EQ_RE.test(t)) continue;
    if (CURL_NUM_OPT_FLAGS.has(t)) {
      if (i + 1 >= toks.length || !NUM_SECONDS_RE.test(toks[++i])) return false;
      continue;
    }
    if (LOOPBACK_URL_RE.test(t)) { hasUrl = true; continue; }
    return false;
  }
  return hasUrl;
}
function isLoopbackReadOnlyCurl(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  const { segs, hasNonAnd, hasHazard } = analyzeShell(cmd.trim().replace(SAFE_REDIR_RE, " ").trim());
  if (!segs.length || hasNonAnd || hasHazard) return false;
  return segs.some(isLoopbackReadOnlyCurlPart) && segs.every((p) => isLoopbackReadOnlyCurlPart(p) || isReadOnlyPart(p) || SAFE_CD_RE.test(tokenizeShellSegment(p).join(" ") || p));
}
export function shellTouchesOutsideOnly(cmd, baseCwd, gitRoot) {
  if (!cmd || !gitRoot) return false;
  if (isLoopbackReadOnlyCurl(cmd)) return true;
  const realGitRoot = resolvePathRealOrMissing(gitRoot).realAbs ?? resolve(gitRoot);
  // 저장소 안도, 저장소를 품은 상위 폴더도 아닌 경로만 바깥이다.
  const outside = (abs) => { const r = resolvePathRealOrMissing(abs); return Boolean(!r.unresolvable && r.realAbs && r.realAbs !== realGitRoot && !isPathInsideRoot(r.realAbs, realGitRoot) && !isPathInsideRoot(realGitRoot, r.realAbs)); };
  // 저장소 밖 절대 경로로 보내는 출력 저장은 떼어 내고 바깥 쓰기로 센다. 그 밖의 출력 저장은 위험 조각으로 남는다.
  let redirectOutside = false;
  const cleaned = String(cmd).trim().replace(SAFE_REDIR_RE, " ").replace(OUTSIDE_REDIR_RE, (m, lead, target) => (outside(target) ? ((redirectOutside = true), lead) : m)).trim();
  const { segs, hasHazard } = analyzeShell(cleaned);
  if (!segs.length || hasHazard || cleaned.includes("$")) return false;
  if (cleaned.includes(gitRoot) || cleaned.includes(realGitRoot)) return false;
  let curBase = resolvePathRealOrMissing(baseCwd || gitRoot).realAbs ?? resolve(baseCwd || gitRoot);
  let sawOutsideGit = redirectOutside;
  for (const seg of segs) {
    const toks = tokenizeShellSegment(seg);
    if (!toks.length) continue;
    let idx = 0;
    while (idx < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[idx])) {
      if (DANGEROUS_LEADING_ENV_RE.test(toks[idx]) || /^(?:GIT_WORK_TREE|GIT_DIR)=/.test(toks[idx])) return false;
      idx++;
    }
    const bin = toks[idx] ?? "";
    if (bin === "cd") {
      if (toks.length !== idx + 2) return false;
      const res = resolvePathRealOrMissing(resolve(curBase, toks[idx + 1]));
      if (res.unresolvable || !res.realAbs || res.realAbs === realGitRoot || isPathInsideRoot(res.realAbs, realGitRoot)) return false;
      curBase = res.realAbs;
      continue;
    }
    if (isReadOnlyPart(seg) || isLoopbackReadOnlyCurlPart(seg)) continue;
    // 파일 조작 명령은 대상이 모두 저장소 밖일 때만 바깥 쓰기다(옵션이 아닌 인자를 모두 경로로 본다).
    if (FILE_OP_BINS.has(basename(bin))) {
      const operands = toks.slice(idx + 1).filter((t) => t !== "--" && !t.startsWith("-"));
      if (!operands.length || !operands.every((t) => outside(resolve(curBase, t)))) return false;
      sawOutsideGit = true;
      continue;
    }
    if (bin === "git" || bin.endsWith("/git")) {
      if (GIT_CONFIG_EXEC_RE.test(seg) || /\b(?:--work-tree|--git-dir)\b/.test(seg)) return false;
      let targetDir = curBase;
      const rest = [];
      for (let i = idx + 1; i < toks.length; i++) {
        if (toks[i] === "-C" && toks[i + 1]) { targetDir = resolve(curBase, toks[++i]); }
        else if (toks[i].startsWith("-C") && toks[i].length > 2) { targetDir = resolve(curBase, toks[i].slice(2)); }
        else rest.push(toks[i]);
      }
      const targetRes = resolvePathRealOrMissing(targetDir);
      if (targetRes.unresolvable || !targetRes.realAbs) return false;
      const realTarget = targetRes.realAbs;
      const targetRoot = resolveGitRootFast(realTarget) || realTarget;
      if (realTarget === realGitRoot || targetRoot === realGitRoot || isPathInsideRoot(realTarget, realGitRoot) || isPathInsideRoot(targetRoot, realGitRoot)) return false;
      for (let i = 1; i < rest.length; i++) {
        const arg = rest[i];
        if (!arg || arg.startsWith("-")) continue;
        if (arg.includes("/") || arg.startsWith(".")) {
          const cand = resolvePathRealOrMissing(resolve(realTarget, arg));
          if (cand.unresolvable || !cand.realAbs || cand.realAbs === realGitRoot || isPathInsideRoot(cand.realAbs, realGitRoot)) return false;
        }
      }
      sawOutsideGit = true;
      continue;
    }
    return false;
  }
  return sawOutsideGit;
}

export function tokenizeShellSegment(seg) {
  const out = []; let cur = "", q = "", inTok = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (q) { if (q === "'" || ch !== "\\") { if (ch === q) q = ""; else cur += ch; } else if (i + 1 < seg.length) cur += seg[++i]; continue; }
    if (ch === "'" || ch === '"') { q = ch; inTok = true; continue; }
    if (ch === "\\" && i + 1 < seg.length) { cur += seg[++i]; inTok = true; continue; }
    if (/\s/.test(ch)) { if (inTok) { out.push(cur); cur = ""; inTok = false; } continue; }
    cur += ch; inTok = true;
  }
  if (inTok) out.push(cur);
  return out;
}
function analyzeShell(cmd) {
  const segs = []; let cur = "", q = "", hasNonAnd = false, hasHazard = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i], nx = cmd[i + 1];
    if (q) { if (q === '"' && ((ch === "$" && nx === "(") || ch === "`")) hasHazard = true; cur += ch; if (ch === "\\" && q === '"' && i + 1 < cmd.length) cur += cmd[++i]; else if (ch === q) q = ""; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === "\\" && i + 1 < cmd.length) { cur += ch + cmd[++i]; continue; }
    if (ch === "`" || (ch === "$" && nx === "(") || ch === "(" || ch === ")" || ch === "\r" || ch === ">" || (ch === "<" && nx === "<")) hasHazard = true;
    if (ch === ";" || ch === "\n") { if (ch === "\n") hasHazard = true; hasNonAnd = true; if (cur.trim()) segs.push(cur.trim()); cur = ""; continue; }
    if (ch === "&" && nx === "&") { if (cur.trim()) segs.push(cur.trim()); cur = ""; i++; continue; }
    if (ch === "|" && nx === "|") { hasNonAnd = true; if (cur.trim()) segs.push(cur.trim()); cur = ""; i++; continue; }
    if (ch === "|" || ch === "&") { hasNonAnd = true; if (cur.trim()) segs.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur.trim());
  return { segs, hasNonAnd, hasHazard };
}
export const splitShellSegments = (cmd) => analyzeShell(String(cmd ?? "")).segs;
function segHazard(part) {
  const u = tokenizeShellSegment(part).join(" ");
  return WRITE_HAZARD_RE.test(part) || WRITE_HAZARD_RE.test(u) || GIT_CONFIG_EXEC_RE.test(part) || GIT_CONFIG_EXEC_RE.test(u) || GIT_PAGER_EXEC_RE.test(part) || GIT_PAGER_EXEC_RE.test(u) || DANGEROUS_LEADING_ENV_RE.test(part) || DANGEROUS_LEADING_ENV_RE.test(u);
}
function isSafeAgyFastCliCheckPart(part) {
  const toks = tokenizeShellSegment(part);
  let i = 0;
  while (i < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i])) i++;
  if (i + 2 >= toks.length) return false;
  const bin = toks[i].replace(/\\/g, "/");
  if (!(bin === "agyfast-rs" || bin.endsWith("/agyfast-rs")) || toks[i + 1] !== "cli" || toks[i + 2] !== "check") return false;
  const cmds = [];
  const valFlags = new Set(["--cwd", "--timeout", "--timeout-sec", "--max-chars", "--concurrency", "--output-mode", "-C"]);
  for (let j = i + 3; j < toks.length; j++) {
    const t = toks[j];
    if (t === "--") { cmds.push(...toks.slice(j + 1)); break; }
    if (valFlags.has(t)) { j++; continue; }
    if (t.startsWith("-")) continue;
    cmds.push(t);
  }
  return cmds.length > 0 && cmds.every((c) => classifyCommand(c) === "verification");
}
function isVerifyPart(part) {
  if (DANGEROUS_LEADING_ENV_RE.test(part)) return false;
  const noEnv = stripLeadingEnv(part);
  const core = stripLeadingEnv(tokenizeShellSegment(noEnv).join(" ") || noEnv);
  if (!VERIFY_CMD_RE.test(core) || VERIFY_EXEC_INJECTION_RE.test(core)) return false;
  if (/^\s*(?:[A-Za-z0-9_./~-]*\/)?agyfast-rs\s+cli\s+check\b/i.test(core)) {
    return isSafeAgyFastCliCheckPart(noEnv);
  }
  return true;
}
const isReadOnlyPart = (part) => { const core = /^\s*env\s+\S/i.test(part) ? stripLeadingEnv(part) : part; return Boolean(core) && STRICT_READONLY_RE.test(tokenizeShellSegment(core).join(" ") || core) && !segHazard(part); };
export function classifyCommand(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return "other";
  const { segs, hasNonAnd, hasHazard } = analyzeShell(cmd.trim().replace(SAFE_REDIR_RE, " ").trim());
  if (!segs.length) return "other";
  if (hasHazard || segs.some(segHazard)) return "mutation";
  if (!hasNonAnd && segs.some(isVerifyPart) && segs.every((p) => isVerifyPart(p) || isReadOnlyPart(p) || SAFE_CD_RE.test(tokenizeShellSegment(p).join(" ") || p))) return "verification";
  return segs.every(isReadOnlyPart) ? "readonly" : "mutation";
}
// Stop의 배경 검증 대기 판정 전용(R5 완료 증거와 별개): 안전한 검증 명령 뒤에 읽기 전용 파이프(tail·head·grep 등)가 붙은 경우만 대기로 인정한다.
function isTailFollowPart(part) {
  const toks = tokenizeShellSegment(stripLeadingEnv(part) || part);
  if (!toks.length || basename(toks[0]) !== "tail") return false;
  for (const t of toks.slice(1)) {
    if (t === "--") break;
    if (/^--(?:follow(?:=.*)?|retry)$/.test(t) || /^-[a-zA-Z]*[fF]/.test(t)) return true;
  }
  return false;
}
function isSafePipeFilterPart(part) {
  return isReadOnlyPart(part) && !segHazard(part) && !isTailFollowPart(part);
}
export function isPendingVerifyCommand(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  const cleaned = cmd.trim().replace(SAFE_REDIR_RE, " ").trim();
  if (!cleaned) return false;
  const chains = [];
  let curPipe = [], cur = "", q = "";
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i], nx = cleaned[i + 1];
    if (q) {
      if (q === '"' && ((ch === "$" && nx === "(") || ch === "`")) return false;
      cur += ch;
      if (ch === "\\" && q === '"' && i + 1 < cleaned.length) cur += cleaned[++i];
      else if (ch === q) q = "";
      continue;
    }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === "\\" && i + 1 < cleaned.length) { cur += ch + cleaned[++i]; continue; }
    if (ch === "`" || (ch === "$" && nx === "(") || ch === "(" || ch === ")" || ch === "\r" || ch === "\n" || ch === ">" || (ch === "<" && nx === "<") || ch === ";") return false;
    if (ch === "&" && nx === "&") {
      if (!cur.trim()) return false;
      curPipe.push(cur.trim()); chains.push(curPipe); curPipe = []; cur = ""; i++; continue;
    }
    if (ch === "&") return false;
    if (ch === "|" && nx === "|") return false;
    if (ch === "|") {
      if (!cur.trim()) return false;
      curPipe.push(cur.trim()); cur = ""; continue;
    }
    cur += ch;
  }
  if (q || !cur.trim()) return false;
  curPipe.push(cur.trim());
  chains.push(curPipe);
  let hasVerify = false;
  for (const pipe of chains) {
    if (pipe.some((s) => segHazard(s) || isTailFollowPart(s))) return false;
    const head = pipe[0];
    const headClean = stripLeadingEnv(tokenizeShellSegment(head).join(" ") || head);
    const headIsVerify = isVerifyPart(head) && !VERIFY_WRITE_RE.test(headClean);
    if (headIsVerify) hasVerify = true;
    if (pipe.length === 1) {
      if (!headIsVerify && !isReadOnlyPart(head) && !SAFE_CD_RE.test(tokenizeShellSegment(head).join(" ") || head)) return false;
    } else {
      if (!headIsVerify && !isReadOnlyPart(head)) return false;
      if (!pipe.slice(1).every(isSafePipeFilterPart)) return false;
    }
  }
  return hasVerify;
}
// 셸 명령이 파일을 바꿀 수 있는가: 변경 명령, 쓰기 옵션을 단 검증 명령(--fix, -u, ruff format), 위험 조각이 든 명령.
// git add·commit만 있는 명령과 로컬 주소 읽기 curl은 작업 트리를 바꾸지 않는다.
export function isShellWriteCommand(cmd, kind = classifyCommand(cmd)) {
  const stripped = String(cmd ?? "").replace(SAFE_REDIR_RE, " ").trim(), parts = stripped ? splitShellSegments(stripped) : [];
  if (!stripped || isLoopbackReadOnlyCurl(stripped)) return false;
  const hasGitOnlyHazard = parts.some((p) => /[><]|\$\(|`/.test(p) || DANGEROUS_LEADING_ENV_RE.test(p) || GIT_CONFIG_EXEC_RE.test(p));
  if (!hasGitOnlyHazard && parts.length > 0 && parts.every((p) => /^git(?:\s+-C\s+\S+)*\s+(?:add|commit)\b/i.test(tokenizeShellSegment(p).join(" ") || p))) return false;
  const verifyWrites = kind === "verification" && parts.some((p) => VERIFY_WRITE_RE.test(stripLeadingEnv(tokenizeShellSegment(p).join(" ") || p)));
  return kind === "mutation" || verifyWrites || parts.some(segHazard);
}
export function isStrictlyReadOnlyShell(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  const { segs, hasHazard } = analyzeShell(cmd.trim().replace(SAFE_REDIR_RE, " ").trim());
  return segs.length > 0 && !hasHazard && segs.every(isReadOnlyPart);
}
// 전역 설정은 실제 프로세스에서 항상 운영체제 사용자 홈(os.userInfo)에서 읽는다. HOME·HSTACK_GLOBAL_CONFIG·NODE_TEST_CONTEXT
// 환경변수는 호출자가 바꿀 수 있으므로 무시하고, 테스트가 process.env가 아닌 env 객체를 직접 넘길 때만 덮어쓰기를 허용한다.
function userConfigPath() {
  let home = "";
  try { home = userInfo().homedir; } catch {}
  return join(resolve(home || homedir()), CONFIG_DIR_NAME, CONFIG_FILE_NAME);
}
function resolveGlobalConfigPath(env = process.env) {
  if (!env || env === process.env) return userConfigPath();
  const explicit = typeof env.HSTACK_GLOBAL_CONFIG === "string" ? env.HSTACK_GLOBAL_CONFIG.trim() : "";
  if (explicit) return resolve(explicit);
  if (env.NODE_TEST_CONTEXT) return null;
  const h = typeof env.HOME === "string" ? env.HOME.trim() : "";
  return h ? join(resolve(h), CONFIG_DIR_NAME, CONFIG_FILE_NAME) : userConfigPath();
}
export function loadProjectConfig(cwd = process.cwd(), knownRoot = null, env = process.env) {
  const root = knownRoot || resolveGitRootFast(cwd) || resolve(cwd), p = join(root, CONFIG_DIR_NAME, CONFIG_FILE_NAME);
  const gp = resolveGlobalConfigPath(env);
  const gRaw = gp && gp !== p ? readJsonSafe(gp, null) : null;
  const pRaw = readJsonSafe(p, null);
  const hasG = Boolean(gRaw && typeof gRaw === "object" && !Array.isArray(gRaw));
  const hasP = Boolean(pRaw && typeof pRaw === "object" && !Array.isArray(pRaw));
  if (!hasG && !hasP) return { ...DEFAULT_CONFIG, _configPath: null };
  const g = hasG ? sanitizePlainObject(gRaw) : {}, pc = hasP ? sanitizePlainObject(pRaw) : {};
  const c = { ...g, ...pc }, nt = Number(c.nativeVerifyTimeoutMs);
  // 비용 잠금: 전역이든 프로젝트든 한쪽이라도 off면 off. 프로젝트 설정은 끄는 방향으로만 작동한다.
  const squadOff = g.squadMode === "off" || pc.squadMode === "off";
  const agyRoutingRaw = String(c.agyModelRouting ?? "").trim().toLowerCase();
  const agyModelRouting = ["inherit", "gemini4", "on", "off"].includes(agyRoutingRaw)
    ? (agyRoutingRaw === "on" ? "gemini4" : (agyRoutingRaw === "off" ? "inherit" : agyRoutingRaw))
    : DEFAULT_CONFIG.agyModelRouting;
  return {
    ...DEFAULT_CONFIG, ...c,
    auditMode: ["auto", "always", "off"].includes(c.auditMode) ? c.auditMode : DEFAULT_CONFIG.auditMode,
    hamMode: ["on", "off"].includes(c.hamMode) ? c.hamMode : DEFAULT_CONFIG.hamMode,
    squadMode: squadOff ? "off" : DEFAULT_CONFIG.squadMode,
    agyModelRouting,
    language: typeof c.language === "string" && c.language.trim() ? c.language.trim() : DEFAULT_CONFIG.language,
    proseMode: ["advisory", "strict", "off"].includes(c.proseMode) ? c.proseMode : DEFAULT_CONFIG.proseMode,
    sensitivePaths: Array.isArray(c.sensitivePaths) ? c.sensitivePaths.filter((x) => typeof x === "string" && x.trim()) : [],
    ...(Number.isFinite(nt) && nt >= 1000 ? { nativeVerifyTimeoutMs: Math.floor(nt) } : {}),
    _configPath: hasP ? p : gp,
  };
}
// squad 비용 잠금의 단일 판정: 주어진 폴더 중 하나라도 설정(전역·프로젝트)이나 환경변수로 off면 true.
export function isSquadDisabled(dirs, env = process.env) {
  const list = new Set(dirs.filter(Boolean).map((d) => resolve(String(d))));
  if (!list.size) list.add(resolve(process.cwd()));
  return [...list].some((d) => resolveEffectiveSquadMode(loadProjectConfig(d, null, env), env) === "off");
}
export function readGitLedger(cwd = process.cwd()) {
  const root = resolveGitRootFast(cwd);
  if (!root) return { available: false, gitRoot: null, branch: "", head: "", modifiedFiles: [], untrackedFiles: [], allDirtyFiles: [], diffStatLines: 0 };
  const st = runGit(root, ["status", "--porcelain=v2", "--branch", "-z", "-uall"]);
  const mod = [], unt = [];
  let head = "", branch = "", hasHead = false;
  if (st.ok && st.stdout) {
    const entries = st.stdout.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e) continue;
      if (e.startsWith("# branch.oid ")) { const oid = e.slice(13).trim(); hasHead = /^[0-9a-f]{7,64}$/i.test(oid); if (hasHead) head = oid.slice(0, 7); }
      else if (e.startsWith("# branch.head ")) branch = e.slice(14).trim();
      else if (e.startsWith("1 ")) mod.push(e.split(" ").slice(8).join(" "));
      else if (e.startsWith("2 ")) { mod.push(e.split(" ").slice(9).join(" ")); i++; }
      else if (e.startsWith("u ")) mod.push(e.split(" ").slice(10).join(" "));
      else if (e.startsWith("? ")) unt.push(e.slice(2));
    }
  }
  const sum = (r) => (r.ok ? r.stdout.split(/\r?\n/).reduce((a, l) => { const [x, y] = l.split("\t"); return a + (Number(x) || 0) + (Number(y) || 0); }, 0) : 0);
  const diffStatLines = mod.length === 0 ? 0 : (hasHead ? sum(runGit(root, ["diff", "HEAD", "--numstat"])) : sum(runGit(root, ["diff", "--numstat"])) + sum(runGit(root, ["diff", "--cached", "--numstat"])));
  return { available: true, gitRoot: root, branch: hasHead ? (branch === "(detached)" ? "HEAD" : branch) : "", head, modifiedFiles: mod, untrackedFiles: unt, allDirtyFiles: [...new Set([...mod, ...unt])], diffStatLines };
}
export function detectTestInfrastructure(cwd = process.cwd()) {
  const root = resolveGitRootFast(cwd) || resolve(cwd), pkg = readJsonSafe(join(root, "package.json"), null);
  const hasPkg = Boolean(pkg?.scripts?.test && !/no test specified/i.test(pkg.scripts.test));
  const hasTestDir = ["test", "tests", "__tests__"].some((d) => existsSync(join(root, d)));
  const hasPy = existsSync(join(root, "pytest.ini")) || existsSync(join(root, "pyproject.toml"));
  const hasCargo = existsSync(join(root, "Cargo.toml")), hasGo = existsSync(join(root, "go.mod"));
  const runners = [...(hasPkg ? ["npm test"] : []), ...(hasTestDir ? ["node --test"] : []), ...(hasPy ? ["pytest"] : []), ...(hasCargo ? ["cargo test"] : []), ...(hasGo ? ["go test ./..."] : [])];
  return { detected: runners.length > 0, runners };
}
export function classifySubagentRole(subType = "", prompt = "", roleTitle = "", args = {}) {
  const t = String(subType ?? "").trim(), p = String(prompt ?? "");
  const candidates = [t, String(args?.role ?? "").trim(), String(args?.subagent_type ?? "").trim(), String(args?.TypeName ?? "").trim()].filter(Boolean);
  for (const cand of candidates) {
    if (/(?:^|:)(?:ham-auditor|hstack-auditor)$/i.test(cand)) return "auditor";
    if (/(?:^|:)(?:ham-challenger|hstack-challenger)$/i.test(cand)) return "challenger";
    if (/(?:^|:)(?:ham-agent|hstack-worker)$/i.test(cand)) return "worker";
  }
  if (/^research$/i.test(t)) {
    if (/(?:^|[\s"'`(/\\])agents[/\\](?:ham-auditor|hstack-auditor)\.md\b/i.test(p)) return "auditor";
    if (/(?:^|[\s"'`(/\\])agents[/\\](?:ham-challenger|hstack-challenger)\.md\b/i.test(p)) return "challenger";
  }
  if (/^self$/i.test(t)) {
    const ws = String(args?.Workspace ?? args?.workspace ?? "").toLowerCase();
    if (ws === "share" || ws === "branch" || /agents[/\\](?:ham-agent|hstack-worker)\.md\b/i.test(p)) return "worker";
  }
  return "other";
}
function resolveTranscriptPath(tp) {
  if (!tp || typeof tp !== "string") return null;
  const n = basename(tp);
  if (n === "transcript.jsonl" || n === "transcript_full.jsonl") {
    const d = dirname(tp), full = join(d, "transcript_full.jsonl"), sh = join(d, "transcript.jsonl");
    return (existsSync(full) && !isSymlink(full)) ? full : ((existsSync(sh) && !isSymlink(sh)) ? sh : null);
  }
  return existsSync(tp) && !isSymlink(tp) ? tp : null;
}
function parseAgyLines(raw, startIdx = 0) {
  const events = []; let idx = startIdx;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = safeParseJson(line, null);
    if (!row || typeof row !== "object") continue;
    const stepIndex = Number.isFinite(Number(row.step_index ?? row.stepIndex)) ? Number(row.step_index ?? row.stepIndex) : idx;
    idx++;
    const type = String(row.type ?? "").toUpperCase();
    if (type === "USER_INPUT" && row.source !== "SYSTEM" && row.source !== "SYSTEM_SDK") events.push({ type: "USER_INPUT", stepIndex, content: String(row.content ?? row.text ?? "") });
    else if (type === "COMPACT_BOUNDARY") events.push({ type: "COMPACT_BOUNDARY", stepIndex, postTokens: Number(row.postTokens ?? 0) });
    else if (type === "PLANNER_RESPONSE") {
      const toolCalls = (Array.isArray(row.toolCalls ?? row.tool_calls) ? (row.toolCalls ?? row.tool_calls) : []).map((tc) => { const l = unwrapLazyMcpCall(tc.name ?? tc.toolName ?? "", tc.args ?? tc.arguments ?? tc.input ?? {}); return { id: tc.id ?? tc.toolUseId ?? "", name: l.toolName, args: l.toolArgs }; });
      const u = row.usage ?? (row.input_tokens !== undefined ? { input_tokens: row.input_tokens ?? 0, cache_creation_tokens: row.cache_creation_tokens ?? 0, cache_read_tokens: row.cache_read_tokens ?? 0 } : null);
      events.push({ type: "PLANNER_RESPONSE", stepIndex, toolCalls, content: String(row.content ?? ""), thinking: String(row.thinking ?? ""), usage: u });
    } else if (type === "TOOL_CALL") {
      const l = unwrapLazyMcpCall(row.name ?? row.toolName ?? "", row.args ?? row.arguments ?? row.input ?? {});
      events.push({ type: "TOOL_CALL", stepIndex, id: row.id ?? row.toolUseId ?? "", name: l.toolName, args: l.toolArgs });
    } else if (type === "SYSTEM_MESSAGE" && row.source === "SYSTEM") {
      const c = String(row.content ?? "");
      const bg = /\[Message\][^\n]*?\bsender=([0-9a-f-]{36}\/task-\d+)\b[^\n]*?\bcontent=Task id "\1" (finished|was canceled) with result:\r?\n([\s\S]*)$/.exec(c);
      if (bg) events.push({ type: "BG_TASK_RESULT", stepIndex, taskId: bg[1], outcome: bg[2] === "finished" ? "finished" : "canceled", content: bg[3].replace(/\s*<\/SYSTEM_MESSAGE>\s*$/, "") });
      else {
        const sub = /\[Message\][^\n]*?\bsender=([A-Za-z0-9-]{8,80})\b[^\n]*?\bcontent=([\s\S]*)$/.exec(c);
        if (sub) events.push({ type: "SUBAGENT_MESSAGE", stepIndex, senderId: sub[1], content: sub[2].replace(/\s*<\/SYSTEM_MESSAGE>\s*$/, "") });
      }
    } else if ((type === "TOOL_RESULT" || type === "GENERIC") && !(type === "GENERIC" && (row.source === "SYSTEM" || row.source === "SYSTEM_SDK"))) {
      events.push({ type: "TOOL_RESULT", stepIndex, toolUseId: row.toolUseId ?? row.tool_use_id ?? row.tool_call_id ?? "", toolName: normalizeToolName(row.toolName ?? row.name ?? ""), status: String(row.status ?? (row.error ? "ERROR" : "DONE")).toUpperCase(), content: String(row.content ?? row.output ?? ""), error: row.error ? String(row.error) : "" });
    }
  }
  return { events, nextIdx: idx };
}
const AGY_FIRST_LINE_TYPES = new Set(["USER_INPUT", "PLANNER_RESPONSE", "GENERIC", "TASK_BOUNDARY", "TOOL_CALL", "TOOL_RESULT", "BACKGROUND_TASK_RESULT", "SUBAGENT_MESSAGE"]);
function peekTranscriptFirstLine(target) {
  let fd = -1;
  try {
    fd = openSync(target, fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0));
    const buf = Buffer.allocUnsafe(4096);
    const n = readSync(fd, buf, 0, 4096, 0);
    if (n <= 0) return "";
    const text = buf.subarray(0, n).toString("utf8");
    for (const line of text.split(/\r?\n/)) { if (line.trim()) return line.trim(); }
    return "";
  } catch { return ""; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
function loadTranscript(tp) {
  const target = resolveTranscriptPath(tp);
  if (!target) return { available: false, events: [], host: "unknown" };
  const firstLine = peekTranscriptFirstLine(target);
  const firstObj = firstLine ? safeParseJson(firstLine, null) : null;
  const firstType = typeof firstObj?.type === "string" ? firstObj.type : "";
  if (firstType === "session" && firstLine && isPiSessionHeader(firstLine)) {
    const piEvents = parsePiSessionTranscript(target);
    if (piEvents !== null) return { available: piEvents.length > 0, events: piEvents, host: "pi", resolvedPath: target };
  }
  if (!AGY_FIRST_LINE_TYPES.has(firstType)) {
    const claude = parseClaudeTranscript(target);
    if (claude !== null) return { ...claude, host: "claude", resolvedPath: target };
    const piEvents = parsePiSessionTranscript(target);
    if (piEvents !== null) return { available: piEvents.length > 0, events: piEvents, host: "pi", resolvedPath: target };
  }
  let fd = -1;
  try {
    fd = openSync(target, fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return { available: false, events: [], host: "antigravity" };
    let raw = "", fileMeta = null;
    if (st.size > MAX_TRANSCRIPT_BYTES) {
      const len = Math.min(st.size, 12 * 1024 * 1024), buf = Buffer.allocUnsafe(len);
      raw = buf.subarray(0, readSync(fd, buf, 0, len, st.size - len)).toString("utf8");
      const nl = raw.indexOf("\n"); raw = nl >= 0 ? raw.slice(nl + 1) : "";
    } else {
      const buf = readFileSync(fd);
      raw = buf.toString("utf8");
      const nlOff = buf.lastIndexOf(0x0a) >= 0 ? buf.lastIndexOf(0x0a) + 1 : 0;
      if (nlOff === buf.length && nlOff > 0) {
        fileMeta = { dev: Number(st.dev), ino: Number(st.ino), size: Number(st.size), mtimeMs: Number(st.mtimeMs), byteOffset: nlOff, boundaryHash: sha256(Buffer.concat([buf.subarray(0, Math.min(256, nlOff)), buf.subarray(Math.max(0, nlOff - 256), nlOff)])) };
      }
    }
    const parsed = parseAgyLines(raw, 0);
    return { available: parsed.events.length > 0, events: parsed.events, nextIdx: parsed.nextIdx, fileMeta, host: "antigravity", resolvedPath: target };
  } catch { return { available: false, events: [], host: "unknown" }; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
export function findLastUserInputStepIndex(tp) {
  const l = loadTranscript(tp);
  if (!l.available) return null;
  let last = null;
  for (const ev of l.events) if (ev.type === "USER_INPUT") last = ev.stepIndex;
  return last;
}
function emptyLedger(cwd) {
  return {
    available: false, cwd, host: "unknown", turnIndex: 0, lastUserStepIndex: null, lastUserPrompt: "", lastPlannerReply: "", lastPlannerThinking: "",
    modifiedFiles: [], inRepoModifiedFiles: [], externalModifiedFiles: [], inspectedFiles: [], verificationCommands: [], failedVerifyCommands: [], destructiveSignals: [],
    turnCodeWrittenFiles: new Set(), hasNonExemptWrite: false, hasInRepoNonExemptWrite: false, lastWriteStepIndex: -1, lastInRepoWriteStepIndex: -1, lastVerifyStepIndex: -1, lastFailedVerifyStepIndex: -1,
    lastVerifyKey: null, lastPassVerifyKey: null, lastPassPlannerVerifyKey: null, lastFailedVerifyKey: null, lastFailedPlannerVerifyKey: null, lastVerifyIsPostEdit: false,
    lastGateStepIndex: -1, lastGatePassed: false, consecutiveVerifyFailures: 0, consecutiveGateDenials: 0,
    auditVerdict: null, lastAuditStepIndex: -1, preflightVerdict: null, preflightConsecutiveRejects: 0, preflightExhausted: false,
    turnWorkerCompleted: false, hasPendingAsyncWork: false, lastPendingVerifyLaunchStepIndex: -1, lastSubagentReturnStepIndex: -1, lastWritableSubagentReturnStepIndex: -1, hasShellExecution: false, hasToolActivity: false, latestContextTokens: 0, isThrashing: false,
  };
}
function tryIncremental(target, cp, cfgHash) {
  if (!cp || cp.schemaVersion !== 2 || cp.configHash !== cfgHash || !cp.state) return null;
  let fd = -1;
  try {
    fd = openSync(target, fsConst.O_RDONLY | (fsConst.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_TRANSCRIPT_BYTES || Number(st.dev) !== cp.dev || Number(st.ino) !== cp.ino || Number(st.size) < cp.byteOffset) return null;
    const hashAt = (off) => {
      if (off <= 0) return sha256("");
      const hl = Math.min(256, off), hb = Buffer.allocUnsafe(hl), tb = Buffer.allocUnsafe(hl);
      return sha256(Buffer.concat([hb.subarray(0, readSync(fd, hb, 0, hl, 0)), tb.subarray(0, readSync(fd, tb, 0, hl, off - hl))]));
    };
    if (hashAt(cp.byteOffset) !== cp.boundaryHash) return null;
    const dLen = Number(st.size) - cp.byteOffset;
    if (dLen === 0) return { events: [], nextIdx: cp.stepIndex, unchanged: true, fileMeta: cp };
    const buf = Buffer.allocUnsafe(dLen), chunk = buf.subarray(0, readSync(fd, buf, 0, dLen, cp.byteOffset));
    const nl = chunk.lastIndexOf(0x0a) >= 0 ? chunk.lastIndexOf(0x0a) + 1 : 0;
    const parsed = parseAgyLines(chunk.subarray(0, nl).toString("utf8"), cp.stepIndex);
    const nextOff = cp.byteOffset + nl;
    return { events: parsed.events, nextIdx: parsed.nextIdx, unchanged: false, fileMeta: { dev: Number(st.dev), ino: Number(st.ino), size: Number(st.size), mtimeMs: Number(st.mtimeMs), byteOffset: nextOff, boundaryHash: nl > 0 ? hashAt(nextOff) : cp.boundaryHash } };
  } catch { return null; }
  finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}
export function readTurnLedger(transcriptPath, cwd = process.cwd(), opts = {}) {
  const gitRoot = resolveGitRootFast(cwd) || resolve(cwd), cfg = loadProjectConfig(cwd, gitRoot);
  const cfgHash = sha256(JSON.stringify({ a: cfg.auditMode, s: cfg.sensitivePaths })).slice(0, 16);
  const cpDir = opts.previousIfEmpty ? null : (opts.dataDir !== undefined ? opts.dataDir : defaultDataDir()), target = resolveTranscriptPath(transcriptPath);
  let cpFile = null;
  if (cpDir && target && existsSync(resolve(cpDir)) && !isSymlink(resolve(cpDir))) {
    try { cpFile = join(resolve(cpDir), "ledger-checkpoints", `${sha256(`${realpathSync(target)}::${gitRoot}`)}.json`); } catch {}
  }
  let inc = null, savedState = null;
  if (cpFile && existsSync(cpFile) && !isSymlink(cpFile)) {
    const cp = readJsonSafe(cpFile, null, 2 * 1024 * 1024);
    if (cp) { inc = tryIncremental(target, cp, cfgHash); if (inc) savedState = cp.state; }
  }
  const loaded = inc ? { available: true, host: "antigravity", ...inc, resolvedPath: target } : loadTranscript(transcriptPath);
  if (!loaded.available) return emptyLedger(cwd);
  const base = savedState ? { ...emptyLedger(cwd), ...savedState.base, cwd, turnCodeWrittenFiles: new Set() } : emptyLedger(cwd);
  base.available = true; base.host = loaded.host;
  const callById = new Map(savedState?.callById ?? []);
  const subLaunches = new Map(savedState?.subLaunches ?? []), pendingSubs = new Set(savedState?.pendingSubs ?? []);
  const bgTasks = new Map(savedState?.bgTasks ?? []);
  let turnCalls = (savedState?.turnCalls ?? []).map((c) => (c?.id && callById.has(c.id) ? callById.get(c.id) : c));
  const savedIdx = Array.isArray(savedState?.pendingIdx) ? savedState.pendingIdx : null;
  let pendingCalls = (savedState?.pendingCalls ?? []).map((c, i) => (c?.id && callById.has(c.id) ? callById.get(c.id) : (savedIdx && savedIdx[i] >= 0 ? turnCalls[savedIdx[i]] : c)));
  let lastShellWrite = Number.isFinite(Number(savedState?.lastShellWrite)) ? Number(savedState.lastShellWrite) : -1;
  let lastInRepoShellWrite = Number.isFinite(Number(savedState?.lastInRepoShellWrite)) ? Number(savedState.lastInRepoShellWrite) : -1;

  const resetTurn = (stepIndex, prompt) => {
    Object.assign(base, emptyLedger(cwd), { available: true, host: loaded.host, turnIndex: base.turnIndex + 1, lastUserStepIndex: stepIndex, lastUserPrompt: prompt, latestContextTokens: base.latestContextTokens });
    pendingCalls = []; turnCalls = []; lastShellWrite = -1; lastInRepoShellWrite = -1; pendingSubs.clear();
  };
  const applyShell = (cmd, kind, outcome, stepIndex, vk = null, pk = null) => {
    base.hasShellExecution = true;
    if (isShellWriteCommand(cmd, kind)) {
      const stripped = String(cmd ?? "").replace(SAFE_REDIR_RE, " ").trim();
      lastShellWrite = Math.max(lastShellWrite, stepIndex);
      if (!shellTouchesOutsideOnly(stripped, cwd, gitRoot)) lastInRepoShellWrite = Math.max(lastInRepoShellWrite, stepIndex);
    }
    if (kind !== "verification") return;
    if (outcome === "pass") {
      base.verificationCommands.push({ command: cmd, stepIndex, outcome: "pass" });
      base.lastVerifyStepIndex = stepIndex; base.lastPassVerifyKey = vk; base.lastPassPlannerVerifyKey = pk; base.lastVerifyKey = vk; base.lastVerifyIsPostEdit = false; base.consecutiveVerifyFailures = 0;
    } else if (outcome === "fail") {
      base.failedVerifyCommands.push({ command: cmd, stepIndex });
      base.lastFailedVerifyStepIndex = stepIndex; base.lastFailedVerifyKey = vk; base.lastFailedPlannerVerifyKey = pk; base.lastVerifyIsPostEdit = false; base.consecutiveVerifyFailures++;
    }
  };
  const applySub = (role, out, failed, stepIndex) => {
    if (failed) return;
    const lastLine = String(out ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "";
    if (role === "auditor" && (lastLine === MARKERS.AUDIT_VERDICT_PASS || lastLine === MARKERS.AUDIT_VERDICT_FAIL)) {
      base.auditVerdict = lastLine === MARKERS.AUDIT_VERDICT_PASS ? "pass" : "fail"; base.lastAuditStepIndex = stepIndex;
    } else if (role === "challenger") {
      if (lastLine === MARKERS.PREFLIGHT_VERDICT_PASS && !base.preflightExhausted) { base.preflightVerdict = "pass"; base.preflightConsecutiveRejects = 0; }
      else if (lastLine === MARKERS.PREFLIGHT_VERDICT_CONDITIONAL && !base.preflightExhausted) { base.preflightVerdict = "conditional"; base.preflightConsecutiveRejects = 0; }
      else if (lastLine === MARKERS.PREFLIGHT_VERDICT_REJECT) { base.preflightVerdict = "reject"; if (++base.preflightConsecutiveRejects >= 2) base.preflightExhausted = true; }
    } else if (role === "worker") base.turnWorkerCompleted = true;
  };
  const recCall = (tc, stepIndex) => {
    const name = normalizeToolName(tc.name), args = tc.args ?? {};
    const rec = { id: tc.id || "", name, args, stepIndex, failed: false, modifiedRels: [], nonExemptWrite: false, inRepoNonExemptWrite: false, inspectedRels: [], signals: [], subagentRole: null };
    if (tc.id) callById.set(tc.id, rec);
    pendingCalls.push(rec); turnCalls.push(rec);
    if (WRITE_TOOL_NAMES.has(name) && args?.dryRun !== true) {
      for (const p of extractFilePathsFromToolArgs(name, args, cwd)) {
        const real = resolvePathRealOrMissing(isAbsolute(p) ? p : resolve(cwd, p)).realAbs ?? p;
        const rel = normalizeRelPath(real, gitRoot);
        if (rel) {
          rec.modifiedRels.push(rel);
          if (!isExemptDocOrAssetPath(rel)) {
            rec.nonExemptWrite = true;
            if (isPathInsideRoot(real, gitRoot)) rec.inRepoNonExemptWrite = true;
          }
        }
      }
      if (rec.modifiedRels.length === 0) { rec.nonExemptWrite = true; rec.inRepoNonExemptWrite = true; }
      for (const op of extractWriteOperations(name, args, cwd)) {
        const rel = normalizeRelPath(op.path, gitRoot);
        if (rel && !isExemptDocOrAssetPath(rel)) rec.signals.push(...detectDestructiveEdit({ target: op.target, replacement: op.replacement, filePath: rel, customSensitivePatterns: cfg.sensitivePaths }).signals);
      }
    } else if (READ_TOOL_NAMES.has(name)) {
      for (const p of extractFilePathsFromToolArgs(name, args, cwd)) { const rel = normalizeRelPath(p, gitRoot); if (rel) rec.inspectedRels.push(rel); }
    } else if (SUBAGENT_TOOL_NAMES.has(name)) rec.subagentRole = classifySubagentRole(findSubagentType(args), findSubagentPrompt(args), args?.Role ?? "", args);
  };
  let events = loaded.events;
  if (opts.previousIfEmpty && Array.isArray(events) && events.length > 0) {
    let lastUserIdx = -1;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === "USER_INPUT") { lastUserIdx = i; break; }
    }
    if (lastUserIdx > 0 && events.slice(lastUserIdx + 1).every((ev) => ev.type === "COMPACT_BOUNDARY")) {
      events = events.slice(0, lastUserIdx);
    }
  }
  for (const ev of events) {
    if (ev.type === "COMPACT_BOUNDARY") { base.latestContextTokens = ev.postTokens; continue; }
    if (ev.type === "USER_INPUT") { resetTurn(ev.stepIndex, ev.content ?? ""); continue; }
    if (ev.type === "PLANNER_RESPONSE") {
      if (ev.content) base.lastPlannerReply = ev.content;
      if (ev.thinking) base.lastPlannerThinking = ev.thinking;
      if (ev.usage) { const t = (Number(ev.usage.input_tokens) || 0) + (Number(ev.usage.cache_read_tokens) || 0) + (Number(ev.usage.cache_creation_tokens) || 0); if (t > 0) base.latestContextTokens = t; }
      if (ev.toolCalls?.length) { pendingCalls = []; for (const tc of ev.toolCalls) recCall(tc, ev.stepIndex); }
    } else if (ev.type === "TOOL_CALL") recCall(ev, ev.stepIndex);
    else if (ev.type === "TOOL_RESULT") {
      let meta = ev.toolUseId ? callById.get(ev.toolUseId) : null;
      if (meta) { const ix = pendingCalls.indexOf(meta); if (ix >= 0) pendingCalls.splice(ix, 1); }
      else if (!ev.toolUseId && pendingCalls.length > 0) {
        const ix = ev.toolName ? pendingCalls.findIndex((c) => c.name === ev.toolName) : 0;
        meta = ix >= 0 ? pendingCalls.splice(ix, 1)[0] : null;
      }
      const tn = normalizeToolName(ev.toolName || meta?.name || ""), failed = (ev.status !== "DONE" && ev.status !== "RUNNING") || Boolean(ev.error), out = String(ev.content ?? "");
      const hasEditVerify = Boolean(meta && WRITE_TOOL_NAMES.has(tn) && typeof meta.args?.verify === "string" && meta.args.verify.trim() && meta.args?.dryRun !== true);
      const editVerifyWriteKept = hasEditVerify && !/\(0 files modified\)/i.test(out) && (/Applied edits to\s+[1-9]\d*\s+file/i.test(out) || /\bVerify\s+\[(?:PASS|FAIL)\b/.test(out));
      if (meta && failed && !editVerifyWriteKept) meta.failed = true;
      if (meta && !failed && READ_TOOL_NAMES.has(tn) && (tn === "mcp_agyfast-rs_code_search" || tn === "mcp_agyfast-rs_code_outline")) {
        const lines = out.split(/\r?\n/);
        for (let li = 0; li < lines.length; li++) {
          const sl = /^##\s+Slice:\s+([^\s(\n]+)/.exec(lines[li]);
          let cand = sl ? sl[1] : "";
          if (!cand && /^[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,12}$/.test(lines[li].trim()) && /^\s+(?:L\d+|\d+[: -])/.test(lines[li + 1] ?? "")) {
            cand = lines[li].trim();
          }
          if (!cand) continue;
          const baseDir = resolveToolArgBaseDir(meta.args, cwd) || cwd;
          const abs = isAbsolute(cand) ? cand : resolve(baseDir, cand);
          const rel = normalizeRelPath(abs, gitRoot);
          if (rel && !rel.startsWith("../")) meta.inspectedRels.push(rel);
        }
      }
      if (hasEditVerify && ev.status !== "RUNNING") {
        const vCmd = String(meta.args.verify).trim(), vKind = classifyCommand(vCmd);
        const vSk = (loaded.host === "claude" || loaded.host === "pi") ? (ev.toolUseId || meta?.id || null) : String(ev.stepIndex);
        const vPk = loaded.host === "antigravity" && Number.isFinite(Number(meta?.stepIndex)) ? String(meta.stepIndex) : null;
        const vStep = Math.max(ev.stepIndex, (meta?.stepIndex ?? 0) + 1);
        const vSkipped = /\bVerify\s+skipped:/i.test(out);
        if (!vSkipped) {
          const vPass = /\bVerify\s+\[PASS\b/.test(out) && !/\bVerify\s+\[FAIL\b/.test(out) && !/\bWARNING:\s*0 tests ran\b/i.test(out);
          applyShell(vCmd, vKind, vPass ? "pass" : "fail", vStep, vSk, vPk);
          if (vPass && vKind === "verification") base.lastVerifyIsPostEdit = true;
        }
      }
      if (SHELL_TOOL_NAMES.has(tn)) {
        const sk = (loaded.host === "claude" || loaded.host === "pi") ? (ev.toolUseId || meta?.id || null) : String(ev.stepIndex);
        const pk = loaded.host === "antigravity" && Number.isFinite(Number(meta?.stepIndex)) ? String(meta.stepIndex) : null;
        if (RUN_CHECKS_TOOL_NAMES.has(tn) && Array.isArray(meta?.args?.commands)) {
          for (const c of meta.args.commands) {
            const cs = String(c?.command ?? "").trim();
            if (!cs) continue;
            const labelEsc = String(c?.name ?? cs).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const passLine = new RegExp(`\\[PASS[^\\]]*\\]\\s+${labelEsc}[^\\n]*`).exec(out)?.[0] ?? "";
            const failHit = new RegExp(`##\\s+\\[(?:FAIL|NOT RUN|TIMEOUT)[^\\]]*\\]\\s+${labelEsc}\\b`).test(out);
            const pass = !failed && ev.status === "DONE" && Boolean(passLine) && !failHit && !/\bWARNING:\s*0 tests ran\b/i.test(passLine);
            applyShell(cs, classifyCommand(cs), pass ? "pass" : "fail", ev.stepIndex, sk, pk);
          }
        } else {
          const cmd = String(meta?.args?.CommandLine ?? meta?.args?.command ?? ""), kind = classifyCommand(cmd);
          const isAgyFastCliCheck = /(?:^|&&\s*)(?:[A-Za-z0-9_./~-]*\/)?agyfast-rs\s+cli\s+check\b/i.test(cmd);
          if (loaded.host === "antigravity" && tn === "run_command" && ev.status === "RUNNING") {
            const tm = /^Tool is running as a background task with task id:\s*([0-9a-f-]{36}\/task-\d+)\b/m.exec(out);
            if (tm) bgTasks.set(tm[1], { cmd, kind, turnIndex: base.turnIndex, vk: String(ev.stepIndex), pk, stepIndex: ev.stepIndex });
            if (!isPendingVerifyCommand(cmd)) applyShell(cmd, kind, "running", ev.stepIndex, sk, pk);
          } else if (ev.status !== "RUNNING") {
            const ec = loaded.host === "antigravity" && tn === "run_command" ? (/^Command exited with code (-?\d+)\.$/m.exec(out.split(/\r?\nCommand output:\r?\n/, 1)[0])?.[1] ?? null) : null;
            let ok = loaded.host === "antigravity" && tn === "run_command" ? (!failed && ec === "0") : !failed;
            if (ok && isAgyFastCliCheck) {
              const hasFailSection = /^##\s+\[(?:FAIL|NOT RUN|TIMEOUT)\b/m.test(out);
              const zeroTests = /\bWARNING:\s*0 tests ran\b/i.test(out);
              const passedSummary = /^Checks:\s+(\d+)\/(\d+)\s+passed,\s*0\s+failed\b/m.exec(out);
              ok = !hasFailSection && !zeroTests && (Boolean(passedSummary && Number(passedSummary[1]) > 0 && passedSummary[1] === passedSummary[2]) || /\b\[PASS\b/.test(out));
            }
            if (loaded.host !== "antigravity" || tn !== "run_command" || failed || ec !== null) applyShell(cmd, kind, ok ? "pass" : "fail", ev.stepIndex, sk, pk);
          } else if (ev.monitor || !isPendingVerifyCommand(cmd)) {
            applyShell(cmd, kind, "running", ev.stepIndex, sk, pk);
          }
        }
      } else if (VERIFICATION_TOOL_NAMES.has(tn)) {
        base.lastGateStepIndex = ev.stepIndex;
        base.lastGatePassed = !failed && safeParseJson(out.trimEnd().split(/\r?\n/).pop(), null)?.passed === true;
        base.consecutiveGateDenials = base.lastGatePassed ? 0 : base.consecutiveGateDenials + 1;
      } else if (SUBAGENT_TOOL_NAMES.has(tn) && ev.status !== "RUNNING") {
        const cm = !failed && out.includes("Created the following subagent") ? /"conversationId"\s*:\s*"([^"]+)"/.exec(out) : null;
        if (cm) { subLaunches.set(cm[1], { role: meta?.subagentRole, turnIndex: base.turnIndex, stepIndex: ev.stepIndex }); pendingSubs.add(cm[1]); }
        else {
          applySub(meta?.subagentRole, out, failed, ev.stepIndex);
          base.lastSubagentReturnStepIndex = ev.stepIndex;
          if (meta?.subagentRole !== "auditor" && meta?.subagentRole !== "challenger") base.lastWritableSubagentReturnStepIndex = ev.stepIndex;
        }
      }
    } else if (ev.type === "BG_TASK_RESULT") {
      const t = bgTasks.get(ev.taskId);
      if (t && t.turnIndex === base.turnIndex) {
        bgTasks.delete(ev.taskId);
        const ec = /^Command exited with code (-?\d+)\.$/m.exec(ev.content.split(/\r?\nCommand output:\r?\n/, 1)[0])?.[1] ?? null;
        applyShell(t.cmd, t.kind, ev.outcome !== "canceled" && ec === "0" ? "pass" : "fail", ev.stepIndex, t.vk, t.pk);
      }
    } else if (ev.type === "SUBAGENT_MESSAGE") {
      pendingSubs.delete(ev.senderId);
      const l = subLaunches.get(ev.senderId);
      if (l && l.turnIndex === base.turnIndex) {
        applySub(l.role, ev.content, false, ev.stepIndex);
        base.lastSubagentReturnStepIndex = ev.stepIndex;
        if (l.role !== "auditor" && l.role !== "challenger") base.lastWritableSubagentReturnStepIndex = ev.stepIndex;
      }
    }
  }
  const mod = new Set(), ins = new Set(), sigs = new Set();
  let lastToolW = -1, lastInRepoToolW = -1;
  for (const r of turnCalls) {
    if (r.failed) continue;
    for (const f of r.modifiedRels) mod.add(f);
    for (const f of r.inspectedRels) ins.add(f);
    for (const s of r.signals) sigs.add(s);
    if (r.nonExemptWrite) lastToolW = Math.max(lastToolW, r.stepIndex);
    if (r.inRepoNonExemptWrite) lastInRepoToolW = Math.max(lastInRepoToolW, r.stepIndex);
  }
  base.lastWriteStepIndex = Math.max(lastToolW, lastShellWrite);
  base.lastInRepoWriteStepIndex = Math.max(lastInRepoToolW, lastInRepoShellWrite);
  base.modifiedFiles = [...mod]; base.inspectedFiles = [...ins]; base.destructiveSignals = [...sigs];
  base.inRepoModifiedFiles = base.modifiedFiles.filter((f) => isPathInsideRoot(f, gitRoot));
  base.externalModifiedFiles = base.modifiedFiles.filter((f) => !isPathInsideRoot(f, gitRoot));
  base.turnCodeWrittenFiles = new Set(base.modifiedFiles.filter((f) => !isExemptDocOrAssetPath(f)));
  base.hasNonExemptWrite = base.turnCodeWrittenFiles.size > 0;
  base.hasInRepoNonExemptWrite = base.inRepoModifiedFiles.some((f) => !isExemptDocOrAssetPath(f));
  base.hasToolActivity = turnCalls.length > 0;
  base.hasPendingAsyncWork = loaded.host === "claude" ? Boolean(loaded.hasPendingAsyncWork) : (pendingSubs.size > 0 || [...bgTasks.values()].some((t) => t.turnIndex === base.turnIndex));
  // 이번 턴에 시작해 아직 끝나지 않은 검증 작업(배경 하위 에이전트, 검증 또는 읽기 파이프 검증 배경 셸) 중 가장 늦게 시작한 단계. dev 서버·감시기는 기다릴 검증이 아니다.
  const pendingVerifyLaunches = loaded.host === "claude"
    ? (Array.isArray(loaded.pendingLaunches) ? loaded.pendingLaunches.filter((p) => p.command === null || isPendingVerifyCommand(p.command)).map((p) => p.stepIndex) : [])
    : [...[...pendingSubs].map((id) => subLaunches.get(id)).filter((l) => l?.turnIndex === base.turnIndex).map((l) => l.stepIndex),
      ...[...bgTasks.values()].filter((t) => t.turnIndex === base.turnIndex && isPendingVerifyCommand(t.cmd)).map((t) => t.stepIndex)];
  base.lastPendingVerifyLaunchStepIndex = Math.max(-1, ...pendingVerifyLaunches.filter(Number.isFinite));
  base.isThrashing = base.consecutiveVerifyFailures >= 2 || base.consecutiveGateDenials >= 2;
  if (cpFile && !loaded.unchanged && loaded.host === "antigravity" && loaded.fileMeta) {
    try {
      const refIdx = new Map(turnCalls.map((c, i) => [c, i]));
      writeFileAtomic(cpFile, JSON.stringify({
        schemaVersion: 2, configHash: cfgHash, ...loaded.fileMeta, stepIndex: loaded.nextIdx ?? 0,
        state: { base: { ...base, turnCodeWrittenFiles: [] }, callById: [...callById.entries()], subLaunches: [...subLaunches.entries()], pendingSubs: [...pendingSubs], bgTasks: [...bgTasks.entries()], turnCalls, pendingCalls, pendingIdx: pendingCalls.map((c) => refIdx.get(c) ?? -1), lastShellWrite, lastInRepoShellWrite },
      }), 0o600);
    } catch {}
  }
  return base;
}
