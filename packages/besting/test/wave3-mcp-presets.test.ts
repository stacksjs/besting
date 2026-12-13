import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { validateConfig } from '../src/config'
import { BESTING_MCP_TOOLS, handleMcpRequest } from '../src/mcp'
import { presets } from '../src/presets'
import { describe, expect, test } from '../src/test'

describe('Wave 3 MCP Server & Ecosystem Presets', () => {
  test('handles MCP initialize, tools/list, doctor, audit_suite, and run_tests requests', async () => {
    const init = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    expect((init.result as any).serverInfo.name).toBe('besting')

    const listed = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect((listed.result as any).tools.length).toBe(BESTING_MCP_TOOLS.length)

    const doc = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'doctor', arguments: {} },
    })
    const docPayload = JSON.parse((doc.result as any).content[0].text)
    expect(docPayload.bun).toBeTruthy()

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-mcp-'))
    try {
      fs.writeFileSync(path.join(tmp, 'mini.test.ts'), 'import { expect, test } from "bun:test"\ntest("ok", () => expect(2 + 2).toBe(4))\n')
      const auditRes = await handleMcpRequest({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'audit_suite', arguments: { cwd: tmp } },
      })
      expect(JSON.parse((auditRes.result as any).content[0].text).scannedFiles).toBe(1)

      const runRes = await handleMcpRequest({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'run_tests', arguments: { cwd: tmp, isolated: true } },
      })
      expect(JSON.parse((runRes.result as any).content[0].text).passed).toBe(true)
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }

    const unknown = await handleMcpRequest({ jsonrpc: '2.0', id: 6, method: 'nope' })
    expect(unknown.error?.code).toBe(-32601)
  })

  test('generates validated BestingConfig presets for stx, craft, stacks, and libraries', () => {
    const stxCfg = presets.stx()
    const craftCfg = presets.craft()
    const stacksCfg = presets.stacks()
    const libCfg = presets.library({ timeout: 8000 })

    expect(validateConfig(stxCfg)).toHaveLength(0)
    expect(validateConfig(craftCfg)).toHaveLength(0)
    expect(validateConfig(stacksCfg)).toHaveLength(0)
    expect(validateConfig(libCfg)).toHaveLength(0)

    expect(stxCfg.projects?.some(p => p.stxShims)).toBe(true)
    expect(craftCfg.projects?.some(p => p.runner === 'zig' && p.jobs === 2)).toBe(true)
    expect(stacksCfg.projects?.some(p => p.name === 'feature')).toBe(true)
    expect(libCfg.timeout).toBe(8000)
  })
})
