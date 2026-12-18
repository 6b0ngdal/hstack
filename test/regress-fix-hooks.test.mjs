// 회귀: 훅·호스트·가드·코어 I/O 감사 결함 (AUDIT-HOOKS-01~07, AUDIT-MANIFEST-04 런타임, AG-11, L2U-13)
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanGitEnv, defaultDataDir, hasUnsafePathSymlink, resolveSharedHandoffBaseDir, runSubprocessAsync } from "../scripts/core/io.mjs";
import { analyzeDiscourseStructure, analyzeHumanProse, extractUiLabels, isExplicitForeignRequest, stripNonProse } from "../scripts/core/guard.mjs";
import { parseClaudeTranscript, translateHostToolNames } from "../scripts/host/host.mjs";
import { maybeRunThrottledStorageGc } from "../scripts/governance/tree-receipt.mjs";
import { handleClaude } from "../scripts/hooks/claude.mjs";
import { handleSessionStart } from "../scripts/session-start.mjs";
import { handlePreInvocation } from "../scripts/prompt-router.mjs";
import { handlePreToolGate } from "../scripts/pre-tool-gate.mjs";
import { handleStop } from "../scripts/stop.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "hstack-regress-hooks-"));
process.env.HOME = join(ROOT, "home");
mkdirSync(process.env.HOME, { recursive: true });
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;
const tmp = (name) => { const d = join(ROOT, `${name}-${++seq}`); mkdirSync(d, { recursive: true }); return d; };
function makeRepo(files) {
  const dir = tmp("repo");
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), c); }
  const git = (args) => execFileSync("git", args, { cwd: dir, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q", "-b", "main"]); git(["config", "user.email", "t@example.test"]); git(["config", "user.name", "Tester"]);
  git(["add", "-A"]); git(["commit", "-q", "-m", "init"]);
  return dir;
}
const jsonl = (p, rows) => { writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n"); return p; };
const userRow = (sid, content, uuid = "u1") => ({ type: "user", sessionId: sid, uuid, message: { role: "user", content } });
const AUTH_SRC = "export function guard(u) {\n  requireAuth(u);\n  return true;\n}\n";
const elapsed = (fn) => { const t0 = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t0) / 1e6; };

test("AUDIT-HOOKS-01: 셸 도구로 민감 경로를 수정해도 쓰기 도구와 같은 서킷브레이커 차단", () => {
  const repo = makeRepo({ "src/auth.mjs": AUTH_SRC, "src/app.mjs": "export const x = 1;\n", "test/app.test.mjs": "import test from 'node:test';\ntest('x', () => {});\n" });
  const dataDir = tmp("data"), file = join(repo, "src/auth.mjs");
  const sed = `sed -i '/requireAuth/d' ${file}`;
  const agyRun = handlePreToolGate({ conversationId: "a1", cwd: repo, stepIdx: 4, toolCall: { name: "run_command", args: { CommandLine: "sed -i '/requireAuth/d' src/auth.mjs" } } }, { dataDir });
  assert.equal(agyRun.decision, "deny", JSON.stringify(agyRun));
  assert.match(agyRun.reason, /서킷브레이커/);
  const agyEdit = handlePreToolGate({ conversationId: "a1", cwd: repo, toolCall: { name: "edit_file", args: { Path: "src/auth.mjs", Target: "  requireAuth(u);\n", Replacement: "" } } }, { dataDir });
  assert.equal(agyEdit.decision, "deny");
  const agyChecks = handlePreToolGate({ conversationId: "a1", cwd: repo, stepIdx: 5, toolCall: { name: "mcp_agy-fast_run_checks", args: { commands: [{ command: `perl -pi -e 's/requireAuth\\(u\\);//' ${file}` }] } } }, { dataDir });
  assert.equal(agyChecks.decision, "deny", JSON.stringify(agyChecks));

  for (const command of [`echo x >> ${file}`, `tee -a src/auth.mjs < src/app.mjs`, "git checkout -- src/auth.mjs"]) {
    const r = handlePreToolGate({ conversationId: "a1", cwd: repo, stepIdx: 6, toolCall: { name: "run_command", args: { CommandLine: command } } }, { dataDir });
    assert.equal(r.decision, "deny", `${command} -> ${JSON.stringify(r)}`);
  }

  const tp = jsonl(join(tmp("t"), "c.jsonl"), [userRow("s1", "로그인 흐름 정리해 줘")]);
  const base = { session_id: "s1", transcript_path: tp, cwd: repo, hook_event_name: "PreToolUse" };
  const bash = handleClaude("PreToolUse", { ...base, tool_name: "Bash", tool_use_id: "t2", tool_input: { command: sed } }, { dataDir });
  assert.equal(bash.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(bash));
  assert.match(readFileSync(file, "utf8"), /requireAuth/);

  for (const command of [`cat ${file}`, `grep -n requireAuth src/auth.mjs`, "git diff -- src/auth.mjs", "git add src/auth.mjs", "cp src/auth.mjs src/auth.bak", "node src/auth.mjs > out.txt", "node --test test/app.test.mjs", `sed -i 's/1/2/' src/app.mjs`, `node --check ${file}`]) {
    const r = handleClaude("PreToolUse", { ...base, tool_name: "Bash", tool_use_id: `ro-${command.length}`, tool_input: { command } }, { dataDir });
    assert.notEqual(r.hookSpecificOutput?.permissionDecision, "deny", `${command} -> ${JSON.stringify(r)}`);
    const a = handlePreToolGate({ conversationId: "a2", cwd: repo, stepIdx: 7, toolCall: { name: "run_command", args: { CommandLine: command } } }, { dataDir });
    assert.notEqual(a.decision, "deny", `${command} -> ${JSON.stringify(a)}`);
  }

  const tpOk = jsonl(join(tmp("t"), "ok.jsonl"), [
    userRow("s3", "로그인 흐름 정리해 줘"),
    { type: "assistant", sessionId: "s3", uuid: "a1", message: { role: "assistant", content: [{ type: "tool_use", id: "pf", name: "Agent", input: { subagent_type: "ham-challenger", description: "사전 검토", prompt: "검토" } }] } },
    { type: "user", sessionId: "s3", uuid: "r1", sourceToolAssistantUUID: "a1", toolUseResult: { status: "completed" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "pf", content: "검토 완료\n[사전검토 판정: 진행 가능]" }] } },
  ]);
  const approved = handleClaude("PreToolUse", { ...base, session_id: "s3", transcript_path: tpOk, tool_name: "Bash", tool_use_id: "t9", tool_input: { command: sed } }, { dataDir });
  assert.notEqual(approved.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(approved));
});

