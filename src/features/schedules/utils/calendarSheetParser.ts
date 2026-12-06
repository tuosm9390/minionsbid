// 구글 스프레드시트 달력 표(요일 헤더 + 날짜 행 + 매치업/메모 행)를 날짜별 경기와 메모로 파싱하는 유틸리티

import type {
  CalendarSheetImportedDay,
  CalendarSheetImportedMatch,
} from '../types'
import { normalizeLeagueMatchStartTime } from './leagueMatchTime'

export interface CalendarSheetMergedRange {
  startRow: number
  endRow: number
  startCol: number
  endCol: number
  text: string
}

export interface ParseCalendarGridInput {
  rows: string[][]
  mergedRanges?: CalendarSheetMergedRange[]
  year?: number | null
  fallbackMonth?: number | null
  defaultStartTime?: string
  teamNumberToName?: Map<number, string>
  rosterTeamNames?: string[]
}

export interface ParseCalendarGridResult {
  days: CalendarSheetImportedDay[]
  warnings: string[]
  detectedYear: number
  headerRowIndex: number
}

const WEEKDAY_PATTERNS: RegExp[] = [
  /^(?:일|일요일|sun|sunday)$/i,
  /^(?:월|월요일|mon|monday)$/i,
  /^(?:화|화요일|tue|tuesday)$/i,
  /^(?:수|수요일|wed|wednesday)$/i,
  /^(?:목|목요일|thu|thursday)$/i,
  /^(?:금|금요일|fri|friday)$/i,
  /^(?:토|토요일|sat|saturday)$/i,
]

const FOOTER_SECTION_PATTERN =
  /(?:팀별\s*경기\s*요일|진영별\s*상위|승리진영\s*:|경기일\s*월)/i

const NUMERIC_MATCH_PATTERN =
  /^(?:(\d{1,2}:\d{2})\s+)?(\d{1,2})(?!위)\s*팀?\s*(?:vs|v\.s\.?)\s*(\d{1,2})(?!위)\s*팀?(?:\s*\[([^\]]+)\])?$/i

const NAMED_MATCH_PATTERN =
  /^(?:(\d{1,2}:\d{2})\s+)?(.+?)\s+(?:vs|v\.s\.?)\s+(.+)$/i

interface ParsedDateToken {
  year?: number
  month?: number
  day: number
  inlineMemo: string | null
  explicitMonth: boolean
}

function normalizeCellText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function normalizeInlineLabel(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function formatDateKeyParts(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(year, month - 1, day)
  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null
  }
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function findWeekdayHeader(rows: string[][]): { rowIndex: number; sunCol: number } | null {
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex] ?? []
    for (let col = 0; col <= row.length - 7; col += 1) {
      let matched = true
      for (let offset = 0; offset < 7; offset += 1) {
        const cell = normalizeInlineLabel(normalizeCellText(row[col + offset]))
        if (!WEEKDAY_PATTERNS[offset].test(cell)) {
          matched = false
          break
        }
      }
      if (matched) {
        return { rowIndex, sunCol: col }
      }
    }
  }
  return null
}

function detectYearFromRows(rows: string[][], headerRowIndex: number): number | null {
  for (let r = 0; r < headerRowIndex; r += 1) {
    const row = rows[r] ?? []
    for (const cell of row) {
      const match = normalizeCellText(cell).match(/\b(20\d{2})\b/)
      if (match) {
        return Number.parseInt(match[1], 10)
      }
    }
  }
  return null
}

function detectMonthFromRows(rows: string[][], headerRowIndex: number): number | null {
  for (let r = 0; r < headerRowIndex; r += 1) {
    const row = rows[r] ?? []
    for (const cell of row) {
      const text = normalizeCellText(cell)
      const monthMatch = text.match(/(\d{1,2})\s*월/)
      if (monthMatch) {
        const month = Number.parseInt(monthMatch[1], 10)
        if (month >= 1 && month <= 12) return month
      }
    }
  }
  return null
}

