import { inspectImageMetadata, stripImageMetadata } from '/src/index.js'

const $ = id => document.getElementById(id)
const encode = value => new TextEncoder().encode(value)
const be = n => [n >>> 24, n >>> 16, n >>> 8, n]
const le = n => be(n).reverse()
function join(...parts) {
  const arrays = parts.map(p => typeof p === 'string' ? encode(p) : p)
  const bytes = new Uint8Array(arrays.reduce((size, a) => size + a.length, 0))
  let offset = 0
  for (const a of arrays) {
    bytes.set(a, offset)
    offset += a.length
  }
  return bytes
}

// Draw a small, reproducible landscape locally, then inject synthetic fields.
function landscape(format) {
  const canvas = document.createElement('canvas')
  canvas.width = 1008
  canvas.height = 600
  const c = canvas.getContext('2d')
  let seed = 12345
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647
  const palette = {
    jpeg: ['#7396ae', '#ffca9f', '#ffecba', '#d79985', '#a57376', '#625670', '#31465a', '#132f39'],
    png: ['#433787', '#ff91a4', '#ffe19b', '#ce6999', '#944780', '#5a407f', '#272654', '#14183b'],
    webp: ['#4898ab', '#aedfda', '#fff5c1', '#87bcba', '#499a9c', '#297483', '#145165', '#0a3344']
  }[format]
  const sky = c.createLinearGradient(0, 0, 0, 420)
  sky.addColorStop(0, palette[0])
  sky.addColorStop(.64, palette[1])
  sky.addColorStop(1, palette[2])
  c.fillStyle = sky
  c.fillRect(0, 0, 1008, 600)
  const sun = format === 'png' ? 510 : 676
  c.fillStyle = '#fff3c9'
  c.beginPath()
  c.arc(sun, 192, format === 'png' ? 122 : 61, 0, 2 * Math.PI)
  c.fill()
  for (let i = 0; i < 130; i++) {
    c.fillStyle = 'rgba(255,235,197,.13)'
    c.fillRect(random() * 1008, 110 + random() * 180, 4 + random() * 160, random() * 3)
  }
  function trees(x, y, h) {
    c.fillRect(x, y - h, h * .022, h)
    for (let j = 0; j < 9; j++) {
      const w = h * (j + 2) * .018
      const top = y - h + j * h * .09
      c.beginPath()
      c.moveTo(x, top)
      c.lineTo(x - w * random(), top + h * .23)
      c.lineTo(x + w * random(), top + h * .21)
      c.fill()
    }
  }
  function ridge(points, color, forest = 0) {
    c.fillStyle = color
    let drift = 0
    for (let x = 0; x < 1008; x++) {
      const k = x / 1008 * (points.length - 1)
      const n = Math.floor(k)
      drift = .94 * drift + (random() - .5) * 6
      const y = points[n] + (points[n + 1] - points[n]) * (k - n) + drift
      c.fillRect(x, y, 1, 600 - y)
      if (forest && random() < .4) trees(x, y + 5, forest * (.22 + random()))
    }
  }
  ridge([210, 235, 140, 240, 182, 268, 226, 275, 188, 253, 142], palette[3])
  ridge([180, 205, 255, 218, 304, 250, 317, 276, 230, 135], palette[4])
  ridge([178, 263, 277, 337, 320, 370, 292, 290, 229], palette[5], 12)
  ridge([263, 290, 348, 374, 405, 382, 354, 304], palette[6], 26)
  const water = c.createLinearGradient(0, 392, 0, 600)
  water.addColorStop(0, palette[1])
  water.addColorStop(1, palette[5])
  c.fillStyle = water
  c.fillRect(0, 392, 1008, 208)
  for (let i = 0; i < 3200; i++) {
    const y = random() * 208
    const x = random() * 1008
    c.fillStyle = Math.abs(x - sun) < random() * 90 ? '#fff4beaa' : '#fff4be44'
    c.fillRect(x, 392 + y, random() * 34, 1 + random() * 2)
  }
  ridge([375, 427, 464, 560, 680, 760, 670, 490, 421], palette[7], 58)
  for (let i = 0; i < 60; i++) {
    const x = random() * 1008
    if (x < 330 || x > 810) trees(x, 605, (Math.abs(x - 550) - 205) * (random() + .46))
  }
  const data = c.getImageData(0, 0, 1008, 600)
  for (let i = 0; i < data.data.length; i += 4) {
    const noise = (random() - .5) * 9
    for (let j = 0; j < 3; j++) data.data[i + j] += noise
  }
  c.putImageData(data, 0, 0)
  return canvas
}

