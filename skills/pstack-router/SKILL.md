---
name: pstack-router
description: pstack의 모든 스킬·플레이북·원칙을 확정된 작업 헌법으로 삼아, 매 요청을 6축으로 분해·재조립해 각 각본의 설계 의도와 공학적 이점에 맞게 적재적소 자동 연결하고, pstack 버전 업데이트에 맞춰 지속적 유지보수·동기화를 수행하는 hstack 내장 스킬.
---

# pstack 헌법 기반 자동 연결 및 버전 유지보수 스킬

`hstack`은 설치된 `pstack`의 모든 스킬·플레이북·원칙을 확정된 엔지니어링 헌법으로 전제한다. 사용자가 `/poteto-mode`나 개별 스킬 이름을 일일이 입력하지 않아도, 매 요청에서 어떤 실패 모드가 숨어 있는지 6축으로 분해·재조립해 가장 큰 품질·안전·속도 이점을 내는 각본과 도구를 적재적소에 자동 투입한다.

## 1. 왜 pstack 각본을 헌법으로 따르는가 (핵심 설계 의도와 기대효과)

일반 즉흥 코딩은 "바로 코드 수정 → 컴파일 확인 → 끝"으로 흐르다 아래 7대 실패에 빠진다. `pstack`의 각본과 도구는 이 7대 실패를 절차 자체로 봉쇄하기 위해 설계되었다.

| 흔한 코딩 실패 | pstack 헌법 해법 | 작업 수행 시 얻는 실질 이점과 기대효과 |
| :--- | :--- | :--- |
| 원인 모른 채 방어 코드 1줄 덧대기 → 재발 | `playbooks/bug-fix` + `tdd` + `principle-fix-root-causes` + `principle-attack-the-premise` | 직접 재현과 런타임 원인 확정, 실패 테스트 선행, 동일 표면 재검증으로 재발과 땜질 부채를 근절. 2회 연속 실패 시 틀린 전제부터 뒤집어 삽질을 즉시 종료 |
| 데이터 구조 없이 코딩 착수 → 중간에 꼬임 | `playbooks/feature` + `architect` + `principle-foundational-thinking` + `principle-model-the-domain` | 2개 설계안 대조, 상태 머신·타입 모델 선행, 처리량 체크포인트와 격리 구현으로 재작업과 구조 붕괴를 예방 |
| 방향 미정 상태에서 본 코드 구현 → 전면 폐기 | `playbooks/prototype` / `arena` + `principle-exhaust-the-design-space` | 버리는 격리 시안이나 경쟁 후보 비교·장점 접목으로 잘못된 형태 고착을 1/10 비용으로 회피 |
| 리팩터링 중 몰래 동작 파손·복잡도 증가 | `playbooks/refactoring` + `principle-subtract-before-you-add` + `principle-minimize-reader-load` | 사전 동작 핀 고정(특성화 테스트), 구 API 단일 웨이브 삭제, 인지 부하 미개선 시 전체 원복 게이트로 "진짜 단순화 + 0회귀" 보장 |
| 눈대중 최적화·가짜 벤치마크 착시 | `playbooks/perf-issue` / `hillclimb` + `benchmark-checklist` + `principle-explain-the-number` | 7대 수치 검문과 7대 성능 만트라(1. 하지 마라 → 2. 캐싱 → ... → 7. 알고리즘) 순서 적용, 1변경=1측정=keep/revert로 최소 수정으로 최대 체감 속도 향상 |
| grep만 보고 "괜찮을 것" 추측 → 하류 장애 | `blast-radius` + `interrogate` + `why` | 3홉 하류·계약 파급 추적, 핵심 안전 전제 1개의 실제 실행 증명, 과거 기록(why) 확인으로 숨은 회귀 차단 |
| 대형 작업 문맥 오염·스택 파괴·유실 | `playbooks/multi-phase-plan`, `babysit`, `shipping`, `pause-safely`, `worktree-cleanup`, `show-me-your-work` | 구현 전 계획서 고정, 토폴로지 불변 PR 관리, patch-id 검증 착륙, read-back 인계, 미저장 파일 전수 보호로 대형 사고 원천 봉쇄 |

