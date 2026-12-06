// 명예의 전당 서버 액션의 Google Sheets(Apps Script) 모드 동작 검증 단위 테스트

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface SheetStore {
  hallOfFame: Map<string, Record<string, unknown>>
  archives: Map<string, Record<string, unknown>>
}

const VALID_CODE = 'admin-secret'

function createMockAppsScriptFetch(store: SheetStore) {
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
    if (body.action === 'hof:register') {
      const entry = (payload.entry ?? {}) as Record<string, unknown>
      const id = String(entry.id ?? '')
      const archiveId = String(entry.archive_id ?? '')
      const duplicated = Array.from(store.hallOfFame.values()).some(
        (row) => row.id === id || row.archive_id === archiveId,
      )
      if (duplicated) {
        return new Response(
          JSON.stringify({ ok: false, error: '이미 명예의 전당에 등록된 경매입니다.' }),
          { status: 200 },
        )
      }
      const saved = {
        ...entry,
        winning_team_players_json: JSON.stringify(entry.winning_team_players ?? []),
        registered_at: '2026-12-04T00:00:00.000Z',
      }
      store.hallOfFame.set(id, saved)
      return new Response(JSON.stringify({ ok: true, data: { entry: saved } }), { status: 200 })
    }
    if (body.action === 'hof:delete') {
      const deleted = store.hallOfFame.delete(String(payload.id ?? ''))
      return new Response(JSON.stringify({ ok: true, data: { deleted } }), { status: 200 })
    }
    if (body.action === 'archives:list') {
      return new Response(
        JSON.stringify({ ok: true, data: { archives: Array.from(store.archives.values()) } }),
        { status: 200 },
      )
    }
    if (body.action === 'archives:get') {
      const archive = store.archives.get(String(payload.id ?? '')) ?? null
      return new Response(JSON.stringify({ ok: true, data: { archive } }), { status: 200 })
    }
    if (body.action === 'archives:updateTeamAssignment') {
      const id = String(payload.id ?? '')
      const existing = store.archives.get(id)
      if (!existing) {
        return new Response(JSON.stringify({ ok: false, error: '아카이브를 찾을 수 없습니다.' }), {
          status: 200,
        })
      }
      store.archives.set(id, {
        ...existing,
        team_assignment_json: JSON.stringify(payload.team_assignment),
      })
      return new Response(JSON.stringify({ ok: true, data: { updated: true } }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: false, error: `Unknown action: ${body.action}` }), {
      status: 200,
    })
  })
}

describe('hallOfFameActions (Google Sheets Apps Script 모드)', () => {
  const originalFetch = globalThis.fetch
  let store: SheetStore

  beforeEach(() => {
    store = {
      hallOfFame: new Map(),
      archives: new Map([
        [
          'arc-1',
          {
            id: 'arc-1',
            room_id: 'room-1',
            room_name: '2026 겨울 리그',
            closed_at: '2026-12-01T10:00:00.000Z',
            team_assignment_json: '',
            result_snapshot_json: JSON.stringify([
              {
                id: 'team-blue',
                name: '블루팀',
                leader_name: '페이커',
                point_balance: 120,
                players: [{ name: '선수A', sold_price: 300 }],
              },
            ]),
          },
        ],
      ]),
    }

    vi.resetModules()
    vi.stubEnv('HALL_OF_FAME_ADMIN_CODE', VALID_CODE)
    vi.stubEnv('GOOGLE_SHEETS_APPS_SCRIPT_URL', 'https://script.google.com/macros/s/test/exec')
    vi.stubEnv('FIREBASE_PROJECT_ID', '')
    vi.stubEnv('FIREBASE_CLIENT_EMAIL', '')
    vi.stubEnv('FIREBASE_PRIVATE_KEY', '')
    globalThis.fetch = createMockAppsScriptFetch(store) as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.unstubAllEnvs()
  })

  it('Firebase 없이 Google Sheets만으로 명예의 전당 등록, 조회, 중복 차단, 삭제가 동작한다', async () => {
    const actions = await import('../hallOfFameActions')

    const beforeArchives = await actions.getAuctionArchivesForHof()
    expect(beforeArchives.map((item) => item.id)).toEqual(['arc-1'])

    const regResult = await actions.registerHallOfFameEntry(
      {
        archiveId: 'arc-1',
        teamId: 'team-blue',
        seasonName: '2026 겨울 리그',
        seasonLabel: '26년 겨울',
      },
      VALID_CODE,
    )
    expect(regResult.error).toBeUndefined()

    const entries = await actions.getHallOfFameEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      id: 'archive:arc-1',
      archive_id: 'arc-1',
      winning_team_name: '블루팀',
      winning_team_leader: '페이커',
      season_label: '26년 겨울',
      winning_team_players: [{ name: '선수A', sold_price: 300 }],
    })

    // 이미 등록된 아카이브는 등록 대상에서 제외된다
    const afterArchives = await actions.getAuctionArchivesForHof()
    expect(afterArchives).toHaveLength(0)

    // 중복 등록 차단
    const dupResult = await actions.registerHallOfFameEntry(
      {
        archiveId: 'arc-1',
        teamId: 'team-blue',
        seasonName: '2026 겨울 리그',
      },
      VALID_CODE,
    )
    expect(dupResult.error).toBe('이미 명예의 전당에 등록된 경매입니다.')

    // 삭제
    const delResult = await actions.deleteHallOfFameEntry('archive:arc-1', VALID_CODE)
    expect(delResult.error).toBeUndefined()
    expect(await actions.getHallOfFameEntries()).toHaveLength(0)
  })

  it('Google Sheets 아카이브의 팀 배정을 확정 저장할 수 있다', async () => {
    const actions = await import('../hallOfFameActions')
    const result = await actions.updateAuctionArchiveTeamAssignment('arc-1', VALID_CODE, [
      { auctionTeamId: 'team-blue', assignedTeamId: 1, status: 'CONFIRMED' },
    ])

    expect(result.error).toBeUndefined()
    const visible = await actions.getVisibleAuctionArchives()
    expect(visible[0]?.team_assignment?.status).toBe('CONFIRMED')
  })
})
