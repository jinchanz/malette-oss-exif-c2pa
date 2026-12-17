# malette-exif-cleaner

Inspect JPEG, PNG and WebP files and remove metadata without re-encoding the image. The same synchronous ES module runs in browsers and Node.js 20 or later. MIT licensed, with zero dependencies.

Try the [Malette EXIF Cleaner](https://malette.app/exif-cleaner/) or run the included demo offline.

## Quick start

From this checkout, run `npm run demo` and open the loopback address printed in the terminal. Drop a file or pick a synthetic sample. Select a byte range to see its offset and cleaning decision. The chart enlarges small segments for readability. The original stays untouched.

Use the package from an ES module in Node.js.

```js
import { readFile, writeFile } from 'node:fs/promises'
import {
  detectImageFormat,
  inspectImageMetadata,
  stripImageMetadata
} from 'malette-exif-cleaner'

const input = await readFile('photo.jpg')
const format = detectImageFormat(input)
const report = inspectImageMetadata(input)
console.log(format, report.width, report.height, report.hasGps)

const result = stripImageMetadata(input, { keepIccProfile: true })
console.log(result.removedBytes, result.pixelStreamPreserved)
await writeFile('clean.jpg', result.bytes)
```

In the local demo, the browser imports the module directly from `/src/index.js`. For a file selected in a browser, pass `await file.arrayBuffer()` to the same functions. Create an output Blob with `new Blob([result.bytes], { type: result.after.mime })`.

## API

All functions accept a `Uint8Array` (including a Node.js Buffer) or `ArrayBuffer`. TypeScript declarations ship alongside the module.

- **detectImageFormat(input)** reads the signature and returns `jpeg`, `png`, `webp` or `unknown`.
- **inspectImageMetadata(input)** returns the format, MIME type, byte length, encoded width and height, orientation, metadata flags, GPS coordinates, entries, segments and removable byte count. Missing dimensions, orientation or GPS are null. Latitude and longitude are signed decimal degrees. Altitude is in metres. A damaged file can yield a partial report.
- **stripImageMetadata(input, options)** returns new `bytes`, `before` and `after` reports, `removedBytes` and `pixelStreamPreserved`. Set `keepIccProfile` to false to remove ICC too. The before report reflects this choice. Standalone inspection counts removable bytes with ICC kept.

Each entry has a `source`, `tag` and `value`. Segment offsets are zero-based within the input view. Lengths include framing and padding. The `action` is `KEEP` or `STRIP`.

| Format | What survives cleaning |
| --- | --- |
| JPEG | Coding tables and frame markers, APP0, APP14 and the complete first SOS through EOI range |
| PNG | Header, palette, transparency, image data, physical dimensions, gamma, chromaticities, sRGB and animation chunks |
| WebP | VP8 or VP8L data, alpha and animation chunks, with updated VP8X flags and RIFF size |

Cleaning rejects unknown signatures with `UNSUPPORTED_IMAGE_FORMAT`. Incomplete container structures raise `CORRUPT_JPEG_STREAM`, `CORRUPT_PNG_STREAM` or `CORRUPT_WEBP_STREAM`. Inspection and cleaning do not validate every checksum, compressed pixel or embedded profile.

## Privacy and fidelity

- The module has no network or storage calls. The original bytes, GPS coordinates and entries in the before report can be sensitive. Share only the output file.
- `hasAiOrC2pa` indicates a recognized text marker, prompt field or provenance container. It cannot determine authorship or authenticate a signature. Cleaning removes embedded provenance records along with other metadata. Keep the original if you need those records.
- Inspection limits text decoding to 256 KiB per field and displays up to 1,024 characters per value. Unrecognized or malformed fields may be absent from the report. Entire discarded chunks are still removed.
- The integrity flag compares the copied encoded image ranges byte for byte. Removing EXIF orientation can change rotation in viewers. Removing ICC can change color. Visible details, watermarks, data inside retained segments and metadata between JPEG scans can survive.

## Verification

Run `npm test` for binary fixtures, corruption checks and repository hygiene. No install step is required.

Run `npm run test:browser` with Playwright and a Chromium browser available separately. The script resolves Playwright from ancestor package directories or accepts a module path in `PLAYWRIGHT_MODULE`. It starts a temporary loopback server and checks both themes, desktop and mobile layouts, local import, cleaning, download and re-decoding.

See [LICENSE](LICENSE) for the MIT terms.
