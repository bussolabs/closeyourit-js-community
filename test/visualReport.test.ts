import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountVisualReport } from '../src/visualReport'
import type { VisualReportController } from '../src/visualReport'
import { collectReportDetails, renderReportPreview } from '../src/reportSnapshot'
import { Client } from '../src/client'
import { REPORT_OBSERVER, acceptedReportId, notifyReport } from '../src/reportBridge'
import type { ReportSource } from '../src/reportBridge'
import type { Transport } from '../src/transport'
import type { CloseYourItOptions } from '../src/types'
import * as SDK from '../src/index'

let report: VisualReportController | undefined
afterEach(async () => {
  report?.unmount()
  report = undefined
  await SDK.close()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

function target(tag = 'button'): HTMLElement {
  const element = document.createElement(tag)
  document.body.append(element)
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({
    x: 20,
    y: 30,
    left: 20,
    top: 30,
    right: 120,
    bottom: 80,
    width: 100,
    height: 50,
    toJSON: () => ({}),
  })
  return element
}

function renderer(): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
    'data:image/png;base64,c2FmZQ==',
  )
}

function select(element: Element): void {
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: () => element,
  })
  report!.select()
  window.dispatchEvent(
    new MouseEvent('click', { clientX: 40, clientY: 40, cancelable: true }),
  )
}

const config = {
  endpointUrl: 'https://example.test',
  projectId: 'p',
  publicKey: 'a'.repeat(32),
  autoInstall: false,
}
function client(options: Partial<CloseYourItOptions> = {}) {
  const send = vi.fn(() => true)
  const instance = new Client(
    { ...config, ...options },
    { transport: { send, flush: async () => {} } as unknown as Transport },
  )
  return { instance, send }
}

describe('structural snapshot', () => {
  it('excludes all arbitrary content and identifies the node by child indexes', () => {
    const element = target()
    element.textContent = 'arbitrary text secret'
    element.id = 'arbitrary-id-secret'
    element.setAttribute('aria-label', 'accessible secret')
    element.setAttribute(
      'style',
      'background-image: url(https://secret.test); --private: hidden-secret;',
    )
    const details = collectReportDetails(element)
    expect(details.path).toEqual([1, 0])
    expect(details.page).toBe('[redacted]')
    expect(JSON.stringify(details)).not.toMatch(/secret|arbitrary|url/)
    expect(details.crop).toEqual({ x: 20, y: 30, width: 100, height: 50 })
  })

  it.each(['input', 'textarea', 'select', 'img', 'canvas', 'video', 'audio'])(
    'replaces %s without inspecting its contents',
    (tag) => {
      const element = target(tag)
      Object.defineProperty(element, 'textContent', {
        get: () => {
          throw new Error('must not read text')
        },
      })
      Object.defineProperty(element, 'value', {
        get: () => {
          throw new Error('must not read value')
        },
      })
      expect(collectReportDetails(element).boxes[0]!.placeholder).toBe(true)
    },
  )

  it.each(['iframe', 'object', 'embed', 'svg', 'private-secret'])(
    'rejects unsupported %s',
    (tag) => {
      expect(() => collectReportDetails(target(tag))).toThrow()
    },
  )

  it('rejects detached nodes, shadow roots and oversized trees', () => {
    const detached = target()
    detached.remove()
    expect(() => collectReportDetails(detached)).toThrow('detached')
    const shadow = target('div')
    shadow.attachShadow({ mode: 'open' })
    expect(() => collectReportDetails(shadow)).toThrow('unsupported')
    const many = target('div')
    for (let i = 0; i < 101; i++) many.append(document.createElement('span'))
    expect(() => collectReportDetails(many)).toThrow('unsupported')
  })

  it('fails closed on unavailable renderer and invalid image output', () => {
    const details = collectReportDetails(target())
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    expect(() => renderReportPreview(details, document)).toThrow('renderer')
    renderer()
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:,')
    expect(() => renderReportPreview(details, document)).toThrow('image')
  })
})

