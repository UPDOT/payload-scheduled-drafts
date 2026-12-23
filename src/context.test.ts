import type { PayloadRequest } from 'payload'

import { describe, expect, it } from 'vitest'

import { BYPASS, isBypassed, withBypass } from './context.js'

const request = (context: Record<string, unknown> = {}): PayloadRequest =>
  ({ context }) as unknown as PayloadRequest

const post = (id: number | string): { collection: string; id: number | string } => ({
  id,
  collection: 'posts',
})

describe('withBypass', () => {
  it('sets the marker for the target while the function runs and removes it afterwards', async () => {
    const req = request()
    const target = post(1)
    const result = await withBypass(req, target, () => {
      expect(req.context[BYPASS]).toEqual(['posts:1'])
      expect(isBypassed(req, target)).toBe(true)
      return Promise.resolve('done')
    })
    expect(result).toBe('done')
    expect(Object.hasOwn(req.context, BYPASS)).toBe(false)
    expect(isBypassed(req, target)).toBe(false)
  })

  it('only bypasses the targeted collection and document', async () => {
    const req = request()
    await withBypass(req, post(1), () => {
      expect(isBypassed(req, post(1))).toBe(true)
      expect(isBypassed(req, post(2))).toBe(false)
      expect(isBypassed(req, { id: 1, collection: 'pages' })).toBe(false)
      return Promise.resolve()
    })
  })

  it('keeps outer targets while nested and restores the previous marker, including on error', async () => {
    const req = request({ [BYPASS]: ['posts:9'] })
    await expect(
      withBypass(req, post(1), async () => {
        expect(isBypassed(req, post(1))).toBe(true)
        expect(isBypassed(req, post(9))).toBe(true)
        await withBypass(req, post(2), () => {
          expect(isBypassed(req, post(1))).toBe(true)
          expect(isBypassed(req, post(2))).toBe(true)
          expect(isBypassed(req, post(9))).toBe(true)
          return Promise.reject(new Error('failed'))
        })
      }),
    ).rejects.toThrow('failed')
    expect(req.context[BYPASS]).toEqual(['posts:9'])
    expect(isBypassed(req, post(9))).toBe(true)
    expect(isBypassed(req, post(1))).toBe(false)
  })
})
