import type { PayloadRequest } from 'payload'

import type { DocID, NormalizedOptions, ScheduledDraft } from './types.js'

import { PLUGIN_OPTIONS_KEY } from './options.js'
import { publishNow as publishNowWithOptions } from './schedule/publish.js'
import {
  cancelSchedule as cancelScheduleWithOptions,
  getActiveSchedule as getActiveScheduleWithOptions,
  pauseSchedule as pauseScheduleWithOptions,
  scheduleDraft as scheduleDraftWithOptions,
} from './schedule/service.js'

const resolveOptions = (req: PayloadRequest, provided?: NormalizedOptions): NormalizedOptions => {
  if (provided) {
    return provided
  }
  const custom = req.payload.config.custom as Record<string, unknown> | undefined
  const stored = custom?.[PLUGIN_OPTIONS_KEY]
  if (
    !stored ||
    typeof stored !== 'object' ||
    !Array.isArray((stored as { collections?: unknown }).collections) ||
    typeof (stored as { slug?: unknown }).slug !== 'string'
  ) {
    throw new Error(
      'scheduled-drafts: plugin options were not found. Add scheduledDraftsPlugin to your Payload config.',
    )
  }
  return stored as NormalizedOptions
}

export async function scheduleDraft(args: {
  collection: string
  id: DocID
  options?: NormalizedOptions
  publishAt: Date | string
  req: PayloadRequest
  timezone?: string
}): Promise<ScheduledDraft> {
  const { id, collection, options, publishAt, req, timezone } = args
  return scheduleDraftWithOptions({
    id,
    collection,
    options: resolveOptions(req, options),
    publishAt,
    req,
    timezone,
  })
}

export async function pauseSchedule(args: {
  options?: NormalizedOptions
  req: PayloadRequest
  scheduleId: DocID
}): Promise<ScheduledDraft> {
  const { options, req, scheduleId } = args
  return pauseScheduleWithOptions({
    options: resolveOptions(req, options),
    req,
    scheduleId,
  })
}

export async function cancelSchedule(args: {
  options?: NormalizedOptions
  req: PayloadRequest
  scheduleId: DocID
}): Promise<ScheduledDraft> {
  const { options, req, scheduleId } = args
  return cancelScheduleWithOptions({
    options: resolveOptions(req, options),
    req,
    scheduleId,
  })
}

export async function publishNow(args: {
  options?: NormalizedOptions
  req: PayloadRequest
  scheduleId: DocID
}): Promise<'published' | 'skipped'> {
  const { options, req, scheduleId } = args
  return publishNowWithOptions({
    options: resolveOptions(req, options),
    req,
    scheduleId,
  })
}

export async function getActiveSchedule(args: {
  collection: string
  id: DocID
  options?: NormalizedOptions
  req: PayloadRequest
}): Promise<null | ScheduledDraft> {
  const { id, collection, options, req } = args
  const resolved = resolveOptions(req, options)
  return getActiveScheduleWithOptions({
    id,
    slug: resolved.slug,
    collection,
    req,
  })
}
