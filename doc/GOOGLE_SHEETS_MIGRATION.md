# Google Sheets (Apps Script) 데이터베이스 전환 가이드 및 로드맵

작성일 2026-12-04
대상 Minions Bid (소규모 커뮤니티 운영용 Google Sheets + Apps Script 백엔드 전환)

---

## 1. 전환 로드맵 개요

Firebase(Firestore + RTDB) 의존도를 단계적으로 줄이고, 운영자가 Google Sheets에서 직접 데이터를 확인·관리할 수 있도록 두 단계로 나누어 전환한다.

| 단계 | 대상 도메인 | 상태 | 저장소 구조 |
|---|---|---|---|
| **1단계** | **일정 관리 · 명예의 전당** (`league_schedules`, `match_days`, `deeplol_participants`, `hall_of_fame`, `auction_archives`) | **구현 완료** | Next.js Server Actions / API Route → Google Apps Script Web App → Google Sheets |
| **2단계** | **실시간 경매** (`rooms`, `teams`, `players`, `bids`, `sealed_bid_submissions`) | **추후 예정** | 클라이언트 1~1.5초 폴링 + Next.js 프록시 → Apps Script (`LockService` + `CacheService`) → Google Sheets |

---

## 2. 1단계 구현 상세 — 일정 관리 · 명예의 전당

### 2.1 동작 방식 및 환경 변수 전환

기존 Firebase 경로와 하위 호환을 유지하면서, 환경 변수 설정만으로 Google Sheets 백엔드를 활성화할 수 있다.

| 환경 변수 | 설명 | 기본값 |
|---|---|---|
| `GOOGLE_SHEETS_APPS_SCRIPT_URL` | 배포한 Apps Script 웹 앱 URL (`https://script.google.com/macros/s/.../exec`) | 미설정 |
| `GOOGLE_SHEETS_APPS_SCRIPT_TOKEN` | Apps Script `Script Properties`의 `API_TOKEN`과 일치시키는 공유 시크릿 토큰 (권장) | 미설정 |
| `GOOGLE_SHEETS_BACKEND_MODE` | `auto` / `apps_script` / `firestore` 중 선택 (`auto`는 URL이 설정되면 자동으로 Sheets 사용) | `auto` |
| `GOOGLE_SHEETS_APPS_SCRIPT_TIMEOUT_MS` | Apps Script 호출 타임아웃(ms, 1000~60000) | `15000` |

### 2.2 1단계 하이브리드 아카이브 연동

2단계(경매 전환) 전까지는 실시간 경매가 계속 Firebase Firestore에서 실행되며, 종료된 경매 기록이 Firestore `auction_archives`에 저장된다. 1단계에서는 두 가지 운영 모드를 모두 지원한다.

- **하이브리드 모드 (경매=Firebase, 일정·명예의 전당=Google Sheets)**
  - `hall_of_fame`, `league_schedules`, `match_days`, `deeplol_participants`는 100% Google Sheets에 저장된다.
  - `auction_archives` 조회 시 Google Sheets `auction_archives` 탭을 우선 조회하고, Firebase Admin 환경 변수가 설정되어 있으면 Firestore `auction_archives`를 자동 병합한다.
  - 명예의 전당 등록, 아카이브 팀 배정 확정(`updateAuctionArchiveTeamAssignment`), 일정 생성 시 Firestore 아카이브도 그대로 선택·연결할 수 있다.
- **순수 Sheets 모드 (Firebase 미설정)**
  - Firebase Admin 환경 변수가 없어도 오류 없이 동작하며, Google Sheets의 `auction_archives` 탭만으로 일정 생성과 명예의 전당 등록을 수행할 수 있다.

### 2.3 1단계 시트 탭 스키마

`scripts/apps-script/Code.gs`의 `initializeSheets()`를 최초 1회 실행하면 아래 5개 탭과 헤더가 자동 생성된다.

1. **`hall_of_fame`**
   - `id`, `archive_id`, `room_id`, `season_name`, `season_label`, `winning_team_name`, `winning_team_leader`, `winning_team_players_json`, `won_at`, `registered_at`
   - `id`는 `archive:{archiveId}` 또는 `schedule:{scheduleId}` 규칙을 유지하며, `LockService` 내부에서 `id`와 `archive_id` 중복을 모두 차단한다.
2. **`league_schedules`**
   - `id`, `name`, `linked_auction_id`, `linked_league_name`, `roster_source_type`, `roster_source_id`, `starts_at`, `ends_at`, `notes`, `status`, `completed_at`, `champion_team_name`, `deeplol_tournament_name`, `deeplol_member_puu_ids_json`, `deeplol_platform_id`, `deeplol_page_size`, `deeplol_max_attempts`, `deeplol_lock_lease_seconds`, `created_at`, `updated_at`
