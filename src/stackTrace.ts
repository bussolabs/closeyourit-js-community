// Parses `Error.stack` into Sentry-format frames (`stacktrace.frames`).
//
// Output order: from the oldest (bottom) to the most recent (top) —
// Sentry convention where `frames.last` is the crash point. The JS stack is
// newest-first, so it is reversed. Handles the V8/Chrome
// (`at fn (url:line:col)`) and Firefox/Safari (`fn@url:line:col`) formats.

export interface StackFrame {
  filename: string
  abs_path: string
  function?: string
  lineno?: number
  colno?: number
  in_app: boolean
}

// Defensive limit: very deep stacks do not bloat the payload.
const MAX_FRAMES = 50

/// Name and message of the error: V8/Node writes them at the top of the stack
/// (`Name: message`, possibly over several lines).
export interface StackHeader {
  type: string
  value: string
}

/// Extracts the Sentry frames (oldest-first) from a textual stack, or `[]` if missing.
export function parseStack(
  stack: string | undefined,
  header?: StackHeader,
): StackFrame[] {
  const frames: StackFrame[] = []
  for (const line of frameLines(stack, header)) {
    const parsed = parseLine(line)
    if (parsed) frames.push(parsed)
  }

  // Stack newest-first → Sentry oldest-first, crash last.
  frames.reverse()
  if (frames.length > MAX_FRAMES) return frames.slice(frames.length - MAX_FRAMES)
  return frames
}

/// Trimmed frame lines of the stack, newest-first. A stack with at least one
/// V8/Node line (`at …`) is a server stack: only those lines count, and any `@`
/// line is message text (an email, a scoped package name). A stack without V8
/// lines is Firefox/Safari and keeps every `@` line, as before.
export function frameLines(stack: string | undefined, header?: StackHeader): string[] {
  if (!stack) return []
  const text = header ? stripHeader(stack, header) : stack
  const lines = text
    .split('\n')
    .map((raw) => raw.trim())
    .filter((line) => line.length > 0)
  const v8 = lines.some((line) => line.startsWith('at '))
  return lines.filter((line) => (v8 ? line.startsWith('at ') : line.includes('@')))
}

// Drops `Name: message` (or `Name` alone, for an empty message) when the stack
// starts with it: covers server stacks without any frame line. Node internal
// errors carry their code between name and message (`Error [ERR_X]: …`).
function stripHeader(stack: string, header: StackHeader): string {
  if (!stack.startsWith(header.type)) return stack
  let rest = stack.slice(header.type.length)
  const code = rest.match(/^ \[[^\]\n]*\]/)
  if (code) rest = rest.slice(code[0].length)
  for (const tail of [`: ${header.value}`, '']) {
    if (!rest.startsWith(tail)) continue
    const next = rest.charAt(tail.length)
    if (next === '' || next === '\n' || next === '\r') return rest.slice(tail.length)
  }
  return stack
}

function parseLine(line: string): StackFrame | null {
  // V8/Chrome: "at fn (loc)" or "at loc".
  if (line.startsWith('at ')) {
    let rest = line.slice(3).trim()
    let fn: string | undefined
    const open = rest.indexOf('(')
    if (open !== -1 && rest.endsWith(')')) {
      fn = rest.slice(0, open).trim() || undefined
      rest = rest.slice(open + 1, -1).trim()
    }
    return frameFrom(rest, cleanFunction(fn))
  }

  // Firefox/Safari: "fn@loc" or "@loc".
  const at = line.lastIndexOf('@')
  if (at !== -1) {
    const fn = line.slice(0, at).trim() || undefined
    const loc = line.slice(at + 1).trim()
    return frameFrom(loc, cleanFunction(fn))
  }

  return null
}

function cleanFunction(fn: string | undefined): string | undefined {
  if (!fn) return undefined
  // Removes the uninformative V8 prefixes.
  const cleaned = fn.replace(/^(async|new)\s+/, '').trim()
  if (!cleaned || cleaned === '<anonymous>') return undefined
  return cleaned
}

function frameFrom(location: string, fn: string | undefined): StackFrame {
  const { url, line, col } = parseLocation(location)
  const frame: StackFrame = {
    filename: fileNameOf(url),
    abs_path: url,
    in_app: isInApp(url),
  }
  if (fn !== undefined) frame.function = fn
  if (line !== undefined) frame.lineno = line
  if (col !== undefined) frame.colno = col
  return frame
}

function parseLocation(loc: string): {
  url: string
  line?: number
  col?: number
} {
  const withColRow = loc.match(/^(.+):(\d+):(\d+)$/)
  if (withColRow) {
    return {
      url: withColRow[1]!,
      line: Number(withColRow[2]),
      col: Number(withColRow[3]),
    }
  }
  const withRow = loc.match(/^(.+):(\d+)$/)
  if (withRow) {
    return { url: withRow[1]!, line: Number(withRow[2]) }
  }
  return { url: loc }
}

function fileNameOf(url: string): string {
  const withoutQuery = url.split('?')[0]!.split('#')[0]!
  const segments = withoutQuery.split('/')
  const last = segments[segments.length - 1]
  return last && last.length > 0 ? last : url
}

function isInApp(url: string): boolean {
  if (!url) return false
  if (url === 'native' || url === '<anonymous>' || url === '[native code]') {
    return false
  }
  if (url.includes('node_modules')) return false
  return true
}
