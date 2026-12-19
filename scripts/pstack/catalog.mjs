// pstack 91개(스킬 69 + 플레이북 22) 헌법급 설계 의도·이점·관문 사전, 포터블 탐지, 버전·지문 실시간 자동 적응 로더
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultDataDir, ensureDir, hasUnsafePathSymlink, isSymlink, openNoFollowRead, readJsonSafe,
  resolveClaudeConfigDir, resolvePiAgentDir, sha256, writeJsonAtomic,
} from "../core/io.mjs";

const HSTACK_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const BUNDLED_PSTACK_ROOT = join(HSTACK_ROOT, "pstack");

const e = (kind, tier, category, ko, en, pairs = [], avoid = "", agyNote = "", constitution = null) => Object.freeze({
  kind, tier, category,
  koSignals: Object.freeze(ko),
  enSignals: Object.freeze(en),
  pairsWith: Object.freeze(pairs),
  avoidWhen: avoid,
  antigravityNotes: agyNote,
  // 헌법적 설계 이유·일반 코딩 대비 이점·생략 불가 관문
  whyDesigned: constitution?.why ?? "",
  advantage: constitution?.adv ?? "",
  keyGate: constitution?.gate ?? "",
});

const c = (why, adv, gate) => ({ why, adv, gate });

