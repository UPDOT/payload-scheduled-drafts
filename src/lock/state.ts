import type { PayloadRequest } from 'payload'

import type { DocID, NormalizedOptions, ScheduledDraft } from '../types.js'

import { asSchedule } from '../schedule/lock.js'
import { getActiveSchedule } from '../schedule/service.js'

export const isScheduled = async (args: {
  collection: string
  id: DocID
  options: NormalizedOptions
  req: PayloadRequest
}): Promise<boolean> => {
  const { id, collection, options, req } = args
  const schedule = await getActiveSchedule({ id, slug: options.slug, collection, req })
  return schedule?.status === 'scheduled'
}

export const findScheduled = async (args: {
  collection: string
  options: NormalizedOptions
  req: PayloadRequest
}): Promise<ScheduledDraft[]> => {
  const { collection, options, req } = args
  const { docs } = await req.payload.db.find({
    collection: options.slug,
    limit: 0,
    pagination: false,
    req,
    where: {
      status: { equals: 'scheduled' },
      targetCollection: { equals: collection },
    },
  })
  return docs.map((row) => asSchedule(row as unknown as Record<string, unknown>))
}
