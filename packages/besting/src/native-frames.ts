import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

export interface NativeFrameRegion {
  /** Normalized `[x, y, w, h]` rectangle inside the captured frame (0..1). */
  rect: [number, number, number, number]
  /** Optional RGB range `[rMin, rMax, gMin, gMax, bMin, bMax]` to count (0..255). */
  colorRange?: [number, number, number, number, number, number]
}

export interface NativeRegionStats {
  meanRgb: [number, number, number]
  brightPixels: number
  colorMatches: number
  totalSampled: number
}

export interface NativeCapturedFrame {
  index: number
  /** Milliseconds elapsed since process spawn. */
  tMs: number
  /** Absolute path to the saved PNG for this distinct compositor frame. */
  path: string
  /** Window pixel dimensions `[width, height]`. */
  size: [number, number]
  /** Per-sample diff score vs previous saved frame (0..255). */
  diffFromPrev: number
  /** True if the target app's window was detected on screen at this frame. */
  windowVisible: boolean
  regions: Record<string, NativeRegionStats>
}

export interface RecordNativeLaunchOptions {
  /** Absolute path to the macOS `.app` bundle or executable to launch. */
  appPath: string
  /** Substring matched against window owner/title (defaults to app basename). */
  windowMatch?: string
  /** Output directory for changed PNGs and `timeline.json`. */
  outDir: string
  /** Recording duration in milliseconds (default 2600). */
  durationMs?: number
  /** Desired ScreenCaptureKit frame rate (default 60). */
  fps?: number
  /** Optional named regions inside the window `[x, y, w, h]` normalized 0..1. */
  regions?: Record<string, NativeFrameRegion>
  /** Quit the app before recording and after recording completes (default true). */
  cleanQuit?: boolean
  /** Save only frames that visually change vs previous saved frame (default true). */
  onlyChanged?: boolean
  /** Minimum mean RGB delta (0..255) to treat a frame as changed (default 0.35). */
  changeThreshold?: number
  /** Optional exact window-name filter; if omitted picks largest window matching `windowMatch`. */
  minWindowHeight?: number
}

export interface NativeLaunchTrace {
  appPath: string
  windowMatch: string
  outDir: string
  reportPath: string
  fps: number
  durationMs: number
  firstWindowMs: number | null
  firstSplashMs: number | null
  totalCallbacks: number
  frames: NativeCapturedFrame[]
  /**
   * Throw an informative error naming the exact offending timestamp and PNG path
   * if any captured frame satisfies `isBad(frame)`.
   */
  assertNever: (isBad: (frame: NativeCapturedFrame) => boolean, message: string) => void
}

