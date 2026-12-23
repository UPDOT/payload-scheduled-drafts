import type { Config, Endpoint, Payload, PayloadRequest, TypedUser } from 'payload'

import config from '@payload-config'
import { configToSchema } from '@payloadcms/graphql'
import { getTranslation } from '@payloadcms/translations'
import { createLocalReq, getPayload, handleEndpoints } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import type { DocID, NormalizedOptions, OverviewRow, ScheduledDraft } from '../src/types.js'

import { scheduleEndpoints } from '../src/endpoints.js'
import { scheduledDraftsPlugin } from '../src/index.js'
import { normalizeOptions } from '../src/options.js'
import { asSchedule } from '../src/schedule/lock.js'
import { publishNow } from '../src/schedule/publish.js'
import {
  cancelSchedule,
  closeSchedule,
  pauseSchedule,
  scheduleDraft,
} from '../src/schedule/service.js'
import { createRequest } from './helpers/createRequest.js'
import { stopTestDb } from './payload.config.js'

const SLUG = 'scheduled-drafts'
const TASK_SLUG = 'publishScheduledDraft'
const PASSWORD = 'test-password'

type Role = 'admin' | 'editor' | 'viewer'

interface TestUser {
  [key: string]: unknown
  collection: 'users'
  email: string
  id: DocID
  role: Role
}

interface JobRow {
  id: DocID
  input?: {
    revision?: number
    scheduleId?: string
  }
}

interface ApiResult {
  json: Record<string, unknown>
  response: Response
  status: number
}

let payload: Payload
let resolvedConfig: Awaited<typeof config>
let options: NormalizedOptions
let admin: TestUser
let editor: TestUser
let viewer: TestUser
let adminToken: string
let editorToken: string
let viewerToken: string
let counter = 0

const unique = (prefix: string): string => `${prefix}-${Date.now()}-${(counter += 1)}`
const futureIso = (offsetMs = 60 * 60 * 1000): string =>
  new Date(Date.now() + offsetMs).toISOString()

const requestFor = async (user: TestUser): Promise<PayloadRequest> =>
  createLocalReq({ user: user as unknown as TypedUser }, payload)

const createUser = async (role: Role): Promise<TestUser> => {
  const email = `${unique(role)}@example.com`
  const created = await payload.create({
    collection: 'users',
    data: { email, password: PASSWORD, role },
    overrideAccess: true,
  })
  return {
    ...created,
    id: created.id as DocID,
    collection: 'users',
    email,
    role,
  } as TestUser
}

const loginUser = async (user: TestUser): Promise<string> => {
  const result = await payload.login({
    collection: 'users',
    data: { email: user.email, password: PASSWORD },
  })
  if (!result.token) {
    throw new Error(`Could not log in ${user.email}`)
  }
  return result.token
}

const callUrl = async (
  method: string,
  url: string,
  args: {
    body?: unknown
    contentType?: string
    rawBody?: string
    token?: string
  } = {},
): Promise<ApiResult> => {
  const headers = new Headers()
  if (args.token) {
    headers.set('Authorization', `JWT ${args.token}`)
  }
  let body: string | undefined
  if (args.rawBody !== undefined) {
    body = args.rawBody
    headers.set('Content-Type', args.contentType ?? 'application/json')
  } else if (args.body !== undefined) {
    body = JSON.stringify(args.body)
    headers.set('Content-Type', 'application/json')
  }
  const response = await handleEndpoints({
    config,
    request: new Request(url, { body, headers, method }),
  })
  const text = await response.text()
  let json: Record<string, unknown> = {}
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    json = {}
  }
  return { json, response, status: response.status }
}

const api = (
  method: string,
  path: string,
  args?: {
    body?: unknown
    contentType?: string
    rawBody?: string
    token?: string
  },
): Promise<ApiResult> => callUrl(method, `http://localhost:3000/api/${SLUG}${path}`, args)

const rest = (
  method: string,
  path: string,
  args?: { body?: unknown; rawBody?: string; token?: string },
): Promise<ApiResult> => callUrl(method, `http://localhost:3000/api${path}`, args)

const docOf = (result: ApiResult): OverviewRow => result.json.doc as OverviewRow

const docsOf = (result: ApiResult): OverviewRow[] => result.json.docs as OverviewRow[]

const expectError = (result: ApiResult, status: number): void => {
  expect(result.status).toBe(status)
  const errors = result.json.errors
  expect(Array.isArray(errors)).toBe(true)
  const list = errors as Array<{ message?: unknown }>
  expect(list.length).toBeGreaterThan(0)
  expect(typeof list[0]?.message).toBe('string')
  expect((list[0]?.message as string).length).toBeGreaterThan(0)
}