function parseDateToken(rawCell: string): ParsedDateToken | null {
  const trimmed = rawCell.trim()
  if (!trimmed) return null

  // 1. ISO 날짜 문자열 (Google Sheets Date 셀 직렬화 결과)
  const isoMatch = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:T.*)?$/)
  if (isoMatch) {
    const year = Number.parseInt(isoMatch[1], 10)
    const month = Number.parseInt(isoMatch[2], 10)
    const day = Number.parseInt(isoMatch[3], 10)
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return { year, month, day, inlineMemo: null, explicitMonth: true }
    }
  }

  // 2. YYYY/M/D 또는 YYYY.M.D
  const fullSlashMatch = trimmed.match(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})(?:\s+([\s\S]+))?$/)
  if (fullSlashMatch) {
    const year = Number.parseInt(fullSlashMatch[1], 10)
    const month = Number.parseInt(fullSlashMatch[2], 10)
    const day = Number.parseInt(fullSlashMatch[3], 10)
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const inlineMemo = fullSlashMatch[4] ? normalizeInlineLabel(fullSlashMatch[4]) : null
      return { year, month, day, inlineMemo: inlineMemo || null, explicitMonth: true }
    }
  }

  // 3. M/D (예: 9/27, 10/1, 11/1, 10/3 개천절)
  const monthDayMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})(?:\s+([\s\S]+))?$/)
  if (monthDayMatch) {
    const month = Number.parseInt(monthDayMatch[1], 10)
    const day = Number.parseInt(monthDayMatch[2], 10)
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const inlineMemo = monthDayMatch[3] ? normalizeInlineLabel(monthDayMatch[3]) : null
      return { month, day, inlineMemo: inlineMemo || null, explicitMonth: true }
    }
  }

  // 4. 일자 숫자 단독 또는 일자 + 공휴일 (예: 28, 3 개천절, 5\n대체\n공휴일)
  const dayOnlyMatch = trimmed.match(/^(\d{1,2})(?:\s+([\s\S]+))?$/)
  if (dayOnlyMatch) {
    const day = Number.parseInt(dayOnlyMatch[1], 10)
    if (day < 1 || day > 31) return null
    const remainder = dayOnlyMatch[2] ? normalizeInlineLabel(dayOnlyMatch[2]) : ''
    // 매치업이나 시간/순위 표현을 날짜로 오인하지 않도록 차단
    if (
      remainder &&
      (/^(?:vs|v\.s\.?|팀|위|주차|경기|세트|:)/i.test(remainder) || /\bvs\b/i.test(remainder))
    ) {
      return null
    }
    return { day, inlineMemo: remainder || null, explicitMonth: false }
  }

  return null
}

function isSequentialDateRow(tokens: Array<ParsedDateToken | null>): boolean {
  const entries = tokens
    .map((token, offset) => (token ? { token, offset } : null))
    .filter((entry): entry is { token: ParsedDateToken; offset: number } => entry !== null)

  if (entries.length < 2) return false

  let validTransitions = 0
  for (let i = 1; i < entries.length; i += 1) {
    const prev = entries[i - 1]
    const curr = entries[i]
    const colDiff = curr.offset - prev.offset
    const dayDiff = curr.token.day - prev.token.day
    // 같은 달 연속 증가이거나 월말 -> 월초(1~7일) 전환이면 정상 날짜 행으로 인정
    const isSameMonthSequential = dayDiff === colDiff
    const isMonthRollover =
      prev.token.day >= 25 &&
      curr.token.day <= colDiff &&
      (curr.token.explicitMonth || prev.token.day + colDiff >= 29)
    if (isSameMonthSequential || isMonthRollover) {
      validTransitions += 1
    } else {
      return false
    }
  }

  return validTransitions >= 1
}

function rowContainsFooterMarker(row: string[]): boolean {
  return row.some((cell) => FOOTER_SECTION_PATTERN.test(normalizeCellText(cell)))
}

