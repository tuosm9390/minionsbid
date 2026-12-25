import { renderHook } from '@testing-library/react'
import { useFirebasePresence } from './usePresence'
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest'
import { ref, onValue, set } from 'firebase/database'
import { useAuctionStore } from '../store/useAuctionStore'

const { ensureRoomFirebaseAuth } = vi.hoisted(() => ({
  ensureRoomFirebaseAuth: vi.fn(),
}))

type PresenceStoreShape = {
  setRealtimeData: (data: unknown) => void
  setPresenceLoaded: (loaded: boolean) => void
  setLocalConnected: (connected: boolean) => void
  setPresenceAuthError: (hasError: boolean) => void
}

// Mock Firebase Database
vi.mock('firebase/database', () => ({
  getDatabase: vi.fn(),
  ref: vi.fn(),
  set: vi.fn(),
  onDisconnect: vi.fn(() => ({
    remove: vi.fn(),
  })),
  onValue: vi.fn(() => vi.fn()),
  serverTimestamp: vi.fn(() => 123456789),
}))

vi.mock('@/lib/firebase', () => ({
  app: {},
  auth: {},
  db: {},
  ensureRoomFirebaseAuth,
}))

// Mock Zustand Store
vi.mock('../store/useAuctionStore', () => ({
  useAuctionStore: vi.fn(),
}))

