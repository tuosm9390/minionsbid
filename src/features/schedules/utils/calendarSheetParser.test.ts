// 구글 스프레드시트 달력 표 파서(매치업, 팀 번호 치환, 병합 메모, 플레이오프 메모) 단위 테스트

import { describe, expect, it } from 'vitest'
import { parseCalendarGrid } from './calendarSheetParser'

describe('calendarSheetParser', () => {
  it('MBO 리그 일정 형태의 다월 연속 달력에서 1 vs 5 매치업과 공휴일·병합·플레이오프 메모를 정확히 파싱한다', () => {
    const rows = [
      ['MBO 리그 일정', '', '', '', '', '', '', ''],
      ['미니언즈 야구 협회 · 2026 가을야구', '', '', '', '', '', '', ''],
      ['', '일', '월', '화', '수', '목', '금', '토'],
      ['공지\n신청', '9/27', '28', '29', '30', '10/1', '2', '3 개천절'],
      ['', '', '리그 공지', '', '참가신청 · 9.30 ~ 10.2', '', '', ''],
      ['팀\n드래프트', '4', '5 대체 공휴일', '6', '7', '8', '9 한글날', '10'],
      ['', '팀장 확정', '팀 드래프트 · 팀장 일정에 맞춰 조율', '', '', '', '', '스크림 ▶'],
      ['자율\n스크림', '11', '12', '13', '14', '15', '16', '17'],
      ['', '자율 스크림 · 팀별 합 맞추기', '', '', '', '', '', ''],
      ['정규\n1주차', '18', '19', '20', '21', '22', '23', '24'],
      ['', '스크림 끝', '1 vs 5', '2 vs 6', '3 vs 7', '4 vs 8', '', ''],
      ['정규\n2주차', '25', '26', '27', '28', '29', '30', '31'],
      ['', '', '1 vs 6', '2 vs 5', '3 vs 8', '4 vs 7', '', '정모'],
      ['정규\n3주차', '11/1', '2', '3', '4', '5', '6', '7'],
      ['', '', '3 vs 5', '4 vs 6', '1 vs 7', '2 vs 8', '', ''],
      ['정규\n4주차', '8', '9', '10', '11', '12', '13', '14'],
      ['', '', '3 vs 6', '4 vs 5', '1 vs 8', '2 vs 7', '', ''],
      ['가을\n야구', '15', '16', '17', '18', '19', '20', '21'],
      ['', '', '준PO\n패자진영\n1위 vs 2위', '', '', 'PO\n승리진영 2위\nvs 준PO 승자', '', ''],
      ['가을\n야구', '22', '23', '24', '25', '26', '27', '28'],
      ['', '', '', '결승전\n승리진영 1위\nvs PO 승자', '', '', '', ''],
      ['팀별 경기 요일', '', '', '', '', '', '', ''],
      ['1 3 월·수', '', '', '', '', '', '', ''],
    ]

    const mergedRanges = [
      { startRow: 4, endRow: 4, startCol: 4, endCol: 6, text: '참가신청 · 9.30 ~ 10.2' },
      { startRow: 6, endRow: 6, startCol: 2, endCol: 6, text: '팀 드래프트 · 팀장 일정에 맞춰 조율' },
      { startRow: 8, endRow: 8, startCol: 1, endCol: 7, text: '자율 스크림 · 팀별 합 맞추기' },
    ]

    const teamNumberToName = new Map<number, string>([
      [1, '블루1팀'],
      [2, '블루2팀'],
      [3, '블루3팀'],
      [4, '블루4팀'],
      [5, '레드5팀'],
      [6, '레드6팀'],
      [7, '레드7팀'],
      [8, '레드8팀'],
    ])

    const result = parseCalendarGrid({
      rows,
      mergedRanges,
      defaultStartTime: '21:30',
      teamNumberToName,
      rosterTeamNames: Array.from(teamNumberToName.values()),
    })

    expect(result.detectedYear).toBe(2026)
    expect(result.warnings).toEqual([])

    const byDate = new Map(result.days.map((day) => [day.dateKey, day]))

    // 정규 16경기 검증
    const totalMatches = result.days.reduce((sum, day) => sum + day.matches.length, 0)
    expect(totalMatches).toBe(16)
    expect(byDate.get('2026-10-19')?.matches).toEqual([
      {
        startsAt: '21:30',
        homeTeamName: '블루1팀',
        awayTeamName: '레드5팀',
        stageLabel: '정규 1주차',
        rawText: '1 vs 5',
      },
    ])
    expect(byDate.get('2026-11-12')?.matches).toEqual([
      {
        startsAt: '21:30',
        homeTeamName: '블루2팀',
        awayTeamName: '레드7팀',
        stageLabel: '정규 4주차',
        rawText: '2 vs 7',
      },
    ])

    // 병합 메모 및 공휴일 메모 검증
    expect(byDate.get('2026-09-28')?.memos).toEqual(['리그 공지'])
    expect(byDate.get('2026-10-01')?.memos).toEqual(['참가신청 · 9.30 ~ 10.2'])
    expect(byDate.get('2026-10-05')?.memos).toEqual([
      '대체 공휴일',
      '팀 드래프트 · 팀장 일정에 맞춰 조율',
    ])
    expect(byDate.get('2026-10-31')?.memos).toEqual(['정모'])

    // '1위 vs 2위'는 매치업이 아닌 메모로 유지되어야 한다
    expect(byDate.get('2026-11-16')?.matches).toEqual([])
    expect(byDate.get('2026-11-16')?.memos).toEqual(['준PO · 패자진영 · 1위 vs 2위'])
    expect(byDate.get('2026-11-19')?.memos).toEqual(['PO · 승리진영 2위 · vs 준PO 승자'])
    expect(byDate.get('2026-11-24')?.memos).toEqual(['결승전 · 승리진영 1위 · vs PO 승자'])
  })

  it('시간이 포함된 매치업, 팀 이름 직접 표기, 미배정 번호 경고를 처리한다', () => {
    const rows = [
      ['일', '월', '화', '수', '목', '금', '토'],
      ['10/4', '5', '6', '7', '8', '9', '10'],
      ['', '20:00 1 vs 2', '알파팀 vs 베타팀', '1 vs 9', '', '', ''],
    ]

    const result = parseCalendarGrid({
      rows,
      year: 2026,
      defaultStartTime: '21:30',
      teamNumberToName: new Map([
        [1, '알파팀'],
        [2, '베타팀'],
      ]),
      rosterTeamNames: ['알파팀', '베타팀'],
    })

    const byDate = new Map(result.days.map((day) => [day.dateKey, day]))
    expect(byDate.get('2026-10-05')?.matches[0]).toMatchObject({
      startsAt: '20:00',
      homeTeamName: '알파팀',
      awayTeamName: '베타팀',
    })
    expect(byDate.get('2026-10-06')?.matches[0]).toMatchObject({
      startsAt: '21:30',
      homeTeamName: '알파팀',
      awayTeamName: '베타팀',
    })
    // 배정되지 않은 9팀은 경고 후 메모로 보존
    expect(byDate.get('2026-10-07')?.matches).toEqual([])
    expect(byDate.get('2026-10-07')?.memos).toEqual(['1 vs 9'])
    expect(result.warnings).toHaveLength(1)
  })
})
