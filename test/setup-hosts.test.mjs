// S10: 3대 호스트 조건부 설치·삭제·진단 및 봉인 대상 확장(S10-1 ~ S10-14)
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectHosts, runDoctor, runSetup, runUninstall } from "../scripts/setup.mjs";
import { collectAuditableFiles } from "../scripts/loop2/scope.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function makeFakePiBin(binDir, logFile, settingsFile) {
  mkdirSync(binDir, { recursive: true });
  const piBin = join(binDir, "pi");
  const script = `#!${process.execPath}
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const settingsFile = ${JSON.stringify(settingsFile)};
const prevLog = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
writeFileSync(logFile, prevLog + JSON.stringify(args) + "\\n");
if (args[0] === "install" && args[1]) {
  mkdirSync(dirname(settingsFile), { recursive: true });
  const cur = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, "utf8")) : {};
  const pkgs = Array.isArray(cur.packages) ? [...cur.packages] : [];
  if (!pkgs.includes(args[1])) pkgs.push(args[1]);
  cur.packages = pkgs;
  writeFileSync(settingsFile, JSON.stringify(cur, null, 2) + "\\n");
  process.exit(0);
}
if (args[0] === "remove" && args[1]) {
  if (existsSync(settingsFile)) {
    const cur = JSON.parse(readFileSync(settingsFile, "utf8"));
    cur.packages = (Array.isArray(cur.packages) ? cur.packages : []).filter((p) => p !== args[1]);
    writeFileSync(settingsFile, JSON.stringify(cur, null, 2) + "\\n");
  }
  process.exit(0);
}
if (args.includes("--version")) {
  process.stdout.write("1.10.0\\n");
  process.exit(0);
}
process.exit(0);
`;
  writeFileSync(piBin, script);
  chmodSync(piBin, 0o755);
  return piBin;
}

function registerClaude(homeDir) {
  const plugins = join(homeDir, ".claude", "plugins");
  const inst = join(plugins, "cache", "hstack", "hstack", "0.1.0");
  mkdirSync(inst, { recursive: true });
  writeFileSync(join(plugins, "installed_plugins.json"), JSON.stringify({
    version: 2,
    plugins: { "hstack@hstack": [{ scope: "user", installPath: inst, version: "0.1.0" }] },
  }));
  return inst;
}

function baseIsoEnv(home, extraPath = "") {
  const pathVal = extraPath ? `${extraPath}:/usr/bin:/bin` : "/usr/bin:/bin";
  return {
    HOME: home,
    PATH: pathVal,
    HSTACK_DATA_DIR: join(home, "hstack-data"),
    HSTACK_NATIVE_BIN: "/dev/null",
    HSTACK_NO_DEFAULT_NATIVE_BIN: "1",
  };
}

