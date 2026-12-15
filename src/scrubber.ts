// Client-side PII redaction, before sending. Mirror of `CloseYourIt::Scrubber`
// (gem) and `Scrubber` (dart): recursively redacts the values whose **key**
// matches the denylist of sensitive fields.

import type { FilterParameter } from './types'
import { utf8Bytes } from './utf8'

// Rails sensitive_name?: short names are whole words, not fragments of mapping or span_id.
// Split camel case and acronym boundaries without backtracking over a long run of capitals.
function sensitiveName(key: string): boolean {
  return (
    /pass|secret|token|bearer|(?:api|private|access)[_-]?key|authorization|cookie|csrf|session|credit|iban|e[_-]?mail|phone|mobile|birth|credential|jwt|card(?:holder|num|no)|pin(?:code|number)|userpin/i.test(
      key,
    ) ||
    /(?:^|[^a-z])(?:pin|pan|card|cvv|dob|ssn|mail|auth|otp)(?:[^a-z]|$)/i.test(
      key.replace(/[a-z](?=[A-Z])|[A-Z](?=[A-Z][a-z])/g, '$& '),
    )
  )
}

// CYRA-1142: scan before the generic rules so a known credential keeps its type.
// The shared fixtures and Rails source revision are pinned in contracts/scrubbing.
const SCAN_LIMIT = 64 * 1024
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:)[^\s/@]+(?=@)/gi
const HOME_PATH =
  /(^|file:\/\/|[^\w.~/-])\/(?:Users|home)\/(?!Shared\/)[^/\s"'<>:()[\]{},;]+(?=\/)/g
const TYPED = /^\[FILTERED:[a-z0-9_]+\]$/
const AUTH_PREFIX = /^(?:bearer|token|basic|bot)[ \t]+/i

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
// The word boundary also matches after the prefixes in proxy-authorization and set-cookie.
// The separator also accepts `=` (superset of the backend, which wants `:` here):
// `Authorization=Bearer …` is the same credential written another way.
const HEADER_IN_TEXT =
  /\b((?:authorization|cookie|x-api-key|x-auth-token|x-forwarded-for|x-real-ip|true-client-ip|forwarded)[ \t]*[=:][ \t]*)(\r?\n[^\r\n]+|[^\r\n]*)/gi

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
const FIELD = /"((?:[\w.-]|\\+u[0-9a-fA-F]{4})+)(\\*)"\s*:\s*|([\w.-]+)(\s*[=:]\s*)?/g
const UNICODE_ESCAPES = /\\+u([0-9a-fA-F]{4})/g

// How far the reading of a quoted value goes (`QUOTED_VALUE_SCAN_MAX_BYTES` of the
// backend, counted here in UTF-16 code units): past it the value is considered open
// and redacted to the end of the text. Keeps the cost linear on a huge message.
const BLOCK_DEPTH: Record<string, number> = { '{': 1, '[': 1, '}': -1, ']': -1 }

// 3. Authentication scheme as the value of any sensitive key
// (`user_authorization: Bearer …`): the name is not a canonical header, but the value is a
// two-word credential and must be taken up to end of line for the same reason.
// 4. Assignment `sensitive_key=value` (or `:`): the key and the separator stay, the
// value stops at the first space, so the rest of the sentence stays readable. Like the
// backend's `INLINE_ASSIGNMENT`, the key may go on with dots (`token.value=…`). The
// value does NOT stop at `&`, `?` or `#` as the backend's does: a password can be
// made of symbols, so `token=a&plan=pro` loses `plan=pro` too — a declared
// protection beyond the backend (see the contract test).
// Consume each word once. A benign name must leave its value open for nested assignments.
const VALUE =
  /(?:bot|bearer|basic|digest|token|apikey|api-key|oauth|negotiate|ntlm|hmac)\b[^\r\n]*|\S+/iy

// 5. Authentication scheme quoted in prose, without a key in front
// (`request rejected with Bearer eyJ…`): scheme and credential become one
// placeholder. Not a backend rule; the dart SDK has it. Without a key the credential
// is recognized by its shape — at least 8 `token68` characters (RFC 7235, plus the
// `.` of a JWT) and at least one that is not a letter — so "the bearer of the news"
// stays readable. The `.` alone does not count: it is also a full stop. Only
// horizontal whitespace after the scheme, so it never swallows the next line.
const AUTH_CREDENTIAL =
  /\b(?:bearer|basic|digest|token|apikey|api-key|oauth|negotiate|ntlm|hmac)[ \t]+(?=[a-z\d._~+/=-]{8})[a-z.]*[\d_~+/=-][a-z\d._~+/=-]*/gi

// 6. Email address written in full (backend `EMAIL_IN_TEXT`). The top-level domain is
// never a systemd unit suffix (`getty@tty1.service` has the shape of an address) and is
// alphabetic, so `root@10.0.0.9` — a machine, not a person — stays readable.
const EMAIL_IN_TEXT =
  /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.(?!(?:service|socket|mount|timer|target|device|swap|path|slice|scope|automount)\b)[a-z]{2,24}\b/gi

export const FILTERED = '[FILTERED]'

// CYJS-86 — the NUL character (U+0000) is removed from every text that passes
// through here, as the Python SDK does: only U+0000, every occurrence, nothing else.
function stripNul(input: string): string {
  return input.replace(/\u0000/g, '')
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
  if (sensitiveName(key)) return true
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
  // Short-circuit giant strings before allocating an encoded copy. Each UTF-16
  // unit accounts for one to three UTF-8 bytes, including lone surrogates.
  if (
    input.length > SCAN_LIMIT ||
    (input.length * 3 > SCAN_LIMIT && utf8Bytes(input) > SCAN_LIMIT)
  )
    return '[FILTERED:scan_limit]'
  return scrubBoundedMessage(input)
}

// Internal entry for callers that already enforce a smaller hard limit.
// The helpdesk textarea accepts 4,000 UTF-16 units (at most 12,000 bytes).
export function scrubBoundedMessage(input: string): string {
  let text = stripNul(input)
    .replace(
      /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY-----.*?(?:-----END \1PRIVATE KEY-----|$)/gs,
      '[FILTERED:private_key]',
    )
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_\w{22,255})\b/g,
      '[FILTERED:github_token]',
    )
    .replace(
      /\bxox[abposr]-[A-Za-z0-9][A-Za-z0-9-]{8,}[A-Za-z0-9]/g,
      '[FILTERED:slack_token]',
    )
    .replace(
      /\bhttps:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+/g,
      '[FILTERED:slack_webhook]',
    )
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[FILTERED:aws_access_key]')
    .replace(/\bAIza[\w-]{35}(?![\w-])/g, '[FILTERED:google_api_key]')
    .replace(/\bsk-ant-[\w-]{20,}/g, '[FILTERED:anthropic_key]')
    .replace(
      /\bsk-(?:(?:proj|svcacct|admin)-[\w-]{20,}|[A-Za-z0-9]{32,}\b)/g,
      '[FILTERED:openai_key]',
    )
    .replace(/\bcyi_(?:[a-z]{1,2}_)?[A-Za-z0-9]{40}\b/g, '[FILTERED:closeyourit_token]')
    .replace(/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/g, '[FILTERED:jwt]')
    .replace(URL_PASSWORD, '$1[FILTERED:url_password]')
    .replace(HOME_PATH, '$1~')
    .replace(HEADER_IN_TEXT, (_, name, value) => name + hiddenValue(value))
  text = scrubFields(text).replace(AUTH_CREDENTIAL, FILTERED)
  return text.includes('@') ? text.replace(EMAIL_IN_TEXT, FILTERED) : text
}

