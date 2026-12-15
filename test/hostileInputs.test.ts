// CYJS-83 · Every public command of the facade, called with hostile values,
// never throws: before `init`, after it, and with the client failing inside.
// The table is checked against the REAL list of exports, so a new command
// without a row (and so without the hostile calls) fails this file. The errors
// of the application's own code (`measure`, `withScope`, `runWithScope`) must
// instead reach the caller intact. Runs in jsdom: the page listeners are
// installed only in the browser.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import * as CloseYourIt from '../src/index'
import { Client } from '../src/client'
import { CloseYourItLogger } from '../src/logger'
import { Scope } from '../src/scope'
import { UsageRegistry } from '../src/usage'
import { Breadcrumb, BreadcrumbBuffer } from '../src/breadcrumbs'
import { emptyStatsSnapshot } from '../src/stats'
import type { Transport } from '../src/transport'

const config = {
  endpointUrl: 'https://www.closeyour.it',
  publicKey: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
  projectId: 'p',
  environment: 'production',
}

const selfReferencing: Record<string, unknown> = { id: 'loop', message: 'loop' }
selfReferencing['self'] = selfReferencing

// Every read of this object throws: keys, fields, prototype, `in`.
const throwingProxy = new Proxy(
  {},
  {
    get: () => {
      throw new Error('hostile proxy: get')
    },
    has: () => {
      throw new Error('hostile proxy: has')
    },
    ownKeys: () => {
      throw new Error('hostile proxy: ownKeys')
    },
    getOwnPropertyDescriptor: () => {
      throw new Error('hostile proxy: descriptor')
    },
    getPrototypeOf: () => {
      throw new Error('hostile proxy: prototype')
    },
  },
)

const HOSTILE: Record<string, unknown> = {
  missing: undefined,
  null: null,
  'empty string': '',
  'empty object': {},
  'wrong type: number': 42,
  'wrong type: boolean': true,
  'wrong type: array': [1, 'two', null],
  'wrong type: function': () => 'not data',
  'self-referencing object': selfReferencing,
  'giant number': Number.MAX_VALUE,
  infinity: Number.POSITIVE_INFINITY,
  'not a number': Number.NaN,
  'giant bigint': BigInt(10) ** BigInt(40),
  symbol: Symbol('hostile'),
  'throwing field': {
    get id(): string {
      throw new Error('hostile field')
    },
    get message(): string {
      throw new Error('hostile field')
    },
  },
  'throwing proxy': throwingProxy,
  'huge string': 'x'.repeat(200_000),
}

type Command = (...args: unknown[]) => unknown

interface Row {
  /// Valid arguments: the hostile calls replace each of them in turn, then all.
  valid: unknown[]
}

const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'

// One row per public command of the facade. A command missing here fails the
// first test below: add its row, and the hostile calls with it.
const COMMANDS: Record<string, Row> = {
  getClient: { valid: [] },
  init: { valid: [config] },
  captureException: { valid: [new Error('boom'), { handled: true }] },
  captureMessage: { valid: ['hello', 'warning'] },
  log: { valid: ['info', 'hello', { order: 1 }, 'payments'] },
  measure: {
    valid: ['op', () => 7, { args: { id: 1 } }],
  },
  capturePageview: { valid: [{ path: '/home' }] },
  captureEvent: { valid: ['Signup', { path: '/signup' }] },
  used: { valid: ['checkout.paid'] },
  recordUsage: { valid: ['route', 'users#index'] },
  setUser: { valid: [{ id: 'u1', email: 'user@example.com' }] },
  setTag: { valid: ['plan', 'pro'] },
  setTags: { valid: [{ plan: 'pro' }] },
  setExtra: { valid: ['cart', { items: 2 }] },
  setContext: { valid: ['order', { id: 1 }] },
  setTraceId: { valid: ['4bf92f3577b34da6a3ce929d0e0e4736'] },
  getTraceId: { valid: [] },
  continueTrace: { valid: [{ traceparent: TRACEPARENT }] },
  getTraceHeaders: { valid: ['https://www.closeyour.it/api'] },
  getReplaySessionId: { valid: [] },
  addBreadcrumb: { valid: [{ message: 'clicked', category: 'ui' }] },
  clearScope: { valid: [] },
  runWithScope: { valid: [(scope: unknown) => scope] },
  withScope: { valid: [(scope: unknown) => scope] },
  getStats: { valid: [] },
  isEnabled: { valid: [] },
  flush: { valid: [] },
  close: { valid: [] },
}

