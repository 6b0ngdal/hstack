# hstack

[English](README.md)

## 개요

`hstack`은 Antigravity CLI, Claude Code, Pi(1.10.0 검증) 세 호스트에서 작동하는 외부 의존성 0개의 한국어 기반 거버넌스 플러그인(Node.js 18+ ESM)이다. 실제 파일·명령 원장과 완료 보고를 대조하고, 검증 시점 `git write-tree` 지문을 영수증에 결속하며, 고위험 편집 사전 검토·독립 감사·호스트 간 핸드오프·`.hstack/seal.json`(Tree-Hash Epoch Seal) 무변경 즉시 수렴을 한 체계로 통합한다.

## 아키텍처

| 계층 | 경로 | 역할 |
| --- | --- | --- |
| 코어 | `scripts/core/{io,guard}.mjs`, `scripts/host/{host,pi-transcript}.mjs` | 원자 I/O, 심링크·잠금 방어, 비동기 프로세스 그룹 실행기, 한국어 사고-담화 브리지(복사용 지시문 코드 블록 면제, `proseMode`), 3대 호스트 정규화(Antigravity·Claude·Pi), Pi 세션 디코더, 1회용 MCP 토큰 |
| 거버넌스 | `scripts/governance/{constants,builtin-subagent,fact-ledger,tree-receipt,decide-gate,handoff-store,native-harness}.mjs` | Antigravity 4배 과금 방지 1배 내장 작업자 가드(커스텀 차단+지침 자동 변환), 쉘 명령 분류기, 증분 트랜스크립트 원장, 작업 트리 지문·GC, R1~R9 게이트, 공유 핸드오프 스토어, `genius-harness` 브리지 |
| pstack 라우터 | `scripts/pstack/{catalog,router,sync}.mjs`, `skills/pstack-router/SKILL.md` | 설치된 pstack 전체 스킬·플레이북·원칙 대상 6축 의도 분해·헌법 이점 기반 자동 라우팅, pstack 버전 업데이트 실시간 자동 적응, CLI `pstack status|sync|route|catalog` |
| 훅 & 서버 | `pi/index.js`, `scripts/hooks/{entry,claude,pi,pi-agent}.mjs`, `scripts/{session-start,prompt-router,pre-tool-use,pre-tool-gate,post-invocation,stop,setup}.mjs`, `scripts/mcp/server.mjs` | Antigravity 5종·Claude Code 4종 훅·Pi 프로세스 안 직결 확장(`ham_agent`·pstack 공존), MCP/Pi `verify_completion`·`manage_handoff`·`manage_squad`, CLI `verify|relay|gc|handoff|loop2|pstack|squad` |
| 수렴 엔진 | `scripts/loop2/{scope,evaluator,runner}.mjs`, `.hstack/rules/*.json`, `.hstack/seal.json` | Tree-Hash Epoch Seal(무변경 시 워커 0회 즉시 `converged`), 선언적 불변식 규칙, Shadow Worktree 검증 API(`runLoop2`에 `workerExecutor` 지정 시, `loop2 run` CLI는 점검 전용) |
| 정예 분업 엔진 | `scripts/ulw/{control,review,criteria,router,worktree,runners,library,engine}.mjs`, `skills/squad/SKILL.md` | 5대 모델 파레토 최적 배정, 4대 실행기 세션 이어받기, 엔진 안 단계 상태 기계(`schemaVersion: 2`), 기준표 대조·동적 연장, 실제 diff 심사 작업방·자동 수리, 배경 생존 표지·방향 전환·안전한 취소·완료 알림 |
| 에이전트 & 스킬 | `agents/`, `.claude-plugin/agents/`, `skills/{ham-mode,squad,pstack-router}/SKILL.md`, `rules/AGENTS.md` | 상시 총감독 `ham-mode`·정예 분업 `squad`·자동 연결 `pstack-router` 3종 스킬, 읽기 전용 `ham-auditor`·`ham-challenger`(Antigravity 1배 과금 `research` 포인터), 통합 격리 실행 `ham-agent` |

## 실행 방법

