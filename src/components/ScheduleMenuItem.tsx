'use client'

import { useDocumentInfo, useModal } from '@payloadcms/ui'
import React, { useId, useState } from 'react'

import type { ScheduleModalInitial } from './ScheduleModal.js'

import { LABELS } from './labels.js'
import { ScheduleModal } from './ScheduleModal.js'
import styles from './styles.module.css'
import { useDocumentSchedule } from './useDocumentSchedule.js'

export interface ScheduleMenuItemProps {
  slug: string
}

export function ScheduleMenuItem({ slug }: ScheduleMenuItemProps) {
  const { id, collectionSlug } = useDocumentInfo()
  const { afterAction, canSchedule, loaded, row } = useDocumentSchedule(slug)
  const { openModal } = useModal()
  const reactId = useId().replace(/[^\w-]/g, '')
  const modalSlug = `scheduled-drafts-schedule-${reactId}`
  const [initial, setInitial] = useState<null | ScheduleModalInitial>(null)

  if (!collectionSlug || id === undefined || id === null) {
    return null
  }

  const visible = loaded && canSchedule && row?.status !== 'scheduled'

  return (
    <>
      {visible ? (
        <button
          className={styles.menuItem}
          data-testid="scheduled-drafts-schedule-menu-item"
          onClick={() => {
            if (row && row.status === 'paused') {
              setInitial({ publishAt: row.publishAt, timezone: row.timezone })
            } else {
              setInitial(null)
            }
            openModal(modalSlug)
          }}
          type="button"
        >
          {LABELS.schedulePublish}
        </button>
      ) : null}
      <ScheduleModal
        collection={collectionSlug}
        id={id}
        initial={initial}
        modalSlug={modalSlug}
        onScheduled={async () => {
          await afterAction()
        }}
        schedulesSlug={slug}
      />
    </>
  )
}
