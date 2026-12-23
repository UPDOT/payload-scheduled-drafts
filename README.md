# payload-scheduled-drafts

Schedule one draft per document to publish later. The document stays locked until it publishes or someone pauses the schedule. Pausing unlocks it so editors can make changes. Rescheduling locks the current draft again. Every schedule is shown in an overview with its status and actions.

## Requirements

- Payload 3.90.0 or newer (`payload`, `@payloadcms/next`, `@payloadcms/ui`, `@payloadcms/translations`).
- React 19 and React DOM 19.
- The Next.js range accepted by your `@payloadcms/next` version.
- Node.js versions allowed by `package.json`: `^22.23.5`, `^24.22.3` or `>=26.13.1`.
- Every collection in `collections` must have drafts enabled (`versions.drafts`).

## Install

```sh
npm install payload-scheduled-drafts
```

With Bun or pnpm, use `bun add payload-scheduled-drafts` or `pnpm add payload-scheduled-drafts`.

After install, generate Payload's admin import map:

```sh
npx payload generate:importmap
```

With Bun, run `bunx payload generate:importmap`. Use your package runner of choice. Restart the admin after generating the import map.

## Quick start

```ts
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { buildConfig } from 'payload'
import { scheduledDraftsPlugin } from 'payload-scheduled-drafts'

export default buildConfig({
  admin: { user: 'users' },
  collections: [
    { slug: 'users', auth: true, fields: [] },
    {
      slug: 'posts',
      fields: [{ name: 'title', type: 'text', required: true }],
      versions: { drafts: true },
    },
  ],
  db: sqliteAdapter({ client: { url: 'file:./payload.db' } }),
  plugins: [scheduledDraftsPlugin({ collections: ['posts'] })],
  secret: process.env.PAYLOAD_SECRET || '',
})
```

The plugin adds a hidden `scheduled-drafts` collection, a `publishScheduledDraft` job task, collection hooks and access wrappers, edit-view controls, and the overview at `/admin/scheduled-drafts`. It stores its collection on the database schema even when `enabled` is `false`. With `enabled: false`, it adds no hooks, task, endpoints or admin UI.

## Options

| Option               | Type                                                       | Default              | Description                                                                                |
| -------------------- | ---------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------ |
| `collections`        | `string[]`                                                 | required             | Collections that can be scheduled. Each must exist and have drafts enabled.                |
| `enabled`            | `boolean`                                                  | `true`               | Turns the plugin actions off. The collection stays so the database schema does not change. |
| `slug`               | `string`                                                   | `'scheduled-drafts'` | Slug for the schedule collection, endpoints and overview path.                             |
| `queue`              | `string`                                                   | `'default'`          | Payload job queue used for publish jobs.                                                   |
| `overview`           | `boolean`                                                  | `true`               | Adds the overview admin view and navigation link.                                          |
| `validateOnSchedule` | `boolean`                                                  | `true`               | Validates the draft's default locale when a schedule is created.                           |
| `access.schedule`    | `({ collection, id, req }) => boolean \| Promise<boolean>` | none                 | Extra permission check on top of the target collection's publish permission.               |

## What editors can do

- **Schedule publish** from the document's dot menu. The dialog asks for a date, time and time zone. Unsaved changes are saved as a draft first. If the save fails, nothing is scheduled. Past dates and invalid dates are rejected. A successful schedule locks the document and shows a **Scheduled** pill with a date and time.
- **Pause to edit** from the pill menu. It keeps the date and time zone, removes the queued job and unlocks the document. Opening **Schedule publish** again pre-fills the saved date and time zone. Scheduling again reuses the same schedule record and locks the latest draft.
- **Publish now** from the pill menu or the overview. It publishes immediately as the signed-in user and completes the schedule.
- **Delete schedule** from the pill menu or the overview. It unlocks the document and keeps the draft unchanged.
- **Overview** at `/admin/scheduled-drafts`. It has a navigation link, status filters, pagination, row actions, an empty state, and an overdue hint when a scheduled row is more than five minutes late. Rows for documents the signed-in user cannot read are not shown.
- Publishing a paused document by hand cancels its schedule. Deleting a paused document also cancels its schedule.

