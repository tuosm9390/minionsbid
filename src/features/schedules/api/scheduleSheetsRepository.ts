// 리그 일정, 날짜별 경기(match_days), Deeplol 참가자 데이터를 Google Apps Script(Sheets)로 읽고 쓰는 저장소 모듈

import { callAppsScript } from '@/lib/googleSheetsClient'
import type { LeagueDeeplolParticipant, LeagueScheduleItem } from '../types'
import type { RegisterHallOfFameSheetInput } from '@/features/hall-of-fame/api/hallOfFameSheetsRepository'
import type { CalendarSheetMergedRange } from '../utils/calendarSheetParser'

export interface SheetMatchDayRecord {
  id: string
  schedule_id: string
  date_key: string
  matches: Record<string, unknown>[]
  memos: string[]
  revision: number
  updated_at: string | null
}

export interface CreateScheduleSheetRecord {
  name: string
  linked_auction_id: string | null
  linked_league_name: string | null
  roster_source_type: 'room' | 'archive' | null
  roster_source_id: string | null
  starts_at: string
  ends_at: string | null
  notes: string
  deeplol_tournament_name: string | null
  deeplol_member_puu_ids: string[]
  deeplol_platform_id: string | null
  deeplol_page_size: number
  deeplol_max_attempts: number
  deeplol_lock_lease_seconds: number
}

export interface SheetDeeplolParticipantInput {
  puu_id: string
  riot_name: string | null
  riot_tag: string | null
  team_id: string | null
  team_name: string | null
  position: string | null
  status: 'ACTIVE' | 'INACTIVE'
}

function normalizeString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeNullableString(value: unknown): string | null {
  const trimmed = normalizeString(value)
  return trimmed.length > 0 ? trimmed : null
}

function parseJsonValue<TValue>(value: unknown, fallback: TValue): TValue {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return fallback
    try {
      return JSON.parse(trimmed) as TValue
    } catch {
      return fallback
    }
  }
  if (value !== undefined && value !== null) {
    return value as TValue
  }
  return fallback
}

function toNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

export function mapSheetScheduleRow(raw: Record<string, unknown>): LeagueScheduleItem {
  const rawRosterType = normalizeString(raw.roster_source_type)
  const rosterSourceType =
    rawRosterType === 'room' || rawRosterType === 'archive' ? rawRosterType : null
  const puuIds = parseJsonValue<unknown[]>(
    raw.deeplol_member_puu_ids ?? raw.deeplol_member_puu_ids_json,
    [],
  )

  return {
    id: normalizeString(raw.id),
    name: normalizeString(raw.name),
    linkedAuctionId: normalizeNullableString(raw.linked_auction_id),
    linkedLeagueName: normalizeNullableString(raw.linked_league_name),
    rosterSourceType,
    rosterSourceId: normalizeNullableString(raw.roster_source_id),
    startsAt: normalizeString(raw.starts_at) || new Date().toISOString(),
    endsAt: normalizeNullableString(raw.ends_at),
    notes: normalizeString(raw.notes),
    createdAt:
      normalizeString(raw.created_at) ||
      normalizeString(raw.starts_at) ||
      new Date().toISOString(),
    status: raw.status === 'COMPLETED' ? 'COMPLETED' : 'ACTIVE',
    completedAt: normalizeNullableString(raw.completed_at),
    championTeamName: normalizeNullableString(raw.champion_team_name),
    deeplolTournamentName: normalizeNullableString(raw.deeplol_tournament_name),
    deeplolMemberPuuIds: Array.isArray(puuIds)
      ? puuIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [],
    deeplolPlatformId: normalizeNullableString(raw.deeplol_platform_id),
    deeplolPageSize: toNumber(raw.deeplol_page_size, 20),
    deeplolMaxAttempts: toNumber(raw.deeplol_max_attempts, 3),
    deeplolLockLeaseSeconds: toNumber(raw.deeplol_lock_lease_seconds, 120),
  }
}

