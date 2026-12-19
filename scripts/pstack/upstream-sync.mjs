// 원조 cursor/plugins(pstack + thermos) 최신판 흡수 및 hstack 일심동체 오버레이 합성 엔진
import { execFileSync } from "node:child_process";
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDataDir, ensureDir, hasUnsafePathSymlink, isSymlink, readJsonSafe, writeJsonAtomic } from "../core/io.mjs";
import { inspectPstackHealth } from "./catalog.mjs";

const HSTACK_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PRESERVED_GIT_PR_SKILLS = Object.freeze([
  "babysit", "deslop", "fix-ci", "fix-merge-conflicts",
  "get-pr-comments", "make-pr-easy-to-review", "what-did-i-get-done",
]);
const EXCLUDED_UPSTREAM_SKILLS = new Set(["make-bot-ui"]);

const COMBINED_MIT_LICENSE = `MIT License

Copyright (c) 2026 Lauren Tan (original pstack & thermos in cursor/plugins)
Copyright (c) 2026 Michael Denyer (multi-runtime port contributions)
Copyright (c) 2026 hstack contributors (hstack integrated core & Gemini 4 routing)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

export const HSTACK_AGY_TOOLS_MD = `# Antigravity & hstack Integrated Tool and Gemini 4 Model Mapping

This bundled pstack core lives inside \`hstack/pstack/\` as a unified runtime core for Antigravity CLI (\`agy v1.6+\`), Claude Code, and Pi. Resolve every Cursor or Claude tool, subagent, and model reference here.

## Tool actions (Antigravity CLI)

| Upstream pstack action | Antigravity equivalent |
| --- | --- |
| Read a file | \`read_file\` (or \`mcp_agyfast-rs_code_outline\` for symbols / >=3 small files) |
| Create / Edit a file | \`write_file\` / \`edit_file\` (or \`mcp_agyfast-rs_code_edit\` for multi-block edits + verify) |
| Run shell / build / tests | \`mcp_agyfast-rs_code_check\` for build/test/lint; \`run_command\` for plain git/shell commands |
| Search files / symbols | \`mcp_agyfast-rs_code_search\` (1-20 parallel queries) |
| Dispatch a subagent (\`Task\` / \`Agent\`) | \`invoke_subagent\` with 1x built-in \`TypeName\` (\`"self"\` or \`"research"\`), \`Role\` (plain Korean), \`Prompt\`, \`Model\`, and \`Workspace\` |
| Track checklist (\`TodoWrite\`) | \`update_steps\` (2-6 word plain Korean imperative titles) |
| Ask user fixed choices | \`ask_question\` (plain Korean options) |
| Completion proof | \`mcp_hstack_gate_verify_completion\` after real verification runs |

## Subagent policy (1x Built-in Quota Protection)

- Never call \`define_subagent\` or custom/plugin \`TypeName\` values (\`poteto-agent\`, \`comment-sicko\`, \`thermo-nuclear-*\`, \`ham-*\`): Antigravity bills custom agents at 4x quota.
- Use \`TypeName: "self"\` for subagents that write files, run commands, or use MCP tools (\`Workspace: "share"\` for isolated edits), and \`TypeName: "research"\` for pure read-only investigation, architecture review, preflight challenges, and independent audits.
- Pass file pointers (\`worker.md\`, \`SKILL.md\`, \`agents/ham-challenger.md\`, \`agents/ham-auditor.md\`) in \`Prompt\`, never raw copied payloads.
- Subagents never run \`git push\` or open PRs directly; they return verified edits and receipts to the parent agent.

## Gemini 4 Per-Role Model Dispatch (\`agyModelRouting: "gemini4"\`)

Antigravity CLI \`v1.6+\` \`invoke_subagent\` accepts explicit Gemini 4 model values directly. Pair your main \`Carbon High + Neon High Orchestrator\` with role-matched subagent models:

| Role / Work Class | Recommended \`invoke_subagent\` \`Model\` |
| --- | --- |
| Deep debugging, forensics, repeated failures, preflight challenge (\`ham-challenger\`), independent security/correctness audit (\`ham-auditor\`, \`thermo-nuclear-review\`), formal verification | \`Gemini Neon (XHigh)\` |
| System architecture (\`architect\`), blast-radius & rationale (\`blast-radius\`, \`why\`), maintainability audit (\`thermo-nuclear-code-quality-review\`), visual parity design, technical prose | \`Gemini Carbon (High)\` |
| Fullstack feature implementation, refactoring, performance optimization, TDD, isolated worker execution (\`poteto-agent\`, \`ham-agent\`) | \`Gemini Neon (High)\` |
| Fast parallel codebase exploration (\`how\`, general \`research\`), comment cleanup (\`comment-sicko\`), PR comment & commit summaries | \`Gemini Helium (High)\` |
| 3-seat competitive design & adversarial panels (\`arena\`, \`interrogate\`) | Seat 1: \`Gemini Carbon (High)\`, Seat 2: \`Gemini Neon (High)\`, Seat 3: \`Gemini Neon (XHigh)\` |
| 2-seat double thermo review (\`thermos\`) | Security/Correctness: \`Gemini Neon (XHigh)\`, Code Quality: \`Gemini Carbon (High)\` |

- Special built-in agents \`browser\` and \`image-generator\` keep their native model routing (never force a text reasoning \`Model\` onto them).
- When \`agyModelRouting\` is \`"gemini4"\`, hstack's \`PreToolUse\` hook preserves any explicit Gemini 4 \`Model\` passed by the caller and automatically assigns the optimal Gemini 4 model (including lock-protected 3-seat panel rotation) whenever \`Model\` is omitted or uses a legacy tier (\`inherit\`, \`pro\`, \`flash\`, \`flash_lite\`).
`;