// The logger's public methods, read from its prototype like the exports.
const LOGGER_METHODS: Record<string, Row> = {
  named: { valid: ['payments'] },
  debug: { valid: ['hello', { order: 1 }] },
  info: { valid: ['hello', { order: 1 }] },
  warn: { valid: ['hello', { order: 1 }] },
  error: { valid: ['hello', { order: 1 }] },
  fatal: { valid: ['hello', { order: 1 }] },
}

const SCOPE_METHODS: Record<string, Row> = {
  setUser: COMMANDS.setUser!,
  setTag: COMMANDS.setTag!,
  setTags: COMMANDS.setTags!,
  setExtra: COMMANDS.setExtra!,
  setContext: COMMANDS.setContext!,
  setTraceId: COMMANDS.setTraceId!,
  setReplaySessionId: { valid: ['replay'] },
  setRequest: { valid: [{ url: 'https://example.com' }] },
  continueTrace: { valid: [{ traceId: 'trace', parentId: 'parent', sampled: true }] },
  addBreadcrumb: { valid: [{ message: 'hello' }, []] },
  fork: { valid: [{ freshTrace: true }] },
  clear: { valid: [] },
  toEventHash: { valid: [{ sendPii: false, filterParameters: [] }] },
}

const CLIENT_METHODS: Record<string, Row> = {
  nowMs: { valid: [] },
  ...Object.fromEntries(
    [
      'captureException',
      'captureMessage',
      'log',
      'measure',
      'capturePageview',
      'captureEvent',
      'recordUsage',
      'used',
      'setUser',
      'setTag',
      'setTags',
      'setExtra',
      'setContext',
      'setTraceId',
      'addBreadcrumb',
      'clearScope',
      'continueTrace',
      'getTraceHeaders',
      'withScope',
      'runWithScope',
      'flush',
      'close',
    ].map((name) => [name, COMMANDS[name]!]),
  ),
  captureMetric: { valid: [{ kind: 'slow_method' }] },
  recordExternalHttp: { valid: ['example.com', '/path', 1000] },
  recordRepeatedHttp: { valid: ['example.com', '/path', 5] },
  recordJank: { valid: [1000, '/path'] },
  captureWebVitals: { valid: [[{ metric: 'lcp', value: 1000 }]] },
  captureReplayChunk: { valid: [{}] },
  setReplaySessionId: { valid: ['replay'] },
  notifyPageHiding: { valid: [true] },
}

const CLASSES = {
  Client: {
    ctor: Client,
    file: 'client',
    valid: [config, {}],
    methods: CLIENT_METHODS,
  },
  Scope: { ctor: Scope, file: 'scope', valid: [50], methods: SCOPE_METHODS },
  CloseYourItLogger: {
    ctor: CloseYourItLogger,
    file: 'logger',
    valid: [() => CloseYourIt.getClient(), 'name'],
    methods: LOGGER_METHODS,
  },
  UsageRegistry: {
    ctor: UsageRegistry,
    file: 'usage',
    valid: [() => {}, 2000, 0],
    methods: {
      record: { valid: ['custom', 'checkout.paid'] },
      flush: { valid: [] },
      dispose: { valid: [] },
    },
  },
}