function mapSheetMatchDayRow(raw: Record<string, unknown>): SheetMatchDayRecord {
  const parsedMatches = parseJsonValue<unknown[]>(raw.matches ?? raw.matches_json, [])
  const matches = Array.isArray(parsedMatches)
    ? parsedMatches.filter(
        (match): match is Record<string, unknown> => typeof match === 'object' && match !== null,
      )
    : []
  const parsedMemos = parseJsonValue<unknown[]>(raw.memos ?? raw.memos_json, [])
  const memos = Array.isArray(parsedMemos)
    ? parsedMemos
        .filter((memo): memo is string => typeof memo === 'string')
        .map((memo) => memo.trim())
        .filter(Boolean)
    : []
  const dateKey = normalizeString(raw.date_key)
  return {
    id: normalizeString(raw.id) || dateKey,
    schedule_id: normalizeString(raw.schedule_id),
    date_key: dateKey,
    matches,
    memos,
    revision: toNumber(raw.revision, 0),
    updated_at: normalizeNullableString(raw.updated_at),
  }
}

function mapSheetParticipantRow(raw: Record<string, unknown>): LeagueDeeplolParticipant | null {
  const puuId = normalizeString(raw.puu_id ?? raw.puuId)
  if (!puuId) return null
  return {
    puuId,
    riotName: normalizeNullableString(raw.riot_name ?? raw.riotName),
    riotTag: normalizeNullableString(raw.riot_tag ?? raw.riotTag),
    teamId: normalizeNullableString(raw.team_id ?? raw.teamId),
    teamName: normalizeNullableString(raw.team_name ?? raw.teamName),
    position: normalizeNullableString(raw.position),
    status: raw.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
  }
}

export async function listLeagueSchedulesFromSheets(): Promise<LeagueScheduleItem[]> {
  const data = await callAppsScript<{ schedules?: Record<string, unknown>[] }>('schedules:list')
  const rows = Array.isArray(data.schedules) ? data.schedules : []
  return rows
    .map(mapSheetScheduleRow)
    .filter((schedule) => schedule.id.length > 0)
    .sort((left, right) => {
      const leftTime = Date.parse(left.startsAt) || 0
      const rightTime = Date.parse(right.startsAt) || 0
      return rightTime - leftTime
    })
    .slice(0, 50)
}

export async function getLeagueScheduleFromSheets(
  scheduleId: string,
): Promise<LeagueScheduleItem | null> {
  const data = await callAppsScript<{ schedule?: Record<string, unknown> | null }>('schedules:get', {
    id: scheduleId,
  })
  if (!data.schedule || typeof data.schedule !== 'object') return null
  const schedule = mapSheetScheduleRow(data.schedule)
  return schedule.id ? schedule : null
}

export async function createLeagueScheduleInSheets(
  record: CreateScheduleSheetRecord,
): Promise<LeagueScheduleItem> {
  const data = await callAppsScript<{ schedule: Record<string, unknown> }>('schedules:create', {
    schedule: record,
  })
  return mapSheetScheduleRow(data.schedule)
}

export async function updateLeagueScheduleTournamentNameInSheets(
  scheduleId: string,
  tournamentName: string,
): Promise<LeagueScheduleItem> {
  const data = await callAppsScript<{ schedule: Record<string, unknown> }>(
    'schedules:updateTournamentName',
    {
      scheduleId,
      tournamentName,
    },
  )
  return mapSheetScheduleRow(data.schedule)
}

export async function getLeagueScheduleMatchDaysFromSheets(
  scheduleId: string,
): Promise<SheetMatchDayRecord[]> {
  const data = await callAppsScript<{ days?: Record<string, unknown>[] }>(
    'schedules:getMatchDays',
    { scheduleId },
  )
  const rows = Array.isArray(data.days) ? data.days : []
  return rows
    .map(mapSheetMatchDayRow)
    .filter((day) => day.date_key.length > 0)
    .sort((left, right) => left.date_key.localeCompare(right.date_key, 'ko-KR'))
}

export async function saveLeagueScheduleDayInSheets(args: {
  scheduleId: string
  dateKey: string
  matches: Record<string, unknown>[]
  memos?: string[]
  expectedRevision?: number
}): Promise<{ revision: number }> {
  return callAppsScript<{ revision: number }>('schedules:saveDay', {
    scheduleId: args.scheduleId,
    dateKey: args.dateKey,
    matches: args.matches,
    memos: args.memos,
    expectedRevision: args.expectedRevision,
  })
}

