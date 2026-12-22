import type Anthropic from '@anthropic-ai/sdk'
import type { BetaMessage, BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages'
import { applyEdits, applyPatch, type ApplyResult } from './edits.js'
import type {
  ChangedFile,
  CheckDocsOptions,
  Diff,
  DocsContext,
  Finding,
  MappingRule,
  SuggestMode,
} from './types.js'

const DEFAULT_MODEL = 'claude-opus-5-6'
const DEFAULT_EFFORT = 'high'
const DEFAULT_MAX_RETRIES = 2

interface AnalysisInput {
  diff: Diff
  changedFiles: ChangedFile[]
  matchedSources: string[]
  matchedDocs: Array<{ path: string; content: string }>
  activeRules: MappingRule[]
  suggest: SuggestMode
  docsContext?: DocsContext
}

interface AnalysisOutput {
  findings: Finding[]
  reasoning?: string
  usage: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheCreationTokens: number
  }
}

const SYSTEM_PROMPT = `You are reviewing a code pull request to determine whether documentation needs to be updated as a result of the change.

You will receive:
- A summary of the PR (title, body, changed files)
- The diff of source files affected by the change
- The current contents of documentation files that may be related, based on a path-mapping configuration the user has set up
- The mapping rules that linked these source paths to these doc paths
- (Optional) Sample docs files showing house style — frontmatter conventions, MDX components in use, voice. When suggesting patches, match these conventions exactly.
- (Optional) A list of docs files that already have OPEN PRs against them in the docs repo. If the change you would propose likely overlaps with the in-flight PR, return needsUpdate: false for that file — do not duplicate or conflict with work-in-progress.

Your job, for each docs file you are given, is to decide whether the code change actually makes that doc stale, incorrect, or incomplete.

Principles:
- Only flag a doc when the change meaningfully alters something the doc currently states. Internal refactors, renames of private helpers, test changes, formatting, or anything that does not affect documented behavior should NOT be flagged.
- A change to a public API surface, an exported function signature, a documented option, a config schema, an example output, or user-facing behavior IS worth flagging.
- Be specific. If you flag a doc, name the exact section, sentence, or example that is now wrong, and explain what should change.
- "high" severity = the doc is now factually incorrect or will mislead a user. "low" severity = the doc is still mostly correct but could be enriched (e.g. a new option exists that isn't mentioned).
- If none of the docs files need updating, return an empty findings array. Do not invent issues to look thorough.
- It is better to return zero findings than a noisy false positive.
- Every edit must trace to the diff. Don't add examples, values, or parameters the diff doesn't show, and don't repeat something the doc already says.
- Link to source code at a release tag or commit, never at a branch.

Edit format guidance:
- When generating PATCHES (suggest mode = "patch"): produce a unified diff that applies cleanly with \`git apply\`. Use the exact filename in the diff header. Keep context lines to the MINIMUM needed to uniquely anchor each hunk — typically 1–3 lines above and below the change. Long context blocks are more likely to drift from the file's actual content and cause the patch to fail. Match the house style shown in the sample files — same frontmatter shape, same MDX components, same heading and prose conventions.
- When generating REPLACE EDITS (suggest mode = "replace"): emit one or more find/replace pairs in \`suggestedEdits\`. CRITICAL: each \`find\` string must appear EXACTLY ONCE in the target file's current content. Include just enough surrounding context inside \`find\` to make it unique — usually 1–3 lines is sufficient. Do not include leading/trailing whitespace that isn't in the file. Match the file's existing whitespace and quote characters exactly. The \`replace\` string is what \`find\` will be substituted with.`

