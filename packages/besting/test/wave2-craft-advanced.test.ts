import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { craft } from '../src/craft'
import { encodePng } from '../src/png'
import { describe, expect, test } from '../src/test'

function makeSamplePng(width: number, height: number, blank: boolean): Uint8Array {
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4
      data[idx] = blank ? 255 : (x * 13) % 255
      data[idx + 1] = blank ? 255 : (y * 19) % 255
      data[idx + 2] = blank ? 255 : ((x + y) * 7) % 255
      data[idx + 3] = 255
    }
  }
  return encodePng(width, height, data)
}

describe('Wave 2 Craft 2.0: Native OS Actions, Update Lifecycle, Dropped Taps & GPU Budgets', () => {
  test('drives native menu, tray, contextMenu, fileDrop, a11y, non-blank screenshot & budgets', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-craft-wave2-'))
    const shotFile = path.join(tmp, 'nonblank.png')
    fs.writeFileSync(shotFile, makeSamplePng(16, 16, false))

    const fakeHostScript = path.join(tmp, 'fake-craft-host.js')
    fs.writeFileSync(fakeHostScript, `#!/usr/bin/env bun
import * as fs from 'node:fs'
import * as path from 'node:path'

const dir = process.env.CRAFT_TEST_DIR
const shotPath = ${JSON.stringify(shotFile)}
const state = {
  renderer: 'appkit',
  scriptEngine: 'zig-js',
  appearance: 'dark',
  webViews: 0,
  sessionAuthorized: true,
  menu: [{ id: 'file.new', title: 'New File' }],
  statusItems: [{ id: 'tray', title: '3 unread' }],
  frameTimesMs: [8.1, 9.2, 10.4, 11.0, 12.1, 13.5],
  windows: [{
    name: 'main',
    title: 'Craft Demo',
    route: '/',
    shown: true,
    errors: [],
    viewClasses: ['NSView'],
    nodes: [
      { id: 'save-btn', type: 'button', nativeClass: 'NSButton', visible: true, label: 'Save', frame: [10, 10, 80, 32] },
      { id: 'row-1', type: 'text', nativeClass: 'NSTextField', visible: true, value: 'Ready', frame: [10, 50, 120, 24] }
    ]
  }]
}
fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state))

let seq = 1
const timer = setInterval(() => {
  const num = String(seq).padStart(4, '0')
  const actionFile = path.join(dir, 'action-' + num + '.json')
  if (!fs.existsSync(actionFile)) return
  const payload = JSON.parse(fs.readFileSync(actionFile, 'utf8'))
  const resFile = path.join(dir, 'result-' + num + '.json')
  if (payload.action === 'screenshot') {
    fs.writeFileSync(resFile, JSON.stringify({ ok: true, path: shotPath }))
  } else if (payload.action === 'menu' || payload.action === 'trayClick' || payload.action === 'rightClick' || payload.action === 'contextMenuPick' || payload.action === 'dropFiles' || payload.action === 'secondInstance') {
    state.windows[0].nodes[1].value = payload.action + ':' + (payload.id || payload.value || (payload.files || []).length || (payload.args || []).length)
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state))
    fs.writeFileSync(resFile, JSON.stringify({ ok: true }))
  } else if (payload.action === 'quit') {
    fs.writeFileSync(resFile, JSON.stringify({ ok: true }))
    clearInterval(timer)
    process.exit(0)
  } else {
    fs.writeFileSync(resFile, JSON.stringify({ ok: true }))
  }
  seq++
}, 15)
`, { mode: 0o755 })

    try {
      await craft.withApp({ appPath: fakeHostScript, timeout: 8_000 }, async (app) => {
        app.assertPureNative().assertNoErrors()
        app.win('main').assertNativeAccessible()

        app.menu.assertHas('New File')
        await app.menu.trigger('file.new')
        app.assertSee('menu:file.new')

        app.tray().assertVisible().assertTitle('3 unread')
        await app.tray().click()

        await app.win('main').node('row-1').rightClick()
        await app.contextMenu.pick('Delete')
        app.assertSee('contextMenuPick:Delete')

        await app.dropFiles([shotFile], 'row-1')
        app.assertSee('dropFiles:1')

        await app.spawnSecondInstance(['--open', 'doc.md'])
        app.assertSee('secondInstance:2')

        await app.assertNonBlankScreenshot()
        app.assertFrameTimeP95Under(16.6)
        await app.assertMemoryRssUnder('512MB')
      })
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('rehearses atomic v1 -> v2 upgrade and rollback lifecycle', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-craft-lifecycle-'))
    try {
      const v1Dir = path.join(tmp, 'v1', 'Demo.app')
      const v2Dir = path.join(tmp, 'v2', 'Demo.app')
      fs.mkdirSync(v1Dir, { recursive: true })
      fs.mkdirSync(v2Dir, { recursive: true })
      fs.writeFileSync(path.join(v1Dir, 'version.txt'), '1.0.0')
      fs.writeFileSync(path.join(v2Dir, 'version.txt'), '1.1.0')

      const phases: string[] = []
      const res = await craft.packaging.verifyUpdateLifecycle({
        v1: v1Dir,
        v2: v2Dir,
        verifyRollback: true,
        verifyRun: (stagedPath, phase) => {
          const ver = fs.readFileSync(path.join(stagedPath, 'version.txt'), 'utf8')
          phases.push(`${phase}:${ver}`)
        },
      })

      expect(res.v1Hash).not.toBe(res.v2Hash)
      expect(res.rollbackHash).toBe(res.v1Hash)
      expect(phases).toEqual(['v1:1.0.0', 'v2:1.1.0', 'rollback:1.0.0'])
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('validates mobile dropped-tap detector and GPU frame budgets', () => {
    craft.ios.assertNoDroppedTaps([
      { id: 'tap-1', sentAt: 100, handledAt: 140 },
      { id: 'tap-2', sentAt: 200, handledAt: 250 },
    ], { maxLatencyMs: 100 })

    expect(() => craft.ios.assertNoDroppedTaps([
      { id: 'tap-1', sentAt: 100 },
    ])).toThrow(/dropped tap/)

    expect(() => craft.ios.assertNoDroppedTaps([
      { id: 'tap-slow', sentAt: 100, handledAt: 550 },
    ], { maxLatencyMs: 200 })).toThrow(/delayed tap/)

    craft.gpu.assertNonBlankPng(makeSamplePng(12, 12, false))
    expect(() => craft.gpu.assertNonBlankPng(makeSamplePng(12, 12, true))).toThrow(/blank/i)

    const stats = craft.gpu.assertFrameBudget([8, 9, 10, 11, 12, 14, 15], {
      maxP95Ms: 16.6,
      maxDroppedFrames: 0,
      targetFps: 60,
    })
    expect(stats.droppedFrames).toBe(0)
    expect(() => craft.gpu.assertFrameBudget([10, 35, 42], { maxP95Ms: 16.6 })).toThrow(/exceeded budget/)
  })
})
