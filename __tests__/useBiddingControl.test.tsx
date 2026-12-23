import { renderHook, act } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { useBiddingControl } from "@/features/auction/hooks/useBiddingControl";
import {
  broadcastBidEvent,
  placeBid,
} from "@/features/auction/api/auctionActions";
import { placeBidDirect } from "@/features/auction/api/placeBidClient";
import { placeBidSocketPrimary } from "@/features/auction/socket/socketAuctionClient";
import { mirrorShadowBid } from "@/features/auction/socket/socketShadowClient";
import { clearAuctionLatencyMarkers } from "@/features/auction/utils/latencyDebug";
import { useAuctionStore } from "@/features/auction/store/useAuctionStore";
import type { Player, Team } from "@/features/auction/store/useAuctionStore";

vi.mock("@/features/auction/api/auctionActions", () => ({
  broadcastBidEvent: vi.fn(),
  placeBid: vi.fn(),
}));

vi.mock("@/features/auction/api/placeBidClient", () => ({
  placeBidDirect: vi.fn(),
}));

vi.mock("@/features/auction/socket/socketShadowClient", () => ({
  mirrorShadowBid: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("@/features/auction/socket/socketAuctionClient", () => ({
  placeBidSocketPrimary: vi.fn().mockResolvedValue({
    eventId: "socket-bid-1",
    timerEndsAt: "2030-01-01T00:00:08.000Z",
    revision: 1,
  }),
}));

describe("useBiddingControl", () => {
  const currentPlayer: Player = {
    id: "p1",
    room_id: "room-1",
    name: "선수1",
    tier: "골드",
    main_position: "MID",
    sub_position: "",
    status: "IN_AUCTION",
    team_id: null,
    sold_price: null,
    description: "",
  };

  const myTeam: Team = {
    id: "team-1",
    room_id: "room-1",
    name: "팀1",
    point_balance: 1000,
    leader_name: "팀장1",
    leader_position: "TOP",
    leader_description: "",
    captain_points: 0,
  };

  const defaultProps = {
    roomId: "room-1",
    teamId: "team-1",
    leaderToken: "leader-token",
    currentPlayer,
    myTeam,
    isAuctionActive: true,
    timerEndsAt: new Date(Date.now() + 10000).toISOString(),
    minBid: 10,
    isTeamFull: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (placeBidDirect as Mock).mockResolvedValue({
      timerEndsAt: null,
      revision: 1,
    });
    (broadcastBidEvent as Mock).mockResolvedValue(undefined);
    useAuctionStore.setState({
      bids: [],
      liveBid: null,
      timerEndsAt: null,
      players: [],
      auctionEventRevision: 0,
      auctionTransport: "FIREBASE",
    });
    clearAuctionLatencyMarkers();
  });

  it("초기 상태 및 최소 입찰가 설정 확인", () => {
    const { result } = renderHook(() => useBiddingControl(defaultProps));

    expect(result.current.bidAmount).toBe(10);
    expect(result.current.isBidding).toBe(false);
    expect(result.current.bidError).toBeNull();
    expect(result.current.canBid).toBe(true);
  });

  it("다른 팀이 입찰했을 때 최소 입찰가 변경 시 bidAmount가 업데이트됨", () => {
    const { result, rerender } = renderHook(
      (props) => useBiddingControl(props),
      { initialProps: defaultProps },
    );

    // 최소 입찰가가 50으로 변경됨
    rerender({ ...defaultProps, minBid: 50 });

    expect(result.current.bidAmount).toBe(50);
  });

  it("incrementBid() 및 decrementBid() 동작 확인", () => {
    const { result } = renderHook(() => useBiddingControl(defaultProps));

    act(() => {
      result.current.incrementBid();
    });
    expect(result.current.bidAmount).toBe(20);

    act(() => {
      result.current.decrementBid();
    });
    expect(result.current.bidAmount).toBe(10);

    // minBid 이하로 내려가면 안됨
    act(() => {
      result.current.decrementBid();
    });
    expect(result.current.bidAmount).toBe(10);
  });

  it("직접 입력한 입찰 금액은 10P 단위로만 상태에 반영된다", () => {
    const { result } = renderHook(() => useBiddingControl(defaultProps));

    act(() => {
      result.current.setBidAmount("11");
    });
    expect(result.current.bidAmount).toBe(10);

    act(() => {
      result.current.setBidAmount("29");
    });
    expect(result.current.bidAmount).toBe(20);

    act(() => {
      result.current.setBidAmount("");
    });
    expect(result.current.bidAmount).toBe("");
  });

  it("직접 입력값이 1P 단위여도 제출 금액은 10P 단위로 보정된다", async () => {
    const { result } = renderHook(() => useBiddingControl(defaultProps));

    act(() => {
      result.current.setBidAmount("29");
    });
    await act(async () => { await result.current.handleBid(); });

    expect(placeBidDirect).toHaveBeenCalledWith({
      roomId: "room-1",
      playerId: "p1",
      teamId: "team-1",
      amount: 20,
      resetTimer: false,
    });
  });

  it("자신이 최고 입찰자일 때 canBid는 false", () => {
    useAuctionStore.setState({
      liveBid: {
        player_id: "p1",
        team_id: "team-1",
        amount: 50,
        created_at: "",
      },
    });

    const { result } = renderHook(() => useBiddingControl(defaultProps));

    expect(result.current.isLeading).toBe(true);
    expect(result.current.canBid).toBe(false);
  });

  it("handleBid 성공 시 placeBidDirect를 호출하고 bidAmount가 증가한다", async () => {
    const serverTimerEndsAt = new Date(Date.now() + 5000).toISOString();
    (placeBidDirect as Mock).mockResolvedValue({
      eventId: "bid-direct-1",
      timerEndsAt: serverTimerEndsAt,
      revision: 3,
      timerExtended: true,
    });

    const { result } = renderHook(() => useBiddingControl(defaultProps));
    await act(async () => { await result.current.handleBid(); });

    expect(placeBidDirect).toHaveBeenCalledWith({
      roomId: "room-1",
      playerId: "p1",
      teamId: "team-1",
      amount: 10,
      resetTimer: false,
    });
    expect(placeBid).not.toHaveBeenCalled();
    expect(broadcastBidEvent).toHaveBeenCalledWith(
      "room-1",
      "p1",
      "team-1",
      "leader-token",
      10,
      3,
    );
    expect(result.current.bidAmount).toBe(20);
    expect(result.current.bidError).toBeNull();
    expect(useAuctionStore.getState().auctionEventRevision).toBe(3);
  });

  it("SOCKET_SHADOW에서는 direct bid 성공 후 shadow mirror를 비차단 호출한다", async () => {
    (placeBidDirect as Mock).mockResolvedValue({
      eventId: "bid-direct-shadow-1",
      timerEndsAt: null,
      revision: 4,
    });
    useAuctionStore.setState({ auctionTransport: "SOCKET_SHADOW" });

    const { result } = renderHook(() => useBiddingControl(defaultProps));
    await act(async () => { await result.current.handleBid(); });

    expect(mirrorShadowBid).toHaveBeenCalledWith({
      auctionTransport: "SOCKET_SHADOW",
      roomId: "room-1",
      playerId: "p1",
      teamId: "team-1",
      amount: 10,
      requestId: "bid-direct-shadow-1",
      role: "LEADER",
      authToken: "leader-token",
    });
    expect(placeBid).not.toHaveBeenCalled();
    expect(result.current.bidError).toBeNull();
  });

  it("FIREBASE transport에서는 shadow mirror를 호출하지 않는다", async () => {
    (placeBidDirect as Mock).mockResolvedValue({
      eventId: "bid-direct-firebase-1",
      timerEndsAt: null,
      revision: 4,
    });

    const { result } = renderHook(() => useBiddingControl(defaultProps));
    await act(async () => { await result.current.handleBid(); });

    expect(mirrorShadowBid).not.toHaveBeenCalled();
  });

  it("SOCKET_CANARY에서는 Socket primary bid만 호출하고 Firebase direct bid와 낙관 타이머를 건너뛴다", async () => {
    const shortTimer = new Date(Date.now() + 3000).toISOString();
    useAuctionStore.setState({ auctionTransport: "SOCKET_CANARY" });

    const { result } = renderHook(() =>
      useBiddingControl({ ...defaultProps, timerEndsAt: shortTimer })
    );
    await act(async () => { await result.current.handleBid(); });

    expect(placeBidSocketPrimary).toHaveBeenCalledWith({
      roomId: "room-1",
      playerId: "p1",
      teamId: "team-1",
      amount: 10,
      authToken: "leader-token",
      requestId: expect.stringContaining("socket-room-1-p1-team-1-10-"),
    });
    expect(placeBidDirect).not.toHaveBeenCalled();
    expect(placeBid).not.toHaveBeenCalled();
    expect(broadcastBidEvent).not.toHaveBeenCalled();
    expect(useAuctionStore.getState().timerEndsAt).toBeNull();
    expect(result.current.bidAmount).toBe(20);
  });

  it("direct-event 성공 시 같은 eventId로 클릭과 응답 latency marker를 남긴다", async () => {
    (placeBidDirect as Mock).mockResolvedValue({
      eventId: "bid-direct-marker-1",
      timerEndsAt: null,
      revision: 3,
    });

    const { result } = renderHook(() => useBiddingControl(defaultProps));
    await act(async () => { await result.current.handleBid(); });

    const markers = window.__auctionLatencyMarkers__ ?? [];
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({
      eventId: "bid-direct-marker-1",
      roomId: "room-1",
      playerId: "p1",
      teamId: "team-1",
      amount: 10,
      revision: 3,
      source: "client-response",
    });
    expect(markers[0].clickedAt).toEqual(expect.any(Number));
    expect(markers[0].respondedAt).toEqual(expect.any(Number));
    expect(markers[0].respondedAt!).toBeGreaterThanOrEqual(markers[0].clickedAt!);
  });

  it("남은 시간 < 5s이면 클릭 즉시 낙관 타이머를 적용한다", async () => {
    let resolveBid!: (value: { timerEndsAt?: string | null; revision?: number }) => void;
    (placeBidDirect as Mock).mockImplementation(
      () => new Promise((resolve) => { resolveBid = resolve; })
    );
    const shortTimer = new Date(Date.now() + 3000).toISOString();
    const { result } = renderHook(() =>
      useBiddingControl({ ...defaultProps, timerEndsAt: shortTimer })
    );

    let pending!: Promise<void>;
    act(() => { pending = result.current.handleBid(); });

    // 서버 응답 전에 낙관 타이머 적용됨
    const optimisticTimer = useAuctionStore.getState().timerEndsAt;
    expect(optimisticTimer).not.toBeNull();
    const remaining = new Date(optimisticTimer!).getTime() - Date.now();
    expect(remaining).toBeGreaterThan(4000);
    expect(remaining).toBeLessThan(6000);

    resolveBid({ timerEndsAt: null, revision: 2 });
    await act(async () => { await pending; });
  });

  it("남은 시간 > 5s이면 클릭 시 낙관 타이머를 적용하지 않는다", async () => {
    let resolveBid!: (value: { timerEndsAt?: string | null; revision?: number }) => void;
    (placeBidDirect as Mock).mockImplementation(
      () => new Promise((resolve) => { resolveBid = resolve; })
    );
    const longTimer = new Date(Date.now() + 10000).toISOString();
    const { result } = renderHook(() =>
      useBiddingControl({ ...defaultProps, timerEndsAt: longTimer })
    );

    let pending!: Promise<void>;
    act(() => { pending = result.current.handleBid(); });

    // 낙관 타이머 적용 안 됨
    expect(useAuctionStore.getState().timerEndsAt).toBeNull();

    resolveBid({ timerEndsAt: null, revision: 2 });
    await act(async () => { await pending; });
  });

  it("handleBid 에러 발생 시 bidError 설정", async () => {
    (placeBidDirect as Mock).mockResolvedValue({ error: "direct failed" });
    (placeBid as Mock).mockResolvedValue({ error: "포인트가 부족합니다." });
    const { result } = renderHook(() => useBiddingControl(defaultProps));
    await act(async () => { await result.current.handleBid(); });
    expect(result.current.bidError).toBe("포인트가 부족합니다.");
    expect(result.current.bidAmount).toBe(10); // 실패 시 금액 변동 없음
  });

  it("handleBid는 성공 전에도 local liveBid를 optimistic하게 세팅한다", async () => {
    let resolveBid!: (value: { timerEndsAt?: string | null; revision?: number }) => void;
    (placeBidDirect as Mock).mockImplementation(
      () => new Promise((resolve) => { resolveBid = resolve; })
    );
    const { result } = renderHook(() => useBiddingControl(defaultProps));
    let pending!: Promise<void>;
    act(() => { pending = result.current.handleBid(); });

    expect(useAuctionStore.getState().liveBid).toMatchObject({
      player_id: "p1", team_id: "team-1", amount: 10,
    });

    resolveBid({ timerEndsAt: null, revision: 2 });
    await act(async () => { await pending; });
  });

  it("handleBid 실패 시 optimistic liveBid를 롤백한다", async () => {
    useAuctionStore.setState({
      liveBid: {
        player_id: "p1",
        team_id: "team-2",
        amount: 20,
        created_at: "",
      },
    });
    (placeBidDirect as Mock).mockResolvedValue({ error: "direct failed" });
    (placeBid as Mock).mockResolvedValue({ error: "포인트가 부족합니다." });
    const { result } = renderHook(() => useBiddingControl(defaultProps));
    await act(async () => { await result.current.handleBid(); });
    expect(useAuctionStore.getState().liveBid).toMatchObject({
      player_id: "p1", team_id: "team-2", amount: 20,
    });
  });

  it("handleBid 실패 시 낙관 타이머를 롤백한다", async () => {
    (placeBidDirect as Mock).mockResolvedValue({ error: "direct failed" });
    (placeBid as Mock).mockResolvedValue({ error: "포인트가 부족합니다." });
    const shortTimer = new Date(Date.now() + 3000).toISOString();
    useAuctionStore.setState({ timerEndsAt: shortTimer });

    const { result } = renderHook(() =>
      useBiddingControl({ ...defaultProps, timerEndsAt: shortTimer })
    );
    await act(async () => { await result.current.handleBid(); });

    // 타이머 롤백됨
    expect(useAuctionStore.getState().timerEndsAt).toBe(shortTimer);
  });

  it("placeBidDirect 실패 시 placeBid fallback을 호출하고 revision을 반영한다", async () => {
    (placeBidDirect as Mock).mockResolvedValue({ error: "direct failed" });
    (placeBid as Mock).mockResolvedValue({ timerEndsAt: null, revision: 7 });

    const { result } = renderHook(() => useBiddingControl(defaultProps));
    await act(async () => { await result.current.handleBid(); });

    expect(placeBid).toHaveBeenCalledWith("room-1", "p1", "team-1", 10, "leader-token");
    expect(result.current.bidAmount).toBe(20);
    expect(useAuctionStore.getState().auctionEventRevision).toBe(7);
  });

  it("입찰 응답보다 더 최신 타 팀 이벤트가 이미 도착했으면 liveBid와 revision을 되돌리지 않는다", async () => {
    let resolveBid!: (value: { timerEndsAt?: string | null; revision?: number }) => void;
    (placeBidDirect as Mock).mockImplementation(
      () => new Promise((resolve) => { resolveBid = resolve; })
    );

    useAuctionStore.setState({ auctionEventRevision: 4 });
    const { result } = renderHook(() => useBiddingControl(defaultProps));
    let pending!: Promise<void>;
    act(() => { pending = result.current.handleBid(); });

    // 내 입찰(rev 5) 응답이 돌아오기 전에 타 팀의 rev 6 이벤트가 먼저 도착
    act(() => {
      useAuctionStore.setState({
        auctionEventRevision: 6,
        liveBid: {
          player_id: "p1",
          team_id: "team-2",
          amount: 50,
          created_at: "2026-05-04T12:00:02.000Z",
        },
        timerEndsAt: "2026-05-04T12:00:12.000Z",
      });
    });

    resolveBid({ timerEndsAt: "2026-05-04T12:00:10.000Z", revision: 5 });
    await act(async () => { await pending; });

    expect(useAuctionStore.getState().auctionEventRevision).toBe(6);
    expect(useAuctionStore.getState().liveBid).toMatchObject({
      team_id: "team-2",
      amount: 50,
    });
    expect(useAuctionStore.getState().timerEndsAt).toBe("2026-05-04T12:00:12.000Z");
  });

  it("입찰 실패 롤백 시 요청 중 도착한 타 팀의 최신 입찰을 덮어쓰지 않는다", async () => {
    let resolveFallback!: (value: { error?: string }) => void;
    (placeBidDirect as Mock).mockResolvedValue({ error: "direct failed" });
    (placeBid as Mock).mockImplementation(
      () => new Promise((resolve) => { resolveFallback = resolve; })
    );

    useAuctionStore.setState({
      auctionEventRevision: 4,
      liveBid: {
        player_id: "p1",
        team_id: "team-3",
        amount: 20,
        created_at: "",
      },
    });
    const { result } = renderHook(() => useBiddingControl(defaultProps));
    let pending!: Promise<void>;
    act(() => { pending = result.current.handleBid(); });

    // 요청 진행 중 타 팀이 rev 5로 상위 입찰
    act(() => {
      useAuctionStore.setState({
        auctionEventRevision: 5,
        liveBid: {
          player_id: "p1",
          team_id: "team-2",
          amount: 40,
          created_at: "",
        },
      });
    });

    resolveFallback({ error: "최소 입찰액은 50P입니다." });
    await act(async () => { await pending; });

    expect(useAuctionStore.getState().liveBid).toMatchObject({
      team_id: "team-2",
      amount: 40,
    });
  });
});