3. **`match_days`**
   - `id` (`{scheduleId}::{dateKey}`), `schedule_id`, `date_key`, `matches_json`, `revision`, `updated_at`, `memos_json`
   - 기존 `match_days.matches[]` 배열 구조와 `revision` 낙관적 충돌 검사를 그대로 유지하며, 달력 시트에서 가져온 날짜별 일정 메모를 `memos_json`에 함께 저장한다.
4. **`deeplol_participants`**
   - `id` (`{scheduleId}::{encodeURIComponent(puuId)}`), `schedule_id`, `puu_id`, `riot_name`, `riot_tag`, `team_id`, `team_name`, `position`, `status`, `updated_at`
5. **`auction_archives`**
   - `id`, `room_id`, `room_name`, `schedule_id`, `schedule_name`, `linked_auction_id`, `linked_league_name`, `room_created_at`, `closed_at`, `team_assignment_json`, `result_snapshot_json`

### 2.4 수기 달력 시트 불러오기 (매치업 + 일정 메모)

운영자가 별도 시트 탭(예 `2026_가을야구`)에 요일 달력 표 형태로 일정을 수기 작성하면, 일정 관리 화면의 **구글 시트 달력 불러오기** 버튼으로 한 번에 반영할 수 있다.

- **인식 규칙**
  - 요일 헤더(`일 | 월 | 화 | 수 | 목 | 금 | 토`) 행을 자동 탐지하고, 바로 왼쪽 열(`정규 1주차`, `가을 야구` 등)을 주차 라벨(`stageLabel`)로 읽는다.
  - 날짜 행(`9/27`, `28`, `10/1`, `11/1`, `3 개천절` 등)을 연속 추적해 `YYYY-MM-DD`로 변환하며, `getDisplayValues()`를 사용해 UTC/KST 타임존 하루 밀림을 방지한다.
  - 매치업 셀(`1 vs 5`, `20:00 1 vs 5`, `1팀 vs 5팀`, 또는 로스터 팀명 `A팀 vs B팀`)은 연결된 아카이브의 확정 팀 배정(`assigned_team_id` 1~8번)을 참조해 실제 팀 이름으로 자동 치환한다.
  - 가로 병합 셀(`참가신청 · 9.30 ~ 10.2`, `자율 스크림 · 팀별 합 맞추기`)과 일반/플레이오프 텍스트(`리그 공지`, `정모`, `준PO / 패자진영 1위 vs 2위`, 공휴일 등)는 날짜별 `memos[]`로 가져와 달력 칸과 선택 날짜 상세 박스에 함께 표시한다.
  - 같은 날짜에 이미 경기 결과가 입력된 매치업이 있다면 다시 불러와도 기존 세트 스코어와 승패 결과를 보존한다.

### 2.5 Apps Script 배포 절차

1. Google Sheets 새 문서를 생성한다.
2. 상단 메뉴 **확장 프로그램 → Apps Script**를 연다.
3. 프로젝트의 `scripts/apps-script/Code.gs` 전체 내용을 복사해 붙여넣고 저장한다.
4. Apps Script 편집기에서 `initializeSheets` 함수를 선택해 1회 실행하고 시트 접근 권한을 승인한다.
5. **프로젝트 설정 → 스크립트 속성**에 다음 항목을 추가한다.
   - `API_TOKEN` — 충분히 긴 임의 문자열 (선택 사항이지만 외부 호출 차단을 위해 강력 권장)
   - `SPREADSHEET_ID` — 스프레드시트 URL의 문서 ID (바인딩된 스크립트에서는 생략 가능)
6. **배포 → 새 배포 → 유형 웹 앱**으로 배포한다.
   - 다음 사용자 권한으로 실행 — **나(Me)**
   - 액세스 권한이 있는 사용자 — **모든 사용자(Anyone)** (Next.js 서버가 `API_TOKEN`을 담아 호출)
7. 발급된 웹 앱 URL을 `.env.local` 또는 배포 환경 변수(`GOOGLE_SHEETS_APPS_SCRIPT_URL`, `GOOGLE_SHEETS_APPS_SCRIPT_TOKEN`)에 등록한다.

### 2.6 1단계 변경 코드 목록