function camera(gps) {
  const field = (id, type, count, value) => join([id, id >> 8, type, 0], le(count), le(value))
  const directory = (...fields) => join([fields.length, 0], ...fields, le(0))
  const start = 8 + 6 + (gps ? 5 : 4) * 12
  const model = 'iPhone 15 Pro\0'
  const date = '2025:06:21 19:45:10\0'
  const fields = [field(0x110, 2, model.length, start), field(0x132, 2, date.length, start + model.length),
    field(0x112, 3, 1, 1), field(0x131, 2, 4, 0x534f69)]
  const location = start + model.length + date.length
  if (gps) fields.push(field(0x8825, 4, 1, location))
  const header = join('II', [42, 0], le(8), directory(...fields), model, date)
  if (!gps) return header
  const coords = location + 6 + 6 * 12
  return join(header, directory(field(1, 2, 2, 78), field(2, 5, 3, coords),
    field(3, 2, 2, 87), field(4, 5, 3, coords + 24), field(5, 1, 1, 0), field(6, 5, 1, coords + 48)),
    ...[37, 1, 46, 1, 30, 1, 122, 1, 25, 1, 10, 1, 46, 1].map(le))
}

function pngChunk(type, value) {
  const body = join(type, value)
  let crc = -1
  for (const byte of body) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return join(be(body.length - 4), body, be(~crc))
}

async function sample(format) {
  const blob = await new Promise(resolve => landscape(format).toBlob(resolve, 'image/' + format, .92))
  if (!blob || blob.type !== 'image/' + format) throw new Error('Encoder unavailable')
  const b = new Uint8Array(await blob.arrayBuffer())
  if (format === 'jpeg') {
    const app = (id, bytes) => join([255, id], be(bytes.length + 2).slice(2), bytes)
    const start = b[3] === 224 ? 4 + b[4] * 256 + b[5] : 2
    return join(b.subarray(0, start), app(225, join('Exif\0\0', camera(true))),
      app(235, join('JP', [0, 1], be(1), 'jumb c2pa sample')), b.subarray(start))
  }
  if (format === 'png') {
    return join(b.subarray(0, 33), pngChunk('tEXt', 'Prompt\0A violet sunset over a mountain lake'),
      pngChunk('tEXt', 'Software\0ComfyUI'), pngChunk('tEXt', 'parameters\0Steps 24, seed 12345'),
      pngChunk('caBX', 'jumb c2pa sample'), b.subarray(33))
  }
  const chunk = (type, payload) => join(type, le(payload.length), payload, payload.length % 2 ? [0] : [])
  const hasHeader = b[12] === 86 && b[15] === 88
  const header = hasHeader ? [] : chunk('VP8X', join(le(0), le(1007).slice(0, 3), le(599).slice(0, 3)))
  const result = join(b.subarray(0, 12), header, b.subarray(12), chunk('EXIF', camera(false)),
    chunk('XMP ', encode('<xmp><title>Blue hour</title></xmp>')))
  result[20] |= 12
  result.set(le(result.length - 8), 4)
  return result
}

const system = matchMedia('(prefers-color-scheme: dark)')
function theme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  $('theme').querySelector('use').setAttribute('href', dark ? '#sun' : '#moon')
  $('theme').ariaLabel = dark ? 'Switch to light theme' : 'Switch to dark theme'
}
theme(system.matches)
system.onchange = e => theme(e.matches)
$('theme').onclick = () => theme(document.documentElement.dataset.theme !== 'dark')

