import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import vm from 'node:vm'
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
function makeIcc(size = 156) {
  const b = Buffer.alloc(size)
  b.writeUInt32BE(size)
  b[8] = 4; b[9] = 0x30
  b.write('mntrRGB XYZ ', 12)
  b.writeUInt16BE(2026, 24)
  b.writeUInt16BE(1, 26)
  b.writeUInt16BE(1, 28)
  b.write('acsp', 36)
  b.writeUInt32BE(0x0000f6d6, 68)
  b.writeUInt32BE(0x00010000, 72)
  b.writeUInt32BE(0x0000d32d, 76)
  b.writeUInt32BE(1, 128)
  b.write('desc', 132)
  b.writeUInt32BE(144, 136)
  b.writeUInt32BE(12, 140)
  b.write('desc', 144)
  return b
}
const icc = makeIcc()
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
  const frameHeader = Buffer.from([0, 0, 0, 0, 0, 0, 2, 0, 0, 1, 0, 0, 0, 0, 0, 0])
  const anim = [riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join(frameHeader, riff('ALPH', [0, 1, 2, 3, 4, 5, 6]), lossy))]
  const input = webp(extended(0x1e), webpProfile, ...anim, riff('XMP ', 'abc'))
  assert.deepEqual(Buffer.from(strip(input).bytes), webp(extended(0x32), webpProfile, ...anim))
  const table2c = join([1], Buffer.alloc(16))
  const scans = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(221, [0, 1]),
    marker(192, [8, 0, 2, 0, 16, 2, 1, 0x21, 0, 2, 0x11, 0]),
    marker(196, join([0], table2c, [16], table2c)),
    marker(218, [1, 1, 0, 0, 63, 0]), [63, 255, 0, 255, 208, 63],
    marker(218, [1, 2, 0, 0, 63, 0]), [63, 255, 217])
  assert.deepEqual(Buffer.from(strip(join(scans, 'trailer')).bytes), scans)
  const fctl = seq => chunk('fcTL', join(be(seq), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0]))
  const ancillary = Object.entries({ pHYs: 9, gAMA: 4, cHRM: 32, sRGB: 1, PLTE: 3, tRNS: 6 })
    .map(([k, len]) => chunk(k, Buffer.alloc(len, 1)))
  const frames = join(signature, ihdr, ...ancillary, chunk('acTL', join(be(2), be(0))),
    fctl(0), idat, fctl(1), chunk('fdAT', join(be(2), deflateSync(Buffer.alloc(20)))), iend)
  assert.deepEqual(Buffer.from(strip(join(frames.subarray(0, -12), chunk('tEXt', 'Comment\0apng'), iend)).bytes), frames)
  assert.deepEqual(Buffer.from(strip(png(chunk('gAMA', 'smuggled-secret'), chunk('pHYs', [1]), chunk('tRNS', [1]))).bytes), png())
  // Split IDAT across 1-byte chunks (including >4 KiB multi-thousand-chunk stream) validates cleanly in linear O(N) time/memory.
  const fullZlib = deflateSync(Buffer.alloc(20))
  const splitValidIdat = join(signature, ihdr,
    chunk('IDAT', fullZlib.subarray(0, 1)), chunk('IDAT', fullZlib.subarray(1, 2)), chunk('IDAT', fullZlib.subarray(2)),
    chunk('tEXt', 'Comment\0split'), iend)
  assert.deepEqual(Buffer.from(strip(splitValidIdat).bytes),
    join(signature, ihdr, chunk('IDAT', fullZlib.subarray(0, 1)), chunk('IDAT', fullZlib.subarray(1, 2)), chunk('IDAT', fullZlib.subarray(2)), iend))
  const stored4k = deflateSync(Buffer.alloc(4096), { level: 0 })
  const many1ByteIdats = Array.from(stored4k, byte => chunk('IDAT', [byte]))
  assert.deepEqual(Buffer.from(strip(join(signature, ihdr, ...many1ByteIdats, chunk('tEXt', 'Comment\0many'), iend)).bytes),
    join(signature, ihdr, ...many1ByteIdats, iend))
  // Large (>4 KiB) uncompressed stored-block (level: 0) PNG IDAT must succeed even though probe buffers only first 4 KiB.
  const largeStoredIdat = chunk('IDAT', deflateSync(Buffer.alloc(10_000), { level: 0 }))
  const largeStoredPng = join(signature, ihdr, chunk('tEXt', 'Comment\0stored'), largeStoredIdat, iend)
  assert.deepEqual(Buffer.from(strip(largeStoredPng).bytes), join(signature, ihdr, largeStoredIdat, iend))
  // 513-frame 1x1 grayscale APNG where each frame emits 2 bytes in block #1 followed by 31 empty blocks must stop at 1 block/frame and pass!
  const gray1x1Ihdr = chunk('IHDR', join(be(1), be(1), [8, 0, 0, 0, 0]))
  const twoByteThen31Empty = join([0x78, 0x01, 0, 2, 0, 0xfd, 0xff, 0, 128],
    ...Array.from({ length: 30 }, () => [0, 0, 0, 0xff, 0xff]),
    [1, 0, 0, 0xff, 0xff, 0, 0x82, 0, 0x81])
  const fctl1x1 = seq => chunk('fcTL', join(be(seq), be(1), be(1), be(0), be(0), short(1), short(10), [0, 0]))
  const apng513 = join(signature, gray1x1Ihdr, chunk('acTL', join(be(513), be(0))),
    fctl1x1(0), chunk('IDAT', twoByteThen31Empty),
    ...Array.from({ length: 512 }, (_, i) => join(
      fctl1x1(2 * i + 1), chunk('fdAT', join(be(2 * i + 2), twoByteThen31Empty))
    )), chunk('tEXt', 'Comment\0apng513'), iend)
  assert.equal(strip(apng513).after.removableBytes, 0)
  // Over-budget (>32 empty blocks) fdAT evaluated at the NEXT frame's fcTL emits Stream limit WITHOUT aborting trailing AI text / non-AI eXIf GPS!
  const empty33Zlib = join([0x78, 0x01],
    ...Array.from({ length: 33 }, () => [0, 0, 0, 0xff, 0xff]),
    [1, 2, 0, 0xfd, 0xff, 0, 128, 0, 0x82, 0, 0x81])
  const overProbeApng = join(signature, gray1x1Ihdr, chunk('acTL', join(be(3), be(0))),
    fctl1x1(0), chunk('IDAT', twoByteThen31Empty),
    fctl1x1(1), chunk('fdAT', join(be(2), empty33Zlib)),
    fctl1x1(3), chunk('fdAT', join(be(4), twoByteThen31Empty)),
    chunk('tEXt', 'Software\0ComfyUI'), chunk('eXIf', tiff(false, 'Mountain camera roll')), iend)
  const overProbeReport = inspect(overProbeApng)
  assert.equal(overProbeReport.hasAiOrC2pa, true)
  assert.ok(overProbeReport.entries.some(e => e.source === 'tEXt' && e.tag === 'Software' && e.value === 'ComfyUI'))
  assert.equal(overProbeReport.hasGps, true)
  assert.equal(overProbeReport.entries.some(e => e.source === 'Limit' && e.tag === 'Stream limit'), true)
  assert.throws(() => strip(overProbeApng), { message: 'CORRUPT_PNG_STREAM' })
  // Exact 32nd final block ending normally with only 1 byte must fail as corrupt WITHOUT falsely reporting Stream limit!
  const exact32OneByteZlib = join([0x78, 0x01],
    ...Array.from({ length: 31 }, () => [0, 0, 0, 0xff, 0xff]),
    [1, 1, 0, 0xfe, 0xff, 0, 0, 1, 0, 1])
  const exact32Report = inspect(join(signature, gray1x1Ihdr, chunk('IDAT', exact32OneByteZlib), iend))
  assert.equal(exact32Report.entries.some(e => e.tag === 'Stream limit'), false)
  assert.throws(() => strip(join(signature, gray1x1Ihdr, chunk('IDAT', exact32OneByteZlib), iend)), { message: 'CORRUPT_PNG_STREAM' })
  // RFC 1950 CINFO > 7 and LZ77 distance exceeding declared CINFO window (CINFO=0 -> 256 B window) must be rejected.
  assert.equal(inspect(png(chunk('zTXt', join('BadWindow\0\0', [0x88, 0x1c], deflateSync('SynthID').subarray(2))))).hasAiOrC2pa, false)
  const filler = String.fromCharCode(...Array.from({ length: 300 }, (_, i) => 33 + (i * 73 ^ (i >> 1)) % 90))
  const distOver256 = deflateSync('mountain-lake-prefix-' + filler + 'mountain-lake-prefix-SynthID')
  assert.equal(inspect(png(chunk('zTXt', join('FullWin\0\0', distOver256)))).hasAiOrC2pa, true)
  assert.equal(inspect(png(chunk('zTXt', join('SmallWin\0\0', [0x08, 0x1d], distOver256.subarray(2))))).hasAiOrC2pa, false)
  // Same-realm & cross-realm SharedArrayBuffer (including spoofed Symbol.toStringTag AND spoofed own .buffer property)
  // snapshot cleanly via intrinsic internal-slot getters; mutating shared memory inside options getter proves snapshot isolation!
  const srcPngWithIccAndText = png(pngProfile, chunk('tEXt', 'Software\0ComfyUI'))
  const makeSharedCase = kind => {
    if (kind === 'same') {
      const s = new SharedArrayBuffer(srcPngWithIccAndText.length)
      const v = new Uint8Array(s); v.set(srcPngWithIccAndText)
      return { input: v, backing: v }
    }
    if (kind === 'spoofBuffer') {
      const s = new SharedArrayBuffer(srcPngWithIccAndText.length)
      const v = new Uint8Array(s); v.set(srcPngWithIccAndText)
      const alias = new Uint8Array(s)
      Object.defineProperty(v, 'buffer', { value: new ArrayBuffer(v.byteLength) })
      return { input: v, backing: alias }
    }
    const cs = vm.runInNewContext('new SharedArrayBuffer(' + srcPngWithIccAndText.length + ')')
    Object.defineProperty(cs, Symbol.toStringTag, { value: 'ArrayBuffer' })
    const cv = new Uint8Array(cs); cv.set(srcPngWithIccAndText)
    if (kind === 'crossSab') return { input: cs, backing: cv }
    if (kind === 'crossView') return { input: cv, backing: cv }
    return { input: vm.runInNewContext('new Uint8Array(buf)', { buf: cs }), backing: cv }
  }
  for (const kind of ['same', 'spoofBuffer', 'crossSab', 'crossView', 'crossRealmU8']) {
    const { input: sharedInput, backing } = makeSharedCase(kind)
    assert.equal(detectImageFormat(sharedInput), 'png')
    const info = inspect(sharedInput)
    assert.equal(info.width, 3)
    assert.equal(info.hasAiOrC2pa, true)
    const sabStripped = strip(sharedInput, {
      get keepIccProfile() {
        backing.fill(0)
        return true
      }
    })
    assert.ok(sabStripped.bytes.buffer instanceof ArrayBuffer)
    assert.equal(sabStripped.after.hasIccProfile, true)
    assert.equal(sabStripped.after.hasAiOrC2pa, false)
    assert.deepEqual(Buffer.from(sabStripped.bytes), png(pngProfile))
  }
  // 512 pairwise-distinct 32-block split streams (1 split IDAT + 511 split fdAT frames = 16,384 exact probeBlocks on before, leaving 0 left)
  // prove verifiedStreams exact-copy isolation & probeBlocks boundary, while invalid split IDAT (filter=5) followed by valid split fdAT
  // proves fdatScratch never overwrites idatScratch!
  const make32BlockStreamWithFilter = (f, v) => join([0x78, 0x01],
    ...Array.from({ length: 31 }, () => [0, 0, 0, 0xff, 0xff]),
    [1, 2, 0, 0xfd, 0xff, f, v],
    be(((2 + 2 * f + v) << 16) | (1 + f + v)))
  const make32BlockStream = idx => make32BlockStreamWithFilter((idx >>> 8) & 3, idx & 255)
  const buildSplitApng = (frameCount, idatFilter = 0) => {
    const z0 = make32BlockStreamWithFilter(idatFilter, 0)
    const parts = [fctl1x1(0), chunk('IDAT', z0.subarray(0, 7)), chunk('IDAT', z0.subarray(7))]
    let seq = 1
    for (let i = 1; i < frameCount; i++) {
      const zi = make32BlockStream(i)
      parts.push(fctl1x1(seq++),
        chunk('fdAT', join(be(seq++), zi.subarray(0, 7))),
        chunk('fdAT', join(be(seq++), zi.subarray(7))))
    }
    return join(signature, gray1x1Ihdr, chunk('acTL', join(be(frameCount), be(0))), ...parts, iend)
  }
  const cleanSplit512 = buildSplitApng(512)
  assert.deepEqual(Buffer.from(strip(join(cleanSplit512.subarray(0, -12), chunk('tEXt', 'Comment\0split-apng'), iend)).bytes), cleanSplit512)
  assert.throws(() => strip(buildSplitApng(2, 5)), { message: 'CORRUPT_PNG_STREAM' })
  const overSplit513 = buildSplitApng(513)
  assert.equal(inspect(overSplit513).entries.some(e => e.source === 'Limit' && e.tag === 'Stream limit'), true)
  assert.throws(() => strip(overSplit513), { message: 'CORRUPT_PNG_STREAM' })
  // Differential RFC 1951 dynamic-Huffman + RFC 1950 Adler-32 proof: baseline decodes valid zTXt ('SynthID') and valid iCCP (icc),
  // while HLIT > 286, HDIST > 30, or incomplete distance tree flips both zTXt and iCCP to rejected!
  function makeDyn(payload, { hlit = 0, hdist = 0, distLen = 1 } = {}) {
    const bits = []
    const pushLsb = (v, n) => { for (let i = 0; i < n; i++) bits.push((v >>> i) & 1) }
    const pushMsb = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1) }
    const uniq = new Set(payload)
    for (let b = 0; uniq.size < 31; b++) uniq.add(b)
    const syms = [...[...uniq].sort((a, b) => a - b), 256]
    const symMap = new Map(syms.map((s, idx) => [s, idx]))
    const codeLenSym = { 0: 0, 1: 1, 2: 2, 5: 3 }
    const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]
    pushLsb(1, 1); pushLsb(2, 2); pushLsb(hlit, 5); pushLsb(hdist, 5); pushLsb(15, 4)
    for (const s of order) pushLsb(s in codeLenSym ? 2 : 0, 3)
    for (let i = 0; i < 257 + hlit; i++) pushMsb(symMap.has(i) ? codeLenSym[5] : codeLenSym[0], 2)
    for (let d = 0; d < 1 + hdist; d++) pushMsb(codeLenSym[d === 0 ? distLen : 0], 2)
    for (const byte of payload) pushMsb(symMap.get(byte), 5)
    pushMsb(symMap.get(256), 5)
    const byteLen = (bits.length + 7) >>> 3
    const packed = new Uint8Array(byteLen + 4)
    for (let i = 0; i < bits.length; i++) packed[i >>> 3] |= bits[i] << (i & 7)
    let s1 = 1, s2 = 0
    for (const byte of payload) { s1 = (s1 + byte) % 65521; s2 = (s2 + s1) % 65521 }
    const adler = ((s2 << 16) | s1) >>> 0
    packed[byteLen] = adler >>> 24; packed[byteLen + 1] = adler >>> 16; packed[byteLen + 2] = adler >>> 8; packed[byteLen + 3] = adler
    return join([0x78, 0x01], packed)
  }
  const synthBytes = Buffer.from('SynthID')
  assert.equal(inspect(png(chunk('zTXt', join('DynOk\0\0', makeDyn(synthBytes))))).hasAiOrC2pa, true)
  const validDynIccpPng = png(chunk('iCCP', join('DynIcc\0\0', makeDyn(icc))))
  const validDynIccpStripped = strip(validDynIccpPng, { keepIccProfile: true })
  assert.equal(validDynIccpStripped.before.hasIccProfile, true)
  assert.equal(validDynIccpStripped.after.hasIccProfile, true)
  for (const badOpts of [{ hlit: 30 }, { hdist: 30 }, { distLen: 2 }]) {
    assert.equal(inspect(png(chunk('zTXt', join('DynBad\0\0', makeDyn(synthBytes, badOpts))))).hasAiOrC2pa, false)
    const stripped = strip(png(chunk('iCCP', join('BadDeflate\0\0', makeDyn(icc, badOpts)))))
    assert.equal(stripped.before.hasIccProfile, false)
    assert.deepEqual(Buffer.from(stripped.bytes), png())
  }
})

