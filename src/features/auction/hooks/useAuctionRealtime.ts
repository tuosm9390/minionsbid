'use client'

import { useEffect, useRef } from 'react'
import {
  collection,
  doc,
  onSnapshot,
  query,
  orderBy,
  limitToLast,
  Unsubscribe,
  Timestamp,
} from 'firebase/firestore'
import { ref, onValue } from 'firebase/database'
import { useAuctionStore } from '../store/useAuctionStore'
import type {
  Bid,
  Team,
  Player,
  Message,
  Role,
  PresenceUser,
  LiveBidState,
  SealedBidRevealCard,
  TeamAssignmentState,
} from '../store/useAuctionStore'
import { normalizeCaptainMode } from '../utils/roster'
import {
  normalizeAuctionMode,
  normalizeBidIncrement,
} from '../utils/auctionMode'
import { normalizeAuctionTransport } from '../utils/auctionTransport'
import { recoverExpiredAuction } from '../api/auctionActions'
import {
  applyAuctionEventToState,
  getAuctionExpiryWakeUpDelay,
  getAuctionRecoveryKey,
  shouldRecoverExpiredAuction,
  type AppliedAuctionRealtimeState,
  type AuctionEventEnvelope,
} from '../utils/auctionRealtime'
import { recordAuctionLatencyMarker } from '../utils/latencyDebug'
import { getEstimatedServerNow } from '../utils/serverClock'
import { getAuctionClientServices } from '../realtime/clientAdapter'
import { bucketAuctionPlayers, findCurrentAuctionPlayerId } from '../store/auctionSelectors'

// Firestore 문서 데이터 → Store 타입 변환 헬퍼
interface FirestoreRoomData {
  name?: string
  base_point?: number
  members_per_team?: number
  captain_mode?: string
  auction_mode?: string
  bid_increment?: number
  auction_transport?: string
  total_teams?: number
  timer_ends_at?: Timestamp | null
  current_player_id?: string | null
  active_bid?: LiveBidState | null
  auction_revision?: number
  last_auction_event?: AuctionEventEnvelope | null
  created_at?: Timestamp | null
  roomDeleted?: boolean
  next_auction_duration_ms?: number | null
  sealed_bid_phase?: string | null
  sealed_bid_round_id?: string | null
  sealed_bid_round_number?: number
  sealed_bid_min_amount?: number
  sealed_bid_eligible_team_ids?: string[] | null
  sealed_bid_reveal_order?: string[] | null
  sealed_bid_reveal_result?: SealedBidRevealCard[] | null
  sealed_bid_highest_amount?: number
  sealed_bid_tied_team_ids?: string[] | null
  team_assignment?: TeamAssignmentState | null
}

interface FirestoreTeamData {
  name?: string
  point_balance?: number
  roster_slots_used?: number
  roster_slots_total?: number
  leader_name?: string
  leader_tier?: string
  leader_position?: string
  leader_description?: string
  captain_points?: number
}

interface FirestorePlayerData {
  name?: string
  tier?: string
  main_position?: string
  sub_position?: string
  status?: string
  team_id?: string | null
  sold_price?: number | null
  description?: string
  aram_tier?: string
  tft_tier?: string
  desired_team?: string
  room_id?: string
}

interface FirestoreMessageData {
  event_id?: string
  sender_name?: string
  sender_role?: string
  content?: string
  created_at?: Timestamp | null
}

const LATENCY_DEBUG = process.env.NEXT_PUBLIC_DEBUG_LATENCY === '1'
const E2E_AUCTION_FIXTURE = process.env.NEXT_PUBLIC_E2E_AUCTION_FIXTURE === '1'
const RECOVERY_GRACE_MS = 1_500
const RECOVERY_RETRY_DELAY_MS = 2_000
const RECOVERY_MAX_ATTEMPTS = 5
const TIMER_SYNCED = { timerSyncStatus: 'SYNCED' as const, timerSyncLatencyMs: null }

function getTimerSyncState(serverCreatedAt: string | undefined, serverTimeOffset: number) {
  if (!serverCreatedAt) return { timerSyncStatus: 'SYNCED' as const, timerSyncLatencyMs: null }
  const createdAt = Date.parse(serverCreatedAt)
  if (!Number.isFinite(createdAt)) return { timerSyncStatus: 'SYNCED' as const, timerSyncLatencyMs: null }
  const latencyMs = Math.max(0, getEstimatedServerNow(serverTimeOffset) - createdAt)
  return {
    timerSyncStatus: latencyMs >= 3_000 ? 'STALE' as const : latencyMs >= 1_000 ? 'DELAYED' as const : 'SYNCED' as const,
    timerSyncLatencyMs: latencyMs,
  }
}

