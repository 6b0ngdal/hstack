// Pi 확장 진입점: 실제 어댑터를 try 안에서 동적으로 불러온다.
// 불러오거나 설치하다 실패하면 읽기 전용 도구만 허용하는 대체 차단기를 등록한다.
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

function installFallback(pi, reason) {
  pi.on("tool_call", (event) => (READ_ONLY_TOOLS.has(String(event?.toolName ?? "")) ? undefined : { block: true, reason }));
  let notified = false;
  pi.on("session_start", (_event, ctx) => {
    if (notified) return;
    notified = true;
    ctx?.ui?.notify?.(reason, "error");
  });
}

export default async function hstack(pi) {
  let installHstackPi;
  try {
    ({ installHstackPi } = await import("../scripts/hooks/pi.mjs"));
  } catch (err) {
    installFallback(pi, `[hstack:훅로드실패차단] hstack 안전장치 모듈을 불러오지 못해 읽기 전용 도구(read, grep, find, ls) 외에는 모두 막습니다: ${String(err?.message ?? err).slice(0, 160)}`);
    return;
  }
  try {
    installHstackPi(pi);
  } catch (err) {
    installFallback(pi, `[hstack:훅오류차단] hstack 확장 설치 중 오류가 발생해 읽기 전용 도구(read, grep, find, ls) 외에는 모두 막습니다: ${String(err?.message ?? err).slice(0, 160)}`);
  }
}
