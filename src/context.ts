import type { PayloadRequest } from 'payload'

import type { DocID } from './types.js'

/** Request context key that lets the plugin's own publish through the lock. */
export const BYPASS = 'scheduledDraftsBypass'

export interface BypassTarget {
  collection: string
  id: DocID
}

const targetKey = (target: BypassTarget): string => `${target.collection}:${String(target.id)}`

const bypassKeys = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []

export const isBypassed = (req: PayloadRequest, target: BypassTarget): boolean => {
  const marker = req.context?.[BYPASS]
  return Array.isArray(marker) && marker.includes(targetKey(target))
}

export async function withBypass<T>(
  req: PayloadRequest,
  target: BypassTarget,
  fn: () => Promise<T>,
): Promise<T> {
  if (!req.context) {
    req.context = {}
  }
  const context = req.context
  const hadMarker = Object.prototype.hasOwnProperty.call(context, BYPASS)
  const previous = context[BYPASS]
  context[BYPASS] = [...bypassKeys(previous), targetKey(target)]
  try {
    return await fn()
  } finally {
    if (hadMarker) {
      context[BYPASS] = previous
    } else {
      delete context[BYPASS]
    }
  }
}
