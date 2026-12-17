const decoder = new TextDecoder()
const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10]
const ai = /midjourney|stable[ _-]?diffusion|comfyui|automatic1111|dall[ ·_-]?e\b|gemini|synthid|c2pa|trainedAlgorithmicMedia/i
const textLimit = 256 * 1024
const segmentLimit = 16_384

const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype)
const taBuffer = Object.getOwnPropertyDescriptor(TypedArrayProto, 'buffer').get
const taOffset = Object.getOwnPropertyDescriptor(TypedArrayProto, 'byteOffset').get
const taLength = Object.getOwnPropertyDescriptor(TypedArrayProto, 'byteLength').get
const dvBuffer = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer').get
const dvOffset = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset').get
const dvLength = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength').get
const abByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get

function isNonSharedArrayBuffer(buf) {
  try {
    abByteLength.call(buf)
    return true
  } catch {
    return false
  }
}

function asBytes(input, snapshotShared = true) {
  let buf, off, len
  if (ArrayBuffer.isView(input)) {
    try {
      buf = taBuffer.call(input)
      off = taOffset.call(input)
      len = taLength.call(input)
    } catch {
      buf = dvBuffer.call(input)
      off = dvOffset.call(input)
      len = dvLength.call(input)
    }
  } else {
    const raw = new Uint8Array(input)
    buf = taBuffer.call(raw)
    off = 0
    len = taLength.call(raw)
  }
  const cleanView = new Uint8Array(buf, off, len)
  if (!snapshotShared || isNonSharedArrayBuffer(buf)) return cleanView
  const copy = new Uint8Array(len)
  copy.set(cleanView)
  return copy
}

function ascii(b, offset, size) {
  return String.fromCharCode(...b.subarray(offset, offset + size))
}

function view(b) {
  return new DataView(b.buffer, b.byteOffset, b.byteLength)
}

export function detectImageFormat(input) {
  const b = asBytes(input, false)
  if (b[0] === 255 && b[1] === 216) return 'jpeg'
  if (pngSignature.every((v, i) => b[i] === v)) return 'png'
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return 'webp'
  return 'unknown'
}

const entryCounts = new WeakMap()

function entry(r, source, tag, value) {
  if (value == null || value === '') return
  if (source === 'Limit') {
    if (r.entries.length < 4099) r.entries.push({ source, tag, value })
    return
  }
  const count = entryCounts.get(r) ?? 0
  if (count < 4093) {
    entryCounts.set(r, count + 1)
    r.entries.push({ source, tag, value })
  } else if (count === 4093) {
    entryCounts.set(r, 4094)
    r.entries.push({ source: 'Limit', tag: 'Entry limit', value: 'Metadata entry cap (4,093) reached' })
  }
}

function addLimit(r, budget, key, tag, value) {
  if (budget.limits.has(key)) return
  budget.limits.add(key)
  entry(r, 'Limit', tag, value)
}

function noteLimit(r, budget) {
  addLimit(r, budget, 'text', 'Inspection limit', 'Text decoding budget reached')
}

function stepLimit(r, budget) {
  addLimit(r, budget, 'step', 'Segment limit', 'Container traversal limit reached')
  return false
}

function readText(r, budget, source, tag, bytes, encoding, compressed = false) {
  if (!budget.textFields || !budget.textBytes || (compressed && !budget.inflateBlocks)) {
    noteLimit(r, budget)
    return
  }
  budget.textFields--
  let truncated = false
  if (compressed) {
    budget.truncated = false
    try { bytes = inflateText(bytes, budget) }
    catch { bytes = new Uint8Array() } // A broken field must not hide later chunks.
    truncated = budget.truncated
  } else {
    const cap = Math.min(textLimit, budget.textBytes)
    truncated = bytes.length > cap
    bytes = bytes.subarray(0, cap)
    budget.textBytes -= bytes.length
  }
  const d = encoding ? new TextDecoder(encoding) : decoder
  const value = d.decode(bytes)
  if (source === 'APP11') {
    if (/jumb|c2pa/i.test(value)) provenance(r, source)
  } else {
    const text = value.replace(/\0/g, '').trim()
    if (ai.test(text)) r.hasAiOrC2pa = true
    entry(r, source, tag, text.slice(0, 1024))
  }
  if (truncated) noteLimit(r, budget)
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

function exif(r, budget, bytes) {
  r.hasExif = true
  const b = bytes.length >= 6 && ascii(bytes, 0, 6) === 'Exif\0\0' ? bytes.subarray(6) : bytes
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
    const count = u16(start)
    const seen = new Set()
    for (let i = 0; i < count; i++) {
      const p = start + 2 + 12 * i
      if (p + 12 > b.length) break
      if (!budget.ifdEntries) {
        addLimit(r, budget, 'ifd', 'Directory limit', 'TIFF directory entry budget reached')
        break
      }
      budget.ifdEntries--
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
        readText(r, budget, name, tag, raw, encoding)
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

function adler32(b) {
  let s1 = 1, s2 = 0
  for (let i = 0; i < b.length; i++) {
    s1 = (s1 + b[i]) % 65521
    s2 = (s2 + s1) % 65521
  }
  return ((s2 << 16) | s1) >>> 0
}

function validZlibHeader(b, minSize = 8, minFinalStored = 0, fullLength = b.length) {
  if (fullLength < minSize || b.length < Math.min(minSize, 7) || (b[0] & 15) !== 8 || b[0] > 120 ||
      (b[1] & 32) || ((b[0] * 256 + b[1]) % 31) || (b[2] & 6) === 6) return false
  if (!(b[2] & 6)) {
    if (fullLength < 11 || b.length < 7) return false
    const len = b[3] | (b[4] << 8), nlen = b[5] | (b[6] << 8)
    if (len + nlen !== 65535 || 11 + len > fullLength || ((b[2] & 1) && len < minFinalStored)) return false
  }
  return true
}

function buildHuffmanMap(lengths) {
  const codes = new Map()
  let code = 0, assigned = 0
  for (let size = 1; size <= 15; size++) {
    code *= 2
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] !== size) continue
      if (code >= 1 << size) throw new Error('Invalid tree')
      codes.set((1 << size) + code++, i)
      assigned++
    }
  }
  if (assigned && code !== 32768 && !(assigned === 1 && code === 16384)) {
    throw new Error('Incomplete tree')
  }
  return codes
}

const fixedLiteralMap = buildHuffmanMap(
  Array.from({ length: 288 }, (_, i) => i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)
)
const fixedDistanceMap = buildHuffmanMap(Array(32).fill(5))