function buildExpandedGrid(
  rows: string[][],
  mergedRanges: CalendarSheetMergedRange[],
  headerRowIndex: number,
  sunCol: number,
): {
  rawGrid: string[][]
  contentGrid: string[][]
  labelGrid: string[]
} {
  const maxCols = Math.max(
    sunCol + 7,
    ...rows.map((row) => row.length),
    ...mergedRanges.map((range) => range.endCol + 1),
  )
  const rawGrid = rows.map((row) =>
    Array.from({ length: maxCols }, (_, col) => normalizeCellText(row[col])),
  )
  const contentGrid = rawGrid.map((row) => [...row])
  const labelCol = sunCol - 1
  const labelGrid = rawGrid.map((row) => (labelCol >= 0 ? row[labelCol] : ''))

  for (const merge of mergedRanges) {
    if (merge.endRow <= headerRowIndex) continue
    const text = normalizeCellText(merge.text) || rawGrid[merge.startRow]?.[merge.startCol] || ''
    if (!text) continue

    // 왼쪽 주차/단계 라벨 병합 확장
    if (labelCol >= 0 && merge.startCol <= labelCol && merge.endCol >= labelCol) {
      for (let r = merge.startRow; r <= merge.endRow && r < labelGrid.length; r += 1) {
        if (!labelGrid[r]) labelGrid[r] = text
      }
    }

    // 요일 영역 가로 병합 확장 (예: 참가신청 9.30~10.2, 자율 스크림 전체 주간)
    const overlapStart = Math.max(merge.startCol, sunCol)
    const overlapEnd = Math.min(merge.endCol, sunCol + 6)
    if (overlapStart <= overlapEnd && merge.endCol > merge.startCol) {
      for (let r = merge.startRow; r <= merge.endRow && r < contentGrid.length; r += 1) {
        for (let c = overlapStart; c <= overlapEnd; c += 1) {
          if (!contentGrid[r][c]) {
            contentGrid[r][c] = text
          }
        }
      }
    }
  }

  return { rawGrid, contentGrid, labelGrid }
}

function resolveTeamNameByNumber(
  teamNumber: number,
  teamNumberToName: Map<number, string>,
  rosterTeamNames: string[],
): string | null {
  const mapped = teamNumberToName.get(teamNumber)
  if (mapped) return mapped

  const exactByLabel = rosterTeamNames.find((name) => {
    const normalized = name.trim()
    return (
      normalized === `${teamNumber}팀` ||
      normalized === `실제 ${teamNumber}팀` ||
      normalized === String(teamNumber)
    )
  })
  return exactByLabel ?? null
}

function resolveTeamNameByText(
  rawName: string,
  rosterLookup: Map<string, string>,
): string | null {
  const normalized = rawName.trim().toLowerCase()
  return rosterLookup.get(normalized) ?? null
}

