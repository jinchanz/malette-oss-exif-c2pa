const decoder = new TextDecoder()
const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10]
const ai = /midjourney|stable[ _-]?diffusion|comfyui|automatic1111|dall[ ·_-]?e\b|gemini|synthid|c2pa|trainedAlgorithmicMedia/i
const textLimit = 256 * 1024

function asBytes(input) {
  return input instanceof Uint8Array ? input : new Uint8Array(input)
}

function ascii(b, offset, size) {
  return String.fromCharCode(...b.subarray(offset, offset + size))
}

function view(b) {
  return new DataView(b.buffer, b.byteOffset, b.byteLength)
}

export function detectImageFormat(input) {
  const b = asBytes(input)
  if (b[0] === 255 && b[1] === 216) return 'jpeg'
  if (pngSignature.every((v, i) => b[i] === v)) return 'png'
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return 'webp'
  return 'unknown'
}

function entry(r, source, tag, value) {
  if (value == null || value === '') return
  if (r.entries.length < 4096) r.entries.push({ source, tag, value })
}

function readText(r, source, tag, bytes, encoding) {
  const d = encoding ? new TextDecoder(encoding) : decoder
  const value = d.decode(bytes.subarray(0, textLimit)).replace(/\0/g, '').trim()
  if (ai.test(value)) r.hasAiOrC2pa = true
  entry(r, source, tag, value.slice(0, 1024))
}

function provenance(r, source) {
  r.hasAiOrC2pa = true
  entry(r, source, 'C2PA / JUMBF', 'Container present')
}

const tags = {
  0x010e: 'ImageDescription', 0x010f: 'Make', 0x0110: 'Model',
  0x0112: 'Orientation', 0x0131: 'Software', 0x0132: 'DateTime',
  0x013b: 'Artist', 0x8298: 'Copyright', 0x9003: 'DateTimeOriginal',
  0x9286: 'UserComment', 0xa430: 'CameraOwnerName', 0xa431: 'BodySerialNumber',
  0xa433: 'LensMake', 0xa434: 'LensModel', 0xa435: 'LensSerialNumber'
}