let original, current, input, filename, originalUrl, revision = 0
const size = n => n.toLocaleString('en-US') + ' B'
const buttons = document.querySelectorAll('[data-sample]')
const flags = { EXIF: 'hasExif', GPS: 'hasGps', 'AI/C2PA': 'hasAiOrC2pa', ICC: 'hasIccProfile' }

function table() {
  const term = $('filter').value.trim().toLowerCase()
  const match = e => Object.values(e).join(' ').toLowerCase().includes(term)
  const limits = current.entries.filter(e => e.source === 'Limit')
  const regular = current.entries.filter(e => e.source !== 'Limit' && match(e))
  const limitMatches = term ? limits.filter(match).length : limits.length
  $('count').textContent = regular.length + limitMatches
  $('entries').replaceChildren()
  const cap = 256 - limits.length
  const shown = regular.length > cap
    ? [...regular.slice(0, cap - 1), {
        source: 'Limit', tag: 'Display limit',
        value: 'Showing first ' + (cap - 1) + ' of ' + regular.length + ' matching entries'
      }, ...limits]
    : [...regular, ...limits]
  for (const { source, tag, value } of shown) {
    const row = $('entries').insertRow()
    row.insertCell().textContent = tag
    const button = document.createElement('button')
    button.textContent = String(value)
    button.title = 'Expand ' + tag
    button.setAttribute('aria-expanded', 'false')
    button.onclick = () => button.setAttribute('aria-expanded', button.getAttribute('aria-expanded') !== 'true')
    row.insertCell().append(button)
    row.insertCell().textContent = source
  }
  $('empty').hidden = regular.length + limitMatches > 0
  $('empty').textContent = !term
    ? 'No metadata entries detected'
    : limits.length ? 'No matching fields before inspection limit' : 'No matching fields'
}
$('filter').oninput = table

function map(report) {
  const segments = report.segments
  const stripIcc = !$('icc').checked
  let savings = 0
  $('segments').replaceChildren()
  // Merge adjacent chunks of the same kind without mixing keep and strip ranges.
  const groups = []
  for (const s of segments) {
    const profile = ['APP2', 'iCCP', 'ICCP', 'cICP', 'mDCV', 'cLLI'].includes(s.type)
    const action = stripIcc && profile ? 'STRIP' : s.action
    if (action === 'STRIP') savings += s.length
    const last = groups.at(-1)
    if (last?.type === s.type && last.action === action) {
      last.length += s.length
      last.count++
    } else groups.push({ ...s, action, count: 1 })
  }
  if (groups.length > 64) {
    const rest = groups.splice(63)
    const action = rest.every(s => s.action === rest[0].action) ? rest[0].action : 'MIXED'
    groups.push({ type: 'Other groups', count: rest.length, offset: rest[0].offset,
      length: rest.reduce((n, s) => n + s.length, 0), action })
  }
  $('mixedKey').hidden = !groups.some(g => g.action === 'MIXED')
  for (const { type, count, offset, length, action } of groups) {
    const button = document.createElement('button')
    const name = count > 1 ? type + ' × ' + count : type
    button.title = [name, action, size(length), '@' + offset].join(' · ')
    button.ariaLabel = button.title
    if (action !== 'KEEP') button.className = action === 'STRIP' ? 'remove' : 'mixed'
    button.style.flexGrow = 1 + Math.sqrt(length / report.byteLength) * 16
    button.onfocus = button.onmouseenter = button.onclick = () => { $('detail').textContent = button.title }
    $('segments').append(button)
  }
  const summary = () => {
    $('detail').textContent = segments.length + ' segments · ' + size(savings) + ' to strip'
  }
  $('segments').onmouseleave = summary
  summary()
  return savings
}

