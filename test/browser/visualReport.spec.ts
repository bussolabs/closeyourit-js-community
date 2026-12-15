import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type {
  VisualReportController,
  VisualReportOptions,
} from '../../src/visualReport'

declare global {
  interface Window {
    CloseYourIt: typeof import('../../src/index')
    CloseYourItVisualReport: {
      mount(options: VisualReportOptions): VisualReportController
    }
    report: VisualReportController
    actions: number
  }
}

async function fixture(page: Page): Promise<void> {
  await page.route('**/*', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }),
  )
  await page.goto('http://example.test/arbitrary-path-secret?token=cyi_secret#private')
  await page.setContent(`
    <style>
      #pay { position: absolute; left: 30px; top: 40px; width: 180px; height: 80px; background: rgb(20, 40, 60); }
      #pay::before { content: 'arbitrary-generated-secret'; }
      #area { position: absolute; top: 180px; left: 30px; width: 320px; height: 150px; }
      input, img, canvas { width: 70px; height: 30px; }
    </style>
    <button id="prior">Focus before selection</button>
    <form><button id="pay" name="arbitrary-name-secret" aria-label="arbitrary-accessible-secret" title="cyi_title-secret">arbitrary-text-secret</button></form>
    <div id="area" data-private="arbitrary-attribute-secret"><input type="password" value="arbitrary-password-secret"><img alt="arbitrary-alt-secret" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3Ctext%3Earbitrary-image-secret%3C/text%3E%3C/svg%3E"><canvas></canvas><span hidden>hidden-secret</span></div>
    <iframe style="position:absolute;left:30px;top:380px;width:180px;height:80px" srcdoc="private-frame-secret"></iframe>
  `)
  await page.evaluate(() => {
    window.actions = 0
    document
      .querySelector('#pay')!
      .addEventListener('pointerdown', () => window.actions++)
    document.querySelector('#pay')!.addEventListener('click', () => window.actions++)
    document.querySelector('form')!.addEventListener('submit', (event) => {
      event.preventDefault()
      window.actions++
    })
    const canvas = document.querySelector('canvas')!
    canvas.getContext('2d')!.fillText('arbitrary-canvas-secret', 0, 20)
  })
  await page.addScriptTag({ path: 'dist/visual-report.min.js' })
}

async function mount(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.report = window.CloseYourItVisualReport.mount({ enabled: true })
  })
}

test('import and disabled mounting have no UI or collection', async ({ page }) => {
  await fixture(page)
  expect(await page.locator('[data-closeyourit-visual-report]').count()).toBe(0)
  await page.evaluate(() => {
    window.report = window.CloseYourItVisualReport.mount({ enabled: false })
    window.report.select()
  })
  expect(await page.evaluate(() => window.report.getDraft())).toBeNull()
  expect(await page.locator('[data-closeyourit-visual-report]').count()).toBe(0)
})

test('selects and crops the button without pointer, click or submit side effects', async ({
  page,
}) => {
  await fixture(page)
  await mount(page)
  const requests: string[] = []
  page.on('request', (request) => requests.push(request.url()))
  await page.evaluate(() => window.report.select())
  await page.mouse.move(90, 75)
  await expect(page.locator('.highlight')).toBeVisible()
  await page.mouse.click(90, 75)
  const draft = await page.evaluate(() => window.report.getDraft())
  expect(draft!.details.path.length).toBeGreaterThan(0)
  expect(draft!.details.boxes[0].tag).toBe('button')
  expect(draft!.details.crop).toEqual({ x: 30, y: 40, width: 180, height: 80 })
  expect(await page.evaluate(() => window.actions)).toBe(0)
  expect(JSON.stringify(draft)).not.toMatch(/arbitrary|cyi_secret|private/)
  const size = await page
    .locator('img[alt^="Redacted"]')
    .evaluate((img: HTMLImageElement) => ({
      width: img.naturalWidth,
      height: img.naturalHeight,
    }))
  expect(size).toEqual({ width: 180, height: 80 })
  await page.locator('textarea').fill('Payment does not proceed')
  expect((await page.evaluate(() => window.report.getDraft()))!.description).toBe(
    'Payment does not proceed',
  )
  expect(requests).toEqual([])
})

