// "Need help?" button for the sites of a project (CYRA-942). It ships as its own
// file (`dist/helpdesk.min.js`, `@bussolabs/closeyourit-js/helpdesk`), never inside
// the main bundle: a site that does not switch it on downloads nothing more.
//
// The form lives in a shadow root, so the page styles cannot break it and its
// styles cannot leak into the page. It posts one object to the public help desk
// endpoint with the DSN public key in the query, like the other browser channels.

import { scrubBoundedMessage } from './scrubber'
import { ensureReplaySession } from './session'

export type HelpdeskLang = 'en' | 'it'

export interface HelpdeskOptions {
  /// Address of the CloseYourIt server: your own installation or the hosted one.
  endpointUrl: string
  projectId: string
  /// DSN public key: not a secret, it can sit in the page.
  publicKey: string
  /// Texts language. Default: the page language (`<html lang>`), English otherwise.
  lang?: HelpdeskLang | undefined
  /// Side of the screen the button sits on. Default: right.
  position?: 'left' | 'right' | undefined
  /// Injectable fetch (tests). Default: the global one.
  fetchImpl?: typeof fetch | undefined
}

type Texts = [
  button: string,
  title: string,
  message: string,
  email: string,
  emailHint: string,
  send: string,
  sending: string,
  close: string,
  sent: string,
  invalid: string,
  tooMany: string,
  failed: string,
]

const TEXTS: Record<HelpdeskLang, Texts> = {
  en: [
    'Need help?',
    'Write to us',
    'Your message',
    'Your email',
    'Optional. We use it only to answer you.',
    'Send',
    'Sending…',
    'Close',
    'Thank you. Your request has been sent.',
    'Check the message and the email, then try again.',
    'Too many requests. Try again in a minute.',
    'The request could not be sent. Try again later.',
  ],
  it: [
    'Serve aiuto?',
    'Scrivici',
    'Il tuo messaggio',
    'La tua email',
    'Facoltativa. La usiamo solo per risponderti.',
    'Invia',
    'Invio in corso…',
    'Chiudi',
    'Grazie. La tua richiesta è stata inviata.',
    "Controlla il messaggio e l'email, poi riprova.",
    'Troppe richieste. Riprova fra un minuto.',
    'Non siamo riusciti a inviare la richiesta. Riprova più tardi.',
  ],
}

/// Same limit the server enforces on the message.
const MESSAGE_MAX_CHARS = 4000

const STYLES = `
:host{all:initial}
*{box-sizing:border-box;font-family:system-ui,sans-serif}
.wrap{position:fixed;bottom:16px;z-index:2147483000;display:flex;flex-direction:column;gap:8px}
.wrap.right{right:16px;align-items:flex-end}
.wrap.left{left:16px;align-items:flex-start}
.toggle,.send{cursor:pointer;border:0;border-radius:999px;background:#4f46e5;color:#fff;font-size:14px;font-weight:600;padding:10px 16px}
:focus-visible{outline:2px solid #4f46e5;outline-offset:2px}
.panel{width:min(340px,100vw - 32px);background:#fff;color:#18181b;border:1px solid #e4e4e7;border-radius:12px;padding:16px;box-shadow:0 12px 32px #0000002e}
.head{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
.title{font-size:15px;font-weight:600;margin:0}
.close{cursor:pointer;border:0;background:transparent;color:#71717a;font-size:13px;padding:4px}
label{display:block;font-size:12px;font-weight:500;margin:10px 0 4px}
textarea,input{width:100%;border:1px solid #d4d4d8;border-radius:8px;padding:8px 10px;font-size:14px;color:#18181b;background:#fff}
textarea{min-height:96px;resize:vertical}
.hint{font-size:11.5px;color:#71717a;margin:4px 0 0}
.trap{position:absolute;left:-9999px;width:1px;height:1px;opacity:0}
.send{border-radius:8px;width:100%;margin-top:12px}
:disabled{opacity:.6;cursor:default}
.status{font-size:12.5px;margin:10px 0 0;min-height:1em}
.error{color:#b91c1c}
.ok{color:#15803d}
@media (prefers-color-scheme:dark){
  .panel{background:#18181b;color:#f4f4f5;border-color:#3f3f46}
  textarea,input{background:#27272a;color:#f4f4f5;border-color:#3f3f46}
  .close,.hint{color:#a1a1aa}
  .error{color:#fca5a5}
  .ok{color:#86efac}
}
`

