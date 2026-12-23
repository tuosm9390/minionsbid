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

  it('should re-register presence when .info/connected transitions false to true after disconnect', async () => {
    const callbacks = new Map<string, (snap: { val: () => unknown }) => void>()
    ;(ref as unknown as Mock).mockImplementation((_db: unknown, path: string) => ({ path }))
    ;(onValue as unknown as Mock).mockImplementation(
      (target: { path: string }, cb: (snap: { val: () => unknown }) => void) => {
        callbacks.set(target.path, cb)
        return vi.fn()
      },
    )

    renderHook(() => useFirebasePresence({
      roomId: 'room1',
      teamId: 'team1',
      role: 'LEADER',
      authToken: 'leader-token',
    }))

    await Promise.resolve()
    await Promise.resolve()

    const initialSetCalls = (set as unknown as Mock).mock.calls.length
    expect(initialSetCalls).toBeGreaterThanOrEqual(1)

    const connectedCb = callbacks.get('.info/connected')
    expect(connectedCb).toBeDefined()

    connectedCb?.({ val: () => false })
    connectedCb?.({ val: () => true })
    await Promise.resolve()
    await Promise.resolve()

    expect((set as unknown as Mock).mock.calls.length).toBeGreaterThan(initialSetCalls)
  })

  it('should not tear down presence when teamName resolves after mount', async () => {
    const { rerender } = renderHook(
      ({ teamName }: { teamName?: string }) =>
        useFirebasePresence({
          roomId: 'room1',
          teamId: 'team1',
          role: 'LEADER',
          teamName,
          authToken: 'leader-token',
        }),
      { initialProps: { teamName: undefined as string | undefined } },
    )

    await Promise.resolve()
    await Promise.resolve()

    const callsBefore = ensureRoomFirebaseAuth.mock.calls.length
    rerender({ teamName: '1팀' })
    await Promise.resolve()

    expect(ensureRoomFirebaseAuth.mock.calls.length).toBe(callsBefore)
    const nullWrites = (set as unknown as Mock).mock.calls.filter((call) => call[1] === null)
    expect(nullWrites).toHaveLength(0)
  })
})
