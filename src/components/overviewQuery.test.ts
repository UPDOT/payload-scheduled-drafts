import { describe, expect, it } from 'vitest'

import { OVERVIEW_FILTER_STATUSES, parseOverviewQuery } from './overviewQuery.js'
import { editDocumentAdminPath, overviewAdminPath } from './paths.js'

describe('parseOverviewQuery', () => {
  it('defaults to the active filter on page 1', () => {
    expect(parseOverviewQuery(new URLSearchParams(''))).toEqual({ filter: 'active', page: 1 })
  })

  it('reads every filter and a positive page', () => {
    for (const filter of [
      'active',
      'scheduled',
      'paused',
      'failed',
      'published',
      'cancelled',
    ] as const) {
      expect(parseOverviewQuery(new URLSearchParams({ status: filter }))).toEqual({
        filter,
        page: 1,
      })
    }
    expect(parseOverviewQuery(new URLSearchParams({ page: '2', status: 'scheduled' }))).toEqual({
      filter: 'scheduled',
      page: 2,
    })
  })

  it('accepts the Next search params object', () => {
    expect(parseOverviewQuery({ page: '3', status: 'failed' })).toEqual({
      filter: 'failed',
      page: 3,
    })
    expect(parseOverviewQuery({ page: ['4'], status: ['paused', 'failed'] })).toEqual({
      filter: 'paused',
      page: 4,
    })
  })

  it('falls back to the defaults for junk values', () => {
    for (const status of ['', 'bogus', 'Scheduled', 'scheduled,paused,failed']) {
      expect(parseOverviewQuery(new URLSearchParams({ status })).filter).toBe('active')
    }
    for (const page of ['', '0', '-2', '1.5', 'two', ' 2', '99999999999999999999999']) {
      expect(parseOverviewQuery(new URLSearchParams({ page })).page).toBe(1)
    }
  })

  it('maps the active filter to the three active statuses', () => {
    expect(OVERVIEW_FILTER_STATUSES.active).toBe('scheduled,paused,failed')
    expect(OVERVIEW_FILTER_STATUSES.cancelled).toBe('cancelled')
  })
})

describe('admin paths', () => {
  it('follows a custom admin route and slug', () => {
    expect(overviewAdminPath('/cms', 'plans')).toBe('/cms/plans')
    expect(overviewAdminPath('/admin', 'scheduled-drafts')).toBe('/admin/scheduled-drafts')
  })

  it('builds the document edit link through formatAdminURL', () => {
    expect(editDocumentAdminPath({ id: 12, adminRoute: '/cms', collection: 'posts' })).toBe(
      '/cms/collections/posts/12',
    )
  })
})