test("S10-1: Pi만 있는 환경에서 setup이 Antigravity 폴더를 만들지 않고 pi install 1회 호출 후 doctor 통과·AGY/Claude는 skip", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-1-"));
  try {
    const piAgent = join(home, ".pi", "agent");
    const settingsFile = join(piAgent, "settings.json");
    mkdirSync(piAgent, { recursive: true });
    writeFileSync(settingsFile, JSON.stringify({ packages: [] }, null, 2));
    const logFile = join(home, "pi.log");
    const binDir = join(home, "bin");
    makeFakePiBin(binDir, logFile, settingsFile);
    const env = baseIsoEnv(home, binDir);

    const setupRes = runSetup({ env, srcRoot: REPO_ROOT });
    assert.equal(setupRes.ok, true);
    assert.equal(existsSync(join(home, ".gemini", "config")), false, "Antigravity 폴더 생성 금지");
    const calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ["install", REPO_ROOT]);

    const doc = runDoctor({ env, pluginRoot: REPO_ROOT });
    assert.equal(doc.ok, true, JSON.stringify(doc.checks.filter((c) => c.status === "fail")));
    const agyChecks = doc.checks.filter((c) => c.host === "antigravity");
    const claudeChecks = doc.checks.filter((c) => c.host === "claude");
    const piChecks = doc.checks.filter((c) => c.host === "pi");
    assert.ok(agyChecks.length > 0 && agyChecks.every((c) => c.status === "skip"));
    assert.ok(claudeChecks.length > 0 && claudeChecks.every((c) => c.status === "skip"));
    assert.ok(piChecks.some((c) => c.id === "D7_pi_installed" && c.status === "pass"));
    assert.match(doc.summary, /통과 \d+, 실패 0, 건너뜀 \d+/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-2: Claude만 있는 환경에서 기존 동작 유지 및 Pi 항목은 skip", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-2-"));
  try {
    registerClaude(home);
    const env = baseIsoEnv(home);
    const setupRes = runSetup({ env, srcRoot: REPO_ROOT });
    assert.equal(setupRes.ok, true);
    assert.equal(existsSync(join(home, ".gemini", "config")), false);
    const doc = runDoctor({ env, pluginRoot: REPO_ROOT });
    assert.equal(doc.ok, true, JSON.stringify(doc.checks.filter((c) => c.status === "fail")));
    assert.equal(doc.checks.find((c) => c.id === "D7_pi_installed")?.status, "skip");
    assert.equal(doc.checks.find((c) => c.id === "D7_claude_installed")?.status, "pass");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-3: Antigravity만 있는 환경에서 기존 동작 유지 및 Pi 항목은 skip", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-3-"));
  try {
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    const env = baseIsoEnv(home);
    const setupRes = runSetup({ env, srcRoot: REPO_ROOT });
    assert.equal(setupRes.ok, true);
    const doc = runDoctor({ env, pluginRoot: REPO_ROOT });
    assert.equal(doc.ok, true, JSON.stringify(doc.checks.filter((c) => c.status === "fail")));
    assert.equal(doc.checks.find((c) => c.id === "D7_agy_installed")?.status, "pass");
    assert.equal(doc.checks.find((c) => c.id === "D7_pi_installed")?.status, "skip");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-4: 셋 다 있는 환경에서 모두 설치되고 진단되며 건너뜀 0개(pstack 미설치 시 D14만 제외 확인)", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-4-"));
  try {
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    registerClaude(home);
    const piAgent = join(home, ".pi", "agent");
    const settingsFile = join(piAgent, "settings.json");
    mkdirSync(piAgent, { recursive: true });
    // pstack 더미 패키지까지 함께 선언해 D14도 pass(건너뜀 0개) 확인
    const fakePstack = join(home, "fake-pstack");
    mkdirSync(join(fakePstack, "pi"), { recursive: true });
    mkdirSync(join(fakePstack, "skills", "poteto-mode"), { recursive: true });
    writeFileSync(join(fakePstack, "pi", "index.ts"), 'pi.registerTool({ name: "agent" }); pi.registerCommand("pstack-agents", {});');
    writeFileSync(settingsFile, JSON.stringify({ packages: [fakePstack] }, null, 2));
    const logFile = join(home, "pi.log");
    const binDir = join(home, "bin");
    makeFakePiBin(binDir, logFile, settingsFile);
    const env = baseIsoEnv(home, binDir);

    const setupRes = runSetup({ env, srcRoot: REPO_ROOT });
    assert.equal(setupRes.ok, true);
    const doc = runDoctor({ env, pluginRoot: REPO_ROOT });
    assert.equal(doc.ok, true, JSON.stringify(doc.checks.filter((c) => c.status === "fail")));
    assert.equal(doc.skipped, 0, JSON.stringify(doc.checks.filter((c) => c.status === "skip")));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-5: 아무 호스트도 없을 때 기존 동작(Antigravity로 설치) 유지 및 그 설치 기준 진단", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-5-"));
  try {
    const env = baseIsoEnv(home);
    const beforeDoc = runDoctor({ env, pluginRoot: REPO_ROOT });
    assert.equal(beforeDoc.ok, false);
    assert.equal(beforeDoc.checks.find((c) => c.id === "D0_hosts_detected")?.status, "fail");

    const setupRes = runSetup({ env, srcRoot: REPO_ROOT });
    assert.equal(setupRes.ok, true);
    assert.equal(existsSync(join(home, ".gemini", "config", "plugins", "hstack", "plugin.json")), true);
    const afterDoc = runDoctor({ env, pluginRoot: REPO_ROOT });
    assert.equal(afterDoc.ok, true, JSON.stringify(afterDoc.checks.filter((c) => c.status === "fail")));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-6: Pi만 있고 선언되지 않으면 D7(Pi)이 실패하고 setup을 안내한다", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-6-"));
  try {
    const piAgent = join(home, ".pi", "agent");
    mkdirSync(piAgent, { recursive: true });
    writeFileSync(join(piAgent, "settings.json"), JSON.stringify({ packages: [] }));
    const env = baseIsoEnv(home);
    const doc = runDoctor({ env, pluginRoot: REPO_ROOT });
    assert.equal(doc.ok, false);
    const d7pi = doc.checks.find((c) => c.id === "D7_pi_installed");
    assert.equal(d7pi?.status, "fail");
    assert.match(d7pi?.detail ?? "", /setup/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-7: Pi에 선언돼 있으나 패키지 버전이 다르면 D7(Pi)이 실패한다", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-7-"));
  try {
    const fakePkg = join(home, "old-hstack");
    mkdirSync(fakePkg, { recursive: true });
    writeFileSync(join(fakePkg, "package.json"), JSON.stringify({ name: "hstack", version: "0.0.1" }));
    const piAgent = join(home, ".pi", "agent");
    mkdirSync(piAgent, { recursive: true });
    writeFileSync(join(piAgent, "settings.json"), JSON.stringify({ packages: [fakePkg] }));
    const env = baseIsoEnv(home);
    const doc = runDoctor({ env, pluginRoot: REPO_ROOT });
    assert.equal(doc.ok, false);
    assert.equal(doc.checks.find((c) => c.id === "D7_pi_installed")?.status, "fail");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-8: --require-host pi인데 Pi가 없으면 doctor가 실패한다", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-8-"));
  try {
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    const env = baseIsoEnv(home);
    runSetup({ env, srcRoot: REPO_ROOT });
    const doc = runDoctor({ env, pluginRoot: REPO_ROOT, requireHosts: ["pi"] });
    assert.equal(doc.ok, false);
    assert.equal(doc.checks.find((c) => c.id === "D7_pi_installed")?.status, "fail");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-9: 이미 Pi에 선언된 상태에서 setup 재실행 시 pi install을 다시 부르지 않는다", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-9-"));
  try {
    const piAgent = join(home, ".pi", "agent");
    const settingsFile = join(piAgent, "settings.json");
    mkdirSync(piAgent, { recursive: true });
    writeFileSync(settingsFile, JSON.stringify({ packages: [REPO_ROOT] }));
    const logFile = join(home, "pi.log");
    const binDir = join(home, "bin");
    makeFakePiBin(binDir, logFile, settingsFile);
    const env = baseIsoEnv(home, binDir);

    const res = runSetup({ env, srcRoot: REPO_ROOT });
    assert.equal(res.ok, true);
    assert.equal(existsSync(logFile), false, "이미 선언되어 있으면 pi install 재호출 금지");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-10: uninstall이 선언된 출처로 pi remove를 부르고 다른 패키지 선언은 보존한다", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-10-"));
  try {
    const piAgent = join(home, ".pi", "agent");
    const settingsFile = join(piAgent, "settings.json");
    mkdirSync(piAgent, { recursive: true });
    writeFileSync(settingsFile, JSON.stringify({ packages: ["git:github.com/other/pkg", REPO_ROOT] }));
    const logFile = join(home, "pi.log");
    const binDir = join(home, "bin");
    makeFakePiBin(binDir, logFile, settingsFile);
    const env = baseIsoEnv(home, binDir);

    const res = runUninstall({ env, pluginRoot: REPO_ROOT });
    assert.equal(res.ok, true);
    const calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(calls, [["remove", REPO_ROOT]]);
    const after = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.deepEqual(after.packages, ["git:github.com/other/pkg"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-11: D2가 package.json 버전만 다른 경우를 실패로 잡는다", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-11-"));
  const fakeRepo = join(home, "repo");
  try {
    cpSync(REPO_ROOT, fakeRepo, { recursive: true, filter: (s) => !s.includes("/.git") });
    const pkg = JSON.parse(readFileSync(join(fakeRepo, "package.json"), "utf8"));
    pkg.version = "9.9.9";
    writeFileSync(join(fakeRepo, "package.json"), JSON.stringify(pkg, null, 2));
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    const env = baseIsoEnv(home);
    const doc = runDoctor({ env, pluginRoot: fakeRepo });
    assert.equal(doc.checks.find((c) => c.id === "D2_plugin_manifest")?.status, "fail");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-12: D13이 pi/index.js에서 도구 하나를 빼거나 더한 경우를 실패로 잡는다", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-12-"));
  const fakeRepo = join(home, "repo");
  try {
    cpSync(REPO_ROOT, fakeRepo, { recursive: true, filter: (s) => !s.includes("/.git") });
    writeFileSync(join(fakeRepo, "pi", "index.js"), 'export default function hstack(pi) { pi.registerTool({ name: "extra_bad_tool" }); }\n');
    const env = baseIsoEnv(home);
    const doc = runDoctor({ env, pluginRoot: fakeRepo });
    assert.equal(doc.checks.find((c) => c.id === "D13_pi_extension_contract")?.status, "fail");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-13: 진단과 설치를 도는 동안 auth.json, .credentials.json, .env로 끝나는 경로를 한 번도 열지 않는다", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-13-"));
  try {
    const piAgent = join(home, ".pi", "agent");
    mkdirSync(piAgent, { recursive: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(join(piAgent, "settings.json"), JSON.stringify({ packages: [REPO_ROOT] }));
    // 가짜 함정 파일(실제 인증 파일 아님)
    writeFileSync(join(piAgent, "auth.json"), "{}");
    writeFileSync(join(home, ".claude", ".credentials.json"), "{}");
    writeFileSync(join(home, ".env"), "DUMMY=1\n");

    const probeScript = `
      import fs from "node:fs";
      const touched = [];
      const forbidden = (p) => /(?:^|[\\\\/])(?:auth\\.json|\\.credentials\\.json|\\.env)$/i.test(String(p ?? ""));
      for (const fn of ["readFileSync", "openSync", "statSync", "lstatSync"]) {
        const orig = fs[fn];
        fs[fn] = function(p, ...rest) {
          if (forbidden(p)) touched.push(fn + ":" + String(p));
          return orig.call(this, p, ...rest);
        };
      }
      const { runSetup, runDoctor } = await import(${JSON.stringify(join(REPO_ROOT, "scripts", "setup.mjs"))});
      const env = ${JSON.stringify(baseIsoEnv(home))};
      runSetup({ env, srcRoot: ${JSON.stringify(REPO_ROOT)} });
      runDoctor({ env, pluginRoot: ${JSON.stringify(REPO_ROOT)} });
      process.stdout.write(JSON.stringify({ touched }));
    `;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], { encoding: "utf8", timeout: 20_000 });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.deepEqual(out.touched, [], `금지된 인증 파일 접근 감지: ${out.touched.join(", ")}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-14: collectAuditableFiles 결과에 package.json과 pi/index.js가 들어 있다", () => {
  const files = collectAuditableFiles(REPO_ROOT, { includeTests: false, allowSelfEdit: true });
  assert.equal(files.includes("package.json"), true, "package.json 누락");
  assert.equal(files.includes("pi/index.js"), true, "pi/index.js 누락");
});

function declareHstackTwice(home) {
  const piAgent = join(home, ".pi", "agent");
  const gitClone = join(piAgent, "git", "github.com", "6b0ngdal", "hstack");
  mkdirSync(gitClone, { recursive: true });
  cpSync(join(REPO_ROOT, "package.json"), join(gitClone, "package.json"));
  const settingsFile = join(piAgent, "settings.json");
  writeFileSync(settingsFile, JSON.stringify({ packages: ["git:github.com/other/pkg", REPO_ROOT, "git:github.com/6b0ngdal/hstack"] }));
  return settingsFile;
}

test("S10-15: hstack이 Pi에 두 번 선언되면 doctor D7_pi_installed가 실패하고 중복 출처를 모두 보고한다", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-15-"));
  try {
    declareHstackTwice(home);
    const doc = runDoctor({ env: baseIsoEnv(home), pluginRoot: REPO_ROOT });
    const d7 = doc.checks.find((c) => c.id === "D7_pi_installed");
    assert.equal(d7?.status, "fail");
    assert.match(d7.detail, /git:github\.com\/6b0ngdal\/hstack/);
    assert.ok(d7.detail.includes(REPO_ROOT));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("S10-16: uninstall이 중복 선언된 hstack 출처를 모두 pi remove하고 다른 패키지는 보존한다", () => {
  const home = mkdtempSync(join(tmpdir(), "hstack-s10-16-"));
  try {
    const settingsFile = declareHstackTwice(home);
    const logFile = join(home, "pi.log");
    const binDir = join(home, "bin");
    makeFakePiBin(binDir, logFile, settingsFile);
    const res = runUninstall({ env: baseIsoEnv(home, binDir), pluginRoot: REPO_ROOT });
    assert.equal(res.ok, true);
    const after = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.deepEqual(after.packages, ["git:github.com/other/pkg"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
