import type { CollectionAfterChangeHook, CollectionBeforeChangeHook, Config } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { postgresAdapter } from '@payloadcms/db-postgres'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import fs from 'fs'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import path from 'path'
import { buildConfig } from 'payload'
import sharp from 'sharp'
import { fileURLToPath } from 'url'

import { scheduledDraftsPlugin } from '../src/index.js'
import { devUser } from './helpers/credentials.js'

const filename = fileURLToPath(import.meta.url)
const dirname = path.dirname(filename)

if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

/**
 * Test-only hooks for the publish job integration tests. Tests reset these in beforeEach.
 */
export const scheduleTestHooks = {
  afterChange: [] as Array<{ collection: string; id?: unknown; status?: unknown }>,
  afterChangeFailure: null as Error | null,
  beforeChangeFailure: false,
}

const testBeforeChange: CollectionBeforeChangeHook = () => {
  if (scheduleTestHooks.beforeChangeFailure) {
    throw new Error('Temporary publish failure')
  }
}

const testAfterChange: CollectionAfterChangeHook = ({ collection, doc }) => {
  const target = doc as unknown as { _status?: unknown; id?: unknown }
  scheduleTestHooks.afterChange.push({
    id: target.id,
    collection: collection.slug,
    status: target._status,
  })
  if (scheduleTestHooks.afterChangeFailure) {
    throw scheduleTestHooks.afterChangeFailure
  }
}

/**
 * Picks the database from TEST_DB: sqlite (default, file dev/test.db), postgres (DATABASE_URL)
 * or mongodb (an in-memory replica set).
 */
let memoryDB: MongoMemoryReplSet | undefined

/** Stops the in-memory MongoDB started for TEST_DB=mongodb. Call it after payload.destroy(). */
export const stopTestDb = async (): Promise<void> => {
  await memoryDB?.stop()
  memoryDB = undefined
}

const buildDatabase = async (): Promise<Config['db']> => {
  const kind = process.env.TEST_DB || 'sqlite'

  if (kind === 'postgres') {
    return postgresAdapter({
      pool: { connectionString: process.env.DATABASE_URL || '' },
      push: true,
    })
  }

  if (kind === 'mongodb') {
    memoryDB = await MongoMemoryReplSet.create({
      replSet: { count: 1, dbName: 'payloadmemory' },
    })
    return mongooseAdapter({ ensureIndexes: true, url: `${memoryDB.getUri()}&retryWrites=true` })
  }

  if (process.env.VITEST) {
    const dbFile = path.resolve(dirname, 'test.db')
    // Tests start from a clean file. The dev server builds this config once per bundle, so it
    // must not delete a file another bundle already has open.
    fs.rmSync(dbFile, { force: true })
    // Payload's SQLite adapter runs without transactions unless `transactionOptions` is set, and
    // then a failed save keeps its audit entry. Apps on SQLite must set it.
    return sqliteAdapter({ client: { url: `file:${dbFile}` }, transactionOptions: {} })
  }

  // The dev server keeps its database between restarts and does not use transactions:
  // overlapping write transactions break the SQLite driver.
  const dbFile = path.resolve(dirname, 'dev.db')
  return sqliteAdapter({ client: { url: `file:${dbFile}` } })
}

const buildDevConfig = async () => {
  fs.mkdirSync(path.resolve(dirname, 'uploads'), { recursive: true })

  return buildConfig({
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
      user: 'users',
    },
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [
          {
            name: 'role',
            type: 'select',
            defaultValue: 'editor',
            options: ['admin', 'editor', 'viewer'],
            required: true,
          },
        ],
      },
      {
        slug: 'posts',
        access: {
          read: ({ req }) => {
            const user = req.user as { role?: string } | null
            if (user?.role === 'admin') {
              return true
            }
            const pattern = req.payload.db.name === 'mongoose' ? 'secret' : 'secret%'
            return { title: { not_like: pattern } }
          },
          update: ({ req }) => {
            const user = req.user
            return user ? user.role !== 'viewer' : false
          },
        },
        admin: {
          useAsTitle: 'title',
        },
        fields: [
          { name: 'title', type: 'text', required: true },
          { name: 'content', type: 'textarea' },
          { name: 'localizedNote', type: 'text', localized: true },
        ],
        hooks: {
          afterChange: [testAfterChange],
          beforeChange: [testBeforeChange],
        },
        trash: true,
        versions: { drafts: true },
      },
      {
        slug: 'pages',
        admin: {
          useAsTitle: 'title',
        },
        fields: [
          { name: 'title', type: 'text', required: true },
          { name: 'content', type: 'textarea' },
          { name: 'localizedNote', type: 'text', localized: true },
        ],
        hooks: {
          afterChange: [testAfterChange],
          beforeChange: [testBeforeChange],
        },
        versions: { drafts: { autosave: true } },
      },
      {
        slug: 'files',
        fields: [{ name: 'alt', type: 'text' }],
        hooks: {
          afterChange: [testAfterChange],
          beforeChange: [testBeforeChange],
        },
        upload: {
          staticDir: path.resolve(dirname, 'uploads'),
        },
        versions: { drafts: true },
      },
      {
        slug: 'notes',
        fields: [{ name: 'title', type: 'text' }],
      },
    ],
    db: await buildDatabase(),
    editor: lexicalEditor(),
    // DEV_AUTORUN=1 runs due jobs every minute. The tests run jobs themselves.
    ...(process.env.DEV_AUTORUN ? { jobs: { autoRun: [{ cron: '* * * * *' }] } } : {}),
    localization: {
      defaultLocale: 'en',
      locales: ['en', 'es'],
    },
    // The e2e tests sign in as the dev user, so the dev server makes sure one exists.
    onInit: async (payload) => {
      if (process.env.VITEST) {
        return
      }
      const existing = await payload.find({
        collection: 'users',
        limit: 1,
        where: { email: { equals: devUser.email } },
      })
      if (existing.totalDocs === 0) {
        await payload.create({
          collection: 'users',
          data: { email: devUser.email, password: devUser.password, role: 'admin' },
        })
      }
    },
    plugins: [scheduledDraftsPlugin({ collections: ['posts', 'pages', 'files'] })],
    secret: process.env.PAYLOAD_SECRET ?? 'dev-secret-not-for-production',
    sharp,
    typescript: {
      // Payload's background run cannot find a config in dev/ and loops forever.
      // Use `bun run generate:types` instead.
      autoGenerate: false,
      outputFile: path.resolve(dirname, 'payload-types.ts'),
    },
  })
}

export default buildDevConfig()