```sh
# Claude Code 마켓플레이스 / Pi 패키지 설치
/plugin install hstack --marketplace 6b0ngdal/hstack
pi install git:github.com/6b0ngdal/hstack

# 감지된 호스트(Antigravity + Claude Code + Pi) 조건부 동기화 설치
node scripts/setup.mjs setup

# 정적 진단(D0~D14) + 실프로세스 종단 진단(L1~L7) + 네이티브·ULW 닥터
node scripts/setup.mjs doctor --live

# 5대 모델 정예 합동 분업 엔진(squad) 실행기·모델 배정 점검 및 그래프 실행 (--cli ham, --cli ulw 별칭 동일 지원)
node scripts/mcp/server.mjs --cli squad runners --cwd .
node scripts/mcp/server.mjs --cli squad plan --cwd . --spec spec.json

# 선언적 불변식 규칙 검사 · 검증 트리 봉인 · 봉인 일치 점검
node scripts/mcp/server.mjs --cli loop2 rules check --cwd .
node scripts/mcp/server.mjs --cli loop2 seal --cwd .
node scripts/mcp/server.mjs --cli loop2 run --cwd .   # 점검 전용(워커 미구동): 봉인과 일치하면 converged, 변경분이 있으면 drifted_unsealed

# 설치된 pstack 버전 동기화 점검 및 캐시 갱신
node scripts/mcp/server.mjs --cli pstack status --cwd .
node scripts/mcp/server.mjs --cli pstack sync --cwd .

# 고밀도 불변식·속성 퍼저·장애 주입 테스트
node test/tiers.mjs fast && node test/tiers.mjs full && node test/tiers.mjs fault
```

## 상시 모드 및 문체 설정 (`.hstack/config.json`)