export async function saveLeagueScheduleDaysBatchInSheets(args: {
  scheduleId: string
  days: Array<{
    dateKey: string
    matches: Record<string, unknown>[]
    memos: string[]
  }>
}): Promise<{ savedCount: number }> {
  return callAppsScript<{ savedCount: number }>('schedules:saveDaysBatch', {
    scheduleId: args.scheduleId,
    days: args.days,
  })
}

export async function listCalendarSheetsFromSheets(): Promise<string[]> {
  const data = await callAppsScript<{ sheets?: unknown[] }>('calendar:listSheets')
  if (!Array.isArray(data.sheets)) return []
  return data.sheets
    .filter((name): name is string => typeof name === 'string')
    .map((name) => name.trim())
    .filter(Boolean)
}

export async function readCalendarGridFromSheets(sheetName: string): Promise<{
  sheetName: string
  rows: string[][]
  mergedRanges: CalendarSheetMergedRange[]
}> {
  const data = await callAppsScript<{
    sheetName?: string
    rows?: unknown[][]
    mergedRanges?: unknown[]
  }>('calendar:readGrid', { sheetName })

  const rows: string[][] = Array.isArray(data.rows)
    ? data.rows.map((row) =>
        Array.isArray(row) ? row.map((cell) => (cell === null || cell === undefined ? '' : String(cell))) : [],
      )
    : []

  const mergedRanges: CalendarSheetMergedRange[] = Array.isArray(data.mergedRanges)
    ? data.mergedRanges
        .map((item) => {
          const rec = typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : null
          if (!rec) return null
          return {
            startRow: toNumber(rec.startRow, 0),
            endRow: toNumber(rec.endRow, 0),
            startCol: toNumber(rec.startCol, 0),
            endCol: toNumber(rec.endCol, 0),
            text: typeof rec.text === 'string' ? rec.text : '',
          }
        })
        .filter((item): item is CalendarSheetMergedRange => item !== null)
    : []

  return {
    sheetName: normalizeString(data.sheetName) || sheetName,
    rows,
    mergedRanges,
  }
}

export async function listDeeplolParticipantsFromSheets(
  scheduleId: string,
): Promise<LeagueDeeplolParticipant[]> {
  const data = await callAppsScript<{ participants?: Record<string, unknown>[] }>(
    'schedules:listDeeplolParticipants',
    { scheduleId },
  )
  const rows = Array.isArray(data.participants) ? data.participants : []
  return rows
    .map(mapSheetParticipantRow)
    .filter((participant): participant is LeagueDeeplolParticipant => participant !== null)
}

export async function listRawDeeplolParticipantsFromSheets(
  scheduleId: string,
): Promise<Record<string, unknown>[]> {
  const data = await callAppsScript<{ participants?: Record<string, unknown>[] }>(
    'schedules:listDeeplolParticipants',
    { scheduleId },
  )
  return Array.isArray(data.participants) ? data.participants : []
}

export async function saveDeeplolParticipantsInSheets(args: {
  scheduleId: string
  participants: SheetDeeplolParticipantInput[]
  mergedPuuIds?: string[]
}): Promise<{ savedCount: number }> {
  return callAppsScript<{ savedCount: number }>('schedules:saveDeeplolParticipants', {
    scheduleId: args.scheduleId,
    participants: args.participants,
    mergedPuuIds: args.mergedPuuIds,
  })
}

export async function completeLeagueScheduleInSheets(args: {
  scheduleId: string
  championTeamName: string
  hallOfFameEntry: RegisterHallOfFameSheetInput
}): Promise<void> {
  await callAppsScript<{ completed: boolean }>('schedules:complete', {
    scheduleId: args.scheduleId,
    championTeamName: args.championTeamName,
    hallOfFameEntry: args.hallOfFameEntry,
  })
}

export async function deleteLeagueScheduleInSheets(scheduleId: string): Promise<void> {
  await callAppsScript<{ deleted: boolean }>('schedules:delete', {
    scheduleId,
  })
}