test('P1-01 enforces whole-file PNG inflate byte/block/field budgets and segment caps', () => {
  // Per-field >256 KiB cap emits Inspection limit without shutting down subsequent fields within remaining file budget.
  const bigField = png(chunk('tEXt', 'Notes\0' + 'X'.repeat(300 * 1024)), chunk('tEXt', 'Software\0ComfyUI'))
  const bigReport = inspect(bigField)
  assert.equal(bigReport.hasAiOrC2pa, true)
  assert.equal(bigReport.entries.filter(e => e.source === 'Limit' && e.tag === 'Inspection limit').length, 1)
  // Exact 256 KiB Huffman stream reaching EOB at maxOut decodes cleanly without falsely reporting Inspection limit.
  const exact256k = png(chunk('zTXt', join('Exact\0\0', deflateSync('Z'.repeat(256 * 1024)))))
  const exact256kReport = inspect(exact256k)
  assert.equal(exact256kReport.entries.find(e => e.tag === 'Exact')?.value, 'Z'.repeat(1024))
  assert.equal(exact256kReport.entries.filter(e => e.source === 'Limit').length, 0)
  const nonExifApp1 = inspect(jpeg(marker(225, 'Exif\0XSynthID')))
  assert.equal(nonExifApp1.hasExif, false)
  assert.equal(nonExifApp1.hasAiOrC2pa, true)

  const bigCompressed = deflateSync('A'.repeat(200 * 1024))
  const manyCompressed = png(...Array.from({ length: 12 }, (_, i) => chunk('zTXt', join('Note' + i + '\0\0', bigCompressed))),
    chunk('tEXt', 'Prompt\0after budget'))
  const report = inspect(manyCompressed)
  assert.equal(report.hasAiOrC2pa, true)
  assert.equal(report.entries.filter(e => e.source === 'Limit' && e.tag === 'Inspection limit').length, 1)
  assert.deepEqual(Buffer.from(strip(manyCompressed).bytes), png())

  // Single zlib stream with 300 non-final stored DEFLATE blocks (BFINAL=0, BTYPE=00) + 1 final block + exact RFC 1950 Adler-32.
  const storedBlocks = join([0x78, 0x01],
    ...Array.from({ length: 300 }, () => [0x00, 1, 0, 254, 255, 0x41]),
    [0x01, 1, 0, 254, 255, 0x42, 0x18, 0x1c, 0x4c, 0x6f])
  const singleChunkBlockFlood = png(chunk('zTXt', join('Blocks\0\0', storedBlocks)))
  const t0 = performance.now()
  const floodReport = inspect(singleChunkBlockFlood)
  assert.ok(performance.now() - t0 < 1000)
  assert.equal(floodReport.entries.find(e => e.tag === 'Blocks').value, 'A'.repeat(256))
  assert.equal(floodReport.entries.filter(e => e.source === 'Limit' && e.tag === 'Inspection limit').length, 1)
  assert.deepEqual(Buffer.from(strip(singleChunkBlockFlood).bytes), png())

  // Single zlib stream of 300 empty fixed-Huffman blocks (0 output bytes, Adler-32 = 0x00010001).
  const emptyBits = []
  let acc = 0, accBits = 0
  for (let i = 0; i < 300; i++) {
    acc |= (0b0000000_01_0) << accBits
    accBits += 10
    while (accBits >= 8) { emptyBits.push(acc & 255); acc >>>= 8; accBits -= 8 }
  }
  acc |= 0b0000000_01_1 << accBits
  accBits += 10
  while (accBits > 0) { emptyBits.push(acc & 255); acc >>>= 8; accBits -= 8 }
  const zeroByteBlockFlood = png(chunk('zTXt', join('EmptyBlocks\0\0', [0x78, 0x01], emptyBits, [0, 1, 0, 1])),
    chunk('zTXt', join('After\0\0', deflateSync('SynthID'))))
  const zeroFloodReport = inspect(zeroByteBlockFlood)
  assert.equal(zeroFloodReport.hasAiOrC2pa, false)
  assert.equal(zeroFloodReport.entries.filter(e => e.source === 'Limit' && e.tag === 'Inspection limit').length, 1)

  // Repeated invalid iCCP chunks must NOT reset whole-file inflate budgets; over-budget iCCP fails closed when keepIccProfile=true.
  const bogusIccp = chunk('iCCP', join('Fake\0\0', storedBlocks))
  const iccpFlood = png(...Array.from({ length: 400 }, () => bogusIccp))
  const tIccp = performance.now()
  assert.equal(inspect(iccpFlood).entries.some(e => e.source === 'Limit' && e.tag === 'Profile limit'), true)
  assert.throws(() => strip(iccpFlood, { keepIccProfile: true }), { message: 'CORRUPT_PNG_STREAM' })
  assert.deepEqual(Buffer.from(strip(iccpFlood, { keepIccProfile: false }).bytes), png())
  assert.ok(performance.now() - tIccp < 1000)

  const shortBadIccp = chunk('iCCP', join('Fake\0\0', deflateSync('not-acsp')))
  assert.deepEqual(Buffer.from(strip(png(...Array.from({ length: 400 }, () => shortBadIccp))).bytes), png())

  const textFlood = png(...Array.from({ length: 300 }, (_, i) => chunk('tEXt', 'k' + i + '\0val')))
  const textReport = inspect(textFlood)
  assert.equal(textReport.entries.filter(e => e.source === 'Limit' && e.tag === 'Inspection limit').length, 1)
  assert.deepEqual(Buffer.from(strip(textFlood).bytes), png())

  // 900 KiB valid iCCP consumes 900 KiB of the shared 1 MiB budget.iccpBudget on before (leaving only 124 KiB);
  // after pass can ONLY succeed without CORRUPT_PNG_STREAM because budget.verifiedIccp avoids re-inflating!
  const largeValidIcc = makeIcc(900 * 1024)
  const pngWithLargeIcc = png(...Array.from({ length: 255 }, (_, i) => chunk('tEXt', 'f' + i + '\0v')),
    chunk('iCCP', join('BigICC\0\0', deflateSync(largeValidIcc))))
  const largeIccCleaned = strip(pngWithLargeIcc, { keepIccProfile: true })
  assert.equal(largeIccCleaned.before.hasIccProfile, true)
  assert.equal(largeIccCleaned.after.hasIccProfile, true)
  assert.equal(largeIccCleaned.after.entries.some(e => e.source === 'Limit'), false)

  // 256 text fields before valid iCCP still verifies iCCP via its singleton cap AND scans trailing eXIf GPS;
  // over-budget (>256-block) iCCP still scans trailing eXIf GPS, fails closed on keepIcc=true, and matches removableBytes on keepIcc=false!
  const validIccpAfter256 = png(...Array.from({ length: 256 }, (_, i) => chunk('tEXt', 'k' + i + '\0val')),
    pngProfile, chunk('sRGB', [0]), chunk('eXIf', tiff(false)))
  const validAfter256Report = inspect(validIccpAfter256)
  assert.equal(validAfter256Report.hasIccProfile, true)
  assert.equal(validAfter256Report.hasExif, true)
  assert.equal(validAfter256Report.hasGps, true)
  assert.deepEqual(Buffer.from(strip(validIccpAfter256, { keepIccProfile: true }).bytes), png(pngProfile))
  assert.deepEqual(Buffer.from(strip(validIccpAfter256, { keepIccProfile: false }).bytes), png())

  const overBudgetIccpAndGps = png(...Array.from({ length: 256 }, (_, i) => chunk('tEXt', 'k' + i + '\0val')),
    bogusIccp, chunk('sRGB', [0]), chunk('eXIf', tiff(false)))
  const fieldsIccpReport = inspect(overBudgetIccpAndGps)
  assert.equal(fieldsIccpReport.hasIccProfile, false)
  assert.equal(fieldsIccpReport.hasExif, true)
  assert.equal(fieldsIccpReport.hasGps, true)
  assert.equal(fieldsIccpReport.entries.filter(e => e.source === 'Limit' && e.tag === 'Inspection limit').length, 1)
  assert.equal(fieldsIccpReport.entries.filter(e => e.source === 'Limit' && e.tag === 'Profile limit').length, 1)
  assert.throws(() => strip(overBudgetIccpAndGps, { keepIccProfile: true }), { message: 'CORRUPT_PNG_STREAM' })
  const strippedOverBudget = strip(overBudgetIccpAndGps, { keepIccProfile: false })
  assert.equal(fieldsIccpReport.removableBytes, strippedOverBudget.removedBytes)
  assert.deepEqual(Buffer.from(strippedOverBudget.bytes), png())

  // Empty, 6-byte, or multi-block empty stored zlib iCCP after 256 text fields is deterministically proven invalid and preserves valid sRGB!
  const twoBlockEmptyZlibBadAdler = [0x78, 0x01, 0, 0, 0, 0xff, 0xff, 1, 0, 0, 0xff, 0xff, 0, 0, 0, 1]
  const twoBlockEmptyZlibOkAdler = [0x78, 0x01, 0, 0, 0, 0xff, 0xff, 1, 0, 0, 0xff, 0xff, 0, 1, 0, 1]
  for (const badZlibIccp of [
    chunk('iCCP', 'RGB\0\0'),
    chunk('iCCP', join('RGB\0\0', [0x78, 0x01, 0, 0, 0, 1])),
    chunk('iCCP', join('RGB\0\0', deflateSync(''))),
    chunk('iCCP', join('RGB\0\0', twoBlockEmptyZlibBadAdler)),
    chunk('iCCP', join('RGB\0\0', twoBlockEmptyZlibOkAdler))
  ]) {
    const afterBudget = png(...Array.from({ length: 256 }, (_, i) => chunk('tEXt', 'k' + i + '\0val')),
      badZlibIccp, chunk('sRGB', [0]))
    assert.deepEqual(Buffer.from(strip(afterBudget, { keepIccProfile: true }).bytes), png(chunk('sRGB', [0])))
    assert.deepEqual(Buffer.from(strip(afterBudget, { keepIccProfile: false }).bytes), png(chunk('sRGB', [0])))
  }

  // 513-entry IFD0 with GPS pointer at entry #513 detects GPS; >16,384 IFD entries emits Inspection limit notice.
  const gpsStart = 8 + 2 + 513 * 12 + 4
  const ifd513 = join('II', [42, 0], le(8), [1, 2],
    ...Array.from({ length: 512 }, (_, i) => join(le(0xc000 + i).slice(0, 2), [1, 0], le(1), le(1))),
    join([0x25, 0x88, 4, 0], le(1), le(gpsStart)), le(0),
    [1, 0], join([1, 0, 2, 0], le(2), 'N\0\0\0'), le(0))
  assert.equal(inspect(jpeg(app1(ifd513))).hasGps, true)
  const ifd20k = join('II', [42, 0], le(8), [0x20, 0x4e],
    ...Array.from({ length: 20_000 }, (_, i) => join(le(i + 1).slice(0, 2), [1, 0], le(1), le(1))), le(0))
  assert.equal(inspect(png(chunk('eXIf', ifd20k))).entries.some(e => e.source === 'Limit' && e.tag === 'Directory limit'), true)

  const overSegmented = png(...Array.from({ length: 16_390 }, () => chunk('tEXt', 'a\0b')))
  const overReport = inspect(overSegmented)
  assert.equal(overReport.segments.length, 16_385)
  assert.equal(overReport.entries.some(e => e.source === 'Limit' && e.tag === 'Inspection limit'), true)
  assert.equal(overReport.entries.some(e => e.source === 'Limit' && e.tag === 'Segment limit'), true)
  assert.throws(() => strip(overSegmented), { message: 'CORRUPT_PNG_STREAM' })

  // 4,094 non-text entries hit the 4,093 reported-entry cap and MUST record Entry limit while still flagging trailing AI COM.
  const entryFlood = jpeg(...Array.from({ length: 4094 }, () => marker(237, 'IPTC')), marker(254, 'SynthID'))
  const entryReport = inspect(entryFlood)
  assert.equal(entryReport.hasAiOrC2pa, true)
  assert.equal(entryReport.entries.length, 4094)
  assert.deepEqual(entryReport.entries.at(-1), {
    source: 'Limit', tag: 'Entry limit', value: 'Metadata entry cap (4,093) reached'
  })
  assert.deepEqual(Buffer.from(strip(entryFlood).bytes), jpeg())

  // Limit rows must NOT consume regular entry slots: 257 COM (256 entries + 1 Inspection limit) + 3,837 APP13 = exact 4,093 regular entries.
  const exact4093WithLimit = jpeg(...Array.from({ length: 257 }, () => marker(254, 'note')),
    ...Array.from({ length: 3837 }, () => marker(237, 'IPTC')))
  const exact4093Report = inspect(exact4093WithLimit)
  assert.equal(exact4093Report.entries.filter(e => e.source !== 'Limit').length, 4093)
  assert.equal(exact4093Report.entries.some(e => e.tag === 'Inspection limit'), true)
  assert.equal(exact4093Report.entries.some(e => e.tag === 'Entry limit'), false)
})

