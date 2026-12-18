// 회귀(L1): Pi가 agent_before_settle을 보내지 않으면 완료 게이트가 돌지 않았다고 실제 Pi 이벤트 순서에서 알린다.
// Pi 1.10.0의 이벤트와 ctx에는 버전이 없다. Pi는 중단되지 않은 실행마다 agent_settled 전에 agent_before_settle을
// 보내므로(0.87.0부터), 그것 없이 끝난 실행이 지원하지 않는 Pi의 표지다.
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHstackPi } from "../scripts/hooks/pi.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "hstack-pi-settle-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
const REPO = join(ROOT, "repo");
mkdirSync(REPO, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: REPO, env: { PATH: process.env.PATH, HOME: ROOT } });

// Pi 1.10.0 dist/core/extensions/types.d.ts의 이벤트 모양
const SESSION_START = { type: "session_start", reason: "startup" };
const BEFORE_SETTLE = { type: "agent_before_settle", outcome: "completed", entries: [], continue: false };
const SETTLED = { type: "agent_settled", aborted: false };
const SETTLED_ABORTED = { type: "agent_settled", aborted: true };

let seq = 0;
async function notesAfter(events, extraEnv = {}) {
  const home = join(ROOT, `home-${++seq}`);
  const env = { HOME: home, PATH: process.env.PATH, HSTACK_DATA_DIR: join(home, "data"), PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), ...extraEnv };
  const handlers = new Map();
  const pi = {
    on(ev, fn) { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev).push(fn); },
    registerTool() {}, registerCommand() {}, appendEntry() {}, sendMessage() {}, getThinkingLevel: () => "medium",
  };
  installHstackPi(pi, { env, dataDir: env.HSTACK_DATA_DIR });
  const notes = [];
  const ctx = {
    cwd: REPO,
    ui: { notify: (msg, level) => notes.push({ msg, level }), setStatus() {} },
    sessionManager: { getSessionId: () => `s${seq}`, getSessionFile: () => null, getEntries: () => [] },
  };
  for (const event of events) for (const fn of handlers.get(event.type) ?? []) await fn(event, ctx);
  return notes;
}

test("L1-1: agent_before_settle 없이 끝난 실행이 있으면 한 번만 경고한다", async () => {
  const notes = await notesAfter([SESSION_START, SETTLED, SETTLED]);
  assert.equal(notes.length, 1, JSON.stringify(notes));
  assert.equal(notes[0].level, "warning");
  assert.match(notes[0].msg, /agent_before_settle/);
});

test("L1-2: agent_before_settle을 보내는 Pi에서는 경고하지 않는다", async () => {
  assert.deepEqual(await notesAfter([SESSION_START, BEFORE_SETTLE, SETTLED, BEFORE_SETTLE, SETTLED]), []);
});

test("L1-3: 중단된 실행은 agent_before_settle이 없어도 경고하지 않는다", async () => {
  assert.deepEqual(await notesAfter([SESSION_START, SETTLED_ABORTED, BEFORE_SETTLE, SETTLED]), []);
});

test("L1-4: 하위 세션은 완료 게이트를 쓰지 않으므로 경고하지 않는다", async () => {
  assert.deepEqual(await notesAfter([SESSION_START, SETTLED], { HSTACK_ULW_WORKER: "1" }), []);
});