// PNG text, iCCP and stream probes use zlib. Decode within bounded budgets.
function inflateText(input, budget, limit = textLimit, exactStream = false, fullLength = input.length, stopAtLimit = false) {
  if (!validZlibHeader(input, 8, 0, fullLength)) {
    if (exactStream) throw new Error('Invalid zlib header')
    return new Uint8Array()
  }
  let bit = 16
  const bitLimit = (input.length === fullLength ? input.length - 4 : input.length) * 8
  const windowSize = 1 << ((input[0] >>> 4) + 8)
  const maxOut = Math.min(limit, budget.textBytes)
  let out = new Uint8Array(Math.min(maxOut, 1024))
  let used = 0
  function put(byte) {
    if (used === out.length) {
      const larger = new Uint8Array(Math.min(maxOut, used * 2))
      larger.set(out)
      out = larger
    }
    out[used++] = byte
    budget.textBytes--
  }
  function bits(n) {
    if (bit + n > bitLimit) throw new Error('Invalid text')
    const p = bit >>> 3
    const word = input[p] | (input[p + 1] << 8) | (input[p + 2] << 16)
    const value = (word >>> (bit & 7)) & ((1 << n) - 1)
    bit += n
    return value
  }

  function decodeWith(codes) {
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
    if (kind === 1) return [decodeWith(fixedLiteralMap), decodeWith(fixedDistanceMap)]
    const literals = bits(5) + 257
    const distances = bits(5) + 1
    if (literals > 286 || distances > 30) throw new Error('Invalid dynamic header')
    const count = bits(4) + 4
    const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]
    const sizes = Array(19).fill(0)
    for (let i = 0; i < count; i++) sizes[order[i]] = bits(3)
    const next = decodeWith(buildHuffmanMap(sizes))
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
    return [decodeWith(buildHuffmanMap(lengths.slice(0, literals))),
      decodeWith(buildHuffmanMap(lengths.slice(literals)))]
  }

  const bases = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258]
  let done = false
  while (budget.inflateBlocks) {
    budget.inflateBlocks--
    const final = bits(1)
    const kind = bits(2)
    if (kind === 3) throw new Error('Invalid block')
    let blockDone = false
    if (!kind) {
      bit = (bit + 7) & ~7
      const n = bits(16)
      if (n + bits(16) !== 65535 || (bit >>> 3) + n + 4 > fullLength) throw new Error('Invalid size')
      let i = 0
      for (; i < n && used < maxOut; i++) put(bits(8))
      blockDone = i === n
    } else {
      const [literal, distance] = trees(kind)
      while (true) {
        if (stopAtLimit && used === maxOut) break
        const s = literal()
        if (s === 256) { blockDone = true; break }
        if (used === maxOut) break
        if (s < 256) { put(s); continue }
        if (s > 285) throw new Error('Invalid length')
        const n = bases[s - 257] + bits(s === 285 ? 0 : Math.max(0, ((s - 257) >> 2) - 1))
        const d = distance()
        const extra = (d >> 1) - 1
        const back = d < 4 ? d + 1 : ((2 + (d & 1)) << extra) + 1 + bits(extra)
        if (d > 29 || back > used || back > windowSize) throw new Error('Invalid distance')
        let i = 0
        for (; i < n && used < maxOut; i++) put(out[used - back])
        if (i < n) break
      }
    }
    if (stopAtLimit && used === maxOut) {
      done = true
      break
    }
    if (final) {
      done = blockDone
      break
    }
    if (!blockDone) break
  }
  const slice = out.subarray(0, used)
  if (!done) budget.truncated = true
  if (exactStream) {
    const trailer = (bit + 7) >>> 3
    if (!done || trailer + 4 !== input.length || view(input).getUint32(trailer) !== adler32(slice)) {
      throw new Error('Invalid zlib stream')
    }
  }
  return slice
}

const iccDisplayClasses = new Set(['scnr', 'mntr', 'prtr', 'spac'])
const iccAllClasses = new Set(['scnr', 'mntr', 'prtr', 'link', 'spac', 'abst', 'nmcl'])
const iccSpaces = new Set([
  'XYZ ', 'Lab ', 'Luv ', 'YCbr', 'Yxy ', 'RGB ', 'GRAY', 'HSV ', 'HLS ', 'CMYK', 'CMY ',
  '2CLR', '3CLR', '4CLR', '5CLR', '6CLR', '7CLR', '8CLR', '9CLR', 'ACLR', 'BCLR', 'CCLR', 'DCLR', 'ECLR', 'FCLR'
])
const iccPlatforms = new Set(['\0\0\0\0', 'APPL', 'MSFT', 'SGI ', 'SUNW', 'TGNT'])

function validIccFourCc(b, offset) {
  if (b[offset] === 0 && b[offset + 1] === 0 && b[offset + 2] === 0 && b[offset + 3] === 0) return true
  for (let i = 0; i < 4; i++) {
    if (b[offset + i] < 32 || b[offset + i] > 126) return false
  }
  return true
}

function zeroRange(chunks, start, end) {
  if (start >= end) return true
  let pos = 0
  for (const c of chunks) {
    const next = pos + c.length
    if (next > start && pos < end) {
      const from = Math.max(0, start - pos), to = Math.min(c.length, end - pos)
      for (let i = from; i < to; i++) {
        if (c[i] !== 0) return false
      }
    }
    pos = next
    if (pos >= end) break
  }
  return pos >= end
}

