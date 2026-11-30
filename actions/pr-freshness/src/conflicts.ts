import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export function matchesPattern(path: string, pattern: string): boolean {
  const regex = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '.*') + '$')
  return regex.test(path)
}

export function parseConflictPaths(output: string): string[] {
  const fields = output.split('\0')
  if (!/^[0-9a-f]{40,64}$/i.test(fields[0] ?? '')) throw new Error('Unexpected git merge-tree output')
  const end = fields.indexOf('', 1)
  if (end < 0) throw new Error('Incomplete git merge-tree output')
  return fields.slice(1, end)
}

export async function conflictPaths(input: { serverUrl: string, owner: string, repo: string, number: number, baseRef: string, headSha: string, token: string }): Promise<string[]> {
  const directory = await mkdtemp(join(tmpdir(), 'pr-freshness-conflicts-'))
  const remote = `${input.serverUrl.replace(/\/$/, '')}/${input.owner}/${input.repo}.git`
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${input.serverUrl.replace(/\/$/, '')}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${input.token}`).toString('base64')}`,
  }
  const git = (args: string[]) => execFileAsync('git', args, { env, timeout: 120_000, maxBuffer: 10 * 1024 * 1024, encoding: 'utf8' })
  try {
    await git(['init', '--bare', '--template=', directory])
    await git(['--git-dir', directory, 'remote', 'add', 'origin', remote])
    await git(['--git-dir', directory, 'config', 'remote.origin.promisor', 'true'])
    await git(['--git-dir', directory, 'config', 'remote.origin.partialclonefilter', 'blob:none'])
    await git(['--git-dir', directory, 'fetch', '--no-tags', '--filter=blob:none', 'origin', `+refs/heads/${input.baseRef}:refs/pr-base`, `+refs/pull/${input.number}/head:refs/pr-head`])
    const head = (await git(['--git-dir', directory, 'rev-parse', 'refs/pr-head'])).stdout.trim()
    if (head !== input.headSha) throw new Error('Pull request head changed during conflict detection')
    try {
      await git(['--git-dir', directory, 'merge-tree', '--write-tree', '--name-only', '-z', 'refs/pr-base', head])
      throw new Error('GitHub reports a conflict but git merge-tree did not')
    } catch (error) {
      const result = error as { code?: number | string, stdout?: string }
      if (result.code !== 1 || typeof result.stdout !== 'string') throw error
      const paths = parseConflictPaths(result.stdout)
      if (paths.length === 0) throw new Error('Git did not report conflict paths')
      return paths
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
