const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const Module = require('node:module')
const ts = require('typescript')

const filename = resolve('actions/pr-intake/src/discussions.ts')
const source = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
const loaded = new Module(filename, module)
loaded.filename = filename
loaded.paths = module.paths
// The summary module only supplies logging in these tests.
loaded.require = name => name === '../../shared/src/summary' ? { info() {}, notice() {} } : require(name)
loaded._compile(source, filename)
const { scanProposals, isMaintainerComment } = loaded.exports
const page = (nodes, cursor = null) => ({ nodes, pageInfo: { hasNextPage: !!cursor, endCursor: cursor } })

test('only other maintainers count, case insensitively', () => {
  const comment = (login, authorAssociation) => ({ author: login ? { login } : null, authorAssociation })
  assert.equal(isMaintainerComment(comment('Author', 'OWNER'), 'author'), false)
  assert.equal(isMaintainerComment(comment('other', 'CONTRIBUTOR'), 'author'), false)
  assert.equal(isMaintainerComment(comment(null, 'MEMBER'), 'author'), false)
  assert.equal(isMaintainerComment(comment('other', 'MEMBER'), 'author'), true)
})

test('scans paginated proposals, labels, comments and replies, and cleans closed proposals', async () => {
  const mutations = []
  const octokit = { graphql: async (query, vars) => {
    if (query.includes('query Categories')) return { repository: { discussionCategories: page([{ id: 'cat', slug: 'proposals' }]) } }
    if (query.includes('query Proposals')) return { repository: { discussions: vars.cursor ? page([{ id: 'closed', number: 2, closed: true }]) : page([{ id: 'open', number: 1, closed: false, author: { login: 'author' } }], 'next') } }
    if (query.includes('query ProposalLabels')) return { node: { labels: vars.id === 'open' ? page([{ id: 'triage', name: 'Triage' }]) : vars.cursor ? page([{ id: 'two', name: 'two' }]) : page([{ id: 'one', name: 'one' }], 'next') } }
    if (query.includes('query ProposalComments')) return { node: { comments: vars.cursor ? page([{ id: 'comment2', author: { login: 'author' }, authorAssociation: 'MEMBER' }]) : page([{ id: 'comment1', author: { login: 'user' }, authorAssociation: 'NONE' }], 'next') } }
    if (query.includes('query ProposalReplies')) return { node: { replies: vars.id === 'comment1' && vars.cursor ? page([{ author: { login: 'maintainer' }, authorAssociation: 'MEMBER' }]) : page([], vars.id === 'comment1' ? 'next' : null) } }
    if (query.includes('query ReviewLabel')) return { repository: { label: { id: 'review', name: 'In Review' } } }
    if (query.includes('mutation')) { mutations.push(vars); return {} }
    throw new Error(query)
  } }
  await scanProposals(octokit, 'owner', 'repo', 'In Review', false)
  assert.deepEqual(mutations, [{ id: 'open', labels: ['review'] }, { id: 'closed', labels: ['one', 'two'] }])
  mutations.length = 0
  await scanProposals(octokit, 'owner', 'repo', 'In Review', true)
  assert.deepEqual(mutations, [])
})
