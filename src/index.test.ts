import type { CollectionConfig, Config, Field, Payload } from 'payload'

import { describe, expect, it, vi } from 'vitest'

import * as publicApi from './index.js'
import { scheduledDraftsPlugin } from './index.js'

const baseConfig = (): Config =>
  ({
    collections: [
      {
        slug: 'posts',
        fields: [],
        versions: { drafts: { autosave: true, schedulePublish: true } },
      },
      {
        slug: 'pages',
        fields: [],
        versions: { drafts: { schedulePublish: { timeFormat: 'HH:mm' } }, maxPerDoc: 20 },
      },
      { slug: 'notes', fields: [] },
      { slug: 'users', auth: true, fields: [] },
    ],
  }) as unknown as Config

const apply = (
  options: Parameters<typeof scheduledDraftsPlugin>[0],
  config = baseConfig(),
): Config => scheduledDraftsPlugin(options)(config) as Config

const findCollection = (config: Config, slug: string): CollectionConfig => {
  const collection = config.collections?.find((candidate) => candidate.slug === slug)
  if (!collection) {
    throw new Error(`Missing collection ${slug}`)
  }
  return collection
}

const findField = (collection: CollectionConfig, name: string): Field => {
  const field = collection.fields.find(
    (candidate) => 'name' in candidate && candidate.name === name,
  )
  if (!field) {
    throw new Error(`Missing field ${name}`)
  }
  return field
}

const draftsOf = (collection: CollectionConfig): Record<string, unknown> => {
  const versions = collection.versions as unknown as { drafts: Record<string, unknown> }
  return versions.drafts
}

