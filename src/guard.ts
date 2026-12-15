// Single protection of the SDK's entry points (CYJS-83): the public commands,
// the logger, the timed sends and the page listeners all run their body
// through here, so an internal failure is absorbed and a neutral value (an
// empty list, a promise that settles anyway) reaches the host instead of an
// exception. Code of the APPLICATION (the body of `measure`, the callback of
// `withScope`/`runWithScope`) is never run inside a guard: its errors must
// reach the host intact.

/// Runs [body] and returns its value; any failure is handed to [onError]
/// (itself absorbed) and [fallback] is returned instead.
export function guard<T>(
  body: () => T,
  fallback: T,
  onError?: (error: unknown) => void,
): T {
  try {
    return body()
  } catch (error) {
    report(onError, error)
    return fallback
  }
}

/// Like [guard] for an asynchronous body: the returned promise always
/// fulfills, both when [body] throws synchronously and when its promise rejects.
export function guardAsync(
  body: () => Promise<unknown> | void,
  onError?: (error: unknown) => void,
): Promise<void> {
  return new Promise<unknown>((resolve) => resolve(body())).then(
    () => undefined,
    (error: unknown) => report(onError, error),
  )
}

/// Writes an absorbed failure on the console, only in debug mode: the same
/// line the client prints for its own captures.
export function debugAbsorbed(debug: unknown, what: string, error: unknown): void {
  if (debug !== true || typeof console === 'undefined') return
  // eslint-disable-next-line no-console
  console.debug('[closeyourit]', `${what} failed, absorbed`, error)
}

// A faulty error handler must not bring the failure back either.
function report(onError: ((error: unknown) => void) | undefined, error: unknown): void {
  try {
    onError?.(error)
  } catch {
    // Absorbed.
  }
}

// Only SDK operations belong here, never callbacks executing application code.
// Installing on the prototype shares one wrapper across instances and keeps their types.
export function guardMethods<T extends object>(
  prototype: T,
  fallbacks: Partial<Record<keyof T, () => unknown>>,
): void {
  for (const key of Object.keys(fallbacks) as (keyof T)[]) {
    const method = prototype[key] as (...args: unknown[]) => unknown
    const fallback = fallbacks[key]!
    Object.defineProperty(prototype, key, {
      configurable: true,
      writable: true,
      value: function (this: T, ...args: unknown[]): unknown {
        try {
          return method.apply(this, args)
        } catch {
          return fallback()
        }
      },
    })
  }
}

// Remember the application's outcome separately from setup and restoration.
// Even if restoration throws, or a runner retries, the callback runs only once.
export function runApplication<A extends unknown[], T>(
  fn: (...args: A) => T,
  run: (app: (...args: A) => T) => T,
  alone: () => T,
): T {
  let called = false
  let threw = false
  let outcome: unknown
  const tracked = (...args: A): T => {
    if (!called) {
      called = true
      try {
        outcome = fn(...args)
      } catch (error) {
        threw = true
        outcome = error
      }
    }
    if (threw) throw outcome
    return outcome as T
  }
  try {
    return run(tracked)
  } catch {
    if (threw) throw outcome
    return called ? (outcome as T) : alone()
  }
}
