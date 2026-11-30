import * as core from '../../shared/src/summary'
import * as github from '@actions/github'

type Octokit = ReturnType<typeof github.getOctokit>
type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
type Label = { id: string; name: string }
type Comment = { id: string; author: { login: string } | null; authorAssociation: string }
type Discussion = { id: string; number: number; closed: boolean; author: { login: string } | null }
const members = new Set(['COLLABORATOR', 'MEMBER', 'OWNER'])

export function isMaintainerComment(comment: Comment, author: string | null): boolean {
  return !!comment.author?.login && comment.author.login.toLowerCase() !== author?.toLowerCase() && members.has(comment.authorAssociation)
}

async function allPages<T>(fetch: (cursor: string | null) => Promise<Page<T>>): Promise<T[]> {
  const nodes: T[] = []
  let cursor: string | null = null
  for (;;) {
    const page = await fetch(cursor)
    nodes.push(...page.nodes)
    if (!page.pageInfo.hasNextPage) return nodes
    if (!page.pageInfo.endCursor || page.pageInfo.endCursor === cursor) throw new Error('Invalid discussion pagination cursor')
    cursor = page.pageInfo.endCursor
  }
}

export async function scanProposals(octokit: Octokit, owner: string, repo: string, reviewLabel: string, dryRun: boolean): Promise<void> {
  const categories = await allPages(async cursor => {
    const result: { repository: { discussionCategories: Page<{ id: string; slug: string }> } } = await octokit.graphql(`query Categories($owner: String!, $repo: String!, $cursor: String) {
      repository(owner: $owner, name: $repo) { discussionCategories(first: 100, after: $cursor) { nodes { id slug } pageInfo { hasNextPage endCursor } } }
    }`, { owner, repo, cursor })
    return result.repository.discussionCategories
  })
  const category = categories.find(item => item.slug === 'proposals')
  if (!category) {
    core.info('No proposals discussion category found; skipping proposals')
    return
  }
  const discussions = await allPages(async cursor => {
    const result: { repository: { discussions: Page<Discussion> } } = await octokit.graphql(`query Proposals($owner: String!, $repo: String!, $category: ID!, $cursor: String) {
      repository(owner: $owner, name: $repo) { discussions(first: 100, after: $cursor, categoryId: $category) { nodes { id number closed author { login } } pageInfo { hasNextPage endCursor } } }
    }`, { owner, repo, category: category.id, cursor })
    return result.repository.discussions
  })
  let reviewLabelId: string | undefined
  for (const discussion of discussions) {
    const labels = await allPages(async cursor => {
      const result: { node: { labels: Page<Label> } } = await octokit.graphql(`query ProposalLabels($id: ID!, $cursor: String) {
        node(id: $id) { ... on Discussion { labels(first: 100, after: $cursor) { nodes { id name } pageInfo { hasNextPage endCursor } } } }
      }`, { id: discussion.id, cursor })
      return result.node.labels
    })
    if (discussion.closed) {
      if (!labels.length) continue
      if (dryRun) core.notice(`[dry-run] CLOSED proposal #${discussion.number}: remove labels: ${labels.map(label => label.name).join(', ')}`)
      else {
        await octokit.graphql(`mutation RemoveProposalLabels($id: ID!, $labels: [ID!]!) { removeLabelsFromLabelable(input: { labelableId: $id, labelIds: $labels }) { clientMutationId } }`, { id: discussion.id, labels: labels.map(label => label.id) })
        core.info(`Removed labels from closed proposal #${discussion.number}`)
      }
      continue
    }
    if (labels.some(label => label.name.toLowerCase() === reviewLabel.toLowerCase())) continue
    const comments = await allPages(async cursor => {
      const result: { node: { comments: Page<Comment> } } = await octokit.graphql(`query ProposalComments($id: ID!, $cursor: String) {
        node(id: $id) { ... on Discussion { comments(first: 100, after: $cursor) { nodes { id author { login } authorAssociation } pageInfo { hasNextPage endCursor } } } }
      }`, { id: discussion.id, cursor })
      return result.node.comments
    })
    const author = discussion.author?.login ?? null
    let reviewed = comments.some(comment => isMaintainerComment(comment, author))
    for (const comment of comments) {
      if (reviewed) break
      const replies = await allPages(async cursor => {
        const result: { node: { replies: Page<Comment> } } = await octokit.graphql(`query ProposalReplies($id: ID!, $cursor: String) {
          node(id: $id) { ... on DiscussionComment { replies(first: 100, after: $cursor) { nodes { id author { login } authorAssociation } pageInfo { hasNextPage endCursor } } } }
        }`, { id: comment.id, cursor })
        return result.node.replies
      })
      reviewed = replies.some(reply => isMaintainerComment(reply, author))
    }
    if (!reviewed) continue
    if (dryRun) {
      core.notice(`[dry-run] REVIEW proposal #${discussion.number}: add label "${reviewLabel}"`)
      continue
    }
    if (!reviewLabelId) {
      const result: { repository: { label: Label | null } } = await octokit.graphql(`query ReviewLabel($owner: String!, $repo: String!, $name: String!) { repository(owner: $owner, name: $repo) { label(name: $name) { id name } } }`, { owner, repo, name: reviewLabel })
      if (!result.repository.label) throw new Error(`Review label "${reviewLabel}" does not exist`)
      reviewLabelId = result.repository.label.id
    }
    await octokit.graphql(`mutation AddProposalLabel($id: ID!, $labels: [ID!]!) { addLabelsToLabelable(input: { labelableId: $id, labelIds: $labels }) { clientMutationId } }`, { id: discussion.id, labels: [reviewLabelId] })
    core.info(`Added review label to proposal #${discussion.number}`)
  }
}