function exif(r, bytes) {
  r.hasExif = true
  const b = ascii(bytes, 0, 6) === 'Exif\0\0' ? bytes.subarray(6) : bytes
  const order = ascii(b, 0, 2)
  if (b.length < 8 || (order !== 'II' && order !== 'MM')) return
  const little = order === 'II'
  const data = view(b)
  const u16 = p => data.getUint16(p, little)
  const u32 = p => data.getUint32(p, little)
  if (u16(2) !== 42) return
  const gps = {}
  const visited = new Set()

  function directory(start, name) {
    if (start < 8 || start + 2 > b.length || visited.has(start)) return
    visited.add(start)
    const count = Math.min(u16(start), 512)
    const seen = new Set()
    for (let i = 0; i < count; i++) {
      const p = start + 2 + 12 * i
      if (p + 12 > b.length) break
      const id = u16(p)
      if (seen.has(id)) continue
      seen.add(id)
      const type = u16(p + 2)
      const n = u32(p + 4)
      const length = n * [0, 1, 1, 2, 4, 8, 0, 1][type]
      if (!length) continue
      const offset = length > 4 ? u32(p + 8) : p + 8
      if (offset + length > b.length) continue
      if (name === 'IFD0' && type === 4 && n === 1 && (id === 0x8769 || id === 0x8825)) {
        directory(u32(offset), id === 0x8769 ? 'ExifIFD' : 'GPSIFD')
        continue
      }
      if (name === 'GPSIFD') {
        r.hasGps = true
        if ((id === 1 || id === 3) && type === 2) gps[id] = ascii(b, offset, 1)
        if (id === 5 && type === 1) gps[id] = b[offset]
        if ([2, 4, 6].includes(id) && type === 5 && n === (id === 6 ? 1 : 3)) {
          const numbers = []
          for (let j = 0; j < n; j++) {
            const q = offset + 8 * j
            numbers.push(u32(q) / u32(q + 4))
          }
          if (numbers.every(Number.isFinite)) gps[id] = numbers
        }
        continue
      }
      const tag = tags[id]
      if (!tag) continue
      if (id === 0x0112 && type === 3 && n === 1) {
        const orientation = u16(offset)
        if (orientation >= 1 && orientation <= 8) {
          r.orientation = orientation
          entry(r, name, tag, orientation)
        }
      } else if (type === 2 || type === 7) {
        let raw = b.subarray(offset, offset + length)
        let encoding
        if (id === 0x9286 && raw.length >= 8) {
          const prefix = ascii(raw, 0, 8)
          if (prefix === 'UNICODE\0') encoding = little ? 'utf-16le' : 'utf-16be'
          if (encoding || prefix === 'ASCII\0\0\0' || prefix === '\0'.repeat(8)) raw = raw.subarray(8)
        }
        readText(r, name, tag, raw, encoding)
      }
    }
  }

  directory(u32(4), 'IFD0')
  function degrees(parts, ref, positive, negative, max) {
    if (!parts || (ref !== positive && ref !== negative)) return null
    const [d, m, s] = parts
    const value = d + m / 60 + s / 3600
    if (m >= 60 || s >= 60 || value > max) return null
    return ref === negative ? -value : value
  }
  if (gps[2] || gps[4] || gps[6]) {
    const latitude = degrees(gps[2], gps[1], 'N', 'S', 90)
    const longitude = degrees(gps[4], gps[3], 'E', 'W', 180)
    const altitude = gps[6] ? gps[6][0] * (gps[5] === 1 ? -1 : 1) : null
    r.gps = { latitude, longitude, altitude }
    entry(r, 'GPSIFD', 'GPSLatitude', latitude)
    entry(r, 'GPSIFD', 'GPSLongitude', longitude)
    entry(r, 'GPSIFD', 'GPSAltitude', altitude)
  }
}

// PNG text uses zlib. Decode a bounded prefix synchronously in either runtime.
// Only metadata enters this decoder. IDAT and other pixel data stay opaque.
function inflateText(input) {
  if (input.length < 6 || (input[0] & 15) !== 8 || input[1] & 32 ||
      (input[0] * 256 + input[1]) % 31) return new Uint8Array()
  let bit = 16
  const out = new Uint8Array(textLimit)
  let used = 0
  function bits(n) {
    if (bit + n > (input.length - 4) * 8) throw new Error('Invalid text')
    const p = bit >>> 3
    const word = input[p] | (input[p + 1] << 8) | (input[p + 2] << 16)
    const value = (word >>> (bit & 7)) & ((1 << n) - 1)
    bit += n
    return value
  }

  function alphabet(lengths) {
    const codes = new Map()
    let code = 0
    for (let size = 1; size <= 15; size++) {
      code *= 2
      for (let i = 0; i < lengths.length; i++) {
        if (lengths[i] !== size) continue
        if (code >= 1 << size) throw new Error('Invalid tree')
        codes.set((1 << size) + code++, i)
      }
    }
    return () => {
      let key = 1
      for (let size = 1; size <= 15; size++) {
        key = 2 * key + bits(1)
        if (codes.has(key)) return codes.get(key)
      }
      throw new Error('Invalid code')
    }
  }

  function trees(kind) {
    if (kind === 1) {
      const fixed = Array.from({ length: 288 }, (_, i) => i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)
      return [alphabet(fixed), alphabet(Array(32).fill(5))]
    }
    const literals = bits(5) + 257
    const distances = bits(5) + 1
    const count = bits(4) + 4
    const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]
    const sizes = Array(19).fill(0)
    for (let i = 0; i < count; i++) sizes[order[i]] = bits(3)
    const next = alphabet(sizes)
    const lengths = []
    while (lengths.length < literals + distances) {
      const s = next()
      if (s < 16) lengths.push(s)
      else {
        if (s === 16 && !lengths.length) throw new Error('Missing length')
        const repeat = s === 16 ? bits(2) + 3 : s === 17 ? bits(3) + 3 : bits(7) + 11
        lengths.push(...Array(repeat).fill(s === 16 ? lengths.at(-1) : 0))
      }
    }
    if (lengths.length !== literals + distances || !lengths[256]) throw new Error('Invalid lengths')
    return [alphabet(lengths.slice(0, literals)), alphabet(lengths.slice(literals))]
  }

  const bases = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258]
  for (let block = 0; block < 256 && used < out.length; block++) {
    const final = bits(1)
    const kind = bits(2)
    if (kind === 3) throw new Error('Invalid block')
    if (!kind) {
      bit = (bit + 7) & ~7
      const n = bits(16)
      if (n + bits(16) !== 65535) throw new Error('Invalid size')
      for (let i = 0; i < n && used < out.length; i++) out[used++] = bits(8)
    } else {
      const [literal, distance] = trees(kind)
      while (used < out.length) {
        const s = literal()
        if (s < 256) { out[used++] = s; continue }
        if (s === 256) break
        if (s > 285) throw new Error('Invalid length')
        const n = bases[s - 257] + bits(s === 285 ? 0 : Math.max(0, ((s - 257) >> 2) - 1))
        const d = distance()
        const extra = (d >> 1) - 1
        const back = d < 4 ? d + 1 : ((2 + (d & 1)) << extra) + 1 + bits(extra)
        if (d > 29 || back > used) throw new Error('Invalid distance')
        for (let i = 0; i < n && used < out.length; i++, used++) out[used] = out[used - back]
      }
    }
    if (final) break
  }
  return out.subarray(0, used)
}

