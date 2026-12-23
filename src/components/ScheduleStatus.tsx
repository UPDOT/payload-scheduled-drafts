'use client'

import { Popup, useDocumentInfo } from '@payloadcms/ui'
import React, { useCallback } from 'react'

import type { OverviewRow } from '../types.js'
import type { ScheduleAction } from './useScheduleActions.js'

import { LABELS } from './labels.js'
import styles from './styles.module.css'
import { formatZonedDateTime } from './time.js'
import { useDocumentSchedule } from './useDocumentSchedule.js'
import { useScheduleActions } from './useScheduleActions.js'

export interface ScheduleStatusProps {
  slug: string
}

const statusClass = (row: OverviewRow): string => {
  if (row.status === 'paused') {
    return styles.paused
  }
  if (row.status === 'failed') {
    return styles.failed
  }
  return styles.scheduled
}

const pillText = (row: OverviewRow): React.ReactNode => {
  if (row.status === 'scheduled') {
    return (
      <>
        <span className={styles.statusLabel}>{LABELS.scheduled}</span>
        <span className={styles.statusDate}>
          {` \u00b7 ${formatZonedDateTime(row.publishAt, row.timezone)}`}
        </span>
      </>
    )
  }
  if (row.status === 'paused') {
    return (
      <>
        <span className={styles.statusLabel}>{LABELS.paused}</span>
        <span className={styles.statusDate}>
          {` \u00b7 ${formatZonedDateTime(row.publishAt, row.timezone)}`}
        </span>
      </>
    )
  }
  return (
    <>
      <span className={styles.statusLabel}>{`${LABELS.failed}:`}</span>{' '}
      <span className={styles.statusReason}>{row.error || 'Publishing failed.'}</span>
    </>
  )
}

export function ScheduleStatus({ slug }: ScheduleStatusProps) {
  const { id, collectionSlug, data } = useDocumentInfo()
  const { afterAction, loaded, row } = useDocumentSchedule(slug)
  const onSuccess = useCallback(
    async (action: ScheduleAction) => {
      await afterAction({ refreshRoute: action === 'publish-now' })
    },
    [afterAction],
  )
  const { askConfirm, busy, confirmModal, runAction } = useScheduleActions({
    slug,
    onSuccess,
    scheduleId: row?.id ?? null,
  })

  if (!collectionSlug || id === undefined || id === null) {
    return null
  }

  const savedStatus = data && typeof data === 'object' ? data._status : undefined
  const showFailed = row?.status === 'failed' && savedStatus === 'draft'
  const visible =
    loaded &&
    row !== null &&
    row.status !== 'published' &&
    row.status !== 'cancelled' &&
    (row.status !== 'failed' || showFailed)

  if (!visible || !row) {
    return <>{confirmModal}</>
  }

  const canManage = row.canManage === true
  const hasMenu = canManage && (row.status === 'scheduled' || row.status === 'paused')

  const pill = (
    <span
      className={`${styles.pill} ${statusClass(row)}`}
      data-status={row.status}
      data-testid="scheduled-drafts-pill"
    >
      {pillText(row)}
      {hasMenu ? <span aria-hidden="true" className={styles.pillCaret} /> : null}
    </span>
  )

  const actions = (
    <div
      aria-label="Schedule actions"
      className={styles.menu}
      data-testid="scheduled-drafts-pill-menu"
      role="menu"
    >
      {row.status === 'scheduled' || row.status === 'paused' ? (
        <>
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
        </>
      ) : null}
    </div>
  )

  return (
    <>
      {hasMenu ? (
        <Popup
          button={pill}
          buttonClassName={styles.pillTrigger}
          disabled={busy}
          horizontalAlign="right"
          size="fit-content"
          verticalAlign="bottom"
        >
          {actions}
        </Popup>
      ) : (
        pill
      )}
      {confirmModal}
    </>
  )
}