describe('scheduledDraftsPlugin', () => {
  it('adds the state collection with its fields and closed access', () => {
    const out = apply({ collections: ['posts'] })
    const schedule = findCollection(out, 'scheduled-drafts')

    expect(schedule.admin?.hidden).toBe(true)
    expect(schedule.access?.create?.({} as never)).toBe(false)
    expect(schedule.access?.update?.({} as never)).toBe(false)
    expect(schedule.access?.delete?.({} as never)).toBe(false)
    expect(schedule.access?.read?.({} as never)).toBe(false)

    expect(findField(schedule, 'targetCollection')).toMatchObject({ type: 'text', index: true })
    expect(findField(schedule, 'targetId')).toMatchObject({ type: 'text', index: true })
    expect(findField(schedule, 'versionId')).toMatchObject({ type: 'text' })
    expect(findField(schedule, 'jobId')).toMatchObject({ type: 'text' })
    expect(findField(schedule, 'status')).toMatchObject({ type: 'select', index: true })
    expect(findField(schedule, 'activeKey')).toMatchObject({
      type: 'text',
      index: true,
      unique: true,
    })
    expect(findField(schedule, 'scheduledBy')).toMatchObject({
      type: 'relationship',
      relationTo: ['users'],
    })
  })

  it('registers the publish task with its schemas and retries', () => {
    const out = apply({ collections: ['posts'] })
    const task = out.jobs?.tasks?.find((candidate) => candidate.slug === 'publishScheduledDraft')

    expect(task).toBeDefined()
    expect(task?.inputSchema).toEqual([
      { name: 'scheduleId', type: 'text', required: true },
      { name: 'revision', type: 'number', required: true },
    ])
    expect(task?.outputSchema).toEqual([{ name: 'result', type: 'text', required: true }])
    expect(task?.retries).toEqual({
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
    })
  })

  it('turns built-in schedulePublish off on enabled collections only', () => {
    const out = apply({ collections: ['posts'] })
    const postsDrafts = draftsOf(findCollection(out, 'posts'))
    expect(postsDrafts.schedulePublish).toBe(false)
    expect(postsDrafts.autosave).toBe(true)

    const pagesVersions = findCollection(out, 'pages').versions as unknown as {
      drafts: Record<string, unknown>
      maxPerDoc: number
    }
    expect(pagesVersions.drafts.schedulePublish).toEqual({ timeFormat: 'HH:mm' })
    expect(pagesVersions.maxPerDoc).toBe(20)
  })

  it('appends the schedule controls to the edit components after the app own entries', () => {
    const config = baseConfig()
    const appCollection = config.collections?.[0] as unknown as CollectionConfig
    appCollection.admin = {
      components: {
        edit: {
          beforeDocumentControls: ['app/BeforeControls'],
          editMenuItems: ['app/EditMenuItem'],
        },
      },
    }

    const out = apply({ slug: 'plans', collections: ['posts', 'pages'] }, config)
    const posts = findCollection(out, 'posts')
    const pages = findCollection(out, 'pages')
    const notes = findCollection(out, 'notes')

    expect(posts.admin?.components?.edit?.beforeDocumentControls).toEqual([
      'app/BeforeControls',
      {
        clientProps: { slug: 'plans' },
        path: 'payload-scheduled-drafts/client#ScheduleStatus',
      },
    ])
    expect(posts.admin?.components?.edit?.editMenuItems).toEqual([
      'app/EditMenuItem',
      {
        clientProps: { slug: 'plans' },
        path: 'payload-scheduled-drafts/client#ScheduleMenuItem',
      },
    ])
    expect(pages.admin?.components?.edit?.beforeDocumentControls).toEqual([
      {
        clientProps: { slug: 'plans' },
        path: 'payload-scheduled-drafts/client#ScheduleStatus',
      },
    ])
    expect(pages.admin?.components?.edit?.editMenuItems).toEqual([
      {
        clientProps: { slug: 'plans' },
        path: 'payload-scheduled-drafts/client#ScheduleMenuItem',
      },
    ])
    expect(notes.admin?.components?.edit).toBeUndefined()
  })

  it('adds no edit components when disabled', () => {
    const out = apply({ collections: ['posts'], enabled: false })
    expect(findCollection(out, 'posts').admin?.components?.edit).toBeUndefined()
  })

  it('registers the overview view and nav link after the app own entries', () => {
    const config = baseConfig()
    config.admin = {
      components: {
        afterNavLinks: ['app/AfterNavLink'],
        views: {
          other: {
            Component: 'app/OtherView',
            path: '/other',
          },
        },
      },
    }

    const out = apply({ collections: ['posts'] }, config)
    expect(out.admin?.components?.views?.other).toEqual({
      Component: 'app/OtherView',
      path: '/other',
    })
    expect(out.admin?.components?.views?.scheduledDrafts).toEqual({
      Component: {
        path: 'payload-scheduled-drafts/rsc#Overview',
        serverProps: { slug: 'scheduled-drafts' },
      },
      exact: true,
      meta: { title: 'Scheduled drafts' },
      path: '/scheduled-drafts',
    })
    expect(out.admin?.components?.afterNavLinks).toEqual([
      'app/AfterNavLink',
      {
        clientProps: { slug: 'scheduled-drafts' },
        path: 'payload-scheduled-drafts/client#NavLink',
      },
    ])
  })

  it('follows a custom slug and keeps a custom admin route', () => {
    const config = baseConfig()
    config.routes = { admin: '/cms' }
    const out = apply({ slug: 'plans', collections: ['posts'] }, config)

    expect(out.routes?.admin).toBe('/cms')
    expect(out.admin?.components?.views?.scheduledDrafts).toMatchObject({ path: '/plans' })
    expect(out.admin?.components?.afterNavLinks).toEqual([
      {
        clientProps: { slug: 'plans' },
        path: 'payload-scheduled-drafts/client#NavLink',
      },
    ])
  })

  it('keeps the app own view under the scheduledDrafts key', () => {
    const appView = {
      Component: 'app/CustomScheduledDrafts',
      exact: true,
      path: '/scheduled-drafts' as const,
    }
    const config = baseConfig()
    config.admin = {
      components: {
        afterNavLinks: ['app/AfterNavLink'],
        views: {
          scheduledDrafts: appView,
        },
      },
    }
    const out = apply({ collections: ['posts'] }, config)

    expect(out.admin?.components?.views?.scheduledDrafts).toEqual(appView)
    expect(out.admin?.components?.afterNavLinks).toEqual([
      'app/AfterNavLink',
      {
        clientProps: { slug: 'scheduled-drafts' },
        path: 'payload-scheduled-drafts/client#NavLink',
      },
    ])
  })

  it('adds neither the view nor the nav link when overview is off or disabled', () => {
    const disabledOverview = apply({ collections: ['posts'], overview: false })
    expect(disabledOverview.admin?.components?.views).toBeUndefined()
    expect(disabledOverview.admin?.components?.afterNavLinks).toBeUndefined()

    const disabledPlugin = apply({ collections: ['posts'], enabled: false })
    expect(disabledPlugin.admin?.components?.views).toBeUndefined()
    expect(disabledPlugin.admin?.components?.afterNavLinks).toBeUndefined()
  })

  it('keeps the app own entries when the overview is off', () => {
    const config = baseConfig()
    config.admin = {
      components: {
        afterNavLinks: ['app/AfterNavLink'],
        views: { other: { Component: 'app/OtherView', path: '/other' } },
      },
    }
    const out = apply({ collections: ['posts'], overview: false }, config)

    expect(out.admin?.components?.views).toEqual({
      other: { Component: 'app/OtherView', path: '/other' },
    })
    expect(out.admin?.components?.afterNavLinks).toEqual(['app/AfterNavLink'])
  })

  it('keeps the collection but adds nothing when disabled', () => {
    const out = apply({ collections: ['posts'], enabled: false })
    const schedule = findCollection(out, 'scheduled-drafts')
    const posts = findCollection(out, 'posts')

    expect(schedule).toBeDefined()
    expect(posts.hooks).toBeUndefined()
    expect(draftsOf(posts).schedulePublish).toBe(true)
    expect(out.jobs).toBeUndefined()
    expect(schedule.endpoints).toBeUndefined()
  })

  it('exports only the public server API', () => {
    expect(Object.keys(publicApi).sort()).toEqual([
      'cancelSchedule',
      'getActiveSchedule',
      'pauseSchedule',
      'publishNow',
      'scheduleDraft',
      'scheduledDraftsPlugin',
    ])
  })

  it('stores the normalized options in config.custom under the plugin key', () => {
    const config = baseConfig()
    config.custom = { other: 'value' }
    const out = apply({ collections: ['posts'] }, config)

    expect(out.custom).toMatchObject({
      other: 'value',
      payloadScheduledDrafts: {
        slug: 'scheduled-drafts',
        access: {},
        collections: ['posts'],
        enabled: true,
        overview: true,
        queue: 'default',
        validateOnSchedule: true,
      },
    })
  })

  it('keeps the app onInit and runs it before the startup checks', async () => {
    const events: string[] = []
    const config = baseConfig()
    const appOnInit = vi.fn(() => {
      events.push('app')
    })
    config.onInit = appOnInit

    const out = apply({ collections: ['posts'] }, config)
    expect(out.onInit).toBeTypeOf('function')
    expect(out.onInit).not.toBe(appOnInit)

    const payload = {
      db: {
        beginTransaction: vi.fn(() => Promise.resolve(null)),
        rollbackTransaction: vi.fn(() => Promise.resolve(undefined)),
      },
      find: vi.fn(() => Promise.resolve({ docs: [], totalDocs: 0 })),
      logger: {
        info: vi.fn(() => {
          events.push('info')
        }),
        warn: vi.fn(),
      },
    } as unknown as Payload

    await out.onInit?.(payload)
    expect(appOnInit).toHaveBeenCalledWith(payload)
    expect(events).toEqual(['app', 'info'])
  })
})
