// @vitest-environment node
// Response body draining on Node (CYJS-82): every response — final or redirect
// hop — is read and discarded after the outcome is counted, so the keep-alive
// connection is reused instead of opening a new socket per send. Proven against
// a real local HTTP server through the global `fetch`. Cancelling an unread
// body would not do: undici closes the socket of an incomplete response, so
// every send would open a new one. A dedicated test below proves it; the
// over-the-cap test relies on it to leave no connection open.
//
// Every branch that ends with a response is covered with 70000-byte bodies:
// success, final rejection, each retried attempt, each followed redirect hop,
// the 3xx of an exhausted chain and of a redirect that is not followed.
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Stats } from '../src/stats'
import { Transport } from '../src/transport'

type Handler = (request: IncomingMessage, response: ServerResponse) => void

interface TestServer {
  url: string
  connections: () => number
  // Connections the server still holds open (opened minus closed).
  open: () => number
  // Resolves on the socket `close` event that leaves no connection open: no polling.
  allClosed: () => Promise<void>
}

const servers: Server[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

async function startServer(handler: Handler): Promise<TestServer> {
  let connections = 0
  let closed = 0
  const waiters: Array<() => void> = []
  const settle = () => {
    if (connections === closed) for (const resolve of waiters.splice(0)) resolve()
  }
  const server = createServer((request, response) => {
    // The request body must be consumed too, or the server keeps the socket busy.
    request.resume()
    request.on('end', () => handler(request, response))
  })
  server.on('connection', (socket) => {
    connections += 1
    socket.on('close', () => {
      closed += 1
      settle()
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/ingest`,
    connections: () => connections,
    open: () => connections - closed,
    allClosed: () =>
      new Promise<void>((resolve) => {
        waiters.push(resolve)
        settle()
      }),
  }
}

function payload(bytes: number): Buffer {
  return Buffer.alloc(bytes, 'x')
}

async function sendSequentially(transport: Transport, url: string, count: number) {
  for (let i = 0; i < count; i += 1) {
    expect(transport.send({ i }, url)).toBe(true)
    await transport.flush()
  }
}

function transportFor(stats: Stats, timeoutMs = 5000): Transport {
  return new Transport({
    auth: { kind: 'bearer', secret: 't' },
    stats,
    timeoutMs,
    // Keep retries active without spending the test timeout on their backoff.
    retryBaseDelayMs: 0,
  })
}

describe('Transport response draining on Node', () => {
  it('reuses one connection for 40 sends answered with 70000 bytes each', async () => {
    const big = payload(70_000)
    const { url, connections, open } = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Length': big.length })
      response.end(big)
    })
    const stats = new Stats()

    await sendSequentially(transportFor(stats), url, 40)

    expect(stats.get('sent')).toBe(40)
    expect(stats.get('failed')).toBe(0)
    expect(connections()).toBe(1)
    expect(open()).toBe(1)
  })

  it('keeps small responses on one connection, all counted as sent', async () => {
    const { url, connections } = await startServer((_request, response) => {
      response.writeHead(202, { 'Content-Type': 'application/json' })
      response.end('{"id":"x"}')
    })
    const stats = new Stats()

    await sendSequentially(transportFor(stats), url, 40)

    expect(stats.get('sent')).toBe(40)
    expect(stats.get('failed')).toBe(0)
    expect(connections()).toBe(1)
  })

  it('reads and discards a large redirect hop body before following it', async () => {
    const page = payload(200 * 1024)
    const { url, connections } = await startServer((request, response) => {
      if (request.url === '/ingest') {
        response.writeHead(307, { Location: '/next', 'Content-Length': page.length })
        response.end(page)
        return
      }
      response.writeHead(202)
      response.end()
    })
    const stats = new Stats()

    await sendSequentially(transportFor(stats), url, 10)

    expect(stats.get('sent')).toBe(10)
    expect(connections()).toBe(1)
  })

  it('drains the final response of an exhausted redirect chain', async () => {
    const page = payload(200 * 1024)
    const { url, connections } = await startServer((_request, response) => {
      response.writeHead(302, { Location: '/ingest', 'Content-Length': page.length })
      response.end(page)
    })
    const stats = new Stats()

    await sendSequentially(transportFor(stats), url, 5)

    expect(stats.toObject().reasons.response).toBe(5)
    expect(connections()).toBe(1)
  })

  it('reuses one connection for 40 sends redirected once, every body 70000 bytes', async () => {
    const big = payload(70_000)
    let requests = 0
    const { url, connections } = await startServer((request, response) => {
      requests += 1
      if (request.url === '/ingest') {
        response.writeHead(307, { Location: '/next', 'Content-Length': big.length })
      } else {
        response.writeHead(200, { 'Content-Length': big.length })
      }
      response.end(big)
    })
    const stats = new Stats()

    await sendSequentially(transportFor(stats), url, 40)

    expect(requests).toBe(80)
    expect(stats.get('sent')).toBe(40)
    expect(stats.get('failed')).toBe(0)
    expect(connections()).toBe(1)
  })

  it('drains the 3xx of a redirect that is not followed', async () => {
    const big = payload(70_000)
    const { url, connections } = await startServer((_request, response) => {
      // Another host: the guard refuses it, the 3xx becomes the final response.
      response.writeHead(307, {
        Location: 'http://elsewhere.example/ingest',
        'Content-Length': big.length,
      })
      response.end(big)
    })
    const stats = new Stats()

    await sendSequentially(transportFor(stats), url, 10)

    expect(stats.toObject().reasons.response).toBe(10)
    expect(connections()).toBe(1)
  })

  it('reuses one connection for 40 sends that succeed on the retry, every body 70000 bytes', async () => {
    const big = payload(70_000)
    let requests = 0
    const { url, connections } = await startServer((_request, response) => {
      requests += 1
      // Odd requests are the first attempt of a send, even ones its retry.
      response.writeHead(requests % 2 === 1 ? 503 : 200, {
        'Content-Length': big.length,
      })
      response.end(big)
    })
    const stats = new Stats()

    await sendSequentially(transportFor(stats), url, 40)

    expect(requests).toBe(80)
    expect(stats.get('sent')).toBe(40)
    expect(stats.get('failed')).toBe(0)
    expect(connections()).toBe(1)
  })

  it('drains every attempt of a send that exhausts its retries', async () => {
    const big = payload(70_000)
    let requests = 0
    const { url, connections } = await startServer((_request, response) => {
      requests += 1
      response.writeHead(503, { 'Content-Length': big.length })
      response.end(big)
    })
    const stats = new Stats()

    await sendSequentially(transportFor(stats), url, 10)

    expect(requests).toBe(30)
    expect(stats.get('sent')).toBe(0)
    expect(stats.get('failed')).toBe(10)
    expect(stats.toObject().reasons.response).toBe(10)
    expect(connections()).toBe(1)
  })

  it('counts a 502 with a 200 KB page as rejected without growing connections', async () => {
    const page = payload(200 * 1024)
    const { url, connections } = await startServer((_request, response) => {
      response.writeHead(502, {
        'Content-Type': 'text/html',
        'Content-Length': page.length,
      })
      response.end(page)
    })
    const stats = new Stats()

    await sendSequentially(transportFor(stats), url, 10)

    expect(stats.get('sent')).toBe(0)
    expect(stats.get('failed')).toBe(10)
    expect(stats.toObject().reasons.response).toBe(10)
    expect(connections()).toBe(1)
  })

  it('leaves the error body to the debug detail when debug is on', async () => {
    const envelope = JSON.stringify({ error: { code: 'R-1', message: 'invalid' } })
    const { url, connections } = await startServer((_request, response) => {
      response.writeHead(400, { 'Content-Type': 'application/json' })
      response.end(envelope)
    })
    const stats = new Stats()
    const messages: string[] = []
    const transport = new Transport({
      auth: { kind: 'bearer', secret: 't' },
      stats,
      timeoutMs: 5000,
      debug: (message) => messages.push(message),
    })

    await sendSequentially(transport, url, 3)

    expect(stats.toObject().reasons.response).toBe(3)
    expect(messages).toContain('send failed with status 400 (R-1: invalid)')
    expect(connections()).toBe(1)
  })

  it('does not reuse the connection when an unread body is only cancelled', async () => {
    // Why the transport reads the body instead of discarding it unread: with
    // plain `fetch`, cancelling a large body closes its socket, so every send
    // would pay a new connection. Reading it is what lets the next send reuse it.
    const big = payload(200 * 1024)
    const { url, connections } = await startServer((_request, response) => {
      response.writeHead(200, { 'Content-Length': big.length })
      response.end(big)
    })

    for (let i = 0; i < 5; i += 1) {
      const response = await fetch(url, { method: 'POST', body: '{}' })
      await response.body?.cancel()
    }

    expect(connections()).toBeGreaterThan(1)
  })

  it('stops reading past the cap and leaves no connection open behind it', async () => {
    const chunk = payload(64 * 1024)
    let written = 0
    const { url, open, allClosed } = await startServer((_request, response) => {
      response.writeHead(200)
      // An endless body: only the cap can end the read.
      const pump = () => {
        while (response.write(chunk)) written += chunk.length
        written += chunk.length
      }
      response.on('drain', pump)
      response.on('close', () => response.off('drain', pump))
      pump()
    })
    const stats = new Stats()

    await sendSequentially(transportFor(stats), url, 3)

    expect(stats.get('sent')).toBe(3)
    expect(stats.get('failed')).toBe(0)
    // Past the cap the body is cancelled, which closes its connection: the open
    // connections do not grow with the sends, nothing is left behind.
    await allClosed()
    expect(open()).toBe(0)
    // Bounded: far from an unbounded read, a few MB at most counting socket buffers.
    expect(written).toBeLessThan(48 * 1024 * 1024)
  })

  it('keeps a send counted once as sent when the timeout fires while reading', async () => {
    vi.useFakeTimers()
    const stats = new Stats()
    let signal: AbortSignal | undefined
    let readStarted!: () => void
    const reading = new Promise<void>((resolve) => {
      readStarted = resolve
    })
    let pulls = 0
    // A first chunk, then the body stalls until the request's signal aborts —
    // as a real `fetch` body does when its controller fires.
    const stalledBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        if (pulls === 1) {
          controller.enqueue(new Uint8Array(1024))
          return
        }
        readStarted()
        return new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => {
            controller.error(signal?.reason)
            resolve()
          })
        })
      },
    })
    const transport = new Transport({
      auth: { kind: 'bearer', secret: 't' },
      stats,
      timeoutMs: 150,
      fetchImpl: (_url, init) => {
        signal = init?.signal ?? undefined
        return Promise.resolve(new Response(stalledBody, { status: 200 }))
      },
    })

    transport.send({ a: 1 }, 'https://closeyour.it/api/v1/projects/p/events')
    await reading
    // The outcome is counted before the read starts; only then the timeout fires.
    expect(stats.get('sent')).toBe(1)
    vi.advanceTimersByTime(150)
    await transport.flush()

    expect(signal?.aborted).toBe(true)
    expect(stats.get('sent')).toBe(1)
    expect(stats.get('failed')).toBe(0)
    expect(stats.get('timeout')).toBe(0)
  })

  it('keeps a send counted once as sent when the body read fails', async () => {
    const stats = new Stats()
    const failingBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('connection reset'))
      },
    })
    const transport = new Transport({
      auth: { kind: 'bearer', secret: 't' },
      stats,
      timeoutMs: 0,
      fetchImpl: () => Promise.resolve(new Response(failingBody, { status: 202 })),
    })

    transport.send({ a: 1 }, 'https://closeyour.it/api/v1/projects/p/events')
    await transport.flush()

    expect(stats.get('sent')).toBe(1)
    expect(stats.get('failed')).toBe(0)
    expect(stats.get('timeout')).toBe(0)
  })

  // Invariants the draining must not move: diagnostics, redirect authorization
  // and the per-attempt timeout behave as before, only the body is read.
  it('emits the same diagnostics as before for large accepted and rejected bodies', async () => {
    const big = payload(70_000)
    let requests = 0
    const { url, connections } = await startServer((_request, response) => {
      requests += 1
      response.writeHead(requests <= 3 ? 200 : 422, { 'Content-Length': big.length })
      response.end(big)
    })
    const events: unknown[] = []
    const transport = new Transport({
      auth: { kind: 'bearer', secret: 't' },
      stats: new Stats(),
      timeoutMs: 5000,
      diagnostic: (event, details) => events.push([event, details]),
    })

    await sendSequentially(transport, url, 5)

    expect(events).toEqual([
      ['send', { status: 200 }],
      ['send', { status: 200 }],
      ['send', { status: 200 }],
      ['drop', { reason: 'response', status: 422 }],
      ['drop', { reason: 'response', status: 422 }],
    ])
    expect(connections()).toBe(1)
  })

  it('still refuses a redirect to another port, draining its large 3xx', async () => {
    const other = await startServer((_request, response) => {
      response.writeHead(202)
      response.end()
    })
    const big = payload(70_000)
    const { url, connections } = await startServer((_request, response) => {
      // Same machine, another port: another service, never followed (CYJS-37).
      response.writeHead(307, { Location: other.url, 'Content-Length': big.length })
      response.end(big)
    })
    const stats = new Stats()
    const messages: string[] = []
    const transport = new Transport({
      auth: { kind: 'bearer', secret: 't' },
      stats,
      timeoutMs: 5000,
      debug: (message) => messages.push(message),
    })

    await sendSequentially(transport, url, 5)

    expect(other.connections()).toBe(0)
    expect(stats.toObject().reasons.response).toBe(5)
    expect(messages).toContain(`redirect not followed to ${new URL(other.url).origin}`)
    expect(connections()).toBe(1)
  })

  it('bounds a stalled body read by the attempt timeout without changing the outcome', async () => {
    // Only the attempt timer is faked: sockets and the server keep their own clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { url, open, allClosed } = await startServer((_request, response) => {
      // Headers and a first chunk, then the body never ends.
      response.writeHead(200)
      response.write(payload(1024))
    })
    const stats = new Stats()
    // The `send` diagnostic fires right before the read of the body starts.
    let accepted!: () => void
    const transport = new Transport({
      auth: { kind: 'bearer', secret: 't' },
      stats,
      timeoutMs: 200,
      diagnostic: (event) => {
        if (event === 'send') accepted()
      },
    })

    for (let i = 0; i < 2; i += 1) {
      const reading = new Promise<void>((resolve) => {
        accepted = resolve
      })
      expect(transport.send({ i }, url)).toBe(true)
      await reading
      // The read stalls: only the attempt timeout can end it, and flush waits for it.
      vi.advanceTimersByTime(200)
      await transport.flush()
    }

    expect(stats.get('sent')).toBe(2)
    expect(stats.get('failed')).toBe(0)
    expect(stats.get('timeout')).toBe(0)
    // The aborted read closes its connection: nothing stays open behind it.
    await allClosed()
    expect(open()).toBe(0)
  })

  it('tolerates test-double responses without a body', async () => {
    const stats = new Stats()
    const transport = new Transport({
      auth: { kind: 'bearer', secret: 't' },
      stats,
      timeoutMs: 0,
      fetchImpl: () => Promise.resolve({ status: 202 } as Response),
    })

    transport.send({ a: 1 }, 'https://closeyour.it/api/v1/projects/p/events')
    await transport.flush()

    expect(stats.get('sent')).toBe(1)
  })
})

it('keeps the successful outcome when cancellation of an oversized response fails', async () => {
  let cancelled = 0
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(1_048_577))
    },
    cancel() {
      cancelled += 1
      throw new Error('Already disconnected')
    },
  })
  const stats = new Stats()
  const transport = new Transport({
    auth: { kind: 'bearer', secret: 't' },
    stats,
    timeoutMs: 5000,
    fetchImpl: async () => new Response(body),
  })
  await sendSequentially(transport, 'https://closeyour.it/api/v1/projects/p/events', 1)
  expect(cancelled).toBe(1)
  expect(stats.get('sent')).toBe(1)
  expect(stats.get('failed')).toBe(0)
})
