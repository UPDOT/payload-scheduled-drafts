import type { Config } from 'payload'

import { describe, expect, it } from 'vitest'

import { normalizeOptions } from './options.js'

const config: Pick<Config, 'collections'> = {
  collections: [
    { slug: 'posts', fields: [], versions: { drafts: true } },
    { slug: 'pages', fields: [], versions: { drafts: { autosave: true } } },
    { slug: 'notes', fields: [] },
  ],
}

describe('normalizeOptions', () => {
  it('fills in the defaults', () => {
    expect(normalizeOptions({ collections: ['posts'] }, config)).toEqual({
      slug: 'scheduled-drafts',
      access: {},
      collections: ['posts'],
      enabled: true,
      overview: true,
      queue: 'default',
      validateOnSchedule: true,
    })
  })

  it('keeps the options that were set', () => {
    const schedule = () => false
    expect(
      normalizeOptions(
        {
          slug: 'plans',
          access: { schedule },
          collections: ['posts', 'pages'],
          enabled: false,
          overview: false,
          queue: 'publish',
          validateOnSchedule: false,
        },
        config,
      ),
    ).toEqual({
      slug: 'plans',
      access: { schedule },
      collections: ['posts', 'pages'],
      enabled: false,
      overview: false,
      queue: 'publish',
      validateOnSchedule: false,
    })
  })

  it('throws on an unknown collection', () => {
    expect(() => normalizeOptions({ collections: ['missing'] }, config)).toThrow(
      /unknown collection "missing"/,
    )
  })

  it('throws on a collection without drafts', () => {
    expect(() => normalizeOptions({ collections: ['notes'] }, config)).toThrow(
      /collection "notes" must have drafts enabled/,
    )
  })
})
