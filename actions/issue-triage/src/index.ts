import * as core from '../../shared/src/summary'
import * as github from '@actions/github'
import { spawn } from 'node:child_process'
import { access, mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { excludedRelatedNumbers, isIneligibleClosedIssue, relatedIssueQueries, searchRelatedIssues, selectRelatedIssues, validateDuplicateTarget } from './related'

const VALID_PROVIDERS = ['auto', 'copilot', 'openai'] as const
const VALID_STATUSES = ['still-an-issue', 'fixed-released', 'fixed-unreleased', 'unclear', 'working-as-designed', 'invalid', 'duplicate', 'related'] as const
const VALID_EFFORTS = ['XS', 'S', 'M', 'L', 'XL'] as const
const VALID_PRIORITIES = ['P1', 'P2', 'P3', 'P4'] as const
const VALID_ISSUE_TYPES = ['Bug', 'Feature'] as const
const CLOSING_DISPOSITIONS = new Set(['close-completed', 'close-duplicate', 'close-not-planned', 'close-invalid', 'close-wontfix', 'close-stale', 'working-as-designed'])
const ISSUE_TYPE_LABELS = new Set(['Bug', 'Feature Request'])

type Provider = typeof VALID_PROVIDERS[number]
type Octokit = ReturnType<typeof github.getOctokit>
type TriageResult = {
  status: typeof VALID_STATUSES[number]
  details: string[]
  effort: typeof VALID_EFFORTS[number]
  effortReason: string
  priority: typeof VALID_PRIORITIES[number]
  priorityReason: string
  issueType: typeof VALID_ISSUE_TYPES[number]
  functionalAreas: string[]
  disposition: string
  dispositionReason: string
  labelsToAdd: string[]
  labelsToRemove: string[]
  relatedIssueNumbers: number[]
}

type RelatedIssueEvidence = {
  number: number
  title: string
  state: string
  stateReason?: string | null
  closedAt?: string | null
  closedBy?: { login?: string | null, type?: string | null } | null
  body?: string
  labels: unknown
  comments: Array<{ author?: string, createdAt?: string, body: string }>
}

function csv(input: string): string[] {
  return input.split(',').map(value => value.trim()).filter(Boolean)
}

function parsePositiveInteger(input: string, name: string): number {
  const value = Number(input)
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number`)
  return value
}

function parseNonNegativeInteger(input: string, name: string): number {
  const value = Number(input)
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative whole number`)
  return value
}

function positiveIntegerSet(input: string, name: string): Set<number> {
  return new Set(csv(input).map(value => parsePositiveInteger(value, name)))
}

function hasLabel(labels: Array<string | { name?: string | null }>, name: string): boolean {
  return labels.some(label => (typeof label === 'string' ? label : label.name) === name)
}

function issueTypeName(issue: unknown): string | null {
  const type = (issue as { type?: { name?: unknown } | null }).type
  return typeof type?.name === 'string' ? type.name : null
}

function titleWithIssueTypePrefix(title: string, issueType: typeof VALID_ISSUE_TYPES[number]): string | undefined {
  const prefix = title.match(/^\[(Bug|Feature)\]:/)
  if (!prefix || prefix[1] === issueType) return undefined
  return `[${issueType}]:${title.slice(prefix[0].length)}`
}

function markerComment(comment: { body?: string | null, user?: { login?: string | null, type?: string | null } | null }, marker: string, botLogin: string): boolean {
  return comment.body?.includes(`<!-- ${marker} -->`) === true && (comment.user?.login === botLogin || comment.user?.type === 'Bot')
}

async function isCollaborator(octokit: Octokit, owner: string, repo: string, username: string): Promise<boolean> {
  try {
    await octokit.rest.repos.checkCollaborator({ owner, repo, username })
    return true
  } catch {
    return false
  }
}

function quoteEvidence(name: string, value: unknown): string {
  return `<untrusted-evidence source="${name}">\n${JSON.stringify(value, null, 2)}\n</untrusted-evidence>`
}

function searchTerms(title: string, body: string | null): string[] {
  return `${title} ${body ?? ''}`
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(word => word.length >= 4)
    .slice(0, 3)
}

function parseRepository(input: string, fallback: { owner: string, repo: string }): { owner: string, repo: string } {
  if (!input.trim()) return fallback
  const [owner, repo, extra] = input.trim().split('/')
  if (!owner || !repo || extra || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error('context-repository must use owner/repository format')
  }
  return { owner, repo }
}

function truncateContext(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value)
  return bytes.length <= maxBytes ? value : `${bytes.subarray(0, Math.max(0, maxBytes - 16)).toString('utf8')}\n[truncated]`
}

function contextExcerpt(value: string, queries: string[], maxBytes: number): string {
  const lowerValue = value.toLowerCase()
  const match = queries.map(query => lowerValue.indexOf(query.toLowerCase())).find(index => index >= 0)
  if (match === undefined) return truncateContext(value, maxBytes)
  const start = Math.max(0, match - 1_500)
  const end = Math.min(value.length, match + 2_500)
  return truncateContext(`${start > 0 ? '[... omitted ...]\n' : ''}${value.slice(start, end)}${end < value.length ? '\n[... omitted ...]' : ''}`, maxBytes)
}

