import { describe, expect, it } from 'vitest'

import {
  browserTimeZone,
  dateToLocalDateTimeInput,
  formatZonedDateTime,
  localDateTimeToDate,
  modernTimeZone,
  timeZoneOptions,
} from './time.js'

describe('localDateTimeToDate', () => {
  it('converts a UTC wall time', () => {
    expect(localDateTimeToDate('2026-12-24T09:00', 'UTC').toISOString()).toBe(
      '2026-12-24T09:00:00.000Z',
    )
  })

  it('converts Asia/Kolkata wall time with its half-hour offset', () => {
    expect(localDateTimeToDate('2026-12-24T09:00', 'Asia/Kolkata').toISOString()).toBe(
      '2026-12-24T03:30:00.000Z',
    )
  })

  it('converts America/New_York in winter and summer', () => {
    expect(localDateTimeToDate('2026-01-15T09:00', 'America/New_York').toISOString()).toBe(
      '2026-01-15T14:00:00.000Z',
    )
    expect(localDateTimeToDate('2026-07-15T09:00', 'America/New_York').toISOString()).toBe(
      '2026-07-15T13:00:00.000Z',
    )
  })

  it('rejects a time skipped when the clocks spring forward', () => {
    expect(() => localDateTimeToDate('2026-03-08T02:30', 'America/New_York')).toThrow(
      /does not exist/,
    )
  })

  it('uses the first occurrence of a time repeated when the clocks fall back', () => {
    expect(localDateTimeToDate('2026-11-01T01:30', 'America/New_York').toISOString()).toBe(
      '2026-11-01T05:30:00.000Z',
    )
  })

  it('rejects an unknown time zone and a malformed time', () => {
    expect(() => localDateTimeToDate('2026-12-24T09:00', 'Mars/Olympus')).toThrow(/Unknown/)
    expect(() => localDateTimeToDate('2026-02-30T09:00', 'UTC')).toThrow(/valid date/)
    expect(() => localDateTimeToDate('not-a-date', 'UTC')).toThrow(/valid date/)
  })

  it('round trips to a datetime-local input in the chosen zone', () => {
    expect(dateToLocalDateTimeInput('2026-12-24T03:30:00.000Z', 'Asia/Kolkata')).toBe(
      '2026-12-24T09:00',
    )
    expect(dateToLocalDateTimeInput('2026-07-15T13:00:00.000Z', 'America/New_York')).toBe(
      '2026-07-15T09:00',
    )
  })
})

describe('formatZonedDateTime', () => {
  it('includes the date, time and zone', () => {
    const text = formatZonedDateTime('2026-12-24T03:30:00.000Z', 'Asia/Kolkata')
    expect(text).toContain('2026')
    expect(text).toMatch(/09:00/)
    expect(text).toMatch(/GMT\+5:30|IST/)
  })
})

describe('timeZoneOptions', () => {
  it('includes UTC and the preferred zone', () => {
    const zones = timeZoneOptions('Asia/Kolkata')
    expect(zones).toContain('UTC')
    expect(zones).toContain('Asia/Kolkata')
    expect(zones).toContain('America/New_York')
  })

  it('shows current names without duplicates or old aliases', () => {
    const renamed = {
      'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
      'America/Godthab': 'America/Nuuk',
      'Asia/Calcutta': 'Asia/Kolkata',
      'Asia/Katmandu': 'Asia/Kathmandu',
      'Asia/Rangoon': 'Asia/Yangon',
      'Asia/Saigon': 'Asia/Ho_Chi_Minh',
      'Atlantic/Faeroe': 'Atlantic/Faroe',
      'Europe/Kiev': 'Europe/Kyiv',
    }
    const zones = timeZoneOptions('Asia/Calcutta')
    expect(new Set(zones).size).toBe(zones.length)
    for (const [oldName, newName] of Object.entries(renamed)) {
      const accepted = (() => {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: newName }).format(new Date(0))
          return true
        } catch {
          return false
        }
      })()
      const expected = accepted ? newName : oldName
      expect(modernTimeZone(oldName)).toBe(expected)
      expect(zones).toContain(expected)
      if (accepted) {
        expect(zones).not.toContain(oldName)
      }
    }
    expect(browserTimeZone()).not.toBe('Asia/Calcutta')
  })
})