function pngText(r, type, b) {
  const end = b.indexOf(0)
  if (end < 1 || end > 79) return
  const key = decoder.decode(b.subarray(0, end))
  if (/^(prompt|workflow|parameters|negative prompt)$/i.test(key)) r.hasAiOrC2pa = true
  let p = end + 1
  const compressed = type === 'zTXt' || (type === 'iTXt' && b[p] === 1)
  if (type === 'zTXt') p++
  if (type === 'iTXt') {
    p += 2
    for (let i = 0; i < 2; i++) {
      const zero = b.indexOf(0, p)
      if (zero < 0) return
      p = zero + 1
    }
  }
  let value = b.subarray(p)
  if (compressed) {
    try { value = inflateText(value) }
    catch { return } // A broken text field must not hide later chunks.
  }
  readText(r, type, key, value, type === 'iTXt' ? 'utf-8' : 'latin1')
}

function segment(r, type, offset, length, keep = true) {
  r.segments.push({ type, offset, length, action: keep ? 'KEEP' : 'STRIP' })
  if (!keep) r.removableBytes += length
}

// Skip stuffed bytes, restart markers and intervening scans in progressive JPEGs.
function scanEnd(b, p) {
  while (p < b.length) {
    p = b.indexOf(255, p)
    if (p < 0) break
    while (b[p] === 255) p++
    const marker = b[p++]
    if (marker === 217) return p
    if (marker === 0 || marker === 1 || (marker >= 208 && marker <= 215)) continue
    if (p + 2 > b.length) break
    const length = b[p] * 256 + b[p + 1]
    if (length < 2) break
    p += length
  }
  return -1
}