const HSTACK_POTETO_STAMP_MARKER = "<!-- hstack-integrated-core -->";
const HSTACK_POTETO_HEADER = `${HSTACK_POTETO_STAMP_MARKER}
> **hstack Integrated Core**: On Antigravity CLI, Claude Code, and Pi, resolve all host tools, 1x built-in subagents (\`self\` / \`research\`), Gemini 4 per-role model dispatch (\`Gemini Carbon (High)\`, \`Gemini Neon (High)\`, \`Gemini Neon (XHigh)\`, \`Gemini Helium (High)\`), Korean user-facing prose/checklists, and \`verify_completion\` gates through \`references/agy-tools.md\` and active \`hstack\` governance rules. These take precedence over Cursor-only \`Task\` or vendor model slugs below.
`;

const HSTACK_WORKER_STAMP_MARKER = "<!-- hstack-worker-boundary -->";
const HSTACK_WORKER_FOOTER = `\n${HSTACK_WORKER_STAMP_MARKER}\n## hstack Isolation Boundary\n\n- Stay strictly inside your assigned file slice or isolated workspace (\`Workspace: "share"\`).\n- Never run \`git push\`, force-push, or open PRs directly; return verified changes and exact command results to the parent agent.\n`;

function isExcludedRelPath(rel) {
  const norm = String(rel ?? "").replace(/\\/g, "/");
  if (!norm || norm.startsWith("/") || /(?:^|\/)\.\.(?:\/|$)/.test(norm)) return true;
  if (/(?:^|\/)(?:test|tests|__tests__|corpus)(?:\/|$)/i.test(norm)) return true;
  if (/\.(?:test|spec)\.[a-z0-9]+$/i.test(norm)) return true;
  if (/\.test-helper\.[a-z0-9]+$/i.test(norm)) return true;
  if (/\.(?:sany\.out|dot|png|jpg|jpeg|webp|gif)$/i.test(norm)) return true;
  if (/(?:^|\/)(?:bun\.lock|sany\.out|graph\.dot)$/i.test(norm)) return true;
  return false;
}

function copyFilteredTree(srcDir, dstDir, relPrefix = "") {
  if (!existsSync(srcDir) || isSymlink(srcDir)) return 0;
  let copied = 0;
  ensureDir(dstDir, 0o755);
  for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue;
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (isExcludedRelPath(rel)) continue;
    const srcPath = join(srcDir, ent.name);
    const dstPath = join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copied += copyFilteredTree(srcPath, dstPath, rel);
    } else if (ent.isFile()) {
      ensureDir(dirname(dstPath), 0o755);
      cpSync(srcPath, dstPath, { force: true, verbatimSymlinks: true });
      copied++;
    }
  }
  return copied;
}

function stampPotetoSkill(filePath) {
  if (!existsSync(filePath) || isSymlink(filePath)) return;
  const raw = readFileSync(filePath, "utf8");
  if (raw.includes(HSTACK_POTETO_STAMP_MARKER)) return;
  const fm = /^(---\r?\n[\s\S]*?\r?\n---\r?\n?)/.exec(raw);
  const next = fm
    ? `${fm[1]}\n${HSTACK_POTETO_HEADER}\n${raw.slice(fm[1].length).replace(/^\r?\n/, "")}`
    : `${HSTACK_POTETO_HEADER}\n${raw}`;
  writeFileSync(filePath, next, "utf8");
}

