import type {
  APIRequestContext,
  APIResponse,
  Browser,
  BrowserContext,
  Locator,
  Page,
} from '@playwright/test'

import AxeBuilder from '@axe-core/playwright'
import { expect, request as playwrightRequest, test } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

import { devUser } from './helpers/credentials.js'

const BASE_URL = 'http://localhost:3107'
const PASSWORD = 'test-password'
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR
const TERMINAL_REASON = 'The user who scheduled this no longer exists.'
const OVERDUE_NOTICE =
  'Some schedules are past their time. Check that a job runner is active for this site.'
const EMPTY_ACTIVE = 'Nothing is scheduled. Open a draft and choose Schedule publish.'
const EMPTY_OTHER = 'No schedules with this status.'

type Role = 'admin' | 'editor' | 'viewer'
type Collection = 'pages' | 'posts'
type StorageState = Awaited<ReturnType<APIRequestContext['storageState']>>

interface Account {
  email: string
  id: number | string
  password: string
  role: Role
  token: string
}

let api: APIRequestContext
let counter = 0
let runId = 0
const accounts: Partial<Record<Role, Account>> = {}
const storageStates: Partial<Record<Role, StorageState>> = {}

const unique = (label: string): string => `${label}-${runId}-${(counter += 1)}`

const tokens = (): Record<Role, string> => ({
  admin: accounts.admin?.token ?? '',
  editor: accounts.editor?.token ?? '',
  viewer: accounts.viewer?.token ?? '',
})

const authHeaders = (token: string): Record<string, string> => ({
  Authorization: `JWT ${token}`,
})

const okJson = async <T>(response: APIResponse, label: string): Promise<T> => {
  const text = await response.text()
  expect(response.ok(), `${label} (${response.status()}): ${text}`).toBeTruthy()
  return (text ? JSON.parse(text) : {}) as T
}

const loginAs = async (
  email: string,
  password: string,
): Promise<{ state: StorageState; token: string }> => {
  const context = await playwrightRequest.newContext({ baseURL: BASE_URL })
  try {
    const response = await context.post('/api/users/login', { data: { email, password } })
    const body = await okJson<{ token: string }>(response, `login ${email}`)
    const state = await context.storageState()
    return { state, token: body.token }
  } finally {
    await context.dispose()
  }
}

const createUserWithToken = async (
  role: Role,
  token: string,
  label: string = role,
): Promise<Account> => {
  const email = `${unique(label)}@example.com`
  const response = await api.post('/api/users', {
    data: { email, password: PASSWORD, role },
    headers: authHeaders(token),
  })
  const body = await okJson<{ doc: { id: number | string } }>(response, `create user ${email}`)
  return { id: body.doc.id, email, password: PASSWORD, role, token: '' }
}

const createDraft = async (
  collection: Collection,
  title: string,
  token = tokens().editor,
): Promise<{ id: number | string; title: string }> => {
  const response = await api.post(`/api/${collection}?draft=true&locale=en`, {
    data: { _status: 'draft', content: `content for ${title}`, title },
    headers: authHeaders(token),
  })
  const body = await okJson<{ doc: { id: number | string } }>(
    response,
    `create draft ${collection}`,
  )
  return { id: body.doc.id, title }
}

const getDoc = async (
  collection: Collection,
  id: number | string,
  options?: { draft?: boolean },
): Promise<Record<string, unknown>> => {
  const draft = options?.draft ? '&draft=true' : ''
  const response = await api.get(`/api/${collection}/${String(id)}?locale=en${draft}`, {
    headers: authHeaders(tokens().admin),
  })
  const body = await okJson<{ doc?: Record<string, unknown> } & Record<string, unknown>>(
    response,
    `get ${collection} doc`,
  )
  return body.doc ?? body
}

const scheduleViaApi = async (
  collection: Collection,
  id: number | string,
  args: { publishAt: Date; timezone?: string; token?: string },
): Promise<{ id: number | string }> => {
  const response = await api.post('/api/scheduled-drafts/schedule', {
    data: {
      id,
      collection,
      publishAt: args.publishAt.toISOString(),
      timezone: args.timezone ?? 'UTC',
    },
    headers: authHeaders(args.token ?? tokens().editor),
  })
  const body = await okJson<{ doc: { id: number | string } }>(response, 'schedule via api')
  return body.doc
}

const cleanupSchedules = async (collection: Collection, id: number | string): Promise<void> => {
  const response = await api.get(
    `/api/scheduled-drafts/list?collection=${collection}&id=${String(id)}&status=scheduled,paused&limit=20`,
    { headers: authHeaders(tokens().admin) },
  )
  const body = await okJson<{ docs: Array<{ id: number | string }> }>(response, 'list cleanup')
  for (const row of body.docs) {
    await api.post(`/api/scheduled-drafts/${String(row.id)}/cancel`, {
      headers: authHeaders(tokens().admin),
    })
  }
}

const futureDate = (minutes = 30): Date => {
  const date = new Date(Date.now() + minutes * 60_000)
  date.setSeconds(0, 0)
  return date
}