function validIcc(bytes, totalLength = bytes.length, expectedSpace = null, chunks = [bytes]) {
  if (totalLength < 132 || bytes.length < 132) return false
  const d = view(bytes)
  const cls = ascii(bytes, 12, 4), space = ascii(bytes, 16, 4), pcs = ascii(bytes, 20, 4)
  const major = bytes[8], minor = bytes[9]
  const validClass = expectedSpace ? iccDisplayClasses.has(cls) : iccAllClasses.has(cls)
  const validPcs = cls === 'link' && !expectedSpace ? iccSpaces.has(pcs) : (pcs === 'XYZ ' || pcs === 'Lab ')
  const validSpace = expectedSpace
    ? space === expectedSpace
    : cls === 'abst' ? (space === 'XYZ ' || space === 'Lab ') : iccSpaces.has(space)
  if (d.getUint32(0) !== totalLength || ascii(bytes, 36, 4) !== 'acsp' ||
      (major !== 2 && major !== 4) || (major === 4 && (totalLength & 3)) ||
      (minor >>> 4) > 9 || (minor & 15) > 9 || bytes[10] || bytes[11] ||
      !validClass || !validPcs || !validSpace ||
      !iccPlatforms.has(ascii(bytes, 40, 4)) ||
      !validIccFourCc(bytes, 4) || !validIccFourCc(bytes, 48) ||
      !validIccFourCc(bytes, 52) || !validIccFourCc(bytes, 80) ||
      (d.getUint32(44) & 0x0000fffc) || (d.getUint32(60) & 0xfffffff0) ||
      d.getUint32(64) > 3 || d.getUint32(68) !== 0x0000f6d6 ||
      d.getUint32(72) !== 0x00010000 || d.getUint32(76) !== 0x0000d32d) return false
  const year = d.getUint16(24), month = d.getUint16(26), day = d.getUint16(28)
  const leap = !(year % 4) && (!!(year % 100) || !(year % 400))
  const maxDay = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31
  if (!year || month < 1 || month > 12 || day < 1 || day > maxDay ||
      d.getUint16(30) > 23 || d.getUint16(32) > 59 || d.getUint16(34) > 59) return false
  for (let i = major === 2 ? 84 : 100; i < 128; i++) {
    if (bytes[i]) return false
  }
  const tags = d.getUint32(128), tableEnd = 132 + tags * 12
  if (!tags || tableEnd > totalLength || bytes.length < tableEnd) return false
  const sigs = new Uint32Array(tags)
  const offs = new Uint32Array(tags), ends = new Uint32Array(tags), idx = new Uint32Array(tags)
  for (let i = 0; i < tags; i++) {
    const pos = 132 + i * 12
    for (let k = 0; k < 4; k++) {
      if (bytes[pos + k] < 32 || bytes[pos + k] > 126) return false
    }
    sigs[i] = d.getUint32(pos)
    const off = d.getUint32(pos + 4), len = d.getUint32(pos + 8)
    if (off < tableEnd || (off & 3) || len < 8 || off + len > totalLength) return false
    offs[i] = off
    ends[i] = off + len
    idx[i] = i
  }
  sigs.sort()
  for (let i = 1; i < tags; i++) {
    if (sigs[i] === sigs[i - 1]) return false
  }
  idx.sort((a, b) => (offs[a] - offs[b]) || (ends[a] - ends[b]))
  if (!zeroRange(chunks, tableEnd, offs[idx[0]])) return false
  for (let i = 1; i < tags; i++) {
    const prev = idx[i - 1], cur = idx[i]
    if (offs[cur] === offs[prev] && ends[cur] === ends[prev]) continue
    if (offs[cur] < ends[prev] || !zeroRange(chunks, ends[prev], offs[cur])) return false
  }
  return zeroRange(chunks, ends[idx[tags - 1]], totalLength)
}

function validPngKeyword(b) {
  if (b.length < 1 || b.length > 79 || b[0] === 32 || b[b.length - 1] === 32) return false
  for (let i = 0; i < b.length; i++) {
    const c = b[i]
    if (c < 32 || (c > 126 && c < 161) || (c === 32 && b[i - 1] === 32)) return false
  }
  return true
}

function pngText(r, budget, type, b) {
  const end = b.subarray(0, 80).indexOf(0)
  if (end < 1 || end > 79) return
  const key = ascii(b, 0, end)
  if (/^(prompt|workflow|parameters|negative prompt)$/i.test(key)) r.hasAiOrC2pa = true
  let p = end + 1
  const compressed = type === 'zTXt' || (type === 'iTXt' && b[p] === 1)
  if (type === 'zTXt' && b[p++] !== 0) return
  if (type === 'iTXt') {
    if (!(b[p] <= 1 && (!b[p] || b[p + 1] === 0))) return
    p += 2
    for (let i = 0; i < 2; i++) {
      const zero = b.indexOf(0, p)
      if (zero < 0) return
      p = zero + 1
    }
  }
  readText(r, budget, type, key, b.subarray(p), type === 'iTXt' ? 'utf-8' : 'latin1', compressed)
}

function segment(r, type, offset, length, keep = true) {
  r.segments.push({ type, offset, length, action: keep ? 'KEEP' : 'STRIP' })
  if (!keep) r.removableBytes += length
}

function scanMcuSpan(span, factor, ns, maxFactor, unit) {
  return ns === 1
    ? Math.ceil(Math.ceil((span * factor) / maxFactor) / unit)
    : Math.ceil(span / (maxFactor * unit))
}

// Stuffed bytes and restart markers belong to the current entropy-coded scan.
function ecsEnd(b, p, restartActive, allowEmptyInterval = false) {
  let hasEntropy = allowEmptyInterval, nextRst = 0, rstCount = 0
  while (p < b.length) {
    const start = b.indexOf(255, p)
    if (start < 0) return null
    if (start > p) hasEntropy = true
    p = start + 1
    while (b[p] === 255) p++
    if (p === b.length) return null
    const marker = b[p++]
    if (marker === 0) {
      if (p - start > 2) return null
      hasEntropy = true
      continue
    }
    if (marker >= 208 && marker <= 215) {
      if (!restartActive || !hasEntropy || marker !== 208 + nextRst) return null
      nextRst = (nextRst + 1) & 7
      rstCount++
      hasEntropy = allowEmptyInterval
      continue
    }
    return hasEntropy ? { nextMarker: start, rstCount } : null
  }
  return null
}

function parseJpegTable(marker, b, dqtTables, dhtDc, dhtAc, tableFlags) {
  if (marker === 221) return b.length === 2
  if (marker === 204) {
    if (!b.length || b.length & 1) return false
    for (let q = 0; q < b.length; q += 2) {
      const tc = b[q] >>> 4, tb = b[q] & 15, cs = b[q + 1]
      if (tc > 1 || tb > 3 || (tc ? (cs < 1 || cs > 63) : (cs & 15) > (cs >>> 4))) return false
    }
    return true
  }
  if (marker === 219) {
    if (!b.length) return false
    for (let q = 0; q < b.length;) {
      const pq = b[q] >>> 4, tq = b[q] & 15, step = pq ? 2 : 1, end = q + 1 + 64 * step
      if (pq > 1 || tq > 3 || end > b.length) return false
      for (let i = q + 1; i < end; i += step) {
        if (!b[i] && (!pq || !b[i + 1])) return false
      }
      if (pq) tableFlags.has16BitDqt = true
      dqtTables.set(tq, pq)
      q = end
    }
    return true
  }
  if (!b.length) return false
  for (let q = 0; q < b.length;) {
    if (q + 17 > b.length) return false
    const tc = b[q] >>> 4, th = b[q] & 15
    if (tc > 1 || th > 3) return false
    let sum = 0, space = 0
    for (let i = 1; i <= 16; i++) {
      const n = b[q + i]
      sum += n
      space = space * 2 + n
      if (space >= (1 << i)) return false
    }
    if (!sum || sum > (tc ? 256 : 17) || q + 17 + sum > b.length) return false
    let maxCat = 0, hasEobRun = false
    const seenSym = new Set()
    for (let i = 0; i < sum; i++) {
      const v = b[q + 17 + i]
      if (seenSym.has(v)) return false
      seenSym.add(v)
      if (!tc) {
        if (v > 16) return false
        if (v > maxCat) maxCat = v
      } else {
        const ssss = v & 15
        if (!ssss) {
          if (v > 0xf0) return false
          if (v !== 0 && v !== 0xf0) hasEobRun = true
        } else if (ssss > 14) return false
        if (ssss > maxCat) maxCat = ssss
      }
    }
    if (th > tableFlags.maxTableId) tableFlags.maxTableId = th
    if (tc) {
      if (maxCat > tableFlags.maxAcCat) tableFlags.maxAcCat = maxCat
      if (hasEobRun) tableFlags.hasEobRun = true
      dhtAc.set(th, { maxCat, hasEobRun })
    } else {
      if (maxCat > tableFlags.maxDcCat) tableFlags.maxDcCat = maxCat
      dhtDc.set(th, maxCat)
    }
    q += 17 + sum
  }
  return true
}

