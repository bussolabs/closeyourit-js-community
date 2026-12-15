import { describe, expect, it } from 'vitest'
import { FILTERED, isSensitiveKey, scrub, scrubMessage } from '../src/scrubber'

describe('isSensitiveKey', () => {
  it('recognizes the sensitive keys shared with gem/dart', () => {
    for (const key of [
      'password',
      'passwd',
      'secret',
      'token',
      'api_key',
      'apiKey',
      'authorization',
      'cookie',
      'csrf',
      'credit_card',
      'cvv',
      'ssn',
      'iban',
    ]) {
      expect(isSensitiveKey(key)).toBe(true)
    }
  })

  it('recognizes the backend personal data and session names (CYJS-78)', () => {
    for (const key of [
      'phone',
      'phoneNumber',
      'telephone',
      'mobile',
      'dob',
      'date_of_birth',
      'passport_number',
      'bearer',
      'session_id',
      'pin_code',
      'card_pan',
    ]) {
      expect(isSensitiveKey(key)).toBe(true)
    }
  })

  it('includes email (browser hardening)', () => {
    expect(isSensitiveKey('email')).toBe(true)
    expect(isSensitiveKey('e-mail')).toBe(true)
    expect(isSensitiveKey('e_mail')).toBe(true)
    expect(isSensitiveKey('userEmail')).toBe(true)
  })

  it('lets the non-sensitive keys through', () => {
    for (const key of ['id', 'name', 'order_id', 'count', 'status']) {
      expect(isSensitiveKey(key)).toBe(false)
    }
  })
})

describe('scrub', () => {
  it('redacts the values of the sensitive keys', () => {
    const result = scrub({ id: 1, password: 'hunter2', token: 'abc' })
    expect(result).toEqual({ id: 1, password: FILTERED, token: FILTERED })
  })

  it('traverses nested objects and arrays', () => {
    const result = scrub({
      user: { id: 1, authorization: 'Bearer x' },
      items: [{ card: '4242', qty: 2 }],
    })
    expect(result).toEqual({
      user: { id: 1, authorization: FILTERED },
      items: [{ card: FILTERED, qty: 2 }],
    })
  })

  it('redacts the whole value even if it is an object', () => {
    const result = scrub({ secret: { nested: 'x' } })
    expect(result).toEqual({ secret: FILTERED })
  })

  it('preserves primitives and null', () => {
    expect(scrub(42)).toBe(42)
    expect(scrub('hello')).toBe('hello')
    expect(scrub(null)).toBe(null)
  })

  it('handles circular references without looping', () => {
    const obj: Record<string, unknown> = { id: 1 }
    obj['self'] = obj
    const result = scrub(obj) as Record<string, unknown>
    expect(result['id']).toBe(1)
    expect(result['self']).toBe('[Circular]')
  })
})

describe('scrubMessage', () => {
  it('redacts the sensitive_key=value assignments', () => {
    expect(scrubMessage('login failed password=hunter2 for user')).toBe(
      `login failed password=${FILTERED} for user`,
    )
    expect(scrubMessage('token: abc123')).toBe(`token: ${FILTERED}`)
  })

  it('leaves a message without secrets untouched', () => {
    expect(scrubMessage('cache miss for key foo')).toBe('cache miss for key foo')
  })
})

