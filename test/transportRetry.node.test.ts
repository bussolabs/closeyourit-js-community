// @vitest-environment node
// Retry of transient failures (CYJS-88): 408/425/429/5xx, network errors and
// timeouts are retried at most twice, honoring `Retry-After` up to a 10s cap,
// with a fresh timeout per attempt. Parity with the python Transport.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Stats } from '../src/stats'
import { Transport, type TransportOptions } from '../src/transport'

const URL = 'https://closeyour.it/api/v1/projects/p/events'

function res(status: number, headers: Record<string, string> = {}): Response {
  return {
    status,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  } as unknown as Response
}

function transportWith(
  fetchImpl: TransportOptions['fetchImpl'],
  extra: Partial<TransportOptions> = {},
): { transport: Transport; stats: Stats; diagnostic: ReturnType<typeof vi.fn> } {
  const stats = new Stats()
  const diagnostic = vi.fn()
  const transport = new Transport({
    auth: { kind: 'bearer', secret: 't' },
    stats,
    fetchImpl,
    timeoutMs: 0,
    diagnostic,
    ...extra,
  })
  return { transport, stats, diagnostic }
}

beforeEach(() => {
  vi.useFakeTimers()
  // No jitter: the backoff is exactly base·2^attempt.
  vi.spyOn(Math, 'random').mockReturnValue(0)
})

