import type { Access, CollectionConfig, Payload, PayloadRequest, TypedUser, Where } from 'payload'

import config from '@payload-config'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { createLocalReq, getPayload, handleEndpoints } from 'payload'
import { fileURLToPath } from 'url'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { DocID, NormalizedOptions, ScheduledDraft } from '../src/types.js'

import { BYPASS, withBypass } from '../src/context.js'
import { wrapAccess } from '../src/lock/access.js'
import { normalizeOptions } from '../src/options.js'
import { cancelSchedule, pauseSchedule, scheduleDraft } from '../src/schedule/service.js'
import { stopTestDb } from './payload.config.js'

const SLUG = 'scheduled-drafts'
const LOCK_MESSAGE = 'This document is scheduled to publish. Pause the schedule to edit it.'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const uploadsDir = path.resolve(dirname, 'uploads')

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
    scheduleId?: string
  }
}

let payload: Payload
let options: NormalizedOptions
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

const createDraftPostWithHistory = async (): Promise<DocID> => {
  const postId = await createDraftPost({ content: 'first', title: unique('first') })
  await payload.update({
    id: postId,
    collection: 'posts',
    data: { _status: 'draft', content: 'second', title: unique('second') },
    draft: true,
    overrideAccess: true,
  })
  return postId
}

const schedulePost = async (args: {
  collection?: string
  id: DocID
  publishAt?: Date | string
  user?: null | TestUser
}): Promise<ScheduledDraft> =>
  scheduleDraft({
    id: args.id,
    collection: args.collection ?? 'posts',
    options,
    publishAt: args.publishAt ?? futureDate(),
    req: await requestFor(args.user === undefined ? editor : args.user),
  })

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

const findScheduleById = async (id: DocID): Promise<null | ScheduledDraft> => {
  const rows = await findSchedules({ id: { equals: id } })
  return rows[0] ?? null
}

const jobsForSchedule = async (scheduleId: DocID): Promise<JobRow[]> => {
  const result = await payload.find({
    collection: 'payload-jobs',
    depth: 0,
    limit: 1000,
    overrideAccess: true,
    where: { taskSlug: { equals: 'publishScheduledDraft' } },
  })
  const jobs = result.docs as unknown as JobRow[]
  return jobs.filter((job) => String(job.input?.scheduleId) === String(scheduleId))
}

const otherVersionId = async (
  collection: string,
  id: DocID,
  latestVersionId: null | string | undefined,
): Promise<DocID> => {
  const { docs } = await payload.findVersions({
    collection,
    limit: 100,
    pagination: false,
    sort: '-updatedAt',
    where: { parent: { equals: id } },
  })
  const other = docs.find((version) => String(version.id) !== String(latestVersionId))
  if (!other) {
    throw new Error(`No earlier version for ${collection}:${String(id)}`)
  }
  return other.id as DocID
}

const STORED_FIELDS = ['_status', 'alt', 'content', 'deletedAt', 'filename', 'title'] as const

const pickStored = (doc: null | Record<string, unknown>): null | Record<string, unknown> => {
  if (!doc) {
    return null
  }
  const picked: Record<string, unknown> = {}
  for (const field of STORED_FIELDS) {
    picked[field] = doc[field] ?? null
  }
  return picked
}

const storedState = async (
  collection: string,
  id: DocID,
): Promise<{
  draft: null | Record<string, unknown>
  main: null | Record<string, unknown>
  versions: number
}> => {
  const draftDoc = await payload.findByID({
    id,
    collection,
    depth: 0,
    draft: true,
    overrideAccess: true,
  })
  const mainDoc = await payload.db.findOne({
    collection,
    where: { id: { equals: id } },
  })
  const versions = await payload.db.countVersions({
    collection,
    where: { parent: { equals: id } },
  })
  return {
    draft: pickStored(draftDoc as unknown as Record<string, unknown>),
    main: pickStored(mainDoc as unknown as null | Record<string, unknown>),
    versions: versions.totalDocs,
  }
}

const expectLocked = async (
  run: () => Promise<unknown>,
  collection: string,
  id: DocID,
): Promise<void> => {
  const before = await storedState(collection, id)
  await expect(run()).rejects.toMatchObject({
    message: LOCK_MESSAGE,
    status: 423,
  })
  expect(await storedState(collection, id)).toEqual(before)
}