function timestampToISO(ts: Timestamp | null | undefined): string | null {
  if (!ts) return null
  return ts.toDate().toISOString()
}

function shouldSkipRealtimeAuctionEvent() {
  if (typeof window === 'undefined') return false
  const searchParams = new URLSearchParams(window.location.search)
  return (
    searchParams.get('skipAuctionEvent') === '1' ||
    window.localStorage.getItem('skipAuctionEvent') === '1'
  )
}

function resolveTimerEndsAtFromDuration(event: AuctionEventEnvelope) {
  if (
    event.timerDurationMs == null ||
    (event.type !== 'BID_PLACED' &&
      event.type !== 'AUCTION_STARTED' &&
      event.type !== 'AUCTION_RESUMED')
  ) {
    return event.timerEndsAt
  }

  if (event.timerEndsAt) return event.timerEndsAt
  const serverCreatedAt = Date.parse(event.serverCreatedAt)
  return Number.isFinite(serverCreatedAt)
    ? new Date(serverCreatedAt + event.timerDurationMs).toISOString()
    : null
}

function recordBidLatencyFromEvent(
  event: AuctionEventEnvelope,
  source: 'rtdb' | 'room-fallback',
) {
  if (event.type !== 'BID_PLACED') return
  recordAuctionLatencyMarker({
    eventId: event.eventId,
    roomId: event.roomId,
    playerId: event.currentPlayerId ?? event.liveBid?.player_id ?? null,
    teamId: event.liveBid?.team_id ?? null,
    amount: event.liveBid?.amount ?? null,
    revision: event.revision,
    serverCreatedAt: event.serverCreatedAt,
    appliedAt: Date.now(),
    source,
  })
}

function isCommittedBidSnapshot(data: FirestoreRoomData) {
  return (
    !!data.current_player_id &&
    !!data.timer_ends_at &&
    !!data.active_bid &&
    data.active_bid.player_id === data.current_player_id
  )
}

/**
 * Firebase Firestore + RTDB 기반 실시간 구독 훅.
 *
 * Supabase Broadcast-primary 아키텍처를 대체:
 * - Firestore onSnapshot: rooms, teams, players, messages, bids 실시간 동기화
 * - RTDB onValue: CLOSE_LOTTERY 신호 감시
 *
 * onSnapshot이 초기 데이터 + 실시간 변경을 자동 제공하므로 fetchAll 불필요.
 */