test("AUDIT-HOOKS-01: 셸 도구로 봉인 파일을 수정해도 봉인 코드 무증거 수정 차단", () => {
  const appSrc = "export const x = 1;\n";
  const repo = makeRepo({ "src/app.mjs": appSrc, ".hstack/seal.json": JSON.stringify({ schemaVersion: 1, files: { "src/app.mjs": createHash("sha256").update(appSrc).digest("hex") } }) });
  const dataDir = tmp("data"), appFile = join(repo, "src/app.mjs");
  const tp = jsonl(join(tmp("t"), "c2.jsonl"), [userRow("s2", "저장소 전체 점검해서 버그 찾아 줘")]);
  const b2 = { session_id: "s2", transcript_path: tp, cwd: repo, hook_event_name: "PreToolUse" };
  const edit = handleClaude("PreToolUse", { ...b2, tool_name: "Edit", tool_use_id: "t3", tool_input: { file_path: appFile, old_string: "1", new_string: "2" } }, { dataDir });
  assert.equal(edit.hookSpecificOutput?.permissionDecision, "deny");
  const bash = handleClaude("PreToolUse", { ...b2, tool_name: "Bash", tool_use_id: "t4", tool_input: { command: `sed -i 's/1/2/' ${appFile}` } }, { dataDir });
  assert.equal(bash.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(bash));
  assert.match(bash.hookSpecificOutput.permissionDecisionReason, /봉인/);
  for (const command of [`cat ${appFile}`, `node --check ${appFile}`]) {
    const r = handleClaude("PreToolUse", { ...b2, tool_name: "Bash", tool_use_id: "t5", tool_input: { command } }, { dataDir });
    assert.notEqual(r.hookSpecificOutput?.permissionDecision, "deny", `${command} -> ${JSON.stringify(r)}`);
  }
});

