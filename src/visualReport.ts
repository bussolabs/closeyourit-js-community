import { REPORT_OBSERVER } from './reportBridge'
import type { ReportSource } from './reportBridge'
import { collectReportDetails, renderReportPreview } from './reportSnapshot'
import type { ReportDetails } from './reportSnapshot'

export interface VisualReportOptions {
  enabled: boolean
  /** Optional SDK client. Only errors queued after mounting can be correlated. */
  client?: object
}

export interface VisualReportDraft {
  details: ReportDetails
  image: string
  description: string
  errorId: string | null
}

export interface VisualReportController {
  select(): void
  close(): void
  unmount(): void
  /** Returns a copy; callers own the lifetime of copies they retain. */
  getDraft(): VisualReportDraft | null
}

let mounted: VisualReportController | undefined
const noop = (): void => {}

export function mountVisualReport(
  options: VisualReportOptions,
): VisualReportController {
  const empty = { select: noop, close: noop, unmount: noop, getDraft: () => null }
  mounted?.unmount()
  if (typeof document === 'undefined' || !document.body || options?.enabled !== true)
    return empty
  const doc = document
  const win = doc.defaultView!
  const host = doc.createElement('div')
  host.setAttribute('data-closeyourit-visual-report', '')
  const root = host.attachShadow({ mode: 'open' })
  const style = doc.createElement('style')
  style.textContent = `
    :host { all: initial; }
    * { box-sizing: border-box; font: 14px system-ui; }
    button { cursor: pointer; padding: 10px; }
    .wrap { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; }
    .panel { background: white; color: black; padding: 16px; width: min(360px, 90vw); max-height: 80vh; overflow: auto; border: 2px solid #4338ca; }
    [hidden] { display: none !important; }
    img { max-width: 100%; max-height: 180px; object-fit: contain; }
    textarea { display: block; width: 100%; min-height: 80px; }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 120px; overflow: auto; }
    .shield { position: fixed; inset: 0; z-index: 2147483646; cursor: crosshair; }
    .highlight { position: fixed; pointer-events: none; outline: 3px solid #4338ca; }
  `
  const shield = doc.createElement('div')
  shield.className = 'shield'
  shield.hidden = true
  const highlight = doc.createElement('div')
  highlight.className = 'highlight'
  shield.append(highlight)
  const wrap = doc.createElement('div')
  wrap.className = 'wrap'
  const toggle = doc.createElement('button')
  toggle.type = 'button'
  toggle.textContent = 'Report an element'
  const panel = doc.createElement('section')
  panel.className = 'panel'
  panel.hidden = true
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', 'Local report draft')
  const status = doc.createElement('p')
  status.setAttribute('role', 'status')
  const closeButton = doc.createElement('button')
  closeButton.type = 'button'
  closeButton.textContent = 'Close and discard'
  const image = doc.createElement('img')
  image.alt = 'Redacted structural preview; original content is excluded'
  const details = doc.createElement('pre')
  const label = doc.createElement('label')
  label.textContent = 'Describe the problem (local only; do not enter secrets)'
  const description = doc.createElement('textarea')
  description.maxLength = 4000
  label.append(description)
  label.hidden = true
  panel.append(closeButton, status, image, details, label)
  wrap.append(panel, toggle)
  root.append(style, shield, wrap)
  doc.body.append(host)

  let draft: VisualReportDraft | null = null
  let lastErrorId: string | null = null
  let selecting = false
  let disposed = false
  let previousFocus: HTMLElement | null = null
  const source = options.client as ReportSource | undefined
  const insidePanel = (event: Event): boolean => event.composedPath().includes(wrap)
  const block = (event: Event): void => {
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  const targetAt = (event: MouseEvent): Element | null => {
    shield.style.pointerEvents = 'none'
    try {
      return doc.elementFromPoint(event.clientX, event.clientY)
    } finally {
      shield.style.pointerEvents = ''
    }
  }
  const move = (event: Event): void => {
    if (!selecting || insidePanel(event)) return
    block(event)
    const target = targetAt(event as MouseEvent)
    if (!target || target === host) {
      highlight.hidden = true
      return
    }
    const rect = target.getBoundingClientRect()
    highlight.hidden = false
    Object.assign(highlight.style, {
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    })
  }
  const suppress = (event: Event): void => {
    if (selecting && !insidePanel(event)) block(event)
  }
  const events = [
    'pointerdown',
    'pointerup',
    'mousedown',
    'mouseup',
    'touchstart',
    'touchend',
    'auxclick',
    'dblclick',
    'contextmenu',
  ]
  const stopSelection = (): void => {
    selecting = false
    shield.hidden = true
    highlight.hidden = true
    win.removeEventListener('pointermove', move, true)
    win.removeEventListener('click', click, true)
    for (const name of events) win.removeEventListener(name, suppress, true)
  }
  const clear = (): void => {
    draft = null
    lastErrorId = null
    description.value = ''
    image.removeAttribute('src')
    details.textContent = ''
    status.textContent = ''
    label.hidden = true
  }
  const close = (): void => {
    stopSelection()
    win.removeEventListener('keydown', key, true)
    clear()
    panel.hidden = true
    if (previousFocus?.isConnected) previousFocus.focus()
    previousFocus = null
  }
  const key = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      block(event)
      close()
    } else if (selecting && !insidePanel(event)) block(event)
  }
  const click = (event: MouseEvent): void => {
    if (!selecting || insidePanel(event)) return
    block(event)
    const target = targetAt(event)
    stopSelection()
    try {
      if (!target || target === host) throw new Error('target')
      const collected = collectReportDetails(target)
      const preview = renderReportPreview(collected, doc)
      draft = {
        details: collected,
        image: preview,
        description: '',
        errorId: lastErrorId,
      }
      image.src = preview
      details.textContent = JSON.stringify(
        { ...collected, errorId: lastErrorId },
        null,
        2,
      )
      label.hidden = false
      status.textContent =
        'Redacted structural preview. Draft held in memory only. Sending is not available.'
      description.focus()
    } catch {
      clear()
      status.textContent =
        'This element cannot be represented safely. No image was captured.'
      closeButton.focus()
    }
  }
  const select = (): void => {
    if (disposed || selecting) return
    previousFocus = doc.activeElement instanceof HTMLElement ? doc.activeElement : null
    draft = null
    description.value = ''
    image.removeAttribute('src')
    details.textContent = ''
    label.hidden = true
    panel.hidden = false
    shield.hidden = false
    selecting = true
    status.textContent = 'Select an element. Escape cancels. Content will be replaced.'
    win.addEventListener('keydown', key, true)
    win.addEventListener('pointermove', move, { capture: true, passive: false })
    win.addEventListener('click', click, { capture: true, passive: false })
    for (const name of events)
      win.addEventListener(name, suppress, { capture: true, passive: false })
    closeButton.focus()
  }
  const observer = (id: string | null): void => {
    if (id === null) close()
    else lastErrorId = id
  }
  if (source) source[REPORT_OBSERVER] = observer
  toggle.addEventListener('click', select)
  closeButton.addEventListener('click', close)
  description.addEventListener('input', () => {
    if (draft) draft.description = description.value.slice(0, 4000)
  })
  const controller: VisualReportController = {
    select,
    close,
    getDraft: () =>
      draft ? (JSON.parse(JSON.stringify(draft)) as VisualReportDraft) : null,
    unmount: () => {
      close()
      disposed = true
      if (source?.[REPORT_OBSERVER] === observer) delete source[REPORT_OBSERVER]
      host.remove()
      if (mounted === controller) mounted = undefined
    },
  }
  mounted = controller
  return controller
}