const findScheduleRow = async (id: DocID): Promise<null | ScheduledDraft> => {
  const row = await payload.db.findOne({
    collection: SLUG,
    where: { id: { equals: id } },
  })
  return row ? asSchedule(row as unknown as Record<string, unknown>) : null
}

const jobsForSchedule = async (scheduleId: DocID): Promise<JobRow[]> => {
  const result = await payload.find({
    collection: 'payload-jobs',
    depth: 0,
    limit: 1000,
    overrideAccess: true,
    where: { taskSlug: { equals: TASK_SLUG } },
  })
  return (result.docs as unknown as JobRow[]).filter(
    (job) => String(job.input?.scheduleId) === String(scheduleId),
  )
}

const createDraftPost = async (
  data?: Record<string, unknown>,
): Promise<{ id: DocID; title: string }> => {
  const title = typeof data?.title === 'string' ? data.title : unique('post')
  const post = await payload.create({
    collection: 'posts',
    data: {
      _status: 'draft',
      content: 'body',
      title,
      ...(data ?? {}),
    },
    draft: true,
    overrideAccess: true,
  })
  return { id: post.id as DocID, title }
}

const createDraftPage = async (prefix: string): Promise<{ id: DocID; title: string }> => {
  const title = unique(prefix)
  const page = await payload.create({
    collection: 'pages',
    data: { _status: 'draft', content: 'body', title },
    draft: true,
    overrideAccess: true,
  })
  return { id: page.id as DocID, title }
}

const runScheduleCleanup = async (): Promise<void> => {
  const req = await createLocalReq({}, payload)
  for (const collection of [SLUG, 'payload-jobs']) {
    const found = await payload.db.find({
      collection,
      limit: 1000,
      pagination: false,
      req,
      where: {},
    })
    const ids = found.docs.map((doc) => (doc as unknown as { id: DocID }).id)
    if (ids.length > 0) {
      await payload.db.deleteMany({
        collection,
        req,
        where: { id: { in: ids } },
      })
    }
  }
}

beforeAll(async () => {
  resolvedConfig = await config
  payload = await getPayload({ config })
  options = normalizeOptions({ collections: ['posts', 'pages', 'files'] }, resolvedConfig)
  admin = await createUser('admin')
  editor = await createUser('editor')
  viewer = await createUser('viewer')
  adminToken = await loginUser(admin)
  editorToken = await loginUser(editor)
  viewerToken = await loginUser(viewer)
})

beforeEach(async () => {
  await runScheduleCleanup()
})

afterAll(async () => {
  try {
    await payload?.destroy()
  } finally {
    await stopTestDb()
  }
})

const scheduleWithToken = (postId: DocID, token = editorToken, publishAt = futureIso()) =>
  api('POST', '/schedule', {
    body: { id: postId, collection: 'posts', publishAt },
    token,
  })

