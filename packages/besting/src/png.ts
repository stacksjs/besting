/**
 * Zero-Dependency Pure-Bun PNG Codec & Perceptual RGBA Pixel Differ (`besting/png`)
 *
 * Decodes 8-bit RGB/RGBA/Grayscale PNGs via `node:zlib`, computes perceptual YIQ
 * color distance (pixelmatch-style), supports rectangular ignore masks, renders
 * magenta-overlay visual diff PNGs, and detects blank/uniform GPU/WebView frames.
 */
import { deflateSync, inflateSync } from 'node:zlib'

export interface DecodedPng {
  width: number
  height: number
  data: Uint8Array // RGBA, length = width * height * 4
}

export type MaskRect = readonly [x: number, y: number, width: number, height: number]

export interface PixelDiffOptions {
  /** Perceptual color delta threshold (0..1, default: 0.1). */
  colorThreshold?: number
  /** Rectangular regions `[x, y, width, height]` ignored during comparison. */
  maskRects?: readonly MaskRect[]
  /** Generate an RGBA diff image highlighting mismatched pixels in magenta. */
  generateDiff?: boolean
}

export interface PixelDiffResult {
  width: number
  height: number
  totalPixels: number
  diffPixels: number
  diffRatio: number
  dimensionMismatch: boolean
  diffPng?: Uint8Array
}

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])

export function isPngBuffer(buf: Uint8Array): boolean {
  if (buf.byteLength < 8)
    return false
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== PNG_SIG[i])
      return false
  }
  return true
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0
}

function writeU32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xFF
  buf[offset + 1] = (value >>> 16) & 0xFF
  buf[offset + 2] = (value >>> 8) & 0xFF
  buf[offset + 3] = value & 0xFF
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc)
    return a
  if (pb <= pc)
    return b
  return c
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++)
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xFFFFFFFF
  for (let i = 0; i < bytes.length; i++)
    c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length)
  writeU32BE(chunk, 0, data.length)
  for (let i = 0; i < 4; i++)
    chunk[4 + i] = type.charCodeAt(i)
  chunk.set(data, 8)
  const crcInput = chunk.subarray(4, 8 + data.length)
  writeU32BE(chunk, 8 + data.length, crc32(crcInput))
  return chunk
}

/**
 * Encode an RGBA pixel buffer into a standard 8-bit RGBA PNG.
 */
export function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13)
  writeU32BE(ihdr, 0, width)
  writeU32BE(ihdr, 4, height)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowBytes = width * 4
  const raw = new Uint8Array(height * (1 + rowBytes))
  for (let y = 0; y < height; y++) {
    const outRow = y * (1 + rowBytes)
    raw[outRow] = 0 // Filter type None
    raw.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), outRow + 1)
  }

  const compressed = new Uint8Array(deflateSync(raw))
  const cIhdr = makePngChunk('IHDR', ihdr)
  const cIdat = makePngChunk('IDAT', compressed)
  const cIend = makePngChunk('IEND', new Uint8Array(0))

  const out = new Uint8Array(PNG_SIG.length + cIhdr.length + cIdat.length + cIend.length)
  let offset = 0
  out.set(PNG_SIG, offset)
  offset += PNG_SIG.length
  out.set(cIhdr, offset)
  offset += cIhdr.length
  out.set(cIdat, offset)
  offset += cIdat.length
  out.set(cIend, offset)
  return out
}

/**
 * Decode an 8-bit non-interlaced PNG (color types 0, 2, 4, 6) into RGBA pixels.
 */
export function decodePng(buf: Uint8Array): DecodedPng {
  if (!isPngBuffer(buf))
    throw new Error('Buffer is not a valid PNG image.')

  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatParts: Uint8Array[] = []
  let offset = 8

  while (offset + 8 <= buf.length) {
    const length = readU32BE(buf, offset)
    const type = String.fromCharCode(buf[offset + 4], buf[offset + 5], buf[offset + 6], buf[offset + 7])
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > buf.length)
      break

    if (type === 'IHDR') {
      width = readU32BE(buf, dataStart)
      height = readU32BE(buf, dataStart + 4)
      bitDepth = buf[dataStart + 8]
      colorType = buf[dataStart + 9]
    }
    else if (type === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd))
    }
    else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8)
    throw new Error(`Unsupported PNG format: ${width}x${height}, bitDepth=${bitDepth}, colorType=${colorType}`)

  const bppMap: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 }
  const bpp = bppMap[colorType]
  if (!bpp)
    throw new Error(`Unsupported PNG colorType=${colorType} (supported: 0, 2, 4, 6)`)

  const totalIdat = idatParts.reduce((s, p) => s + p.length, 0)
  const combined = new Uint8Array(totalIdat)
  let pos = 0
  for (const part of idatParts) {
    combined.set(part, pos)
    pos += part.length
  }

  const inflated = new Uint8Array(inflateSync(combined))
  const stride = width * bpp
  const recon = new Uint8Array(height * stride)

  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)]
    const inOff = y * (stride + 1) + 1
    const outOff = y * stride
    for (let x = 0; x < stride; x++) {
      const rawByte = inflated[inOff + x]
      const a = x >= bpp ? recon[outOff + x - bpp] : 0
      const b = y > 0 ? recon[outOff - stride + x] : 0
      const c = (x >= bpp && y > 0) ? recon[outOff - stride + x - bpp] : 0
      let val = rawByte
      if (filter === 1)
        val = (rawByte + a) & 0xFF
      else if (filter === 2)
        val = (rawByte + b) & 0xFF
      else if (filter === 3)
        val = (rawByte + ((a + b) >>> 1)) & 0xFF
      else if (filter === 4)
        val = (rawByte + paethPredictor(a, b, c)) & 0xFF
      recon[outOff + x] = val
    }
  }

  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const o = i * 4
    if (colorType === 6) {
      rgba[o] = recon[o]
      rgba[o + 1] = recon[o + 1]
      rgba[o + 2] = recon[o + 2]
      rgba[o + 3] = recon[o + 3]
    }
    else if (colorType === 2) {
      const s = i * 3
      rgba[o] = recon[s]
      rgba[o + 1] = recon[s + 1]
      rgba[o + 2] = recon[s + 2]
      rgba[o + 3] = 255
    }
    else if (colorType === 4) {
      const s = i * 2
      rgba[o] = recon[s]
      rgba[o + 1] = recon[s]
      rgba[o + 2] = recon[s]
      rgba[o + 3] = recon[s + 1]
    }
    else {
      const g = recon[i]
      rgba[o] = g
      rgba[o + 1] = g
      rgba[o + 2] = g
      rgba[o + 3] = 255
    }
  }

  return { width, height, data: rgba }
}

