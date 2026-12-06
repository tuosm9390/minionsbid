// Google Apps Script Web App을 통해 Google Sheets 데이터 계층과 통신하는 서버 전용 클라이언트

export type GoogleSheetsBackendMode = 'auto' | 'apps_script' | 'firestore'

export interface GoogleSheetsBackendConfig {
  mode: GoogleSheetsBackendMode
  appsScriptUrl: string | null
  appsScriptToken: string | null
  timeoutMs: number
}

interface AppsScriptSuccessEnvelope<TData> {
  ok: true
  data: TData
}

interface AppsScriptErrorEnvelope {
  ok: false
  error?: string
}

type AppsScriptEnvelope<TData> =
  | AppsScriptSuccessEnvelope<TData>
  | AppsScriptErrorEnvelope

export class AppsScriptRequestError extends Error {
  readonly status?: number
  readonly action: string

  constructor(message: string, action: string, status?: number) {
    super(message)
    this.name = 'AppsScriptRequestError'
    this.action = action
    this.status = status
  }
}

const DEFAULT_TIMEOUT_MS = 15_000

function normalizeEnvString(value: string | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function parseTimeoutMs(raw: string | undefined): number {
  if (!raw) return DEFAULT_TIMEOUT_MS
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 1_000) return DEFAULT_TIMEOUT_MS
  return Math.min(parsed, 60_000)
}

function parseBackendMode(raw: string | undefined): GoogleSheetsBackendMode {
  const normalized = normalizeEnvString(raw)?.toLowerCase()
  if (normalized === 'apps_script' || normalized === 'sheets') return 'apps_script'
  if (normalized === 'firestore' || normalized === 'firebase') return 'firestore'
  return 'auto'
}

/** 현재 환경 변수 기반 Google Sheets(Apps Script) 백엔드 설정을 반환한다. */
export function getGoogleSheetsBackendConfig(): GoogleSheetsBackendConfig {
  return {
    mode: parseBackendMode(process.env.GOOGLE_SHEETS_BACKEND_MODE),
    appsScriptUrl: normalizeEnvString(process.env.GOOGLE_SHEETS_APPS_SCRIPT_URL),
    appsScriptToken: normalizeEnvString(process.env.GOOGLE_SHEETS_APPS_SCRIPT_TOKEN),
    timeoutMs: parseTimeoutMs(process.env.GOOGLE_SHEETS_APPS_SCRIPT_TIMEOUT_MS),
  }
}

/** 일정 관리 및 명예의 전당에서 Google Sheets(Apps Script) 백엔드를 사용할지 판별한다. */
export function isGoogleSheetsBackendEnabled(): boolean {
  const config = getGoogleSheetsBackendConfig()
  if (config.mode === 'firestore') return false
  if (config.mode === 'apps_script') return true
  return Boolean(config.appsScriptUrl)
}

/** Firebase Admin 자격 증명이 설정되어 있어 선택적 하이브리드 조회가 가능한지 확인한다. */
export function hasFirebaseAdminEnvConfig(): boolean {
  if (process.env.E2E_SCHEDULE_FIXTURE === '1') return false
  const projectId = normalizeEnvString(process.env.FIREBASE_PROJECT_ID)
  if (!projectId) return false
  if (process.env.USE_FIREBASE_EMULATOR === '1') return true
  return Boolean(
    normalizeEnvString(process.env.FIREBASE_CLIENT_EMAIL) &&
      normalizeEnvString(process.env.FIREBASE_PRIVATE_KEY),
  )
}

function isAppsScriptEnvelope<TData>(value: unknown): value is AppsScriptEnvelope<TData> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'ok' in value &&
    typeof (value as { ok?: unknown }).ok === 'boolean'
  )
}

/** Google Apps Script Web App의 doPost 엔드포인트에 액션을 요청한다. */
export async function callAppsScript<TData>(
  action: string,
  payload: Record<string, unknown> = {},
  options?: { timeoutMs?: number },
): Promise<TData> {
  const config = getGoogleSheetsBackendConfig()
  if (!config.appsScriptUrl) {
    throw new AppsScriptRequestError(
      'GOOGLE_SHEETS_APPS_SCRIPT_URL 환경 변수가 설정되지 않았습니다.',
      action,
    )
  }

  const timeoutMs = options?.timeoutMs ?? config.timeoutMs
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetch(config.appsScriptUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        action,
        token: config.appsScriptToken ?? undefined,
        payload,
      }),
      redirect: 'follow',
      cache: 'no-store',
      signal: controller.signal,
    })

    const rawText = await response.text()
    if (!response.ok) {
      throw new AppsScriptRequestError(
        `Apps Script 요청이 실패했습니다 (HTTP ${response.status}).`,
        action,
        response.status,
      )
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      throw new AppsScriptRequestError(
        'Apps Script가 올바른 JSON 응답을 반환하지 않았습니다. 웹 앱 배포 권한과 URL을 확인해주세요.',
        action,
        response.status,
      )
    }

    if (!isAppsScriptEnvelope<TData>(parsed)) {
      throw new AppsScriptRequestError(
        'Apps Script 응답 형식이 올바르지 않습니다.',
        action,
        response.status,
      )
    }

    if (!parsed.ok) {
      throw new AppsScriptRequestError(
        parsed.error?.trim() || 'Google Sheets 작업 처리 중 오류가 발생했습니다.',
        action,
        response.status,
      )
    }

    return parsed.data
  } catch (error) {
    if (error instanceof AppsScriptRequestError) throw error
    if (error instanceof Error && error.name === 'AbortError') {
      throw new AppsScriptRequestError(
        `Apps Script 요청 시간이 초과되었습니다 (${timeoutMs}ms).`,
        action,
      )
    }
    throw new AppsScriptRequestError(
      error instanceof Error ? error.message : 'Apps Script 통신 중 오류가 발생했습니다.',
      action,
    )
  } finally {
    clearTimeout(timer)
  }
}
