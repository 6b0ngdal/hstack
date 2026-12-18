// 훅 진입 껍데기: node 내장 모듈만 정적으로 불러오고 실제 처리기는 try 안에서 동적으로 불러온다.
// 처리기 모듈이 깨져도 도구 전 훅은 막고, 나머지 이벤트는 빈 응답으로 지나가게 한다.
// 사용법: node scripts/hooks/entry.mjs <claude|agy> <이벤트 또는 처리기 이름>
import { readFileSync } from "node:fs";

// onFailure: "exit2" = 이유를 stderr로 쓰고 exit 2 (Claude 차단), "deny" = Antigravity 거부 JSON, "pass" = {}
// after: 처리기 결과에 덧붙이는 후처리. agy PreToolUse가 받지 못한 안내문을 다음 PreInvocation에 싣는다.
const AGY_QUEUED_CONTEXT = { module: "../host/host.mjs", handler: "withQueuedAgyContext" };
const ROUTES = {
  claude: {
    SessionStart: { module: "./claude.mjs", handler: "handleClaude", onFailure: "pass" },
    UserPromptSubmit: { module: "./claude.mjs", handler: "handleClaude", onFailure: "pass" },
    PreToolUse: { module: "./claude.mjs", handler: "handleClaude", onFailure: "exit2" },
    Stop: { module: "./claude.mjs", handler: "handleClaude", onFailure: "pass" },
  },
  agy: {
    "session-start": { module: "../session-start.mjs", handler: "handleSessionStart", onFailure: "pass" },
    "prompt-router": { module: "../prompt-router.mjs", handler: "handlePreInvocation", onFailure: "pass", after: AGY_QUEUED_CONTEXT },
    "pre-tool-use": { module: "../pre-tool-use.mjs", handler: "handlePreToolUse", onFailure: "deny" },
    "pre-tool-gate": { module: "../pre-tool-gate.mjs", handler: "handlePreToolGate", onFailure: "deny" },
    "post-invocation": { module: "../post-invocation.mjs", handler: "handlePostInvocation", onFailure: "pass" },
    stop: { module: "../stop.mjs", handler: "handleStop", onFailure: "pass" },
  },
};

const brief = (err) => String(err?.message ?? err).slice(0, 160);

function fail(route, reason) {
  process.stderr.write(`${reason}\n`);
  if (route.onFailure === "exit2") process.exitCode = 2;
  else process.stdout.write(route.onFailure === "deny" ? JSON.stringify({ decision: "deny", reason }) : "{}");
}

const [host, name] = process.argv.slice(2);
const route = Object.hasOwn(ROUTES, host ?? "") && Object.hasOwn(ROUTES[host], name ?? "") ? ROUTES[host][name] : null;
if (!route) {
  process.stderr.write(`[hstack:훅로드실패차단] 알 수 없는 훅 경로입니다: ${host} ${name}\n`);
  process.exitCode = 2;
} else {
  let raw = "";
  try { raw = readFileSync(0, "utf8"); } catch {}
  let handler = null;
  try {
    handler = (await import(new URL(route.module, import.meta.url).href))[route.handler];
    if (typeof handler !== "function") throw new TypeError(`${route.handler} 내보내기가 없습니다`);
  } catch (err) {
    handler = null;
    fail(route, `[hstack:훅로드실패차단] hstack 안전장치 모듈(${route.module})을 불러오지 못해 닫힌 상태로 처리했습니다: ${brief(err)}`);
  }
  if (handler) {
    try {
      let out = await (host === "claude" ? handler(name, raw) : handler(raw));
      if (route.after) {
        try {
          const after = (await import(new URL(route.after.module, import.meta.url).href))[route.after.handler];
          out = after(raw, typeof out === "string" ? JSON.parse(out) : (out ?? {}));
        } catch {}
      }
      if (out !== undefined && out !== null) process.stdout.write(typeof out === "string" ? out : JSON.stringify(out));
    } catch (err) {
      fail(route, `[hstack:훅오류차단] 훅 처리 중 내부 오류가 발생했습니다: ${brief(err)}`);
    }
  }
}
