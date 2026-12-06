// Minions Bid 1단계(일정 관리·명예의 전당·아카이브) Google Sheets Apps Script 웹 앱 백엔드

const APP_VERSION = '1.0.0'
const CACHE_TTL_SECONDS = 30
const LOCK_TIMEOUT_MS = 8000

const SHEET_SCHEMAS = {
  hall_of_fame: [
    'id',
    'archive_id',
    'room_id',
    'season_name',
    'season_label',
    'winning_team_name',
    'winning_team_leader',
    'winning_team_players_json',
    'won_at',
    'registered_at',
  ],
  league_schedules: [
    'id',
    'name',
    'linked_auction_id',
    'linked_league_name',
    'roster_source_type',
    'roster_source_id',
    'starts_at',
    'ends_at',
    'notes',
    'status',
    'completed_at',
    'champion_team_name',
    'deeplol_tournament_name',
    'deeplol_member_puu_ids_json',
    'deeplol_platform_id',
    'deeplol_page_size',
    'deeplol_max_attempts',
    'deeplol_lock_lease_seconds',
    'created_at',
    'updated_at',
  ],
  match_days: [
    'id',
    'schedule_id',
    'date_key',
    'matches_json',
    'revision',
    'updated_at',
    'memos_json',
  ],
  deeplol_participants: [
    'id',
    'schedule_id',
    'puu_id',
    'riot_name',
    'riot_tag',
    'team_id',
    'team_name',
    'position',
    'status',
    'updated_at',
  ],
  auction_archives: [
    'id',
    'room_id',
    'room_name',
    'schedule_id',
    'schedule_name',
    'linked_auction_id',
    'linked_league_name',
    'room_created_at',
    'closed_at',
    'team_assignment_json',
    'result_snapshot_json',
  ],
}

/**
 * 최초 1회 실행해 필요한 시트 탭과 헤더 행을 생성한다.
 * Apps Script 편집기에서 직접 실행하거나, 추후 2단계(경매) 시트 확장 시 재실행할 수 있다.
 */
function initializeSheets() {
  const spreadsheet = getSpreadsheet_()
  Object.keys(SHEET_SCHEMAS).forEach(function (sheetName) {
    ensureSheet_(spreadsheet, sheetName)
  })
}

function doGet() {
  return jsonResponse_({
    ok: true,
    data: {
      service: 'minionsbid-sheets',
      version: APP_VERSION,
      phase: 'schedules-and-hall-of-fame',
      timestamp: new Date().toISOString(),
    },
  })
}

function doPost(e) {
  try {
    const body = parseRequestBody_(e)
    verifyApiToken_(body.token)

    const action = normalizeString_(body.action)
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {}

    if (!action) {
      return jsonResponse_({ ok: false, error: '요청 action이 비어 있습니다.' })
    }

    // 읽기 전용 액션 (Lock 없이 CacheService 우선 조회)
    if (isReadAction_(action)) {
      const data = handleReadAction_(action, payload)
      return jsonResponse_({ ok: true, data: data })
    }

    // 쓰기 액션 (LockService로 동시 수정 직렬화)
    const lock = LockService.getScriptLock()
    try {
      lock.waitLock(LOCK_TIMEOUT_MS)
    } catch (_lockErr) {
      return jsonResponse_({
        ok: false,
        error: '다른 저장 요청을 처리 중입니다. 잠시 후 다시 시도해주세요.',
      })
    }

    try {
      const data = handleWriteAction_(action, payload)
      SpreadsheetApp.flush()
      bumpCacheVersion_()
      return jsonResponse_({ ok: true, data: data })
    } finally {
      lock.releaseLock()
    }
  } catch (err) {
    const message = err && err.message ? String(err.message) : '알 수 없는 서버 오류'
    return jsonResponse_({ ok: false, error: message })
  }
}

function isReadAction_(action) {
  return (
    action === 'health' ||
    action === 'hof:list' ||
    action === 'archives:list' ||
    action === 'archives:get' ||
    action === 'schedules:list' ||
    action === 'schedules:get' ||
    action === 'schedules:getMatchDays' ||
    action === 'schedules:listDeeplolParticipants' ||
    action === 'calendar:listSheets' ||
    action === 'calendar:readGrid'
  )
}

