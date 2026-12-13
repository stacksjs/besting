/**
 * Deterministic AI / LLM Mock & Prompt Evaluation Suite (`besting/evals`)
 *
 * Provides deterministic LLM response fakes, streaming chunk simulation,
 * tool-call recording & assertions, token/latency budgets, concept rubrics,
 * and Standard Schema structured-output validation.
 */
import type { StandardSchemaLike } from './test'

export interface AiToolCall {
  name: string
  args: Record<string, unknown>
  result?: unknown
}

export interface AiCompletionRequest {
  prompt: string
  system?: string
  model?: string
  tools?: string[]
  metadata?: Record<string, unknown>
}

export interface AiCompletionResponse {
  text: string
  toolCalls: AiToolCall[]
  usage: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
  }
  latencyMs: number
  model: string
}

export interface AiFakeRule {
  match: string | RegExp | ((req: AiCompletionRequest) => boolean)
  response: string | ((req: AiCompletionRequest) => string | Partial<AiCompletionResponse>)
  toolCalls?: AiToolCall[]
  latencyMs?: number
}

export interface AiFakeOptions {
  defaultResponse?: string
  model?: string
  rules?: AiFakeRule[]
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}

export class AiEvalOutput {
  readonly response: AiCompletionResponse

  constructor(response: AiCompletionResponse) {
    this.response = response
  }

  get text(): string {
    return this.response.text
  }

  json<T = any>(): T {
    const cleaned = this.response.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    return JSON.parse(cleaned) as T
  }

  assertContainsConcepts(concepts: readonly (string | RegExp)[]): this {
    const missing: string[] = []
    for (const c of concepts) {
      const ok = c instanceof RegExp
        ? c.test(this.response.text)
        : this.response.text.toLowerCase().includes(c.toLowerCase())
      if (!ok)
        missing.push(String(c))
    }
    if (missing.length > 0)
      throw new Error(`AI output missing expected concept(s): ${missing.join(', ')}\nActual:\n${this.response.text.slice(0, 400)}`)
    return this
  }

  assertExcludes(forbidden: readonly (string | RegExp)[]): this {
    for (const item of forbidden) {
      const hit = item instanceof RegExp
        ? item.test(this.response.text)
        : this.response.text.toLowerCase().includes(item.toLowerCase())
      if (hit)
        throw new Error(`AI output contained forbidden pattern: ${String(item)}`)
    }
    return this
  }

  assertLatencyUnder(maxMs: number): this {
    if (this.response.latencyMs > maxMs)
      throw new Error(`AI response latency (${this.response.latencyMs.toFixed(1)}ms) exceeded budget (${maxMs}ms).`)
    return this
  }

  assertTokensUnder(maxTotalTokens: number): this {
    if (this.response.usage.totalTokens > maxTotalTokens)
      throw new Error(`AI token usage (${this.response.usage.totalTokens}) exceeded budget (${maxTotalTokens}).`)
    return this
  }

  assertMatchesSchema(schema: StandardSchemaLike): this {
    const parsed = this.json()
    const res = schema['~standard'].validate(parsed)
    if (res && typeof (res as Promise<unknown>).then === 'function')
      throw new Error('Async Standard Schema validation is not supported inside assertMatchesSchema().')
    const issues = (res as { issues?: ReadonlyArray<{ message: string }> }).issues ?? []
    if (issues.length > 0)
      throw new Error(`AI structured output failed schema validation:\n  ${issues.map(i => i.message).join('\n  ')}`)
    return this
  }
}

export class FakeAiClient {
  private readonly defaultResponse: string
  private readonly model: string
  private readonly rules: AiFakeRule[]
  private readonly history: Array<{ request: AiCompletionRequest, response: AiCompletionResponse }> = []
  private readonly recordedToolCalls: AiToolCall[] = []

  constructor(options: AiFakeOptions = {}) {
    this.defaultResponse = options.defaultResponse ?? 'OK'
    this.model = options.model ?? 'besting-fake-llm'
    this.rules = [...(options.rules ?? [])]
  }

  when(
    match: AiFakeRule['match'],
    response: AiFakeRule['response'],
    extra: { toolCalls?: AiToolCall[], latencyMs?: number } = {},
  ): this {
    this.rules.push({ match, response, ...extra })
    return this
  }