const createTempFile = async (content: string): Promise<string> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scheduled-drafts-'))
  const filePath = path.join(dir, 'upload.txt')
  await fs.writeFile(filePath, content)
  return filePath
}

const createDraftFile = async (content: string): Promise<{ filename: string; id: DocID }> => {
  const filePath = await createTempFile(content)
  const created = await payload.create({
    collection: 'files',
    data: { alt: unique('file') },
    draft: true,
    filePath,
  })
  const id = created.id as DocID
  const full = await payload.findByID({
    id,
    collection: 'files',
    depth: 0,
    draft: true,
    overrideAccess: true,
  })
  const filename = (full as unknown as { filename?: string }).filename
  if (!filename) {
    throw new Error('Draft file has no stored filename')
  }
  return { id, filename }
}

beforeAll(async () => {
  const resolvedConfig = await config
  payload = await getPayload({ config })
  options = normalizeOptions({ collections: ['posts', 'pages', 'files'] }, resolvedConfig)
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

describe('lock on scheduled documents', () => {
  for (const overrideAccess of [true, false]) {
    test(`rejects every write path with overrideAccess ${String(overrideAccess)}`, async () => {
      const postId = await createDraftPostWithHistory()
      const schedule = await schedulePost({ id: postId })
      const oldVersionId = await otherVersionId('posts', postId, schedule.versionId)

      await expectLocked(
        async () =>
          payload.update({
            id: postId,
            collection: 'posts',
            data: { _status: 'draft', content: 'changed', title: unique('draft') },
            draft: true,
            overrideAccess,
            req: await requestFor(editor),
          }),
        'posts',
        postId,
      )

      await expectLocked(
        async () =>
          payload.update({
            id: postId,
            autosave: true,
            collection: 'posts',
            data: { title: unique('autosave') },
            draft: true,
            overrideAccess,
            req: await requestFor(editor),
          }),
        'posts',
        postId,
      )

      await expectLocked(
        async () =>
          payload.update({
            id: postId,
            collection: 'posts',
            data: { _status: 'published', title: unique('publish') },
            draft: false,
            overrideAccess,
            req: await requestFor(editor),
          }),
        'posts',
        postId,
      )

      await expectLocked(
        async () =>
          payload.update({
            id: postId,
            collection: 'posts',
            data: { _status: 'draft' },
            draft: false,
            overrideAccess,
            req: await requestFor(editor),
          }),
        'posts',
        postId,
      )

      const beforeBulkUpdate = await storedState('posts', postId)
      const bulkUpdate = await payload.update({
        collection: 'posts',
        data: { title: unique('bulk-update') },
        draft: true,
        overrideAccess,
        req: await requestFor(editor),
        where: { id: { equals: postId } },
      })
      expect(bulkUpdate.docs).toHaveLength(0)
      expect(bulkUpdate.errors).toHaveLength(overrideAccess ? 1 : 0)
      if (overrideAccess) {
        expect(String(bulkUpdate.errors[0].id)).toBe(String(postId))
        expect(bulkUpdate.errors[0]).toMatchObject({ isPublic: true, message: LOCK_MESSAGE })
      }
      expect(await storedState('posts', postId)).toEqual(beforeBulkUpdate)

      await expectLocked(
        async () =>
          payload.restoreVersion({
            id: oldVersionId as string,
            collection: 'posts',
            overrideAccess,
            req: await requestFor(editor),
          }),
        'posts',
        postId,
      )

      await expectLocked(
        async () =>
          payload.update({
            id: postId,
            collection: 'posts',
            data: { deletedAt: new Date().toISOString() },
            draft: true,
            overrideAccess,
            req: await requestFor(editor),
          }),
        'posts',
        postId,
      )

      await expectLocked(
        async () =>
          payload.delete({
            id: postId,
            collection: 'posts',
            overrideAccess,
            req: await requestFor(editor),
          }),
        'posts',
        postId,
      )

      const beforeBulkDelete = await storedState('posts', postId)
      const bulkDelete = await payload.delete({
        collection: 'posts',
        overrideAccess,
        req: await requestFor(editor),
        where: { id: { equals: postId } },
      })
      expect(bulkDelete.docs).toHaveLength(0)
      expect(bulkDelete.errors).toHaveLength(overrideAccess ? 1 : 0)
      if (overrideAccess) {
        expect(String(bulkDelete.errors[0].id)).toBe(String(postId))
        expect(bulkDelete.errors[0]).toMatchObject({ isPublic: true, message: LOCK_MESSAGE })
      }
      expect(await storedState('posts', postId)).toEqual(beforeBulkDelete)

      expect(await findScheduleById(schedule.id)).toMatchObject({
        revision: schedule.revision,
        status: 'scheduled',
      })
      expect(await jobsForSchedule(schedule.id)).toHaveLength(1)
    })
  }

  test('bulk update changes the two unlocked docs and reports the locked one', async () => {
    const lockedId = await createDraftPost({ content: 'locked', title: unique('locked') })
    const unlockedA = await createDraftPost({ content: 'a', title: unique('unlocked-a') })
    const unlockedB = await createDraftPost({ content: 'b', title: unique('unlocked-b') })
    await schedulePost({ id: lockedId })

    const lockedBefore = await storedState('posts', lockedId)
    const beforeA = await storedState('posts', unlockedA)
    const beforeB = await storedState('posts', unlockedB)
    const newTitle = unique('bulk-shared')

    const result = await payload.update({
      collection: 'posts',
      data: { title: newTitle },
      draft: true,
      overrideAccess: true,
      req: await requestFor(editor),
      where: { id: { in: [lockedId, unlockedA, unlockedB] } },
    })

    expect(result.docs).toHaveLength(2)
    expect(result.errors).toHaveLength(1)
    expect(String(result.errors[0].id)).toBe(String(lockedId))
    expect(result.errors[0]).toMatchObject({ isPublic: true, message: LOCK_MESSAGE })

    expect(await storedState('posts', lockedId)).toEqual(lockedBefore)
    for (const [id, before] of [
      [unlockedA, beforeA],
      [unlockedB, beforeB],
    ] as const) {
      const doc = await payload.findByID({
        id,
        collection: 'posts',
        depth: 0,
        draft: true,
        overrideAccess: true,
      })
      expect(doc.title).toBe(newTitle)
      expect((await storedState('posts', id)).versions).toBeGreaterThan(before.versions)
    }
  })

  test('pause allows updates and cancel allows updates and deletes', async () => {
    const pausedPost = await createDraftPost()
    const schedule = await schedulePost({ id: pausedPost })
    const paused = await pauseSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })
    expect(paused.status).toBe('paused')

    const beforePauseEdit = await storedState('posts', pausedPost)
    const pausedTitle = unique('after-pause')
    await payload.update({
      id: pausedPost,
      collection: 'posts',
      data: { title: pausedTitle },
      draft: true,
      overrideAccess: false,
      req: await requestFor(editor),
    })
    const afterPause = await payload.findByID({
      id: pausedPost,
      collection: 'posts',
      depth: 0,
      draft: true,
      overrideAccess: true,
    })
    expect(afterPause.title).toBe(pausedTitle)
    expect((await storedState('posts', pausedPost)).versions).toBeGreaterThan(
      beforePauseEdit.versions,
    )

    const cancelledPost = await createDraftPost()
    const cancelledSchedule = await schedulePost({ id: cancelledPost })
    await cancelSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: cancelledSchedule.id,
    })

    const cancelledTitle = unique('after-cancel')
    await payload.update({
      id: cancelledPost,
      collection: 'posts',
      data: { title: cancelledTitle },
      draft: true,
      overrideAccess: false,
      req: await requestFor(editor),
    })
    const afterCancel = await payload.findByID({
      id: cancelledPost,
      collection: 'posts',
      depth: 0,
      draft: true,
      overrideAccess: true,
    })
    expect(afterCancel.title).toBe(cancelledTitle)

    await payload.delete({
      id: cancelledPost,
      collection: 'posts',
      overrideAccess: false,
      req: await requestFor(editor),
    })
    const deleted = await payload.db.findOne({
      collection: 'posts',
      where: { id: { equals: cancelledPost } },
    })
    expect(deleted).toBeNull()
  })

  test('files: locked upload cannot be replaced or deleted by id or where', async () => {
    const originalContent = unique('original-file-bytes')
    const { id: fileId, filename } = await createDraftFile(originalContent)
    const originalPath = path.join(uploadsDir, filename)
    expect(await fs.readFile(originalPath, 'utf8')).toBe(originalContent)

    const schedule = await schedulePost({ id: fileId, collection: 'files' })
    const replacementPath = await createTempFile(unique('replacement-file-bytes'))
    const before = await storedState('files', fileId)

    for (const overrideAccess of [true, false]) {
      await expectLocked(
        async () =>
          payload.update({
            id: fileId,
            collection: 'files',
            data: { alt: unique('replaced') },
            draft: true,
            filePath: replacementPath,
            overrideAccess,
            req: await requestFor(editor),
          }),
        'files',
        fileId,
      )
      expect(await fs.readFile(originalPath, 'utf8')).toBe(originalContent)
    }

    const bulkUpdate = await payload.update({
      collection: 'files',
      data: { alt: unique('bulk-replaced') },
      draft: true,
      filePath: replacementPath,
      overrideAccess: true,
      req: await requestFor(editor),
      where: { id: { equals: fileId } },
    })
    expect(bulkUpdate.docs).toHaveLength(0)
    expect(bulkUpdate.errors).toHaveLength(0)
    expect(await storedState('files', fileId)).toEqual(before)
    expect(await fs.readFile(originalPath, 'utf8')).toBe(originalContent)

    for (const overrideAccess of [true, false]) {
      await expectLocked(
        async () =>
          payload.delete({
            id: fileId,
            collection: 'files',
            overrideAccess,
            req: await requestFor(editor),
          }),
        'files',
        fileId,
      )
      expect(await fs.readFile(originalPath, 'utf8')).toBe(originalContent)
    }

    for (const overrideAccess of [true, false]) {
      const bulkDelete = await payload.delete({
        collection: 'files',
        overrideAccess,
        req: await requestFor(editor),
        where: { id: { equals: fileId } },
      })
      expect(bulkDelete.docs).toHaveLength(0)
      expect(bulkDelete.errors).toHaveLength(0)
      expect(await storedState('files', fileId)).toEqual(before)
      expect(await fs.readFile(originalPath, 'utf8')).toBe(originalContent)
    }

    expect(await findScheduleById(schedule.id)).toMatchObject({ status: 'scheduled' })
  })

  test('a paused document published by hand cancels its schedule', async () => {
    const postId = await createDraftPost()
    const schedule = await schedulePost({ id: postId })
    await pauseSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })

    const liveTitle = unique('published-by-hand')
    await payload.update({
      id: postId,
      collection: 'posts',
      data: { _status: 'published', title: liveTitle },
      draft: false,
      overrideAccess: false,
      req: await requestFor(editor),
    })

    const published = await payload.findByID({
      id: postId,
      collection: 'posts',
      depth: 0,
      overrideAccess: true,
    })
    expect(published.title).toBe(liveTitle)
    expect(published._status).toBe('published')

    const stored = await findScheduleById(schedule.id)
    expect(stored).toMatchObject({
      activeKey: `done:${String(schedule.id)}`,
      jobId: null,
      status: 'cancelled',
    })
    expect(stored?.completedAt).toBeTruthy()
    expect(await jobsForSchedule(schedule.id)).toHaveLength(0)
  })

  test('a paused document hard-deleted cancels its schedule and leaves no job', async () => {
    const postId = await createDraftPost()
    const schedule = await schedulePost({ id: postId })
    await pauseSchedule({
      options,
      req: await requestFor(editor),
      scheduleId: schedule.id,
    })

    await payload.delete({
      id: postId,
      collection: 'posts',
      overrideAccess: false,
      req: await requestFor(editor),
    })

    const stored = await findScheduleById(schedule.id)
    expect(stored).toMatchObject({
      activeKey: `done:${String(schedule.id)}`,
      jobId: null,
      status: 'cancelled',
    })
    expect(stored?.completedAt).toBeTruthy()
    expect(await jobsForSchedule(schedule.id)).toHaveLength(0)
    expect(
      await payload.db.findOne({ collection: 'posts', where: { id: { equals: postId } } }),
    ).toBeNull()
  })

  test('the REST PATCH handler enforces access before the lock for signed-out callers', async () => {
    const postId = await createDraftPost()
    await schedulePost({ id: postId })
    const before = await storedState('posts', postId)

    const response = await handleEndpoints({
      config,
      request: new Request(`http://localhost:3000/api/posts/${String(postId)}`, {
        body: JSON.stringify({ title: unique('rest-patch-signed-out') }),
        headers: { 'Content-Type': 'application/json' },
        method: 'PATCH',
      }),
    })

    expect(response.status).toBe(403)
    expect(await storedState('posts', postId)).toEqual(before)
  })

  test('the REST PATCH handler locks a scheduled document for a signed-in editor', async () => {
    const postId = await createDraftPost()
    await schedulePost({ id: postId })
    const before = await storedState('posts', postId)
    const login = await payload.login({
      collection: 'users',
      data: { email: editor.email as string, password: 'test-password' },
    })
    expect(login.token).toBeTruthy()

    const response = await handleEndpoints({
      config,
      request: new Request(`http://localhost:3000/api/posts/${String(postId)}`, {
        body: JSON.stringify({ title: unique('rest-patch-editor') }),
        headers: {
          Authorization: `JWT ${login.token}`,
          'Content-Type': 'application/json',
        },
        method: 'PATCH',
      }),
    })

    expect(response.status).toBe(423)
    expect(await response.text()).toContain(LOCK_MESSAGE)
    expect(await storedState('posts', postId)).toEqual(before)
  })

  test('withBypass lets an update through for its target only', async () => {
    const postId = await createDraftPost()
    const otherId = await createDraftPost()
    await schedulePost({ id: postId })
    const otherSchedule = await schedulePost({ id: otherId })
    const before = await storedState('posts', postId)
    const bypassedTitle = unique('bypassed')

    const bypassReq = await requestFor(editor)
    await withBypass(bypassReq, { id: postId, collection: 'posts' }, async () => {
      await payload.update({
        id: postId,
        collection: 'posts',
        data: { title: bypassedTitle },
        draft: true,
        overrideAccess: false,
        req: bypassReq,
      })

      const beforeOther = await storedState('posts', otherId)
      await expectLocked(
        async () =>
          payload.update({
            id: otherId,
            collection: 'posts',
            data: { title: unique('bypass-other') },
            draft: true,
            overrideAccess: false,
            req: bypassReq,
          }),
        'posts',
        otherId,
      )
      expect(await storedState('posts', otherId)).toEqual(beforeOther)
    })

    const stored = await storedState('posts', postId)
    const draft = stored.draft as { title?: string }
    expect(draft.title).toBe(bypassedTitle)
    expect(stored.versions).toBeGreaterThan(before.versions)
    expect(await findScheduleById(otherSchedule.id)).toMatchObject({ status: 'scheduled' })
    await expectLocked(
      async () =>
        payload.update({
          id: postId,
          collection: 'posts',
          data: { title: unique('after-bypass') },
          draft: true,
          overrideAccess: false,
          req: await requestFor(editor),
        }),
      'posts',
      postId,
    )
  })

  test('a lock in one collection does not lock the same id in another', async () => {
    const postId = await createDraftPost()
    await schedulePost({ id: postId })

    const pageTitle = unique('same-id-page')
    const now = new Date().toISOString()
    await payload.db.create({
      collection: 'pages',
      customID: postId,
      data: {
        _status: 'draft',
        createdAt: now,
        title: pageTitle,
        updatedAt: now,
      },
    })

    const updatedPageTitle = unique('same-id-page-edited')
    const updated = await payload.update({
      id: postId,
      collection: 'pages',
      data: { title: updatedPageTitle },
      overrideAccess: true,
      req: await requestFor(editor),
    })
    expect(updated.title).toBe(updatedPageTitle)

    await expectLocked(
      async () =>
        payload.update({
          id: postId,
          collection: 'posts',
          data: { title: unique('post-still-locked') },
          draft: true,
          overrideAccess: true,
          req: await requestFor(editor),
        }),
      'posts',
      postId,
    )
  })
})

