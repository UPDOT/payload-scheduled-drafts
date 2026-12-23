'use client'

import { Link, useConfig } from '@payloadcms/ui'
import { usePathname } from 'next/navigation.js'
import React from 'react'

import { LABELS } from './labels.js'
import { overviewAdminPath } from './paths.js'

export interface NavLinkProps {
  slug: string
}

export function NavLink({ slug }: NavLinkProps) {
  const { config } = useConfig()
  const pathname = usePathname()
  const href = overviewAdminPath(config.routes.admin, slug)
  const isActive = pathname === href || pathname === `${href}/`

  return (
    <Link className="nav__link" href={href} id={`nav-${slug}`} prefetch={false}>
      {isActive ? <div className="nav__link-indicator" /> : null}
      <span className="nav__link-label">{LABELS.overviewNav}</span>
    </Link>
  )
}
