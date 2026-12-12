// 감사 회귀: setup/doctor 호스트 표식·호스트 동등성·D8 정책 일치, LF 체크아웃, 프롬프트·문서 계약
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runDoctor, runSetup } from "../scripts/setup.mjs";
import { defaultDataDir, hasUnsafePathSymlink } from "../scripts/core/io.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");
const d7 = (doc) => doc.checks.find((c) => c.id === "D7_agy_installed");

function registerClaudeInstall(claudeDir) {
  const plugins = join(claudeDir, "plugins"), inst = join(plugins, "cache", "hstack-local", "hstack", "0.1.0");
  mkdirSync(inst, { recursive: true });
  writeFileSync(join(plugins, "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "hstack@hstack-local": [{ scope: "user", installPath: inst, version: "0.1.0" }] } }));
  return inst;
}

test("AUDIT-MANIFEST-02: Claude Code 호스트 표식(.in_use 등)은 setup이 지우지 않고 D7 드리프트로 보지 않는다", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-rfd-m02-"));
  const env = { ...process.env, AGY_CONFIG_DIR: join(tmp, "agy"), CLAUDE_CONFIG_DIR: join(tmp, "claude"), HSTACK_DATA_DIR: join(tmp, "data") };
  try {
    const inst = registerClaudeInstall(env.CLAUDE_CONFIG_DIR);
    runSetup({ env, srcRoot: REPO_ROOT });
    mkdirSync(join(inst, ".in_use")); writeFileSync(join(inst, ".in_use", "session-x"), "");
    writeFileSync(join(inst, ".orphaned_at"), "1");
    assert.equal(d7(runDoctor({ env, pluginRoot: REPO_ROOT })).ok, true, "host marker must not count as drift");
    runSetup({ env, srcRoot: REPO_ROOT });
    assert.equal(existsSync(join(inst, ".in_use", "session-x")), true, "setup must keep .in_use");
    assert.equal(existsSync(join(inst, ".orphaned_at")), true, "setup must keep .orphaned_at");
    assert.equal(d7(runDoctor({ env, pluginRoot: REPO_ROOT })).ok, true);
    writeFileSync(join(inst, "stray.txt"), "x");
    assert.equal(d7(runDoctor({ env, pluginRoot: REPO_ROOT })).ok, false, "non-dot stray entry is still drift");
    runSetup({ env, srcRoot: REPO_ROOT });
    assert.equal(existsSync(join(inst, "stray.txt")), false, "setup still prunes non-dot stray entries");
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("AUDIT-MANIFEST-03: D7은 설정 디렉터리가 있는 호스트의 사본만 요구한다(Claude 전용·Antigravity 전용 동등)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-rfd-m03-"));
  try {
    const cEnv = { ...process.env, AGY_CONFIG_DIR: join(tmp, "c-agy-staging"), CLAUDE_CONFIG_DIR: join(tmp, "c-claude"), HSTACK_DATA_DIR: join(tmp, "data") };
    registerClaudeInstall(cEnv.CLAUDE_CONFIG_DIR);
    runSetup({ env: cEnv, srcRoot: REPO_ROOT });
    const claudeOnly = { ...cEnv, AGY_CONFIG_DIR: join(tmp, "no-gemini", "config") };
    const c = runDoctor({ env: claudeOnly, pluginRoot: REPO_ROOT });
    assert.equal(d7(c).ok, true, `Claude-only: ${JSON.stringify(d7(c))}`);
    assert.equal(c.ok, true, JSON.stringify(c.checks.filter((x) => !x.ok)));

    const aEnv = { ...process.env, AGY_CONFIG_DIR: join(tmp, "a-agy"), CLAUDE_CONFIG_DIR: join(tmp, "no-claude"), HSTACK_DATA_DIR: join(tmp, "data") };
    runSetup({ env: aEnv, srcRoot: REPO_ROOT });
    assert.equal(d7(runDoctor({ env: aEnv, pluginRoot: REPO_ROOT })).ok, true, "agy-only");

    const agyNoCopy = { ...claudeOnly, AGY_CONFIG_DIR: join(tmp, "empty-agy") };
    mkdirSync(agyNoCopy.AGY_CONFIG_DIR, { recursive: true });
    assert.equal(d7(runDoctor({ env: agyNoCopy, pluginRoot: REPO_ROOT })).ok, false, "agy config dir present but copy missing");

    const none = { ...process.env, AGY_CONFIG_DIR: join(tmp, "n-agy"), CLAUDE_CONFIG_DIR: join(tmp, "n-claude"), HSTACK_DATA_DIR: join(tmp, "data") };
    assert.equal(d7(runDoctor({ env: none, pluginRoot: REPO_ROOT })).ok, false, "no host copy at all");
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("AUDIT-MANIFEST-04: D8은 런타임과 같은 심볼릭 링크 정책을 쓰며 L2 CLI 판정과 일치한다", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-rfd-m04-"));
  try {
    mkdirSync(join(tmp, "real", "home", "data"), { recursive: true, mode: 0o700 });
    symlinkSync(join(tmp, "real"), join(tmp, "link"));
    const env = { ...process.env, AGY_CONFIG_DIR: join(tmp, "agy"), CLAUDE_CONFIG_DIR: join(tmp, "claude"), HSTACK_DATA_DIR: join(tmp, "link", "home", "data") };
    const doc = runDoctor({ env, pluginRoot: REPO_ROOT, live: true });
    const d8 = doc.checks.find((c) => c.id === "D8_data_dir_safe"), l2 = doc.checks.find((c) => c.id === "L2_handoff_cli_spawn");
    assert.equal(d8.ok, !hasUnsafePathSymlink(defaultDataDir(env)), `D8 vs io.mjs policy: ${JSON.stringify(d8)}`);
    assert.equal(d8.ok, l2.ok, `D8 ${JSON.stringify(d8)} vs L2 ${JSON.stringify(l2)}`);
    if (!d8.ok) assert.match(d8.detail, /심볼릭 링크/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("AG-07: core.autocrlf=true 체크아웃에서도 추적 파일이 LF로 유지된다", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hstack-rfd-ag07-"));
  const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    const src = join(tmp, "src");
    mkdirSync(src);
    git(src, "init", "-q");
    for (const rel of [".gitattributes", "scripts/core/io.mjs", "skills/ham-mode/SKILL.md", "plugin.json"]) {
      if (!existsSync(join(REPO_ROOT, rel))) continue;
      mkdirSync(dirname(join(src, rel)), { recursive: true });
      cpSync(join(REPO_ROOT, rel), join(src, rel));
    }
    git(src, "add", "-A"); git(src, "commit", "-qm", "wt");
    git(tmp, "-c", "core.autocrlf=true", "clone", "-q", src, "crlf");
    for (const rel of ["scripts/core/io.mjs", "skills/ham-mode/SKILL.md", "plugin.json"]) {
      assert.equal(readFileSync(join(tmp, "crlf", rel), "utf8").includes("\r\n"), false, `${rel} checked out with CRLF`);
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("문서 계약: 감사 판정 태그 백틱 금지(양 호스트), 기밀 모드 opt-in, relay 폴백, loop2 run 상태 전용, 중복 제거", () => {
  for (const f of ["agents/ham-auditor.md", ".claude-plugin/agents/ham-auditor.md"]) assert.match(read(f), /백틱이나 추가 문구 없이/, f);
  const squad = read("skills/squad/SKILL.md"), ham = read("skills/ham-mode/SKILL.md");
  assert.match(squad, /confidentialMode/);
  assert.doesNotMatch(squad, /자동 축소/);
  for (const f of ["skills/ham-mode/SKILL.md"]) assert.match(read(f), /relayed: ?false/, f);
  assert.match(squad, /pstack 설치 시/);
  for (const f of ["README.md", "README.ko.md", "skills/ham-mode/SKILL.md"]) assert.match(read(f), /loop2 run --cwd[^\n]*drifted_unsealed/, f);
  const squadLines = new Set(squad.split("\n").map((l) => l.trim()).filter((l) => l.length > 20 && /[가-힣A-Za-z]/.test(l)));
  const dup = ham.split("\n").map((l) => l.trim()).filter((l) => squadLines.has(l));
  assert.deepEqual(dup, [], "ham-mode lines copied verbatim from squad");
});

test("문서 계약(rules/AGENTS.md): relay relayed:false 폴백, pstack 설치 시에만 worker.md 열람", () => {
  const agents = read("rules/AGENTS.md");
  assert.match(agents, /relayed: ?false/);
  assert.match(agents, /pstack 설치 시/);
});