function jpeg(r, b, keepIcc, budget) {
  segment(r, 'SOI', 0, 2)
  const data = view(b)
  const iccParts = []
  const frameComponents = new Map(), scannedComponents = new Set(), dcBits = new Map(), acBits = new Map()
  const dqtTables = new Map(), dhtDc = new Map(), dhtAc = new Map()
  const tableFlags = { has16BitDqt: false, maxTableId: 0, maxDcCat: 0, maxAcCat: 0, hasEobRun: false }
  let p = 2
  let sof = -1, precision = 0, maxH = 1, maxV = 1, restartInterval = 0, needDnl = false, pendingDnlRst = null
  let hasScan = false, seenJfif = false, seenAdobe = false, seenDac = false, seenTem = false
  try {
    while (p < b.length) {
      if (!budget.steps) return stepLimit(r, budget)
      budget.steps--
      const start = p
      if (b[p] !== 255) return false
      while (b[p] === 255) p++
      const marker = b[p++]
      const markerStart = p - 2
      if (marker === 0 || marker === 200 || marker === 216 || (marker >= 208 && marker <= 215)) return false
      if (needDnl && hasScan && marker !== 220) return false
      if (marker === 217) {
        const progressive = [2, 6, 10, 14].includes(sof)
        const arith = [9, 10, 11].includes(sof)
        if (!hasScan || !r.height || scannedComponents.size !== frameComponents.size ||
            (progressive && dcBits.size !== frameComponents.size) || ((seenDac || seenTem) && !arith)) return false
        const lossless = sof === 3 || sof === 11
        if (!lossless && ((precision === 8 && tableFlags.has16BitDqt) ||
            tableFlags.maxDcCat > (precision === 12 ? 15 : 11) ||
            tableFlags.maxAcCat > (precision === 12 ? 14 : 10) ||
            (!progressive && tableFlags.hasEobRun))) return false
        if (sof === 0 && tableFlags.maxTableId > 1) return false
        segment(r, 'EOI', start, p - start)
        if (p < b.length) segment(r, 'Trailer', p, b.length - p, false)
        return true
      }
      if (marker === 1) {
        if (sof >= 0 && ![9, 10, 11].includes(sof)) return false
        seenTem = true
        segment(r, 'Standalone', start, p - start)
        continue
      }
      if (p + 2 > b.length) return false
      const size = data.getUint16(p)
      const end = p + size
      if (size < 2 || end > b.length) return false
      if (marker === 220) {
        const lines = size === 4 ? data.getUint16(p + 2) : 0
        if (!needDnl || !hasScan || !lines) return false
        if (pendingDnlRst && pendingDnlRst.ri) {
          const mcuRows = scanMcuSpan(lines, pendingDnlRst.v, pendingDnlRst.ns, maxV, pendingDnlRst.unit)
          if (pendingDnlRst.rstCount !== Math.floor((pendingDnlRst.mcuCols * mcuRows - 1) / pendingDnlRst.ri)) return false
        }
        pendingDnlRst = null
        r.height = lines
        needDnl = false
        segment(r, 'DNL', start, end - start)
        p = end
        continue
      }
      if (marker === 218) {
        const ns = b[p + 2], ss = b[end - 3], se = b[end - 2], ah = b[end - 1] >>> 4, al = b[end - 1] & 15
        const lossless = [3, 7, 11, 15].includes(sof)
        const progressive = [2, 6, 10, 14].includes(sof)
        const arith = [9, 10, 11, 13, 14, 15].includes(sof)
        if (sof < 0 || !r.width || ns < 1 || ns > 4 || ns > frameComponents.size || size !== 6 + 2 * ns ||
            (lossless ? (ss < 1 || ss > 7 || se !== 0 || ah !== 0 || al >= precision)
              : progressive ? (ss > se || se > 63 || ah > 13 || al > 13 ||
                  (ah && ah !== al + 1) || (!ss ? se !== 0 : ns !== 1))
              : (ss !== 0 || se !== 63 || ah !== 0 || al !== 0))) return false
        const scanComponents = new Set()
        const maxTable = sof === 0 ? 1 : 3
        const maxDcCat = lossless ? 16 : precision === 12 ? 15 : 11
        const maxAcCat = precision === 12 ? 14 : 10
        let mcuBlocks = 0, prevIndex = -1
        for (let i = 0; i < ns; i++) {
          const id = b[p + 3 + 2 * i], tdTa = b[p + 4 + 2 * i], td = tdTa >>> 4, ta = tdTa & 15
          const comp = frameComponents.get(id)
          if (!comp || comp.index <= prevIndex || scanComponents.has(id) ||
              (!progressive && scannedComponents.has(id)) ||
              td > maxTable || ta > maxTable ||
              (lossless && ta !== 0) ||
              (progressive && (!ss ? (ta !== 0 || (!arith && ah && td !== 0)) : td !== 0))) return false
          prevIndex = comp.index
          if (!lossless && (!dqtTables.has(comp.tq) || (sof === 0 && dqtTables.get(comp.tq) !== 0))) return false
          if (!arith) {
            if ((lossless || (!ss && (!progressive || !ah))) &&
                (!dhtDc.has(td) || dhtDc.get(td) > maxDcCat)) return false
            if (se > 0) {
              const ac = dhtAc.get(ta)
              if (!ac || ac.maxCat > maxAcCat || (!progressive && ac.hasEobRun)) return false
            }
          }
          if (progressive && (!ss ? (ah ? dcBits.get(id) !== ah : dcBits.has(id)) : !dcBits.has(id))) return false
          mcuBlocks += comp.blocks
          scanComponents.add(id)
        }
        if (ns > 1 && mcuBlocks > 10) return false
        if (progressive && ss) {
          const id = b[p + 3]
          let bands = acBits.get(id)
          if (!bands) acBits.set(id, bands = Array(64))
          for (let k = ss; k <= se; k++) {
            if (ah ? bands[k] !== ah : bands[k] !== undefined) return false
          }
          for (let k = ss; k <= se; k++) bands[k] = al
        }
        for (const id of scanComponents) {
          scannedComponents.add(id)
          if (progressive && !ss) dcBits.set(id, al)
        }
        const ecs = ecsEnd(b, end, restartInterval > 0, arith)
        if (!ecs) return false
        const firstComp = frameComponents.get(b[p + 3])
        const unit = lossless ? 1 : 8
        const mcuCols = scanMcuSpan(r.width, firstComp.h, ns, maxH, unit)
        if (restartInterval && lossless && restartInterval % mcuCols !== 0) return false
        if (needDnl) {
          pendingDnlRst = { rstCount: ecs.rstCount, ri: restartInterval, mcuCols, v: firstComp.v, ns, unit }
        } else if (restartInterval) {
          const mcuRows = scanMcuSpan(r.height, firstComp.v, ns, maxV, unit)
          if (ecs.rstCount !== Math.floor((mcuCols * mcuRows - 1) / restartInterval)) return false
        }
        segment(r, 'SOS', start, ecs.nextMarker - start)
        hasScan = true
        p = ecs.nextMarker
        continue
      }

      const payload = b.subarray(p + 2, end)
      let type = ({ 196: 'DHT', 204: 'DAC', 219: 'DQT', 221: 'DRI' })[marker]
      if (type) {
        if (!parseJpegTable(marker, payload, dqtTables, dhtDc, dhtAc, tableFlags)) return false
        if (marker === 204) seenDac = true
        if (marker === 221) restartInterval = data.getUint16(p + 2)
      }
      let keep = !!type
      if ([192, 193, 194, 195, 201, 202, 203].includes(marker)) {
        const mode = marker - 192, prec = payload[0], nf = payload[5]
        const losslessMode = mode === 3 || mode === 11
        const progressiveMode = mode === 2 || mode === 10
        const validPrec = mode === 0 ? prec === 8 : losslessMode ? (prec >= 2 && prec <= 16) : (prec === 8 || prec === 12)
        type = 'SOF' + mode
        if (sof >= 0 || !validPrec || !nf || (progressiveMode && nf > 4) || payload.length !== 6 + 3 * nf) return false
        for (let i = 0; i < nf; i++) {
          const id = payload[6 + 3 * i], hv = payload[7 + 3 * i], tq = payload[8 + 3 * i]
          const h = hv >>> 4, v = hv & 15
          if (frameComponents.has(id) || h < 1 || h > 4 || v < 1 || v > 4 || (losslessMode ? tq !== 0 : tq > 3)) return false
          if (h > maxH) maxH = h
          if (v > maxV) maxV = v
          frameComponents.set(id, { index: i, tq, h, v, blocks: h * v })
        }
        const height = data.getUint16(p + 3)
        r.width = data.getUint16(p + 5)
        if (!r.width) return false
        if (height) r.height = height
        else needDnl = true
        sof = mode
        precision = prec
        keep = true
      } else if (marker >= 224 && marker <= 239) {
        const app = marker - 224
        type = 'APP' + app
        if (app === 0 && !hasScan && !seenJfif && payload.length >= 14 &&
            ascii(payload, 0, 5) === 'JFIF\0' && payload[5] === 1 && payload[6] <= 2 &&
            payload[7] <= 2 && (payload[8] || payload[9]) && (payload[10] || payload[11]) &&
            payload.length === 14 + 3 * payload[12] * payload[13]) {
          seenJfif = true
          if (payload.length > 14 || payload[12] || payload[13]) {
            entry(r, type, 'JFIF thumbnail', (payload.length - 14) + ' bytes')
          }
          if (markerStart > start) segment(r, 'APP0 padding', start, markerStart - start, false)
          segment(r, type, markerStart, 18)
          if (end - markerStart > 18) {
            segment(r, 'APP0 thumbnail', markerStart + 18, end - markerStart - 18, false)
          }
          p = end
          continue
        } else if (app === 0 && ascii(payload, 0, 5) === 'JFXX\0') {
          entry(r, type, 'JFXX thumbnail', payload.length + ' bytes')
        } else if (app === 14 && !hasScan && !seenAdobe && payload.length === 12 &&
            ascii(payload, 0, 5) === 'Adobe' && data.getUint16(p + 7) === 100 &&
            !(payload[7] & 0x7f) && !payload[8] && !payload[9] && !payload[10] && payload[11] <= 2) {
          seenAdobe = true
          if (markerStart > start) segment(r, 'APP14 padding', start, markerStart - start, false)
          segment(r, type, markerStart, 16)
          p = end
          continue
        } else if (app === 1 && payload.length >= 6 && ascii(payload, 0, 6) === 'Exif\0\0') {
          exif(r, budget, payload)
        } else if (app === 1) {
          readText(r, budget, type, 'XMP', payload)
        } else if (app === 2 && payload.length > 14 && ascii(payload, 0, 12) === 'ICC_PROFILE\0') {
          iccParts.push({ index: r.segments.length, seq: payload[12], total: payload[13], data: payload.subarray(14) })
        } else if (app === 11) {
          if (ascii(payload, 0, 2) === 'JP') provenance(r, type)
          else readText(r, budget, type, null, payload)
        } else if (app === 13) entry(r, type, 'IPTC', payload.length + ' bytes')
      } else if (marker === 254) {
        type = 'COM'
        readText(r, budget, type, 'Comment', payload)
      } else if (!type) return false
      segment(r, type, start, end - start, keep)
      p = end
    }
    return false
  } finally {
    const total = iccParts[0]?.total
    if (total && iccParts.length === total) {
      const ordered = Array(total)
      let totalBytes = 0, ok = true
      for (const part of iccParts) {
        if (part.total !== total || part.seq < 1 || part.seq > total || ordered[part.seq - 1]) { ok = false; break }
        ordered[part.seq - 1] = part
        totalBytes += part.data.length
      }
      if (ok && totalBytes >= 132) {
        const copyPrefix = n => {
          const out = new Uint8Array(n)
          let filled = 0
          for (const part of ordered) {
            if (filled >= n) break
            const slice = part.data.subarray(0, n - filled)
            out.set(slice, filled)
            filled += slice.length
          }
          return out
        }
        const head = copyPrefix(132)
        const tags = view(head).getUint32(128), tableEnd = 132 + tags * 12
        const partBytes = ordered.map(part => part.data)
        if (tags >= 1 && tableEnd <= totalBytes &&
            validIcc(tableEnd > 132 ? copyPrefix(tableEnd) : head, totalBytes, null, partBytes)) {
          r.hasIccProfile = true
          entry(r, 'APP2', 'ICC profile', totalBytes + ' bytes')
          if (keepIcc) {
            for (const part of ordered) {
              const seg = r.segments[part.index]
              seg.action = 'KEEP'
              r.removableBytes -= seg.length
            }
          }
        }
      }
    }
  }
}

