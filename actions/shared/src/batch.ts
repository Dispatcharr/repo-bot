import * as github from '@actions/github'
import * as core from './summary'

type Client = ReturnType<typeof github.getOctokit>
export type ItemType = 'issue' | 'pull_request' | 'any'

export function isBatchEvent(event: string): boolean {
  return event === 'schedule' || event === 'workflow_dispatch'
}

export async function isCollaborator(client: Client, owner: string, repo: string, username: string): Promise<boolean> {
  try {
    await client.rest.repos.checkCollaborator({ owner, repo, username })
    return true
  } catch (error) {
    if ((error as { status?: number }).status === 404) return false
    // Permission errors and rate limits must not disable the member bypass.
    throw error
  }
}

// Fetch all pages before enforcement changes the set of open items.
export async function openItems(client: Client, owner: string, repo: string, type: ItemType) {
  if (type === 'pull_request') {
    return client.paginate(client.rest.pulls.list, { owner, repo, state: 'open', per_page: 100 })
  }
  const items = await client.paginate(client.rest.issues.listForRepo, { owner, repo, state: 'open', per_page: 100 })
  return items.filter(item => type === 'any' || !item.pull_request)
}

export async function syncComment(
  client: Client, owner: string, repo: string, number: number,
  marker: string, body: string | null, dryRun: boolean,
): Promise<void> {
  const comments = await client.paginate(client.rest.issues.listComments, {
    owner, repo, issue_number: number, per_page: 100,
  })
  // Never trust markers copied into comments by contributors.
  const owned = comments.filter(comment => comment.user?.type === 'Bot' && comment.body?.includes(marker))
  const desired = body === null ? null : `${body}\n\n${marker}`
  if (desired !== null && owned[0]?.body !== desired) {
    if (dryRun) core.info(`[dry-run] Would ${owned.length ? 'update' : 'post'} enforcement comment on #${number}`)
    else if (owned.length) {
      await client.rest.issues.updateComment({ owner, repo, comment_id: owned[0].id, body: desired })
      core.info(`Updated enforcement comment on #${number}`)
    } else {
      await client.rest.issues.createComment({ owner, repo, issue_number: number, body: desired })
      core.info(`Posted enforcement comment on #${number}`)
    }
  }
  for (const comment of owned.slice(desired === null ? 0 : 1)) {
    if (dryRun) core.info(`[dry-run] Would remove resolved or duplicate enforcement comment ${comment.id}`)
    else {
      await client.rest.issues.deleteComment({ owner, repo, comment_id: comment.id })
      core.info(`Removed resolved or duplicate enforcement comment ${comment.id}`)
    }
  }
}
