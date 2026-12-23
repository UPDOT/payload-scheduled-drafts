import type { AdminViewConfig, CollectionConfig, Config, Plugin } from 'payload'

import type { NormalizedOptions, ScheduledDraftsOptions } from './types.js'

import { scheduledDraftsCollection } from './collection.js'
import { scheduleEndpoints } from './endpoints.js'
import { publishTask } from './job.js'
import { wrapAccess } from './lock/access.js'
import { lockHooks } from './lock/hooks.js'
import { normalizeOptions, PLUGIN_OPTIONS_KEY } from './options.js'
import { wrapOnInit } from './startup.js'

const addLock = (
  collection: CollectionConfig,
  hooks: ReturnType<typeof lockHooks>,
): CollectionConfig => {
  const existing = collection.hooks ?? {}
  return {
    ...collection,
    hooks: {
      ...existing,
      afterChange: [...(existing.afterChange ?? []), hooks.afterChange],
      afterDelete: [...(existing.afterDelete ?? []), hooks.afterDelete],
      beforeDelete: [hooks.beforeDelete, ...(existing.beforeDelete ?? [])],
      beforeOperation: [hooks.beforeOperation, ...(existing.beforeOperation ?? [])],
      beforeValidate: [hooks.beforeValidate, ...(existing.beforeValidate ?? [])],
    },
  }
}

const addEditComponents = (collection: CollectionConfig, slug: string): CollectionConfig => {
  const admin = collection.admin ?? {}
  const components = admin.components ?? {}
  const edit = components.edit ?? {}
  const clientProps = { slug }
  return {
    ...collection,
    admin: {
      ...admin,
      components: {
        ...components,
        edit: {
          ...edit,
          beforeDocumentControls: [
            ...(edit.beforeDocumentControls ?? []),
            {
              clientProps,
              path: 'payload-scheduled-drafts/client#ScheduleStatus',
            },
          ],
          editMenuItems: [
            ...(edit.editMenuItems ?? []),
            {
              clientProps,
              path: 'payload-scheduled-drafts/client#ScheduleMenuItem',
            },
          ],
        },
      },
    },
  }
}

const disableBuiltInSchedulePublish = (collection: CollectionConfig): CollectionConfig => {
  const versions = collection.versions
  if (!versions || typeof versions !== 'object') {
    return collection
  }
  const drafts = versions.drafts
  if (!drafts || typeof drafts !== 'object') {
    return collection
  }
  return {
    ...collection,
    versions: {
      ...versions,
      drafts: { ...drafts, schedulePublish: false },
    },
  }
}

const OVERVIEW_COMPONENT = 'payload-scheduled-drafts/rsc#Overview'
const NAV_LINK_COMPONENT = 'payload-scheduled-drafts/client#NavLink'

const addOverview = (config: Config, normalized: NormalizedOptions): Config => {
  const admin = config.admin ?? {}
  const components = admin.components ?? {}
  const existingViews = components.views ?? {}
  const overviewView: AdminViewConfig = {
    Component: { path: OVERVIEW_COMPONENT, serverProps: { slug: normalized.slug } },
    exact: true,
    meta: { title: 'Scheduled drafts' },
    path: `/${normalized.slug}`,
  }
  const views = Object.hasOwn(existingViews, 'scheduledDrafts')
    ? existingViews
    : {
        ...existingViews,
        scheduledDrafts: overviewView,
      }
  return {
    ...config,
    admin: {
      ...admin,
      components: {
        ...components,
        afterNavLinks: [
          ...(components.afterNavLinks ?? []),
          {
            clientProps: { slug: normalized.slug },
            path: NAV_LINK_COMPONENT,
          },
        ],
        views,
      },
    },
  }
}

export function scheduledDraftsPlugin(options: ScheduledDraftsOptions): Plugin {
  return (config: Config): Config => {
    const normalized: NormalizedOptions = normalizeOptions(options, config)
    const configured: Config = {
      ...config,
      custom: {
        ...(config.custom ?? {}),
        [PLUGIN_OPTIONS_KEY]: normalized,
      },
    }
    const collections = configured.collections ?? []
    const authCollections = collections
      .filter((collection) => Boolean(collection.auth))
      .map((collection) => collection.slug)
    const hooks = lockHooks(normalized)
    const nextCollections = collections.map((collection) => {
      if (!normalized.enabled || !normalized.collections.includes(collection.slug)) {
        return collection
      }
      const wrapped = wrapAccess(
        addLock(disableBuiltInSchedulePublish(collection), hooks),
        normalized,
      )
      return addEditComponents(wrapped, normalized.slug)
    })
    const baseCollection = scheduledDraftsCollection({ slug: normalized.slug, authCollections })
    const schedulesCollection = normalized.enabled
      ? { ...baseCollection, endpoints: scheduleEndpoints(normalized) }
      : baseCollection
    const withCollection: Config = {
      ...configured,
      collections: [...nextCollections, schedulesCollection],
    }
    if (!normalized.enabled) {
      return withCollection
    }
    const withJobs: Config = {
      ...withCollection,
      jobs: {
        ...configured.jobs,
        tasks: [...(configured.jobs?.tasks ?? []), publishTask(normalized)],
      },
    }
    const withOverview = normalized.overview ? addOverview(withJobs, normalized) : withJobs
    return {
      ...withOverview,
      onInit: wrapOnInit(withOverview.onInit, normalized),
    }
  }
}

export {
  cancelSchedule,
  getActiveSchedule,
  pauseSchedule,
  publishNow,
  scheduleDraft,
} from './server.js'
export type {
  OverviewRow,
  ScheduledDraft,
  ScheduledDraftsOptions,
  ScheduleStatus,
} from './types.js'
