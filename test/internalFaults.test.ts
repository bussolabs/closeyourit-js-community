import { afterEach, describe, expect, it, vi } from 'vitest'
import * as sdk from '../src/index'
import { Client } from '../src/client'
import { LogBuffer } from '../src/logBuffer'
import { UsageRegistry } from '../src/usage'
import { installGlobalHandlers } from '../src/integrations/browser/globalHandlers'
import { subscribeNavigation } from '../src/integrations/browser/navigation'
import { runApplication } from '../src/guard'

const config = {
  endpointUrl: 'https://app.closeyour.it',
  projectId: 'p',
  publicKey: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
  autoInstall: false,
}
const internal = new Error('internal failure')
const application = new Error('application failure')

afterEach(async () => {
  vi.restoreAllMocks()
  await sdk.close()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('application outcomes survive internal setup and restoration failures', () => {
  for (const phase of ['before', 'after'] as const) {
    for (const outcome of ['value', 'throw', 'resolve', 'reject'] as const) {
      it(`${outcome} survives a failure ${phase} application code`, async () => {
        const value = { answer: 42 }
        const body = vi.fn(() => {
          if (outcome === 'throw') throw application
          if (outcome === 'reject') return Promise.reject(application)
          return outcome === 'resolve' ? Promise.resolve(value) : value
        })
        const run = () =>
          runApplication(
            body,
            (app) => {
              if (phase === 'before') throw internal
              try {
                return app()
              } finally {
                throw internal
              }
            },
            body,
          )
        if (outcome === 'throw') {
          try {
            run()
            expect.unreachable()
          } catch (error) {
            expect(error).toBe(application)
          }
        } else if (outcome === 'reject') await expect(run()).rejects.toBe(application)
        else if (outcome === 'resolve') await expect(run()).resolves.toBe(value)
        else expect(run()).toBe(value)
        expect(body).toHaveBeenCalledTimes(1)
      })
    }
  }

  it('a runner attempting to retry does not repeat the application', () => {
    const body = vi.fn(() => 42)
    expect(
      runApplication(
        body,
        (app) => {
          app()
          return app()
        },
        body,
      ),
    ).toBe(42)
    expect(body).toHaveBeenCalledTimes(1)
  })

  it('client measurement preserves errors and results when the clock fails', async () => {
    const client = new Client(config, {
      nowMs: () => {
        throw internal
      },
    })
    const body = vi.fn(() => 42)
    expect(client.measure('op', body)).toBe(42)
    expect(body).toHaveBeenCalledTimes(1)
    await expect(client.measure('op', () => Promise.reject(application))).rejects.toBe(
      application,
    )
    expect(() =>
      client.measure('op', () => {
        throw application
      }),
    ).toThrow(application)
    await client.close()
  })

  it('client scopes preserve application outcomes when restoration throws', async () => {
    const client = new Client(config)
    const base = client.scope
    let active: unknown
    Object.defineProperty(client, 'syncScope', {
      configurable: true,
      get: () => active,
      set: (value: unknown) => {
        active = value
        if (value === undefined) throw internal
      },
    })
    for (const run of [
      client.withScope.bind(client),
      client.runWithScope.bind(client),
    ]) {
      const body = vi.fn(() => 42)
      expect(run(body)).toBe(42)
      expect(body).toHaveBeenCalledTimes(1)
      expect(() =>
        run(() => {
          throw application
        }),
      ).toThrow(application)
      await expect(run(() => Promise.reject(application))).rejects.toBe(application)
      expect(client.scope).toBe(base)
    }
    await client.close()
  })
})

describe('periodic preparation and listeners recover after faults', () => {
  it('a log timer survives a failed flush and runs again, then stops on dispose', () => {
    vi.useFakeTimers()
    const send = vi.fn()
    const buffer = new LogBuffer(send, 50, 100)
    buffer.add({ message: 'first' })
    const flush = vi.spyOn(buffer, 'flush').mockImplementationOnce(() => {
      throw internal
    })
    expect(() => vi.advanceTimersByTime(100)).not.toThrow()
    vi.advanceTimersByTime(100)
    expect(send).toHaveBeenCalledTimes(1)
    buffer.dispose()
    const count = flush.mock.calls.length
    vi.advanceTimersByTime(500)
    expect(flush).toHaveBeenCalledTimes(count)
  })

  it('usage window preparation can fail without stopping the following interval', () => {
    vi.useFakeTimers()
    const send = vi.fn()
    const registry = new UsageRegistry(send, 10, 100)
    registry.record('custom', 'checkout')
    const date = vi.spyOn(Date.prototype, 'toISOString').mockImplementationOnce(() => {
      throw internal
    })
    expect(() => vi.advanceTimersByTime(100)).not.toThrow()
    expect(send).not.toHaveBeenCalled()
    date.mockRestore()
    vi.advanceTimersByTime(100)
    expect(send).toHaveBeenCalledTimes(1)
    registry.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('unreadable error events do not interfere with application handlers or later events', () => {
    const client = new Client(config)
    const capture = vi.spyOn(client, 'captureException')
    const stop = installGlobalHandlers(client)
    const app = vi.fn()
    window.addEventListener('unhandledrejection', app)
    try {
      const hostile = new Event('unhandledrejection', { cancelable: true })
      Object.defineProperty(hostile, 'reason', {
        get: () => {
          throw internal
        },
      })
      expect(window.dispatchEvent(hostile)).toBe(true)
      const next = new Event('unhandledrejection')
      Object.defineProperty(next, 'reason', { value: application })
      window.dispatchEvent(next)
      expect(app).toHaveBeenCalledTimes(2)
      expect(capture).toHaveBeenCalledExactlyOnceWith(application, { handled: false })
      const error = new Event('error')
      Object.defineProperty(error, 'error', {
        get: () => {
          throw internal
        },
      })
      window.dispatchEvent(error)
      stop()
      window.dispatchEvent(next)
      expect(capture).toHaveBeenCalledTimes(1)
    } finally {
      stop()
      window.removeEventListener('unhandledrejection', app)
    }
  })

  it('one navigation listener cannot block navigation, other listeners or cleanup', () => {
    const original = history.pushState
    const stopBroken = subscribeNavigation(() => {
      throw internal
    })
    const good = vi.fn()
    const stopGood = subscribeNavigation(good)
    try {
      expect(() => history.pushState({}, '', '/fault-one')).not.toThrow()
      expect(location.pathname).toBe('/fault-one')
      expect(() => history.replaceState({}, '', '/fault-two')).not.toThrow()
      expect(good).toHaveBeenCalledTimes(2)
      expect(() => history.pushState({}, '', 'https://unrelated.example/')).toThrow()
      expect(good).toHaveBeenCalledTimes(2)
    } finally {
      stopBroken()
      stopGood()
    }
    expect(history.pushState).toBe(original)
  })

  it.each(['pageshow', 'unhandledrejection', 'popstate'])(
    'partial initialization at %s cleans listeners before a valid retry',
    async (eventName) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ status: 202 })),
      )
      const originalFetch = window.fetch
      const originalHistory = history.pushState
      const add = vi.spyOn(window, 'addEventListener')
      const originalAdd = window.addEventListener.bind(window)
      add.mockImplementation((...args) => {
        if (args[0] === eventName) throw internal
        return originalAdd(...args)
      })
      const disabled = sdk.init({ ...config, autoInstall: true })
      expect(disabled.enabled).toBe(false)
      add.mockRestore()
      const client = sdk.init({ ...config, autoInstall: true })
      expect(client.enabled).toBe(true)
      const capture = vi
        .spyOn(Client.prototype, 'captureException')
        .mockImplementation(() => {})
      window.dispatchEvent(new ErrorEvent('error', { error: application }))
      expect(capture).toHaveBeenCalledTimes(1)
      await sdk.close()
      // After removal, an application handler owns this deliberately dispatched error.
      const handled = (event: Event): void => event.preventDefault()
      window.addEventListener('error', handled)
      try {
        window.dispatchEvent(new ErrorEvent('error', { error: application }))
      } finally {
        window.removeEventListener('error', handled)
      }
      expect(capture).toHaveBeenCalledTimes(1)
      expect(window.fetch).toBe(originalFetch)
      expect(history.pushState).toBe(originalHistory)
    },
  )
})
