/**
 * Zero-Broker Consumer/Provider Contract Testing (`besting/contracts`)
 *
 * Consumer tests declare expected HTTP interactions and emit a JSON contract
 * artifact (`.besting/contracts/<name>.contract.json`); provider tests replay
 * every interaction directly against `providerApp.fetch` without any broker server.
 */
import type { ApiTarget } from './api'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { http } from './api'
import { isJsonSubset } from './assertable-json'

export interface ContractRequestSpec {
  method: string
  path: string
  headers?: Record<string, string>
  body?: unknown
}

export interface ContractResponseSpec {
  status: number
  headers?: Record<string, string>
  body?: unknown
}

export interface ContractInteraction {
  description: string
  providerState?: string
  request: ContractRequestSpec
  response: ContractResponseSpec
}

export interface ContractDocument {
  schemaVersion: 1
  consumer: string
  provider: string
  generatedAt: string
  interactions: ContractInteraction[]
}

export class ContractBuilder {
  readonly consumer: string
  readonly provider: string
  private readonly interactions: ContractInteraction[] = []

  constructor(consumer: string, provider: string) {
    this.consumer = consumer
    this.provider = provider
  }

  addInteraction(interaction: ContractInteraction): this {
    this.interactions.push(interaction)
    return this
  }

  uponReceiving(description: string): {
    given: (state: string) => ReturnType<ContractBuilder['uponReceiving']>
    withRequest: (request: ContractRequestSpec) => {
      willRespondWith: (response: ContractResponseSpec) => ContractBuilder
    }
  } {
    let providerState: string | undefined
    const stage = {
      given: (state: string) => {
        providerState = state
        return stage
      },
      withRequest: (request: ContractRequestSpec) => ({
        willRespondWith: (response: ContractResponseSpec): ContractBuilder => {
          this.interactions.push({ description, providerState, request, response })
          return this
        },
      }),
    }
    return stage
  }

  toDocument(): ContractDocument {
    return {
      schemaVersion: 1,
      consumer: this.consumer,
      provider: this.provider,
      generatedAt: new Date().toISOString(),
      interactions: [...this.interactions],
    }
  }

  write(dir: string = '.besting/contracts'): string {
    const absDir = path.resolve(dir)
    fs.mkdirSync(absDir, { recursive: true })
    const slug = `${this.consumer}--${this.provider}`.replace(/[^a-zA-Z0-9._-]+/g, '-')
    const outPath = path.join(absDir, `${slug}.contract.json`)
    fs.writeFileSync(outPath, `${JSON.stringify(this.toDocument(), null, 2)}\n`, 'utf8')
    return outPath
  }
}

export function contract(consumer: string, provider: string): ContractBuilder {
  return new ContractBuilder(consumer, provider)
}

export interface VerifyContractOptions {
  stateHandlers?: Record<string, () => void | Promise<void>>
}

export interface VerifyContractResult {
  consumer: string
  provider: string
  verifiedCount: number
}

/**
 * Replay every interaction in a saved contract file (or in-memory `ContractDocument`)
 * directly against a provider HTTP handler or URL.
 */
export async function verifyContract(
  contractOrPath: string | ContractDocument,
  providerTarget: ApiTarget,
  options: VerifyContractOptions = {},
): Promise<VerifyContractResult> {
  const doc: ContractDocument = typeof contractOrPath === 'string'
    ? JSON.parse(fs.readFileSync(path.resolve(contractOrPath), 'utf8')) as ContractDocument
    : contractOrPath

  const failures: string[] = []
  for (const interaction of doc.interactions) {
    if (interaction.providerState && options.stateHandlers?.[interaction.providerState])
      await options.stateHandlers[interaction.providerState]()

    const client = interaction.request.headers
      ? http(providerTarget).withHeaders(interaction.request.headers)
      : http(providerTarget)

    const res = await client.request(interaction.request.method, interaction.request.path, interaction.request.body)

    if (res.status !== interaction.response.status) {
      failures.push(`[${interaction.description}] expected status ${interaction.response.status}, got ${res.status}`)
      continue
    }

    for (const [hdr, expectedVal] of Object.entries(interaction.response.headers ?? {})) {
      const actual = res.headers.get(hdr)
      if (!actual || !actual.toLowerCase().includes(expectedVal.toLowerCase()))
        failures.push(`[${interaction.description}] expected header "${hdr}" containing "${expectedVal}", got "${actual ?? 'missing'}"`)
    }

    if (interaction.response.body !== undefined) {
      if (typeof interaction.response.body === 'string') {
        if (!res.text().includes(interaction.response.body))
          failures.push(`[${interaction.description}] response body did not contain expected text`)
      }
      else {
        let actualJson: unknown
        try {
          actualJson = res.json()
        }
        catch {
          failures.push(`[${interaction.description}] expected JSON response body, got non-JSON`)
          continue
        }
        if (!isJsonSubset(actualJson, interaction.response.body))
          failures.push(`[${interaction.description}] JSON mismatch: expected subset ${JSON.stringify(interaction.response.body)}, got ${JSON.stringify(actualJson)}`)
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `Contract verification failed (${doc.consumer} -> ${doc.provider}):\n  - ${failures.join('\n  - ')}`,
    )
  }

  return {
    consumer: doc.consumer,
    provider: doc.provider,
    verifiedCount: doc.interactions.length,
  }
}