function buildUserPrompt(input: AnalysisInput): string {
  const { diff, matchedSources, matchedDocs, activeRules, suggest, docsContext } = input

  const parts: string[] = []

  parts.push('# Pull request')
  if (diff.prTitle) parts.push(`Title: ${diff.prTitle}`)
  if (diff.prUrl) parts.push(`URL: ${diff.prUrl}`)
  if (diff.baseRef && diff.headRef) {
    parts.push(`Branch: ${diff.headRef} → ${diff.baseRef}`)
  }
  if (diff.prBody) {
    parts.push('', 'Description:', diff.prBody.trim())
  }

  parts.push('', '# Mapping rules that activated')
  for (const rule of activeRules) {
    const source = Array.isArray(rule.source) ? rule.source.join(', ') : rule.source
    const docs = Array.isArray(rule.docs) ? rule.docs.join(', ') : rule.docs
    const desc = rule.description ? ` — ${rule.description}` : ''
    parts.push(`- \`${source}\` → \`${docs}\`${desc}`)
  }

  parts.push('', '# Changed source files (matched by mapping)')
  const matchedSet = new Set(matchedSources)
  const relevantChanges = diff.files.filter((f) => matchedSet.has(f.path))
  for (const file of relevantChanges) {
    parts.push('', `## ${file.path}  (${file.status}${file.previousPath ? `, was ${file.previousPath}` : ''})`)
    if (file.patch) {
      parts.push('```diff', file.patch, '```')
    } else {
      parts.push('_(no patch available)_')
    }
  }

  if (docsContext?.styleSamples && docsContext.styleSamples.length > 0) {
    parts.push('', '# House style — sample docs files')
    parts.push(
      'When suggesting patches, match the conventions shown below ' +
        '(frontmatter shape, MDX components, heading style, voice).',
    )
    for (const sample of docsContext.styleSamples) {
      parts.push('', `## ${sample.path}`)
      parts.push('```', sample.content, '```')
    }
  }

  parts.push('', '# Current documentation (may be affected)')
  if (matchedDocs.length === 0) {
    parts.push('_(no docs files matched)_')
  } else {
    for (const doc of matchedDocs) {
      parts.push('', `## ${doc.path}`)
      parts.push('```', doc.content, '```')
    }
  }

  if (docsContext?.existingOpenPRsByDoc) {
    const overlaps = matchedDocs
      .map((d) => ({ path: d.path, prs: docsContext.existingOpenPRsByDoc?.[d.path] ?? [] }))
      .filter((entry) => entry.prs.length > 0)
    if (overlaps.length > 0) {
      parts.push('', '# Open PRs already touching these docs')
      parts.push(
        'Skip flagging a doc if your proposed change would meaningfully overlap with the open PR(s) below. ' +
          'Better to defer to in-flight human work than to suggest a duplicate or conflicting change.',
      )
      for (const entry of overlaps) {
        parts.push('', `**${entry.path}**`)
        for (const pr of entry.prs) {
          parts.push(`- ${pr.url} — ${pr.title}`)
        }
      }
    }
  }

  parts.push('', '# Task')
  parts.push('For each documentation file above, decide whether the code changes make it stale.')
  if (suggest === 'patch') {
    parts.push(
      'For each finding, include a `suggestedPatch` containing a unified diff that updates the docs file. ' +
        'Use exact filenames in the diff header. Use minimal context lines (1–3 above/below) — long context drifts and causes apply failures.',
    )
  } else if (suggest === 'replace') {
    parts.push(
      'For each finding, include `suggestedEdits`: an array of find/replace pairs. ' +
        'Each `find` MUST appear exactly once in the target file. Include 1–3 lines of surrounding context inside `find` only when needed to disambiguate. ' +
        'Match the file\'s existing whitespace and quote characters exactly. Leave `suggestedPatch` undefined.',
    )
  } else {
    parts.push(
      'Do not produce patches or edits — analysis only. Leave `suggestedPatch` and `suggestedEdits` undefined.',
    )
  }
  parts.push(
    'Return findings only for docs that actually need updating. If nothing needs updating, return an empty findings array.',
  )

  return parts.join('\n')
}

