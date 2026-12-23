// @vitest-environment happy-dom
/* eslint-disable @eslint-react/hooks-extra/no-useless-custom-hooks, @typescript-eslint/unbound-method */

import type { Root } from 'react-dom/client'

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ScheduleModal } from './ScheduleModal.js'

const mocks = vi.hoisted(() => ({
  state: {
    backgroundProcessing: true,
    closeModal: (_slug: string) => {},
    isModalOpen: (_slug: string) => true,
    modified: false,
    setModified: (_value: boolean) => {},
    submit: (): Promise<unknown> => Promise.resolve({ res: { ok: true } }),
  },
}))

vi.mock('@payloadcms/ui', () => ({
  Drawer: ({ children }: { children?: unknown }) => children,
  useConfig: () => ({
    config: {
      routes: { api: '/api' },
      serverURL: '',
    },
  }),
  useForm: () => ({ setModified: mocks.state.setModified, submit: mocks.state.submit }),
  useFormBackgroundProcessing: () => mocks.state.backgroundProcessing,
  useFormModified: () => mocks.state.modified,
  useLocale: () => ({ code: 'en' }),
  useModal: () => ({ closeModal: mocks.state.closeModal, isModalOpen: mocks.state.isModalOpen }),
}))

const renderModal = (container: HTMLDivElement, root: Root): void => {
  act(() => {
    root.render(
      <ScheduleModal
        collection="pages"
        id="page-1"
        initial={null}
        modalSlug="schedule-modal"
        onScheduled={() => Promise.resolve()}
        schedulesSlug="scheduled-drafts"
      />,
    )
  })
}

const setNativeValue = (element: HTMLInputElement | HTMLSelectElement, value: string): void => {
  const prototype =
    element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
  if (setter) {
    Reflect.apply(setter, element, [value])
  }
  element.dispatchEvent(new Event('change', { bubbles: true }))
  element.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('ScheduleModal', () => {
  let container: HTMLDivElement
  let fetchSpy: ReturnType<typeof vi.spyOn>
  let root: Root

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    mocks.state.backgroundProcessing = true
    mocks.state.modified = false
    mocks.state.closeModal = vi.fn()
    mocks.state.isModalOpen = () => true
    mocks.state.setModified = vi.fn((value: boolean) => {
      mocks.state.modified = value
    })
    mocks.state.submit = vi.fn(() => Promise.resolve({ res: { ok: true } }))
    fetchSpy = vi.spyOn(globalThis, 'fetch')
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    fetchSpy.mockRestore()
  })

  it('waits for a failing background autosave and shows the unsaved message without scheduling', async () => {
    renderModal(container, root)

    const input = container.querySelector<HTMLInputElement>('input[type="datetime-local"]')
    const select = container.querySelector<HTMLSelectElement>('select')
    const form = container.querySelector<HTMLFormElement>('form')
    expect(input).not.toBeNull()
    expect(select).not.toBeNull()
    expect(form).not.toBeNull()

    act(() => {
      if (input) {
        setNativeValue(input, '2099-01-01T10:00')
      }
      if (select) {
        setNativeValue(select, 'UTC')
      }
    })

    act(() => {
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 60)
      })
    })
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()

    mocks.state.backgroundProcessing = false
    mocks.state.modified = true
    renderModal(container, root)

    let alertText = ''
    for (let attempt = 0; attempt < 60 && alertText === ''; attempt += 1) {
      await act(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 10)
        })
      })
      alertText = container.querySelector('[role="alert"]')?.textContent ?? ''
    }

    expect(alertText).toBe('Your latest changes are not saved yet. Try again.')
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    const calls = fetchSpy.mock.calls as Array<[unknown, RequestInit | undefined]>
    expect(calls.some((call) => call[1]?.method === 'POST')).toBe(false)
  })
})