const pngCritical = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND'])
const pngPrePlte = { gAMA: 4, cHRM: 32, sRGB: 1 }
const hdrSizes = { cICP: 4, mDCV: 24, cLLI: 8 }
const pngDepths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }

const probeByteCap = 16_384

function validStreamStart(r, probe, totalBytes, budget, key) {
  if (totalBytes < 9 || !validZlibHeader(probe, 9, 2, totalBytes)) return false
  const cached = budget.verifiedStreams.get(key)
  if (cached && cached.totalBytes === totalBytes && cached.probe.length === probe.length &&
      cached.probe.every((v, i) => v === probe[i])) return true
  if (!budget.probeBlocks) {
    addLimit(r, budget, 'probe', 'Stream limit', 'Image stream probe budget reached')
    return false
  }
  const cap = Math.min(32, budget.probeBlocks)
  const pb = { textBytes: 2, inflateBlocks: cap, truncated: false }
  try {
    const sample = inflateText(probe, pb, 2, false, totalBytes, true)
    budget.probeBlocks -= cap - pb.inflateBlocks
    if (sample.length < 2) {
      if (pb.truncated) addLimit(r, budget, 'probe', 'Stream limit', 'Image stream probe budget reached')
      return false
    }
    if (sample[0] > 4) return false
    budget.verifiedStreams.set(key, { totalBytes, probe: Uint8Array.from(probe) })
    return true
  } catch {
    budget.probeBlocks -= cap - pb.inflateBlocks
    return false
  }
}

