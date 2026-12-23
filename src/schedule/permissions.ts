import type { PayloadRequest } from 'payload'

import { docAccessOperation, Forbidden, NotFound } from 'payload'

import type { DocID, NormalizedOptions } from '../types.js'

import { withBypass } from '../context.js'
import { resolveID } from './lock.js'

export async function assertCanSchedule(args: {
  collection: string
  id: DocID
  options: NormalizedOptions
  req: PayloadRequest
}): Promise<void> {
  const { id, collection, options, req } = args
  if (!options.collections.includes(collection)) {
    throw new NotFound(req.t)
  }
  const target = req.payload.collections?.[collection]
  if (!target) {
    throw new NotFound(req.t)
  }
  if (!req.user) {
    throw new Forbidden(req.t)
  }
  const resolvedId = resolveID(req, collection, id)

  await withBypass(req, { id: resolvedId, collection }, async () => {
    const permissions = await docAccessOperation({
      id: resolvedId,
      collection: target,
      data: { _status: 'published' },
      req,
    })
    if (!permissions.update) {
      throw new Forbidden(req.t)
    }
  })

  if (options.access.schedule) {
    const allowed = await options.access.schedule({ id: resolvedId, collection, req })
    if (!allowed) {
      throw new Forbidden(req.t)
    }
  }
}
