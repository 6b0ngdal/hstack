// loop2 실행기: Tree-Hash Seal 기반 즉시 수렴(무변경 워커 0회), Shadow Worktree 격리 실행, CLI(dry-run|status|seal|rules|run)
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { computeWorkspaceKey, defaultDataDir, ensureDir, hasUnsafePathSymlink, isStaleOwner, readProcessStartTicks, runSubprocessAsync, writeJsonAtomic } from "../core/io.mjs";
import { probeNativeQuotaAsync } from "../governance/native-harness.mjs";
import { buildH0Prompt, hashFileSha256, loadTreeSeal, selectNextScope, writeTreeSeal } from "./scope.mjs";
import { evaluateCodeCandidate, runDeclarativeRules } from "./evaluator.mjs";

const OWNED_WT_RE = /^wt-(\d+)-(\d+)-/;
const CLI_VALUE_OPTS = new Set(["--cwd", "--data-dir", "--verify-cmd", "--max-rounds", "--max-slice-files"]);

async function gitAsync(cwd, args, timeout = 30_000) {
  const r = await runSubprocessAsync("git", args, { cwd: resolve(cwd), timeout });
  return { ok: !r.error && !r.signal && r.status === 0, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

const loop2WorktreeBase = (repoRoot, dataDir) => join(resolve(dataDir), "loop2-worktrees", computeWorkspaceKey(resolve(repoRoot)));

export async function cleanupOrphanLoop2Worktrees(repoRoot, dataDir = defaultDataDir()) {
  const wtBase = loop2WorktreeBase(repoRoot, dataDir);
  let removed = 0;
  if (!existsSync(wtBase) || hasUnsafePathSymlink(wtBase)) return { removed };
  for (const e of readdirSync(wtBase, { withFileTypes: true })) {
    const m = OWNED_WT_RE.exec(e.name);
    if (!m || !e.isDirectory() || !isStaleOwner({ pid: m[1], startTicks: m[2] === "0" ? null : m[2] })) continue;
    const full = join(wtBase, e.name);
    try { await gitAsync(repoRoot, ["worktree", "remove", "--force", full], 10_000); } catch {}
    try { rmSync(full, { recursive: true, force: true }); removed++; } catch {}
  }
  try { await gitAsync(repoRoot, ["worktree", "prune"], 10_000); } catch {}
  return { removed };
}

async function overlayWorkingTree(root, wtDir, targetFiles) {
  const tracked = await gitAsync(root, ["diff", "--name-only", "--no-renames", "-z", "HEAD"]);
  const untracked = await gitAsync(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!tracked.ok || !untracked.ok) return { ok: false, error: tracked.stderr || untracked.stderr };
  const rels = new Set([...tracked.stdout.split("\0"), ...untracked.stdout.split("\0"), ...targetFiles].filter(Boolean));
  for (const rel of rels) {
    const src = join(root, rel), dst = join(wtDir, rel);
    if (hasUnsafePathSymlink(src) || hasUnsafePathSymlink(dst)) return { ok: false, error: `심볼릭 링크 경로는 섀도 워크트리로 옮길 수 없습니다: ${rel}` };
    if (!existsSync(src)) { rmSync(dst, { force: true }); continue; }
    if (!statSync(src).isFile()) continue;
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
  const add = await gitAsync(wtDir, ["add", "-A"]);
  const tree = await gitAsync(wtDir, ["write-tree"]);
  return add.ok && tree.ok ? { ok: true, tree: tree.stdout } : { ok: false, error: add.stderr || tree.stderr };
}

export async function runLoop2({
  cwd = process.cwd(),
  dataDir = defaultDataDir(),
  verifyCmd = "node test/tiers.mjs fast",
  allowSelfEdit = false,
  maxRounds = 4,
  maxSliceFiles = 4,
  strictRedGreen = true,
  quotaGuard = true,
  workerExecutor = null,
  env = process.env,
} = {}) {
  const root = resolve(cwd);
  if (hasUnsafePathSymlink(root) || hasUnsafePathSymlink(resolve(dataDir))) {
    return { ok: false, status: "error", error: "심볼릭 링크 경로는 허용되지 않습니다." };
  }
  await cleanupOrphanLoop2Worktrees(root, dataDir);
  const rulesRes = runDeclarativeRules(root);
  if (!rulesRes.passed) {
    return { ok: false, status: "rules_failed", rules: rulesRes, roundsExecuted: 0 };
  }
  const rounds = [];
  for (let round = 1; round <= Math.max(1, Number(maxRounds) || 1); round++) {
    const scope = selectNextScope({ repoRoot: root, allowSelfEdit, maxSliceFiles });
    if (scope.allCoveredAndClean) {
      return { ok: true, status: "converged", roundsExecuted: rounds.length, scope, rules: rulesRes, rounds };
    }
    if (!allowSelfEdit && scope.targetFiles.length === 0 && scope.driftedFiles.length > 0) {
      return { ok: false, status: "drifted_unsealed", roundsExecuted: rounds.length, scope, message: "보호된 loop2 자체 모듈이 봉인과 다릅니다. 검증 후 `loop2 seal`로 재봉인하거나 `--allow-self-edit`를 지정하세요." };
    }
    if (quotaGuard) {
      const q = await probeNativeQuotaAsync({ env });
      if (!q.ok && q.exhausted) return { ok: true, status: "quota_paused", roundsExecuted: rounds.length, scope, quota: q, rounds };
    }
    if (typeof workerExecutor !== "function") {
      return { ok: false, status: "drifted_unsealed", roundsExecuted: rounds.length, scope, message: "변경된 파일이 있으나 workerExecutor가 지정되지 않았습니다. 검증 통과 후 `loop2 seal`로 봉인하세요." };
    }
    const wtDir = join(ensureDir(loop2WorktreeBase(root, dataDir), 0o700), `wt-${process.pid}-${readProcessStartTicks(process.pid) ?? 0}-${Date.now().toString(36)}-${round}`);
    const head = (await gitAsync(root, ["rev-parse", "HEAD"])).stdout;
    const addWt = await gitAsync(root, ["worktree", "add", "--detach", wtDir, head || "HEAD"]);
    if (!addWt.ok) return { ok: false, status: "worktree_error", error: addWt.stderr, roundsExecuted: rounds.length };
    try {
      const overlay = await overlayWorkingTree(root, wtDir, scope.targetFiles);
      if (!overlay.ok) return { ok: false, status: "worktree_error", error: overlay.error, roundsExecuted: rounds.length };
      const prompt = buildH0Prompt({ targetFiles: scope.targetFiles, verifyCmd, strictRedGreen });
      const wRes = await workerExecutor({ cwd: wtDir, prompt, targetFiles: scope.targetFiles, round });
      await gitAsync(wtDir, ["add", "-A"]);
      const afterTree = await gitAsync(wtDir, ["write-tree"]);
      if (afterTree.ok && afterTree.stdout === overlay.tree) {
        const changedMeanwhile = scope.targetFiles.filter((f) => hashFileSha256(join(wtDir, f)) !== hashFileSha256(join(root, f)));
        if (changedMeanwhile.length) {
          return { ok: false, status: "drifted_during_audit", roundsExecuted: rounds.length, rounds, driftedFiles: changedMeanwhile, message: "점검 중 작업 트리 파일이 바뀌어 점검하지 않은 내용은 봉인하지 않았습니다. 다시 실행하세요." };
        }
        rounds.push({ round, targetFiles: scope.targetFiles, decision: "clean", summary: wRes?.summary ?? "clean" });
        writeTreeSeal(root, { allowSelfEdit, verifyCmd, head, filesToUpdate: scope.targetFiles, sourceRoot: wtDir });
        continue;
      }
      const ev = await evaluateCodeCandidate({ cwd: wtDir, verifyCmd, baseRef: head, dataDir, env });
      rounds.push({ round, targetFiles: scope.targetFiles, decision: ev.passed ? "evaluated_pass" : "keep_base", stage: ev.stage });
      if (!ev.passed) return { ok: false, status: "candidate_rejected", roundsExecuted: rounds.length, rounds };
      await gitAsync(wtDir, ["add", "-A"]);
      const patchRes = await gitAsync(wtDir, ["diff", "--cached", overlay.tree]);
      const filesRes = await gitAsync(wtDir, ["diff", "--cached", "--name-only", overlay.tree]);
      return {
        ok: true,
        status: "candidate_ready",
        roundsExecuted: rounds.length,
        changedFiles: filesRes.stdout ? filesRes.stdout.split(/\r?\n/).filter(Boolean) : [],
        patch: patchRes.stdout,
        rounds,
      };
    } finally {
      try { await gitAsync(root, ["worktree", "remove", "--force", wtDir], 10_000); } catch {}
      try { rmSync(wtDir, { recursive: true, force: true }); } catch {}
    }
  }
  const finalScope = selectNextScope({ repoRoot: root, allowSelfEdit, maxSliceFiles });
  return { ok: finalScope.allCoveredAndClean, status: finalScope.allCoveredAndClean ? "converged" : "max_rounds_reached", roundsExecuted: rounds.length, scope: finalScope, rounds };
}

export async function runCliLoop2(argv = [], { silent = false } = {}) {
  const sub = argv[0] || "status";
  let cwd = process.cwd(), dataDir = defaultDataDir(), verifyCmd = "node test/tiers.mjs fast";
  let allowSelfEdit = false, maxRounds = 4, maxSliceFiles = 4, quotaGuard = true, badOpt = null;
  const sub2 = sub === "rules" ? (argv[1] || "check") : null;
  const startIdx = sub === "rules" ? 2 : 1;
  for (let i = startIdx; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--allow-self-edit") { allowSelfEdit = true; continue; }
    if (k === "--no-quota-guard") { quotaGuard = false; continue; }
    if (!CLI_VALUE_OPTS.has(k)) { badOpt = k; break; }
    const v = argv[i + 1];
    if (v === undefined) { badOpt = `${k} (값 누락)`; break; }
    if (k === "--cwd") cwd = v;
    else if (k === "--data-dir") dataDir = v;
    else if (k === "--verify-cmd") verifyCmd = v;
    else if (k === "--max-rounds") maxRounds = Math.max(1, Number(v) || 4);
    else if (k === "--max-slice-files") maxSliceFiles = Math.max(1, Number(v) || 4);
    i++;
  }
  const root = resolve(cwd), dDir = resolve(dataDir);
  const emit = (payload, code = 0) => {
    if (!silent) process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return { code, payload };
  };
  if (badOpt !== null) return emit({ ok: false, error: `지원하지 않는 loop2 옵션: ${badOpt}` }, 1);
  if (sub === "rules") {
    const rules = runDeclarativeRules(root);
    return emit({ ok: rules.passed, action: `rules:${sub2}`, ...rules }, rules.passed ? 0 : 1);
  }
  if (sub === "seal") {
    const rules = runDeclarativeRules(root);
    if (!rules.passed) return emit({ ok: false, action: "seal", error: "선언적 규칙 위반으로 봉인할 수 없습니다.", rules }, 1);
    const head = (await gitAsync(root, ["rev-parse", "HEAD"])).stdout;
    const sealed = writeTreeSeal(root, { allowSelfEdit: true, verifyCmd, head });
    return emit({ ok: true, action: "seal", ...sealed }, 0);
  }
  if (sub === "dry-run" || sub === "status") {
    const seal = loadTreeSeal(root);
    const nextScope = selectNextScope({ repoRoot: root, allowSelfEdit, maxSliceFiles });
    const rules = runDeclarativeRules(root);
    return emit({ ok: rules.passed, action: sub, sealExists: seal.exists, sealedAt: seal.sealedAt, nextScope, rules }, rules.passed ? 0 : 1);
  }
  if (sub === "run") {
    const res = await runLoop2({ cwd: root, dataDir: dDir, verifyCmd, allowSelfEdit, maxRounds, maxSliceFiles, quotaGuard });
    return emit(res, res.ok ? 0 : 1);
  }
  return emit({ ok: false, error: `지원하지 않는 loop2 서브커맨드: ${sub}` }, 1);
}