// R2-HOOKS: 셸 쓰기 차단은 쓰기 연산자의 대상만으로 판정한다(경로 언급·디렉터리 인자만으로는 차단하지 않는다).
const SED = "sed -i '/requireAuth/d'";
const R2_DENY = [
  // review-deep RD-01
  `${SED} src/auth.mjs`, "echo x>src/auth.mjs", "echo x >| src/auth.mjs", "echo x &>src/auth.mjs", `env ${SED} src/auth.mjs`, `command ${SED} src/auth.mjs`,
  `bash -c "${SED} src/auth.mjs"`, `echo src/auth.mjs | xargs ${SED}`, `find src -name auth.mjs -exec ${SED} {} +`, "git apply x.diff",
  "rm src/auth.mjs", "rm -r -f src", "mv src src2", "git rm -r src", `python3 -c "open('src/auth.mjs','w').write('')"`,
  // review-wide RW-02
  `${SED} src/au*.mjs`, `${SED} src/auth.mj?`, `${SED} "$PWD/src/auth.mjs"`, "rm src/*.mjs",
  // rereview-wide: 중괄호 확장
  `${SED} src/{auth,app}.mjs`, `${SED} src/auth.{mjs,js}`, "rm src/{auth,app}.mjs", `${SED} src/{a{u,x}th,app}.mjs`,
  // repair2 추가 행
  "find src | xargs rm", "find src -name '*.mjs' -exec sed -i s/a/b/ {} +", 'bash -c "sed -i s/a/b/ src/auth.mjs"',
  // 기존 회귀 행과 rereview가 확인한 변형
  "echo x 2>src/auth.mjs", "echo x>>./src/auth.mjs", `nice -n 5 ${SED} src/auth.mjs`, `nohup ${SED} src/auth.mjs`, `timeout 5 ${SED} src/auth.mjs`,
  `sudo ${SED} src/auth.mjs`, `env -i A=1 ${SED} src/auth.mjs`, `sh -c 'sed -i /requireAuth/d src/auth.mjs'`, `bash -lc "${SED} src/auth.mjs"`,
  `xargs ${SED} <<< src/auth.mjs`, `xargs -a list.txt ${SED}`, "find src -name auth.mjs | xargs rm", `ls src/*.mjs | xargs ${SED}`,
  "find src -delete", "find src -name 'auth*' -delete", "find src -exec sh -c 'rm \"$1\"' _ {} \\;", "patch -p1 < x.diff", "cat x.diff | git apply", "rm -rf .",
  `${SED} src/**/auth.mjs`, `${SED} src/[a]uth.mjs`, `${SED} \${PWD}/src/auth.mjs`, `${SED} ~+/src/auth.mjs`, `${SED} ABS/src/auth.mjs`, "sed -i /requireAuth/d src//auth.mjs",
  "sed -ni 's/x/y/p' src/auth.mjs", "sed --in-place=.bak 's/x/y/' src/auth.mjs", "sed -e 's/x/y/' -i src/auth.mjs", "perl -0pi -e 's/requireAuth//' src/auth.mjs",
  "awk -i inplace '!/requireAuth/' src/auth.mjs", `node -e "require('fs').writeFileSync('src/'+'auth.mjs','')"`,
  "dd if=/dev/null of=src/auth.mjs", "cp src/app.mjs src/auth.mjs", "install src/app.mjs src/auth.mjs", "ln -sf /dev/null src/auth.mjs", "rsync src/app.mjs src/auth.mjs",
  "mv src/auth.mjs src/auth2.mjs", "git mv src/auth.mjs src/auth2.mjs", "tee src/auth.mjs < src/app.mjs", "truncate -s 0 src/auth.mjs", "touch src/auth.mjs",
  "chmod 000 src/auth.mjs", "shred -u src/auth.mjs", "unlink src/auth.mjs", "git -C src checkout -- auth.mjs", "git restore src/auth.mjs", "git checkout HEAD~0 -- src",
  "cat <<EOF > src/auth.mjs\nx\nEOF", "exec 3>src/auth.mjs", `(${SED} src/auth.mjs)`, `${SED} src/auth.mjs &`, `echo \`${SED} src/auth.mjs\``, "echo $(rm src/auth.mjs)",
  `cd src && ${SED} auth.mjs`, `cd src; ${SED} auth.mjs`, `pushd src && ${SED} auth.mjs`, `node --test && ${SED} src/auth.mjs`, "npm test; rm src/auth.mjs",
  `if true; then ${SED} src/auth.mjs; fi`, "pushd src >/dev/null && rm auth.mjs", `cd src 2>/dev/null && ${SED} auth.mjs`,
];
const PLUGIN_SERVER = fileURLToPath(new URL("../scripts/mcp/server.mjs", import.meta.url));
const HSTACK_ROOT = fileURLToPath(new URL("..", import.meta.url));
const R2_ALLOW = [
  // rereview-deep RRD-01 Proof 1: 일상 명령 57건 (dev-cmds 56건 + cp -t)
  "npm install", "npm install lodash", "npm test", "npm run build", "node --test", "node scripts/build.mjs", `node -p "require('./package.json').version"`,
  "jq .version package.json", "cat package.json | jq .version", "git status", "git log --oneline -5", "git diff", "git stash", "git stash pop",
  "git checkout -b feature/x", "git pull --rebase", 'git commit -am "wip"', 'git add -A && git commit -m "chore: tidy"', "mkdir -p dist && cp src/app.mjs dist/",
  "rm -rf node_modules dist", "tar czf /tmp/rrd-src.tgz .", "tar czf /tmp/rrd-src.tgz src", "zip -r /tmp/rrd-out.zip src", "rsync -a src/ /tmp/rrd-mirror/",
  "cp -r . /tmp/rrd-backup", "docker build -t app .", "npx prettier --write .", "npx eslint --fix src", "@build cmake ..", "@build make", "make -C src",
  "chmod +x scripts/build.mjs", "touch src/new.mjs", "sed -i 's/x = 1/x = 2/' src/app.mjs", 'echo "export const z = 3;" >> src/util.mjs',
  "grep -rn requireAuth src > /tmp/rrd-hits.txt", "grep -rn requireAuth src | wc -l", "find . -name '*.mjs' | xargs wc -l", "find src -name '*.mjs' -newer package.json",
  "wc -l src/*.mjs", "ls -la src > /tmp/rrd-ls.txt", "python3 -m json.tool package.json", `python3 -c "import json;print(json.load(open('package.json'))['version'])"`,
  "head -5 src/auth.mjs", "diff src/app.mjs src/util.mjs", "git blame src/auth.mjs", "git log -p -- src/auth.mjs > /tmp/rrd-log.txt", "git mv src/util.mjs src/helpers.mjs",
  "code-formatter-check src || true", "npx tsc --noEmit", "du -sh .", "cloc src", "ctags -R .", "git grep -n requireAuth -- src", "vim -es -c 'q' src/app.mjs",
  "cp .env.example .env", "cp -t src new.mjs",
  // rereview-deep RRD-01 Proof 2: hstack 자체 CLI (사용자 저장소와 hstack 체크아웃)
  `node ${PLUGIN_SERVER} --cli handoff list --cwd .`, `node ${PLUGIN_SERVER} --cli loop2 rules check --cwd .`, `node ${PLUGIN_SERVER} --cli loop2 dry-run --cwd .`,
  `node ${PLUGIN_SERVER} --cli loop2 run --cwd .`, `node ${PLUGIN_SERVER} --cli squad runners --cwd .`, `node ${PLUGIN_SERVER} --cli squad status --cwd . --run-id r1`,
  "@hstack node scripts/mcp/server.mjs --cli loop2 status --cwd .", "@hstack node scripts/mcp/server.mjs --cli loop2 rules check --cwd .",
  "@hstack node scripts/mcp/server.mjs --cli handoff list --cwd .", "@hstack node scripts/mcp/server.mjs --cli squad runners --cwd .",
  "@hstack node -p \"require('./plugin.json').version\"", "@hstack tar czf /tmp/rrd-hstack.tgz .", "@hstack find scripts -name '*.mjs' | xargs wc -l",
  "node scripts/mcp/server.mjs --cli loop2 status --cwd .", 'gh pr create --title t --body "touches src/auth.mjs"', 'git tag -a v1 -m "src/auth.mjs 정리"',
  // 읽기·색인·검증 및 민감하지 않은 쓰기
  "cat src/auth.mjs", "grep -rn requireAuth src", "find src -name '*.mjs'", "git status && ls src", "git diff -- src/auth.mjs > d.txt",
  "cat src/auth.mjs | grep requireAuth > out.txt", "git add src/auth.mjs && git commit -q -m 'src/auth.mjs 정리'", "cp src/auth.mjs src/auth.bak",
  "node src/auth.mjs > out.txt", "node --test test/app.test.mjs", "node --check src/auth.mjs", `${SED} src/app.mjs`, "git apply ok.diff", "git apply --check x.diff",
  "mkdir -p src/new && touch src/new/a.mjs", "echo hi > notes.txt", "git checkout -b feat", "cat src/{auth,app}.mjs", "wc -l src/au*.mjs", `bash -c "cat src/auth.mjs"`,
  "env grep -n requireAuth src/auth.mjs", "find src -name auth.mjs -exec cat {} +", "find src | xargs grep -n requireAuth", "sed -n 1,3p src/auth.mjs",
  "cp src/auth.mjs /tmp/rrd-auth.mjs", "echo src/auth.mjs > /dev/null 2>&1", "node --test 2>&1 | tee test-out.txt", "rm -f src/app.mjs.orig",
  "mv src/app.mjs src/app2.mjs", "cp src/app.mjs src/", "echo '# note: > src/auth.mjs'", "echo hi # > src/auth.mjs",
  "cd /tmp >/dev/null && rm -rf src",
];
function r2Fixture() {
  const patch = (p) => `--- a/${p}\n+++ b/${p}\n@@ -1,1 +1,1 @@\n-export const x = 1;\n+export const x = 2;\n`;
  const repo = makeRepo({
    "package.json": "{\"name\":\"app\",\"version\":\"1.0.0\",\"scripts\":{\"test\":\"node --test\"}}\n", "src/auth.mjs": AUTH_SRC, "src/app.mjs": "export const x = 1;\n",
    "src/util.mjs": "export const y = 2;\n", "test/app.test.mjs": "import test from 'node:test';\ntest('x', () => {});\n", "Dockerfile": "FROM node:20\n",
    "README.md": "# app\n", "CMakeLists.txt": "project(x)\n", ".gitignore": "node_modules\ndist\nbuild\n.env\n", "scripts/build.mjs": "console.log('build')\n",
    "x.diff": patch("src/auth.mjs"), "ok.diff": patch("src/app.mjs"), "new.mjs": "n\n", "list.txt": "src/auth.mjs\n",
  });
  mkdirSync(join(repo, "build"), { recursive: true });
  return repo;
}
function r2Verdicts(repo, dataDir, tp) {
  return (row) => {
    const [cwd, command] = row.startsWith("@build ") ? [join(repo, "build"), row.slice(7)] : row.startsWith("@hstack ") ? [HSTACK_ROOT, row.slice(8)] : [repo, row.replaceAll("ABS/", `${repo}/`)];
    const c = handleClaude("PreToolUse", { session_id: "sv", transcript_path: tp, cwd, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: `v-${++seq}`, tool_input: { command } }, { dataDir, env: { ...process.env } });
    const a = handlePreToolGate({ conversationId: "av", cwd, stepIdx: ++seq, toolCall: { name: "run_command", args: { CommandLine: command } } }, { dataDir, env: { ...process.env } });
    return { claude: c.hookSpecificOutput?.permissionDecision === "deny" ? "deny" : "allow", agy: a.decision === "deny" ? "deny" : "allow", reason: a.reason ?? c.hookSpecificOutput?.permissionDecisionReason ?? "" };
  };
}