function appendProbe(state, bytes, offset, budget, slot) {
  if (offset >= bytes.length) return state
  const avail = bytes.length - offset
  if (!state) {
    const slice = bytes.subarray(offset, offset + Math.min(avail, probeByteCap))
    return { buf: slice, len: slice.length, owned: false }
  }
  if (state.len >= probeByteCap) return state
  const take = bytes.subarray(offset, offset + Math.min(avail, probeByteCap - state.len))
  if (!state.owned) {
    const buf = budget[slot] ?? (budget[slot] = new Uint8Array(probeByteCap))
    buf.set(state.buf)
    state.buf = buf
    state.owned = true
  }
  state.buf.set(take, state.len)
  state.len += take.length
  return state
}

function probeBytes(state) {
  return state ? state.buf.subarray(0, state.len) : new Uint8Array()
}

function png(r, b, keepIcc, budget) {
  const data = view(b)
  segment(r, 'Signature', 0, 8)
  let pixels = 0, idatEnd = 0, seenIccp = false, unverifiedIcc = false, invalidStream = false
  let bitDepth = 0, colorType = -1, plteEntries = 0
  let actlFrames = 0, fctlCount = 0, apngSeq = 0, fctlBeforeIdat = false, inFdatFrame = false, frameBytes = 0
  let idatHdr = null, fdatHdr = null
  const seen = new Set()
  for (let p = 8; p + 12 <= b.length;) {
    if (!budget.steps) return stepLimit(r, budget)
    budget.steps--
    const n = data.getUint32(p)
    const type = ascii(b, p + 4, 4)
    const end = p + n + 12
    if (n > 0x7fffffff || end > b.length || !/^[A-Za-z]{4}$/.test(type) ||
        (p === 8) !== (type === 'IHDR')) return false
    const payload = b.subarray(p + 8, end - 4)
    if (!(b[p + 4] & 32) && !pngCritical.has(type)) return false
    let keep = pngCritical.has(type)
    switch (type) {
      case 'IHDR':
        bitDepth = payload[8]
        colorType = payload[9]
        if (n !== 13 || !pngDepths[colorType]?.includes(bitDepth) ||
            payload[10] || payload[11] || payload[12] > 1) return false
        r.width = data.getUint32(p + 8)
        r.height = data.getUint32(p + 12)
        if (!r.width || !r.height || r.width > 0x7fffffff || r.height > 0x7fffffff) return false
        break
      case 'PLTE':
        if (plteEntries || seen.has('tRNS') || colorType === 0 || colorType === 4 ||
            idatEnd || n < 3 || n > 768 || n % 3) return false
        plteEntries = n / 3
        if (colorType === 3 && plteEntries > (1 << bitDepth)) return false
        break
      case 'gAMA': case 'cHRM': case 'sRGB':
        if (!seen.has(type) && !plteEntries && !idatEnd && n === pngPrePlte[type] &&
            (type !== 'gAMA' || data.getUint32(p + 8) > 0) &&
            (type !== 'sRGB' || (payload[0] <= 3 && !r.hasIccProfile && !unverifiedIcc))) {
          seen.add(type)
          keep = true
        }
        break
      case 'pHYs':
        if (!seen.has(type) && !idatEnd && n === 9 && payload[8] <= 1) {
          seen.add(type)
          keep = true
        }
        break
      case 'tRNS':
        if (seen.has(type) || idatEnd || (colorType === 3 && !plteEntries)) return false
        seen.add(type)
        keep = (colorType === 0 && n === 2) || (colorType === 2 && n === 6) ||
          (colorType === 3 && n >= 1 && n <= plteEntries)
        break
      case 'acTL':
        if (actlFrames || fctlCount || idatEnd || n !== 8) return false
        actlFrames = data.getUint32(p + 8)
        if (!actlFrames || actlFrames > 0x7fffffff || data.getUint32(p + 12) > 0x7fffffff) return false
        keep = true
        break
      case 'fcTL': {
        if (!actlFrames || n !== 26 || data.getUint32(p + 8) !== apngSeq++) return false
        const fw = data.getUint32(p + 12), fh = data.getUint32(p + 16)
        const fx = data.getUint32(p + 20), fy = data.getUint32(p + 24)
        if (!fw || !fh || fx > 0x7fffffff || fy > 0x7fffffff || fx + fw > r.width || fy + fh > r.height ||
            payload[24] > 2 || payload[25] > 1) return false
        if (!idatEnd) {
          if (fctlBeforeIdat || fx || fy || fw !== r.width || fh !== r.height) return false
          fctlBeforeIdat = true
        } else {
          if (inFdatFrame && !validStreamStart(r, probeBytes(fdatHdr), frameBytes, budget, 'F:' + fctlCount)) {
            invalidStream = true
          }
          inFdatFrame = true
          frameBytes = 0
          fdatHdr = null
        }
        fctlCount++
        keep = true
        break
      }
      case 'fdAT':
        if (!inFdatFrame || n < 4 || data.getUint32(p + 8) !== apngSeq++) return false
        fdatHdr = appendProbe(fdatHdr, payload, 4, budget, 'fdatScratch')
        frameBytes += n - 4
        keep = true
        break
      case 'IDAT':
        if ((colorType === 3 && !plteEntries) || (idatEnd && idatEnd !== p)) return false
        idatHdr = appendProbe(idatHdr, payload, 0, budget, 'idatScratch')
        idatEnd = end
        pixels += n
        break
      case 'eXIf': exif(r, budget, payload); break
      case 'caBX': provenance(r, type); break
      case 'cICP': case 'mDCV': case 'cLLI':
        if (!seen.has(type) && !plteEntries && !idatEnd && n === hdrSizes[type] &&
            (type !== 'cICP' || (payload[0] > 0 && payload[1] > 0 && payload[2] === 0 && payload[3] <= 1))) {
          seen.add(type)
          keep = keepIcc
          entry(r, type, 'HDR color info', n + ' bytes')
        }
        break
      case 'iCCP': {
        const zero = payload.subarray(0, 80).indexOf(0)
        const z = zero >= 1 && zero <= 79 ? payload.subarray(zero + 2) : null
        if (!seenIccp && !seen.has('sRGB') && !plteEntries && !idatEnd && z &&
            validPngKeyword(payload.subarray(0, zero)) && payload[zero + 1] === 0 && validZlibHeader(z, 11, 132)) {
          seenIccp = true
          const cached = budget.verifiedIccp
          if (cached && cached.chunk.length === end - p &&
              cached.chunk.every((v, idx) => v === b[p + idx])) {
            keep = keepIcc
            r.hasIccProfile = true
            entry(r, type, 'ICC profile', cached.rawLength + ' bytes')
            break
          }
          const { iccpBudget } = budget
          iccpBudget.truncated = false
          let raw
          try { raw = inflateText(z, iccpBudget, iccpBudget.textBytes, true) } catch {}
          if (raw && validIcc(raw, raw.length, colorType & 2 ? 'RGB ' : 'GRAY')) {
            keep = keepIcc
            r.hasIccProfile = true
            budget.verifiedIccp = { chunk: Uint8Array.from(b.subarray(p, end)), rawLength: raw.length }
            entry(r, type, 'ICC profile', raw.length + ' bytes')
          } else if (iccpBudget.truncated) {
            addLimit(r, budget, 'icc', 'Profile limit', 'ICC profile decompression budget reached')
            unverifiedIcc = true
          }
        } else seenIccp = true
        break
      }
      case 'tEXt': case 'zTXt': case 'iTXt': pngText(r, budget, type, payload); break
      case 'tIME':
        if (n === 7) entry(r, type, 'Modified (UTC)', [data.getUint16(p + 8), ...payload.subarray(2)].join(' '))
        break
    }
    segment(r, type, p, end - p, keep)
    if (type === 'IEND') {
      if (inFdatFrame && !validStreamStart(r, probeBytes(fdatHdr), frameBytes, budget, 'F:' + fctlCount)) {
        invalidStream = true
      }
      const idatOk = validStreamStart(r, probeBytes(idatHdr), pixels, budget, 'IDAT')
      if (end < b.length) segment(r, 'Trailer', end, b.length - end, false)
      return !invalidStream && (!actlFrames || fctlCount === actlFrames) &&
        (!keepIcc || !unverifiedIcc) && n === 0 && idatOk
    }
    p = end
  }
  return false
}

