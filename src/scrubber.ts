// Client-side PII redaction, before sending. Mirror of `CloseYourIt::Scrubber`
// (gem) and `Scrubber` (dart): recursively redacts the values whose **key**
// matches the denylist of sensitive fields.
//
// CYJS-78 — the denylist is aligned 1:1 with the backend PII authority
// (`Ingest::PiiScrubbing::SENSITIVE_KEY`), in the same order:
//   pass secret token bearer api_key apikey authorization cookie csrf session pin
//   credit card cvv pan iban e-mail phone telephone mobile dob birth ssn passport
// Substring matching favours over-redaction: `pin`/`pan` also hide `shipping`,
// `company` or `span_id`, the same choice as the backend and the other SDKs. The
// shared examples in `contracts/scrubbing/v1` lock it to the backend.

import type { FilterParameter } from './types'

// Single source of the key tokens: `SENSITIVE_KEY` (keys of structured data) and
// the free-text rules cannot diverge.
const KEY_TOKENS =
  'pass|secret|token|bearer|api[_-]?key|apikey|authorization|cookie|csrf|session|pin|credit|card|cvv|pan|iban|e[_-]?mail|phone|telephone|mobile|dob|birth|ssn|passport'

const SENSITIVE_KEY = new RegExp(KEY_TOKENS, 'i')

// CYJS-38 / CYJS-78 — the shapes in which a credential or a personal data ends up
// inside free text, in the same shape as the backend PII authority
// (`Ingest::PiiScrubbing#scrub_message`): the redaction keeps the sentence standing,
// replacing only the value. One pass per shape, in the backend order — the header
// takes the whole line, so it runs before the narrower shapes. On an already redacted
// text every pass changes nothing.

// 1. Header written in the text (`Authorization: Bearer …`, `Cookie: a=1; sid=…`).
// The value is taken up to END OF LINE, not up to the first space: an authentication
// scheme is made of two words and a cookie of several pairs separated by semicolons —
// stopping earlier left exactly the secret in clear (`[FILTERED] <token>`).
// If the line is empty after the separator the value is on the next line (a request
// dump wrapped onto a new line): that one must be taken, otherwise the header line
// would be redacted for nothing and the secret would stay whole one line below.
// Names aligned 1:1 with `PiiScrubbing::SENSITIVE_HEADER_NAMES`, sorted longest first
// so `proxy-authorization`/`set-cookie`/`x-forwarded-for` win over their suffix.
// The separator also accepts `=` (superset of the backend, which wants `:` here):
// `Authorization=Bearer …` is the same credential written another way.
const SENSITIVE_HEADER_NAMES = [
  'proxy-authorization',
  'authorization',
  'set-cookie',
  'cookie',
  'x-api-key',
  'x-auth-token',
  'x-forwarded-for',
  'x-real-ip',
  'true-client-ip',
  'forwarded',
]

const HEADER_IN_TEXT = new RegExp(
  `\\b(${SENSITIVE_HEADER_NAMES.join('|')})([ \\t]*[=:][ \\t]*)(?:[^\\r\\n]+|\\r?\\n[ \\t]*[^\\r\\n]+)?`,
  'gi',
)

// 2. Structured data quoted in the text (an object written to the console, a request
// body in a log line): `"password": "hunter2"`. Only the key is recognized here; the
// value is read by `quotedValueEnd`, because it can be a nested block or a list
// (`"token": {"value": "…"}`) that a regular expression cannot close. The backslashes
// before the quotes are the same data quoted inside another text
// (`{\"password\":\"hunter2\"}`): the opening quote must have as many as the closing
// one. The name may contain Unicode escapes (`to`, the `k` written as backslash-u-006b,
// `en` is `token` for whoever decodes the data). Same keys as the backend's `QUOTED_KEY`, but the match starts at
// the quote and the backslashes in front are counted afterwards, as the dart SDK
// does: a leading `\\*` would re-read a run of backslashes from every position in it.
const QUOTED_KEY = /"((?:[\w.-]|\\+u[0-9a-fA-F]{4})+)(\\*)"(\s*:\s*)/g
const UNICODE_ESCAPES = /(?:\\+u[0-9a-fA-F]{4})+/g
const UNICODE_ESCAPE_PREFIX = /\\+u/

// How far the reading of a quoted value goes (`QUOTED_VALUE_SCAN_MAX_BYTES` of the
// backend, counted here in UTF-16 code units): past it the value is considered open
// and redacted to the end of the text. Keeps the cost linear on a huge message.
const QUOTED_VALUE_SCAN_MAX = 64 * 1024
const BLOCK_DEPTH: Record<string, number> = { '{': 1, '[': 1, '}': -1, ']': -1 }

// 3. Authentication scheme as the value of any sensitive key
// (`user_authorization: Bearer …`): the name is not a canonical header, but the value is a
// two-word credential and must be taken up to end of line for the same reason.
const AUTH_SCHEMES =
  'bearer|basic|digest|token|apikey|api-key|oauth|negotiate|ntlm|hmac'