test("R2-HOOKS DENY: 쓰기 연산자(리다이렉트·sed/perl -i·tee·rm·mv·cp 대상·dd·git·xargs·find·래퍼·중괄호·글롭)의 민감 대상은 두 호스트 모두 차단", () => {
  const repo = r2Fixture(), dataDir = tmp("data"), tp = jsonl(join(tmp("t"), "v.jsonl"), [userRow("sv", "로그인 흐름 정리해 줘")]);
  const verdicts = r2Verdicts(repo, dataDir, tp), bad = [];
  for (const row of R2_DENY) {
    const v = verdicts(row);
    if (v.claude !== "deny" || v.agy !== "deny") bad.push(`expected deny: ${row} -> claude=${v.claude} agy=${v.agy}`);
    else if (!/쓰기 도구/.test(v.reason)) bad.push(`deny without write-tool hint: ${row} -> ${v.reason}`);
  }
  assert.deepEqual(bad, []);
  assert.match(readFileSync(join(repo, "src/auth.mjs"), "utf8"), /requireAuth/);
});

test("R2-HOOKS ALLOW: 쓰기 대상이 없거나 민감하지 않은 명령(읽기·빌드·보관·hstack CLI)은 두 호스트 모두 허용", () => {
  const repo = r2Fixture(), dataDir = tmp("data"), tp = jsonl(join(tmp("t"), "v.jsonl"), [userRow("sv", "로그인 흐름 정리해 줘")]);
  const verdicts = r2Verdicts(repo, dataDir, tp), bad = [];
  for (const row of R2_ALLOW) {
    const v = verdicts(row);
    if (v.claude !== "allow" || v.agy !== "allow") bad.push(`expected allow: ${row} -> claude=${v.claude} agy=${v.agy} ${v.reason.slice(0, 80)}`);
  }
  assert.deepEqual(bad, []);
});