const webpKeep = new Set(['VP8X', 'VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ANMF'])

function u24(b, p) {
  return b[p] | (b[p + 1] << 8) | (b[p + 2] << 16)
}

function validAlph(b, w, h) {
  if (b.length < 2) return false
  const hdr = b[0], method = hdr & 3
  if ((hdr & 0xc0) || ((hdr >>> 4) & 3) > 1 || method > 1) return false
  return method === 1 ? b.length >= 2 : b.length === 1 + w * h
}

function vp8Dims(b) {
  if (b.length <= 10 || ascii(b, 3, 3) !== '\x9d\x01\x2a') return null
  const tag = u24(b, 0), part0 = tag >>> 5
  if (!part0 || (tag & 1) || ((tag >>> 1) & 7) > 3 || !(tag & 16) || 10 + part0 >= b.length) return null
  const d = view(b), w = d.getUint16(6, true) & 16383, h = d.getUint16(8, true) & 16383
  return w && h ? [w, h] : null
}

function inspectFrame(r, budget, b, canvasW, canvasH, alphaFlag) {
  if (b.length <= 16 || (b[15] & 0xfc)) return null
  const fx = u24(b, 0) * 2, fy = u24(b, 3) * 2
  const fw = u24(b, 6) + 1, fh = u24(b, 9) + 1
  if (fx + fw > canvasW || fy + fh > canvasH) return null
  const data = view(b)
  let p = 16, hasAlph = false, frameAlpha = false, paddedBitEnd = 0, hasTrailing = false
  while (p < b.length) {
    if (!budget.steps) { stepLimit(r, budget); return null }
    if (p + 8 > b.length) return null
    budget.steps--
    const type = ascii(b, p, 4)
    const n = data.getUint32(p + 4, true)
    const unpaddedEnd = p + 8 + n
    const end = unpaddedEnd + (n & 1)
    if (end > b.length || ((n & 1) && b[end - 1] !== 0)) return null
    if (!paddedBitEnd) {
      if (!hasAlph && type === 'ALPH') {
        if (!alphaFlag || !validAlph(b.subarray(p + 8, unpaddedEnd), fw, fh)) return null
        hasAlph = frameAlpha = true
        p = end
        continue
      }
      const vp8 = type === 'VP8 ' ? vp8Dims(b.subarray(p + 8, unpaddedEnd)) : null
      const validVp8 = !!vp8 && vp8[0] === fw && vp8[1] === fh
      let validVp8l = false
      if (!hasAlph && type === 'VP8L' && n > 5 && b[p + 8] === 47) {
        const dims = data.getUint32(p + 9, true)
        const usesAlpha = !!(dims & 0x10000000)
        validVp8l = !(dims >>> 29) && ((dims & 16383) + 1) === fw &&
          (((dims >>> 14) & 16383) + 1) === fh && (!usesAlpha || alphaFlag)
        if (validVp8l && usesAlpha) frameAlpha = true
      }
      if (!validVp8 && !validVp8l) return null
      if (end === b.length) return { paddedBitEnd: end, hasTrailing: false, frameAlpha }
      paddedBitEnd = end
      p = end
      continue
    }
    if (/^(ALPH|VP8 |VP8L|ANMF|ANIM|VP8X)$/.test(type)) return null
    hasTrailing = true
    const sub = b.subarray(p + 8, unpaddedEnd)
    if (type === 'EXIF') exif(r, budget, sub)
    else if (type === 'XMP ') readText(r, budget, 'ANMF', 'XMP', sub)
    else if (type === 'C2PA' || type === 'JUMB') provenance(r, 'ANMF')
    p = end
  }
  return paddedBitEnd ? { paddedBitEnd, hasTrailing, frameAlpha } : null
}

