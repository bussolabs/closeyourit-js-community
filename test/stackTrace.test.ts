import { describe, expect, it } from 'vitest'
import { parseStack } from '../src/stackTrace'

describe('parseStack', () => {
  it('returns [] for a missing stack', () => {
    expect(parseStack(undefined)).toEqual([])
    expect(parseStack('')).toEqual([])
  })

  it('extracts V8/Chrome frames with function and position', () => {
    const stack = [
      'Error: boom',
      '    at handleClick (https://app.example.com/main.js:10:15)',
      '    at https://app.example.com/vendor.js:20:5',
    ].join('\n')

    const frames = parseStack(stack)
    // Sentry: oldest-first, crash last.
    expect(frames).toHaveLength(2)
    expect(frames[1]).toEqual({
      filename: 'main.js',
      abs_path: 'https://app.example.com/main.js',
      function: 'handleClick',
      lineno: 10,
      colno: 15,
      in_app: true,
    })
    expect(frames[0]!.function).toBeUndefined()
    expect(frames[0]!.filename).toBe('vendor.js')
  })

  it('extracts Firefox/Safari frames (fn@url)', () => {
    const stack = [
      'handleClick@https://app.example.com/main.js:10:15',
      '@https://app.example.com/vendor.js:20:5',
    ].join('\n')

    const frames = parseStack(stack)
    expect(frames[1]!.function).toBe('handleClick')
    expect(frames[1]!.lineno).toBe(10)
    expect(frames[0]!.function).toBeUndefined()
  })

  it('marks node_modules as not in_app', () => {
    const stack = 'at fn (https://app.example.com/node_modules/lib/index.js:1:1)'
    const frames = parseStack(stack)
    expect(frames[0]!.in_app).toBe(false)
  })

  it('handles URLs with a port without confusing line/col', () => {
    const stack = 'at fn (http://localhost:3000/app.js:42:7)'
    const frames = parseStack(stack)
    expect(frames[0]!.abs_path).toBe('http://localhost:3000/app.js')
    expect(frames[0]!.lineno).toBe(42)
    expect(frames[0]!.colno).toBe(7)
  })

  it('strips the query string from the filename', () => {
    const stack = 'at fn (https://app.example.com/main.js?v=2:10:15)'
    const frames = parseStack(stack)
    expect(frames[0]!.filename).toBe('main.js')
  })

  it('removes the async/new prefixes from the function name', () => {
    const stack = [
      'at async loadData (https://app.example.com/a.js:1:1)',
      'at new Widget (https://app.example.com/b.js:2:2)',
    ].join('\n')
    const frames = parseStack(stack)
    expect(frames.map((f) => f.function)).toEqual(['Widget', 'loadData'])
  })
})