test('P1-02 strips JPEG APP0 JFIF/JFXX thumbnails, validates APP14 transform & multi-chunk/exact-stream ICC', () => {
  const rgbThumb = Buffer.alloc(3 * 4 * 4, 0xab)
  const jfifWithThumb = marker(224, join('JFIF\0', [1, 2, 1, 0, 72, 0, 72, 4, 4], rgbThumb))
  const cleanJfif = marker(224, join('JFIF\0', [1, 2, 1, 0, 72, 0, 72, 0, 0]))
  const jfxxThumb = marker(224, join('JFXX\0', [0x10], jpeg(app1(tiff()))))
  const vendorApp0 = marker(224, 'AVI1\0secret-vendor-payload')
  const fakeAdobeLong = marker(238, join('Adobe', Buffer.alloc(64, 0x42)))
  const fakeAdobe13 = marker(238, join('Adobe\0', [0, 100, 0, 0, 0, 0, 1]))
  const fakeAdobeTransform = marker(238, join('Adobe', [0, 100, 0, 0, 0, 0, 9]))
  const fakeJfifPrivate = marker(224, 'JFIF\0PRIVATE\0\0')
  const fakeJfifZeroDensity = marker(224, join('JFIF\0', [1, 1, 1, 0, 0, 0, 72, 0, 0]))
  const fakeJfifTruncThumb = marker(224, join('JFIF\0', [1, 2, 1, 0, 72, 0, 72, 4, 4]))
  const fakeAdobeVersion = marker(238, join('Adobe', [0, 99, 0, 0, 0, 0, 1]))
  const fakeAdobeFlags = marker(238, join('Adobe', [0, 100, 1, 2, 3, 4, 1]))
  const validAdobe = marker(238, join('Adobe', [0, 100, 0, 0, 0, 0, 2]))
  const table = join([1], Buffer.alloc(16))
  // Put all invalid APP0/APP14 segments BEFORE valid ones so deduplication cannot mask validation, and test 0xFF fill byte alignment.
  const raw = join([255, 216], fakeJfifPrivate, fakeJfifZeroDensity, fakeJfifTruncThumb,
    [255, 255, 224], short(jfifWithThumb.length - 2), jfifWithThumb.subarray(4),
    jfxxThumb, vendorApp0, fakeAdobeLong, fakeAdobe13, fakeAdobeTransform, fakeAdobeVersion, fakeAdobeFlags,
    [255, 255, 238], short(validAdobe.length - 2), validAdobe.subarray(4),
    marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(196, join([0], table, [16], table)), scan)
  const before = inspect(raw)
  assert.ok(before.entries.some(e => e.tag === 'JFIF thumbnail'))
  assert.ok(before.entries.some(e => e.tag === 'JFXX thumbnail'))
  const app0Pad = before.segments.find(s => s.type === 'APP0 padding')
  const app0Keep = before.segments.find(s => s.type === 'APP0' && s.action === 'KEEP')
  const app14Pad = before.segments.find(s => s.type === 'APP14 padding')
  const app14Keep = before.segments.find(s => s.type === 'APP14' && s.action === 'KEEP')
  assert.equal(app0Pad.length, 1)
  assert.equal(raw[app0Keep.offset], 255)
  assert.equal(raw[app0Keep.offset + 1], 224)
  assert.equal(app14Pad.length, 1)
  assert.deepEqual(raw.subarray(app14Keep.offset, app14Keep.offset + app14Keep.length), validAdobe)
  const expected = join([255, 216], cleanJfif, validAdobe,
    marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(196, join([0], table, [16], table)), scan)
  const res = strip(raw)
  assert.deepEqual(Buffer.from(res.bytes), expected)
  assert.equal(res.removedBytes, raw.length - expected.length)
  assert.equal(res.before.removableBytes, res.removedBytes)
  assert.equal(res.pixelStreamPreserved, true)
  assert.equal(res.after.removableBytes, 0)
  assert.ok(!Buffer.from(res.bytes).includes(rgbThumb))
  assert.deepEqual(Buffer.from(strip(res.bytes).bytes), expected)
  assert.deepEqual(Buffer.from(strip(jpeg(fakeJfifPrivate, fakeJfifZeroDensity, fakeAdobe13, fakeAdobeTransform, fakeAdobeVersion, fakeAdobeFlags)).bytes), jpeg())
  const bareJpegCore = join(marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]), marker(196, join([0], table, [16], table)), scan)
  assert.deepEqual(Buffer.from(strip(join([255, 216], fakeJfifPrivate, fakeJfifZeroDensity, fakeJfifTruncThumb, bareJpegCore)).bytes),
    join([255, 216], bareJpegCore))

  // Invalid PNG iCCP (bad ICC payload, truncated 128B ICC without tagCount, broken tag table, or illegal keyword) must NOT suppress valid sRGB.
  const icc128NoTagCount = makeIcc().subarray(0, 128)
  icc128NoTagCount.writeUInt32BE(128, 0)
  const iccBadTagTable = makeIcc(156)
  iccBadTagTable.writeUInt32BE(152, 136)
  const iccZeroLenTag = makeIcc(156)
  iccZeroLenTag.writeUInt32BE(0, 140)
  const iccZeroTags = makeIcc().subarray(0, 132)
  iccZeroTags.writeUInt32BE(132, 0)
  iccZeroTags.writeUInt32BE(0, 128)
  assert.deepEqual(Buffer.from(strip(jpeg(marker(226, join('ICC_PROFILE\0', [1, 1], icc128NoTagCount)))).bytes), jpeg())
  assert.deepEqual(Buffer.from(strip(jpeg(marker(226, join('ICC_PROFILE\0', [1, 1], iccZeroLenTag)))).bytes), jpeg())
  assert.deepEqual(Buffer.from(strip(webp(extended(0x20), riff('ICCP', icc128NoTagCount), lossless)).bytes), webp(extended(0), lossless))
  assert.deepEqual(Buffer.from(strip(webp(extended(0x20), riff('ICCP', iccZeroLenTag), lossless)).bytes), webp(extended(0), lossless))
  const grayIcc = makeIcc()
  grayIcc.write('GRAY', 16)
  const badIntentIcc = makeIcc()
  badIntentIcc.writeUInt32BE(0xffffffff, 64)
  const badVersionIcc = makeIcc()
  badVersionIcc[8] = 0
  const badFeb31Icc = makeIcc()
  badFeb31Icc.writeUInt16BE(2025, 24)
  badFeb31Icc.writeUInt16BE(2, 26)
  badFeb31Icc.writeUInt16BE(31, 28)
  const nonD50Icc = makeIcc()
  nonD50Icc.writeUInt32BE(1, 68)
  nonD50Icc.writeUInt32BE(1, 72)
  nonD50Icc.writeUInt32BE(1, 76)
  const reservedFlagIcc = makeIcc()
  reservedFlagIcc[46] = 0x80
  const reservedAttrIcc = makeIcc()
  reservedAttrIcc[63] = 0x10
  const zeroDateIcc = makeIcc()
  zeroDateIcc.fill(0, 24, 36)
  const unalignedV4SizeIcc = makeIcc(157)
  const partialOverlapIcc = makeIcc(176)
  partialOverlapIcc.writeUInt32BE(2, 128)
  partialOverlapIcc.write('desc', 132)
  partialOverlapIcc.writeUInt32BE(156, 136)
  partialOverlapIcc.writeUInt32BE(16, 140)
  partialOverlapIcc.write('cprt', 144)
  partialOverlapIcc.writeUInt32BE(160, 148)
  partialOverlapIcc.writeUInt32BE(16, 152)
  const sharedTagIcc = makeIcc(176)
  sharedTagIcc.writeUInt32BE(2, 128)
  sharedTagIcc.write('desc', 132)
  sharedTagIcc.writeUInt32BE(156, 136)
  sharedTagIcc.writeUInt32BE(16, 140)
  sharedTagIcc.write('cprt', 144)
  sharedTagIcc.writeUInt32BE(156, 148)
  sharedTagIcc.writeUInt32BE(16, 152)
  assert.equal(inspect(png(chunk('iCCP', join('Shared\0\0', deflateSync(sharedTagIcc))))).hasIccProfile, true)
  // Valid >1024-tag ICC profile (1,100 unique tags sharing 1 payload via TypedArray sort) is preserved without artificial 1024 cap!
  const icc1100Size = 132 + 1100 * 12 + 16
  const icc1100 = makeIcc(icc1100Size)
  icc1100.writeUInt32BE(1100, 128)
  for (let i = 0; i < 1100; i++) {
    const tag = 't' + i.toString(36).padStart(3, '0')
    icc1100.write(tag, 132 + i * 12)
    icc1100.writeUInt32BE(icc1100Size - 16, 132 + i * 12 + 4)
    icc1100.writeUInt32BE(16, 132 + i * 12 + 8)
  }
  assert.equal(strip(webp(extended(0x20), riff('ICCP', icc1100), lossless)).after.hasIccProfile, true)
  const hugeTagCountIcc = makeIcc(156)
  hugeTagCountIcc.writeUInt32BE(20_000_000, 128)
  assert.equal(inspect(webp(extended(0x20), riff('ICCP', hugeTagCountIcc), lossless)).hasIccProfile, false)
  const zeroPadTwoTagIcc = makeIcc(176)
  zeroPadTwoTagIcc.writeUInt32BE(2, 128)
  zeroPadTwoTagIcc.write('desc', 132)
  zeroPadTwoTagIcc.writeUInt32BE(156, 136)
  zeroPadTwoTagIcc.writeUInt32BE(9, 140)
  zeroPadTwoTagIcc.write('cprt', 144)
  zeroPadTwoTagIcc.writeUInt32BE(168, 148)
  zeroPadTwoTagIcc.writeUInt32BE(8, 152)
  assert.equal(inspect(png(chunk('iCCP', join('ZeroPad\0\0', deflateSync(zeroPadTwoTagIcc))))).hasIccProfile, true)
  const dirtyPadTwoTagIcc = Buffer.from(zeroPadTwoTagIcc)
  dirtyPadTwoTagIcc[166] = 0x7f
  assert.equal(inspect(jpeg(marker(226, join('ICC_PROFILE\0', [1, 2], dirtyPadTwoTagIcc.subarray(0, 160))),
    marker(226, join('ICC_PROFILE\0', [2, 2], dirtyPadTwoTagIcc.subarray(160))))).hasIccProfile, false)
  assert.equal(inspect(webp(extended(0x20), riff('ICCP', dirtyPadTwoTagIcc), lossless)).hasIccProfile, false)
  const srgb = chunk('sRGB', [0])
  for (const badIccp of [
    chunk('iCCP', join('Bad\0\0', deflateSync('not-acsp'))),
    chunk('iCCP', join('DirtyPad\0\0', deflateSync(dirtyPadTwoTagIcc))),
    chunk('iCCP', join('RGB\0\0', deflateSync(icc128NoTagCount))),
    chunk('iCCP', join('RGB\0\0', deflateSync(iccBadTagTable))),
    chunk('iCCP', join('RGB\0\0', deflateSync(iccZeroLenTag))),
    chunk('iCCP', join('RGB\0\0', deflateSync(iccZeroTags))),
    chunk('iCCP', join('GrayOnRgb\0\0', deflateSync(grayIcc))),
    chunk('iCCP', join('BadIntent\0\0', deflateSync(badIntentIcc))),
    chunk('iCCP', join('BadVer\0\0', deflateSync(badVersionIcc))),
    chunk('iCCP', join('BadDate\0\0', deflateSync(badFeb31Icc))),
    chunk('iCCP', join('NonD50\0\0', deflateSync(nonD50Icc))),
    chunk('iCCP', join('ResFlag\0\0', deflateSync(reservedFlagIcc))),
    chunk('iCCP', join('ResAttr\0\0', deflateSync(reservedAttrIcc))),
    chunk('iCCP', join('ZeroDate\0\0', deflateSync(zeroDateIcc))),
    chunk('iCCP', join('UnalignedSize\0\0', deflateSync(unalignedV4SizeIcc))),
    chunk('iCCP', join('Overlap\0\0', deflateSync(partialOverlapIcc))),
    chunk('iCCP', join('Bad\x01Name\0\0', deflateSync(icc))),
    chunk('iCCP', join(' LeadingSpace\0\0', deflateSync(icc))),
    chunk('iCCP', join('Double  Space\0\0', deflateSync(icc)))
  ]) {
    const cleaned = strip(png(badIccp, srgb), { keepIccProfile: true })
    assert.equal(cleaned.before.hasIccProfile, false)
    assert.deepEqual(Buffer.from(cleaned.bytes), png(srgb))
  }

  // Multi-chunk valid ICC (1/2 + 2/2) and ISO 15076-1 Lab ICC in JPEG APP2 are kept/stripped cleanly.
  const labIcc = makeIcc()
  labIcc.write('spacLab Lab ', 12)
  const jpegLabProfile = marker(226, join('ICC_PROFILE\0', [1, 1], labIcc))
  const labCleaned = strip(jpeg(jpegLabProfile, marker(254, 'Lab note')))
  assert.equal(labCleaned.before.hasIccProfile, true)
  assert.equal(labCleaned.after.hasIccProfile, true)
  assert.deepEqual(Buffer.from(labCleaned.bytes), jpeg(jpegLabProfile))
  const validAbstIcc = makeIcc()
  validAbstIcc.write('abstLab XYZ ', 12)
  assert.equal(inspect(webp(extended(0x20), riff('ICCP', validAbstIcc), lossless)).hasIccProfile, true)
  const invalidAbstRgbIcc = makeIcc()
  invalidAbstRgbIcc.write('abstRGB XYZ ', 12)
  assert.equal(inspect(webp(extended(0x20), riff('ICCP', invalidAbstRgbIcc), lossless)).hasIccProfile, false)
  const iccPart1 = marker(226, join('ICC_PROFILE\0', [1, 2], icc.subarray(0, 20)))
  const iccPart2 = marker(226, join('ICC_PROFILE\0', [2, 2], icc.subarray(20)))
  assert.deepEqual(Buffer.from(strip(jpeg(iccPart2, iccPart1)).bytes), jpeg(iccPart2, iccPart1))
  assert.deepEqual(Buffer.from(strip(jpeg(iccPart2, iccPart1), { keepIccProfile: false }).bytes), jpeg())
  const badSigIcc = Buffer.from(icc)
  badSigIcc.write('bad!', 36)
  const fakeJpegIcc = marker(226, join('ICC_PROFILE\0', [1, 1], badSigIcc))
  const incompleteIcc = marker(226, join('ICC_PROFILE\0', [1, 2], icc.subarray(0, 80)))
  for (const bogus of [jpeg(fakeJpegIcc), jpeg(incompleteIcc), jpeg(jpegProfile, fakeJpegIcc)]) {
    const cleaned = strip(bogus, { keepIccProfile: true })
    assert.equal(cleaned.before.hasIccProfile, false)
    assert.equal(cleaned.after.hasIccProfile, false)
    assert.deepEqual(Buffer.from(cleaned.bytes), jpeg())
  }
  for (const bogusPng of [
    png(chunk('iCCP', join('Fake\0\0', deflateSync(badSigIcc)))),
    png(chunk('iCCP', join('Trail\0\0', deflateSync(icc), 'smuggled-after-zlib'))),
    png(chunk('iCCP', join('BadAdler\0\0', deflateSync(icc).subarray(0, -1), [0xff])))
  ]) {
    const cleaned = strip(bogusPng, { keepIccProfile: true })
    assert.equal(cleaned.before.hasIccProfile, false)
    assert.deepEqual(Buffer.from(cleaned.bytes), png())
  }
  const fakeWebpIcc = webp(extended(0x20), riff('ICCP', badSigIcc), lossless)
  assert.deepEqual(Buffer.from(strip(fakeWebpIcc, { keepIccProfile: true }).bytes), webp(extended(0), lossless))
  const noVp8xWebpIcc = webp(webpProfile, lossless)
  assert.equal(inspect(noVp8xWebpIcc).hasIccProfile, false)
  assert.deepEqual(Buffer.from(strip(noVp8xWebpIcc, { keepIccProfile: true }).bytes), webp(lossless))
  const trailingWebpIcc = webp(extended(0x20), lossless, webpProfile)
  assert.equal(inspect(trailingWebpIcc).hasIccProfile, false)
  assert.deepEqual(Buffer.from(strip(trailingWebpIcc, { keepIccProfile: true }).bytes), webp(extended(0), lossless))
  const frameHeaderForIcc = Buffer.from([0, 0, 0, 0, 0, 0, 2, 0, 0, 1, 0, 0, 0, 0, 0, 0])
  const postAnmfWebpIcc = webp(extended(0x22), riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join(frameHeaderForIcc, lossless)), webpProfile)
  assert.equal(inspect(postAnmfWebpIcc).hasIccProfile, false)
  assert.deepEqual(Buffer.from(strip(postAnmfWebpIcc, { keepIccProfile: true }).bytes),
    webp(extended(0x02), riff('ANIM', Buffer.alloc(6)), riff('ANMF', join(frameHeaderForIcc, lossless))))
})

