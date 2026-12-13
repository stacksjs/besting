import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

interface IcnsSpec {
  readonly type: string
  readonly size: number
}

const ICNS_SPECS: readonly IcnsSpec[] = [
  { type: 'icp4', size: 16 },
  { type: 'icp5', size: 32 },
  { type: 'icp6', size: 64 },
  { type: 'ic07', size: 128 },
  { type: 'ic08', size: 256 },
  { type: 'ic09', size: 512 },
  { type: 'ic10', size: 1024 },
]

function hasFfmpegBinary(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  }
  catch {
    return false
  }
}

/**
 * Build a compact Retina `.icns` container directly from PNG icon chunks
 * using macOS `sips` (plus optional `ffmpeg` palette quantization).
 */
export function buildOptimizedIcns(sourcePng: string, outIcns: string, scratchDir: string): void {
  if (!fs.existsSync(sourcePng)) {
    throw new Error(`Icon source PNG not found: ${sourcePng}`)
  }

  const useFfmpeg = hasFfmpegBinary()
  fs.mkdirSync(scratchDir, { recursive: true })
  const chunks: Buffer[] = []

  for (const spec of ICNS_SPECS) {
    const rawPng = path.join(scratchDir, `raw-${spec.size}.png`)
    const finalPng = path.join(scratchDir, `opt-${spec.size}.png`)
    execFileSync('sips', ['-z', String(spec.size), String(spec.size), sourcePng, '--out', rawPng], { stdio: 'ignore' })

    if (useFfmpeg) {
      try {
        execFileSync('ffmpeg', [
          '-y',
          '-loglevel',
          'error',
          '-i',
          rawPng,
          '-vf',
          'split[s0][s1];[s0]palettegen=max_colors=256:reserve_transparent=1:stats_mode=single[p];[s1][p]paletteuse=dither=sierra2_4a',
          '-compression_level',
          '100',
          finalPng,
        ], { stdio: 'ignore' })
      }
      catch {
        fs.copyFileSync(rawPng, finalPng)
      }
    }
    else {
      fs.copyFileSync(rawPng, finalPng)
    }

    const rawBytes = fs.readFileSync(rawPng)
    const optBytes = fs.readFileSync(finalPng)
    const pngBytes = optBytes.length < rawBytes.length ? optBytes : rawBytes
    const header = Buffer.alloc(8)
    header.write(spec.type, 0, 4, 'ascii')
    header.writeUInt32BE(8 + pngBytes.length, 4)
    chunks.push(header, pngBytes)
  }

  const totalLen = 8 + chunks.reduce((sum, buf) => sum + buf.length, 0)
  const fileHeader = Buffer.alloc(8)
  fileHeader.write('icns', 0, 4, 'ascii')
  fileHeader.writeUInt32BE(totalLen, 4)

  fs.mkdirSync(path.dirname(outIcns), { recursive: true })
  fs.writeFileSync(outIcns, Buffer.concat([fileHeader, ...chunks]))
}
