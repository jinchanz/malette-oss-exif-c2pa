import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { detectImageFormat, inspectImageMetadata as inspect, stripImageMetadata as strip } from 'malette-exif-cleaner'

const join = (...parts) => Buffer.concat(parts.map(part => Buffer.from(part)))
const be = n => [n >>> 24, n >>> 16, n >>> 8, n]
const le = n => be(n).reverse()
const short = n => [n >>> 8, n]

function tiff(little = true, comment = 'Stable Diffusion') {
  const word = n => little ? short(n).reverse() : short(n)
  const long = little ? le : be
  const header = join(little ? 'II' : 'MM', word(42), long(8))
  const sub = 8 + 6 + 5 * 12
  const gps = sub + 6 + 2 * 12
  let offset = gps + 6 + 6 * 12
  const extra = []
  function field(id, type, value) {
    const count = value.length / [0, 1, 1, 2, 4, 8, 0, 1][type]
    let bytes = join(value, Buffer.alloc(Math.max(0, 4 - value.length)))
    if (value.length > 4) {
      extra.push(bytes)
      bytes = long(offset)
      offset += value.length
    }
    return join(word(id), word(type), long(count), bytes)
  }
  const ifd = (...fields) => join(word(fields.length), ...fields, long(0))
  const rational = (...v) => join(...v.map(long))
  const root = ifd(field(0x10f, 2, 'Lab\0'), field(0x110, 2, 'Camera 7\0'),
    field(0x112, 3, word(6)), field(0x8769, 4, long(sub)), field(0x8825, 4, long(gps)))
  const details = ifd(field(0x9286, 7, 'ASCII\0\0\0' + comment + '\0'), field(0xa431, 2, 'SN12345\0'))
  const location = ifd(field(1, 2, 'S\0'), field(2, 5, rational(33, 1, 30, 1, 0, 1)),
    field(3, 2, 'W\0'), field(4, 5, rational(70, 1, 15, 1, 0, 1)),
    field(5, 1, [1]), field(6, 5, rational(25, 2)))
  return join(header, root, details, location, ...extra)
}

const marker = (id, data) => join([255, id], short(data.length + 2), data)
const scan = join(marker(218, [1, 1, 0, 0, 63, 0]), [63, 255, 217])
const app1 = b => marker(225, join('Exif\0\0', b))
const icc = Buffer.alloc(132)
icc.writeUInt32BE(icc.length)
icc.write('acsp', 36)
const jpegProfile = marker(226, join('ICC_PROFILE\0', [1, 1], icc))
function jpeg(...metadata) {
  const table = join([1], Buffer.alloc(16))
  return join([255, 216], marker(224, join('JFIF\0', [1, 1, 0, 0, 1, 0, 1, 0, 0])),
    ...metadata, marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(196, join([0], table, [16], table)), scan)
}

