'use client'

import { useState, useEffect, useMemo } from 'react'
import {
  useAuctionStore,
  type LiveBidState,
  type Player,
  type Team,
} from '@/features/auction/store/useAuctionStore'
import {
  broadcastBidEvent,
  placeBid,
} from '@/features/auction/api/auctionActions'
import { placeBidDirect } from '@/features/auction/api/placeBidClient'
import { placeBidSocketPrimary } from '@/features/auction/socket/socketAuctionClient'
import { mirrorShadowBid } from '@/features/auction/socket/socketShadowClient'
import { getAuctionBidEligibility } from '@/features/auction/utils/auctionRealtime'
import { isSocketPrimaryTransport } from '@/features/auction/utils/auctionTransport'
import {
  recordAuctionLatencyMarker,
  recordBidFallback,
} from '@/features/auction/utils/latencyDebug'
import { bucketAuctionPlayers } from '@/features/auction/store/auctionSelectors'
import {
  EXTEND_THRESHOLD_MS,
  EXTEND_DURATION_MS,
  BID_INCREMENT,
} from '@/features/auction/constants/auctionTimings'

interface UseBiddingControlProps {
  roomId: string
  teamId: string
  leaderToken: string
  currentPlayer: Player | null
  myTeam: Team | null
  isAuctionActive: boolean
  timerEndsAt: string | null
  minBid: number
  isTeamFull: boolean
}

const LATENCY_DEBUG = process.env.NEXT_PUBLIC_DEBUG_LATENCY === '1'
const E2E_AUCTION_FIXTURE = process.env.NEXT_PUBLIC_E2E_AUCTION_FIXTURE === '1'

function isRealtimeDebugEnabled() {
  if (typeof window === 'undefined') return false
  return (
    new URLSearchParams(window.location.search).has('debugRealtime') ||
    window.localStorage.getItem('debugRealtime') === '1'
  )
}

function normalizeBidAmountInput(value: number | string, minBid: number): number | '' {
  if (value === '') return ''
  const numericValue = typeof value === 'string' ? parseInt(value) : value
  if (!Number.isFinite(numericValue) || numericValue <= 0) return ''
  const steppedValue = Math.floor(numericValue / BID_INCREMENT) * BID_INCREMENT
  return Math.max(steppedValue, minBid)
}

/**
 * BiddingControl 컴포넌트의 비즈니스 로직 Hook.
 *
 * 입찰 상태 관리, 핸들러, 파생 상태 계산을 컴포넌트에서 분리하여
 * 테스트 용이성과 재사용성을 향상합니다.
 */
