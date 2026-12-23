import type { Config } from 'payload'

import type { NormalizedOptions, ScheduledDraftsOptions } from './types.js'

export const DEFAULT_SLUG = 'scheduled-drafts'
export const PLUGIN_OPTIONS_KEY = 'payloadScheduledDrafts'

export function normalizeOptions(
  options: ScheduledDraftsOptions,
  config: Pick<Config, 'collections'>,
): NormalizedOptions {
  const collections = [...options.collections]
  const configured = config.collections ?? []

  for (const slug of collections) {
    const collection = configured.find((candidate) => candidate.slug === slug)
    if (!collection) {
      throw new Error(`scheduled-drafts: unknown collection "${slug}"`)
    }
    const versions = collection.versions
    const drafts = versions && typeof versions === 'object' ? versions.drafts : undefined
    if (!drafts) {
      throw new Error(`scheduled-drafts: collection "${slug}" must have drafts enabled`)
    }
  }

  return {
    slug: options.slug ?? DEFAULT_SLUG,
    access: options.access ?? {},
    collections,
    enabled: options.enabled !== false,
    overview: options.overview !== false,
    queue: options.queue ?? 'default',
    validateOnSchedule: options.validateOnSchedule !== false,
  }
}