test("RD-01: 봉인 파일도 글롭·상위 디렉터리 셸 변형으로 무증거 수정 차단", () => {
  const appSrc = "export const x = 1;\n";
  const repo = makeRepo({ "lib/app.mjs": appSrc, "lib/util.mjs": "export const u = 1;\n", ".hstack/seal.json": JSON.stringify({ schemaVersion: 1, files: { "lib/app.mjs": createHash("sha256").update(appSrc).digest("hex") } }) });
  const dataDir = tmp("data"), tp = jsonl(join(tmp("t"), "sv2.jsonl"), [userRow("sv2", "저장소 전체 점검해서 버그 찾아 줘")]);
  const run = (command) => handleClaude("PreToolUse", { session_id: "sv2", transcript_path: tp, cwd: repo, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: `s-${++seq}`, tool_input: { command } }, { dataDir }).hookSpecificOutput?.permissionDecision;
  for (const command of ["sed -i 's/1/2/' lib/ap*.mjs", "rm -r lib", "echo x>lib/app.mjs", "bash -c \"sed -i 's/1/2/' lib/app.mjs\""]) assert.equal(run(command), "deny", command);
  for (const command of ["sed -i 's/1/2/' lib/util.mjs", "cat lib/app.mjs", "node --check lib/app.mjs"]) assert.notEqual(run(command), "deny", command);
});