const SWIFT_RECORDER_SOURCE = String.raw`
import AppKit
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit

struct RegionSpec: Decodable {
    let rect: [Double]
    let colorRange: [Int]?
}

struct Config: Decodable {
    let windowMatch: String
    let outDir: String
    let durationMs: Int
    let fps: Int
    let minWindowHeight: Double
    let onlyChanged: Bool
    let changeThreshold: Double
    let regions: [String: RegionSpec]
}

struct RegionStats: Encodable {
    let meanRgb: [Int]
    let brightPixels: Int
    let colorMatches: Int
    let totalSampled: Int
}

struct FrameEntry: Encodable {
    let index: Int
    let tMs: Int
    let path: String
    let size: [Int]
    let diffFromPrev: Double
    let windowVisible: Bool
    let regions: [String: RegionStats]
}

struct Report: Encodable {
    let firstWindowMs: Int?
    let totalCallbacks: Int
    let frames: [FrameEntry]
}

final class Recorder: NSObject, SCStreamOutput, SCStreamDelegate {
    let config: Config
    let startNs: UInt64
    var stream: SCStream?
    var prevThumb: [UInt8]?
    var entries: [FrameEntry] = []
    var totalCallbacks = 0
    var firstWindowMs: Int?
    var finished = false
    let sem = DispatchSemaphore(value: 0)
    let queue = DispatchQueue(label: "besting.native-frames", qos: .userInteractive)
    let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    var targetRect: CGRect?
    var displayBounds: CGRect = .zero

    init(config: Config, startNs: UInt64) {
        self.config = config
        self.startNs = startNs
    }

    func elapsedMs() -> Int {
        let now = DispatchTime.now().uptimeNanoseconds
        return Int((now >= startNs ? now - startNs : 0) / 1_000_000)
    }

    func findWindow() -> (id: CGWindowID, bounds: CGRect)? {
        let needle = config.windowMatch.lowercased()
        let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else { return nil }
        var best: (CGWindowID, CGRect, Double)?
        for w in list {
            let owner = (w[kCGWindowOwnerName as String] as? String ?? "").lowercased()
            let name = (w[kCGWindowName as String] as? String ?? "").lowercased()
            guard owner.contains(needle) || name.contains(needle) else { continue }
            guard let b = w[kCGWindowBounds as String] as? [String: Any],
                  let x = (b["X"] as? NSNumber)?.doubleValue,
                  let y = (b["Y"] as? NSNumber)?.doubleValue,
                  let ww = (b["Width"] as? NSNumber)?.doubleValue,
                  let hh = (b["Height"] as? NSNumber)?.doubleValue,
                  hh >= config.minWindowHeight,
                  let num = (w[kCGWindowNumber as String] as? NSNumber)?.uint32Value
            else { continue }
            let area = ww * hh
            if best == nil || area > best!.2 {
                best = (CGWindowID(num), CGRect(x: x, y: y, width: ww, height: hh), area)
            }
        }
        if let best = best { return (best.0, best.1) }
        return nil
    }

    func run() {
        let group = DispatchGroup()
        group.enter()
        var shareable: SCShareableContent?
        SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: false) { content, err in
            if let err = err {
                fputs("SCShareableContent error: \(err.localizedDescription)\n", stderr)
            }
            shareable = content
            group.leave()
        }
        group.wait()

        guard let content = shareable, let display = content.displays.first else {
            fputs("No shareable display available (check Screen Recording permission)\n", stderr)
            writeReport()
            return
        }
        displayBounds = display.frame

        let scConfig = SCStreamConfiguration()
        scConfig.width = Int(display.width) * 2
        scConfig.height = Int(display.height) * 2
        scConfig.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, config.fps)))
        scConfig.pixelFormat = kCVPixelFormatType_32BGRA
        scConfig.showsCursor = false
        scConfig.queueDepth = 8

        let filter = SCContentFilter(display: display, excludingWindows: [])
        let stream = SCStream(filter: filter, configuration: scConfig, delegate: self)
        self.stream = stream
        do {
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
            let startGroup = DispatchGroup()
            startGroup.enter()
            var startErr: Error?
            stream.startCapture { err in
                startErr = err
                startGroup.leave()
            }
            startGroup.wait()
            if let startErr = startErr {
                fputs("startCapture error: \(startErr.localizedDescription)\n", stderr)
                writeReport()
                return
            }
        } catch {
            fputs("SCStream setup error: \(error.localizedDescription)\n", stderr)
            writeReport()
            return
        }

        // Wait for duration while watching for window appearance
        let deadline = startNs + UInt64(config.durationMs) * 1_000_000
        while DispatchTime.now().uptimeNanoseconds < deadline {
            if let win = findWindow() {
                if firstWindowMs == nil { firstWindowMs = elapsedMs() }
                targetRect = win.bounds
            }
            Thread.sleep(forTimeInterval: 0.01)
        }

        let stopGroup = DispatchGroup()
        stopGroup.enter()
        stream.stopCapture { _ in stopGroup.leave() }
        stopGroup.wait()
        queue.sync {}
        finished = true
        writeReport()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        if !finished {
            fputs("SCStream stopped: \(error.localizedDescription)\n", stderr)
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, !finished else { return }
        guard let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        totalCallbacks += 1
        let tMs = elapsedMs()

        // Only capture once the target window is visible (or poll live)
        var winBounds = targetRect
        if winBounds == nil, let found = findWindow() {
            winBounds = found.bounds
            targetRect = found.bounds
            if firstWindowMs == nil { firstWindowMs = tMs }
        }
        guard let rect = winBounds else { return }

        CVPixelBufferLockBaseAddress(pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pb) else { return }
        let fullW = CVPixelBufferGetWidth(pb)
        let fullH = CVPixelBufferGetHeight(pb)
        let bpr = CVPixelBufferGetBytesPerRow(pb)
        let scaleX = Double(fullW) / max(1.0, Double(displayBounds.width))
        let scaleY = Double(fullH) / max(1.0, Double(displayBounds.height))

        let cx = max(0, min(fullW - 1, Int((rect.origin.x - displayBounds.origin.x) * scaleX)))
        let cy = max(0, min(fullH - 1, Int((rect.origin.y - displayBounds.origin.y) * scaleY)))
        let cw = max(1, min(fullW - cx, Int(rect.size.width * scaleX)))
        let ch = max(1, min(fullH - cy, Int(rect.size.height * scaleY)))
        let ptr = base.assumingMemoryBound(to: UInt8.self)

        // Build compact 64x36 RGB thumbnail for instant diff detection
        let tw = 64, th = 36
        var thumb = [UInt8](repeating: 0, count: tw * th * 3)
        var diffSum = 0.0
        for ty in 0..<th {
            let sy = cy + (ty * ch) / th
            for tx in 0..<tw {
                let sx = cx + (tx * cw) / tw
                let si = sy * bpr + sx * 4
                let b = ptr[si], g = ptr[si + 1], r = ptr[si + 2]
                let di = (ty * tw + tx) * 3
                thumb[di] = r; thumb[di + 1] = g; thumb[di + 2] = b
                if let prev = prevThumb {
                    diffSum += Double(abs(Int(r) - Int(prev[di])) + abs(Int(g) - Int(prev[di + 1])) + abs(Int(b) - Int(prev[di + 2])))
                }
            }
        }
        let diffScore = prevThumb == nil ? 255.0 : diffSum / Double(tw * th * 3)
        if config.onlyChanged && prevThumb != nil && diffScore < config.changeThreshold {
            return
        }
        prevThumb = thumb

        // Compute named region stats directly in BGRA memory
        var regionStats: [String: RegionStats] = [:]
        for (name, spec) in config.regions {
            guard spec.rect.count == 4 else { continue }
            let rx0 = cx + max(0, Int(Double(cw) * spec.rect[0]))
            let ry0 = cy + max(0, Int(Double(ch) * spec.rect[1]))
            let rx1 = min(cx + cw, rx0 + max(1, Int(Double(cw) * spec.rect[2])))
            let ry1 = min(cy + ch, ry0 + max(1, Int(Double(ch) * spec.rect[3])))
            var sr = 0, sg = 0, sb = 0, bright = 0, matches = 0, total = 0
            let step = max(1, min(rx1 - rx0, ry1 - ry0) / 80)
            var y = ry0
            while y < ry1 {
                var x = rx0
                while x < rx1 {
                    let si = y * bpr + x * 4
                    let b = Int(ptr[si]), g = Int(ptr[si + 1]), r = Int(ptr[si + 2])
                    sr += r; sg += g; sb += b; total += 1
                    if r > 210 && g > 200 && b > 200 { bright += 1 }
                    if let cr = spec.colorRange, cr.count == 6 {
                        if r >= cr[0] && r <= cr[1] && g >= cr[2] && g <= cr[3] && b >= cr[4] && b <= cr[5] {
                            matches += 1
                        }
                    }
                    x += step
                }
                y += step
            }
            let div = max(1, total)
            regionStats[name] = RegionStats(
                meanRgb: [sr / div, sg / div, sb / div],
                brightPixels: bright,
                colorMatches: matches,
                totalSampled: total
            )
        }

        let idx = entries.count
        let fileName = String(format: "frame-%03d-%04dms.png", idx, tMs)
        let outPath = (config.outDir as NSString).appendingPathComponent(fileName)

        // Crop window rect from CIImage and write PNG
        let ci = CIImage(cvPixelBuffer: pb)
        // CIImage origin is bottom-left; flip y
        let cropRect = CGRect(x: cx, y: fullH - cy - ch, width: cw, height: ch)
        let cropped = ci.cropped(to: cropRect)
        if let cg = ciContext.createCGImage(cropped, from: cropRect) {
            let rep = NSBitmapImageRep(cgImage: cg)
            if let png = rep.representation(using: .png, properties: [:]) {
                try? png.write(to: URL(fileURLWithPath: outPath))
            }
        }

        entries.append(FrameEntry(
            index: idx,
            tMs: tMs,
            path: outPath,
            size: [cw, ch],
            diffFromPrev: (diffScore * 100).rounded() / 100,
            windowVisible: true,
            regions: regionStats
        ))
    }

    func writeReport() {
        let report = Report(firstWindowMs: firstWindowMs, totalCallbacks: totalCallbacks, frames: entries)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        if let data = try? encoder.encode(report) {
            let reportPath = (config.outDir as NSString).appendingPathComponent("timeline.json")
            try? data.write(to: URL(fileURLWithPath: reportPath))
        }
    }
}

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: besting-native-frames <config.json>\n", stderr)
    exit(2)
}
let configUrl = URL(fileURLWithPath: CommandLine.arguments[1])
let configData = try! Data(contentsOf: configUrl)
let config = try! JSONDecoder().decode(Config.self, from: configData)
let startNs = DispatchTime.now().uptimeNanoseconds
let rec = Recorder(config: config, startNs: startNs)
rec.run()
`

