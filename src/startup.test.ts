import type { Payload } from 'payload'

import { describe, expect, it, vi } from 'vitest'

import type { NormalizedOptions } from './types.js'

import { runStartupChecks, wrapOnInit } from './startup.js'

const optionsFor = (collections: string[]): NormalizedOptions => ({
  slug: 'scheduled-drafts',
  access: {},
  collections,
  enabled: true,
  overview: true,
  queue: 'default',
  validateOnSchedule: true,
})

const collectionFromWhere = (where: unknown): string | undefined => {
  const and = (where as { and?: Array<Record<string, unknown>> } | undefined)?.and ?? []
  for (const clause of and) {
    const relation = clause['input.doc.relationTo'] as { equals?: unknown } | undefined
    if (typeof relation?.equals === 'string') {
      return relation.equals
    }
  }
  return undefined
}

const makePayload = (args: {
  beginTransaction?: () => Promise<null | number | string>
  counts?: Record<string, number>
  findError?: Error
  rollbackTransaction?: (id: null | number | string) => Promise<void>
  transactionError?: Error
}) => {
  const events: string[] = []
  const logger = {
    info: vi.fn((entry: { msg?: string } | string) => {
      events.push(`info:${typeof entry === 'string' ? entry : (entry.msg ?? '')}`)
    }),
    warn: vi.fn((entry: { msg?: string } | string) => {
      events.push(`warn:${typeof entry === 'string' ? entry : (entry.msg ?? '')}`)
    }),
  }
  const find = vi.fn((query: { where?: unknown }) => {
    events.push(`find:${collectionFromWhere(query.where) ?? 'unknown'}`)
    if (args.findError) {
      return Promise.reject(args.findError)
    }
    const collection = collectionFromWhere(query.where) ?? ''
    return Promise.resolve({ docs: [], totalDocs: args.counts?.[collection] ?? 0 })
  })
  const beginTransaction = vi.fn(() => {
    events.push('begin')
    if (args.transactionError) {
      return Promise.reject(args.transactionError)
    }
    return args.beginTransaction ? args.beginTransaction() : Promise.resolve('transaction-1')
  })
  const rollbackTransaction = vi.fn(async (id: null | number | string) => {
    events.push(`rollback:${String(id)}`)
    await args.rollbackTransaction?.(id)
  })
  const payload = {
    db: { beginTransaction, rollbackTransaction },
    find,
    logger,
  } as unknown as Payload
  return { beginTransaction, events, find, logger, payload, rollbackTransaction }
}

describe('runStartupChecks', () => {
  it('warns once per collection with waiting built-in schedulePublish jobs', async () => {
    const { logger, payload } = makePayload({
      counts: { pages: 1, posts: 3 },
    })

    await runStartupChecks(payload, optionsFor(['posts', 'pages', 'files']))

    const warnings = logger.warn.mock.calls.map(([entry]) => {
      return typeof entry === 'string' ? entry : entry.msg
    })
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain('3')
    expect(warnings[0]).toContain('posts')
    expect(warnings[0]).toContain('will still run')
    expect(warnings[1]).toContain('1')
    expect(warnings[1]).toContain('pages')
    expect(warnings[1]).toContain('will still run')
  })

  it('logs no warning when no built-in jobs are waiting', async () => {
    const { logger, payload } = makePayload({ counts: { posts: 0 } })

    await runStartupChecks(payload, optionsFor(['posts']))

    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('logs one info line when the database has no transactions', async () => {
    const { logger, payload } = makePayload({
      beginTransaction: () => Promise.resolve(null),
    })

    await runStartupChecks(payload, optionsFor(['posts']))

    expect(logger.info).toHaveBeenCalledTimes(1)
    const entry = logger.info.mock.calls[0]?.[0]
    const message = typeof entry === 'string' ? entry : entry.msg
    expect(message).toContain('no transactions')
    expect(message).toContain('cannot be fully undone')
    expect(message).not.toMatch(/sqlite/i)
  })

  it('logs no info line when the database has transactions and closes the test transaction', async () => {
    const { logger, payload, rollbackTransaction } = makePayload({})

    await runStartupChecks(payload, optionsFor(['posts']))

    expect(logger.info).not.toHaveBeenCalled()
    expect(rollbackTransaction).toHaveBeenCalledWith('transaction-1')
  })

  it('never throws when a check fails', async () => {
    const failingFind = makePayload({ findError: new Error('find failed') })
    await expect(
      runStartupChecks(failingFind.payload, optionsFor(['posts'])),
    ).resolves.toBeUndefined()
    expect(failingFind.logger.info).not.toHaveBeenCalled()

    const failingTransaction = makePayload({ transactionError: new Error('transaction failed') })
    await expect(
      runStartupChecks(failingTransaction.payload, optionsFor(['posts'])),
    ).resolves.toBeUndefined()
    expect(failingTransaction.logger.info).not.toHaveBeenCalled()
  })
})

describe('wrapOnInit', () => {
  it('runs the app onInit first and then the checks', async () => {
    const { events, payload } = makePayload({ counts: { posts: 1 } })
    const previous = vi.fn(async () => {
      events.push('app-onInit')
      await new Promise((resolve) => {
        setTimeout(resolve, 5)
      })
    })

    await wrapOnInit(previous, optionsFor(['posts']))(payload)

    expect(previous).toHaveBeenCalledWith(payload)
    const appIndex = events.indexOf('app-onInit')
    const findIndex = events.findIndex((event) => event.startsWith('find:'))
    expect(appIndex).toBeGreaterThanOrEqual(0)
    expect(findIndex).toBeGreaterThan(appIndex)
  })

  it('never lets a failing check stop startup', async () => {
    const { payload } = makePayload({
      findError: new Error('find failed'),
      transactionError: new Error('transaction failed'),
    })
    const previous = vi.fn()

    await expect(wrapOnInit(previous, optionsFor(['posts']))(payload)).resolves.toBeUndefined()
    expect(previous).toHaveBeenCalledTimes(1)
  })
})
