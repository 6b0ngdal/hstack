// pstack 버전 추적·동기화·홈 플레이북 앵커 검증 CLI 지원 모듈
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defaultDataDir, hasUnsafePathSymlink } from "../core/io.mjs";
import { loadProjectConfig } from "../governance/fact-ledger.mjs";
import { HOSTS } from "../host/host.mjs";
import { resolveEffectiveAgyModelRouting } from "./agy-models.mjs";
import { inspectPstackHealth, loadLivePstackCatalog } from "./catalog.mjs";
import { routePstackPrompt } from "./router.mjs";
import { pullUpstreamPstack } from "./upstream-sync.mjs";

export function checkHomePlaybooksCompatibility(pstackRoot, env = process.env) {
  if (!pstackRoot || hasUnsafePathSymlink(pstackRoot)) return { checked: false, ok: true, output: "" };
  const checker = join(pstackRoot, "skills", "poteto-mode", "scripts", "check-playbooks.mjs");
  const home = resolve(env?.HOME?.trim() || homedir());
  const homePlaybooks = join(home, ".agents", "playbooks");
  if (!existsSync(checker) || !existsSync(homePlaybooks)) {
    return { checked: false, ok: true, output: "" };
  }
  if (hasUnsafePathSymlink(checker) || hasUnsafePathSymlink(homePlaybooks)) {
    return { checked: true, ok: false, output: "심볼릭 링크가 포함된 check-playbooks 경로는 실행하지 않습니다." };
  }
  try {
    const rRoot = realpathSync(pstackRoot);
    const rChecker = realpathSync(checker);
    if (!rChecker.startsWith(`${rRoot}/`)) {
      return { checked: true, ok: false, output: "pstack 루트 경계를 벗어난 스크립트 실행을 차단했습니다." };
    }
  } catch {
    return { checked: true, ok: false, output: "check-playbooks 실제 경로 확인에 실패했습니다." };
  }
  const r = spawnSync(process.execPath, [checker, home], {
    encoding: "utf8",
    timeout: 8_000,
    env,
  });
  return {
    checked: true,
    ok: r.status === 0 && !r.error,
    output: String(r.stdout || r.stderr || "").trim(),
  };
}

export function runCliPstack(argv = [], opts = {}) {
  const env = opts.env ?? process.env;
  const sub = String(argv[0] ?? "status").trim().toLowerCase();
  let cwd = process.cwd();
  let dataDir;
  let pstackRoot;
  let prompt = "";
  let repo = "cursor/plugins";
  let ref = "main";
  let sourceDir = "";
  let seedDir = "";
  let targetDir = "";

  for (let i = 1; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--refresh" || k === "--dry-run") continue;
    const v = argv[i + 1];
    if (v === undefined) return { code: 1, json: { ok: false, error: `옵션 값 누락: ${k}` } };
    if (k === "--cwd") cwd = v;
    else if (k === "--data-dir") dataDir = v;
    else if (k === "--pstack-root") pstackRoot = v;
    else if (k === "--prompt") prompt = v;
    else if (k === "--repo") repo = v;
    else if (k === "--ref") ref = v;
    else if (k === "--source-dir") sourceDir = v;
    else if (k === "--seed-dir") seedDir = v;
    else if (k === "--target-dir") targetDir = v;
    else return { code: 1, json: { ok: false, error: `알 수 없는 옵션: ${k}` } };
    i++;
  }

  const resolvedDataDir = dataDir ? resolve(dataDir) : defaultDataDir(env);
  if (
    hasUnsafePathSymlink(resolve(cwd))
    || hasUnsafePathSymlink(resolvedDataDir)
    || (pstackRoot && hasUnsafePathSymlink(resolve(pstackRoot)))
    || (sourceDir && hasUnsafePathSymlink(resolve(sourceDir)))
    || (seedDir && hasUnsafePathSymlink(resolve(seedDir)))
    || (targetDir && hasUnsafePathSymlink(resolve(targetDir)))
  ) {
    return { code: 1, json: { ok: false, error: "심볼릭 링크 경로는 허용되지 않습니다." } };
  }

  const cfg = loadProjectConfig(resolve(cwd), null, env);
  const agyModelRouting = resolveEffectiveAgyModelRouting(cfg, env);

  const refresh = argv.includes("--refresh");
  if (sub === "pull-upstream") {
    const res = pullUpstreamPstack({
      ...(targetDir ? { targetDir: resolve(targetDir) } : {}),
      sourceDir: sourceDir ? resolve(sourceDir) : "",
      seedDir: seedDir ? resolve(seedDir) : "",
      repo,
      ref,
      dryRun: argv.includes("--dry-run"),
      env,
      dataDir: resolvedDataDir,
    });
    return { code: res.ok ? 0 : 1, json: { action: "pull-upstream", ...res } };
  }

  if (sub === "status" || sub === "sync") {
    const health = inspectPstackHealth({ env, dataDir: resolvedDataDir, pstackRoot, forceRefresh: sub === "sync" || refresh });
    const playbooksCheck = health.installed ? checkHomePlaybooksCompatibility(health.pstackRoot, env) : { checked: false, ok: true, output: "" };
    const ok = health.ok && playbooksCheck.ok;
    return {
      code: ok ? 0 : 1,
      json: {
        action: sub,
        ...health,
        agyModelRouting,
        ok,
        homePlaybooksCheck: playbooksCheck,
      },
    };
  }

  if (sub === "route") {
    const explicitHost = Object.values(HOSTS).includes(env?.HSTACK_HOST) ? env.HSTACK_HOST : HOSTS.ANTIGRAVITY;
    const res = routePstackPrompt({
      prompt,
      cwd: resolve(cwd),
      host: explicitHost,
      config: cfg,
      env,
      dataDir: resolvedDataDir,
      pstackRoot,
    });
    return { code: 0, json: { action: "route", ...res } };
  }

  if (sub === "catalog") {
    const cat = loadLivePstackCatalog({ env, dataDir: resolvedDataDir, pstackRoot, forceRefresh: argv.includes("--refresh") });
    return {
      code: 0,
      json: {
        action: "catalog",
        installed: cat.installed,
        pstackRoot: cat.pstackRoot,
        pstackVersion: cat.pstackVersion,
        fingerprint: cat.fingerprint,
        totalCount: cat.totalCount,
        addedIds: cat.addedIds,
        removedIds: cat.removedIds,
        cacheHit: cat.cacheHit,
      },
    };
  }

  return { code: 1, json: { ok: false, error: `지원하지 않는 pstack 하위 명령: ${sub} (status|sync|route|catalog|pull-upstream)` } };
}
