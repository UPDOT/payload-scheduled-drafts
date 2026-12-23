'use client'

import type { FormEvent } from 'react'

import {
  Drawer,
  useConfig,
  useForm,
  useFormBackgroundProcessing,
  useFormModified,
  useLocale,
  useModal,
} from '@payloadcms/ui'
import { formatAdminURL } from 'payload/shared'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

import type { DocID } from '../types.js'

import { errorMessage, scheduleDraftRequest } from './api.js'
import { LABELS } from './labels.js'
import styles from './styles.module.css'
import {
  browserTimeZone,
  dateToLocalDateTimeInput,
  localDateTimeToDate,
  modernTimeZone,
  timeZoneOptions,
} from './time.js'

export interface ScheduleModalInitial {
  publishAt: string
  timezone: null | string
}

export interface ScheduleModalProps {
  collection: string
  id: DocID
  initial: null | ScheduleModalInitial
  modalSlug: string
  onScheduled: () => Promise<void>
  schedulesSlug: string
}

const waitForBackgroundIdle = async (
  backgroundRef: React.RefObject<boolean>,
  timeoutMs = 15_000,
): Promise<void> => {
  const startedAt = Date.now()
  while (backgroundRef.current) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('The document is still saving. Try again in a moment.')
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 25)
    })
  }
}