function ensureRecorderBinary(): string {
  const cacheDir = join(tmpdir(), 'besting-native-frames-v1')
  mkdirSync(cacheDir, { recursive: true })
  const srcPath = join(cacheDir, 'recorder.swift')
  const binPath = join(cacheDir, 'besting-native-frames')
  const existing = existsSync(srcPath) ? readFileSync(srcPath, 'utf8') : ''
  if (!existsSync(binPath) || existing !== SWIFT_RECORDER_SOURCE) {
    writeFileSync(srcPath, SWIFT_RECORDER_SOURCE, 'utf8')
    execFileSync('swiftc', ['-O', srcPath, '-o', binPath], { stdio: 'inherit' })
  }
  return binPath
}

function quitApp(appName: string): void {
  spawnSync('osascript', ['-e', `tell application "${appName}" to quit`], { stdio: 'ignore' })
  spawnSync('pkill', ['-f', `/${appName}.app/`], { stdio: 'ignore' })
}

/**
 * Record every distinct macOS compositor frame during a native app's cold launch
 * using ScreenCaptureKit (`SCStream`) with exact millisecond timestamps and
 * optional named pixel-region probes.
 *
 * Ideal for diagnosing single-frame flashes, text/icon races, layout jumps, and
 * animation timing bugs that manual 5–10 FPS `screencapture` loops miss.
 */
