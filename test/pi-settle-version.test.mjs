// 회귀(L1): Pi가 agent_before_settle을 지원하지 않는 버전이면 실제 Pi 이벤트 모양에서도 경고가 뜬다.
// Pi 이벤트와 ctx에는 버전이 없으므로, 확장이 불러올 수 있는 Pi 패키지의 VERSION으로 판단하는지 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const ROOT = mkdtempSync(join(tmpdir(), "hstack-pi-settle-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));

// Pi 패키지가 node_modules에 있는 자리에 hstack 사본을 둔다. Pi 안에서는 확장 로더가 같은 이름을 Pi 자신에 잇는다.
function hstackBesidePi(version, packageName = "@earendil-works/pi-coding-agent") {
  const dir = join(ROOT, `${packageName.replace(/\W/g, "_")}-${version}`);
  const pkgDir = join(dir, "node_modules", ...packageName.split("/"));
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: packageName, version, type: "module", main: "index.js" }));
  writeFileSync(join(pkgDir, "index.js"), `export const VERSION = ${JSON.stringify(version)};\n`);
  for (const it of ["package.json", "pi", "scripts"]) cpSync(join(REPO_ROOT, it), join(dir, "hstack", it), { recursive: true });
  return join(dir, "hstack");
}

async function sessionStartNotes(pluginRoot) {
  const { createPiAdapter } = await import(pathToFileURL(join(pluginRoot, "scripts/hooks/pi.mjs")).href);
  const home = join(ROOT, "home");
  const env = { HOME: home, PATH: process.env.PATH, HSTACK_DATA_DIR: join(ROOT, "data"), PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
  const notes = [];
  const adapter = createPiAdapter({ pluginRoot, env, dataDir: env.HSTACK_DATA_DIR, pi: { sendMessage() {}, appendEntry() {} } });
  const ctx = {
    cwd: ROOT,
    ui: { notify: (msg, level) => notes.push({ msg, level }) },
    sessionManager: { getSessionId: () => "v1", getSessionFile: () => null, getEntries: () => [] },
  };
  // Pi 1.10.0의 실제 session_start 모양: { type, reason }, 버전 필드 없음
  await adapter.onSessionStart({ type: "session_start", reason: "startup" }, ctx);
  await adapter.onSessionStart({ type: "session_start", reason: "reload" }, ctx);
  return notes;
}

test("L1-1: agent_before_settle 이전 Pi(0.86.0)에서는 세션 시작 때 경고가 한 번 뜬다", async () => {
  const notes = await sessionStartNotes(hstackBesidePi("0.86.0"));
  assert.equal(notes.length, 1, JSON.stringify(notes));
  assert.equal(notes[0].level, "warning");
  assert.match(notes[0].msg, /agent_before_settle/);
});

test("L1-2: 옛 패키지 이름(@mariozechner)만 있는 Pi에서도 버전을 읽어 경고한다", async () => {
  const notes = await sessionStartNotes(hstackBesidePi("0.80.4", "@mariozechner/pi-coding-agent"));
  assert.equal(notes.length, 1, JSON.stringify(notes));
});

test("L1-3: agent_before_settle이 있는 Pi(0.87.0, 1.10.0)에서는 경고하지 않는다", async () => {
  for (const version of ["0.87.0", "1.10.0"]) {
    const notes = await sessionStartNotes(hstackBesidePi(version));
    assert.equal(notes.length, 0, `${version}: ${JSON.stringify(notes)}`);
  }
});