// CYJS-86 — the NUL character (U+0000) is removed from the texts before sending,
// as the Python SDK does. Only U+0000: the other invisible characters stay.
describe('NUL character removal (CYJS-86)', () => {
  it('removes every NUL from a message', () => {
    expect(scrubMessage('order\u0000 42\u0000 failed\u0000')).toBe('order 42 failed')
    expect(scrubMessage('\u0000\u0000\u0000')).toBe('')
  })

  it('leaves plain and empty messages untouched', () => {
    expect(scrubMessage('cache miss for key foo')).toBe('cache miss for key foo')
    expect(scrubMessage('')).toBe('')
  })

  it('removes only U+0000, not the other control characters', () => {
    expect(scrubMessage('a\tb\u0001c\u001fd\u0000e')).toBe('a\tb\u0001c\u001fde')
  })

  it('removes NUL and redacts the credential, and a second pass changes nothing', () => {
    const once = scrubMessage('login failed\u0000 password=hunter2\u0000 for user')
    expect(once).toBe(`login failed password=${FILTERED} for user`)
    expect(scrubMessage(once)).toBe(once)
  })

  it('redacts a credential whose sensitive name is split by NUL', () => {
    for (const input of [
      'pass\u0000word=hunter2',
      'to\u0000ken: EXAMPLE_NOT_A_CREDENTIAL',
      'Author\u0000ization: Bearer EXAMPLE_NOT_A_CREDENTIAL',
    ]) {
      const redacted = scrubMessage(input)
      expect(redacted).toContain(FILTERED)
      expect(redacted).not.toContain('hunter2')
      expect(redacted).not.toContain('EXAMPLE_NOT_A_CREDENTIAL')
      expect(redacted).not.toContain('\u0000')
    }
  })

  it('removes NUL from string values inside nested objects and arrays', () => {
    const result = scrub({
      note: 'first\u0000 line',
      user: { name: 'Ada\u0000 Lovelace', tags: ['a\u0000', '', 'plain'] },
      items: [{ label: '\u0000x\u0000y\u0000', qty: 2 }],
    })
    expect(result).toEqual({
      note: 'first line',
      user: { name: 'Ada Lovelace', tags: ['a', '', 'plain'] },
      items: [{ label: 'xy', qty: 2 }],
    })
    expect(scrub(result)).toEqual(result)
  })

  it('leaves keys and non-string values as they are', () => {
    const result = scrub({
      'k\u0000ey': 'v\u0000',
      count: 3,
      ok: true,
      none: null,
      missing: undefined,
      big: 10n,
    }) as Record<string, unknown>
    expect(Object.keys(result)).toContain('k\u0000ey')
    expect(result['k\u0000ey']).toBe('v')
    expect(result['count']).toBe(3)
    expect(result['ok']).toBe(true)
    expect(result['none']).toBe(null)
    expect(result['missing']).toBe(undefined)
    expect(result['big']).toBe(10n)
  })

  it('still redacts sensitive keys and returns a copy without touching the input', () => {
    const input = { password: 'hunter\u00002', nested: { msg: 'a\u0000b' } }
    const result = scrub(input)
    expect(result).toEqual({ password: FILTERED, nested: { msg: 'ab' } })
    expect(input.nested.msg).toBe('a\u0000b')
    expect(result.nested).not.toBe(input.nested)
  })

  it('still guards cycles while removing NUL', () => {
    const obj: Record<string, unknown> = { text: 'x\u0000' }
    obj['self'] = obj
    const result = scrub(obj) as Record<string, unknown>
    expect(result['text']).toBe('x')
    expect(result['self']).toBe('[Circular]')
  })
})