## How the lock works

A document is locked while its schedule status is `scheduled`. Pausing, failing, cancelling or publishing unlocks it.

- Updates, deletes, version restores and autosaves of a locked document are rejected with status `423`. This includes Local API writes and writes with `overrideAccess: true`.
- Upload file replacement is rejected before file work starts.
- Bulk edits leave locked documents unchanged and save the unlocked ones. With `overrideAccess: true`, the locked document appears in the operation's errors.
- The admin makes locked fields read-only and hides the schedule menu item until the schedule is paused.
- Raw `payload.db.*` writes skip hooks. The publish job compares the latest version with the scheduled version and marks the schedule `failed` with "The content changed after it was scheduled." instead of publishing changed content.
- The plugin's own publish and schedule management use an internal request marker to pass the lock. Direct REST and GraphQL writes to the schedule collection are refused.

## Running jobs

A schedule publishes at the first job run after its `publishAt` time. Payload does not wake up at the exact time. The job is queued with `waitUntil` set to `publishAt`, and a runner picks it up on its next run after that time.

### Long-running server

Use `jobs.autoRun` in the Payload config:

```ts
export default buildConfig({
  // ...your config
  jobs: {
    autoRun: [{ cron: '* * * * *', limit: 100, queue: 'default' }],
  },
})
```

`cron: '* * * * *'` runs the queue every minute. The first run after `publishAt` publishes the draft.

### Serverless

Do not use `jobs.autoRun` on serverless platforms. Add a scheduled HTTP request to Payload's jobs run endpoint and protect it with a secret in `jobs.access.run`:

```ts
const cronSecret = process.env.CRON_SECRET

export default buildConfig({
  // ...your config
  jobs: {
    access: {
      run: ({ req }) => {
        return Boolean(cronSecret) && req.headers.get('authorization') === `Bearer ${cronSecret}`
      },
    },
  },
})
```

Call the endpoint on a schedule with the same secret:

```sh
curl -fsS -H "Authorization: Bearer $CRON_SECRET" \
  "https://example.com/api/payload-jobs/run?limit=100"
```

If you changed Payload's API route, use that route instead of `/api`. The endpoint is a GET request.

With this rule, only requests carrying the secret can run jobs over HTTP. Without `jobs.access.run`, Payload lets any signed-in user do it.

If you set the plugin's `queue` option, run that queue: `queue: 'your-queue'` in `autoRun`, or `&queue=your-queue` in the request.

## Who may schedule

Creating, pausing, cancelling or publishing a schedule requires a signed-in user. The user must pass the target collection's `update` access for `_status: 'published'` on that document, plus `access.schedule` when configured. Signed-out requests are refused even when collection update access is public.

The publish runs as the user who queued the schedule (`scheduledBy`). Both permission checks run again at publish time. If that user is deleted or has lost either permission, the schedule fails and the document is unlocked; the plugin never falls back to `overrideAccess: true`.

## Failures and retries

- Validation errors, permission errors, a missing document, a deleted scheduling user, or content changed after scheduling fail immediately. The schedule becomes `failed` with a readable `error`, the document is unlocked, and the attempt is rolled back when the database has transactions.
- Other errors are retried. The task uses 3 retries with exponential backoff starting at 5 seconds, so a persistent error is attempted four times. The schedule stays `scheduled` and the document stays locked while it retries.
- After the last failed attempt, the schedule becomes `failed` with "Publishing failed after several attempts." and the document is unlocked.

## Server functions

The package main export provides:

- `scheduledDraftsPlugin`
- `scheduleDraft({ collection, id, publishAt, req, timezone? })`
- `pauseSchedule({ scheduleId, req })`
- `cancelSchedule({ scheduleId, req })`
- `publishNow({ scheduleId, req })`
- `getActiveSchedule({ collection, id, req })`

Types exported from the main entry: `ScheduledDraftsOptions`, `ScheduledDraft`, `ScheduleStatus`, `OverviewRow`. All server functions read the plugin's normalized options from the running Payload config, so callers do not pass options. They use `req` for permissions and transactions. `getActiveSchedule` only reads and checks no permissions, so check access before showing its result.

