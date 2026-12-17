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
  await page.goto(origin, { waitUntil: 'domcontentloaded' })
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
        canvas.width = canvas.height = 2
        const blob = await new Promise(resolve => canvas.toBlob(resolve))
        const raw = new Uint8Array(await blob.arrayBuffer())
        const enc = new TextEncoder()
        const be32 = n => [n >>> 24, n >>> 16, n >>> 8, n]
        function pngChunk(type, payload) {
          const body = new Uint8Array(4 + payload.length)
          body.set(enc.encode(type))
          body.set(payload, 4)
          let crc = -1
          for (const byte of body) {
            crc ^= byte
            for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
          }
          return new Uint8Array([...be32(payload.length), ...body, ...be32(~crc)])
        }
        // Collect ALL IDAT payloads so every APNG frame has a complete zlib image stream, and split frame 0 across 2 IDATs.
        const view = new DataView(raw.buffer)
        let cursor = 8, idatStart = -1
        const idatSlices = []
        while (cursor + 12 <= raw.length) {
          const len = view.getUint32(cursor)
          const kind = String.fromCharCode(...raw.subarray(cursor + 4, cursor + 8))
          if (kind === 'IDAT') {
            if (idatStart < 0) idatStart = cursor
            idatSlices.push(raw.subarray(cursor + 8, cursor + 8 + len))
          }
          cursor += 12 + len
        }
        const fullIdat = new Uint8Array(idatSlices.reduce((n, s) => n + s.length, 0))
        let off = 0
        for (const s of idatSlices) { fullIdat.set(s, off); off += s.length }
        const mid = fullIdat.length >>> 1
        const fctl = (seq, w, h) => pngChunk('fcTL', new Uint8Array([
          ...be32(seq), ...be32(w), ...be32(h), 0,0,0,0, 0,0,0,0, 0,1, 0,10, 0, 0
        ]))
        const parts = [
          raw.subarray(0, idatStart),
          pngChunk('acTL', new Uint8Array([...be32(260), 0, 0, 0, 0])),
          fctl(0, 2, 2),
          pngChunk('tEXt', enc.encode('Inspection limit\0spoofed')),
          pngChunk('IDAT', fullIdat.subarray(0, mid)),
          pngChunk('IDAT', fullIdat.subarray(mid))
        ]
        for (let i = 1; i < 260; i++) {
          parts.push(
            pngChunk('tEXt', enc.encode('k' + i + '\0v')),
            fctl(2 * i - 1, 2, 2),
            pngChunk('fdAT', new Uint8Array([...be32(2 * i), ...fullIdat]))
          )
        }
        parts.push(raw.subarray(raw.length - 12))
        const out = new Uint8Array(parts.reduce((n, a) => n + a.length, 0))
        let pos = 0
        for (const a of parts) { out.set(a, pos); pos += a.length }
        // Require WebCodecs ImageDecoder and decode every single APNG frame (0..259) to verify full stream validity.
        if (!('ImageDecoder' in window)) throw new Error('ImageDecoder unavailable')
        const dec = new ImageDecoder({ data: out.slice(), type: 'image/png' })
        for (let f = 0; f < 260; f++) {
          const { image } = await dec.decode({ frameIndex: f })
          image.close()
        }
        dec.close()
        const dataTransfer = new DataTransfer()
        dataTransfer.items.add(new File([out], 'dropped.png', { type: 'image/png' }))
        window.dispatchEvent(new DragEvent('drop', { dataTransfer }))
      })
      await page.waitForFunction(() => document.querySelector('#name').textContent === 'dropped.png')
      assert.equal(await page.locator('#entries tr').count(), 256)
      const lastCells = await page.locator('#entries tr').last().locator('td').allTextContents()
      assert.deepEqual(lastCells, ['Inspection limit', 'Text decoding budget reached', 'Limit'])
      await page.fill('#filter', 'GPS')
      assert.equal(await page.locator('#entries tr').count(), 1)
      assert.deepEqual(await page.locator('#entries tr').first().locator('td').allTextContents(),
        ['Inspection limit', 'Text decoding budget reached', 'Limit'])
      assert.equal(await page.isVisible('#empty'), true)
      await page.fill('#filter', '')
      assert.equal(await page.locator('#entries tr').count(), 256)
      assert.equal(await page.locator('#segments button').count(), 64)
      assert.equal(await page.locator('#segments button.mixed').count(), 1)
      assert.equal(await page.isVisible('#mixedKey'), true)
      const minSegWidth = await page.locator('#segments button').evaluateAll(nodes =>
        Math.min(...nodes.map(n => n.getBoundingClientRect().width)))
      assert.ok(minSegWidth >= 14)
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