// 4. Assignment `sensitive_key=value` (or `:`): the key and the separator stay, the
// value stops at the first space, so the rest of the sentence stays readable. Like the
// backend's `INLINE_ASSIGNMENT`, the key may go on with dots (`token.value=…`). The
// value does NOT stop at `&`, `?` or `#` as the backend's does: a password can be
// made of symbols, so `token=a&plan=pro` loses `plan=pro` too — a declared
// protection beyond the backend (see the contract test).
const SENSITIVE_ASSIGNMENT = new RegExp(
  `((?:${KEY_TOKENS})[\\w.-]*)(\\s*[=:]\\s*)(?:(?:${AUTH_SCHEMES})\\b[^\\r\\n]*|\\S+)`,
  'gi',
)

// 5. Authentication scheme quoted in prose, without a key in front
// (`request rejected with Bearer eyJ…`): scheme and credential become one
// placeholder. Not a backend rule; the dart SDK has it. Without a key the credential
// is recognized by its shape — at least 8 `token68` characters (RFC 7235, plus the
// `.` of a JWT) and at least one that is not a letter — so "the bearer of the news"
// stays readable. The `.` alone does not count: it is also a full stop. Only
// horizontal whitespace after the scheme, so it never swallows the next line.
const CREDENTIAL_CHAR = '[A-Za-z0-9\\-._~+/=]'
const AUTH_CREDENTIAL = new RegExp(
  `\\b(?:${AUTH_SCHEMES})[ \\t]+(?=${CREDENTIAL_CHAR}{8,})${CREDENTIAL_CHAR}*[0-9\\-_~+/=]${CREDENTIAL_CHAR}*`,
  'gi',
)

// 6. Email address written in full (backend `EMAIL_IN_TEXT`). The top-level domain is
// never a systemd unit suffix (`getty@tty1.service` has the shape of an address) and is
// alphabetic, so `root@10.0.0.9` — a machine, not a person — stays readable.
const SYSTEMD_UNIT_SUFFIX =
  'service|socket|mount|timer|target|device|swap|path|slice|scope|automount'
const EMAIL_IN_TEXT = new RegExp(
  `\\b[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)*\\.(?!(?:${SYSTEMD_UNIT_SUFFIX})\\b)[a-z]{2,24}\\b`,
  'gi',
)

export const FILTERED = '[FILTERED]'

// CYJS-86 — the NUL character (U+0000) is removed from every text that passes
// through here, as the Python SDK does: only U+0000, every occurrence, nothing else.
const NUL = /\u0000/g

function stripNul(input: string): string {
  return input.includes('\u0000') ? input.replace(NUL, '') : input
}

// CYJS-85 — key normalization of the Ruby gem and the Python SDK: lowercase, then
// only letters and digits survive, so `customer_code`, `customer-code` and
// `CustomerCode` are the same name.
const NON_ALPHANUMERIC = /[^a-z0-9]/g

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(NON_ALPHANUMERIC, '')
}

/// `true` if the key is considered sensitive: the built-in denylist (partial
/// match, case-insensitive) or one of the configured [filterParameters]. A
/// string matches when its normalized form appears in the normalized key; a
/// RegExp is tested on the key as it is (Ruby/Python parity, CYJS-85).
export function isSensitiveKey(
  key: string,
  filterParameters: readonly FilterParameter[] = [],
): boolean {
  if (SENSITIVE_KEY.test(key)) return true
  if (filterParameters.length === 0) return false
  const normalized = normalizeKey(key)
  return filterParameters.some((parameter) => {
    if (parameter instanceof RegExp) {
      // A `g`/`y` RegExp keeps `lastIndex` between calls and would match every
      // other key: the state is reset before each test.
      parameter.lastIndex = 0
      return parameter.test(key)
    }
    // An entry made only of separators (`''`, `'_'`) would match every key.
    const token = normalizeKey(parameter)
    return token.length > 0 && normalized.includes(token)
  })
}

/// Deep copy of [value] with the sensitive values redacted. A matching key
/// (built-in denylist or [filterParameters]) redacts the whole value
/// (maps/lists too); nested Maps and Arrays are traversed. Cycles guarded.
/// Every string value loses the NUL character; keys and non-string values are
/// left as they are.
export function scrub<T>(
  value: T,
  filterParameters: readonly FilterParameter[] = [],
): T {
  return scrubValue(value, filterParameters, new WeakSet()) as T
}

function scrubValue(
  value: unknown,
  filterParameters: readonly FilterParameter[],
  seen: WeakSet<object>,
): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    return value.map((item) => scrubValue(item, filterParameters, seen))
  }
  if (value !== null && typeof value === 'object') {
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    const input = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(input)) {
      result[key] = isSensitiveKey(key, filterParameters)
        ? FILTERED
        : scrubValue(input[key], filterParameters, seen)
    }
    return result
  }
  if (typeof value === 'string') return stripNul(value)
  return value
}