test("AUDIT-HOOKS-02: <usage> 반복 서브에이전트 결과도 트랜스크립트 파싱이 선형", () => {
  const dir = tmp("t2"), sid = "s-usage";
  const rows = (out) => [
    userRow(sid, "작업 요청"),
    { type: "assistant", sessionId: sid, uuid: "a1", message: { role: "assistant", content: [{ type: "tool_use", id: "ag", name: "Agent", input: { subagent_type: "general-purpose", description: "d", prompt: "p" } }] } },
    { type: "user", sessionId: sid, uuid: "r1", sourceToolAssistantUUID: "a1", toolUseResult: { status: "completed" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "ag", content: out }] } },
  ];
  const result = (p) => parseClaudeTranscript(p).events.find((e) => e.type === "TOOL_RESULT").content;
  const big = jsonl(join(dir, "big.jsonl"), rows("\n<usage>".repeat(24_000)));
  const ms = elapsed(() => parseClaudeTranscript(big));
  assert.ok(ms < 1500, `parse took ${ms.toFixed(0)} ms`);
  assert.equal(result(jsonl(join(dir, "n1.jsonl"), rows("완료 보고\nagentId: abc123 (재개용)\n<usage>total_tokens: 10\ntool_uses: 2</usage>\n"))), "완료 보고\nagentId: abc123 (재개용)");
  assert.equal(result(jsonl(join(dir, "n2.jsonl"), rows("완료 보고\nagentId: abc123 (재개용)"))), "완료 보고");
  assert.equal(result(jsonl(join(dir, "n3.jsonl"), rows("완료 보고\r\n[Harness note, 참고]  \n"))), "완료 보고");
  assert.equal(result(jsonl(join(dir, "n4.jsonl"), rows("로그 <usage>a</usage> 본문 유지"))), "로그 <usage>a</usage> 본문 유지");
});

test("AUDIT-HOOKS-03: '[' 폭주 입력에서도 문체·구조·외국어 요청 검사가 선형", () => {
  const flood = "[".repeat(65_536);
  for (const [name, fn] of [["stripNonProse", () => stripNonProse(flood)], ["analyzeHumanProse", () => analyzeHumanProse(flood)], ["analyzeDiscourseStructure", () => analyzeDiscourseStructure(flood)], ["isExplicitForeignRequest", () => isExplicitForeignRequest(flood)]]) {
    const ms = elapsed(fn);
    assert.ok(ms < 1500, `${name} took ${ms.toFixed(0)} ms`);
  }
  assert.equal(stripNonProse("문서 [링크](https://example.test/a) 참조").includes("example"), false);
  assert.equal(stripNonProse("문서 [링크](https://example.test/a) 참조").includes("링크"), false);
});

test("AUDIT-HOOKS-04 / AUDIT-MANIFEST-04: HOME 상위 심볼릭 링크는 허용, 데이터 디렉터리 자체 링크는 거부", () => {
  const base = tmp("h4");
  mkdirSync(join(base, "mnt/data/user"), { recursive: true });
  symlinkSync(join(base, "mnt/data"), join(base, "homes"));
  const env = { HOME: join(base, "homes/user") };
  const dd = defaultDataDir(env);
  mkdirSync(dd, { recursive: true });
  assert.equal(hasUnsafePathSymlink(dd), false, dd);
  assert.equal(maybeRunThrottledStorageGc({ dataDir: dd }).ran, true);
  assert.equal(existsSync(join(base, "mnt/data/user/.gemini/antigravity-cli/plugin_data/hstack/.gc-stamp.json")), true);
  assert.equal(hasUnsafePathSymlink(resolveSharedHandoffBaseDir(null, env)), false);
  assert.equal(hasUnsafePathSymlink(defaultDataDir({ ...env, HSTACK_DATA_DIR: join(env.HOME, "custom-data") })), false);

  const realHome = join(base, "realhome"); mkdirSync(realHome);
  symlinkSync(realHome, join(base, "linkhome"));
  assert.equal(hasUnsafePathSymlink(defaultDataDir({ HOME: join(base, "linkhome") })), false);
  assert.equal(hasUnsafePathSymlink(resolveSharedHandoffBaseDir(null, { HOME: join(base, "linkhome") })), false);

  const home2 = tmp("h4b"), elsewhere = tmp("elsewhere");
  mkdirSync(join(home2, ".gemini/antigravity-cli/plugin_data"), { recursive: true });
  symlinkSync(elsewhere, join(home2, ".gemini/antigravity-cli/plugin_data/hstack"));
  const dd2 = defaultDataDir({ HOME: home2 });
  assert.equal(hasUnsafePathSymlink(dd2), true, dd2);
  assert.equal(maybeRunThrottledStorageGc({ dataDir: dd2 }).ran, false);
  assert.equal(existsSync(join(elsewhere, ".gc-stamp.json")), false);
  const linkedData = join(home2, "linked-data"); symlinkSync(elsewhere, linkedData);
  assert.equal(hasUnsafePathSymlink(defaultDataDir({ HOME: home2, HSTACK_DATA_DIR: linkedData })), true);
});