// CYJS-38 — an access header written inside free text (the message of
// an exception, a log line with the `curl` that failed) only took away the
// scheme: `Authorization: Bearer …` became `[FILTERED] <value>`, i.e. the secret
// stayed in clear. Placeholders, never real credentials.
describe('scrubMessage — access headers in free text (CYJS-38)', () => {
  it('redacts the value after Bearer keeping the header name readable', () => {
    const redacted = scrubMessage('Authorization: Bearer EXAMPLE_NOT_A_CREDENTIAL')
    expect(redacted).toBe(`Authorization: ${FILTERED}`)
    expect(redacted).not.toContain('EXAMPLE_NOT_A_CREDENTIAL')
    expect(redacted).not.toContain('Bearer')
  })

  it('ignores case and spacing, and covers Basic as well as Bearer', () => {
    expect(scrubMessage('authorization:Bearer EXAMPLE_NOT_A_CREDENTIAL')).toBe(
      `authorization:${FILTERED}`,
    )
    expect(scrubMessage('AUTHORIZATION:   Basic EXAMPLE_NOT_A_CREDENTIAL')).toBe(
      `AUTHORIZATION:   ${FILTERED}`,
    )
  })

  it('also covers the equals-sign form', () => {
    const redacted = scrubMessage('Authorization=Bearer EXAMPLE_NOT_A_CREDENTIAL')
    expect(redacted).toBe(`Authorization=${FILTERED}`)
    expect(redacted).not.toContain('EXAMPLE_NOT_A_CREDENTIAL')
  })

  it('covers the other authentication and origin headers', () => {
    for (const line of [
      'Proxy-Authorization: Bearer EXAMPLE_NOT_A_CREDENTIAL',
      'Cookie: theme=dark; sid=EXAMPLE_NOT_A_CREDENTIAL',
      'Set-Cookie: sid=EXAMPLE_NOT_A_CREDENTIAL; HttpOnly',
      'X-Api-Key: EXAMPLE_NOT_A_CREDENTIAL',
      'X-Auth-Token: EXAMPLE_NOT_A_CREDENTIAL',
      'X-Forwarded-For: 203.0.113.7',
      'X-Real-IP: 203.0.113.7',
      'True-Client-IP: 203.0.113.7',
      'Forwarded: for=203.0.113.7',
    ]) {
      const redacted = scrubMessage(line)
      expect(redacted).toContain(FILTERED)
      expect(redacted).not.toContain('EXAMPLE_NOT_A_CREDENTIAL')
      expect(redacted).not.toContain('203.0.113.7')
    }
  })

  it('redacts the authentication scheme even under a non-canonical key', () => {
    // `user_authorization` is not a header name: without the scheme rule
    // the pair would stop at `Bearer` and leave the value in clear.
    const redacted = scrubMessage('user_authorization: Bearer EXAMPLE_NOT_A_CREDENTIAL')
    expect(redacted).not.toContain('EXAMPLE_NOT_A_CREDENTIAL')
    expect(redacted).toContain(FILTERED)
  })

  it('stops at end of line: the rest of the message stays readable', () => {
    const redacted = scrubMessage(
      'POST /api/v1/events failed\nAuthorization: Bearer EXAMPLE_NOT_A_CREDENTIAL\nresponse 401 Unauthorized',
    )
    expect(redacted).toBe(
      `POST /api/v1/events failed\nAuthorization: ${FILTERED}\nresponse 401 Unauthorized`,
    )
  })

  it('leaves untouched the prose that names authorization without carrying its value', () => {
    for (const message of [
      'authorization failed for user 42',
      'cache miss for key foo',
      'the cookie banner was dismissed',
    ]) {
      expect(scrubMessage(message)).toBe(message)
    }
  })

  it('is idempotent: passing an already redacted text again does not change it', () => {
    const once = scrubMessage('Authorization: Bearer EXAMPLE_NOT_A_CREDENTIAL')
    expect(scrubMessage(once)).toBe(once)
  })

  it('the structured header stays redacted by key, as before', () => {
    expect(
      scrub({ headers: { Authorization: 'Bearer EXAMPLE_NOT_A_CREDENTIAL' } }),
    ).toEqual({
      headers: { Authorization: FILTERED },
    })
  })
})

// CYJS-38 review finding: a request dump breaks the line after the header
// name. Stopping at end of line redacted the empty string and left the whole secret
// one line below — a regression compared with the previous rule, which did catch
// the value on the next line.
describe('scrubMessage — header with the value on the next line (CYJS-38)', () => {
  it('redacts the value that wrapped to the next line, with or without an authentication scheme', () => {
    for (const input of [
      'Authorization:\nEXAMPLE_NOT_A_CREDENTIAL',
      'Authorization:\nBearer EXAMPLE_NOT_A_CREDENTIAL',
      'Cookie:\n  sid=EXAMPLE_NOT_A_CREDENTIAL',
    ]) {
      const redacted = scrubMessage(input)
      expect(redacted).toContain(FILTERED)
      expect(redacted).not.toContain('EXAMPLE_NOT_A_CREDENTIAL')
    }
  })

  it('consumes only the value line: the rest of the message stays readable', () => {
    const redacted = scrubMessage(
      'request rejected\nAuthorization:\nBearer EXAMPLE_NOT_A_CREDENTIAL\nresponse 401 Unauthorized',
    )
    expect(redacted).not.toContain('EXAMPLE_NOT_A_CREDENTIAL')
    expect(redacted).toContain('request rejected')
    expect(redacted).toContain('response 401 Unauthorized')
  })

  it('a header without a value stays redacted as empty without eating the next line', () => {
    expect(scrubMessage('Authorization:\n\norder 42 created')).toBe(
      `Authorization:${FILTERED}\n\norder 42 created`,
    )
  })
})