function isMasked(x: number, y: number, masks: readonly MaskRect[]): boolean {
  for (const [mx, my, mw, mh] of masks) {
    if (x >= mx && x < mx + mw && y >= my && y < my + mh)
      return true
  }
  return false
}

/**
 * Perceptual YIQ color difference squared (normalized max = 35215).
 */
function yiqDelta(a: Uint8Array, b: Uint8Array, idx: number): number {
  const dr = a[idx] - b[idx]
  const dg = a[idx + 1] - b[idx + 1]
  const db = a[idx + 2] - b[idx + 2]
  const da = a[idx + 3] - b[idx + 3]
  if (dr === 0 && dg === 0 && db === 0 && da === 0)
    return 0
  const y = dr * 0.29889531 + dg * 0.58662247 + db * 0.11448223
  const i = dr * 0.59597799 - dg * 0.27417610 - db * 0.32180189
  const q = dr * 0.21147017 - dg * 0.52261711 + db * 0.31114694
  return 0.5053 * y * y + 0.299 * i * i + 0.1957 * q * q + da * da * 0.25
}

/**
 * Compare two PNG images pixel-by-pixel using YIQ perceptual distance and optional mask rects.
 */
export function diffPngBuffers(
  baselineBuf: Uint8Array,
  actualBuf: Uint8Array,
  options: PixelDiffOptions = {},
): PixelDiffResult {
  const a = decodePng(baselineBuf)
  const b = decodePng(actualBuf)
  const masks = options.maskRects ?? []
  const colorThreshold = options.colorThreshold ?? 0.1
  const maxDelta = 35215 * colorThreshold * colorThreshold

  if (a.width !== b.width || a.height !== b.height) {
    const total = Math.max(a.width * a.height, b.width * b.height)
    return {
      width: b.width,
      height: b.height,
      totalPixels: total,
      diffPixels: total,
      diffRatio: 1,
      dimensionMismatch: true,
    }
  }

  const totalPixels = a.width * a.height
  const diffRgba = options.generateDiff ? new Uint8Array(totalPixels * 4) : null
  let diffPixels = 0

  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      const idx = (y * a.width + x) * 4
      if (masks.length > 0 && isMasked(x, y, masks)) {
        if (diffRgba) {
          diffRgba[idx] = 80
          diffRgba[idx + 1] = 80
          diffRgba[idx + 2] = 120
          diffRgba[idx + 3] = 255
        }
        continue
      }

      const delta = yiqDelta(a.data, b.data, idx)
      if (delta > maxDelta) {
        diffPixels++
        if (diffRgba) {
          diffRgba[idx] = 255
          diffRgba[idx + 1] = 0
          diffRgba[idx + 2] = 180
          diffRgba[idx + 3] = 255
        }
      }
      else if (diffRgba) {
        // Dimmed grayscale baseline pixel
        const gray = Math.round((a.data[idx] * 0.3 + a.data[idx + 1] * 0.59 + a.data[idx + 2] * 0.11) * 0.35)
        diffRgba[idx] = gray
        diffRgba[idx + 1] = gray
        diffRgba[idx + 2] = gray
        diffRgba[idx + 3] = 255
      }
    }
  }

  return {
    width: a.width,
    height: a.height,
    totalPixels,
    diffPixels,
    diffRatio: totalPixels > 0 ? diffPixels / totalPixels : 0,
    dimensionMismatch: false,
    diffPng: diffRgba ? encodePng(a.width, a.height, diffRgba) : undefined,
  }
}

/**
 * Check whether a PNG image is visually blank (all pixels nearly identical single color).
 */
export function isBlankPng(buf: Uint8Array, minDistinctPixelRatio: number = 0.002): boolean {
  const { width, height, data } = decodePng(buf)
  const total = width * height
  if (total === 0)
    return true
  const r0 = data[0]
  const g0 = data[1]
  const b0 = data[2]
  const a0 = data[3]
  let distinct = 0
  for (let i = 1; i < total; i++) {
    const o = i * 4
    if (Math.abs(data[o] - r0) + Math.abs(data[o + 1] - g0) + Math.abs(data[o + 2] - b0) + Math.abs(data[o + 3] - a0) > 6) {
      distinct++
      if (distinct / total >= minDistinctPixelRatio)
        return false
    }
  }
  return true
}
