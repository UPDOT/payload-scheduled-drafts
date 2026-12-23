import type { PayloadRequest } from 'payload'

import { APIError, NotFound } from 'payload'

import type { DocID, NormalizedOptions, ScheduledDraft, ScheduleStatus } from '../types.js'

import { PUBLISH_TASK_SLUG } from '../job.js'
import { asSchedule, inTransaction, resolveID, withScheduleLock } from './lock.js'
import { assertCanSchedule } from './permissions.js'
import { validateForPublish } from './validate.js'

export interface LatestVersionRow {
  id: DocID
  updatedAt: Date | string
  version?: Record<string, unknown>
}

export const normalizeDateValue = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : String(value)

const JOBS_SLUG = 'payload-jobs'

const badRequest = (message: string): APIError => new APIError(message, 400)
const conflict = (message: string): APIError => new APIError(message, 409)

const PUBLISH_AT_WITH_ZONE = /T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i

const parsePublishAt = (value: Date | string): Date => {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw badRequest('publishAt must be a valid date.')
    }
    return value
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw badRequest('publishAt must be a valid date.')
  }
  if (!PUBLISH_AT_WITH_ZONE.test(value.trim())) {
    throw badRequest('publishAt must include an explicit offset or Z.')
  }
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) {
    throw badRequest('publishAt must be a valid date.')
  }
  return parsed
}

const isValidTimeZone = (timeZone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format()
    return true
  } catch {
    return false
  }
}

export const findSchedule = async (args: {
  id: DocID
  req: PayloadRequest
  slug: string
}): Promise<null | ScheduledDraft> => {
  const { id, slug, req } = args
  const resolvedId = resolveID(req, slug, id)
  const row = await req.payload.db.findOne({
    collection: slug,
    req,
    where: { id: { equals: resolvedId } },
  })
  return row ? asSchedule(row as unknown as Record<string, unknown>) : null
}

export const findLatestVersion = async (args: {
  collection: string
  id: DocID
  req: PayloadRequest
}): Promise<LatestVersionRow | null> => {
  const { id, collection, req } = args
  const { docs } = await req.payload.db.findVersions({
    collection,
    limit: 1,
    pagination: false,
    req,
    sort: '-updatedAt',
    where: { parent: { equals: id } },
  })
  return (docs[0] as unknown as LatestVersionRow | undefined) ?? null
}

const isUniqueViolation = (error: unknown): boolean => {
  let current: unknown = error
  for (let depth = 0; current && depth < 6; depth += 1) {
    if (typeof current !== 'object') {
      return false
    }
    const candidate = current as {
      cause?: unknown
      code?: unknown
      data?: {
        errors?: Array<{ message?: unknown; path?: unknown }>
      }
      errno?: unknown
      message?: unknown
    }
    if (Array.isArray(candidate.data?.errors)) {
      for (const fieldError of candidate.data.errors) {
        const path = fieldError && typeof fieldError === 'object' ? fieldError.path : undefined
        if (path === 'activeKey' || path === 'active_key') {
          return true
        }
      }
    }
    const rawCode = candidate.code
    const code =
      typeof rawCode === 'string' || typeof rawCode === 'number'
        ? String(rawCode).toUpperCase()
        : ''
    if (
      code === '23505' ||
      code === '11000' ||
      code === 'SQLITE_CONSTRAINT' ||
      code === 'SQLITE_CONSTRAINT_UNIQUE' ||
      candidate.errno === 1062
    ) {
      return true
    }
    const message = typeof candidate.message === 'string' ? candidate.message : ''
    if (/unique constraint|duplicate key|E11000/i.test(message)) {
      return true
    }
    current = candidate.cause
  }
  return false
}

export const removeQueuedJob = async (args: {
  jobId?: null | string
  req: PayloadRequest
}): Promise<void> => {
  const { jobId, req } = args
  if (!jobId) {
    return
  }
  const resolvedJobId = resolveID(req, JOBS_SLUG, jobId)
  const job = (await req.payload.db.findOne({
    collection: JOBS_SLUG,
    req,
    where: { id: { equals: resolvedJobId } },
  })) as { processing?: boolean } | null
  if (!job || job.processing === true) {
    return
  }
  await req.payload.db.deleteMany({
    collection: JOBS_SLUG,
    req,
    where: { id: { equals: resolvedJobId } },
  })
}