// 현재 pstack 기준 91개 전체(스킬 69 + 플레이북 22) 정밀 큐레이션 사전
export const CURATED_PSTACK_CATALOG = Object.freeze({
  // === 실행 스킬 45개 (poteto-mode 포함) ===
  "poteto-mode": e("skill", "conditional", "meta", ["포테토 모드", "체계적으로 진행"], ["poteto-mode", "poteto"], ["architect", "deslop"], "단순 질문·1파일 1줄 수정", "agy-tools.md 매핑, update_steps 한국어, PR 대신 커밋·푸시 치환", c(
    "작업 크기별 진입 게이트와 비협상 규칙·원칙·각본을 한 지휘탑으로 통합",
    "즉흥적 코딩 편향을 없애고 설계→격리구현→실물증명 규율을 모든 비사소 작업에 일관 적용",
    "비사소 작업 진입 전 목표 복창 + 알맞은 각본 열람 + 실물 검증",
  )),
  "poteto-help": e("skill", "conditional", "meta", ["pstack 어떻게 써", "어떤 스킬 써야", "pstack 사용법", "pstack 설정 안내"], ["poteto-help", "pstack help", "which skill"], ["setup-pstack"], "실제 코드 구현·버그 수정 요청", "", c(
    "도움말 질문과 실제 실행을 분리해 오실행·토큰 낭비를 방지",
    "유사 도구 경계를 짚어 최적 진입점을 바로 안내",
    "질문 응답 중 실제 코드 작업 착수 금지",
  )),
  "setup-pstack": e("skill", "explicit", "meta", ["pstack 모델 설정", "서브에이전트 모델 바꿔", "pstack 훅 꺼", "pstack 훅 켜"], ["setup-pstack", "configure pstack models"], ["poteto-help"], "자동 발동 금지(명시 설정 요청 전용)", "pstack-models.md 보호 경계 주의, effort 미지원", c(
    "역할별 모델 배정과 훅 스위치를 런타임별 안전 규격으로 관리",
    "잘못된 모델 슬러그로 인한 실행 실패를 사전 차단",
    "런타임 허용 티어 검증 후 설정 반영",
  )),
  "how": e("skill", "auto", "understanding", ["어떻게 돌아가", "어떻게 동작", "구조 설명", "어디에 둬야", "어느 레이어", "흐름 파악", "코드 워크스루"], ["how does", "code walkthrough", "which package owns", "where should this live"], ["why", "blast-radius", "teach"], "설계 이유·역사 질문(why), 파급 검증(blast-radius)", "읽기 전용 research 서브에이전트 사용", c(
    "읽기 전용 탐색을 분리해 메인 문맥을 오염시키지 않고 런타임 흐름과 소유 경계를 파악",
    "수정 전 잘못된 레이어에 코드를 얹는 구조 훼손을 예방",
    "읽기 전용 탐색으로 실제 경로·소유권 근거 제시",
  )),
  "why": e("skill", "auto", "understanding", ["왜 이렇게 만들", "왜 이걸 골랐", "설계 이유", "배경 알려", "히스토리", "원래 왜"], ["why does", "why we picked", "design rationale", "postmortem"], ["how", "teach"], "현재 동작·위치 질문(how)", "", c(
    "코드만 보고 추측하는 습관을 막고 커밋·PR·토론 기록에서 원래 의도와 트레이드오프를 복원",
    "겉보기에 이상한 코드의 숨은 제약(체스터턴의 울타리)을 함부로 깨뜨리는 회귀를 차단",
    "기록 출처 인용 + 추론 표시 + 기록에 없는 공백 명시",
  )),
  "teach": e("skill", "auto", "understanding", ["쉽게 설명", "쉽게 가르쳐", "이해시켜", "개념부터 설명", "알기 쉽게 풀이"], ["teach me", "help me understand", "explain this subsystem"], ["how", "why"], "직전 답변 1개만 쉽게 풀기(bro), 단순 위치 조회", "how+why 병렬 research 호출, 일상 한국어 전달", c(
    "동작(how)과 배경(why)을 병렬 수집해 핵심부터 단계별 누적 그림으로 설명",
    "단편적 코드 나열 대신 의사결정이 가능한 진짜 멘탈 모델 형성",
    "how+why 병렬 근거 수집 + 누적 단계 설명",
  )),
  "bro": e("skill", "auto", "understanding", ["무슨 소리야", "너무 어려워", "전문 용어 빼고", "한마디로 말해", "쉽게 다시 말해"], ["bro", "say it plainly", "plain language", "no jargon"], [], "코드·기술 상세 명시 요청 직후", "", c(
    "복잡한 직전 답변을 전문 용어 없이 즉시 일상 말로 번역",
    "소통 단절을 0비용으로 복구",
    "직전 메시지의 핵심 사실 유지 + 전문 용어 완전 제거",
  )),
  "in-your-own-words": e("skill", "conditional", "understanding", ["내 의도 이해했", "네 말로 정리", "요구사항 복창"], ["in-your-own-words", "restate my goal"], ["interrogate"], "자명한 단발 실행 지시", "", c(
    "착수 전 목표와 문제 정의를 자신의 말로 복창해 인식 어긋남을 조기 노출",
    "잘못된 방향으로 길게 구현했다가 전부 폐기하는 대형 낭비를 차단",
    "사용자 목표와 성공 조건을 명확히 재진술",
  )),
  "reframe": e("skill", "explicit", "ideation", ["전문 용어로 뭐", "다른 분야에선", "개념 재정의", "어휘로 다시 써"], ["reframe", "expert words"], ["sharpen", "architect"], "즉시 구현 지시(프레임 재정의만 반환)", "", c(
    "막연한 문제 설명을 검증된 전문가 개념과 인접 분야 해법 어휘로 승격",
    "정확한 개념 어휘를 얻어 후속 설계·구현 품질을 비약적으로 향상",
    "실제 확인된 문헌·사례 기반 어휘 매핑 + 재작성 설명",
  )),
  "sharpen": e("skill", "explicit", "ideation", ["프롬프트 다듬어", "지시문 날카롭게", "요청문 보강", "더 깊게 만들어"], ["sharpen", "rewrite the prompt"], ["reframe"], "즉시 작업 실행 요청(프롬프트만 반환)", "", c(
    "범위를 키우지 않고 날것 원재료·외부 검증 기준·실험 분리로 요청을 날카롭게 심화",
    "모호한 지시를 최고 수준 결과물이 나오는 실행 명세로 전환",
    "실험으로 풀 선택 vs 사람이 정할 취향 분리 후 프롬프트 재작성",
  )),
  "architect": e("skill", "conditional", "design", ["설계부터", "구조 먼저", "모듈 나누", "경계 설계", "아키텍처 잡", "시그니처 설계"], ["architect", "design this", "module structure", "across a function boundary"], ["principle-foundational-thinking", "principle-model-the-domain", "arena"], "1파일 소규모 수정, 단순 질문, focused-fix 버그", "", c(
    "코딩 전에 영향 시스템을 추적하고 두 가지 상이한 타입·시그니처·모듈 경계안을 대조 선정",
    "첫 구현에 잘못된 형태가 고착되는 사고와 구현 중 설계 드리프트를 원천 차단",
    "2개 상이한 설계안 스케치 → 단일 상태 소유·단일 경로 기준 선정 → 구현 중 드리프트 추적",
  )),
  "arena": e("skill", "conditional", "design", ["여러 안 비교", "대결 시켜", "경쟁 구현", "최선안 골라", "접목해"], ["arena", "bakeoff", "competing candidates"], ["architect", "principle-exhaust-the-design-space"], "단순·이미 확정된 작업(고비용)", "Antigravity 동일 계열 한계 보고 및 Phase C 교차심사 생략", c(
    "동일 과제를 N개 독립 후보가 경쟁 구현하고 베이스 선정 후 탈락안의 최강 요소만 수동 접목",
    "단일 시도의 국소 최적(편향)을 깨고 여러 해법의 장점만 결합한 최고 품질 산출물 도출",
    "독립 후보 팬아웃 → 평가표 기준 베이스 선정 → 장점 접목(Graft) → 실물 검증",
  )),
  "blast-radius": e("skill", "auto", "verification", ["어디 깨져", "어디 영향", "영향 범위", "파급 범위", "찝찝한데 확인", "건드려도 안전", "전제가 맞아"], ["blast radius", "what could this break", "safe to change"], ["how", "why", "principle-prove-it-works"], "단순 호출처 목록, 동작 설명(how)", "", c(
    "grep이 놓치는 3홉 하류·직렬화·런타임·계약 파급을 추적하고 안전 전제 1개를 실제 코드 실행으로 증명",
    "작은 수정이 엉뚱한 곳을 깨뜨리는 숨은 회귀와 '아마 괜찮을 것'이라는 거짓 확신을 제거",
    "diff 바깥 파급 추적 + 핵심 안전 전제 1개 실행 증명(불가 시 unproven 명시)",
  )),
  "figure-it-out": e("skill", "conditional", "design", ["대규모 마이그레이션", "큰 전환 알아서", "맞춤 계획 세워 끝까지", "자리 비울 테니 끝까지"], ["figure-it-out", "figure it out", "auditable playbook"], ["show-me-your-work", "architect", "principle-sequence-verifiable-units"], "좁은 각본으로 끝나는 일반 작업(최고비용)", "장기 실행 전 1회 체크포인트 제시", c(
    "기존 좁은 각본에 안 맞는 대형·모호 과제를 위해 반증 가능한 완료 조건과 맞춤형 감사 각본을 선행 설계",
    "거대 작업에서 방향 상실·검증 누락·사후 불신을 막고 감사 가능한 단위로 완결",
    "반증 가능 완료 조건 프레이밍 → 위험 우선 단위 분해 → 가설-검증 루프 → 결정 일지 감사",
  )),
  "tdd": e("skill", "conditional", "verification", ["회귀 테스트 먼저", "실패 테스트 먼저", "tdd로 고쳐", "테스트 우선"], ["tdd", "failing test", "regression test first"], ["principle-fix-root-causes", "principle-test-behavior-not-implementation"], "테스트 경로 불명확·고비용 통합·미요청 신규 탐색", "", c(
    "수정 전 최소 재현 실패 테스트(Red)의 실제 불일치 내용을 먼저 증명한 뒤 최소 수정(Green)",
    "버그를 못 잡는 가짜 테스트와 동일 결함 재발을 구조적으로 봉쇄",
    "예측 불일치 인용 Red 확인 → 최소 수정 → Green 재확인(회귀 테스트 커밋 선행)",
  )),
  "benchmark-checklist": e("skill", "auto", "performance", ["속도 얼마나", "벤치마크", "성능 비교", "얼마나 빨라", "수치 검증", "지연시간 측정"], ["benchmark", "speedup", "throughput", "latency measurement"], ["principle-explain-the-number"], "성능 수치가 없는 일반 기능·버그", "", c(
    "병목 제한자·프로덕션 튜닝·물리 한계·에러·5회 교차 반복·종단간 비중·실제 작업 수행의 7대 질문으로 수치를 검문",
    "캐시 착시·에러 빠른 실패·노이즈·디버그 빌드 비교 같은 가짜 성능 향상을 100% 걸러냄",
    "7대 질문 통과 + 최소 5회 A/B 교차 반복 + 제한자·편차 동시 보고",
  )),
  "interrogate": e("skill", "conditional", "review", ["구멍 찾아", "맹점 찾아", "적대적 리뷰", "스트레스 테스트", "반박해 봐", "털어 봐"], ["interrogate", "adversarial review", "stress test", "find blind spots", "tear this apart"], ["in-your-own-words", "blast-radius"], "단순 질문·1줄 수정·스타일 정리·코드 수정 요청(보고 전용)", "Antigravity 동일 계열 한계 보고, self+Workspace:share 사용", c(
    "독립 작업 공간의 적대적 리뷰어들이 변경을 공격하고 실제 실행으로 깨뜨린 의도 위반 결함만 생존시킴",
    "스타일 시비·추측성 오탐을 0에 가깝게 제거하고 진짜 치명적 맹점만 실행 증거로 입증",
    "독립 작업방 적대 공격 → 실행 재현 결함만 생존 → 부모 재실행 검증 보고(직접 수정 금지)",
  )),
  "thermo-nuclear-review": e("skill", "conditional", "review", ["보안 결함 집중 감사", "릴리스 전 치명적 결함", "피처 누출 감사"], ["thermo-nuclear-review", "thermo nuclear review", "deep security audit"], ["blast-radius"], "문서·소규모 수정, ham-auditor 이미 수행 시 중복 금지", "기본 research 격리, PR 토론 조회 필요 시 읽기전용 지시된 self", c(
    "브랜치 변경분 한정으로 보안·정확성·기능 파손·DevEx 퇴행·피처 플래그 누출을 편견 없이 추적",
    "출시 직전 치명적 보안 구멍과 의도치 않은 기능 노출을 선입견 없이 적발",
    "변경분 한정 교차 모듈 끝까지 추적 + 자기 감사 완료 후 기존 PR 코멘트 대조",
  )),
  "thermo-nuclear-code-quality-review": e("skill", "explicit", "review", ["유지보수성 빡세게", "코드 품질 극한 감사", "스파게티 구조 감사"], ["thermo-nuclear-code-quality-review", "harsh maintainability review"], ["architect"], "소규모 핫픽스·빠른 시제품", "기본 research 격리", c(
    "동작은 유지하면서 복잡도 자체를 없애는 구조 단순화(code judo) 관점으로 거대 파일·스파게티 분기·얇은 래퍼를 감사",
    "단기 패치가 장기 유지보수 불능으로 썩어 가는 구조적 퇴행을 조기 차단",
    "1000줄 폭증·스파게티 분기·레이어 누수·불필요 래퍼 집중 감사",
  )),
  "thermos": e("skill", "explicit", "review", ["더블 써모", "보안이랑 품질 둘 다 극한 감사"], ["thermos", "double thermo"], ["thermo-nuclear-review", "thermo-nuclear-code-quality-review"], "소규모 변경, ham-auditor 중복 금지(초고비용)", "내장 research 2개 병렬 호출", c(
    "보안·정확성 감사와 유지보수성·구조 감사를 독립 병렬 실행해 교차 일치 결함의 가중치를 높여 합성",
    "단일 시각 리뷰의 사각지대를 보안+구조 양면에서 동시에 제거",
    "독립 2인 병렬 감사 → 중복 제거·교차 결함 강조 합성",
  )),
  "deslop": e("skill", "auto", "cleanup", ["군더더기 정리", "ai 티 코드 정리", "커밋 전 코드 다듬"], ["deslop", "code slop", "clean up code style"], ["principle-laziness-protocol", "principle-subtract-before-you-add"], "대규모 구조 리팩터링, 산문 정리(unslop)", "", c(
    "현재 변경분에서만 AI가 습관적으로 덧붙인 과잉 방어 검사·불필요 주석·any 캐스팅·깊은 중첩을 최소 수정으로 제거",
    "커밋 직전 코드 밀도와 주변 일관성을 즉시 끌어올리고 깨진 정리는 자동 원복",
    "브랜치 diff 범위 한정 + 정리 후 테스트·타입체크 재실행(실패 시 즉시 원복)",
  )),
  "no-comments": e("skill", "explicit", "cleanup", ["쓸모없는 주석 털어", "주석 정리", "주석으로 땜질"], ["no-comments", "comment-sicko"], ["why", "principle-encode-lessons-in-structure"], "공개 API 문서 작성, 일반 소수정", "내장 self + comment-sicko.md 경로 전달", c(
    "작성자와 분리된 제3의 시각으로 주석 뒤에 숨은 꼼수를 고치고 제약 주석은 타입·린트·테스트로 승격",
    "썩어 가는 거짓 주석을 없애고 지침을 코드 구조로 강제",
    "외부 규칙 주석(HOLD) 보존 확인 + 불필요 주석 제거 + 제약의 구조 인코딩",
  )),
  "unslop": e("skill", "conditional", "cleanup", ["ai 티 빼고 다듬", "사람 쓴 것처럼 문서 다듬", "영문 문체 정리"], ["unslop", "cut ai tells"], ["technical-writing"], "짧은 일상 한국어 채팅(hstack 산문 규칙이 이미 상시 적용)", "", c(
    "AI 특유의 상투어·줄표·과장·부정 대조·챗봇 인사말을 규칙 기반으로 걷어냄",
    "문서·커밋·PR·설명이 인간 전문가 문체로 선명하게 정리됨",
    "사실·톤 보존 + AI 문체 지문 제거",
  )),
  "technical-writing": e("skill", "conditional", "cleanup", ["리드미 써", "readme 작성", "기술 문서 작성", "rfc 작성", "커밋 메시지 다듬", "pr 본문 작성"], ["technical-writing", "readme", "rfc", "pr description"], ["unslop"], "제품 UI 문자열(i18n), 비전공자 일상 채팅 응답", "", c(
    "Diátaxis 4모드 분리 + 능동·명령형 + 한 문장 한 생각 원칙으로 기술 문서를 구조화",
    "독자가 1분 안에 핵심과 실행 절차를 오해 없이 파악하는 문서 산출",
    "한 문서 한 모드 + 실제 경로·수치 검증 + unslop 병행",
  )),
  "typescript-best-practices": e("skill", "auto", "implementation", ["타입스크립트", "ts 파일", "tsx 파일", "타입 정리", "타입 안전"], ["typescript", ".ts", ".tsx", "type safety"], ["principle-type-system-discipline", "principle-boundary-discipline"], "TS/TSX를 건드리지 않는 Python/Rust/문서 작업", "", c(
    "TS/TSX 편집 시 판별 유니온·unknown·경계 파싱·satisfies·완전성 검사 16개 규율을 즉시 적용",
    "런타임 크래시와 any 누수를 컴파일 단계에서 원천 차단하면서 과잉 타입 체조도 방지",
    "any/as 금지 + 경계 파싱 + 가장 단순한 완전 타입 유지",
  )),
  "babysit": e("skill", "explicit", "git-pr", [], ["babysit skill"], ["fix-ci", "get-pr-comments"], "항상 playbooks/babysit.md 각본이 우선 대체함 — 자동 발동 금지", "playbooks/babysit.md로 자동 치환", c(
    "poteto-mode 외부의 단일 PR 감시 진입점(내부에서는 안전성이 훨씬 높은 playbooks/babysit이 대체)",
    "토폴로지 보호가 강화된 playbooks/babysit으로 자동 전환해 스택 파괴 방지",
    "playbooks/babysit 우선 적용",
  )),
  "fix-ci": e("skill", "auto", "git-pr", ["ci 깨졌", "pr 체크 실패", "빌드 체크 고쳐", "액션 실패"], ["fix-ci", "failing pr checks", "ci failing"], ["fix-merge-conflicts", "get-pr-comments"], "PR 없는 로컬 버그(bug-fix), 머지 충돌", "", c(
    "실패한 CI 로그에서 첫 번째 실행 가능한 근본 오류만 뽑아 최소 수정→재확인 루프로 수렴",
    "로그 추측이나 테스트 기대값 훼손 없이 빠르게 초록불 복구",
    "실제 CI 로그 근본 오류 확인 + 최소 수정 + 테스트 약화 금지",
  )),
  "fix-merge-conflicts": e("skill", "auto", "git-pr", ["머지 충돌", "충돌 해결", "컨플릭트 풀어"], ["fix-merge-conflicts", "merge conflict", "resolve conflicts"], ["fix-ci"], "playbooks/babysit 실행 중에는 직접 해결 금지", "", c(
    "비대화식으로 충돌 마커 0건·락파일 재생성·빌드·테스트 통과까지 안전하게 스테이징",
    "충돌 해소 중 한쪽 의도 유실이나 락파일 손상을 차단",
    "양쪽 의도 보존 + 락파일 재생성 + 빌드·테스트 통과(무단 푸시 금지)",
  )),
  "get-pr-comments": e("skill", "auto", "git-pr", ["pr 리뷰 코멘트", "리뷰어가 뭐라고", "pr 댓글 정리"], ["get-pr-comments", "review comments", "pr comments"], [], "수정·푸시까지 요구(playbooks/babysit)", "", c(
    "활성 PR의 리뷰·토론 댓글을 읽기 전용으로 수집해 심각도·실행 가능성별 우선순위표 작성",
    "중요 리뷰 지적 누락과 맥락 없는 기계적 반영을 방지",
    "읽기 전용 수집 + 실행 목록·미결 질문 분리",
  )),
  "make-pr-easy-to-review": e("skill", "conditional", "git-pr", ["pr 리뷰하기 쉽게", "커밋 히스토리 정리", "리뷰 가이드 붙여"], ["make-pr-easy-to-review", "tidy this pr", "annotate the diff"], ["technical-writing", "unslop"], "동작 변경이 섞인 수정, 승인 없는 강제 푸시", "", c(
    "동작 무변경(트리 해시 일치)을 보장하면서 스키마→로직→배선→UI→테스트 순으로 커밋과 PR 가이드를 정비",
    "리뷰 시간과 오해를 극적으로 줄이고 거대 PR의 안전한 분할을 유도",
    "원본 트리 동치 증명 + 히스토리 재작성·강제푸시 전 사용자 승인",
  )),
  "recall": e("skill", "auto", "memory", ["어디까지 했더라", "지난주에 뭐 하던", "예전에 시도한 적", "작업 맥락 복구", "뭐 하고 있었지"], ["recall", "where did i leave off", "what have i been working on"], ["why"], "이번 대화 직전 이후 요약(ketchup), 단일 세션 인계(session-pickup)", "Antigravity brain/<id>/transcript.jsonl 경로 사용", c(
    "최근 대화 기록뿐 아니라 Git·PR·이슈·공유 기록을 병렬 조사해 4단 계약 브리프로 복원",
    "예전에 시도했다 되돌린 실패를 반복하거나 기록을 못 찾고 헛수고하는 사고를 차단",
    "공유 기록+트랜스크립트 병렬 확인 → 4단 압축 브리프 반환",
  )),
  "ketchup": e("skill", "auto", "memory", ["그동안 뭐 바뀌었", "내가 결정할 것만", "진행 상황 요약", "따라잡게 정리"], ["ketchup", "catch me up", "waiting on me"], ["bro"], "과거 여러 세션 조사(recall), 영상 요약(ketchup-video)", "", c(
    "직전 사용자 메시지 이후 변경분만 읽기 전용으로 압축하고 오직 사람이 결정할 항목만 즉시 결재 가능하게 정리",
    "긴 로그를 읽지 않고도 답장 한 번으로 밀린 의사결정을 끝낼 수 있게 함",
    "엄격 읽기 전용 + 짧은 변화 요약 + 대기 결정 항목 누락 0건",
  )),
  "ketchup-video": e("skill", "explicit", "memory", ["슬라이드 영상으로 요약", "비디오로 브리핑"], ["ketchup-video", "video of slides"], ["ketchup"], "일반 텍스트 요약(ketchup)", "", c(
    "시각 변화가 큰 작업을 자막 슬라이드 영상과 프레임 가독성 검수로 전달",
    "복잡한 화면·스택 변화를 짧은 영상으로 직관 브리핑",
    "저장소 외부 렌더링 + 슬라이드별 프레임 가독성 검수",
  )),
  "what-did-i-get-done": e("skill", "auto", "memory", ["어제 뭐 했지", "이번 주 커밋 요약", "며칠 동안 한 일 정리"], ["what-did-i-get-done", "summarize authored commits"], [], "현재 대화 미커밋 진행 요약(ketchup)", "", c(
    "지정 기간의 본인 작성 커밋만 추려 실질 동작·구조 변화 중심으로 초고밀도 요약",
    "잡음(포맷·머지 커밋)을 빼고 정확한 기간 기준 진척 보고서 산출",
    "실제 날짜 범위 명시 + 실질 변경 우선 + 동기 추측 금지",
  )),
  "show-me-your-work": e("skill", "conditional", "memory", ["의사결정 기록 남기며", "감사 로그 남기며", "나중에 검토할 수 있게 기록"], ["show-me-your-work", "decision trail", "tsv log"], ["figure-it-out"], "짧은 일반 작업", "Antigravity 트랜스크립트 기준 대조, 이종 모델 검토 한계 보고", c(
    "장기·무인 작업의 모든 결정·근거·결과를 append-only TSV 원장으로 남기고 종료 시 트랜스크립트 대조 감사",
    "자리 비운 사이 벌어진 대형 작업의 신뢰성과 사후 추적성을 100% 확보",
    "append-only TSV 기록(수정 금지, supersede 추가) + 종료 감사",
  )),
  "swarm": e("skill", "conditional", "execution", ["여러 갈래 동시에", "파일별 병렬 처리", "병렬로 훑어", "동시에 돌려 비교"], ["swarm", "fan out", "parallel workers"], ["principle-separate-before-serializing-shared-state", "principle-guard-the-context-window"], "단일 파일·직렬 의존·최선안 합성(arena)", "내장 self/research + Workspace:share, agyfast-rs worker-brief 첨부", c(
    "독립 작업 조각을 N개 병렬 워커로 팬아웃해 커버리지·경주를 수행하고 원본 덤프 없이 검증 집계",
    "대규모 탐색·다모듈 작업 시간을 1/N로 줄이면서 메인 컨텍스트 오염과 파일 충돌을 방지",
    "파일당 단일 소유자 분리 + 누락 재실행 + 단일 표 집계",
  )),
  "statechart": e("skill", "conditional", "verification", ["tla+", "lean 4", "상태 모델 검증", "반례 경로 시각화"], ["statechart", "tla+", "lean 4", "tlc"], ["create-formal-verification-skill", "maintain-formal-verification-skill"], "일반 Mermaid 플로우차트 그리기", "", c(
    "TLA+ TLC와 Lean 4 증명을 실행해 사람 말 Mermaid 상태도·반례 최단 경로·미증명 공백을 추출",
    "동시성·상태 머신 결함의 반례와 증명 구멍을 한눈에 시각화",
    "실제 TLC/Lean 실행 + sorry·공리 숨김 차단 + 반례 실코드 리플레이",
  )),
  "create-verification-skill": e("skill", "explicit", "verification", ["검증 스킬 만들어", "드라이버 스킬 만들어", "앱 자동 구동 스킬"], ["create-verification-skill", "driver skill", "control skill"], ["maintain-verification-skill"], "이미 verify 스킬 존재, 단순 단위 테스트", ".agents/skills/verify/에 생성", c(
    "가짜 목 대신 앱을 실제 사용자처럼 기동·조작·증거 수집·정리하는 프로젝트 전용 검증 드라이버를 생성",
    "이후 모든 작업이 실제 화면·CLI 동작을 재현성 있게 증명할 영구 지렛대를 확보",
    "실제 기능 1건 끝까지 실구동 + 정리 후 증거 잔존 증명",
  )),
  "maintain-verification-skill": e("skill", "explicit", "verification", ["verify 스킬 점검", "기능 맵 최신화", "검증 스킬 감사"], ["maintain-verification-skill", "audit the verify skill"], ["create-verification-skill"], "verify 스킬 미존재 저장소, 제품 버그 수정 요청", ".agents/skills/verify/ 탐색", c(
    "기능별 병렬 소스 판독 + 전 기능 실구동(Live pass)으로 검증 드라이버 드리프트와 제품 회귀를 분리 적발",
    "오래된 검증 문서가 거짓 통과를 내는 부패를 주기적으로 해소",
    "전 기능 Live pass 필수 + 제품 코드 수정 금지(회귀 분리 보고)",
  )),
  "create-formal-verification-skill": e("skill", "explicit", "verification", ["정형 검증 스킬 만들어", "모델 체킹 스킬", "불변식 증명 스킬"], ["create-formal-verification-skill", "model-check this race", "prove this invariant"], ["statechart", "maintain-formal-verification-skill"], "UI 일반 검증, 단순 단위 테스트", ".agents/skills/<area>/에 생성", c(
    "일반 테스트가 못 잡는 동시성·재시도·상태 머신 핵심 불변식을 정형 검증 모델로 세우고 결함 주입으로 검출력을 증명",
    "치명적 경쟁 조건·상태 붕괴를 수학적 전수 탐색으로 사전 박멸",
    "의도적 결함 주입(scratch break) 실패 증명 후 원복",
  )),
  "maintain-formal-verification-skill": e("skill", "explicit", "verification", ["정형 검증 모델 동기화", "모델이 코드랑 맞는지"], ["maintain-formal-verification-skill", "model still true to the code"], ["statechart"], "정형 검증 스킬 미존재 저장소", ".agents/skills/ 탐색", c(
    "동기화 커밋 이후 코드 변경을 추적해 모델을 코드 기준으로 갱신하고 결함 주입으로 검출력 유지 확인",
    "코드가 바뀐 뒤 낡은 모델이 통과하는 거짓 안심(stale pass)을 차단",
    "코드 기준 모델 갱신 + 통과 시 결함 주입 재증명 + 제품 코드 미수정",
  )),
  "automate-me": e("skill", "explicit", "learning", ["내 작업 스타일 스킬로", "내 모드 스킬 만들어", "내 선호 학습"], ["automate-me", "automate me", "-mode skill"], ["unslop"], "특정 과업 전용 스킬 제작", "Antigravity brain 트랜스크립트 및 .agents/skills/ 사용", c(
    "2~4주 대화 이력 다중 슬라이스 채굴 + 인터뷰로 과적합 없는 개인 작업 스타일 스킬을 생성",
    "매번 반복 지시하던 개인 취향을 재사용 가능한 실행 규율로 정착",
    "2개 이상 슬라이스 교차 검증 + 사용자 인터뷰·초안 승인",
  )),
  "reflect": e("skill", "explicit", "learning", ["이번 작업 복기해서 스킬에 반영", "교훈 스킬에 넣어"], ["reflect", "mine the active transcript"], ["correct", "automate-me"], "작업 중간, 단순 회고 요약", "Antigravity 트랜스크립트 직접 열람", c(
    "세션 전체 이력에서 6개월 뒤에도 유효한 행동 교훈만 걸러 기존 스킬을 정밀 보완",
    "일회성 잡음은 버리고 같은 시행착오를 구조적으로 줄여 감",
    "Accepted/Rejected/Backlog 분류 후 사용자 승인 거쳐 편집",
  )),
  "correct": e("skill", "explicit", "learning", ["반복 실수 아예 못 하게", "같은 실수 구조적으로 막아"], ["correct", "mistakes agents keep repeating"], ["principle-encode-lessons-in-structure", "no-prose"], "1회성 단발 버그", "", c(
    "2회 이상 반복된 실수를 아키텍처→타입/린트→테스트→문서(최후) 순으로 재발 자체를 불가능하게 봉쇄",
    "말로 주의하는 대신 컴파일러와 자동 검사가 실수를 원천 차단",
    "각 검사가 실제 과거 실수에서 실패함을 증명 + 실수당 1커밋",
  )),
  "no-prose": e("skill", "explicit", "learning", ["규칙 문서 다이어트", "에이전트 지침 코드로 바꿔", "agents.md 줄여"], ["no-prose", "blinded ablation", "audit agent prose"], ["principle-encode-lessons-in-structure"], "일반 제품 문서·README 작성(고비용 파괴적 삭제)", "", c(
    "비정형 에이전트 산문을 코드·린트로 치환하고 남은 문서의 실효성을 블라인드 제거 실험으로 검증",
    "컨텍스트 낭비와 지침 충돌을 실증적으로 덜어내 에이전트 집중력 향상",
    "기계 강제 검증 전 산문 삭제 금지 + 효과 미달 문구 제거",
  )),

  // === 판단 원칙 스킬 24개 ===
  "principle-attack-the-premise": e("principle", "auto", "debugging", ["계속 같은 데서 실패", "두 번 넘게 안 돼", "가정이 틀린"], ["attack the premise", "failed twice"], ["principle-fix-root-causes"], "1회성 단순 오타", "", c("2회 연속 같은 가정 실패 시 3차 패치를 멈추고 공유 전제를 직접 실험 반증", "틀린 가정 위에서 무한 삽질하는 시간을 즉시 끊음", "공유 전제 1문장 명문화 + 직접 관측 실험")),
  "principle-boundary-discipline": e("principle", "auto", "architecture", ["입력 검증", "경계 처리", "외부 api 연결", "어댑터"], ["boundary discipline", "validation at boundary"], ["principle-type-system-discipline"], "내부 사소 헬퍼 과잉 래핑 금지", "", c("외부 경계에서만 검증·파싱하고 내부 로직은 순수 함수로 신뢰", "내부 중복 방어 코드와 프레임워크 결합을 제거", "경계 파싱 집중 + 비즈니스 로직 순수 함수 분리")),
  "principle-build-the-lever": e("principle", "conditional", "execution", ["반복 마이그레이션", "일괄 편집", "검증 스크립트"], ["build the lever", "codemod", "generator"], ["principle-make-operations-idempotent"], "2~3곳 단순 편집", "", c("비사소한 반복·비교 작업을 재실행 가능한 최소 스크립트/도구로 제작", "수작업 누락을 없애고 리뷰어가 재실행 검증할 수 있는 증거 확보", "1단위 수작업 검증 후 도구 재실행·불량 검출 확인")),
  "principle-encode-lessons-in-structure": e("principle", "conditional", "meta", ["또 같은 실수", "규칙 강제", "린트로 막아"], ["encode lessons in structure"], ["correct", "no-prose"], "1회성 실수", "", c("두 번째 반복되는 지침을 텍스트 대신 린트·타입·런타임 체크로 전환", "에이전트 기억에 의존하지 않는 영구적 품질 방벽 구축", "반복 규칙의 구조 강제화 후 중복 산문 삭제")),
  "principle-exhaust-the-design-space": e("principle", "conditional", "design", ["새로운 ui 인터랙션", "전례 없는 설계", "시안 비교"], ["exhaust the design space", "competing prototypes"], ["arena"], "확립된 기존 패턴 작업", "", c("선례 없는 핵심 UI·아키텍처에서 2~3개 경쟁 시안을 비교 후 확정", "첫 아이디어에 갇히는 설계 고착을 탈피", "2~3개 대안 실물 비교 후 확정")),
  "principle-experience-first": e("principle", "auto", "design", ["사용감", "ux 개선", "화면 불편", "사용자 경험"], ["experience first", "user delight", "ux tradeoff"], ["principle-subtract-before-you-add"], "요청 없는 과잉 장식", "", c("구현 편의보다 사용자 만족과 유지보수자 이해도를 우선하고 적은 기능을 완성도 높게 출시", "거친 옵션 10개 대신 매끄러운 핵심 3개로 체감 품질 극대화", "핵심 루프 방해 요소 제거 + 오류·전환 디테일 마감")),
  "principle-explain-the-number": e("principle", "auto", "performance", ["속도 수치", "벤치마크 결과", "지연시간", "성능 회귀"], ["explain the number", "noise floor", "limiter"], ["benchmark-checklist"], "비성능 일반 기능", "", c("측정 전 의사결정 기준·노이즈 하한을 고정하고 실행 프로파일로 병목 제한자를 설명", "허위 벤치마크와 노이즈 착시에 기반한 잘못된 최적화 결정 차단", "실행 횟수 + 편차 + 실측 제한자 동시 보고")),
  "principle-fix-root-causes": e("principle", "auto", "debugging", ["버그", "에러", "오류", "안 돼", "고쳐", "근본 원인"], ["fix root causes", "bug", "error", "crash"], ["principle-attack-the-premise", "tdd"], "경계 입력의 정당한 가드 삭제 금지", "", c("증상 은폐용 가드·재시도 대신 처음 잘못된 상태가 생긴 원인과 동일 패턴 전체를 제거", "임시 땜질이 더 큰 숨은 장애로 번지는 연쇄 버그를 원천 차단", "재현→원인 지점 도달→불가능 상태 생성 원인 제거")),
  "principle-foundational-thinking": e("principle", "auto", "design", ["새 기능", "데이터 구조", "핵심 타입", "설계"], ["foundational thinking", "core types", "data structures"], ["architect", "principle-model-the-domain"], "1줄 수정 과설계", "", c("로직 작성 전 핵심 데이터 구조·타입·공유 상태 격리·스캐폴드 순서를 먼저 확정", "기반 구조가 바르면 하위 로직이 단순하고 명백해짐", "데이터 구조·동시성 격리 확정 후 로직 착수")),
  "principle-guard-the-context-window": e("principle", "auto", "delegation", ["파일 많", "대량 로그", "전체 훑어", "대규모 탐색"], ["guard the context window", "large outputs"], ["swarm"], "1~2파일 소탐색 억지 위임", "", c("대량 출력·장문 탐색을 서브에이전트로 분리하고 메인 스레드엔 고신호 요약만 유지", "장기 작업 후반의 추론 품질 저하와 문맥 압축 손실을 방지", "대량 원문 위임 + 핵심 요약·증거만 메인 반입")),
  "principle-laziness-protocol": e("principle", "auto", "cleanup", ["최소 변경", "간단하게 고쳐", "리팩터링", "단순화"], ["laziness protocol", "smallest change"], ["principle-subtract-before-you-add"], "근본 원인·사용자 경험 훼손하는 임시 땜질 금지", "", c("판단을 단일 진실 원천에 모으고 삭제 편향으로 문제를 푸는 최소 diff 선택", "과잉 추상화·보일러플레이트·불필요한 변경 위험을 억제", "중복 분기 통합 + 최소 diff 검증")),
  "principle-make-operations-idempotent": e("principle", "auto", "architecture", ["재시도", "재실행", "설치 스크립트", "훅", "큐 처리", "크래시 복구"], ["idempotent", "retries", "crashes", "atomic write"], ["principle-separate-before-serializing-shared-state"], "순수 일회 계산 함수", "", c("중간 크래시·재실행에서도 현재 상태를 읽어 목표와 수렴하고 원자적 rename 쓰기 적용", "중단·재시도 시 반쪽 파일 손상과 영구 잠금 장애를 원천 차단", "임시파일+원자적 rename + 재실행 동일 수렴 검증")),
  "principle-migrate-callers-then-delete-legacy-apis": e("principle", "conditional", "architecture", ["구 api 교체", "시그니처 변경", "호출부 이전"], ["migrate callers", "delete legacy"], ["principle-subtract-before-you-add"], "외부 공개 계약 무단 파괴 금지", "", c("내부 새 API 도입 시 같은 웨이브에서 전 호출자를 이전하고 구 API·이중 경로를 즉시 삭제", "영원히 남는 임시 호환 래퍼와 이중 유지보수 부채를 방지", "전 호출자 이전 + 구 API·구 내부 테스트 동시 삭제")),
  "principle-minimize-reader-load": e("principle", "auto", "cleanup", ["따라가기 어려", "복잡한 코드", "가독성", "래퍼 정리"], ["minimize reader load", "hard to trace"], ["principle-laziness-protocol"], "실제 외부 경계·플랫폼 어댑터 인라인 금지", "", c("추적 레이어 수와 숨은 가변 상태를 줄여 30초 안에 값의 출처·변경처를 파악하게 만듦", "리뷰 속도와 버그 진단력을 크게 높이고 상태 동기화 버그 제거", "단일 호출 중계 래퍼 인라인 + 가변 상태 범위 축소")),
  "principle-model-the-domain": e("principle", "auto", "architecture", ["상태 관리", "분기 너무 많", "플래그 꼬임", "상태 머신"], ["model the domain", "state machine", "scattered conditionals"], ["principle-type-system-discipline"], "단순 2~3분기 국소 코드 과추상화", "", c("흩어진 불리언·if 체인을 상태 머신·레지스트리·판별 유니온 데이터 구조로 치환", "불가능한 상태 조합을 구조적으로 없애고 조건문 증식을 차단", "동기화 필요한 불리언 쌍 제거 + 판별 구조 전환")),
  "principle-never-block-on-the-human": e("principle", "auto", "delegation", ["알아서 해", "그냥 진행해", "멈추지 말고"], ["never block on the human", "reversible work"], ["principle-prove-it-works"], "비가역 행위·핵심 제품 방향 결정", "", c("가역 작업은 합리적 최선안으로 먼저 실행·검증해 결과로 보고하고 비가역·방향 결정만 확인", "불필요한 되묻기 지연을 없애고 실물 기반의 빠른 피드백 루프 구축", "가역 작업 즉시 실행 + 비가역 경계만 사전 확인")),
  "principle-outcome-oriented-execution": e("principle", "conditional", "execution", ["단계별 리라이트", "전면 전환", "아키텍처 마이그레이션"], ["outcome oriented", "planned rewrite"], ["principle-migrate-callers-then-delete-legacy-apis"], "계획 없는 일상 기능 개발 중 빌드 방치", "", c("명시적 단계 경계가 있는 계획 전환에서 임시 호환 계층 없이 목표 아키텍처로 직행 후 경계에서 전체 검증", "버릴 호환 브리지에 시간을 낭비하지 않고 깔끔한 최종 구조 달성", "명시 단계 경계 선언 + 단계 종료 시 전체 검증 통과")),
  "principle-prove-it-works": e("principle", "auto", "verification", ["검증", "확인해", "잘 되는지", "테스트", "구현 완료"], ["prove it works", "real artifact", "verify"], ["principle-test-behavior-not-implementation"], "문서 1줄 수정에 수 분짜리 전체 빌드 남발", "", c("'컴파일됨'·자기보고·잘린 출력을 거부하고 실제 실행·출력·diff로 작동 사실을 직접 증명", "거짓 완료 보고와 '내 머신에선 됨' 식의 출하 사고를 원천 차단", "실제 아티팩트 실행 + 종료 코드·출력 직접 확인")),
  "principle-redesign-from-first-principles": e("principle", "conditional", "design", ["기존 구조랑 안 맞", "전제부터 다시", "처음부터 다시 설계"], ["redesign from first principles"], ["architect", "principle-foundational-thinking"], "기존 틀에 자연히 맞는 소기능", "", c("기존 전제를 깨는 요구를 예외 플래그로 덧대지 않고 처음부터 전제였던 듯 재설계 후 점진 전달", "특수 케이스 땜질 누적으로 시스템이 붕괴하는 현상을 막음", "영향 파일 전수 독해 → 통합 재설계 → 점진적 전달")),
  "principle-separate-before-serializing-shared-state": e("principle", "auto", "architecture", ["동시 실행", "병렬 쓰기", "같은 파일 충돌", "경쟁 상태", "잠금"], ["separate before serializing", "shared state", "concurrent"], ["swarm", "principle-make-operations-idempotent"], "진짜 전역 단일 원장이 필요한 경우", "", c("동시 액터 충돌 시 락부터 걸지 말고 액터별 독립 파일·브랜치로 분리한 뒤 읽기 시점에만 병합", "데드락·경합·파일 덮어쓰기 사고를 구조적으로 제거", "공유 쓰기 제거 우선 + 단일 라이터 필수 시에만 구조 직렬화")),
  "principle-sequence-verifiable-units": e("principle", "auto", "execution", ["단계별로 나눠", "커밋 순서", "안전하게 하나씩"], ["sequence verifiable units", "stack commits"], ["principle-prove-it-works", "tdd"], "원자적 1~2줄 변경 억지 분할", "", c("다단계 작업을 매 단위 green 확인으로 괄호 치고 증명 순서(실패테스트→수정, 삭제→재구성)로 적층", "원인이 뒤섞인 거대 깨진 diff를 방지하고 리뷰·회귀 추적성을 극대화", "단위별 정상→변경→검증→진행 괄호 엄수")),
  "principle-subtract-before-you-add": e("principle", "auto", "cleanup", ["죽은 코드 지우고", "정리하고 추가", "걷어내고"], ["subtract before you add", "dead code first"], ["principle-laziness-protocol"], "실제 쓰이는 호환 코드 오삭제", "", c("새 기능을 얹기 전에 죽은 코드·중복 검증기·스텁을 먼저 걷어내 단순한 기반 위에서 구축", "복잡도 위에 복잡도가 덧쌓이는 엔트로피 증가를 차단", "삭제 선행 후 신규 구성")),
  "principle-test-behavior-not-implementation": e("principle", "auto", "verification", ["테스트 작성", "테스트 고쳐", "동작 검증"], ["test behavior not implementation"], ["tdd", "principle-prove-it-works"], "모든 검증을 무거운 E2E로만 강제 금지", "", c("내부 구현·프라이빗 호출이 아니라 사용자가 공개 인터페이스로 관측하는 동작만 단언", "리팩터링마다 깨지는 취약한 테스트를 없애고 진짜 동작 회귀만 잡아냄", "동작 파손 시 실패 + 내부 구현 변경 시 통과 검증")),
  "principle-type-system-discipline": e("principle", "auto", "architecture", ["타입 설계", "시그니처", "컴파일러가 막게", "any 없애"], ["type system discipline", "discriminated union", "parse at boundaries"], ["typescript-best-practices", "principle-boundary-discipline"], "단순 내부 헬퍼 과잉 제네릭·브랜드 남발", "", c("불가능한 상태·의미 다른 원시값 혼용·미처리 분기를 컴파일러가 거부하게 설계", "사람의 주의력 대신 정적 타입 검사기가 결함을 자동 차단", "경계 파싱 + 판별 유니온 완전성 검사 + 권위 스키마 파생")),

  // === 상황별 진행 각본 22개 ===
  "playbooks/investigation": e("playbook", "auto", "understanding", ["어떻게 되어 있", "조사해 줘", "비교해 줘", "확실해", "어디가 원인인지 봐 줘"], ["investigation", "compare options", "read-only investigation"], ["how", "why"], "코드 수정·실시간 프로파일 계측 요청", "", c(
    "읽기 전용 경계를 잠그고 코드·히스토리 근거로 구조 요약 또는 대안 트레이드오프 표와 솔직한 판단을 산출",
    "조사 요청에 성급히 코드를 건드려 범위를 오염시키거나 아첨성 동의를 하는 실패를 차단",
    "코드 미수정 엄수 + 근거 기반 정형 요약·비교표 + 틀린 전제 정면 반박",
  )),
  "playbooks/runtime-forensics": e("playbook", "conditional", "debugging", ["cpu 100", "메모리 새", "메모리 누수", "실시간으로 프로파일", "지금 버벅", "무한 루프 진단"], ["runtime forensics", "live cpu", "memory leak", "live profile"], ["principle-guard-the-context-window"], "이미 저장된 프로파일 분석(trace-forensics), 수정 요청은 진단 후 bug-fix/perf-issue", "", c(
    "소스 추측을 금지하고 실행 중인 라이브 프로세스에서 CPU·힙·렌더 신호를 직접 계측해 라이브 실증까지 수행",
    "원인 모를 CPU 폭주·메모리 누수에서 엉뚱한 코드를 고치는 헛수고를 없애고 정확한 라인을 특정",
    "라이브 신호 캡처 → 핫패스/리테이너 축소 → 라이브 계측 실증 → 소스 위치 역매핑(진단만)",
  )),
  "playbooks/trace-forensics": e("playbook", "conditional", "debugging", ["프로파일 파일 분석", "힙덤프 분석", "스핀덤프", "트레이스 파일 봐"], ["trace forensics", "cpuprofile", "heapsnapshot", "spindump"], ["principle-guard-the-context-window"], "실행 중 라이브 계측(runtime-forensics)", "", c(
    "이미 수집된 트레이스·힙덤프 아티팩트를 재실행 없이 쿼리 가능한 표(sqlite 등)로 변환해 핫프레임·리테이너 체인 추적",
    "재현 어려운 현장 장애 덤프에서 감이 아니라 정량 데이터로 정확한 원인 심볼을 도출",
    "대용량 파싱 위임 + 쿼리 구조 변환 + 소스 심볼 매핑 + 전후 비교 여부 표기",
  )),
  "playbooks/bug-fix": e("playbook", "conditional", "debugging", ["버그 고쳐", "에러 나", "오류 해결", "깨졌어", "안 돼", "작동 안 해", "실패해"], ["bug fix", "fix bug", "broken", "error", "failing"], ["principle-fix-root-causes", "tdd", "principle-prove-it-works"], "1줄 명백한 오타(직행), 읽기 전용 조사(investigation)", "focused-fix 예외 확인, PR 대신 사용자 규칙 커밋·푸시 치환", c(
    "직접 재현 → 이진 탐색 런타임 원인 확정 → 수정(경계 변경 시 architect) → 동일 표면 재검증 → 실패 테스트 선행 커밋 순으로 강제",
    "원인도 모른 채 방어 코드만 덧대다 버그가 재발하는 즉흥 패치를 근절하고, 보안/무결성 영역은 독립 리뷰로 보호",
    "Focused-fix 예외 판별 → 직접 재현 → 런타임 원인 확정 → 동일 표면 재검증 → 실패 테스트 먼저 커밋",
  )),
  "playbooks/feature": e("playbook", "conditional", "implementation", ["기능 만들어", "새로 추가", "지원 넣어", "구현해 줘", "새 화면", "연동해 줘"], ["feature", "implement", "add support", "build new"], ["architect", "principle-foundational-thinking", "principle-model-the-domain", "principle-prove-it-works"], "방향 미정 시안 탐색(prototype), 1파일 소추가(직행)", "PR 대신 사용자 규칙 커밋·푸시 치환", c(
    "영향 추적 → architect 설계 → 처리량 체크포인트(병렬·공유상태 분리) → 도메인 모델 기반 격리 구현 → 실물 검증 → 단위 커밋",
    "코드부터 치다 구조가 꼬이고 공유 파일이 충돌하며 자기가 짠 코드만 대충 확인하는 실패를 구조적으로 차단",
    "architect 선행 + 처리량 체크포인트 4항목 + 격리 작업방 구현 + 동일 표면 실물 검증",
  )),
  "playbooks/refactoring": e("playbook", "conditional", "cleanup", ["리팩터링", "동작은 그대로 두고 구조 정리", "코드 깔끔하게 구조 바꿔", "중복 제거하고 정리"], ["refactoring", "refactor", "preserve behavior", "clean up structure"], ["principle-subtract-before-you-add", "principle-minimize-reader-load", "principle-prove-it-works"], "새 기능 추가(feature), 동작 수정(bug-fix), 브랜치 diff 소청소(deslop)", "PR 대신 사용자 규칙 커밋·푸시 치환", c(
    "동작 핀 고정(특성화 테스트) → 도메인 구조 명명 → 선제 삭제 → 단일 웨이브 호출자 이전 → 실물 동치 증명 → 인지 부하 개선 판정(미개선 시 전체 원복)",
    "리팩터링 중 몰래 동작을 깨뜨리거나, 구 호환 심을 방치하거나, 추상화만 늘려 오히려 더 읽기 어려워지는 참사를 차단",
    "사전 동작 핀 고정 + 호출자 일괄 이전·구 API 삭제 + 실물 동치 증명 + 인지 부하 미감소 시 원복",
  )),
  "playbooks/prototype": e("playbook", "conditional", "design", ["시안 빠르게", "프로토타입", "느낌 먼저 보고", "몇 가지 안 찍어", "먹히는지 간단히"], ["prototype", "throwaway", "compare variants"], ["principle-exhaust-the-design-space", "principle-experience-first"], "이미 방향이 확정된 프로덕션 구현(feature)", "", c(
    "본 코드를 건드리지 않고 격리 scratch 공간에 버리는 시안들을 단일 스위처 뒤에 배치해 실제 화면·타이밍으로 비교",
    "막연한 추측으로 비싼 본 기능을 다 짜고 뒤엎는 비용을 1/10로 줄이고 최선의 UX·동작을 실물로 확정",
    "결정할 분기 명시(없으면 feature 이동) + 격리 버리는 코드 + 단일 스위처 실물 관찰 비교",
  )),
  "playbooks/visual-parity": e("playbook", "conditional", "implementation", ["픽셀 똑같이", "화면 100% 일치", "데스크톱이랑 똑같이 맞춰", "시각적 일치"], ["visual parity", "pixel-exact", "image diff"], ["principle-separate-before-serializing-shared-state"], "새 디자인 탐색(prototype)", "", c(
    "이식 전 기준선 스크린샷 하네스를 절대 스펙으로 고정하고 컴포넌트별 이미지 diff가 0픽셀이 될 때까지 검증",
    "눈대중 확인으로 미세한 여백·색상·정렬이 어긋나는 이식 품질 저하와 기준선 변조 꼼수를 차단",
    "선행 기준선 하네스 고정(무변조) + 공유 프리미티브 선행 + 이미지 diff 0 확인",
  )),
  "playbooks/perf-issue": e("playbook", "conditional", "performance", ["느려", "속도 개선", "병목 잡아", "버벅임 고쳐", "렌더링 최적화", "빠르게 해"], ["perf issue", "slow", "optimize performance", "latency", "jank"], ["benchmark-checklist", "principle-explain-the-number"], "목표치까지 다회 반복 등반(hillclimb)", "PR 대신 사용자 규칙 커밋·푸시 치환", c(
    "기준선 트레이스+7대 수치 검증 → 7대 성능 만트라(1.하지마라→2.캐싱→3.덜하라→4.나중에→5.유휴시→6.병렬→7.알고리즘) 저렴한 순서 적용 → 전후 수치 비교",
    "성급한 미세 최적화로 코드만 망가뜨리지 않고, 불필요 작업 제거·캐싱처럼 가장 큰 레버부터 안전하게 최대 개선 달성",
    "기준선 benchmark-checklist 통과 + 7대 만트라 순서 적용 + 전후 실측 비교",
  )),
  "playbooks/hillclimb": e("playbook", "conditional", "performance", ["목표치까지 계속 최적화", "50% 줄일 때까지 반복", "지표 계속 끌어올려"], ["hillclimb", "iteratively optimize", "hit target metric"], ["benchmark-checklist", "show-me-your-work", "principle-build-the-lever"], "단발성 병목 수정(perf-issue)", "", c(
    "동결된 측정 하네스 + 목표치·최소 시도 하한 + 1변경=1측정=keep/revert 규율 + decision.tsv 의사결정 로그로 체계적 반복 등반",
    "요행성 조기 종료·노이즈 착시·미검증 변경 누적 부채를 차단하며 정체 돌파까지 정량적으로 밀어 올림",
    "하네스 동결 + decision.tsv 기록 + 1변경 1측정(노이즈 초과+회귀 통과 시만 keep, 아니면 revert)",
  )),
  "playbooks/multi-phase-plan": e("playbook", "conditional", "design", ["단계별 계획서", "여러 pr로 쪼개서 계획", "마이그레이션 플랜 문서만"], ["multi-phase plan", "multi-pr plan", "phased plan"], ["playbooks/prototype", "principle-sequence-verifiable-units"], "즉시 구현 요청(이 각본은 절대 구현하지 않음)", "", c(
    "구현 금지 상태로 미결 기술 질문은 프로토타입으로 먼저 해소하고, 충돌 없는 단계 의존성 그래프와 3중 검증(unit+live+perf) 계획서만 작성",
    "대형 작업을 충돌·누락·종이 계획 없이 착륙 가능한 검증 단위 시퀀스로 사전 고정",
    "절대 구현 금지 + 미결 질문 프로토타입 해소 + 단계별 허용 파일·3중 검증 박스 명시",
  )),
  "playbooks/opening-a-pr": e("playbook", "explicit", "git-pr", ["pr 올려", "pr 열어", "풀 리퀘스트 만들어"], ["opening a pr", "open a pr", "create pr"], ["deslop", "technical-writing"], "사용자 전역 규칙상 PR 생성은 명시 요청 시에만 실행(평소엔 커밋·푸시)", "", c(
    "커밋 전 deslop과 점유 서브에이전트 완전 종료·트리 확인 후 40줄 미만 1분 브리핑 형식으로 ready PR 제출",
    "백그라운드 작업자의 작업방 오염과 장황한 PR로 인한 리뷰 지연을 방지",
    "deslop + 잔여 작업자 종료 확인 + 명시 요청 시에만 PR 오픈(평소엔 커밋·푸시)",
  )),
  "playbooks/babysit": e("playbook", "conditional", "git-pr", ["pr 챙겨", "pr 봐 줘", "pr 초록불", "pr 머지 가능하게", "리뷰 댓글 처리"], ["babysit", "watch pr", "shepherd pr", "green ci"], ["fix-ci", "get-pr-comments"], "PR 미존재 작업. 충돌 시 직접 풀지 않고 보고 정지(토폴로지 불변)", "단독 babysit 스킬 대신 항상 이 각본 우선", c(
    "모드(drive/threads-only/check) 선언 + 리베이스·리타깃·강제푸시 절대 금지 + 리뷰봇 트리아지(fix/dismiss/ask)로 PR을 안전하게 관리",
    "스택 PR 토폴로지 파괴, 봇 코멘트 맹목 수용, 프롬프트 인젝션을 구조적으로 차단",
    "모드 선언 + 토폴로지 불변(충돌 시 보고 정지) + 봇 트리아지 + SHA 인용 답글",
  )),
  "playbooks/shipping": e("playbook", "explicit", "git-pr", ["pr 스택 머지", "아래부터 순차 반영", "검증된 스택 착륙"], ["shipping", "land stack", "merge stack bottom-up"], ["playbooks/babysit"], "명시적 머지 권한 없이 자동 실행 금지", "Antigravity 자가 기상 불가로 대기형 자동 머지 중단 보고", c(
    "작성자와 분리된 독립 검증자 PASS + 연속 검증 구간만 head 조건 가드로 bottom-up 머지 + patch-id로 리베이스 후 판정 유효성 재확인",
    "미검증 코드 혼입, 레이스 머지, 스택 중간 파손을 원천 차단",
    "독립 검증 verdict + --match-head-commit 가드 + bottom-up 1건씩 확인 착륙",
  )),
  "playbooks/autonomous-run": e("playbook", "explicit", "execution", ["끝날 때까지 알아서 돌려", "자러 갈게 멈추지 마", "다 통과할 때까지 반복"], ["autonomous run", "don't stop", "run until done", "going to bed"], ["show-me-your-work", "principle-sequence-verifiable-units"], "종료 조건 없는 막연한 요청", "Antigravity 턴 종료 후 자가 기상 불가 — 현재 턴 안에서만 수행", c(
    "검사 가능한 종료 조건(predicate) 선행 고정 + 증거 기반 최소 변경 + 미진전 폐기 + 반복마다 감사 기록",
    "자율 반복 중 무한 삽질·방어 코드 누적·임의 조건 완화로 인한 거짓 완료를 차단",
    "종료 조건 선행 명시 + 미진전 즉시 revert + show-me-your-work 체크포인트",
  )),
  "playbooks/autopilot-full": e("playbook", "explicit", "execution", ["오토파일럿으로 여러 pr 병렬", "큐 전부 밀어"], ["autopilot-full", "parallel pr queue"], ["swarm", "show-me-your-work"], "단일 PR·자가 기상 없는 세션 무인 실행 금지", "", c(
    "루트(판정)·PR 오너(구현)·독립 스웜(검증)·운영자(머지)의 4중 역할 분리와 fix-forward 2회 상한으로 대형 병렬 큐 통제",
    "다중 PR 동시 진행 시 작성자 편향·리베이스 무한루프·스톨 방치를 구조적으로 방지",
    "4중 역할 분리 + 1회 풀 스웜 검증 + PR당 fix-forward 2회 상한(자가 기상 불가 시 무인 금지)",
  )),
  "playbooks/autopilot-stack": e("playbook", "explicit", "execution", ["스택 오토파일럿", "의존 pr 묶음 자율 제작"], ["autopilot-stack", "stacked pr autopilot"], ["playbooks/autopilot-full"], "자가 기상 없는 세션 무인 실행 금지", "", c(
    "의존 PR 스택 구축 시 merge-safety 취소·원격 head lease 보호·patch-id 판정 보존으로 안전 restack 후 verified 정지",
    "스택 재정렬 중 원격 덮어쓰기와 auto-merge 오발동 사고를 방지",
    "restack 전 merge-safety 취소 확인 + --force-with-lease + verified 단계 정지",
  )),
  "playbooks/pause-safely": e("playbook", "explicit", "memory", ["잠깐 멈춰 저장", "여기까지 끊고 이어할 메모", "안전하게 일시정지"], ["pause safely", "save checkpoint and stop"], [], "'계속해·멈추지 마' 요청에 절대 오발동 금지", "", c(
    "안전 경계 정지 → wip 커밋 내구화 → 오프컨텍스트 재개 노트 저장 → 프로젝트 경로만으로 read-back 도달 검증",
    "나중에 이어받을 때 작업 유실·깨진 링크·맥락 증발을 0으로 만듦",
    "안전 경계 정지 + wip 저장 + read-back 검증 후 준비 완료 선언",
  )),
  "playbooks/session-pickup": e("playbook", "conditional", "memory", ["이전 세션 이어서", "체크포인트 이어받", "아까 멈춘 데서 계속"], ["session pickup", "resume checkpoint", "pick up where"], ["principle-guard-the-context-window", "principle-prove-it-works"], "여러 세션 광역 맥락 조사(recall)", "Antigravity brain 트랜스크립트 경로 사용", c(
    "체크포인트·트랜스크립트에서 완료분과 남은 일을 분리하고 인계된 주장만 실물로 재검증한 뒤 본 각본으로 넘김",
    "이미 끝난 조사·재현을 중복 실행하는 낭비와 이전 자기보고 맹신으로 인한 오판을 동시 차단",
    "완료 vs 잔여 분리 + 인계 사실 실물 재검증 + 본 각본 전환",
  )),
  "playbooks/authoring-a-skill": e("playbook", "conditional", "meta", ["새 스킬 만들어", "스킬 문서 고쳐", "워크플로 스킬로 작성"], ["authoring a skill", "write a skill", "modify skill"], ["principle-encode-lessons-in-structure", "unslop"], "일반 코드·문서 수정", "Antigravity agy-customizations/docs/skills.md 24KB 제한 준수", c(
    "의사결정을 바꾸는 문장만 남기고 frontmatter·참조 경로·구조 테스트 게이트를 통과시켜 스킬 비대화를 억제",
    "컨텍스트만 잡아먹고 안 읽히는 장황한 스킬 대신 날카롭게 작동하는 스킬 제작",
    "frontmatter·참조 실재 검증 + 군더더기 삭제 + 구조 규칙 테스트",
  )),
  "playbooks/eval": e("playbook", "explicit", "verification", ["블라인드 비교 평가", "스킬 효과 a/b 실험", "애블레이션 평가"], ["eval playbook", "blinded eval", "ablation"], ["arena"], "일반 코드 작업(초고비용)", "Antigravity 타사 심판 모델 제약 보고", c(
    "사전 등록·블라인드 명명·A/B 순서 교체 2패스·트랜스크립트 오염 감사·리드 전수 열람으로 지침 변경 효과를 과학 검증",
    "컨닝·위치 편향·장황함 편향·과발동이 섞인 가짜 개선 착시를 제거",
    "사전 등록 동결 + 블라인드 격리 + 트랜스크립트 오염 감사 + 전수 열람",
  )),
  "playbooks/worktree-cleanup": e("playbook", "explicit", "cleanup", ["워크트리 청소", "안 쓰는 작업 폴더 지워", "시뮬레이터 캐시 정리"], ["worktree cleanup", "prune worktrees", "reclaim disk"], ["principle-prove-it-works"], "비가역 삭제 작업 — 명시 요청 및 미커밋 작업 확인 필수", "", c(
    "전수 감사 + 활성/고정 대화 교차 확인 + 숨은 수정·autostash·무시 파일·서브모듈·reflog 유실 게이트로 안전 삭제",
    "코드 리뷰가 없는 비가역 삭제에서 미저장 작업이나 진행 중인 병렬 작업방을 날리는 대참사를 차단",
    "wip/untracked/hidden/autostash/ignored/reflog/locked 전수 확인 + 사용자 결정 후 삭제",
  )),
});

