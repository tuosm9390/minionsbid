// 명예의 전당과 경매 아카이브 데이터를 Google Apps Script(Sheets)로 읽고 쓰는 저장소 모듈

import { callAppsScript } from '@/lib/googleSheetsClient'
import type { HallOfFameEntry } from '../types'

export interface AuctionArchiveSheetPlayer {
  name: string
  tier?: string
  main_position?: string
  sub_position?: string
  sold_price: number | null
}

export interface AuctionArchiveSheetTeam {
  id: string
  name: string
  leader_name: string
  captain_mode?: 'IN_ROSTER' | 'COACH_ONLY'
  point_balance: number
  players: AuctionArchiveSheetPlayer[]
}

export interface AuctionArchiveSheetRecord {
  id: string
  room_id: string
  room_name: string
  schedule_id: string | null
  schedule_name: string | null
  linked_auction_id: string | null
  linked_league_name: string | null
  room_created_at: string | null
  closed_at: string
  team_assignment: {
    status?: string
    updated_at?: string
    assignments?: unknown[]
  } | null
  result_snapshot: AuctionArchiveSheetTeam[]
}

export interface RegisterHallOfFameSheetInput {
  id: string
  archive_id: string
  room_id: string
  season_name: string
  season_label: string | null
  winning_team_name: string
  winning_team_leader: string
  winning_team_players: Array<{ name: string; sold_price: number | null }>
  won_at: string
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

function normalizeHallOfFameRow(raw: Record<string, unknown>): HallOfFameEntry {
  const players = parseJsonValue<unknown[]>(
    raw.winning_team_players ?? raw.winning_team_players_json,
    [],
  )
  const normalizedPlayers = Array.isArray(players)
    ? players
        .map((player) => {
          const item = typeof player === 'object' && player !== null ? (player as Record<string, unknown>) : {}
          return {
            name: normalizeString(item.name),
            sold_price: typeof item.sold_price === 'number' ? item.sold_price : null,
          }
        })
        .filter((player) => player.name.length > 0)
    : []

  return {
    id: normalizeString(raw.id),
    archive_id: normalizeString(raw.archive_id),
    room_id: normalizeString(raw.room_id),
    season_name: normalizeString(raw.season_name),
    season_label: normalizeNullableString(raw.season_label),
    winning_team_name: normalizeString(raw.winning_team_name),
    winning_team_leader: normalizeString(raw.winning_team_leader),
    winning_team_players: normalizedPlayers,
    won_at: normalizeString(raw.won_at),
    registered_at: normalizeString(raw.registered_at) || new Date().toISOString(),
  }
}

function normalizeArchiveRow(raw: Record<string, unknown>): AuctionArchiveSheetRecord {
  const parsedAssignment = parseJsonValue<Record<string, unknown> | null>(
    raw.team_assignment ?? raw.team_assignment_json,
    null,
  )
  const parsedSnapshot = parseJsonValue<unknown[]>(
    raw.result_snapshot ?? raw.result_snapshot_json,
    [],
  )
  const resultSnapshot: AuctionArchiveSheetTeam[] = Array.isArray(parsedSnapshot)
    ? parsedSnapshot
        .map((team): AuctionArchiveSheetTeam => {
          const item = typeof team === 'object' && team !== null ? (team as Record<string, unknown>) : {}
          const rawPlayers = Array.isArray(item.players) ? item.players : []
          const players: AuctionArchiveSheetPlayer[] = rawPlayers.map((player) => {
            const p = typeof player === 'object' && player !== null ? (player as Record<string, unknown>) : {}
            return {
              name: normalizeString(p.name),
              tier: normalizeString(p.tier) || undefined,
              main_position: normalizeString(p.main_position) || undefined,
              sub_position: normalizeString(p.sub_position) || undefined,
              sold_price: typeof p.sold_price === 'number' ? p.sold_price : null,
            }
          })
          const captainMode: AuctionArchiveSheetTeam['captain_mode'] =
            item.captain_mode === 'COACH_ONLY'
              ? 'COACH_ONLY'
              : item.captain_mode === 'IN_ROSTER'
                ? 'IN_ROSTER'
                : undefined
          return {
            id: normalizeString(item.id),
            name: normalizeString(item.name),
            leader_name: normalizeString(item.leader_name),
            captain_mode: captainMode,
            point_balance: typeof item.point_balance === 'number' ? item.point_balance : 0,
            players,
          }
        })
        .filter((team) => team.id.length > 0 || team.name.length > 0)
    : []

  return {
    id: normalizeString(raw.id),
    room_id: normalizeString(raw.room_id),
    room_name: normalizeString(raw.room_name),
    schedule_id: normalizeNullableString(raw.schedule_id),
    schedule_name: normalizeNullableString(raw.schedule_name),
    linked_auction_id: normalizeNullableString(raw.linked_auction_id),
    linked_league_name: normalizeNullableString(raw.linked_league_name),
    room_created_at: normalizeNullableString(raw.room_created_at),
    closed_at: normalizeString(raw.closed_at),
    team_assignment:
      parsedAssignment && typeof parsedAssignment === 'object'
        ? {
            status: normalizeString(parsedAssignment.status) || undefined,
            updated_at: normalizeString(parsedAssignment.updated_at) || undefined,
            assignments: Array.isArray(parsedAssignment.assignments)
              ? parsedAssignment.assignments
              : undefined,
          }
        : null,
    result_snapshot: resultSnapshot,
  }
}

export async function listHallOfFameEntriesFromSheets(): Promise<HallOfFameEntry[]> {
  const data = await callAppsScript<{ entries?: Record<string, unknown>[] }>('hof:list')
  const rows = Array.isArray(data.entries) ? data.entries : []
  return rows
    .map(normalizeHallOfFameRow)
    .filter((entry) => entry.id.length > 0)
    .sort((left, right) => {
      const leftTime = Date.parse(left.registered_at) || 0
      const rightTime = Date.parse(right.registered_at) || 0
      return rightTime - leftTime
    })
}

export async function registerHallOfFameEntryInSheets(
  entry: RegisterHallOfFameSheetInput,
): Promise<HallOfFameEntry> {
  const data = await callAppsScript<{ entry: Record<string, unknown> }>('hof:register', {
    entry,
  })
  return normalizeHallOfFameRow(data.entry)
}

export async function deleteHallOfFameEntryInSheets(entryId: string): Promise<void> {
  await callAppsScript<{ deleted: boolean }>('hof:delete', { id: entryId })
}

export async function listAuctionArchivesFromSheets(): Promise<AuctionArchiveSheetRecord[]> {
  const data = await callAppsScript<{ archives?: Record<string, unknown>[] }>('archives:list')
  const rows = Array.isArray(data.archives) ? data.archives : []
  return rows
    .map(normalizeArchiveRow)
    .filter((archive) => archive.id.length > 0)
    .sort((left, right) => {
      const leftTime = Date.parse(left.closed_at) || 0
      const rightTime = Date.parse(right.closed_at) || 0
      return rightTime - leftTime
    })
}

export async function getAuctionArchiveFromSheets(
  archiveId: string,
): Promise<AuctionArchiveSheetRecord | null> {
  const data = await callAppsScript<{ archive?: Record<string, unknown> | null }>('archives:get', {
    id: archiveId,
  })
  if (!data.archive || typeof data.archive !== 'object') return null
  const normalized = normalizeArchiveRow(data.archive)
  return normalized.id ? normalized : null
}

export async function upsertAuctionArchiveInSheets(
  archive: AuctionArchiveSheetRecord,
): Promise<void> {
  await callAppsScript<{ archive: Record<string, unknown> }>('archives:upsert', {
    archive,
  })
}

export async function updateAuctionArchiveTeamAssignmentInSheets(
  archiveId: string,
  teamAssignment: {
    status: 'CONFIRMED'
    updated_at: string
    assignments: Array<{
      auction_team_id: string
      assigned_team_id: number | null
      status: 'CONFIRMED' | 'DEFERRED'
    }>
  },
): Promise<{ updated: boolean }> {
  return callAppsScript<{ updated: boolean }>('archives:updateTeamAssignment', {
    id: archiveId,
    team_assignment: teamAssignment,
  })
}