// Read access modifiers from the actual source rather than maintaining an
// exclusion list which could silently hide a newly added public method.
function publicMethods(file: string, name: string): string[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(`src/${file}.ts`, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  const declaration = source.statements.find(
    (node) => ts.isClassDeclaration(node) && node.name?.text === name,
  ) as ts.ClassDeclaration
  return declaration.members
    .filter(
      (node): node is ts.MethodDeclaration | ts.PropertyDeclaration =>
        ts.isMethodDeclaration(node) ||
        (ts.isPropertyDeclaration(node) &&
          ((node.type !== undefined && ts.isFunctionTypeNode(node.type)) ||
            (node.initializer !== undefined &&
              (ts.isArrowFunction(node.initializer) ||
                ts.isFunctionExpression(node.initializer))))),
    )
    .filter(
      (node) =>
        !node.modifiers?.some(
          (modifier) =>
            modifier.kind === ts.SyntaxKind.PrivateKeyword ||
            modifier.kind === ts.SyntaxKind.ProtectedKeyword,
        ),
    )
    .map((node) => node.name.getText(source))
    .sort()
}

function describeClasses(): void {
  describe('exported constructors and their public methods survive hostile values', () => {
    for (const [name, row] of Object.entries(CLASSES)) {
      it(`${name} registers every public method from its declaration`, () => {
        expect(publicMethods(row.file, name)).toEqual(Object.keys(row.methods).sort())
      })
      it(`${name} constructs a usable instance with every malformed argument`, async () => {
        for (const { args } of hostileCalls(row)) {
          const instance = Reflect.construct(row.ctor, args)
          expect(instance).toBeInstanceOf(row.ctor)
          for (const [method, methodRow] of Object.entries(row.methods)) {
            expect(
              await attempt(instance[method], instance, methodRow.valid, methodRow),
              method,
            ).toBeNull()
          }
          if (instance instanceof Client) await instance.close()
          if (instance instanceof UsageRegistry) instance.dispose()
        }
      })
      for (const [phase, setup] of Object.entries(PHASES).filter(
        ([phase]) => phase !== 'with the client failing inside',
      )) {
        for (const [method, methodRow] of Object.entries(row.methods)) {
          it(`${name}.${method} — ${phase}`, async () => {
            for (const { args, label } of hostileCalls(methodRow)) {
              await setup()
              const instance =
                name === 'Client'
                  ? (CloseYourIt.getClient() ?? new Client(config))
                  : name === 'Scope'
                    ? (CloseYourIt.getClient()?.scope ?? new Scope())
                    : Reflect.construct(row.ctor, row.valid)
              const failure = await attempt(instance[method], instance, args, methodRow)
              expect(failure, `${name}.${method}: ${label}`).toBeNull()
              if (instance instanceof Client) await instance.close()
              if (instance instanceof UsageRegistry) instance.dispose()
            }
          })
        }
      }
    }
  })
}

const RETURNED_OBJECTS = {
  BreadcrumbBuffer: {
    file: 'breadcrumbs',
    make: () => new Scope().breadcrumbs,
    methods: {
      add: { valid: [new Breadcrumb({ message: 'hello' })] },
      clear: { valid: [] },
      toList: { valid: [] },
      toJSON: { valid: [] },
    },
  },
  Breadcrumb: {
    file: 'breadcrumbs',
    make: () => new Breadcrumb({}),
    methods: { toJSON: { valid: [] } },
  },
  Stats: {
    file: 'stats',
    make: () => new Client(config).stats,
    methods: {
      increment: { valid: ['sent'] },
      get: { valid: ['sent'] },
      record: { valid: ['error'] },
      recordTimeout: { valid: [] },
      toObject: { valid: [] },
      reset: { valid: [] },
    },
  },
  Diagnostics: {
    file: 'diagnostics',
    make: () => new Client(config).diagnostics,
    methods: { notify: { valid: ['drop', { reason: 'error' }] } },
  },
}

describe('methods on nested returned objects', () => {
  for (const [name, row] of Object.entries(RETURNED_OBJECTS)) {
    it(`${name} has cases for all public methods`, () => {
      expect(publicMethods(row.file, name)).toEqual(Object.keys(row.methods).sort())
    })
    for (const [method, methodRow] of Object.entries(row.methods)) {
      it(`${name}.${method} survives malformed arguments`, async () => {
        for (const { args, label } of hostileCalls(methodRow)) {
          const instance = row.make() as unknown as Record<string, Command>
          expect(
            await attempt(instance[method]!, instance, args, methodRow),
            label,
          ).toBeNull()
        }
      })
    }
  }
})

// TypeScript-private members of the logger: on the prototype, not public API.
const PRIVATE_LOGGER_MEMBERS = new Set(['constructor', 'emit'])

function isClass(value: unknown): boolean {
  if (typeof value !== 'function') return false
  return /^class\b/.test(Function.prototype.toString.call(value))
}

function exported(kind: 'commands' | 'classes'): string[] {
  return Object.entries(CloseYourIt)
    .filter(([, value]) => typeof value === 'function')
    .filter(([, value]) => isClass(value) === (kind === 'classes'))
    .map(([name]) => name)
    .sort()
}

function loggerMethods(): string[] {
  return Object.getOwnPropertyNames(CloseYourItLogger.prototype)
    .filter((name) => !PRIVATE_LOGGER_MEMBERS.has(name))
    .sort()
}

function hostileCalls(row: Row): Array<{ label: string; args: unknown[] }> {
  const slots = Math.max(row.valid.length, 1)
  const calls = [{ label: 'no arguments', args: [] as unknown[] }]
  for (const [name, value] of Object.entries(HOSTILE)) {
    calls.push({ label: `${name} everywhere`, args: new Array(slots).fill(value) })
    row.valid.forEach((_, slot) => {
      const args = [...row.valid]
      args[slot] = value
      calls.push({ label: `${name} as argument ${slot + 1}`, args })
    })
  }
  return calls
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : typeof error
}

// Calls [fn] and returns why the call broke the contract, or null.
async function attempt(
  fn: Command,
  self: unknown,
  args: unknown[],
  row: Row,
): Promise<string | null> {
  let result: unknown
  try {
    result = fn.apply(self, args)
  } catch (error) {
    return `threw ${describeError(error)}`
  }
  if (result instanceof Promise) {
    try {
      await result
    } catch (error) {
      return `rejected ${describeError(error)}`
    }
  }
  return null
}

function command(name: string): Command {
  return (CloseYourIt as unknown as Record<string, Command>)[name]!
}

function loggerMethod(name: string): Command {
  return (CloseYourIt.logger as unknown as Record<string, Command>)[name]!
}

// Makes every member of [client] throw when read: a command that still reaches
// the client without going through the guard fails the test.
function poison(client: Client): void {
  const names = new Set([
    ...Object.getOwnPropertyNames(client),
    ...Object.getOwnPropertyNames(Client.prototype),
  ])
  names.delete('constructor')
  for (const name of names) {
    Object.defineProperty(client, name, {
      configurable: true,
      get: () => {
        throw new Error(`internal failure: ${name}`)
      },
    })
  }
}

// The value [fn] threw, or undefined.
function caught(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  return undefined
}

// Application code: what it returns or throws must reach the caller intact.
const boom = new Error('application failure')
const throwing = (): never => {
  throw boom
}
const later = async (): Promise<string> => 'later'
const rejecting = (): Promise<never> => Promise.reject(boom)

const PHASES: Record<string, () => Promise<void>> = {
  'before init': async () => {
    await CloseYourIt.close()
  },
  'after init': async () => {
    await CloseYourIt.close()
    CloseYourIt.init(config)
  },
  disabled: async () => {
    await CloseYourIt.close()
    CloseYourIt.init({ ...config, enabled: false })
  },
  closed: async () => {
    CloseYourIt.init(config)
    await CloseYourIt.close()
  },
  'with the client failing inside': async () => {
    await CloseYourIt.close()
    poison(CloseYourIt.init({ ...config, autoInstall: false }))
  },
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve({ status: 202 } as Response)),
  )
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describeClasses()