// CYJS-85 — extra keys configured with `filterParameters`, same rule as the
// Ruby gem and the Python SDK.
describe('isSensitiveKey — filterParameters', () => {
  it('keeps the built-in denylist only when no list is given', () => {
    expect(isSensitiveKey('customer_code')).toBe(false)
    expect(isSensitiveKey('customer_code', [])).toBe(false)
    expect(isSensitiveKey('password', [])).toBe(true)
  })

  it('matches a string anywhere in the key', () => {
    expect(isSensitiveKey('customer_code', ['customer_code'])).toBe(true)
    expect(isSensitiveKey('billing_customer_code_v2', ['customer_code'])).toBe(true)
    expect(isSensitiveKey('order_id', ['customer_code'])).toBe(false)
  })

  it('ignores case and separators on both sides', () => {
    for (const key of [
      'CustomerCode',
      'customerCode',
      'customer-code',
      'CUSTOMER.CODE',
    ]) {
      expect(isSensitiveKey(key, ['customer_code'])).toBe(true)
    }
    expect(isSensitiveKey('customer_code', ['Customer-Code'])).toBe(true)
  })

  it('tests a RegExp on the key as it is', () => {
    expect(isSensitiveKey('internal_note', [/^internal/])).toBe(true)
    expect(isSensitiveKey('note_internal', [/^internal/])).toBe(false)
    // No normalization for patterns: case is the pattern's own choice.
    expect(isSensitiveKey('InternalNote', [/^internal/])).toBe(false)
    expect(isSensitiveKey('InternalNote', [/^internal/i])).toBe(true)
  })

  it('gives the same answer every time with a global or sticky RegExp', () => {
    for (const pattern of [/^internal/g, /internal/gy]) {
      const seen = [1, 2, 3, 4].map(() => isSensitiveKey('internal_note', [pattern]))
      expect(seen).toEqual([true, true, true, true])
    }
  })

  it('ignores an entry made only of separators instead of matching every key', () => {
    expect(isSensitiveKey('order_id', ['', '_', '-'])).toBe(false)
  })
})

describe('scrub — filterParameters', () => {
  it('redacts the configured keys at any depth and keeps the others readable', () => {
    const result = scrub(
      {
        customer_code: 'C-42',
        order: { CustomerCode: 'C-42', internal_note: 'vip', qty: 2 },
        items: [{ internalRef: 'x', sku: 'A1' }],
      },
      ['customer_code', /^internal/i],
    )
    expect(result).toEqual({
      customer_code: FILTERED,
      order: { CustomerCode: FILTERED, internal_note: FILTERED, qty: 2 },
      items: [{ internalRef: FILTERED, sku: 'A1' }],
    })
  })

  it('without a list the output is the same as before', () => {
    const input = { customer_code: 'C-42', password: 'x' }
    expect(scrub(input)).toEqual({ customer_code: 'C-42', password: FILTERED })
  })
})

