import type { Payload, PayloadRequest, TypedUser, Where } from 'payload'

import config from '@payload-config'
import { createLocalReq, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import type { DocID, NormalizedOptions, ScheduledDraft } from '../src/types.js'

import {
  cancelSchedule as publicCancelSchedule,
  getActiveSchedule as publicGetActiveSchedule,
  pauseSchedule as publicPauseSchedule,
  publishNow as publicPublishNow,
  scheduleDraft as publicScheduleDraft,
} from '../src/index.js'
import { normalizeOptions } from '../src/options.js'
import { inTransaction, setSqliteTransactionWaitTimeout } from '../src/schedule/lock.js'
import { assertCanSchedule } from '../src/schedule/permissions.js'
import {
  cancelSchedule,
  getActiveSchedule,
  pauseSchedule,
  scheduleDraft,
} from '../src/schedule/service.js'
import { validateForPublish } from '../src/schedule/validate.js'
import { stopTestDb } from './payload.config.js'

const SLUG = 'scheduled-drafts'

type Role = 'admin' | 'editor' | 'viewer'

type TestUser = {
  [key: string]: unknown
  collection: 'users'
  id: DocID
  role: Role
}

interface JobRow {
  id: DocID
  input?: {
    revision?: number
    scheduleId?: string
  }
  processing?: boolean
  taskSlug?: string
  waitUntil?: string
}

interface VersionRow {
  id: DocID
  updatedAt: string
}

let payload: Payload
let options: NormalizedOptions
let admin: TestUser
let editor: TestUser
let viewer: TestUser
let counter = 0

const futureDate = (offset = 60 * 60 * 1000): Date => new Date(Date.now() + offset)
const unique = (prefix: string): string => `${prefix}-${Date.now()}-${(counter += 1)}`

const createUser = async (role: Role): Promise<TestUser> => {
  const created = await payload.create({
    collection: 'users',
    data: { email: `${unique(role)}@example.com`, password: 'test-password', role },
  })
  return { ...created, id: created.id as DocID, collection: 'users', role } as TestUser
}

const requestFor = async (user: null | TestUser): Promise<PayloadRequest> =>
  createLocalReq({ user: user ? (user as unknown as TypedUser) : undefined }, payload)

const createDraftPost = async (data?: Record<string, unknown>): Promise<DocID> => {
  const post = await payload.create({
    collection: 'posts',
    data: {
      _status: 'draft',
      ...(data ?? { content: 'body', title: unique('post') }),
    },
    draft: true,
  })
  return post.id as DocID
}

const latestVersionFor = async (collection: string, id: DocID): Promise<VersionRow> => {
  const { docs } = await payload.findVersions({
    collection,
    limit: 1,
    pagination: false,
    sort: '-updatedAt',
    where: { parent: { equals: id } },
  })
  const latest = docs[0]
  if (!latest) {
    throw new Error(`No version for ${collection}:${String(id)}`)
  }
  return latest as unknown as VersionRow
}

const findSchedules = async (where: Where): Promise<ScheduledDraft[]> => {
  const result = await payload.find({
    collection: SLUG,
    depth: 0,
    limit: 100,
    overrideAccess: true,
    where,
  })
  return result.docs as unknown as ScheduledDraft[]
}

const schedulesFor = async (collection: string, id: DocID): Promise<ScheduledDraft[]> =>
  findSchedules({
    and: [{ targetCollection: { equals: collection } }, { targetId: { equals: String(id) } }],
  })

const findScheduleById = async (id: DocID): Promise<null | ScheduledDraft> => {
  const rows = await findSchedules({ id: { equals: id } })
  return rows[0] ?? null
}

const allPublishJobs = async (): Promise<JobRow[]> => {
  const result = await payload.find({
    collection: 'payload-jobs',
    depth: 0,
    limit: 1000,
    overrideAccess: true,
    where: { taskSlug: { equals: 'publishScheduledDraft' } },
  })
  return result.docs as unknown as JobRow[]
}

const jobsForSchedule = async (scheduleId: DocID): Promise<JobRow[]> =>
  (await allPublishJobs()).filter((job) => String(job.input?.scheduleId) === String(scheduleId))

const schedulePost = async (args: {
  id: DocID
  options?: NormalizedOptions
  publishAt?: Date | string
  timezone?: string
  user?: null | TestUser
}): Promise<ScheduledDraft> => {
  const req = await requestFor(args.user === undefined ? editor : args.user)
  return scheduleDraft({
    id: args.id,
    collection: 'posts',
    options: args.options ?? options,
    publishAt: args.publishAt ?? futureDate(),
    req,
    timezone: args.timezone,
  })
}

beforeAll(async () => {
  const resolvedConfig = await config
  payload = await getPayload({ config })
  options = normalizeOptions({ collections: ['posts', 'pages', 'files'] }, resolvedConfig)
  admin = await createUser('admin')
  editor = await createUser('editor')
  viewer = await createUser('viewer')
})

afterAll(async () => {
  try {
    await payload?.destroy()
  } finally {
    await stopTestDb()
  }
})

describe('scheduleDraft', () => {
  test('stores the schedule and queues the job at publishAt', async () => {
    const postId = await createDraftPost()
    const latest = await latestVersionFor('posts', postId)
    const publishAt = futureDate()

    const schedule = await schedulePost({
      id: postId,
      publishAt,
      timezone: 'Asia/Kolkata',
    })

    expect(schedule).toMatchObject({
      activeKey: `posts:${String(postId)}`,
      revision: 1,
      status: 'scheduled',
      targetCollection: 'posts',
      targetId: String(postId),
      timezone: 'Asia/Kolkata',
    })
    expect(new Date(schedule.publishAt).toISOString()).toBe(publishAt.toISOString())
    expect(schedule.versionId).toBe(String(latest.id))
    expect(schedule.versionUpdatedAt).toBe(latest.updatedAt)
    expect(schedule.scheduledBy).toMatchObject({ relationTo: 'users' })
    expect(String(schedule.scheduledBy?.value)).toBe(String(editor.id))

    const stored = await findScheduleById(schedule.id)
    expect(stored).toMatchObject({
      activeKey: `posts:${String(postId)}`,
      revision: 1,
      status: 'scheduled',
      versionId: String(latest.id),
    })
    expect(new Date(stored?.publishAt as string).toISOString()).toBe(publishAt.toISOString())

    const jobs = await jobsForSchedule(schedule.id)
    expect(jobs).toHaveLength(1)
    expect(new Date(jobs[0].waitUntil as string).toISOString()).toBe(publishAt.toISOString())
    expect(jobs[0].input).toEqual({ revision: 1, scheduleId: String(schedule.id) })
    expect(String(schedule.jobId)).toBe(String(jobs[0].id))
  })

  test('rejects past and invalid dates with 400 and stores nothing', async () => {
    const postId = await createDraftPost()
    const beforeJobs = (await allPublishJobs()).length

    await expect(
      schedulePost({ id: postId, publishAt: new Date(Date.now() - 1000) }),
    ).rejects.toMatchObject({ status: 400 })
    await expect(schedulePost({ id: postId, publishAt: 'not-a-date' })).rejects.toMatchObject({
      status: 400,
    })
    await expect(
      schedulePost({ id: postId, publishAt: new Date('invalid') }),
    ).rejects.toMatchObject({ status: 400 })

    expect(await schedulesFor('posts', postId)).toHaveLength(0)
    expect((await allPublishJobs()).length).toBe(beforeJobs)
  })

  test('stores an offset date as the same instant in UTC', async () => {
    const postId = await createDraftPost()
    const input = '2099-01-02T09:15:30+05:30'
    const expected = new Date(input).toISOString()

    const schedule = await schedulePost({ id: postId, publishAt: input })
    expect(new Date(schedule.publishAt).toISOString()).toBe(expected)

    const stored = await findScheduleById(schedule.id)
    expect(new Date(stored?.publishAt as string).toISOString()).toBe(expected)

    const jobs = await jobsForSchedule(schedule.id)
    expect(jobs).toHaveLength(1)
    expect(new Date(jobs[0].waitUntil as string).toISOString()).toBe(expected)
  })

  test('rejects an invalid timezone with 400', async () => {
    const postId = await createDraftPost()

    await expect(schedulePost({ id: postId, timezone: 'Mars/Olympus' })).rejects.toMatchObject({
      status: 400,
    })

    expect(await schedulesFor('posts', postId)).toHaveLength(0)
  })

  test('rejects a trashed document', async () => {
    const postId = await createDraftPost()
    await payload.update({
      id: postId,
      collection: 'posts',
      data: { deletedAt: new Date().toISOString() },
      draft: true,
    })
    const { docs } = await payload.db.findVersions({
      collection: 'posts',
      limit: 1,
      pagination: false,
      sort: '-updatedAt',
      where: { parent: { equals: postId } },
    })
    const latest = docs[0] as unknown as { version?: { deletedAt?: unknown } }
    expect(latest.version?.deletedAt).toBeTruthy()

    const statusOf = async (scheduleOptions: NormalizedOptions): Promise<number | undefined> => {
      try {
        await schedulePost({ id: postId, options: scheduleOptions })
      } catch (error) {
        return (error as { status?: number }).status
      }
      return undefined
    }

    expect([400, 404]).toContain(await statusOf({ ...options, validateOnSchedule: false }))
    expect([400, 404]).toContain(await statusOf(options))
    expect(await schedulesFor('posts', postId)).toHaveLength(0)
  })

  test('rejects when the draft changes after it was validated', async () => {
    const postId = await createDraftPost()
    const request = await requestFor(editor)
    const original = payload.db.findVersions.bind(payload.db)
    const jobsBefore = (await allPublishJobs()).length
    let changed = false
    const spy = vi.spyOn(payload.db, 'findVersions').mockImplementation(async (args) => {
      const result = await original(args)
      if (!changed) {
        changed = true
        await payload.update({
          id: postId,
          collection: 'posts',
          data: { _status: 'draft', title: unique('changed') },
          draft: true,
        })
      }
      return result
    })

    try {
      await expect(
        scheduleDraft({
          id: postId,
          collection: 'posts',
          options,
          publishAt: futureDate(),
          req: request,
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/The draft changed while it was being scheduled/),
        status: 409,
      })
    } finally {
      spy.mockRestore()
    }

    expect(await schedulesFor('posts', postId)).toHaveLength(0)
    expect(await allPublishJobs()).toHaveLength(jobsBefore)
  })

  test('rejects an already scheduled document with 409', async () => {
    const postId = await createDraftPost()
    const schedule = await schedulePost({ id: postId })

    await expect(schedulePost({ id: postId })).rejects.toMatchObject({ status: 409 })

    const rows = await schedulesFor('posts', postId)
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(schedule.id)
    expect(await jobsForSchedule(schedule.id)).toHaveLength(1)
  })

  test('two concurrent calls leave exactly one active record and one job', async () => {
    const postId = await createDraftPost()
    const publishAt = futureDate()
    const call = async () =>
      scheduleDraft({
        id: postId,
        collection: 'posts',
        options,
        publishAt,
        req: await requestFor(editor),
      })

    const results = await Promise.allSettled([call(), call()])
    const fulfilled = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter((result) => result.status === 'rejected')

    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toMatchObject({ status: 409 })

    const rows = await schedulesFor('posts', postId)
    expect(rows).toHaveLength(1)
    expect(rows[0].status).toBe('scheduled')
    expect(await jobsForSchedule(rows[0].id)).toHaveLength(1)
  })

  test('rejects an incomplete draft with 400 naming the field', async () => {
    const postId = await createDraftPost({ content: 'missing title' })
    const jobsBefore = (await allPublishJobs()).length

    await expect(schedulePost({ id: postId })).rejects.toMatchObject({
      message: expect.stringMatching(/title/i),
      status: 400,
    })

    expect(await schedulesFor('posts', postId)).toHaveLength(0)
    expect(await allPublishJobs()).toHaveLength(jobsBefore)
  })

  test('rejects a document with nothing unpublished with 400', async () => {
    const post = await payload.create({
      collection: 'posts',
      data: { _status: 'published', content: 'live', title: unique('published') },
    })

    await expect(schedulePost({ id: post.id })).rejects.toMatchObject({ status: 400 })
    expect(await schedulesFor('posts', post.id)).toHaveLength(0)
  })

  test('skips draft validation when validateOnSchedule is false', async () => {
    const postId = await createDraftPost({ content: 'missing title' })
    const schedule = await schedulePost({
      id: postId,
      options: { ...options, validateOnSchedule: false },
    })
    expect(schedule.status).toBe('scheduled')
  })
})

describe('pauseSchedule and cancelSchedule', () => {
  test('pause keeps publishAt, bumps revision and removes the queued job', async () => {
    const postId = await createDraftPost()
    const schedule = await schedulePost({ id: postId })
    await new Promise((resolve) => setTimeout(resolve, 10))

    const paused = await pauseSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })

    expect(paused).toMatchObject({
      id: schedule.id,
      activeKey: `posts:${String(postId)}`,
      jobId: null,
      revision: 2,
      status: 'paused',
    })
    expect(new Date(paused.publishAt).toISOString()).toBe(
      new Date(schedule.publishAt).toISOString(),
    )
    expect(new Date(paused.touchedAt as string).getTime()).toBeGreaterThan(
      new Date(schedule.touchedAt as string).getTime(),
    )

    const stored = await findScheduleById(schedule.id)
    expect(stored).toMatchObject({ jobId: null, revision: 2, status: 'paused' })
    expect(
      (await allPublishJobs()).filter((job) => String(job.id) === String(schedule.jobId)),
    ).toHaveLength(0)

    const active = await getActiveSchedule({
      id: postId,
      slug: SLUG,
      collection: 'posts',
      req: await requestFor(editor),
    })
    expect(active?.id).toBe(schedule.id)
  })

  test('pause keeps a job that is already processing', async () => {
    const postId = await createDraftPost()
    const schedule = await schedulePost({ id: postId })
    const job = (await jobsForSchedule(schedule.id))[0]
    await payload.db.updateOne({
      id: job.id,
      collection: 'payload-jobs',
      data: { processing: true },
    })

    const paused = await pauseSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })
    expect(paused.status).toBe('paused')
    expect(paused.jobId).toBeNull()

    const storedJob = (await allPublishJobs()).find((row) => String(row.id) === String(job.id))
    expect(storedJob).toMatchObject({ processing: true })
  })

  test('scheduling again after pause reuses the record and captures the new draft', async () => {
    const postId = await createDraftPost()
    const schedule = await schedulePost({ id: postId })
    const paused = await pauseSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })

    await payload.update({
      id: postId,
      collection: 'posts',
      data: { _status: 'draft', title: unique('edited') },
      draft: true,
    })
    const latest = await latestVersionFor('posts', postId)
    expect(String(latest.id)).not.toBe(String(schedule.versionId))

    const publishAt = futureDate(2 * 60 * 60 * 1000)
    const resumed = await schedulePost({ id: postId, publishAt, timezone: 'UTC' })

    expect(resumed.id).toBe(schedule.id)
    expect(resumed).toMatchObject({
      activeKey: `posts:${String(postId)}`,
      revision: paused.revision + 1,
      status: 'scheduled',
      timezone: 'UTC',
      versionId: String(latest.id),
    })
    expect(new Date(resumed.publishAt).toISOString()).toBe(publishAt.toISOString())
    expect(await schedulesFor('posts', postId)).toHaveLength(1)

    const jobs = await jobsForSchedule(resumed.id)
    expect(jobs).toHaveLength(1)
    expect(new Date(jobs[0].waitUntil as string).toISOString()).toBe(publishAt.toISOString())
    expect(jobs[0].input?.revision).toBe(paused.revision + 1)
  })

  test('cancel sets activeKey to done and leaves the draft unchanged', async () => {
    const postId = await createDraftPost()
    const schedule = await schedulePost({ id: postId })
    const beforeDoc = await payload.findByID({
      id: postId,
      collection: 'posts',
      depth: 0,
      draft: true,
    })
    const beforeVersions = (
      await payload.db.countVersions({ collection: 'posts', where: { parent: { equals: postId } } })
    ).totalDocs

    const cancelled = await cancelSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })

    expect(cancelled).toMatchObject({
      id: schedule.id,
      activeKey: `done:${String(schedule.id)}`,
      jobId: null,
      status: 'cancelled',
    })
    expect(
      (await allPublishJobs()).filter((job) => String(job.id) === String(schedule.jobId)),
    ).toHaveLength(0)

    const afterDoc = await payload.findByID({
      id: postId,
      collection: 'posts',
      depth: 0,
      draft: true,
    })
    expect(afterDoc).toMatchObject({
      _status: beforeDoc._status,
      content: beforeDoc.content,
      title: beforeDoc.title,
    })
    const afterVersions = (
      await payload.db.countVersions({ collection: 'posts', where: { parent: { equals: postId } } })
    ).totalDocs
    expect(afterVersions).toBe(beforeVersions)
    expect(String((await latestVersionFor('posts', postId)).id)).toBe(String(schedule.versionId))

    const active = await getActiveSchedule({
      id: postId,
      slug: SLUG,
      collection: 'posts',
      req: await requestFor(editor),
    })
    expect(active).toBeNull()
  })

  test('two concurrent calls on a paused record schedule it once', async () => {
    const postId = await createDraftPost()
    const schedule = await schedulePost({ id: postId })
    const paused = await pauseSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })
    expect(paused.revision).toBe(2)

    const publishAt = futureDate()
    const call = async () =>
      scheduleDraft({
        id: postId,
        collection: 'posts',
        options,
        publishAt,
        req: await requestFor(editor),
      })
    const results = await Promise.allSettled([call(), call()])
    const fulfilled = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter((result) => result.status === 'rejected')

    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toMatchObject({ status: 409 })

    const stored = await findScheduleById(schedule.id)
    expect(stored).toMatchObject({ revision: paused.revision + 1, status: 'scheduled' })
    expect(await schedulesFor('posts', postId)).toHaveLength(1)
    const jobs = await jobsForSchedule(schedule.id)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].input?.revision).toBe(paused.revision + 1)
  })

  test('five concurrent calls on five documents all succeed', async () => {
    const postIds: DocID[] = []
    for (let index = 0; index < 5; index += 1) {
      postIds.push(await createDraftPost())
    }
    const results = await Promise.allSettled(
      postIds.map(async (id) =>
        scheduleDraft({
          id,
          collection: 'posts',
          options,
          publishAt: futureDate(),
          req: await requestFor(editor),
        }),
      ),
    )

    expect(results.every((result) => result.status === 'fulfilled')).toBe(true)
    for (const [index, result] of results.entries()) {
      if (result.status !== 'fulfilled') {
        throw result.reason
      }
      expect(result.value.targetId).toBe(String(postIds[index]))
      expect(await jobsForSchedule(result.value.id)).toHaveLength(1)
    }
  })

  test('a normal create still succeeds after concurrent schedule calls', async () => {
    const postId = await createDraftPost()
    const publishAt = futureDate()
    const call = async () =>
      scheduleDraft({
        id: postId,
        collection: 'posts',
        options,
        publishAt,
        req: await requestFor(editor),
      })
    const results = await Promise.allSettled([call(), call()])
    expect(results.some((result) => result.status === 'fulfilled')).toBe(true)

    const created = await payload.create({
      collection: 'posts',
      data: { _status: 'draft', title: unique('after-concurrent') },
      draft: true,
    })
    const stored = await payload.db.findOne({
      collection: 'posts',
      where: { id: { equals: created.id } },
    })
    expect(stored).not.toBeNull()
  })

  test('a concurrent pause and cancel leave one consistent final state', async () => {
    const postId = await createDraftPost()
    const schedule = await schedulePost({ id: postId })

    const [pauseResult, cancelResult] = await Promise.allSettled([
      pauseSchedule({ options, req: await requestFor(editor), scheduleId: schedule.id }),
      cancelSchedule({ options, req: await requestFor(editor), scheduleId: schedule.id }),
    ])

    expect(cancelResult.status).toBe('fulfilled')
    if (pauseResult.status === 'rejected') {
      expect(pauseResult.reason).toMatchObject({ status: 409 })
    }

    const stored = await findScheduleById(schedule.id)
    expect(stored).toMatchObject({
      activeKey: `done:${String(schedule.id)}`,
      jobId: null,
      status: 'cancelled',
    })
    expect(stored?.revision).toBe(pauseResult.status === 'fulfilled' ? 2 : 1)
    expect(await jobsForSchedule(schedule.id)).toHaveLength(0)
    expect(await schedulesFor('posts', postId)).toHaveLength(1)
  })

  test('pause and cancel require schedule permission', async () => {
    const postId = await createDraftPost()
    const schedule = await schedulePost({ id: postId })
    const viewerReq = await requestFor(viewer)

    await expect(
      pauseSchedule({ options, req: viewerReq, scheduleId: schedule.id }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      cancelSchedule({ options, req: viewerReq, scheduleId: schedule.id }),
    ).rejects.toMatchObject({ status: 403 })

    expect(await findScheduleById(schedule.id)).toMatchObject({ status: 'scheduled' })
    expect(await jobsForSchedule(schedule.id)).toHaveLength(1)
  })
})

