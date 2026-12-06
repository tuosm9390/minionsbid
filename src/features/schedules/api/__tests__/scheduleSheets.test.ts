// 일정 관리 서버 액션의 Google Sheets(Apps Script) 모드 동작 검증 단위 테스트

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface ScheduleSheetStore {
  schedules: Map<string, Record<string, unknown>>
  matchDays: Map<string, Record<string, unknown>>
  participants: Map<string, Record<string, unknown>>
  archives: Map<string, Record<string, unknown>>
  hallOfFame: Map<string, Record<string, unknown>>
}

const VALID_CODE = 'admin-secret'

function createMockAppsScriptFetch(store: ScheduleSheetStore) {
  let seq = 1
  return vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      action: string
      payload?: Record<string, unknown>
    }
    const payload = body.payload ?? {}

    if (body.action === 'hof:list') {
      return new Response(
        JSON.stringify({ ok: true, data: { entries: Array.from(store.hallOfFame.values()) } }),
        { status: 200 },
      )
    }
    if (body.action === 'archives:list') {
      return new Response(
        JSON.stringify({ ok: true, data: { archives: Array.from(store.archives.values()) } }),
        { status: 200 },
      )
    }
    if (body.action === 'archives:get') {
      return new Response(
        JSON.stringify({
          ok: true,
          data: { archive: store.archives.get(String(payload.id ?? '')) ?? null },
        }),
        { status: 200 },
      )
    }
    if (body.action === 'schedules:list') {
      return new Response(
        JSON.stringify({ ok: true, data: { schedules: Array.from(store.schedules.values()) } }),
        { status: 200 },
      )
    }
    if (body.action === 'schedules:get') {
      return new Response(
        JSON.stringify({
          ok: true,
          data: { schedule: store.schedules.get(String(payload.id ?? '')) ?? null },
        }),
        { status: 200 },
      )
    }
    if (body.action === 'schedules:create') {
      const input = (payload.schedule ?? {}) as Record<string, unknown>
      const id = `sheet-schedule-${seq++}`
      const record = {
        ...input,
        id,
        status: 'ACTIVE',
        completed_at: '',
        champion_team_name: '',
        deeplol_member_puu_ids_json: JSON.stringify(input.deeplol_member_puu_ids ?? []),
        created_at: '2026-12-04T00:00:00.000Z',
        updated_at: '2026-12-04T00:00:00.000Z',
      }
      store.schedules.set(id, record)
      return new Response(JSON.stringify({ ok: true, data: { schedule: record } }), { status: 200 })
    }
    if (body.action === 'schedules:updateTournamentName') {
      const id = String(payload.scheduleId ?? '')
      const existing = store.schedules.get(id)
      if (!existing) {
        return new Response(JSON.stringify({ ok: false, error: '일정을 찾을 수 없습니다.' }), {
          status: 200,
        })
      }
      const updated = {
        ...existing,
        deeplol_tournament_name: String(payload.tournamentName ?? ''),
        updated_at: '2026-12-04T01:00:00.000Z',
      }
      store.schedules.set(id, updated)
      return new Response(JSON.stringify({ ok: true, data: { schedule: updated } }), {
        status: 200,
      })
    }
    if (body.action === 'schedules:getMatchDays') {
      const scheduleId = String(payload.scheduleId ?? '')
      const days = Array.from(store.matchDays.values()).filter(
        (day) => day.schedule_id === scheduleId,
      )
      return new Response(JSON.stringify({ ok: true, data: { days } }), { status: 200 })
    }
    if (body.action === 'schedules:saveDay') {
      const scheduleId = String(payload.scheduleId ?? '')
      const dateKey = String(payload.dateKey ?? '')
      const dayId = `${scheduleId}::${dateKey}`
      const existing = store.matchDays.get(dayId)
      const currentRevision = existing ? Number(existing.revision ?? 0) : 0
      if (
        typeof payload.expectedRevision === 'number' &&
        payload.expectedRevision !== currentRevision
      ) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: '다른 관리자가 먼저 일정을 수정했습니다. 새로고침 후 다시 시도해주세요.',
          }),
          { status: 200 },
        )
      }
      const nextRevision = currentRevision + 1
      store.matchDays.set(dayId, {
        id: dayId,
        schedule_id: scheduleId,
        date_key: dateKey,
        matches_json: JSON.stringify(payload.matches ?? []),
        revision: nextRevision,
        updated_at: '2026-12-04T02:00:00.000Z',
      })
      return new Response(JSON.stringify({ ok: true, data: { revision: nextRevision } }), {
        status: 200,
      })
    }
    if (body.action === 'schedules:listDeeplolParticipants') {
      const scheduleId = String(payload.scheduleId ?? '')
      const participants = Array.from(store.participants.values()).filter(
        (item) => item.schedule_id === scheduleId,
      )
      return new Response(JSON.stringify({ ok: true, data: { participants } }), { status: 200 })
    }
    if (body.action === 'schedules:saveDeeplolParticipants') {
      const scheduleId = String(payload.scheduleId ?? '')
      const participants = Array.isArray(payload.participants)
        ? (payload.participants as Record<string, unknown>[])
        : []
      for (const participant of participants) {
        const puuId = String(participant.puu_id ?? '')
        const id = `${scheduleId}::${encodeURIComponent(puuId)}`
        store.participants.set(id, { ...participant, id, schedule_id: scheduleId })
      }
      if (Array.isArray(payload.mergedPuuIds)) {
        const existing = store.schedules.get(scheduleId)
        if (existing) {
          store.schedules.set(scheduleId, {
            ...existing,
            deeplol_member_puu_ids_json: JSON.stringify(payload.mergedPuuIds),
          })
        }
      }
      return new Response(
        JSON.stringify({ ok: true, data: { savedCount: participants.length } }),
        { status: 200 },
      )
    }
    if (body.action === 'schedules:complete') {
      const scheduleId = String(payload.scheduleId ?? '')
      const schedule = store.schedules.get(scheduleId)
      if (!schedule) {
        return new Response(JSON.stringify({ ok: false, error: '일정을 찾을 수 없습니다.' }), {
          status: 200,
        })
      }
      const hofEntry = (payload.hallOfFameEntry ?? {}) as Record<string, unknown>
      store.hallOfFame.set(String(hofEntry.id), {
        ...hofEntry,
        winning_team_players_json: JSON.stringify(hofEntry.winning_team_players ?? []),
        registered_at: '2026-12-04T03:00:00.000Z',
      })
      store.schedules.set(scheduleId, {
        ...schedule,
        status: 'COMPLETED',
        champion_team_name: String(payload.championTeamName ?? ''),
        completed_at: '2026-12-04T03:00:00.000Z',
      })
      return new Response(JSON.stringify({ ok: true, data: { completed: true } }), { status: 200 })
    }
    if (body.action === 'schedules:delete') {
      const scheduleId = String(payload.scheduleId ?? '')
      store.schedules.delete(scheduleId)
      for (const [key, day] of store.matchDays.entries()) {
        if (day.schedule_id === scheduleId) store.matchDays.delete(key)
      }
      for (const [key, participant] of store.participants.entries()) {
        if (participant.schedule_id === scheduleId) store.participants.delete(key)
      }
      store.hallOfFame.delete(`schedule:${scheduleId}`)
      return new Response(JSON.stringify({ ok: true, data: { deleted: true } }), { status: 200 })
    }

    if (body.action === 'calendar:listSheets') {
      return new Response(
        JSON.stringify({ ok: true, data: { sheets: ['2026_가을야구'] } }),
        { status: 200 },
      )
    }
    if (body.action === 'calendar:readGrid') {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            sheetName: String(payload.sheetName ?? '2026_가을야구'),
            rows: [
              ['2026 가을야구', '', '', '', '', '', '', ''],
              ['', '일', '월', '화', '수', '목', '금', '토'],
              ['정규 1주차', '12/6', '7', '8', '9', '10', '11', '12'],
              ['', '리그 공지', '1 vs 2', '', '', '', '', '정모'],
            ],
            mergedRanges: [],
          },
        }),
        { status: 200 },
      )
    }
    if (body.action === 'schedules:saveDaysBatch') {
      const scheduleId = String(payload.scheduleId ?? '')
      const days = Array.isArray(payload.days) ? (payload.days as Record<string, unknown>[]) : []
      for (const item of days) {
        const dateKey = String(item.dateKey ?? '')
        const dayId = `${scheduleId}::${dateKey}`
        const existing = store.matchDays.get(dayId)
        const currentRevision = existing ? Number(existing.revision ?? 0) : 0
        store.matchDays.set(dayId, {
          id: dayId,
          schedule_id: scheduleId,
          date_key: dateKey,
          matches_json: JSON.stringify(item.matches ?? []),
          memos_json: JSON.stringify(item.memos ?? []),
          revision: currentRevision + 1,
          updated_at: '2026-12-04T02:30:00.000Z',
        })
      }
      return new Response(JSON.stringify({ ok: true, data: { savedCount: days.length } }), {
        status: 200,
      })
    }

    return new Response(JSON.stringify({ ok: false, error: `Unknown action: ${body.action}` }), {
      status: 200,
    })
  })
}