export const PSTACK_CATALOG_BASELINE_COUNT = Object.keys(CURATED_PSTACK_CATALOG).length;

function isWithinRealBase(targetPath, baseDir) {
  try {
    const rBase = realpathSync(baseDir);
    const rTarget = realpathSync(targetPath);
    return rTarget === rBase || rTarget.startsWith(`${rBase}/`);
  } catch {
    return false;
  }
}

function isValidPstackRoot(dir) {
  if (!dir || !existsSync(dir) || hasUnsafePathSymlink(dir)) return false;
  const marker = join(dir, "skills", "poteto-mode", "SKILL.md");
  if (!existsSync(marker) || hasUnsafePathSymlink(marker)) return false;
  return isWithinRealBase(marker, dir);
}

function resolveInstalledPluginPaths(baseDir, prefix) {
  const out = [];
  const pluginsBase = join(baseDir, "plugins");
  if (!existsSync(pluginsBase) || hasUnsafePathSymlink(pluginsBase)) return out;
  const regPath = join(pluginsBase, "installed_plugins.json");
  if (hasUnsafePathSymlink(regPath)) return out;
  const reg = readJsonSafe(regPath, null);
  for (const [k, entries] of Object.entries(reg?.plugins ?? {})) {
    if (!k.startsWith(prefix)) continue;
    for (const item of Array.isArray(entries) ? entries : []) {
      if (typeof item?.installPath !== "string" || !item.installPath.trim()) continue;
      const cand = resolve(item.installPath.trim());
      if (!hasUnsafePathSymlink(cand) && isWithinRealBase(cand, pluginsBase)) out.push(cand);
    }
  }
  return out;
}