export async function getActiveSchedule(args: {
  collection: string
  id: DocID
  req: PayloadRequest
  slug: string
}): Promise<null | ScheduledDraft> {
  const { id, slug, collection, req } = args
  const row = await req.payload.db.findOne({
    collection: slug,
    req,
    where: { activeKey: { equals: `${collection}:${String(id)}` } },
  })
  if (!row) {
    return null
  }
  const schedule = asSchedule(row as unknown as Record<string, unknown>)
  return schedule.status === 'scheduled' || schedule.status === 'paused' ? schedule : null
}

export async function scheduleDraft(args: {
  collection: string
  id: DocID
  options: NormalizedOptions
  publishAt: Date | string
  req: PayloadRequest
  timezone?: string
}): Promise<ScheduledDraft> {
  const { id, collection, options, req, timezone } = args
  await assertCanSchedule({ id, collection, options, req })

  const publishAt = parsePublishAt(args.publishAt)
  if (publishAt.getTime() <= Date.now()) {
    throw badRequest('Choose a time in the future.')
  }
  if (timezone !== undefined && !isValidTimeZone(timezone)) {
    throw badRequest('timezone must be a valid IANA time zone.')
  }

  const resolvedTargetId = resolveID(req, collection, id)
  const latest = await findLatestVersion({ id: resolvedTargetId, collection, req })
  if (!latest) {
    const existing = await req.payload.db.findOne({
      collection,
      req,
      where: { id: { equals: resolvedTargetId } },
    })
    if (!existing) {
      throw new NotFound(req.t)
    }
    throw badRequest('There is no unpublished draft to schedule.')
  }
  if (latest.version?._status !== 'draft') {
    throw badRequest('There is no unpublished draft to schedule.')
  }
  if (latest.version?.deletedAt) {
    throw badRequest('Trashed documents cannot be scheduled.')
  }
  const validatedVersionId = String(latest.id)
  const validatedVersionUpdatedAt =
    latest.updatedAt instanceof Date ? latest.updatedAt.toISOString() : String(latest.updatedAt)

  if (options.validateOnSchedule) {
    const issues = await validateForPublish({ id: resolvedTargetId, collection, req })
    if (issues.length > 0) {
      const details = issues.map((issue) => `${issue.label} (${issue.path}): ${issue.message}`)
      throw badRequest(`Draft is not valid: ${details.join('; ')}`)
    }
  }

  try {
    return await inTransaction(req, async () => {
      const currentLatest = await findLatestVersion({ id: resolvedTargetId, collection, req })
      const currentUpdatedAt = currentLatest
        ? currentLatest.updatedAt instanceof Date
          ? currentLatest.updatedAt.toISOString()
          : String(currentLatest.updatedAt)
        : undefined
      if (
        !currentLatest ||
        String(currentLatest.id) !== validatedVersionId ||
        currentUpdatedAt !== validatedVersionUpdatedAt
      ) {
        throw conflict('The draft changed while it was being scheduled. Try again.')
      }

      const targetKey = `${collection}:${String(resolvedTargetId)}`
      const existingRow = await req.payload.db.findOne({
        collection: options.slug,
        req,
        where: { activeKey: { equals: targetKey } },
      })
      const now = new Date().toISOString()
      const scheduledBy = req.user
        ? { relationTo: req.user.collection, value: req.user.id as DocID }
        : null
      const baseFields = {
        completedAt: null,
        error: null,
        publishAt: publishAt.toISOString(),
        scheduledBy,
        status: 'scheduled',
        targetCollection: collection,
        targetId: String(resolvedTargetId),
        timezone: timezone ?? null,
        versionId: validatedVersionId,
        versionUpdatedAt: validatedVersionUpdatedAt,
      }

      if (existingRow) {
        const existing = asSchedule(existingRow as unknown as Record<string, unknown>)
        if (existing.status !== 'paused') {
          throw conflict('This document already has an active schedule.')
        }
        return withScheduleLock({ id: existing.id, slug: options.slug, req }, async (current) => {
          if (current.status !== 'paused') {
            throw conflict('This document already has an active schedule.')
          }
          const revision = current.revision + 1
          const job = await req.payload.jobs.queue({
            input: { revision, scheduleId: String(current.id) },
            queue: options.queue,
            req,
            task: PUBLISH_TASK_SLUG,
            waitUntil: publishAt,
          })
          const updated = await req.payload.db.updateOne({
            id: current.id,
            collection: options.slug,
            data: {
              ...baseFields,
              activeKey: targetKey,
              jobId: String(job.id),
              revision,
            },
            req,
          })
          return asSchedule(updated as unknown as Record<string, unknown>)
        })
      }

      const created = await req.payload.db.create({
        collection: options.slug,
        data: {
          ...baseFields,
          activeKey: targetKey,
          jobId: null,
          revision: 1,
          touchedAt: now,
        },
        req,
      })
      const createdId = (created as unknown as { id: DocID }).id
      const job = await req.payload.jobs.queue({
        input: { revision: 1, scheduleId: String(createdId) },
        queue: options.queue,
        req,
        task: PUBLISH_TASK_SLUG,
        waitUntil: publishAt,
      })
      const updated = await req.payload.db.updateOne({
        id: createdId,
        collection: options.slug,
        data: { jobId: String(job.id) },
        req,
      })
      return asSchedule(updated as unknown as Record<string, unknown>)
    })
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('This document already has an active schedule.')
    }
    throw error
  }
}