const findingSchema = {
  type: 'object',
  properties: {
    docsFile: { type: 'string', description: 'Path to the documentation file' },
    summary: {
      type: 'string',
      description:
        'One paragraph: which section of this doc is now stale and why, with reference to the specific code change',
    },
    severity: {
      type: 'string',
      enum: ['high', 'low'],
      description:
        'high = factually incorrect after this change; low = still correct but could be enriched',
    },
    suggestedPatch: {
      type: 'string',
      description: 'Unified diff updating this docs file. Use only in suggest=patch mode.',
    },
    suggestedEdits: {
      type: 'array',
      description:
        'Find/replace edits. Use only in suggest=replace mode. Each find must be unique in the file.',
      items: {
        type: 'object',
        properties: {
          find: { type: 'string' },
          replace: { type: 'string' },
        },
        required: ['find', 'replace'],
        additionalProperties: false,
      },
    },
  },
  required: ['docsFile', 'summary', 'severity'],
  additionalProperties: false,
}

const responseSchema = {
  type: 'object',
  properties: {
    reasoning: {
      type: 'string',
      description: 'Brief overall explanation of how you decided what to flag and what to skip',
    },
    findings: {
      type: 'array',
      items: findingSchema,
    },
  },
  required: ['findings'],
  additionalProperties: false,
}

interface ApplyFailure {
  finding: Finding
  reason: string
}

export async function runAnalysis(
  anthropic: Anthropic,
  input: AnalysisInput,
  options: CheckDocsOptions,
): Promise<AnalysisOutput> {
  const model = options.model ?? DEFAULT_MODEL
  const effort = options.effort ?? DEFAULT_EFFORT
  const maxRetries = Math.max(0, options.maxApplyRetries ?? DEFAULT_MAX_RETRIES)
  const validateEnabled = input.suggest === 'patch' || input.suggest === 'replace'

  const docContentByPath = new Map(input.matchedDocs.map((d) => [d.path, d.content]))
  const userPrompt = buildUserPrompt(input)
  const messages: BetaMessageParam[] = [{ role: 'user', content: userPrompt }]

  const totalUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
  let findings: Finding[] = []
  let reasoning: string | undefined
  let attempt = 0
  let schemaRetries = 0

  // Loop: call model → validate edits/patches → if any failed and retries left,
  // append a corrective user turn and call again. Each retry asks the model to
  // re-produce the whole findings array with corrected edits where needed.
  while (true) {
    // Streamed so thinking plus the JSON answer can use a large output budget
    // without request timeouts. A policy refusal is re-run on a fallback model.
    const response = (await anthropic.beta.messages
      .stream({
        model,
        max_tokens: 64000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        thinking: { type: 'adaptive' },
        output_config: {
          effort,
          format: { type: 'json_schema', schema: responseSchema },
        },
        system: [
          {
            type: 'text',
            text: SYSTEM_PROMPT + (options.systemPromptExtra ? `\n\n${options.systemPromptExtra}` : ''),
            cache_control: { type: 'ephemeral' },
          },
        ],
        messages,
      } as Parameters<typeof anthropic.beta.messages.stream>[0])
      .finalMessage()) as BetaMessage

    const usage = response.usage
    totalUsage.inputTokens += usage.input_tokens ?? 0
    totalUsage.outputTokens += usage.output_tokens ?? 0
    totalUsage.cacheReadTokens += usage.cache_read_input_tokens ?? 0
    totalUsage.cacheCreationTokens += usage.cache_creation_input_tokens ?? 0

    const stopReason = response.stop_reason as string
    // The answer didn't match the schema: discard it and ask again.
    if (stopReason === 'schema_enforcement_failed' && schemaRetries++ < 2) continue
    if (stopReason !== 'end_turn') {
      throw new Error(`docs-check: model stopped early (${stopReason})`)
    }

    const textBlock = response.content.find((b) => b.type === 'text')
    if (!textBlock || textBlock.type !== 'text') {
      throw new Error('docs-check: model returned no text block')
    }

    let parsed: { findings: Finding[]; reasoning?: string }
    try {
      parsed = JSON.parse(textBlock.text)
    } catch (err) {
      throw new Error(
        `docs-check: failed to parse model output as JSON: ${(err as Error).message}\n---\n${textBlock.text}`,
      )
    }

    findings = parsed.findings ?? []
    reasoning = parsed.reasoning ?? reasoning

    if (!validateEnabled) break

    const failures = validateFindings(findings, docContentByPath, input.suggest)
    if (failures.length === 0 || attempt >= maxRetries) break

    attempt++
    // Send the whole response back, thinking included, so the retry keeps the
    // model's reasoning and the history stays append-only.
    messages.push({ role: 'assistant', content: response.content as BetaMessageParam['content'] })
    messages.push({
      role: 'user',
      content: buildRetryPrompt(failures, docContentByPath, input.suggest),
    })
  }

  return { findings, reasoning, usage: totalUsage }
}

