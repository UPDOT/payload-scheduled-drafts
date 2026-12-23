'use client'

import { Gutter, Popup, useConfig } from '@payloadcms/ui'
import { usePathname, useRouter, useSearchParams } from 'next/navigation.js'
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'

import type { DocID, OverviewRow } from '../types.js'
import type { OverviewFilter, OverviewQuery } from './overviewQuery.js'
import type { ScheduleAction } from './useScheduleActions.js'

import { errorMessage, scheduleOverviewList } from './api.js'
import {
  ACTION_RESULTS,
  LABELS,
  OVERVIEW_EMPTY_ACTIVE,
  OVERVIEW_EMPTY_OTHER,
  OVERVIEW_OVERDUE_NOTICE,
  STATUS_LABELS,
} from './labels.js'
import {
  OVERVIEW_FILTER_LABELS,
  OVERVIEW_FILTER_STATUSES,
  OVERVIEW_FILTERS,
  parseOverviewQuery,
} from './overviewQuery.js'
import { editDocumentAdminPath } from './paths.js'
import styles from './styles.module.css'
import { formatZonedDateTime } from './time.js'
import { useScheduleActions } from './useScheduleActions.js'

export interface OverviewTableProps {
  slug: string
}

type LoadState =
  | { key: string; message: string; status: 'error' }
  | { key: string; response: Awaited<ReturnType<typeof scheduleOverviewList>>; status: 'ready' }
  | { key: string; status: 'loading' }

const OverviewRowActions = (props: {
  onError: (message: string) => void
  onSuccess: (action: ScheduleAction, scheduleId: DocID) => void
  row: OverviewRow
  slug: string
}) => {
  const { slug, onError, onSuccess, row } = props
  const { askConfirm, busy, confirmModal, runAction } = useScheduleActions({
    slug,
    onError,
    onSuccess: (action) => {
      onSuccess(action, row.id)
    },
    scheduleId: row.id,
  })

  if (!row.canManage || (row.status !== 'scheduled' && row.status !== 'paused')) {
    return null
  }

  return (
    <>
      <Popup
        button={
          <span data-testid="scheduled-drafts-row-actions">
            Actions
            <span className={styles.srOnly}>{` for ${row.title}`}</span>
          </span>
        }
        buttonClassName={styles.actionsTrigger}
        disabled={busy}
        horizontalAlign="right"
        size="fit-content"
        verticalAlign="bottom"
      >
        <div aria-label={`Actions for ${row.title}`} className={styles.menu} role="menu">
          <button
            className={styles.menuItem}
            disabled={busy}
            onClick={() => {
              askConfirm('publish-now')
            }}
            role="menuitem"
            type="button"
          >
            {LABELS.publishNow}
          </button>
          {row.status === 'scheduled' ? (
            <button
              className={styles.menuItem}
              disabled={busy}
              onClick={() => {
                void runAction('pause')
              }}
              role="menuitem"
              type="button"
            >
              {LABELS.pauseToEdit}
            </button>
          ) : null}
          <button
            className={styles.menuItem}
            disabled={busy}
            onClick={() => {
              askConfirm('cancel')
            }}
            role="menuitem"
            type="button"
          >
            {LABELS.deleteSchedule}
          </button>
        </div>
      </Popup>
      {confirmModal}
    </>
  )
}