export function isBundledPstackRoot(pstackRoot) {
  if (!pstackRoot) return false;
  const abs = resolve(String(pstackRoot));
  if (abs === BUNDLED_PSTACK_ROOT) return true;
  return /[\\/]hstack(?:[\\/][^\\/]+)?[\\/]pstack$/.test(abs);
}

function isIsolatedSandboxEnv(env = process.env) {
  const explicitBundled = String(env?.HSTACK_BUNDLED_PSTACK ?? "").trim().toLowerCase();
  if (explicitBundled === "on" || explicitBundled === "1" || explicitBundled === "true") return false;
  if (explicitBundled === "off" || explicitBundled === "0" || explicitBundled === "false") return true;
  if (env?.AGY_CONFIG_DIR?.trim() && env?.CLAUDE_CONFIG_DIR?.trim() && env?.PI_CODING_AGENT_DIR?.trim()) return true;
  const envHome = typeof env?.HOME === "string" && env.HOME.trim() ? resolve(env.HOME.trim()) : "";
  const osHome = resolve(homedir());
  if (envHome && envHome !== osHome) return true;
  return false;
}

export function discoverPstackRoot(env = process.env, opts = {}) {
  const candidates = [];
  if (typeof opts.pstackRoot === "string" && opts.pstackRoot.trim()) candidates.push(resolve(opts.pstackRoot.trim()));
  const envDirRaw = typeof env?.PSTACK_PLUGIN_DIR === "string" ? env.PSTACK_PLUGIN_DIR.trim() : "";
  if (envDirRaw) {
    if (/^(?:off|none|0|false)$/i.test(envDirRaw)) return null;
    candidates.push(resolve(envDirRaw));
  }
  const home = resolve(env?.HOME?.trim() || homedir());
  const agyDir = resolve(env?.AGY_CONFIG_DIR?.trim() || join(home, ".gemini", "config"));
  const claudeDir = resolveClaudeConfigDir(env);
  const piDir = resolvePiAgentDir(env);

  const agyBundled = [join(agyDir, "plugins", "hstack", "pstack")];
  const agyExternal = [join(agyDir, "plugins", "pstack")];
  const claudeBundled = [
    ...resolveInstalledPluginPaths(claudeDir, "hstack@").map((p) => join(p, "pstack")),
    join(claudeDir, "plugins", "hstack", "pstack"),
  ];
  const claudeExternal = [
    join(claudeDir, "plugins", "pstack"),
    ...resolveInstalledPluginPaths(claudeDir, "pstack@"),
  ];
  const piSettingsPath = join(piDir, "settings.json");
  const piSettings = !hasUnsafePathSymlink(piSettingsPath) ? readJsonSafe(piSettingsPath, null) : null;
  const piGitBase = join(piDir, "git");
  const piHstackCands = [];
  const piExtCands = [];
  for (const pkg of Array.isArray(piSettings?.packages) ? piSettings.packages : []) {
    const src = typeof pkg === "string" ? pkg : (typeof pkg?.source === "string" ? pkg.source : "");
    if (!/(?:hstack|pstack)/i.test(src)) continue;
    const isHstackPkg = /hstack/i.test(src);
    const dstArr = isHstackPkg ? piHstackCands : piExtCands;
    if (src.startsWith("git:")) {
      const cleaned = src.slice(4).replace(/^https?:\/\//i, "").replace(/\.git$/i, "").replace(/[@#].*$/, "");
      if (!cleaned || /(?:^|\/)\.\.(?:\/|$)/.test(cleaned)) continue;
      const base = resolve(piGitBase, cleaned);
      if (existsSync(piGitBase) && !hasUnsafePathSymlink(base) && isWithinRealBase(base, piGitBase)) {
        if (isHstackPkg) dstArr.push(join(base, "pstack"));
        else dstArr.push(base, join(base, "plugins", "pstack"));
      }
    } else {
      const base = isAbsolute(src) ? resolve(src) : resolve(piDir, src);
      if (!hasUnsafePathSymlink(base)) {
        if (isHstackPkg) dstArr.push(join(base, "pstack"));
        else dstArr.push(base, join(base, "plugins", "pstack"));
      }
    }
  }

  // 호스트별 hstack 내장본 -> (비격리 시) 저장소 내장 코어 -> 호스트별 외부 pstack 순으로 탐색
  const bundledFallback = isIsolatedSandboxEnv(env) ? [] : [BUNDLED_PSTACK_ROOT];
  const host = opts.host || env?.HSTACK_HOST || "";
  if (host === "claude") {
    candidates.push(...claudeBundled, ...bundledFallback, ...claudeExternal, ...agyBundled, ...agyExternal, ...piHstackCands, ...piExtCands);
  } else if (host === "pi") {
    candidates.push(...piHstackCands, ...bundledFallback, ...piExtCands, ...claudeBundled, ...claudeExternal, ...agyBundled, ...agyExternal);
  } else {
    candidates.push(...agyBundled, ...bundledFallback, ...agyExternal, ...claudeBundled, ...claudeExternal, ...piHstackCands, ...piExtCands);
  }

  for (const cand of candidates) {
    if (isValidPstackRoot(cand)) return cand;
  }
  return null;
}

function parseSkillFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text ?? ""));
  if (!m) return { name: "", description: "" };
  const body = m[1];
  const name = /^name:\s*(.+?)\s*$/m.exec(body)?.[1]?.replace(/^["']|["']$/g, "").trim() ?? "";
  let description = "";
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const dm = /^description:\s*(.*)$/.exec(lines[i]);
    if (!dm) continue;
    const val = dm[1].trim();
    if (val === ">" || val === "|-" || val === "|" || val === ">-") {
      const buf = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() === "") continue;
        if (/^\s+/.test(lines[j])) buf.push(lines[j].trim());
        else break;
      }
      description = buf.join(" ");
    } else {
      description = val.replace(/^["']|["']$/g, "").trim();
    }
    break;
  }
  return { name, description };
}

