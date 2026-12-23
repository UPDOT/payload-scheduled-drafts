import type { PayloadRequest } from 'payload'

import { APIError, commitTransaction, initTransaction, killTransaction, NotFound } from 'payload'

import type { DocID, ScheduledDraft, ScheduleStatus } from '../types.js'

const DEFAULT_TRANSACTION_RETRIES = 5
const RETRY_BASE_DELAY_MS = 25
const DEFAULT_SQLITE_WAIT_TIMEOUT_MS = 5_000

let sqliteWaitTimeoutMs = DEFAULT_SQLITE_WAIT_TIMEOUT_MS

export const setSqliteTransactionWaitTimeout = (ms: number): void => {
  sqliteWaitTimeoutMs = ms
}

interface SqliteWaiter {
  done: boolean
  grant: () => void
  timer: ReturnType<typeof setTimeout>
}

interface SqliteQueueState {
  active: boolean
  waiters: SqliteWaiter[]
}

const sqliteQueues = new WeakMap<object, SqliteQueueState>()
const activeRequests = new WeakSet<PayloadRequest>()

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

const busyConflict = (): APIError =>
  new APIError('This schedule is being changed by someone else. Try again.', 409)

const releaseSqliteTransaction = (payload: object, queue: SqliteQueueState): void => {
  for (;;) {
    const next = queue.waiters.shift()
    if (!next) {
      queue.active = false
      if (sqliteQueues.get(payload) === queue) {
        sqliteQueues.delete(payload)
      }
      return
    }
    if (!next.done) {
      next.done = true
      clearTimeout(next.timer)
      next.grant()
      return
    }
  }
}

const acquireSqliteTransaction = (payload: object): Promise<() => void> =>
  new Promise((resolve, reject) => {
    const existing = sqliteQueues.get(payload)
    const queue: SqliteQueueState = existing ?? { active: false, waiters: [] }
    if (!existing) {
      sqliteQueues.set(payload, queue)
    }
    const release = (): void => {
      releaseSqliteTransaction(payload, queue)
    }
    if (!queue.active) {
      queue.active = true
      resolve(release)
      return
    }
    const waiter: SqliteWaiter = {
      done: false,
      grant: () => resolve(release),
      timer: setTimeout(() => {
        if (waiter.done) {
          return
        }
        waiter.done = true
        const index = queue.waiters.indexOf(waiter)
        if (index !== -1) {
          queue.waiters.splice(index, 1)
        }
        reject(busyConflict())
        if (!queue.active && queue.waiters.length === 0 && sqliteQueues.get(payload) === queue) {
          sqliteQueues.delete(payload)
        }
      }, sqliteWaitTimeoutMs),
    }
    queue.waiters.push(waiter)
  })

const isTransientTransactionError = (error: unknown): boolean => {
  let current: unknown = error
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (typeof current !== 'object') {
      return false
    }
    const candidate = current as {
      cause?: unknown
      code?: unknown
      errorLabels?: unknown
      hasErrorLabel?: unknown
      message?: unknown
    }
    const rawCode = candidate.code
    const code =
      typeof rawCode === 'string' || typeof rawCode === 'number'
        ? String(rawCode).toUpperCase()
        : ''
    if (
      code === 'SQLITE_BUSY' ||
      code === 'SQLITE_LOCKED' ||
      code === '40001' ||
      code === '40P01' ||
      code === '112'
    ) {
      return true
    }
    if (
      Array.isArray(candidate.errorLabels) &&
      candidate.errorLabels.includes('TransientTransactionError')
    ) {
      return true
    }
    if (typeof candidate.hasErrorLabel === 'function') {
      try {
        if (
          (candidate.hasErrorLabel as (label: string) => boolean).call(
            current,
            'TransientTransactionError',
          )
        ) {
          return true
        }
      } catch {
        // Ignore malformed error objects while walking the cause chain.
      }
    }
    const message = typeof candidate.message === 'string' ? candidate.message : ''
    if (/SQLITE_BUSY|SQLITE_LOCKED/i.test(message)) {
      return true
    }
    current = candidate.cause
  }
  return false
}

export const resolveID = (
  req: PayloadRequest,
  collection: string,
  id: DocID,
  t: PayloadRequest['t'] = req.t,
): DocID => {
  const collectionConfig = req.payload.collections?.[collection]
  const idType = collectionConfig?.customIDType ?? req.payload.db.defaultIDType
  if (idType === 'number') {
    if (typeof id === 'string' && id.trim() === '') {
      throw new NotFound(t)
    }
    const numeric = typeof id === 'number' ? id : Number(id)
    if (!Number.isFinite(numeric)) {
      throw new NotFound(t)
    }
    return numeric
  }
  return typeof id === 'string' ? id : String(id)
}

