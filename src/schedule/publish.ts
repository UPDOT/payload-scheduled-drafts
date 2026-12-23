import type { PayloadRequest } from 'payload'

import { APIError, NotFound } from 'payload'

import type { DocID, NormalizedOptions, ScheduleStatus } from '../types.js'

import { withBypass } from '../context.js'
import { resolveID, withScheduleLock } from './lock.js'
import { assertCanSchedule } from './permissions.js'
import {
  closeSchedule,
  findLatestVersion,
  findSchedule,
  normalizeDateValue,
  removeQueuedJob,
} from './service.js'

const CONTENT_CHANGED = 'The content changed after it was scheduled.'

export class PublishBlockedError extends APIError {
  constructor(message: string) {
    super(message, 409, null, true)
    this.name = 'PublishBlockedError'
  }
}

const conflict = (message: string): APIError => new APIError(message, 409)

const updatedAtMs = (value: unknown): number => {
  if (value == null) {
    return Number.NaN
  }
  const text =
    value instanceof Date
      ? value.toISOString()
      : typeof value === 'string' || typeof value === 'number'
        ? String(value)
        : ''
  return Date.parse(text)
}

export async function publishSchedule(args: {
  checkVersion: boolean
  expectedRevision?: number
  options: NormalizedOptions
  req: PayloadRequest
  scheduleId: DocID
  statuses: ScheduleStatus[]
}): Promise<'published' | 'skipped'> {
  const { checkVersion, expectedRevision, options, req, scheduleId, statuses } = args
  let queuedJobId: null | string | undefined
  const outcome = await withScheduleLock(
    { id: scheduleId, slug: options.slug, req, retries: 0 },
    async (record) => {
      if (!statuses.includes(record.status)) {
        return 'skipped'
      }
      if (expectedRevision !== undefined && record.revision !== expectedRevision) {
        return 'skipped'
      }
      const collection = record.targetCollection
      const id = resolveID(req, collection, record.targetId)
      if (checkVersion) {
        const latest = await findLatestVersion({ id, collection, req })
        if (!latest) {
          throw new PublishBlockedError(CONTENT_CHANGED)
        }
        if (
          String(latest.id) !== record.versionId ||
          normalizeDateValue(latest.updatedAt) !== record.versionUpdatedAt
        ) {
          throw new PublishBlockedError(CONTENT_CHANGED)
        }
        const main = (await req.payload.db.findOne({
          collection,
          req,
          where: { id: { equals: id } },
        })) as { updatedAt?: unknown } | null
        if (main?.updatedAt != null) {
          const mainUpdatedAt = updatedAtMs(main.updatedAt)
          const versionUpdatedAt = updatedAtMs(record.versionUpdatedAt)
          if (
            Number.isFinite(mainUpdatedAt) &&
            Number.isFinite(versionUpdatedAt) &&
            mainUpdatedAt > versionUpdatedAt
          ) {
            throw new PublishBlockedError(CONTENT_CHANGED)
          }
        }
      }
      queuedJobId = record.jobId
      await withBypass(req, { id, collection }, async () => {
        await req.payload.update({
          id,
          collection,
          data: { _status: 'published' },
          depth: 0,
          overrideAccess: false,
          overrideLock: true,
          publishAllLocales: true,
          req,
          user: req.user,
        })
      })
      await closeSchedule({
        id: record.id,
        slug: options.slug,
        expectedRevision: record.revision,
        removeJob: false,
        req,
        status: 'published',
      })
      return 'published'
    },
  )
  if (outcome === 'published' && queuedJobId) {
    try {
      await removeQueuedJob({ jobId: queuedJobId, req })
    } catch {
      // The job runner owns cleanup once it has claimed the job.
    }
  }
  return outcome
}

export async function publishNow(args: {
  options: NormalizedOptions
  req: PayloadRequest
  scheduleId: DocID
}): Promise<'published' | 'skipped'> {
  const { options, req, scheduleId } = args
  const record = await findSchedule({ id: scheduleId, slug: options.slug, req })
  if (!record) {
    throw new NotFound(req.t)
  }
  if (record.status !== 'scheduled' && record.status !== 'paused') {
    throw conflict('This schedule is already finished.')
  }
  await assertCanSchedule({
    id: record.targetId,
    collection: record.targetCollection,
    options,
    req,
  })
  const result = await publishSchedule({
    checkVersion: record.status === 'scheduled',
    expectedRevision: record.revision,
    options,
    req,
    scheduleId: record.id,
    statuses: ['scheduled', 'paused'],
  })
  if (result === 'skipped') {
    throw conflict('This schedule is already finished.')
  }
  return result
}