async function readContextFiles(octokit: Octokit, owner: string, repo: string, ref: string, files: string[], maxBytes: number, totalBytes: number, queries: string[] = []): Promise<{ contexts: Record<string, string>, bytes: number }> {
  const contexts: Record<string, string> = {}
  let bytes = 0

  for (const file of files) {
    if (bytes >= totalBytes) break
    if (!file || file.startsWith('/') || file.split(/[\\/]/).includes('..')) {
      core.warning(`Skipping unsafe context file path: ${file}`)
      continue
    }
    try {
      const { data } = await octokit.rest.repos.getContent({ owner, repo, path: file, ref })
      if (Array.isArray(data) || data.type !== 'file' || !data.content) {
        core.warning(`Skipping non-file context path: ${file}`)
        continue
      }
      const content = Buffer.from(data.content, 'base64').toString('utf8')
      const excerpt = queries.length > 0 ? contextExcerpt(content, queries, Math.min(maxBytes, totalBytes - bytes)) : truncateContext(content, Math.min(maxBytes, totalBytes - bytes))
      contexts[`${ref}:${file}`] = excerpt
      bytes += Buffer.byteLength(excerpt)
    } catch {
      core.info(`Context file unavailable from ${owner}/${repo}: ${file}`)
    }
  }
  return { contexts, bytes }
}

function retryDelay(error: unknown): number | undefined {
  const match = (error instanceof Error ? error.message : String(error)).match(/try again in ([\d.]+)s/i)
  return match ? Math.ceil(Number(match[1])) * 1_000 + 1_000 : undefined
}

async function searchCodeWithRetry(octokit: Octokit, owner: string, repo: string, branch: string, query: string, maxFiles: number): Promise<Awaited<ReturnType<typeof octokit.rest.search.code>>['data']> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return (await octokit.rest.search.code({ q: `repo:${owner}/${repo} ref:${branch} ${query}`, per_page: maxFiles })).data
    } catch (error) {
      const delay = retryDelay(error)
      if (!delay || attempt === 2) throw error
      core.warning(`Code search "${query}" was rate-limited. Retrying in ${Math.round(delay / 1_000)}s (${attempt + 1}/2)`)
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
  throw new Error(`Code search retries exhausted for "${query}"`)
}

async function collectRepositoryContext(
  octokit: Octokit,
  owner: string,
  repo: string,
  branchInput: string,
  files: string[],
  queries: string[],
  maxBytes: number,
  maxTotalBytes: number,
  maxFiles: number,
): Promise<Record<string, string>> {
  const { data: repository } = await octokit.rest.repos.get({ owner, repo })
  const branch = branchInput.trim() || repository.default_branch
  const explicit = files.length > 0 ? await readContextFiles(octokit, owner, repo, branch, files, maxBytes, maxTotalBytes) : { contexts: {}, bytes: 0 }
  if (files.length > 0) core.info(`Loaded ${Object.keys(explicit.contexts).length} configured context file(s), using ${explicit.bytes}/${maxTotalBytes} bytes: ${Object.keys(explicit.contexts).join(', ') || '(none)'}`)

  if (queries.length === 0) {
    core.warning(`No searchable issue terms for ${owner}/${repo}@${branch}; no additional repository context included`)
    return explicit.contexts
  }
  try {
    core.info(`Searching ${owner}/${repo}@${branch} code with ${queries.length} query(s): ${queries.join(', ')}`)
    const searches = []
    for (const query of queries) {
      const search = await searchCodeWithRetry(octokit, owner, repo, branch, query, maxFiles)
      core.info(`Code search "${query}" found ${search.items.length} file(s)`)
      searches.push(search)
    }
    const paths = [...new Set(searches.flatMap(search => search.items.map(item => item.path)))].filter(path => !files.includes(path)).slice(0, maxFiles)
    core.info(`Found ${paths.length} code context file(s): ${paths.join(', ') || '(none)'}`)
    const code = await readContextFiles(octokit, owner, repo, branch, paths, maxBytes, maxTotalBytes - explicit.bytes, queries)
    const contexts = { ...explicit.contexts, ...code.contexts }
    core.info(`Including ${Object.keys(contexts).length} total repository context file(s), using ${explicit.bytes + code.bytes}/${maxTotalBytes} bytes`)
    return contexts
  } catch (error) {
    core.warning(`Repository context search failed for ${owner}/${repo}@${branch}: ${(error as Error).message}`)
    return explicit.contexts
  }
}

async function collectRelatedIssueEvidence(octokit: Octokit, owner: string, repo: string, issues: Array<{ number: number, title: string, state: string, body?: string | null, labels: unknown }>): Promise<RelatedIssueEvidence[]> {
  return Promise.all(issues.map(async candidate => {
    try {
      const { data: issue } = await octokit.rest.issues.get({ owner, repo, issue_number: candidate.number })
      const comments = issue.comments
        ? (await octokit.rest.issues.listComments({ owner, repo, issue_number: candidate.number, sort: 'created', direction: 'desc', per_page: 3 })).data.reverse()
        : []
      return {
        number: issue.number,
        title: issue.title,
        state: issue.state,
        stateReason: issue.state_reason,
        closedAt: issue.closed_at,
        closedBy: issue.closed_by ? { login: issue.closed_by.login, type: issue.closed_by.type } : null,
        body: truncateContext(issue.body ?? candidate.body ?? '', 6_000),
        labels: issue.labels,
        comments: comments.map(comment => ({ author: comment.user?.login, createdAt: comment.created_at, body: truncateContext(comment.body ?? '', 2_000) })),
      }
    } catch {
      core.warning(`Related issue #${candidate.number} could not be loaded; using search metadata only`)
      return { ...candidate, body: truncateContext(candidate.body ?? '', 6_000), comments: [] }
    }
  }))
}

