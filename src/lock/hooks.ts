import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  CollectionBeforeDeleteHook,
  CollectionBeforeOperationHook,
  CollectionBeforeValidateHook,
  Where,
} from 'payload'

import { combineQueries } from 'payload'

import type { DocID, NormalizedOptions } from '../types.js'

import { isBypassed } from '../context.js'
import { resolveID } from '../schedule/lock.js'
import { closeSchedule, getActiveSchedule } from '../schedule/service.js'
import { ScheduledLockError } from './errors.js'
import { findScheduled, isScheduled } from './state.js'

export interface LockHooks {
  afterChange: CollectionAfterChangeHook
  afterDelete: CollectionAfterDeleteHook
  beforeDelete: CollectionBeforeDeleteHook
  beforeOperation: CollectionBeforeOperationHook
  beforeValidate: CollectionBeforeValidateHook
}

interface TargetedArgs {
  id?: DocID
  where?: Where
}

export function lockHooks(options: NormalizedOptions): LockHooks {
  const beforeOperation = (async (hookArgs: Parameters<CollectionBeforeOperationHook>[0]) => {
    const { args, collection, operation, overrideAccess, req } = hookArgs
    if (overrideAccess !== true && !req.user) {
      return undefined
    }
    const collectionSlug = collection.slug
    const targetArgs = args as unknown as TargetedArgs

    if (operation === 'restoreVersion') {
      if (targetArgs.id == null) {
        return undefined
      }
      const { docs } = await req.payload.db.findVersions({
        collection: collectionSlug,
        limit: 1,
        pagination: false,
        req,
        where: { id: { equals: targetArgs.id } },
      })
      const parent = (docs[0] as unknown as { parent?: DocID } | undefined)?.parent
      if (parent == null) {
        return undefined
      }
      if (isBypassed(req, { id: parent, collection: collectionSlug })) {
        return undefined
      }
      if (await isScheduled({ id: parent, collection: collectionSlug, options, req })) {
        throw new ScheduledLockError()
      }
      return undefined
    }

    if (
      operation !== 'update' &&
      operation !== 'updateByID' &&
      operation !== 'delete' &&
      operation !== 'deleteByID'
    ) {
      return undefined
    }

    if (targetArgs.id != null) {
      if (isBypassed(req, { id: targetArgs.id, collection: collectionSlug })) {
        return undefined
      }
      if (await isScheduled({ id: targetArgs.id, collection: collectionSlug, options, req })) {
        throw new ScheduledLockError()
      }
      return undefined
    }

    if (!collection.upload || !targetArgs.where) {
      return undefined
    }

    const scheduled = await findScheduled({ collection: collectionSlug, options, req })
    if (scheduled.length === 0) {
      return undefined
    }
    const ids = scheduled.map((row) => resolveID(req, collectionSlug, row.targetId))
    const nextWhere = combineQueries(targetArgs.where, { id: { not_in: ids } })
    return { ...args, where: nextWhere } as unknown as typeof args
  }) as unknown as CollectionBeforeOperationHook

  const beforeValidate: CollectionBeforeValidateHook = async (hookArgs) => {
    if (hookArgs.operation !== 'update') {
      return undefined
    }
    const id =
      (hookArgs as unknown as { id?: DocID }).id ??
      (hookArgs.originalDoc as unknown as { id?: DocID } | undefined)?.id
    if (id == null) {
      return undefined
    }
    const collection = hookArgs.collection.slug
    if (isBypassed(hookArgs.req, { id, collection })) {
      return undefined
    }
    if (
      await isScheduled({
        id,
        collection,
        options,
        req: hookArgs.req,
      })
    ) {
      throw new ScheduledLockError()
    }
    return undefined
  }

  const beforeDelete: CollectionBeforeDeleteHook = async (hookArgs) => {
    const id = hookArgs.id as DocID
    const collection = hookArgs.collection.slug
    if (isBypassed(hookArgs.req, { id, collection })) {
      return
    }
    if (
      await isScheduled({
        id,
        collection,
        options,
        req: hookArgs.req,
      })
    ) {
      throw new ScheduledLockError()
    }
  }

  const afterChange: CollectionAfterChangeHook = async (hookArgs) => {
    const { collection, req } = hookArgs
    const doc = hookArgs.doc as unknown as { _status?: string; id?: DocID } | undefined
    if (doc?._status !== 'published' || doc.id == null) {
      return undefined
    }
    if (isBypassed(req, { id: doc.id, collection: collection.slug })) {
      return undefined
    }
    const active = await getActiveSchedule({
      id: doc.id,
      slug: options.slug,
      collection: collection.slug,
      req,
    })
    if (!active || active.status !== 'paused') {
      return undefined
    }
    await closeSchedule({ id: active.id, slug: options.slug, req, status: 'cancelled' })
    return undefined
  }

  const afterDelete: CollectionAfterDeleteHook = async (hookArgs) => {
    const { collection, req } = hookArgs
    const id = hookArgs.id as DocID
    if (isBypassed(req, { id, collection: collection.slug })) {
      return undefined
    }
    const active = await getActiveSchedule({
      id,
      slug: options.slug,
      collection: collection.slug,
      req,
    })
    if (!active) {
      return undefined
    }
    await closeSchedule({ id: active.id, slug: options.slug, req, status: 'cancelled' })
    return undefined
  }

  return { afterChange, afterDelete, beforeDelete, beforeOperation, beforeValidate }
}
