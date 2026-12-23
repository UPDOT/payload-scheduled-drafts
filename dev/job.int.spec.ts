import type { Payload, PayloadRequest, TypedUser } from 'payload'

import config from '@payload-config'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLocalReq, getPayload, ValidationError } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import type { DocID, NormalizedOptions, ScheduledDraft } from '../src/types.js'

import { publishTask } from '../src/job.js'
import { normalizeOptions } from '../src/options.js'
import { asSchedule } from '../src/schedule/lock.js'
import { publishNow } from '../src/schedule/publish.js'
import { cancelSchedule, pauseSchedule, scheduleDraft } from '../src/schedule/service.js'
import { scheduleTestHooks, stopTestDb } from './payload.config.js'

const SLUG = 'scheduled-drafts'
const TASK_SLUG = 'publishScheduledDraft'
const LOCK_MESSAGE = 'This document is scheduled to publish. Pause the schedule to edit it.'
const isSqlite = (process.env.TEST_DB || 'sqlite') === 'sqlite'
const uploadsDir = fileURLToPath(new URL('./uploads/', import.meta.url))

type Role = 'admin' | 'editor' | 'viewer'

type TestUser = {
  [key: string]: unknown
  collection: 'users'
  id: DocID
  role: Role
}

interface JobRow {
  completedAt?: null | string
  error?: unknown
  hasError?: boolean
  id: DocID
  input?: {
    revision?: number
    scheduleId?: string
  }
  log?: Array<{ state?: string; taskSlug?: string }>
  processing?: boolean
  totalTried?: number
  waitUntil?: null | string
}

let payload: Payload
let options: NormalizedOptions
let editor: TestUser
let viewer: TestUser
let counter = 0

const futureDate = (offset = 60 * 60 * 1000): Date => new Date(Date.now() + offset)
const unique = (prefix: string): string => `${prefix}-${Date.now()}-${(counter += 1)}`
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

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
      content: 'body',
      title: unique('post'),
      ...(data ?? {}),
    },
    draft: true,
  })
  return post.id as DocID
}

const schedulePost = async (args: {
  id: DocID
  options?: NormalizedOptions
  publishAt?: Date | string
  user?: null | TestUser
}): Promise<ScheduledDraft> =>
  scheduleDraft({
    id: args.id,
    collection: 'posts',
    options: args.options ?? options,
    publishAt: args.publishAt ?? futureDate(),
    req: await requestFor(args.user === undefined ? editor : args.user),
  })