function handleReadAction_(action, payload) {
  if (action === 'health') {
    return {
      service: 'minionsbid-sheets',
      version: APP_VERSION,
      timestamp: new Date().toISOString(),
    }
  }

  // 수기 달력 시트는 사용자가 방금 수정한 최신 내용을 즉시 읽어야 하므로 캐시를 우회한다.
  if (action === 'calendar:listSheets') {
    return handleListCalendarSheets_()
  }
  if (action === 'calendar:readGrid') {
    return handleReadCalendarGrid_(payload)
  }

  const cacheKey = buildCacheKey_(action, payload)
  const cached = getCachedJson_(cacheKey)
  if (cached !== null) {
    return cached
  }

  let result
  if (action === 'hof:list') {
    result = { entries: readSheetObjects_('hall_of_fame') }
  } else if (action === 'archives:list') {
    result = { archives: readSheetObjects_('auction_archives') }
  } else if (action === 'archives:get') {
    const id = normalizeString_(payload.id)
    const archives = readSheetObjects_('auction_archives')
    const found = archives.find(function (item) {
      return item.id === id
    })
    result = { archive: found || null }
  } else if (action === 'schedules:list') {
    result = { schedules: readSheetObjects_('league_schedules') }
  } else if (action === 'schedules:get') {
    const id = normalizeString_(payload.id)
    const schedules = readSheetObjects_('league_schedules')
    const found = schedules.find(function (item) {
      return item.id === id
    })
    result = { schedule: found || null }
  } else if (action === 'schedules:getMatchDays') {
    const scheduleId = normalizeString_(payload.scheduleId)
    const days = readSheetObjects_('match_days').filter(function (item) {
      return item.schedule_id === scheduleId
    })
    result = { days: days }
  } else if (action === 'schedules:listDeeplolParticipants') {
    const scheduleId = normalizeString_(payload.scheduleId)
    const participants = readSheetObjects_('deeplol_participants').filter(function (item) {
      return item.schedule_id === scheduleId
    })
    result = { participants: participants }
  } else {
    throw new Error('지원하지 않는 읽기 action입니다: ' + action)
  }

  putCachedJson_(cacheKey, result)
  return result
}

function handleWriteAction_(action, payload) {
  if (action === 'hof:register') {
    return handleRegisterHallOfFame_(payload)
  }
  if (action === 'hof:delete') {
    return handleDeleteHallOfFame_(payload)
  }
  if (action === 'archives:upsert') {
    return handleUpsertArchive_(payload)
  }
  if (action === 'archives:updateTeamAssignment') {
    return handleUpdateArchiveTeamAssignment_(payload)
  }
  if (action === 'schedules:create') {
    return handleCreateSchedule_(payload)
  }
  if (action === 'schedules:updateTournamentName') {
    return handleUpdateScheduleTournamentName_(payload)
  }
  if (action === 'schedules:saveDay') {
    return handleSaveMatchDay_(payload)
  }
  if (action === 'schedules:saveDaysBatch') {
    return handleSaveMatchDaysBatch_(payload)
  }
  if (action === 'schedules:saveDeeplolParticipants') {
    return handleSaveDeeplolParticipants_(payload)
  }
  if (action === 'schedules:complete') {
    return handleCompleteSchedule_(payload)
  }
  if (action === 'schedules:delete') {
    return handleDeleteSchedule_(payload)
  }

  // TODO(Phase 2 - 경매 기능 추후 예정):
  // rooms:create, auction:draw, auction:start, auction:bid, auction:pause,
  // auction:award, auction:unsold, auction:sealedBid 액션을 동일한 LockService 경로에 추가한다.
  throw new Error('지원하지 않는 쓰기 action입니다: ' + action)
}

// ==================== Hall of Fame ====================

