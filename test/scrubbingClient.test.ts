// CYJS-78 — personal data and passwords never leave the browser: a report with a
// phone number, and a password written to the console just before an error, as
// the trail of that error carries it.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '../src/client'
import { installBreadcrumbs } from '../src/integrations/browser/breadcrumbs'
import { FILTERED } from '../src/scrubber'
import { Transport } from '../src/transport'
import type { CloseYourItOptions, EventPayload } from '../src/types'

const base: CloseYourItOptions = {
  endpointUrl: 'https://www.closeyour.it',
  publicKey: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
  projectId: 'p',
  environment: 'production',
}

interface Crumb {
  category?: string
  message?: string
}

function makeClient(): { client: Client; sent: EventPayload[] } {
  const sent: EventPayload[] = []
  const transport = {
    send: vi.fn((payload: unknown) => {
      sent.push(payload as EventPayload)
      return true
    }),
    flush: vi.fn(async () => {}),
  }
  const client = new Client(base, {
    transport: transport as unknown as Transport,
    random: () => 0,
  })
  return { client, sent }
}

const originalWarn = console.warn
afterEach(() => {
  console.warn = originalWarn
})

describe('Client — personal data in a report (CYJS-78)', () => {
  it('removes recognizable credentials and local home folders before transport', () => {
    const { client, sent } = makeClient()
    const token = 'ghp' + '_' + '0'.repeat(36)
    const input = 'request from /home/guest/app failed: ' + token
    const expected = 'request from ~/app failed: [FILTERED:github_token]'
    client.addBreadcrumb({ category: 'request', message: input })
    client.captureException(new Error(input))

    const payload = JSON.stringify(sent[0])
    expect(payload).not.toContain(token)
    expect(payload).not.toContain('/home/guest/')
    expect(payload.split(expected)).toHaveLength(3)
  })

  it('hides a phone number attached to an error', () => {
    const { client, sent } = makeClient()
    client.setExtra('phone', '+39 333 123 4567')
    client.setContext('customer', { id: 'c-1', mobile_number: '+39 333 123 4567' })
    client.captureException(new Error('checkout failed'))

    const payload = sent[0]!
    expect(payload['extra']).toEqual({ phone: FILTERED })
    const contexts = payload['contexts'] as Record<string, unknown>
    expect(contexts['customer']).toEqual({ id: 'c-1', mobile_number: FILTERED })
    expect(JSON.stringify(payload)).not.toContain('123 4567')
  })

  it('hides a password written to the console in the trail of the next error', () => {
    console.warn = vi.fn()
    const { client, sent } = makeClient()
    const uninstall = installBreadcrumbs(client)
    try {
      console.warn('login failed', { user: 'mario', password: 'hunter2' })
    } finally {
      uninstall()
    }
    client.captureException(new Error('checkout failed'))

    const payload = sent[0]!
    const trail = payload['breadcrumbs'] as { values: Crumb[] }
    const crumb = trail.values.find((item) => item.category === 'console')
    expect(crumb?.message).toBe(
      `login failed {"user":"mario","password":"${FILTERED}"}`,
    )
    expect(JSON.stringify(payload)).not.toContain('hunter2')
  })
})