export function OverviewTable({ slug }: OverviewTableProps) {
  const { config } = useConfig()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const queryString = searchParams.toString()
  const query = useMemo<OverviewQuery>(
    () => parseOverviewQuery(new URLSearchParams(queryString)),
    [queryString],
  )
  const reactId = useId().replace(/[^\w-]/g, '')
  const filterId = `scheduled-drafts-filter-${reactId}`
  const queryKey = `${query.filter}:${String(query.page)}`

  const [loadState, setLoadState] = useState<LoadState>({
    key: queryKey,
    status: 'loading',
  })
  const [refreshKey, setRefreshKey] = useState(0)
  const [announcement, setAnnouncement] = useState('')
  const requestIdRef = useRef(0)
  const pendingFocusRef = useRef<{ scheduleId: DocID } | null>(null)
  const overviewRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLSelectElement>(null)

  const navigate = useCallback(
    (next: { filter: OverviewFilter; page: number }, options?: { replace?: boolean }) => {
      const params = new URLSearchParams(queryString)
      if (next.filter === 'active') {
        params.delete('status')
      } else {
        params.set('status', next.filter)
      }
      if (next.page <= 1) {
        params.delete('page')
      } else {
        params.set('page', String(next.page))
      }
      const search = params.toString()
      const href = search === '' ? pathname : `${pathname}?${search}`
      if (options?.replace) {
        router.replace(href, { scroll: false })
      } else {
        router.push(href, { scroll: false })
      }
    },
    [pathname, queryString, router],
  )

  useEffect(() => {
    const requestId = requestIdRef.current + 1
    requestIdRef.current = requestId
    setLoadState({ key: queryKey, status: 'loading' })
    let cancelled = false

    const run = async (): Promise<void> => {
      try {
        const response = await scheduleOverviewList({
          slug,
          config,
          page: query.page,
          statuses: OVERVIEW_FILTER_STATUSES[query.filter],
        })
        if (cancelled || requestId !== requestIdRef.current) {
          return
        }
        const lastPage = Math.max(1, response.totalPages)
        if (query.page > lastPage) {
          navigate({ filter: query.filter, page: lastPage }, { replace: true })
          return
        }
        setLoadState({ key: queryKey, response, status: 'ready' })
      } catch (error) {
        if (cancelled || requestId !== requestIdRef.current) {
          return
        }
        setLoadState({
          key: queryKey,
          message: errorMessage(error),
          status: 'error',
        })
      }
    }

    void run()
    return () => {
      cancelled = true
    }
  }, [config, navigate, query.filter, query.page, queryKey, refreshKey, slug])

  useEffect(() => {
    if (loadState.key !== queryKey || loadState.status !== 'ready') {
      return
    }
    const pending = pendingFocusRef.current
    if (!pending) {
      return
    }
    pendingFocusRef.current = null
    const root = overviewRef.current
    let target: HTMLElement | null = null
    if (root) {
      const rows = root.querySelectorAll<HTMLElement>('tbody tr[data-schedule-id]')
      for (const rowElement of rows) {
        if (rowElement.dataset.scheduleId === String(pending.scheduleId)) {
          const marker = rowElement.querySelector<HTMLElement>(
            '[data-testid="scheduled-drafts-row-actions"]',
          )
          target = marker?.closest<HTMLElement>('button') ?? null
          break
        }
      }
    }
    target ??= filterRef.current
    target?.focus()
  }, [loadState, queryKey])

  const currentState: LoadState =
    loadState.key === queryKey ? loadState : { key: queryKey, status: 'loading' }

  const handleActionSuccess = useCallback((action: ScheduleAction, scheduleId: DocID) => {
    pendingFocusRef.current = { scheduleId }
    setAnnouncement(ACTION_RESULTS[action])
    setRefreshKey((key) => key + 1)
  }, [])

  const handleActionError = useCallback((message: string) => {
    setAnnouncement(message)
  }, [])

  const response = currentState.status === 'ready' ? currentState.response : null
  const hasOverdue = response ? response.docs.some((row) => row.overdue) : false
  const adminRoute = config.routes.admin

  return (
    <Gutter>
      <div className={styles.overview} data-testid="scheduled-drafts-overview" ref={overviewRef}>
        <div className={styles.header}>
          <h1 className={styles.title}>{LABELS.overviewTitle}</h1>
        </div>
        <div aria-live="polite" className={styles.srOnly} role="status">
          <span data-testid="scheduled-drafts-announcement">{announcement}</span>
        </div>
        <div className={styles.controls}>
          <label className={styles.filterLabel} htmlFor={filterId}>
            Status
          </label>
          <select
            className={styles.select}
            id={filterId}
            onChange={(event) => {
              const value = event.target.value
              const filter = (OVERVIEW_FILTERS as readonly string[]).includes(value)
                ? (value as OverviewFilter)
                : 'active'
              navigate({ filter, page: 1 })
            }}
            ref={filterRef}
            value={query.filter}
          >
            {OVERVIEW_FILTERS.map((filter) => (
              <option key={filter} value={filter}>
                {OVERVIEW_FILTER_LABELS[filter]}
              </option>
            ))}
          </select>
        </div>

        {currentState.status === 'loading' ? (
          <div className={styles.state} role="status">
            Loading schedules...
          </div>
        ) : null}

        {currentState.status === 'error' ? (
          <div className={styles.state} role="alert">
            <p className={styles.stateMessage}>{currentState.message}</p>
            <button
              className={styles.secondaryButton}
              onClick={() => {
                setRefreshKey((key) => key + 1)
              }}
              type="button"
            >
              Try again
            </button>
          </div>
        ) : null}

        {currentState.status === 'ready' && response?.docs.length === 0 ? (
          <p className={styles.empty} data-testid="scheduled-drafts-empty">
            {query.filter === 'active' ? OVERVIEW_EMPTY_ACTIVE : OVERVIEW_EMPTY_OTHER}
          </p>
        ) : null}

        {currentState.status === 'ready' && response && response.docs.length > 0 ? (
          <>
            {hasOverdue ? (
              <div
                className={styles.notice}
                data-testid="scheduled-drafts-overdue-notice"
                role="status"
              >
                {OVERVIEW_OVERDUE_NOTICE}
              </div>
            ) : null}
            <div className={`table ${styles.tableWrap}`} data-testid="scheduled-drafts-table">
              <table className={styles.table}>
                <caption className={styles.srOnly}>Scheduled drafts</caption>
                <thead>
                  <tr>
                    <th scope="col">Document</th>
                    <th scope="col">Collection</th>
                    <th scope="col">Publishes</th>
                    <th scope="col">Scheduled by</th>
                    <th scope="col">Status</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {response.docs.map((row) => (
                    <tr
                      data-schedule-id={String(row.id)}
                      data-status={row.status}
                      key={String(row.id)}
                    >
                      <td>
                        <a
                          href={editDocumentAdminPath({
                            id: row.documentId,
                            adminRoute,
                            collection: row.collection,
                          })}
                        >
                          {row.title}
                        </a>
                      </td>
                      <td>{row.collectionLabel}</td>
                      <td>{formatZonedDateTime(row.publishAt, row.timezone)}</td>
                      <td>{row.scheduledByLabel ?? '—'}</td>
                      <td>
                        <span className={styles.status} data-status={row.status}>
                          {STATUS_LABELS[row.status]}
                        </span>
                        {row.status === 'failed' && row.error ? (
                          <div className={styles.reason}>{row.error}</div>
                        ) : null}
                        {row.overdue ? <div className={styles.overdue}>Overdue</div> : null}
                      </td>
                      <td className={styles.actionsCell}>
                        <OverviewRowActions
                          onError={handleActionError}
                          onSuccess={handleActionSuccess}
                          row={row}
                          slug={slug}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {response.totalPages > 1 ? (
              <nav aria-label="Pagination" className={styles.pagination}>
                <button
                  className={styles.secondaryButton}
                  disabled={response.page <= 1}
                  onClick={() => {
                    navigate({ filter: query.filter, page: response.page - 1 })
                  }}
                  type="button"
                >
                  Previous
                </button>
                <span className={styles.pageInfo}>{`Page ${String(response.page)} of ${String(
                  response.totalPages,
                )}`}</span>
                <button
                  className={styles.secondaryButton}
                  disabled={response.page >= response.totalPages}
                  onClick={() => {
                    navigate({ filter: query.filter, page: response.page + 1 })
                  }}
                  type="button"
                >
                  Next
                </button>
              </nav>
            ) : null}
          </>
        ) : null}
      </div>
    </Gutter>
  )
}