test("AUDIT-HOOKS-05: Claude SessionStart는 공유 구현을 쓰고 중복 설정 병합·역방향 시그니처가 없다", () => {
  const repo = makeRepo({ "src/app.mjs": "export const x = 1;\n" });
  for (const hamMode of ["on", "off"]) {
    const env = { HSTACK_HAM_MODE: hamMode };
    const viaClaude = handleClaude("SessionStart", { hook_event_name: "SessionStart", session_id: "s", cwd: repo }, { dataDir: tmp("d"), env }).hookSpecificOutput.additionalContext;
    const viaAgy = translateHostToolNames(handleSessionStart({ conversationId: "s", cwd: repo }, { dataDir: tmp("d"), env }).injectSteps[0].systemMessage.systemMessage, "claude");
    assert.equal(viaClaude, viaAgy);
  }
  const src = (p) => readFileSync(new URL(`../scripts/${p}`, import.meta.url), "utf8");
  const claudeSrc = src("hooks/claude.mjs");
  assert.equal(/SESSION_AUTONOMOUS_CONTRACT|ANCHOR_KO_THINKING|inspectTreeSealStatus/.test(claudeSrc), false);
  assert.equal(/CLAUDE_EVENTS|rawInput = arg1/.test(claudeSrc), false);
  const spread = ["...DEFAULT_CONFIG", "...loadProjectConfig("].join(", ");
  for (const p of ["hooks/claude.mjs", "session-start.mjs", "post-invocation.mjs", "prompt-router.mjs", "stop.mjs"]) {
    assert.equal(src(p).includes(spread), false, p);
  }
});

test("AUDIT-HOOKS-06: 영어 activeForm도 한국어 UI 라벨 가드가 차단", () => {
  assert.ok(extractUiLabels("TodoWrite", { todos: [{ content: "한국어 작업", activeForm: "Fixing the bug now" }] }).includes("Fixing the bug now"));
  assert.ok(extractUiLabels("TaskCreate", { subject: "한국어 작업", activeForm: "Fixing the bug now" }).includes("Fixing the bug now"));
  const repo = makeRepo({ "src/app.mjs": "export const x = 1;\n" });
  const base = { session_id: "s6", cwd: repo, hook_event_name: "PreToolUse" };
  const todo = handleClaude("PreToolUse", { ...base, tool_name: "TodoWrite", tool_use_id: "t1", tool_input: { todos: [{ content: "버그 수정", status: "in_progress", activeForm: "Fixing the login bug now" }] } }, { dataDir: tmp("d") });
  assert.equal(todo.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(todo));
  const task = handleClaude("PreToolUse", { ...base, tool_name: "TaskCreate", tool_use_id: "t2", tool_input: { subject: "버그 수정", description: "설명", activeForm: "Fixing the login bug now" } }, { dataDir: tmp("d") });
  assert.equal(task.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(task));
  const ok = handleClaude("PreToolUse", { ...base, tool_name: "TodoWrite", tool_use_id: "t3", tool_input: { todos: [{ content: "버그 수정", status: "in_progress", activeForm: "버그 수정 중" }] } }, { dataDir: tmp("d") });
  assert.notEqual(ok.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(ok));
});