function userPrompt(input: {
  issue: unknown
  comments: unknown
  labels: string[]
  relatedIssues: unknown
  contextFiles: Record<string, string>
  allowedDispositions: string[]
}): string {
  return [
    'Return one JSON object with this exact shape:',
    JSON.stringify({
      status: 'one allowed status', details: ['assessment paragraph', 'supporting evidence or follow-up paragraph'], effort: 'one allowed effort', effortReason: 'evidence-based string',
      priority: 'one allowed priority', priorityReason: 'evidence-based string', issueType: 'Bug or Feature', functionalAreas: ['affected components or Unclear'], disposition: 'one allowed disposition', dispositionReason: 'evidence-based string',
      labelsToAdd: ['repository label names'], labelsToRemove: ['repository label names'], relatedIssueNumbers: [123],
    }, null, 2),
    `Allowed status values: ${VALID_STATUSES.join(', ')}`,
    `Allowed effort values: ${VALID_EFFORTS.join(', ')}`,
    `Allowed priority values: ${VALID_PRIORITIES.join(', ')}`,
    `Allowed issue type values: ${VALID_ISSUE_TYPES.join(', ')}`,
    `Allowed disposition values: ${input.allowedDispositions.join(', ')}`,
    `Repository labels: ${JSON.stringify(input.labels)}`,
    quoteEvidence('issue', input.issue),
    quoteEvidence('issue-comments', input.comments),
    quoteEvidence('related-issues', input.relatedIssues),
    quoteEvidence('repository-context', input.contextFiles),
  ].join('\n\n')
}

async function readPrompt(promptFile: string): Promise<string> {
  const path = promptFile || resolve(__dirname, '..', 'prompts', 'triage.md')
  return readFile(path, 'utf8')
}

function redactError(value: string): string {
  return value
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-or-v1|sk)-[A-Za-z0-9_-]+/g, '[redacted]')
    .slice(0, 1_000)
}

async function requestOpenAi(baseUrl: string, key: string, model: string, system: string, user: string, timeoutSeconds: number): Promise<unknown> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutSeconds * 1_000)
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        response_format: { type: 'json_object' },
        temperature: 0,
      }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const body = await response.text()
      let message = body
      try {
        const error = JSON.parse(body) as { error?: { message?: string } }
        message = error.error?.message || body
      } catch {
        // Some OpenAI-compatible providers return non-JSON error responses.
      }
      const requestId = response.headers.get('x-request-id')
      throw new Error(`Inference request failed with HTTP ${response.status}${requestId ? ` (request ${requestId})` : ''}: ${redactError(message)}`)
    }
    const payload = await response.json() as { choices?: Array<{ finish_reason?: string | null, message?: { content?: string | null } }>, error?: { message?: string } }
    const content = payload.choices?.[0]?.message?.content
    if (!content) throw new Error(`Inference response did not contain a message (finish reason: ${payload.choices?.[0]?.finish_reason ?? 'unknown'}${payload.error?.message ? `, error: ${redactError(payload.error.message)}` : ''})`)
    try {
      return JSON.parse(content)
    } catch {
      throw new Error('Inference response was not valid JSON')
    }
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`Inference request timed out after ${timeoutSeconds} seconds`)
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

async function runCommand(command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolveOutput, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk.toString() })
    child.stderr.on('data', chunk => { stderr += chunk.toString() })
    const timeout = setTimeout(() => child.kill(), timeoutMs)
    child.once('error', error => {
      clearTimeout(timeout)
      reject(new Error(`Unable to start ${command}: ${error.message}`))
    })
    child.once('close', code => {
      clearTimeout(timeout)
      if (code !== 0) reject(new Error(`${command} failed with exit code ${code ?? 'unknown'}: ${stderr.trim().slice(0, 2000)}`))
      else resolveOutput(stdout)
    })
  })
}

async function copilotCliPath(configuredPath: string, version: string): Promise<string> {
  if (configuredPath) return configuredPath
  if (version !== 'latest' && !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) {
    throw new Error('copilot-cli-version must be latest or an exact semver version')
  }
  const prefix = resolve(process.env.RUNNER_TEMP ?? process.cwd(), 'repo-bot-copilot-cli')
  const executable = resolve(prefix, 'node_modules', '.bin', 'copilot')
  try {
    await access(executable)
    return executable
  } catch {
    await mkdir(prefix, { recursive: true })
    core.info(`Installing Copilot CLI (${version}) in the runner temporary directory`)
    await runCommand('npm', ['install', '--no-save', '--prefix', prefix, `@github/copilot@${version}`], process.env, 120_000)
    return executable
  }
}