- `src/lib/googleSheetsClient.ts` — Apps Script HTTP 통신 클라이언트, 타임아웃/오류 처리, 백엔드 모드 판별
- `src/features/hall-of-fame/api/hallOfFameSheetsRepository.ts` — 명예의 전당·아카이브 Apps Script 저장소
- `src/features/schedules/api/scheduleSheetsRepository.ts` — 리그 일정·경기일·달력 시트 조회·Deeplol 참가자 Apps Script 저장소
- `src/features/schedules/utils/calendarSheetParser.ts` — 수기 달력 표(요일 헤더·병합 셀·`1 vs 5` 매치업·메모) 파서
- `src/features/hall-of-fame/api/hallOfFameActions.ts` — 명예의 전당 서버 액션에 Sheets 백엔드 분기 추가
- `src/features/schedules/api/scheduleActions.ts` — 일정 관리 서버 액션 Sheets 분기 및 `listAvailableCalendarSheets` / `importCalendarSheetToSchedule` 추가
- `src/components/ScheduleCalendar.tsx`, `src/components/LeagueScheduleManager.tsx` — 시트 달력 불러오기 버튼 UI 및 달력·상세 메모 표시 추가
- `src/app/api/league-schedules/[scheduleId]/deeplol/participants/route.ts` — Deeplol 참가자 API 라우트 Sheets 분기 추가
- `scripts/apps-script/Code.gs` — Google Sheets Apps Script 웹 앱 서버 구현

> 참고 — 배치 동기화 스크립트인 `src/features/deeplol/deeplolSync.ts`는 현재 Firestore 기반 락/집계를 유지한다. Deeplol 자동 매치 동기화까지 Sheets로 이전할 필요가 생기면 별도 후속 작업으로 분리한다.

---

## 3. 2단계(추후 예정) — 실시간 경매 Google Sheets + Apps Script 전환 계획

### 3.1 운영 전제 및 목표

- **대상 규모** — 소규모 커뮤니티 경매 (약 4~16명 동시 참여)
- **허용 지연** — 입찰 및 화면 동기화 기준 1~2초 내외 딜레이 허용
- **핵심 요구** — 복잡한 보안 규칙·초저지연 푸시·분산 트랜잭션 대신 **동시 입찰 충돌 방지(정확한 최고가·잔액·낙찰 판정)** 에 집중

### 3.2 동시 입찰 및 폴링 설계 전략

1. **동시 입찰 직렬화 (`LockService`)**
   - 모든 경매 상태 변경 요청(`auction:bid`, `auction:start`, `auction:award`, `auction:unsold`, `auction:sealedSubmit` 등)은 `LockService.getScriptLock().waitLock(8000)` 내부에서 1건씩 순차 처리한다.
   - 락 안에서 최신 `rooms` 행을 읽고 `현재 상태 == IN_PROGRESS`, `현재 선수 일치`, `입찰가 > active_bid.amount`, `팀 잔여 포인트 >= 입찰가`, `now <= timer_ends_at`을 검증한 뒤 `auction_revision`을 +1 증가시킨다.
   - 동시 입찰 중 늦게 락을 획득한 요청은 즉시 거부 응답을 반환해 중복 입찰·포인트 초과를 원천 차단한다.

2. **폴링 부하 및 동시 실행(30개) 한도 방어 (`CacheService`)**
   - Apps Script 웹 앱은 동시 실행 30개 제한이 있으므로, 폴링(`rooms:state`)이 매번 시트를 직접 스캔하면 병목이 발생한다.
   - 쓰기 요청이 완료될 때마다 해당 방의 최신 상태 JSON 스냅샷(`room`, `teams`, `players`, `recentLogs`, `revision`)을 `CacheService.getScriptCache()`에 즉시 갱신한다(단건 100KB 제한 내, 방 1개 상태는 보통 5~15KB).
   - 클라이언트는 Next.js API Route(`/api/rooms/[id]/state`)를 **1~1.5초 간격**으로 폴링하고, `CacheService`에서 100~200ms 내에 스냅샷을 반환한다. `revision`이 이전과 같으면 클라이언트 스토어 갱신을 건너뛴다.

3. **입찰 핫패스 쓰기 최소화 및 타이머 연장**
   - 공개 입찰(`auction:bid`) 시에는 `rooms` 탭 1행 갱신 + `bids` 탭 1행 append만 수행하고, `teams`/`players` 갱신은 낙찰/유찰 시점에만 수행해 쓰기 지연을 0.5~1초대로 유지한다.
   - 1~2초 폴링 딜레이로 인한 마감 직전 입찰 손실을 줄이기 위해, **남은 시간이 일정 초(예 5~10초) 미만일 때 입찰이 들어오면 `timer_ends_at`을 자동 연장**하는 규칙을 유지한다.

4. **비공개 입찰 (Sealed Bid) 지원**
   - 비공개 입찰은 팀당 라운드별 1회 제출이므로 Sheets 쓰기 부하가 공개 입찰보다 훨씬 낮다.
   - 제출 금액은 `sealed_bid_submissions` 탭에 저장하되, `rooms:state` 폴링 응답에는 라운드가 `REVEALED` 단계가 되기 전까지 금액과 제출 여부를 포함하지 않는다.

### 3.3 2단계 추가 시트 탭 스키마 초안

