"use client";

import {
  motion,
  AnimatePresence,
  useReducedMotion,
  Variants,
} from "framer-motion";
import { useAuctionBoard } from "@/features/auction/hooks/useAuctionBoard";
import { LotteryAnimation } from "./LotteryAnimation";
import { SoldOverlay } from "./SoldOverlay";
import { UnsoldNotice } from "./UnsoldNotice";
import { NoticeBanner } from "./board/NoticeBanner";
import { CenterTimer } from "./board/CenterTimer";
import { PlayerInAuction } from "./board/PlayerInAuction";
import { BidStatus } from "./board/BidStatus";
import { DraftPanel } from "./board/DraftPanel";
import { AuctionWaitingState } from "./board/AuctionWaitingState";
import { SealedBidBoard } from "./board/SealedBidBoard";
import { TeamAssignmentPanel } from "@/features/auction/components/TeamAssignmentPanel";
import { useAuctionStore, Player, Role } from "../store/useAuctionStore";
import { PIXEL_ICONS } from "@/features/auction/constants/icons";
import { PixelIcon } from "@/components/ui/PixelIcon";
import { ThreeDIcon } from "@/components/ui/ThreeDIcon";
import { AUCTION_DURATION_MS } from "@/features/auction/constants/auctionTimings";
import { evaluateDesiredTeamConflict } from "@/features/auction/utils/desiredTeamAssignment";
import { cn } from "@/lib/utils";
import { CheckedBoxLight } from "@/components/ui/CyberIcons";

interface AuctionBoardProps {
  isLotteryActive: boolean;
  lotteryPlayer: Player | null;
  waitingPlayers: Player[];
  role: Role;
  allConnected: boolean;
  onCloseLottery: () => void;
  onShowResult: () => void;
  roomId: string;
  onTimerExpire?: () => void;
}

type SceneName =
  | "lottery"
  | "bidding"
  | "sealed"
  | "draft"
  | "assignment"
  | "finished"
  | "waiting";

const phaseSceneVariant: Variants = {
  initial: { x: -18, opacity: 0 },
  animate: {
    x: 0,
    opacity: 1,
    transition: { duration: 0.28, ease: [0.16, 1, 0.3, 1] as const },
  },
  exit: {
    x: 18,
    opacity: 0,
    transition: { duration: 0.18, ease: "easeOut" },
  },
};

const sceneVariants: Record<SceneName, Variants> = {
  waiting: phaseSceneVariant,
  lottery: phaseSceneVariant,
  bidding: phaseSceneVariant,
  sealed: phaseSceneVariant,
  draft: phaseSceneVariant,
  assignment: phaseSceneVariant,
  finished: phaseSceneVariant,
};

const reducedSceneVariants: Record<SceneName, Variants> = {
  waiting: {
    initial: { opacity: 0 },
    animate: { opacity: 1, transition: { duration: 0.2 } },
    exit: { opacity: 0, transition: { duration: 0.15 } },
  },
  lottery: {
    initial: { opacity: 0 },
    animate: { opacity: 1, transition: { duration: 0.2 } },
    exit: { opacity: 0, transition: { duration: 0.15 } },
  },
  bidding: {
    initial: { opacity: 0 },
    animate: { opacity: 1, transition: { duration: 0.2 } },
    exit: { opacity: 0, transition: { duration: 0.15 } },
  },
  sealed: {
    initial: { opacity: 0 },
    animate: { opacity: 1, transition: { duration: 0.2 } },
    exit: { opacity: 0, transition: { duration: 0.15 } },
  },
  draft: {
    initial: { opacity: 0 },
    animate: { opacity: 1, transition: { duration: 0.2 } },
    exit: { opacity: 0, transition: { duration: 0.15 } },
  },
  assignment: {
    initial: { opacity: 0 },
    animate: { opacity: 1, transition: { duration: 0.25 } },
    exit: { opacity: 0, transition: { duration: 0.15 } },
  },
  finished: {
    initial: { opacity: 0 },
    animate: { opacity: 1, transition: { duration: 0.25 } },
    exit: { opacity: 0, transition: { duration: 0.15 } },
  },
};

