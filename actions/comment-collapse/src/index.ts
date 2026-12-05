import * as core from '../../shared/src/summary'
import * as github from '@actions/github'
import { isBatchEvent, isCollaborator, openItems, ItemType } from '../../shared/src/batch'

const VALID_MODES = ['minimize', 'delete'] as const
const VALID_REASONS = ['OUTDATED', 'RESOLVED', 'DUPLICATE', 'OFF_TOPIC', 'SPAM', 'ABUSE'] as const

type Mode = typeof VALID_MODES[number]
type Reason = typeof VALID_REASONS[number]

const MINIMIZE_MUTATION = `
  mutation MinimizeComment($id: ID!, $classifier: ReportedContentClassifiers!) {
    minimizeComment(input: { subjectId: $id, classifier: $classifier }) {
      minimizedComment {
        isMinimized
      }
    }
  }
`

async function run(): Promise<void> {
  const token = core.getInput('github-token', { required: true })
  const modeInput = (core.getInput('mode') || 'minimize') as Mode
  const reasonInput = (core.getInput('reason') || 'OUTDATED').toUpperCase() as Reason
  const filterLogin = core.getInput('filter-login')
  core.info(`Mode: ${modeInput}; matching ${filterLogin ? `comments by ${filterLogin}` : 'bot comments'}${modeInput === 'minimize' ? `; reason: ${reasonInput}` : ''}`)
  const bypassForMembers = core.getBooleanInput('bypass-for-members')
  const dryRun = core.getBooleanInput('dry-run')
  core.setDryRun(dryRun)
  const eventType = core.getInput('event-type') || 'any'
  if (!['issue', 'pull_request', 'any'].includes(eventType)) {
    core.setFailed(`Invalid event-type: "${eventType}". Must be issue, pull_request, or any`)
    return
  }

  if (!VALID_MODES.includes(modeInput)) {
    core.setFailed(`Invalid mode: "${modeInput}". Must be one of: ${VALID_MODES.join(', ')}`)
    return
  }
  if (modeInput === 'minimize' && !VALID_REASONS.includes(reasonInput)) {
    core.setFailed(`Invalid reason: "${reasonInput}". Must be one of: ${VALID_REASONS.join(', ')}`)
    return
  }

  const { eventName, payload, repo } = github.context
  const number = payload.issue?.number ?? payload.pull_request?.number

  const batch = isBatchEvent(eventName)
  if (!batch && !number) {
    core.info('No issue or PR number in context, skipping')
    return
  }

  const octokit = github.getOctokit(token)
  const { owner, repo: repoName } = repo
  const items = batch ? await openItems(octokit, owner, repoName, eventType as ItemType)
    : [payload.issue ?? payload.pull_request!]
  core.info(`Checking ${items.length} item(s)`)
  for (const item of items) {
    const isPR = 'pull_request' in item || (!batch && !!payload.pull_request) || (batch && eventType === 'pull_request')
    if ((eventType === 'issue' && isPR) || (eventType === 'pull_request' && !isPR)) continue
    try {
      await processItem(item)
    } catch (error) {
      core.setFailed(`Failed to process #${item.number}: ${(error as Error).message}`)
    }
  }

  async function processItem(item: (typeof items)[number]): Promise<void> {
    const number = item.number

    if (bypassForMembers) {
      const author = item.user?.login as string | undefined
      if (author && await isCollaborator(octokit, owner, repoName, author)) {
        core.info(`Bypassing collapse: ${author} is a repository collaborator`)
        return
      }
    }

    const comments = await octokit.paginate(octokit.rest.issues.listComments, {
      owner,
      repo: repoName,
      issue_number: number,
      per_page: 100,
    })

    const targets = comments.filter(c => {
      if (filterLogin) return c.user?.login === filterLogin
      return c.user?.type === 'Bot'
    })

    if (targets.length === 0) {
      core.info('No matching comments to collapse')
      return
    }

    core.info(`${modeInput === 'delete' ? 'Deleting' : 'Collapsing'} ${targets.length} comment(s)`)

    for (const comment of targets) {
      try {
        if (dryRun) {
          core.info(`[dry-run] Would ${modeInput} comment ${comment.id} on #${number}`)
          continue
        }
        if (modeInput === 'delete') {
          await octokit.rest.issues.deleteComment({
            owner,
            repo: repoName,
            comment_id: comment.id,
          })
          core.info(`Deleted comment ${comment.id}`)
        } else {
          await octokit.graphql(MINIMIZE_MUTATION, {
            id: comment.node_id,
            classifier: reasonInput,
          })
          core.info(`Minimized comment ${comment.id}`)
        }
      } catch (err) {
        core.setFailed(`Failed to process comment ${comment.id}: ${(err as Error).message}`)
      }
    }
  }
}

void core.runWithSummary('Comment collapse', run)