/// Adds the button to the page. Returns the function that removes it. Calling it
/// twice keeps one button: the second call replaces the first.
export function mountHelpdesk(options: HelpdeskOptions): () => void {
  if (typeof document === 'undefined') return () => {}
  if (!options.endpointUrl || !options.projectId || !options.publicKey) {
    console.warn('[closeyourit] Missing helpdesk settings')
    return () => {}
  }

  document
    .querySelectorAll('[data-closeyourit-helpdesk]')
    .forEach((node) => node.remove())

  const [
    button,
    title,
    messageLabel,
    emailLabel,
    emailHint,
    sendLabel,
    sending,
    closeLabel,
    sent,
    invalid,
    tooMany,
    failed,
  ] = TEXTS[resolveLang(options.lang)]
  const host = element('div', { 'data-closeyourit-helpdesk': '' })
  const root = host.attachShadow({ mode: 'open' })
  const wrap = element('div', {
    class: options.position === 'left' ? 'wrap left' : 'wrap right',
  })
  const panel = element('form', {
    class: 'panel',
    id: 'cyi-helpdesk-panel',
    hidden: '',
    novalidate: '',
    role: 'dialog',
    'aria-label': title,
  })

  const head = element('div', { class: 'head' })
  const close = element('button', { class: 'close', type: 'button' }, closeLabel)
  head.append(element('p', { class: 'title' }, title), close)

  const message = element('textarea', {
    id: 'cyi-helpdesk-message',
    name: 'message',
    required: '',
    maxlength: MESSAGE_MAX_CHARS,
  })
  const email = element('input', {
    id: 'cyi-helpdesk-email',
    type: 'email',
    name: 'email',
    autocomplete: 'email',
  })
  // Bots may fill this hidden field.
  const trap = element('input', {
    name: 'website',
    class: 'trap',
    tabindex: -1,
    autocomplete: 'off',
    'aria-hidden': 'true',
  })
  const send = element('button', { class: 'send', type: 'submit' }, sendLabel)
  const status = element('p', { class: 'status', role: 'status' })
  panel.append(
    head,
    element('label', { for: message.id }, messageLabel),
    message,
    element('label', { for: email.id }, emailLabel),
    email,
    element('p', { class: 'hint' }, emailHint),
    trap,
    send,
    status,
  )

  const toggle = element(
    'button',
    {
      class: 'toggle',
      type: 'button',
      'aria-expanded': 'false',
      'aria-controls': panel.id,
    },
    button,
  )

  const setOpen = (open: boolean): void => {
    panel.hidden = !open
    toggle.setAttribute('aria-expanded', String(open))
    const target = open ? message : toggle
    target.focus()
  }
  const setStatus = (text: string, kind: 'error' | 'ok' | '' = ''): void => {
    status.textContent = text
    status.className = ('status ' + kind).trim()
  }

  toggle.onclick = () => setOpen(!!panel.hidden)
  close.onclick = () => setOpen(false)
  panel.onkeydown = (event) => {
    if (event.key === 'Escape') setOpen(false)
  }

  panel.onsubmit = async (event) => {
    event.preventDefault()
    if (send.disabled) return
    if (message.value.length > MESSAGE_MAX_CHARS || !message.value.trim()) {
      setStatus(invalid, 'error')
      message.focus()
      return
    }

    send.disabled = true
    send.textContent = sending
    setStatus('')
    let outcome = 0
    try {
      const base = options.endpointUrl.replace(/\/+$/, '')
      const project = encodeURIComponent(options.projectId)
      const key = encodeURIComponent(options.publicKey)
      const response = await (options.fetchImpl || fetch)(
        `${base}/api/v1/projects/${project}/helpdesk_requests?sentry_key=${key}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: scrubBoundedMessage(message.value),
            email: email.value.trim() || undefined,
            page_url: location.origin + location.pathname,
            session_id: ensureReplaySession().id,
            website: trap.value,
          }),
        },
      )
      outcome = response.status
    } catch {
      // Network failures and missing fetch show the same retryable error.
    }
    send.disabled = false
    send.textContent = sendLabel
    if (outcome === 202) {
      panel.reset()
      setStatus(sent, 'ok')
    } else {
      setStatus(outcome === 422 ? invalid : outcome === 429 ? tooMany : failed, 'error')
    }
  }

  wrap.append(panel, toggle)
  root.append(element('style', {}, STYLES), wrap)
  document.body.append(host)

  return () => host.remove()
}

function resolveLang(lang: string | undefined): HelpdeskLang {
  if (lang === 'it' || lang === 'en') return lang
  return /^it/i.test(document.documentElement.lang) ? 'it' : 'en'
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string | number>,
  text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const key of Object.keys(attributes))
    node.setAttribute(key, String(attributes[key]))
  node.textContent = text
  return node
}

export function mountHelpdeskFromScript(
  script: HTMLOrSVGScriptElement | null,
): () => void {
  const { endpoint, projectId, publicKey, lang, position } = script
    ? script.dataset
    : {}
  if (!endpoint || !projectId || !publicKey) return () => {}
  return mountHelpdesk({
    endpointUrl: endpoint,
    projectId,
    publicKey,
    lang: resolveLang(lang),
    position: position === 'left' ? 'left' : 'right',
  })
}