export async function recordNativeLaunchFrames(options: RecordNativeLaunchOptions): Promise<NativeLaunchTrace> {
  if (process.platform !== 'darwin')
    throw new Error('recordNativeLaunchFrames is currently supported on macOS only.')

  const binPath = ensureRecorderBinary()
  const outDir = resolve(options.outDir)
  mkdirSync(outDir, { recursive: true })

  const baseName = options.appPath.split('/').pop()?.replace(/\.app$/i, '') || 'App'
  const windowMatch = options.windowMatch || baseName
  const fps = options.fps ?? 60
  const durationMs = options.durationMs ?? 2600
  const cleanQuit = options.cleanQuit ?? true

  if (cleanQuit) {
    quitApp(baseName)
    await new Promise(r => setTimeout(r, 350))
  }

  const configPath = join(outDir, 'recorder-config.json')
  writeFileSync(configPath, JSON.stringify({
    windowMatch,
    outDir,
    durationMs,
    fps,
    minWindowHeight: options.minWindowHeight ?? 200,
    onlyChanged: options.onlyChanged ?? true,
    changeThreshold: options.changeThreshold ?? 0.35,
    regions: options.regions ?? {},
  }, null, 2))

  // Start ScreenCaptureKit stream BEFORE launching the app so millisecond 0 is never missed
  const recorder = spawn(binPath, [configPath], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  recorder.stderr?.on('data', chunk => {
    stderr += chunk.toString()
  })

  // Give SCStream a brief head start (~160ms) to connect to WindowServer
  await new Promise(r => setTimeout(r, 160))

  if (options.appPath.endsWith('.app'))
    spawn('open', ['-a', options.appPath], { detached: true, stdio: 'ignore' }).unref()
  else
    spawn(options.appPath, [], { detached: true, stdio: 'ignore' }).unref()

  const exitCode = await new Promise<number | null>((resolveExit) => {
    recorder.on('close', code => resolveExit(code))
  })

  if (cleanQuit)
    quitApp(baseName)

  const reportPath = join(outDir, 'timeline.json')
  if (!existsSync(reportPath)) {
    throw new Error(`besting native-frames exited with code ${exitCode} without writing timeline.json. ${stderr}`)
  }

  const raw = JSON.parse(readFileSync(reportPath, 'utf8')) as {
    firstWindowMs: number | null
    totalCallbacks: number
    frames: NativeCapturedFrame[]
  }

  return {
    appPath: options.appPath,
    windowMatch,
    outDir,
    reportPath,
    fps,
    durationMs,
    firstWindowMs: raw.firstWindowMs,
    firstSplashMs: raw.frames[0]?.tMs ?? null,
    totalCallbacks: raw.totalCallbacks,
    frames: raw.frames,
    assertNever(isBad, message) {
      for (const frame of raw.frames) {
        if (isBad(frame)) {
          throw new Error(`${message} (frame #${frame.index} at ${frame.tMs}ms: ${frame.path})`)
        }
      }
    },
  }
}