const getSchedule = async (id: DocID): Promise<null | ScheduledDraft> => {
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

const getJob = async (id: DocID): Promise<JobRow | null> => {
  const row = await payload.db.findOne({
    collection: 'payload-jobs',
    where: { id: { equals: id } },
  })
  return row ? (row as unknown as JobRow) : null
}

const makeJobDue = async (id: DocID): Promise<void> => {
  await payload.db.updateOne({
    id,
    collection: 'payload-jobs',
    data: { processing: false, waitUntil: new Date(Date.now() - 1000).toISOString() },
  })
}

const runJobs = async (): Promise<void> => {
  await payload.jobs.run({ allQueues: true, limit: 100 })
}

const livePost = async (id: DocID): Promise<Record<string, unknown>> =>
  payload.findByID({
    id,
    collection: 'posts',
    depth: 0,
    overrideAccess: true,
  }) as Promise<Record<string, unknown>>

const draftPost = async (id: DocID): Promise<Record<string, unknown>> =>
  payload.findByID({
    id,
    collection: 'posts',
    depth: 0,
    draft: true,
    overrideAccess: true,
  }) as Promise<Record<string, unknown>>

const createPublishedPost = async (data?: Record<string, unknown>): Promise<DocID> => {
  const post = await payload.create({
    collection: 'posts',
    data: {
      _status: 'published',
      content: 'live body',
      title: unique('live'),
      ...(data ?? {}),
    },
  })
  return post.id as DocID
}

const savePostDraft = async (id: DocID, data: Record<string, unknown>): Promise<void> => {
  await payload.update({
    id,
    collection: 'posts',
    data: { _status: 'draft', ...data },
    draft: true,
    overrideAccess: true,
  })
}

const runScheduleJob = async (scheduleId: DocID): Promise<void> => {
  const [job] = await jobsForSchedule(scheduleId)
  expect(job).toBeDefined()
  await makeJobDue(job.id)
  await runJobs()
}

const uploadBytes = (prefix: string, contents: string): { bytes: Buffer; name: string } => {
  const bytes = Buffer.from(contents)
  return { name: `${unique(prefix)}.txt`, bytes }
}

const readUpload = (filename: string): Promise<Buffer> =>
  fs.readFile(path.resolve(uploadsDir, filename))

beforeAll(async () => {
  const resolvedConfig = await config
  payload = await getPayload({ config })
  options = normalizeOptions({ collections: ['posts', 'pages', 'files'] }, resolvedConfig)
  editor = await createUser('editor')
  viewer = await createUser('viewer')
})

beforeEach(() => {
  scheduleTestHooks.afterChange = []
  scheduleTestHooks.afterChangeFailure = null
  scheduleTestHooks.beforeChangeFailure = false
})

afterAll(async () => {
  try {
    await payload?.destroy()
  } finally {
    await stopTestDb()
  }
})

describe('publish job', () => {
  test('publishes the scheduled content, marks the schedule done and leaves the document editable', async () => {
    const title = unique('scheduled')
    const postId = await createDraftPost({ content: 'scheduled body', title })
    const schedule = await schedulePost({ id: postId })
    const [job] = await jobsForSchedule(schedule.id)
    expect(job).toBeDefined()

    await makeJobDue(job.id)
    await runJobs()

    const live = await livePost(postId)
    expect(live).toMatchObject({ _status: 'published', content: 'scheduled body', title })

    const stored = await getSchedule(schedule.id)
    expect(stored).toMatchObject({
      activeKey: `done:${String(schedule.id)}`,
      completedAt: expect.any(String),
      jobId: null,
      status: 'published',
    })
    expect(await jobsForSchedule(schedule.id)).toHaveLength(0)

    const nextTitle = unique('editable')
    const updated = await payload.update({
      id: postId,
      collection: 'posts',
      data: { _status: 'draft', title: nextTitle },
      draft: true,
      overrideAccess: false,
      req: await requestFor(editor),
    })
    expect(updated.title).toBe(nextTitle)
  })

  test('does not run a job that is not due', async () => {
    const postId = await createDraftPost({ title: unique('not-due') })
    const schedule = await schedulePost({ id: postId })
    const [job] = await jobsForSchedule(schedule.id)
    const before = await getJob(job.id)
    expect(before?.processing).toBe(false)

    await runJobs()

    const after = await getJob(job.id)
    expect(after).toMatchObject({
      processing: false,
      waitUntil: before?.waitUntil,
    })
    expect(after?.totalTried ?? 0).toBe(before?.totalTried ?? 0)
    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'scheduled' })
    expect((await draftPost(postId))._status).toBe('draft')
    expect((await livePost(postId))._status).not.toBe('published')
  })

  test('pausing keeps the running job, and that old job then skips', async () => {
    const postId = await createDraftPost({ title: unique('paused-old-job') })
    const schedule = await schedulePost({ id: postId })
    const [job] = await jobsForSchedule(schedule.id)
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
    const kept = await getJob(job.id)
    expect(kept).toBeTruthy()

    await makeJobDue(job.id)
    await runJobs()

    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'paused' })
    expect(await jobsForSchedule(schedule.id)).toHaveLength(0)
    expect((await draftPost(postId))._status).toBe('draft')
    expect((await livePost(postId))._status).not.toBe('published')
  })

  test('an old revision job does nothing and the new job publishes the edited content', async () => {
    const postId = await createDraftPost({ title: unique('old-revision') })
    const schedule = await schedulePost({ id: postId })
    const [oldJob] = await jobsForSchedule(schedule.id)
    await payload.db.updateOne({
      id: oldJob.id,
      collection: 'payload-jobs',
      data: { processing: true },
    })

    const paused = await pauseSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })
    const editedTitle = unique('edited-after-pause')
    await payload.update({
      id: postId,
      collection: 'posts',
      data: { _status: 'draft', title: editedTitle },
      draft: true,
      overrideAccess: false,
      req: await requestFor(editor),
    })
    const resumed = await schedulePost({
      id: postId,
      publishAt: futureDate(2 * 60 * 60 * 1000),
    })
    expect(resumed.revision).toBe(paused.revision + 1)

    const jobs = await jobsForSchedule(schedule.id)
    expect(jobs).toHaveLength(2)
    const oldJobRow = jobs.find((job) => String(job.id) === String(oldJob.id))
    const newJobRow = jobs.find((job) => String(job.id) !== String(oldJob.id))
    expect(oldJobRow).toBeDefined()
    expect(newJobRow).toBeDefined()

    await makeJobDue(oldJobRow!.id)
    await runJobs()

    expect((await draftPost(postId)).title).toBe(editedTitle)
    expect((await livePost(postId))._status).not.toBe('published')
    expect(await getSchedule(schedule.id)).toMatchObject({
      revision: resumed.revision,
      status: 'scheduled',
    })

    await makeJobDue(newJobRow!.id)
    await runJobs()

    const live = await livePost(postId)
    expect(live).toMatchObject({ _status: 'published', title: editedTitle })
    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'published' })
  })

  // SQLite's libsql client becomes unusable when a competing write transaction fails to begin.
  test.skipIf(isSqlite)(
    'publishNow and the job race into one publish and one afterChange',
    async () => {
      const postId = await createDraftPost({ title: unique('race') })
      const schedule = await schedulePost({ id: postId })
      const [job] = await jobsForSchedule(schedule.id)
      await makeJobDue(job.id)
      scheduleTestHooks.afterChange = []

      await Promise.allSettled([
        publishNow({
          options,
          req: await requestFor(editor),
          scheduleId: schedule.id,
        }),
        runJobs(),
      ])

      const live = await livePost(postId)
      expect(live._status).toBe('published')
      expect(await getSchedule(schedule.id)).toMatchObject({ status: 'published' })

      const publishedEvents = scheduleTestHooks.afterChange.filter(
        (event) =>
          event.collection === 'posts' &&
          String(event.id) === String(postId) &&
          event.status === 'published',
      )
      expect(publishedEvents).toHaveLength(1)

      const versions = await payload.findVersions({
        collection: 'posts',
        limit: 100,
        pagination: false,
        where: { parent: { equals: postId } },
      })
      const publishedVersions = versions.docs.filter(
        (version) =>
          (version as unknown as { version?: { _status?: unknown } }).version?._status ===
          'published',
      )
      expect(publishedVersions).toHaveLength(1)

      for (const leftover of await jobsForSchedule(schedule.id)) {
        await makeJobDue(leftover.id)
        await runJobs()
      }
    },
  )

  test.skipIf(!isSqlite)('publishNow then the kept due job is a no-op', async () => {
    const postId = await createDraftPost({ title: unique('sequential-race') })
    const schedule = await schedulePost({ id: postId })
    const [job] = await jobsForSchedule(schedule.id)
    await payload.db.updateOne({
      id: job.id,
      collection: 'payload-jobs',
      data: { processing: true },
    })
    scheduleTestHooks.afterChange = []

    const result = await publishNow({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })
    expect(result).toBe('published')

    await makeJobDue(job.id)
    await runJobs()

    const live = await livePost(postId)
    expect(live._status).toBe('published')
    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'published' })
    expect(await jobsForSchedule(schedule.id)).toHaveLength(0)

    const publishedEvents = scheduleTestHooks.afterChange.filter(
      (event) =>
        event.collection === 'posts' &&
        String(event.id) === String(postId) &&
        event.status === 'published',
    )
    expect(publishedEvents).toHaveLength(1)

    const versions = await payload.findVersions({
      collection: 'posts',
      limit: 100,
      pagination: false,
      where: { parent: { equals: postId } },
    })
    const publishedVersions = versions.docs.filter(
      (version) =>
        (version as unknown as { version?: { _status?: unknown } }).version?._status ===
        'published',
    )
    expect(publishedVersions).toHaveLength(1)
  })

  test('a deleted scheduling user fails the schedule, unlocks the document and names the reason', async () => {
    const tempUser = await createUser('editor')
    const postId = await createDraftPost({ title: unique('deleted-user') })
    const schedule = await schedulePost({ id: postId, user: tempUser })
    await payload.delete({
      id: tempUser.id,
      collection: 'users',
      overrideAccess: true,
    })

    const [job] = await jobsForSchedule(schedule.id)
    await makeJobDue(job.id)
    await runJobs()

    const stored = await getSchedule(schedule.id)
    expect(stored).toMatchObject({
      activeKey: `done:${String(schedule.id)}`,
      error: 'The user who scheduled this no longer exists.',
      status: 'failed',
    })
    expect(stored?.completedAt).toBeTruthy()
    expect((await livePost(postId))._status).not.toBe('published')

    const updatedTitle = unique('unlocked-after-missing-user')
    const updated = await payload.update({
      id: postId,
      collection: 'posts',
      data: { _status: 'draft', title: updatedTitle },
      draft: true,
      overrideAccess: false,
      req: await requestFor(editor),
    })
    expect(updated.title).toBe(updatedTitle)
  })

  test('a demoted scheduling user fails the schedule with a readable error and unlock', async () => {
    const demoted = await createUser('editor')
    const postId = await createDraftPost({ title: unique('demoted-user') })
    const schedule = await schedulePost({ id: postId, user: demoted })
    await payload.update({
      id: demoted.id,
      collection: 'users',
      data: { role: 'viewer' },
      overrideAccess: true,
    })

    const [job] = await jobsForSchedule(schedule.id)
    await makeJobDue(job.id)
    await runJobs()

    const stored = await getSchedule(schedule.id)
    expect(stored).toMatchObject({
      activeKey: `done:${String(schedule.id)}`,
      status: 'failed',
    })
    expect(stored?.error).toBeTruthy()
    expect(stored?.error).not.toMatch(/stack|SQL|SELECT|INSERT|UPDATE/i)
    expect((await livePost(postId))._status).not.toBe('published')

    const updatedTitle = unique('unlocked-after-demotion')
    const updated = await payload.update({
      id: postId,
      collection: 'posts',
      data: { _status: 'draft', title: updatedTitle },
      draft: true,
      overrideAccess: false,
      req: await requestFor(editor),
    })
    expect(updated.title).toBe(updatedTitle)
  })

  test('losing the access.schedule permission before publish time fails the schedule', async () => {
    const postId = await createDraftPost({ title: unique('schedule-access-lost') })
    const schedule = await schedulePost({ id: postId })
    const asked: string[] = []
    const task = publishTask({
      ...options,
      access: {
        schedule: ({ id, req }) => {
          asked.push(`${String(id)}:${String(req.user?.id)}`)
          return false
        },
      },
    })
    const handler = task.handler as unknown as (args: unknown) => Promise<{
      output: { result: string }
    }>
    const result = await handler({
      input: { revision: schedule.revision, scheduleId: String(schedule.id) },
      job: { log: [] },
      req: await createLocalReq({}, payload),
    })

    expect(result.output.result).toBe('failed')
    expect(asked).toEqual([`${String(postId)}:${String(editor.id)}`])
    const stored = await getSchedule(schedule.id)
    expect(stored).toMatchObject({ status: 'failed' })
    expect(stored?.error).toBeTruthy()
    expect((await livePost(postId))._status).not.toBe('published')
  })

  test('content changed with db.updateVersion or db.updateOne behind the hooks fails', async () => {
    const versionPostId = await createDraftPost({ title: unique('raw-version') })
    const versionSchedule = await schedulePost({ id: versionPostId })
    const latest = (
      await payload.db.findVersions({
        collection: 'posts',
        limit: 1,
        pagination: false,
        sort: '-updatedAt',
        where: { parent: { equals: versionPostId } },
      })
    ).docs[0] as unknown as { id: DocID; version: Record<string, unknown> }
    await sleep(5)
    await payload.db.updateVersion({
      id: latest.id,
      collection: 'posts',
      versionData: { version: { ...latest.version, title: 'raw version change' } },
    })
    const [versionJob] = await jobsForSchedule(versionSchedule.id)
    await makeJobDue(versionJob.id)
    await runJobs()
    expect(await getSchedule(versionSchedule.id)).toMatchObject({
      error: 'The content changed after it was scheduled.',
      status: 'failed',
    })
    expect((await livePost(versionPostId)).title).not.toBe('raw version change')

    const mainPostId = await createDraftPost({ title: unique('raw-main') })
    const mainSchedule = await schedulePost({ id: mainPostId })
    await sleep(5)
    await payload.db.updateOne({
      id: mainPostId,
      collection: 'posts',
      data: { title: 'raw main change' },
    })
    const [mainJob] = await jobsForSchedule(mainSchedule.id)
    await makeJobDue(mainJob.id)
    await runJobs()
    expect(await getSchedule(mainSchedule.id)).toMatchObject({
      error: 'The content changed after it was scheduled.',
      status: 'failed',
    })
    expect((await livePost(mainPostId))._status).not.toBe('published')
  })

  test('a draft that becomes invalid fails at publish time naming the field', async () => {
    const created = await payload.create({
      collection: 'posts',
      data: { _status: 'draft', content: 'missing title' },
      draft: true,
    })
    const postId = created.id as DocID
    const schedule = await scheduleDraft({
      id: postId,
      collection: 'posts',
      options: { ...options, validateOnSchedule: false },
      publishAt: futureDate(),
      req: await requestFor(editor),
    })

    const [job] = await jobsForSchedule(schedule.id)
    await makeJobDue(job.id)
    await runJobs()

    const stored = await getSchedule(schedule.id)
    expect(stored).toMatchObject({ status: 'failed' })
    expect(stored?.error).toMatch(/title/i)
    expect((await livePost(postId))._status).not.toBe('published')
    expect(await jobsForSchedule(schedule.id)).toHaveLength(0)
  })

  test('a temporary publish error keeps the document locked and retries successfully', async () => {
    const postId = await createDraftPost({ title: unique('temporary-error') })
    const schedule = await schedulePost({ id: postId })
    const [job] = await jobsForSchedule(schedule.id)
    scheduleTestHooks.beforeChangeFailure = true

    await makeJobDue(job.id)
    await runJobs()

    const stored = await getSchedule(schedule.id)
    expect(stored).toMatchObject({ status: 'scheduled' })
    expect(stored?.completedAt ?? null).toBeNull()
    expect((await draftPost(postId))._status).toBe('draft')
    expect((await livePost(postId))._status).not.toBe('published')

    const kept = await getJob(job.id)
    expect(kept).toBeTruthy()
    expect(kept?.hasError).not.toBe(true)
    expect(kept?.processing).toBe(false)
    expect(kept?.totalTried).toBe(1)
    expect(new Date(kept?.waitUntil as string).getTime()).toBeGreaterThan(Date.now())

    await expect(
      payload.update({
        id: postId,
        collection: 'posts',
        data: { title: unique('still-locked') },
        draft: true,
        overrideAccess: false,
        req: await requestFor(editor),
      }),
    ).rejects.toMatchObject({ message: LOCK_MESSAGE, status: 423 })

    scheduleTestHooks.beforeChangeFailure = false
    await makeJobDue(job.id)
    await runJobs()

    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'published' })
    expect((await livePost(postId))._status).toBe('published')
    expect(await jobsForSchedule(schedule.id)).toHaveLength(0)
  })

  test('a persistent unexpected error fails after four attempts with the generic error and unlocks', async () => {
    const postId = await createDraftPost({ title: unique('persistent-error') })
    const schedule = await schedulePost({ id: postId })
    const [job] = await jobsForSchedule(schedule.id)
    scheduleTestHooks.beforeChangeFailure = true

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await makeJobDue(job.id)
      await runJobs()
      const kept = await getJob(job.id)
      expect(kept).toBeTruthy()
      expect(kept?.totalTried).toBe(attempt)
      const failures = (kept?.log ?? []).filter(
        (entry) => entry.state === 'failed' && entry.taskSlug === TASK_SLUG,
      )
      expect(failures).toHaveLength(attempt)
      expect(await getSchedule(schedule.id)).toMatchObject({ status: 'scheduled' })
    }

    await makeJobDue(job.id)
    await runJobs()

    const stored = await getSchedule(schedule.id)
    expect(stored).toMatchObject({
      error: 'Publishing failed after several attempts.',
      status: 'failed',
    })
    expect(stored?.error).not.toMatch(/Temporary publish failure|stack/i)
    expect((await livePost(postId))._status).not.toBe('published')
    expect(await jobsForSchedule(schedule.id)).toHaveLength(0)

    scheduleTestHooks.beforeChangeFailure = false
    const title = unique('unlocked-after-persistent-error')
    const updated = await payload.update({
      id: postId,
      collection: 'posts',
      data: { _status: 'draft', title },
      draft: true,
      overrideAccess: false,
      req: await requestFor(editor),
    })
    expect(updated.title).toBe(title)
  })

  test('an error thrown in afterChange during publish rolls everything back', async () => {
    const postId = await createDraftPost({ title: unique('after-change-rollback') })
    const schedule = await schedulePost({ id: postId })
    scheduleTestHooks.afterChangeFailure = new Error('afterChange boom')

    await expect(
      publishNow({
        options,
        req: await requestFor(editor),
        scheduleId: schedule.id,
      }),
    ).rejects.toThrow('afterChange boom')
    scheduleTestHooks.afterChangeFailure = null

    const stored = await getSchedule(schedule.id)
    expect(stored).toMatchObject({
      activeKey: `posts:${String(postId)}`,
      revision: schedule.revision,
      status: 'scheduled',
    })
    expect(stored?.completedAt ?? null).toBeNull()
    expect(stored?.jobId).toBe(schedule.jobId)
    expect((await livePost(postId))._status).not.toBe('published')
    expect(await jobsForSchedule(schedule.id)).toHaveLength(1)

    await cancelSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })
  })

  test('publishes while another editor holds the Payload document lock', async () => {
    const postId = await createDraftPost({ title: unique('locked-elsewhere') })
    const schedule = await schedulePost({ id: postId })
    const otherEditor = await createUser('editor')
    const lock = await payload.create({
      collection: 'payload-locked-documents',
      data: {
        document: { relationTo: 'posts', value: postId },
        user: { relationTo: 'users', value: otherEditor.id },
      },
      depth: 0,
      overrideAccess: true,
    })
    expect(lock.id).toBeDefined()

    const [job] = await jobsForSchedule(schedule.id)
    await makeJobDue(job.id)
    await runJobs()

    const live = await livePost(postId)
    expect(live).toMatchObject({
      _status: 'published',
      title: expect.stringContaining('locked-elsewhere'),
    })
    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'published' })
  })

  test('publishes every locale of a localized field', async () => {
    const post = await payload.create({
      collection: 'posts',
      data: {
        _status: 'draft',
        content: 'body',
        localizedNote: 'English note',
        title: unique('localized'),
      },
      draft: true,
      locale: 'en',
    })
    const postId = post.id as DocID
    await payload.update({
      id: postId,
      collection: 'posts',
      data: { _status: 'draft', localizedNote: 'Nota en espanol' },
      draft: true,
      locale: 'es',
    })
    const schedule = await schedulePost({ id: postId })
    const [job] = await jobsForSchedule(schedule.id)
    await makeJobDue(job.id)
    await runJobs()

    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'published' })
    const en = await payload.findByID({
      id: postId,
      collection: 'posts',
      depth: 0,
      fallbackLocale: false,
      locale: 'en',
      overrideAccess: true,
    })
    const es = await payload.findByID({
      id: postId,
      collection: 'posts',
      depth: 0,
      fallbackLocale: false,
      locale: 'es',
      overrideAccess: true,
    })
    expect(en).toMatchObject({ _status: 'published', localizedNote: 'English note' })
    expect(es).toMatchObject({ _status: 'published', localizedNote: 'Nota en espanol' })
  })
})

