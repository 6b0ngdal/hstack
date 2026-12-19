// hstack 계층형 테스트 러너: fast / full / fault
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../scripts/core/io.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(TEST_DIR, "..");
const REGRESS = [
  "regress-fix-docs.test.mjs", "regress-fix-gov.test.mjs", "regress-fix-hooks.test.mjs", "regress-fix-loop2.test.mjs",
  "regress-fix-ulw-engine.test.mjs", "regress-fix-ulw-router.test.mjs", "regress-integrate.test.mjs", "regress-release-v01.test.mjs",
];
const V011_TESTS = [
  "host-pi-contract.test.mjs", "guard-copy-prompt.test.mjs", "pi-transcript.test.mjs",
  "hooks-pi-branch.test.mjs", "mcp-pi-and-squad-actions.test.mjs", "pi-adapter.test.mjs",
  "squad-control.test.mjs", "squad-review.test.mjs", "squad-criteria.test.mjs",
  "squad-runners-router.test.mjs", "squad-engine-v011.test.mjs", "setup-hosts.test.mjs",
  "regress-release-v011.test.mjs", "regress-v011-hardening.test.mjs", "pstack-router-and-subagent-guard.test.mjs",
  "routing-intent.test.mjs",
];
const GUARD_TESTS = [
  "squad-lock-execution.test.mjs", "tool-guard-coverage.test.mjs", "hook-entry-fail-closed.test.mjs",
  "doctor-pi-manifest.test.mjs", "pi-settle-version.test.mjs", "gate-session.test.mjs",
  "regress-fullstack-audit.test.mjs", "pstack-integrated-and-gemini4.test.mjs",
];
export const TIERS = Object.freeze({
  fast: ["core-and-property.test.mjs", "gate-and-receipt.test.mjs", "native-and-loop2.test.mjs", "ulw-dag.test.mjs", ...REGRESS, ...V011_TESTS, ...GUARD_TESTS],
  full: ["core-and-property.test.mjs", "gate-and-receipt.test.mjs", "native-and-loop2.test.mjs", "ulw-dag.test.mjs", "setup-and-fault.test.mjs", ...REGRESS, ...V011_TESTS, ...GUARD_TESTS],
  fault: ["setup-and-fault.test.mjs", "ulw-dag.test.mjs"],
});
const FAULT_TEST_NAME_PATTERN = "^(결함|장애) 주입\\(fault\\)";
const NO_NATIVE_BIN = "/dev/null";
export const HOST_ISOLATION_ENV_KEYS = Object.freeze([
  "PLUGIN_DATA", "PLUGIN_ROOT", "CLAUDE_PLUGIN_ROOT", "CLAUDE_PLUGIN_DATA",
  "AGY_PLUGIN_DATA", "HSTACK_DATA_DIR", "HSTACK_HOST", "HSTACK_CONVERSATION_ID",
  "HSTACK_CWD", "HSTACK_TRANSCRIPT_PATH", "HSTACK_LOOP2_DEPTH", "HSTACK_NATIVE_GATE",
  "HSTACK_NATIVE_BIN", "HSTACK_NATIVE_VERIFY_TIMEOUT_MS", "HSTACK_VERIFY_TIMEOUT_MS",
  "HSTACK_QUOTA_MIN_PCT", "HSTACK_IN_NATIVE_VERIFY", "HSTACK_PROSE_MODE", "HSTACK_HAM_MODE", "HSTACK_SQUAD_MODE", "HSTACK_PSTACK_ROUTER", "HSTACK_BUILTIN_SUBAGENT_GUARD", "HSTACK_AGY_MODEL_ROUTING", "HSTACK_BUNDLED_PSTACK", "PSTACK_PLUGIN_DIR", "HSTACK_GLOBAL_CONFIG",
  "HSTACK_ULW_WORKER", "HSTACK_ULW_LIBRARY", "HSTACK_ULW_RUN_ID", "HSTACK_ULW_NODE_ID",
  "CLAUDE_CONFIG_DIR", "AGY_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR",
]);
export function scrubHostEnv(targetEnv = process.env) {
  for (const key of HOST_ISOLATION_ENV_KEYS) delete targetEnv[key];
  targetEnv.HSTACK_NATIVE_BIN = NO_NATIVE_BIN;
  targetEnv.HSTACK_NO_DEFAULT_NATIVE_BIN = "1";
  targetEnv.HSTACK_AGY_MODEL_ROUTING = "inherit";
  return targetEnv;
}
// 실제 프로세스는 운영체제 사용자 홈의 전역 설정(~/.hstack/config.json)을 따르고 환경변수로 덮어쓸 수 없다.
// 하위 프로세스로 squad 동작을 확인하는 테스트는 이 값으로 기대 결과(차단/동작)를 정한다.
export function userGlobalSquadOff() {
  try { return JSON.parse(readFileSync(join(userInfo().homedir, ".hstack", "config.json"), "utf8"))?.squadMode === "off"; } catch { return false; }
}
export function buildTierEnv(baseEnv, home) {
  const env = scrubHostEnv({ ...baseEnv });
  env.HOME = home;
  return env;
}
export const tierArgs = (tier) => ["--test", ...(tier === "fault" ? [`--test-name-pattern=${FAULT_TEST_NAME_PATTERN}`] : []), ...TIERS[tier].map((f) => join(TEST_DIR, f))];
if (!process.env.NODE_TEST_CONTEXT && isMainModule(import.meta.url)) {
  const tier = process.argv[2] || "fast";
  if (!Object.hasOwn(TIERS, tier)) { console.error(`지원하지 않는 티어: ${tier}`); process.exit(2); }
  const home = mkdtempSync(join(tmpdir(), "hstack-tier-home-"));
  const res = spawnSync(process.execPath, tierArgs(tier), { cwd: ROOT, env: buildTierEnv(process.env, home), stdio: "inherit" });
  rmSync(home, { recursive: true, force: true });
  process.exit(res.status ?? 1);
}
