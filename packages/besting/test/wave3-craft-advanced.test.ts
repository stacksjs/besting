import { generateKeyPairSync, sign } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { craft } from '../src/craft'
import { describe, expect, test } from '../src/test'

describe('Wave 3 Craft 3.0: Entitlements, Privacy Plist, Dylib Audit, Signed Feeds, Renderer Contract & Multi-Window', () => {
  test('audits entitlements plist, Info.plist privacy usage descriptions, and signed Ed25519 update feeds', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-craft3-'))
    try {
      const entFile = path.join(tmp, 'entitlements.plist')
      fs.writeFileSync(entFile, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>com.apple.security.app-sandbox</key><true/>
  <key>com.apple.security.network.client</key><true/>
</dict></plist>`)

      const keys = await craft.packaging.assertEntitlements(entFile, {
        required: ['com.apple.security.app-sandbox'],
        forbidden: ['com.apple.security.get-task-allow'],
      })
      expect(keys).toContain('com.apple.security.app-sandbox')

      const appDir = path.join(tmp, 'Demo.app')
      fs.mkdirSync(path.join(appDir, 'Contents'), { recursive: true })
      fs.writeFileSync(path.join(appDir, 'Contents/Info.plist'), `<?xml version="1.0"?>
<plist><dict>
  <key>NSCameraUsageDescription</key><string>Used to capture bug screenshots.</string>
</dict></plist>`)
      craft.packaging.assertPrivacyUsageDescriptions(appDir, ['NSCameraUsageDescription'])
      expect(() => craft.packaging.assertPrivacyUsageDescriptions(appDir, ['NSMicrophoneUsageDescription'])).toThrow(/NSMicrophoneUsageDescription/)

      // Real Ed25519 signed update feed
      const { publicKey, privateKey } = generateKeyPairSync('ed25519')
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
      const version = '1.2.0'
      const url = 'https://releases.stacksjs.org/craft/demo-1.2.0.dmg'
      const sha256 = 'a'.repeat(64)
      const sig = sign(null, Buffer.from(`${version}:${url}:${sha256}`, 'utf8'), privateKey).toString('base64')

      craft.packaging.assertUpdateFeedValid(
        { version, url, sha256, signature: sig },
        { publicKeyPem: pubPem, previousVersion: '1.1.0' },
      )
      expect(() => craft.packaging.assertUpdateFeedValid(
        { version, url, sha256, signature: Buffer.from('bad').toString('base64') },
        { publicKeyPem: pubPem },
      )).toThrow(/Ed25519/)
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('verifies system binary dylib linkage and cross-platform native renderer contracts', async () => {
    if (process.platform === 'darwin' && fs.existsSync('/bin/ls')) {
      const libs = await craft.packaging.assertNoForbiddenDylibs('/bin/ls')
      expect(libs.length).toBeGreaterThan(0)
    }

    const widgets = new Map<string, Record<string, unknown>>()
    let seq = 1
    const res = await craft.contract.verifyRenderer('appkit', {
      createWidget: async (_type, props) => {
        const id = `w_${seq++}`
        widgets.set(id, { ...props })
        return { id, frame: [0, 0, 120, 32], props: { ...props } }
      },
      updateWidget: async (id, patch) => {
        const next = { ...(widgets.get(id) ?? {}), ...patch }
        widgets.set(id, next)
        return next
      },
      dispatchEvent: async (id) => widgets.has(id),
    })
    expect(res.passedWidgets).toBe(2)

    await craft.linux.withDisplay(async (ctx) => {
      expect(ctx.display).toBeTruthy()
    })
  })

  test('checks hang watchdog, font scaling, high contrast, and multi-window event isolation', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-craft3-app-'))
    const hostScript = path.join(tmp, 'host.js')
    fs.writeFileSync(hostScript, `#!/usr/bin/env bun
import * as fs from 'node:fs'
import * as path from 'node:path'
const dir = process.env.CRAFT_TEST_DIR
const state = {
  renderer: 'appkit', scriptEngine: 'zig-js', appearance: 'dark', webViews: 0, sessionAuthorized: true,
  windows: [
    { name: 'main', title: 'Main', route: '/', shown: true, errors: [], viewClasses: ['NSView'], nodes: [{ id: 'a', type: 'text', nativeClass: 'NSTextField', visible: true, value: 'stable', frame: [0,0,80,20] }] },
    { name: 'prefs', title: 'Prefs', route: '/prefs', shown: true, errors: [], viewClasses: ['NSView'], nodes: [{ id: 'b', type: 'button', nativeClass: 'NSButton', visible: true, label: 'Apply', frame: [0,0,80,20] }] }
  ]
}
fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state))
let seq = 1
const t = setInterval(() => {
  const n = String(seq).padStart(4, '0')
  const f = path.join(dir, 'action-' + n + '.json')
  if (!fs.existsSync(f)) return
  const p = JSON.parse(fs.readFileSync(f, 'utf8'))
  const rf = path.join(dir, 'result-' + n + '.json')
  if (p.action === 'press' && p.window === 'prefs') {
    state.windows[1].nodes[0].label = 'Applied'
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state))
  }
  fs.writeFileSync(rf, JSON.stringify({ ok: true }))
  if (p.action === 'quit') { clearInterval(t); process.exit(0) }
  seq++
}, 15)
`, { mode: 0o755 })

    try {
      await craft.withApp({ appPath: hostScript, timeout: 8_000 }, async (app) => {
        const latency = await app.assertResponsive(500)
        expect(latency).toBeLessThan(500)
        await app.setFontScale(1.5)
        await app.setHighContrast(true)
        await app.assertWindowEventIsolation('main', async () => {
          await app.win('prefs').node('b').press()
        })
        app.win('prefs').node('b').assertLabel('Applied')
      })
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