describe('publishNow', () => {
  test('publishes a scheduled document and finishes the schedule', async () => {
    const postId = await createDraftPost({ title: unique('publish-now') })
    const schedule = await schedulePost({ id: postId })

    const result = await publishNow({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })

    expect(result).toBe('published')
    expect(await getSchedule(schedule.id)).toMatchObject({
      activeKey: `done:${String(schedule.id)}`,
      jobId: null,
      status: 'published',
    })
    expect((await livePost(postId))._status).toBe('published')
    expect(await jobsForSchedule(schedule.id)).toHaveLength(0)
  })

  test('publishes a paused document with its latest edits', async () => {
    const postId = await createDraftPost({ title: unique('publish-now-paused') })
    const schedule = await schedulePost({ id: postId })
    await pauseSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })
    const editedTitle = unique('paused-edited')
    await payload.update({
      id: postId,
      collection: 'posts',
      data: { _status: 'draft', title: editedTitle },
      draft: true,
      overrideAccess: false,
      req: await requestFor(editor),
    })

    const result = await publishNow({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })

    expect(result).toBe('published')
    expect((await livePost(postId)).title).toBe(editedTitle)
    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'published' })
  })

  test('refuses a viewer with 403 and leaves the schedule alone', async () => {
    const postId = await createDraftPost({ title: unique('publish-now-viewer') })
    const schedule = await schedulePost({ id: postId })

    await expect(
      publishNow({
        options,
        req: await requestFor(viewer),
        scheduleId: schedule.id,
      }),
    ).rejects.toMatchObject({ status: 403 })

    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'scheduled' })
    expect((await livePost(postId))._status).not.toBe('published')
    expect(await jobsForSchedule(schedule.id)).toHaveLength(1)
  })

  test('refuses a finished schedule with 409', async () => {
    const postId = await createDraftPost({ title: unique('publish-now-finished') })
    const schedule = await schedulePost({ id: postId })
    await publishNow({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })

    await expect(
      publishNow({
        options,
        req: await requestFor(editor),
        scheduleId: schedule.id,
      }),
    ).rejects.toMatchObject({ status: 409 })
    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'published' })
  })

  test('a validation error reaches the caller and leaves the schedule scheduled', async () => {
    const created = await payload.create({
      collection: 'posts',
      data: { _status: 'draft', content: 'missing title' },
      draft: true,
    })
    const postId = created.id as DocID
    const schedule = await scheduleDraft({
      id: postId,
      collection: 'posts',
      options: { ...options, validateOnSchedule: false },
      publishAt: futureDate(),
      req: await requestFor(editor),
    })

    await expect(
      publishNow({
        options,
        req: await requestFor(editor),
        scheduleId: schedule.id,
      }),
    ).rejects.toBeInstanceOf(ValidationError)

    expect(await getSchedule(schedule.id)).toMatchObject({
      activeKey: `posts:${String(postId)}`,
      revision: schedule.revision,
      status: 'scheduled',
    })
    expect((await livePost(postId))._status).not.toBe('published')
    expect(await jobsForSchedule(schedule.id)).toHaveLength(1)
  })
})