/**
 * Mutates `findings` to set `applied: boolean` for each, and returns the list
 * of failures so callers can decide whether to retry.
 */
function validateFindings(
  findings: Finding[],
  docContentByPath: Map<string, string>,
  suggest: SuggestMode,
): ApplyFailure[] {
  const failures: ApplyFailure[] = []
  for (const f of findings) {
    const content = docContentByPath.get(f.docsFile) ?? null
    let result: ApplyResult
    if (suggest === 'replace') {
      result = applyEdits(content, f.suggestedEdits)
    } else {
      result = applyPatch(content, f.suggestedPatch)
    }
    f.applied = result.ok
    if (!result.ok) {
      failures.push({ finding: f, reason: result.reason ?? 'unknown' })
    }
  }
  return failures
}

function buildRetryPrompt(
  failures: ApplyFailure[],
  docContentByPath: Map<string, string>,
  suggest: SuggestMode,
): string {
  const lines: string[] = []
  lines.push(
    'Some of the edits you proposed did not apply cleanly to the current file content.',
    'Below is each failure with the reason and the current file contents.',
    'Please produce a CORRECTED full findings array — keep findings whose edits applied, and fix the ones that failed.',
    '',
  )
  if (suggest === 'replace') {
    lines.push(
      'Reminder for replace mode: each `find` string must appear EXACTLY ONCE in the file content shown below.',
      'Match whitespace, quotes, and newlines exactly. If a multi-line find is needed for uniqueness, copy lines verbatim from the file.',
      '',
    )
  } else {
    lines.push(
      'Reminder for patch mode: context lines must match the file content shown below character-for-character (whitespace, quotes, newlines included).',
      'Use minimal context (1–3 lines) but ensure those lines exist verbatim in the file.',
      '',
    )
  }

  for (const fail of failures) {
    lines.push(`## ${fail.finding.docsFile}`)
    lines.push(`Failure reason: \`${fail.reason}\``)
    lines.push('')
    if (suggest === 'replace' && fail.finding.suggestedEdits) {
      lines.push('Your previous edits (which failed):')
      for (let i = 0; i < fail.finding.suggestedEdits.length; i++) {
        const e = fail.finding.suggestedEdits[i]!
        lines.push(`- edit[${i}].find:`)
        lines.push('```')
        lines.push(e.find)
        lines.push('```')
        lines.push(`  edit[${i}].replace:`)
        lines.push('```')
        lines.push(e.replace)
        lines.push('```')
      }
    } else if (fail.finding.suggestedPatch) {
      lines.push('Your previous patch (which failed):')
      lines.push('```diff')
      lines.push(fail.finding.suggestedPatch)
      lines.push('```')
    }
    lines.push('')
    const content = docContentByPath.get(fail.finding.docsFile)
    if (content != null) {
      lines.push('Current file content:')
      lines.push('```')
      lines.push(content)
      lines.push('```')
    } else {
      lines.push('_(file content unavailable — the file may have been deleted)_')
    }
    lines.push('')
  }

  return lines.join('\n')
}