function handleRegisterHallOfFame_(payload) {
  const entry = payload.entry || {}
  const id = normalizeString_(entry.id)
  const archiveId = normalizeString_(entry.archive_id)
  if (!id || !archiveId) {
    throw new Error('등록할 명예의 전당 식별자가 올바르지 않습니다.')
  }

  const existing = readSheetObjects_('hall_of_fame')
  const duplicated = existing.some(function (row) {
    return row.id === id || row.archive_id === archiveId
  })
  if (duplicated) {
    throw new Error('이미 명예의 전당에 등록된 경매입니다.')
  }

  const nowIso = new Date().toISOString()
  const record = {
    id: id,
    archive_id: archiveId,
    room_id: normalizeString_(entry.room_id),
    season_name: normalizeString_(entry.season_name) || '이름 없는 리그',
    season_label: normalizeString_(entry.season_label),
    winning_team_name: normalizeString_(entry.winning_team_name),
    winning_team_leader: normalizeString_(entry.winning_team_leader),
    winning_team_players_json: JSON.stringify(
      Array.isArray(entry.winning_team_players) ? entry.winning_team_players : [],
    ),
    won_at: normalizeString_(entry.won_at),
    registered_at: nowIso,
  }

  upsertSheetRow_('hall_of_fame', 'id', record)
  return { entry: record }
}

function handleDeleteHallOfFame_(payload) {
  const id = normalizeString_(payload.id)
  if (!id) throw new Error('삭제할 명예의 전당 ID가 필요합니다.')
  const deleted = deleteSheetRowsByField_('hall_of_fame', 'id', id) > 0
  return { deleted: deleted }
}

// ==================== Auction Archives ====================

function handleUpsertArchive_(payload) {
  const archive = payload.archive || {}
  const id = normalizeString_(archive.id)
  if (!id) throw new Error('저장할 아카이브 ID가 필요합니다.')

  const record = {
    id: id,
    room_id: normalizeString_(archive.room_id),
    room_name: normalizeString_(archive.room_name),
    schedule_id: normalizeString_(archive.schedule_id),
    schedule_name: normalizeString_(archive.schedule_name),
    linked_auction_id: normalizeString_(archive.linked_auction_id),
    linked_league_name: normalizeString_(archive.linked_league_name),
    room_created_at: normalizeString_(archive.room_created_at),
    closed_at: normalizeString_(archive.closed_at) || new Date().toISOString(),
    team_assignment_json: archive.team_assignment
      ? JSON.stringify(archive.team_assignment)
      : '',
    result_snapshot_json: JSON.stringify(
      Array.isArray(archive.result_snapshot) ? archive.result_snapshot : [],
    ),
  }

  upsertSheetRow_('auction_archives', 'id', record)
  return { archive: record }
}

function handleUpdateArchiveTeamAssignment_(payload) {
  const id = normalizeString_(payload.id)
  if (!id) throw new Error('아카이브 ID가 필요합니다.')

  const rows = readSheetObjects_('auction_archives')
  const existing = rows.find(function (row) {
    return row.id === id
  })
  if (!existing) {
    throw new Error('아카이브를 찾을 수 없습니다.')
  }

  existing.team_assignment_json = payload.team_assignment
    ? JSON.stringify(payload.team_assignment)
    : ''
  upsertSheetRow_('auction_archives', 'id', existing)
  return { updated: true }
}

// ==================== League Schedules ====================

function handleCreateSchedule_(payload) {
  const input = payload.schedule || {}
  const name = normalizeString_(input.name)
  if (!name) throw new Error('일정 이름을 입력해주세요.')

  const nowIso = new Date().toISOString()
  const id = Utilities.getUuid()
  const record = {
    id: id,
    name: name,
    linked_auction_id: normalizeString_(input.linked_auction_id),
    linked_league_name: normalizeString_(input.linked_league_name),
    roster_source_type: normalizeString_(input.roster_source_type),
    roster_source_id: normalizeString_(input.roster_source_id),
    starts_at: normalizeString_(input.starts_at) || nowIso,
    ends_at: normalizeString_(input.ends_at),
    notes: normalizeString_(input.notes),
    status: 'ACTIVE',
    completed_at: '',
    champion_team_name: '',
    deeplol_tournament_name: normalizeString_(input.deeplol_tournament_name),
    deeplol_member_puu_ids_json: JSON.stringify(
      Array.isArray(input.deeplol_member_puu_ids) ? input.deeplol_member_puu_ids : [],
    ),
    deeplol_platform_id: normalizeString_(input.deeplol_platform_id),
    deeplol_page_size: Number(input.deeplol_page_size || 20),
    deeplol_max_attempts: Number(input.deeplol_max_attempts || 3),
    deeplol_lock_lease_seconds: Number(input.deeplol_lock_lease_seconds || 120),
    created_at: nowIso,
    updated_at: nowIso,
  }

  upsertSheetRow_('league_schedules', 'id', record)
  return { schedule: record }
}