// CYJS-78 — the shapes of the backend PII authority that the browser lacked: data
// quoted with its keys (an object written to the console), a credential quoted in
// prose and an email address. The shared examples are in scrubbingContract.test.ts.
describe('scrubMessage — quoted data, prose credentials and emails (CYJS-78)', () => {
  it('hides the whole value of a sensitive quoted key, nested blocks too', () => {
    const input = '{"user":"mario","password":"hunter2","card":{"pan":"4242"}}'
    expect(scrubMessage(input)).toBe(
      `{"user":"mario","password":"${FILTERED}","card":"${FILTERED}"}`,
    )
  })

  it('discards the entire text when a quoted value exceeds the scan budget', () => {
    const input = `{"token":"${'a'.repeat(70000)}"} tail`
    expect(scrubMessage(input)).toBe('[FILTERED:scan_limit]')
  })

  it('checks the scan boundary in UTF-8 bytes before stripping NULs', () => {
    const limit = '😀'.repeat(16384)
    expect(scrubMessage(limit)).toBe(limit)
    expect(scrubMessage(limit + 'x')).toBe('[FILTERED:scan_limit]')
    expect(scrubMessage(limit + '\0')).toBe('[FILTERED:scan_limit]')
    expect(scrubMessage('a'.repeat(65537))).toBe('[FILTERED:scan_limit]')
  })

  it('hides a credential quoted in a sentence', () => {
    const credential = ['example', 'payload2', 'signature'].join('.')
    expect(scrubMessage(`request rejected with Bearer ${credential}`)).toBe(
      `request rejected with ${FILTERED}`,
    )
  })

  it('leaves a sentence with an authentication word but no secret readable', () => {
    for (const message of [
      'The bearer of the news has arrived',
      'serve Basic required.',
      'invalid token for user 42',
    ]) {
      expect(scrubMessage(message)).toBe(message)
    }
  })

  it('hides an email address written in a message', () => {
    expect(scrubMessage('payment failed for customer anna.rossi@example.com')).toBe(
      `payment failed for customer ${FILTERED}`,
    )
  })

  it('is idempotent on every new shape', () => {
    for (const input of [
      '{"password":"hunter2","token":{"v":"x"}}',
      'request rejected with Bearer abcdefgh-123',
      'contact mario@example.com now',
    ]) {
      const once = scrubMessage(input)
      expect(scrubMessage(once)).toBe(once)
    }
  })
})

describe('typed redactions in free text', () => {
  it('keeps a single typed credential with each supported header scheme', () => {
    for (const scheme of ['Bearer', 'Token', 'Basic', 'Bot']) {
      const header = 'Authorization: ' + scheme + ' [FILTERED:github_token]'
      expect(scrubMessage(header)).toBe(header)
    }
  })

  it('does not trust surrounding data or an unterminated quoted marker', () => {
    expect(scrubMessage('Authorization: Bearer [FILTERED:jwt] extra')).toBe(
      'Authorization: [FILTERED]',
    )
    expect(scrubMessage('token=[FILTERED:jwt]&more')).toBe('token=[FILTERED]')
    expect(scrubMessage('{"token":"[FILTERED:jwt]')).toBe('{"token":"[FILTERED]"')
    expect(scrubMessage('{"token":"[FILTERED:jwt] extra"}')).toBe(
      '{"token":"[FILTERED]"}',
    )
  })

  it('hides a whole message when a recognizable credential crosses the byte limit', () => {
    const marker = 'ghp' + '_' + '0'.repeat(36)
    const prefix = ' '.repeat(65536 - marker.length)
    expect(scrubMessage(prefix + marker)).toBe(prefix + '[FILTERED:github_token]')
    expect(scrubMessage(prefix + marker + '!')).toBe('[FILTERED:scan_limit]')
  })
})

describe('field boundaries and nested assignments', () => {
  it('keeps diagnostic keys readable without losing inner credentials', () => {
    const input = 'span_id=123 mapping=ok url=/path?a=1&otp=1234&b=2'
    const result = 'span_id=123 mapping=ok url=/path?a=1&otp=[FILTERED]'
    expect(scrubMessage(input)).toBe(result)
    expect(scrubMessage(result)).toBe(result)
    expect(scrubMessage('auth: Bearer abc xyz')).toBe('auth: [FILTERED]')
    expect(scrubMessage('url=token=short')).toBe('url=token=[FILTERED]')
  })

  it('keeps project filters and recognizes word boundaries around digits', () => {
    expect(isSensitiveKey('mapping', ['mapping'])).toBe(true)
    expect(isSensitiveKey('companyPIN2')).toBe(true)
    expect(isSensitiveKey('otp2Code')).toBe(true)
    expect(isSensitiveKey('authoredBy')).toBe(false)
  })
})

it('does not expose a nested quoted value when hiding an enclosing assignment', () => {
  expect(scrubMessage('token={"password": "two words"} status=ok')).toBe(
    'token=[FILTERED] status=ok',
  )
  expect(scrubMessage('otp="two words" status=ok')).toBe('otp=[FILTERED] status=ok')
  expect(scrubMessage('password=[abc]suffix status=ok')).toBe(
    'password=[FILTERED] status=ok',
  )
})