/// Redacts the secrets and personal data inside a free-text message (e.g. an
/// exception's message, a log line or a console breadcrumb), before sending: the
/// access headers written out in full, the values of sensitive quoted keys, the
/// `sensitive_key=value` pairs, a credential quoted in prose and the email addresses.
///
/// Only the value is redacted, the name stays
/// (`Authorization: Bearer x` → `Authorization: [FILTERED]`,
/// `password=hunter2` → `password=[FILTERED]`): same shape as the backend, which is
/// the PII authority, so the redacted text is identical whichever SDK it comes from.
///
/// The NUL character is removed first, so a credential split by it
/// (`pass\u0000word=…`) is still recognized and redacted.
export function scrubMessage(input: string): string {
  let text = stripNul(input).replace(HEADER_IN_TEXT, keepName)
  text = scrubQuotedValues(text)
  text = text.replace(SENSITIVE_ASSIGNMENT, keepName)
  text = text.replace(AUTH_CREDENTIAL, FILTERED)
  // Without `@` there is no address: the long word runs are not read again.
  return text.includes('@') ? text.replace(EMAIL_IN_TEXT, FILTERED) : text
}

// Shapes 1 and 4: the name and the separator stay, the value becomes the placeholder.
function keepName(_match: string, name: string, separator: string): string {
  return `${name}${separator}${FILTERED}`
}

// Shape 2: under a sensitive key the quoted value — text, block or list — becomes ONE
// placeholder between the quotes of its level. Under a benign key the reading resumes
// right after the key, so the secrets inside its block fall one by one and the rest
// stays readable. Numbers, booleans and null stay as they are.
function scrubQuotedValues(text: string): string {
  if (!text.includes('"')) return text
  let out = ''
  let position = 0
  let match: RegExpExecArray | null
  QUOTED_KEY.lastIndex = 0
  while ((match = QUOTED_KEY.exec(text)) !== null) {
    const level = match[2]!.length
    const quote = `${'\\'.repeat(level)}"`
    // The opening quote needs the backslashes of the closing one, all after
    // `position`: otherwise this is not a key, and the search resumes after it.
    const opening = match.index - level
    if (opening < position || !text.startsWith(quote, opening)) {
      QUOTED_KEY.lastIndex = match.index + 1
      continue
    }
    const keyEnd = match.index + match[0].length
    out += text.slice(position, keyEnd)
    position = keyEnd
    if (!SENSITIVE_KEY.test(quotedKeyName(match[1]!))) continue
    const valueEnd = quotedValueEnd(text, keyEnd, level, quote)
    if (valueEnd === undefined) continue
    out += `${quote}${FILTERED}${quote}`
    position = valueEnd
    QUOTED_KEY.lastIndex = valueEnd
  }
  return out + text.slice(position)
}

// The key name as whoever decodes the data reads it: a run of Unicode escapes is
// decoded as UTF-16, so a character outside the basic plane is a pair of escapes. A
// malformed escape stays a lone code unit, which no denylist token matches.
function quotedKeyName(raw: string): string {
  return raw.replace(UNICODE_ESCAPES, (escapes) => {
    let decoded = ''
    for (const hex of escapes.split(UNICODE_ESCAPE_PREFIX).slice(1)) {
      decoded += String.fromCharCode(parseInt(hex, 16))
    }
    return decoded
  })
}

// End of the quoted value starting at [start], or `undefined` when no text, block or
// list starts there. Brackets count only outside strings, because a brace inside a
// text closes nothing. The quotes of this level have [level] backslashes in front (0
// in plain data, 1 when quoted inside a text, 3 one level below): at each level every
// backslash doubles and one is added, so a delimiter has [level] backslashes plus a
// multiple of that doubling in front; any other count is a quote of the content. A
// value that never closes — the text was cut before the scrub — or that runs past
// `QUOTED_VALUE_SCAN_MAX` ends at the end of the text: a secret never leaks half-way.
function quotedValueEnd(
  text: string,
  start: number,
  level: number,
  quote: string,
): number | undefined {
  let open = text.startsWith(quote, start)
  if (!open && BLOCK_DEPTH[text.charAt(start)] !== 1) return undefined
  const from = open ? start + quote.length : start
  const end = Math.min(text.length, from + QUOTED_VALUE_SCAN_MAX)
  const period = 2 * (level + 1)
  let depth = 0
  let backslashes = 0
  for (let index = from; index < end; index++) {
    const char = text.charAt(index)
    if (char === '\\') {
      backslashes++
      continue
    }
    if (char === '"' && backslashes % period === level) {
      open = !open
      if (!open && depth === 0) return index + 1
    } else if (!open) {
      depth += BLOCK_DEPTH[char] ?? 0
      if (depth === 0) return index + 1
    }
    backslashes = 0
  }
  return text.length
}