test('original text, generated content, fields, images and canvas never change preview pixels', async ({
  page,
}) => {
  await fixture(page)
  await mount(page)
  const requests: string[] = []
  page.on('request', (request) => requests.push(request.url()))
  const capture = async () => {
    await page.evaluate(() => window.report.select())
    await page.mouse.click(340, 310)
    return page.evaluate(() => window.report.getDraft())
  }
  const before = await capture()
  expect(before).not.toBeNull()
  expect(JSON.stringify(before)).not.toMatch(/arbitrary|secret|private/)
  await page.evaluate(() => {
    window.report.close()
    document.querySelector('input')!.value = 'a-completely-different-password'
    document.querySelector('img')!.alt = 'different-image-description'
    document.querySelector('canvas')!.getContext('2d')!.fillRect(0, 0, 70, 30)
    document.querySelector('span')!.textContent = 'different-hidden-content'
  })
  const after = await capture()
  expect(after!.image).toBe(before!.image)
  expect(after!.details).toEqual(before!.details)
  expect(requests).toEqual([])
  await page.evaluate(() => window.report.close())
  await page.evaluate(() => window.report.select())
  await page.mouse.click(90, 75)
  const buttonBefore = await page.evaluate(() => window.report.getDraft())
  await page.evaluate(() => {
    window.report.close()
    document.querySelector('#pay')!.textContent = 'different text'
    const style = document.createElement('style')
    style.textContent = '#pay::before { content: "different generated secret"; }'
    document.head.append(style)
    window.report.select()
  })
  await page.mouse.click(90, 75)
  expect((await page.evaluate(() => window.report.getDraft()))!.image).toBe(
    buttonBefore!.image,
  )
})

test('Escape restores focus and interactions, remount removes previous listeners', async ({
  page,
}) => {
  await fixture(page)
  await mount(page)
  await page.locator('#prior').focus()
  await page.evaluate(() => window.report.select())
  await page.mouse.move(90, 75)
  await page.keyboard.press('Escape')
  expect(await page.evaluate(() => window.report.getDraft())).toBeNull()
  await expect(page.locator('#prior')).toBeFocused()
  await expect(page.locator('.shield')).toBeHidden()
  await page.locator('#pay').click()
  expect(await page.evaluate(() => window.actions)).toBe(3)
  await page.evaluate(() => window.report.select())
  await mount(page)
  expect(await page.locator('[data-closeyourit-visual-report]').count()).toBe(1)
  await page.evaluate(() => window.report.unmount())
  await page.locator('#pay').click()
  expect(await page.evaluate(() => window.actions)).toBe(6)
  expect(await page.locator('[data-closeyourit-visual-report]').count()).toBe(0)
})

test('opaque frames fail closed and produce no image', async ({ page }) => {
  await fixture(page)
  await mount(page)
  await page.evaluate(() => window.report.select())
  await page.mouse.click(90, 410)
  await expect(page.getByRole('status')).toContainText('cannot be represented safely')
  expect(await page.evaluate(() => window.report.getDraft())).toBeNull()
  expect(await page.locator('img[alt^="Redacted"]').getAttribute('src')).toBeNull()
})

test('correlates accepted errors across separate bundles and resets on reconfiguration', async ({
  page,
}) => {
  await fixture(page)
  await page.addScriptTag({ path: 'dist/closeyourit.min.js' })
  await page.evaluate(() => {
    window.fetch = async () => new Response('', { status: 200 })
    const client = window.CloseYourIt.init({
      endpointUrl: 'https://collector.test',
      projectId: 'p',
      publicKey: 'a'.repeat(32),
      autoInstall: false,
      beforeSend: (payload) => {
        if (payload.message === 'discard') return null
        return payload
      },
    })
    window.report = window.CloseYourItVisualReport.mount({ enabled: true, client })
    client.captureException(new Error('arbitrary-sensitive-error'))
    client.captureMessage('discard')
    client.captureMessage('unrelated message')
    window.report.select()
  })
  await page.mouse.click(90, 75)
  const draft = await page.evaluate(() => window.report.getDraft())
  expect(draft!.errorId).toMatch(/^[a-f0-9]{32}$/)
  expect(JSON.stringify(draft)).not.toContain('sensitive-error')
  await page.evaluate(() => {
    window.CloseYourIt.init({ endpointUrl: '', projectId: '', enabled: false })
  })
  expect(await page.evaluate(() => window.report.getDraft())).toBeNull()
})

test('rejects correlation for a rewritten error identifier', async ({ page }) => {
  await fixture(page)
  await page.addScriptTag({ path: 'dist/closeyourit.min.js' })
  await page.evaluate(() => {
    window.fetch = async () => new Response('', { status: 200 })
    const client = window.CloseYourIt.init({
      endpointUrl: 'https://collector.test',
      projectId: 'p',
      publicKey: 'a'.repeat(32),
      autoInstall: false,
      beforeSend: (payload) => ({
        ...payload,
        event_id: 'arbitrary-private-identifier',
      }),
    })
    window.report = window.CloseYourItVisualReport.mount({ enabled: true, client })
    client.captureException(new Error('rewritten'))
    window.report.select()
  })
  await page.mouse.click(90, 75)
  expect((await page.evaluate(() => window.report.getDraft()))!.errorId).toBeNull()
})
