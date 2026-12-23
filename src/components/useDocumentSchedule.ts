'use client'

import { useConfig, useDocumentInfo } from '@payloadcms/ui'
import { useRouter } from 'next/navigation.js'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { OverviewRow } from '../types.js'

import { scheduleList } from './api.js'

const CHANGE_EVENT = 'scheduled-drafts:changed'

export interface DocumentScheduleState {
  afterAction: (options?: { refreshRoute?: boolean }) => Promise<void>
  canSchedule: boolean
  loaded: boolean
  reload: () => Promise<void>
  row: null | OverviewRow
}

export function useDocumentSchedule(slug: string): DocumentScheduleState {
  const { id, collectionSlug, getDocPermissions, lastUpdateTime } = useDocumentInfo()
  const { config } = useConfig()
  const router = useRouter()
  const [row, setRow] = useState<null | OverviewRow>(null)
  const [canSchedule, setCanSchedule] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const requestIdRef = useRef(0)

  const reload = useCallback(async () => {
    if (!collectionSlug || id === undefined || id === null) {
      requestIdRef.current += 1
      setRow(null)
      setCanSchedule(false)
      setLoaded(false)
      return
    }
    const requestId = requestIdRef.current + 1
    requestIdRef.current = requestId
    try {
      const result = await scheduleList({ id, slug, collection: collectionSlug, config })
      if (requestId !== requestIdRef.current) {
        return
      }
      setRow(result.docs[0] ?? null)
      setCanSchedule(result.canSchedule === true)
      setLoaded(true)
    } catch {
      if (requestId !== requestIdRef.current) {
        return
      }
      setLoaded(true)
    }
  }, [collectionSlug, config, id, slug])

  useEffect(() => {
    void reload()
  }, [lastUpdateTime, reload])

  useEffect(() => {
    const handleChange = (): void => {
      void reload()
    }
    window.addEventListener(CHANGE_EVENT, handleChange)
    return () => {
      window.removeEventListener(CHANGE_EVENT, handleChange)
    }
  }, [reload])

  const afterAction = useCallback(
    async (options?: { refreshRoute?: boolean }) => {
      try {
        await getDocPermissions()
      } catch {
        // A refresh failure must not turn a completed action into a failed one.
      }
      if (options?.refreshRoute) {
        try {
          router.refresh()
        } catch {
          // Keep refreshing the schedule state even if the route refresh fails.
        }
      }
      await reload()
      window.dispatchEvent(new Event(CHANGE_EVENT))
    },
    [getDocPermissions, reload, router],
  )

  return { afterAction, canSchedule, loaded, reload, row }
}
