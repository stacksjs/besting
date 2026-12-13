/**
 * Built-In Local MCP Server for AI Coding Agents (`besting/mcp`)
 *
 * Exposes Besting's runner, `--changed` import-graph runner, mutation tester,
 * suite auditor, and doctor over standard JSON-RPC 2.0 stdio MCP protocol.
 */
import process from 'node:process'
import { auditTestSuite } from './audit'
import { runMutationTesting } from './mutate'
import { runBesting, runDoctor } from './runner'

export interface McpRequest {
  jsonrpc: '2.0'
  id?: number | string | null
  method: string
  params?: Record<string, any>
}

export interface McpResponse {
  jsonrpc: '2.0'
  id: number | string | null
  result?: unknown
  error?: { code: number, message: string }
}

export interface McpToolSpec {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const BESTING_MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: 'run_tests',
    description: 'Run Besting tests with optional patterns, filter, tag, or isolated execution.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        patterns: { type: 'array', items: { type: 'string' } },
        filter: { type: 'string' },
        tag: { type: 'string' },
        isolated: { type: 'boolean' },
      },
    },
  },
  {
    name: 'run_changed_tests',
    description: 'Run only test files affected by git-changed files using Besting static import graph.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        since: { type: 'string' },
      },
    },
  },
  {
    name: 'run_mutation_test',
    description: 'Run built-in mutation testing against target source files and report surviving mutants.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        minScore: { type: 'number' },
      },
      required: ['files'],
    },
  },
  {
    name: 'audit_suite',
    description: 'Audit test files for zero-assertion tests, leftover .only/.skip/.todo markers, duplicates, slowest/flaky files, and orphan snapshots.',
    inputSchema: {
      type: 'object',
      properties: { cwd: { type: 'string' } },
    },
  },
  {
    name: 'doctor',
    description: 'Inspect local Bun, Chrome, Firefox, stx, Craft, and Stacks environment.',
    inputSchema: {
      type: 'object',
      properties: { cwd: { type: 'string' } },
    },
  },
]

function wrapToolResult(payload: unknown): { content: Array<{ type: 'text', text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  }
}

export async function handleMcpRequest(req: McpRequest): Promise<McpResponse> {
  const id = req.id ?? null

  if (req.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'besting', version: '0.1.0' },
      },
    }
  }

  if (req.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: BESTING_MCP_TOOLS },
    }
  }

  if (req.method === 'tools/call') {
    const toolName = String(req.params?.name ?? '')
    const args = (req.params?.arguments ?? {}) as Record<string, any>
    try {
      if (toolName === 'doctor')
        return { jsonrpc: '2.0', id, result: wrapToolResult(runDoctor(args.cwd)) }

      if (toolName === 'audit_suite')
        return { jsonrpc: '2.0', id, result: wrapToolResult(auditTestSuite(args.cwd)) }

      if (toolName === 'run_tests') {
        const summary = await runBesting({
          cwd: args.cwd,
          patterns: Array.isArray(args.patterns) ? args.patterns : [],
          filter: args.filter,
          tag: args.tag,
          isolated: args.isolated ?? true,
          reporter: 'json',
        })
        return { jsonrpc: '2.0', id, result: wrapToolResult(summary) }
      }

      if (toolName === 'run_changed_tests') {
        const summary = await runBesting({
          cwd: args.cwd,
          changed: true,
          since: args.since,
          isolated: true,
          reporter: 'json',
        })
        return { jsonrpc: '2.0', id, result: wrapToolResult(summary) }
      }

      if (toolName === 'run_mutation_test') {
        const summary = await runMutationTesting({
          cwd: args.cwd,
          files: Array.isArray(args.files) ? args.files : [],
          minScore: typeof args.minScore === 'number' ? args.minScore : 0,
        })
        return { jsonrpc: '2.0', id, result: wrapToolResult(summary) }
      }

      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown Besting MCP tool: "${toolName}"` } }
    }
    catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      }
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Unknown MCP method: "${req.method}"` },
  }
}

/**
 * Start a stdio newline-delimited JSON-RPC 2.0 MCP server (`besting mcp`).
 */
export async function startMcpStdioServer(): Promise<void> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true })
    let nl = buffer.indexOf('\n')
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (line) {
        try {
          const req = JSON.parse(line) as McpRequest
          const res = await handleMcpRequest(req)
          if (req.id !== undefined)
            process.stdout.write(`${JSON.stringify(res)}\n`)
        }
        catch (err) {
          process.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: `Parse error: ${String(err)}` },
          })}\n`)
        }
      }
      nl = buffer.indexOf('\n')
    }
  }
}
