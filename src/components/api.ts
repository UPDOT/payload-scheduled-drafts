import type { ClientConfig } from 'payload'

import type { DocID, OverviewRow } from '../types.js'

import { OVERVIEW_PAGE_SIZE } from './overviewQuery.js'

export interface ScheduleApiContext {
  config: Pick<ClientConfig, 'routes' | 'serverURL'>
  slug: string
}

export interface ScheduleListResponse {
  canSchedule?: boolean
  docs: OverviewRow[]
  page: number
  totalDocs: number
  totalPages: number
}

export class ScheduleApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ScheduleApiError'
    this.status = status
  }
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : 'Something went wrong.'

export function scheduleApiUrl(
  config: Pick<ClientConfig, 'routes' | 'serverURL'>,
  slug: string,
  path: string,
): string {
  const serverURL = (config.serverURL ?? '').replace(/\/+$/, '')
  const apiRoute = config.routes.api.startsWith('/')
    ? config.routes.api.replace(/\/+$/, '')
    : `/${config.routes.api.replace(/\/+$/, '')}`
  const suffix = path.startsWith('/') ? path : `/${path}`
  return `${serverURL}${apiRoute}/${encodeURIComponent(slug)}${suffix}`
}

const readErrorMessage = (body: unknown, status: number): string => {
  if (body && typeof body === 'object') {
    const candidate = body as {
      errors?: Array<{ message?: unknown }>
      message?: unknown
    }
    const first = Array.isArray(candidate.errors) ? candidate.errors[0] : undefined
    if (first && typeof first.message === 'string' && first.message !== '') {
      return first.message
    }
    if (typeof candidate.message === 'string' && candidate.message !== '') {
      return candidate.message
    }
  }
  return `Request failed (${status}).`
}

async function request<T>(
  context: ScheduleApiContext,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const headers = new Headers(init?.headers)
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  const response = await fetch(scheduleApiUrl(context.config, context.slug, path), {
    credentials: 'include',
    ...init,
    headers,
  })
  const text = await response.text()
  let body: unknown = null
  if (text !== '') {
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
  }
  if (!response.ok) {
    throw new ScheduleApiError(readErrorMessage(body, response.status), response.status)
  }
  return body as T
}

const STATUS_FILTER = 'scheduled,paused,failed,published,cancelled'

export function scheduleList(
  context: { collection: string; id: DocID } & ScheduleApiContext,
): Promise<ScheduleListResponse> {
  const query = [
    `collection=${encodeURIComponent(context.collection)}`,
    `id=${encodeURIComponent(String(context.id))}`,
    'limit=1',
    `status=${STATUS_FILTER}`,
  ].join('&')
  return request<ScheduleListResponse>(context, `/list?${query}`, { method: 'GET' })
}

export function scheduleOverviewList(
  context: { page: number; statuses: string } & ScheduleApiContext,
): Promise<ScheduleListResponse> {
  const query = [
    `limit=${OVERVIEW_PAGE_SIZE}`,
    `page=${encodeURIComponent(String(context.page))}`,
    `status=${encodeURIComponent(context.statuses)}`,
  ].join('&')
  return request<ScheduleListResponse>(context, `/list?${query}`, { method: 'GET' })
}

export function scheduleDraftRequest(
  context: {
    body: {
      collection: string
      id: DocID
      publishAt: string
      timezone?: string
    }
  } & ScheduleApiContext,
): Promise<{ doc: OverviewRow }> {
  return request<{ doc: OverviewRow }>(context, '/schedule', {
    body: JSON.stringify(context.body),
    method: 'POST',
  })
}

export function scheduleActionRequest(
  context: {
    action: 'cancel' | 'pause' | 'publish-now'
    scheduleId: DocID
  } & ScheduleApiContext,
): Promise<{ doc: OverviewRow }> {
  return request<{ doc: OverviewRow }>(
    context,
    `/${encodeURIComponent(String(context.scheduleId))}/${context.action}`,
    { method: 'POST' },
  )
}