export function AuctionBoard(props: AuctionBoardProps) {
  const shouldReduceMotion = useReducedMotion();
  const isPresenceLoaded = useAuctionStore((s) => s.isPresenceLoaded);
  const isLocalConnected = useAuctionStore((s) => s.isLocalConnected);
  const hasPresenceAuthError = useAuctionStore((s) => s.hasPresenceAuthError);
  const nextAuctionDurationMs = useAuctionStore((s) => s.nextAuctionDurationMs);
  const auctionMode = useAuctionStore((s) => s.auctionMode);
  const sealedBid = useAuctionStore((s) => s.sealedBid);
  const roomAuthToken = useAuctionStore((s) => s.roomAuthToken);
  const totalTeams = useAuctionStore((s) => s.totalTeams);
  const teamAssignment = useAuctionStore((s) => s.teamAssignment);
  const serverTimeOffset = useAuctionStore((s) => s.serverTimeOffset);
  const lotteryStartedAt = useAuctionStore((s) => s.lotteryStartedAt);

  const {
    teams,
    players,
    teamId,
    timerEndsAt,
    connectedLeaderIds,
    currentPlayer,
    latestNotice,
    highestBid,
    leadingTeam,
    unsoldPlayers,
    waitingPlayersList,
    isRoomComplete,
    isAuctionFinished,
    isAuctionStarted,
    isAuctionComplete,
    isAuctionTerminal,
    isAutoDraftMode,
    hasDraftablePlayers,
    phase,
    currentTurnTeam,
    lotteryDone,
    setLotteryDone,
    handleDraft,
    handleRestartAuction,
    soldOverlayData,
    setSoldOverlayData,
    unsoldPlayerName,
    setUnsoldPlayerName,
    isRestarting,
  } = useAuctionBoard({
    isLotteryActive: props.isLotteryActive,
    lotteryPlayer: props.lotteryPlayer,
    role: props.role,
    allConnected: props.allConnected,
  });

  const isTeamAssignmentConfirmed = teamAssignment?.status === "CONFIRMED";
  const currentScene: SceneName = props.isLotteryActive
    ? "lottery"
    : currentPlayer
      ? auctionMode === "SEALED_BID"
        ? "sealed"
        : "bidding"
      : (isAuctionFinished || isAutoDraftMode) &&
          hasDraftablePlayers &&
          !isRoomComplete
        ? "draft"
        : isAuctionTerminal
          ? isTeamAssignmentConfirmed
            ? "finished"
            : "assignment"
          : "waiting";

  const bgStyle =
    currentScene === "bidding" || currentScene === "sealed"
      ? "bg-white"
      : "bg-gray-50";
  const activeSceneVariants = shouldReduceMotion
    ? reducedSceneVariants[currentScene]
    : sceneVariants[currentScene];
  const currentScenePhaseKey =
    currentScene === "bidding"
      ? timerEndsAt
        ? "ACTIVE"
        : "READY"
      : currentScene === "draft"
        ? phase
        : currentScene === "lottery"
          ? (props.lotteryPlayer?.id ?? "none")
          : currentScene;
  const currentSceneRenderKey = `${currentScene}:${currentPlayer?.id ?? "none"}:${currentScenePhaseKey}`;
  const isPreStartLotteryDisconnect =
    !!props.lotteryPlayer && !timerEndsAt && !isAuctionStarted;
  const shouldShowLeaderDisconnectWarning =
    isPresenceLoaded &&
    !props.allConnected &&
    (isAuctionStarted || isPreStartLotteryDisconnect) &&
    !isAuctionComplete;
  const isBiddingBeforeResultReveal = currentScene === "bidding";
  const desiredTeamConflict =
    props.role === "LEADER" && teamId && currentPlayer
      ? evaluateDesiredTeamConflict(
          players.filter(
            (player) => player.team_id === teamId && player.status === "SOLD",
          ),
          currentPlayer,
          totalTeams,
        )
      : null;

  return (
    <div
      className={`pixel-box ${bgStyle} flex-1 flex flex-col relative overflow-hidden min-h-0 transition-colors duration-500`}
    >
      {/* Decorative Background Grid */}
      <div className="absolute inset-0 opacity-[0.03] pointer-events-none bg-[linear-gradient(to_right,#000_1px,transparent_1px),linear-gradient(to_bottom,#000_1px,transparent_1px)] bg-[size:40px_40px]" />

      {latestNotice && <NoticeBanner msg={latestNotice} />}

      {/* 1. 중립 로딩 상태 (FR-005) */}
      {!isPresenceLoaded && (
        <div className="absolute inset-0 z-[110] flex flex-col items-center justify-center bg-black/60 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-4">
            <PixelIcon
              icon={PIXEL_ICONS.TIMER}
              size={48}
              color="text-minion-yellow"
              animation="active"
            />
            <p className="text-fluid-xs font-heading text-white uppercase tracking-tighter">
              접속 현황 확인 중...
            </p>
          </div>
        </div>
      )}

      {/* 2. 로컬 네트워크 단절 (FR-006) */}
      {!isLocalConnected && (
        <div className="absolute inset-0 z-[120] flex flex-col items-center justify-center bg-minion-blue/20 backdrop-blur-md">
          <div className="pixel-box bg-white p-8 border-minion-blue flex flex-col items-center gap-4 text-center">
            <PixelIcon
              icon={PIXEL_ICONS.WARNING}
              size={48}
              color="text-minion-blue"
              animation="active"
            />
            <h2 className="text-fluid-md font-heading text-minion-blue uppercase tracking-tighter">
              연결 확인 중...
            </h2>
          </div>
        </div>
      )}

      {/* 3. 팀장 접속 이탈 경고 — 데이터 로딩 완료 후에만 표시 (FR-003 보완) — AnimatePresence 씬 시스템과 독립된 별도 레이어 */}
      {shouldShowLeaderDisconnectWarning && (
        <div className="absolute inset-0 z-[100] flex flex-col items-center justify-center bg-black/90 backdrop-blur-md">
          <div className="pixel-box bg-white p-10 border-minion-red flex flex-col items-center gap-6 text-center max-w-md">
            <div className="mb-4">
              <PixelIcon
                icon={PIXEL_ICONS.WARNING}
                size={64}
                color={
                  hasPresenceAuthError ? "text-minion-blue" : "text-minion-red"
                }
                animation="urgent"
                label={
                  hasPresenceAuthError ? "PRESENCE 인증 오류" : "연결 끊김"
                }
              />
            </div>
            <div className="space-y-2">
              <h2
                className={cn(
                  "text-fluid-lg font-heading tracking-tighter",
                  hasPresenceAuthError ? "text-minion-blue" : "text-minion-red",
                )}
              >
                {hasPresenceAuthError ? "PRESENCE 인증 오류" : "연결 끊김"}
              </h2>
              <p className="text-fluid-xs font-bold text-gray-600">
                {hasPresenceAuthError ? (
                  <>
                    팀장 접속을 증명하는 인증 경로가 실패했습니다.
                    <br />
                    Firebase custom token smoke와 배포 로그를 확인하세요.
                  </>
                ) : (
                  <>
                    {isPreStartLotteryDisconnect
                      ? "팀장의 연결이 끊겨 경매 시작을 대기 중입니다."
                      : "팀장의 연결이 끊겨 경매가 일시정지되었습니다."}
                    <br />
                    {isPreStartLotteryDisconnect
                      ? "재연결 후 경매를 시작할 수 있습니다..."
                      : "재연결을 기다리는 중입니다..."}
                  </>
                )}
              </p>
            </div>
          </div>
        </div>
      )}

      <div className="flex-1 flex flex-col p-4 lg:p-6 z-10">
        <AnimatePresence mode="wait">
          <motion.div
            key={currentSceneRenderKey}
            variants={activeSceneVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="flex-1 flex flex-col"
          >
            {currentScene === "lottery" && (
              <div className="flex-1 flex flex-col items-center justify-center">
                <LotteryAnimation
                  candidates={props.waitingPlayers}
                  targetPlayer={props.lotteryPlayer!}
                  showEventGameInfo={auctionMode === "SEALED_BID"}
                  startedAt={lotteryStartedAt}
                  onFinished={() => setLotteryDone(true)}
                />
                {props.role === "ORGANIZER" && (
                  <motion.button
                    animate={{ opacity: lotteryDone ? 1 : 0 }}
                    transition={{ duration: 0.2 }}
                    onClick={props.onCloseLottery}
                    disabled={!lotteryDone}
                    aria-hidden={!lotteryDone}
                    tabIndex={lotteryDone ? 0 : -1}
                    className={cn(
                      "pixel-button bg-black text-white h-14 px-12 font-heading uppercase tracking-tighter hover:bg-minion-blue transition-colors flex items-center gap-3",
                      !lotteryDone && "pointer-events-none",
                    )}
                  >
                    경매 준비
                    <PixelIcon
                      icon={CheckedBoxLight}
                      size={20}
                      animation="active"
                    />
                  </motion.button>
                )}
              </div>
            )}

            {currentScene === "bidding" && (
              <div
                className={cn(
                  "flex-1 flex flex-col gap-3",
                  isBiddingBeforeResultReveal && "relative",
                )}
              >
                {timerEndsAt && currentPlayer && (
                  <div
                    className={cn(
                      "flex justify-center",
                      isBiddingBeforeResultReveal &&
                        "absolute inset-x-0 top-0 z-10",
                    )}
                  >
                    <CenterTimer
                      timerEndsAt={timerEndsAt}
                      serverTimeOffset={serverTimeOffset}
                      auctionDurationMs={
                        nextAuctionDurationMs ?? AUCTION_DURATION_MS
                      }
                      onExpire={props.onTimerExpire}
                    />
                  </div>
                )}
                <div
                  className={
                    isBiddingBeforeResultReveal
                      ? "absolute inset-x-0 top-1/2 -translate-y-1/2"
                      : undefined
                  }
                >
                  <PlayerInAuction
                    player={currentPlayer!}
                    desiredTeamConflict={desiredTeamConflict}
                    className={
                      isBiddingBeforeResultReveal ? "flex-none" : undefined
                    }
                  />
                </div>
                <div
                  className={
                    isBiddingBeforeResultReveal
                      ? "absolute inset-x-0 bottom-0 z-10"
                      : undefined
                  }
                >
                  <BidStatus
                    highestBid={highestBid}
                    leadingTeam={leadingTeam}
                    teamId={teamId}
                  />
                </div>
              </div>
            )}

            {currentScene === "sealed" && (
              <SealedBidBoard
                roomId={props.roomId}
                role={props.role}
                currentPlayer={currentPlayer!}
                teams={teams}
                timerEndsAt={timerEndsAt}
                sealedBid={sealedBid}
                serverTimeOffset={serverTimeOffset}
                onTimerExpire={props.onTimerExpire}
                desiredTeamConflict={desiredTeamConflict}
              />
            )}

            {currentScene === "draft" && (
              <DraftPanel
                phase={phase}
                isAutoDraftMode={isAutoDraftMode}
                currentTurnTeam={currentTurnTeam}
                playersList={
                  isAutoDraftMode ? waitingPlayersList : unsoldPlayers
                }
                role={props.role}
                onDraft={handleDraft}
                onRestartAuction={handleRestartAuction}
                isRestarting={isRestarting}
              />
            )}

            {currentScene === "assignment" && (
              <div className="flex-1 flex flex-col items-center justify-center text-center gap-6">
                <div className="space-y-4">
                  <h1 className="inline-flex border-4 border-black bg-minion-yellow px-5 py-2 font-heading text-fluid-sm text-black shadow-pixel-sm">
                    팀 배정
                  </h1>
                  <p className="text-fluid-sm font-bold text-gray-500">
                    모든 선수 경매가 끝났습니다. 실제 팀 배정을 확정하면 경매가 종료됩니다.
                  </p>
                </div>
                {props.role === "ORGANIZER" && (
                  <div className="w-full max-w-3xl">
                    <TeamAssignmentPanel
                      roomId={props.roomId}
                      organizerToken={roomAuthToken ?? ""}
                      teams={teams}
                      players={players}
                      totalTeamCount={totalTeams}
                    />
                  </div>
                )}
                {props.role !== "ORGANIZER" && (
                  <div className="pixel-box max-w-2xl bg-white p-5 text-left">
                    <p className="text-fluid-xs font-black text-gray-700">
                      주최자가 실제 팀 배정을 확정하는 중입니다.
                    </p>
                  </div>
                )}
              </div>
            )}

            {currentScene === "finished" && (
              <div className="flex-1 flex flex-col items-center justify-center text-center gap-8">
                <div className="mb-4">
                  <ThreeDIcon name="trophy" alt="경매 종료" size={112} />
                </div>
                <div className="space-y-4">
                  <h1 className="text-fluid-xl font-heading text-minion-blue">
                    경매 종료
                  </h1>
                  <p className="text-fluid-sm font-bold text-gray-500">
                    모든 경매와 팀 배정이 성공적으로 종료되었습니다!
                  </p>
                </div>
                <button
                  onClick={props.onShowResult}
                  className="pixel-button bg-minion-yellow text-black h-14 px-12 text-fluid-sm font-heading uppercase tracking-tighter flex items-center gap-3"
                >
                  팀 결과 확인하기
                  <PixelIcon
                    icon={PIXEL_ICONS.SUCCESS}
                    size={20}
                    color="text-black"
                    animation="active"
                  />
                </button>
              </div>
            )}

            {currentScene === "waiting" && (
              <AuctionWaitingState
                allConnected={props.allConnected}
                teams={teams}
                connectedLeaderIds={connectedLeaderIds}
              />
            )}
          </motion.div>
        </AnimatePresence>
      </div>

      <AnimatePresence initial={false}>
        {soldOverlayData && (
          <SoldOverlay
            playerName={soldOverlayData.playerName}
            teamName={soldOverlayData.teamName}
            price={soldOverlayData.price}
            tier={soldOverlayData.tier}
            position={soldOverlayData.position}
            onDismiss={() => setSoldOverlayData(null)}
          />
        )}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {unsoldPlayerName && (
          <UnsoldNotice
            playerName={unsoldPlayerName}
            onDismiss={() => setUnsoldPlayerName(null)}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