- `"hamMode": "on"` (기본값): 새 대화 시작(`SessionStart`)과 매 요청에서 `ham-mode` 총감독이 자동으로 켜져 사전 반론(`ham-challenger`), `squad` 5대 모델 분업 또는 단일 직행, 기억 인계(`ham-agent`), 봉인 점검·독립 감사(`ham-auditor`)를 스스로 지휘한다. `"off"` 또는 `HSTACK_HAM_MODE=off`로 끌 수 있다.
- `"pstackRouter": "on"` (기본값): 원조 `cursor/plugins` 최신판(`v0.15.51`)과 `thermos`·7개 git/PR 실전 스킬을 통합한 슬림 내장 코어(`hstack/pstack/`, 총 91개)를 상시 `<skills>` 목록 비대화 없이 품고 매 요청을 6축으로 분해해 자동 연결한다. `node scripts/mcp/server.mjs --cli pstack pull-upstream --cwd .`로 원조 최신 변경분을 자동 흡수하고, `node scripts/setup.mjs setup --absorb-pstack`으로 Antigravity 중복 외부 `pstack` 플러그인을 안전 보관 이동할 수 있다. `"off"` 또는 `HSTACK_PSTACK_ROUTER=off`로 끌 수 있다.
- `"builtinSubagentGuard": "on"` (기본값): Antigravity에서 4배 과금 커스텀 에이전트(`define_subagent`, 플러그인 에이전트 직접 지정)를 차단하고 1배 표준 과금 기본 내장 작업자(`self`/`research`)와 검증된 지침 파일 경로로 자동 변환한다. `"off"` 또는 `HSTACK_BUILTIN_SUBAGENT_GUARD=off`로 끌 수 있다.
- `"agyModelRouting": "gemini4"` (기본값, `"inherit"`/`"off"` 또는 `HSTACK_AGY_MODEL_ROUTING=inherit`로 비활성 가능): Antigravity CLI `v1.6+`에서 메인 Orchestrator 아래 보조 작업원을 작업 성격·난이도에 따라 `Gemini Neon (XHigh)`(심층 버그·사전 반론·독립 감사), `Gemini Carbon (High)`(아키텍처·영향 반경·품질 감사), `Gemini Neon (High)`(풀스택 구현·리팩터링·성능), `Gemini Helium (High)`(고속 탐색·주석 정리), 3인 교차 패널(`Carbon High`/`Neon High`/`Neon XHigh`)로 자동 배차한다. 호출자의 명시 Gemini 4 모델 지정과 `browser`/`image-generator` 전용 모델은 그대로 보존한다.
- `"proseMode": "advisory"` (기본값): 일상 대화 속도를 해치지 않고 `PostInvocation`/Claude `Stop`을 통해 기계 문체·조판 특수기호·직역 어휘·미요청 기술 용어 이탈 시 다음 답변부터 즉시 교정하도록 안내한다.
- `"proseMode": "strict"` (또는 `HSTACK_PROSE_MODE=strict`, 대화 중 "AI 티 없이 사람이 쓴 것처럼 다듬어 줘" 요청): 코드 완료 검증이 모두 끝난 뒤 결정적 기계 지문이 감지되면 턴당 최대 1회만 국소 재작성을 유도한다.
- `"proseMode": "off"`: 문체 점검을 비활성화한다.
- `"squadMode": "off"`: `squad` 모델 호출을 끈다. 전역 `~/.hstack/config.json`, 프로젝트 `.hstack/config.json`, `HSTACK_SQUAD_MODE=off` 가운데 하나라도 끄면 꺼진다. 프로젝트 설정은 끄기만 할 수 있고 다시 켤 수는 없다. 전역 파일은 운영체제 계정의 홈 폴더에서 읽으므로 `HOME`을 바꿔도 위치가 바뀌지 않는다. 잠금은 엔진이 실제로 모델을 부르는 지점(`run`, `start_detached`, `retry`, `amend`, 종합, 심사 관문, 배경 실행)에서 확인하므로 엔진을 직접 불러와도 막힌다. `runners`는 계속 쓸 수 있고, 끄기 전에 띄운 실행을 지켜보고 멈출 수 있도록 `status`, `wait`, `events`, `cancel`, `library list`도 쓸 수 있다. `steer`, 템플릿 변경, 새 작업을 시작하는 동작은 계속 막힌다. 다만 코드 안에서 엔진을 부르며 `env` 객체를 직접 넘기면 다른 전역 설정 파일을 가리키게 할 수 있다. 이는 테스트용 연결 지점이며, 모델 실행 프로그램을 직접 실행하는 것보다 더 많은 권한을 주지는 않는다.
- **추가 `.hstack/config.json` 설정 키**: `"auditMode"`(`"auto" | "always" | "off"`), `"sensitivePaths"`(민감 경로 정규식 목록), `"nativeGate"`(`"auto" | "force" | "off"`), `"nativeVerifyTimeoutMs"`, `"language"`(기본 `"ko"`).
- **훅 로드 실패**: 훅이 hstack 모듈을 불러오지 못하면 Claude `PreToolUse`는 종료 코드 2로 막고, Antigravity 도구 전 훅은 거부한다. Pi는 `read`·`grep`·`find`·`ls`를 뺀 모든 도구를 막는다. 나머지 이벤트는 빈 결과로 지나간다.
- **설정 파일 보호**: 쓰기 도구로는 두 `.hstack/config.json` 어느 쪽도 고칠 수 없다. 셸 명령은 이 파일에 쓰거나 `.hstack` 폴더를 옮기거나 복사하거나 지우면 막힌다. 따옴표로 이름을 쪼개기, 글로브, `~`·`$HOME`, 이 파일을 언급하며 쓰는 인라인 해석기 코드도 막는다. 같은 사용자 권한의 셸은 이 검사가 보지 못하는 방식으로 경로를 만들 수 있으므로, 이 보호는 일반적인 수정을 막을 뿐 격리 장치는 아니다. 이 파일은 사용자가 직접 고친다.
- **감시하는 도구**: 셸 검사는 Claude `Bash`·`PowerShell`·`Monitor`, Antigravity `run_command`·`manage_task` `send_input`, Pi `bash`·`powershell`에 적용된다. `send_input`이 입력을 보내는 셸의 작업 폴더는 알 수 없으므로 상대 경로에 쓰는 입력은 막는다. 읽기 전용 요원은 인계 기록 불러오기·목록 보기와 squad 상태 읽기만 할 수 있다. 읽기 전용 Claude squad 작업자는 `--tools Read,Grep,Glob --strict-mcp-config`로 실행된다.
- **Pi 지원 버전 및 세션 정리**: Pi 완료 게이트는 `agent_before_settle`이 필요하다(Pi 0.87.0 이상, 실물 검증은 1.10.0만). Pi는 확장에 버전을 알려 주지 않으므로, 그 이벤트 없이 끝난 실행이 있으면 점검 없이 끝났다고 한 번 경고한다. 0.80.4보다 오래된 Pi에서는 경고도 나오지 않는다. 사전 차단은 모든 버전에서 유지된다. 비기밀 `squad` 실행의 이어받기 세션은 `state.sessions`에 기록되어 정리할 수 있으며, 기밀 모드에서는 세션을 남기지 않는다.