  async complete(input: string | AiCompletionRequest): Promise<AiEvalOutput> {
    const req: AiCompletionRequest = typeof input === 'string' ? { prompt: input } : input
    const start = performance.now()

    let matchedRule: AiFakeRule | undefined
    for (const rule of this.rules) {
      const ok = typeof rule.match === 'function'
        ? rule.match(req)
        : rule.match instanceof RegExp
          ? rule.match.test(req.prompt)
          : req.prompt.includes(rule.match)
      if (ok) {
        matchedRule = rule
        break
      }
    }

    let text = this.defaultResponse
    let toolCalls: AiToolCall[] = matchedRule?.toolCalls ? [...matchedRule.toolCalls] : []
    let latencyMs = matchedRule?.latencyMs ?? (performance.now() - start)

    if (matchedRule) {
      const raw = typeof matchedRule.response === 'function' ? matchedRule.response(req) : matchedRule.response
      if (typeof raw === 'string') {
        text = raw
      }
      else {
        text = raw.text ?? this.defaultResponse
        if (raw.toolCalls)
          toolCalls = [...raw.toolCalls]
        if (raw.latencyMs !== undefined)
          latencyMs = raw.latencyMs
      }
    }

    const promptTokens = estimateTokens(`${req.system ?? ''} ${req.prompt}`)
    const completionTokens = estimateTokens(text)
    const response: AiCompletionResponse = {
      text,
      toolCalls,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
      latencyMs,
      model: req.model ?? this.model,
    }

    this.history.push({ request: req, response })
    this.recordedToolCalls.push(...toolCalls)
    return new AiEvalOutput(response)
  }

  async *stream(input: string | AiCompletionRequest, chunkSize: number = 12): AsyncGenerator<string> {
    const output = await this.complete(input)
    for (let i = 0; i < output.text.length; i += chunkSize)
      yield output.text.slice(i, i + chunkSize)
  }

  calls(): Array<{ request: AiCompletionRequest, response: AiCompletionResponse }> {
    return [...this.history]
  }

  toolCalls(): AiToolCall[] {
    return [...this.recordedToolCalls]
  }

  assertToolCalled(name: string, argMatcher?: Record<string, unknown | RegExp>): this {
    const matching = this.recordedToolCalls.filter(c => c.name === name)
    if (matching.length === 0)
      throw new Error(`Expected AI tool "${name}" to be called. Recorded tools: [${this.recordedToolCalls.map(c => c.name).join(', ')}]`)
    if (argMatcher) {
      const ok = matching.some((call) => {
        return Object.entries(argMatcher).every(([k, expected]) => {
          const actual = call.args[k]
          if (expected instanceof RegExp)
            return expected.test(String(actual ?? ''))
          return JSON.stringify(actual) === JSON.stringify(expected)
        })
      })
      if (!ok)
        throw new Error(`AI tool "${name}" was called, but none matched args ${JSON.stringify(argMatcher)}. Actual calls: ${JSON.stringify(matching)}`)
    }
    return this
  }

  assertToolNotCalled(name: string): this {
    if (this.recordedToolCalls.some(c => c.name === name))
      throw new Error(`Expected AI tool "${name}" NOT to be called.`)
    return this
  }

  assertCallCount(expected: number): this {
    if (this.history.length !== expected)
      throw new Error(`Expected ${expected} AI completion call(s), got ${this.history.length}.`)
    return this
  }

  reset(): this {
    this.history.length = 0
    this.recordedToolCalls.length = 0
    return this
  }
}

export interface AiHelper {
  fake: (options?: AiFakeOptions) => FakeAiClient
  evaluate: (response: AiCompletionResponse | string) => AiEvalOutput
}

export const ai: AiHelper = {
  fake: (options?: AiFakeOptions) => new FakeAiClient(options),
  evaluate: (response: AiCompletionResponse | string) => {
    if (typeof response === 'string') {
      const tokens = estimateTokens(response)
      return new AiEvalOutput({
        text: response,
        toolCalls: [],
        usage: { promptTokens: 0, completionTokens: tokens, totalTokens: tokens },
        latencyMs: 0,
        model: 'manual',
      })
    }
    return new AiEvalOutput(response)
  },
}
