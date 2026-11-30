const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const Module = require('node:module')
const ts = require('typescript')

const filename = resolve('actions/proposal-guard/src/proposals.ts')
const source = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
const loaded = new Module(filename, module)
loaded.filename = filename
loaded.paths = module.paths
loaded._compile(source, filename)
const { linkedProposals, hasQualifyingProposal } = loaded.exports
const page = (nodes, cursor = null) => ({ nodes, pageInfo: { hasNextPage: !!cursor, endCursor: cursor } })
const url = n => `https://github.com/owner/repo/discussions/${n}`

test('extracts only same-repository discussion links and deduplicates them', () => {
  assert.deepEqual(linkedProposals([`${url(1)}#comment and ${url(1)} ${url(2)}) https://github.com/other/repo/discussions/3 ${url(4)}evil`], 'OWNER', 'repo'), [1, 2])
})

test('requires a matching proposal with a comment from another member, including paginated replies', async () => {
  const graphql = async (query, vars) => {
    if (query.includes('LinkedProposal')) return { repository: { discussion: vars.number === 1 ? { id: 'wrong', category: { slug: 'proposals' }, author: { login: 'other' } } : { id: 'right', category: { slug: 'proposals' }, author: { login: 'AUTHOR' } } } }
    if (query.includes('GuardProposalComments')) return { node: { comments: vars.cursor ? page([{ id: 'c2', author: { login: 'author' }, authorAssociation: 'OWNER' }]) : page([{ id: 'c1', author: { login: 'visitor' }, authorAssociation: 'NONE' }], 'next') } }
    if (query.includes('GuardProposalReplies')) return { node: { replies: vars.id === 'c2' && vars.cursor ? page([{ id: 'r', author: { login: 'member' }, authorAssociation: 'MEMBER' }]) : page([], vars.id === 'c2' ? 'next' : null) } }
    throw new Error(query)
  }
  assert.equal(await hasQualifyingProposal({ graphql }, 'owner', 'repo', 'author', [`${url(1)} ${url(2)}`]), true)
  assert.equal(await hasQualifyingProposal({ graphql }, 'owner', 'repo', 'author', [url(1)]), false)
  assert.equal(await hasQualifyingProposal({ graphql }, 'owner', 'repo', undefined, [url(2)]), false)
})

test('rejects non-proposals and author-only comments and propagates API failures', async () => {
  const graphql = async (query, vars) => {
    if (query.includes('LinkedProposal')) return { repository: { discussion: { id: 'd', category: { slug: vars.number === 1 ? 'general' : 'proposals' }, author: { login: 'author' } } } }
    if (query.includes('GuardProposalComments')) return { node: { comments: page([{ id: 'c', author: { login: 'AUTHOR' }, authorAssociation: 'MEMBER' }]) } }
    if (query.includes('GuardProposalReplies')) return { node: { replies: page([]) } }
  }
  assert.equal(await hasQualifyingProposal({ graphql }, 'owner', 'repo', 'author', [`${url(1)} ${url(2)}`]), false)
  await assert.rejects(hasQualifyingProposal({ graphql: async () => { throw new Error('API failure') } }, 'owner', 'repo', 'author', [url(2)]), /API failure/)
})