export function useFirebaseRealtime(roomId: string, effectiveRole?: Role | null) {
  const setRealtimeData = useAuctionStore(s => s.setRealtimeData)
  const setRoomNotFound = useAuctionStore(s => s.setRoomNotFound)
  const setLotteryPlayer = useAuctionStore(s => s.setLotteryPlayer)
  const setLiveBid = useAuctionStore(s => s.setLiveBid)
  const setMessages = useAuctionStore(s => s.setMessages)
  const appendMessage = useAuctionStore(s => s.appendMessage)
  const setAuctionEventRevision = useAuctionStore(s => s.setAuctionEventRevision)
  const serverTimeOffset = useAuctionStore(s => s.serverTimeOffset)

  const currentPlayerIdRef = useRef<string | null>(null)
  const bidsUnsubRef = useRef<Unsubscribe | null>(null)
  const lastRecoveryKeyRef = useRef<string | null>(null)
  const expiryWakeUpTimeoutRef = useRef<number | null>(null)
  const rescheduleExpiryRef = useRef<(() => void) | null>(null)
  const latestMessageInitRef = useRef(true)
  const lastLiveMessageIdRef = useRef<string | null>(null)
  const auctionEventHistoryInitRef = useRef(true)
  const auctionEventLiveRef = useRef(false)
  const historyReadyRef = useRef(false)
  const pendingAuctionEventRef = useRef<AuctionEventEnvelope | null>(null)

  useEffect(() => {
    if (!roomId) return
    auctionEventLiveRef.current = false
    let disposed = false
    let recoveryRetryTimeout: number | null = null
    let scheduledExpiry: [string, string, number] | null = null

    // 시계 보정값은 구독을 다시 만들지 않도록 사용 시점에 store에서 읽는다
    const getServerTimeOffset = () => useAuctionStore.getState().serverTimeOffset

    // 한 이벤트의 결과는 한 번에 반영해 중간 상태가 화면에 노출되지 않게 한다
    const commitAppliedState = (
      next: AppliedAuctionRealtimeState,
      event: AuctionEventEnvelope,
    ) => {
      setRealtimeData({
        players: next.players,
        teams: next.teams,
        timerEndsAt: next.timerEndsAt,
        currentPlayerId: next.currentPlayerId,
        sealedBid: next.sealedBid,
        liveBid: next.liveBid,
        lotteryPlayer: next.lotteryPlayer,
        auctionEventRevision: next.revision,
        ...(event.type === 'LOTTERY_DRAWN'
          ? { lotteryStartedAt: event.serverCreatedAt }
          : {}),
      })
    }

    const clearExpiryWakeUp = () => {
      if (expiryWakeUpTimeoutRef.current !== null) {
        window.clearTimeout(expiryWakeUpTimeoutRef.current)
        expiryWakeUpTimeoutRef.current = null
      }
    }

    // 실패하거나 서버가 아직 만료로 보지 않으면 다시 시도한다 (0초에서 멈추는 상황 방지)
    const runRecovery = async (
      recoveryKey: string,
      currentPlayerId: string,
      revision: number,
      attempt = 1,
    ) => {
      let shouldRetry = false
      try {
        const result = await recoverExpiredAuction(roomId)
        shouldRetry = !!result?.error || result?.recovered === false
      } catch (error) {
        console.error('[auction] expired auction recovery failed', { roomId, error })
        shouldRetry = true
      }
      if (!shouldRetry || disposed || attempt >= RECOVERY_MAX_ATTEMPTS) return
      if (lastRecoveryKeyRef.current !== recoveryKey) return

      recoveryRetryTimeout = window.setTimeout(() => {
        const state = useAuctionStore.getState()
        if (
          lastRecoveryKeyRef.current !== recoveryKey ||
          state.currentPlayerId !== currentPlayerId ||
          state.auctionEventRevision > revision
        ) {
          return
        }
        void runRecovery(recoveryKey, currentPlayerId, revision, attempt + 1)
      }, RECOVERY_RETRY_DELAY_MS)
    }

    const triggerRecovery = (
      timerEndsAt: string | null,
      currentPlayerId: string | null,
      revision: number,
    ) => {
      if (!timerEndsAt || !currentPlayerId) {
        lastRecoveryKeyRef.current = null
        return
      }
      const recovery = shouldRecoverExpiredAuction({
        effectiveRole,
        currentPlayerId,
        timerEndsAt,
        graceMs: RECOVERY_GRACE_MS,
        now: getEstimatedServerNow(getServerTimeOffset()),
        recoveryKey: getAuctionRecoveryKey({
          currentPlayerId,
          timerEndsAt,
          revision,
        }),
        lastRecoveryKey: lastRecoveryKeyRef.current,
      })
      if (recovery.shouldRecover && recovery.recoveryKey) {
        lastRecoveryKeyRef.current = recovery.recoveryKey
        if (recoveryRetryTimeout !== null) window.clearTimeout(recoveryRetryTimeout)
        void runRecovery(recovery.recoveryKey, currentPlayerId, revision)
      }
    }

    const scheduleExpiryWakeUp = (
      timerEndsAt: string | null,
      currentPlayerId: string | null,
      revision: number,
    ) => {
      clearExpiryWakeUp()
      scheduledExpiry = null
      if (!timerEndsAt || !currentPlayerId) {
        lastRecoveryKeyRef.current = null
        return
      }
      scheduledExpiry = [timerEndsAt, currentPlayerId, revision]

      const delay = getAuctionExpiryWakeUpDelay(
        timerEndsAt,
        getEstimatedServerNow(getServerTimeOffset()),
        RECOVERY_GRACE_MS,
      )
      expiryWakeUpTimeoutRef.current = window.setTimeout(() => {
        expiryWakeUpTimeoutRef.current = null
        triggerRecovery(timerEndsAt, currentPlayerId, revision)
      }, delay)
    }
    rescheduleExpiryRef.current = () => {
      if (scheduledExpiry) scheduleExpiryWakeUp(...scheduledExpiry)
    }
    const disposeTimers = () => {
      disposed = true
      clearExpiryWakeUp()
      if (recoveryRetryTimeout !== null) window.clearTimeout(recoveryRetryTimeout)
      rescheduleExpiryRef.current = null
    }

    if (E2E_AUCTION_FIXTURE) {
      let cancelled = false
      const fixtureFallbackMode =
        typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('fixtureFallbackMode') === '1'
      const sync = async () => {
        try {
          const response = await fetch(
            `/api/e2e/auction-fixture/state?roomId=${encodeURIComponent(roomId)}`,
            { cache: 'no-store' },
          )
          if (!response.ok) {
            if (response.status === 404) setRoomNotFound()
            return
          }

          const data = (await response.json()) as {
            roomName: string
            basePoint: number
            totalTeams: number
            membersPerTeam: number
            captainMode: string
            auctionMode?: string
            timerEndsAt: string | null
            createdAt: string
            teams: Team[]
            players: Player[]
            bids: Bid[]
            messages: Message[]
            presences: PresenceUser[]
            lotteryPlayer: Player | null
            liveBid: LiveBidState | null
            teamAssignment?: TeamAssignmentState | null
            lastAuctionEvent?: AuctionEventEnvelope | null
            revision: number
          }
          if (cancelled) return

          if (!fixtureFallbackMode) {
            setAuctionEventRevision(data.revision)
            setLiveBid(data.liveBid ?? null)
          }
          setLotteryPlayer(data.lotteryPlayer ?? null)
          setRealtimeData({
            roomName: data.roomName,
            basePoint: data.basePoint,
            totalTeams: data.totalTeams,
            membersPerTeam: data.membersPerTeam,
            captainMode: normalizeCaptainMode(data.captainMode),
            auctionMode: normalizeAuctionMode(data.auctionMode),
            auctionTransport: 'FIREBASE',
            timerEndsAt: data.timerEndsAt,
            currentPlayerId: findCurrentAuctionPlayerId(data.players),
            createdAt: data.createdAt,
            teams: data.teams,
            players: data.players,
            bids: data.bids,
            presences: data.presences,
            teamAssignment: data.teamAssignment ?? null,
          })
          setMessages(data.messages)

          if (fixtureFallbackMode && data.lastAuctionEvent?.eventId) {
            const next = applyAuctionEventToState(useAuctionStore.getState(), data.lastAuctionEvent)
            if (next.applied) {
              recordBidLatencyFromEvent(data.lastAuctionEvent, 'room-fallback')
              commitAppliedState(next, data.lastAuctionEvent)
            }
          }
          if (
            !fixtureFallbackMode &&
            data.lastAuctionEvent?.eventId &&
            data.lastAuctionEvent.revision >= data.revision
          ) {
            recordBidLatencyFromEvent(data.lastAuctionEvent, 'rtdb')
          }

          const currentPlayerId = findCurrentAuctionPlayerId(data.players)
          if (data.timerEndsAt && currentPlayerId) {
          }
          scheduleExpiryWakeUp(data.timerEndsAt, currentPlayerId, data.revision)
          triggerRecovery(data.timerEndsAt, currentPlayerId, data.revision)
        } catch {
          // polling retry on next tick
        }
      }

      void sync()
      const intervalId = window.setInterval(() => {
        void sync()
      }, 100)
      return () => {
        cancelled = true
        disposeTimers()
        window.clearInterval(intervalId)
      }
    }

    const { firestore, rtdb } = getAuctionClientServices()

    const projectCurrentPlayerIntoStore = (currentPlayerId: string | null) => {
      if (!currentPlayerId) return
      const state = useAuctionStore.getState()
      if (state.players.length === 0) return
      const alreadyProjected = state.players.some(
        (player) =>
          player.id === currentPlayerId && player.status === 'IN_AUCTION',
      )
      if (alreadyProjected) return
      const hasCurrentPlayer = state.players.some((player) => player.id === currentPlayerId)
      if (!hasCurrentPlayer) return

      setRealtimeData({
        players: state.players.map((player) =>
          player.id === currentPlayerId
            ? { ...player, status: 'IN_AUCTION' }
            : player.status === 'IN_AUCTION'
              ? { ...player, status: 'WAITING' }
              : player,
        ),
        currentPlayerId,
      })
    }

    const unsubs: Unsubscribe[] = []

    // 1. Room 문서 구독
    const roomUnsub = onSnapshot(doc(firestore, 'rooms', roomId), (snap) => {
      if (!snap.exists()) {
        setRoomNotFound()
        return
      }
      const data = snap.data() as FirestoreRoomData

      if (data.roomDeleted) {
        setRoomNotFound()
        return
      }

      const roomRevision = data.auction_revision ?? 0
      const currentAuctionRevision = useAuctionStore.getState().auctionEventRevision
      // RTDB 이벤트가 이미 더 최신 상태를 적용했으면 Firestore 스냅샷의 경매 상태값으로 덮어쓰지 않음
      // >= 대신 > 사용: 같은 revision의 RTDB 이벤트가 먼저 적용되었을 때 Firestore snapshot이 덮어쓰는 것 방지
      const snapshotIsCurrentOrNewer = roomRevision > currentAuctionRevision
      const fallbackEvent = data.last_auction_event ?? null

      setRealtimeData({
        roomName: data.name ?? null,
        basePoint: data.base_point ?? 1000,
        membersPerTeam: data.members_per_team ?? 5,
        captainMode: normalizeCaptainMode(data.captain_mode),
        auctionMode: normalizeAuctionMode(data.auction_mode),
        bidIncrement: normalizeBidIncrement(data.bid_increment),
        auctionTransport: normalizeAuctionTransport(data.auction_transport),
        totalTeams: data.total_teams ?? 0,
        createdAt: timestampToISO(data.created_at),
        nextAuctionDurationMs: data.next_auction_duration_ms ?? null,
        teamAssignment: data.team_assignment ?? null,
        sealedBid: {
          phase:
            data.sealed_bid_phase === 'ACTIVE' ||
            data.sealed_bid_phase === 'LOCKED' ||
            data.sealed_bid_phase === 'REVEALING' ||
            data.sealed_bid_phase === 'REVEALED' ||
            data.sealed_bid_phase === 'AWARDED' ||
            data.sealed_bid_phase === 'TIE_REBID'
              ? data.sealed_bid_phase
              : null,
          roundId: data.sealed_bid_round_id ?? null,
          roundNumber: data.sealed_bid_round_number ?? 0,
          minAmount: data.sealed_bid_min_amount ?? 0,
          eligibleTeamIds: data.sealed_bid_eligible_team_ids ?? null,
          revealOrder: data.sealed_bid_reveal_order ?? [],
          revealResult: data.sealed_bid_reveal_result ?? [],
          highestAmount: data.sealed_bid_highest_amount ?? 0,
          tiedTeamIds: data.sealed_bid_tied_team_ids ?? [],
        },
        ...(snapshotIsCurrentOrNewer && {
          // timerEndsAt은 RTDB 이벤트(applyLiveAuctionEvent)가 브라우저 클럭 기준으로 관리
          currentPlayerId: data.current_player_id ?? null,
        }),
        // 서버에서 받은 snapshot은 현재 정본이다. 마지막 이벤트가 오래됐다는 이유로 입찰을 막지 않는다.
        ...(snap.metadata?.fromCache ? {} : TIMER_SYNCED),
      })
      const currentPlayerId = data.current_player_id ?? null

      // current_player_id 변경 시 bids 구독 갱신 — fallback event 적용보다 먼저 실행해야 setLiveBid(null)이 덮어쓰이지 않음
      const newPlayerId = currentPlayerId
      if (
        newPlayerId !== currentPlayerIdRef.current &&
        roomRevision >= useAuctionStore.getState().auctionEventRevision
      ) {
        currentPlayerIdRef.current = newPlayerId
        // 재구독으로 같은 선수를 다시 받은 경우에는 이미 적용된 최고 입찰을 유지한다
        if (useAuctionStore.getState().liveBid?.player_id !== newPlayerId) {
          setLiveBid(null)
        }
        // LOTTERY_DRAWN 단계에서는 플레이어가 WAITING 상태를 유지해야 하므로 IN_AUCTION 투영 생략
        if (data.last_auction_event?.type !== 'LOTTERY_DRAWN') {
          projectCurrentPlayerIntoStore(newPlayerId)
        }
        bidsUnsubRef.current?.()

        if (newPlayerId) {
          const bidsRef = ref(rtdb, `bids/${roomId}/${newPlayerId}`)
          bidsUnsubRef.current = onValue(bidsRef, (bidsSnapshot) => {
            const bidsData = bidsSnapshot.val() as Record<
              string,
              {
                id: string
                room_id: string
                player_id: string
                team_id: string
                amount: number
                created_at: string
              }
            > | null
            const bids: Bid[] = bidsData
              ? Object.values(bidsData).sort((a, b) => b.amount - a.amount)
              : []
            setRealtimeData({ bids })
          })
        } else {
          bidsUnsubRef.current = null
          setRealtimeData({ bids: [] })
        }
      }

      if (fallbackEvent?.eventId && roomRevision > useAuctionStore.getState().auctionEventRevision) {
        // Firestore 스냅샷이 RTDB보다 먼저 도착하는 레이스 컨디션 대응:
        // timerDurationMs가 있으면 브라우저 클럭 기준 타이머로 변환하되 서버 정본보다 늦추지 않음
        const resolvedFallbackEvent: AuctionEventEnvelope =
          fallbackEvent.timerDurationMs != null
            ? {
                ...fallbackEvent,
                timerEndsAt: resolveTimerEndsAtFromDuration(fallbackEvent),
              }
            : fallbackEvent
        const next = applyAuctionEventToState(useAuctionStore.getState(), resolvedFallbackEvent)
        if (next.applied) {
          recordBidLatencyFromEvent(fallbackEvent, 'room-fallback')
          commitAppliedState(next, resolvedFallbackEvent)
        }

        // direct bid는 last_auction_event 없이 revision만 올린다. 이벤트보다 앞선 revision의
        // 입찰은 이미 커밋된 정본이므로 후속 broadcast를 기다리지 않고 바로 적용한다.
        if (fallbackEvent.revision < roomRevision && isCommittedBidSnapshot(data)) {
          const activeBid = data.active_bid as LiveBidState
          const committedBidEvent: AuctionEventEnvelope = {
            eventId: activeBid.event_id ?? `room-bid-${roomRevision}`,
            revision: roomRevision,
            roomId,
            type: 'BID_PLACED',
            serverCreatedAt: activeBid.created_at,
            currentPlayerId: data.current_player_id ?? null,
            timerEndsAt: timestampToISO(data.timer_ends_at),
            liveBid: activeBid,
          }
          const nextBid = applyAuctionEventToState(
            useAuctionStore.getState(),
            committedBidEvent,
          )
          if (nextBid.applied) {
            recordBidLatencyFromEvent(committedBidEvent, 'room-fallback')
            commitAppliedState(nextBid, committedBidEvent)
          }
        }
      } else if (
        roomRevision > useAuctionStore.getState().auctionEventRevision &&
        isCommittedBidSnapshot(data)
      ) {
        // Direct bid의 Firestore commit은 정본이다. RTDB/last_auction_event가 늦거나 실패해도
        // bid-shaped snapshot만으로 peer 화면을 수렴시키되, 같은 revision 이벤트를 막지 않도록
        // auctionEventRevision은 올리지 않는다.
        setLiveBid(data.active_bid ?? null)
        setRealtimeData({
          timerEndsAt: timestampToISO(data.timer_ends_at),
          currentPlayerId: data.current_player_id ?? null,
        })
      }
      // 테스트용 RTDB BID_PLACED 누적 타이머 확인을 위해 bid room snapshot의 revision 선반영을 막는다.
      // if (
      //   roomRevision > useAuctionStore.getState().auctionEventRevision &&
      //   data.current_player_id &&
      //   data.timer_ends_at &&
      //   data.active_bid
      // ) {
      //   setAuctionEventRevision(roomRevision)
      // }

      if (LATENCY_DEBUG && data.timer_ends_at) {
        console.info('[latency][client] room snapshot timer', {
          roomId,
          timerEndsAt: timestampToISO(data.timer_ends_at),
          receivedAt: Date.now(),
        })
      }

      const timerEndsAtIso = timestampToISO(data.timer_ends_at)
      if (roomRevision >= useAuctionStore.getState().auctionEventRevision) {
        scheduleExpiryWakeUp(timerEndsAtIso, currentPlayerId, roomRevision)
        triggerRecovery(timerEndsAtIso, currentPlayerId, roomRevision)
      }
    })
    unsubs.push(roomUnsub)

    // 2. Teams 구독
    const teamsUnsub = onSnapshot(
      collection(firestore, 'rooms', roomId, 'teams'),
      (snap) => {
        const teams: Team[] = snap.docs.map((d) => {
          const td = d.data() as FirestoreTeamData
          return {
            id: d.id,
            room_id: roomId,
            name: td.name ?? '',
            point_balance: td.point_balance ?? 0,
            roster_slots_used: td.roster_slots_used,
            roster_slots_total: td.roster_slots_total,
            leader_name: td.leader_name ?? '',
            leader_tier: td.leader_tier ?? '',
            leader_position: td.leader_position ?? '',
            leader_description: td.leader_description ?? '',
            captain_points: td.captain_points ?? 0,
          }
        })
        setRealtimeData({ teams })
      },
    )
    unsubs.push(teamsUnsub)

    // 3. Players 구독
    const playersUnsub = onSnapshot(
      collection(firestore, 'rooms', roomId, 'players'),
      (snap) => {
        const players: Player[] = snap.docs.map((d) => {
          const pd = d.data() as FirestorePlayerData
          return {
            id: d.id,
            room_id: roomId,
            name: pd.name ?? '',
            tier: pd.tier ?? '',
            main_position: pd.main_position ?? '',
            sub_position: pd.sub_position ?? '',
            status: (pd.status ?? 'WAITING') as Player['status'],
            team_id: pd.team_id ?? null,
            sold_price: pd.sold_price ?? null,
            description: pd.description ?? '',
            aram_tier: pd.aram_tier ?? '',
            tft_tier: pd.tft_tier ?? '',
            desired_team: pd.desired_team ?? '',
          }
        })
        const state = useAuctionStore.getState()
        const { playersById } = bucketAuctionPlayers(players)
        const snapshotCurrentPlayerId = findCurrentAuctionPlayerId(players)

        if (snapshotCurrentPlayerId) {
          setRealtimeData({ players, currentPlayerId: snapshotCurrentPlayerId })
          return
        }

        if (
          state.currentPlayerId &&
          playersById.has(state.currentPlayerId)
        ) {
          const snapshotStatus = playersById.get(state.currentPlayerId)?.status
          // SOLD/UNSOLD는 터미널 상태 — Firestore 정본을 그대로 신뢰하고 IN_AUCTION 강제 금지
          if (snapshotStatus === 'SOLD' || snapshotStatus === 'UNSOLD') {
            setRealtimeData({ players, currentPlayerId: null })
            return
          }
          setRealtimeData({
            players: players.map((player) =>
              player.id === state.currentPlayerId
                ? { ...player, status: 'IN_AUCTION' }
                : player.status === 'IN_AUCTION'
                  ? { ...player, status: 'WAITING' }
                  : player,
            ),
            currentPlayerId: state.currentPlayerId,
          })
          return
        }

        setRealtimeData({ players, currentPlayerId: null })
      },
    )
    unsubs.push(playersUnsub)

    // 4. Messages 구독 (최근 200개)
    const messagesQuery = query(
      collection(firestore, 'rooms', roomId, 'messages'),
      orderBy('created_at'),
      limitToLast(200),
    )
    const messagesUnsub = onSnapshot(messagesQuery, (snap) => {
      const messages: Message[] = snap.docs.map((d) => {
        const md = d.data() as FirestoreMessageData
        return {
          id: d.id,
          event_id: md.event_id ?? d.id,
          room_id: roomId,
          sender_name: md.sender_name ?? '',
          sender_role: (md.sender_role ?? 'SYSTEM') as Message['sender_role'],
          content: md.content ?? '',
          created_at: timestampToISO(md.created_at) ?? new Date().toISOString(),
        }
      })
      setMessages(messages)
    })
    unsubs.push(messagesUnsub)

    const applyAuctionEvent = (event: AuctionEventEnvelope, isLive = false) => {
      const state = useAuctionStore.getState()
      const next = applyAuctionEventToState(state, event)
      if (!next.applied) {
        return
      }

      // 종료 시각은 모든 화면이 같아야 하므로 서버 값을 오차 보정 없이 그대로 사용한다
      recordBidLatencyFromEvent(event, 'rtdb')
      commitAppliedState(next, event)
      // 접속 직후 받는 과거 이벤트는 지연이 아니므로 실시간 수신분만 지연을 측정한다
      setRealtimeData(
        isLive && next.timerEndsAt
          ? getTimerSyncState(event.serverCreatedAt, getServerTimeOffset())
          : TIMER_SYNCED,
      )
      scheduleExpiryWakeUp(next.timerEndsAt, next.currentPlayerId, next.revision)
      triggerRecovery(next.timerEndsAt, next.currentPlayerId, next.revision)
    }

    const applyAuctionEventHistory = (events: AuctionEventEnvelope[], isLive = false) => {
      const nextEvents = [...events]
        .filter((event) => !!event?.eventId)
        .sort((a, b) => a.revision - b.revision)

      for (const event of nextEvents) {
        if (event.revision > useAuctionStore.getState().auctionEventRevision) {
          applyAuctionEvent(event, isLive)
        }
      }
    }

    // 5. RTDB: 단일 경매 이벤트 감시
    // 실시간 이벤트는 timerDurationMs로 보정하되 서버 정본보다 늦은 표시 시간을 만들지 않음
    const applyLiveAuctionEvent = (event: AuctionEventEnvelope) => {
      const resolved: AuctionEventEnvelope =
        event.timerDurationMs != null
          ? {
              ...event,
              timerEndsAt: resolveTimerEndsAtFromDuration(event),
            }
          : event
      applyAuctionEvent(resolved, true)
    }

    const auctionEventRef = ref(rtdb, `signals/${roomId}/auctionEvent`)
    const auctionEventUnsub = onValue(auctionEventRef, (snapshot) => {
      if (shouldSkipRealtimeAuctionEvent()) {
        return
      }
      const data = snapshot.val() as AuctionEventEnvelope | null
      if (!data?.eventId) {
        return
      }
      if (!historyReadyRef.current) {
        // 히스토리 재전송이 완료되기 전 — 펜딩 큐에 보관
        pendingAuctionEventRef.current = data
        return
      }
      if (!auctionEventLiveRef.current) {
        // 최초 구독 시 수신되는 초기값은 절대 타임스탬프 사용 (과거 이벤트일 수 있음)
        auctionEventLiveRef.current = true
        applyAuctionEvent(data)
      } else {
        applyLiveAuctionEvent(data)
      }
    })
    unsubs.push(() => auctionEventUnsub())

    const auctionEventHistoryRef = ref(rtdb, `signals/${roomId}/auctionEvents`)
    historyReadyRef.current = false
    pendingAuctionEventRef.current = null
    auctionEventHistoryInitRef.current = true
    const auctionEventHistoryUnsub = onValue(auctionEventHistoryRef, (snapshot) => {
      const data = snapshot.val() as Record<string, AuctionEventEnvelope> | null
      if (auctionEventHistoryInitRef.current) {
        auctionEventHistoryInitRef.current = false
        if (data) {
          applyAuctionEventHistory(Object.values(data))
        }
        // 히스토리 재전송 완료 — 펜딩 overwrite-node 이벤트 처리
        historyReadyRef.current = true
        if (pendingAuctionEventRef.current) {
          const pending = pendingAuctionEventRef.current
          pendingAuctionEventRef.current = null
          auctionEventLiveRef.current = true
          applyAuctionEvent(pending)
        }
        return
      }
      if (!data) {
        return
      }
      applyAuctionEventHistory(Object.values(data), true)
    })
    unsubs.push(() => auctionEventHistoryUnsub())

    // 6. RTDB: 실시간 시스템 메시지 감시
    const latestMessageRef = ref(rtdb, `signals/${roomId}/latestMessage`)
    latestMessageInitRef.current = true
    const latestMessageUnsub = onValue(latestMessageRef, (snapshot) => {
      if (latestMessageInitRef.current) {
        latestMessageInitRef.current = false
        return
      }

      const data = snapshot.val() as Message | null
      if (!data?.id) {
        return
      }

      if (lastLiveMessageIdRef.current === data.id) {
        return
      }

      const existingState = useAuctionStore.getState()
      const liveEventId = data.event_id ?? data.id
      const alreadyExists =
        !!existingState.messagesById[liveEventId] ||
        existingState.orderedMessageIds.some((id) => {
          const message = existingState.messagesById[id]
          return (message?.event_id ?? message?.id) === liveEventId
        })
      if (alreadyExists) {
        lastLiveMessageIdRef.current = data.id
        return
      }

      lastLiveMessageIdRef.current = data.id
      appendMessage(data)
    })
    unsubs.push(() => latestMessageUnsub())

    return () => {
      disposeTimers()
      unsubs.forEach((unsub) => unsub())
      bidsUnsubRef.current?.()
      bidsUnsubRef.current = null
      currentPlayerIdRef.current = null
    }
  }, [
    roomId,
    effectiveRole,
    setRealtimeData,
    setRoomNotFound,
    setLotteryPlayer,
    setLiveBid,
    setMessages,
    appendMessage,
    setAuctionEventRevision,
  ])

  // 시계 보정값이 바뀌면 구독은 유지하고 만료 예약만 새 시각으로 다시 잡는다
  useEffect(() => {
    rescheduleExpiryRef.current?.()
  }, [serverTimeOffset])
}