export async function pauseSchedule(args: {
  options: NormalizedOptions
  req: PayloadRequest
  scheduleId: DocID
}): Promise<ScheduledDraft> {
  const { options, req, scheduleId } = args
  const record = await findSchedule({ id: scheduleId, slug: options.slug, req })
  if (!record) {
    throw new NotFound(req.t)
  }
  await assertCanSchedule({
    id: record.targetId,
    collection: record.targetCollection,
    options,
    req,
  })

  return withScheduleLock({ id: record.id, slug: options.slug, req }, async (current) => {
    if (current.status !== 'scheduled') {
      throw conflict('Only a scheduled draft can be paused.')
    }
    await removeQueuedJob({ jobId: current.jobId, req })
    const updated = await req.payload.db.updateOne({
      id: current.id,
      collection: options.slug,
      data: {
        jobId: null,
        revision: current.revision + 1,
        status: 'paused',
      },
      req,
    })
    return asSchedule(updated as unknown as Record<string, unknown>)
  })
}

export async function closeSchedule(args: {
  error?: string
  expectedRevision?: number
  id: DocID
  removeJob?: boolean
  req: PayloadRequest
  slug: string
  status: ScheduleStatus
}): Promise<ScheduledDraft> {
  const { id, slug, error, expectedRevision, removeJob = true, req, status } = args
  return withScheduleLock({ id, slug, req }, async (current) => {
    if (
      (current.status !== 'scheduled' && current.status !== 'paused') ||
      (expectedRevision !== undefined && current.revision !== expectedRevision)
    ) {
      return current
    }
    if (removeJob) {
      await removeQueuedJob({ jobId: current.jobId, req })
    }
    const updated = await req.payload.db.updateOne({
      id: current.id,
      collection: slug,
      data: {
        activeKey: `done:${String(current.id)}`,
        completedAt: new Date().toISOString(),
        ...(error !== undefined ? { error } : {}),
        jobId: null,
        status,
      },
      req,
    })
    return asSchedule(updated as unknown as Record<string, unknown>)
  })
}

export async function cancelSchedule(args: {
  options: NormalizedOptions
  req: PayloadRequest
  scheduleId: DocID
}): Promise<ScheduledDraft> {
  const { options, req, scheduleId } = args
  const record = await findSchedule({ id: scheduleId, slug: options.slug, req })
  if (!record) {
    throw new NotFound(req.t)
  }
  await assertCanSchedule({
    id: record.targetId,
    collection: record.targetCollection,
    options,
    req,
  })
  if (record.status !== 'scheduled' && record.status !== 'paused') {
    throw conflict('Only a scheduled or paused draft can be cancelled.')
  }
  return closeSchedule({ id: record.id, slug: options.slug, req, status: 'cancelled' })
}
