// UUID v4 without dashes for `event_id`, and generator of the page `trace_id`.
// Uses `crypto.getRandomValues` when available, falling back to `Math.random`.

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  const source = globalThis.crypto
  if (source && typeof source.getRandomValues === 'function') {
    source.getRandomValues(bytes)
    return bytes
  }
  // Assignment to a Uint8Array truncates each sample to an unsigned byte.
  return bytes.map(() => Math.random() * 256)
}

/// Canonical UUID v4 (with dashes). Session-only callers need no formatting code.
export function uuidV4(): string {
  const hex = uuidV4NoDashes()
  return hex.replace(/(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
}

/// UUID v4 without dashes — the event_id format accepted by the ingest.
export function uuidV4NoDashes(): string {
  const bytes = randomBytes(16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/// W3C Trace Context span-id: 8 random bytes in hex (16 chars). It identifies
/// the single operation and is the `parent-id` of the propagated traceparent. Bit 0
/// of the first byte is forced to 1 so the span-id is never all-zero (a value
/// reserved/invalid per the standard), as `uuidV4` forces version and variant.
export function spanId(): string {
  const b = randomBytes(8)
  b[0] = b[0]! | 0x01
  let hex = ''
  for (let i = 0; i < 8; i++) hex += b[i]!.toString(16).padStart(2, '0')
  return hex
}
