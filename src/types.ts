import type { PayloadRequest } from 'payload'

export type ScheduleStatus = 'cancelled' | 'failed' | 'paused' | 'published' | 'scheduled'
export type DocID = number | string

export interface ScheduledDraft {
  activeKey: string
  completedAt?: null | string
  error?: null | string
  id: DocID
  jobId?: null | string
  publishAt: string
  revision: number
  scheduledBy?: { relationTo: string; value: DocID } | null
  status: ScheduleStatus
  targetCollection: string
  targetId: string
  timezone?: null | string
  touchedAt?: null | string
  versionId?: null | string
  versionUpdatedAt?: null | string
}

export interface ScheduledDraftsOptions {
  access?: {
    schedule?: (args: {
      collection: string
      id: DocID
      req: PayloadRequest
    }) => boolean | Promise<boolean>
  }
  collections: string[]
  enabled?: boolean
  overview?: boolean
  queue?: string
  slug?: string
  validateOnSchedule?: boolean
}

export type OverviewRow = {
  canManage: boolean
  collection: string
  collectionLabel: string
  documentId: DocID
  error: null | string
  id: DocID
  overdue: boolean
  publishAt: string
  scheduledByLabel: null | string
  status: ScheduleStatus
  timezone: null | string
  title: string
}

export interface NormalizedOptions {
  access: NonNullable<ScheduledDraftsOptions['access']>
  collections: string[]
  enabled: boolean
  overview: boolean
  queue: string
  slug: string
  validateOnSchedule: boolean
}
