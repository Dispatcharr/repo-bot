import * as github from '@actions/github'

type Octokit = ReturnType<typeof github.getOctokit>
type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
type Comment = { id: string; author: { login: string } | null; authorAssociation: string }
const associations = new Set(['COLLABORATOR', 'MEMBER', 'OWNER'])

export function linkedProposals(texts: string[], owner: string, repo: string): number[] {
  const numbers = new Set<number>()
  const pattern = /https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/discussions\/(\d+)(?=$|[/?#\s<>)\],.])/gi
  for (const text of texts) {
    for (const match of text.matchAll(pattern)) {
      if (match[1].toLowerCase() === owner.toLowerCase() && match[2].toLowerCase() === repo.toLowerCase()) {
        const number = Number(match[3])
        if (Number.isSafeInteger(number) && number > 0) numbers.add(number)
      }
    }
  }
  return [...numbers]
}

function isMemberComment(comment: Comment, author: string): boolean {
  return !!comment.author?.login && comment.author.login.toLowerCase() !== author.toLowerCase() && associations.has(comment.authorAssociation)
}

async function somePage<T>(fetch: (cursor: string | null) => Promise<Page<T>>, predicate: (node: T) => Promise<boolean>): Promise<boolean> {
  let cursor: string | null = null
  for (;;) {
    const page = await fetch(cursor)
    for (const node of page.nodes) if (await predicate(node)) return true
    if (!page.pageInfo.hasNextPage) return false
    if (!page.pageInfo.endCursor || page.pageInfo.endCursor === cursor) throw new Error('Invalid discussion pagination cursor')
    cursor = page.pageInfo.endCursor
  }
}

export async function hasQualifyingProposal(octokit: Octokit, owner: string, repo: string, author: string | undefined, texts: string[]): Promise<boolean> {
  if (!author) return false
  for (const number of linkedProposals(texts, owner, repo)) {
    const result: { repository: { discussion: { id: string; author: { login: string } | null; category: { slug: string } } | null } } = await octokit.graphql(`query LinkedProposal($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) { discussion(number: $number) { id author { login } category { slug } } }
    }`, { owner, repo, number })
    const proposal = result.repository.discussion
    if (!proposal || proposal.category.slug !== 'proposals' || proposal.author?.login.toLowerCase() !== author.toLowerCase()) continue
    const reviewed = await somePage(async cursor => {
      const data: { node: { comments: Page<Comment> } } = await octokit.graphql(`query GuardProposalComments($id: ID!, $cursor: String) {
        node(id: $id) { ... on Discussion { comments(first: 100, after: $cursor) { nodes { id author { login } authorAssociation } pageInfo { hasNextPage endCursor } } } }
      }`, { id: proposal.id, cursor })
      return data.node.comments
    }, async comment => {
      if (isMemberComment(comment, author)) return true
      return somePage(async cursor => {
        const data: { node: { replies: Page<Comment> } } = await octokit.graphql(`query GuardProposalReplies($id: ID!, $cursor: String) {
          node(id: $id) { ... on DiscussionComment { replies(first: 100, after: $cursor) { nodes { id author { login } authorAssociation } pageInfo { hasNextPage endCursor } } } }
        }`, { id: comment.id, cursor })
        return data.node.replies
      }, async reply => isMemberComment(reply, author))
    })
    if (reviewed) return true
  }
  return false
}