function jpeg(r, b, keepIcc) {
  segment(r, 'SOI', 0, 2)
  const data = view(b)
  let p = 2
  while (p < b.length) {
    const start = p
    if (b[p] !== 255) return false
    while (b[p] === 255) p++
    const marker = b[p++]
    if (marker === 0 || marker === 216 || marker === 217) return false
    if (marker === 1 || (marker >= 208 && marker <= 215)) {
      segment(r, 'Standalone', start, p - start)
      continue
    }
    if (p + 2 > b.length) return false
    const size = data.getUint16(p)
    const end = p + size
    if (size < 2 || end > b.length) return false
    if (marker === 218) {
      const eoi = scanEnd(b, end)
      if (size < 6 || eoi < 0) return false
      segment(r, 'SOS', start, eoi - start)
      if (eoi < b.length) segment(r, 'Trailer', eoi, b.length - eoi, false)
      return true
    }

    const payload = b.subarray(p + 2, end)
    let type = ({ 196: 'DHT', 219: 'DQT', 221: 'DRI', 254: 'COM' })[marker]
    let keep = marker !== 254
    if (marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker)) {
      type = 'SOF' + (marker - 192)
      if (payload.length < 6) return false
      r.height = data.getUint16(p + 3)
      r.width = data.getUint16(p + 5)
    } else if (marker >= 224 && marker <= 239) {
      const app = marker - 224
      type = 'APP' + app
      keep = app === 0 || app === 14
      if (app === 1 && ascii(payload, 0, 6) === 'Exif\0\0') {
        exif(r, payload)
      } else if (app === 1) {
        readText(r, type, 'XMP', payload)
      } else if (app === 2 && ascii(payload, 0, 12) === 'ICC_PROFILE\0') {
        r.hasIccProfile = true
        keep = keepIcc
        entry(r, type, 'ICC profile', payload.length + ' bytes')
      } else if (app === 11) {
        if (ascii(payload, 0, 2) === 'JP' || /jumb|c2pa/i.test(decoder.decode(payload))) provenance(r, type)
      } else if (app === 13) entry(r, type, 'IPTC', payload.length + ' bytes')
    } else if (marker === 254) readText(r, type, 'Comment', payload)
    segment(r, type ?? 'FF' + marker.toString(16), start, end - start, keep)
    p = end
  }
  return false
}

const pngKeep = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND', 'pHYs',
  'gAMA', 'cHRM', 'sRGB', 'acTL', 'fcTL', 'fdAT'])

function png(r, b, keepIcc) {
  const data = view(b)
  segment(r, 'Signature', 0, 8)
  let pixels = 0
  for (let p = 8; p + 12 <= b.length;) {
    const n = data.getUint32(p)
    const type = ascii(b, p + 4, 4)
    const end = p + n + 12
    if (end > b.length || (p === 8) !== (type === 'IHDR')) return false
    const payload = b.subarray(p + 8, end - 4)
    let keep = pngKeep.has(type)
    switch (type) {
      case 'IHDR':
        if (n !== 13) return false
        r.width = data.getUint32(p + 8)
        r.height = data.getUint32(p + 12)
        if (!r.width || !r.height) return false
        break
      case 'IDAT': pixels += n; break
      case 'eXIf': exif(r, payload); break
      case 'caBX': provenance(r, type); break
      case 'iCCP':
        keep = keepIcc
        r.hasIccProfile = true
        entry(r, type, 'ICC profile', n + ' bytes')
        break
      case 'tEXt': case 'zTXt': case 'iTXt': pngText(r, type, payload); break
      case 'tIME':
        if (n === 7) entry(r, type, 'Modified (UTC)', [data.getUint16(p + 8), ...payload.subarray(2)].join(' '))
        break
    }
    segment(r, type, p, end - p, keep)
    if (type === 'IEND') {
      if (end < b.length) segment(r, 'Trailer', end, b.length - end, false)
      return n === 0 && pixels > 0
    }
    p = end
  }
  return false
}

const webpKeep = new Set(['VP8X', 'VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ANMF'])