describe('access results and wrapAccess', () => {
  test('a viewer never gains access', async () => {
    const postId = await createDraftPost()
    const before = await storedState('posts', postId)

    await expect(
      payload.update({
        id: postId,
        collection: 'posts',
        data: { title: unique('viewer-edit') },
        draft: true,
        overrideAccess: false,
        req: await requestFor(viewer),
      }),
    ).rejects.toMatchObject({ status: 403 })
    expect(await storedState('posts', postId)).toEqual(before)
  })

  test('a Where app result still filters while excluding scheduled documents', async () => {
    const lockedId = await createDraftPost()
    const allowedId = await createDraftPost()
    const outsideId = await createDraftPost()
    await schedulePost({ id: lockedId })

    const allowedWhere: Where = { id: { in: [lockedId, allowedId] } }
    const base = payload.collections.posts.config as CollectionConfig
    const whereCollection: CollectionConfig = {
      ...base,
      access: {
        ...base.access,
        delete: () => allowedWhere,
        update: () => allowedWhere,
      },
    }
    const wrapped = wrapAccess(whereCollection, options)
    const accessFn = wrapped.access?.update
    expect(accessFn).toBeDefined()
    expect(whereCollection.access?.update).not.toBe(accessFn)

    const req = await requestFor(editor)
    const constraint = await accessFn?.({ data: {}, req })
    expect(constraint).not.toBe(false)

    const result = await payload.find({
      collection: 'posts',
      depth: 0,
      draft: true,
      limit: 100,
      overrideAccess: true,
      where: constraint as Where,
    })
    const ids = result.docs.map((doc) => String(doc.id))
    expect(ids).toContain(String(allowedId))
    expect(ids).not.toContain(String(lockedId))
    expect(ids).not.toContain(String(outsideId))
  })

  const unitOptions: NormalizedOptions = {
    slug: SLUG,
    access: {},
    collections: ['posts'],
    enabled: true,
    overview: true,
    queue: 'default',
    validateOnSchedule: true,
  }

  const collectionWithAccess = (access?: CollectionConfig['access']): CollectionConfig =>
    ({ slug: 'posts', access, fields: [] }) as unknown as CollectionConfig

  const scheduleRow = (
    targetId: string,
    status: 'paused' | 'scheduled' = 'scheduled',
  ): Record<string, unknown> => ({
    id: 1,
    activeKey: `posts:${targetId}`,
    completedAt: null,
    error: null,
    jobId: null,
    publishAt: '2099-01-01T00:00:00.000Z',
    revision: 1,
    scheduledBy: null,
    status,
    targetCollection: 'posts',
    targetId,
    timezone: null,
    versionId: null,
    versionUpdatedAt: null,
  })

  const makeReq = (args: {
    context?: Record<string, unknown>
    docs?: Record<string, unknown>[]
    findOne?: null | Record<string, unknown>
    idType?: 'number' | 'text'
    user?: unknown
  }): PayloadRequest =>
    ({
      context: args.context ?? {},
      payload: {
        collections: {},
        db: {
          defaultIDType: args.idType ?? 'number',
          find: () => Promise.resolve({ docs: args.docs ?? [] }),
          findOne: () => Promise.resolve(args.findOne ?? null),
        },
      },
      user: args.user ?? null,
    }) as unknown as PayloadRequest

  test('false stays false even when documents are scheduled', async () => {
    let calls = 0
    const wrapped = wrapAccess(
      collectionWithAccess({
        update: () => {
          calls += 1
          return false
        },
      }),
      unitOptions,
    )
    const req = makeReq({ docs: [scheduleRow('42')] })
    const result = await wrapped.access?.update?.({ data: {}, req })
    expect(result).toBe(false)
    expect(calls).toBe(1)
  })

  for (const result of [undefined, null]) {
    test(`${String(result)} access is refused with and without an id and scheduled documents`, async () => {
      let calls = 0
      const deny = (() => {
        calls += 1
        return result
      }) as unknown as Access
      const wrapped = wrapAccess(collectionWithAccess({ delete: deny, update: deny }), unitOptions)

      for (const docs of [[], [scheduleRow('42')]]) {
        const req = makeReq({ docs })
        expect(await wrapped.access?.update?.({ data: {}, req })).toBe(false)
        expect(await wrapped.access?.delete?.({ req })).toBe(false)
      }

      for (const findOne of [null, scheduleRow('42', 'scheduled'), scheduleRow('42', 'paused')]) {
        const req = makeReq({ findOne })
        expect(await wrapped.access?.update?.({ id: 42, data: {}, req })).toBe(false)
        expect(await wrapped.access?.delete?.({ id: 42, req })).toBe(false)
      }

      expect(calls).toBe(10)
    })
  }

  test('returns the app result unchanged when there are no scheduled documents', async () => {
    const where: Where = { title: { equals: 'allowed' } }
    const wrapped = wrapAccess(
      collectionWithAccess({
        delete: () => where,
        update: () => where,
      }),
      unitOptions,
    )
    const req = makeReq({ docs: [] })
    const updateResult = await wrapped.access?.update?.({ data: {}, req })
    const deleteResult = await wrapped.access?.delete?.({ req })
    expect(updateResult).toBe(where)
    expect(deleteResult).toBe(where)
  })

  test('returns the app result unchanged when bypassed for that document', async () => {
    const where: Where = { title: { equals: 'allowed' } }
    const wrapped = wrapAccess(collectionWithAccess({ update: () => where }), unitOptions)
    const req = makeReq({
      context: { [BYPASS]: ['posts:42'] },
      docs: [scheduleRow('42')],
      findOne: scheduleRow('42'),
    })
    const result = await wrapped.access?.update?.({ id: 42, data: {}, req })
    expect(result).toBe(where)
  })

  test('bulk operations without an id are never bypassed', async () => {
    const where: Where = { title: { equals: 'allowed' } }
    const wrapped = wrapAccess(collectionWithAccess({ update: () => where }), unitOptions)
    const req = makeReq({
      context: { [BYPASS]: ['posts:42'] },
      docs: [scheduleRow('42')],
    })
    const result = await wrapped.access?.update?.({ data: {}, req })
    expect(result).toEqual({ and: [where, { id: { not_in: [42] } }] })
  })

  test('filters locked ids with correctly typed values when no id is given', async () => {
    const where: Where = { title: { equals: 'allowed' } }
    const wrapped = wrapAccess(collectionWithAccess({ update: () => where }), unitOptions)

    const numberReq = makeReq({
      docs: [scheduleRow('42'), scheduleRow('7')],
      idType: 'number',
    })
    const numberResult = await wrapped.access?.update?.({ data: {}, req: numberReq })
    expect(numberResult).toEqual({
      and: [where, { id: { not_in: [42, 7] } }],
    })

    const trueWrapped = wrapAccess(collectionWithAccess({ update: () => true }), unitOptions)
    const textReq = makeReq({ docs: [scheduleRow('abc')], idType: 'text' })
    const textResult = await trueWrapped.access?.update?.({ data: {}, req: textReq })
    expect(textResult).toEqual({ id: { not_in: ['abc'] } })
  })

  test('with an id returns false only while scheduled, otherwise the app result', async () => {
    const where: Where = { title: { equals: 'allowed' } }
    const wrapped = wrapAccess(collectionWithAccess({ update: () => where }), unitOptions)

    const scheduledResult = await wrapped.access?.update?.({
      id: 5,
      data: {},
      req: makeReq({ findOne: scheduleRow('5', 'scheduled') }),
    })
    expect(scheduledResult).toBe(false)

    const pausedResult = await wrapped.access?.update?.({
      id: 5,
      data: {},
      req: makeReq({ findOne: scheduleRow('5', 'paused') }),
    })
    expect(pausedResult).toBe(where)

    const freeResult = await wrapped.access?.update?.({
      id: 5,
      data: {},
      req: makeReq({ findOne: null }),
    })
    expect(freeResult).toBe(where)
  })

  test('defaults undefined access to signed-in users', async () => {
    const wrapped = wrapAccess(collectionWithAccess(undefined), unitOptions)
    const signedIn = await wrapped.access?.update?.({
      data: {},
      req: makeReq({ docs: [], user: { id: 1 } }),
    })
    const signedOut = await wrapped.access?.update?.({
      data: {},
      req: makeReq({ docs: [], user: null }),
    })
    expect(signedIn).toBe(true)
    expect(signedOut).toBe(false)
  })

  test('does not mutate the collection or its access functions', () => {
    const appUpdate: Access = () => true
    const collection = collectionWithAccess({ update: appUpdate })
    const wrapped = wrapAccess(collection, unitOptions)
    expect(wrapped).not.toBe(collection)
    expect(collection.access?.update).toBe(appUpdate)
    expect(wrapped.access?.update).not.toBe(appUpdate)
  })
})