1. **`rooms`**
   - `id`, `name`, `status`, `auction_mode`, `bid_increment`, `captain_mode`, `current_player_id`, `active_bid_json`, `timer_ends_at`, `sealed_bid_json`, `lottery_player_id`, `auction_revision`, `organizer_token`, `team_assignment_json`, `created_at`, `updated_at`
2. **`teams`**
   - `id`, `room_id`, `name`, `leader_name`, `leader_position`, `point_balance`, `leader_token`, `order_index`
3. **`players`**
   - `id`, `room_id`, `name`, `tier`, `main_position`, `sub_position`, `desired_team`, `status`, `team_id`, `sold_price`, `order_index`
4. **`bids`** (append 전용 입찰 로그)
   - `id`, `room_id`, `player_id`, `team_id`, `team_name`, `amount`, `revision`, `created_at`
5. **`sealed_bid_submissions`**
   - `id` (`{roomId}::{roundId}::{teamId}`), `room_id`, `round_id`, `team_id`, `amount`, `submitted_at`

### 3.4 2단계 Apps Script 액션 초안

- **읽기 (`CacheService` 우선)**
  - `rooms:state` — 방 메타, 팀, 선수, 최근 시스템 로그, 현재 `auction_revision` 반환
- **쓰기 (`LockService` 직렬화)**
  - `rooms:create` — 방·팀·선수 일괄 생성 및 역할 토큰 발급
  - `auction:draw` / `auction:closeLottery` — 다음 선수 추첨 및 추첨 오버레이 종료
  - `auction:start` / `auction:pause` / `auction:resume` — 경매 시작, 수동 일시정지, 재개
  - `auction:bid` — 공개 입찰 직렬화 검증 및 기록
  - `auction:award` / `auction:unsold` / `auction:draftAssign` / `auction:reAuction` — 낙찰, 유찰, 수동 배정, 재경매
  - `auction:sealedSubmit` / `auction:sealedLock` / `auction:sealedReveal` / `auction:sealedAward` — 비공개 입찰 전체 흐름
  - `rooms:saveTeamAssignment` / `rooms:closeAndArchive` — 최종 팀 배정 확정 및 `auction_archives` 탭에 직접 저장

### 3.5 2단계 단순화 및 제거 대상

- **실시간 채팅 제거(또는 축소)** — 채팅 쓰기가 입찰과 `LockService` 경합을 일으키지 않도록 일반 채팅을 제거하고, 경매 이벤트 기반 시스템 로그(`입찰/낙찰/유찰`)만 표시하는 방향을 권장한다.
- **팀장 이탈 자동 일시정지 제거** — RTDB `onDisconnect()` 기반 [usePresence.ts](../src/features/auction/hooks/usePresence.ts)와 [useAuctionPresenceGuard.ts](../src/features/auction/hooks/useAuctionPresenceGuard.ts)는 제거하고, 주최자의 **수동 일시정지/재개**로 대체한다.
- **Direct Bid 및 Socket.IO 경로 제거** — [placeBidClient.ts](../src/features/auction/api/placeBidClient.ts)와 `src/features/auction/socket/` 경로를 제거하고 단일 서버 액션/API 경로로 통일한다.
- **실시간 구독 → 폴링 교체** — [useAuctionRealtime.ts](../src/features/auction/hooks/useAuctionRealtime.ts)의 Firestore `onSnapshot` / RTDB 리스너를 1~1.5초 주기 폴링 훅으로 교체한다.

### 3.6 2단계 전환 대상 파일 및 검증 체크리스트

- **주요 수정 대상**
  - `scripts/apps-script/Code.gs` (2단계 시트 스키마 및 경매 액션 추가)
  - `src/features/auction/hooks/useAuctionRealtime.ts`
  - `src/features/auction/api/roomActions.ts`
  - `src/features/auction/api/auctionFlowActions.ts`
  - `src/features/auction/api/auctionBidActions.ts`
  - `src/features/auction/api/auctionDrawActions.ts`
  - `src/features/auction/api/auctionLifecycleActions.ts`
  - `src/features/auction/api/auctionSealedBidActions.ts`
  - `src/features/auction/api/teamAssignmentActions.ts`
  - `src/app/room/[id]/RoomClient.tsx`
- **전환 후 필수 검증 항목**
  - 동일 시점 다수 팀장 동시 입찰 시 1건만 수락되고 `auction_revision`이 단조 증가하는지 확인
  - 8~16명 동시 폴링 시 `CacheService` 적중률과 응답 지연(1~2초 이내 수렴) 확인
  - 타이머 만료 복구 및 마감 직전 입찰 연장 동작 확인
  - 비공개 입찰 제출 중 타 클라이언트에 금액·제출 여부가 노출되지 않는지 확인
  - 경매 종료 → `auction_archives` 저장 → 1단계 일정 생성·명예의 전당 등록까지 Firebase 없이 단일 시트로 완결되는지 확인
