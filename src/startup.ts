import type { Config, Payload } from 'payload'

import type { NormalizedOptions } from './types.js'

const JOBS_SLUG = 'payload-jobs'

const databaseHasTransactions = async (payload: Payload): Promise<boolean> => {
  const begin = payload.db?.beginTransaction
  if (typeof begin !== 'function') {
    return false
  }
  const transactionId = await begin.call(payload.db)
  if (transactionId === null || transactionId === undefined) {
    return false
  }
  try {
    if (typeof payload.db.rollbackTransaction === 'function') {
      await payload.db.rollbackTransaction(transactionId)
    }
  } catch {
    // The transaction was opened only to check support; failing to close it is not fatal here.
  }
  return true
}

const countWaitingBuiltInJobs = async (payload: Payload, collection: string): Promise<number> => {
  const result = await payload.find({
    collection: JOBS_SLUG,
    depth: 0,
    limit: 1,
    overrideAccess: true,
    pagination: true,
    where: {
      and: [
        { taskSlug: { equals: 'schedulePublish' } },
        { completedAt: { exists: false } },
        { processing: { equals: false } },
        { 'input.doc.relationTo': { equals: collection } },
      ],
    },
  })
  return result.totalDocs
}

export const runStartupChecks = async (
  payload: Payload,
  options: NormalizedOptions,
): Promise<void> => {
  for (const collection of options.collections) {
    try {
      const count = await countWaitingBuiltInJobs(payload, collection)
      if (count > 0) {
        const noun = count === 1 ? 'job is' : 'jobs are'
        payload.logger.warn({
          msg: `scheduled-drafts: ${count} built-in schedulePublish ${noun} still waiting for collection "${collection}" and will still run.`,
        })
      }
    } catch {
      // A startup check must never prevent the application from starting.
    }
  }

  try {
    if (!(await databaseHasTransactions(payload))) {
      payload.logger.info({
        msg: 'scheduled-drafts: this database has no transactions, so a publish that fails half way cannot be fully undone.',
      })
    }
  } catch {
    // A startup check must never prevent the application from starting.
  }
}

export const wrapOnInit = (
  previous: Config['onInit'],
  options: NormalizedOptions,
): NonNullable<Config['onInit']> => {
  return async (payload) => {
    if (previous) {
      await previous(payload)
    }
    await runStartupChecks(payload, options)
  }
}
