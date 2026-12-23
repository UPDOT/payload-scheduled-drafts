import type { AdminViewServerProps } from 'payload'

import { DefaultTemplate } from '@payloadcms/next/templates'
import { redirect } from 'next/navigation.js'
import React from 'react'

import { OverviewTable } from './OverviewTable.js'
import { overviewAdminPath } from './paths.js'

export interface OverviewProps extends AdminViewServerProps {
  slug: string
}

const searchParamsToQuery = (searchParams: AdminViewServerProps['searchParams']): string => {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(searchParams ?? {})) {
    if (Array.isArray(value)) {
      for (const item of value) {
        query.append(key, item)
      }
    } else if (typeof value === 'string') {
      query.set(key, value)
    }
  }
  return query.toString()
}

export function Overview(props: OverviewProps) {
  const { slug, initPageResult, params, searchParams } = props
  const { permissions, req } = initPageResult
  const payload = req.payload
  const { config } = payload
  const adminRoute = config.routes.admin

  if (!req.user) {
    const loginURL = overviewAdminPath(adminRoute, config.admin.routes.login.replace(/^\/+/, ''))
    const queryIndex = loginURL.indexOf('?')
    const loginPath = queryIndex === -1 ? loginURL : loginURL.slice(0, queryIndex)
    const loginQuery = queryIndex === -1 ? '' : loginURL.slice(queryIndex + 1)
    const loginParams = new URLSearchParams(loginQuery)
    loginParams.delete('redirect')
    const currentParams = searchParamsToQuery(searchParams)
    const redirectTo = `${overviewAdminPath(adminRoute, slug)}${
      currentParams === '' ? '' : `?${currentParams}`
    }`
    loginParams.set('redirect', redirectTo)
    redirect(`${loginPath}?${loginParams.toString()}`)
  }

  if (!permissions.canAccessAdmin) {
    redirect(overviewAdminPath(adminRoute, config.admin.routes.unauthorized.replace(/^\/+/, '')))
  }

  return (
    <DefaultTemplate
      i18n={req.i18n}
      locale={initPageResult.locale}
      params={params}
      payload={payload}
      permissions={permissions}
      req={req}
      searchParams={searchParams}
      user={props.user}
      viewActions={props.viewActions}
      viewType={props.viewType}
      visibleEntities={{
        collections: initPageResult.visibleEntities?.collections,
        globals: initPageResult.visibleEntities?.globals,
      }}
    >
      <OverviewTable slug={slug} />
    </DefaultTemplate>
  )
}
