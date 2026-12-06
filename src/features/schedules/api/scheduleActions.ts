'use server'

import { Timestamp, FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebaseAdmin'
import {
  getGoogleSheetsBackendConfig,
  hasFirebaseAdminEnvConfig,
  isGoogleSheetsBackendEnabled,
} from '@/lib/googleSheetsClient'
import {
  getAuctionArchiveFromSheets,
  listAuctionArchivesFromSheets,
  listHallOfFameEntriesFromSheets,
  type AuctionArchiveSheetRecord,
} from '@/features/hall-of-fame/api/hallOfFameSheetsRepository'
import {
  completeLeagueScheduleInSheets,
  createLeagueScheduleInSheets,
  deleteLeagueScheduleInSheets,
  getLeagueScheduleFromSheets,
  getLeagueScheduleMatchDaysFromSheets,
  listCalendarSheetsFromSheets,
  listDeeplolParticipantsFromSheets,
  listLeagueSchedulesFromSheets,
  readCalendarGridFromSheets,
  saveDeeplolParticipantsInSheets,
  saveLeagueScheduleDayInSheets,
  saveLeagueScheduleDaysBatchInSheets,
  updateLeagueScheduleTournamentNameInSheets,
} from './scheduleSheetsRepository'
import { parseCalendarGrid } from '../utils/calendarSheetParser'
import { fetchDeeplolMembers } from '@/features/deeplol/deeplolClient'
import type { DeeplolMember } from '@/features/deeplol/types'
import type {
  CreateLeagueSchedulePayload,
  ImportCalendarSheetResult,
  LeagueDeeplolParticipant,
  LeagueRosterPlayer,
  LeagueRosterSourceType,
  LeagueRosterTeam,
  LeagueScheduleCatalog,
  LeagueScheduleDay,
  LeagueScheduleItem,
  LeagueScheduleMatch,
  LeagueScheduleTimeline,
  SaveLeagueScheduleDayPayload,
} from '../types'
import {
  DEFAULT_LEAGUE_MATCH_FORMAT,
  deriveLeagueMatchWinner,
  isCompletedLeagueMatch,
  normalizeLeagueMatchFormat,
  normalizeLeagueSetLogs,
  normalizeLeagueSetScore,
  normalizeLeagueStageLabel,
  summarizeLeagueSetLogs,
} from '../utils/leagueMatchRules'
import { normalizeLeagueMatchStartTime } from '../utils/leagueMatchTime'
import { buildNextMatches, sortLeagueMatches } from '../utils/leagueNextMatches'
import {
  completeFixtureLeagueSchedule,
  createFixtureLeagueSchedule,
  deleteFixtureLeagueSchedule,
  getFixtureLeagueScheduleCatalog,
  getFixtureLeagueScheduleTimeline,
  isE2EScheduleFixtureEnabled,
  registerFixtureLeagueMatchResult,
  saveFixtureLeagueScheduleDay,
  verifyFixtureScheduleAdminCode,
} from './e2eScheduleFixture'
import { inferCaptainModeFromRoster, normalizeCaptainMode } from '@/features/auction/utils/roster'
import {
  findRosterParticipant,
  normalizeRosterPlayerKey,
} from '@/features/schedules/utils/deeplolRosterMatching'

function logDeeplolRosterMapping(
  scheduleId: string,
  rosterTeams: LeagueRosterTeam[],
  participants: LeagueDeeplolParticipant[],
) {
  const details = rosterTeams.flatMap((team) =>
    team.players.map((player) => {
      const participant = findRosterParticipant(team, player.name, participants)
      const normalizedPlayerKey = normalizeRosterPlayerKey(player.name)
      const specialCharacter = /[^\p{L}\p{N}\s#_-]/u.test(player.name)
      return {
        teamId: team.id,
        teamName: team.name,
        playerName: player.name,
        normalizedPlayerKey,
        matched: Boolean(participant),
        matchedPuuIdSuffix: participant?.puuId ? participant.puuId.slice(-8) : null,
        matchedRiotName: participant?.riotName ?? null,
        specialCharacter,
      }
    }),
  )
  const secured = details.filter((detail) => detail.matched).length
  const missing = details.filter((detail) => !detail.matched)
  const noteworthy = details.filter((detail) => detail.specialCharacter || !detail.matched)
  console.info('[deeplol-roster-mapping]', JSON.stringify({
    scheduleId,
    rosterPlayers: details.length,
    secured,
    missing: missing.length,
    noteworthy,
  }))
}

function toIsoString(value: unknown): string | null {
  if (!value) return null
  if (typeof value === 'string') return value
  if (value instanceof Date) return value.toISOString()
  if (
    typeof value === 'object' &&
    value !== null &&
    'toDate' in value &&
    typeof value.toDate === 'function'
  ) {
    return value.toDate().toISOString()
  }
  return null
}

function normalizeText(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.trim()
}

function normalizeLeagueName(value: unknown): string | null {
  const trimmed = normalizeText(value)
  return trimmed ? trimmed : null
}

function normalizeRosterSourceType(value: unknown): LeagueRosterSourceType | null {
  return value === 'room' || value === 'archive' ? value : null
}

function hasConfirmedTeamAssignment(data: Record<string, unknown>): boolean {
  const teamAssignment = data.team_assignment
  return (
    typeof teamAssignment === 'object' &&
    teamAssignment !== null &&
    (teamAssignment as Record<string, unknown>).status === 'CONFIRMED' &&
    Array.isArray((teamAssignment as Record<string, unknown>).assignments)
  )
}

function toDateKey(value: string) {
  const date = new Date(`${value}T00:00:00`)
  if (Number.isNaN(date.getTime())) return null
  return value
}

function startOfSelectedDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0)
}