const zonedInputValue = (date: Date, timeZone: string): string => {
  const parts = new Intl.DateTimeFormat('en-US', {
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
    minute: '2-digit',
    month: '2-digit',
    timeZone,
    year: 'numeric',
  }).formatToParts(date)
  const values: Record<string, string> = {}
  for (const part of parts) {
    values[part.type] = part.value
  }
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`
}

const openEditor = async (
  browser: Browser,
  role: Role,
  collection: Collection,
  id: number | string,
): Promise<{ context: BrowserContext; page: Page }> => {
  const state = storageStates[role]
  if (!state) {
    throw new Error(`Missing storage state for ${role}`)
  }
  const context = await browser.newContext({
    baseURL: BASE_URL,
    storageState: state,
    timezoneId: 'UTC',
  })
  const page = await context.newPage()
  await page.goto(`/admin/collections/${collection}/${String(id)}?locale=en`)
  await expect(page.locator('form[data-form-ready="true"]').first()).toBeVisible()
  return { context, page }
}

const dotsButton = (page: Page): Locator => page.locator('button:has(.doc-controls__dots)')

const openScheduleDialog = async (page: Page): Promise<Locator> => {
  const dots = dotsButton(page)
  await expect(dots).toBeVisible()
  await expect(dots).toBeEnabled()
  await dots.click()
  const item = page.getByTestId('scheduled-drafts-schedule-menu-item')
  await expect(item).toBeVisible()
  await item.click()
  const form = page.getByTestId('scheduled-drafts-dialog')
  await expect(form).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Schedule publish' })).toBeVisible()
  return form
}

const openPillMenu = async (page: Page): Promise<Locator> => {
  const trigger = page.locator('button:has([data-testid="scheduled-drafts-pill"])')
  await expect(trigger).toBeVisible()
  await expect(trigger).toBeEnabled()
  await trigger.click()
  const menu = page.getByTestId('scheduled-drafts-pill-menu')
  await expect(menu).toBeVisible()
  return menu
}

const submitScheduleDialog = async (
  page: Page,
  form: Locator,
  value: string,
  timeZone: string,
): Promise<void> => {
  await form.locator('select').selectOption(timeZone)
  await form.locator('input[type="datetime-local"]').fill(value)
  await form.getByRole('button', { name: 'Schedule', exact: true }).click()
  await expect(form).toBeHidden()
}

const readPill = (page: Page): Locator => page.getByTestId('scheduled-drafts-pill')

const waitForDrawerSettled = async (page: Page): Promise<void> => {
  await page.waitForFunction(() => {
    const content = document.querySelector('.drawer__content')
    return !content || getComputedStyle(content).opacity === '1'
  })
}

const setTheme = async (page: Page, theme: 'dark' | 'light'): Promise<void> => {
  await page.evaluate((value) => {
    document.documentElement.setAttribute('data-theme', value)
  }, theme)
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          resolve()
        })
      }),
  )
}

const saveShot = async (locator: Locator, name: string): Promise<void> => {
  if (!SCREENSHOT_DIR) {
    return
  }
  await locator.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, name) })
}

const analyzeElements = async (page: Page, selectors: string[]): Promise<void> => {
  let builder = new AxeBuilder({ page })
  for (const selector of selectors) {
    builder = builder.include(selector)
  }
  const results = await builder.analyze()
  const details = results.violations.map((violation) => ({
    id: violation.id,
    help: violation.help,
    nodes: violation.nodes.map((node) => node.target),
  }))
  expect(details, JSON.stringify(details, null, 2)).toEqual([])
}

const createFailedSchedule = async (
  collection: Collection,
  title: string,
): Promise<{ doc: { id: number | string; title: string }; scheduleId: number | string }> => {
  const doc = await createDraft(collection, title)
  const temporary = await createUserWithToken('editor', tokens().admin, 'temporary')
  const temporaryLogin = await loginAs(temporary.email, PASSWORD)
  const publishAt = new Date(Date.now() + 4000)
  publishAt.setMilliseconds(0)
  await okJson<{ doc: { id: number | string } }>(
    await api.post('/api/scheduled-drafts/schedule', {
      data: {
        id: doc.id,
        collection,
        publishAt: publishAt.toISOString(),
        timezone: 'UTC',
      },
      headers: authHeaders(temporaryLogin.token),
    }),
    'schedule as temporary user',
  )
  await okJson(
    await api.delete(`/api/users/${String(temporary.id)}`, {
      headers: authHeaders(tokens().admin),
    }),
    'delete temporary user',
  )
  const waitMs = publishAt.getTime() + 1000 - Date.now()
  if (waitMs > 0) {
    await new Promise((resolve) => {
      setTimeout(resolve, waitMs)
    })
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await okJson(
      await api.get('/api/payload-jobs/run?limit=20', {
        headers: authHeaders(tokens().admin),
      }),
      'run jobs',
    )
    const rows = await listDocumentSchedules(collection, doc.id, 'failed')
    const failed = rows.find((row) => row.status === 'failed')
    if (failed) {
      return { doc, scheduleId: failed.id }
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 500)
    })
  }
  throw new Error(`Failed schedule was not created for ${title}`)
}

const listDocumentSchedules = async (
  collection: Collection,
  id: number | string,
  statuses = 'scheduled,paused,failed,published,cancelled',
  token = tokens().admin,
): Promise<Array<{ error?: null | string; id: number | string; status?: string }>> => {
  const response = await api.get(
    `/api/scheduled-drafts/list?collection=${collection}&id=${String(id)}&status=${encodeURIComponent(
      statuses,
    )}&limit=100`,
    { headers: authHeaders(token) },
  )
  const body = await okJson<{
    docs: Array<{ error?: null | string; id: number | string; status?: string }>
  }>(response, 'list document schedules')
  return body.docs
}

const openOverview = async (
  browser: Browser,
  role: Role,
  options?: {
    timezoneId?: string
    url?: string
    viewport?: { height: number; width: number }
  },
): Promise<{ context: BrowserContext; page: Page }> => {
  const state = storageStates[role]
  if (!state) {
    throw new Error(`Missing storage state for ${role}`)
  }
  const context = await browser.newContext({
    baseURL: BASE_URL,
    storageState: state,
    timezoneId: options?.timezoneId ?? 'UTC',
    viewport: options?.viewport ?? { height: 900, width: 1280 },
  })
  const page = await context.newPage()
  await page.goto(options?.url ?? '/admin/scheduled-drafts')
  await expect(page.getByTestId('scheduled-drafts-overview')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Scheduled drafts', level: 1 })).toBeVisible()
  return { context, page }
}

const overviewRow = (page: Page, title: string): Locator =>
  page.getByTestId('scheduled-drafts-overview').locator('tbody tr').filter({ hasText: title })

const overviewRows = (page: Page): Locator =>
  page.getByTestId('scheduled-drafts-overview').locator('tbody tr')

const openRowActions = async (page: Page, row: Locator, title: string): Promise<Locator> => {
  const trigger = row.getByRole('button', { name: `Actions for ${title}` })
  await expect(trigger).toBeVisible()
  await expect(trigger).toBeEnabled()
  await trigger.click()
  const menu = page.getByRole('menu', { name: `Actions for ${title}` })
  await expect(menu).toBeVisible()
  return menu
}

const confirmAction = async (
  page: Page,
  label: 'Delete schedule' | 'Publish now',
): Promise<void> => {
  const modal = page.locator('.confirmation-modal')
  await expect(modal).toBeVisible()
  await expect(modal).toContainText(`${label}?`)
  await modal.getByRole('button', { name: label, exact: true }).click()
}

const emptyListResponse = (): {
  docs: never[]
  page: number
  totalDocs: number
  totalPages: number
} => ({ docs: [], page: 1, totalDocs: 0, totalPages: 0 })

const syntheticRow = (
  title: string,
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  canManage: false,
  collection: 'posts',
  collectionLabel: 'Post',
  documentId: id,
  error: null,
  overdue: false,
  publishAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  scheduledByLabel: 'Admin',
  status: 'scheduled',
  timezone: 'UTC',
  title,
  ...overrides,
})

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  runId = Date.now()
  if (SCREENSHOT_DIR) {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })
  }
  api = await playwrightRequest.newContext({ baseURL: BASE_URL })

  const devLogin = await loginAs(devUser.email, devUser.password)
  for (const role of ['admin', 'editor', 'viewer'] as const) {
    const created = await createUserWithToken(role, devLogin.token)
    const login = await loginAs(created.email, PASSWORD)
    accounts[role] = { ...created, token: login.token }
    storageStates[role] = login.state
  }
})

test.afterAll(async () => {
  await api.dispose()
})

test('1. posts: schedule locks without reload, pause prefills and reschedules, publish now', async ({
  browser,
}) => {
  const doc = await createDraft('posts', unique('posts-flow'))
  const typedContent = `typed-content-${runId}-${Date.now()}`
  const { context, page } = await openEditor(browser, 'editor', 'posts', doc.id)

  try {
    const content = page.locator('#field-content')
    const title = page.locator('#field-title')
    await content.fill(typedContent)
    const marker = `marker-${Date.now()}`
    await page.evaluate((value) => {
      const target = window as unknown as { __scheduledDraftsMarker?: string }
      target.__scheduledDraftsMarker = value
    }, marker)

    const zone = 'Asia/Kolkata'
    const publishDate = futureDate(45)
    const dateValue = zonedInputValue(publishDate, zone)
    const form = await openScheduleDialog(page)
    await form.locator('select').selectOption(zone)
    await form.locator('input[type="datetime-local"]').fill(dateValue)
    const drawer = page.locator('.drawer__content').first()
    await setTheme(page, 'light')
    await saveShot(drawer, 'dialog-light.png')
    await setTheme(page, 'dark')
    await saveShot(drawer, 'dialog-dark.png')
    await setTheme(page, 'light')
    await form.getByRole('button', { name: 'Schedule', exact: true }).click()
    await expect(form).toBeHidden()

    const pill = readPill(page)
    await expect(pill).toContainText('Scheduled')
    await expect(title).toBeDisabled()
    await expect(content).toBeDisabled()
    await expect(page.getByTestId('scheduled-drafts-schedule-menu-item')).toHaveCount(0)
    const markerAfterSchedule = await page.evaluate(
      () => (window as unknown as { __scheduledDraftsMarker?: string }).__scheduledDraftsMarker,
    )
    expect(markerAfterSchedule).toBe(marker)

    await setTheme(page, 'light')
    await saveShot(pill, 'scheduled-pill-light.png')
    await setTheme(page, 'dark')
    await saveShot(pill, 'scheduled-pill-dark.png')
    await setTheme(page, 'light')

    await page.reload()
    await expect(page.locator('form[data-form-ready="true"]').first()).toBeVisible()
    await expect(readPill(page)).toContainText('Scheduled')
    await expect(title).toBeDisabled()
    await expect(content).toHaveValue(typedContent)

    const menu = await openPillMenu(page)
    await menu.getByRole('menuitem', { name: 'Pause to edit' }).click()
    const pausedPill = readPill(page)
    await expect(pausedPill).toContainText('Paused')
    const pausedText = (await pausedPill.textContent()) ?? ''
    expect(pausedText).toMatch(/\d{1,2}:\d{2}/)
    expect(pausedText).toContain(String(publishDate.getUTCFullYear()))
    await expect(title).toBeEnabled()
    await expect(content).toBeEnabled()

    await setTheme(page, 'light')
    await saveShot(pausedPill, 'paused-pill-light.png')
    await setTheme(page, 'dark')
    await saveShot(pausedPill, 'paused-pill-dark.png')
    await setTheme(page, 'light')

    const prefilled = await openScheduleDialog(page)
    await expect(prefilled.locator('input[type="datetime-local"]')).toHaveValue(dateValue)
    await expect(prefilled.locator('select')).toHaveValue(zone)
    await prefilled.getByRole('button', { name: 'Schedule', exact: true }).click()
    await expect(prefilled).toBeHidden()
    await expect(readPill(page)).toContainText('Scheduled')
    await expect(title).toBeDisabled()

    const publishMenu = await openPillMenu(page)
    await publishMenu.getByRole('menuitem', { name: 'Publish now' }).click()
    const confirm = page.locator('.confirmation-modal')
    await expect(confirm).toBeVisible()
    await expect(confirm).toContainText('Publish now?')
    await confirm.getByRole('button', { name: 'Publish now' }).click()
    await expect(readPill(page)).toHaveCount(0)

    const live = await getDoc('posts', doc.id)
    expect(live._status).toBe('published')
    expect(live.content).toBe(typedContent)
  } finally {
    await context.close()
  }
})

test('2. pages autosave: scheduling at once saves the typed text and shows no lock error', async ({
  browser,
}) => {
  const doc = await createDraft('pages', unique('pages-autosave'))
  const typedContent = `autosave-typed-${runId}-${Date.now()}`
  const { context, page } = await openEditor(browser, 'editor', 'pages', doc.id)
  const pagePatches: number[] = []
  let lockErrors = 0
  let scheduleRequestAt = 0

  page.on('request', (request) => {
    if (request.url().includes(`/api/scheduled-drafts/schedule`)) {
      scheduleRequestAt = Date.now()
    }
    if (request.method() === 'PATCH' && request.url().includes(`/api/pages/${String(doc.id)}`)) {
      pagePatches.push(Date.now())
    }
  })
  page.on('response', (response) => {
    if (response.url().includes(`/api/pages/${String(doc.id)}`) && response.status() === 423) {
      lockErrors += 1
    }
  })

  try {
    const content = page.locator('#field-content')
    await expect(content).toBeEnabled()
    await content.fill(typedContent)
    const form = await openScheduleDialog(page)
    await submitScheduleDialog(page, form, zonedInputValue(futureDate(40), 'UTC'), 'UTC')
    await expect(readPill(page)).toContainText('Scheduled')

    await page.waitForTimeout(2500)
    expect(scheduleRequestAt).toBeGreaterThan(0)
    expect(lockErrors).toBe(0)
    expect(pagePatches.filter((time) => time > scheduleRequestAt)).toEqual([])
    await expect(page.locator('[data-sonner-toast][data-type="error"], .toast-error')).toHaveCount(
      0,
    )

    const draft = await getDoc('pages', doc.id, { draft: true })
    expect(draft.content).toBe(typedContent)

    const menu = await openPillMenu(page)
    await menu.getByRole('menuitem', { name: 'Pause to edit' }).click()
    await expect(readPill(page)).toContainText('Paused')
    await expect(content).toBeEnabled()
    await expect(page.locator('#field-title')).toBeEnabled()
    await content.fill(`${typedContent}-edited`)
    await expect(content).toHaveValue(`${typedContent}-edited`)
  } finally {
    await cleanupSchedules('pages', doc.id)
    await context.close()
  }
})

test('3. delete schedule keeps the draft and makes it editable', async ({ browser }) => {
  const doc = await createDraft('posts', unique('posts-delete'))
  const { context, page } = await openEditor(browser, 'editor', 'posts', doc.id)

  try {
    const form = await openScheduleDialog(page)
    await submitScheduleDialog(page, form, zonedInputValue(futureDate(50), 'UTC'), 'UTC')
    await expect(readPill(page)).toContainText('Scheduled')
    await expect(page.locator('#field-title')).toBeDisabled()

    const menu = await openPillMenu(page)
    await menu.getByRole('menuitem', { name: 'Delete schedule' }).click()
    const confirm = page.locator('.confirmation-modal')
    await expect(confirm).toBeVisible()
    await expect(confirm).toContainText('Delete schedule?')
    await confirm.getByRole('button', { name: 'Delete schedule' }).click()
    await expect(readPill(page)).toHaveCount(0)

    await expect(page.locator('#field-title')).toBeEnabled()
    await expect(page.locator('#field-title')).toHaveValue(doc.title)
    const draft = await getDoc('posts', doc.id, { draft: true })
    expect(draft._status).toBe('draft')
    expect(draft.title).toBe(doc.title)
  } finally {
    await context.close()
  }
})

test('4. failed schedule shows the reason, unlocks the draft and exposes its pill', async ({
  browser,
}) => {
  const doc = await createDraft('posts', unique('posts-failed'))
  const temporary = await createUserWithToken('editor', tokens().admin, 'temporary')
  const temporaryLogin = await loginAs(temporary.email, PASSWORD)
  const publishAt = new Date(Date.now() + 4000)
  publishAt.setMilliseconds(0)

  const scheduledResponse = await api.post('/api/scheduled-drafts/schedule', {
    data: {
      id: doc.id,
      collection: 'posts',
      publishAt: publishAt.toISOString(),
      timezone: 'UTC',
    },
    headers: authHeaders(temporaryLogin.token),
  })
  await okJson(scheduledResponse, 'schedule as temporary user')

  const deleteResponse = await api.delete(`/api/users/${String(temporary.id)}`, {
    headers: authHeaders(tokens().admin),
  })
  await okJson(deleteResponse, 'delete temporary user')

  const waitMs = publishAt.getTime() + 1000 - Date.now()
  if (waitMs > 0) {
    await new Promise((resolve) => {
      setTimeout(resolve, waitMs)
    })
  }

  let failedRow: { error?: null | string; status?: string } | undefined
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const runResponse = await api.get('/api/payload-jobs/run?limit=20', {
      headers: authHeaders(tokens().admin),
    })
    await okJson(runResponse, 'run jobs')
    const listResponse = await api.get(
      `/api/scheduled-drafts/list?collection=posts&id=${String(doc.id)}&status=failed`,
      { headers: authHeaders(tokens().admin) },
    )
    const list = await okJson<{ docs: Array<{ error?: null | string; status?: string }> }>(
      listResponse,
      'list failed',
    )
    const candidate = list.docs.find((row) => row.status === 'failed')
    if (candidate) {
      failedRow = candidate
      break
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 500)
    })
  }
  expect(failedRow?.error).toBe(TERMINAL_REASON)

  const { context, page } = await openEditor(browser, 'editor', 'posts', doc.id)
  try {
    const pill = readPill(page)
    await expect(pill).toContainText('Failed')
    await expect(pill).toContainText(TERMINAL_REASON)
    await expect(page.locator('#field-title')).toBeEnabled()
    await expect(page.locator('#field-content')).toBeEnabled()

    await setTheme(page, 'light')
    await saveShot(pill, 'failed-pill-light.png')
    await setTheme(page, 'dark')
    await saveShot(pill, 'failed-pill-dark.png')
    await setTheme(page, 'light')
  } finally {
    await context.close()
  }
})

test('5. a viewer sees the pill without actions and a past date shows the server error', async ({
  browser,
}) => {
  const doc = await createDraft('posts', unique('posts-viewer'))
  const schedule = await scheduleViaApi('posts', doc.id, {
    publishAt: futureDate(120),
    timezone: 'UTC',
  })
  const viewer = await openEditor(browser, 'viewer', 'posts', doc.id)
  try {
    const pill = readPill(viewer.page)
    await expect(pill).toContainText('Scheduled')
    await expect(
      viewer.page.locator('button:has([data-testid="scheduled-drafts-pill"])'),
    ).toHaveCount(0)
    await expect(viewer.page.getByTestId('scheduled-drafts-pill-menu')).toHaveCount(0)
    const dots = dotsButton(viewer.page)
    if ((await dots.count()) > 0 && (await dots.first().isVisible())) {
      await dots.first().click()
      await expect(viewer.page.getByTestId('scheduled-drafts-schedule-menu-item')).toHaveCount(0)
    }
  } finally {
    await viewer.context.close()
    await api.post(`/api/scheduled-drafts/${String(schedule.id)}/cancel`, {
      headers: authHeaders(tokens().editor),
    })
  }

  const pastDoc = await createDraft('posts', unique('posts-past'))
  const { context, page } = await openEditor(browser, 'editor', 'posts', pastDoc.id)
  try {
    const form = await openScheduleDialog(page)
    await form.locator('select').selectOption('UTC')
    await form.locator('input[type="datetime-local"]').fill('2020-01-01T10:00')
    await form.getByRole('button', { name: 'Schedule', exact: true }).click()
    const alert = form.getByRole('alert')
    await expect(alert).toBeVisible()
    await expect(alert).toContainText('Choose a time in the future.')
    await expect(form).toBeVisible()
    await expect(readPill(page)).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test('6. keyboard only: focus moves into the dialog, Escape returns it, schedule and pause', async ({
  browser,
}) => {
  const doc = await createDraft('posts', unique('posts-keyboard'))
  const { context, page } = await openEditor(browser, 'editor', 'posts', doc.id)

  const tabTo = async (target: Locator): Promise<void> => {
    for (let index = 0; index < 30; index += 1) {
      const focused = await target.evaluate((element) => element === document.activeElement)
      if (focused) {
        return
      }
      await page.keyboard.press('Tab')
    }
  }

  try {
    await page.locator('#field-content').fill(`keyboard-${runId}-${Date.now()}`)
    const dots = dotsButton(page)
    await dots.focus()
    await page.keyboard.press('Enter')
    const scheduleItem = page.getByTestId('scheduled-drafts-schedule-menu-item')
    await expect(scheduleItem).toBeVisible()
    await tabTo(scheduleItem)
    await expect(scheduleItem).toBeFocused()
    await page.keyboard.press('Enter')

    const form = page.getByTestId('scheduled-drafts-dialog')
    await expect(form).toBeVisible()
    const dateInput = form.locator('input[type="datetime-local"]')
    await expect(dateInput).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(form).toBeHidden()
    await expect(dots).toBeFocused()

    await page.keyboard.press('Enter')
    await expect(scheduleItem).toBeVisible()
    await tabTo(scheduleItem)
    await page.keyboard.press('Enter')
    await expect(form).toBeVisible()
    await expect(dateInput).toBeFocused()
    await dateInput.fill(zonedInputValue(futureDate(30), 'UTC'))
    const zoneSelect = form.locator('select')
    await tabTo(zoneSelect)
    await expect(zoneSelect).toBeFocused()
    const scheduleButton = form.getByRole('button', { name: 'Schedule', exact: true })
    await tabTo(scheduleButton)
    await expect(scheduleButton).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(form).toBeHidden()

    const pill = readPill(page)
    await expect(pill).toContainText('Scheduled')
    const trigger = page.locator('button:has([data-testid="scheduled-drafts-pill"])')
    await trigger.focus()
    await page.keyboard.press('Enter')
    const menu = page.getByTestId('scheduled-drafts-pill-menu')
    await expect(menu).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Publish now' })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(menu.getByRole('menuitem', { name: 'Pause to edit' })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')
    await expect(readPill(page)).toContainText('Paused')
    await expect(page.locator('#field-title')).toBeEnabled()
  } finally {
    await cleanupSchedules('posts', doc.id)
    await context.close()
  }
})

test('7. axe has no violations in the pill, open menu and dialog in light and dark themes', async ({
  browser,
}) => {
  const doc = await createDraft('posts', unique('posts-axe'))
  await scheduleViaApi('posts', doc.id, {
    publishAt: futureDate(90),
    timezone: 'UTC',
  })
  const { context, page } = await openEditor(browser, 'editor', 'posts', doc.id)

  try {
    await expect(readPill(page)).toContainText('Scheduled')
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme)
      await analyzeElements(page, ['button:has([data-testid="scheduled-drafts-pill"])'])

      const trigger = page.locator('button:has([data-testid="scheduled-drafts-pill"])')
      await trigger.click()
      const menu = page.getByTestId('scheduled-drafts-pill-menu')
      await expect(menu).toBeVisible()
      await analyzeElements(page, ['[data-testid="scheduled-drafts-pill-menu"]'])
      await saveShot(menu, `open-menu-${theme}.png`)
      await page.keyboard.press('Escape')
      await expect(menu).toBeHidden()
    }

    await setTheme(page, 'light')
    const pauseMenu = await openPillMenu(page)
    await pauseMenu.getByRole('menuitem', { name: 'Pause to edit' }).click()
    await expect(readPill(page)).toContainText('Paused')

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme)
      await analyzeElements(page, ['button:has([data-testid="scheduled-drafts-pill"])'])
      const form = await openScheduleDialog(page)
      await waitForDrawerSettled(page)
      await analyzeElements(page, ['[data-testid="scheduled-drafts-dialog"]'])
      await page.keyboard.press('Escape')
      await expect(form).toBeHidden()
    }
  } finally {
    await cleanupSchedules('posts', doc.id)
    await context.close()
  }
})

test('8. dialog submit does not bubble into the document form', async ({ browser }) => {
  const doc = await createDraft('posts', unique('posts-submit'))
  const typedContent = `unsaved-${runId}-${Date.now()}`
  const { context, page } = await openEditor(browser, 'editor', 'posts', doc.id)
  const patches: string[] = []

  page.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes(`/api/posts/${String(doc.id)}`)) {
      patches.push(request.url())
    }
  })

  try {
    await page.locator('#field-content').fill(typedContent)
    const form = await openScheduleDialog(page)
    await form.locator('select').selectOption('UTC')
    const dateInput = form.locator('input[type="datetime-local"]')
    await dateInput.fill(zonedInputValue(futureDate(45), 'UTC'))
    await dateInput.press('Enter')
    await expect(form).toBeHidden()
    await expect(readPill(page)).toContainText('Scheduled')

    expect(patches).toHaveLength(1)
    expect(patches[0]).toContain('draft=true')
    const live = await getDoc('posts', doc.id)
    expect(live._status).not.toBe('published')

    patches.length = 0
    let menu = await openPillMenu(page)
    await menu.getByRole('menuitem', { name: 'Pause to edit' }).click()
    await expect(readPill(page)).toContainText('Paused')
    expect(patches).toEqual([])

    const nextForm = await openScheduleDialog(page)
    await nextForm.getByRole('button', { name: 'Schedule', exact: true }).click()
    await expect(nextForm).toBeHidden()
    await expect(readPill(page)).toContainText('Scheduled')
    expect(patches).toEqual([])

    menu = await openPillMenu(page)
    await menu.getByRole('menuitem', { name: 'Delete schedule' }).click()
    const deleteConfirm = page.locator('.confirmation-modal')
    await deleteConfirm.getByRole('button', { name: 'Delete schedule' }).click()
    await expect(readPill(page)).toHaveCount(0)
    expect(patches).toEqual([])

    const freshForm = await openScheduleDialog(page)
    await submitScheduleDialog(page, freshForm, zonedInputValue(futureDate(50), 'UTC'), 'UTC')
    await expect(readPill(page)).toContainText('Scheduled')
    expect(patches).toEqual([])

    menu = await openPillMenu(page)
    await menu.getByRole('menuitem', { name: 'Publish now' }).click()
    const publishConfirm = page.locator('.confirmation-modal')
    await publishConfirm.getByRole('button', { name: 'Publish now' }).click()
    await expect(readPill(page)).toHaveCount(0)
    expect(patches).toEqual([])

    const published = await getDoc('posts', doc.id)
    expect(published._status).toBe('published')
    expect(published.content).toBe(typedContent)
  } finally {
    await cleanupSchedules('posts', doc.id)
    await context.close()
  }
})

test('9. draft save failures keep the form modified and stop scheduling', async ({ browser }) => {
  const doc = await createDraft('posts', unique('posts-save-failure'))
  const typedContent = `still-unsaved-${runId}-${Date.now()}`
  const { context, page } = await openEditor(browser, 'editor', 'posts', doc.id)
  let draftPatches = 0
  let schedulePosts = 0

  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/api/scheduled-drafts/schedule')) {
      schedulePosts += 1
    }
  })

  try {
    await page.locator('#field-content').fill(typedContent)
    await page.route(`**/api/posts/${String(doc.id)}*`, async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (request.method() === 'PATCH' && url.searchParams.get('draft') === 'true') {
        draftPatches += 1
        if (draftPatches === 1) {
          await route.fulfill({
            body: JSON.stringify({ errors: [{ message: 'Draft save failed' }] }),
            contentType: 'application/json',
            status: 500,
          })
          return
        }
        if (draftPatches === 2) {
          await route.abort('failed')
          return
        }
      }
      await route.continue()
    })

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const form = await openScheduleDialog(page)
      await form.locator('select').selectOption('UTC')
      await form
        .locator('input[type="datetime-local"]')
        .fill(zonedInputValue(futureDate(30), 'UTC'))
      await form.getByRole('button', { name: 'Schedule', exact: true }).click()
      await expect(form.getByRole('alert')).toContainText(
        'Could not save the draft. Nothing was scheduled.',
      )
      await expect(form).toBeVisible()
      await expect(page.locator('#field-content')).toHaveValue(typedContent)
      expect(schedulePosts).toBe(0)

      await page.keyboard.press('Escape')
      await expect(form).toBeHidden()
      await page.getByRole('link', { name: 'Posts', exact: true }).last().click()
      const leaveModal = page.locator('.confirmation-modal')
      await expect(leaveModal).toBeVisible()
      await expect(leaveModal).toContainText('Leave without saving')
      await leaveModal.getByRole('button', { name: 'Stay on this page' }).click()
      await expect(leaveModal).toBeHidden()
    }
    expect(draftPatches).toBe(2)
  } finally {
    await page.unroute(`**/api/posts/${String(doc.id)}*`)
    await cleanupSchedules('posts', doc.id)
    await context.close()
  }
})

test('10. publishing by hand hides the failed pill and cancels a paused schedule', async ({
  browser,
}) => {
  const failedDoc = await createDraft('posts', unique('posts-manual-failed'))
  const temporary = await createUserWithToken('editor', tokens().admin, 'temporary')
  const temporaryLogin = await loginAs(temporary.email, PASSWORD)
  const publishAt = new Date(Date.now() + 4000)
  publishAt.setMilliseconds(0)
  await okJson(
    await api.post('/api/scheduled-drafts/schedule', {
      data: {
        id: failedDoc.id,
        collection: 'posts',
        publishAt: publishAt.toISOString(),
        timezone: 'UTC',
      },
      headers: authHeaders(temporaryLogin.token),
    }),
    'schedule as temporary user',
  )
  await okJson(
    await api.delete(`/api/users/${String(temporary.id)}`, {
      headers: authHeaders(tokens().admin),
    }),
    'delete temporary user',
  )
  const waitMs = publishAt.getTime() + 1000 - Date.now()
  if (waitMs > 0) {
    await new Promise((resolve) => {
      setTimeout(resolve, waitMs)
    })
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await okJson(
      await api.get('/api/payload-jobs/run?limit=20', {
        headers: authHeaders(tokens().admin),
      }),
      'run jobs',
    )
    const list = await okJson<{ docs: Array<{ status?: string }> }>(
      await api.get(
        `/api/scheduled-drafts/list?collection=posts&id=${String(failedDoc.id)}&status=failed`,
        { headers: authHeaders(tokens().admin) },
      ),
      'list failed',
    )
    if (list.docs.some((row) => row.status === 'failed')) {
      break
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 500)
    })
  }

  const failedView = await openEditor(browser, 'editor', 'posts', failedDoc.id)
  try {
    await expect(readPill(failedView.page)).toContainText('Failed')
    await failedView.page.evaluate(() => {
      const target = window as unknown as { __manualPublishMarker?: string }
      target.__manualPublishMarker = 'failed-doc'
    })
    await failedView.page.locator('#action-save').click()
    await expect(readPill(failedView.page)).toHaveCount(0)
    const marker = await failedView.page.evaluate(
      () => (window as unknown as { __manualPublishMarker?: string }).__manualPublishMarker,
    )
    expect(marker).toBe('failed-doc')
    const published = await getDoc('posts', failedDoc.id)
    expect(published._status).toBe('published')
  } finally {
    await failedView.context.close()
  }

  const pausedDoc = await createDraft('posts', unique('posts-manual-paused'))
  const pausedSchedule = await scheduleViaApi('posts', pausedDoc.id, {
    publishAt: futureDate(60),
    timezone: 'UTC',
  })
  const pausedView = await openEditor(browser, 'editor', 'posts', pausedDoc.id)
  try {
    await expect(readPill(pausedView.page)).toContainText('Scheduled')
    const pauseMenu = await openPillMenu(pausedView.page)
    await pauseMenu.getByRole('menuitem', { name: 'Pause to edit' }).click()
    await expect(readPill(pausedView.page)).toContainText('Paused')
    await pausedView.page.evaluate(() => {
      const target = window as unknown as { __manualPublishMarker?: string }
      target.__manualPublishMarker = 'paused-doc'
    })
    await pausedView.page.locator('#action-save').click()
    await expect(readPill(pausedView.page)).toHaveCount(0)
    const marker = await pausedView.page.evaluate(
      () => (window as unknown as { __manualPublishMarker?: string }).__manualPublishMarker,
    )
    expect(marker).toBe('paused-doc')
    const published = await getDoc('posts', pausedDoc.id)
    expect(published._status).toBe('published')
    const cancelled = await okJson<{ docs: Array<{ id: number | string; status?: string }> }>(
      await api.get(
        `/api/scheduled-drafts/list?collection=posts&id=${String(pausedDoc.id)}&status=cancelled`,
        { headers: authHeaders(tokens().admin) },
      ),
      'list cancelled schedule',
    )
    expect(cancelled.docs.some((row) => String(row.id) === String(pausedSchedule.id))).toBe(true)
  } finally {
    await cleanupSchedules('posts', pausedDoc.id)
    await pausedView.context.close()
  }
})

test('11. overview: nav link, scheduled, paused and failed rows, title links', async ({
  browser,
}) => {
  const scheduledDoc = await createDraft('posts', unique('overview-scheduled'))
  const scheduledAt = futureDate(10)
  await scheduleViaApi('posts', scheduledDoc.id, {
    publishAt: scheduledAt,
    timezone: 'Asia/Kolkata',
  })
  const pausedDoc = await createDraft('posts', unique('overview-paused'))
  const pausedSchedule = await scheduleViaApi('posts', pausedDoc.id, {
    publishAt: futureDate(12),
    timezone: 'UTC',
  })
  await okJson(
    await api.post(`/api/scheduled-drafts/${String(pausedSchedule.id)}/pause`, {
      headers: authHeaders(tokens().editor),
    }),
    'pause schedule',
  )
  const failed = await createFailedSchedule('posts', unique('overview-failed'))

  const state = storageStates.editor
  if (!state) {
    throw new Error('Missing storage state for editor')
  }
  const context = await browser.newContext({
    baseURL: BASE_URL,
    storageState: state,
    timezoneId: 'UTC',
    viewport: { height: 900, width: 1600 },
  })
  const page = await context.newPage()
  try {
    await page.goto('/admin')
    const navLink = page.getByRole('link', { name: 'Scheduled drafts', exact: true })
    await expect(navLink).toBeVisible()
    await navLink.click({ timeout: 15000 })
    await expect(page).toHaveURL(/\/admin\/scheduled-drafts$/)
    await expect(page.getByTestId('scheduled-drafts-overview')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Scheduled drafts', level: 1 })).toBeVisible()

    const scheduledRow = overviewRow(page, scheduledDoc.title)
    await expect(scheduledRow).toBeVisible()
    await expect(scheduledRow).toContainText('Scheduled')
    const parts = new Intl.DateTimeFormat('en-US', {
      day: 'numeric',
      hour: '2-digit',
      hourCycle: 'h23',
      minute: '2-digit',
      month: 'short',
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
    }).formatToParts(scheduledAt)
    const values: Record<string, string> = {}
    for (const part of parts) {
      values[part.type] = part.value
    }
    const scheduledText = (await scheduledRow.textContent()) ?? ''
    expect(scheduledText).toContain(`${values.month} ${values.day}`)
    expect(scheduledText).toContain(values.year)
    expect(scheduledText).toContain(`${values.hour}:${values.minute}`)
    expect(scheduledText).toMatch(/GMT|IST/)

    const pausedRow = overviewRow(page, pausedDoc.title)
    await expect(pausedRow).toBeVisible()
    await expect(pausedRow).toContainText('Paused')

    const failedRow = overviewRow(page, failed.doc.title)
    await expect(failedRow).toBeVisible()
    await expect(failedRow).toContainText('Failed')
    await expect(failedRow).toContainText(TERMINAL_REASON)
    await expect(failedRow).not.toContainText('Actions')

    const overview = page.getByTestId('scheduled-drafts-overview')
    await setTheme(page, 'light')
    await saveShot(overview, 'overview-rows-light.png')
    await setTheme(page, 'dark')
    await saveShot(overview, 'overview-rows-dark.png')
    await setTheme(page, 'light')

    const titleLink = scheduledRow.getByRole('link', {
      name: scheduledDoc.title,
      exact: true,
    })
    await expect(titleLink).toHaveAttribute(
      'href',
      `/admin/collections/posts/${String(scheduledDoc.id)}`,
    )
    await titleLink.click()
    await expect(page).toHaveURL(
      new RegExp(`/admin/collections/posts/${String(scheduledDoc.id)}(\\?|$)`),
    )
    await expect(page.locator('form[data-form-ready="true"]').first()).toBeVisible()
    await expect(page.locator('#field-title')).toHaveValue(scheduledDoc.title)
  } finally {
    await cleanupSchedules('posts', scheduledDoc.id)
    await cleanupSchedules('posts', pausedDoc.id)
    await context.close()
  }
})

test('12. overview: pause, publish now, delete schedule and a server error', async ({
  browser,
}) => {
  const pauseDoc = await createDraft('posts', unique('overview-pause'))
  const pauseSchedule = await scheduleViaApi('posts', pauseDoc.id, {
    publishAt: futureDate(20),
    timezone: 'UTC',
  })
  const publishDoc = await createDraft('posts', unique('overview-publish'))
  const publishSchedule = await scheduleViaApi('posts', publishDoc.id, {
    publishAt: futureDate(22),
    timezone: 'UTC',
  })
  const deleteDoc = await createDraft('posts', unique('overview-delete'))
  const deleteSchedule = await scheduleViaApi('posts', deleteDoc.id, {
    publishAt: futureDate(24),
    timezone: 'UTC',
  })
  const errorDoc = await createDraft('posts', unique('overview-error'))
  const errorSchedule = await scheduleViaApi('posts', errorDoc.id, {
    publishAt: futureDate(26),
    timezone: 'UTC',
  })

  const { context, page } = await openOverview(browser, 'editor')
  const pauseRoute = `**/api/scheduled-drafts/${String(errorSchedule.id)}/pause`
  try {
    await page.route(pauseRoute, async (route) => {
      await new Promise((resolve) => {
        setTimeout(resolve, 600)
      })
      await route.fulfill({
        body: JSON.stringify({ errors: [{ message: 'Conflict while pausing.' }] }),
        contentType: 'application/json',
        status: 409,
      })
    })
    const errorRow = overviewRow(page, errorDoc.title)
    await expect(errorRow).toBeVisible()
    const errorMenu = await openRowActions(page, errorRow, errorDoc.title)
    await errorMenu.getByRole('menuitem', { name: 'Pause to edit' }).click()
    await expect(
      errorRow.getByRole('button', { name: `Actions for ${errorDoc.title}` }),
    ).toBeDisabled()
    await expect(page.locator('[data-testid="scheduled-drafts-announcement"]')).toHaveText(
      'Conflict while pausing.',
    )
    await expect(
      page.locator('[data-sonner-toast]').filter({ hasText: 'Conflict while pausing.' }),
    ).toBeVisible()
    await expect(errorRow).toContainText('Scheduled')
    await expect(
      errorRow.getByRole('button', { name: `Actions for ${errorDoc.title}` }),
    ).toBeEnabled()
    await page.unroute(pauseRoute)

    const pauseRow = overviewRow(page, pauseDoc.title)
    await expect(pauseRow).toBeVisible()
    const pauseMenu = await openRowActions(page, pauseRow, pauseDoc.title)
    await pauseMenu.getByRole('menuitem', { name: 'Pause to edit' }).click()
    await expect(pauseRow).toContainText('Paused')
    await expect(page.locator('[data-testid="scheduled-drafts-announcement"]')).toHaveText(
      'Schedule paused.',
    )
    await expect(
      pauseRow.getByRole('button', { name: `Actions for ${pauseDoc.title}` }),
    ).toBeFocused()
    const pausedRows = await listDocumentSchedules('posts', pauseDoc.id)
    expect(
      pausedRows.some(
        (row) => String(row.id) === String(pauseSchedule.id) && row.status === 'paused',
      ),
    ).toBe(true)
    const pausedContent = `edited-after-pause-${runId}-${Date.now()}`
    await okJson(
      await api.patch(`/api/posts/${String(pauseDoc.id)}?draft=true&locale=en`, {
        data: { _status: 'draft', content: pausedContent },
        headers: authHeaders(tokens().editor),
      }),
      'edit paused document',
    )
    const editedDraft = await getDoc('posts', pauseDoc.id, { draft: true })
    expect(editedDraft.content).toBe(pausedContent)

    const publishRow = overviewRow(page, publishDoc.title)
    await expect(publishRow).toBeVisible()
    const publishMenu = await openRowActions(page, publishRow, publishDoc.title)
    await publishMenu.getByRole('menuitem', { name: 'Publish now' }).click()
    await confirmAction(page, 'Publish now')
    await expect(publishRow).toHaveCount(0)
    await expect(page.getByLabel('Status')).toBeFocused()
    await expect(page.locator('[data-testid="scheduled-drafts-announcement"]')).toHaveText(
      'Published.',
    )
    const publishedRows = await listDocumentSchedules('posts', publishDoc.id)
    expect(
      publishedRows.some(
        (row) => String(row.id) === String(publishSchedule.id) && row.status === 'published',
      ),
    ).toBe(true)
    const publishedDoc = await getDoc('posts', publishDoc.id)
    expect(publishedDoc._status).toBe('published')

    const deleteRow = overviewRow(page, deleteDoc.title)
    await expect(deleteRow).toBeVisible()
    const deleteMenu = await openRowActions(page, deleteRow, deleteDoc.title)
    await deleteMenu.getByRole('menuitem', { name: 'Delete schedule' }).click()
    await confirmAction(page, 'Delete schedule')
    await expect(deleteRow).toHaveCount(0)
    await expect(page.getByLabel('Status')).toBeFocused()
    await expect(page.locator('[data-testid="scheduled-drafts-announcement"]')).toHaveText(
      'Schedule deleted.',
    )
    const cancelledRows = await listDocumentSchedules('posts', deleteDoc.id)
    expect(
      cancelledRows.some(
        (row) => String(row.id) === String(deleteSchedule.id) && row.status === 'cancelled',
      ),
    ).toBe(true)
    const keptDraft = await getDoc('posts', deleteDoc.id, { draft: true })
    expect(keptDraft._status).toBe('draft')
    expect(keptDraft.title).toBe(deleteDoc.title)
  } finally {
    await page.unroute(pauseRoute)
    await cleanupSchedules('posts', pauseDoc.id)
    await cleanupSchedules('posts', publishDoc.id)
    await cleanupSchedules('posts', deleteDoc.id)
    await cleanupSchedules('posts', errorDoc.id)
    await context.close()
  }
})

test('13. overview: hidden post rows and viewer actions', async ({ browser }) => {
  const secretDoc = await createDraft('posts', unique('secret'))
  const secretSchedule = await scheduleViaApi('posts', secretDoc.id, {
    publishAt: futureDate(14),
    timezone: 'UTC',
    token: tokens().admin,
  })
  const visibleDoc = await createDraft('posts', unique('overview-visible'))
  const visibleSchedule = await scheduleViaApi('posts', visibleDoc.id, {
    publishAt: futureDate(15),
    timezone: 'UTC',
    token: tokens().admin,
  })

  const editorView = await openOverview(browser, 'editor', {
    url: '/admin/scheduled-drafts?status=scheduled',
  })
  try {
    await expect(overviewRow(editorView.page, visibleDoc.title)).toBeVisible()
    await expect(overviewRow(editorView.page, secretDoc.title)).toHaveCount(0)
    await expect(editorView.page.getByText(secretDoc.title)).toHaveCount(0)
  } finally {
    await editorView.context.close()
  }

  const adminView = await openOverview(browser, 'admin', {
    url: '/admin/scheduled-drafts?status=scheduled',
  })
  try {
    await expect(overviewRow(adminView.page, secretDoc.title)).toBeVisible()
    await expect(overviewRow(adminView.page, visibleDoc.title)).toBeVisible()
  } finally {
    await adminView.context.close()
  }

  const viewerView = await openOverview(browser, 'viewer', {
    url: '/admin/scheduled-drafts?status=scheduled',
  })
  try {
    const row = overviewRow(viewerView.page, visibleDoc.title)
    await expect(row).toBeVisible()
    await expect(row.getByRole('button', { name: `Actions for ${visibleDoc.title}` })).toHaveCount(
      0,
    )
    await expect(row.locator('[data-testid="scheduled-drafts-row-actions"]')).toHaveCount(0)
    await expect(overviewRow(viewerView.page, secretDoc.title)).toHaveCount(0)
  } finally {
    await viewerView.context.close()
  }

  await cleanupSchedules('posts', secretDoc.id)
  await cleanupSchedules('posts', visibleDoc.id)
  expect(secretSchedule.id).toBeDefined()
  expect(visibleSchedule.id).toBeDefined()
})

test('14. overview: filter and page in the URL, empty, error, overdue and stale responses', async ({
  browser,
}) => {
  const pageDocs: Array<{ id: number | string; title: string }> = []
  try {
    for (let index = 0; index < 21; index += 1) {
      const doc = await createDraft('posts', unique(`overview-page-${index}`))
      pageDocs.push(doc)
      await scheduleViaApi('posts', doc.id, {
        publishAt: futureDate(10 + index),
        timezone: 'UTC',
        token: tokens().admin,
      })
    }
    const { context, page } = await openOverview(browser, 'admin')
    try {
      const filter = page.getByLabel('Status')
      await filter.selectOption('scheduled')
      await expect(page).toHaveURL(/status=scheduled/)
      await expect.poll(async () => overviewRows(page).count()).toBe(20)
      await page.getByRole('button', { name: 'Next', exact: true }).click()
      await expect(page).toHaveURL(/page=2/)
      await expect.poll(async () => overviewRows(page).count()).toBeGreaterThan(0)
      await expect(page.getByText(/Page 2 of \d+/)).toBeVisible()
      await page.reload()
      await expect(page.getByTestId('scheduled-drafts-overview')).toBeVisible()
      await expect(page.getByLabel('Status')).toHaveValue('scheduled')
      await expect(page).toHaveURL(/status=scheduled/)
      await expect(page).toHaveURL(/page=2/)
      await expect.poll(async () => overviewRows(page).count()).toBeGreaterThan(0)
      await page.goBack()
      await expect(page).toHaveURL(/status=scheduled/)
      await expect(page).not.toHaveURL(/page=2/)
      await expect(page.getByLabel('Status')).toHaveValue('scheduled')
      await expect.poll(async () => overviewRows(page).count()).toBe(20)
    } finally {
      await context.close()
    }
  } finally {
    for (const doc of pageDocs) {
      await cleanupSchedules('posts', doc.id)
    }
  }

  const emptyContext = await openOverview(browser, 'admin')
  try {
    const { context, page } = emptyContext
    await page.route('**/api/scheduled-drafts/list*', async (route) => {
      await route.fulfill({ contentType: 'application/json', json: emptyListResponse() })
    })
    await page.goto('/admin/scheduled-drafts')
    await expect(page.getByTestId('scheduled-drafts-empty')).toHaveText(EMPTY_ACTIVE)
    await page.getByLabel('Status').selectOption('scheduled')
    await expect(page.getByTestId('scheduled-drafts-empty')).toHaveText(EMPTY_OTHER)
    await page.unroute('**/api/scheduled-drafts/list*')
    await context.close()
  } catch (error) {
    await emptyContext.context.close()
    throw error
  }

  const errorContext = await openOverview(browser, 'admin', {
    url: '/admin/scheduled-drafts?status=failed',
  })
  try {
    const { context, page } = errorContext
    await page.route('**/api/scheduled-drafts/list*', async (route) => {
      await route.fulfill({
        body: JSON.stringify({ errors: [{ message: 'Could not load schedules.' }] }),
        contentType: 'application/json',
        status: 500,
      })
    })
    await page.reload()
    await expect(page.getByText('Could not load schedules.')).toBeVisible()
    const retry = page.getByRole('button', { name: 'Try again' })
    await expect(retry).toBeVisible()
    await page.unroute('**/api/scheduled-drafts/list*')
    await retry.click()
    await expect(page.getByText('Could not load schedules.')).toHaveCount(0)
    await expect(page.getByTestId('scheduled-drafts-table')).toBeVisible()
    await context.close()
  } catch (error) {
    await errorContext.context.close()
    throw error
  }

  const overdueDoc = await createDraft('posts', unique('overview-overdue'))
  await scheduleViaApi('posts', overdueDoc.id, {
    publishAt: futureDate(16),
    timezone: 'UTC',
    token: tokens().admin,
  })
  try {
    const { context, page } = await openOverview(browser, 'admin')
    try {
      await page.route('**/api/scheduled-drafts/list*', async (route) => {
        const response = await route.fetch()
        const body = (await response.json()) as { docs: Array<Record<string, unknown>> }
        body.docs = body.docs.map((row) => ({ ...row, overdue: true }))
        await route.fulfill({ json: body, response })
      })
      await page.goto('/admin/scheduled-drafts?status=scheduled')
      const row = overviewRow(page, overdueDoc.title)
      await expect(row).toBeVisible()
      const notice = page.getByTestId('scheduled-drafts-overdue-notice')
      await expect(notice).toHaveText(OVERDUE_NOTICE)
      await expect(notice).toHaveCount(1)
      const overview = page.getByTestId('scheduled-drafts-overview')
      await setTheme(page, 'light')
      await saveShot(overview, 'overview-overdue-light.png')
      await setTheme(page, 'dark')
      await saveShot(overview, 'overview-overdue-dark.png')
      await setTheme(page, 'light')
      await page.unroute('**/api/scheduled-drafts/list*')
      await page.reload()
      await expect(row).toBeVisible()
      await expect(page.getByTestId('scheduled-drafts-overdue-notice')).toHaveCount(0)
    } finally {
      await context.close()
    }
  } finally {
    await cleanupSchedules('posts', overdueDoc.id)
  }

  const clamping = await openOverview(browser, 'admin')
  try {
    const { context, page } = clamping
    let phase: 'after' | 'before' = 'before'
    await page.route('**/api/scheduled-drafts/list*', async (route) => {
      const url = new URL(route.request().url())
      const pageParam = url.searchParams.get('page') ?? '1'
      if (phase === 'before' && pageParam === '2') {
        await route.fulfill({
          contentType: 'application/json',
          json: {
            docs: [
              syntheticRow('Only row on the last page', '999', {
                canManage: true,
                status: 'scheduled',
              }),
            ],
            page: 2,
            totalDocs: 21,
            totalPages: 2,
          },
        })
        return
      }
      if (pageParam === '1') {
        await route.fulfill({
          contentType: 'application/json',
          json: {
            docs: [syntheticRow('Remaining first page row', '998')],
            page: 1,
            totalDocs: 20,
            totalPages: 1,
          },
        })
        return
      }
      await route.fulfill({
        contentType: 'application/json',
        json: { docs: [], page: 2, totalDocs: 20, totalPages: 1 },
      })
    })
    await page.route('**/api/scheduled-drafts/999/cancel', async (route) => {
      phase = 'after'
      await route.fulfill({
        contentType: 'application/json',
        json: {
          doc: syntheticRow('Only row on the last page', '999', { status: 'cancelled' }),
        },
      })
    })
    await page.goto('/admin/scheduled-drafts?status=scheduled&page=2')
    const lastRow = overviewRow(page, 'Only row on the last page')
    await expect(lastRow).toBeVisible()
    const menu = await openRowActions(page, lastRow, 'Only row on the last page')
    await menu.getByRole('menuitem', { name: 'Delete schedule' }).click()
    await confirmAction(page, 'Delete schedule')
    await expect(page).toHaveURL(/status=scheduled/)
    await expect(page).not.toHaveURL(/page=2/)
    await expect(overviewRow(page, 'Remaining first page row')).toBeVisible()
    await expect(page.getByLabel('Status')).toBeFocused()
    await expect(page.locator('[data-testid="scheduled-drafts-announcement"]')).toHaveText(
      'Schedule deleted.',
    )
    await page.unroute('**/api/scheduled-drafts/999/cancel')
    await page.unroute('**/api/scheduled-drafts/list*')
    await context.close()
  } catch (error) {
    await clamping.context.close()
    throw error
  }

  const stale = await openOverview(browser, 'admin')
  try {
    const { context, page } = stale
    await page.route('**/api/scheduled-drafts/list*', async (route) => {
      const url = new URL(route.request().url())
      const status = url.searchParams.get('status') ?? ''
      if (status === 'scheduled') {
        await route.fulfill({
          contentType: 'application/json',
          json: {
            docs: [syntheticRow('Fresh scheduled row', '2')],
            page: 1,
            totalDocs: 1,
            totalPages: 1,
          },
        })
        return
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 1000)
      })
      await route.fulfill({
        contentType: 'application/json',
        json: {
          docs: [syntheticRow('Stale active row', '1')],
          page: 1,
          totalDocs: 1,
          totalPages: 1,
        },
      })
    })
    await page.goto('/admin/scheduled-drafts')
    await expect(page.getByText('Loading schedules...')).toBeVisible()
    await page.getByLabel('Status').selectOption('scheduled')
    await expect(overviewRow(page, 'Fresh scheduled row')).toBeVisible()
    await page.waitForTimeout(1300)
    await expect(overviewRow(page, 'Fresh scheduled row')).toBeVisible()
    await expect(overviewRow(page, 'Stale active row')).toHaveCount(0)
    await page.unroute('**/api/scheduled-drafts/list*')
    await context.close()
  } catch (error) {
    await stale.context.close()
    throw error
  }
})

test('15. overview: signed out login, axe, keyboard and narrow screens', async ({ browser }) => {
  const signedOut = await browser.newContext({ baseURL: BASE_URL, timezoneId: 'UTC' })
  const loginPage = await signedOut.newPage()
  try {
    await loginPage.goto('/admin/scheduled-drafts?status=scheduled')
    await expect(loginPage).toHaveURL(/\/admin\/login/)
    const loginUrl = new URL(loginPage.url())
    expect(loginUrl.pathname).toBe('/admin/login')
    expect(loginUrl.searchParams.get('redirect')).toBe('/admin/scheduled-drafts?status=scheduled')
    await loginPage.locator('input[name="email"]').fill(devUser.email)
    await loginPage.locator('input[name="password"]').fill(devUser.password)
    await loginPage.locator('form.login__form button[type="submit"]').click()
    await expect(loginPage).toHaveURL(/\/admin\/scheduled-drafts\?status=scheduled$/)
    await expect(loginPage.getByTestId('scheduled-drafts-overview')).toBeVisible()
    await expect(loginPage.getByLabel('Status')).toHaveValue('scheduled')
  } finally {
    await signedOut.close()
  }

  const rowDoc = await createDraft('posts', unique('overview-accessibility-long-title'))
  await scheduleViaApi('posts', rowDoc.id, {
    publishAt: futureDate(18),
    timezone: 'UTC',
    token: tokens().admin,
  })
  const keyboardDoc = await createDraft('posts', unique('overview-keyboard'))
  await scheduleViaApi('posts', keyboardDoc.id, {
    publishAt: futureDate(19),
    timezone: 'UTC',
    token: tokens().admin,
  })

  const { context, page } = await openOverview(browser, 'admin')
  try {
    await expect(overviewRow(page, rowDoc.title)).toBeVisible()
    await expect(overviewRow(page, keyboardDoc.title)).toBeVisible()
    const overview = page.getByTestId('scheduled-drafts-overview')

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme)
      await analyzeElements(page, ['[data-testid="scheduled-drafts-overview"]'])
    }
    await setTheme(page, 'light')

    await page.setViewportSize({ height: 800, width: 375 })
    await expect(overviewRow(page, rowDoc.title)).toBeVisible()
    const overflow = await page.evaluate(() => ({
      body: document.body.scrollWidth,
      doc: document.documentElement.scrollWidth,
      width: window.innerWidth,
    }))
    expect(overflow.doc).toBeLessThanOrEqual(overflow.width)
    expect(overflow.body).toBeLessThanOrEqual(overflow.width)
    const tableMetrics = await page.getByTestId('scheduled-drafts-table').evaluate((element) => ({
      clientWidth: element.clientWidth,
      overflowX: getComputedStyle(element).overflowX,
      scrollWidth: element.scrollWidth,
    }))
    expect(tableMetrics.scrollWidth).toBeGreaterThan(tableMetrics.clientWidth)
    expect(['auto', 'scroll']).toContain(tableMetrics.overflowX)
    await setTheme(page, 'light')
    await saveShot(overview, 'overview-narrow-light.png')
    await setTheme(page, 'dark')
    await saveShot(overview, 'overview-narrow-dark.png')
    await setTheme(page, 'light')
    await page.setViewportSize({ height: 900, width: 1280 })

    await page.goto('/admin/scheduled-drafts')
    await expect(overviewRow(page, keyboardDoc.title)).toBeVisible()
    const tabTo = async (predicate: () => Promise<boolean>): Promise<void> => {
      for (let index = 0; index < 100; index += 1) {
        if (await predicate()) {
          return
        }
        await page.keyboard.press('Tab')
      }
      throw new Error('Could not reach the element with Tab')
    }
    await tabTo(async () =>
      page.evaluate(() => {
        const active = document.activeElement
        return active instanceof HTMLElement && active.id.startsWith('scheduled-drafts-filter-')
      }),
    )
    await page.keyboard.press('ArrowDown')
    await expect(page.getByLabel('Status')).toHaveValue('scheduled')
    await expect(page).toHaveURL(/status=scheduled/)
    await page.keyboard.press('ArrowUp')
    await expect(page.getByLabel('Status')).toHaveValue('active')
    await expect(page).not.toHaveURL(/status=scheduled/)

    await tabTo(async () =>
      page.evaluate((title) => {
        const active = document.activeElement
        if (!(active instanceof HTMLElement)) {
          return false
        }
        const marker = active.querySelector('[data-testid="scheduled-drafts-row-actions"]')
        const row = active.closest('tbody tr')
        return Boolean(marker && row?.textContent?.includes(title))
      }, keyboardDoc.title),
    )
    await page.keyboard.press('Enter')
    const keyRow = overviewRow(page, keyboardDoc.title)
    const menu = page.getByRole('menu', { name: `Actions for ${keyboardDoc.title}` })
    await expect(menu).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Publish now' })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(menu.getByRole('menuitem', { name: 'Pause to edit' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(keyRow).toContainText('Paused')
    await expect(page.locator('[data-testid="scheduled-drafts-announcement"]')).toHaveText(
      'Schedule paused.',
    )
    await expect(
      keyRow.getByRole('button', { name: `Actions for ${keyboardDoc.title}` }),
    ).toBeFocused()

    await page.route('**/api/scheduled-drafts/list*', async (route) => {
      await route.fulfill({ contentType: 'application/json', json: emptyListResponse() })
    })
    await page.goto('/admin/scheduled-drafts')
    await expect(page.getByTestId('scheduled-drafts-empty')).toHaveText(EMPTY_ACTIVE)
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme)
      await analyzeElements(page, ['[data-testid="scheduled-drafts-overview"]'])
      await saveShot(overview, `overview-empty-${theme}.png`)
    }
    await setTheme(page, 'light')
    await page.unroute('**/api/scheduled-drafts/list*')
  } finally {
    await cleanupSchedules('posts', rowDoc.id)
    await cleanupSchedules('posts', keyboardDoc.id)
    await context.close()
  }
})