test("AUDIT-HOOKS-07: 16MB 초과 트랜스크립트도 마지막 턴을 파싱하고 비 Git Stop이 미검증 편집을 차단", () => {
  const ws = tmp("nongit"); mkdirSync(join(ws, "src"), { recursive: true }); writeFileSync(join(ws, "src/app.mjs"), "export const x = 2;\n");
  const sid = "s7", p = join(tmp("t7"), "big.jsonl");
  const fd = openSync(p, "w"), row = (o) => writeSync(fd, JSON.stringify({ sessionId: sid, ...o }) + "\n");
  row({ type: "user", uuid: "u0", message: { role: "user", content: "첫 요청" } });
  const pad = "가".repeat(30_000);
  for (let i = 0; i < 200; i++) row({ type: "assistant", uuid: `a${i}`, message: { role: "assistant", content: [{ type: "text", text: pad }] } });
  row({ type: "user", uuid: "u1", message: { role: "user", content: "마지막 요청: app 수정" } });
  row({ type: "assistant", uuid: "aE", message: { role: "assistant", content: [{ type: "tool_use", id: "tE", name: "Edit", input: { file_path: join(ws, "src/app.mjs"), old_string: "1", new_string: "2" } }] } });
  row({ type: "user", uuid: "uR", sourceToolAssistantUUID: "aE", toolUseResult: {}, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tE", content: "ok" }] } });
  closeSync(fd);
  const parsed = parseClaudeTranscript(p);
  assert.equal(parsed.available, true);
  assert.equal(parsed.events.filter((e) => e.type === "USER_INPUT").at(-1).content, "마지막 요청: app 수정");
  const dataDir = tmp("d7");
  handleClaude("UserPromptSubmit", { session_id: sid, transcript_path: p, cwd: ws, hook_event_name: "UserPromptSubmit", prompt: "마지막 요청: app 수정" }, { dataDir });
  const stop = handleClaude("Stop", { session_id: sid, transcript_path: p, cwd: ws, hook_event_name: "Stop", stop_hook_active: false }, { dataDir });
  assert.equal(stop.decision, "block", JSON.stringify(stop));
});

test("AG-11: 검증 명령이 작업 트리를 바꾸면 쓰기 0건 지름길 없이 트리를 비교해 Stop 차단", () => {
  const run = (cmd, mutate) => {
    const repo = makeRepo({ "src/app.mjs": "export const x = 1;\n", "test/snap.test.mjs": "import test from 'node:test';\ntest('snap', () => {});\n" });
    const dataDir = tmp("d11"), cid = `c-${++seq}`, tp = join(tmp("t11"), "t.jsonl");
    handlePreInvocation({ conversationId: cid, cwd: repo, invocationNum: 0, prompt: "테스트 상태만 확인해 줘" }, { dataDir });
    handlePreToolGate({ conversationId: cid, cwd: repo, transcriptPath: tp, stepIdx: 1, toolCall: { name: "run_command", args: { CommandLine: cmd } } }, { dataDir });
    if (mutate) writeFileSync(join(repo, "test/snap.test.mjs.snapshot"), "exports[`snap 1`] = `{}`;\n");
    jsonl(tp, [
      { step_index: 0, type: "USER_INPUT", content: "테스트 상태만 확인해 줘" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "테스트", tool_calls: [{ id: "t1", name: "run_command", args: { CommandLine: cmd } }] },
      { step_index: 2, type: "GENERIC", tool_call_id: "t1", status: "DONE", content: "Command exited with code 0.\nCommand output:\n" },
      { step_index: 3, type: "PLANNER_RESPONSE", content: "테스트는 통과합니다" },
    ]);
    return handleStop({ conversationId: cid, cwd: repo, transcriptPath: tp, terminationReason: "NO_TOOL_CALL" }, { dataDir });
  };
  assert.equal(run("node --test --experimental-test-snapshots --test-update-snapshots test/snap.test.mjs", true).decision, "block");
  assert.equal(run("npx eslint --fix src", true).decision, "block");
  assert.equal(run("node --test test/snap.test.mjs", false).decision, undefined);
});

test("RD-02: 검증 명령만 실행한 턴은 다른 세션의 동시 편집으로 Stop 차단되지 않는다", () => {
  const run = (other) => {
    const repo = makeRepo({ "src/app.mjs": "export const x = 1;\n", "test/a.test.mjs": "import test from 'node:test';\ntest('a', () => {});\n" });
    const dataDir = tmp("d12"), cid = `c-${++seq}`, tp = join(tmp("t12"), "t.jsonl"), cmd = "node --test test/a.test.mjs";
    handlePreInvocation({ conversationId: cid, cwd: repo, invocationNum: 0, prompt: "테스트 상태만 확인해 줘" }, { dataDir });
    handlePreToolGate({ conversationId: cid, cwd: repo, transcriptPath: tp, stepIdx: 1, toolCall: { name: "run_command", args: { CommandLine: cmd } } }, { dataDir });
    if (other === "registered") handlePreInvocation({ conversationId: `other-${seq}`, cwd: repo, invocationNum: 0, prompt: "다른 세션 작업" }, { dataDir });
    writeFileSync(join(repo, "src/app.mjs"), "export const x = 2;\n");
    jsonl(tp, [
      { step_index: 0, type: "USER_INPUT", content: "테스트 상태만 확인해 줘" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "테스트", tool_calls: [{ id: "t1", name: "run_command", args: { CommandLine: cmd } }] },
      { step_index: 2, type: "GENERIC", tool_call_id: "t1", status: "DONE", content: "Command exited with code 0.\nCommand output:\n" },
      { step_index: 3, type: "PLANNER_RESPONSE", content: "테스트는 통과합니다" },
    ]);
    return handleStop({ conversationId: cid, cwd: repo, transcriptPath: tp, terminationReason: "NO_TOOL_CALL" }, { dataDir }).decision;
  };
  assert.equal(run("edit"), undefined);
  assert.equal(run("registered"), undefined);
});

test("L2U-13: 정상 종료한 명령의 백그라운드 손자 프로세스도 회수", { skip: process.platform === "win32" }, async () => {
  const res = await runSubprocessAsync("sh", ["-c", "sleep 30 >/dev/null 2>&1 & echo $!"], { timeout: 10_000 });
  const pid = Number(res.stdout.trim());
  assert.equal(res.status, 0);
  assert.ok(Number.isSafeInteger(pid) && pid > 0, res.stdout);
  const alive = () => {
    try { process.kill(pid, 0); } catch { return false; }
    try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()[0] !== "Z"; } catch { return true; }
  };
  const deadline = Date.now() + 3000;
  while (alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  const survived = alive();
  if (survived) try { process.kill(pid, "SIGKILL"); } catch {}
  assert.equal(survived, false, `grandchild ${pid} survived`);
});