// Shapes 1 and 4: the name and the separator stay, the value becomes the placeholder.
function hiddenValue(value: string): string {
  return TYPED.test(value.replace(AUTH_PREFIX, '').trimEnd()) ? value : FILTERED
}

// Shape 2: under a sensitive key the quoted value — text, block or list — becomes ONE
// placeholder between the quotes of its level. Under a benign key the reading resumes
// right after the key, so the secrets inside its block fall one by one and the rest
// stays readable. Numbers, booleans and null stay as they are.
function scrubFields(text: string): string {
  let out = ''
  let position = 0
  let match: RegExpExecArray | null
  FIELD.lastIndex = 0
  while ((match = FIELD.exec(text)) !== null) {
    if (!match[1] && !match[4]) continue
    const quote = match[1] ? match[2] + '"' : ''
    // The opening quote needs the backslashes of the closing one, all after
    // `position`: otherwise this is not a key, and the search resumes after it.
    const opening = match.index + 1 - quote.length
    if (quote && (opening < position || !text.startsWith(quote, opening))) {
      FIELD.lastIndex = match.index + 1
      continue
    }
    const keyEnd = FIELD.lastIndex
    out += text.slice(position, keyEnd)
    position = keyEnd
    if (!sensitiveName(match[3] || quotedKeyName(match[1]!))) continue
    // A quoted or structured assignment can contain spaces. Never stop halfway through it.
    let valueEnd = quotedValueEnd(text, keyEnd, quote || '"')
    if (!quote) {
      // Keep masking a suffix attached to a closing bracket, including a forged marker.
      VALUE.lastIndex = valueEnd || keyEnd
      if (VALUE.test(text)) valueEnd = VALUE.lastIndex
    }
    if (!valueEnd) continue
    const raw = text.slice(keyEnd, valueEnd)
    if (!quote) out += hiddenValue(raw)
    else if (
      raw.startsWith(quote) &&
      raw.endsWith(quote) &&
      TYPED.test(raw.slice(quote.length, -quote.length))
    )
      out += raw
    else out += quote + FILTERED + quote
    position = FIELD.lastIndex = valueEnd
  }
  return out + text.slice(position)
}

// The key name as whoever decodes the data reads it: a run of Unicode escapes is
// decoded as UTF-16, so a character outside the basic plane is a pair of escapes. A
// malformed escape stays a lone code unit, which no denylist token matches.
function quotedKeyName(raw: string): string {
  return raw.replace(UNICODE_ESCAPES, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  )
}

// End of the quoted value starting at [start], or `undefined` when no text, block or
// list starts there. Brackets count only outside strings, because a brace inside a
// text closes nothing. The quotes have quote.length - 1 backslashes in front (0
// in plain data, 1 when quoted inside a text, 3 one level below): at each level every
// backslash doubles and one is added, so a delimiter has that many backslashes plus a
// multiple of that doubling in front; any other count is a quote of the content. A
// value that never closes — the text was cut before the scrub — or that runs past
// the scan limit ends at the end of the text: a secret never leaks half-way.
function quotedValueEnd(
  text: string,
  start: number,
  quote: string,
): number | undefined {
  let open = text.startsWith(quote, start)
  if (!open && BLOCK_DEPTH[text[start]!] !== 1) return undefined
  const from = open ? start + quote.length : start
  const period = 2 * quote.length
  let depth = 0
  let backslashes = 0
  for (let index = from; index < text.length; index++) {
    const char = text[index]!
    if (char === '\\') {
      backslashes++
      continue
    }
    if (char === '"' && backslashes % period === quote.length - 1) {
      open = !open
    } else if (!open) {
      depth += BLOCK_DEPTH[char] || 0
    }
    if (!open && depth === 0) return index + 1
    backslashes = 0
  }
  return text.length
}
