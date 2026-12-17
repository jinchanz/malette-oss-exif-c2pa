import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { once } from 'node:events'
import { buffer } from 'node:stream/consumers'
import { serve } from '../scripts/serve-demo.mjs'
import { inspectImageMetadata } from 'malette-exif-cleaner'

// Bare ESM resolution walks the parent directories for node_modules/playwright.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
const timeout = 15_000
const server = serve(0)
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const errors = []
let browser, timer

async function check(viewport, colorScheme) {
  const page = await browser.newPage({ viewport, colorScheme, acceptDownloads: true })
  page.setDefaultTimeout(timeout)
  page.on('pageerror', err => errors.push(err.message))
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })
  page.on('response', response => { if (response.status() >= 400) errors.push(response.url()) })
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin === origin || url.protocol === 'data:') return route.continue()
    errors.push('External request ' + url.origin)
    return route.abort()
  })
  async function layout() {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0)
    assert.deepEqual(errors, [])
  }
  const badges = () => page.locator('#badges span').evaluateAll(nodes => nodes.map(n => n.dataset.present === 'true'))
  const theme = () => page.locator('html').getAttribute('data-theme')
  await page.goto(origin)
  await page.waitForSelector('#entries tr')
  assert.equal(await theme(), colorScheme)
  await page.click('#theme')
  assert.notEqual(await theme(), colorScheme)
  await page.click('#theme')
  const button = await page.locator('#strip').boundingBox()
  assert.ok(button.y + button.height <= viewport.height)
  await layout()

  for (const format of ['png', 'webp', 'jpeg']) {
    const sample = page.locator('[data-sample=' + format + ']')
    await sample.click()
    await page.waitForFunction(
      f => !document.body.dataset.loading && document.querySelector('#spec').textContent.startsWith(f),
      format.toUpperCase()
    )
    assert.equal(await sample.getAttribute('aria-pressed'), 'true')
    await page.locator('#picture').evaluate(img => img.decode())
    const initial = await badges()
    assert.deepEqual(initial.slice(0, 3), [format !== 'png', format === 'jpeg', format !== 'webp'])
    assert.ok(await page.locator('#segments .remove').count())
    if (format === 'jpeg') {
      assert.equal(initial[3], true)
      await page.fill('#filter', 'GPS')
      assert.equal(await page.locator('#entries tr').count(), 3)
      await page.locator('#entries button').first().click()
      assert.equal(await page.locator('#entries button').first().getAttribute('aria-expanded'), 'true')
      await page.fill('#filter', '')
    }
    const keep = colorScheme === 'light'
    await page.locator('#icc').click()
    await page.locator('#icc').setChecked(keep)
    await layout()
    await page.click('#strip')
    await page.waitForSelector('#download')
    await page.locator('#picture').evaluate(img => img.decode())
    assert.equal(await page.getAttribute('#picture', 'src'), await page.getAttribute('#download', 'href'))
    assert.deepEqual(await badges(), [false, false, false, keep && initial[3]])
    assert.match(await page.innerText('#savings'), /[\d,]+ B saved\s+✓ Pixel stream preserved/)
    assert.equal(await page.locator('#segments .remove').count(), 0)
    await layout()
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download')])
    const bytes = await buffer(await download.createReadStream())
    const clean = inspectImageMetadata(bytes)
    assert.equal(clean.format, format)
    assert.equal(clean.removableBytes, 0)
    assert.equal(clean.hasIccProfile, keep && initial[3])
    assert.equal(clean.hasExif || clean.hasGps || clean.hasAiOrC2pa, false)
    assert.deepEqual([clean.width, clean.height], [1008, 600])
    const name = 'local.' + format
    await page.setInputFiles('#file', { name, mimeType: clean.mime, buffer: bytes })
    await page.waitForFunction(n => document.querySelector('#name').textContent === n, name)
    await page.locator('#picture').evaluate(img => img.decode())
    assert.equal(await page.isVisible('#error'), false)
    if (format === 'webp') {
      await page.evaluate(async () => {
        const canvas = document.createElement('canvas')
        const blob = await new Promise(resolve => canvas.toBlob(resolve))
        const dataTransfer = new DataTransfer()
        dataTransfer.items.add(new File([blob], 'dropped.png', { type: 'image/png' }))
        window.dispatchEvent(new DragEvent('drop', { dataTransfer }))
      })
      await page.waitForFunction(() => document.querySelector('#name').textContent === 'dropped.png')
      await layout()
    }
  }
  await page.close()
  console.log(viewport.width + '×' + viewport.height, colorScheme, 'passed')
}

try {
  browser = await chromium.launch({
    timeout,
    channel: existsSync(chromium.executablePath()) ? undefined : 'chrome'
  })
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Browser checks exceeded 15 seconds')), timeout)
  })
  const checks = []
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    for (const scheme of ['light', 'dark']) checks.push(check(viewport, scheme))
  }
  await Promise.race([Promise.all(checks), deadline])
  assert.deepEqual(errors, [])
} finally {
  clearTimeout(timer)
  await browser?.close()
  server.close()
  server.closeAllConnections?.()
}
