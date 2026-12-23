const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/

interface WallParts {
  day: number
  hour: number
  minute: number
  month: number
  second: number
  year: number
}

const pad = (value: number, length = 2): string => String(value).padStart(length, '0')

const TIME_ZONE_RENAMES: Record<string, string> = {
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Godthab': 'America/Nuuk',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
}

const acceptsTimeZone = (timeZone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0))
    return true
  } catch {
    return false
  }
}

/** Returns the current IANA name when the ICU data still exposes an old alias. */
export function modernTimeZone(timeZone: string): string {
  const renamed = TIME_ZONE_RENAMES[timeZone]
  if (!renamed) {
    return timeZone
  }
  return acceptsTimeZone(renamed) ? renamed : timeZone
}

const makeFormatter = (timeZone: string): Intl.DateTimeFormat => {
  const zone = modernTimeZone(timeZone)
  try {
    return new Intl.DateTimeFormat('en-US', {
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
      minute: '2-digit',
      month: '2-digit',
      second: '2-digit',
      timeZone: zone,
      year: 'numeric',
    })
  } catch {
    throw new Error(`Unknown time zone "${timeZone}".`)
  }
}

const wallParts = (instantMs: number, formatter: Intl.DateTimeFormat): WallParts => {
  const values: Record<string, number> = {}
  for (const part of formatter.formatToParts(new Date(instantMs))) {
    if (part.type !== 'literal') {
      values[part.type] = Number(part.value)
    }
  }
  return {
    day: values.day ?? 0,
    hour: values.hour === 24 ? 0 : (values.hour ?? 0),
    minute: values.minute ?? 0,
    month: values.month ?? 0,
    second: values.second ?? 0,
    year: values.year ?? 0,
  }
}

const wallAsUtc = (parts: WallParts): number =>
  Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)

const parseLocalDateTime = (value: string): WallParts => {
  const match = LOCAL_DATE_TIME.exec(value.trim())
  if (!match) {
    throw new Error('Enter a valid date and time.')
  }
  const parts: WallParts = {
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    month: Number(match[2]),
    second: match[6] === undefined ? 0 : Number(match[6]),
    year: Number(match[1]),
  }
  const millis = Date.UTC(2000, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  const check = new Date(millis)
  check.setUTCFullYear(parts.year)
  if (
    parts.month < 1 ||
    parts.month > 12 ||
    parts.day < 1 ||
    parts.day > 31 ||
    parts.hour > 23 ||
    parts.minute > 59 ||
    parts.second > 59 ||
    check.getUTCFullYear() !== parts.year ||
    check.getUTCMonth() !== parts.month - 1 ||
    check.getUTCDate() !== parts.day ||
    check.getUTCHours() !== parts.hour ||
    check.getUTCMinutes() !== parts.minute ||
    check.getUTCSeconds() !== parts.second
  ) {
    throw new Error('Enter a valid date and time.')
  }
  return parts
}

const sameWallParts = (left: WallParts, right: WallParts): boolean =>
  left.year === right.year &&
  left.month === right.month &&
  left.day === right.day &&
  left.hour === right.hour &&
  left.minute === right.minute &&
  left.second === right.second

/**
 * Converts a wall-clock date and time in an IANA time zone to the UTC instant.
 * A time that occurs twice (clocks falling back) resolves to the first occurrence.
 * A time that does not exist (clocks springing forward) throws an Error.
 */
export function localDateTimeToDate(value: string, timeZone: string): Date {
  const target = parseLocalDateTime(value)
  const formatter = makeFormatter(timeZone)
  const targetAsUtc = wallAsUtc(target)
  const offsets = new Set<number>()
  const hours = [-72, -48, -36, -24, -12, -6, -3, -1, 0, 1, 3, 6, 12, 24, 36, 48, 72]
  for (const delta of hours) {
    const probe = targetAsUtc + delta * 60 * 60 * 1000
    offsets.add(wallAsUtc(wallParts(probe, formatter)) - probe)
  }

  const candidates: number[] = []
  for (const offset of offsets) {
    const candidate = targetAsUtc - offset
    if (sameWallParts(wallParts(candidate, formatter), target) && !candidates.includes(candidate)) {
      candidates.push(candidate)
    }
  }

  if (candidates.length === 0) {
    throw new Error(
      `This time does not exist in ${timeZone} because the clocks move forward. Choose another time.`,
    )
  }
  candidates.sort((left, right) => left - right)
  return new Date(candidates[0])
}

/** Formats a UTC instant as the value of a datetime-local input in a time zone. */
export function dateToLocalDateTimeInput(value: Date | string, timeZone: string): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  const formatter = makeFormatter(timeZone)
  const parts = wallParts(date.getTime(), formatter)
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(
    parts.minute,
  )}`
}

/** Formats a UTC instant for display in a time zone, including a short zone name. */
export function formatZonedDateTime(value: Date | string, timeZone?: null | string): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  const options: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    hour: '2-digit',
    hourCycle: 'h23',
    minute: '2-digit',
    month: 'short',
    timeZoneName: 'short',
    year: 'numeric',
  }
  if (timeZone) {
    const zone = modernTimeZone(timeZone)
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(date)
      options.timeZone = zone
    } catch {
      // Fall back to the browser's time zone when a stored zone is not valid.
    }
  }
  return new Intl.DateTimeFormat(undefined, options).format(date)
}

export function browserTimeZone(): string {
  try {
    return modernTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  } catch {
    return 'UTC'
  }
}

export function timeZoneOptions(preferred?: null | string): string[] {
  const supported =
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []
  const zones = new Set<string>(['UTC'])
  for (const zone of supported) {
    zones.add(modernTimeZone(zone))
  }
  const extra = preferred ? modernTimeZone(preferred) : browserTimeZone()
  if (extra) {
    zones.add(extra)
  }
  return [...zones].sort((left, right) => left.localeCompare(right))
}
