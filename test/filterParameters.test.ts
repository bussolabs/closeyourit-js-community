// CYJS-85 — `filterParameters`: extra keys redacted on every channel that
// already redacts the built-in denylist (errors, logs, breadcrumbs, scope data,
// `measure` arguments), with the Ruby/Python matching rule.

import { describe, expect, it, vi } from 'vitest'
import { Client } from '../src/client'
import { installBreadcrumbs } from '../src/integrations/browser/breadcrumbs'
import { resolveOptions } from '../src/options'
import { FILTERED } from '../src/scrubber'
import { Transport } from '../src/transport'
import type { CloseYourItOptions, EventPayload } from '../src/types'

const base: CloseYourItOptions = {
  endpointUrl: 'https://www.closeyour.it',
  publicKey: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
  projectId: 'p',
  environment: 'production',
}

// What an untyped (plain JavaScript) configuration may pass in.
type Filters = CloseYourItOptions['filterParameters']

interface Sent {
  payload: unknown
  url: string
}

interface Harness {
  client: Client
  calls: Sent[]
}

function makeClient(options: Partial<CloseYourItOptions> = {}): Harness {
  const calls: Sent[] = []
  const transport = {
    send: vi.fn((payload: unknown, url: string) => {
      calls.push({ payload, url })
      return true
    }),
    flush: vi.fn(async () => {}),
  }
  // Every `measure` reads the clock twice: 300 ms apart, above the default threshold.
  let t = 0
  const nowMs = (): number => (t += 300)
  const client = new Client(
    { ...base, ...options },
    { transport: transport as unknown as Transport, random: () => 0, nowMs },
  )
  return { client, calls }
}

// Picks a payload by its content, not by its URL: the error endpoint depends on
// the authentication (`…/store` with the public key, `…/events` with the token).
function sentWhere<T>(calls: Sent[], match: (payload: unknown) => boolean): T {
  const call = calls.find((candidate) => match(candidate.payload))
  expect(call).toBeDefined()
  return call!.payload as T
}

const isError = (payload: unknown): boolean =>
  !Array.isArray(payload) && 'exception' in (payload as EventPayload)
const isLogBatch = (payload: unknown): boolean =>
  Array.isArray(payload) &&
  (payload as EventPayload[]).some((entry) => 'attributes' in entry)
const isMetric = (payload: unknown): boolean =>
  !Array.isArray(payload) && 'arguments' in (payload as EventPayload)

function breadcrumbData(payload: EventPayload): Array<Record<string, unknown>> {
  const crumbs = payload['breadcrumbs'] as { values: Array<{ data?: unknown }> }
  return crumbs.values.map((crumb) => crumb.data as Record<string, unknown>)
}

describe('resolveOptions — filterParameters', () => {
  it('is an empty list when the option is missing', () => {
    expect(resolveOptions(base).filterParameters).toEqual([])
  })

  it('keeps the strings and the RegExps it receives', () => {
    const pattern = /^internal/
    const opts = resolveOptions({
      ...base,
      filterParameters: ['customer_code', pattern],
    })
    expect(opts.filterParameters).toEqual(['customer_code', pattern])
  })

  it('drops entries that are neither a string nor a RegExp, without throwing', () => {
    const raw = ['customer_code', 42, null, undefined, { a: 1 }, /^internal/]
    const opts = resolveOptions({
      ...base,
      filterParameters: raw as unknown as Filters,
    })
    expect(opts.filterParameters).toEqual(['customer_code', /^internal/])
  })

  it('treats a value that is not a list as no list', () => {
    const opts = resolveOptions({
      ...base,
      filterParameters: 'customer_code' as unknown as Filters,
    })
    expect(opts.filterParameters).toEqual([])
  })
})

