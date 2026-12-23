import type { Field, PayloadRequest } from 'payload'

import type { DocID } from '../types.js'

import { resolveID } from './lock.js'

export interface ValidationIssue {
  label: string
  message: string
  path: string
}

const findFieldLabel = (fields: Field[], path: string): string | undefined => {
  const segments = path.split('.')

  const lookup = (candidates: Field[], start: number): string | undefined => {
    let index = start
    while (index < segments.length && /^\d+$/.test(segments[index])) {
      index += 1
    }
    if (index >= segments.length) {
      return undefined
    }
    const name = segments[index]
    for (const field of candidates) {
      if ('name' in field && field.name === name) {
        if (index === segments.length - 1) {
          if ('label' in field && typeof field.label === 'string') {
            return field.label
          }
          return field.name
        }
        if ('fields' in field && Array.isArray(field.fields)) {
          const nested = lookup(field.fields, index + 1)
          if (nested) {
            return nested
          }
        }
        return undefined
      }
      if (!('name' in field) && 'fields' in field && Array.isArray(field.fields)) {
        const nested = lookup(field.fields, index)
        if (nested) {
          return nested
        }
      }
    }
    return undefined
  }

  return lookup(fields, 0)
}

export async function validateForPublish(args: {
  collection: string
  id: DocID
  req: PayloadRequest
}): Promise<ValidationIssue[]> {
  const { id, collection, req } = args
  const { payload } = req

  const loadBuildFormState = async () => {
    const module = await import('@payloadcms/ui/utilities/buildFormState')
    return module.buildFormState
  }
  type BuildFormState = Awaited<ReturnType<typeof loadBuildFormState>>

  let buildFormState: BuildFormState
  try {
    buildFormState = await loadBuildFormState()
  } catch (error) {
    payload.logger.warn({
      err: error,
      msg: 'scheduled-drafts: could not load the form validator; skipping schedule-time validation',
    })
    return []
  }

  const localization = payload.config.localization
  const locale = localization ? localization.defaultLocale : undefined
  const resolvedId = resolveID(req, collection, id)
  const previousLocale = req.locale
  const previousFallbackLocale = req.fallbackLocale
  if (locale) {
    req.locale = locale as PayloadRequest['locale']
  }
  req.fallbackLocale = false

  try {
    const data = await payload.findByID({
      id: resolvedId,
      collection,
      depth: 0,
      draft: true,
      fallbackLocale: false,
      locale,
      overrideAccess: true,
      req,
    })

    const result = await buildFormState({
      id: resolvedId,
      collectionSlug: collection,
      data,
      docPermissions: undefined,
      docPreferences: { fields: {} },
      locale,
      mockRSCs: true,
      operation: 'update',
      readOnly: false,
      renderAllFields: false,
      req,
      schemaPath: collection,
      skipValidation: false,
      user: req.user || undefined,
    })

    const fields = payload.collections[collection]?.config.fields ?? []
    return Object.entries(result.state)
      .filter(
        ([, fieldState]) =>
          fieldState?.valid === false &&
          typeof fieldState.errorMessage === 'string' &&
          fieldState.errorMessage.length > 0,
      )
      .map(([path, fieldState]) => ({
        label: findFieldLabel(fields, path) ?? path,
        message: fieldState.errorMessage as string,
        path,
      }))
  } finally {
    if (previousLocale === undefined) {
      delete req.locale
    } else {
      req.locale = previousLocale
    }
    if (previousFallbackLocale === undefined) {
      delete req.fallbackLocale
    } else {
      req.fallbackLocale = previousFallbackLocale
    }
  }
}