describe('transaction queue', () => {
  test('a waiter times out with 409 while a transaction is held, then the next call succeeds', async () => {
    if (payload.db.name !== 'sqlite') {
      return
    }
    let releaseHolder: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      releaseHolder = resolve
    })
    let markStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const holder = inTransaction(await requestFor(editor), async () => {
      markStarted()
      await held
      return 'holder'
    })
    await started

    setSqliteTransactionWaitTimeout(100)
    try {
      await expect(
        inTransaction(await requestFor(editor), () => Promise.resolve('waiter')),
      ).rejects.toMatchObject({
        message: 'This schedule is being changed by someone else. Try again.',
        status: 409,
      })
      releaseHolder()
      await expect(holder).resolves.toBe('holder')
      await expect(
        inTransaction(await requestFor(editor), () => Promise.resolve('next')),
      ).resolves.toBe('next')
    } finally {
      releaseHolder()
      setSqliteTransactionWaitTimeout(5_000)
      await holder.catch(() => undefined)
    }
  })
})

describe('transactions without an adapter transaction', () => {
  test('schedules, pauses and reschedules when beginTransaction returns null', async () => {
    const originalBegin = payload.db.beginTransaction
    payload.db.beginTransaction = () => Promise.resolve(null)
    try {
      const postId = await createDraftPost()
      const schedule = await schedulePost({ id: postId })
      expect(schedule.status).toBe('scheduled')

      const paused = await pauseSchedule({
        options,
        req: await requestFor(editor),
        scheduleId: schedule.id,
      })
      expect(paused.status).toBe('paused')

      const resumed = await schedulePost({ id: postId })
      expect(resumed.id).toBe(schedule.id)
      expect(resumed.status).toBe('scheduled')
      expect(resumed.revision).toBe(3)
      expect(await jobsForSchedule(schedule.id)).toHaveLength(1)
    } finally {
      payload.db.beginTransaction = originalBegin
    }
  }, 5_000)
})