function handleUpdateScheduleTournamentName_(payload) {
  const scheduleId = normalizeString_(payload.scheduleId)
  const tournamentName = normalizeString_(payload.tournamentName)
  if (!scheduleId) throw new Error('일정 ID가 필요합니다.')
  if (!tournamentName) throw new Error('Deeplol 토너먼트명을 입력해주세요.')

  const schedules = readSheetObjects_('league_schedules')
  const existing = schedules.find(function (row) {
    return row.id === scheduleId
  })
  if (!existing) throw new Error('일정을 찾을 수 없습니다.')

  existing.deeplol_tournament_name = tournamentName
  existing.updated_at = new Date().toISOString()
  upsertSheetRow_('league_schedules', 'id', existing)
  return { schedule: existing }
}

function handleSaveMatchDay_(payload) {
  const scheduleId = normalizeString_(payload.scheduleId)
  const dateKey = normalizeString_(payload.dateKey)
  if (!scheduleId || !dateKey) {
    throw new Error('일정 ID와 날짜가 필요합니다.')
  }

  const schedules = readSheetObjects_('league_schedules')
  const schedule = schedules.find(function (row) {
    return row.id === scheduleId
  })
  if (!schedule) {
    throw new Error('일정을 찾을 수 없습니다.')
  }

  const dayId = scheduleId + '::' + dateKey
  const days = readSheetObjects_('match_days')
  const existing = days.find(function (row) {
    return row.id === dayId || (row.schedule_id === scheduleId && row.date_key === dateKey)
  })
  const currentRevision = existing ? Number(existing.revision || 0) : 0

  if (
    typeof payload.expectedRevision === 'number' &&
    payload.expectedRevision !== currentRevision
  ) {
    throw new Error('다른 관리자가 먼저 일정을 수정했습니다. 새로고침 후 다시 시도해주세요.')
  }

  const nextRevision = currentRevision + 1
  const memosJson = Array.isArray(payload.memos)
    ? JSON.stringify(payload.memos)
    : existing && typeof existing.memos_json === 'string'
      ? existing.memos_json
      : '[]'
  const record = {
    id: dayId,
    schedule_id: scheduleId,
    date_key: dateKey,
    matches_json: JSON.stringify(Array.isArray(payload.matches) ? payload.matches : []),
    revision: nextRevision,
    updated_at: new Date().toISOString(),
    memos_json: memosJson,
  }

  upsertSheetRow_('match_days', 'id', record)
  return { revision: nextRevision }
}

function handleSaveMatchDaysBatch_(payload) {
  const scheduleId = normalizeString_(payload.scheduleId)
  const items = Array.isArray(payload.days) ? payload.days : []
  if (!scheduleId) {
    throw new Error('일정 ID가 필요합니다.')
  }

  const schedules = readSheetObjects_('league_schedules')
  const schedule = schedules.find(function (row) {
    return row.id === scheduleId
  })
  if (!schedule) {
    throw new Error('일정을 찾을 수 없습니다.')
  }

  const existingDays = readSheetObjects_('match_days')
  const existingById = {}
  existingDays.forEach(function (row) {
    if (row.id) existingById[row.id] = row
  })

  const nowIso = new Date().toISOString()
  let savedCount = 0
  items.forEach(function (item) {
    const dateKey = normalizeString_(item && item.dateKey)
    if (!dateKey) return
    const dayId = scheduleId + '::' + dateKey
    const existing = existingById[dayId]
    const currentRevision = existing ? Number(existing.revision || 0) : 0
    const memosJson = Array.isArray(item.memos)
      ? JSON.stringify(item.memos)
      : existing && typeof existing.memos_json === 'string'
        ? existing.memos_json
        : '[]'
    const record = {
      id: dayId,
      schedule_id: scheduleId,
      date_key: dateKey,
      matches_json: JSON.stringify(Array.isArray(item.matches) ? item.matches : []),
      revision: currentRevision + 1,
      updated_at: nowIso,
      memos_json: memosJson,
    }
    upsertSheetRow_('match_days', 'id', record)
    existingById[dayId] = record
    savedCount += 1
  })

  return { savedCount: savedCount }
}

