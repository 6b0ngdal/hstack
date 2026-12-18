// 회귀(M6): doctor가 Pi 설치본을 package.json 버전이 아니라 내용으로 체크아웃과 대조한다.
import test from "node:test";
import assert from "node:assert/strict";
import { scrubHostEnv } from "./tiers.mjs";
scrubHostEnv(process.env);
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runDoctor } from "../scripts/setup.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const ROOT = mkdtempSync(join(tmpdir(), "hstack-doctor-pi-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));

let seq = 0;
// Pi가 git이나 npm으로 받은 사본처럼 .git, test/ 같은 여분의 최상위 항목까지 함께 복사한다.
function copyCheckout() {
  const dst = join(ROOT, `pkg-${++seq}`);
  cpSync(REPO_ROOT, dst, { recursive: true, filter: (s) => !/[\\/]\.git$/.test(s) });
  mkdirSync(join(dst, ".git"), { recursive: true });
  return dst;
}
function piD7(declaredRoot) {
  const home = join(ROOT, `home-${++seq}`);
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [declaredRoot] }));
  const env = {
    HOME: home, PATH: "/usr/bin:/bin", PI_CODING_AGENT_DIR: agentDir,
    CLAUDE_CONFIG_DIR: join(home, ".claude"), AGY_CONFIG_DIR: join(home, ".gemini", "config"),
    HSTACK_DATA_DIR: join(home, "hstack-data"), HSTACK_NATIVE_BIN: "/dev/null", HSTACK_NO_DEFAULT_NATIVE_BIN: "1",
  };
  return runDoctor({ env, pluginRoot: REPO_ROOT }).checks.find((c) => c.id === "D7_pi_installed");
}

test("M6-1: 버전이 같아도 스크립트 하나가 다른 Pi 설치본은 D7_pi_installed 실패", () => {
  const stale = copyCheckout();
  appendFileSync(join(stale, "scripts", "stop.mjs"), "\n// stale copy\n");
  const d7 = piD7(stale);
  assert.equal(d7?.status, "fail", JSON.stringify(d7));
});

test("M6-2: SYNC_ITEMS 아래에 체크아웃에 없는 파일이 더 있으면 D7_pi_installed 실패", () => {
  const extra = copyCheckout();
  writeFileSync(join(extra, "scripts", "leftover.mjs"), "export const x = 1;\n");
  const d7 = piD7(extra);
  assert.equal(d7?.status, "fail", JSON.stringify(d7));
});

test("M6-3: 내용이 같은 사본은 여분의 최상위 항목(.git, test/)이 있어도 통과하고 체크아웃 자체도 통과", () => {
  const exact = piD7(copyCheckout());
  assert.equal(exact?.status, "pass", JSON.stringify(exact));
  const self = piD7(REPO_ROOT);
  assert.equal(self?.status, "pass", JSON.stringify(self));
});