function dateKeyFromIso(value: string | null): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const year = date.getFullYear()
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${year}-${month}-${day}`
}

function isDateKeyInScheduleRange(dateKey: string, schedule: LeagueScheduleItem): boolean {
  const startKey = dateKeyFromIso(schedule.startsAt)
  const endKey = dateKeyFromIso(schedule.endsAt)
  if (startKey && dateKey < startKey) return false
  if (endKey && dateKey > endKey) return false
  return true
}

function formatDateLabel(dateKey: string) {
  const date = new Date(`${dateKey}T00:00:00`)
  if (Number.isNaN(date.getTime())) return dateKey
  return date.toLocaleDateString('ko-KR', {
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  })
}

function mapScheduleDoc(
  doc: FirebaseFirestore.DocumentSnapshot<FirebaseFirestore.DocumentData>
): LeagueScheduleItem {
  const data = doc.data() ?? {}
  return {
    id: doc.id,
    name: normalizeText(data.name),
    linkedAuctionId: normalizeText(data.linked_auction_id) || null,
    linkedLeagueName: normalizeLeagueName(data.linked_league_name),
    rosterSourceType: normalizeRosterSourceType(data.roster_source_type),
    rosterSourceId: normalizeText(data.roster_source_id) || null,
    startsAt: toIsoString(data.starts_at) ?? new Date().toISOString(),
    endsAt: toIsoString(data.ends_at),
    notes: normalizeText(data.notes),
    createdAt:
      toIsoString(data.created_at) ??
      toIsoString(data.starts_at) ??
      new Date().toISOString(),
    status: data.status === 'COMPLETED' ? 'COMPLETED' : 'ACTIVE',
    completedAt: toIsoString(data.completed_at),
    championTeamName: normalizeLeagueName(data.champion_team_name),
    deeplolTournamentName: normalizeLeagueName(data.deeplol_tournament_name),
    deeplolMemberPuuIds: Array.isArray(data.deeplol_member_puu_ids)
      ? data.deeplol_member_puu_ids.filter((value: unknown): value is string => typeof value === 'string')
      : [],
    deeplolPlatformId: normalizeText(data.deeplol_platform_id) || null,
    deeplolPageSize: typeof data.deeplol_page_size === 'number' ? data.deeplol_page_size : 20,
    deeplolMaxAttempts: typeof data.deeplol_max_attempts === 'number' ? data.deeplol_max_attempts : 3,
    deeplolLockLeaseSeconds: typeof data.deeplol_lock_lease_seconds === 'number' ? data.deeplol_lock_lease_seconds : 120,
  }
}

function requireScheduleAdmin(
  code?: string,
  message = '일정을 변경하려면 관리자 코드가 필요합니다.'
): { error?: string } {
  const adminCode = process.env.HALL_OF_FAME_ADMIN_CODE
  if (!adminCode || code !== adminCode) {
    return { error: message }
  }
  return {}
}

export async function verifyScheduleAdminCode(
  code: string
): Promise<{ valid: boolean }> {
  if (isE2EScheduleFixtureEnabled()) {
    return verifyFixtureScheduleAdminCode(code)
  }
  const adminCode = process.env.HALL_OF_FAME_ADMIN_CODE
  if (!adminCode || code !== adminCode) {
    return { valid: false }
  }
  return { valid: true }
}

function matchToClient(match: Record<string, unknown>): LeagueScheduleMatch {
  const format = normalizeLeagueMatchFormat({
    winsToClinch:
      typeof match.wins_to_clinch === 'number'
        ? match.wins_to_clinch
        : DEFAULT_LEAGUE_MATCH_FORMAT.winsToClinch,
    maxGames:
      typeof match.max_games === 'number'
        ? match.max_games
        : DEFAULT_LEAGUE_MATCH_FORMAT.maxGames,
  })
  const setLogs = normalizeLeagueSetLogs(match.set_logs, format.maxGames)
  const scoreFromLogs = summarizeLeagueSetLogs(setLogs)
  const rawWinner = normalizeText(match.winner)
  const fallbackHomeScore =
    setLogs.length > 0
      ? scoreFromLogs.homeScore
      : rawWinner === 'HOME'
        ? format.winsToClinch
        : 0
  const fallbackAwayScore =
    setLogs.length > 0
      ? scoreFromLogs.awayScore
      : rawWinner === 'AWAY'
        ? format.winsToClinch
        : 0
  const homeScore =
    setLogs.length > 0
      ? scoreFromLogs.homeScore
      : normalizeLeagueSetScore(match.home_score ?? fallbackHomeScore)
  const awayScore =
    setLogs.length > 0
      ? scoreFromLogs.awayScore
      : normalizeLeagueSetScore(match.away_score ?? fallbackAwayScore)
  const winner = deriveLeagueMatchWinner({
    homeScore,
    awayScore,
    format,
  })
  const isCompleted =
    winner !== 'PENDING' &&
    (typeof match.is_completed === 'boolean'
      ? match.is_completed
      : isCompletedLeagueMatch({ homeScore, awayScore, format }))

  return {
    id: normalizeText(match.id) || crypto.randomUUID(),
    startsAt: normalizeLeagueMatchStartTime(match.starts_at),
    homeTeamName: normalizeText(match.home_team_name),
    awayTeamName: normalizeText(match.away_team_name),
    stageLabel: normalizeLeagueStageLabel(match.stage_label),
    format,
    setLogs,
    homeScore,
    awayScore,
    winner,
    isCompleted,
    note: normalizeText(match.note),
    createdAt: toIsoString(match.created_at),
    updatedAt: toIsoString(match.updated_at),
  }
}

async function getScheduleById(scheduleId: string): Promise<LeagueScheduleItem | null> {
  if (isGoogleSheetsBackendEnabled()) {
    return getLeagueScheduleFromSheets(scheduleId)
  }
  const doc = await adminDb.collection('league_schedules').doc(scheduleId).get()
  if (!doc.exists) return null
  return mapScheduleDoc(doc)
}

function rosterPlayersFromArchive(players: unknown[]): LeagueRosterPlayer[] {
  if (!Array.isArray(players)) return []
  return players.map((player) => {
    const data = typeof player === 'object' && player !== null ? player : {}
    return {
      name: normalizeText((data as Record<string, unknown>).name),
      tier: normalizeText((data as Record<string, unknown>).tier),
      mainPosition: normalizeText((data as Record<string, unknown>).main_position),
      subPosition: normalizeText((data as Record<string, unknown>).sub_position),
      soldPrice:
        typeof (data as Record<string, unknown>).sold_price === 'number'
          ? ((data as Record<string, unknown>).sold_price as number)
          : null,
    }
  })
}

function prependCaptainToRoster(
  players: LeagueRosterPlayer[],
  options: {
    captainMode: 'IN_ROSTER' | 'COACH_ONLY'
    leaderName: string
    leaderPosition?: string
  }
): LeagueRosterPlayer[] {
  if (options.captainMode !== 'IN_ROSTER' || !options.leaderName.trim()) {
    return players
  }

  return [
    {
      name: options.leaderName,
      tier: '팀장',
      mainPosition: options.leaderPosition?.trim() || '',
      subPosition: '',
      soldPrice: null,
    },
    ...players,
  ]
}

async function getHallOfFameArchiveIdSet(): Promise<Set<string>> {
  if (isGoogleSheetsBackendEnabled()) {
    const entries = await listHallOfFameEntriesFromSheets()
    return new Set(
      entries
        .map((entry) => entry.archive_id)
        .filter((archiveId) => archiveId.trim().length > 0),
    )
  }
  const snapshot = await adminDb.collection('hall_of_fame').get()
  return new Set(
    snapshot.docs
      .map((doc) => doc.data().archive_id)
      .filter(
        (archiveId): archiveId is string =>
          typeof archiveId === 'string' && archiveId.trim().length > 0
      )
  )
}

function mapArchiveRosterTeam(
  archiveId: string,
  scheduleName: string,
  record: Record<string, unknown>
): LeagueRosterTeam | null {
  const name = normalizeText(record.name)
  if (!name) return null
  const leaderName = normalizeText(record.leader_name)
  const rawPlayers = Array.isArray(record.players) ? (record.players as unknown[]) : []
  const captainMode = inferCaptainModeFromRoster(record.captain_mode, {
    leaderName,
    players: rawPlayers.map((player) =>
      typeof player === 'object' && player !== null
        ? (player as { name?: string | null })
        : {}
    ),
  })

  return {
    id: normalizeText(record.id) || archiveId,
    name,
    leaderName,
    captainMode,
    pointBalance: typeof record.point_balance === 'number' ? record.point_balance : 0,
    players: rosterPlayersFromArchive(
      rawPlayers
    ).sort((a, b) => a.name.localeCompare(b.name, 'ko-KR')),
    source: 'archive',
    auctionKey: `archive:${archiveId}`,
    auctionName: scheduleName,
  }
}

async function loadRosterTeamsFromRoomDoc(
  roomDoc: FirebaseFirestore.DocumentSnapshot<FirebaseFirestore.DocumentData>,
  fallbackName: string
): Promise<LeagueRosterTeam[]> {
  if (!roomDoc.exists) return []

  const roomData = roomDoc.data() ?? {}
  const [teamsSnap, playersSnap] = await Promise.all([
    roomDoc.ref.collection('teams').get(),
    roomDoc.ref.collection('players').get(),
  ])

  const playersByTeam = new Map<string, LeagueRosterPlayer[]>()
  playersSnap.docs.forEach((playerDoc) => {
    const data = playerDoc.data()
    const teamId = normalizeText(data.team_id)
    if (!teamId || data.status !== 'SOLD') return

    const next = playersByTeam.get(teamId) ?? []
    next.push({
      name: normalizeText(data.name),
      tier: normalizeText(data.tier),
      mainPosition: normalizeText(data.main_position),
      subPosition: normalizeText(data.sub_position),
      soldPrice: typeof data.sold_price === 'number' ? data.sold_price : null,
    })
    playersByTeam.set(teamId, next)
  })

  const roomName =
    normalizeText(roomData.schedule_name) || normalizeText(roomData.name) || fallbackName
  const captainMode = normalizeCaptainMode(roomData.captain_mode)

  const teams: LeagueRosterTeam[] = []

  teamsSnap.docs.forEach((teamDoc) => {
    const data = teamDoc.data()
    const name = normalizeText(data.name)
    if (!name) return

    teams.push({
      id: teamDoc.id,
      name,
      leaderName: normalizeText(data.leader_name),
      captainMode,
      pointBalance: typeof data.point_balance === 'number' ? data.point_balance : 0,
      players: prependCaptainToRoster(
        (playersByTeam.get(teamDoc.id) ?? []).sort((a, b) =>
          a.name.localeCompare(b.name, 'ko-KR')
        ),
        {
          captainMode,
          leaderName: normalizeText(data.leader_name),
          leaderPosition: normalizeText(data.leader_position),
        }
      ),
      source: 'room',
      auctionKey: `room:${roomDoc.id}`,
      auctionName: roomName,
    })
  })

  return teams
}

function loadRosterTeamsFromArchiveDoc(
  archiveDoc: FirebaseFirestore.DocumentSnapshot<FirebaseFirestore.DocumentData>,
  fallbackName: string
): LeagueRosterTeam[] {
  if (!archiveDoc.exists) return []

  const data = archiveDoc.data() ?? {}
  const scheduleName =
    normalizeText(data.schedule_name || data.room_name) || fallbackName
  const resultSnapshot = Array.isArray(data.result_snapshot) ? data.result_snapshot : []

  return resultSnapshot
    .map((team) => {
      const teamData = typeof team === 'object' && team !== null ? team : {}
      return mapArchiveRosterTeam(archiveDoc.id, scheduleName, teamData as Record<string, unknown>)
    })
    .filter((team): team is LeagueRosterTeam => team !== null)
}

function loadRosterTeamsFromSheetArchive(
  archive: AuctionArchiveSheetRecord,
  fallbackName: string,
): LeagueRosterTeam[] {
  const scheduleName =
    normalizeText(archive.schedule_name || archive.room_name) || fallbackName
  return archive.result_snapshot
    .map((team) =>
      mapArchiveRosterTeam(
        archive.id,
        scheduleName,
        team as unknown as Record<string, unknown>,
      ),
    )
    .filter((team): team is LeagueRosterTeam => team !== null)
}

async function listMergedArchivesForScheduleSheets(): Promise<AuctionArchiveSheetRecord[]> {
  const sheetArchives = await listAuctionArchivesFromSheets()
  const byId = new Map<string, AuctionArchiveSheetRecord>(
    sheetArchives.map((archive) => [archive.id, archive]),
  )

  if (hasFirebaseAdminEnvConfig()) {
    try {
      const archiveSnapshot = await adminDb.collection('auction_archives').get()
      for (const doc of archiveSnapshot.docs) {
        if (byId.has(doc.id)) continue
        const data = doc.data()
        byId.set(doc.id, {
          id: doc.id,
          room_id: normalizeText(data.room_id),
          room_name: normalizeText(data.room_name),
          schedule_id: normalizeText(data.schedule_id) || null,
          schedule_name: normalizeText(data.schedule_name) || null,
          linked_auction_id: normalizeText(data.linked_auction_id) || null,
          linked_league_name: normalizeText(data.linked_league_name) || null,
          room_created_at: toIsoString(data.room_created_at),
          closed_at: toIsoString(data.closed_at) ?? '',
          team_assignment:
            typeof data.team_assignment === 'object' && data.team_assignment !== null
              ? (data.team_assignment as AuctionArchiveSheetRecord['team_assignment'])
              : null,
          result_snapshot: Array.isArray(data.result_snapshot)
            ? (data.result_snapshot as AuctionArchiveSheetRecord['result_snapshot'])
            : [],
        })
      }
    } catch (error) {
      console.warn('[schedules] Firestore hybrid archive fallback skipped', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return Array.from(byId.values())
}

async function findArchiveDataForScheduleSheets(
  archiveId: string,
): Promise<Record<string, unknown> | null> {
  const sheetArchive = await getAuctionArchiveFromSheets(archiveId)
  if (sheetArchive) {
    return sheetArchive as unknown as Record<string, unknown>
  }

  if (hasFirebaseAdminEnvConfig()) {
    try {
      const archiveSnap = await adminDb.collection('auction_archives').doc(archiveId).get()
      if (archiveSnap.exists) {
        return (archiveSnap.data() ?? {}) as Record<string, unknown>
      }
    } catch (error) {
      console.warn('[schedules] Firestore archive lookup skipped', {
        archiveId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return null
}

async function loadRosterTeamsInSheetsMode(
  schedule: LeagueScheduleItem,
): Promise<LeagueRosterTeam[]> {
  if (schedule.rosterSourceType === 'room' && schedule.rosterSourceId && hasFirebaseAdminEnvConfig()) {
    try {
      const roomDoc = await adminDb.collection('rooms').doc(schedule.rosterSourceId).get()
      const roomTeams = await loadRosterTeamsFromRoomDoc(roomDoc, schedule.name)
      if (roomTeams.length > 0) return roomTeams
    } catch (error) {
      console.warn('[schedules] Firestore room roster lookup skipped', {
        roomId: schedule.rosterSourceId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (schedule.rosterSourceType === 'archive' && schedule.rosterSourceId) {
    const sheetArchive = await getAuctionArchiveFromSheets(schedule.rosterSourceId)
    if (sheetArchive) {
      const archiveTeams = loadRosterTeamsFromSheetArchive(sheetArchive, schedule.name)
      if (archiveTeams.length > 0) return archiveTeams
    }
    if (hasFirebaseAdminEnvConfig()) {
      try {
        const archiveDoc = await adminDb
          .collection('auction_archives')
          .doc(schedule.rosterSourceId)
          .get()
        const archiveTeams = loadRosterTeamsFromArchiveDoc(archiveDoc, schedule.name)
        if (archiveTeams.length > 0) return archiveTeams
      } catch (error) {
        console.warn('[schedules] Firestore archive roster lookup skipped', {
          archiveId: schedule.rosterSourceId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  if (schedule.linkedAuctionId) {
    const legacySheetArchive = await getAuctionArchiveFromSheets(schedule.linkedAuctionId)
    if (legacySheetArchive) {
      const archiveTeams = loadRosterTeamsFromSheetArchive(legacySheetArchive, schedule.name)
      if (archiveTeams.length > 0) return archiveTeams
    }
    if (hasFirebaseAdminEnvConfig()) {
      try {
        const legacyArchiveDoc = await adminDb
          .collection('auction_archives')
          .doc(schedule.linkedAuctionId)
          .get()
        const legacyArchiveTeams = loadRosterTeamsFromArchiveDoc(legacyArchiveDoc, schedule.name)
        if (legacyArchiveTeams.length > 0) return legacyArchiveTeams
      } catch (error) {
        console.warn('[schedules] Firestore legacy archive lookup skipped', {
          archiveId: schedule.linkedAuctionId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  const rosterMap = new Map<string, LeagueRosterTeam>()
  const [excludedArchiveIds, archives] = await Promise.all([
    getHallOfFameArchiveIdSet(),
    listMergedArchivesForScheduleSheets(),
  ])
  const hasLinkedAuction = Boolean(schedule.linkedAuctionId)
  const hasLinkedLeague = Boolean(schedule.linkedLeagueName)

  if (hasFirebaseAdminEnvConfig()) {
    try {
      const rooms = await adminDb.collection('rooms').get()
      for (const roomDoc of rooms.docs) {
        const roomData = roomDoc.data()
        const scheduleId = normalizeText(roomData.schedule_id)
        const linkedAuctionId = normalizeText(roomData.linked_auction_id)
        const linkedLeagueName = normalizeLeagueName(roomData.linked_league_name)
        const scheduleName = normalizeText(roomData.schedule_name)
        const matchesSchedule = hasLinkedAuction
          ? linkedAuctionId === schedule.linkedAuctionId
          : hasLinkedLeague
            ? linkedLeagueName === schedule.linkedLeagueName ||
              scheduleName === schedule.linkedLeagueName
            : scheduleId === schedule.id || scheduleName === schedule.name

        if (!matchesSchedule) continue
        const roomTeams = await loadRosterTeamsFromRoomDoc(roomDoc, schedule.name)
        roomTeams.forEach((team) => {
          rosterMap.set(team.name, team)
        })
      }
    } catch (error) {
      console.warn('[schedules] Firestore rooms roster scan skipped', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  archives.forEach((archive) => {
    if (excludedArchiveIds.has(archive.id)) return

    const scheduleId = normalizeText(archive.schedule_id)
    const linkedAuctionId = normalizeText(archive.linked_auction_id)
    const linkedLeagueName = normalizeLeagueName(archive.linked_league_name)
    const scheduleName = normalizeText(archive.schedule_name || archive.room_name)
    const matchesSchedule = hasLinkedAuction
      ? linkedAuctionId === schedule.linkedAuctionId || archive.id === schedule.linkedAuctionId
      : hasLinkedLeague
        ? linkedLeagueName === schedule.linkedLeagueName ||
          scheduleName === schedule.linkedLeagueName
        : scheduleId === schedule.id || scheduleName === schedule.name

    if (!matchesSchedule) return

    loadRosterTeamsFromSheetArchive(archive, scheduleName || schedule.name).forEach((team) => {
      if (rosterMap.has(team.name)) return
      rosterMap.set(team.name, team)
    })
  })

  return Array.from(rosterMap.values()).sort((a, b) => a.name.localeCompare(b.name, 'ko-KR'))
}

async function loadRosterTeams(schedule: LeagueScheduleItem): Promise<LeagueRosterTeam[]> {
  if (isGoogleSheetsBackendEnabled()) {
    return loadRosterTeamsInSheetsMode(schedule)
  }

  if (schedule.rosterSourceType === 'room' && schedule.rosterSourceId) {
    const roomDoc = await adminDb.collection('rooms').doc(schedule.rosterSourceId).get()
    const roomTeams = await loadRosterTeamsFromRoomDoc(roomDoc, schedule.name)
    if (roomTeams.length > 0) return roomTeams
  }

  if (schedule.rosterSourceType === 'archive' && schedule.rosterSourceId) {
    const archiveDoc = await adminDb
      .collection('auction_archives')
      .doc(schedule.rosterSourceId)
      .get()
    const archiveTeams = loadRosterTeamsFromArchiveDoc(archiveDoc, schedule.name)
    if (archiveTeams.length > 0) return archiveTeams
  }

  if (schedule.linkedAuctionId) {
    const legacyArchiveDoc = await adminDb
      .collection('auction_archives')
      .doc(schedule.linkedAuctionId)
      .get()
    const legacyArchiveTeams = loadRosterTeamsFromArchiveDoc(legacyArchiveDoc, schedule.name)
    if (legacyArchiveTeams.length > 0) return legacyArchiveTeams
  }

  const rosterMap = new Map<string, LeagueRosterTeam>()
  const [rooms, excludedArchiveIds, archiveSnapshot] = await Promise.all([
    adminDb.collection('rooms').get(),
    getHallOfFameArchiveIdSet(),
    adminDb.collection('auction_archives').get(),
  ])
  const hasLinkedAuction = Boolean(schedule.linkedAuctionId)
  const hasLinkedLeague = Boolean(schedule.linkedLeagueName)

  for (const roomDoc of rooms.docs) {
    const roomData = roomDoc.data()
    const scheduleId = normalizeText(roomData.schedule_id)
    const linkedAuctionId = normalizeText(roomData.linked_auction_id)
    const linkedLeagueName = normalizeLeagueName(roomData.linked_league_name)
    const scheduleName = normalizeText(roomData.schedule_name)
    const matchesSchedule = hasLinkedAuction
      ? linkedAuctionId === schedule.linkedAuctionId
      : hasLinkedLeague
      ? linkedLeagueName === schedule.linkedLeagueName ||
        scheduleName === schedule.linkedLeagueName
      : scheduleId === schedule.id || scheduleName === schedule.name

    if (!matchesSchedule) continue
    const roomTeams = await loadRosterTeamsFromRoomDoc(roomDoc, schedule.name)
    roomTeams.forEach((team) => {
      rosterMap.set(team.name, team)
    })
  }

  archiveSnapshot.docs.forEach((archiveDoc) => {
    if (excludedArchiveIds.has(archiveDoc.id)) return

    const data = archiveDoc.data()
    const scheduleId = normalizeText(data.schedule_id)
    const linkedAuctionId = normalizeText(data.linked_auction_id)
    const linkedLeagueName = normalizeLeagueName(data.linked_league_name)
    const scheduleName = normalizeText(data.schedule_name || data.room_name)
    const matchesSchedule = hasLinkedAuction
      ? linkedAuctionId === schedule.linkedAuctionId || archiveDoc.id === schedule.linkedAuctionId
      : hasLinkedLeague
      ? linkedLeagueName === schedule.linkedLeagueName ||
        scheduleName === schedule.linkedLeagueName
      : scheduleId === schedule.id || scheduleName === schedule.name

    if (!matchesSchedule) return

    loadRosterTeamsFromArchiveDoc(archiveDoc, scheduleName || schedule.name).forEach((team) => {
      if (rosterMap.has(team.name)) return
      rosterMap.set(team.name, team)
    })
  })

  return Array.from(rosterMap.values()).sort((a, b) => a.name.localeCompare(b.name, 'ko-KR'))
}

function validateScheduleMatchTeams(
  matches: Array<{ homeTeamName: string; awayTeamName: string }>,
  rosterTeams: LeagueRosterTeam[]
): { error?: string } {
  if (matches.length === 0) return {}

  const rosterTeamNames = new Set(rosterTeams.map((team) => team.name))
  if (
    rosterTeamNames.size === 0 ||
    matches.some(
      (match) =>
        !rosterTeamNames.has(match.homeTeamName) || !rosterTeamNames.has(match.awayTeamName)
    )
  ) {
    return { error: '일정 로스터에 없는 팀은 저장할 수 없습니다.' }
  }

  const assignedTeamNames = new Set<string>()
  for (const match of matches) {
    for (const teamName of [match.homeTeamName, match.awayTeamName]) {
      if (assignedTeamNames.has(teamName)) {
        return { error: '같은 날짜에 같은 팀을 여러 경기에 배정할 수 없습니다.' }
      }
      assignedTeamNames.add(teamName)
    }
  }

  return {}
}

export async function getLeagueScheduleCatalog(): Promise<LeagueScheduleCatalog> {
  if (isE2EScheduleFixtureEnabled()) {
    return getFixtureLeagueScheduleCatalog()
  }
  try {
    if (isGoogleSheetsBackendEnabled()) {
      const [schedules, excludedArchiveIds, archives] = await Promise.all([
        listLeagueSchedulesFromSheets(),
        getHallOfFameArchiveIdSet(),
        listMergedArchivesForScheduleSheets(),
      ])

      const leagueOptions = archives
        .filter((archive) => !excludedArchiveIds.has(archive.id))
        .map((archive) => ({
          id: archive.id,
          name:
            normalizeLeagueName(archive.room_name) ||
            normalizeLeagueName(archive.schedule_name) ||
            '이름 없는 경매',
          closedAt: archive.closed_at || null,
        }))
        .sort((a, b) => {
          const left = a.closedAt ?? ''
          const right = b.closedAt ?? ''
          return right.localeCompare(left, 'ko-KR')
        })

      return {
        leagueOptions,
        schedules,
      }
    }

    const [scheduleSnapshot, excludedArchiveIds, archiveSnapshot] = await Promise.all([
      adminDb.collection('league_schedules').orderBy('starts_at', 'desc').limit(50).get(),
      getHallOfFameArchiveIdSet(),
      adminDb.collection('auction_archives').orderBy('closed_at', 'desc').get(),
    ])

    const leagueOptions = archiveSnapshot.docs
      .filter((doc) => !excludedArchiveIds.has(doc.id))
      .map((doc) => {
        const data = doc.data()
        return {
          id: doc.id,
          name: normalizeLeagueName(data.room_name) || normalizeLeagueName(data.schedule_name) || '이름 없는 경매',
          closedAt: toIsoString(data.closed_at),
        }
      })
      .sort((a, b) => {
        const left = a.closedAt ?? ''
        const right = b.closedAt ?? ''
        return right.localeCompare(left, 'ko-KR')
      })

    const schedules: LeagueScheduleItem[] = scheduleSnapshot.docs.map(mapScheduleDoc)

    return {
      leagueOptions,
      schedules,
    }
  } catch (err) {
    console.error('getLeagueScheduleCatalog error:', err)
    return {
      leagueOptions: [],
      schedules: [],
    }
  }
}

export async function createLeagueSchedule(
  payload: CreateLeagueSchedulePayload,
  adminCode?: string
): Promise<{ error?: string; schedule?: LeagueScheduleItem }> {
  if (isE2EScheduleFixtureEnabled()) {
    return createFixtureLeagueSchedule(payload, adminCode)
  }
  const { error: adminError } = requireScheduleAdmin(
    adminCode,
    '일정을 생성하려면 관리자 코드가 필요합니다.'
  )
  if (adminError) return { error: adminError }

  const linkedAuctionId = payload.linkedAuctionId?.trim() || null
  const linkedLeagueName = payload.linkedLeagueName?.trim() || null
  const rosterSourceType = payload.rosterSourceType ?? (linkedAuctionId ? 'archive' : null)
  const rosterSourceId = payload.rosterSourceId?.trim() || linkedAuctionId
  const name = payload.name.trim()
  const notes = payload.notes?.trim() || ''
  const deeplolTournamentName = payload.deeplolTournamentName?.trim() || null
  const deeplolMemberPuuIds = Array.from(
    new Set((payload.deeplolMemberPuuIds ?? []).map((value) => value.trim()).filter(Boolean)),
  )
  const deeplolPlatformId = payload.deeplolPlatformId?.trim().toUpperCase() || null
  const deeplolPageSize = Math.min(Math.max(Math.floor(payload.deeplolPageSize ?? 20), 1), 100)
  const deeplolMaxAttempts = Math.min(Math.max(Math.floor(payload.deeplolMaxAttempts ?? 3), 1), 5)
  const deeplolLockLeaseSeconds = Math.min(Math.max(Math.floor(payload.deeplolLockLeaseSeconds ?? 120), 30), 900)

  if (!name) return { error: '일정 이름을 입력해주세요.' }

  if (rosterSourceType === 'archive' && rosterSourceId) {
    if (isGoogleSheetsBackendEnabled()) {
      const archiveData = await findArchiveDataForScheduleSheets(rosterSourceId)
      if (!archiveData || !hasConfirmedTeamAssignment(archiveData)) {
        return { error: '일정 생성 전 최종 팀 배정을 확정해주세요.' }
      }
    } else {
      const archiveSnap = await adminDb.collection('auction_archives').doc(rosterSourceId).get()
      const archiveData = archiveSnap.exists ? archiveSnap.data() ?? {} : {}
      if (!archiveSnap.exists || !hasConfirmedTeamAssignment(archiveData)) {
        return { error: '일정 생성 전 최종 팀 배정을 확정해주세요.' }
      }
    }
  }

  const rawStartDate = new Date(payload.startsAt)
  if (Number.isNaN(rawStartDate.getTime())) {
    return { error: '시작 일정을 확인해주세요.' }
  }
  const startDate = startOfSelectedDay(rawStartDate)

  let endDate: Date | null = null
  if (payload.endsAt) {
    const rawEndDate = new Date(payload.endsAt)
    if (Number.isNaN(rawEndDate.getTime())) {
      return { error: '종료 일정을 확인해주세요.' }
    }
    endDate = startOfSelectedDay(rawEndDate)
    if (endDate.getTime() < startDate.getTime()) {
      return { error: '종료 일정은 시작 일정 이후여야 합니다.' }
    }
  }

  try {
    if (isGoogleSheetsBackendEnabled()) {
      const schedule = await createLeagueScheduleInSheets({
        name,
        linked_auction_id: linkedAuctionId,
        linked_league_name: linkedLeagueName,
        roster_source_type: rosterSourceType,
        roster_source_id: rosterSourceId,
        starts_at: startDate.toISOString(),
        ends_at: endDate ? endDate.toISOString() : null,
        notes,
        deeplol_tournament_name: deeplolTournamentName,
        deeplol_member_puu_ids: deeplolMemberPuuIds,
        deeplol_platform_id: deeplolPlatformId,
        deeplol_page_size: deeplolPageSize,
        deeplol_max_attempts: deeplolMaxAttempts,
        deeplol_lock_lease_seconds: deeplolLockLeaseSeconds,
      })
      return { schedule }
    }

    const docRef = await adminDb.collection('league_schedules').add({
      name,
      linked_auction_id: linkedAuctionId,
      linked_league_name: linkedLeagueName,
      roster_source_type: rosterSourceType,
      roster_source_id: rosterSourceId,
      starts_at: Timestamp.fromDate(startDate),
      ends_at: endDate ? Timestamp.fromDate(endDate) : null,
      notes,
      status: 'ACTIVE',
      completed_at: null,
      champion_team_name: null,
      deeplol_tournament_name: deeplolTournamentName,
      deeplol_member_puu_ids: deeplolMemberPuuIds,
      deeplol_platform_id: deeplolPlatformId,
      deeplol_page_size: deeplolPageSize,
      deeplol_max_attempts: deeplolMaxAttempts,
      deeplol_lock_lease_seconds: deeplolLockLeaseSeconds,
      created_at: FieldValue.serverTimestamp(),
    })

    return {
      schedule: {
        id: docRef.id,
        name,
        linkedAuctionId,
        linkedLeagueName,
        rosterSourceType,
        rosterSourceId,
        startsAt: startDate.toISOString(),
        endsAt: endDate ? endDate.toISOString() : null,
        notes,
        createdAt: new Date().toISOString(),
        status: 'ACTIVE',
        completedAt: null,
        championTeamName: null,
        deeplolTournamentName,
        deeplolMemberPuuIds,
        deeplolPlatformId,
        deeplolPageSize,
        deeplolMaxAttempts,
        deeplolLockLeaseSeconds,
      },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : '알 수 없는 오류'
    return { error: message }
  }
}

export async function getDeeplolMemberCatalog(
  scheduleId: string,
  adminCode?: string,
  serverId = '351',
): Promise<{ error?: string; members?: DeeplolMember[] }> {
  const { error: adminError } = requireScheduleAdmin(
    adminCode,
    'Deeplol 구성원을 불러오려면 관리자 코드가 필요합니다.',
  )
  if (adminError) return { error: adminError }
  if (!scheduleId.trim()) return { error: '일정 ID가 필요합니다.' }

  try {
    const schedule = await getScheduleById(scheduleId.trim())
    if (!schedule) return { error: '일정을 찾을 수 없습니다.' }
    const members = await fetchDeeplolMembers(serverId.trim() || '351')
    if (members.length === 0) {
      return { error: 'Deeplol 구성원 응답에서 PUUID를 찾지 못했습니다.' }
    }
    return { members }
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Deeplol 구성원을 불러오지 못했습니다.' }
  }
}

export interface DeeplolParticipantRegistration {
  puuId: string
  riotName?: string | null
  riotTag?: string | null
  teamId: string
  teamName: string
  position?: string | null
}

export async function saveDeeplolParticipants(
  scheduleId: string,
  members: DeeplolParticipantRegistration[],
  adminCode?: string,
): Promise<{ error?: string; savedCount?: number }> {
  const { error: adminError } = requireScheduleAdmin(
    adminCode,
    'Deeplol 구성원을 저장하려면 관리자 코드가 필요합니다.',
  )
  if (adminError) return { error: adminError }

  const normalizedScheduleId = scheduleId.trim()
  if (!normalizedScheduleId) return { error: '일정 ID가 필요합니다.' }
  if (!Array.isArray(members) || members.length === 0) return { error: '저장할 Deeplol 구성원이 없습니다.' }

  try {
    const schedule = await getScheduleById(normalizedScheduleId)
    if (!schedule) return { error: '일정을 찾을 수 없습니다.' }
    const rosterTeams = await loadRosterTeams(schedule)
    const rosterById = new Map(rosterTeams.map((team) => [team.id, team]))
    const rosterByName = new Map(rosterTeams.map((team) => [normalizeText(team.name), team]))
    const seenPuuIds = new Set<string>()
    const normalizedMembers = members.map((member) => {
      const puuId = normalizeText(member.puuId)
      const teamId = normalizeText(member.teamId)
      const teamName = normalizeText(member.teamName)
      const team = rosterById.get(teamId) ?? rosterByName.get(teamName)
      if (!puuId) throw new Error('PUUID가 비어 있는 구성원이 있습니다.')
      if (seenPuuIds.has(puuId)) throw new Error(`중복된 PUUID가 있습니다: ${puuId}`)
      seenPuuIds.add(puuId)
      if (!team) throw new Error(`리그 로스터에 없는 팀입니다: ${teamName || teamId}`)
      return {
        puuId,
        riotName: normalizeText(member.riotName) || null,
        riotTag: normalizeText(member.riotTag) || null,
        teamId: team.id,
        teamName: team.name,
        position: normalizeText(member.position) || null,
      }
    })

    if (isGoogleSheetsBackendEnabled()) {
      const existingParticipants = await listDeeplolParticipantsFromSheets(normalizedScheduleId)
      const existingPuuIds = existingParticipants.map((item) => item.puuId).filter(Boolean)
      const mergedPuuIds = Array.from(
        new Set([
          ...(schedule.deeplolMemberPuuIds ?? []),
          ...existingPuuIds,
          ...normalizedMembers.map((member) => member.puuId),
        ]),
      )
      await saveDeeplolParticipantsInSheets({
        scheduleId: normalizedScheduleId,
        participants: normalizedMembers.map((member) => ({
          puu_id: member.puuId,
          riot_name: member.riotName,
          riot_tag: member.riotTag,
          team_id: member.teamId,
          team_name: member.teamName,
          position: member.position,
          status: 'ACTIVE',
        })),
        mergedPuuIds,
      })
    } else {
      const batch = adminDb.batch()
      const scheduleRef = adminDb.collection('league_schedules').doc(normalizedScheduleId)
      const participantsRef = scheduleRef.collection('deeplol_participants')
      const existingParticipantSnapshot = await participantsRef.get()
      const existingPuuIds = existingParticipantSnapshot.docs
        .map((doc) => {
          const data = doc.data() as Record<string, unknown>
          return normalizeText(data.puu_id)
        })
        .filter(Boolean)
      const mergedPuuIds = Array.from(new Set([
        ...(schedule.deeplolMemberPuuIds ?? []),
        ...existingPuuIds,
        ...normalizedMembers.map((member) => member.puuId),
      ]))
      normalizedMembers.forEach((member) => {
        batch.set(participantsRef.doc(encodeURIComponent(member.puuId)), {
          puu_id: member.puuId,
          riot_name: member.riotName,
          riot_tag: member.riotTag,
          team_id: member.teamId,
          team_name: member.teamName,
          position: member.position,
          status: 'ACTIVE',
          updated_at: FieldValue.serverTimestamp(),
        }, { merge: true })
      })
      batch.set(scheduleRef, {
        deeplol_member_puu_ids: mergedPuuIds,
        updated_at: FieldValue.serverTimestamp(),
      }, { merge: true })
      await batch.commit()
    }
    console.info('[deeplol-roster-save]', JSON.stringify({
      scheduleId: normalizedScheduleId,
      savedCount: normalizedMembers.length,
      mappings: normalizedMembers.map((member) => ({
        teamId: member.teamId,
        teamName: member.teamName,
        riotName: member.riotName,
        riotTag: member.riotTag,
        normalizedPlayerKey: normalizeRosterPlayerKey(member.riotName),
        puuIdSuffix: member.puuId.slice(-8),
        specialCharacter: /[^\p{L}\p{N}\s#_-]/u.test(member.riotName ?? ''),
      })),
    }))
    return { savedCount: normalizedMembers.length }
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Deeplol 구성원 저장에 실패했습니다.' }
  }
}

export async function updateLeagueScheduleDeeplolTournamentName(
  scheduleId: string,
  tournamentName: string,
  adminCode?: string,
): Promise<{ error?: string; schedule?: LeagueScheduleItem }> {
  if (isE2EScheduleFixtureEnabled()) {
    return { error: 'E2E 일정에서는 Deeplol 토너먼트명 수정을 지원하지 않습니다.' }
  }

  const { error: adminError } = requireScheduleAdmin(
    adminCode,
    '토너먼트명을 수정하려면 관리자 코드가 필요합니다.',
  )
  if (adminError) return { error: adminError }

  const normalizedScheduleId = scheduleId.trim()
  const normalizedTournamentName = tournamentName.trim()
  if (!normalizedScheduleId) return { error: '일정 ID가 필요합니다.' }
  if (!normalizedTournamentName) return { error: 'Deeplol 토너먼트명을 입력해주세요.' }

  try {
    if (isGoogleSheetsBackendEnabled()) {
      const existing = await getLeagueScheduleFromSheets(normalizedScheduleId)
      if (!existing) return { error: '일정을 찾을 수 없습니다.' }
      const schedule = await updateLeagueScheduleTournamentNameInSheets(
        normalizedScheduleId,
        normalizedTournamentName,
      )
      return { schedule }
    }

    const scheduleRef = adminDb.collection('league_schedules').doc(normalizedScheduleId)
    const scheduleSnap = await scheduleRef.get()
    if (!scheduleSnap.exists) return { error: '일정을 찾을 수 없습니다.' }

    await scheduleRef.update({
      deeplol_tournament_name: normalizedTournamentName,
      updated_at: FieldValue.serverTimestamp(),
    })

    const schedule = await getScheduleById(normalizedScheduleId)
    return schedule ? { schedule } : { error: '수정된 일정을 다시 불러오지 못했습니다.' }
  } catch (err) {
    return { error: err instanceof Error ? err.message : '토너먼트명 수정에 실패했습니다.' }
  }
}

export async function getLeagueScheduleTimeline(
  scheduleId: string
): Promise<LeagueScheduleTimeline> {
  if (isE2EScheduleFixtureEnabled()) {
    return getFixtureLeagueScheduleTimeline(scheduleId)
  }
  try {
    const schedule = await getScheduleById(scheduleId)
    if (!schedule) {
      return {
        schedule: null,
        days: [],
        rosterTeams: [],
        deeplolParticipants: [],
        availableTeamNames: [],
        nextMatches: [],
      }
    }

    if (isGoogleSheetsBackendEnabled()) {
      const [sheetDays, rosterTeams, deeplolParticipants] = await Promise.all([
        getLeagueScheduleMatchDaysFromSheets(scheduleId),
        loadRosterTeams(schedule),
        listDeeplolParticipantsFromSheets(scheduleId),
      ])

      const days: LeagueScheduleDay[] = sheetDays.map((day) => {
        const matches = sortLeagueMatches(day.matches.map((match) => matchToClient(match)))
        return {
          id: day.date_key,
          dateKey: day.date_key,
          dateLabel: formatDateLabel(day.date_key),
          matches,
          memos: day.memos,
        }
      })

      const availableTeamNames = rosterTeams.map((team) => team.name)
      logDeeplolRosterMapping(scheduleId, rosterTeams, deeplolParticipants)

      return {
        schedule,
        days,
        rosterTeams,
        deeplolParticipants,
        availableTeamNames,
        nextMatches: buildNextMatches(days),
      }
    }

    const scheduleRef = adminDb.collection('league_schedules').doc(scheduleId)
    const [daysSnapshot, rosterTeams, participantsSnapshot] = await Promise.all([
      scheduleRef.collection('match_days').orderBy('date_key', 'asc').get(),
      loadRosterTeams(schedule),
      scheduleRef.collection('deeplol_participants').get(),
    ])

    const deeplolParticipants: LeagueDeeplolParticipant[] = participantsSnapshot.docs
      .map((doc) => {
        const data = doc.data()
        const puuId = normalizeText(data.puu_id ?? data.puuId ?? doc.id)
        if (!puuId) return null
        return {
          puuId,
          riotName: normalizeText(data.riot_name ?? data.riotName) || null,
          riotTag: normalizeText(data.riot_tag ?? data.riotTag) || null,
          teamId: normalizeText(data.team_id ?? data.teamId) || null,
          teamName: normalizeText(data.team_name ?? data.teamName) || null,
          position: normalizeText(data.position) || null,
          status: data.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
        } satisfies LeagueDeeplolParticipant
      })
      .filter((participant): participant is LeagueDeeplolParticipant => participant !== null)

    const days: LeagueScheduleDay[] = daysSnapshot.docs.map((doc) => {
      const data = doc.data()
      const rawMatches = Array.isArray(data.matches) ? data.matches : []
      const matches = sortLeagueMatches(
        rawMatches.map((match) => matchToClient(match as Record<string, unknown>))
      )
      const memos = Array.isArray(data.memos)
        ? data.memos
            .filter((memo): memo is string => typeof memo === 'string')
            .map((memo) => memo.trim())
            .filter(Boolean)
        : []
      const dateKey = normalizeText(data.date_key)
      return {
        id: doc.id,
        dateKey,
        dateLabel: formatDateLabel(dateKey),
        matches,
        ...(memos.length > 0 ? { memos } : {}),
      }
    })

    const availableTeamNames = rosterTeams.map((team) => team.name)
    logDeeplolRosterMapping(scheduleId, rosterTeams, deeplolParticipants)

    return {
      schedule,
      days,
      rosterTeams,
      deeplolParticipants,
      availableTeamNames,
      nextMatches: buildNextMatches(days),
    }
  } catch (err) {
    console.error('getLeagueScheduleTimeline error:', err)
    return {
      schedule: null,
      days: [],
      rosterTeams: [],
      deeplolParticipants: [],
      availableTeamNames: [],
      nextMatches: [],
    }
  }
}

interface SanitizedDayMatchInput {
  id: string
  startsAt: string
  homeTeamName: string
  awayTeamName: string
  stageLabel: string
  format: {
    winsToClinch: number
    maxGames: number
  }
}

function buildPersistedDayMatches(
  sanitizedMatches: SanitizedDayMatchInput[],
  existingMatches: Record<string, unknown>[],
  nowValue: unknown,
): Record<string, unknown>[] {
  const existingMap = new Map(
    existingMatches.map((match) => [normalizeText(match.id), match] as const),
  )

  return sanitizedMatches
    .map((match) => {
      const prev = existingMap.get(match.id)
      const prevClient = prev ? matchToClient(prev) : null
      const canPreserveResult =
        prevClient &&
        prevClient.homeTeamName === match.homeTeamName &&
        prevClient.awayTeamName === match.awayTeamName &&
        prevClient.format.winsToClinch === match.format.winsToClinch &&
        prevClient.format.maxGames === match.format.maxGames &&
        isCompletedLeagueMatch({
          homeScore: prevClient.homeScore,
          awayScore: prevClient.awayScore,
          format: match.format,
        })

      const homeScore = canPreserveResult ? prevClient.homeScore : 0
      const awayScore = canPreserveResult ? prevClient.awayScore : 0
      const winner = deriveLeagueMatchWinner({
        homeScore,
        awayScore,
        format: match.format,
      })

      return {
        id: match.id,
        starts_at: match.startsAt,
        home_team_name: match.homeTeamName,
        away_team_name: match.awayTeamName,
        stage_label: match.stageLabel,
        wins_to_clinch: match.format.winsToClinch,
        max_games: match.format.maxGames,
        set_logs: canPreserveResult
          ? prevClient.setLogs.map((setLog) => ({
              set_number: setLog.setNumber,
              winner: setLog.winner,
              note: setLog.note,
            }))
          : [],
        home_score: homeScore,
        away_score: awayScore,
        winner,
        is_completed: winner !== 'PENDING',
        note: canPreserveResult ? prevClient.note : '',
        created_at: prev?.created_at ?? nowValue,
        updated_at: nowValue,
      }
    })
    .sort((left, right) =>
      String(left.starts_at).localeCompare(String(right.starts_at), 'ko-KR'),
    )
}

function applyMatchResultUpdate(
  rawMatches: Record<string, unknown>[],
  args: {
    matchId: string
    homeScore: number
    awayScore: number
    setLogs?: Array<{ winner: 'HOME' | 'AWAY'; note?: string }>
    note?: string
  },
  nowValue: unknown,
): Record<string, unknown>[] {
  const nextMatches = [...rawMatches]
  const matchIndex = nextMatches.findIndex(
    (match) => normalizeText(match.id) === args.matchId.trim(),
  )

  if (matchIndex < 0) {
    throw new Error('해당 경기를 찾을 수 없습니다.')
  }

  const currentMatch = matchToClient(nextMatches[matchIndex])
  const nextNote = normalizeText(args.note)
  const setLogs = normalizeLeagueSetLogs(
    args.setLogs?.map((setLog) => ({
      winner: setLog.winner,
      note: setLog.note,
    })) ?? [],
    currentMatch.format.maxGames,
  )
  const derivedScoreFromLogs = summarizeLeagueSetLogs(setLogs)
  const hasSetLogs = setLogs.length > 0
  const homeScore = hasSetLogs
    ? derivedScoreFromLogs.homeScore
    : normalizeLeagueSetScore(args.homeScore)
  const awayScore = hasSetLogs
    ? derivedScoreFromLogs.awayScore
    : normalizeLeagueSetScore(args.awayScore)

  if (homeScore > currentMatch.format.maxGames || awayScore > currentMatch.format.maxGames) {
    throw new Error(
      `세트 스코어는 최대 ${currentMatch.format.maxGames}세트를 넘길 수 없습니다.`,
    )
  }

  const winner = deriveLeagueMatchWinner({
    homeScore,
    awayScore,
    format: currentMatch.format,
  })

  if (winner === 'PENDING') {
    throw new Error(
      `${currentMatch.format.maxGames}판 ${currentMatch.format.winsToClinch}선승 규칙에 맞는 최종 세트 스코어를 입력해주세요.`,
    )
  }

  nextMatches[matchIndex] = {
    ...nextMatches[matchIndex],
    wins_to_clinch: currentMatch.format.winsToClinch,
    max_games: currentMatch.format.maxGames,
    set_logs: setLogs.map((setLog) => ({
      set_number: setLog.setNumber,
      winner: setLog.winner,
      note: setLog.note,
    })),
    home_score: homeScore,
    away_score: awayScore,
    winner,
    is_completed: true,
    note: nextNote,
    updated_at: nowValue,
  }

  return nextMatches
}

export async function saveLeagueScheduleDay(
  scheduleId: string,
  payload: SaveLeagueScheduleDayPayload,
  adminCode?: string
): Promise<{ error?: string }> {
  if (isE2EScheduleFixtureEnabled()) {
    return saveFixtureLeagueScheduleDay(scheduleId, payload, adminCode)
  }
  const { error: adminError } = requireScheduleAdmin(
    adminCode,
    '일정을 저장하려면 관리자 코드가 필요합니다.'
  )
  if (adminError) return { error: adminError }

  const dateKey = toDateKey(payload.dateKey)
  if (!dateKey) return { error: '날짜를 다시 확인해주세요.' }

  const sanitizedMatches = payload.matches
    .map((match) => ({
      id: normalizeText(match.id) || crypto.randomUUID(),
      startsAt: normalizeLeagueMatchStartTime(match.startsAt),
      homeTeamName: normalizeText(match.homeTeamName),
      awayTeamName: normalizeText(match.awayTeamName),
      stageLabel: normalizeLeagueStageLabel(match.stageLabel),
      format: normalizeLeagueMatchFormat({
        winsToClinch: match.winsToClinch,
        maxGames: match.maxGames,
      }),
    }))
    .filter((match) => match.startsAt && match.homeTeamName && match.awayTeamName)

  if (sanitizedMatches.some((match) => match.homeTeamName === match.awayTeamName)) {
    return { error: '같은 팀끼리의 경기는 저장할 수 없습니다.' }
  }

  try {
    const schedule = await getScheduleById(scheduleId)
    if (!schedule) return { error: '일정을 찾을 수 없습니다.' }
    if (!isDateKeyInScheduleRange(dateKey, schedule)) {
      return { error: '일정 기간 안의 날짜만 저장할 수 있습니다.' }
    }
    const rosterTeams = await loadRosterTeams(schedule)
    const { error: teamError } = validateScheduleMatchTeams(sanitizedMatches, rosterTeams)
    if (teamError) return { error: teamError }

    if (isGoogleSheetsBackendEnabled()) {
      const existingDays = await getLeagueScheduleMatchDaysFromSheets(scheduleId)
      const existingDay = existingDays.find((day) => day.date_key === dateKey)
      const nowIso = new Date().toISOString()
      const nextMatches = buildPersistedDayMatches(
        sanitizedMatches,
        existingDay?.matches ?? [],
        nowIso,
      )
      await saveLeagueScheduleDayInSheets({
        scheduleId,
        dateKey,
        matches: nextMatches,
        expectedRevision: existingDay?.revision,
      })
      return {}
    }

    const now = Timestamp.now()
    const scheduleRef = adminDb.collection('league_schedules').doc(scheduleId)
    const dayRef = adminDb
      .collection('league_schedules')
      .doc(scheduleId)
      .collection('match_days')
      .doc(dateKey)

    await adminDb.runTransaction(async (transaction) => {
      const [scheduleSnap, existingSnap] = await Promise.all([
        transaction.get(scheduleRef),
        transaction.get(dayRef),
      ])

      if (!scheduleSnap.exists) {
        throw new Error('일정을 찾을 수 없습니다.')
      }

      const latestSchedule = mapScheduleDoc(scheduleSnap)
      if (!isDateKeyInScheduleRange(dateKey, latestSchedule)) {
        throw new Error('일정 기간 안의 날짜만 저장할 수 있습니다.')
      }

      const existingMatches = Array.isArray(existingSnap.data()?.matches)
        ? (existingSnap.data()?.matches as Record<string, unknown>[])
        : []
      const nextMatches = buildPersistedDayMatches(sanitizedMatches, existingMatches, now)

      transaction.set(
        dayRef,
        {
          date_key: dateKey,
          matches: nextMatches,
          revision: (typeof existingSnap.data()?.revision === 'number'
            ? existingSnap.data()?.revision
            : 0) + 1,
          updated_at: FieldValue.serverTimestamp(),
        },
        { merge: true }
      )
    })

    return {}
  } catch (err) {
    const message = err instanceof Error ? err.message : '알 수 없는 오류'
    return { error: message }
  }
}

export async function registerLeagueMatchResult(args: {
  scheduleId: string
  dateKey: string
  matchId: string
  homeScore: number
  awayScore: number
  setLogs?: Array<{ winner: 'HOME' | 'AWAY'; note?: string }>
  note?: string
  adminCode?: string
}): Promise<{ error?: string }> {
  if (isE2EScheduleFixtureEnabled()) {
    return registerFixtureLeagueMatchResult(args)
  }
  const { error: adminError } = requireScheduleAdmin(
    args.adminCode,
    '경기 결과를 등록하려면 관리자 코드가 필요합니다.'
  )
  if (adminError) return { error: adminError }

  const dateKey = toDateKey(args.dateKey)
  if (!dateKey) return { error: '날짜를 다시 확인해주세요.' }
  if (!args.matchId.trim()) return { error: '경기를 선택해주세요.' }

  try {
    if (isGoogleSheetsBackendEnabled()) {
      const [schedule, days] = await Promise.all([
        getLeagueScheduleFromSheets(args.scheduleId),
        getLeagueScheduleMatchDaysFromSheets(args.scheduleId),
      ])
      if (!schedule) return { error: '일정을 찾을 수 없습니다.' }
      const existingDay = days.find((day) => day.date_key === dateKey)
      if (!existingDay) return { error: '해당 날짜의 경기를 찾을 수 없습니다.' }

      const updatedMatches = applyMatchResultUpdate(
        existingDay.matches,
        args,
        new Date().toISOString(),
      )
      await saveLeagueScheduleDayInSheets({
        scheduleId: args.scheduleId,
        dateKey,
        matches: updatedMatches,
        expectedRevision: existingDay.revision,
      })
      return {}
    }

    const now = Timestamp.now()
    const scheduleRef = adminDb.collection('league_schedules').doc(args.scheduleId)
    const dayRef = adminDb
      .collection('league_schedules')
      .doc(args.scheduleId)
      .collection('match_days')
      .doc(dateKey)

    await adminDb.runTransaction(async (transaction) => {
      const [scheduleSnap, daySnap] = await Promise.all([
        transaction.get(scheduleRef),
        transaction.get(dayRef),
      ])

      if (!scheduleSnap.exists) {
        throw new Error('일정을 찾을 수 없습니다.')
      }
      if (!daySnap.exists) {
        throw new Error('해당 날짜의 경기를 찾을 수 없습니다.')
      }

      const rawMatches = Array.isArray(daySnap.data()?.matches)
        ? (daySnap.data()?.matches as Record<string, unknown>[])
        : []
      const updatedMatches = applyMatchResultUpdate(rawMatches, args, now)

      transaction.update(dayRef, {
        matches: updatedMatches,
        revision: (typeof daySnap.data()?.revision === 'number' ? daySnap.data()?.revision : 0) + 1,
        updated_at: FieldValue.serverTimestamp(),
      })
    })

    return {}
  } catch (err) {
    const message = err instanceof Error ? err.message : '알 수 없는 오류'
    return { error: message }
  }
}

export async function deleteLeagueSchedule(
  scheduleId: string,
  adminCode?: string
): Promise<{ error?: string }> {
  if (isE2EScheduleFixtureEnabled()) {
    return deleteFixtureLeagueSchedule(scheduleId, adminCode)
  }
  if (!scheduleId.trim()) return { error: '일정을 선택해주세요.' }
  const { error: adminError } = requireScheduleAdmin(
    adminCode,
    '일정을 삭제하려면 관리자 코드가 필요합니다.'
  )
  if (adminError) return { error: adminError }

  try {
    const normalizedScheduleId = scheduleId.trim()
    if (isGoogleSheetsBackendEnabled()) {
      await deleteLeagueScheduleInSheets(normalizedScheduleId)
      return {}
    }

    const scheduleRef = adminDb.collection('league_schedules').doc(normalizedScheduleId)
    await adminDb.recursiveDelete(scheduleRef)
    await adminDb.collection('hall_of_fame').doc(`schedule:${normalizedScheduleId}`).delete()
    return {}
  } catch (err) {
    const message = err instanceof Error ? err.message : '알 수 없는 오류'
    return { error: message }
  }
}

export async function completeLeagueSchedule(args: {
  scheduleId: string
  championTeamName: string
  adminCode?: string
}): Promise<{ error?: string }> {
  if (isE2EScheduleFixtureEnabled()) {
    return completeFixtureLeagueSchedule(args)
  }
  const scheduleId = args.scheduleId.trim()
  const championTeamName = normalizeText(args.championTeamName)
  const { error: adminError } = requireScheduleAdmin(
    args.adminCode,
    '일정을 종료하려면 관리자 코드가 필요합니다.'
  )
  if (adminError) return { error: adminError }

  if (!scheduleId) return { error: '일정을 선택해주세요.' }
  if (!championTeamName) return { error: '최종 우승팀을 선택해주세요.' }

  try {
    const schedule = await getScheduleById(scheduleId)
    if (!schedule) return { error: '일정을 찾을 수 없습니다.' }
    if (schedule.status === 'COMPLETED') {
      return { error: '이미 종료된 일정입니다.' }
    }

    const rosterTeams = await loadRosterTeams(schedule)
    const championTeam = rosterTeams.find((team) => team.name === championTeamName)
    if (!championTeam) {
      return { error: '우승팀 정보를 찾을 수 없습니다.' }
    }

    const wonAt = new Date().toISOString()
    const hallOfFameArchiveId = `schedule:${scheduleId}`

    if (isGoogleSheetsBackendEnabled()) {
      await completeLeagueScheduleInSheets({
        scheduleId,
        championTeamName: championTeam.name,
        hallOfFameEntry: {
          id: hallOfFameArchiveId,
          archive_id: hallOfFameArchiveId,
          room_id: `schedule:${scheduleId}`,
          season_name: schedule.name,
          season_label: null,
          winning_team_name: championTeam.name,
          winning_team_leader: championTeam.leaderName,
          winning_team_players: championTeam.players.map((player) => ({
            name: player.name,
            sold_price: player.soldPrice,
          })),
          won_at: wonAt,
        },
      })
      return {}
    }

    const scheduleRef = adminDb.collection('league_schedules').doc(scheduleId)
    const hallOfFameDocRef = adminDb.collection('hall_of_fame').doc(hallOfFameArchiveId)

    await adminDb.runTransaction(async (transaction) => {
      const scheduleSnap = await transaction.get(scheduleRef)
      if (!scheduleSnap.exists) {
        throw new Error('일정을 찾을 수 없습니다.')
      }

      const latestSchedule = mapScheduleDoc(scheduleSnap)
      if (latestSchedule.status === 'COMPLETED') {
        throw new Error('이미 종료된 일정입니다.')
      }

      transaction.set(hallOfFameDocRef, {
        archive_id: hallOfFameArchiveId,
        room_id: `schedule:${scheduleId}`,
        season_name: latestSchedule.name,
        winning_team_name: championTeam.name,
        winning_team_leader: championTeam.leaderName,
        winning_team_players: championTeam.players.map((player) => ({
          name: player.name,
          sold_price: player.soldPrice,
        })),
        won_at: wonAt,
        registered_at: FieldValue.serverTimestamp(),
      })

      transaction.update(scheduleRef, {
        status: 'COMPLETED',
        champion_team_name: championTeam.name,
        completed_at: FieldValue.serverTimestamp(),
        archived_at: FieldValue.serverTimestamp(),
      })
    })

    return {}
  } catch (err) {
    const message = err instanceof Error ? err.message : '알 수 없는 오류'
    return { error: message }
  }
}

function extractTeamNumberMappingFromAssignment(
  teamAssignment: unknown,
  rosterTeams: LeagueRosterTeam[],
  resultSnapshot?: unknown,
): Map<number, string> {
  const result = new Map<number, string>()
  if (typeof teamAssignment !== 'object' || teamAssignment === null) return result

  const rawAssignments = (teamAssignment as Record<string, unknown>).assignments
  if (!Array.isArray(rawAssignments)) return result

  const rosterById = new Map(rosterTeams.map((team) => [team.id, team.name]))
  const snapshotById = new Map<string, string>()
  if (Array.isArray(resultSnapshot)) {
    for (const item of resultSnapshot) {
      if (typeof item !== 'object' || item === null) continue
      const record = item as Record<string, unknown>
      const id = normalizeText(record.id)
      const name = normalizeText(record.name)
      if (id && name) snapshotById.set(id, name)
    }
  }

  for (const item of rawAssignments) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const auctionTeamId = normalizeText(record.auction_team_id ?? record.auctionTeamId)
    const assignedTeamId =
      typeof record.assigned_team_id === 'number'
        ? record.assigned_team_id
        : typeof record.assignedTeamId === 'number'
          ? record.assignedTeamId
          : null
    if (!auctionTeamId || assignedTeamId === null) continue
    const resolvedName = rosterById.get(auctionTeamId) ?? snapshotById.get(auctionTeamId)
    if (resolvedName) {
      result.set(assignedTeamId, resolvedName)
    }
  }

  return result
}

async function loadTeamNumberMapping(
  schedule: LeagueScheduleItem,
  rosterTeams: LeagueRosterTeam[],
): Promise<Map<number, string>> {
  const archiveId =
    (schedule.rosterSourceType === 'archive' ? schedule.rosterSourceId : null) ??
    schedule.linkedAuctionId

  if (archiveId) {
    if (isGoogleSheetsBackendEnabled()) {
      const archiveData = await findArchiveDataForScheduleSheets(archiveId)
      if (archiveData) {
        const mapped = extractTeamNumberMappingFromAssignment(
          archiveData.team_assignment,
          rosterTeams,
          archiveData.result_snapshot,
        )
        if (mapped.size > 0) return mapped
      }
    } else {
      const archiveSnap = await adminDb.collection('auction_archives').doc(archiveId).get()
      if (archiveSnap.exists) {
        const data = archiveSnap.data() ?? {}
        const mapped = extractTeamNumberMappingFromAssignment(
          data.team_assignment,
          rosterTeams,
          data.result_snapshot,
        )
        if (mapped.size > 0) return mapped
      }
    }
  }

  if (
    schedule.rosterSourceType === 'room' &&
    schedule.rosterSourceId &&
    (!isGoogleSheetsBackendEnabled() || hasFirebaseAdminEnvConfig())
  ) {
    try {
      const roomSnap = await adminDb.collection('rooms').doc(schedule.rosterSourceId).get()
      if (roomSnap.exists) {
        const data = roomSnap.data() ?? {}
        const mapped = extractTeamNumberMappingFromAssignment(data.team_assignment, rosterTeams)
        if (mapped.size > 0) return mapped
      }
    } catch (error) {
      console.warn('[schedules] room team assignment lookup skipped', {
        roomId: schedule.rosterSourceId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return new Map<number, string>()
}

export async function listAvailableCalendarSheets(
  adminCode?: string,
): Promise<{ error?: string; sheets?: string[] }> {
  if (isE2EScheduleFixtureEnabled()) {
    return { sheets: [] }
  }
  const { error: adminError } = requireScheduleAdmin(
    adminCode,
    '시트 탭 목록을 조회하려면 관리자 코드가 필요합니다.',
  )
  if (adminError) return { error: adminError }

  if (!getGoogleSheetsBackendConfig().appsScriptUrl) {
    return { error: 'GOOGLE_SHEETS_APPS_SCRIPT_URL 환경 변수가 설정되지 않았습니다.' }
  }

  try {
    const sheets = await listCalendarSheetsFromSheets()
    return { sheets }
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : '구글 시트 탭 목록을 불러오지 못했습니다.',
    }
  }
}

export async function importCalendarSheetToSchedule(args: {
  scheduleId: string
  sheetName: string
  defaultStartTime?: string
  year?: number
  adminCode?: string
}): Promise<ImportCalendarSheetResult> {
  if (isE2EScheduleFixtureEnabled()) {
    return { error: 'E2E 일정에서는 구글 시트 달력 불러오기를 지원하지 않습니다.' }
  }

  const { error: adminError } = requireScheduleAdmin(
    args.adminCode,
    '달력 시트를 불러오려면 관리자 코드가 필요합니다.',
  )
  if (adminError) return { error: adminError }

  const scheduleId = args.scheduleId.trim()
  const sheetName = args.sheetName.trim()
  if (!scheduleId) return { error: '일정을 선택해주세요.' }
  if (!sheetName) return { error: '불러올 구글 시트 탭 이름을 입력해주세요.' }
  if (!getGoogleSheetsBackendConfig().appsScriptUrl) {
    return { error: 'GOOGLE_SHEETS_APPS_SCRIPT_URL 환경 변수가 설정되지 않았습니다.' }
  }

  try {
    const schedule = await getScheduleById(scheduleId)
    if (!schedule) return { error: '일정을 찾을 수 없습니다.' }

    const rosterTeams = await loadRosterTeams(schedule)
    const teamNumberToName = await loadTeamNumberMapping(schedule, rosterTeams)
    const rosterTeamNames = rosterTeams.map((team) => team.name)

    const grid = await readCalendarGridFromSheets(sheetName)
    const scheduleStartDate = new Date(schedule.startsAt)
    const fallbackYear = !Number.isNaN(scheduleStartDate.getTime())
      ? scheduleStartDate.getFullYear()
      : undefined
    const fallbackMonth = !Number.isNaN(scheduleStartDate.getTime())
      ? scheduleStartDate.getMonth() + 1
      : undefined

    const parsed = parseCalendarGrid({
      rows: grid.rows,
      mergedRanges: grid.mergedRanges,
      year: args.year ?? fallbackYear,
      fallbackMonth,
      defaultStartTime: args.defaultStartTime,
      teamNumberToName,
      rosterTeamNames,
    })

    if (parsed.headerRowIndex < 0) {
      return {
        error:
          parsed.warnings[0] ||
          '달력에서 요일 헤더(일 · 월 · 화 · 수 · 목 · 금 · 토)를 찾지 못했습니다.',
      }
    }

    const warnings = [...parsed.warnings]
    const inRangeDays = parsed.days.filter((day) => {
      if (isDateKeyInScheduleRange(day.dateKey, schedule)) return true
      warnings.push(`${day.dateKey}는 현재 일정 기간 밖이어서 제외되었습니다.`)
      return false
    })

    if (inRangeDays.length === 0) {
      return {
        error: '현재 일정 기간 안에서 가져올 매치업이나 메모를 찾지 못했습니다.',
        skippedWarnings: warnings,
      }
    }

    const existingMatchesByDate = new Map<string, Record<string, unknown>[]>()
    if (isGoogleSheetsBackendEnabled()) {
      const existingDays = await getLeagueScheduleMatchDaysFromSheets(scheduleId)
      existingDays.forEach((day) => {
        existingMatchesByDate.set(day.date_key, day.matches)
      })
    } else {
      const existingSnapshot = await adminDb
        .collection('league_schedules')
        .doc(scheduleId)
        .collection('match_days')
        .get()
      existingSnapshot.docs.forEach((doc) => {
        const data = doc.data()
        const dateKey = normalizeText(data.date_key) || doc.id
        const rawMatches = Array.isArray(data.matches)
          ? (data.matches as Record<string, unknown>[])
          : []
        existingMatchesByDate.set(dateKey, rawMatches)
      })
    }

    const nowValue = isGoogleSheetsBackendEnabled() ? new Date().toISOString() : Timestamp.now()
    const batchDays: Array<{
      dateKey: string
      matches: Record<string, unknown>[]
      memos: string[]
    }> = []

    let importedMatchesCount = 0
    let importedMemosCount = 0

    for (const day of inRangeDays) {
      const existingRawMatches = existingMatchesByDate.get(day.dateKey) ?? []
      const existingIdByPair = new Map<string, string>()
      for (const existing of existingRawMatches) {
        const pairKey = `${normalizeText(existing.home_team_name)}::${normalizeText(existing.away_team_name)}`
        const existingId = normalizeText(existing.id)
        if (existingId && !existingIdByPair.has(pairKey)) {
          existingIdByPair.set(pairKey, existingId)
        }
      }

      const validDayMatches = day.matches.filter((match) => match.homeTeamName !== match.awayTeamName)
      const teamCheck = validateScheduleMatchTeams(validDayMatches, rosterTeams)
      let sanitizedMatches: SanitizedDayMatchInput[] = []
      if (validDayMatches.length > 0 && teamCheck.error) {
        warnings.push(`${day.dateKey}: ${teamCheck.error}`)
      } else {
        sanitizedMatches = validDayMatches.map((match) => {
          const pairKey = `${match.homeTeamName}::${match.awayTeamName}`
          return {
            id: existingIdByPair.get(pairKey) ?? crypto.randomUUID(),
            startsAt: normalizeLeagueMatchStartTime(match.startsAt) || '21:30',
            homeTeamName: match.homeTeamName,
            awayTeamName: match.awayTeamName,
            stageLabel: normalizeLeagueStageLabel(match.stageLabel),
            format: normalizeLeagueMatchFormat({}),
          }
        })
      }

      const persistedMatches =
        sanitizedMatches.length > 0
          ? buildPersistedDayMatches(sanitizedMatches, existingRawMatches, nowValue)
          : existingRawMatches

      importedMatchesCount += sanitizedMatches.length
      importedMemosCount += day.memos.length
      batchDays.push({
        dateKey: day.dateKey,
        matches: persistedMatches,
        memos: day.memos,
      })
    }

    if (isGoogleSheetsBackendEnabled()) {
      await saveLeagueScheduleDaysBatchInSheets({
        scheduleId,
        days: batchDays,
      })
    } else {
      const batch = adminDb.batch()
      const daysCollection = adminDb
        .collection('league_schedules')
        .doc(scheduleId)
        .collection('match_days')
      for (const day of batchDays) {
        batch.set(
          daysCollection.doc(day.dateKey),
          {
            date_key: day.dateKey,
            matches: day.matches,
            memos: day.memos,
            revision: FieldValue.increment(1),
            updated_at: FieldValue.serverTimestamp(),
          },
          { merge: true },
        )
      }
      await batch.commit()
    }

    return {
      sheetName: grid.sheetName,
      importedDaysCount: batchDays.length,
      importedMatchesCount,
      importedMemosCount,
      skippedWarnings: warnings.slice(0, 12),
    }
  } catch (err) {
    return {
      error:
        err instanceof Error ? err.message : '구글 시트 달력을 불러오는 중 오류가 발생했습니다.',
    }
  }
}