function handleListCalendarSheets_() {
  const spreadsheet = getSpreadsheet_()
  const systemSheets = Object.keys(SHEET_SCHEMAS)
  const sheets = spreadsheet
    .getSheets()
    .map(function (sheet) {
      return sheet.getName()
    })
    .filter(function (name) {
      return systemSheets.indexOf(name) < 0
    })

  return { sheets: sheets }
}

function handleReadCalendarGrid_(payload) {
  const sheetName = normalizeString_(payload.sheetName)
  if (!sheetName) {
    throw new Error('불러올 달력 시트 탭 이름을 입력해주세요.')
  }

  const spreadsheet = getSpreadsheet_()
  const sheet = spreadsheet.getSheetByName(sheetName)
  if (!sheet) {
    throw new Error('시트 탭을 찾을 수 없습니다: ' + sheetName)
  }

  const dataRange = sheet.getDataRange()
  // getDisplayValues()는 스프레드시트 타임존(KST) 기준 화면 표시 문자열을 그대로 반환해 날짜 하루 밀림을 방지한다.
  const rows = dataRange.getDisplayValues()
  const mergedRanges = dataRange.getMergedRanges().map(function (range) {
    const startRow = range.getRow() - 1
    const endRow = range.getLastRow() - 1
    const startCol = range.getColumn() - 1
    const endCol = range.getLastColumn() - 1
    const text =
      rows[startRow] && rows[startRow][startCol] !== undefined
        ? String(rows[startRow][startCol])
        : String(range.getDisplayValue() || '')
    return {
      startRow: startRow,
      endRow: endRow,
      startCol: startCol,
      endCol: endCol,
      text: text,
    }
  })

  return {
    sheetName: sheetName,
    rows: rows,
    mergedRanges: mergedRanges,
  }
}

function handleSaveDeeplolParticipants_(payload) {
  const scheduleId = normalizeString_(payload.scheduleId)
  const participants = Array.isArray(payload.participants) ? payload.participants : []
  if (!scheduleId) throw new Error('일정 ID가 필요합니다.')

  const nowIso = new Date().toISOString()
  participants.forEach(function (member) {
    const puuId = normalizeString_(member.puu_id)
    if (!puuId) return
    const record = {
      id: scheduleId + '::' + encodeURIComponent(puuId),
      schedule_id: scheduleId,
      puu_id: puuId,
      riot_name: normalizeString_(member.riot_name),
      riot_tag: normalizeString_(member.riot_tag),
      team_id: normalizeString_(member.team_id),
      team_name: normalizeString_(member.team_name),
      position: normalizeString_(member.position),
      status: member.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
      updated_at: nowIso,
    }
    upsertSheetRow_('deeplol_participants', 'id', record)
  })

  if (Array.isArray(payload.mergedPuuIds)) {
    const schedules = readSheetObjects_('league_schedules')
    const schedule = schedules.find(function (row) {
      return row.id === scheduleId
    })
    if (schedule) {
      schedule.deeplol_member_puu_ids_json = JSON.stringify(payload.mergedPuuIds)
      schedule.updated_at = nowIso
      upsertSheetRow_('league_schedules', 'id', schedule)
    }
  }

  return { savedCount: participants.length }
}

