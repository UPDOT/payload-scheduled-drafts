import type { Payload, PayloadRequest, TaskConfig, TypedUser } from 'payload'

import { createLocalReq, Forbidden, NotFound, ValidationError } from 'payload'

import type { DocID, NormalizedOptions } from './types.js'

import { resolveID } from './schedule/lock.js'
import { assertCanSchedule } from './schedule/permissions.js'
import { PublishBlockedError, publishSchedule } from './schedule/publish.js'
import { closeSchedule, findSchedule } from './schedule/service.js'

export const PUBLISH_TASK_SLUG = 'publishScheduledDraft'

const GENERIC_FAILURE = 'Publishing failed after several attempts.'
const FAILED_ATTEMPTS_BEFORE_FINAL = 3

interface PublishInput {
  revision: number
  scheduleId: string
}

interface LogEntry {
  state?: unknown
  taskSlug?: unknown
}

const failedAttempts = (job: { log?: unknown }, taskSlug: string): number => {
  const entries = Array.isArray(job.log) ? (job.log as LogEntry[]) : []
  return entries.filter((entry) => entry?.state === 'failed' && entry?.taskSlug === taskSlug).length
}

const validationMessage = (error: ValidationError): string => {
  const data = (error as unknown as { data?: { errors?: unknown } }).data
  const fieldErrors = data?.errors
  if (Array.isArray(fieldErrors) && fieldErrors.length > 0) {
    const parts = fieldErrors
      .map((field) => {
        if (!field || typeof field !== 'object') {
          return ''
        }
        const candidate = field as { label?: unknown; message?: unknown; path?: unknown }
        const path = typeof candidate.path === 'string' ? candidate.path : ''
        const label = typeof candidate.label === 'string' ? candidate.label : ''
        const name = label && path && label !== path ? `${label} (${path})` : label || path
        const message = typeof candidate.message === 'string' ? candidate.message : ''
        return name ? `${name}: ${message}` : message
      })
      .filter((part) => part.length > 0)
    if (parts.length > 0) {
      return parts.join('; ')
    }
  }
  return error.message
}

const finalErrorMessage = (error: unknown): null | string => {
  if (error instanceof PublishBlockedError) {
    return error.message
  }
  if (error instanceof ValidationError) {
    return validationMessage(error)
  }
  if (error instanceof Forbidden || error instanceof NotFound) {
    return error.message
  }
  return null
}

const loadScheduler = async (args: {
  payload: Payload
  runnerReq: PayloadRequest
  schedule: { scheduledBy?: { relationTo: string; value: DocID } | null }
}): Promise<TypedUser> => {
  const { payload, runnerReq, schedule } = args
  const relation = schedule.scheduledBy
  if (!relation || relation.value == null) {
    throw new PublishBlockedError('The user who scheduled this no longer exists.')
  }
  const resolvedId = resolveID(runnerReq, relation.relationTo, relation.value)
  const userDoc = await payload.findByID({
    id: resolvedId,
    collection: relation.relationTo,
    depth: 0,
    disableErrors: true,
    overrideAccess: true,
  })
  if (!userDoc) {
    throw new PublishBlockedError('The user who scheduled this no longer exists.')
  }
  return {
    ...(userDoc as unknown as Record<string, unknown>),
    collection: relation.relationTo,
  } as unknown as TypedUser
}

export function publishTask(options: NormalizedOptions): TaskConfig {
  return {
    slug: PUBLISH_TASK_SLUG,
    handler: async ({ input, job, req }) => {
      const { payload } = req
      const { revision, scheduleId } = input as unknown as PublishInput
      const schedule = await findSchedule({
        id: scheduleId,
        slug: options.slug,
        req,
      })
      if (!schedule) {
        return { output: { result: 'skipped' } }
      }
      try {
        const user = await loadScheduler({ payload, runnerReq: req, schedule })
        const publishReq = await createLocalReq({ user }, payload)
        if (schedule.status === 'scheduled' && schedule.revision === revision) {
          await assertCanSchedule({
            id: schedule.targetId,
            collection: schedule.targetCollection,
            options,
            req: publishReq,
          })
        }
        const result = await publishSchedule({
          checkVersion: true,
          expectedRevision: revision,
          options,
          req: publishReq,
          scheduleId: schedule.id,
          statuses: ['scheduled'],
        })
        return { output: { result } }
      } catch (error) {
        const finalMessage = finalErrorMessage(error)
        const reachedLastAttempt =
          failedAttempts(job as unknown as { log?: unknown }, PUBLISH_TASK_SLUG) >=
          FAILED_ATTEMPTS_BEFORE_FINAL
        if (finalMessage === null && !reachedLastAttempt) {
          throw error
        }
        const errorText = finalMessage ?? GENERIC_FAILURE
        const closeReq = await createLocalReq({}, payload)
        await closeSchedule({
          id: schedule.id,
          slug: options.slug,
          error: errorText,
          expectedRevision: revision,
          req: closeReq,
          status: 'failed',
        })
        payload.logger.error({
          err: error,
          msg: `scheduled-drafts: publishing schedule ${String(schedule.id)} failed: ${errorText}`,
        })
        return { output: { result: 'failed' } }
      }
    },
    inputSchema: [
      { name: 'scheduleId', type: 'text', required: true },
      { name: 'revision', type: 'number', required: true },
    ],
    outputSchema: [{ name: 'result', type: 'text', required: true }],
    retries: { attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
  }
}
