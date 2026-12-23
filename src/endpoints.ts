import type { Document, Endpoint, PayloadRequest, Where } from 'payload'

import { getTranslation } from '@payloadcms/translations'
import { APIError, NotFound, UnauthorizedError } from 'payload'

import type {
  DocID,
  NormalizedOptions,
  OverviewRow,
  ScheduledDraft,
  ScheduleStatus,
} from './types.js'

import { asSchedule, resolveID } from './schedule/lock.js'
import { assertCanSchedule } from './schedule/permissions.js'
import { publishNow } from './schedule/publish.js'
import { cancelSchedule, findSchedule, pauseSchedule, scheduleDraft } from './schedule/service.js'

const ALL_STATUSES: readonly ScheduleStatus[] = [
  'cancelled',
  'failed',
  'paused',
  'published',
  'scheduled',
]
const ACTIVE_STATUSES: readonly ScheduleStatus[] = ['paused', 'scheduled']
const DEFAULT_STATUSES: readonly ScheduleStatus[] = ['failed', 'paused', 'scheduled']
const MAX_ROWS = 1000
const OVERDUE_MS = 5 * 60 * 1000
const PUBLISH_AT_WITH_ZONE = /T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i

interface TargetInfo {
  documentId: DocID
  title: string
}

const badRequest = (message: string): APIError => new APIError(message, 400)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asText = (value: unknown): null | string => {
  if (typeof value === 'string') {
    return value === '' ? null : value
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  return null
}

const requireUser = (req: PayloadRequest): void => {
  if (!req.user) {
    throw new UnauthorizedError(req.t)
  }
}

const targetKey = (collection: string, id: DocID): string => `${collection}:${String(id)}`

const readJsonBody = async (req: PayloadRequest): Promise<Record<string, unknown>> => {
  let raw: unknown = req.data
  if (raw === undefined) {
    let text = ''
    try {
      text = req.text ? await req.text() : ''
    } catch {
      throw badRequest('Could not read the request body.')
    }
    if (text.trim() === '') {
      throw badRequest('A JSON body is required.')
    }
    try {
      raw = JSON.parse(text)
    } catch {
      throw badRequest('Invalid JSON.')
    }
  }
  if (!isRecord(raw)) {
    throw badRequest('The request body must be a JSON object.')
  }
  return raw
}

const parseTargetId = (value: unknown): DocID => {
  if (typeof value === 'string') {
    if (value.trim() === '') {
      throw badRequest('id must not be empty.')
    }
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  throw badRequest('id must be a string or a number.')
}

const parsePublishAt = (value: unknown): string => {
  if (typeof value !== 'string' || !PUBLISH_AT_WITH_ZONE.test(value.trim())) {
    throw badRequest('publishAt must be a date-time string with an explicit offset or Z.')
  }
  return value
}

const parseTimezone = (value: unknown): string | undefined => {
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'string') {
    throw badRequest('timezone must be a string.')
  }
  return value
}

const readQueryString = (req: PayloadRequest, key: string): string | undefined => {
  const value = req.query?.[key]
  if (value === undefined) {
    return undefined
  }
  if (typeof value === 'string') {
    return value
  }
  throw badRequest(`${key} must be a single value.`)
}

const parseStatuses = (value: string | undefined): ScheduleStatus[] => {
  if (value === undefined) {
    return [...DEFAULT_STATUSES]
  }
  const parts = value.split(',').map((part) => part.trim())
  if (parts.length === 0 || parts.some((part) => part === '')) {
    throw badRequest('status must be a comma-separated list of statuses.')
  }
  const statuses: ScheduleStatus[] = []
  for (const part of parts) {
    if (!(ALL_STATUSES as readonly string[]).includes(part)) {
      throw badRequest(`Unknown status "${part}".`)
    }
    const status = part as ScheduleStatus
    if (!statuses.includes(status)) {
      statuses.push(status)
    }
  }
  return statuses
}

const parsePositiveInt = (name: string, value: string | undefined, fallback: number): number => {
  if (value === undefined) {
    return fallback
  }
  if (!/^[1-9]\d*$/.test(value)) {
    throw badRequest(`${name} must be a positive integer.`)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) {
    throw badRequest(`${name} must be a positive integer.`)
  }
  return parsed
}

const readScheduleId = (req: PayloadRequest): string => {
  const raw = req.routeParams?.id
  if (typeof raw === 'string' && raw.trim() !== '') {
    return raw
  }
  if (typeof raw === 'number') {
    return String(raw)
  }
  throw new NotFound(req.t)
}

const labelForCollection = (req: PayloadRequest, collection: string): string => {
  const config = req.payload.collections?.[collection]?.config
  if (!config) {
    return collection
  }
  return getTranslation(config.labels.singular, req.i18n)
}

const loadTargetTitles = async (
  req: PayloadRequest,
  options: NormalizedOptions,
  records: ScheduledDraft[],
): Promise<Map<string, TargetInfo>> => {
  const targets = new Map<string, TargetInfo>()
  const groups = new Map<string, { ids: DocID[]; seen: Set<string> }>()

  for (const record of records) {
    if (!options.collections.includes(record.targetCollection)) {
      continue
    }
    if (!req.payload.collections?.[record.targetCollection]?.config) {
      continue
    }
    let id: DocID
    try {
      id = resolveID(req, record.targetCollection, record.targetId)
    } catch {
      continue
    }
    const group = groups.get(record.targetCollection) ?? { ids: [], seen: new Set<string>() }
    if (!group.seen.has(String(id))) {
      group.seen.add(String(id))
      group.ids.push(id)
    }
    groups.set(record.targetCollection, group)
  }

  for (const [collection, group] of groups) {
    const config = req.payload.collections?.[collection]?.config
    if (!config || group.ids.length === 0) {
      continue
    }
    const useAsTitle = config.admin?.useAsTitle || 'id'
    const select: Record<string, true> = useAsTitle === 'id' ? {} : { [useAsTitle]: true }
    const result = await req.payload.find({
      collection,
      depth: 0,
      draft: true,
      limit: group.ids.length,
      overrideAccess: false,
      pagination: false,
      req,
      select,
      user: req.user as Document,
      where: { id: { in: group.ids } },
    })
    for (const rawDoc of result.docs) {
      const doc = rawDoc as unknown as Record<string, unknown>
      const documentId = resolveID(req, collection, doc.id as DocID)
      const rawTitle = useAsTitle === 'id' ? documentId : doc[useAsTitle]
      const title = asText(rawTitle) ?? String(documentId)
      targets.set(targetKey(collection, documentId), { documentId, title })
    }
  }

  return targets
}

const loadScheduledByLabels = async (
  req: PayloadRequest,
  records: ScheduledDraft[],
): Promise<Map<string, null | string>> => {
  const labels = new Map<string, null | string>()
  const groups = new Map<string, { ids: DocID[]; seen: Set<string> }>()

  for (const record of records) {
    const relation = record.scheduledBy
    if (!relation || relation.value === null || relation.value === undefined) {
      continue
    }
    if (!req.payload.collections?.[relation.relationTo]?.config) {
      continue
    }
    let id: DocID
    try {
      id = resolveID(req, relation.relationTo, relation.value)
    } catch {
      continue
    }
    const group = groups.get(relation.relationTo) ?? { ids: [], seen: new Set<string>() }
    if (!group.seen.has(String(id))) {
      group.seen.add(String(id))
      group.ids.push(id)
    }
    groups.set(relation.relationTo, group)
  }

  for (const [collection, group] of groups) {
    const config = req.payload.collections?.[collection]?.config
    if (!config || group.ids.length === 0) {
      continue
    }
    const useAsTitle = config.admin?.useAsTitle || 'email'
    const result = await req.payload.find({
      collection,
      depth: 0,
      limit: group.ids.length,
      overrideAccess: false,
      pagination: false,
      req,
      user: req.user as Document,
      where: { id: { in: group.ids } },
    })
    for (const rawDoc of result.docs) {
      const doc = rawDoc as unknown as Record<string, unknown>
      const documentId = resolveID(req, collection, doc.id as DocID)
      const preferred = useAsTitle === 'id' ? doc.email : (doc[useAsTitle] ?? doc.email)
      labels.set(targetKey(collection, documentId), asText(preferred))
    }
  }

  return labels
}

const canManageTarget = async (args: {
  documentId: DocID
  options: NormalizedOptions
  record: ScheduledDraft
  req: PayloadRequest
}): Promise<boolean> => {
  const { documentId, options, record, req } = args
  try {
    await assertCanSchedule({
      id: documentId,
      collection: record.targetCollection,
      options,
      req,
    })
    return true
  } catch (error) {
    if (
      error instanceof APIError &&
      (error.status === 401 || error.status === 403 || error.status === 404)
    ) {
      return false
    }
    throw error
  }
}

const buildRows = async (args: {
  entries: Array<{ record: ScheduledDraft; target?: TargetInfo }>
  options: NormalizedOptions
  req: PayloadRequest
}): Promise<OverviewRow[]> => {
  const { entries, options, req } = args
  const records = entries.map((entry) => entry.record)
  const labels = await loadScheduledByLabels(req, records)
  const rows: OverviewRow[] = []

  for (const entry of entries) {
    const { record, target } = entry
    const documentId =
      target?.documentId ?? resolveID(req, record.targetCollection, record.targetId)
    const relation = record.scheduledBy
    let scheduledByLabel: null | string = null
    if (relation && relation.value !== null && relation.value !== undefined) {
      try {
        const relationId = resolveID(req, relation.relationTo, relation.value)
        scheduledByLabel = labels.get(targetKey(relation.relationTo, relationId)) ?? null
      } catch {
        scheduledByLabel = null
      }
    }
    const canManage = await canManageTarget({ documentId, options, record, req })
    const publishMs = Date.parse(record.publishAt)
    const overdue =
      record.status === 'scheduled' &&
      Number.isFinite(publishMs) &&
      Date.now() - publishMs > OVERDUE_MS
    rows.push({
      id: record.id,
      canManage,
      collection: record.targetCollection,
      collectionLabel: labelForCollection(req, record.targetCollection),
      documentId,
      error: record.error ?? null,
      overdue,
      publishAt: record.publishAt,
      scheduledByLabel,
      status: record.status,
      timezone: record.timezone ?? null,
      title: target?.title ?? String(documentId),
    })
  }

  return rows
}

const findRowsForList = async (args: {
  collection?: string
  id?: string
  options: NormalizedOptions
  req: PayloadRequest
  statuses: ScheduleStatus[]
}): Promise<ScheduledDraft[]> => {
  const { id, collection, options, req, statuses } = args
  const baseConditions: Where[] = []
  if (collection !== undefined) {
    baseConditions.push({ targetCollection: { equals: collection } })
  }
  if (id !== undefined) {
    baseConditions.push({ targetId: { equals: id } })
  }
  const activeStatuses = statuses.filter((status) => ACTIVE_STATUSES.includes(status))
  const restStatuses = statuses.filter((status) => !ACTIVE_STATUSES.includes(status))

  const query = async (
    statusList: ScheduleStatus[],
    sort: string,
    limit: number,
  ): Promise<ScheduledDraft[]> => {
    if (statusList.length === 0 || limit <= 0) {
      return []
    }
    const where: Where = { and: [...baseConditions, { status: { in: statusList } }] }
    const result = await req.payload.db.find({
      collection: options.slug,
      limit,
      pagination: false,
      req,
      sort,
      where,
    })
    return result.docs.map((row) => asSchedule(row as unknown as Record<string, unknown>))
  }

  const activeRows = await query(activeStatuses, 'publishAt', MAX_ROWS)
  const restRows = await query(restStatuses, '-completedAt', MAX_ROWS - activeRows.length)
  return [...activeRows, ...restRows]
}

const rowForRecord = async (
  req: PayloadRequest,
  options: NormalizedOptions,
  record: ScheduledDraft,
): Promise<OverviewRow> => {
  const documentId = resolveID(req, record.targetCollection, record.targetId)
  const targets = await loadTargetTitles(req, options, [record])
  const target = targets.get(targetKey(record.targetCollection, documentId))
  const [row] = await buildRows({
    entries: [{ record, target }],
    options,
    req,
  })
  if (!row) {
    throw new NotFound(req.t)
  }
  return row
}

const handleList = async (req: PayloadRequest, options: NormalizedOptions): Promise<Response> => {
  requireUser(req)
  const statuses = parseStatuses(readQueryString(req, 'status'))
  const collection = readQueryString(req, 'collection')
  const id = readQueryString(req, 'id')
  if (collection !== undefined && !options.collections.includes(collection)) {
    throw new NotFound(req.t)
  }
  if (id !== undefined) {
    if (collection === undefined) {
      throw badRequest('The id filter requires collection.')
    }
    if (id.trim() === '') {
      throw badRequest('id must not be empty.')
    }
  }
  const page = parsePositiveInt('page', readQueryString(req, 'page'), 1)
  const limit = Math.min(parsePositiveInt('limit', readQueryString(req, 'limit'), 20), 100)

  const records = await findRowsForList({ id, collection, options, req, statuses })
  const targets = await loadTargetTitles(req, options, records)
  const visible: Array<{ record: ScheduledDraft; target: TargetInfo }> = []
  for (const record of records) {
    if (!options.collections.includes(record.targetCollection)) {
      continue
    }
    let documentId: DocID
    try {
      documentId = resolveID(req, record.targetCollection, record.targetId)
    } catch {
      continue
    }
    const target = targets.get(targetKey(record.targetCollection, documentId))
    if (target) {
      visible.push({ record, target })
    }
  }

  const totalDocs = visible.length
  const totalPages = Math.ceil(totalDocs / limit)
  const start = (page - 1) * limit
  const pageEntries = visible.slice(start, start + limit)
  const docs = await buildRows({ entries: pageEntries, options, req })
  const body: Record<string, unknown> = { docs, page, totalDocs, totalPages }

  if (id !== undefined) {
    let canSchedule = false
    try {
      await assertCanSchedule({ id, collection: collection as string, options, req })
      canSchedule = true
    } catch (error) {
      if (!(
        error instanceof APIError &&
        (error.status === 401 || error.status === 403 || error.status === 404)
      )) {
        throw error
      }
    }
    body.canSchedule = canSchedule
  }

  return Response.json(body)
}

const handleSchedule = async (
  req: PayloadRequest,
  options: NormalizedOptions,
): Promise<Response> => {
  requireUser(req)
  const body = await readJsonBody(req)
  const collection = body.collection
  if (typeof collection !== 'string' || collection.trim() === '') {
    throw badRequest('collection must be a non-empty string.')
  }
  const id = parseTargetId(body.id)
  const publishAt = parsePublishAt(body.publishAt)
  const timezone = parseTimezone(body.timezone)

  const record = await scheduleDraft({
    id,
    collection,
    options,
    publishAt,
    req,
    timezone,
  })
  const doc = await rowForRecord(req, options, record)
  return Response.json({ doc })
}

const handlePause = async (req: PayloadRequest, options: NormalizedOptions): Promise<Response> => {
  requireUser(req)
  const scheduleId = readScheduleId(req)
  const record = await pauseSchedule({ options, req, scheduleId })
  const doc = await rowForRecord(req, options, record)
  return Response.json({ doc })
}

const handlePublishNow = async (
  req: PayloadRequest,
  options: NormalizedOptions,
): Promise<Response> => {
  requireUser(req)
  const scheduleId = readScheduleId(req)
  await publishNow({ options, req, scheduleId })
  const record = await findSchedule({ id: scheduleId, slug: options.slug, req })
  if (!record) {
    throw new NotFound(req.t)
  }
  const doc = await rowForRecord(req, options, record)
  return Response.json({ doc })
}

const handleCancel = async (req: PayloadRequest, options: NormalizedOptions): Promise<Response> => {
  requireUser(req)
  const scheduleId = readScheduleId(req)
  const record = await cancelSchedule({ options, req, scheduleId })
  const doc = await rowForRecord(req, options, record)
  return Response.json({ doc })
}

export function scheduleEndpoints(options: NormalizedOptions): Endpoint[] {
  return [
    {
      handler: (req) => handleList(req, options),
      method: 'get',
      path: '/list',
    },
    {
      handler: (req) => handleSchedule(req, options),
      method: 'post',
      path: '/schedule',
    },
    {
      handler: (req) => handlePause(req, options),
      method: 'post',
      path: '/:id/pause',
    },
    {
      handler: (req) => handlePublishNow(req, options),
      method: 'post',
      path: '/:id/publish-now',
    },
    {
      handler: (req) => handleCancel(req, options),
      method: 'post',
      path: '/:id/cancel',
    },
  ]
}