describe('useFirebasePresence', () => {
  const setRealtimeData = vi.fn()
  const setPresenceLoaded = vi.fn()
  const setLocalConnected = vi.fn()
  const setPresenceAuthError = vi.fn()
  
  beforeEach(() => {
    vi.clearAllMocks()
    ensureRoomFirebaseAuth.mockResolvedValue('auth-user-1')
    ;(useAuctionStore as unknown as Mock).mockImplementation(
      (selector: (state: PresenceStoreShape) => unknown) =>
        selector({
          setRealtimeData,
          setPresenceLoaded,
          setLocalConnected,
          setPresenceAuthError,
        }),
    )
  })

  it('should not register presence if role is VIEWER (FR-004)', async () => {
    renderHook(() => useFirebasePresence({
      roomId: 'room1',
      teamId: null,
      role: 'VIEWER',
      authToken: 'viewer-token',
    }))

    await Promise.resolve()

    // We expect set to not be called for registering self presence
    // In current implementation it returns early, so we'll check if it's called with specific path
    const setCalls = (set as unknown as Mock).mock.calls
    const isRegisteringSelf = setCalls.some((call: unknown[]) => {
      const path = call[0]?.toString() || ''
      return path.includes('presence/room1/')
    })
    expect(isRegisteringSelf).toBe(false)
  })

  it('should register presence if role is LEADER', async () => {
    renderHook(() => useFirebasePresence({
      roomId: 'room1',
      teamId: 'team1',
      role: 'LEADER',
      authToken: 'leader-token',
    }))

    await Promise.resolve()

    expect(set).toHaveBeenCalled()
  })

  it('should not request Firebase auth if leader team id is missing', async () => {
    renderHook(() => useFirebasePresence({
      roomId: 'room1',
      teamId: null,
      role: 'LEADER',
      authToken: 'leader-token',
    }))

    await Promise.resolve()

    expect(ensureRoomFirebaseAuth).not.toHaveBeenCalled()
    expect(setPresenceLoaded).toHaveBeenCalledWith(true)
  })

  it('should wait for organizer token before requesting Firebase auth', async () => {
    renderHook(() => useFirebasePresence({
      roomId: 'room1',
      teamId: null,
      role: 'ORGANIZER',
      authToken: null,
    }))

    await Promise.resolve()

    expect(ensureRoomFirebaseAuth).not.toHaveBeenCalled()
  })

  it('should not block presence loading when a leader token is missing', async () => {
    renderHook(() => useFirebasePresence({
      roomId: 'room1',
      teamId: 'team1',
      role: 'LEADER',
      authToken: null,
    }))

    await Promise.resolve()

    expect(ensureRoomFirebaseAuth).not.toHaveBeenCalled()
    expect(setPresenceAuthError).toHaveBeenCalledWith(true)
    expect(setPresenceLoaded).toHaveBeenCalledWith(true)
    expect(onValue).toHaveBeenCalled()
  })

  it('should skip Firebase auth and self presence write when room auth is disabled', async () => {
    renderHook(() => useFirebasePresence({
      roomId: 'room1',
      teamId: 'team1',
      role: 'LEADER',
      authToken: 'leader-token',
      disableRoomFirebaseAuth: true,
    }))

    await Promise.resolve()

    const setCalls = (set as unknown as Mock).mock.calls
    const isRegisteringSelf = setCalls.some((call: unknown[]) => {
      const path = call[0]?.toString() || ''
      return path.includes('presence/room1/')
    })
    expect(ensureRoomFirebaseAuth).not.toHaveBeenCalled()
    expect(isRegisteringSelf).toBe(false)
    expect(setPresenceLoaded).toHaveBeenCalledWith(true)
    expect(onValue).toHaveBeenCalled()
  })

it('should subscribe to all presence even if role is VIEWER (FR-001)', async () => {
    renderHook(() => useFirebasePresence({
      roomId: 'room1',
      teamId: null,
      role: 'VIEWER',
      authToken: 'viewer-token',
    }))

    await Promise.resolve()

    // Should call onValue for presence/room1
    expect(onValue).toHaveBeenCalled()
    const onValuePaths = (ref as unknown as Mock).mock.calls.map((call: unknown[]) => call[1])
    expect(onValuePaths).toContain('presence/room1')
  })

  it('should subscribe to .info/connected for local connection monitoring (FR-006)', async () => {
    renderHook(() => useFirebasePresence({
      roomId: 'room1',
      teamId: null,
      role: 'VIEWER',
      authToken: 'viewer-token',
    }))

    await Promise.resolve()

    const onValuePaths = (ref as unknown as Mock).mock.calls.map((call: unknown[]) => call[1])
    expect(onValuePaths).toContain('.info/connected')
  })

  it('should mark presence auth error when Firebase auth fails for a leader', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    ensureRoomFirebaseAuth.mockRejectedValueOnce(new Error('token route unavailable'))

    renderHook(() => useFirebasePresence({
      roomId: 'room1',
      teamId: 'team1',
      role: 'LEADER',
      authToken: 'leader-token',
    }))

    await Promise.resolve()
    await Promise.resolve()

    expect(setPresenceAuthError).toHaveBeenCalledWith(true)
    expect(setPresenceLoaded).toHaveBeenCalledWith(true)
    expect(consoleError).toHaveBeenCalledWith(
      '[presence] anonymous auth failed',
      expect.any(Error),
    )
    consoleError.mockRestore()
  })

  it('should clear presence auth error after Firebase auth succeeds', async () => {
    renderHook(() => useFirebasePresence({
      roomId: 'room1',
      teamId: 'team1',
      role: 'LEADER',
      authToken: 'leader-token',
    }))

    await Promise.resolve()
    await Promise.resolve()

    expect(setPresenceAuthError).toHaveBeenCalledWith(false)
  })

  describe('재접속', () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10))
    const listener = (path: string) =>
      (onValue as unknown as Mock).mock.calls.find(
        (call) => (call[0] as { path: string }).path === path,
      )![1] as (snap: { val: () => unknown }) => void

    beforeEach(() => {
      ;(ref as unknown as Mock).mockImplementation((_db: unknown, path: string) => ({ path }))
      ;(set as unknown as Mock).mockResolvedValue(undefined)
    })

    const setup = async () => {
      renderHook(() => useFirebasePresence({
        roomId: 'room1', teamId: 'team1', role: 'LEADER', authToken: 'leader-token',
      }))
      await flush()
      listener('.info/connected')({ val: () => true })
      await flush()
      expect(set).toHaveBeenCalledTimes(1)
    }

    it('연결이 끊겼다가 돌아오면 접속 기록을 다시 등록한다', async () => {
      await setup()
      listener('.info/connected')({ val: () => false })
      listener('.info/connected')({ val: () => true })
      await flush()
      expect(set).toHaveBeenCalledTimes(2)
    })

    it('이전 연결 정리가 늦게 실행돼 내 기록이 지워지면 복구한다', async () => {
      await setup()
      listener('presence/room1')({ val: () => ({ other: { teamId: 't2', role: 'LEADER' } }) })
      await new Promise((resolve) => setTimeout(resolve, 600))
      expect(set).toHaveBeenCalledTimes(2)
    })

    it('재등록이 거부되면 반복해서 시도하지 않는다', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await setup()
      ;(set as unknown as Mock).mockRejectedValue(new Error('PERMISSION_DENIED'))
      listener('presence/room1')({ val: () => null })
      await new Promise((resolve) => setTimeout(resolve, 600))
      listener('presence/room1')({ val: () => null })
      await new Promise((resolve) => setTimeout(resolve, 600))
      expect(set).toHaveBeenCalledTimes(2)
      errorSpy.mockRestore()
    })
  })
})