describe('assertCanSchedule and validateForPublish', () => {
  test('rejects a collection outside the options with 404', async () => {
    const note = await payload.create({
      collection: 'notes',
      data: { title: unique('note') },
    })
    await expect(
      assertCanSchedule({
        id: note.id,
        collection: 'notes',
        options,
        req: await requestFor(editor),
      }),
    ).rejects.toMatchObject({ status: 404 })
  })

  test('rejects signed out and viewer users, and allows an editor', async () => {
    const postId = await createDraftPost()

    await expect(
      assertCanSchedule({
        id: postId,
        collection: 'posts',
        options,
        req: await requestFor(null),
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      assertCanSchedule({
        id: postId,
        collection: 'posts',
        options,
        req: await requestFor(viewer),
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      assertCanSchedule({
        id: postId,
        collection: 'posts',
        options,
        req: await requestFor(editor),
      }),
    ).resolves.toBeUndefined()

    await expect(
      assertCanSchedule({
        id: postId,
        collection: 'posts',
        options,
        req: await requestFor(admin),
      }),
    ).resolves.toBeUndefined()
  })

  test('refuses a signed out request even when update access is public', async () => {
    const targetAccess = payload.collections.pages.config.access as {
      update?: (args: never) => boolean | Promise<boolean>
    }
    const originalUpdate = targetAccess.update
    targetAccess.update = () => true
    try {
      const page = await payload.create({
        collection: 'pages',
        data: { _status: 'draft', title: unique('public page') },
        draft: true,
      })
      await expect(
        scheduleDraft({
          id: page.id,
          collection: 'pages',
          options,
          publishAt: futureDate(),
          req: await requestFor(null),
        }),
      ).rejects.toMatchObject({ status: 403 })
      expect(await schedulesFor('pages', page.id)).toHaveLength(0)
    } finally {
      targetAccess.update = originalUpdate
    }
  })

  test('passes the resolved document id to access.schedule', async () => {
    const postId = await createDraftPost()
    let received: DocID | undefined
    const resolvedOptions: NormalizedOptions = {
      ...options,
      access: {
        schedule: ({ id }) => {
          received = id
          return true
        },
      },
    }

    await assertCanSchedule({
      id: String(postId),
      collection: 'posts',
      options: resolvedOptions,
      req: await requestFor(editor),
    })

    expect(received).toBe(postId)
  })

  test('applies access.schedule and refuses to store a schedule when denied', async () => {
    const postId = await createDraftPost()
    const denied: NormalizedOptions = {
      ...options,
      access: {
        schedule: ({ id, collection, req }) => {
          expect(collection).toBe('posts')
          expect(String(id)).toBe(String(postId))
          expect(req.user).not.toBeNull()
          return false
        },
      },
    }

    await expect(
      assertCanSchedule({
        id: postId,
        collection: 'posts',
        options: denied,
        req: await requestFor(editor),
      }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(schedulePost({ id: postId, options: denied })).rejects.toMatchObject({
      status: 403,
    })
    expect(await schedulesFor('posts', postId)).toHaveLength(0)
  })

  test('a missing document is refused with Forbidden or NotFound', async () => {
    const missingId: DocID =
      payload.db.defaultIDType === 'number' ? 2147483000 : 'missing-document-id'
    let caught: unknown
    try {
      await schedulePost({ id: missingId })
    } catch (error) {
      caught = error
    }
    const status = (caught as { status?: number } | undefined)?.status
    expect([403, 404]).toContain(status)
  })

  test('validateForPublish reports missing fields without writing', async () => {
    const postId = await createDraftPost({ content: 'missing title' })
    const before = await payload.findByID({
      id: postId,
      collection: 'posts',
      depth: 0,
      draft: true,
    })
    const beforeVersions = (
      await payload.db.countVersions({ collection: 'posts', where: { parent: { equals: postId } } })
    ).totalDocs

    const issues = await validateForPublish({
      id: postId,
      collection: 'posts',
      req: await requestFor(editor),
    })
    expect(issues).toEqual([
      expect.objectContaining({
        label: expect.any(String),
        message: expect.any(String),
        path: 'title',
      }),
    ])

    const after = await payload.findByID({
      id: postId,
      collection: 'posts',
      depth: 0,
      draft: true,
    })
    expect(after.title).toBe(before.title)
    expect(after.content).toBe(before.content)
    const afterVersions = (
      await payload.db.countVersions({ collection: 'posts', where: { parent: { equals: postId } } })
    ).totalDocs
    expect(afterVersions).toBe(beforeVersions)

    const completeId = await createDraftPost()
    expect(
      await validateForPublish({
        id: completeId,
        collection: 'posts',
        req: await requestFor(editor),
      }),
    ).toEqual([])
  })
})

describe('public server functions', () => {
  test('schedule, read, pause and publish now with only the documented arguments', async () => {
    const postId = await createDraftPost()
    const req = await requestFor(editor)

    const schedule = await publicScheduleDraft({
      id: postId,
      collection: 'posts',
      publishAt: futureDate(),
      req,
    })
    expect(schedule.status).toBe('scheduled')

    const active = await publicGetActiveSchedule({ id: postId, collection: 'posts', req })
    expect(active?.id).toBe(schedule.id)

    const paused = await publicPauseSchedule({ req, scheduleId: schedule.id })
    expect(paused.status).toBe('paused')

    const result = await publicPublishNow({ req, scheduleId: schedule.id })
    expect(result).toBe('published')
    const stored = await findScheduleById(schedule.id)
    expect(stored?.status).toBe('published')
  })

  test('cancel with only the documented arguments', async () => {
    const postId = await createDraftPost()
    const req = await requestFor(editor)
    const schedule = await publicScheduleDraft({
      id: postId,
      collection: 'posts',
      publishAt: futureDate(),
      req,
    })

    const cancelled = await publicCancelSchedule({ req, scheduleId: schedule.id })
    expect(cancelled).toMatchObject({
      activeKey: `done:${String(schedule.id)}`,
      status: 'cancelled',
    })
    expect((await findScheduleById(schedule.id))?.status).toBe('cancelled')
  })
})