function webp(r, b, keepIcc, budget) {
  const data = view(b)
  const limit = data.getUint32(4, true) + 8
  segment(r, 'RIFF', 0, 12)
  let pixels = false, extended = false, animFlag = false, alphaFlag = false, anim = false, hasAlph = false, seenAlpha = false, seenIccp = false
  let p = 12
  while (p + 8 <= Math.min(limit, b.length)) {
    if (!budget.steps) return stepLimit(r, budget)
    budget.steps--
    const type = ascii(b, p, 4)
    const n = data.getUint32(p + 4, true)
    const end = p + 8 + n + (n & 1)
    if (end > limit || end > b.length || ((n & 1) && b[end - 1] !== 0)) return false
    const payload = b.subarray(p + 8, p + 8 + n)
    let keep = webpKeep.has(type)
    switch (type) {
      case 'VP8X':
        if (n !== 10 || extended || p !== 12 || (payload[0] & 0xc1) ||
            payload[1] || payload[2] || payload[3]) return false
        extended = true
        animFlag = !!(payload[0] & 2)
        alphaFlag = !!(payload[0] & 0x10)
        r.width = (data.getUint32(p + 12, true) & 0xffffff) + 1
        r.height = (data.getUint32(p + 14, true) >>> 8) + 1
        if (r.width * r.height > 0xffffffff) return false
        entry(r, type, 'Feature flags', '0x' + payload[0].toString(16).padStart(2, '0'))
        break
      case 'ANIM':
        if (!extended || !animFlag || anim || hasAlph || pixels || n !== 6) return false
        anim = true
        break
      case 'ALPH':
        if (!extended || !alphaFlag || animFlag || pixels || hasAlph || !validAlph(payload, r.width, r.height)) return false
        hasAlph = seenAlpha = true
        break
      case 'VP8L': {
        if (animFlag || pixels || hasAlph || n <= 5 || payload[0] !== 47) return false
        const dims = data.getUint32(p + 9, true)
        if (dims >>> 29) return false
        const usesAlpha = !!(dims & 0x10000000)
        const bw = (dims & 16383) + 1, bh = ((dims >>> 14) & 16383) + 1
        if (extended) {
          if (bw !== r.width || bh !== r.height || (usesAlpha && !alphaFlag)) return false
        } else {
          r.width = bw
          r.height = bh
        }
        if (usesAlpha) seenAlpha = true
        pixels = true
        break
      }
      case 'VP8 ': {
        const vp8 = !animFlag && !pixels ? vp8Dims(payload) : null
        if (!vp8) return false
        const [bw, bh] = vp8
        if (extended) {
          if (bw !== r.width || bh !== r.height) return false
        } else {
          r.width = bw
          r.height = bh
        }
        pixels = true
        break
      }
      case 'ANMF': {
        if (!anim) return false
        const frame = inspectFrame(r, budget, payload, r.width, r.height, alphaFlag)
        if (!frame) return false
        if (frame.frameAlpha) seenAlpha = true
        pixels = true
        if (frame.hasTrailing) {
          const cleanEnd = p + 8 + frame.paddedBitEnd
          segment(r, type, p, cleanEnd - p, true)
          segment(r, 'ANMF metadata', cleanEnd, end - cleanEnd, false)
          p = end
          continue
        }
        break
      }
      case 'EXIF': exif(r, budget, payload); break
      case 'XMP ': readText(r, budget, type, 'XMP', payload); break
      case 'C2PA': case 'JUMB': provenance(r, type); break
      case 'ICCP':
        if (extended && !seenIccp && !anim && !hasAlph && !pixels) {
          seenIccp = true
          if (validIcc(payload)) {
            r.hasIccProfile = true
            keep = keepIcc
            entry(r, type, 'ICC profile', n + ' bytes')
          }
        } else seenIccp = true
        break
    }
    segment(r, type, p, end - p, keep)
    p = end
  }
  return pixels && (!animFlag || anim) && (!extended || alphaFlag === seenAlpha) && !!r.width && !!r.height && p === limit && limit === b.length
}

function makeBudget() {
  return {
    textBytes: 1024 * 1024, inflateBlocks: 256, textFields: 256,
    iccpBudget: { textBytes: 1024 * 1024, inflateBlocks: 256, truncated: false },
    ifdEntries: segmentLimit, probeBlocks: segmentLimit, steps: segmentLimit,
    limits: new Set(), verifiedStreams: new Map()
  }
}

function parse(b, keepIcc, budget = makeBudget()) {
  const format = detectImageFormat(b)
  const report = {
    format, mime: format === 'unknown' ? 'application/octet-stream' : 'image/' + format,
    byteLength: b.length, width: null, height: null, orientation: null,
    hasExif: false, hasGps: false, hasAiOrC2pa: false, hasIccProfile: false,
    gps: null, entries: [], segments: [], removableBytes: 0
  }
  const walk = { jpeg, png, webp }[format]
  const valid = walk ? walk(report, b, keepIcc, budget) : false
  return { report, valid }
}

export function inspectImageMetadata(input) {
  return parse(asBytes(input), true).report
}

const streams = new Set(['SOS', 'IDAT', 'fdAT', 'VP8 ', 'VP8L', 'ALPH', 'ANMF'])

export function stripImageMetadata(input, options = {}) {
  const b = asBytes(input)
  const keepIcc = options?.keepIccProfile !== false
  const budget = makeBudget()
  const { report: before, valid } = parse(b, keepIcc, budget)
  if (before.format === 'unknown') throw new Error('UNSUPPORTED_IMAGE_FORMAT')
  if (!valid) throw new Error('CORRUPT_' + before.format.toUpperCase() + '_STREAM')

  const bytes = new Uint8Array(b.length - before.removableBytes)
  let cursor = 0
  let pixelStreamPreserved = true
  for (const { type, offset, length, action } of before.segments) {
    if (action === 'STRIP') continue
    bytes.set(b.subarray(offset, offset + length), cursor)
    if (before.format === 'jpeg' && type === 'APP0') {
      bytes[cursor + 2] = 0
      bytes[cursor + 3] = 16
      bytes[cursor + 16] = bytes[cursor + 17] = 0
    }
    if (before.format === 'webp' && type === 'VP8X') {
      const icc = keepIcc && before.hasIccProfile ? 0x20 : 0
      bytes[cursor + 8] = (bytes[cursor + 8] & 0x12) | icc
      bytes[cursor + 9] = bytes[cursor + 10] = bytes[cursor + 11] = 0
    }
    if (before.format === 'webp' && type === 'ANMF' && view(b).getUint32(offset + 4, true) > length - 8) {
      view(bytes).setUint32(cursor + 4, length - 8, true)
    }
    if (streams.has(type)) {
      const startByte = before.format === 'webp' && type === 'ANMF' ? 8 : 0
      for (let i = startByte; i < length; i++) {
        if (b[offset + i] !== bytes[cursor + i]) pixelStreamPreserved = false
      }
    }
    cursor += length
  }
  if (before.format === 'webp') view(bytes).setUint32(4, bytes.length - 8, true)
  budget.steps = budget.ifdEntries = segmentLimit
  budget.limits.clear()
  const { report: after, valid: afterValid } = parse(bytes, true, budget)
  if (!afterValid || after.removableBytes || after.hasExif || after.hasGps || after.hasAiOrC2pa) {
    throw new Error('CORRUPT_' + before.format.toUpperCase() + '_STREAM')
  }
  return { bytes, before, after, removedBytes: b.length - bytes.length, pixelStreamPreserved }
}