test('P1-03 inspects and strips progressive JPEG metadata hidden between SOS scans and preserves DNL', () => {
  const table = join([1], Buffer.alloc(16))
  const dht = marker(196, join([0], table, [16], table))
  const dqt = marker(219, join([0], Buffer.alloc(64, 1)))
  const dri = marker(221, [0, 1])
  const sof2 = marker(194, [8, 0, 2, 0, 16, 1, 1, 17, 0])
  const sos1 = join(marker(218, [1, 1, 0, 0, 0, 0]), [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56])
  const sos2 = join(marker(218, [1, 1, 0, 1, 63, 0]), [0x78, 0xff, 0x00, 0x9a, 0xff, 0xd0, 0xbc])
  const eoi = Buffer.from([255, 217])
  // Keep EXIF comment non-AI so inter-scan APP11 (>4 KiB non-JP) independently proves provenance detection.
  const interExif = app1(tiff(true, 'Alpine camera roll'))
  const interC2pa = marker(235, join('X'.repeat(5000), 'c2pa inter-scan manifest'))
  const interIptc = marker(237, 'IPTC inter-scan')
  const interCom = marker(254, 'Inter-scan GPS note')
  const interApp0 = marker(224, join('JFIF\0', [1, 1, 0, 0, 1, 0, 1, 0, 0]))
  const progressive = join([255, 216], marker(224, join('JFIF\0', [1, 1, 0, 0, 1, 0, 1, 0, 0])),
    dqt, dri, sof2, dht, sos1,
    dht, interExif, jpegProfile, interC2pa, interIptc, interCom, interApp0,
    sos2, eoi)

  const report = inspect(progressive)
  assert.ok(report.hasExif && report.hasGps && report.hasAiOrC2pa && report.hasIccProfile)
  assert.ok(report.entries.some(e => e.tag === 'IPTC'))
  assert.ok(report.entries.some(e => e.tag === 'C2PA / JUMBF'))
  assert.deepEqual(report.gps, { latitude: -33.5, longitude: -70.25, altitude: -12.5 })

  for (const keep of [true, false]) {
    const res = strip(progressive, { keepIccProfile: keep })
    const expected = join([255, 216], marker(224, join('JFIF\0', [1, 1, 0, 0, 1, 0, 1, 0, 0])),
      dqt, dri, sof2, dht, sos1, dht, ...(keep ? [jpegProfile] : []), sos2, eoi)
    assert.deepEqual(Buffer.from(res.bytes), expected)
    assert.equal(res.pixelStreamPreserved, true)
    assert.equal(res.after.hasExif, false)
    assert.equal(res.after.hasGps, false)
    assert.equal(res.after.hasAiOrC2pa, false)
    assert.equal(res.after.hasIccProfile, keep)
    assert.ok(!Buffer.from(res.bytes).includes(Buffer.from('Exif')))
    assert.ok(!Buffer.from(res.bytes).includes(Buffer.from('c2pa')))
    assert.ok(!Buffer.from(res.bytes).includes(Buffer.from('IPTC')))
    assert.ok(!Buffer.from(res.bytes).includes(Buffer.from('Inter-scan')))
  }

  // Deferred height via SOFn Y=0 + DNL (0xFFDC) immediately after first scan (16x2 = 2 MCUs -> 1 RST0).
  const sofZeroY = marker(194, [8, 0, 0, 0, 16, 1, 1, 17, 0])
  const dnl = marker(220, [0, 2])
  const dnlJpeg = join([255, 216], dqt, dri, sofZeroY, dht, sos1, dnl, interCom, sos2, eoi)
  const dnlRes = strip(dnlJpeg)
  assert.equal(dnlRes.after.height, 2)
  assert.deepEqual(Buffer.from(dnlRes.bytes), join([255, 216], dqt, dri, sofZeroY, dht, sos1, dnl, sos2, eoi))
  const sos1With3Rst = join(marker(218, [1, 1, 0, 0, 0, 0]), [0x12, 0xff, 0xd0, 0x34, 0xff, 0xd1, 0x56, 0xff, 0xd2, 0x78])
  const sos2With3Rst = join(marker(218, [1, 1, 0, 1, 63, 0]), [0x78, 0xff, 0xd0, 0x9a, 0xff, 0xd1, 0xbc, 0xff, 0xd2, 0xde])
  assert.deepEqual(Buffer.from(strip(join([255, 216], dqt, dri, sofZeroY, dht, sos1With3Rst, marker(220, [0, 16]), interCom, sos2With3Rst, eoi)).bytes),
    join([255, 216], dqt, dri, sofZeroY, dht, sos1With3Rst, marker(220, [0, 16]), sos2With3Rst, eoi))
  assert.throws(() => strip(join([255, 216], dqt, dri, sofZeroY, dht, sos1, sos2, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  assert.throws(() => strip(join([255, 216], dqt, dri, sofZeroY, dht, sos1, marker(220, [0, 16]), sos2With3Rst, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  assert.throws(() => strip(join([255, 216], dqt, dri, sof2, dht, sos1, dnl, sos2, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  // Progressive DC refinement scan (Ah=1, Al=0) WITHOUT prior initial DC scan (Ah=0, Al=1) must fail, whereas initial+refinement succeeds.
  const sosDcInit = join(marker(218, [1, 1, 0, 0, 0, 1]), [0x12])
  const sosDcRefine = join(marker(218, [1, 1, 0, 0, 0, 0x10]), [0x34])
  const sosAcRefine = join(marker(218, [1, 1, 0, 1, 63, 0x10]), [0x56])
  assert.throws(() => strip(join([255, 216], dqt, sof2, dht, sosDcRefine, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  assert.throws(() => strip(join([255, 216], dqt, sof2, dht, sosDcInit, sosAcRefine, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  assert.throws(() => strip(join([255, 216], dqt, dri, sof2, dht, sos2, sos1, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  assert.deepEqual(Buffer.from(strip(join([255, 216], dqt, sof2, dht, sosDcInit, interCom, sosDcRefine, eoi)).bytes),
    join([255, 216], dqt, sof2, dht, sosDcInit, sosDcRefine, eoi))
  // Progressive AC DHT uses EOBRUN symbols 0x10..0xE0 (valid in SOF2 progressive, invalid in SOF0 sequential).
  const progAcDht = marker(196, join([0], table, [16, 0, 2], Buffer.alloc(14), [0x00, 0x10]))
  const progWithEobRun = join([255, 216], dqt, dri, sof2, progAcDht, sos1, interCom, sos2, eoi)
  assert.deepEqual(Buffer.from(strip(progWithEobRun).bytes), join([255, 216], dqt, dri, sof2, progAcDht, sos1, sos2, eoi))
  assert.throws(() => strip(join([255, 216], dqt, marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]), progAcDht, scan)), { message: 'CORRUPT_JPEG_STREAM' })
  // 16-bit Huffman lossless SOF3 with all 17 DC difference categories (0..16, length 5) & Al=14, plus arithmetic lossless SOF11 + DAC.
  const sof3Prec16 = marker(195, [16, 0, 2, 0, 3, 1, 1, 17, 0])
  const dht17Cats = marker(196, join([0, 0, 0, 0, 0, 17], Buffer.alloc(11), Array.from({ length: 17 }, (_, i) => i)))
  const sosLosslessAl14 = join(marker(218, [1, 1, 0, 1, 0, 14]), [0x56])
  const losslessJpeg16 = join([255, 216], sof3Prec16, dht17Cats, sosLosslessAl14, eoi)
  assert.deepEqual(Buffer.from(strip(join(losslessJpeg16.subarray(0, 2), interCom, losslessJpeg16.subarray(2))).bytes), losslessJpeg16)
  assert.throws(() => strip(join([255, 216], sof3Prec16, sosLosslessAl14, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  const sof11Prec16 = marker(203, [16, 0, 2, 0, 3, 1, 1, 17, 0])
  const validDac = marker(204, [0x03, 0x10, 0x13, 5])
  const sosArithTd3 = join(marker(218, [1, 1, 0x30, 1, 0, 14]), [0x56])
  const arithLossless16 = join([255, 216], sof11Prec16, validDac, sosArithTd3, eoi)
  assert.deepEqual(Buffer.from(strip(join(arithLossless16.subarray(0, 2), interCom, arithLossless16.subarray(2))).bytes), arithLossless16)
  // ITU-T T.81 §D.1.8 Clear_final_zeros allows 0-byte arithmetic-coded scan (e.g. 1x1 8-bit SOF11 with 0 difference).
  const zeroByteArithLossless = join([255, 216], marker(203, [8, 0, 1, 0, 1, 1, 1, 17, 0]), marker(218, [1, 1, 0, 1, 0, 0]), eoi)
  assert.deepEqual(Buffer.from(strip(join(zeroByteArithLossless.subarray(0, 2), interCom, zeroByteArithLossless.subarray(2))).bytes), zeroByteArithLossless)
  assert.throws(() => strip(join([255, 216], sof11Prec16, marker(204, [0x04, 0x10]), sosArithTd3, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  assert.throws(() => strip(join([255, 216], sof11Prec16, validDac, join(marker(218, [1, 1, 0x40, 1, 0, 14]), [0x56]), eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  const losslessRowAlignedRst = join([255, 216], marker(221, [0, 3]), sof3Prec16, dht17Cats,
    join(marker(218, [1, 1, 0, 1, 0, 14]), [0x12, 0xff, 0xd0, 0x34]), eoi)
  assert.deepEqual(Buffer.from(strip(join(losslessRowAlignedRst.subarray(0, 2), interCom, losslessRowAlignedRst.subarray(2))).bytes), losslessRowAlignedRst)
  assert.throws(() => strip(join([255, 216], marker(221, [0, 2]), sof3Prec16, dht17Cats,
    join(marker(218, [1, 1, 0, 1, 0, 14]), [0x12, 0xff, 0xd0, 0x34, 0xff, 0xd1, 0x56]), eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  const noRstSos2 = join(marker(218, [1, 1, 0, 1, 63, 0]), [0x78, 0xff, 0x00, 0x9a])
  assert.throws(() => strip(join([255, 216], sof3Prec16, dht17Cats, join(marker(218, [1, 1, 0x01, 1, 0, 14]), [0x56]), eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  assert.throws(() => strip(join([255, 216], dqt, sof2, dht, join(marker(218, [1, 1, 0x01, 0, 0, 0]), [0x12]), noRstSos2, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  assert.throws(() => strip(join([255, 216], dqt, dri, sof2, dht, sos1, join(marker(218, [1, 1, 0x10, 1, 63, 0]), [0x34, 0xff, 0xd0, 0x56]), eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  // RSTm without DRI>0, out-of-sequence RST1 before RST0, missing RST0 (2 MCUs, DRI=1), or extra RST0 (1 MCU, DRI=1) must fail; DRI=0 resets restarts.
  assert.throws(() => strip(join([255, 216], dqt, sof2, dht, sos1, noRstSos2, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  const outOfOrderRstSos = join(marker(218, [1, 1, 0, 0, 0, 0]), [0x12, 0xff, 0xd1, 0x34])
  assert.throws(() => strip(join([255, 216], dqt, dri, sof2, dht, outOfOrderRstSos, sos2, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  const noRstSos1 = join(marker(218, [1, 1, 0, 0, 0, 0]), [0x0f])
  assert.throws(() => strip(join([255, 216], dqt, dri, sof2, dht, noRstSos1, sos2, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  const sof2OneMcu = marker(194, [8, 0, 2, 0, 3, 1, 1, 17, 0])
  assert.throws(() => strip(join([255, 216], dqt, dri, sof2OneMcu, dht, sos1, noRstSos2, eoi)), { message: 'CORRUPT_JPEG_STREAM' })
  const driReset = marker(221, [0, 0])
  assert.deepEqual(Buffer.from(strip(join([255, 216], dqt, dri, sof2, dht, sos1, driReset, interCom, noRstSos2, eoi)).bytes),
    join([255, 216], dqt, dri, sof2, dht, sos1, driReset, noRstSos2, eoi))
})

test('P2-01 and P2-02 preserve PNG HDR color chunks, strip trailing ANMF subchunks and enforce container validity', () => {
  const cicp = chunk('cICP', [9, 16, 0, 1])
  const mdcv = chunk('mDCV', Buffer.alloc(24, 1))
  const clli = chunk('cLLI', Buffer.alloc(8, 2))
  const badCicpLen = chunk('cICP', [9, 16, 0, 1, 0])
  const badCicpMatrix = chunk('cICP', [9, 16, 1, 1])
  const badCicpZeroPrim = chunk('cICP', [0, 16, 0, 1])
  const badCicpZeroXfer = chunk('cICP', [9, 0, 0, 1])
  const badCicpRange = chunk('cICP', [9, 16, 0, 2])
  for (const badHdr of [badCicpLen, badCicpMatrix, badCicpZeroPrim, badCicpZeroXfer, badCicpRange]) {
    assert.deepEqual(Buffer.from(strip(png(badHdr), { keepIccProfile: true }).bytes), png())
  }
  const hdrPng = png(cicp, cicp, mdcv, mdcv, clli, clli, chunk('tEXt', 'Comment\0hdr'))
  assert.deepEqual(Buffer.from(strip(hdrPng, { keepIccProfile: true }).bytes), png(cicp, mdcv, clli))
  assert.deepEqual(Buffer.from(strip(hdrPng, { keepIccProfile: false }).bytes), png())

  const frameHeader = Buffer.from([0, 0, 0, 0, 0, 0, 2, 0, 0, 1, 0, 0, 0, 0, 0, 0])
  const cleanAnmf = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)), riff('ANMF', join(frameHeader, lossless)))
  const dirtyAnmf = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join(frameHeader, lossless, riff('EXIF', tiff()), riff('zzzz', 'ext'))))
  const anmfRes = strip(dirtyAnmf)
  assert.equal(anmfRes.before.hasExif, true)
  assert.equal(anmfRes.after.hasExif, false)
  assert.equal(anmfRes.pixelStreamPreserved, true)
  assert.deepEqual(Buffer.from(anmfRes.bytes), cleanAnmf)

  // 4,096 ANMF frames x (ANMF + VP8L + trailing EXIF = 3 steps) + VP8X + ANIM = 12,290 traversal steps (<= 16,384): must NOT double-charge ANMF metadata!
  const dirtyFrame = riff('ANMF', join(frameHeader, lossless, riff('zzzz', 'ab')))
  const cleanFrame = riff('ANMF', join(frameHeader, lossless))
  const anim4096 = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)), ...Array.from({ length: 4096 }, () => dirtyFrame))
  const expected4096 = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)), ...Array.from({ length: 4096 }, () => cleanFrame))
  assert.deepEqual(Buffer.from(strip(anim4096).bytes), expected4096)

  const splitIdat = join(signature, ihdr, idat, chunk('tEXt', 'a\0b'), idat, iend)
  const unknownCritical = join(signature, ihdr, chunk('FOOB', [1, 2, 3]), idat, iend)
  const badPlte = join(signature, ihdr, chunk('PLTE', [1, 2]), idat, iend)
  const idatStream = idat.subarray(8, -4)
  const orphanFdat = join(signature, ihdr, idat, chunk('fdAT', join(be(0), idatStream)), iend)
  const fdatBeforeIdat = png(chunk('acTL', join(be(1), be(0))),
    chunk('fcTL', join(be(0), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])),
    chunk('fdAT', join(be(1), idatStream)))
  const validApng2Frame = join(signature, ihdr, chunk('acTL', join(be(2), be(0))),
    chunk('fcTL', join(be(0), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])), idat,
    chunk('fcTL', join(be(1), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])),
    chunk('fdAT', join(be(2), idatStream)), iend)
  assert.deepEqual(Buffer.from(strip(validApng2Frame).bytes), validApng2Frame)
  const badApngSeq = join(signature, ihdr, chunk('acTL', join(be(2), be(0))),
    chunk('fcTL', join(be(0), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])), idat,
    chunk('fcTL', join(be(1), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])),
    chunk('fdAT', join(be(5), idatStream)), iend)
  const badFdat = join(signature, ihdr, chunk('acTL', join(be(2), be(0))),
    chunk('fcTL', join(be(0), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])), idat,
    chunk('fcTL', join(be(1), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])),
    chunk('fdAT', [0, 0, 2]), iend)
  const emptyFrameFdat = join(signature, ihdr, chunk('acTL', join(be(2), be(0))),
    chunk('fcTL', join(be(0), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])), idat,
    chunk('fcTL', join(be(1), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])),
    chunk('fdAT', be(2)), iend)
  const badIhdrDepth = join(signature, chunk('IHDR', join(be(3), be(2), [4, 2, 0, 0, 0])), idat, iend)
  const trnsBeforePlte = join(signature, ihdr, chunk('tRNS', Buffer.alloc(6, 1)), chunk('PLTE', [1, 2, 3]), idat, iend)
  const indexedIhdr = chunk('IHDR', join(be(3), be(2), [8, 3, 0, 0, 0]))
  const indexedTrnsBeforePlte = join(signature, indexedIhdr, chunk('tRNS', [128]), chunk('PLTE', [1, 2, 3]), idat, iend)
  const dupTrns = join(signature, ihdr, chunk('tRNS', Buffer.alloc(6, 1)), chunk('tRNS', Buffer.alloc(6, 1)), idat, iend)
  const oddUnpaddedInnerVp8l = join('VP8L', le(15), [47, 2, 64, 0, 0, 7, 16, 17, 253, 15, 68, 68, 255, 3, 0])
  const unpaddedInnerAnmf = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)),
    join('ANMF', le(16 + oddUnpaddedInnerVp8l.length), frameHeader, oddUnpaddedInnerVp8l, [0]))
  const lossy3x2 = riff('VP8 ', [48, 1, 0, 157, 1, 42, 3, 0, 2, 0, 1, 64, 38, 37, 164, 0, 3, 112, 0, 254, 253, 54, 104, 0])
  const validRawAlph = webp(extended(0x10), riff('ALPH', [0, 1, 2, 3, 4, 5, 6]), lossy3x2)
  assert.deepEqual(Buffer.from(strip(validRawAlph).bytes), validRawAlph)
  const paddedRawAlph = webp(extended(0x10), riff('ALPH', join([0, 1, 2, 3, 4, 5, 6], 'smuggled-alpha')), lossy3x2)
  const reservedBitAlph = webp(extended(0x10), riff('ALPH', [0x80, 1, 2, 3, 4, 5, 6]), lossy3x2)
  const badMethodAlph = webp(extended(0x10), riff('ALPH', [0x02, 1, 2, 3, 4, 5, 6]), lossy3x2)
  const reservedVp8xBits = webp(riff('VP8X', [0x80, 0, 0, 0, 2, 0, 0, 1, 0, 0]), lossless)
  const reservedVp8xBytes = webp(riff('VP8X', [0, 1, 0, 0, 2, 0, 0, 1, 0, 0]), lossless)
  const reservedAnmfFlags = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join([0, 0, 0, 0, 0, 0, 2, 0, 0, 1, 0, 0, 0, 0, 0, 0x04], lossless)))
  const badStaticVp8xDims = webp(riff('VP8X', [0, 0, 0, 0, 4, 0, 0, 4, 0, 0]), lossless)
  const badStaticAlphVp8l = webp(extended(0x10), riff('ALPH', [0, 1, 2, 3, 4, 5, 6]), lossless)
  const dupStaticAlph = webp(extended(0x10), riff('ALPH', [0, 1, 2, 3, 4, 5, 6]), riff('ALPH', [0, 1, 2, 3, 4, 5, 6]), lossy3x2)
  const sosWithoutSof = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(196, join([0, 1], Buffer.alloc(16), [16, 1], Buffer.alloc(16))), scan)
  const duplicateSof = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(196, join([0, 1], Buffer.alloc(16), [16, 1], Buffer.alloc(16))), scan)
  const emptyAnmf = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)), riff('ANMF', frameHeader))
  // Frame bitstream is 3x2, frameX = 2*1 = 2 -> 2 + 3 = 5 > canvasW (3): true canvas overflow.
  const shiftedFrameHeader = Buffer.from([1, 0, 0, 0, 0, 0, 2, 0, 0, 1, 0, 0, 0, 0, 0, 0])
  const outOfBoundsAnmf = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join(shiftedFrameHeader, lossless)))
  const mismatchedDimsAnmf = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join(Buffer.alloc(16), lossless)))
  // Animated 65536x65536 canvas (> 2^32 - 1 pixels) with valid 3x2 ANMF frame so ONLY canvas product triggers rejection.
  const hugeCanvasWebp = webp(riff('VP8X', [0x02, 0, 0, 0, 0xff, 0xff, 0, 0xff, 0xff, 0]),
    riff('ANIM', Buffer.alloc(6)), riff('ANMF', join(frameHeader, lossless)))
  const subchunkFloodAnmf = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join(frameHeader, lossless, ...Array.from({ length: 16_390 }, () => riff('zzzz', 'ab')))))
  const alphWithoutVp8xFlag = webp(extended(0x00), riff('ALPH', [0, 1, 2, 3, 4, 5, 6]), lossy3x2)
  const animAlphWithoutVp8xFlag = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join(frameHeader, riff('ALPH', [0, 1, 2, 3, 4, 5, 6]), lossy3x2)))
  // Valid 7-byte 3x2 raw ALPH with alphaFlag=0x10 paired with 3x2 VP8L so ONLY the forbidden ALPH+VP8L combination triggers rejection.
  const alphWithVp8lAnmf = webp(extended(0x12), riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join(frameHeader, riff('ALPH', [0, 1, 2, 3, 4, 5, 6]), lossless)))
  const anmfWithoutAnim = webp(extended(0x02), riff('ANMF', join(frameHeader, lossless)))
  const badVp8lVersion = riff('VP8L', [47, 2, 64, 0, 0x20, 7, 16, 17, 253, 15, 68, 68, 255, 3])
  const staticBadVp8lVersion = webp(badVp8lVersion)
  const animBadVp8lVersion = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join(frameHeader, badVp8lVersion)))
  const nonKeyframeVp8 = riff('VP8 ', [49, 1, 0, 157, 1, 42, 3, 0, 2, 0, 1, 64, 38, 37, 164, 0, 3, 112, 0, 254, 253, 54, 104, 0])
  const staticNonKeyframeVp8 = webp(nonKeyframeVp8)
  const animNonKeyframeVp8 = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join(frameHeader, nonKeyframeVp8)))
  const headerOnlyVp8l = webp(riff('VP8L', [47, 2, 64, 0, 0]))
  const animHeaderOnlyVp8l = webp(extended(0x02), riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join(frameHeader, riff('VP8L', [47, 2, 64, 0, 0]))))
  const headerOnlyVp8 = webp(riff('VP8 ', [16, 0, 0, 157, 1, 42, 3, 0, 2, 0]))
  const zeroTokenVp8 = webp(riff('VP8 ', [48, 0, 0, 157, 1, 42, 3, 0, 2, 0, 1]))
  const falseAlphaStaticVp8 = webp(extended(0x10), lossy3x2)
  const falseAlphaStaticVp8l = webp(extended(0x10), lossless)
  const falseAlphaAnim = webp(extended(0x12), riff('ANIM', Buffer.alloc(6)),
    riff('ANMF', join(frameHeader, lossless)))
  const table1 = join([1], Buffer.alloc(16))
  const emptySosJpeg = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]), marker(196, join([0], table1, [16], table1)),
    marker(218, [1, 1, 0, 0, 63, 0]), [255, 217])
  const rstOnlySosJpeg = join([255, 216], marker(221, [0, 1]), marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 16, 1, 1, 17, 0]), marker(196, join([0], table1, [16], table1)),
    marker(218, [1, 1, 0, 0, 63, 0]), [255, 208, 63, 255, 217])
  const trailingEmptyRstSosJpeg = join([255, 216], marker(221, [0, 1]), marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 16, 1, 1, 17, 0]), marker(196, join([0], table1, [16], table1)),
    marker(218, [1, 1, 0, 0, 63, 0]), [63, 255, 208, 255, 217])
  const unknownSosCompJpeg = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]), marker(196, join([0], table1, [16], table1)),
    marker(218, [1, 2, 0, 0, 63, 0]), [63, 255, 217])
  const badDriJpeg = join([255, 216], marker(221, 'smuggled-dri'),
    marker(219, join([0], Buffer.alloc(64, 1))), marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(196, join([0], table1, [16], table1)), scan)
  const missingFrameCompJpeg = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 3, 1, 17, 0, 2, 17, 0, 3, 17, 0]),
    marker(196, join([0], table1, [16], table1)), scan)
  const impossibleDhtJpeg = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(196, join([0], table1, [16], table1)),
    marker(196, join([0, 3], Buffer.alloc(15), [0, 1, 2])), scan)
  const allOnesDhtJpeg = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(196, join([0], table1, [16], table1)),
    marker(196, join([0, 2], Buffer.alloc(15), [0, 1])), scan)
  const validSof9DacJpeg = join([255, 216], marker(204, [0x00, 0x10, 0x10, 5]),
    marker(219, join([0], Buffer.alloc(64, 1))),
    marker(201, [8, 0, 2, 0, 3, 1, 1, 17, 0]), scan)
  assert.deepEqual(Buffer.from(strip(validSof9DacJpeg).bytes), validSof9DacJpeg)
  const badDcDacJpeg = join([255, 216], marker(204, [0x00, 0x0f, 0x10, 5]),
    marker(219, join([0], Buffer.alloc(64, 1))),
    marker(201, [8, 0, 2, 0, 3, 1, 1, 17, 0]), scan)
  const badAcDacJpeg = join([255, 216], marker(204, [0x00, 0x10, 0x10, 0x40]),
    marker(219, join([0], Buffer.alloc(64, 1))),
    marker(201, [8, 0, 2, 0, 3, 1, 1, 17, 0]), scan)
  const dupSeqScanJpeg = join(jpeg().subarray(0, -2), scan)
  const badDcSymJpeg = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(196, join([0, 1], Buffer.alloc(15), [0xff], [16], table1)), scan)
  const missingDcDhtRefJpeg = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(196, join([0], table1, [16], table1)),
    marker(218, [1, 1, 0x10, 0, 63, 0]), [63, 255, 217])
  const missingAcDhtRefJpeg = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(196, join([0], table1, [16], table1)),
    marker(218, [1, 1, 0x01, 0, 63, 0]), [63, 255, 217])
  const orphanDifferentialSof5Jpeg = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(197, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(196, join([0], table1, [16], table1)), scan)
  const temBeforeHuffmanSof0Jpeg = join([255, 216, 255, 1], jpeg().subarray(2))
  const reversedInterleavedSosJpeg = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 2, 1, 17, 0, 2, 17, 0]),
    marker(196, join([0], table1, [16], table1)),
    marker(218, [2, 2, 0, 1, 0, 0, 63, 0]), [63, 255, 217])
  const doubleFfZeroJpeg = join([255, 216], marker(219, join([0], Buffer.alloc(64, 1))),
    marker(192, [8, 0, 2, 0, 3, 1, 1, 17, 0]),
    marker(196, join([0], table1, [16], table1)),
    marker(218, [1, 1, 0, 0, 63, 0]), [63, 255, 255, 0, 63, 255, 217])
  const oneByteIdatPng = join(signature, ihdr, chunk('IDAT', [1]), iend)
  const emptyZlibIdatPng = join(signature, ihdr, chunk('IDAT', deflateSync('')), iend)
  const twoBlockEmptyIdatPng = join(signature, ihdr,
    chunk('IDAT', [0x78, 0x01, 0, 0, 0, 0xff, 0xff, 1, 0, 0, 0xff, 0xff, 0, 1, 0, 1]), iend)
  const badZlibIdatPng = join(signature, ihdr, chunk('IDAT', 'not-a-valid-zlib'), iend)
  const oneByteFdatApng = join(signature, ihdr, chunk('acTL', join(be(2), be(0))),
    chunk('fcTL', join(be(0), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])), idat,
    chunk('fcTL', join(be(1), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])),
    chunk('fdAT', join(be(2), [1])), iend)
  const twoBlockEmptyFdatApng = join(signature, ihdr, chunk('acTL', join(be(2), be(0))),
    chunk('fcTL', join(be(0), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])), idat,
    chunk('fcTL', join(be(1), be(3), be(2), be(0), be(0), short(1), short(10), [0, 0])),
    chunk('fdAT', join(be(2), [0x78, 0x01, 0, 0, 0, 0xff, 0xff, 1, 0, 0, 0xff, 0xff, 0, 1, 0, 1])), iend)
  const unreferencedDhtId2Sof0Jpeg = join(jpeg().subarray(0, 2),
    marker(196, join([2], table1)), jpeg().subarray(2))
  const overwritten16BitDqtSof0Jpeg = join(jpeg().subarray(0, 2),
    marker(219, join([0x10], Buffer.alloc(128, 1))), jpeg().subarray(2))
  const overwrittenHighCatDhtSof0Jpeg = join(jpeg().subarray(0, 2),
    marker(196, join([0, 1], Buffer.alloc(15), [15])), jpeg().subarray(2))

  for (const invalid of [splitIdat, unknownCritical, badPlte, orphanFdat, fdatBeforeIdat, badApngSeq, badFdat,
      emptyFrameFdat, badIhdrDepth, trnsBeforePlte, indexedTrnsBeforePlte, dupTrns, unpaddedInnerAnmf,
      paddedRawAlph, reservedBitAlph, badMethodAlph, alphWithoutVp8xFlag, animAlphWithoutVp8xFlag,
      reservedVp8xBits, reservedVp8xBytes, reservedAnmfFlags,
      badStaticVp8xDims, badStaticAlphVp8l, dupStaticAlph, sosWithoutSof, duplicateSof,
      emptyAnmf, outOfBoundsAnmf, mismatchedDimsAnmf, hugeCanvasWebp, subchunkFloodAnmf, alphWithVp8lAnmf, anmfWithoutAnim,
      staticBadVp8lVersion, animBadVp8lVersion, staticNonKeyframeVp8, animNonKeyframeVp8,
      headerOnlyVp8l, animHeaderOnlyVp8l, headerOnlyVp8, zeroTokenVp8,
      falseAlphaStaticVp8, falseAlphaStaticVp8l, falseAlphaAnim,
      emptySosJpeg, rstOnlySosJpeg, trailingEmptyRstSosJpeg, unknownSosCompJpeg, badDriJpeg, missingFrameCompJpeg,
      impossibleDhtJpeg, allOnesDhtJpeg, badDcDacJpeg, badAcDacJpeg,
      dupSeqScanJpeg, badDcSymJpeg, missingDcDhtRefJpeg, missingAcDhtRefJpeg, orphanDifferentialSof5Jpeg,
      temBeforeHuffmanSof0Jpeg, reversedInterleavedSosJpeg, doubleFfZeroJpeg,
      oneByteIdatPng, emptyZlibIdatPng, twoBlockEmptyIdatPng, badZlibIdatPng,
      oneByteFdatApng, twoBlockEmptyFdatApng, unreferencedDhtId2Sof0Jpeg,
      overwritten16BitDqtSof0Jpeg, overwrittenHighCatDhtSof0Jpeg]) {
    assert.doesNotThrow(() => inspect(invalid))
    assert.throws(() => strip(invalid), /^Error: CORRUPT_(JPEG|PNG|WEBP)_STREAM$/)
  }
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