function stampWorkerDoc(filePath) {
  if (!existsSync(filePath) || isSymlink(filePath)) return;
  const raw = readFileSync(filePath, "utf8");
  if (raw.includes(HSTACK_WORKER_STAMP_MARKER)) return;
  writeFileSync(filePath, raw.trimEnd() + "\n" + HSTACK_WORKER_FOOTER, "utf8");
}

function assertNoSymlinks(dir) {
  if (!existsSync(dir)) return;
  const walk = (cur) => {
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) throw new Error(`Symlink rejected in extracted archive: ${cur}`);
    if (!st.isDirectory()) return;
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) throw new Error(`Symlink rejected in extracted archive: ${join(cur, ent.name)}`);
      if (ent.isDirectory()) walk(join(cur, ent.name));
    }
  };
  walk(dir);
}

function isProtectedTargetDir(absTarget, env = process.env) {
  const norm = absTarget.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  if (norm === "/" || norm === HSTACK_ROOT.replace(/\\/g, "/")) return true;
  if (/(?:^|\/)\.hstack(?:\/|$)/i.test(norm)) return true;
  const homes = new Set([resolve(homedir())]);
  if (typeof env?.HOME === "string" && env.HOME.trim()) homes.add(resolve(env.HOME.trim()));
  for (const h of homes) {
    const hNorm = h.replace(/\\/g, "/").replace(/\/+$/, "");
    if (norm === hNorm || hNorm.startsWith(`${norm}/`)) return true;
  }
  if (existsSync(join(absTarget, ".hstack"))) return true;
  return false;
}

