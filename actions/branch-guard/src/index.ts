import * as core from '../../shared/src/summary'
import * as github from '@actions/github'
import { isBatchEvent, isCollaborator, syncComment } from '../../shared/src/batch'

const VALID_ENFORCEMENTS = ['close', 'lock', 'close-and-lock', 'comment-only'] as const
const VALID_LOCK_REASONS = ['off-topic', 'too heated', 'resolved', 'spam'] as const

type Enforcement = typeof VALID_ENFORCEMENTS[number]
type LockReason = typeof VALID_LOCK_REASONS[number]

const DEFAULT_COMMENT =
  'This pull request targets `{target-branch}`, which is not an allowed target branch. Please retarget your PR to an allowed branch.'
const COMMENT_MARKER = '<!-- repo-bot:branch-guard -->'

function matchesPattern(branch: string, pattern: string): boolean {
  const regex = new RegExp(
    '^' +
    pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .split('**').map(part => part.replace(/\*/g, '[^/]+')).join('.+') +
    '$'
  )
  return regex.test(branch)
}

async function enforce(
  octokit: ReturnType<typeof github.getOctokit>,
  owner: string,
  repoName: string,
  prNumber: number,
  enforcement: Enforcement,
  lockReason: LockReason,
  comment: string,
  dryRun: boolean,
  locked: boolean,
): Promise<void> {
  await syncComment(octokit, owner, repoName, prNumber, COMMENT_MARKER, comment, dryRun)

  const shouldClose = enforcement === 'close' || enforcement === 'close-and-lock'
  const shouldLock = enforcement === 'lock' || enforcement === 'close-and-lock'

  if (shouldClose) {
    if (dryRun) core.info(`[dry-run] Would close PR #${prNumber}`)
    else {
      await octokit.rest.pulls.update({ owner, repo: repoName, pull_number: prNumber, state: 'closed' })
      core.info(`Closed PR #${prNumber}`)
    }
  }

  if (shouldLock && !locked) {
    if (dryRun) core.info(`[dry-run] Would lock PR #${prNumber}`)
    else {
      await octokit.rest.issues.lock({ owner, repo: repoName, issue_number: prNumber, lock_reason: lockReason })
      core.info(`Locked PR #${prNumber}`)
    }
  }
}

async function run(): Promise<void> {
  const token = core.getInput('github-token', { required: true })
  const allowedTargetsInput = core.getInput('allowed-targets', { required: true })
  const enforcementInput = (core.getInput('enforcement') || 'comment-only') as Enforcement
  const lockReasonInput = (core.getInput('lock-reason') || 'off-topic') as LockReason
  const commentTemplate = core.getInput('comment') || DEFAULT_COMMENT
  const bypassForMembers = core.getBooleanInput('bypass-for-members')
  const dryRun = core.getBooleanInput('dry-run')
  core.setDryRun(dryRun)

  if (!VALID_ENFORCEMENTS.includes(enforcementInput)) {
    core.setFailed(`Invalid enforcement: "${enforcementInput}". Must be one of: ${VALID_ENFORCEMENTS.join(', ')}`)
    return
  }

  if (!VALID_LOCK_REASONS.includes(lockReasonInput)) {
    core.setFailed(`Invalid lock-reason: "${lockReasonInput}". Must be one of: ${VALID_LOCK_REASONS.join(', ')}`)
    return
  }

  const { eventName, payload, repo } = github.context

  const batch = isBatchEvent(eventName)
  if (!batch && eventName !== 'pull_request' && eventName !== 'pull_request_target') {
    core.info(`Event is "${eventName}", branch-guard only runs on pull request, schedule, or workflow dispatch events`)
    return
  }

  const prAction = payload.action
  if (!batch && prAction !== 'opened' && prAction !== 'reopened' && prAction !== 'edited') {
    core.info(`Action is "${prAction}", skipping`)
    return
  }

  const octokit = github.getOctokit(token)
  const { owner, repo: repoName } = repo
  const prs = batch ? await octokit.paginate(octokit.rest.pulls.list, {
    owner, repo: repoName, state: 'open', per_page: 100,
  }) : [payload.pull_request!]
  core.info(`Checking ${prs.length} pull request(s)`)
  for (const pr of prs) {
    try {
      await processPR(pr)
    } catch (error) {
      core.setFailed(`Failed to process PR #${pr.number}: ${(error as Error).message}`)
    }
  }

  async function processPR(pr: (typeof prs)[number]): Promise<void> {
    const targetBranch = pr.base.ref as string
    const prNumber = pr.number as number

    if (bypassForMembers) {
      const author = pr.user?.login as string | undefined
      if (author && await isCollaborator(octokit, owner, repoName, author)) {
        core.info(`Bypassing enforcement: ${author} is a repository collaborator`)
        return
      }
    }

    const patterns = allowedTargetsInput.split(',').map(p => p.trim()).filter(Boolean)
    const allowed = patterns.some(p => matchesPattern(targetBranch, p))

    if (allowed) {
      core.info(`PR #${prNumber} targets "${targetBranch}": allowed`)
      await syncComment(octokit, owner, repoName, prNumber, COMMENT_MARKER, null, dryRun)
      return
    }

    core.info(`PR #${prNumber} targets "${targetBranch}": not in allowed patterns: ${patterns.join(', ')}`)

    const comment = commentTemplate.replace(/\{target-branch\}/g, targetBranch)

    await enforce(octokit, owner, repoName, prNumber, enforcementInput, lockReasonInput, comment, dryRun, !!pr.locked)
  }
}

void core.runWithSummary('Branch guard', run)
