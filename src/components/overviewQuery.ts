export const OVERVIEW_PAGE_SIZE = 20

export type OverviewFilter =
  'active' | 'cancelled' | 'failed' | 'paused' | 'published' | 'scheduled'

export const OVERVIEW_FILTERS: readonly OverviewFilter[] = [
  'active',
  'scheduled',
  'paused',
  'failed',
  'published',
  'cancelled',
]

export const OVERVIEW_FILTER_STATUSES: Record<OverviewFilter, string> = {
  active: 'scheduled,paused,failed',
  cancelled: 'cancelled',
  failed: 'failed',
  paused: 'paused',
  published: 'published',
  scheduled: 'scheduled',
}

export const OVERVIEW_FILTER_LABELS: Record<OverviewFilter, string> = {
  active: 'Active',
  cancelled: 'Cancelled',
  failed: 'Failed',
  paused: 'Paused',
  published: 'Published',
  scheduled: 'Scheduled',
}

export interface OverviewQuery {
  filter: OverviewFilter
  page: number
}

type QuerySource = Pick<URLSearchParams, 'get'> | Record<string, string | string[] | undefined>

const readValue = (query: QuerySource, key: string): string | undefined => {
  if (typeof (query as Pick<URLSearchParams, 'get'>).get === 'function') {
    return (query as Pick<URLSearchParams, 'get'>).get(key) ?? undefined
  }
  const value = (query as Record<string, string | string[] | undefined>)[key]
  if (Array.isArray(value)) {
    return value[0]
  }
  return value
}

const isOverviewFilter = (value: string): value is OverviewFilter =>
  (OVERVIEW_FILTERS as readonly string[]).includes(value)

export function parseOverviewQuery(query: QuerySource): OverviewQuery {
  const rawFilter = readValue(query, 'status')
  const filter = rawFilter !== undefined && isOverviewFilter(rawFilter) ? rawFilter : 'active'
  const rawPage = readValue(query, 'page')
  let page = 1
  if (rawPage !== undefined && /^[1-9]\d*$/.test(rawPage)) {
    const parsed = Number(rawPage)
    if (Number.isSafeInteger(parsed)) {
      page = parsed
    }
  }
  return { filter, page }
}