function webp(r, b, keepIcc) {
  const data = view(b)
  const limit = data.getUint32(4, true) + 8
  segment(r, 'RIFF', 0, 12)
  let pixels = false
  let extended = false
  let p = 12
  while (p + 8 <= Math.min(limit, b.length)) {
    const type = ascii(b, p, 4)
    const n = data.getUint32(p + 4, true)
    const end = p + 8 + n + (n & 1)
    if (end > limit || end > b.length) return false
    const payload = b.subarray(p + 8, p + 8 + n)
    let keep = webpKeep.has(type)
    switch (type) {
      case 'VP8X':
        if (n !== 10 || extended) return false
        extended = true
        r.width = (data.getUint32(p + 12, true) & 0xffffff) + 1
        r.height = (data.getUint32(p + 14, true) >>> 8) + 1
        entry(r, type, 'Feature flags', '0x' + payload[0].toString(16).padStart(2, '0'))
        break
      case 'VP8L':
        if (n < 5 || payload[0] !== 47) return false
        if (!extended) {
          const dims = data.getUint32(p + 9, true)
          r.width = (dims & 16383) + 1
          r.height = ((dims >>> 14) & 16383) + 1
        }
        pixels = true
        break
      case 'VP8 ':
        if (n < 10 || ascii(payload, 3, 3) !== '\x9d\x01\x2a') return false
        if (!extended) {
          r.width = data.getUint16(p + 14, true) & 16383
          r.height = data.getUint16(p + 16, true) & 16383
        }
        pixels = true
        break
      case 'ANMF':
        if (n < 16) return false
        pixels = true
        break
      case 'EXIF': exif(r, payload); break
      case 'XMP ': readText(r, type, 'XMP', payload); break
      case 'C2PA': case 'JUMB': provenance(r, type); break
      case 'ICCP':
        r.hasIccProfile = true
        keep = keepIcc
        entry(r, type, 'ICC profile', n + ' bytes')
        break
    }
    segment(r, type, p, end - p, keep)
    p = end
  }
  return pixels && !!r.width && !!r.height && p === limit && limit === b.length
}

function parse(b, keepIcc) {
  const format = detectImageFormat(b)
  const report = {
    format, mime: format === 'unknown' ? 'application/octet-stream' : 'image/' + format,
    byteLength: b.length, width: null, height: null, orientation: null,
    hasExif: false, hasGps: false, hasAiOrC2pa: false, hasIccProfile: false,
    gps: null, entries: [], segments: [], removableBytes: 0
  }
  const walk = { jpeg, png, webp }[format]
  const valid = walk ? walk(report, b, keepIcc) : false
  return { report, valid }
}

export function inspectImageMetadata(input) {
  return parse(asBytes(input), true).report
}

const streams = new Set(['SOS', 'IDAT', 'fdAT', 'VP8 ', 'VP8L', 'ALPH', 'ANMF'])

export function stripImageMetadata(input, options = {}) {
  const b = asBytes(input)
  const keepIcc = options.keepIccProfile !== false
  const { report: before, valid } = parse(b, keepIcc)
  if (before.format === 'unknown') throw new Error('UNSUPPORTED_IMAGE_FORMAT')
  if (!valid) throw new Error('CORRUPT_' + before.format.toUpperCase() + '_STREAM')

  const bytes = new Uint8Array(b.length - before.removableBytes)
  let cursor = 0
  let pixelStreamPreserved = true
  for (const { type, offset, length, action } of before.segments) {
    if (action === 'STRIP') continue
    bytes.set(b.subarray(offset, offset + length), cursor)
    if (before.format === 'webp' && type === 'VP8X') {
      const icc = keepIcc && before.hasIccProfile ? 0x20 : 0
      bytes[cursor + 8] = (bytes[cursor + 8] & ~0x2c) | icc
    }
    if (streams.has(type)) {
      for (let i = 0; i < length; i++) {
        if (b[offset + i] !== bytes[cursor + i]) pixelStreamPreserved = false
      }
    }
    cursor += length
  }
  if (before.format === 'webp') view(bytes).setUint32(4, bytes.length - 8, true)
  const after = inspectImageMetadata(bytes)
  return { bytes, before, after, removedBytes: b.length - bytes.length, pixelStreamPreserved }
}