describe('local report lifecycle', () => {
  it('does nothing without opt-in', () => {
    report = mountVisualReport({ enabled: false })
    report.select()
    expect(document.body.children).toHaveLength(0)
    expect(report.getDraft()).toBeNull()
  })

  it('keeps description locally and discards all state on close', () => {
    renderer()
    const element = target()
    element.focus()
    report = mountVisualReport({ enabled: true })
    select(element)
    const root = document.querySelector('[data-closeyourit-visual-report]')!.shadowRoot!
    const field = root.querySelector('textarea')!
    field.value = 'local description'
    field.dispatchEvent(new Event('input'))
    expect(report.getDraft()!.description).toBe('local description')
    const copy = report.getDraft()!
    copy.description = 'changed copy'
    expect(report.getDraft()!.description).toBe('local description')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(report.getDraft()).toBeNull()
    expect(field.value).toBe('')
    expect(root.querySelector('img')!.hasAttribute('src')).toBe(false)
    expect(document.activeElement).toBe(element)
  })

  it('refuses removed targets and allows remount and idempotent disposal', () => {
    const removed = target()
    removed.remove()
    report = mountVisualReport({ enabled: true })
    select(removed)
    expect(report.getDraft()).toBeNull()
    expect(
      document.querySelector('[data-closeyourit-visual-report]')!.shadowRoot!
        .textContent,
    ).toContain('cannot be represented safely')
    const previous = report
    report = mountVisualReport({ enabled: true })
    previous.select()
    expect(document.querySelectorAll('[data-closeyourit-visual-report]')).toHaveLength(
      1,
    )
    report.unmount()
    report.unmount()
    expect(document.querySelector('[data-closeyourit-visual-report]')).toBeNull()
  })

  it('discards draft and correlation synchronously on SDK reconfiguration', () => {
    renderer()
    const instance = SDK.init(config)
    report = mountVisualReport({ enabled: true, client: instance })
    select(target())
    expect(report.getDraft()).not.toBeNull()
    SDK.init({ ...config, environment: 'new' })
    expect(report.getDraft()).toBeNull()
  })
})

describe('accepted error correlation', () => {
  it('rejects custom serializers and accessors without changing telemetry behavior', () => {
    const id = 'a'.repeat(32)
    expect(
      acceptedReportId(
        { event_id: id, exception: {}, toJSON: () => ({ event_id: 'secret' }) },
        id,
      ),
    ).toBeNull()
    expect(
      acceptedReportId(
        {
          get event_id() {
            throw new Error('unreadable')
          },
          exception: {},
        },
        id,
      ),
    ).toBeNull()
    expect(
      acceptedReportId(
        new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new Error('unreadable')
            },
          },
        ),
        id,
      ),
    ).toBeNull()
    expect(acceptedReportId({ event_id: id, exception: {} }, id)).toBe(id)
  })
  it('retains only the generated identifier of accepted exceptions after opt-in', async () => {
    renderer()
    const { instance, send } = client()
    instance.captureException(new Error('before activation'))
    report = mountVisualReport({ enabled: true, client: instance })
    select(target())
    expect(report.getDraft()!.errorId).toBeNull()
    instance.captureException(new Error('arbitrary sensitive error'))
    const id = (send.mock.calls.at(-1) as unknown as [{ event_id: string }])[0].event_id
    instance.captureMessage('not an exception')
    select(target())
    expect(report.getDraft()!.errorId).toBe(id)
    expect(JSON.stringify(report.getDraft())).not.toContain('sensitive')
    report.close()
    select(target())
    expect(report.getDraft()!.errorId).toBeNull()
    await instance.close()
    expect(report.getDraft()).toBeNull()
  })

  it.each([
    { beforeSend: () => null },
    {
      beforeSend: () => {
        throw new Error('hook failure')
      },
    },
    {
      beforeSend: (payload: Record<string, unknown>) => ({
        ...payload,
        event_id: 'arbitrary-secret',
      }),
    },
    {
      beforeSend: (payload: Record<string, unknown>) => ({
        ...payload,
        exception: undefined,
      }),
    },
    { sampleRate: 0 },
    { excludedExceptions: ['Error'] },
  ])('does not correlate dropped or rewritten errors (%j)', async (options) => {
    renderer()
    const { instance } = client(options)
    report = mountVisualReport({ enabled: true, client: instance })
    instance.captureException(new Error('secret'))
    select(target())
    expect(report.getDraft()!.errorId).toBeNull()
    await instance.close()
  })

  it('ignores a full queue and isolates a broken observer', async () => {
    renderer()
    const { instance, send } = client()
    send.mockReturnValue(false)
    report = mountVisualReport({ enabled: true, client: instance })
    instance.captureException(new Error('queue full'))
    select(target())
    expect(report.getDraft()!.errorId).toBeNull()
    ;(instance as ReportSource)[REPORT_OBSERVER] = () => {
      throw new Error('broken observer')
    }
    send.mockReturnValue(true)
    expect(() => instance.captureException(new Error('accepted'))).not.toThrow()
    expect(instance.stats.get('enqueued')).toBe(1)
    expect(() => notifyReport(instance, null)).not.toThrow()
    await instance.close()
  })
})