afterEach(async () => {
  await CloseYourIt.close()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('the hostile table covers the real public API (AC-1)', () => {
  it('every exported command has a row, and every row is still exported', () => {
    expect(exported('commands')).toEqual(Object.keys(COMMANDS).sort())
  })

  it('every public logger method has a row, and every row is still a method', () => {
    expect(loggerMethods()).toEqual(Object.keys(LOGGER_METHODS).sort())
  })

  it('every exported constructor has a hostile case table', () => {
    expect(exported('classes')).toEqual(Object.keys(CLASSES).sort())
  })
})

describe('every public command survives hostile values (AC-2)', () => {
  for (const [phase, setup] of Object.entries(PHASES)) {
    for (const [name, row] of Object.entries(COMMANDS)) {
      it(`${name} — ${phase}`, async () => {
        const failures: string[] = []
        for (const { label, args } of hostileCalls(row)) {
          await setup()
          const failure = await attempt(command(name), undefined, args, row)
          if (failure) failures.push(`${label}: ${failure}`)
        }
        expect(failures).toEqual([])
      })
    }

    for (const [name, row] of Object.entries(LOGGER_METHODS)) {
      it(`logger.${name} — ${phase}`, async () => {
        const failures: string[] = []
        for (const { label, args } of hostileCalls(row)) {
          await setup()
          const failure = await attempt(
            loggerMethod(name),
            CloseYourIt.logger,
            args,
            row,
          )
          if (failure) failures.push(`${label}: ${failure}`)
        }
        expect(failures).toEqual([])
      })
    }

    it(`a logger named with a hostile value still logs — ${phase}`, async () => {
      await setup()
      for (const value of Object.values(HOSTILE)) {
        const child = CloseYourIt.logger.named(value as string)
        expect(() => child.info('hello', { order: 1 })).not.toThrow()
      }
    })
  }

  it('with the client failing inside, the reads return their neutral value', async () => {
    await PHASES['with the client failing inside']!()

    expect(CloseYourIt.getTraceId()).toBeUndefined()
    expect(CloseYourIt.getTraceHeaders('https://www.closeyour.it')).toEqual({})
    expect(CloseYourIt.getReplaySessionId()).toBeUndefined()
    expect(CloseYourIt.getStats()).toEqual(emptyStatsSnapshot())
    expect(CloseYourIt.isEnabled()).toBe(false)
    await expect(CloseYourIt.flush()).resolves.toBeUndefined()
    await expect(CloseYourIt.close()).resolves.toBeUndefined()
  })

  it('an init that cannot read its options leaves a disabled client', () => {
    const working = CloseYourIt.init(config)
    expect(working.enabled).toBe(true)

    const disabled = CloseYourIt.init(throwingProxy as typeof config)

    expect(disabled).toBeInstanceOf(Client)
    expect(disabled).not.toBe(working)
    expect(CloseYourIt.getClient()).toBe(disabled)
    expect(CloseYourIt.isEnabled()).toBe(false)
    expect(console.warn).toHaveBeenCalledWith(
      '[closeyourit] SDK disabled: init received unreadable options; no event will be sent',
    )
  })

  it('a valid init after a failed one reconfigures the SDK and keeps the scope', () => {
    CloseYourIt.init(config)
    CloseYourIt.setTag('plan', 'pro')
    const trace = CloseYourIt.getTraceId()

    CloseYourIt.init(undefined as unknown as typeof config)
    const client = CloseYourIt.init({ ...config, environment: 'staging' })

    expect(client.enabled).toBe(true)
    expect(client.options.environment).toBe('staging')
    expect(CloseYourIt.getTraceId()).toBe(trace)
    expect(client.scope.toEventHash()['tags']).toEqual({ plan: 'pro' })
  })

  it('in debug mode an absorbed failure is written on the console', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const client = CloseYourIt.init({ ...config, debug: true, autoInstall: false })
    vi.spyOn(client, 'setUser').mockImplementation(() => {
      throw new Error('internal')
    })

    CloseYourIt.setUser(throwingProxy as { id: string })

    expect(debug).toHaveBeenCalledWith(
      '[closeyourit]',
      'setUser failed, absorbed',
      expect.any(Error),
    )
  })
})

describe('application errors reach the application intact (AC-4)', () => {
  for (const [phase, setup] of Object.entries(PHASES)) {
    describe(phase, () => {
      beforeEach(setup)

      it('measure returns the body result and rethrows the body error', async () => {
        expect(CloseYourIt.measure('op', () => 7)).toBe(7)
        expect(caught(() => CloseYourIt.measure('op', throwing))).toBe(boom)
        await expect(CloseYourIt.measure('op', later)).resolves.toBe('later')
        await expect(CloseYourIt.measure('op', rejecting)).rejects.toBe(boom)
      })

      it('measure ignores invalid labels and executes valid application code once', async () => {
        for (const label of ['', '  ', undefined, Symbol('label'), throwingProxy]) {
          const body = vi.fn(() => 7)
          expect(CloseYourIt.measure(label as string, body)).toBe(7)
          expect(body).toHaveBeenCalledTimes(1)
          expect(caught(() => CloseYourIt.measure(label as string, throwing))).toBe(
            boom,
          )
          await expect(CloseYourIt.measure(label as string, rejecting)).rejects.toBe(
            boom,
          )
        }
      })

      it('withScope and runWithScope return the callback result and rethrow its error', async () => {
        for (const run of [CloseYourIt.withScope, CloseYourIt.runWithScope]) {
          expect(run((scope) => scope)).toBeInstanceOf(Scope)
          expect(caught(() => run(throwing))).toBe(boom)
          await expect(run(later)).resolves.toBe('later')
          await expect(run(rejecting)).rejects.toBe(boom)
        }
      })
    })
  }

  it('a body that ran before the measuring broke keeps its result and its error', () => {
    CloseYourIt.init({ ...config, autoInstall: false })
    const client = CloseYourIt.getClient()!
    vi.spyOn(client, 'measure').mockImplementation((_label, body) => {
      body()
      throw new Error('internal failure after the body')
    })

    expect(caught(() => CloseYourIt.measure('op', () => 7))).toBeUndefined()
    expect(CloseYourIt.measure('op', () => 7)).toBe(7)
    expect(caught(() => CloseYourIt.measure('op', throwing))).toBe(boom)
  })
})

describe('scope isolation survives a scope that cannot be copied', () => {
  beforeEach(() => {
    CloseYourIt.init({ ...config, autoInstall: false })
    CloseYourIt.setContext('broken', throwingProxy as Record<string, unknown>)
  })

  it('withScope runs isolated, with the current trace id', () => {
    const trace = CloseYourIt.getTraceId()

    const inner = CloseYourIt.withScope((scope) => {
      CloseYourIt.setTag('inner', 'yes')
      return scope.traceId
    })

    expect(inner).toBe(trace)
    CloseYourIt.setContext('broken', {})
    expect(CloseYourIt.getClient()!.scope.toEventHash()['tags']).toBeUndefined()
  })

  it('runWithScope runs isolated, with a trace id of its own', () => {
    const trace = CloseYourIt.getTraceId()

    const inner = CloseYourIt.runWithScope(() => {
      CloseYourIt.setTag('inner', 'yes')
      return CloseYourIt.getTraceId()
    })

    expect(inner).toMatch(/^[0-9a-f]{32}$/)
    expect(inner).not.toBe(trace)
    CloseYourIt.setContext('broken', {})
    expect(CloseYourIt.getClient()!.scope.toEventHash()['tags']).toBeUndefined()
  })
})

describe('timed sends and page listeners never reach the application (AC-3)', () => {
  it('the periodic log send fails, time runs, and no error reaches the application', async () => {
    vi.useFakeTimers()
    try {
      const transport = {
        send: vi.fn(() => {
          throw new Error('send failed')
        }),
        flush: vi.fn(async () => {}),
        setPageHiding: vi.fn(),
      }
      const client = new Client(
        { ...config, logsFlushIntervalMs: 5000 },
        { transport: transport as unknown as Transport },
      )

      client.log('info', 'queued')
      expect(() => vi.advanceTimersByTime(5000)).not.toThrow()
      client.log('info', 'queued again')
      expect(() => vi.advanceTimersByTime(5000)).not.toThrow()

      expect(transport.send).toHaveBeenCalledTimes(2)
      expect(client.stats.toObject().reasons.error).toBe(2)
      await client.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('the page listeners absorb a failing transport switch and a failing drain', async () => {
    const client = CloseYourIt.init(config)
    vi.spyOn(client, 'notifyPageHiding').mockImplementation(() => {
      throw new Error('switch failed')
    })
    const drain = vi.spyOn(client, 'flush').mockRejectedValue(new Error('no drain'))
    const pageErrors = vi.fn()
    const unhandled = vi.fn()
    window.addEventListener('error', pageErrors)
    process.on('unhandledRejection', unhandled)

    try {
      window.dispatchEvent(new Event('pagehide'))
      window.dispatchEvent(new Event('pageshow'))
      document.dispatchEvent(new Event('visibilitychange'))
      await new Promise((resolve) => setTimeout(resolve, 0))
    } finally {
      window.removeEventListener('error', pageErrors)
      process.off('unhandledRejection', unhandled)
    }

    expect(drain).toHaveBeenCalled()
    expect(pageErrors).not.toHaveBeenCalled()
    expect(unhandled).not.toHaveBeenCalled()
  })
})
