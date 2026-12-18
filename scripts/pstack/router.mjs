// pstack 6축 의도 분해(부정절 마스킹 + 호스트별 맞춤 도구명 + 1차 후보 제안) 자동 라우팅 엔진
import { existsSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { loadLivePstackCatalog } from "./catalog.mjs";
import { HOSTS } from "../host/host.mjs";

const NON_PSTACK_SLASH_RE = /^\s*\/(?:plan|compact|clear|help|model|models|exit|quit|status|settings|cost|artifact|teamwork|goal|schedule|browser|grill-me|learn|boost|hstack:[a-z0-9-]+|preflight|loop2|handoff|squad|ham-mode)\b/i;
const WORKER_KICKOFF_RE = /(?:^|\n)\s*(?:First\s+read\s+`|Read\s+\S+\/worker\.md\b|먼저\s+`?\/[^\n]*(?:ham-challenger|ham-auditor|ham-agent)\.md|\[중립\s*설계\s*브리프\]|\[v\d+\s*재설계안\])/i;
const TRIVIAL_CHAT_RE = /^\s*(?:네|예|응|ㅇㅇ|오키|오케이|ok|okay|yes|no|아니|아니요|고마워|감사|감사합니다|안녕|안녕하세요|확인|알겠어|알겠습니다|좋아|좋아요|진행해|계속해|고고|go|done|thanks|thx|hi|hello|👍|👌)[.!?\s~]*$/i;

const EXPLICIT_SLASH_SKILL_RE = /(?:^|\s)\/(?:pstack:)?([a-z][a-z0-9-]{1,60})\b/gi;
const HIGH_COST_ESCALATE_RE = /(?:전면|대규모|아키텍처|치명적|릴리스\s*전|머지\s*전|병렬\s*후보|경쟁\s*비교|적대적|독립\s*(?:감사|검토)|허점|파고들|구멍\s*찾|맹점\s*찾|스트레스\s*테스트|극한\s*감사|여러\s*갈래\s*동시에|큰\s*전환|마이그레이션)/i;
const TS_HINT_RE = /\.(?:ts|tsx)\b|타입스크립트|typescript/i;
const REPEATED_FAIL_RE = /(?:두\s*번|2회|계속\s*실패|또\s*실패|여전히\s*안\s*돼|계속\s*같은\s*에러|failed\s+again|still\s+failing)/i;
const ROUTER_MAINTAIN_RE = /(?:pstack\s*(?:업데이트|버전|동기화|최신화|점검|맞춰)|라우터\s*(?:동기화|최신화|점검|유지보수))/i;

const READONLY_INTENT_RE = /(?:(?:코드|파일)(?:는|을|를)?\s*(?:고치지|수정하지|건드리지|바꾸지)\s*말|(?:고치지|수정하지|건드리지|구현하지)\s*(?:말고|마|마라|않고)|읽기\s*전용|원인만\s*(?:찾|알려|봐|조사)|설명만|요약만|계획만|플랜만|보고서만|do\s+not\s+(?:modify|edit|change|implement)|read-?only)/i;
const NO_COMMIT_INTENT_RE = /(?:커밋(?:하|는)?\s*(?:지\s*말|말고|마|마라|금지)|푸시(?:하|는)?\s*(?:지\s*말|말고|마|마라|금지)|do\s+not\s+(?:commit|push)|without\s+(?:commit|push))/i;

export function resolveEffectivePstackRouterMode(config = {}, env = process.env) {
  if (String(env?.HSTACK_ULW_WORKER ?? "").trim() === "1") return "off";
  const envVal = String(env?.HSTACK_PSTACK_ROUTER ?? "").trim().toLowerCase();
  if (envVal === "off" || envVal === "0" || envVal === "false") return "off";
  if (envVal === "on" || envVal === "1" || envVal === "true") return "on";
  return String(config?.pstackRouter ?? "on").trim().toLowerCase() === "off" ? "off" : "on";
}

function hasWorkspaceTsFiles(cwd) {
  try {
    if (!cwd || !existsSync(cwd)) return false;
    for (const d of [cwd, join(cwd, "src")]) {
      if (!existsSync(d)) continue;
      for (const name of readdirSync(d).slice(0, 40)) {
        const ext = extname(name).toLowerCase();
        if (ext === ".ts" || ext === ".tsx" || name === "tsconfig.json") return true;
      }
    }
  } catch {}
  return false;
}

// 부정 동사구("~하지 말고", "억지로 만들지 말고", "수정하지 마", "do not ...")를 분류 전 제거해 정반대 오판을 방지
export function stripNegatedClauses(text) {
  return String(text ?? "")
    .replace(/(?:억지로\s*)?[가-힣A-Za-z0-9_-]{1,14}(?:하지|지)\s*(?:말고|마라|마세요|마|않고|않도록)/g, " ")
    .replace(/[가-힣A-Za-z0-9_-]{1,12}\s*(?:말고|금지|없이)\b/g, " ")
    .replace(/\b(?:do\s+not|don't|never|without)\s+[a-z0-9_-]+(?:\s+[a-z0-9_-]+){0,2}/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// 1단계: 사용자 프롬프트를 6개 원자 축(목표·규모·동작변화·불확실성·검증표면·마무리)으로 분해
export function decomposePromptAxes(prompt, cwd = "") {
  const rawText = String(prompt ?? "").trim();
  const readOnlyRequested = READONLY_INTENT_RE.test(rawText);
  const noCommitRequested = NO_COMMIT_INTENT_RE.test(rawText);
  const text = stripNegatedClauses(rawText);
  const lower = text.toLowerCase();

  let goal = "general";
  let behaviorChange = "none";
  let scale = rawText.length > 140 ? "large" : (rawText.length > 35 ? "standard" : "small");
  const uncertainties = [];
  const surfaces = [];
  let delivery = readOnlyRequested ? "readonly" : (noCommitRequested ? "no_commit" : "modify");

  if (ROUTER_MAINTAIN_RE.test(text)) {
    goal = "router_maintain";
  } else if (/(?:잠깐\s*멈춰|여기까지\s*저장|안전하게\s*일시정지|pause\s+safely)/i.test(text)) {
    goal = "pause";
    delivery = "answer";
  } else if (/(?:워크트리\s*청소|안\s*쓰는\s*작업\s*폴더|시뮬레이터\s*캐시|worktree\s+cleanup)/i.test(text)) {
    goal = "cleanup_disk";
    delivery = "answer";
  } else if (!readOnlyRequested && /(?:pr\s*(?:올려|열어|만들|생성)|풀\s*리퀘스트|open\s+a?\s*pr|create\s+a?\s*pr)/i.test(text)) {
    goal = "pr_open";
    delivery = "explicit_pr";
  } else if (!readOnlyRequested && /(?:pr\s*(?:챙겨|봐\s*줘|초록불|머지\s*가능|코멘트|댓글)|ci\s*(?:깨졌|실패|고쳐)|머지\s*충돌|babysit|fix-ci|merge\s*conflict)/i.test(text)) {
    goal = "git_pr";
    delivery = "explicit_pr";
  } else if (/(?:무슨\s*소리|전문\s*용어\s*빼고|쉽게\s*다시\s*말해|한마디로|\/bro\b)/i.test(text)) {
    goal = "simplify_reply";
    delivery = "answer";
  } else if (/(?:그동안\s*뭐\s*바뀌|내가\s*결정할\s*것|진행\s*상황\s*요약|어디까지\s*했더라|지난주에\s*뭐|이전\s*세션\s*이어|어제\s*뭐\s*했|ketchup|recall|session\s*pickup)/i.test(text)) {
    goal = "memory";
    delivery = "answer";
  } else if (/(?:적대적[^\n]{0,16}(?:감사|검토|리뷰)|독립\s*(?:감사|검토)|전면\s*(?:감사|검토)|허점[^\n]{0,12}(?:찾|파고들)|파고들|깨뜨려|구멍\s*찾|맹점\s*찾|스트레스\s*테스트|보안.*감사|더블\s*써모|interrogate|thermos|thermo-nuclear|adversarial)/i.test(text)) {
    goal = "review";
    delivery = "answer";
  } else if (/(?:어디\s*(?:깨져|깨질|깨지|망가)|다른\s*데\s*(?:깨|망가|터|영향)|건드리면[^\n]{0,16}(?:깨|망가|터|영향|괜찮|안전|문제)|건드려도\s*(?:안전|괜찮)|바꾸면\s*(?:어디|괜찮|안전)|영향\s*범위|파급|전제가\s*맞|blast\s*radius|what\s+could\s+this\s+break)/i.test(text)) {
    goal = "blast_radius";
    uncertainties.push("blast");
    delivery = "answer";
  } else if (/(?:단계별\s*계획서|여러\s*pr로\s*쪼개|플랜\s*문서만|계획만\s*세워|마이그레이션\s*계획|multi-phase|multi-pr\s*plan)/i.test(text)) {
    goal = "plan_only";
    delivery = "plan";
  } else if (/(?:확실해|진짜\s*맞아|맞는\s*거야|정말\s*괜찮|왜\s*이렇게|설계\s*이유|원래\s*왜|어떻게\s*(?:돌아가|동작|돼\s*있|되어\s*있)|구조\s*설명|쉽게\s*(?:설명|가르쳐)|이해시켜|개념부터|how\s+does|why\s+does|teach\s+me)/i.test(text)) {
    goal = "understanding";
    delivery = "answer";
  } else if (/(?:프로파일\s*파일|힙덤프|스핀덤프|cpuprofile|heapsnapshot|cpu\s*100|메모리\s*누수|메모리\s*새|실시간\s*프로파일)/i.test(text)) {
    goal = "forensics";
    uncertainties.push("cause");
    delivery = "answer";
  } else if (readOnlyRequested && /(?:버그|에러|오류|원인|결함|문제)/i.test(text)) {
    // "커밋하지 말고 버그 원인만 찾아줘" 같은 읽기 전용 원인 조사는 bug-fix 대신 investigation으로 분리
    goal = "understanding";
    uncertainties.push("cause");
    delivery = "readonly";
  } else if (/(?:목표치까지|계속\s*최적화|지표\s*끌어올|느려|느린|속도\s*개선|병목|버벅|벤치마크|성능\s*(?:비교|개선|최적화)|빠르게\s*(?:해|만들)|latency|benchmark|perf)/i.test(text)) {
    goal = "performance";
    behaviorChange = readOnlyRequested ? "none" : "preserve";
    uncertainties.push("numeric");
  } else if (/(?:시안\s*빠르게|프로토타입|느낌\s*먼저|몇\s*가지\s*안\s*비교|대결\s*시켜|경쟁\s*구현|prototype|arena)/i.test(text)) {
    goal = "design_explore";
    uncertainties.push("design");
    delivery = "answer";
  } else if (!readOnlyRequested && /(?:픽셀\s*똑같이|화면\s*100%\s*일치|데스크톱이랑\s*똑같이|visual\s*parity|pixel-exact)/i.test(text)) {
    goal = "visual_parity";
    behaviorChange = "add";
    surfaces.push("ui");
  } else if (!readOnlyRequested && /(?:버그|에러|오류|깨졌|안\s*돼|안\s*눌|안\s*열|작동\s*안|실패(?:해|함|했|하네|하고|돼|됨)|고쳐|왜\s*이래|먹통|튕겨|fix\s+(?:the\s+)?bug|broken|crash)/i.test(text)) {
    goal = "bug_fix";
    behaviorChange = "fix";
    uncertainties.push("cause");
  } else if (!readOnlyRequested && /(?:(?:아까\s*바꾼|방금\s*(?:바꾼|고친|짠))[^\n]{0,20}(?:정리|다듬|깔끔|치워)|커밋\s*전[^\n]{0,20}(?:정리|다듬)|군더더기|ai\s*티\s*코드|deslop)/i.test(text)) {
    goal = "deslop";
    behaviorChange = "preserve";
  } else if (!readOnlyRequested && /(?:리팩터|동작은\s*그대로|구조\s*정리|중복\s*제거|깔끔하게\s*(?:정리|다듬|손봐)|코드\s*(?:정리|단순화)|refactor)/i.test(text)) {
    goal = "refactoring";
    behaviorChange = "preserve";
  } else if (/(?:새\s*스킬|스킬\s*문서|pstack\s*어떻게|모델\s*설정|내\s*작업\s*스타일|규칙\s*문서\s*다이어트|반복\s*실수|프롬프트\s*다듬|전문\s*용어로)/i.test(text)) {
    goal = "meta";
    if (readOnlyRequested) delivery = "readonly";
  } else if (!readOnlyRequested && /(?:만들|구현|추가(?:해|하|할|하고|해줘)|넣어|연동|개발|설계(?:해|하|부터)|구조부터|잡아\s*줘|도입|implement|add\s+a?\s*feature|build|architect)/i.test(text)) {
    goal = "feature";
    behaviorChange = "add";
    if (/(?:설계|구조|아키텍처|모듈|경계|여러\s*파일|잡아\s*줘)/i.test(text)) uncertainties.push("design");
  }

  if (REPEATED_FAIL_RE.test(text)) uncertainties.push("repeated_fail");
  if (/(?:화면|ui|버튼|레이아웃|스크린샷|픽셀|모바일|브라우저)/i.test(text) && !surfaces.includes("ui")) surfaces.push("ui");
  if (TS_HINT_RE.test(text) || ((goal === "feature" || goal === "bug_fix" || goal === "refactoring" || goal === "visual_parity") && hasWorkspaceTsFiles(cwd))) surfaces.push("ts");
  if (!readOnlyRequested && /(?:(?:readme|문서|가이드|rfc|커밋\s*메시지|pr\s*본문)[^\n]{0,12}(?:작성|써\s*줘|다듬|고쳐|업데이트))/i.test(text)) surfaces.push("doc");
  if (/(?:tla\+|lean\s*4|불변식\s*증명|모델\s*체킹)/i.test(text)) surfaces.push("formal");
  if (/(?:대규모|전면|여러\s*파일|전체|아키텍처|마이그레이션)/i.test(text)) scale = "large";

  if (readOnlyRequested) delivery = "readonly";
  else if (noCommitRequested && delivery === "modify") delivery = "no_commit";

  return { goal, scale, behaviorChange, uncertainties, surfaces, delivery, readOnlyRequested, noCommitRequested, lower };
}

function extractExplicitIds(prompt, liveEntries) {
  const found = new Set();
  const text = String(prompt ?? "");
  for (const m of text.matchAll(EXPLICIT_SLASH_SKILL_RE)) {
    const id = m[1].toLowerCase();
    if (liveEntries[id]) found.add(id);
    else if (liveEntries[`playbooks/${id}`]) found.add(`playbooks/${id}`);
  }
  const lower = stripNegatedClauses(text).toLowerCase();
  for (const id of Object.keys(liveEntries)) {
    const bare = id.replace(/^playbooks\//, "");
    const esc = bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?:\\bpstack:${esc}\\b|\`${esc}\`)`, "i").test(lower)) {
      found.add(id);
      continue;
    }
    if (bare.includes("-") && bare.length >= 6 && new RegExp(`(?:^|[\\s/"'.,])${esc}(?:$|[\\s"'.,!?])`, "i").test(lower)) {
      found.add(id);
    }
  }
  return found;
}

function scoreEntry(item, promptLower, axes, explicitIds) {
  const isExplicit = explicitIds.has(item.id);
  let signalHits = 0;
  for (const sig of item.koSignals ?? []) {
    if (sig && promptLower.includes(sig.toLowerCase())) signalHits += 4;
  }
  for (const sig of item.enSignals ?? []) {
    if (sig && sig.length >= 3 && promptLower.includes(sig.toLowerCase())) signalHits += 3;
  }

  if (item.tier === "explicit") {
    if (item.dynamic) return isExplicit ? 100 : 0;
    if (item.id === "babysit") return 0;
    if (!isExplicit && signalHits < 4) return 0;
  }

  // 읽기 전용 요청에서는 수정·커밋 계열 각본/도구 진입 금지
  if (axes.readOnlyRequested && ["playbooks/bug-fix", "playbooks/feature", "playbooks/refactoring", "playbooks/visual-parity", "playbooks/opening-a-pr", "deslop", "technical-writing"].includes(item.id)) {
    return 0;
  }

  let score = signalHits + (isExplicit ? 40 : 0);

  if (item.id === "playbooks/bug-fix" && axes.goal === "bug_fix") score += 14;
  if (item.id === "playbooks/feature" && axes.goal === "feature") score += 14;
  if (item.id === "playbooks/visual-parity" && axes.goal === "visual_parity") score += 18;
  if (item.id === "playbooks/refactoring" && axes.goal === "refactoring") score += 14;
  if (item.id === "playbooks/perf-issue" && axes.goal === "performance") score += 14;
  if (item.id === "playbooks/hillclimb" && axes.goal === "performance" && /(?:목표치|계속\s*최적화|반복|hillclimb)/i.test(promptLower)) score += 18;
  if (item.id === "playbooks/prototype" && axes.goal === "design_explore" && !/arena|대결|경쟁\s*구현/i.test(promptLower)) score += 16;
  if (item.id === "playbooks/multi-phase-plan" && axes.goal === "plan_only") score += 18;
  if (item.id === "playbooks/investigation" && axes.goal === "understanding" && (axes.readOnlyRequested || /(?:비교|대안|조사|확실해|진짜\s*맞아|맞는\s*거야|정말\s*괜찮|원인만)/i.test(promptLower))) score += 14;
  if (item.id === "playbooks/babysit" && axes.goal === "git_pr" && !/(?:머지\s*충돌|충돌\s*해결|코멘트만|댓글\s*정리)/i.test(promptLower)) score += 14;
  if (item.id === "playbooks/runtime-forensics" && axes.goal === "forensics" && !/(?:프로파일\s*파일|힙덤프|스핀덤프|cpuprofile|heapsnapshot)/i.test(promptLower)) score += 16;
  if (item.id === "playbooks/trace-forensics" && axes.goal === "forensics" && /(?:프로파일\s*파일|힙덤프|스핀덤프|cpuprofile|heapsnapshot)/i.test(promptLower)) score += 18;

  if (item.id === "deslop" && axes.goal === "deslop") score += 16;
  if (item.id === "blast-radius" && axes.goal === "blast_radius") score += 16;
  if (item.id === "how" && axes.goal === "understanding" && !axes.readOnlyRequested && !/(?:확실해|진짜\s*맞아|맞는\s*거야|정말\s*괜찮|왜\s*이렇게|설계\s*이유|원래\s*왜|쉽게\s*(?:설명|가르쳐)|이해시켜)/i.test(promptLower)) score += 12;
  if (item.id === "why" && axes.goal === "understanding" && /(?:왜\s*이렇게|설계\s*이유|원래\s*왜|배경)/i.test(promptLower)) score += 14;
  if (item.id === "teach" && axes.goal === "understanding" && /(?:쉽게\s*(?:설명|가르쳐)|이해시켜|개념부터)/i.test(promptLower)) score += 16;
  if (item.id === "bro" && axes.goal === "simplify_reply") score += 18;
  if (item.id === "architect" && (axes.goal === "feature" || axes.goal === "refactoring") && (axes.scale === "large" || axes.uncertainties.includes("design"))) score += 12;
  if (item.id === "arena" && axes.goal === "design_explore" && /(?:대결|경쟁|여러\s*안|arena)/i.test(promptLower)) score += 16;
  if (item.id === "benchmark-checklist" && axes.goal === "performance") score += 13;
  if (item.id === "typescript-best-practices" && axes.surfaces.includes("ts") && axes.behaviorChange !== "none") score += 9;
  if (item.id === "technical-writing" && axes.surfaces.includes("doc")) score += 11;
  if (item.id === "interrogate" && axes.goal === "review" && !/더블\s*써모|thermos|유지보수성/i.test(promptLower)) score += 16;

  if (item.id === "principle-attack-the-premise" && axes.uncertainties.includes("repeated_fail")) score += 18;
  if (item.id === "principle-fix-root-causes" && axes.goal === "bug_fix") score += 12;
  if (item.id === "principle-prove-it-works" && axes.behaviorChange !== "none") score += 8;
  if (item.id === "principle-foundational-thinking" && axes.goal === "feature" && axes.scale !== "small") score += 10;
  if (item.id === "principle-model-the-domain" && axes.goal === "feature" && /(?:상태|분기|플래그|흐름|설계)/i.test(promptLower)) score += 10;
  if (item.id === "principle-explain-the-number" && axes.goal === "performance") score += 12;
  if (item.id === "principle-minimize-reader-load" && axes.goal === "refactoring") score += 11;
  if (item.id === "principle-subtract-before-you-add" && axes.goal === "refactoring") score += 10;
  if (item.id === "principle-experience-first" && axes.surfaces.includes("ui")) score += 9;
  if (item.id === "principle-type-system-discipline" && axes.surfaces.includes("ts") && axes.behaviorChange !== "none") score += 9;
  if (item.id === "principle-guard-the-context-window" && axes.scale === "large") score += 7;

  if (item.tier === "conditional" && ["arena", "interrogate", "figure-it-out", "swarm", "thermo-nuclear-review", "show-me-your-work"].includes(item.id)) {
    if (!isExplicit && !HIGH_COST_ESCALATE_RE.test(promptLower) && signalHits < 4) {
      score = Math.min(score, 3);
    }
  }

  return score;
}

function buildDeliveryConstraint(axes) {
  if (axes.readOnlyRequested || axes.delivery === "readonly" || axes.delivery === "answer" || axes.delivery === "plan") {
    return "읽기·분석·계획 전용(코드 수정·커밋·푸시 금지)";
  }
  if (axes.noCommitRequested || axes.delivery === "no_commit") {
    return "커밋·푸시 금지(로컬 수정·검증까지만)";
  }
  if (axes.delivery === "explicit_pr") {
    return "명시 PR 요청(강제푸시 금지)";
  }
  return "실제 수정 완료 시 현재 호스트·사용자의 커밋 정책 준수(요청 없는 무단 푸시 금지)";
}

function buildHostConstraint(host) {
  if (host === HOSTS.CLAUDE) {
    return {
      readTool: "Read",
      notes: ["응답에 내부 도구명·원칙명 비노출", "Claude 기본 Agent·승인 정책 준수"],
    };
  }
  if (host === HOSTS.PI) {
    return {
      readTool: "read",
      notes: ["응답에 내부 도구명·원칙명 비노출", "Pi ham_agent 정책 준수"],
    };
  }
  return {
    readTool: "read_file",
    notes: ["화면 update_steps 한국어·응답 내부명 비노출", "내장 self/research 전용(4배 커스텀 금지)"],
  };
}

export function routePstackPrompt({
  prompt = "",
  cwd = "",
  host = HOSTS.ANTIGRAVITY,
  invocationNum = 0,
  isWorker = false,
  isSealedCleanAudit = false,
  config = {},
  env = process.env,
  dataDir = undefined,
  pstackRoot = undefined,
} = {}) {
  const empty = { matched: false, installed: false, hint: "", axes: null, playbook: null, skills: [], principles: [], primaryAdvantage: "", primaryGate: "", versionNotice: "" };
  if (resolveEffectivePstackRouterMode(config, env) === "off") return empty;
  if (isWorker || isSealedCleanAudit) return empty;
  if (typeof invocationNum === "number" && invocationNum >= 1) return empty;

  const text = String(prompt ?? "").trim();
  if (!text || text.length < 3) return empty;
  if (NON_PSTACK_SLASH_RE.test(text) || WORKER_KICKOFF_RE.test(text) || TRIVIAL_CHAT_RE.test(text)) return empty;

  const catalog = loadLivePstackCatalog({ env, host, dataDir, pstackRoot });
  if (!catalog.installed) return empty;

  const axes = decomposePromptAxes(text, cwd);

  if (axes.goal === "router_maintain") {
    const drift = `pstack v${catalog.pstackVersion}(${catalog.totalCount}개, 추가 ${catalog.addedIds.length}건, 제거 ${catalog.removedIds.length}건)`;
    const hint = `[pstack 후보 제안] 목표=버전 동기화·유지보수 | 대상=${drift} | 절차=skills/pstack-router/SKILL.md 열람 후 CLI \`--cli pstack status\` 및 \`--cli pstack sync\`로 점검·갱신.`;
    return { matched: true, installed: true, hint, axes, playbook: null, skills: ["pstack-router"], principles: [], primaryAdvantage: "최신 pstack 변경분 무손실 동기화", primaryGate: "CLI status/sync + 테스트 검증", versionNotice: drift };
  }

  const explicitIds = extractExplicitIds(text, catalog.entries);
  const scored = [];
  for (const item of Object.values(catalog.entries)) {
    if (item.id === "poteto-mode") continue;
    const score = scoreEntry(item, axes.lower, axes, explicitIds);
    if (score >= 7) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));

  const playbooks = scored.filter((x) => x.item.kind === "playbook").slice(0, 1).map((x) => x.item);
  const skills = scored.filter((x) => x.item.kind === "skill").slice(0, 2).map((x) => x.item);
  const principles = scored.filter((x) => x.item.kind === "principle").slice(0, 3).map((x) => x.item);

  if (!playbooks.length && explicitIds.has("babysit") && catalog.entries["playbooks/babysit"]) {
    playbooks.push(catalog.entries["playbooks/babysit"]);
  }

  if (!playbooks.length && !skills.length && !explicitIds.size) {
    return { ...empty, installed: true, axes };
  }

  const primary = playbooks[0] ?? skills[0] ?? null;
  const parts = [];
  if (playbooks.length) parts.push(`각본=${playbooks[0].id}(${playbooks[0].relPath})`);
  if (skills.length) parts.push(`도구=${skills.map((s) => `${s.id}(${s.relPath})`).join(", ")}`);
  if (principles.length) parts.push(`원칙=${principles.map((p) => p.id).join(", ")}`);

  const hostInfo = buildHostConstraint(host);
  const deliveryNote = buildDeliveryConstraint(axes);
  const guards = [
    ...hostInfo.notes,
    deliveryNote,
  ];
  const versionNotice = catalog.versionDrifted
    ? ` [pstack 변경 감지: +${catalog.addedIds.length}/-${catalog.removedIds.length}건 자동 적응]`
    : "";

  const lines = [
    `[pstack 후보 제안] 6축(${axes.goal}/${axes.scale}) -> ${parts.join(" | ")} (루트: ${catalog.pstackRoot})${versionNotice}`,
  ];
  if (primary?.advantage || primary?.keyGate) {
    lines.push(`[참고 이점·핵심 관문] 이점: ${primary.advantage} | 관문: ${primary.keyGate}`);
  }
  lines.push(`[적용 기준] 1차 후보 제안이며 전체 문맥(부정·제약·뉘앙스)과 맞을 때만 ${hostInfo.readTool}로 원문을 열어 적용하고, 어긋나면 즉시 기각 후 모델이 직접 판단. ${guards.join("; ")}.`);

  return {
    matched: true,
    installed: true,
    hint: lines.join("\n"),
    axes,
    playbook: playbooks[0] ?? null,
    skills: skills.map((s) => s.id),
    principles: principles.map((p) => p.id),
    primaryAdvantage: primary?.advantage ?? "",
    primaryGate: primary?.keyGate ?? "",
    versionNotice,
    pstackRoot: catalog.pstackRoot,
    pstackVersion: catalog.pstackVersion,
  };
}
