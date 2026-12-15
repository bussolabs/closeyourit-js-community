// Unified browser HTTP instrumentation: a single fetch/XHR patch feeds the
// `http` breadcrumbs AND the performance verdicts (slow_external_http,
// repeated_http). Real client with a fake transport: the wire is asserted.

import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { Client } from '../src/client'
import {
  RepeatedHttpTracker,
  installHttpInstrumentation,
} from '../src/integrations/browser/http'
import type { Transport } from '../src/transport'
import type { CloseYourItOptions, EventPayload } from '../src/types'

const base: CloseYourItOptions = {
  endpointUrl: 'https://www.closeyour.it',
  publicKey: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
  projectId: 'p',
  environment: 'production',
}

interface Harness {
  client: Client
  calls: Array<{ payload: unknown; url: string }>
  crumb: () => EventPayload | null
}

function harness(
  options: Partial<CloseYourItOptions> = {},
  nowMs?: () => number,
): Harness {
  const calls: Array<{ payload: unknown; url: string }> = []
  const transport = {
    send: vi.fn((payload: unknown, url: string) => {
      calls.push({ payload, url })
      return true
    }),
    flush: vi.fn(async () => {}),
  }
  const client = new Client(
    { ...base, ...options },
    {
      transport: transport as unknown as Transport,
      ...(nowMs ? { nowMs } : {}),
    },
  )
  return {
    client,
    calls,
    crumb: () => {
      const hash = client.scope.toEventHash() as {
        breadcrumbs?: { values: EventPayload[] }
      }
      const values = hash.breadcrumbs?.values ?? []
      return values.find((v) => v['category'] === 'http') ?? null
    },
  }
}

