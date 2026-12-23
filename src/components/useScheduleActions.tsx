'use client'

import { ConfirmationModal, toast, useConfig, useModal } from '@payloadcms/ui'
import React, { useCallback, useId, useRef, useState } from 'react'

import type { DocID } from '../types.js'

import { errorMessage, scheduleActionRequest } from './api.js'
import { CONFIRM_DELETE, CONFIRM_PUBLISH } from './labels.js'

export type ScheduleAction = 'cancel' | 'pause' | 'publish-now'
export type ConfirmAction = 'cancel' | 'publish-now'

export interface ScheduleActionsController {
  askConfirm: (action: ConfirmAction) => void
  busy: boolean
  confirmModal: React.ReactNode
  runAction: (action: ScheduleAction) => Promise<void>
}

export function useScheduleActions(args: {
  onError?: (message: string) => void
  onSuccess: (action: ScheduleAction) => Promise<void> | void
  scheduleId: DocID | null
  slug: string
}): ScheduleActionsController {
  const { slug, onError, onSuccess, scheduleId } = args
  const { config } = useConfig()
  const { openModal } = useModal()
  const reactId = useId().replace(/[^\w-]/g, '')
  const confirmSlug = `scheduled-drafts-confirm-${reactId}`
  const [pendingAction, setPendingAction] = useState<ConfirmAction | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)

  const runAction = useCallback(
    async (action: ScheduleAction): Promise<void> => {
      if (busyRef.current || scheduleId === null) {
        return
      }
      busyRef.current = true
      setBusy(true)
      try {
        try {
          await scheduleActionRequest({
            slug,
            action,
            config,
            scheduleId,
          })
        } catch (actionError) {
          const message = errorMessage(actionError)
          toast.error(message)
          onError?.(message)
          return
        }
        try {
          await onSuccess(action)
        } catch {
          // The action succeeded; a refresh failure is not an action failure.
        }
      } finally {
        busyRef.current = false
        setBusy(false)
      }
    },
    [config, onError, onSuccess, scheduleId, slug],
  )

  const askConfirm = useCallback(
    (action: ConfirmAction): void => {
      setPendingAction(action)
      openModal(confirmSlug)
    },
    [confirmSlug, openModal],
  )

  const confirmCopy = pendingAction === 'cancel' ? CONFIRM_DELETE : CONFIRM_PUBLISH

  const confirmModal = (
    <ConfirmationModal
      body={confirmCopy.body}
      confirmLabel={confirmCopy.confirmLabel}
      heading={confirmCopy.heading}
      modalSlug={confirmSlug}
      onCancel={() => {
        setPendingAction(null)
      }}
      onConfirm={async () => {
        if (pendingAction) {
          await runAction(pendingAction)
        }
        setPendingAction(null)
      }}
    />
  )

  return { askConfirm, busy, confirmModal, runAction }
}
