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

All functions accept a `Uint8Array` (including a Node.js Buffer) or `ArrayBuffer`. TypeScript 5.7+ declarations ship alongside the module.

- **detectImageFormat(input)** reads the signature and returns `jpeg`, `png`, `webp` or `unknown`.
- **inspectImageMetadata(input)** returns the format, MIME type, byte length, encoded width and height, orientation, metadata flags, GPS coordinates, entries, segments and removable byte count. Missing dimensions, orientation or GPS are null. Latitude and longitude are signed decimal degrees. Altitude is in metres. A damaged file can yield a partial report.
- **stripImageMetadata(input, options)** returns new `bytes`, `before` and `after` reports, `removedBytes` and `pixelStreamPreserved`. Set `keepIccProfile` to false to remove ICC profiles and PNG HDR color chunks (`cICP`, `mDCV`, `cLLI`) too. The before report reflects this choice. Standalone inspection counts removable bytes with color profiles kept.

Each entry has a `source`, `tag` and `value`. Segment offsets are zero-based within the input view. Lengths include framing and padding. The `action` is `KEEP` or `STRIP`.

| Format | What survives cleaning |
| --- | --- |
| JPEG | Coding tables, frame markers (`SOFn` and deferred-height `DNL`), a canonical 14-byte JFIF `APP0` header (embedded JFIF/JFXX thumbnails removed), a validated 12-byte Adobe `APP14` header (transform `0..2`), validated `acsp` `APP2` ICC profile segments (when kept), each `SOS` entropy-coded scan stream and `EOI` |
| PNG | Header, palette, transparency, consecutive `IDAT` image data, standard-sized physical dimensions / gamma / chromaticities / sRGB, exact-stream `acsp` `iCCP` or standard-sized HDR color chunks (`cICP`, `mDCV`, `cLLI`) when kept, and animation chunks |
| WebP | VP8 or VP8L data, alpha and canvas-bounded `ANIM`/`ANMF` frame bitstreams (trailing non-bitstream `ANMF` subchunks stripped), validated `acsp` `ICCP` when kept, with updated VP8X flags and RIFF size |

Cleaning rejects unknown signatures with `UNSUPPORTED_IMAGE_FORMAT`. Truncated inputs, invalid checked headers or frame layouts, unknown critical PNG chunks, unverified over-budget PNG `iCCP` profiles (when keeping color profiles), PNG/APNG image streams exceeding the initial deflate probe budget (32 blocks per stream, 16,384 blocks per operation) and inputs exceeding 16,384 container/frame traversal steps raise `CORRUPT_JPEG_STREAM`, `CORRUPT_PNG_STREAM` or `CORRUPT_WEBP_STREAM`. Inspection and cleaning check container framing, checked chunk sizes and required headers rather than full pixel bitstream decoding, ICC tag payloads or PNG chunk CRCs.

## Privacy and fidelity

- The module has no network or storage calls. The original bytes, GPS coordinates and entries in the before report can be sensitive. Share only the output file.
- `hasAiOrC2pa` indicates a recognized text marker, prompt field or provenance container. It cannot determine authorship or authenticate a signature. Cleaning removes embedded provenance records (including progressive JPEG inter-scan segments) along with JFIF/JFXX thumbnails and other metadata. Keep the original if you need those records.
- Inspection caps text metadata decoding at 1 MiB, 256 fields and 256 deflate blocks per file (with a 256 KiB cap per text field), verifies the single PNG `iCCP` profile within a separate 1 MiB and 256-block inflate cap, caps initial PNG/APNG stream header probes at 32 deflate blocks per stream and 16,384 blocks total, caps TIFF IFD traversal at 16,384 directory entries, caps reported metadata entries at 4,093, and caps container plus WebP frame subchunk traversal at 16,384 steps (recording a `Limit` entry whenever any entry, directory, profile, stream, text or segment cap truncates inspection). Values display up to 1,024 characters. Unrecognized or malformed fields may be absent from the report. Entire discarded chunks within valid containers are still removed.
- The integrity flag compares every copied encoded image scan or frame range byte for byte. Removing EXIF orientation can change rotation in viewers. Removing ICC or HDR color chunks can change color appearance. Visible details, pixel watermarks and data inside retained coding or color segments can survive.

## Verification

Run `npm test` for binary fixtures, corruption checks and repository hygiene. No install step is required.

Run `npm run test:browser` with Playwright and a Chromium browser available separately. The script resolves Playwright from ancestor package directories or accepts a module path in `PLAYWRIGHT_MODULE`. It starts a temporary loopback server and checks both themes, desktop and mobile layouts, local import, cleaning, download and re-decoding.

See [LICENSE](LICENSE) for the MIT terms.
