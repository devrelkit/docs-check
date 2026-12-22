import { describe, expect, it } from 'vitest'
import { runAnalysis } from '../src/llm.js'
import type { Diff, Finding } from '../src/types.js'

interface FakeMessageContent {
  type: 'text'
  text: string
}
interface FakeMessage {
  content: FakeMessageContent[]
  stop_reason: string
  usage: {
    input_tokens: number
    output_tokens: number
    cache_read_input_tokens: number
    cache_creation_input_tokens: number
  }
}

function fakeMessage(findings: Finding[], reasoning?: string): FakeMessage {
  return {
    content: [{ type: 'text', text: JSON.stringify({ findings, reasoning }) }],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  }
}

function fakeAnthropic(responses: FakeMessage[]) {
  let call = 0
  const calls: Array<{ messages: Array<{ role: string; content: string }> }> = []
  return {
    client: {
      beta: {
        messages: {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          stream: (params: any) => ({
            finalMessage: async (): Promise<FakeMessage> => {
              calls.push({ messages: params.messages })
              if (call >= responses.length) {
                throw new Error(`fake anthropic: out of responses (call #${call + 1})`)
              }
              return responses[call++]!
            },
          }),
        },
      },
    },
    callsRef: calls,
    callCount: () => call,
  }
}

const matchedDocs = [
  {
    path: 'docs/rpc.md',
    content: 'The timeout default is 30s.\nUsers can override via `timeoutMs`.\n',
  },
]

const diff: Diff = { files: [] }

describe('runAnalysis retry loop', () => {
  it('does not call validation in analysis mode', async () => {
    const fake = fakeAnthropic([fakeMessage([{ docsFile: 'docs/rpc.md', summary: 'x', severity: 'low' }])])
    const out = await runAnalysis(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fake.client as any,
      {
        diff,
        changedFiles: [],
        matchedSources: [],
        matchedDocs,
        activeRules: [],
        suggest: 'analysis',
      },
      {},
    )
    expect(fake.callCount()).toBe(1)
    expect(out.findings[0]!.applied).toBeUndefined()
  })

  it('marks findings as applied=true when replace edits succeed', async () => {
    const fake = fakeAnthropic([
      fakeMessage([
        {
          docsFile: 'docs/rpc.md',
          summary: 'timeout changed',
          severity: 'high',
          suggestedEdits: [{ find: 'timeout default is 30s', replace: 'timeout default is 60s' }],
        },
      ]),
    ])
    const out = await runAnalysis(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fake.client as any,
      {
        diff,
        changedFiles: [],
        matchedSources: [],
        matchedDocs,
        activeRules: [],
        suggest: 'replace',
      },
      {},
    )
    expect(fake.callCount()).toBe(1)
    expect(out.findings[0]!.applied).toBe(true)
  })

  it('retries with corrective feedback when an edit fails', async () => {
    const fake = fakeAnthropic([
      // First attempt: wrong find string
      fakeMessage([
        {
          docsFile: 'docs/rpc.md',
          summary: 'timeout changed',
          severity: 'high',
          suggestedEdits: [{ find: 'WRONG STRING', replace: 'never used' }],
        },
      ]),
      // Retry: correct find string
      fakeMessage([
        {
          docsFile: 'docs/rpc.md',
          summary: 'timeout changed',
          severity: 'high',
          suggestedEdits: [{ find: 'timeout default is 30s', replace: 'timeout default is 60s' }],
        },
      ]),
    ])
    const out = await runAnalysis(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fake.client as any,
      {
        diff,
        changedFiles: [],
        matchedSources: [],
        matchedDocs,
        activeRules: [],
        suggest: 'replace',
      },
      {},
    )
    expect(fake.callCount()).toBe(2)
    expect(out.findings[0]!.applied).toBe(true)
    // The retry call should have appended assistant+user turns
    const retryMessages = fake.callsRef[1]!.messages
    expect(retryMessages.length).toBe(3) // original user + assistant + corrective user
    expect(retryMessages[2]!.content).toMatch(/did not apply/)
    expect(retryMessages[2]!.content).toMatch(/find-not-found/)
  })

  it('stops retrying after maxApplyRetries', async () => {
    // Three failing attempts; max 2 retries (so 3 calls total: initial + 2 retries)
    const failing: Finding = {
      docsFile: 'docs/rpc.md',
      summary: 'x',
      severity: 'high',
      suggestedEdits: [{ find: 'NOT IN FILE', replace: 'y' }],
    }
    const fake = fakeAnthropic([
      fakeMessage([failing]),
      fakeMessage([failing]),
      fakeMessage([failing]),
      fakeMessage([failing]), // would be 4th — should not be reached
    ])
    const out = await runAnalysis(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fake.client as any,
      {
        diff,
        changedFiles: [],
        matchedSources: [],
        matchedDocs,
        activeRules: [],
        suggest: 'replace',
      },
      { maxApplyRetries: 2 },
    )
    expect(fake.callCount()).toBe(3) // 1 initial + 2 retries
    expect(out.findings[0]!.applied).toBe(false)
  })

  it('does not retry at all when maxApplyRetries is 0', async () => {
    const fake = fakeAnthropic([
      fakeMessage([
        {
          docsFile: 'docs/rpc.md',
          summary: 'x',
          severity: 'high',
          suggestedEdits: [{ find: 'NOT IN FILE', replace: 'y' }],
        },
      ]),
    ])
    const out = await runAnalysis(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fake.client as any,
      {
        diff,
        changedFiles: [],
        matchedSources: [],
        matchedDocs,
        activeRules: [],
        suggest: 'replace',
      },
      { maxApplyRetries: 0 },
    )
    expect(fake.callCount()).toBe(1)
    expect(out.findings[0]!.applied).toBe(false)
  })

  it('does not retry when first attempt already succeeds', async () => {
    const fake = fakeAnthropic([
      fakeMessage([
        {
          docsFile: 'docs/rpc.md',
          summary: 'x',
          severity: 'high',
          suggestedEdits: [{ find: 'timeoutMs', replace: 'timeoutSec' }],
        },
      ]),
    ])
    const out = await runAnalysis(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fake.client as any,
      {
        diff,
        changedFiles: [],
        matchedSources: [],
        matchedDocs,
        activeRules: [],
        suggest: 'replace',
      },
      { maxApplyRetries: 2 },
    )
    expect(fake.callCount()).toBe(1)
    expect(out.findings[0]!.applied).toBe(true)
  })

  it('accumulates token usage across retries', async () => {
    const fake = fakeAnthropic([
      fakeMessage([
        {
          docsFile: 'docs/rpc.md',
          summary: 'x',
          severity: 'high',
          suggestedEdits: [{ find: 'WRONG', replace: 'y' }],
        },
      ]),
      fakeMessage([
        {
          docsFile: 'docs/rpc.md',
          summary: 'x',
          severity: 'high',
          suggestedEdits: [{ find: 'timeoutMs', replace: 'timeoutSec' }],
        },
      ]),
    ])
    const out = await runAnalysis(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fake.client as any,
      {
        diff,
        changedFiles: [],
        matchedSources: [],
        matchedDocs,
        activeRules: [],
        suggest: 'replace',
      },
      {},
    )
    // Each fake response reports 100 input + 50 output tokens; should be summed
    expect(out.usage.inputTokens).toBe(200)
    expect(out.usage.outputTokens).toBe(100)
  })
})
