export type ImageInput = Uint8Array | ArrayBuffer
export type ImageFormat = 'jpeg' | 'png' | 'webp' | 'unknown'

export interface GpsCoordinates {
  /** Signed decimal degrees, north and east positive. */
  latitude: number | null
  longitude: number | null
  /** Metres above sea level. */
  altitude: number | null
}

export interface MetadataEntry {
  source: string
  tag: string
  value: string | number
}

export interface ImageSegment {
  type: string
  /** Absolute byte offset within the supplied view. */
  offset: number
  /** Includes container framing and any alignment byte. */
  length: number
  action: 'KEEP' | 'STRIP'
}

export interface ImageMetadata {
  format: ImageFormat
  mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/octet-stream'
  byteLength: number
  width: number | null
  height: number | null
  orientation: number | null
  hasExif: boolean
  hasGps: boolean
  hasAiOrC2pa: boolean
  hasIccProfile: boolean
  gps: GpsCoordinates | null
  entries: MetadataEntry[]
  segments: ImageSegment[]
  removableBytes: number
}

export interface StripOptions {
  /** Defaults to true. */
  keepIccProfile?: boolean
}

export interface StripResult {
  bytes: Uint8Array<ArrayBuffer>
  before: ImageMetadata
  after: ImageMetadata
  removedBytes: number
  pixelStreamPreserved: boolean
}

export function detectImageFormat(input: ImageInput): ImageFormat
/** Partial reports are possible for invalid or truncated input. */
export function inspectImageMetadata(input: ImageInput): ImageMetadata
export function stripImageMetadata(input: ImageInput, options?: StripOptions): StripResult
