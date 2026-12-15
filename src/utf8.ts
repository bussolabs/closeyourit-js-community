// Shared encoder (browser + Node ≥ 20): `TextEncoder().encode` counts the real
// UTF-8 bytes. Lazily cached on the first call; missing only in minimal environments.
let cachedEncoder: TextEncoder | undefined

/// UTF-8 bytes of [value] (not characters): the metric the server compares.
export function utf8Bytes(value: string): number {
  if (typeof TextEncoder === 'function') {
    cachedEncoder ??= new TextEncoder()
    return cachedEncoder.encode(value).length
  }
  return manualUtf8Bytes(value)
}

// Fallback without `TextEncoder`: sums the bytes per code point (`for…of` iterates
// by code point, so surrogate pairs count 4 bytes only once).
function manualUtf8Bytes(value: string): number {
  let bytes = 0
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp <= 0x7f) bytes += 1
    else if (cp <= 0x7ff) bytes += 2
    else if (cp <= 0xffff) bytes += 3
    else bytes += 4
  }
  return bytes
}