describe('scheduled draft endpoints', () => {
  test('the whole flow stores each state', async () => {
    const post = await createDraftPost()
    const firstPublishAt = futureIso()

    const scheduled = await api('POST', '/schedule', {
      body: {
        id: post.id,
        collection: 'posts',
        publishAt: firstPublishAt,
        timezone: 'Asia/Kolkata',
      },
      token: editorToken,
    })
    expect(scheduled.status).toBe(200)
    const scheduleDoc = docOf(scheduled)
    expect(scheduleDoc).toMatchObject({
      canManage: true,
      collection: 'posts',
      collectionLabel: 'Post',
      documentId: post.id,
      error: null,
      overdue: false,
      scheduledByLabel: editor.email,
      status: 'scheduled',
      timezone: 'Asia/Kolkata',
      title: post.title,
    })
    expect(scheduleDoc.collectionLabel).toBe(
      getTranslation(payload.collections.posts.config.labels.singular, {
        fallbackLng: 'en',
        language: 'en',
        t: ((key: string) => key) as never,
      } as never),
    )
    const scheduleId = scheduleDoc.id

    const storedScheduled = await findScheduleRow(scheduleId)
    expect(storedScheduled).toMatchObject({
      activeKey: `posts:${String(post.id)}`,
      revision: 1,
      status: 'scheduled',
      targetCollection: 'posts',
      targetId: String(post.id),
      timezone: 'Asia/Kolkata',
    })
    expect(new Date(storedScheduled?.publishAt as string).toISOString()).toBe(firstPublishAt)
    expect(await jobsForSchedule(scheduleId)).toHaveLength(1)

    const listed = await api('GET', `/list?collection=posts&id=${String(post.id)}`, {
      token: editorToken,
    })
    expect(listed.status).toBe(200)
    expect(listed.json.totalDocs).toBe(1)
    expect(listed.json.totalPages).toBe(1)
    expect(listed.json.page).toBe(1)
    expect(docsOf(listed)).toEqual([
      expect.objectContaining({
        id: scheduleId,
        canManage: true,
        collection: 'posts',
        documentId: post.id,
        overdue: false,
        scheduledByLabel: editor.email,
        status: 'scheduled',
        title: post.title,
      }),
    ])

    const paused = await api('POST', `/${String(scheduleId)}/pause`, {
      token: editorToken,
    })
    expect(paused.status).toBe(200)
    expect(docOf(paused)).toMatchObject({ id: scheduleId, status: 'paused' })
    const storedPaused = await findScheduleRow(scheduleId)
    expect(storedPaused).toMatchObject({
      jobId: null,
      revision: 2,
      status: 'paused',
    })
    expect(await jobsForSchedule(scheduleId)).toHaveLength(0)

    const secondPublishAt = futureIso(2 * 60 * 60 * 1000)
    const rescheduled = await api('POST', '/schedule', {
      body: {
        id: post.id,
        collection: 'posts',
        publishAt: secondPublishAt,
      },
      token: editorToken,
    })
    expect(rescheduled.status).toBe(200)
    expect(docOf(rescheduled)).toMatchObject({
      id: scheduleId,
      status: 'scheduled',
      timezone: null,
    })
    const storedRescheduled = await findScheduleRow(scheduleId)
    expect(storedRescheduled).toMatchObject({
      id: scheduleId,
      activeKey: `posts:${String(post.id)}`,
      jobId: expect.any(String),
      revision: 3,
      status: 'scheduled',
      timezone: null,
    })
    expect(new Date(storedRescheduled?.publishAt as string).toISOString()).toBe(secondPublishAt)
    expect(await jobsForSchedule(scheduleId)).toHaveLength(1)

    const published = await api('POST', `/${String(scheduleId)}/publish-now`, {
      token: editorToken,
    })
    expect(published.status).toBe(200)
    expect(docOf(published)).toMatchObject({ id: scheduleId, status: 'published' })
    const storedPublished = await findScheduleRow(scheduleId)
    expect(storedPublished).toMatchObject({
      activeKey: `done:${String(scheduleId)}`,
      jobId: null,
      status: 'published',
    })
    expect(storedPublished?.completedAt).toBeTruthy()
    expect(await jobsForSchedule(scheduleId)).toHaveLength(0)
    const livePost = await payload.findByID({
      id: post.id,
      collection: 'posts',
      depth: 0,
      overrideAccess: true,
    })
    expect(livePost).toMatchObject({ _status: 'published', title: post.title })

    const secondPost = await createDraftPost()
    const secondSchedule = await scheduleWithToken(secondPost.id)
    expect(secondSchedule.status).toBe(200)
    const secondScheduleId = docOf(secondSchedule).id
    const cancelled = await api('POST', `/${String(secondScheduleId)}/cancel`, {
      token: editorToken,
    })
    expect(cancelled.status).toBe(200)
    expect(docOf(cancelled)).toMatchObject({ id: secondScheduleId, status: 'cancelled' })
    const storedCancelled = await findScheduleRow(secondScheduleId)
    expect(storedCancelled).toMatchObject({
      activeKey: `done:${String(secondScheduleId)}`,
      jobId: null,
      status: 'cancelled',
    })
    expect(storedCancelled?.completedAt).toBeTruthy()
    expect(await jobsForSchedule(secondScheduleId)).toHaveLength(0)
    const stillDraft = await payload.findByID({
      id: secondPost.id,
      collection: 'posts',
      depth: 0,
      draft: true,
      overrideAccess: true,
    })
    expect(stillDraft._status).toBe('draft')
  })

  test('requires a signed-in user and publish permission', async () => {
    const post = await createDraftPost()
    const catalog = [
      { body: undefined, method: 'GET', path: '/list' },
      {
        body: { id: post.id, collection: 'posts', publishAt: futureIso() },
        method: 'POST',
        path: '/schedule',
      },
      { body: undefined, method: 'POST', path: '/1/pause' },
      { body: undefined, method: 'POST', path: '/1/publish-now' },
      { body: undefined, method: 'POST', path: '/1/cancel' },
    ] as const

    for (const item of catalog) {
      const result = await api(item.method, item.path, { body: item.body })
      expectError(result, 401)
    }

    const scheduled = await scheduleWithToken(post.id)
    expect(scheduled.status).toBe(200)
    const scheduleId = docOf(scheduled).id
    const untouchedPost = await createDraftPost()

    expectError(await scheduleWithToken(untouchedPost.id, viewerToken), 403)
    expectError(await api('POST', `/${String(scheduleId)}/pause`, { token: viewerToken }), 403)
    expectError(
      await api('POST', `/${String(scheduleId)}/publish-now`, { token: viewerToken }),
      403,
    )
    expectError(await api('POST', `/${String(scheduleId)}/cancel`, { token: viewerToken }), 403)

    expect(await findScheduleRow(scheduleId)).toMatchObject({
      activeKey: `posts:${String(post.id)}`,
      status: 'scheduled',
    })
    expect(await jobsForSchedule(scheduleId)).toHaveLength(1)
    const live = await payload.findByID({
      id: post.id,
      collection: 'posts',
      depth: 0,
      overrideAccess: true,
    })
    expect(live._status).not.toBe('published')
    const untouchedRows = await payload.db.find({
      collection: SLUG,
      limit: 100,
      pagination: false,
      where: { targetId: { equals: String(untouchedPost.id) } },
    })
    expect(untouchedRows.docs).toHaveLength(0)
  })

  test('returns 403 when access.schedule refuses, through the endpoint handlers', async () => {
    const blockedOptions: NormalizedOptions = {
      ...options,
      access: { schedule: () => false },
    }
    const endpoints = scheduleEndpoints(blockedOptions)

    const scheduleHandler = endpoints.find(
      (endpoint) => endpoint.method === 'post' && endpoint.path === '/schedule',
    )?.handler
    expect(scheduleHandler).toBeDefined()
    const post = await createDraftPost()
    const scheduleReq = await createRequest(config, `http://localhost:3000/api/${SLUG}/schedule`, {
      body: JSON.stringify({
        id: post.id,
        collection: 'posts',
        publishAt: futureIso(),
      }),
      headers: {
        Authorization: `JWT ${editorToken}`,
        'Content-Type': 'application/json',
      },
      method: 'POST',
    })
    await expect(scheduleHandler!(scheduleReq)).rejects.toMatchObject({
      message: expect.any(String),
      status: 403,
    })
    const rowsAfterSchedule = await payload.db.find({
      collection: SLUG,
      limit: 100,
      pagination: false,
      where: { targetId: { equals: String(post.id) } },
    })
    expect(rowsAfterSchedule.docs).toHaveLength(0)

    const scheduled = await scheduleWithToken(post.id)
    expect(scheduled.status).toBe(200)
    const scheduleId = docOf(scheduled).id

    const mutations = [
      { path: '/:id/pause', url: `/${String(scheduleId)}/pause` },
      { path: '/:id/publish-now', url: `/${String(scheduleId)}/publish-now` },
      { path: '/:id/cancel', url: `/${String(scheduleId)}/cancel` },
    ]
    for (const item of mutations) {
      const handler = endpoints.find(
        (endpoint) => endpoint.method === 'post' && endpoint.path === item.path,
      )?.handler
      expect(handler).toBeDefined()
      const req = await createRequest(config, `http://localhost:3000/api/${SLUG}${item.url}`, {
        headers: { Authorization: `JWT ${editorToken}` },
        method: 'POST',
      })
      req.routeParams = { id: String(scheduleId) }
      await expect(handler!(req)).rejects.toMatchObject({
        message: expect.any(String),
        status: 403,
      })
    }

    expect(await findScheduleRow(scheduleId)).toMatchObject({
      activeKey: `posts:${String(post.id)}`,
      status: 'scheduled',
    })
    expect(await jobsForSchedule(scheduleId)).toHaveLength(1)
  })

  test('hides unreadable documents from the list and from its counts', async () => {
    const secret = await createDraftPost({ title: `secret-${unique('limited')}` })
    const visibleOne = await createDraftPost({ title: unique('public-one') })
    const visibleTwo = await createDraftPost({ title: unique('public-two') })

    expect((await scheduleWithToken(secret.id, editorToken, futureIso(5 * 60 * 1000))).status).toBe(
      200,
    )
    expect(
      (await scheduleWithToken(visibleOne.id, editorToken, futureIso(10 * 60 * 1000))).status,
    ).toBe(200)
    expect(
      (await scheduleWithToken(visibleTwo.id, editorToken, futureIso(20 * 60 * 1000))).status,
    ).toBe(200)
    const secretRow = await payload.db.find({
      collection: SLUG,
      limit: 10,
      pagination: false,
      where: { targetId: { equals: String(secret.id) } },
    })

    const editorList = await api('GET', '/list?collection=posts&status=scheduled&limit=2', {
      token: editorToken,
    })
    expect(editorList.status).toBe(200)
    expect(editorList.json.totalDocs).toBe(2)
    expect(editorList.json.totalPages).toBe(1)
    expect(docsOf(editorList)).toHaveLength(2)
    expect(docsOf(editorList).some((row) => String(row.documentId) === String(secret.id))).toBe(
      false,
    )

    const editorSecretFilter = await api(
      'GET',
      `/list?collection=posts&id=${String(secret.id)}&status=scheduled`,
      { token: editorToken },
    )
    expect(editorSecretFilter.status).toBe(200)
    expect(editorSecretFilter.json.totalDocs).toBe(0)
    expect(editorSecretFilter.json.totalPages).toBe(0)
    expect(docsOf(editorSecretFilter)).toHaveLength(0)

    const adminList = await api('GET', '/list?collection=posts&status=scheduled&limit=2', {
      token: adminToken,
    })
    expect(adminList.status).toBe(200)
    expect(adminList.json.totalDocs).toBe(3)
    expect(adminList.json.totalPages).toBe(2)
    expect(docsOf(adminList)).toHaveLength(2)
    expect(docsOf(adminList)[0]?.title).toBe(secret.title)

    const adminSecretFilter = await api(
      'GET',
      `/list?collection=posts&id=${String(secret.id)}&status=scheduled`,
      { token: adminToken },
    )
    expect(adminSecretFilter.status).toBe(200)
    expect(adminSecretFilter.json.totalDocs).toBe(1)
    expect(docsOf(adminSecretFilter)[0]?.documentId).toBe(secret.id)
    expect(docsOf(adminSecretFilter)[0]?.title).toBe(secret.title)
    expect(secretRow.docs).toHaveLength(1)
  })

  test('skips rows whose targetId cannot be resolved', async () => {
    const good = await createDraftPost()
    const broken = await createDraftPost()
    expect((await scheduleWithToken(good.id)).status).toBe(200)
    const brokenSchedule = await scheduleWithToken(broken.id)
    expect(brokenSchedule.status).toBe(200)
    const brokenRow = await findScheduleRow(docOf(brokenSchedule).id)
    if (!brokenRow) {
      throw new Error('missing schedule row')
    }
    await payload.db.updateOne({
      id: brokenRow.id,
      collection: SLUG,
      data: { targetId: 'broken' },
    })

    const list = await api('GET', '/list?collection=posts&status=scheduled&limit=100', {
      token: editorToken,
    })
    expect(list.status).toBe(200)
    expect(list.json.totalDocs).toBe(1)
    expect(docsOf(list).map((row) => row.documentId)).toEqual([good.id])
  })

  test('adds canSchedule to list responses filtered by collection and id only', async () => {
    const post = await createDraftPost()
    const statuses = 'scheduled,paused,failed,published,cancelled'
    const editorResult = await api(
      'GET',
      `/list?collection=posts&id=${String(post.id)}&limit=1&status=${statuses}`,
      { token: editorToken },
    )
    expect(editorResult.status).toBe(200)
    expect(editorResult.json.canSchedule).toBe(true)
    expect(docsOf(editorResult)).toHaveLength(0)

    const viewerResult = await api(
      'GET',
      `/list?collection=posts&id=${String(post.id)}&limit=1&status=${statuses}`,
      { token: viewerToken },
    )
    expect(viewerResult.status).toBe(200)
    expect(viewerResult.json.canSchedule).toBe(false)

    if (payload.db.name !== 'mongoose') {
      const missingResult = await api(
        'GET',
        `/list?collection=posts&id=broken&limit=1&status=${statuses}`,
        { token: editorToken },
      )
      expect(missingResult.status).toBe(200)
      expect(missingResult.json.canSchedule).toBe(false)
    }

    const withoutId = await api('GET', '/list?collection=posts', { token: editorToken })
    expect(withoutId.status).toBe(200)
    expect(Object.hasOwn(withoutId.json, 'canSchedule')).toBe(false)
  })

  test('rejects bad input with 400 and unknown records with 404', async () => {
    const post = await createDraftPost()
    const publishAt = futureIso()

    expectError(await api('GET', '/list?collection=notes', { token: editorToken }), 404)
    expectError(await api('GET', '/list?collection=missing', { token: editorToken }), 404)
    expectError(
      await api('POST', '/schedule', {
        body: { id: post.id, collection: 'notes', publishAt },
        token: editorToken,
      }),
      404,
    )
    expectError(
      await api('POST', '/schedule', {
        body: { id: post.id, collection: 'missing', publishAt },
        token: editorToken,
      }),
      404,
    )
    expectError(
      await api('POST', '/schedule', {
        body: { id: '999999999', collection: 'posts', publishAt },
        token: editorToken,
      }),
      404,
    )
    expectError(await api('POST', '/999999999/pause', { token: editorToken }), 404)
    expectError(await api('POST', '/999999999/publish-now', { token: editorToken }), 404)
    expectError(await api('POST', '/999999999/cancel', { token: editorToken }), 404)

    expectError(
      await api('POST', '/schedule', {
        rawBody: '{"collection":',
        token: editorToken,
      }),
      400,
    )
    expectError(
      await api('POST', '/schedule', {
        rawBody: '[]',
        token: editorToken,
      }),
      400,
    )
    expectError(
      await api('POST', '/schedule', {
        rawBody: 'null',
        token: editorToken,
      }),
      400,
    )

    const missingBodies: Array<Record<string, unknown>> = [
      {},
      { collection: 'posts' },
      { id: post.id, collection: 'posts' },
      { collection: 'posts', publishAt },
      { id: post.id, publishAt },
    ]
    for (const body of missingBodies) {
      expectError(await api('POST', '/schedule', { body, token: editorToken }), 400)
    }

    const wrongTypeBodies: Array<Record<string, unknown>> = [
      { id: post.id, collection: 42, publishAt },
      { id: true, collection: 'posts', publishAt },
      { id: { value: post.id }, collection: 'posts', publishAt },
      { id: post.id, collection: 'posts', publishAt: 123 },
      { id: post.id, collection: 'posts', publishAt, timezone: 42 },
    ]
    for (const body of wrongTypeBodies) {
      expectError(await api('POST', '/schedule', { body, token: editorToken }), 400)
    }

    expectError(
      await api('POST', '/schedule', {
        body: { id: post.id, collection: 'posts', publishAt: '2099-01-01T09:00:00' },
        token: editorToken,
      }),
      400,
    )
    const pastResult = await api('POST', '/schedule', {
      body: {
        id: post.id,
        collection: 'posts',
        publishAt: new Date(Date.now() - 60_000).toISOString(),
      },
      token: editorToken,
    })
    expectError(pastResult, 400)
    expect((pastResult.json.errors as Array<{ message?: string }>)[0]?.message).toBe(
      'Choose a time in the future.',
    )
    expectError(
      await api('POST', '/schedule', {
        body: {
          id: post.id,
          collection: 'posts',
          publishAt: '2099-01-01T09:00:00Z',
          timezone: 'Mars/Olympus',
        },
        token: editorToken,
      }),
      400,
    )
    expectError(await api('GET', '/list?status=unknown', { token: editorToken }), 400)
    expectError(await api('GET', `/list?id=${String(post.id)}`, { token: editorToken }), 400)

    const all = await payload.find({
      collection: SLUG,
      depth: 0,
      limit: 1000,
      overrideAccess: true,
    })
    expect(all.totalDocs).toBe(0)
  })

  test('direct REST calls to the collection are refused and GraphQL has no schema type', async () => {
    const post = await createDraftPost()
    const scheduled = await scheduleWithToken(post.id)
    expect(scheduled.status).toBe(200)
    const scheduleId = docOf(scheduled).id

    const attempts = [
      await rest('GET', `/${SLUG}`, { token: adminToken }),
      await rest('GET', `/${SLUG}/${String(scheduleId)}`, { token: adminToken }),
      await rest('POST', `/${SLUG}`, {
        body: { activeKey: 'x', publishAt: futureIso(), revision: 1, status: 'scheduled' },
        token: adminToken,
      }),
      await rest('PATCH', `/${SLUG}/${String(scheduleId)}`, {
        body: { status: 'paused' },
        token: adminToken,
      }),
      await rest('DELETE', `/${SLUG}/${String(scheduleId)}`, { token: adminToken }),
    ]
    for (const attempt of attempts) {
      expect(attempt.status).toBe(403)
    }
    expect(await findScheduleRow(scheduleId)).toMatchObject({ status: 'scheduled' })

    const list = await rest('GET', `/${SLUG}/list`, { token: adminToken })
    expect(list.status).toBe(200)
    expect(Array.isArray(list.json.docs)).toBe(true)
    expect(docsOf(list)).toHaveLength(1)

    const collectionConfig = resolvedConfig.collections.find((item) => item.slug === SLUG)
    expect(collectionConfig?.graphQL).toBe(false)
    const { schema } = configToSchema(resolvedConfig)
    const typeNames = Object.keys(schema.getTypeMap())
    expect(typeNames.some((name) => /scheduled.?draft/i.test(name))).toBe(false)
    const queryFields = Object.keys(schema.getQueryType()?.getFields() ?? {})
    const mutationFields = Object.keys(schema.getMutationType()?.getFields() ?? {})
    expect(queryFields.some((name) => /scheduled/i.test(name))).toBe(false)
    expect(mutationFields.some((name) => /scheduled/i.test(name))).toBe(false)
  })

  test('paginates and sorts visible rows, filters statuses, marks overdue rows and keeps failed errors', async () => {
    const now = Date.now()
    const schedulePage = async (
      prefix: string,
      publishAt: Date,
    ): Promise<{ page: { id: DocID; title: string }; row: ScheduledDraft }> => {
      const page = await createDraftPage(prefix)
      const row = await scheduleDraft({
        id: page.id,
        collection: 'pages',
        options,
        publishAt,
        req: await requestFor(editor),
      })
      return { page, row }
    }

    const overdue = await schedulePage('overdue', new Date(now + 60 * 60 * 1000))
    await payload.db.updateOne({
      id: overdue.row.id,
      collection: SLUG,
      data: { publishAt: new Date(now - 10 * 60 * 1000).toISOString() },
    })
    const recent = await schedulePage('recent', new Date(now + 60 * 60 * 1000))
    await payload.db.updateOne({
      id: recent.row.id,
      collection: SLUG,
      data: { publishAt: new Date(now - 2 * 60 * 1000).toISOString() },
    })
    const paused = await schedulePage('paused', new Date(now + 5 * 60 * 1000))
    await pauseSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: paused.row.id,
    })
    const scheduledB = await schedulePage('sched-b', new Date(now + 10 * 60 * 1000))
    const scheduledC = await schedulePage('sched-c', new Date(now + 20 * 60 * 1000))
    const scheduledA = await schedulePage('sched-a', new Date(now + 30 * 60 * 1000))

    const cancelled = await schedulePage('cancelled', new Date(now + 60 * 60 * 1000))
    await cancelSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: cancelled.row.id,
    })
    await payload.db.updateOne({
      id: cancelled.row.id,
      collection: SLUG,
      data: { completedAt: new Date(now - 3 * 60 * 60 * 1000).toISOString() },
    })

    const published = await schedulePage('published', new Date(now + 60 * 60 * 1000))
    await publishNow({
      options,
      req: await requestFor(editor),
      scheduleId: published.row.id,
    })
    await payload.db.updateOne({
      id: published.row.id,
      collection: SLUG,
      data: { completedAt: new Date(now - 1 * 60 * 60 * 1000).toISOString() },
    })

    const failed = await schedulePage('failed', new Date(now + 60 * 60 * 1000))
    await closeSchedule({
      id: failed.row.id,
      slug: SLUG,
      error: 'Title is required',
      req: await requestFor(editor),
      status: 'failed',
    })
    await payload.db.updateOne({
      id: failed.row.id,
      collection: SLUG,
      data: { completedAt: new Date(now - 2 * 60 * 60 * 1000).toISOString() },
    })

    const allStatuses =
      '/list?collection=pages&status=scheduled,paused,published,failed,cancelled&limit=100'
    const all = await api('GET', allStatuses, { token: editorToken })
    expect(all.status).toBe(200)
    expect(all.json.totalDocs).toBe(9)
    expect(all.json.totalPages).toBe(1)
    expect(all.json.page).toBe(1)
    const allDocs = docsOf(all)
    expect(allDocs.map((row) => row.id)).toEqual([
      overdue.row.id,
      recent.row.id,
      paused.row.id,
      scheduledB.row.id,
      scheduledC.row.id,
      scheduledA.row.id,
      published.row.id,
      failed.row.id,
      cancelled.row.id,
    ])
    const byId = new Map(allDocs.map((row) => [String(row.id), row]))
    expect(byId.get(String(overdue.row.id))).toMatchObject({
      canManage: true,
      collection: 'pages',
      collectionLabel: 'Page',
      documentId: overdue.page.id,
      error: null,
      overdue: true,
      scheduledByLabel: editor.email,
      status: 'scheduled',
      timezone: null,
      title: overdue.page.title,
    })
    expect(byId.get(String(recent.row.id))?.overdue).toBe(false)
    expect(byId.get(String(paused.row.id))?.overdue).toBe(false)
    expect(byId.get(String(failed.row.id))).toMatchObject({
      error: 'Title is required',
      overdue: false,
      status: 'failed',
    })
    expect(byId.get(String(published.row.id))).toMatchObject({ error: null, status: 'published' })

    const defaultList = await api('GET', '/list?collection=pages&limit=100', {
      token: editorToken,
    })
    expect(defaultList.status).toBe(200)
    expect(defaultList.json.totalDocs).toBe(7)
    expect(docsOf(defaultList).map((row) => row.id)).toEqual([
      overdue.row.id,
      recent.row.id,
      paused.row.id,
      scheduledB.row.id,
      scheduledC.row.id,
      scheduledA.row.id,
      failed.row.id,
    ])

    const failedList = await api('GET', '/list?collection=pages&status=failed', {
      token: editorToken,
    })
    expect(failedList.status).toBe(200)
    expect(failedList.json.totalDocs).toBe(1)
    expect(docsOf(failedList)).toEqual([
      expect.objectContaining({
        id: failed.row.id,
        error: 'Title is required',
        status: 'failed',
      }),
    ])

    const pausedList = await api('GET', '/list?collection=pages&status=paused', {
      token: editorToken,
    })
    expect(pausedList.status).toBe(200)
    expect(docsOf(pausedList).map((row) => row.id)).toEqual([paused.row.id])

    const scheduledList = await api('GET', '/list?collection=pages&status=scheduled', {
      token: editorToken,
    })
    expect(scheduledList.status).toBe(200)
    expect(scheduledList.json.totalDocs).toBe(5)
    expect(docsOf(scheduledList).map((row) => row.id)).toEqual([
      overdue.row.id,
      recent.row.id,
      scheduledB.row.id,
      scheduledC.row.id,
      scheduledA.row.id,
    ])
    expect(docsOf(scheduledList).map((row) => row.overdue)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ])

    const pageOne = await api('GET', `${allStatuses.replace('limit=100', 'limit=2&page=1')}`, {
      token: editorToken,
    })
    expect(pageOne.status).toBe(200)
    expect(pageOne.json.totalDocs).toBe(9)
    expect(pageOne.json.totalPages).toBe(5)
    expect(docsOf(pageOne).map((row) => row.id)).toEqual([overdue.row.id, recent.row.id])

    const pageThree = await api('GET', `${allStatuses.replace('limit=100', 'limit=2&page=3')}`, {
      token: editorToken,
    })
    expect(pageThree.status).toBe(200)
    expect(docsOf(pageThree).map((row) => row.id)).toEqual([scheduledC.row.id, scheduledA.row.id])

    const pageFour = await api('GET', `${allStatuses.replace('limit=100', 'limit=2&page=4')}`, {
      token: editorToken,
    })
    expect(pageFour.status).toBe(200)
    expect(docsOf(pageFour).map((row) => row.id)).toEqual([published.row.id, failed.row.id])

    const pageFive = await api('GET', `${allStatuses.replace('limit=100', 'limit=2&page=5')}`, {
      token: editorToken,
    })
    expect(pageFive.status).toBe(200)
    expect(docsOf(pageFive).map((row) => row.id)).toEqual([cancelled.row.id])
  })

  test('a custom slug option moves the collection endpoints', () => {
    const base = {
      collections: [
        { slug: 'posts', fields: [], versions: { drafts: true } },
        { slug: 'users', auth: true, fields: [] },
      ],
    } as unknown as Config
    const out = scheduledDraftsPlugin({ slug: 'plans', collections: ['posts'] })(base) as Config
    const plans = out.collections?.find((collection) => collection.slug === 'plans')
    expect(plans).toBeDefined()
    expect(out.collections?.some((collection) => collection.slug === SLUG)).toBe(false)
    expect(plans?.graphQL).toBe(false)
    expect(Array.isArray(plans?.endpoints)).toBe(true)
    const endpoints = plans?.endpoints as Endpoint[]
    expect(endpoints.map((endpoint) => `${endpoint.method} ${endpoint.path}`)).toEqual(
      expect.arrayContaining([
        'get /list',
        'post /schedule',
        'post /:id/pause',
        'post /:id/publish-now',
        'post /:id/cancel',
      ]),
    )
    expect(out.endpoints).toBeUndefined()
  })
})
