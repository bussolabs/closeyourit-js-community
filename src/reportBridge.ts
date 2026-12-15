// A symbol on the explicitly supplied client crosses separate ESM/CJS/IIFE bundles.
// No listener or retained reference exists until the optional module opts in.
export const REPORT_OBSERVER = Symbol.for('closeyourit.local-report.observer.v1')
export type ReportObserver = (id: string | null) => void
export type ReportSource = { [REPORT_OBSERVER]?: ReportObserver }

export function acceptedReportId(body: object, originalId: unknown): string | null {
  try {
    const prototype = Object.getPrototypeOf(body)
    if (prototype !== null && prototype !== Object.prototype) return null
    // Accessors and custom serialization cannot attest the ID actually sent.
    if (
      Object.getOwnPropertyDescriptor(body, 'toJSON') ||
      Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON')
    )
      return null
    const id = Object.getOwnPropertyDescriptor(body, 'event_id')
    const exception = Object.getOwnPropertyDescriptor(body, 'exception')
    return typeof originalId === 'string' &&
      id?.value === originalId &&
      exception?.value
      ? originalId
      : null
  } catch {
    return null
  }
}

export function notifyReport(source: object, id: string | null): void {
  try {
    ;(source as ReportSource)[REPORT_OBSERVER]?.(id)
  } catch {
    // Reporting must never affect telemetry or client teardown.
  }
}