function render(result) {
  current = result?.after ?? original
  $('filter').value = ''
  $('spec').textContent = [current.format.toUpperCase(), current.width + ' × ' + current.height,
    size(current.byteLength)].join('  ·  ')
  $('badges').replaceChildren()
  for (const [label, flag] of Object.entries(flags)) {
    const badge = document.createElement('span')
    badge.textContent = label + (current[flag] ? '' : ' –')
    badge.dataset.present = String(current[flag])
    badge.title = label + (current[flag] ? ' detected' : ' not detected')
    badge.ariaLabel = badge.title
    if (current[flag]) badge.className = label === 'ICC' ? 'profile' : 'present'
    $('badges').append(badge)
  }
  table()
  const savings = map(current)
  $('strip').hidden = !!result
  $('download').hidden = !result
  $('warning').hidden = !(original.orientation > 1)
  if ($('download').hasAttribute('href')) {
    $('picture').src = originalUrl
    URL.revokeObjectURL($('download').href)
    $('download').removeAttribute('href')
  }
  if (result) {
    const { bytes, removedBytes } = result
    $('savings').textContent = size(input.length) + ' → ' + size(bytes.length) + ' · ' + size(removedBytes) + ' saved'
    const status = document.createElement('strong')
    status.textContent = '✓ Pixel stream preserved'
    $('savings').append(document.createElement('br'), status)
    $('download').href = URL.createObjectURL(new Blob([bytes], { type: current.mime }))
    $('picture').src = $('download').href
    $('download').download = filename.replace(/\.[^.]*$/, '') + '-clean.' + current.format
  } else {
    $('savings').textContent = size(savings) + ' removable · Original file stays intact'
  }
}

function error(message) {
  $('error').textContent = message
  $('error').hidden = false
}

async function load(file, format) {
  const id = ++revision
  document.body.dataset.loading = 'true'
  try {
    const bytes = file ? new Uint8Array(await file.arrayBuffer()) : await sample(format)
    if (id !== revision) return
    const report = inspectImageMetadata(bytes)
    if (!report.width || !report.height) throw new Error('Invalid dimensions')
    const url = URL.createObjectURL(new Blob([bytes], { type: report.mime }))
    const image = new Image()
    image.src = url
    try { await image.decode() }
    catch (err) { URL.revokeObjectURL(url); throw err }
    if (id !== revision) return URL.revokeObjectURL(url)
    if (originalUrl) URL.revokeObjectURL(originalUrl)
    originalUrl = url
    $('picture').src = url
    $('error').hidden = true
    $('sampleLabel').hidden = !!file
    input = bytes
    original = report
    filename = file?.name ?? { jpeg: 'Alpine dusk.jpg', png: 'Violet horizon.png', webp: 'Blue hour.webp' }[format]
    $('name').textContent = filename
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.sample === format))
    render()
  } catch {
    if (revision === id) error('Could not open the image. Choose a complete JPEG, PNG or WebP file.')
  } finally {
    if (revision === id) delete document.body.dataset.loading
  }
}

$('choose').onclick = () => $('file').click()
$('file').onchange = e => {
  if (e.target.files.length) load(e.target.files[0])
  e.target.value = ''
}
window.ondragover = e => { e.preventDefault(); document.body.classList.add('drag') }
window.ondragleave = e => { if (!e.relatedTarget) document.body.classList.remove('drag') }
window.ondrop = e => {
  e.preventDefault()
  document.body.classList.remove('drag')
  if (e.dataTransfer.files.length) load(e.dataTransfer.files[0])
}
$('icc').onchange = () => { if (original) render() }
$('strip').onclick = () => {
  if (!input) return
  try {
    const result = stripImageMetadata(input, { keepIccProfile: $('icc').checked })
    if (!result.pixelStreamPreserved) throw new Error('Pixel stream changed')
    $('error').hidden = true
    render(result)
  } catch {
    error('The image structure is incomplete. No file was exported.')
  }
}
for (const button of buttons) button.onclick = () => load(null, button.dataset.sample)
load(null, 'jpeg')