```ts
import type { Payload, TypedUser } from 'payload'

import { createLocalReq } from 'payload'
import {
  cancelSchedule,
  getActiveSchedule,
  publishNow,
  scheduleDraft,
} from 'payload-scheduled-drafts'

export async function rescheduleDraft(
  payload: Payload,
  user: TypedUser,
  postId: number | string,
  publishAt: Date,
) {
  const req = await createLocalReq({ user }, payload)
  const active = await getActiveSchedule({ collection: 'posts', id: postId, req })
  if (active) {
    await cancelSchedule({ scheduleId: active.id, req })
  }
  return scheduleDraft({ collection: 'posts', id: postId, publishAt, req })
}

export async function publishScheduledDraft(
  payload: Payload,
  user: TypedUser,
  scheduleId: number | string,
) {
  const req = await createLocalReq({ user }, payload)
  return publishNow({ scheduleId, req })
}
```

`publishNow` and the scheduled publish job use the requesting user. `scheduleDraft` checks the same permissions as the REST endpoint.

## REST endpoints

Default paths use the configured `slug` (default `scheduled-drafts`) and Payload's API route (default `/api`). Every endpoint requires a signed-in user with the permissions described above. Errors return `{ "errors": [{ "message": "..." }] }` with the matching HTTP status.

| Method and path                              | Body                                                                                                                            | Returns                                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `GET /api/scheduled-drafts/list`             | Query: `status` (comma-separated, default `failed,paused,scheduled`), `collection`, `id`, `page`, `limit` (default 20, max 100) | `{ docs, page, totalDocs, totalPages }`; with `collection` and `id`, also `canSchedule` |
| `POST /api/scheduled-drafts/schedule`        | `{ collection, id, publishAt, timezone? }`. `publishAt` must have an explicit offset or `Z` and be in the future.               | `{ doc }`                                                                               |
| `POST /api/scheduled-drafts/:id/pause`       | none                                                                                                                            | `{ doc }`                                                                               |
| `POST /api/scheduled-drafts/:id/publish-now` | none                                                                                                                            | `{ doc }`                                                                               |
| `POST /api/scheduled-drafts/:id/cancel`      | none                                                                                                                            | `{ doc }`                                                                               |

Typical statuses: `400` for invalid input, past dates, malformed JSON or an incomplete draft; `401` when signed out; `403` without publish permission or when `access.schedule` returns false; `404` for an unknown collection or schedule; `409` when the document already has an active schedule or the schedule is already finished. `publishAt` with an offset is stored as the same instant in UTC.

## Databases

Postgres, and MongoDB with a replica set, are recommended for several editors. The plugin uses transactions for schedule changes and publishing. If the database has no transactions, the plugin logs one info line at startup saying a publish that fails half way cannot be fully undone. Mongo without a replica set has no transactions.

SQLite works with Payload's default settings. With `transactionOptions` on, overlapping saves can leave the SQLite driver's connection unusable, with or without this plugin. Keep that in mind if you enable SQLite transactions in an application with several editors.

## Moving from built-in schedulePublish

On its enabled collections, the plugin sets Payload's built-in `versions.drafts.schedulePublish` to `false`. This switches off built-in scheduled publish and scheduled unpublish on those collections. Collections not listed in the plugin keep their own setting.

The plugin does not support scheduled unpublish. If you need to unpublish later, use another workflow.

Existing built-in `schedulePublish` jobs that are still waiting remain in `payload-jobs`. At startup the plugin logs one warning per enabled collection with the count of waiting built-in jobs and states that they will still run. Clear or run those jobs before relying on the new controls, and reschedule documents you want to lock under this plugin.

## Limits

- One schedule per document at a time. Completed, cancelled and failed records remain as history.
- All locales publish together.
- Only the default locale is validated when scheduling (when `validateOnSchedule` is on). The publish job validates again.
- No globals.
- No scheduled unpublish.
- The overview covers at most 1000 schedules.
- Payload hides the dot menu from users who can neither create nor delete documents, so they do not see **Schedule publish** there.
- Run Payload's import map generator after install or after changing the plugin options that affect admin components.