describe('Client — filterParameters', () => {
  it('redacts the key in an error, its scope data and its breadcrumbs', () => {
    const { client, calls } = makeClient({
      filterParameters: ['customer_code', /^internal/],
    })
    client.setExtra('customer_code', 'C-42')
    client.setTags({ customer_code: 'C-42', plan: 'pro' })
    client.setContext('order', { CustomerCode: 'C-42', total: 10 })
    client.addBreadcrumb({
      category: 'checkout',
      data: { internal_note: 'vip', step: 'payment' },
    })
    client.captureException(new Error('boom'), {
      contexts: { billing: { customer_code: 'C-42', country: 'IT' } },
    })

    const payload = calls[0]!.payload as EventPayload
    expect(payload['extra']).toEqual({ customer_code: FILTERED })
    expect(payload['tags']).toEqual({ customer_code: FILTERED, plan: 'pro' })
    const contexts = payload['contexts'] as Record<string, unknown>
    expect(contexts['order']).toEqual({ CustomerCode: FILTERED, total: 10 })
    expect(contexts['billing']).toEqual({ customer_code: FILTERED, country: 'IT' })
    expect(breadcrumbData(payload)).toEqual([
      { internal_note: FILTERED, step: 'payment' },
    ])
    // Technical fields of the SDK are never touched by the list.
    const exception = payload['exception'] as { values: Array<{ type: string }> }
    expect(exception.values[0]!.type).toBe('Error')
  })

  it('redacts the same name written differently in log attributes', async () => {
    const { client, calls } = makeClient({ filterParameters: ['customer_code'] })
    client.log('info', 'order created', { CustomerCode: 'C-42', order_id: 1 })
    await client.flush()

    const batch = calls[0]!.payload as EventPayload[]
    expect(batch[0]!['attributes']).toEqual({ CustomerCode: FILTERED, order_id: 1 })
    await client.close()
  })

  it('redacts the key in a message scope and in measure arguments', () => {
    const { client, calls } = makeClient({
      filterParameters: ['customer_code'],
      captureMethodArguments: true,
    })
    client.setExtra('customer_code', 'C-42')
    client.captureMessage('checkout done')
    client.measure('checkout', () => 1, { args: { customer_code: 'C-42', qty: 2 } })

    const message = calls[0]!.payload as EventPayload
    expect(message['extra']).toEqual({ customer_code: FILTERED })
    const metric = calls[1]!.payload as EventPayload
    expect(metric['arguments']).toEqual([
      { name: 'customer_code', value: FILTERED },
      { name: 'qty', value: '2' },
    ])
  })

  it('without the option nothing more is redacted than before', async () => {
    const { client, calls } = makeClient({ captureMethodArguments: true })
    client.setExtra('customer_code', 'C-42')
    client.addBreadcrumb({ data: { internal_note: 'vip' } })
    client.captureException(new Error('boom'))
    client.log('info', 'order created', { customer_code: 'C-42', password: 'x' })
    client.measure('checkout', () => 1, { args: { customer_code: 'C-42' } })
    await client.flush()

    const error = sentWhere<EventPayload>(calls, isError)
    expect(error['extra']).toEqual({ customer_code: 'C-42' })
    expect(breadcrumbData(error)).toEqual([{ internal_note: 'vip' }])
    const logs = sentWhere<EventPayload[]>(calls, isLogBatch)
    expect(logs[0]!['attributes']).toEqual({
      customer_code: 'C-42',
      password: FILTERED,
    })
    const metric = sentWhere<EventPayload>(calls, isMetric)
    expect(metric['arguments']).toEqual([{ name: 'customer_code', value: 'C-42' }])
    await client.close()
  })

  it('redacts the key in an automatic breadcrumb (navigation)', () => {
    const { client, calls } = makeClient({ filterParameters: [/^to$/] })
    const uninstall = installBreadcrumbs(client)
    try {
      history.pushState({}, '', '/checkout')
    } finally {
      uninstall()
    }
    client.captureException(new Error('boom'))

    const crumbs = breadcrumbData(sentWhere<EventPayload>(calls, isError))
    const navigation = crumbs.find((data) => data !== undefined && 'from' in data)!
    expect(navigation['to']).toBe(FILTERED)
    expect(navigation['from']).not.toBe(FILTERED)
  })

  it('redacts the key in a breadcrumb added straight on a withScope scope', () => {
    const { client, calls } = makeClient({ filterParameters: ['customer_code'] })
    client.withScope((scope) => {
      scope.addBreadcrumb({
        category: 'checkout',
        data: { customer_code: 'C-42', step: 1 },
      })
      client.captureException(new Error('boom'))
    })

    const payload = sentWhere<EventPayload>(calls, isError)
    expect(breadcrumbData(payload)).toEqual([{ customer_code: FILTERED, step: 1 }])
    const crumbs = payload['breadcrumbs'] as { values: Array<Record<string, unknown>> }
    expect(crumbs.values[0]!['category']).toBe('checkout')
  })
})