let uninstall: () => void = () => {}
afterEach(() => {
  uninstall()
  uninstall = () => {}
  ;(window as { fetch?: unknown }).fetch = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function stubFetch(status = 200): void {
  window.fetch = vi.fn(() => Promise.resolve({ status } as Response))
}

describe('http — breadcrumb', () => {
  it('records the http breadcrumb with the url without query', async () => {
    stubFetch()
    const h = harness()
    uninstall = installHttpInstrumentation(h.client)

    await window.fetch('https://api.ext/users?secret=1')

    const crumb = h.crumb()
    expect(crumb).not.toBeNull()
    const data = crumb!['data'] as Record<string, unknown>
    expect(data['url']).toBe('https://api.ext/users')
    expect(data['status']).toBe(200)
  })

  it('excludes requests to the CloseYourIt endpoint', async () => {
    stubFetch()
    const h = harness({ detectPerformanceIssues: true })
    uninstall = installHttpInstrumentation(h.client)

    await window.fetch('https://www.closeyour.it/api/v1/projects/p/events')

    expect(h.crumb()).toBeNull()
    expect(h.calls).toHaveLength(0)
  })

  it('autoBreadcrumbs.http:false → no breadcrumb but perf active', async () => {
    stubFetch()
    const h = harness(
      {
        autoBreadcrumbs: { http: false },
        detectPerformanceIssues: true,
        slowExternalThresholdMs: 100,
      },
      steppingClock(500),
    )
    uninstall = installHttpInstrumentation(h.client)

    await window.fetch('https://api.ext/slow')

    expect(h.crumb()).toBeNull()
    expect(h.calls).toHaveLength(1)
    const payload = h.calls[0]!.payload as EventPayload
    expect(payload['subtype']).toBe('slow_external_http')
  })
})

describe('http — slow_external_http', () => {
  it('emits the verdict above the threshold with a templatized path', async () => {
    stubFetch()
    const h = harness(
      { detectPerformanceIssues: true, slowExternalThresholdMs: 100 },
      steppingClock(1500),
    )
    uninstall = installHttpInstrumentation(h.client)

    await window.fetch('https://api.stripe.com/v1/charges/12345?full=1')

    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.url).toContain('/metrics')
    const payload = h.calls[0]!.payload as EventPayload
    expect(payload['subtype']).toBe('slow_external_http')
    expect(payload['http_host']).toBe('api.stripe.com')
    expect(payload['http_url']).toBe('/v1/charges/<n>')
  })

  it('detect off → breadcrumb only, no metric', async () => {
    stubFetch()
    const h = harness({ slowExternalThresholdMs: 100 }, steppingClock(1500))
    uninstall = installHttpInstrumentation(h.client)

    await window.fetch('https://api.ext/slow')

    expect(h.crumb()).not.toBeNull()
    expect(h.calls).toHaveLength(0)
  })

  it('same-origin is not external → no verdict', async () => {
    stubFetch()
    const h = harness(
      { detectPerformanceIssues: true, slowExternalThresholdMs: 100 },
      steppingClock(1500),
    )
    uninstall = installHttpInstrumentation(h.client)

    await window.fetch(`${location.origin}/interna`)

    expect(h.calls).toHaveLength(0)
  })
})

describe('http — repeated_http', () => {
  it('emits ONCE at the threshold for identical requests within the window', async () => {
    stubFetch()
    const h = harness({
      detectPerformanceIssues: true,
      slowExternalThresholdMs: 0, // isolates repeated from the slow verdict
      repeatedHttpThreshold: 3,
    })
    uninstall = installHttpInstrumentation(h.client)

    for (let i = 0; i < 5; i += 1) {
      await window.fetch('https://api.ext/v1/items/111')
    }

    const repeated = h.calls.filter(
      (c) => (c.payload as EventPayload)['subtype'] === 'repeated_http',
    )
    expect(repeated).toHaveLength(1)
    const payload = repeated[0]!.payload as EventPayload
    expect(payload['http_url']).toBe('/v1/items/<n>')
    expect(payload['query_count']).toBe(3)
    // The count is readable in the UI (Rails reader occurrence_query_count / dart): never count_in_request.
    expect(payload).not.toHaveProperty('count_in_request')
  })

  it('requests with different ids but the same template count together', async () => {
    stubFetch()
    const h = harness({
      detectPerformanceIssues: true,
      slowExternalThresholdMs: 0,
      repeatedHttpThreshold: 2,
    })
    uninstall = installHttpInstrumentation(h.client)

    await window.fetch('https://api.ext/v1/items/100')
    await window.fetch('https://api.ext/v1/items/200')

    const repeated = h.calls.filter(
      (c) => (c.payload as EventPayload)['subtype'] === 'repeated_http',
    )
    expect(repeated).toHaveLength(1)
  })
})

describe('http — repeated_http tracker lifetime', () => {
  it('drops keys with no hits in the window and keeps the recent ones', () => {
    const clock = manualClock()
    const tracker = new RepeatedHttpTracker(5000, clock.now)

    tracker.record('old')
    clock.set(3000)
    tracker.record('recent')
    expect(keyCount(tracker)).toBe(2)

    clock.set(6000)
    tracker.record('new')

    expect(keyCount(tracker)).toBe(2)
    // 'recent' kept its hit at 3000: the next one is its second in the window.
    expect(tracker.record('recent')).toBe(2)
    expect(keyCount(tracker)).toBe(2)
  })

  it('expires a hit exactly at the window boundary', () => {
    const clock = manualClock()
    const tracker = new RepeatedHttpTracker(5000, clock.now)

    tracker.record('a')
    clock.set(4999)
    tracker.record('b')
    expect(keyCount(tracker)).toBe(2)

    clock.set(5000)
    tracker.record('b')

    expect(keyCount(tracker)).toBe(1)
    expect(tracker.record('a')).toBe(1)
  })

  it('restarts the count after the hits expire', () => {
    const clock = manualClock()
    const tracker = new RepeatedHttpTracker(5000, clock.now)

    expect(tracker.record('a')).toBe(1)
    clock.set(1)
    expect(tracker.record('a')).toBe(2)
    clock.set(2)
    expect(tracker.record('a')).toBe(3)

    clock.set(5002)
    expect(tracker.record('a')).toBe(1)
    expect(keyCount(tracker)).toBe(1)
  })

  it('a new call after the window leaves only recent URLs in the tracker', async () => {
    stubFetch()
    const clock = manualClock()
    const h = harness(
      { detectPerformanceIssues: true, slowExternalThresholdMs: 0 },
      clock.now,
    )
    const record = spyOnRecord()
    uninstall = installHttpInstrumentation(h.client)

    for (let i = 0; i < 200; i += 1) {
      await window.fetch(`https://host-${i}.ext/v1/items`)
    }
    const tracker = trackerOf(record)
    expect(keyCount(tracker)).toBe(200)

    clock.set(5000)
    await window.fetch('https://fresh.ext/v1/items')

    expect(keyCount(tracker)).toBe(1)
  })

  it('a repeat counted again after expiry emits the verdict again', async () => {
    stubFetch()
    const clock = manualClock()
    const h = harness(
      {
        detectPerformanceIssues: true,
        slowExternalThresholdMs: 0,
        repeatedHttpThreshold: 2,
      },
      clock.now,
    )
    uninstall = installHttpInstrumentation(h.client)

    await window.fetch('https://api.ext/v1/items/111')
    await window.fetch('https://api.ext/v1/items/111')
    clock.set(5000)
    await window.fetch('https://api.ext/v1/items/111')
    await window.fetch('https://api.ext/v1/items/111')

    const repeated = h.calls.filter(
      (c) => (c.payload as EventPayload)['subtype'] === 'repeated_http',
    )
    expect(repeated).toHaveLength(2)
  })

  it('breadcrumbs only (detect off) → nothing recorded, breadcrumb still marked slow', async () => {
    stubFetch()
    const h = harness({ slowExternalThresholdMs: 100 }, steppingClock(1500))
    const record = spyOnRecord()
    uninstall = installHttpInstrumentation(h.client)

    await window.fetch('https://api.ext/v1/items/1')
    await window.fetch('https://other.ext/v1/users/2')

    expect(record).not.toHaveBeenCalled()
    const data = h.crumb()!['data'] as Record<string, unknown>
    expect(data['slow_external_http']).toBe(true)
  })

  it('captureExternalHttp off → nothing recorded, breadcrumb still recorded', async () => {
    stubFetch()
    const h = harness({ detectPerformanceIssues: true, captureExternalHttp: false })
    const record = spyOnRecord()
    uninstall = installHttpInstrumentation(h.client)

    await window.fetch('https://api.ext/v1/items/1')
    await window.fetch('https://other.ext/v1/users/2')

    expect(record).not.toHaveBeenCalled()
    expect(h.crumb()).not.toBeNull()
  })

  it('detect and captureExternalHttp on → external calls are recorded', async () => {
    stubFetch()
    const h = harness({ detectPerformanceIssues: true, slowExternalThresholdMs: 0 })
    const record = spyOnRecord()
    uninstall = installHttpInstrumentation(h.client)

    await window.fetch('https://api.ext/v1/items/1')

    expect(record).toHaveBeenCalledTimes(1)
    expect(keyCount(trackerOf(record))).toBe(1)
  })
})

describe('http — XHR', () => {
  it('also tracks XMLHttpRequest', () => {
    const proto = XMLHttpRequest.prototype
    const realOpen = proto.open
    const realSend = proto.send
    proto.send = vi.fn()

    const h = harness()
    uninstall = installHttpInstrumentation(h.client)

    try {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', 'https://api.ext/data?token=x')
      xhr.send()
      xhr.dispatchEvent(new Event('loadend'))

      const crumb = h.crumb()
      expect((crumb!['data'] as Record<string, unknown>)['url']).toBe(
        'https://api.ext/data',
      )
    } finally {
      uninstall()
      uninstall = () => {}
      proto.open = realOpen
      proto.send = realSend
    }
  })

  it('a failing count reaches neither the request nor the page (CYJS-83)', () => {
    const proto = XMLHttpRequest.prototype
    const realOpen = proto.open
    const realSend = proto.send
    const sent = vi.fn()
    proto.send = sent
    const pageErrors = vi.fn()
    window.addEventListener('error', pageErrors)

    const h = harness()
    vi.spyOn(h.client, 'addBreadcrumb').mockImplementation(() => {
      throw new Error('count failed')
    })
    uninstall = installHttpInstrumentation(h.client)

    try {
      const xhr = new XMLHttpRequest()
      // A method the browser accepts but our bookkeeping cannot upper-case.
      const method = 42 as unknown as string
      expect(() => xhr.open(method, 'https://api.ext/data')).not.toThrow()
      expect(() => xhr.send('payload')).not.toThrow()
      xhr.dispatchEvent(new Event('loadend'))

      expect(sent).toHaveBeenCalledWith('payload')
      expect(pageErrors).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('error', pageErrors)
      uninstall()
      uninstall = () => {}
      proto.open = realOpen
      proto.send = realSend
    }
  })
})

describe('http — the application request is never touched by our count (CYJS-83)', () => {
  it('tracker failures preserve response and rejection identity without repeating fetch', async () => {
    const response = { status: 200 } as Response
    const error = new Error('application network failure')
    const original = vi
      .fn()
      .mockResolvedValueOnce(response)
      .mockRejectedValueOnce(error)
    window.fetch = original
    const h = harness({ detectPerformanceIssues: true })
    vi.spyOn(RepeatedHttpTracker.prototype, 'record').mockImplementation(() => {
      throw new Error('tracker failed')
    })
    uninstall = installHttpInstrumentation(h.client)
    await expect(window.fetch('https://api.ext/users')).resolves.toBe(response)
    await expect(window.fetch('https://api.ext/users')).rejects.toBe(error)
    expect(original).toHaveBeenCalledTimes(2)
  })

  it('the application gets its response even when the internal count fails', async () => {
    const response = { status: 200 } as Response
    window.fetch = vi.fn(() => Promise.resolve(response))
    const h = harness()
    vi.spyOn(h.client, 'addBreadcrumb').mockImplementation(() => {
      throw new Error('count failed')
    })
    uninstall = installHttpInstrumentation(h.client)

    await expect(window.fetch('https://api.ext/users')).resolves.toBe(response)
  })

  it('a network error reaches the application as the browser raised it', async () => {
    const failure = new TypeError('Failed to fetch')
    window.fetch = vi.fn(() => Promise.reject(failure))
    const h = harness({ detectPerformanceIssues: true })
    vi.spyOn(h.client, 'recordExternalHttp').mockImplementation(() => {
      throw new Error('count failed')
    })
    uninstall = installHttpInstrumentation(h.client)

    await expect(window.fetch('https://api.ext/users')).rejects.toBe(failure)
  })

  it('a request our count cannot read goes out unchanged', async () => {
    const response = { status: 204 } as Response
    const original = vi.fn(() => Promise.resolve(response))
    window.fetch = original
    const h = harness({}, () => {
      throw new Error('clock failed')
    })
    uninstall = installHttpInstrumentation(h.client)
    const init = {
      get method(): string {
        throw new Error('unreadable init')
      },
    } as RequestInit

    await expect(window.fetch('https://api.ext/x', init)).resolves.toBe(response)
    expect(original).toHaveBeenCalledTimes(1)
    expect(original.mock.calls[0]![0]).toBe('https://api.ext/x')
    expect(original.mock.calls[0]![1] === init).toBe(true)
  })

  it('a fetch replacement that returns no promise is handed back as is', () => {
    window.fetch = vi.fn(() => undefined as unknown as Promise<Response>)
    const h = harness()
    uninstall = installHttpInstrumentation(h.client)

    expect(window.fetch('https://api.ext/x')).toBeUndefined()
  })
})

// Spy on the real tracker method: the instrumentation creates its own tracker,
// observed through the calls instead of being injected.
function spyOnRecord(): MockInstance<RepeatedHttpTracker['record']> {
  return vi.spyOn(RepeatedHttpTracker.prototype, 'record')
}

// The tracker instance the instrumentation recorded on.
function trackerOf(
  record: MockInstance<RepeatedHttpTracker['record']>,
): RepeatedHttpTracker {
  const tracker = record.mock.contexts.at(-1) as RepeatedHttpTracker | undefined
  if (!tracker) throw new Error('the tracker never recorded a hit')
  return tracker
}

// Number of URL keys the tracker still holds (private map read by the test).
function keyCount(tracker: RepeatedHttpTracker): number {
  return (tracker as unknown as { hits: Map<string, number[]> }).hits.size
}

// Fake clock that only moves when the test sets it.
function manualClock(): { now: () => number; set: (ms: number) => void } {
  let t = 0
  return {
    now: () => t,
    set: (ms: number) => {
      t = ms
    },
  }
}

// Injectable clock that advances by [stepMs] on every read.
function steppingClock(stepMs: number): () => number {
  let t = 0
  return () => {
    const current = t
    t += stepMs
    return current
  }
}
