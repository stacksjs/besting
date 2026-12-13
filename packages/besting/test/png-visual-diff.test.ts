import * as fs from 'node:fs'
import { decodePng, diffPngBuffers, encodePng, isBlankPng } from '../src/png'
import { createTempDir } from '../src/process'
import { assertNonBlankImage, assertVisualSnapshot } from '../src/snapshots'
import { describe, expect, test } from '../src/test'

function makeSolidPng(width: number, height: number, rgba: [number, number, number, number]): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    pixels[i * 4] = rgba[0]
    pixels[i * 4 + 1] = rgba[1]
    pixels[i * 4 + 2] = rgba[2]
    pixels[i * 4 + 3] = rgba[3]
  }
  return encodePng(width, height, pixels)
}

function paintBox(width: number, height: number, bg: [number, number, number, number], box: [number, number, number, number], fg: [number, number, number, number]): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inside = x >= box[0] && x < box[0] + box[2] && y >= box[1] && y < box[1] + box[3]
      const c = inside ? fg : bg
      const o = (y * width + x) * 4
      pixels[o] = c[0]
      pixels[o + 1] = c[1]
      pixels[o + 2] = c[2]
      pixels[o + 3] = c[3]
    }
  }
  return encodePng(width, height, pixels)
}

describe('Pure-Bun RGBA PNG Codec & Pixel Diffing (`besting/png`)', () => {
  test('encodes and decodes RGBA PNGs losslessly', () => {
    const png = paintBox(16, 16, [20, 30, 40, 255], [4, 4, 8, 8], [250, 100, 50, 255])
    const decoded = decodePng(png)
    expect(decoded.width).toBe(16)
    expect(decoded.height).toBe(16)
    const center = (8 * 16 + 8) * 4
    expect([decoded.data[center], decoded.data[center + 1], decoded.data[center + 2]]).toEqual([250, 100, 50])
  })

  test('computes perceptual YIQ pixel diffs, respects maskRects, and generates visual diff PNGs', () => {
    const base = paintBox(20, 20, [255, 255, 255, 255], [2, 2, 4, 4], [0, 0, 0, 255])
    const changed = paintBox(20, 20, [255, 255, 255, 255], [2, 2, 4, 4], [255, 0, 0, 255])

    const diff = diffPngBuffers(base, changed, { generateDiff: true })
    expect(diff.diffPixels).toBe(16)
    expect(diff.diffPng).toBeDefined()

    // Masking the changed 4x4 region yields 0 diff pixels!
    const masked = diffPngBuffers(base, changed, { maskRects: [[2, 2, 4, 4]] })
    expect(masked.diffPixels).toBe(0)
    expect(masked.diffRatio).toBe(0)

    using tmp = createTempDir('besting-png-snap-')
    const snapDir = tmp.resolve('snaps')
    const diffDir = tmp.resolve('diffs')
    assertVisualSnapshot(base, 'button', { snapshotDir: snapDir, diffDir })
    assertVisualSnapshot(changed, 'button', { snapshotDir: snapDir, diffDir, maskRects: [[2, 2, 4, 4]] })

    expect(() => assertVisualSnapshot(changed, 'button', { snapshotDir: snapDir, diffDir, threshold: 0.01 }))
      .toThrow(/16 px/)
    expect(fs.existsSync(tmp.resolve('diffs/button.diff.png'))).toBe(true)
  })

  test('detects blank uniform screenshots via isBlankPng() & assertNonBlankImage()', () => {
    const blankWhite = makeSolidPng(16, 16, [255, 255, 255, 255])
    const rendered = paintBox(16, 16, [255, 255, 255, 255], [4, 4, 6, 6], [10, 80, 220, 255])
    expect(isBlankPng(blankWhite)).toBe(true)
    expect(isBlankPng(rendered)).toBe(false)
    assertNonBlankImage(rendered)
    expect(() => assertNonBlankImage(blankWhite)).toThrow(/completely blank/)
  })
})
