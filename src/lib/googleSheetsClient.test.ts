// Google Apps Script 클라이언트 설정 판별 및 HTTP 요청·오류 처리 단위 테스트

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AppsScriptRequestError,
  callAppsScript,
  getGoogleSheetsBackendConfig,
  hasFirebaseAdminEnvConfig,
  isGoogleSheetsBackendEnabled,
} from './googleSheetsClient'

describe('googleSheetsClient', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    vi.unstubAllEnvs()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.unstubAllEnvs()
  })

  it('환경 변수가 없으면 기본값으로 Firestore 모드를 유지한다', () => {
    vi.stubEnv('GOOGLE_SHEETS_APPS_SCRIPT_URL', '')
    vi.stubEnv('GOOGLE_SHEETS_BACKEND_MODE', '')

    expect(isGoogleSheetsBackendEnabled()).toBe(false)
    expect(getGoogleSheetsBackendConfig()).toMatchObject({
      mode: 'auto',
      appsScriptUrl: null,
      appsScriptToken: null,
    })
  })

  it('GOOGLE_SHEETS_APPS_SCRIPT_URL이 설정되면 auto 모드에서 Sheets 백엔드가 활성화된다', () => {
    vi.stubEnv('GOOGLE_SHEETS_APPS_SCRIPT_URL', 'https://script.google.com/macros/s/test/exec')
    vi.stubEnv('GOOGLE_SHEETS_BACKEND_MODE', '')

    expect(isGoogleSheetsBackendEnabled()).toBe(true)
  })

  it('GOOGLE_SHEETS_BACKEND_MODE=firestore이면 URL이 있어도 Sheets 백엔드를 비활성화한다', () => {
    vi.stubEnv('GOOGLE_SHEETS_APPS_SCRIPT_URL', 'https://script.google.com/macros/s/test/exec')
    vi.stubEnv('GOOGLE_SHEETS_BACKEND_MODE', 'firestore')

    expect(isGoogleSheetsBackendEnabled()).toBe(false)
  })

  it('Firebase Admin 환경 변수 설정 여부를 정확히 판별한다', () => {
    vi.stubEnv('FIREBASE_PROJECT_ID', '')
    vi.stubEnv('FIREBASE_CLIENT_EMAIL', '')
    vi.stubEnv('FIREBASE_PRIVATE_KEY', '')
    expect(hasFirebaseAdminEnvConfig()).toBe(false)

    vi.stubEnv('FIREBASE_PROJECT_ID', 'demo-project')
    vi.stubEnv('FIREBASE_CLIENT_EMAIL', 'svc@demo.iam.gserviceaccount.com')
    vi.stubEnv('FIREBASE_PRIVATE_KEY', 'private-key')
    expect(hasFirebaseAdminEnvConfig()).toBe(true)
  })

  it('callAppsScript가 action, token, payload를 JSON POST로 전송하고 data를 반환한다', async () => {
    vi.stubEnv('GOOGLE_SHEETS_APPS_SCRIPT_URL', 'https://script.google.com/macros/s/demo/exec')
    vi.stubEnv('GOOGLE_SHEETS_APPS_SCRIPT_TOKEN', 'shared-token')

    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsedBody = JSON.parse(String(init?.body ?? '{}'))
      expect(parsedBody).toEqual({
        action: 'hof:list',
        token: 'shared-token',
        payload: { limit: 10 },
      })
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('follow')
      return new Response(JSON.stringify({ ok: true, data: { entries: [{ id: '1' }] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    globalThis.fetch = mockFetch as unknown as typeof fetch

    const data = await callAppsScript<{ entries: Array<{ id: string }> }>('hof:list', {
      limit: 10,
    })

    expect(mockFetch).toHaveBeenCalledOnce()
    expect(data.entries).toEqual([{ id: '1' }])
  })

  it('Apps Script가 ok: false 응답을 반환하면 AppsScriptRequestError를 던진다', async () => {
    vi.stubEnv('GOOGLE_SHEETS_APPS_SCRIPT_URL', 'https://script.google.com/macros/s/demo/exec')

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: false, error: '이미 명예의 전당에 등록된 경매입니다.' }), {
        status: 200,
      }),
    ) as unknown as typeof fetch

    await expect(callAppsScript('hof:register', {})).rejects.toThrowError(AppsScriptRequestError)
    await expect(callAppsScript('hof:register', {})).rejects.toThrow(
      '이미 명예의 전당에 등록된 경매입니다.',
    )
  })

  it('Apps Script가 HTML 등 비-JSON 응답을 반환하면 명확한 오류를 던진다', async () => {
    vi.stubEnv('GOOGLE_SHEETS_APPS_SCRIPT_URL', 'https://script.google.com/macros/s/demo/exec')

    globalThis.fetch = vi.fn(async () =>
      new Response('<html>Login required</html>', { status: 200 }),
    ) as unknown as typeof fetch

    await expect(callAppsScript('hof:list')).rejects.toThrow(
      'Apps Script가 올바른 JSON 응답을 반환하지 않았습니다.',
    )
  })
})