const toText = (value: unknown): string => {
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return String(value)
  }
  if (value instanceof Date) {
    return value.toISOString()
  }
  if (value && typeof value === 'object') {
    const candidate = value as { toHexString?: () => string }
    if (typeof candidate.toHexString === 'function') {
      return candidate.toHexString()
    }
  }
  return ''
}

const asDateString = (value: unknown): null | string =>
  value === null || value === undefined ? null : toText(value)

const asScheduledBy = (value: unknown): null | ScheduledDraft['scheduledBy'] => {
  if (!value || typeof value !== 'object') {
    return null
  }
  const relation = value as { relationTo?: unknown; value?: unknown }
  if (typeof relation.relationTo !== 'string' || relation.value == null) {
    return null
  }
  const relationValue =
    typeof relation.value === 'object' ? toText(relation.value) : (relation.value as DocID)
  return { relationTo: relation.relationTo, value: relationValue }
}

export const asSchedule = (row: Record<string, unknown>): ScheduledDraft => ({
  id: row.id as DocID,
  activeKey: toText(row.activeKey),
  completedAt: asDateString(row.completedAt),
  error: row.error == null ? null : toText(row.error),
  jobId: row.jobId == null ? null : toText(row.jobId),
  publishAt: asDateString(row.publishAt) ?? '',
  revision: Number(row.revision),
  scheduledBy: asScheduledBy(row.scheduledBy),
  status: row.status as ScheduleStatus,
  targetCollection: toText(row.targetCollection),
  targetId: toText(row.targetId),
  timezone: row.timezone == null ? null : toText(row.timezone),
  touchedAt: asDateString(row.touchedAt),
  versionId: row.versionId == null ? null : toText(row.versionId),
  versionUpdatedAt: row.versionUpdatedAt == null ? null : toText(row.versionUpdatedAt),
})

const runInTransaction = async <T>(
  req: PayloadRequest,
  fn: () => Promise<T>,
  maxRetries: number,
): Promise<T> => {
  let retries = 0
  for (;;) {
    let started = false
    let initialized = false
    try {
      started = await initTransaction(req)
      initialized = true
      const result = await fn()
      if (started) {
        await commitTransaction(req)
      }
      return result
    } catch (error) {
      if (started) {
        await killTransaction(req)
      } else if (!initialized) {
        delete req.transactionID
      }
      if ((started || !initialized) && isTransientTransactionError(error)) {
        if (retries < maxRetries) {
          retries += 1
          const backoff = RETRY_BASE_DELAY_MS * 2 ** (retries - 1)
          await delay(backoff + Math.floor(Math.random() * RETRY_BASE_DELAY_MS))
          continue
        }
        throw busyConflict()
      }
      throw error
    }
  }
}

/**
 * Runs fn inside the request's transaction, or opens one when needed. A transaction opened here
 * is retried when the database reports a transient conflict, and its errors are rolled back.
 */
export async function inTransaction<T>(
  req: PayloadRequest,
  fn: () => Promise<T>,
  options: { retries?: number } = {},
): Promise<T> {
  if (req.transactionID || activeRequests.has(req)) {
    return fn()
  }
  const maxRetries = options.retries ?? DEFAULT_TRANSACTION_RETRIES
  const payload = req.payload
  const transactionOptions = (payload.db as { transactionOptions?: unknown } & typeof payload.db)
    .transactionOptions
  // libsql's SQLite client leaks a lock when two transactions start at once, so SQLite
  // transactions in this process take turns. Other databases use their own locking.
  const useSqliteQueue = payload.db.name === 'sqlite' && Boolean(transactionOptions)

  if (useSqliteQueue) {
    const release = await acquireSqliteTransaction(payload)
    activeRequests.add(req)
    try {
      return await runInTransaction(req, fn, maxRetries)
    } finally {
      activeRequests.delete(req)
      release()
    }
  }

  activeRequests.add(req)
  try {
    return await runInTransaction(req, fn, maxRetries)
  } finally {
    activeRequests.delete(req)
  }
}

export async function withScheduleLock<T>(
  args: { id: DocID; req: PayloadRequest; retries?: number; slug: string },
  fn: (schedule: ScheduledDraft) => Promise<T>,
): Promise<T> {
  const { id, slug, req, retries } = args
  return inTransaction(
    req,
    async () => {
      const resolvedId = resolveID(req, slug, id)
      await req.payload.db.updateOne({
        id: resolvedId,
        collection: slug,
        data: { touchedAt: new Date().toISOString() },
        req,
      })
      const row = await req.payload.db.findOne({
        collection: slug,
        req,
        where: { id: { equals: resolvedId } },
      })
      if (!row) {
        throw new NotFound(req.t)
      }
      return fn(asSchedule(row as unknown as Record<string, unknown>))
    },
    { retries },
  )
}
