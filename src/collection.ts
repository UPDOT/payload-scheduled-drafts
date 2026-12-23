import type { CollectionConfig, Endpoint } from 'payload'

export function scheduledDraftsCollection(args: {
  authCollections: string[]
  endpoints?: Endpoint[]
  slug: string
}): CollectionConfig {
  const { slug, authCollections, endpoints } = args
  return {
    slug,
    access: {
      create: () => false,
      delete: () => false,
      read: () => false,
      update: () => false,
    },
    admin: {
      hidden: true,
    },
    ...(endpoints === undefined ? {} : { endpoints }),
    fields: [
      { name: 'targetCollection', type: 'text', index: true, required: true },
      { name: 'targetId', type: 'text', index: true, required: true },
      {
        name: 'status',
        type: 'select',
        index: true,
        options: ['scheduled', 'paused', 'published', 'failed', 'cancelled'],
        required: true,
      },
      { name: 'publishAt', type: 'date', required: true },
      { name: 'timezone', type: 'text' },
      { name: 'revision', type: 'number', required: true },
      {
        name: 'scheduledBy',
        type: 'relationship',
        relationTo: authCollections,
      },
      { name: 'versionId', type: 'text' },
      { name: 'versionUpdatedAt', type: 'text' },
      { name: 'jobId', type: 'text' },
      { name: 'error', type: 'textarea' },
      { name: 'completedAt', type: 'date' },
      { name: 'activeKey', type: 'text', index: true, required: true, unique: true },
      { name: 'touchedAt', type: 'date' },
    ],
    graphQL: false,
    timestamps: true,
  }
}