function chunk(type, data) {
  const bytes = join(type, data)
  let crc = -1
  for (const byte of bytes) {
    crc ^= byte
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return join(be(bytes.length - 4), bytes, be(~crc))
}
const signature = [137, 80, 78, 71, 13, 10, 26, 10]
const ihdr = chunk('IHDR', join(be(3), be(2), [8, 2, 0, 0, 0]))
const idat = chunk('IDAT', deflateSync(Buffer.alloc(20)))
const iend = chunk('IEND', [])
const png = (...metadata) => join(signature, ihdr, ...metadata, idat, iend)
const pngProfile = chunk('iCCP', join('RGB\0\0', deflateSync(icc)))

const riff = (type, data) => join(type, le(data.length), data, data.length % 2 ? [0] : [])
function webp(...chunks) {
  const body = join('WEBP', ...chunks)
  return join('RIFF', le(body.length), body)
}
const extended = flags => riff('VP8X', [flags, 0, 0, 0, 2, 0, 0, 1, 0, 0])
const lossless = riff('VP8L', [47, 2, 64, 0, 0, 7, 16, 17, 253, 15, 68, 68, 255, 3])
const webpProfile = riff('ICCP', icc)
const xmp = '<xmp>compositeWithTrainedAlgorithmicMedia</xmp>'
const fixtures = {
  jpeg: jpeg(jpegProfile, app1(tiff()), marker(225, xmp), marker(235, 'JP jumb c2pa'),
    marker(237, 'IPTC'), marker(254, 'Comment'), marker(226, 'Other'), marker(227, 'Other')),
  png: png(pngProfile, chunk('eXIf', tiff(false)), chunk('caBX', 'jumb'),
    chunk('tEXt', 'parameters\0sunset'), chunk('iTXt', 'XML:com.adobe.xmp\0\0\0\0\0' + xmp),
    chunk('tIME', [7, 232, 1, 2, 3, 4, 5])),
  webp: webp(extended(0x2c), webpProfile, lossless, riff('EXIF', tiff()),
    riff('XMP ', xmp), riff('C2PA', 'odd'), riff('JUMB', 'box'))
}

for (const [format, input] of Object.entries(fixtures)) {
  test(format + ' reads camera, EXIF, GPS and provenance in bounded views', () => {
    const padded = join([1], input, [2])
    const r = inspect(padded.subarray(1, -1))
    assert.equal(detectImageFormat(Uint8Array.from(input).buffer), format)
    assert.deepEqual([r.format, r.mime, r.byteLength, r.width, r.height, r.orientation],
      [format, 'image/' + format, input.length, 3, 2, 6])
    assert.ok(r.hasAiOrC2pa && r.hasGps && r.hasExif && r.hasIccProfile)
    assert.deepEqual(r.gps, { latitude: -33.5, longitude: -70.25, altitude: -12.5 })
    const metadata = Object.fromEntries(r.entries.map(e => [e.tag, e.value]))
    assert.equal(metadata.Make, 'Lab')
    assert.equal(metadata.Model, 'Camera 7')
    assert.equal(metadata.BodySerialNumber, 'SN12345')
    assert.equal(metadata.UserComment, 'Stable Diffusion')
    assert.ok(Object.values(metadata).some(v => String(v).includes(xmp)))
    assert.equal(r.segments.reduce((n, s) => n + s.length, 0), input.length)
  })

  for (const keep of [true, false]) {
    test(format + ' strips exactly the expected bytes with ICC ' + (keep ? 'kept' : 'removed'), () => {
      const original = Buffer.from(input)
      const { bytes, before, after, removedBytes, pixelStreamPreserved } =
        strip(input, keep ? undefined : { keepIccProfile: false })
      const expected = {
        jpeg: keep ? jpeg(jpegProfile) : jpeg(),
        png: keep ? png(pngProfile) : png(),
        webp: keep ? webp(extended(32), webpProfile, lossless) : webp(extended(0), lossless)
      }[format]
      assert.deepEqual(Buffer.from(bytes), expected)
      assert.deepEqual(input, original)
      assert.equal(pixelStreamPreserved, true)
      assert.equal(removedBytes, original.length - expected.length)
      assert.equal(before.removableBytes, removedBytes)
      if (keep) assert.equal(inspect(input).removableBytes, removedBytes)
      for (const flag of ['hasExif', 'hasGps', 'hasAiOrC2pa']) assert.equal(after[flag], false)
      assert.equal(after.hasIccProfile, keep)
      assert.equal(after.removableBytes, 0)
      assert.equal(after.gps, null)
      assert.equal(after.orientation, null)
      assert.equal(after.width, 3)
      assert.equal(after.height, 2)
      assert.deepEqual(strip(bytes.buffer).bytes, bytes)
      const pixels = { jpeg: scan, png: idat, webp: lossless }[format]
      assert.ok(input.includes(pixels) && Buffer.from(bytes).includes(pixels))
    })
  }

  test(format + ' inspects every truncated prefix and rejects incomplete containers', () => {
    for (let n = 0; n < input.length; n++) {
      const b = input.subarray(0, n)
      const r = inspect(b)
      assert.equal(r.byteLength, n)
      const message = r.format === 'unknown' ? 'UNSUPPORTED_IMAGE_FORMAT' : 'CORRUPT_' + format.toUpperCase() + '_STREAM'
      assert.throws(() => strip(b), { message })
    }
  })
}

test('AI markers in isolation, without a provenance container', () => {
  for (const name of ['Midjourney', 'Stable Diffusion', 'ComfyUI', 'AUTOMATIC1111', 'DALL-E',
    'Gemini', 'SynthID', 'c2pa', 'trainedAlgorithmicMedia', 'compositeWithTrainedAlgorithmicMedia']) {
    assert.ok(inspect(jpeg(app1(tiff(true, name)))).hasAiOrC2pa, name)
    assert.ok(inspect(webp(lossless, riff('XMP ', name))).hasAiOrC2pa, name)
  }
  for (const key of ['workflow', 'parameters', 'prompt']) {
    assert.ok(inspect(png(chunk('tEXt', key + '\0{}'))).hasAiOrC2pa)
  }
  for (const sample of [jpeg(marker(235, 'JP')), png(chunk('caBX', [])), webp(lossless, riff('JUMB', []))]) {
    assert.ok(inspect(sample).hasAiOrC2pa)
  }
  assert.equal(inspect(jpeg(app1(tiff(true, 'holiday')))).hasAiOrC2pa, false)
})

test('compressed PNG text handles stored, fixed and dynamic blocks and broken streams', () => {
  for (const options of [{ level: 0 }, { strategy: 4 }, { level: 9 }]) {
    const compressed = deflateSync('mountains and lakes '.repeat(500) + 'SynthID', options)
    for (const [type, prefix] of [['zTXt', 'Notes\0\0'], ['iTXt', 'XML:com.adobe.xmp\0\x01\0\0\0']]) {
      const sample = png(chunk(type, join(prefix, compressed)))
      assert.equal(inspect(sample).hasAiOrC2pa, true)
      assert.deepEqual(Buffer.from(strip(sample).bytes), png())
    }
  }
  assert.equal(inspect(png(chunk('zTXt', 'Notes\0\0x\x01garbage'))).hasAiOrC2pa, false)
})

test('handles invalid TIFF offsets, cyclic pointers and invalid container lengths', () => {
  for (const pointer of [8, 0xffffffff]) {
    const b = tiff()
    b.writeUInt32LE(pointer, 54)
    b.writeUInt32LE(pointer, 66)
    const input = jpeg(app1(b))
    assert.equal(inspect(input).gps, null)
    assert.deepEqual(Buffer.from(strip(input).bytes), jpeg())
  }
  for (const input of [join([255, 216], marker(254, 'bad'), [255, 217]),
    join([255, 216, 255, 225, 255, 255], scan), join(signature, ihdr, iend),
    join(signature, idat, iend), join(signature, ihdr, idat), webp(extended(0)),
    webp(riff('EXIF', [1]), riff('VP8L', [])), webp(riff('VP8X', [0]), lossless)]) {
    assert.doesNotThrow(() => inspect(input))
    assert.throws(() => strip(input), /^Error: CORRUPT_(JPEG|PNG|WEBP)_STREAM$/)
  }
  assert.equal(inspect(new ArrayBuffer(0)).format, 'unknown')
  assert.throws(() => strip(new Uint8Array([1, 2])), /UNSUPPORTED_IMAGE_FORMAT/)
})

test('simple WebP dimensions, feature bits, padding, animation and multi-scan preservation', () => {
  const lossy = riff('VP8 ', [48, 1, 0, 157, 1, 42, 3, 0, 2, 0, 1, 64, 38, 37, 164, 0, 3, 112, 0, 254, 253, 54, 104, 0])
  for (const stream of [lossy, lossless]) {
    const r = inspect(webp(stream))
    assert.deepEqual([r.width, r.height], [3, 2])
  }
  const anim = [riff('ANIM', Buffer.alloc(6)), riff('ANMF', join(Buffer.alloc(16), lossless))]
  const input = webp(extended(0x1e), webpProfile, ...anim, riff('XMP ', 'abc'))
  assert.deepEqual(Buffer.from(strip(input).bytes), webp(extended(0x32), webpProfile, ...anim))
  const scans = join(jpeg().subarray(0, -2), [255, 0, 255, 209], scan)
  assert.deepEqual(Buffer.from(strip(join(scans, 'trailer')).bytes), scans)
  const frames = png(...['pHYs', 'gAMA', 'cHRM', 'sRGB', 'PLTE', 'tRNS', 'acTL', 'fcTL', 'fdAT'].map(k => chunk(k, [1])))
  assert.deepEqual(Buffer.from(strip(frames).bytes), frames)
})

test('MIT package, file limits, documentation and repository hygiene', () => {
  const root = new URL('../', import.meta.url)
  const read = path => readFileSync(new URL(path, root), 'utf8')
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.name, 'malette-exif-cleaner')
  assert.equal(pkg.version, '0.1.0')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.engines.node, '>=20.0.0')
  assert.ok(!('dependencies' in pkg || 'devDependencies' in pkg))
  assert.match(read('LICENSE'), /^MIT License[\s\S]*Permission is hereby granted[\s\S]*THE SOFTWARE IS PROVIDED "AS IS"/)
  const files = []
  function walk(dir) {
    for (const item of readdirSync(new URL(dir, root), { withFileTypes: true })) {
      if (item.name === '.git' || item.name === 'node_modules') continue
      const path = dir + item.name
      if (item.isDirectory()) walk(path + '/')
      else files.push(path)
    }
  }
  walk('')
  const code = files.filter(path => /^(src|test)\//.test(path))
  assert.ok(code.length <= 5)
  assert.deepEqual(code.sort(), ['src/index.d.ts', 'src/index.js', 'test/demo.playwright.mjs', 'test/exif-cleaner.test.mjs'])
  const link = 'https://' + 'malette.app/exif-cleaner/'
  const allowed = ['README.md', 'SHOW-HN-DRAFT.md', 'demo/index.html']
  for (const path of allowed) assert.ok(read(path).includes(link), path)
  const forbidden = /\/(?:Users|home)\/|AK[I]A|LT[A]I|s[k]-|gh[p]_|PRIVATE\s+KEY/
  for (const path of files) {
    const content = read(path)
    assert.doesNotMatch(content, forbidden, path)
    if (!allowed.includes(path)) assert.ok(!content.includes(link), path)
  }
})