export function useBiddingControl({
  roomId,
  teamId,
  leaderToken,
  currentPlayer,
  myTeam,
  isAuctionActive,
  timerEndsAt,
  minBid,
  isTeamFull,
}: UseBiddingControlProps) {
  const [bidAmount, setBidAmount] = useState<number | string>(minBid)
  const [isBidding, setIsBidding] = useState(false)
  const [bidError, setBidError] = useState<string | null>(null)

  const liveBid = useAuctionStore((s) => s.liveBid)
  const auctionTransport = useAuctionStore((s) => s.auctionTransport)
  const serverTimeOffset = useAuctionStore((s) => s.serverTimeOffset)
  const setRealtimeData = useAuctionStore((s) => s.setRealtimeData)
  const setLiveBid = useAuctionStore((s) => s.setLiveBid)
  const setAuctionEventRevision = useAuctionStore((s) => s.setAuctionEventRevision)
  const players = useAuctionStore((s) => s.players)
  const { waitingPlayers, soldPlayers } = useMemo(
    () => bucketAuctionPlayers(players),
    [players],
  )

  // ── 파생 데이터 ──
  const activeLiveBid =
    liveBid?.player_id === currentPlayer?.id ? liveBid : null
  const { isLeading, canBid } = getAuctionBidEligibility({
    currentBidAmount: activeLiveBid?.amount ?? null,
    currentBidTeamId: activeLiveBid?.team_id ?? null,
    teamId,
    teamPointBalance: myTeam?.point_balance ?? 0,
    isAuctionActive,
    hasCurrentPlayer: !!currentPlayer,
    isTeamFull,
  })

  const numericBidAmount =
    typeof bidAmount === 'string' ? parseInt(bidAmount) || 0 : bidAmount
  const canSubmitBid = canBid && !isBidding

  const waitingCount = waitingPlayers.length
  const soldCount = soldPlayers.length

  // ── Effects ──
  useEffect(() => {
    queueMicrotask(() => {
      setBidAmount((prev) => {
        const normalized = normalizeBidAmountInput(prev, minBid)
        return normalized === '' ? minBid : normalized
      })
    })
  }, [minBid])

  useEffect(() => {
    queueMicrotask(() => {
      setBidAmount(minBid)
      setBidError(null)
    })
  }, [currentPlayer?.id, minBid])

  useEffect(() => {
    if (!isRealtimeDebugEnabled()) return
    console.info('[debug][canBid]', {
      roomId,
      teamId,
      canBid: canSubmitBid,
      isAuctionActive,
      isBidding,
      currentPlayerId: currentPlayer?.id ?? null,
      currentPlayerName: currentPlayer?.name ?? null,
      isLeading,
      isTeamFull,
      minBid,
      numericBidAmount,
      timerEndsAt,
      now: new Date().toISOString(),
      waitingCount,
      soldCount,
      myTeamPointBalance: myTeam?.point_balance ?? null,
    })
  }, [
    roomId,
    teamId,
    canSubmitBid,
    isAuctionActive,
    isBidding,
    currentPlayer?.id,
    currentPlayer?.name,
    isLeading,
    isTeamFull,
    minBid,
    numericBidAmount,
    timerEndsAt,
    waitingCount,
    soldCount,
    myTeam?.point_balance,
  ])

  // ── 핸들러 ──
  const handleBid = async () => {
    if (!currentPlayer || !roomId || !teamId) return
    const normalizedAmount = normalizeBidAmountInput(bidAmount, minBid)
    const finalAmount = normalizedAmount === '' ? minBid : normalizedAmount
    const previousTimerEndsAt = timerEndsAt
    const previousLiveBid = activeLiveBid
    const localNow = Date.now()
    const estimatedServerNow = localNow + serverTimeOffset

    if (isSocketPrimaryTransport(auctionTransport)) {
      setBidError(null)
      setIsBidding(true)
      try {
        const socketResult = await placeBidSocketPrimary({
          roomId,
          playerId: currentPlayer.id,
          teamId,
          amount: finalAmount,
          authToken: leaderToken,
          requestId: `socket-${roomId}-${currentPlayer.id}-${teamId}-${finalAmount}-${localNow}`,
        })
        if (socketResult.error) {
          setBidError(socketResult.error)
          return
        }
        setBidAmount(finalAmount + BID_INCREMENT)
        if (socketResult.eventId) {
          recordAuctionLatencyMarker({
            eventId: socketResult.eventId,
            roomId,
            playerId: currentPlayer.id,
            teamId,
            amount: finalAmount,
            revision: socketResult.revision ?? null,
            source: 'client-response',
            clickedAt: localNow,
            respondedAt: Date.now(),
          })
        }
      } finally {
        setIsBidding(false)
      }
      return
    }
    
    // 남은 시간이 연장 기준 이하일 때만 타이머를 갱신함
    const shouldOptimisticallyResetTimer =
      !!timerEndsAt &&
      new Date(timerEndsAt).getTime() - estimatedServerNow <= EXTEND_THRESHOLD_MS
    const optimisticLiveBid: LiveBidState = {
      player_id: currentPlayer.id,
      team_id: teamId,
      amount: finalAmount,
      created_at: new Date().toISOString(),
    }

    setBidError(null)
    setIsBidding(true)
    setLiveBid(optimisticLiveBid)

    // 남은 시간이 연장 기준 이하이면 즉시 낙관적 타이머 리셋 표시
    const optimisticTimerEndsAt = shouldOptimisticallyResetTimer
      ? new Date(estimatedServerNow + EXTEND_DURATION_MS).toISOString()
      : null
    if (optimisticTimerEndsAt) {
      setRealtimeData({ timerEndsAt: optimisticTimerEndsAt })
    }

    // 응답을 기다리는 동안 더 최신 상태가 도착했다면 이 입찰의 결과로 덮어쓰지 않는다
    const revisionAtClick = useAuctionStore.getState().auctionEventRevision
    const commitBidResult = (result: {
      revision?: number
      timerEndsAt?: string | null
    }) => {
      const currentRevision = useAuctionStore.getState().auctionEventRevision
      const isStale = result.revision
        ? currentRevision > result.revision
        : currentRevision !== revisionAtClick
      if (isStale) return
      setLiveBid(optimisticLiveBid)
      if (result.revision) setAuctionEventRevision(result.revision)
      // 서버가 반환한 실제 종료 시간을 우선 사용
      if (
        result.timerEndsAt &&
        result.timerEndsAt !== useAuctionStore.getState().timerEndsAt
      ) {
        setRealtimeData({ timerEndsAt: result.timerEndsAt })
      }
    }
    // 내가 임시로 표시한 값이 그대로 남아 있을 때만 되돌린다
    const rollbackOptimisticBid = () => {
      const state = useAuctionStore.getState()
      if (state.liveBid === optimisticLiveBid) {
        setLiveBid(previousLiveBid ?? null)
      }
      if (optimisticTimerEndsAt && state.timerEndsAt === optimisticTimerEndsAt) {
        setRealtimeData({ timerEndsAt: previousTimerEndsAt })
      }
    }

    try {
      const directResult = await placeBidDirect({
        roomId,
        playerId: currentPlayer.id,
        teamId,
        amount: finalAmount,
        resetTimer: shouldOptimisticallyResetTimer,
      })
      if (!directResult.error) {
        commitBidResult(directResult)
        setBidAmount(finalAmount + BID_INCREMENT)
        if (directResult.eventId) {
          recordAuctionLatencyMarker({
            eventId: directResult.eventId,
            roomId,
            playerId: currentPlayer.id,
            teamId,
            amount: finalAmount,
            revision: directResult.revision ?? null,
            source: 'client-response',
            clickedAt: localNow,
            respondedAt: Date.now(),
          })
        }
        if (auctionTransport === 'SOCKET_SHADOW') {
          void mirrorShadowBid({
            auctionTransport,
            roomId,
            playerId: currentPlayer.id,
            teamId,
            amount: finalAmount,
            requestId:
              directResult.eventId ??
              `shadow-${roomId}-${currentPlayer.id}-${teamId}-${finalAmount}-${localNow}`,
            role: 'LEADER',
            authToken: leaderToken,
          })
        }
        if (!E2E_AUCTION_FIXTURE) {
          // 타이머가 실제로 연장되었을 때만 timerEndsAt을 이벤트에 포함하여 전송
          void broadcastBidEvent(
            roomId,
            currentPlayer.id,
            teamId,
            leaderToken,
            finalAmount,
            directResult.revision ?? useAuctionStore.getState().auctionEventRevision,
          ).catch((error: unknown) => {
            // 다른 화면은 room snapshot으로 수렴하므로 입찰 성공에는 영향이 없다
            console.error('[auction] broadcastBidEvent failed', { roomId, error })
          })
        }
        if (LATENCY_DEBUG) {
          console.info('[latency][client] placeBidDirect success', {
            roomId,
            teamId,
            amount: finalAmount,
            clientRoundTripMs: Date.now() - localNow,
          })
        }
        return
      }

      // RTDB 직접 쓰기 실패 → 서버 액션 폴백. 발동 빈도를 운영 리포트로 수집 (Phase 3-9 판단 데이터)
      recordBidFallback({
        roomId,
        reason: directResult.error ?? 'unknown',
        roundTripMs: Date.now() - localNow,
      })
      const res = await placeBid(roomId, currentPlayer.id, teamId, finalAmount, leaderToken)
      if (res.error) {
        rollbackOptimisticBid()
        setBidError(res.error)
      } else {
        commitBidResult(res)
        setBidAmount(finalAmount + BID_INCREMENT)
        if (LATENCY_DEBUG) {
          console.info('[latency][client] placeBid success', {
            roomId,
            teamId,
            amount: finalAmount,
            clientRoundTripMs: Date.now() - localNow,
          })
        }
      }
    } catch (error) {
      rollbackOptimisticBid()
      throw error
    } finally {
      setIsBidding(false)
    }
  }

  const incrementBid = () => {
    setBidAmount((v) => {
      const normalized = normalizeBidAmountInput(v, minBid)
      return (normalized === '' ? minBid : normalized) + BID_INCREMENT
    })
  }

  const decrementBid = () => {
    setBidAmount((v) =>
      Math.max(
        minBid,
        (normalizeBidAmountInput(v, minBid) || minBid) - BID_INCREMENT,
      ),
    )
  }

  const setNormalizedBidAmount = (
    nextValue: number | string | ((previousValue: number | string) => number | string),
  ) => {
    setBidAmount((previousValue) => {
      const value =
        typeof nextValue === 'function' ? nextValue(previousValue) : nextValue
      return normalizeBidAmountInput(value, minBid)
    })
  }

  return {
    // 상태
    bidAmount,
    setBidAmount: setNormalizedBidAmount,
    isBidding,
    bidError,

    // 파생 데이터
    isLeading,
    numericBidAmount,
    canBid: canSubmitBid,
    waitingCount,
    soldCount,
    myTeam,

    // 핸들러
    handleBid,
    incrementBid,
    decrementBid,
  }
}