function parsePlaybookSummary(text) {
  const lines = String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const title = (lines.find((l) => /^#{1,3}\s+/.test(l)) ?? "").replace(/^#{1,3}\s+/, "").trim();
  const desc = lines.filter((l) => !/^#{1,6}\s+/.test(l)).slice(0, 2).join(" ").slice(0, 240);
  return { title, description: desc };
}

function extractAutoKeywords(text) {
  const stop = new Set(["the", "and", "for", "with", "that", "this", "from", "when", "use", "only", "your", "into", "not", "are", "you", "one", "all", "can", "will", "has", "have", "each", "more", "than"]);
  const raw = String(text ?? "").toLowerCase().match(/[a-z][a-z0-9-]{2,}|[가-힣]{2,}/g) ?? [];
  const out = [];
  const seen = new Set();
  for (const w of raw) {
    if (stop.has(w) || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
    if (out.length >= 16) break;
  }
  return out;
}

function scanPstackFiles(pstackRoot) {
  const files = [];
  const skillsDir = join(pstackRoot, "skills");
  if (existsSync(skillsDir) && !isSymlink(skillsDir)) {
    for (const ent of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      const skillFile = join(skillsDir, ent.name, "SKILL.md");
      if (!existsSync(skillFile) || isSymlink(skillFile)) continue;
      const st = statSync(skillFile);
      files.push({
        id: ent.name,
        kind: ent.name.startsWith("principle-") ? "principle" : "skill",
        relPath: `skills/${ent.name}/SKILL.md`,
        absPath: skillFile,
        size: st.size,
        mtimeMs: Math.trunc(st.mtimeMs),
      });
    }
  }
  const playbooksDir = join(pstackRoot, "skills", "poteto-mode", "playbooks");
  if (existsSync(playbooksDir) && !isSymlink(playbooksDir)) {
    for (const ent of readdirSync(playbooksDir, { withFileTypes: true })) {
      if (!ent.isFile() || ent.isSymbolicLink() || !ent.name.endsWith(".md")) continue;
      const stem = ent.name.slice(0, -3);
      const pbFile = join(playbooksDir, ent.name);
      const st = statSync(pbFile);
      files.push({
        id: `playbooks/${stem}`,
        kind: "playbook",
        relPath: `skills/poteto-mode/playbooks/${ent.name}`,
        absPath: pbFile,
        size: st.size,
        mtimeMs: Math.trunc(st.mtimeMs),
      });
    }
  }
  files.sort((a, b) => a.id.localeCompare(b.id));
  const pkg = readJsonSafe(join(pstackRoot, "package.json"), null);
  const pstackVersion = typeof pkg?.version === "string" && pkg.version.trim() ? pkg.version.trim() : "unknown";
  const fpSource = `${pstackVersion}\n` + files.map((f) => `${f.id}:${f.size}:${f.mtimeMs}`).join("\n");
  return { pstackVersion, fingerprint: sha256(fpSource).slice(0, 16), files };
}

function buildLiveCatalogData(pstackRoot, scan) {
  const entries = {};
  const addedIds = [];
  const presentIds = new Set();
  for (const f of scan.files) {
    presentIds.add(f.id);
    const curated = CURATED_PSTACK_CATALOG[f.id] ?? null;
    const raw = openNoFollowRead(f.absPath, 32 * 1024) ?? "";
    const meta = f.kind === "playbook" ? parsePlaybookSummary(raw) : parseSkillFrontmatter(raw);
    const autoKw = extractAutoKeywords(`${f.id.replace(/^playbooks\//, "")} ${meta.description}`);
    if (curated) {
      entries[f.id] = {
        id: f.id,
        kind: curated.kind,
        tier: curated.tier,
        category: curated.category,
        relPath: f.relPath,
        absPath: f.absPath,
        description: meta.description,
        koSignals: [...curated.koSignals],
        enSignals: [...new Set([...curated.enSignals, ...autoKw.slice(0, 6)])],
        pairsWith: [...curated.pairsWith],
        avoidWhen: curated.avoidWhen,
        antigravityNotes: curated.antigravityNotes,
        whyDesigned: curated.whyDesigned,
        advantage: curated.advantage,
        keyGate: curated.keyGate,
        dynamic: false,
      };
    } else {
      // pstack 업데이트로 새로 발견된 미등록 항목은 안전을 위해 기본 explicit(fail-safe) 격리
      addedIds.push(f.id);
      entries[f.id] = {
        id: f.id,
        kind: f.kind,
        tier: "explicit",
        category: f.kind === "principle" ? "principle" : (f.kind === "playbook" ? "playbook" : "dynamic"),
        relPath: f.relPath,
        absPath: f.absPath,
        description: meta.description,
        koSignals: [],
        enSignals: [...new Set([f.id, f.id.replace(/^playbooks\//, ""), ...autoKw])],
        pairsWith: [],
        avoidWhen: "미등록 신규 항목(명시 요청 시에만 실행, pstack-router 유지보수 절차로 정식 편입 권장)",
        antigravityNotes: "기본 내장 작업자(self/research)만 사용",
        whyDesigned: meta.description || "신규 추가된 pstack 항목(원문 열람 필요)",
        advantage: "최신 pstack 확장 절차 활용",
        keyGate: "원문 전체 열람 후 절차 준수",
        dynamic: true,
      };
    }
  }
  const removedIds = Object.keys(CURATED_PSTACK_CATALOG).filter((id) => !presentIds.has(id)).sort();
  return {
    schemaVersion: 2,
    pstackRoot,
    pstackVersion: scan.pstackVersion,
    fingerprint: scan.fingerprint,
    totalCount: scan.files.length,
    baselineCount: PSTACK_CATALOG_BASELINE_COUNT,
    addedIds: addedIds.sort(),
    removedIds,
    entries,
    updatedAt: new Date().toISOString(),
  };
}

function resolveCacheDir(dataDir, env = process.env) {
  const base = resolve(dataDir || defaultDataDir(env));
  return join(base, "pstack-router");
}

function resolveCachePath(dataDir, env = process.env) {
  return join(resolveCacheDir(dataDir, env), "live-catalog.json");
}

export function loadLivePstackCatalog(opts = {}) {
  const env = opts.env ?? process.env;
  const pstackRoot = discoverPstackRoot(env, opts);
  if (!pstackRoot) {
    return { installed: false, bundled: false, pstackRoot: null, pstackVersion: null, fingerprint: null, entries: {}, addedIds: [], removedIds: [], totalCount: 0, cacheHit: false, versionDrifted: false };
  }
  const bundled = isBundledPstackRoot(pstackRoot);
  const scan = scanPstackFiles(pstackRoot);
  const cacheDir = resolveCacheDir(opts.dataDir, env);
  const cachePath = resolveCachePath(opts.dataDir, env);
  const cacheSafe = !hasUnsafePathSymlink(cacheDir) && !hasUnsafePathSymlink(cachePath);
  if (!opts.forceRefresh && cacheSafe && existsSync(cachePath)) {
    const cached = readJsonSafe(cachePath, null);
    if (
      cached && cached.schemaVersion === 2
      && cached.pstackRoot === pstackRoot
      && cached.fingerprint === scan.fingerprint
      && cached.entries && typeof cached.entries === "object" && !Array.isArray(cached.entries)
      && Array.isArray(cached.addedIds) && Array.isArray(cached.removedIds)
    ) {
      return {
        installed: true,
        bundled,
        ...cached,
        cacheHit: true,
        versionDrifted: cached.addedIds.length > 0 || cached.removedIds.length > 0,
      };
    }
  }
  const built = buildLiveCatalogData(pstackRoot, scan);
  if (cacheSafe) {
    try {
      ensureDir(cacheDir, 0o700);
      if (!hasUnsafePathSymlink(cacheDir) && !hasUnsafePathSymlink(cachePath)) {
        writeJsonAtomic(cachePath, built, 0o600);
      }
    } catch {}
  }
  return {
    installed: true,
    bundled,
    ...built,
    cacheHit: false,
    versionDrifted: built.addedIds.length > 0 || built.removedIds.length > 0,
  };
}

export function inspectPstackHealth(opts = {}) {
  const env = opts.env ?? process.env;
  const catalog = loadLivePstackCatalog({ ...opts, forceRefresh: Boolean(opts.forceRefresh) });
  if (!catalog.installed) {
    return { installed: false, bundled: false, ok: true, summary: "pstack 미설치(자동 스킵 상태)" };
  }
  const home = resolve(env?.HOME?.trim() || homedir());
  const homePlaybooksDir = join(home, ".agents", "playbooks");
  const missingAgentDocs = [];
  const expectedDocs = [
    join(catalog.pstackRoot, "skills", "poteto-mode", "SKILL.md"),
    join(catalog.pstackRoot, "skills", "poteto-mode", "worker.md"),
    join(catalog.pstackRoot, "skills", "poteto-mode", "references", "agy-tools.md"),
    join(catalog.pstackRoot, "skills", "poteto-mode", "references", "agents", "comment-sicko.md"),
    join(catalog.pstackRoot, "skills", "thermo-nuclear-review", "SKILL.md"),
    join(catalog.pstackRoot, "skills", "thermo-nuclear-code-quality-review", "SKILL.md"),
  ];
  for (const doc of expectedDocs) {
    if (!existsSync(doc) || hasUnsafePathSymlink(doc)) missingAgentDocs.push(doc);
  }
  return {
    installed: true,
    bundled: Boolean(catalog.bundled),
    ok: catalog.addedIds.length === 0 && catalog.removedIds.length === 0 && missingAgentDocs.length === 0,
    pstackRoot: catalog.pstackRoot,
    pstackVersion: catalog.pstackVersion,
    fingerprint: catalog.fingerprint,
    totalCount: catalog.totalCount,
    baselineCount: catalog.baselineCount,
    addedIds: catalog.addedIds,
    removedIds: catalog.removedIds,
    missingAgentDocs,
    homePlaybooksPresent: existsSync(homePlaybooksDir),
    summary: `pstack v${catalog.pstackVersion} (${catalog.totalCount}개, 지문 ${catalog.fingerprint}, 추가 ${catalog.addedIds.length}건, 제거 ${catalog.removedIds.length}건)`,
  };
}