function handleCompleteSchedule_(payload) {
  const scheduleId = normalizeString_(payload.scheduleId)
  const championTeamName = normalizeString_(payload.championTeamName)
  const hofInput = payload.hallOfFameEntry || {}
  if (!scheduleId || !championTeamName) {
    throw new Error('종료할 일정과 우승팀 정보가 필요합니다.')
  }

  const schedules = readSheetObjects_('league_schedules')
  const schedule = schedules.find(function (row) {
    return row.id === scheduleId
  })
  if (!schedule) throw new Error('일정을 찾을 수 없습니다.')
  if (schedule.status === 'COMPLETED') {
    throw new Error('이미 종료된 일정입니다.')
  }

  const nowIso = new Date().toISOString()
  const hofId = normalizeString_(hofInput.id) || 'schedule:' + scheduleId
  const hofRecord = {
    id: hofId,
    archive_id: normalizeString_(hofInput.archive_id) || hofId,
    room_id: normalizeString_(hofInput.room_id) || 'schedule:' + scheduleId,
    season_name: normalizeString_(hofInput.season_name) || schedule.name,
    season_label: normalizeString_(hofInput.season_label),
    winning_team_name: normalizeString_(hofInput.winning_team_name) || championTeamName,
    winning_team_leader: normalizeString_(hofInput.winning_team_leader),
    winning_team_players_json: JSON.stringify(
      Array.isArray(hofInput.winning_team_players) ? hofInput.winning_team_players : [],
    ),
    won_at: normalizeString_(hofInput.won_at) || nowIso,
    registered_at: nowIso,
  }

  upsertSheetRow_('hall_of_fame', 'id', hofRecord)

  schedule.status = 'COMPLETED'
  schedule.champion_team_name = championTeamName
  schedule.completed_at = nowIso
  schedule.updated_at = nowIso
  upsertSheetRow_('league_schedules', 'id', schedule)

  return { completed: true }
}

function handleDeleteSchedule_(payload) {
  const scheduleId = normalizeString_(payload.scheduleId)
  if (!scheduleId) throw new Error('삭제할 일정 ID가 필요합니다.')

  deleteSheetRowsByField_('league_schedules', 'id', scheduleId)
  deleteSheetRowsByField_('match_days', 'schedule_id', scheduleId)
  deleteSheetRowsByField_('deeplol_participants', 'schedule_id', scheduleId)
  deleteSheetRowsByField_('hall_of_fame', 'id', 'schedule:' + scheduleId)

  return { deleted: true }
}

// ==================== Sheet Utilities ====================

function getSpreadsheet_() {
  const spreadsheetId = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID')
  if (spreadsheetId) {
    return SpreadsheetApp.openById(spreadsheetId)
  }
  const active = SpreadsheetApp.getActiveSpreadsheet()
  if (!active) {
    throw new Error('연결된 스프레드시트를 찾을 수 없습니다. Script Properties에 SPREADSHEET_ID를 설정하세요.')
  }
  return active
}

function ensureSheet_(spreadsheet, sheetName) {
  const headers = SHEET_SCHEMAS[sheetName]
  if (!headers) throw new Error('정의되지 않은 시트입니다: ' + sheetName)

  let sheet = spreadsheet.getSheetByName(sheetName)
  if (!sheet) {
    sheet = spreadsheet.insertSheet(sheetName)
    sheet.getRange(1, 1, 1, headers.length).setValues([headers])
    sheet.setFrozenRows(1)
    // 날짜 문자열이나 ID가 자동으로 Date/숫자 타입으로 변환되지 않도록 전체 열을 일반 텍스트 서식으로 지정
    sheet.getRange(1, 1, sheet.getMaxRows(), headers.length).setNumberFormat('@')
    return sheet
  }

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers])
    sheet.setFrozenRows(1)
    return sheet
  }

  const currentHeaders = sheet.getRange(1, 1, 1, headers.length).getValues()[0]
  let needsHeaderUpdate = false
  for (let i = 0; i < headers.length; i += 1) {
    if (String(currentHeaders[i] || '') !== headers[i]) {
      needsHeaderUpdate = true
      break
    }
  }
  if (needsHeaderUpdate) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers])
  }
  return sheet
}

function readSheetObjects_(sheetName) {
  const spreadsheet = getSpreadsheet_()
  const sheet = ensureSheet_(spreadsheet, sheetName)
  const headers = SHEET_SCHEMAS[sheetName]
  const lastRow = sheet.getLastRow()
  if (lastRow <= 1) return []

  const values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues()
  return values
    .map(function (row) {
      const obj = {}
      let hasNonEmpty = false
      for (let i = 0; i < headers.length; i += 1) {
        const cell = row[i]
        const normalized = normalizeCellValue_(cell)
        if (normalized !== '') hasNonEmpty = true
        obj[headers[i]] = normalized
      }
      return hasNonEmpty ? obj : null
    })
    .filter(function (item) {
      return item !== null
    })
}