/** 구글 시트 달력 표(2차원 배열 + 병합 범위)를 날짜별 매치업과 메모로 변환한다. */
export function parseCalendarGrid(input: ParseCalendarGridInput): ParseCalendarGridResult {
  const rows = Array.isArray(input.rows) ? input.rows : []
  const mergedRanges = Array.isArray(input.mergedRanges) ? input.mergedRanges : []
  const header = findWeekdayHeader(rows)

  if (!header) {
    return {
      days: [],
      warnings: ['달력에서 요일 헤더(일 · 월 · 화 · 수 · 목 · 금 · 토)를 찾지 못했습니다.'],
      detectedYear: input.year ?? new Date().getFullYear(),
      headerRowIndex: -1,
    }
  }

  const detectedYear =
    (typeof input.year === 'number' && Number.isFinite(input.year) ? input.year : null) ??
    detectYearFromRows(rows, header.rowIndex) ??
    new Date().getFullYear()

  const initialMonth =
    (typeof input.fallbackMonth === 'number' &&
    input.fallbackMonth >= 1 &&
    input.fallbackMonth <= 12
      ? input.fallbackMonth
      : null) ?? detectMonthFromRows(rows, header.rowIndex)

  const defaultStartTime =
    normalizeLeagueMatchStartTime(input.defaultStartTime) || '21:30'
  const teamNumberToName = input.teamNumberToName ?? new Map<number, string>()
  const rosterTeamNames = (input.rosterTeamNames ?? []).map((name) => name.trim()).filter(Boolean)
  const rosterLookup = new Map(rosterTeamNames.map((name) => [name.toLowerCase(), name]))

  const { rawGrid, contentGrid, labelGrid } = buildExpandedGrid(
    rows,
    mergedRanges,
    header.rowIndex,
    header.sunCol,
  )

  const warnings: string[] = []
  const dayMap = new Map<string, CalendarSheetImportedDay>()

  const getOrCreateDay = (dateKey: string, stageLabel: string): CalendarSheetImportedDay => {
    const existing = dayMap.get(dateKey)
    if (existing) {
      if (!existing.stageLabel && stageLabel) existing.stageLabel = stageLabel
      return existing
    }
    const created: CalendarSheetImportedDay = {
      dateKey,
      stageLabel,
      matches: [],
      memos: [],
    }
    dayMap.set(dateKey, created)
    return created
  }

  const pushUniqueMemo = (day: CalendarSheetImportedDay, memoText: string) => {
    const normalized = memoText.trim()
    if (!normalized) return
    if (!day.memos.includes(normalized)) {
      day.memos.push(normalized)
    }
  }

  let currentYear = detectedYear
  let currentMonth: number | null = initialMonth
  let lastDayNumber: number | null = null
  let currentWeekDateKeys: Array<string | null> | null = null
  let currentWeekStageLabel = ''
  let consecutiveBlankRows = 0

  for (let r = header.rowIndex + 1; r < rawGrid.length; r += 1) {
    const rawRow = rawGrid[r]
    const contentRow = contentGrid[r]

    if (currentWeekDateKeys && rowContainsFooterMarker(rawRow)) {
      break
    }

    const weekdayRawCells = Array.from(
      { length: 7 },
      (_, offset) => rawRow[header.sunCol + offset] ?? '',
    )
    const weekdayContentCells = Array.from(
      { length: 7 },
      (_, offset) => contentRow[header.sunCol + offset] ?? '',
    )

    const isBlankRow =
      weekdayContentCells.every((cell) => cell.length === 0) &&
      normalizeCellText(labelGrid[r]).length === 0

    if (isBlankRow) {
      consecutiveBlankRows += 1
      if (currentWeekDateKeys && consecutiveBlankRows >= 2) {
        break
      }
      continue
    }
    consecutiveBlankRows = 0

    const parsedTokens = weekdayRawCells.map(parseDateToken)
    if (isSequentialDateRow(parsedTokens)) {
      const stageLabel = normalizeInlineLabel(labelGrid[r] ?? '')
      const weekKeys: Array<string | null> = Array.from({ length: 7 }, () => null)

      // 현재 주에 명시적 월이 있는지 먼저 확인해 월이 비어있는 첫 주 처리
      if (currentMonth === null) {
        const firstExplicit = parsedTokens.find((token) => token?.month !== undefined)
        if (firstExplicit?.month) {
          currentMonth = firstExplicit.month
        }
      }

      for (let offset = 0; offset < 7; offset += 1) {
        const token = parsedTokens[offset]
        if (!token) continue

        if (token.year !== undefined) {
          currentYear = token.year
        }

        if (token.month !== undefined) {
          if (
            token.year === undefined &&
            currentMonth !== null &&
            token.month < currentMonth
          ) {
            currentYear += 1
          }
          currentMonth = token.month
        } else if (currentMonth !== null && lastDayNumber !== null && token.day < lastDayNumber) {
          currentMonth += 1
          if (currentMonth > 12) {
            currentMonth = 1
            currentYear += 1
          }
        }

        if (currentMonth === null) {
          warnings.push(`${r + 1}행 날짜(${token.day})의 월 정보를 판별할 수 없어 건너뛰었습니다.`)
          continue
        }

        const dateKey = formatDateKeyParts(currentYear, currentMonth, token.day)
        if (!dateKey) {
          warnings.push(
            `${currentYear}-${currentMonth}-${token.day} 날짜가 유효하지 않아 건너뛰었습니다.`,
          )
          continue
        }

        weekKeys[offset] = dateKey
        lastDayNumber = token.day

        if (token.inlineMemo) {
          const day = getOrCreateDay(dateKey, stageLabel)
          pushUniqueMemo(day, token.inlineMemo)
        }
      }

      currentWeekDateKeys = weekKeys
      currentWeekStageLabel = stageLabel
      continue
    }

    if (!currentWeekDateKeys) continue

    const rowStageLabel = normalizeInlineLabel(labelGrid[r] ?? '') || currentWeekStageLabel

    for (let offset = 0; offset < 7; offset += 1) {
      const dateKey = currentWeekDateKeys[offset]
      if (!dateKey) continue

      const cellText = weekdayContentCells[offset]
      if (!cellText) continue

      const lines = cellText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)

      const nonMatchLines: string[] = []
      const parsedMatches: CalendarSheetImportedMatch[] = []

      for (const line of lines) {
        const numericMatch = line.match(NUMERIC_MATCH_PATTERN)
        if (numericMatch) {
          const startsAt =
            normalizeLeagueMatchStartTime(numericMatch[1]) || defaultStartTime
          const homeNum = Number.parseInt(numericMatch[2], 10)
          const awayNum = Number.parseInt(numericMatch[3], 10)
          const inlineStage = numericMatch[4]?.trim() || rowStageLabel

          const homeTeamName = resolveTeamNameByNumber(
            homeNum,
            teamNumberToName,
            rosterTeamNames,
          )
          const awayTeamName = resolveTeamNameByNumber(
            awayNum,
            teamNumberToName,
            rosterTeamNames,
          )

          if (!homeTeamName || !awayTeamName) {
            const missingLabels = [
              !homeTeamName ? `${homeNum}팀` : null,
              !awayTeamName ? `${awayNum}팀` : null,
            ]
              .filter(Boolean)
              .join(', ')
            warnings.push(
              `${dateKey} (${line})에서 ${missingLabels} 배정 팀명을 찾지 못해 메모로만 가져왔습니다.`,
            )
            nonMatchLines.push(line)
            continue
          }

          if (homeTeamName === awayTeamName) {
            warnings.push(`${dateKey} (${line})는 같은 팀 매치업이라 건너뛰었습니다.`)
            continue
          }

          parsedMatches.push({
            startsAt,
            homeTeamName,
            awayTeamName,
            stageLabel: inlineStage,
            rawText: line,
          })
          continue
        }

        const namedMatch = line.match(NAMED_MATCH_PATTERN)
        if (namedMatch) {
          const startsAt =
            normalizeLeagueMatchStartTime(namedMatch[1]) || defaultStartTime
          const homeTeamName = resolveTeamNameByText(namedMatch[2], rosterLookup)
          const awayTeamName = resolveTeamNameByText(namedMatch[3], rosterLookup)
          if (homeTeamName && awayTeamName && homeTeamName !== awayTeamName) {
            parsedMatches.push({
              startsAt,
              homeTeamName,
              awayTeamName,
              stageLabel: rowStageLabel,
              rawText: line,
            })
            continue
          }
        }

        nonMatchLines.push(line)
      }

      if (parsedMatches.length > 0 || nonMatchLines.length > 0) {
        const day = getOrCreateDay(dateKey, rowStageLabel)
        for (const match of parsedMatches) {
          day.matches.push(match)
        }
        if (nonMatchLines.length > 0) {
          pushUniqueMemo(day, nonMatchLines.join(' · '))
        }
      }
    }
  }

  const days = Array.from(dayMap.values()).sort((left, right) =>
    left.dateKey.localeCompare(right.dateKey, 'ko-KR'),
  )

  return {
    days,
    warnings,
    detectedYear,
    headerRowIndex: header.rowIndex,
  }
}