export function ScheduleModal({
  id,
  collection,
  initial,
  modalSlug,
  onScheduled,
  schedulesSlug,
}: ScheduleModalProps) {
  const { closeModal, isModalOpen } = useModal()
  const isOpen = isModalOpen(modalSlug)
  const { config } = useConfig()
  const { code: locale } = useLocale()
  const { setModified, submit } = useForm()
  const modified = useFormModified()
  const backgroundProcessing = useFormBackgroundProcessing()
  const modifiedRef = useRef(modified)
  const backgroundRef = useRef(backgroundProcessing)
  modifiedRef.current = modified
  backgroundRef.current = backgroundProcessing

  const reactId = React.useId().replace(/[^\w-]/g, '')
  const dateId = `scheduled-drafts-date-${reactId}`
  const zoneId = `scheduled-drafts-zone-${reactId}`

  const baseZones = useMemo(() => timeZoneOptions(), [])
  const [dateValue, setDateValue] = useState('')
  const [timeZone, setTimeZone] = useState(browserTimeZone)
  const [error, setError] = useState<null | string>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const dateInputRef = useRef<HTMLInputElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)

  const timeZones = useMemo(
    () => (baseZones.includes(timeZone) ? baseZones : [timeZone, ...baseZones]),
    [baseZones, timeZone],
  )

  useEffect(() => {
    const opening = isOpen && !wasOpenRef.current
    const closing = !isOpen && wasOpenRef.current

    if (opening) {
      wasOpenRef.current = true
      const active = document.activeElement
      openerRef.current = active instanceof HTMLElement ? active : null
      const zone = modernTimeZone(initial?.timezone || browserTimeZone())
      setTimeZone(zone)
      setDateValue(initial?.publishAt ? dateToLocalDateTimeInput(initial.publishAt, zone) : '')
      setError(null)
      setBusy(false)
      busyRef.current = false
      const frame = requestAnimationFrame(() => {
        dateInputRef.current?.focus()
      })
      return () => {
        cancelAnimationFrame(frame)
      }
    }

    if (closing) {
      wasOpenRef.current = false
      const frame = requestAnimationFrame(() => {
        const opener = openerRef.current
        const fallback = document.querySelector<HTMLElement>('.doc-controls__popup .popup-button')
        const visibleOpener =
          opener && opener.isConnected && opener.offsetParent !== null ? opener : null
        const target = visibleOpener ?? fallback
        target?.focus()
        openerRef.current = null
      })
      return () => {
        cancelAnimationFrame(frame)
      }
    }

    wasOpenRef.current = isOpen
    return undefined
  }, [initial, isOpen])

  useEffect(() => {
    if (!isOpen) {
      return
    }
    const input = dateInputRef.current
    const dialog = input?.closest('dialog') ?? input?.closest('[role="dialog"]')
    dialog?.setAttribute('aria-label', LABELS.schedulePublish)
  })

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    event.stopPropagation()
    if (busyRef.current) {
      return
    }
    if (dateValue === '') {
      setError('Choose a date and time.')
      return
    }
    let publishAt: Date
    try {
      publishAt = localDateTimeToDate(dateValue, timeZone)
    } catch (conversionError) {
      setError(errorMessage(conversionError))
      return
    }

    busyRef.current = true
    setBusy(true)
    setError(null)

    try {
      const needsSave = modifiedRef.current
      let draftSaved = false
      const restoreModified = (): void => {
        if (needsSave && !draftSaved) {
          flushSync(() => {
            setModified(true)
          })
        }
      }

      if (needsSave) {
        flushSync(() => {
          setModified(false)
        })
        try {
          await waitForBackgroundIdle(backgroundRef)
          const search = `?locale=${encodeURIComponent(locale)}&depth=0&fallback-locale=null&draft=true`
          const action = formatAdminURL({
            apiRoute: config.routes.api,
            path: `/${collection}/${String(id)}${search}`,
          })
          const result = await submit(
            {
              action,
              method: 'PATCH',
              overrides: { _status: 'draft' },
              skipValidation: true,
            },
            undefined,
          )
          if (!result || !result.res || !result.res.ok) {
            restoreModified()
            setError('Could not save the draft. Nothing was scheduled.')
            return
          }
          draftSaved = true
        } catch (saveError) {
          restoreModified()
          setError(errorMessage(saveError))
          return
        }
      } else {
        await waitForBackgroundIdle(backgroundRef)
        if (modifiedRef.current) {
          setError('Your latest changes are not saved yet. Try again.')
          return
        }
      }

      await scheduleDraftRequest({
        slug: schedulesSlug,
        body: {
          id,
          collection,
          publishAt: publishAt.toISOString(),
          timezone: timeZone,
        },
        config,
      })

      try {
        await onScheduled()
      } catch {
        // Refreshing after a successful schedule must not turn it into a failure.
      }
      closeModal(modalSlug)
    } catch (submitError) {
      setError(errorMessage(submitError))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <Drawer slug={modalSlug} title={LABELS.schedulePublish}>
      <form
        className={styles.dialog}
        data-testid="scheduled-drafts-dialog"
        noValidate
        onSubmit={handleSubmit}
      >
        <div className={styles.field}>
          <label className={styles.label} htmlFor={dateId}>
            {LABELS.dateTime}
          </label>
          <input
            aria-invalid={error ? true : undefined}
            aria-label={LABELS.dateTime}
            className={styles.input}
            id={dateId}
            onChange={(event) => {
              setDateValue(event.target.value)
            }}
            ref={dateInputRef}
            required
            type="datetime-local"
            value={dateValue}
          />
        </div>
        <div className={styles.field}>
          <label className={styles.label} htmlFor={zoneId}>
            {LABELS.timeZone}
          </label>
          <select
            className={styles.select}
            id={zoneId}
            onChange={(event) => {
              setTimeZone(event.target.value)
            }}
            value={timeZone}
          >
            {timeZones.map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </select>
        </div>
        {error ? (
          <div className={styles.error} role="alert">
            {error}
          </div>
        ) : null}
        <div className={styles.actions}>
          <button aria-busy={busy} className={styles.primaryButton} disabled={busy} type="submit">
            {LABELS.schedule}
          </button>
          <button
            className={styles.secondaryButton}
            disabled={busy}
            onClick={() => {
              closeModal(modalSlug)
            }}
            type="button"
          >
            Cancel
          </button>
        </div>
      </form>
    </Drawer>
  )
}