describe('publishing over existing content, autosave and uploads', () => {
  test('publishes an already published document with a newer draft after the job', async () => {
    const liveTitle = unique('live')
    const postId = await createPublishedPost({ content: 'old live body', title: liveTitle })
    const draftTitle = unique('newer-draft')
    await savePostDraft(postId, { content: 'new draft body', title: draftTitle })

    const schedule = await schedulePost({ id: postId })

    expect(await livePost(postId)).toMatchObject({
      _status: 'published',
      content: 'old live body',
      title: liveTitle,
    })
    const scheduledDraft = await draftPost(postId)
    expect(scheduledDraft).toMatchObject({ _status: 'draft', title: draftTitle })

    await runScheduleJob(schedule.id)

    const live = await livePost(postId)
    expect(live).toMatchObject({
      _status: 'published',
      content: 'new draft body',
      title: draftTitle,
    })
    expect(live.title).toBe(scheduledDraft.title)
    expect(live.content).toBe(scheduledDraft.content)
    expect(await getSchedule(schedule.id)).toMatchObject({
      activeKey: `done:${String(schedule.id)}`,
      jobId: null,
      status: 'published',
    })
  })

  test('publishes an already published document through publishNow', async () => {
    const liveTitle = unique('live-now')
    const postId = await createPublishedPost({ content: 'old live now', title: liveTitle })
    const draftTitle = unique('newer-draft-now')
    await savePostDraft(postId, { content: 'new draft now', title: draftTitle })

    const schedule = await schedulePost({ id: postId })
    expect(await livePost(postId)).toMatchObject({
      _status: 'published',
      content: 'old live now',
      title: liveTitle,
    })

    const result = await publishNow({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })

    expect(result).toBe('published')
    expect(await livePost(postId)).toMatchObject({
      _status: 'published',
      content: 'new draft now',
      title: draftTitle,
    })
    expect(await getSchedule(schedule.id)).toMatchObject({
      activeKey: `done:${String(schedule.id)}`,
      status: 'published',
    })
  })

  test('publishes through pause, edit, reschedule and run', async () => {
    const liveTitle = unique('live-reschedule')
    const postId = await createPublishedPost({ content: 'old reschedule', title: liveTitle })
    await savePostDraft(postId, { content: 'first draft body', title: unique('first-draft') })
    const schedule = await schedulePost({ id: postId })

    const paused = await pauseSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })
    expect(paused.status).toBe('paused')

    const editedTitle = unique('edited-paused')
    await savePostDraft(postId, { content: 'edited draft body', title: editedTitle })
    const resumed = await schedulePost({
      id: postId,
      publishAt: futureDate(2 * 60 * 60 * 1000),
    })
    expect(resumed.id).toBe(schedule.id)
    expect(resumed.revision).toBe(paused.revision + 1)

    expect(await livePost(postId)).toMatchObject({
      _status: 'published',
      content: 'old reschedule',
      title: liveTitle,
    })

    await runScheduleJob(schedule.id)

    expect(await livePost(postId)).toMatchObject({
      _status: 'published',
      content: 'edited draft body',
      title: editedTitle,
    })
    expect(await getSchedule(schedule.id)).toMatchObject({
      revision: resumed.revision,
      status: 'published',
    })
  })

  test('publishes a pages autosave draft with its autosaved content', async () => {
    const created = await payload.create({
      collection: 'pages',
      data: { _status: 'published', content: 'old page body', title: unique('old-page') },
    })
    const pageId = created.id as DocID
    const autosavedTitle = unique('autosaved-page')
    await payload.update({
      id: pageId,
      autosave: true,
      collection: 'pages',
      data: { _status: 'draft', content: 'autosaved page body', title: autosavedTitle },
      draft: true,
      overrideAccess: true,
    })
    const latest = await payload.findVersions({
      collection: 'pages',
      limit: 1,
      pagination: false,
      sort: '-updatedAt',
      where: { parent: { equals: pageId } },
    })
    expect((latest.docs[0] as unknown as { autosave?: boolean } | undefined)?.autosave).toBe(true)

    const schedule = await scheduleDraft({
      id: pageId,
      collection: 'pages',
      options,
      publishAt: futureDate(),
      req: await requestFor(editor),
    })
    await runScheduleJob(schedule.id)

    const livePage = await payload.findByID({
      id: pageId,
      collection: 'pages',
      depth: 0,
      overrideAccess: true,
    })
    expect(livePage).toMatchObject({
      _status: 'published',
      content: 'autosaved page body',
      title: autosavedTitle,
    })
    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'published' })
  })

  test('publishes a newly uploaded draft file with its filename and bytes', async () => {
    const { name, bytes } = uploadBytes('draft-upload', 'new draft file bytes')
    const created = await payload.create({
      collection: 'files',
      data: { _status: 'draft', alt: 'draft file' },
      draft: true,
      file: { name, data: bytes, mimetype: 'text/plain', size: bytes.length },
      overrideAccess: true,
    })
    const fileId = created.id as DocID
    const draft = (await payload.findByID({
      id: fileId,
      collection: 'files',
      depth: 0,
      draft: true,
      overrideAccess: true,
    })) as Record<string, unknown>
    expect(draft._status).toBe('draft')
    expect(typeof draft.filename).toBe('string')

    const schedule = await scheduleDraft({
      id: fileId,
      collection: 'files',
      options,
      publishAt: futureDate(),
      req: await requestFor(editor),
    })
    await runScheduleJob(schedule.id)

    const live = (await payload.findByID({
      id: fileId,
      collection: 'files',
      depth: 0,
      overrideAccess: true,
    })) as Record<string, unknown>
    expect(live).toMatchObject({ _status: 'published', filename: draft.filename })
    expect((await readUpload(live.filename as string)).equals(bytes)).toBe(true)
    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'published' })
  })

  test('publishes a published file whose draft replaces the file', async () => {
    const oldUpload = uploadBytes('old-published-file', 'old published file bytes')
    const created = await payload.create({
      collection: 'files',
      data: { _status: 'published', alt: 'old file' },
      file: {
        name: oldUpload.name,
        data: oldUpload.bytes,
        mimetype: 'text/plain',
        size: oldUpload.bytes.length,
      },
      overrideAccess: true,
    })
    const fileId = created.id as DocID
    const oldLive = (await payload.findByID({
      id: fileId,
      collection: 'files',
      depth: 0,
      overrideAccess: true,
    })) as Record<string, unknown>
    const oldFilename = oldLive.filename as string
    expect(typeof oldFilename).toBe('string')

    const newUpload = uploadBytes('replacement-draft-file', 'replacement draft file bytes')
    await payload.update({
      id: fileId,
      collection: 'files',
      data: { _status: 'draft', alt: 'replacement file' },
      draft: true,
      file: {
        name: newUpload.name,
        data: newUpload.bytes,
        mimetype: 'text/plain',
        size: newUpload.bytes.length,
      },
      overrideAccess: true,
    })
    const draft = (await payload.findByID({
      id: fileId,
      collection: 'files',
      depth: 0,
      draft: true,
      overrideAccess: true,
    })) as Record<string, unknown>
    expect(typeof draft.filename).toBe('string')
    expect(draft.filename).not.toBe(oldFilename)

    const schedule = await scheduleDraft({
      id: fileId,
      collection: 'files',
      options,
      publishAt: futureDate(),
      req: await requestFor(editor),
    })
    expect(
      (
        (await payload.findByID({
          id: fileId,
          collection: 'files',
          depth: 0,
          overrideAccess: true,
        })) as Record<string, unknown>
      ).filename,
    ).toBe(oldFilename)

    await runScheduleJob(schedule.id)

    const live = (await payload.findByID({
      id: fileId,
      collection: 'files',
      depth: 0,
      overrideAccess: true,
    })) as Record<string, unknown>
    expect(live).toMatchObject({
      _status: 'published',
      alt: 'replacement file',
      filename: draft.filename,
    })
    expect((await readUpload(live.filename as string)).equals(newUpload.bytes)).toBe(true)
    expect(await getSchedule(schedule.id)).toMatchObject({ status: 'published' })
  })
})
