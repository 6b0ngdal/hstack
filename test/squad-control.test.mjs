// 슬라이스 S6: 배경 실행 제어(생존 표지, 받은편지함, 완료 표지, 대기, 알림 구독)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readProcessStartTicks } from "../scripts/core/io.mjs";
import {
  drainControl,
  drainControlWithRejected,
  enqueueControl,
  listUnnotifiedFinishedRuns,
  markNotified,
  readDone,
  readEventsSince,
  readLiveness,
  runPaths,
  subscribeNotice,
  waitForRun,
  writeDone,
  writeHeartbeat,
} from "../scripts/ulw/control.mjs";

function makeTmpDir(prefix = "hstack-s6-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("S6-1: writeDone은 최초 1회만 true를 반환하고 이후 호출은 false이며 처음 내용을 유지한다", () => {
  const root = makeTmpDir();
  try {
    const runDir = join(root, "run-1");
    const paths = runPaths(runDir);
    assert.equal(paths.state, join(runDir, "state.json"));
    assert.equal(paths.events, join(runDir, "events.jsonl"));
    assert.equal(paths.heartbeat, join(runDir, "heartbeat.json"));
    assert.equal(paths.lock, join(runDir, "engine.lock"));
    assert.equal(paths.done, join(runDir, "done.json"));
    assert.equal(paths.inbox, join(runDir, "control", "inbox"));
    assert.equal(paths.applied, join(runDir, "control", "applied"));
    assert.equal(paths.review, join(runDir, "review"));
    assert.equal(paths.sessions, join(runDir, "sessions"));

    assert.equal(readDone(runDir), null);

    const first = {
      schemaVersion: 1,
      runId: "run-1",
      status: "completed",
      verdict: "verified",
      finishedAt: "2026-12-13T10:00:00.000Z",
      summary: "첫 번째 완료 기록",
    };
    const second = {
      schemaVersion: 1,
      runId: "run-1",
      status: "cancelled",
      verdict: "cancelled",
      finishedAt: "2026-12-13T10:05:00.000Z",
      summary: "두 번째 덮어쓰기 시도",
    };

    assert.equal(writeDone(runDir, first), true);
    assert.equal(writeDone(runDir, second), false);

    const saved = readDone(runDir);
    assert.equal(saved.status, "completed");
    assert.equal(saved.summary, "첫 번째 완료 기록");
    if (process.platform !== "win32") {
      assert.equal(statSync(paths.done).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("S6-2: readLiveness가 살아 있는 프로세스, 끝난 실행, 죽은 프로세스, startTicks 불일치, 오래된 heartbeat를 정확히 가린다", () => {
  const root = makeTmpDir();
  try {
    // unknown: heartbeat 없음
    const unknownDir = join(root, "unknown");
    assert.equal(readLiveness(unknownDir).state, "unknown");

    // alive: 현재 프로세스 pid + startTicks + 최신 시각
    const aliveDir = join(root, "alive");
    writeHeartbeat(aliveDir, {
      phase: "executing",
      eventSeq: 12,
      running: ["api"],
      merged: 1,
      total: 3,
    });
    const alive = readLiveness(aliveDir, { staleMs: 20_000 });
    assert.equal(alive.state, "alive");
    assert.equal(alive.pid, process.pid);
    assert.equal(alive.phase, "executing");
    assert.equal(typeof alive.ageMs, "number");
    assert.ok(alive.ageMs >= 0 && alive.ageMs < 20_000);

    // stale 초과 -> dead
    const staleDir = join(root, "stale");
    writeHeartbeat(staleDir, {
      pid: process.pid,
      startTicks: readProcessStartTicks(process.pid),
      ts: new Date(Date.now() - 60_000).toISOString(),
      phase: "executing",
    });
    const stale = readLiveness(staleDir, { staleMs: 1000 });
    assert.equal(stale.state, "dead");
    assert.equal(stale.pid, process.pid);

    // dead: 없는 pid
    const deadPidDir = join(root, "dead-pid");
    writeHeartbeat(deadPidDir, {
      pid: 999999,
      startTicks: "12345",
      phase: "executing",
    });
    const deadPid = readLiveness(deadPidDir, { staleMs: 20_000 });
    assert.equal(deadPid.state, "dead");
    assert.equal(deadPid.pid, 999999);

    // dead: 살아 있는 pid이지만 startTicks 불일치(pid 재사용 시뮬레이션)
    const reusedDir = join(root, "reused-pid");
    const myTicks = readProcessStartTicks(process.pid);
    if (myTicks !== null) {
      writeHeartbeat(reusedDir, {
        pid: process.pid,
        startTicks: String(BigInt(myTicks) + 999n),
        phase: "reviewing",
      });
      const reused = readLiveness(reusedDir, { staleMs: 20_000 });
      assert.equal(reused.state, "dead");
      assert.equal(reused.pid, process.pid);
    }

    // finished: done.json이 있으면 최우선
    const finishedDir = join(root, "finished");
    writeHeartbeat(finishedDir, { pid: 999999, phase: "executing" });
    writeDone(finishedDir, {
      schemaVersion: 1,
      runId: "finished",
      status: "completed",
      verdict: "verified",
      summary: "완료됨",
    });
    const finished = readLiveness(finishedDir);
    assert.equal(finished.state, "finished");
    assert.equal(finished.phase, "completed");
    assert.equal(finished.done.status, "completed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("S6-3: drainControl이 명령을 넣은 순서대로 돌려주고 applied로 옮긴 뒤 다시 부르면 빈 목록이다", () => {
  const root = makeTmpDir();
  try {
    const runDir = join(root, "run-drain");
    const c1 = enqueueControl(runDir, {
      type: "steer",
      payload: { text: "첫 번째 조정", nodeId: "n1", restart: false },
      by: { host: "pi", conversationId: "conv-1" },
    });
    const c2 = enqueueControl(runDir, {
      type: "cancel",
      payload: { reason: "사용자 요청" },
      by: { host: "claude", conversationId: "conv-1" },
    });

    assert.ok(c1.commandId);
    assert.ok(existsSync(c1.path));
    assert.ok(existsSync(c2.path));

    const firstDrain = drainControl(runDir);
    assert.equal(firstDrain.length, 2);
    assert.equal(firstDrain[0].id, c1.commandId);
    assert.equal(firstDrain[0].type, "steer");
    assert.equal(firstDrain[0].payload.text, "첫 번째 조정");
    assert.equal(firstDrain[1].id, c2.commandId);
    assert.equal(firstDrain[1].type, "cancel");

    const paths = runPaths(runDir);
    assert.equal(readdirSync(paths.inbox).filter((f) => f.endsWith(".json")).length, 0);
    assert.equal(readdirSync(paths.applied).filter((f) => f.endsWith(".json")).length, 2);

    const secondDrain = drainControl(runDir);
    assert.deepEqual(secondDrain, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("S6-4: 16KB를 넘는 명령 파일, 모르는 type, 깨진 JSON은 처리 목록에서 제외되고 applied로 이동하며 거부 사유를 보고한다", () => {
  const root = makeTmpDir();
  try {
    const runDir = join(root, "run-reject");
    const paths = runPaths(runDir);
    mkdirSync(paths.inbox, { recursive: true, mode: 0o700 });

    // 1. 16KB(16384B) 초과 파일
    const oversizeFile = join(paths.inbox, "0001-oversize.json");
    writeFileSync(
      oversizeFile,
      JSON.stringify({
        schemaVersion: 1,
        id: "c-over",
        type: "steer",
        payload: { text: "A".repeat(17_000) },
      }),
      { mode: 0o600 },
    );

    // 2. 모르는 type
    const unknownTypeFile = join(paths.inbox, "0002-unknown.json");
    writeFileSync(
      unknownTypeFile,
      JSON.stringify({
        schemaVersion: 1,
        id: "c-unknown",
        type: "drop_database",
        payload: {},
      }),
      { mode: 0o600 },
    );

    // 3. 파싱 불가 깨진 JSON
    const brokenFile = join(paths.inbox, "0003-broken.json");
    writeFileSync(brokenFile, "{not-valid-json", { mode: 0o600 });

    // 4. 정상 명령 1개
    const valid = enqueueControl(runDir, {
      type: "steer",
      payload: { text: "정상 명령" },
      by: { host: "antigravity", conversationId: "conv-2" },
    });

    const rejected = [];
    const commands = drainControl(runDir, { onReject: (item) => rejected.push(item) });

    assert.equal(commands.length, 1);
    assert.equal(commands[0].id, valid.commandId);
    assert.equal(rejected.length, 3);
    assert.ok(rejected.some((r) => r.rejectReason === "oversize"));
    assert.ok(rejected.some((r) => r.rejectReason === "unknown_type"));
    assert.ok(rejected.some((r) => r.rejectReason === "invalid_json"));

    // 모두 applied로 옮겨져 inbox가 비어야 함
    assert.equal(readdirSync(paths.inbox).filter((f) => f.endsWith(".json")).length, 0);
    assert.equal(readdirSync(paths.applied).filter((f) => f.endsWith(".json")).length, 4);

    // drainControlWithRejected 헬퍼도 동작 확인
    writeFileSync(
      join(paths.inbox, "0005-badtype.json"),
      JSON.stringify({ schemaVersion: 1, id: "c-bad2", type: "invalid" }),
      { mode: 0o600 },
    );
    const detailed = drainControlWithRejected(runDir);
    assert.equal(detailed.commands.length, 0);
    assert.equal(detailed.rejected.length, 1);
    assert.equal(detailed.rejected[0].rejected, true);
    assert.equal(detailed.rejected[0].rejectReason, "unknown_type");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("S6-5: waitForRun이 done.json 생성 후 0.5초 이내에 done: true와 요약·이벤트를 반환하고 readEventsSince가 증분 읽기를 지원한다", async () => {
  const root = makeTmpDir();
  try {
    const runDir = join(root, "run-wait");
    const paths = runPaths(runDir);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });

    writeHeartbeat(runDir, {
      phase: "executing",
      eventSeq: 2,
      running: ["n1"],
      merged: 1,
      total: 2,
    });
    appendFileSync(
      paths.events,
      [
        JSON.stringify({ seq: 1, ts: "2026-12-13T10:00:00.000Z", type: "PhaseChanged", payload: { from: "planning", to: "executing" } }),
        JSON.stringify({ seq: 2, ts: "2026-12-13T10:00:01.000Z", type: "NodeMerged", payload: { nodeId: "n0" } }),
        JSON.stringify({ seq: 3, ts: "2026-12-13T10:00:02.000Z", type: "PhaseChanged", payload: { from: "executing", to: "done" } }),
      ].join("\n") + "\n",
    );

    const inc = readEventsSince(runDir, 1, 1);
    assert.equal(inc.events.length, 1);
    assert.equal(inc.events[0].seq, 2);
    assert.equal(inc.nextSeq, 2);

    let doneWrittenAt = 0;
    const t = setTimeout(() => {
      doneWrittenAt = Date.now();
      writeDone(runDir, {
        schemaVersion: 1,
        runId: "run-wait",
        status: "completed",
        verdict: "verified",
        nodes: { total: 2, merged: 2, failed: 0, cancelled: 0 },
        summary: "모든 작업이 정상 완료되었습니다.",
      });
    }, 120);
    t.unref();

    const res = await waitForRun(runDir, { timeoutMs: 5000, sinceSeq: 1 });
    const elapsedAfterDone = Date.now() - doneWrittenAt;

    assert.equal(res.done, true);
    assert.equal(res.liveness, "finished");
    assert.equal(res.status, "completed");
    assert.equal(res.verdict, "verified");
    assert.equal(res.summary, "모든 작업이 정상 완료되었습니다.");
    assert.equal(res.progress.merged, 2);
    assert.equal(res.progress.total, 2);
    assert.equal(res.events.length, 2);
    assert.equal(res.nextSeq, 3);
    assert.ok(elapsedAfterDone < 500, `done.json 감지 지연: ${elapsedAfterDone}ms`);

    // timeoutMs 만료 시 done: false 반환 확인
    const runningDir = join(root, "run-timeout");
    writeHeartbeat(runningDir, { phase: "executing", running: ["api"], merged: 0, total: 2 });
    const timed = await waitForRun(runningDir, { timeoutMs: 180, sinceSeq: 0 });
    assert.equal(timed.done, false);
    assert.equal(timed.liveness, "alive");
    assert.equal(timed.phase, "executing");
    assert.deepEqual(timed.progress, { merged: 0, total: 2, running: ["api"] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("S6-6: waitForRun이 signal 중단에 즉시 반환한다", async () => {
  const root = makeTmpDir();
  try {
    const runDir = join(root, "run-abort");
    writeHeartbeat(runDir, { phase: "executing", running: ["n1"], merged: 0, total: 1 });

    const ac = new AbortController();
    const started = Date.now();
    const timer = setTimeout(() => ac.abort(), 80);
    timer.unref();

    const res = await waitForRun(runDir, { timeoutMs: 25_000, signal: ac.signal });
    const elapsed = Date.now() - started;

    assert.equal(res.done, false);
    assert.equal(res.liveness, "alive");
    assert.ok(elapsed < 500, `abort 반환 지연: ${elapsed}ms`);

    // 이미 중단된 signal도 즉시 반환
    const ac2 = new AbortController();
    ac2.abort();
    const started2 = Date.now();
    const res2 = await waitForRun(runDir, { timeoutMs: 25_000, signal: ac2.signal });
    assert.equal(res2.done, false);
    assert.ok(Date.now() - started2 < 200);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("S6-7: listUnnotifiedFinishedRuns가 완료 및 dead 실행을 반환하고 markNotified 뒤에는 제외한다", () => {
  const root = makeTmpDir();
  try {
    const dataDir = join(root, "data");
    const wsKey = "ws-test-01";
    const convId = "conv/unsafe:id?1";

    const runDoneDir = join(dataDir, "ulw", wsKey, "runs", "run-done");
    const runAliveDir = join(dataDir, "ulw", wsKey, "runs", "run-alive");
    const runDeadDir = join(dataDir, "ulw", wsKey, "runs", "run-dead");

    writeDone(runDoneDir, {
      schemaVersion: 1,
      runId: "run-done",
      status: "completed",
      verdict: "verified",
      summary: "완료 요약",
    });
    writeHeartbeat(runAliveDir, { phase: "executing", running: ["a"], merged: 0, total: 1 });
    writeHeartbeat(runDeadDir, { pid: 999998, startTicks: "111", phase: "executing" });

    subscribeNotice(dataDir, wsKey, convId, "run-done");
    subscribeNotice(dataDir, wsKey, convId, "run-alive");
    subscribeNotice(dataDir, wsKey, convId, "run-dead");
    // 중복 구독 멱등성
    subscribeNotice(dataDir, wsKey, convId, "run-done");

    const before = listUnnotifiedFinishedRuns(dataDir, wsKey, convId);
    const ids = before.map((r) => r.runId).sort();
    assert.deepEqual(ids, ["run-dead", "run-done"]);

    const doneEntry = before.find((r) => r.runId === "run-done");
    assert.equal(doneEntry.done.status, "completed");
    assert.equal(doneEntry.liveness.state, "finished");

    const deadEntry = before.find((r) => r.runId === "run-dead");
    assert.equal(deadEntry.done, null);
    assert.equal(deadEntry.liveness.state, "dead");

    markNotified(dataDir, wsKey, convId, "run-done");
    const afterFirst = listUnnotifiedFinishedRuns(dataDir, wsKey, convId);
    assert.deepEqual(afterFirst.map((r) => r.runId), ["run-dead"]);

    markNotified(dataDir, wsKey, convId, "run-dead");
    const afterAll = listUnnotifiedFinishedRuns(dataDir, wsKey, convId);
    assert.deepEqual(afterAll, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("S6-8: 두 프로세스가 동시에 명령을 넣어도 충돌 없이 모두 남아 drainControl로 회수된다", async () => {
  const root = makeTmpDir();
  try {
    const runDir = join(root, "run-concurrent");
    const controlUrl = new URL("../scripts/ulw/control.mjs", import.meta.url).href;
    const workerScript = `
      import { enqueueControl } from ${JSON.stringify(controlUrl)};
      const runDir = process.argv[1];
      const tag = process.argv[2];
      for (let i = 0; i < 15; i++) {
        enqueueControl(runDir, {
          type: "steer",
          payload: { text: tag + "-" + i },
          by: { host: "pi", conversationId: tag },
        });
      }
    `;

    const spawnWorker = (tag) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript, runDir, tag], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`worker ${tag} failed (${code}): ${stderr}`));
        });
      });

    await Promise.all([spawnWorker("p1"), spawnWorker("p2")]);

    const commands = drainControl(runDir);
    assert.equal(commands.length, 30);
    const texts = new Set(commands.map((c) => c.payload.text));
    assert.equal(texts.size, 30);
    for (let i = 0; i < 15; i++) {
      assert.ok(texts.has(`p1-${i}`));
      assert.ok(texts.has(`p2-${i}`));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