afterEach(() => {
  // Spies first: restoring a `setTimeout` spy after the real timers would put
  // the fake one back on the global.
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('Transport retry', () => {
  it('retries a busy server and counts one send, no failure', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(503))
      .mockResolvedValueOnce(res(202))
    const { transport, stats, diagnostic } = transportWith(fetchImpl)

    transport.send({ a: 1 }, URL)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(99)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await transport.flush()

    expect(stats.get('sent')).toBe(1)
    expect(stats.get('failed')).toBe(0)
    expect(diagnostic).toHaveBeenCalledTimes(1)
    expect(diagnostic).toHaveBeenCalledWith('send', { status: 202 })
  })

  it('makes 3 attempts in all for every transient failure, then fails once', async () => {
    const failures: Array<[string, () => Promise<Response>]> = [
      ['network', () => Promise.reject(new TypeError('failed to fetch'))],
    ]
    for (const status of [408, 425, 429, 500, 502, 503, 504]) {
      failures.push([String(status), () => Promise.resolve(res(status))])
    }
    for (const [label, failure] of failures) {
      const fetchImpl = vi.fn(failure)
      const { transport, stats, diagnostic } = transportWith(fetchImpl)

      transport.send({}, URL)
      const flushed = transport.flush()
      await vi.runAllTimersAsync()
      await flushed

      expect(fetchImpl, label).toHaveBeenCalledTimes(3)
      expect(stats.get('failed'), label).toBe(1)
      expect(stats.get('sent'), label).toBe(0)
      expect(diagnostic, label).toHaveBeenCalledTimes(1)
    }
  })

  it('never retries a final rejection', async () => {
    for (const status of [400, 401, 403, 404, 413, 422]) {
      const fetchImpl = vi.fn(() => Promise.resolve(res(status)))
      const { transport, stats } = transportWith(fetchImpl)

      transport.send({}, URL)
      await transport.flush()

      expect(fetchImpl, String(status)).toHaveBeenCalledTimes(1)
      expect(stats.get('failed'), String(status)).toBe(1)
    }
  })

  it('treats a timeout as transient and records it once after the last attempt', async () => {
    const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' })
    const fetchImpl = vi.fn(() => Promise.reject(abortError))
    const { transport, stats, diagnostic } = transportWith(fetchImpl)

    transport.send({}, URL)
    const flushed = transport.flush()
    await vi.runAllTimersAsync()
    await flushed

    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(stats.get('timeout')).toBe(1)
    expect(stats.get('failed')).toBe(1)
    expect(diagnostic).toHaveBeenCalledTimes(1)
    expect(diagnostic).toHaveBeenCalledWith('timeout', { error: 'AbortError' })
  })

  it('grows the wait exponentially between attempts', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(res(500)))
    const { transport } = transportWith(fetchImpl)

    transport.send({}, URL)
    await vi.advanceTimersByTimeAsync(100)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(199)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    await transport.flush()
  })

  it('adds up to 100% jitter to the wait', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(500))
      .mockResolvedValueOnce(res(202))
    const { transport } = transportWith(fetchImpl)

    transport.send({}, URL)
    await vi.advanceTimersByTimeAsync(149)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await transport.flush()
  })

  it('waits the seconds asked by Retry-After before retrying', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(429, { 'retry-after': '2' }))
      .mockResolvedValueOnce(res(202))
    const { transport, stats } = transportWith(fetchImpl)

    transport.send({}, URL)
    await vi.advanceTimersByTimeAsync(1999)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await transport.flush()
    expect(stats.get('sent')).toBe(1)
  })

  it('clamps a longer Retry-After to the 10s cap', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(503, { 'retry-after': '120' }))
      .mockResolvedValueOnce(res(202))
    const { transport } = transportWith(fetchImpl)

    transport.send({}, URL)
    await vi.advanceTimersByTimeAsync(9999)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await transport.flush()
  })

  it('reads Retry-After as an HTTP date', async () => {
    vi.setSystemTime(new Date('2026-11-20T10:00:00Z'))
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        res(503, { 'retry-after': 'Fri, 20 Nov 2026 10:00:03 GMT' }),
      )
      .mockResolvedValueOnce(res(202))
    const { transport } = transportWith(fetchImpl)

    transport.send({}, URL)
    await vi.advanceTimersByTimeAsync(2999)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await transport.flush()
  })

  it('falls back to the backoff when Retry-After is unreadable, retries at once when past', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(503, { 'retry-after': 'soon' }))
      .mockResolvedValueOnce(
        res(503, { 'retry-after': 'Thu, 01 Jan 1970 00:00:00 GMT' }),
      )
      .mockResolvedValueOnce(res(202))
    const { transport, stats } = transportWith(fetchImpl)

    transport.send({}, URL)
    await vi.advanceTimersByTimeAsync(99)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    // The past date asks for no wait: the third attempt leaves at 100ms too,
    // instead of after the 200ms backoff.
    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    await transport.flush()
    expect(stats.get('sent')).toBe(1)
  })

  it('gives every attempt its own full timeout', async () => {
    const signals: AbortSignal[] = []
    const fetchImpl = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const signal = init!.signal!
      signals.push(signal)
      if (signals.length === 1) {
        // First attempt: the network hangs until our timeout aborts it.
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          )
        })
      }
      // Second attempt: answers after 900ms, inside a fresh 1s timeout but past
      // what would be left of a single timeout shared by the whole send.
      return new Promise<Response>((resolve) =>
        setTimeout(() => resolve(res(202)), 900),
      )
    })
    const { transport, stats } = transportWith(fetchImpl, { timeoutMs: 1000 })

    transport.send({}, URL)
    await vi.advanceTimersByTimeAsync(1000)
    expect(signals[0]!.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(100)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(signals[1]).not.toBe(signals[0])
    expect(signals[1]!.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(900)
    await transport.flush()

    expect(signals[1]!.aborted).toBe(false)
    expect(stats.get('sent')).toBe(1)
    expect(stats.get('timeout')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('resends the identical body, so the event id never changes', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(503))
      .mockRejectedValueOnce(new TypeError('failed to fetch'))
      .mockResolvedValueOnce(res(202))
    const { transport } = transportWith(fetchImpl)

    transport.send({ event_id: 'abc123', message: 'boom' }, URL)
    const flushed = transport.flush()
    await vi.runAllTimersAsync()
    await flushed

    const bodies = fetchImpl.mock.calls.map(([, init]) => (init as RequestInit).body)
    expect(bodies).toEqual([
      '{"event_id":"abc123","message":"boom"}',
      '{"event_id":"abc123","message":"boom"}',
      '{"event_id":"abc123","message":"boom"}',
    ])
  })

  it('keeps the queue slot taken while waiting to retry', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(503))
      .mockResolvedValue(res(202))
    const { transport, stats } = transportWith(fetchImpl, { maxQueue: 1 })

    expect(transport.send({}, URL)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(transport.send({}, URL)).toBe(false)
    expect(stats.toObject().reasons.queue_full).toBe(1)

    await vi.advanceTimersByTimeAsync(100)
    await transport.flush()
    expect(transport.send({}, URL)).toBe(true)
    await transport.flush()
    expect(stats.get('sent')).toBe(2)
  })

  it('re-checks redirects on every attempt', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(301, { location: 'https://evil.example/collect' }))
      .mockResolvedValueOnce(res(503))
      .mockResolvedValueOnce(
        res(301, { location: 'https://www.closeyour.it/api/v1/projects/p/events' }),
      )
      .mockResolvedValueOnce(res(202))
    const { transport, stats } = transportWith(fetchImpl)

    transport.send({}, URL)
    await transport.flush()
    // An unfollowed 3xx is a final rejection: no retry.
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(stats.get('failed')).toBe(1)

    transport.send({}, URL)
    const flushed = transport.flush()
    await vi.runAllTimersAsync()
    await flushed
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      URL,
      URL,
      URL,
      'https://www.closeyour.it/api/v1/projects/p/events',
    ])
    expect(stats.get('sent')).toBe(1)
  })

  it('does not keep the process alive while waiting, unless a flush awaits it', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(503))
      .mockResolvedValueOnce(res(202))
    const { transport, stats } = transportWith(fetchImpl)

    transport.send({}, URL)
    await vi.advanceTimersByTimeAsync(0)
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    const wait = setTimeoutSpy.mock.results[0]!.value as { hasRef: () => boolean }
    expect(wait.hasRef()).toBe(false)

    const flushed = transport.flush()
    expect(wait.hasRef()).toBe(true)
    await vi.advanceTimersByTimeAsync(100)
    await flushed
    expect(stats.get('sent')).toBe(1)
  })

  it('a wait started during a flush keeps the process alive only until it ends', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    let answerFirst!: (response: Response) => void
    const fetchImpl = vi
      .fn()
      .mockReturnValueOnce(new Promise<Response>((resolve) => (answerFirst = resolve)))
      .mockResolvedValueOnce(res(503))
      .mockResolvedValue(res(202))
    const { transport, stats } = transportWith(fetchImpl)

    transport.send({}, URL)
    const flushed = transport.flush()
    // A second send fails while the flush is awaiting the first one.
    transport.send({}, URL)
    await vi.advanceTimersByTimeAsync(0)
    const wait = setTimeoutSpy.mock.results[0]!.value as { hasRef: () => boolean }
    expect(wait.hasRef()).toBe(true)

    answerFirst(res(202))
    await flushed
    expect(wait.hasRef()).toBe(false)

    await vi.advanceTimersByTimeAsync(100)
    await transport.flush()
    expect(stats.get('sent')).toBe(2)
  })
})