## 2. 6축 의도 분해 → 재조립 → 적재적소 라우팅

`PreInvocation` 훅(`scripts/pstack/router.mjs`)이 매 비사소 요청마다 6축 분해 결과와 1차 후보 제안·이점·핵심 관문을 2~3줄로 제시한다. 훅의 출력은 강제 명령이 아닌 1차 후보 제안이므로, 모델이 전체 문맥(부정·조건·세부 제약)을 읽고 최종 채택 여부를 결정한다.

- **부정절 우선 제거**: 입력을 NFC로 맞춘 뒤 "~하지 말고", "~말고", "~없이", "~금지", "don't/do not/never/without ..." 절을 목적어까지 통째로 지운 문장으로 목표·고위험·명시 호출을 판정한다.
- **수정과 읽기 전용 구분**: 지운 뒤 남은 문장에 편집 동사(고쳐, 수정해, 구현해, 바꿔, 개선해, 만들어, fix, implement, change 등)가 있으면 수정 요청이다. 편집 동사가 없고 "원인만 알려줘", "읽기 전용" 같은 한정 표현이나 대상 없는 수정 금지("고치지 말고", "코드는 건드리지 말고")가 있을 때만 읽기 전용이다. 대상이 있는 금지("테스트 파일은 건드리지 말고")는 `사용자 금지 범위 유지` 제약으로 전달한다.
- **커밋 금지**: 지운 절에 커밋·푸시가 들어 있으면 커밋 금지로 보고, 각본 관문의 커밋 단계 문구를 숨긴다. 프로토타입은 "버리는 격리 시안 전용(본 코드 수정·커밋·푸시 금지)", arena와 "영향 범위 확인하고 바꿔줘"처럼 변경을 함께 요청한 경우는 수정 요청으로 다룬다.
- **명시 호출**: `/이름` 또는 `pstack:이름` 접두어만 명시 요청이다. 붙여넣은 글 속 맨 이름이나 백틱 이름은 명시 요청이 아니며, 백그라운드 작업 완료 보고(`<task-notification>`)는 라우팅하지 않는다.

1. **6축 분해**: ① 진짜 목표, ② 작업 규모·가역성, ③ 겉 동작 변화 여부, ④ 불확실성 종류(원인/설계/파급/반복실패/수치), ⑤ 검증 표면(UI/CLI/TS/문서/정형검증), ⑥ 마무리 형태(읽기전용/계획만/커밋금지/수정/명시 PR).
2. **헌법 준수 원칙**:
   - 단순 질문이나 1파일 자명한 소수정은 `poteto-mode` 헌법 자체의 예외대로 바로 처리·검증한다.
   - 비사소한 작업은 모델이 최종 채택한 **각본 최대 1개 + 보조 실행 도구 최대 2개 + 판단 원칙 최대 3개**의 실제 원문을 호스트 읽기 도구로 읽고, 핵심 관문(재현, 핀 고정, 기준선 측정, 설계 스케치, 실물 검증)을 빠뜨리지 않고 수행한다.
   - 유사 도구가 겹칠 때는 `playbooks/babysit` > `skills/babysit`, `runtime-forensics`(라이브 계측) vs `trace-forensics`(기수집 파일), `perf-issue`(단발) vs `hillclimb`(목표치 반복), `prototype`(방향 탐색) vs `feature`(확정 구현) vs `visual-parity`(픽셀 100% 일치), `arena`(동일 과제 경쟁·접목) vs `swarm`(독립 조각 분할 병렬) 경계를 엄수한다.