export function validateAndExtractTarball(tarPath, extractDir) {
  const listRaw = execFileSync("tar", ["-tzvf", tarPath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
  });
  const allowedMembers = [];
  for (const line of listRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const modeChar = line[0];
    const parts = line.trim().split(/\s+/);
    const member = parts.slice(5).join(" ");
    if (modeChar === "l" || modeChar === "h" || modeChar === "c" || modeChar === "b" || modeChar === "p") {
      throw new Error(`Unsafe tar link or special entry rejected: ${member}`);
    }
    if (
      !member
      || member.startsWith("/")
      || member.startsWith("-")
      || /[\0\r\n\\*?[\]]/.test(member)
      || /(?:^|\/)\.\.(?:\/|$)/.test(member)
    ) {
      throw new Error(`Unsafe tar entry rejected: ${member}`);
    }
    const stripped = member.replace(/^[^/]+\//, "");
    if (!stripped.startsWith("pstack/") && !stripped.startsWith("thermos/")) continue;
    if (modeChar === "d") continue;
    if (stripped.startsWith("pstack/docs/") || stripped.startsWith("pstack/assets/") || stripped.startsWith("thermos/assets/")) continue;
    if (stripped.startsWith("pstack/skills/make-bot-ui/")) continue;
    if (isExcludedRelPath(stripped)) continue;
    allowedMembers.push(member);
  }
  if (!allowedMembers.length) {
    throw new Error("Upstream tarball contained no valid pstack/thermos entries.");
  }
  ensureDir(extractDir, 0o700);
  // 경로가 많으므로 파일 목록 파일로 전달하되 옵션·글롭 해석을 완전히 끈다
  const listFile = join(extractDir, ".extract-members.txt");
  writeFileSync(listFile, allowedMembers.join("\n") + "\n", "utf8");
  try {
    execFileSync("tar", [
      "-xzf", tarPath,
      "-C", extractDir,
      "--no-same-owner",
      "--no-same-permissions",
      "--verbatim-files-from",
      "--no-wildcards",
      "-T", listFile,
    ], {
      encoding: "utf8",
      timeout: 60_000,
    });
    rmSync(listFile, { force: true });
    assertNoSymlinks(extractDir);
  } catch (err) {
    try { rmSync(extractDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
  const topDirs = readdirSync(extractDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink());
  if (!topDirs.length) throw new Error("Extracted upstream archive had no root directory.");
  return join(extractDir, topDirs[0].name);
}

function downloadUpstreamSource(repo, ref, workTmp) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid repository spec: ${repo}`);
  }
  if (!/^[A-Za-z0-9_./-]+$/.test(ref) || ref.includes("..")) {
    throw new Error(`Invalid git ref: ${ref}`);
  }
  const url = `https://codeload.github.com/${repo}/tar.gz/${ref}`;
  const tarPath = join(workTmp, "upstream.tar.gz");
  execFileSync("curl", ["-fsSL", "--retry", "2", "--max-time", "60", "-o", tarPath, url], {
    encoding: "utf8",
    timeout: 70_000,
  });
  return validateAndExtractTarball(tarPath, join(workTmp, "extracted"));
}

function resolveUpstreamLayout(srcRoot) {
  if (existsSync(join(srcRoot, "pstack", "skills", "poteto-mode", "SKILL.md"))) {
    return {
      pstackDir: join(srcRoot, "pstack"),
      thermosDir: existsSync(join(srcRoot, "thermos", "skills")) ? join(srcRoot, "thermos") : null,
    };
  }
  if (existsSync(join(srcRoot, "skills", "poteto-mode", "SKILL.md"))) {
    return { pstackDir: srcRoot, thermosDir: null };
  }
  throw new Error(`Upstream source missing pstack/skills/poteto-mode/SKILL.md: ${srcRoot}`);
}

export function pullUpstreamPstack({
  targetDir = join(HSTACK_ROOT, "pstack"),
  sourceDir = "",
  seedDir = "",
  repo = "cursor/plugins",
  ref = "main",
  dryRun = false,
  env = process.env,
  dataDir = undefined,
} = {}) {
  const absTarget = resolve(targetDir);
  if (hasUnsafePathSymlink(absTarget)) {
    return { ok: false, error: `Refusing to write into symlink target: ${absTarget}` };
  }
  if (isProtectedTargetDir(absTarget, env)) {
    return { ok: false, error: `Refusing to overwrite protected config or ancestor directory: ${absTarget}` };
  }
  if (sourceDir && hasUnsafePathSymlink(resolve(sourceDir))) {
    return { ok: false, error: `Unsafe symlink in sourceDir: ${sourceDir}` };
  }
  if (seedDir && hasUnsafePathSymlink(resolve(seedDir))) {
    return { ok: false, error: `Unsafe symlink in seedDir: ${seedDir}` };
  }

  const workTmp = mkdtempSync(join(tmpdir(), "hstack-pstack-pull-"));
  try {
    const resolvedSrc = sourceDir ? resolve(sourceDir) : downloadUpstreamSource(repo, ref, workTmp);
    const { pstackDir, thermosDir } = resolveUpstreamLayout(resolvedSrc);
    const stageDir = join(workTmp, "stage");
    ensureDir(join(stageDir, "skills"), 0o755);

    // 1. 기존 내장본 또는 시드에서 보존 스킬(7개 git/PR)·플레이북·멀티호스트 보조 스크립트·레퍼런스를 먼저 전체 적재
    const effectiveSeed = seedDir
      ? resolve(seedDir)
      : (existsSync(join(absTarget, "skills")) ? absTarget : null);

    let seedCopied = 0;
    if (effectiveSeed && existsSync(join(effectiveSeed, "skills"))) {
      for (const ent of readdirSync(join(effectiveSeed, "skills"), { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink() || EXCLUDED_UPSTREAM_SKILLS.has(ent.name)) continue;
        seedCopied += copyFilteredTree(join(effectiveSeed, "skills", ent.name), join(stageDir, "skills", ent.name), `skills/${ent.name}`);
      }
    }

    // 2. 공식 원조 pstack 최신본 덮어쓰기 (make-bot-ui·테스트 코퍼스·이미지 제외)
    let upstreamCopied = 0;
    const upSkillsDir = join(pstackDir, "skills");
    for (const ent of readdirSync(upSkillsDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.isSymbolicLink() || EXCLUDED_UPSTREAM_SKILLS.has(ent.name)) continue;
      upstreamCopied += copyFilteredTree(join(upSkillsDir, ent.name), join(stageDir, "skills", ent.name), `skills/${ent.name}`);
    }

    // 원조 pstack/agents/comment-sicko.md를 표준 참조 경로로 동기화
    const upSicko = join(pstackDir, "agents", "comment-sicko.md");
    if (existsSync(upSicko) && !isSymlink(upSicko)) {
      const dstSicko = join(stageDir, "skills", "poteto-mode", "references", "agents", "comment-sicko.md");
      ensureDir(dirname(dstSicko), 0o755);
      cpSync(upSicko, dstSicko, { force: true, verbatimSymlinks: true });
      upstreamCopied++;
    }

    // 3. 공식 원조 thermos 최신본 덮어쓰기
    if (thermosDir && existsSync(join(thermosDir, "skills"))) {
      for (const ent of readdirSync(join(thermosDir, "skills"), { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        upstreamCopied += copyFilteredTree(join(thermosDir, "skills", ent.name), join(stageDir, "skills", ent.name), `skills/${ent.name}`);
      }
    }

    // 4. hstack 일심동체 오버레이 적용 (agy-tools.md, poteto-mode 헤더, worker 경계, LICENSE, 메타데이터)
    const agyToolsPath = join(stageDir, "skills", "poteto-mode", "references", "agy-tools.md");
    ensureDir(dirname(agyToolsPath), 0o755);
    writeFileSync(agyToolsPath, HSTACK_AGY_TOOLS_MD, "utf8");
    stampPotetoSkill(join(stageDir, "skills", "poteto-mode", "SKILL.md"));
    stampWorkerDoc(join(stageDir, "skills", "poteto-mode", "worker.md"));
    writeFileSync(join(stageDir, "LICENSE"), COMBINED_MIT_LICENSE, "utf8");

    const upPlugin = readJsonSafe(join(pstackDir, "plugin.json"), null)
      ?? readJsonSafe(join(pstackDir, ".cursor-plugin", "plugin.json"), null)
      ?? readJsonSafe(join(pstackDir, "package.json"), null)
      ?? {};
    const upstreamVersion = typeof upPlugin?.version === "string" && upPlugin.version.trim()
      ? upPlugin.version.trim()
      : "0.15.51";
    const version = `${upstreamVersion}-hstack.1`;

    writeJsonAtomic(join(stageDir, "package.json"), {
      name: "hstack-pstack-core",
      version,
      upstreamVersion,
      bundledIn: "hstack",
      license: "MIT",
    });

    // 5. 스테이징 상태에서 전체 헬스 검증 선행 (실패 시 기존 targetDir 무손실 보존)
    const healthDataDir = join(workTmp, "health-data");
    const health = inspectPstackHealth({ pstackRoot: stageDir, dataDir: healthDataDir, env, forceRefresh: true });
    if (!health.installed || health.missingAgentDocs.length > 0) {
      return {
        ok: false,
        error: `Staged pstack core failed integrity check (missingAgentDocs=${health.missingAgentDocs.length})`,
        health,
      };
    }

    writeJsonAtomic(join(stageDir, "upstream.json"), {
      schemaVersion: 1,
      repo: sourceDir ? "local-source" : repo,
      ref: sourceDir ? "local" : ref,
      upstreamVersion,
      version,
      totalCount: health.totalCount,
      baselineCount: health.baselineCount,
      addedIds: health.addedIds,
      removedIds: health.removedIds,
      excludedSkills: [...EXCLUDED_UPSTREAM_SKILLS],
      preservedOverlaySkills: [...PRESERVED_GIT_PR_SKILLS],
      syncedAt: new Date().toISOString(),
    });

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        targetDir: absTarget,
        upstreamVersion,
        version,
        seedCopied,
        upstreamCopied,
        health,
      };
    }

    // 6. 검증 통과한 스테이징 디렉터리를 targetDir로 원자적 교체
    ensureDir(dirname(absTarget), 0o755);
    const prevBackup = existsSync(absTarget) ? `${absTarget}.prev-${process.pid}-${Date.now()}` : null;
    const stagingSib = `${absTarget}.staging-${process.pid}-${Date.now()}`;
    try {
      cpSync(stageDir, stagingSib, { recursive: true, verbatimSymlinks: true });
      if (prevBackup) renameSync(absTarget, prevBackup);
      renameSync(stagingSib, absTarget);
      if (prevBackup) rmSync(prevBackup, { recursive: true, force: true });
    } catch (err) {
      try {
        if (!existsSync(absTarget) && prevBackup && existsSync(prevBackup)) renameSync(prevBackup, absTarget);
      } catch {}
      try { rmSync(stagingSib, { recursive: true, force: true }); } catch {}
      throw err;
    }

    const finalHealth = inspectPstackHealth({
      pstackRoot: absTarget,
      dataDir: dataDir ? resolve(dataDir) : defaultDataDir(env),
      env,
      forceRefresh: true,
    });

    return {
      ok: true,
      dryRun: false,
      targetDir: absTarget,
      upstreamVersion,
      version,
      seedCopied,
      upstreamCopied,
      health: finalHealth,
    };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  } finally {
    rmSync(workTmp, { recursive: true, force: true });
  }
}