describe('scheduleActions (Google Sheets Apps Script 모드)', () => {
  const originalFetch = globalThis.fetch
  let store: ScheduleSheetStore

  beforeEach(() => {
    store = {
      schedules: new Map(),
      matchDays: new Map(),
      participants: new Map(),
      hallOfFame: new Map(),
      archives: new Map([
        [
          'arc-confirmed',
          {
            id: 'arc-confirmed',
            room_id: 'room-1',
            room_name: '2026 겨울 내전',
            closed_at: '2026-12-01T10:00:00.000Z',
            team_assignment_json: JSON.stringify({
              status: 'CONFIRMED',
              assignments: [
                { auction_team_id: 't1', assigned_team_id: 1, status: 'CONFIRMED' },
                { auction_team_id: 't2', assigned_team_id: 2, status: 'CONFIRMED' },
              ],
            }),
            result_snapshot_json: JSON.stringify([
              {
                id: 't1',
                name: '레드팀',
                leader_name: '팀장1',
                point_balance: 50,
                players: [{ name: '선수1', tier: 'D1', main_position: 'TOP', sold_price: 200 }],
              },
              {
                id: 't2',
                name: '블루팀',
                leader_name: '팀장2',
                point_balance: 70,
                players: [{ name: '선수2', tier: 'D2', main_position: 'MID', sold_price: 180 }],
              },
            ]),
          },
        ],
      ]),
    }

    vi.resetModules()
    vi.stubEnv('HALL_OF_FAME_ADMIN_CODE', VALID_CODE)
    vi.stubEnv('GOOGLE_SHEETS_APPS_SCRIPT_URL', 'https://script.google.com/macros/s/test/exec')
    vi.stubEnv('E2E_SCHEDULE_FIXTURE', '')
    vi.stubEnv('FIREBASE_PROJECT_ID', '')
    vi.stubEnv('FIREBASE_CLIENT_EMAIL', '')
    vi.stubEnv('FIREBASE_PRIVATE_KEY', '')
    globalThis.fetch = createMockAppsScriptFetch(store) as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.unstubAllEnvs()
  })

  it('일정 생성 → 경기일 저장 → 결과 등록 → 일정 종료(명예의 전당 반영) → 삭제 전체 흐름이 Sheets에서 동작한다', async () => {
    const actions = await import('../scheduleActions')

    const catalogBefore = await actions.getLeagueScheduleCatalog()
    expect(catalogBefore.leagueOptions.map((item) => item.id)).toEqual(['arc-confirmed'])
    expect(catalogBefore.schedules).toHaveLength(0)

    // 1. 일정 생성
    const created = await actions.createLeagueSchedule(
      {
        name: '2026 겨울 리그 일정',
        linkedAuctionId: 'arc-confirmed',
        startsAt: '2026-12-05',
        endsAt: '2026-12-20',
      },
      VALID_CODE,
    )
    expect(created.error).toBeUndefined()
    const scheduleId = created.schedule?.id ?? ''
    expect(scheduleId).toBe('sheet-schedule-1')

    // 2. 경기일 저장
    const saveDayResult = await actions.saveLeagueScheduleDay(
      scheduleId,
      {
        dateKey: '2026-12-10',
        matches: [
          {
            id: 'match-1',
            startsAt: '20:00',
            homeTeamName: '레드팀',
            awayTeamName: '블루팀',
            winsToClinch: 2,
            maxGames: 3,
          },
        ],
      },
      VALID_CODE,
    )
    expect(saveDayResult.error).toBeUndefined()

    // 3. 경기 결과 등록
    const matchResult = await actions.registerLeagueMatchResult({
      scheduleId,
      dateKey: '2026-12-10',
      matchId: 'match-1',
      homeScore: 2,
      awayScore: 1,
      note: '접전',
      adminCode: VALID_CODE,
    })
    expect(matchResult.error).toBeUndefined()

    const timeline = await actions.getLeagueScheduleTimeline(scheduleId)
    expect(timeline.days).toHaveLength(1)
    expect(timeline.days[0]?.matches[0]).toMatchObject({
      id: 'match-1',
      homeScore: 2,
      awayScore: 1,
      winner: 'HOME',
      isCompleted: true,
    })

    // 4. 일정 종료 → 명예의 전당 등록
    const completeResult = await actions.completeLeagueSchedule({
      scheduleId,
      championTeamName: '레드팀',
      adminCode: VALID_CODE,
    })
    expect(completeResult.error).toBeUndefined()
    expect(store.hallOfFame.has(`schedule:${scheduleId}`)).toBe(true)

    const completedTimeline = await actions.getLeagueScheduleTimeline(scheduleId)
    expect(completedTimeline.schedule?.status).toBe('COMPLETED')
    expect(completedTimeline.schedule?.championTeamName).toBe('레드팀')

    // 5. 일정 삭제 → 관련 데이터 연쇄 삭제
    const deleteResult = await actions.deleteLeagueSchedule(scheduleId, VALID_CODE)
    expect(deleteResult.error).toBeUndefined()
    expect(store.schedules.size).toBe(0)
    expect(store.matchDays.size).toBe(0)
    expect(store.hallOfFame.size).toBe(0)
  })

  it('확정되지 않은 아카이브로는 일정 생성을 차단한다', async () => {
    store.archives.set('arc-unconfirmed', {
      id: 'arc-unconfirmed',
      room_id: 'room-2',
      room_name: '미확정 리그',
      closed_at: '2026-12-02T10:00:00.000Z',
      team_assignment_json: '',
      result_snapshot_json: '[]',
    })

    const actions = await import('../scheduleActions')
    const result = await actions.createLeagueSchedule(
      {
        name: '실패해야 하는 일정',
        linkedAuctionId: 'arc-unconfirmed',
        startsAt: '2026-12-05',
      },
      VALID_CODE,
    )

    expect(result.error).toBe('일정 생성 전 최종 팀 배정을 확정해주세요.')
  })

  it('Deeplol 참가자 저장 및 토너먼트명 수정이 Sheets에 반영된다', async () => {
    const actions = await import('../scheduleActions')
    const created = await actions.createLeagueSchedule(
      {
        name: 'Deeplol 연동 리그',
        linkedAuctionId: 'arc-confirmed',
        startsAt: '2026-12-05',
      },
      VALID_CODE,
    )
    const scheduleId = created.schedule?.id ?? ''

    const saveParticipants = await actions.saveDeeplolParticipants(
      scheduleId,
      [
        {
          puuId: 'puu-1',
          riotName: '선수1',
          riotTag: 'KR1',
          teamId: 't1',
          teamName: '레드팀',
          position: 'TOP',
        },
      ],
      VALID_CODE,
    )
    expect(saveParticipants).toEqual({ savedCount: 1 })

    const updatedTournament = await actions.updateLeagueScheduleDeeplolTournamentName(
      scheduleId,
      '미니언즈 컵',
      VALID_CODE,
    )
    expect(updatedTournament.error).toBeUndefined()
    expect(updatedTournament.schedule?.deeplolTournamentName).toBe('미니언즈 컵')

    const timeline = await actions.getLeagueScheduleTimeline(scheduleId)
    expect(timeline.deeplolParticipants).toHaveLength(1)
    expect(timeline.deeplolParticipants[0]?.puuId).toBe('puu-1')
  })

  it('수기 작성한 달력 시트를 버튼 액션으로 불러오면 1 vs 2 매치업이 배정 팀명으로 치환되고 메모도 함께 반영된다', async () => {
    const actions = await import('../scheduleActions')
    const created = await actions.createLeagueSchedule(
      {
        name: '달력 시트 연동 리그',
        linkedAuctionId: 'arc-confirmed',
        startsAt: '2026-12-01',
        endsAt: '2026-12-31',
      },
      VALID_CODE,
    )
    const scheduleId = created.schedule?.id ?? ''

    const sheetList = await actions.listAvailableCalendarSheets(VALID_CODE)
    expect(sheetList.sheets).toEqual(['2026_가을야구'])

    const imported = await actions.importCalendarSheetToSchedule({
      scheduleId,
      sheetName: '2026_가을야구',
      defaultStartTime: '21:30',
      adminCode: VALID_CODE,
    })

    expect(imported.error).toBeUndefined()
    expect(imported.importedDaysCount).toBe(3)
    expect(imported.importedMatchesCount).toBe(1)
    expect(imported.importedMemosCount).toBe(2)

    const timeline = await actions.getLeagueScheduleTimeline(scheduleId)
    const dayByDate = new Map(timeline.days.map((day) => [day.dateKey, day]))
    expect(dayByDate.get('2026-12-06')?.memos).toEqual(['리그 공지'])
    expect(dayByDate.get('2026-12-07')?.matches[0]).toMatchObject({
      startsAt: '21:30',
      homeTeamName: '레드팀',
      awayTeamName: '블루팀',
      stageLabel: '정규 1주차',
    })
    expect(dayByDate.get('2026-12-12')?.memos).toEqual(['정모'])
  })
})