describe('parseStack — message text with "@" (CYJS-79)', () => {
  it('Node module-not-found: the scoped package is not a frame', () => {
    const stack = [
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@acme/missing' imported from /srv/app/src/server.js",
      '    at packageResolve (node:internal/modules/esm/resolve:854:9)',
      '    at moduleResolve (node:internal/modules/esm/resolve:927:18)',
      '    at bootstrap (/srv/app/src/server.js:12:3)',
    ].join('\n')

    const frames = parseStack(stack, {
      type: 'Error',
      value: "Cannot find package '@acme/missing' imported from /srv/app/src/server.js",
    })
    expect(frames.map((f) => f.function)).toEqual([
      'bootstrap',
      'moduleResolve',
      'packageResolve',
    ])
    expect(frames[2]).toEqual({
      filename: 'resolve',
      abs_path: 'node:internal/modules/esm/resolve',
      function: 'packageResolve',
      lineno: 854,
      colno: 9,
      in_app: true,
    })
    expect(frames.some((f) => f.abs_path.includes('acme'))).toBe(false)
  })

  it('email in a three-line message: only the real frames, even without the header', () => {
    const stack = [
      'Error: invalid recipient',
      'mario.rossi@example.com',
      'retry later@queue',
      '    at sendMail (/srv/app/mail.js:4:11)',
      '    at /srv/app/jobs.js:9:2',
    ].join('\n')

    const expected = [
      {
        filename: 'jobs.js',
        abs_path: '/srv/app/jobs.js',
        lineno: 9,
        colno: 2,
        in_app: true,
      },
      {
        filename: 'mail.js',
        abs_path: '/srv/app/mail.js',
        function: 'sendMail',
        lineno: 4,
        colno: 11,
        in_app: true,
      },
    ]
    const header = {
      type: 'Error',
      value: 'invalid recipient\nmario.rossi@example.com\nretry later@queue',
    }
    expect(parseStack(stack)).toEqual(expected)
    expect(parseStack(stack, header)).toEqual(expected)
  })

  it('server stack without frames: the header is dropped, no invented frame', () => {
    const header = { type: 'TypeError', value: 'bad user\nmario@example.com' }
    expect(parseStack('TypeError: bad user\nmario@example.com', header)).toEqual([])
    expect(parseStack('TypeError: bad user\nmario@example.com\n', header)).toEqual([])
  })

  it('Node header with an error code and no frames: no invented frame', () => {
    // stackTraceLimit = 0: Node writes only `Name [CODE]: message`.
    const value =
      "Cannot find package '@acme/missing' imported from /srv/app/src/server.js"
    const stack = `Error [ERR_MODULE_NOT_FOUND]: ${value}`
    expect(parseStack(stack, { type: 'Error', value })).toEqual([])
    expect(parseStack(`${stack}\n`, { type: 'Error', value })).toEqual([])
    const multiline = 'Error [ERR_X]: bad user\nmario@example.com'
    const header = { type: 'Error', value: 'bad user\nmario@example.com' }
    expect(parseStack(multiline, header)).toEqual([])
  })

  it('header with an empty message (name alone) is dropped', () => {
    const header = { type: 'Fail@Probe', value: 'Fail@Probe' }
    expect(parseStack('Fail@Probe', header)).toEqual([])
  })

  it('a stack that does not start with the header is left as is', () => {
    const stack = 'fn@https://app.example.com/a.js:1:2'
    const frames = parseStack(stack, { type: 'Error', value: 'other' })
    expect(frames).toHaveLength(1)
    expect(frames[0]!.function).toBe('fn')
  })

  it('mixed formats: with a V8 line, "@" lines are message text', () => {
    const stack = [
      'fn@https://app.example.com/a.js:1:2',
      'at real (https://app.example.com/b.js:3:4)',
    ].join('\n')
    const frames = parseStack(stack)
    expect(frames).toHaveLength(1)
    expect(frames[0]!.function).toBe('real')
  })
})

describe('parseStack — Firefox/Safari unchanged (CYJS-79)', () => {
  it('Firefox stack, including lines without line number', () => {
    const stack = [
      'handleClick@https://app.example.com/main.js:10:15',
      'Widget/<.render@https://app.example.com/widget.js:7',
      '@https://app.example.com/vendor.js',
      '',
    ].join('\n')

    expect(parseStack(stack)).toEqual([
      {
        filename: 'vendor.js',
        abs_path: 'https://app.example.com/vendor.js',
        in_app: true,
      },
      {
        filename: 'widget.js',
        abs_path: 'https://app.example.com/widget.js',
        function: 'Widget/<.render',
        lineno: 7,
        in_app: true,
      },
      {
        filename: 'main.js',
        abs_path: 'https://app.example.com/main.js',
        function: 'handleClick',
        lineno: 10,
        colno: 15,
        in_app: true,
      },
    ])
  })

  it('Safari stack, including native code', () => {
    const stack = [
      'boom@https://app.example.com/app.js:3:18',
      'forEach@[native code]',
      'global code@https://app.example.com/app.js:9:12',
    ].join('\n')

    const expected = [
      {
        filename: 'app.js',
        abs_path: 'https://app.example.com/app.js',
        function: 'global code',
        lineno: 9,
        colno: 12,
        in_app: true,
      },
      {
        filename: '[native code]',
        abs_path: '[native code]',
        function: 'forEach',
        in_app: false,
      },
      {
        filename: 'app.js',
        abs_path: 'https://app.example.com/app.js',
        function: 'boom',
        lineno: 3,
        colno: 18,
        in_app: true,
      },
    ]
    expect(parseStack(stack)).toEqual(expected)
    // Firefox/Safari stacks carry no header: passing name/message changes nothing.
    const header = { type: 'Error', value: 'mario@example.com' }
    expect(parseStack(stack, header)).toEqual(expected)
  })
})