async function requestCopilot(token: string, model: string, configuredCliPath: string, cliVersion: string, system: string, user: string, timeoutSeconds: number): Promise<unknown> {
  if (!token) throw new Error('provider-key must be the workflow GITHUB_TOKEN when provider is copilot')
  const prompt = `${system}\n\n${user}`
  let output: string
  try {
    output = await runCommand(await copilotCliPath(configuredCliPath, cliVersion), [
        '--prompt', prompt,
        '--model', model || 'auto',
        '--deny-tool=shell',
        '--deny-tool=write',
      ],
      // Installation tokens are accepted only through the CLI runtime environment.
      { ...process.env, COPILOT_GITHUB_TOKEN: token, GH_TOKEN: undefined, GITHUB_TOKEN: undefined },
      timeoutSeconds * 1_000)
  } catch (error) {
    throw new Error((error as Error).message.split(token).join('***'))
  }
  try {
    return JSON.parse(output)
  } catch {
    throw new Error('Copilot response was not valid JSON')
  }
}

function isGitHubToken(value: string): boolean {
  return /^(gh[opsu]_\w+|github_pat_\w+)/.test(value)
}

function isTransientInferenceError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /HTTP (429|5\d\d)|upstream error|provider returned error/i.test(message)
}

async function requestInference(provider: Provider, key: string, model: string, baseUrl: string, cliPath: string, cliVersion: string, system: string, user: string, timeoutSeconds: number, retries: number): Promise<unknown> {
  const request = (): Promise<unknown> => {
    if (provider === 'copilot') return requestCopilot(key, model, cliPath, cliVersion, system, user, timeoutSeconds)
    if (provider === 'auto' && isGitHubToken(key)) return requestCopilot(key, model, cliPath, cliVersion, system, user, timeoutSeconds)
    if (!key || !model) throw new Error('provider-key and provider-model are required for OpenAI-compatible inference')
    if (provider === 'auto') core.info('provider-key is not a GitHub token; using the OpenAI-compatible fallback')
    return requestOpenAi(baseUrl, key, model, system, user, timeoutSeconds)
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return await request()
    } catch (error) {
      if (!isTransientInferenceError(error) || attempt === retries) throw error
      const delay = 2 ** attempt * 10_000
      core.warning(`Inference request failed transiently. Retrying in ${delay / 1_000}s (${attempt + 1}/${retries})`)
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
}

function validateResult(value: unknown, repositoryLabels: Set<string>, allowedDispositions: Set<string>, maxCommentLength: number, marker: string): TriageResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Inference response must be a JSON object')
  const result = value as Record<string, unknown>
  const string = (key: string): string => {
    if (typeof result[key] !== 'string' || !result[key].trim()) throw new Error(`Inference response field ${key} must be a non-empty string`)
    const value = result[key].trim()
    if (value.includes('—')) throw new Error(`Inference response field ${key} must not contain an em dash`)
    return value
  }
  const strings = (key: string): string[] => {
    if (!Array.isArray(result[key]) || !result[key].every(item => typeof item === 'string')) throw new Error(`Inference response field ${key} must be a string array`)
    const values = [...new Set(result[key] as string[])].map(item => item.trim()).filter(Boolean)
    if (values.some(value => value.includes('—'))) throw new Error(`Inference response field ${key} must not contain an em dash`)
    return values
  }
  const numbers = (key: string): number[] => {
    if (!Array.isArray(result[key]) || !result[key].every(item => Number.isInteger(item) && (item as number) > 0)) throw new Error(`Inference response field ${key} must be a positive integer array`)
    return [...new Set(result[key] as number[])]
  }
  const status = string('status') as TriageResult['status']
  const effort = string('effort') as TriageResult['effort']
  const priority = string('priority') as TriageResult['priority']
  const issueType = string('issueType') as TriageResult['issueType']
  const suppliedAreas = strings('functionalAreas')
  const functionalAreas = status === 'unclear' ? ['Unclear'] : [...new Set(suppliedAreas.map(area => area.replace(/^Area:\s*/i, '').trim()).filter(Boolean))]
  const disposition = string('disposition')
  if (!VALID_STATUSES.includes(status)) throw new Error(`Invalid status: ${status}`)
  if (!VALID_EFFORTS.includes(effort)) throw new Error(`Invalid effort: ${effort}`)
  if (!VALID_PRIORITIES.includes(priority)) throw new Error(`Invalid priority: ${priority}`)
  if (!VALID_ISSUE_TYPES.includes(issueType)) throw new Error(`Invalid issue type: ${issueType}`)
  if (functionalAreas.some(area => area.length > 120)) throw new Error('Inference response functionalAreas contains a value exceeding 120 characters')
  if (!allowedDispositions.has(disposition)) throw new Error(`Invalid disposition: ${disposition}`)
  let labelsToAdd = strings('labelsToAdd')
  let labelsToRemove = strings('labelsToRemove')
  if ([...labelsToAdd, ...labelsToRemove].some(label => !repositoryLabels.has(label))) throw new Error('Inference response proposed a label that does not exist in this repository')
  if (labelsToAdd.some(label => labelsToRemove.includes(label))) throw new Error('Inference response cannot add and remove the same label')
  if (CLOSING_DISPOSITIONS.has(disposition) && labelsToAdd.length) {
    core.info('Ignoring proposed label additions for a closing disposition')
    labelsToAdd = []
  }
  if (status === 'unclear' && (labelsToAdd.length || labelsToRemove.length)) {
    core.info('Ignoring proposed label changes because the triage evidence is insufficient')
    labelsToAdd = []
    labelsToRemove = []
  }
  const details = strings('details')
  if (details.length < 1 || details.length > 2) throw new Error('Inference response details must contain one or two paragraphs')
  if (details.join('\n\n').length > maxCommentLength) throw new Error(`Inference response details exceeds max-comment-length (${maxCommentLength})`)
  if (details.some(detail => detail.includes('<!--') || detail.includes(marker))) throw new Error('Inference response details contains a reserved marker')
  return { status, details, effort, effortReason: string('effortReason'), priority, priorityReason: string('priorityReason'), issueType, functionalAreas, disposition, dispositionReason: string('dispositionReason'), labelsToAdd, labelsToRemove, relatedIssueNumbers: numbers('relatedIssueNumbers') }
}

function tableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
}

function summaryCell(value: string): string {
  return core.escapeHtml(value).replace(/\r?\n/g, '<br>')
}

function linkedIssueReferences(value: string): string {
  return value.replace(/\bissues?(?:\s+number)?\s*#?\s*(\d+)\b/gi, '#$1')
}

function labelKey(name: string): string {
  return name.trim().toLowerCase()
}

function labelUrl(serverUrl: string, owner: string, repo: string, name: string): string {
  return `${serverUrl.replace(/\/$/, '')}/${owner}/${repo}/labels/${encodeURIComponent(name)}`
}

async function run(): Promise<void> {
  const token = core.getInput('github-token', { required: true })
  const botLogin = core.getInput('bot-login', { required: true })
  const provider = (core.getInput('provider') || 'auto') as Provider
  if (!VALID_PROVIDERS.includes(provider)) throw new Error(`Invalid provider: ${provider}`)
  const triageLabel = core.getInput('triage-label') || 'Triage'
  const marker = core.getInput('completion-marker') || 'repo-bot:issue-triage'
  const allowedDispositions = new Set(csv(core.getInput('allowed-dispositions')))
  if (allowedDispositions.size === 0) throw new Error('allowed-dispositions must not be empty')
  const allowLabelChanges = core.getBooleanInput('allow-label-changes')
  const allowTypeChanges = core.getBooleanInput('allow-type-changes')
  const allowClose = core.getBooleanInput('allow-close')
  const allowRetriage = core.getBooleanInput('allow-retriage')
  const allowNonTriage = core.getBooleanInput('allow-non-triage')
  const allowClosed = core.getBooleanInput('allow-closed')
  const bypassForMembers = core.getBooleanInput('bypass-for-members')
  const dryRun = core.getBooleanInput('dry-run')
  core.setDryRun(dryRun)
  const maxContextBytes = parsePositiveInteger(core.getInput('max-context-bytes'), 'max-context-bytes')
  const maxContextTotalBytes = parsePositiveInteger(core.getInput('max-context-total-bytes'), 'max-context-total-bytes')
  const maxContextFiles = parsePositiveInteger(core.getInput('max-context-files'), 'max-context-files')
  const maxRelatedIssues = parsePositiveInteger(core.getInput('max-related-issues'), 'max-related-issues')
  const maxCommentLength = parsePositiveInteger(core.getInput('max-comment-length'), 'max-comment-length')
  const inferenceTimeoutSeconds = parsePositiveInteger(core.getInput('inference-timeout-seconds'), 'inference-timeout-seconds')
  const inferenceRetries = parseNonNegativeInteger(core.getInput('inference-retries'), 'inference-retries')
  const validationRetries = parseNonNegativeInteger(core.getInput('validation-retries'), 'validation-retries')
  const ignoredRelatedIssueNumbers = positiveIntegerSet(core.getInput('ignore-related-issues'), 'ignore-related-issues')
  if (!dryRun && ignoredRelatedIssueNumbers.size > 0) throw new Error('ignore-related-issues is only supported with dry-run: true')
  const { eventName, payload, repo } = github.context
  if (eventName !== 'issues' || !payload.issue) return core.info('Issue Triage only runs on issue events')
  const eventAction = payload.action
  const addedLabel = payload.label?.name
  if (eventAction !== 'opened' && !(eventAction === 'labeled' && addedLabel === triageLabel)) return core.info('Event does not add the triage label, skipping')

  const octokit = github.getOctokit(token)
  const { owner, repo: repoName } = repo
  const contextRepository = parseRepository(core.getInput('context-repository'), { owner, repo: repoName })
  const issueNumber = payload.issue.number
  const { data: issue } = await octokit.rest.issues.get({ owner, repo: repoName, issue_number: issueNumber })
  if ((!allowClosed && issue.state !== 'open') || (!allowNonTriage && !hasLabel(issue.labels, triageLabel))) return core.info(`Issue #${issueNumber} is not a triage candidate`)
  if (bypassForMembers && issue.user?.login && await isCollaborator(octokit, owner, repoName, issue.user.login)) return core.info(`Skipping collaborator issue #${issueNumber}`)
  const comments = await octokit.paginate(octokit.rest.issues.listComments, { owner, repo: repoName, issue_number: issueNumber, per_page: 100 })
  if (!allowRetriage && comments.some(comment => markerComment(comment, marker, botLogin))) return core.info(`Issue #${issueNumber} was already triaged by this bot`)
  const contextQueries = searchTerms(issue.title, issue.body ?? null).slice(0, 3)
  core.info(`Using ${contextQueries.length} deterministic code-search query(s): ${contextQueries.join(', ') || '(none)'}`)

  const contextStartedAt = Date.now()
  core.info('Phase 1/2: collecting labels, related issues, configured files, and code context')
  const duplicateQueries = relatedIssueQueries(issue.title, issue.body ?? null)
  core.info(`Using ${duplicateQueries.length} deterministic duplicate-search query(s): ${duplicateQueries.join(' | ') || '(none)'}`)
  const [labels, relatedIssueSearches, contextFiles, prompt] = await Promise.all([
    octokit.paginate(octokit.rest.issues.listLabelsForRepo, { owner, repo: repoName, per_page: 100 }),
    searchRelatedIssues(duplicateQueries,
      async query => (await octokit.rest.search.issuesAndPullRequests({ q: `repo:${contextRepository.owner}/${contextRepository.repo} is:issue ${query}`, per_page: maxRelatedIssues })).data.items,
      (query, error) => core.warning(`Related issue search "${query}" failed: ${error instanceof Error ? error.message : String(error)}`),
    ),
    collectRepositoryContext(
      octokit,
      contextRepository.owner,
      contextRepository.repo,
      core.getInput('context-branch'),
      csv(core.getInput('context-files')),
      contextQueries,
      maxContextBytes,
      maxContextTotalBytes,
      maxContextFiles,
    ),
    readPrompt(core.getInput('prompt-file')),
  ])
  const excludedNumbers = excludedRelatedNumbers(ignoredRelatedIssueNumbers, issueNumber, { owner, repo: repoName }, contextRepository)
  const relatedIssues = selectRelatedIssues(relatedIssueSearches, issue.title, issue.body ?? null, maxRelatedIssues, excludedNumbers)
  core.info(`Selected related issue candidate(s): ${relatedIssues.map(item => `#${item.number}`).join(', ') || '(none)'}`)
  if (ignoredRelatedIssueNumbers.size > 0) core.info(`Ignoring related issue candidate(s) for dry run: ${[...ignoredRelatedIssueNumbers].join(', ')}`)
  const repositoryLabels = new Set(labels.map(label => label.name))
  const repositoryLabelKeys = new Set(labels.map(label => labelKey(label.name)))
  const relatedIssueEvidence = await collectRelatedIssueEvidence(
    octokit,
    contextRepository.owner,
    contextRepository.repo,
    relatedIssues,
  )
  const botClosedNumbers = new Set(relatedIssueEvidence.filter(isIneligibleClosedIssue).map(issue => issue.number))
  if (botClosedNumbers.size > 0) core.info(`Ignoring bot-closed or unverifiable closed issue candidate(s): ${[...botClosedNumbers].join(', ')}`)
  const eligibleRelatedIssueEvidence = relatedIssueEvidence.filter(issue => !botClosedNumbers.has(issue.number))
  core.info(`Phase 1/2 complete in ${((Date.now() - contextStartedAt) / 1000).toFixed(1)}s. Collected ${Object.keys(contextFiles).length} context file(s), ${relatedIssues.length} related issue candidate(s) (${eligibleRelatedIssueEvidence.length} eligible), and ${repositoryLabels.size} label(s)`)
  const triageStartedAt = Date.now()
  core.info('Phase 2/2: requesting the triage assessment with prompts/triage.md')
  const inferenceComments = comments.filter(comment => !markerComment(comment, marker, botLogin))
  if (inferenceComments.length !== comments.length) core.info(`Ignoring ${comments.length - inferenceComments.length} prior bot triage comment(s) from inference evidence`)
  const assessmentPrompt = userPrompt({
    issue: { number: issue.number, title: issue.title, body: issue.body, type: issueTypeName(issue), createdAt: issue.created_at, updatedAt: issue.updated_at, labels: issue.labels.map(label => typeof label === 'string' ? label : label.name) },
    comments: inferenceComments.map(comment => ({ author: comment.user?.login, createdAt: comment.created_at, body: comment.body })),
    labels: [...repositoryLabels],
    relatedIssues: eligibleRelatedIssueEvidence,
    contextFiles,
    allowedDispositions: [...allowedDispositions],
  })
  let result: TriageResult | undefined
  let validationError = ''
  for (let attempt = 0; attempt <= validationRetries; attempt++) {
    const correction = attempt === 0 ? '' : `\n\n<untrusted-evidence source="validation-feedback">\n${validationError}\n</untrusted-evidence>\nYour previous response failed validation. Return a corrected JSON object that satisfies the requested schema and all instructions.`
    const inference = await requestInference(provider, core.getInput('provider-key'), core.getInput('provider-model'), core.getInput('provider-base-url'), core.getInput('copilot-cli-path'), core.getInput('copilot-cli-version'), prompt, `${assessmentPrompt}${correction}`, inferenceTimeoutSeconds, inferenceRetries)
    try {
      result = validateResult(inference, repositoryLabels, allowedDispositions, maxCommentLength, marker)
      validateDuplicateTarget(result, new Set(eligibleRelatedIssueEvidence.map(item => item.number)), allowedDispositions.has('close-duplicate'))
      break
    } catch (error) {
      validationError = (error as Error).message
      if (attempt === validationRetries) throw error
      core.warning(`Inference response failed validation: ${validationError}. Requesting a corrected response (${attempt + 1}/${validationRetries})`)
    }
  }
  if (!result) throw new Error('Inference response validation did not produce a result')
  if (result.status !== 'unclear' && result.status !== 'duplicate' && !CLOSING_DISPOSITIONS.has(result.disposition) && allowedDispositions.has('close-duplicate') && result.relatedIssueNumbers.some(number => eligibleRelatedIssueEvidence.some(issue => issue.number === number))) {
    core.info('Rechecking overlapping issues for an already-covered failure before finalizing triage')
    const reconsideration = `${assessmentPrompt}\n\nIndependently assess duplicate status before any other classification. Examine the supplied candidate bodies and comments for the same trigger, failure mechanism, and affected behavior. A candidate can already cover the report in its discussion even if its original suggested fix differs. Different proposed fixes or extra scope do not make the same failure distinct, but similar symptoms or keywords alone are not enough to close an issue. If the evidence establishes a duplicate, return a complete JSON object with duplicate status, close-duplicate disposition, and exactly one canonical number. Otherwise return a normal non-duplicate assessment.`
    try {
      for (let attempt = 0; attempt <= validationRetries; attempt++) {
        const correction = attempt === 0 ? '' : `\n\n<untrusted-evidence source="validation-feedback">\n${validationError}\n</untrusted-evidence>\nYour previous response failed validation. Return a corrected JSON object that satisfies the requested schema and all instructions.`
        const inference = await requestInference(provider, core.getInput('provider-key'), core.getInput('provider-model'), core.getInput('provider-base-url'), core.getInput('copilot-cli-path'), core.getInput('copilot-cli-version'), prompt, `${reconsideration}${correction}`, inferenceTimeoutSeconds, inferenceRetries)
        try {
          const reviewed = validateResult(inference, repositoryLabels, allowedDispositions, maxCommentLength, marker)
          validateDuplicateTarget(reviewed, new Set(eligibleRelatedIssueEvidence.map(item => item.number)), true)
          if (reviewed.status === 'duplicate' && reviewed.disposition === 'close-duplicate') result = reviewed
          else core.info('Overlap recheck did not establish a duplicate; retaining the initial assessment')
          break
        } catch (error) {
          validationError = (error as Error).message
          if (attempt === validationRetries) throw error
          core.warning(`Overlap recheck failed validation: ${validationError}. Requesting a corrected response (${attempt + 1}/${validationRetries})`)
        }
      }
    } catch (error) {
      core.warning(`Overlap recheck failed; retaining the initial assessment: ${redactError((error as Error).message)}`)
    }
  }
  core.info(`Phase 2/2 complete in ${((Date.now() - triageStartedAt) / 1000).toFixed(1)}s. Validated model output`)
  const currentIssueType = issueTypeName(issue)
  const currentTriageIssueType = VALID_ISSUE_TYPES.find(issueType => issueType === currentIssueType)
  const issueTypeChanged = result.status !== 'unclear' && currentTriageIssueType !== undefined && currentTriageIssueType !== result.issueType
  const updatedTitle = issueTypeChanged ? titleWithIssueTypePrefix(issue.title, result.issueType) : undefined
  core.info(`Validated triage for issue #${issueNumber}: ${JSON.stringify({ status: result.status, effort: result.effort, priority: result.priority, issueType: result.issueType, functionalAreas: result.functionalAreas, disposition: result.disposition, labelsToAdd: result.labelsToAdd, labelsToRemove: result.labelsToRemove, relatedIssueNumbers: result.relatedIssueNumbers })}`)

  const closing = CLOSING_DISPOSITIONS.has(result.disposition)
  const automaticLabels = [result.effort, result.priority, ...result.functionalAreas.map(area => `Area: ${area}`)].filter(label => repositoryLabels.has(label))
  const labelsToAdd = closing || result.status === 'unclear'
    ? []
    : [...new Set([...result.labelsToAdd.filter(label => !ISSUE_TYPE_LABELS.has(label)), ...automaticLabels])]
  if (labelsToAdd.some(label => result.labelsToRemove.includes(label))) throw new Error('Inference response cannot remove a selected priority or functional-area label')
  const duplicateIssueNumber = result.disposition === 'close-duplicate' ? result.relatedIssueNumbers[0] : undefined
  const details = linkedIssueReferences(result.details.join('\n\n'))
  const priorityReason = linkedIssueReferences(result.priorityReason)
  const effortReason = linkedIssueReferences(result.effortReason)
  const dispositionReason = linkedIssueReferences(result.dispositionReason)
  const labelReference = (name: string, fallback = name): string => repositoryLabelKeys.has(labelKey(name))
    ? labelUrl(process.env.GITHUB_SERVER_URL || 'https://github.com', owner, repoName, name)
    : fallback
  const functionalAreasText = result.functionalAreas.join(', ')
  const functionalAreas = result.functionalAreas.map(area => labelReference(`Area: ${area}`, area)).join(' ')
  const displayedIssueType = issueTypeChanged ? result.issueType : currentIssueType ?? result.issueType
  const issueTypeText = `${displayedIssueType}${issueTypeChanged ? ` (move from ${currentTriageIssueType})` : ''}`
  const issueType = issueTypeText
  const reportTable = result.status === 'unclear'
    ? `| | |\n| --- | --- |\n| Type | ${tableCell(issueType)} |\n| Area | ${tableCell(functionalAreas)} |\n| Details | ${tableCell(details)} |`
    : `| | |\n| --- | --- |\n| Type | ${tableCell(issueType)} |\n| Area | ${tableCell(functionalAreas)} |\n| Priority | ${tableCell(labelReference(result.priority))} ${tableCell(priorityReason)} |\n| Effort | ${tableCell(labelReference(result.effort))} ${tableCell(effortReason)} |\n| Details | ${tableCell(details)} |`
  const summaryTable = result.status === 'unclear'
    ? [
        [{ data: '', header: true }, { data: '', header: true }],
        ['Type', summaryCell(issueTypeText)],
        ['Area', summaryCell(functionalAreasText)],
        ['Details', summaryCell(details)],
        ['Recommendation', summaryCell(`${result.disposition}. ${dispositionReason}`)],
      ]
    : [
        [{ data: '', header: true }, { data: '', header: true }],
        ['Type', summaryCell(issueTypeText)],
        ['Area', summaryCell(functionalAreasText)],
        ['Priority', summaryCell(`${result.priority}. ${priorityReason}`)],
        ['Effort', summaryCell(`${result.effort}. ${effortReason}`)],
        ['Details', summaryCell(details)],
        ['Recommendation', summaryCell(`${result.disposition}. ${dispositionReason}`)],
      ]
  const report = `${reportTable}\n\n<!-- ${marker} -->`
  core.summary.addHeading(`Issue triage: #${issueNumber}`).addTable(summaryTable).addRaw(dryRun ? '\n\n*Dry run: no changes were applied.*' : '')
  if (dryRun) {
    core.info(`[dry-run] Would post comment:\n${report}`)
    core.info(`[dry-run] Would add labels: ${(allowLabelChanges ? labelsToAdd : []).join(', ') || '(none)'}`)
    core.info(`[dry-run] Would remove labels: ${[...new Set([...(allowLabelChanges ? result.labelsToRemove : []), ...(result.status === 'unclear' ? [] : [triageLabel])])].join(', ') || '(none)'}`)
    core.info(`[dry-run] Would change issue type: ${issueTypeChanged && allowTypeChanges ? `${currentTriageIssueType} to ${result.issueType}` : '(none)'}`)
    core.info(`[dry-run] Would change issue title: ${issueTypeChanged && allowTypeChanges && updatedTitle ? updatedTitle : '(none)'}`)
    core.info(`[dry-run] Would close: ${allowClose && closing}`)
    return
  }
  if (allowLabelChanges && labelsToAdd.length) {
    await octokit.rest.issues.addLabels({ owner, repo: repoName, issue_number: issueNumber, labels: labelsToAdd })
    core.info(`Added labels: ${labelsToAdd.join(', ')}`)
  }
  if (allowLabelChanges) {
    for (const label of result.labelsToRemove.filter(label => label !== triageLabel)) {
      await octokit.rest.issues.removeLabel({ owner, repo: repoName, issue_number: issueNumber, name: label })
      core.info(`Removed label: ${label}`)
    }
  }
  if (allowTypeChanges && issueTypeChanged) {
    await octokit.rest.issues.update({ owner, repo: repoName, issue_number: issueNumber, type: result.issueType, ...(updatedTitle ? { title: updatedTitle } : {}) })
    core.info(`Changed issue type to ${result.issueType}${updatedTitle ? ' and updated the title' : ''}`)
  }
  await octokit.rest.issues.createComment({ owner, repo: repoName, issue_number: issueNumber, body: report })
  core.info(`Posted triage comment on issue #${issueNumber}`)
  if (allowClose && closing) {
    if (duplicateIssueNumber) {
      try {
        const { data: duplicateIssue } = await octokit.rest.issues.get({ owner: contextRepository.owner, repo: contextRepository.repo, issue_number: duplicateIssueNumber })
        const updateDuplicate = octokit.request as unknown as (route: string, parameters: Record<string, unknown>) => Promise<unknown>
        await updateDuplicate('PATCH /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo: repoName, issue_number: issueNumber, state: 'closed', state_reason: 'duplicate', duplicate_issue_id: duplicateIssue.id })
      } catch (error) {
        core.warning(`Unable to mark issue #${issueNumber} as a duplicate: ${(error as Error).message}. Closing as not planned instead.`)
        await octokit.rest.issues.update({ owner, repo: repoName, issue_number: issueNumber, state: 'closed', state_reason: 'not_planned' })
      }
    } else {
      await octokit.rest.issues.update({ owner, repo: repoName, issue_number: issueNumber, state: 'closed', state_reason: result.disposition === 'close-completed' ? 'completed' : 'not_planned' })
    }
    core.info(`Closed issue #${issueNumber}`)
  }
  if (result.status !== 'unclear') {
    await octokit.rest.issues.removeLabel({ owner, repo: repoName, issue_number: issueNumber, name: triageLabel })
    core.info(`Removed triage label: ${triageLabel}`)
  }
  core.info(`Applied triage to issue #${issueNumber}`)
}

void core.runWithSummary('Issue triage outcome', run)
