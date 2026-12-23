import type { Access, CollectionConfig, Where } from 'payload'

import { combineQueries } from 'payload'

import type { DocID, NormalizedOptions } from '../types.js'

import { isBypassed } from '../context.js'
import { resolveID } from '../schedule/lock.js'
import { findScheduled, isScheduled } from './state.js'

export function wrapAccess(
  collection: CollectionConfig,
  options: NormalizedOptions,
): CollectionConfig {
  const wrap = (operation: 'delete' | 'update'): Access => {
    const appAccess = collection.access?.[operation]
    return async (args) => {
      const appResult = appAccess ? await appAccess(args) : Boolean(args.req.user)
      if (!appResult) {
        return false
      }
      if (args.id != null) {
        const id = args.id as DocID
        if (isBypassed(args.req, { id, collection: collection.slug })) {
          return appResult
        }
        const locked = await isScheduled({
          id,
          collection: collection.slug,
          options,
          req: args.req,
        })
        return locked ? false : appResult
      }
      const scheduled = await findScheduled({
        collection: collection.slug,
        options,
        req: args.req,
      })
      if (scheduled.length === 0) {
        return appResult
      }
      const ids = scheduled.map((row) => resolveID(args.req, collection.slug, row.targetId))
      const constraint: Where = { id: { not_in: ids } }
      if (appResult === true) {
        return constraint
      }
      return combineQueries(appResult, constraint)
    }
  }

  return {
    ...collection,
    access: {
      ...collection.access,
      delete: wrap('delete'),
      update: wrap('update'),
    },
  }
}