3. **호스트·사용자 규칙 조화(헌법 본질 100% 보존)**:
   - **Antigravity 1배 내장 작업자 + Gemini 4 역할별 자동 배차**: `hstack`의 `pre-tool-gate.mjs`가 Antigravity에서 `define_subagent`를 차단하고, 실제 에이전트 문서의 도구 권한(`tools`·`commandExecutionPolicy`)을 읽어 쓰기·셸이 필요한 작업자는 `self`, 순수 읽기 작업자는 `research`로 안전 자동 변환한다. `"agyModelRouting": "gemini4"` 활성화 시 역할·난이도에 따라 `Gemini Neon (XHigh)`(심층 버그·사전 반론·독립 감사), `Gemini Carbon (High)`(아키텍처·영향 반경·품질 감사), `Gemini Neon (High)`(풀스택 구현·리팩터링·성능), `Gemini Helium (High)`(고속 탐색·주석 정리) 및 3인 교차 패널(`Carbon High`/`Neon High`/`Neon XHigh`)을 자동 배차한다. 하위 격리 작업자는 직접 `git push`나 PR 오픈을 하지 않고 결과만 부모에게 반환한다.
   - **일심동체 내장 코어 및 호스트별 맞춤 경로·도구명**: `hstack/pstack/` 내장 일심동체 코어를 우선 사용하고, Antigravity·Claude Code·Pi 각 호스트의 표준 도구명(`read_file`/`Read`/`read`)을 분리 적용한다.
   - **화면·응답·마무리 규칙**: 읽기 전용·계획만·커밋 금지 요청에서는 절대 코드 수정·커밋·푸시를 하지 않으며, 실제 수정 완료 시 현재 호스트·사용자의 커밋 정책을 따른다. Antigravity `update_steps`는 자연스러운 한국어로만 쓰고, 최종 응답에 내부 도구명·원칙명을 불필요하게 노출하지 않는다.
   - **봉인 및 감사 조화**: `.hstack/seal.json` 일치는 "마지막 기록 이후 변경 없음" 사실만 표시하며, 사용자가 요청한 감사나 실제 실행 재현(Red) 결함 탐색을 막지 않는다. `ham-auditor`가 이미 수행한 독립 감사 위에 `thermos`를 중복 기동하지 않는다.

## 3. pstack 버전 업데이트 지속적 유지보수 절차

`pstack`이 새 버전으로 업데이트되어 스킬이나 플레이북이 추가·삭제·수정되면:

1. **런타임 자동 무중단 적응**: `scripts/pstack/catalog.mjs`가 매번 `pstack` 버전과 파일 지문을 자동 비교해 삭제된 항목은 즉시 제외(죽은 경로 차단)하고, 신규 항목은 원문 frontmatter/요약을 파싱해 안전한 `explicit` 기본 등급으로 자동 편입한다. 요청 목표의 기준 각본 파일이 사라졌으면 라우터가 원칙 제안을 유지한 채 `[pstack 각본 누락]` 줄로 사라진 각본과 새로 생긴 각본을 알린다.
2. **원조 최신판 원클릭 흡수 및 정밀 진단 CLI 실행**:
   ```sh
   node <hstack-plugin>/scripts/mcp/server.mjs --cli pstack pull-upstream --cwd .
   node <hstack-plugin>/scripts/mcp/server.mjs --cli pstack status --cwd .
   node <hstack-plugin>/scripts/mcp/server.mjs --cli pstack sync --cwd .
   ```
3. **신규·변경 항목 헌법 큐레이션**:
   - `addedIds`로 보고된 새 스킬·플레이북 원문을 끝까지 읽고 `whyDesigned`(설계 의도), `advantage`(일반 코딩 대비 이점), `keyGate`(생략 불가 관문), `tier`, `koSignals`/`enSignals`, `avoidWhen`을 `scripts/pstack/catalog.mjs`에 정식 반영한다.
   - `removedIds`는 사전과 참조 문서에서 제거하고, `homePlaybooksCheck`에서 `~/.agents/playbooks/` 앵커 이탈이 감지되면 최신 문구에 맞춰 갱신한다.
4. **동기화 검증**: `node test/tiers.mjs fast`와 `--cli pstack status` 통과를 확인하고 변경을 커밋·푸시한다.