function upsertSheetRow_(sheetName, keyField, record) {
  const spreadsheet = getSpreadsheet_()
  const sheet = ensureSheet_(spreadsheet, sheetName)
  const headers = SHEET_SCHEMAS[sheetName]
  const keyIndex = headers.indexOf(keyField)
  if (keyIndex < 0) throw new Error('키 컬럼을 찾을 수 없습니다: ' + keyField)

  const rowValues = headers.map(function (header) {
    const val = record[header]
    if (val === null || val === undefined) return ''
    return val
  })

  const lastRow = sheet.getLastRow()
  if (lastRow > 1) {
    const keyColumnValues = sheet.getRange(2, keyIndex + 1, lastRow - 1, 1).getValues()
    for (let i = 0; i < keyColumnValues.length; i += 1) {
      if (String(keyColumnValues[i][0]) === String(record[keyField])) {
        const targetRange = sheet.getRange(i + 2, 1, 1, headers.length)
        targetRange.setNumberFormat('@')
        targetRange.setValues([rowValues])
        return
      }
    }
  }

  const nextRow = Math.max(lastRow + 1, 2)
  const insertRange = sheet.getRange(nextRow, 1, 1, headers.length)
  insertRange.setNumberFormat('@')
  insertRange.setValues([rowValues])
}

function deleteSheetRowsByField_(sheetName, fieldName, targetValue) {
  const spreadsheet = getSpreadsheet_()
  const sheet = ensureSheet_(spreadsheet, sheetName)
  const headers = SHEET_SCHEMAS[sheetName]
  const fieldIndex = headers.indexOf(fieldName)
  if (fieldIndex < 0) return 0

  const lastRow = sheet.getLastRow()
  if (lastRow <= 1) return 0

  const colValues = sheet.getRange(2, fieldIndex + 1, lastRow - 1, 1).getValues()
  let deletedCount = 0
  for (let i = colValues.length - 1; i >= 0; i -= 1) {
    if (String(colValues[i][0]) === String(targetValue)) {
      sheet.deleteRow(i + 2)
      deletedCount += 1
    }
  }
  return deletedCount
}

// ==================== Cache & Auth Utilities ====================

function verifyApiToken_(suppliedToken) {
  const expected = PropertiesService.getScriptProperties().getProperty('API_TOKEN')
  if (!expected) return
  if (String(suppliedToken || '') !== String(expected)) {
    throw new Error('Apps Script 인증 토큰이 올바르지 않습니다.')
  }
}

function getCacheVersion_() {
  const cache = CacheService.getScriptCache()
  return cache.get('minionsbid:cache_ver') || '0'
}

function bumpCacheVersion_() {
  const cache = CacheService.getScriptCache()
  const next = String(Date.now())
  cache.put('minionsbid:cache_ver', next, 21600)
}

function buildCacheKey_(action, payload) {
  const ver = getCacheVersion_()
  const suffix = payload && payload.scheduleId
    ? ':' + String(payload.scheduleId)
    : payload && payload.id
      ? ':' + String(payload.id)
      : ''
  return ('v' + ver + ':' + action + suffix).slice(0, 240)
}

function getCachedJson_(key) {
  const raw = CacheService.getScriptCache().get(key)
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch (_err) {
    return null
  }
}

function putCachedJson_(key, value) {
  try {
    const serialized = JSON.stringify(value)
    // CacheService 단건 100KB 제한 방어
    if (serialized.length < 95000) {
      CacheService.getScriptCache().put(key, serialized, CACHE_TTL_SECONDS)
      return true
    }
    return false
  } catch (_err) {
    // 캐시 기록 실패는 본 요청을 실패시키지 않는다.
    return false
  }
}

function parseRequestBody_(e) {
  if (!e || !e.postData || !e.postData.contents) {
    return {}
  }
  return JSON.parse(e.postData.contents)
}

function normalizeString_(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number') return String(value)
  return ''
}

function normalizeCellValue_(cell) {
  if (cell === null || cell === undefined) return ''
  if (cell instanceof Date) return cell.toISOString()
  return cell
}

function jsonResponse_(payload) {
  return ContentService.createTextOutput(JSON.stringify(payload)).setMimeType(
    ContentService.MimeType.JSON,
  )
}
