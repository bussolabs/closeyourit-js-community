import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildPageview } from '../src/pageviews'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function setReferrer(value: string): void {
  Object.defineProperty(document, 'referrer', { value, configurable: true })
}

beforeEach(() => {
  history.replaceState({}, '', '/')
  setReferrer('')
})

afterEach(() => {
  setReferrer('')
})

describe('buildPageview', () => {
  it('composes event_id, hostname, path and occurred_at from the location', () => {
    history.replaceState({}, '', '/articles/foo')
    const pv = buildPageview()

    expect(pv.event_id).toMatch(UUID_RE)
    expect(pv.hostname).toBe(location.hostname)
    expect(pv.path).toBe('/articles/foo')
    // occurred_at is a valid ISO8601 with a stable round-trip.
    expect(pv.occurred_at).toBe(new Date(pv.occurred_at).toISOString())
  })

  it('omits referrer when document.referrer is empty', () => {
    setReferrer('')
    expect(buildPageview()).not.toHaveProperty('referrer')
  })

  it('keeps only scheme and host of the referrer: the query never leaves the browser', () => {
    setReferrer('https://www.google.com/search?q=secret')
    const pv = buildPageview()

    expect(pv.referrer).toBe('https://www.google.com')
    expect(JSON.stringify(pv)).not.toContain('secret')
  })

  it('drops path and fragment of the referrer', () => {
    setReferrer('https://blog.example.com/posts/42/comments#reply-7')
    expect(buildPageview().referrer).toBe('https://blog.example.com')
  })

  it('drops userinfo of the referrer but keeps the port', () => {
    setReferrer(
      'https://alice:hunter2@intranet.example.com:8443/private/page?token=abc#top',
    )
    const pv = buildPageview()

    expect(pv.referrer).toBe('https://intranet.example.com:8443')
    const json = JSON.stringify(pv)
    for (const leak of ['alice', 'hunter2', 'private', 'token', 'abc', '#top']) {
      expect(json).not.toContain(leak)
    }
  })

  it('keeps the app name of an Android app referrer', () => {
    setReferrer('android-app://com.google.android.gm/')
    expect(buildPageview().referrer).toBe('android-app://com.google.android.gm')
  })

  it('omits an unparseable referrer, the pageview is still built', () => {
    setReferrer('not a url')
    const pv = buildPageview()

    expect(pv.event_id).toMatch(UUID_RE)
    expect(pv).not.toHaveProperty('referrer')
  })

  it('omits a referrer without a host', () => {
    setReferrer('about:blank')
    expect(buildPageview()).not.toHaveProperty('referrer')
  })

  it('extracts the 5 utm keys (source/medium/campaign/term/content), never the whole query', () => {
    history.replaceState(
      {},
      '',
      '/land?utm_source=newsletter&utm_medium=email&utm_campaign=launch&utm_term=shoes&utm_content=banner-a&gclid=abc&x=1',
    )
    const pv = buildPageview()

    expect(pv.utm_source).toBe('newsletter')
    expect(pv.utm_medium).toBe('email')
    expect(pv.utm_campaign).toBe('launch')
    expect(pv.utm_term).toBe('shoes')
    expect(pv.utm_content).toBe('banner-a')
    // The whole query does NOT travel: no foreign key in the payload.
    expect(JSON.stringify(pv)).not.toContain('gclid')
    expect(JSON.stringify(pv)).not.toContain('"x"')
  })

  it('omits the missing UTMs', () => {
    history.replaceState({}, '', '/no-utm?x=1')
    const pv = buildPageview()

    expect(pv).not.toHaveProperty('utm_source')
    expect(pv).not.toHaveProperty('utm_medium')
    expect(pv).not.toHaveProperty('utm_campaign')
    expect(pv).not.toHaveProperty('utm_term')
    expect(pv).not.toHaveProperty('utm_content')
  })

  it('includes screen_width from the current viewport', () => {
    const pv = buildPageview()
    expect(pv.screen_width).toBe(window.innerWidth)
    expect(typeof pv.screen_width).toBe('number')
  })

  it('the query string NEVER enters the path', () => {
    history.replaceState({}, '', '/pricing?utm_source=x&foo=bar')
    const pv = buildPageview()

    expect(pv.path).toBe('/pricing')
    expect(pv.path).not.toContain('?')
  })

  it('overrides.path forces the path (default location.pathname)', () => {
    history.replaceState({}, '', '/real')
    expect(buildPageview({ path: '/virtual' }).path).toBe('/virtual')
    expect(buildPageview().path).toBe('/real')
  })
})
