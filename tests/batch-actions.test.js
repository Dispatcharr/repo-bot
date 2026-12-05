const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve, dirname } = require('node:path')
const Module = require('node:module')
const ts = require('typescript')

async function invoke(action, { event = 'schedule', payload = {}, inputs = {}, items = [], comments = [], failItem, collaboratorError } = {}) {
  const calls = []
  const failures = []
  const logs = []
  let completion
  const core = {
    getInput: name => inputs[name] || '',
    getBooleanInput: name => inputs[name] === 'true',
    info: message => logs.push(message),
    setFailed: message => failures.push(message),
    setDryRun() {},
    runWithSummary: (_, run) => { completion = run(); return completion },
  }
  const endpoint = name => Object.assign(async args => {
    calls.push([name, args])
    if (failItem !== undefined && (args.issue_number === failItem || args.pull_number === failItem)) throw new Error('API failure')
    return { data: {} }
  }, { endpointName: name })
  const client = {
    rest: {
      issues: Object.fromEntries(['listForRepo', 'listComments', 'createComment', 'updateComment', 'deleteComment', 'update', 'lock'].map(name => [name, endpoint(`issues.${name}`)])),
      pulls: Object.fromEntries(['list', 'update'].map(name => [name, endpoint(`pulls.${name}`)])),
      repos: { checkCollaborator: async args => {
        calls.push(['collaborator', args])
        if (collaboratorError) throw Object.assign(new Error('permission check failed'), { status: collaboratorError })
        if (args.username !== 'member') throw Object.assign(new Error('not collaborator'), { status: 404 })
      } },
    },
    paginate: async (method, args) => {
      calls.push([`paginate:${method.endpointName}`, args])
      if (failItem !== undefined && args.issue_number === failItem) throw new Error('API failure')
      return method.endpointName === 'issues.listComments' ? comments : items
    },
    graphql: async (query, args) => { calls.push(['graphql', args]); return {} },
  }
  const github = { context: { eventName: event, payload, repo: { owner: 'org', repo: 'repo' } }, getOctokit: () => client }
  const cache = new Map()
  function load(filename) {
    filename = resolve(filename)
    if (cache.has(filename)) return cache.get(filename).exports
    const loaded = new Module(filename, module)
    loaded.filename = filename
    loaded.paths = module.paths
    cache.set(filename, loaded)
    loaded.require = name => {
      if (name.endsWith('/summary')) return core
      if (name === '@actions/github') return github
      return name.startsWith('.') ? load(resolve(dirname(filename), `${name}.ts`)) : require(name)
    }
    const source = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText
    loaded._compile(source, filename)
    return loaded.exports
  }
  load(`actions/${action}/src/index.ts`)
  await completion
  return { calls, failures, logs }
}

const pr = (number = 1, extra = {}) => ({ number, user: { login: 'author' }, body: '', labels: [], base: { ref: 'wrong' }, ...extra })
const botComment = (body, extra = {}) => ({ id: 10, node_id: 'comment-node', body, user: { type: 'Bot', login: 'bot' }, ...extra })
const writes = result => result.calls.filter(([name]) => !name.startsWith('paginate:') && name !== 'collaborator')

for (const event of ['schedule', 'workflow_dispatch']) {
  test(`branch guard scans on ${event} and reuses warning comments`, async () => {
    const first = await invoke('branch-guard', { event, inputs: { 'allowed-targets': 'main' }, items: [pr()] })
    const body = writes(first)[0][1].body
    assert.match(body, /repo-bot:branch-guard/)
    const second = await invoke('branch-guard', { event, inputs: { 'allowed-targets': 'main' }, items: [pr()], comments: [botComment(body)] })
    assert.deepEqual(writes(second), [])
    const fixed = await invoke('branch-guard', { event, inputs: { 'allowed-targets': 'main' }, items: [pr(1, { base: { ref: 'main' } })], comments: [botComment(body)] })
    assert.equal(writes(fixed)[0][0], 'issues.deleteComment')
  })

  test(`template enforcer scans PRs on ${event} and resolves compliance markers`, async () => {
    const inputs = { 'event-type': 'pull_request', 'required-markers': '### Testing', enforcement: 'comment-only', 'compliance-marker': 'compliance' }
    const first = await invoke('template-enforcer', { event, inputs, items: [pr()] })
    assert.equal(first.calls[0][0], 'paginate:pulls.list')
    const body = writes(first)[0][1].body
    assert.match(body, /<!-- compliance -->/)
    const second = await invoke('template-enforcer', { event, inputs, items: [pr()], comments: [botComment(body)] })
    assert.deepEqual(writes(second), [])
    const fixed = await invoke('template-enforcer', { event, inputs, items: [pr(1, { body: '### Testing' })], comments: [botComment(body)] })
    assert.equal(writes(fixed)[0][0], 'issues.deleteComment')
  })
}

test('template issue-only scan excludes PRs and closes/locks issues', async () => {
  const result = await invoke('template-enforcer', {
    inputs: { 'event-type': 'issue', 'required-labels': 'Bug', enforcement: 'close-and-lock' },
    items: [pr(), pr(2, { pull_request: {} })],
  })
  assert.deepEqual(writes(result).map(([name]) => name), ['issues.createComment', 'issues.update', 'issues.lock'])
  assert.equal(writes(result)[1][1].issue_number, 1)
})

test('template any scan closes PRs through the pull request endpoint', async () => {
  const result = await invoke('template-enforcer', {
    inputs: { 'required-markers': 'missing' }, items: [pr(2, { pull_request: {} })],
  })
  assert.equal(writes(result)[1][0], 'pulls.update')
})

test('all three actions honor dry-run without mutations', async () => {
  for (const action of ['template-enforcer', 'branch-guard', 'comment-collapse']) {
    const result = await invoke(action, {
      inputs: { 'dry-run': 'true', 'required-markers': 'missing', 'allowed-targets': 'main', enforcement: 'close-and-lock' },
      items: [pr()], comments: [botComment('old')],
    })
    assert.deepEqual(writes(result), [], action)
    assert.ok(result.logs.some(log => log.includes('[dry-run]')), action)
    assert.deepEqual(result.failures, [], action)
  }
})

test('batch errors do not prevent later items from being enforced', async () => {
  for (const action of ['template-enforcer', 'branch-guard', 'comment-collapse']) {
    const result = await invoke(action, {
      inputs: { 'required-markers': 'missing', 'allowed-targets': 'main' }, items: [pr(), pr(2)],
      comments: [botComment('old')], failItem: 1,
    })
    assert.equal(result.failures.length, 1, action)
    assert.ok(writes(result).length > 0, action)
  }
})

test('batch collaborator bypass uses each item author', async () => {
  for (const action of ['template-enforcer', 'branch-guard', 'comment-collapse']) {
    const result = await invoke(action, {
      inputs: { 'bypass-for-members': 'true', 'required-markers': 'missing', 'allowed-targets': 'main' },
      items: [pr(1, { user: { login: 'member' } }), pr(2)], comments: [botComment('old')],
    })
    assert.ok(result.calls.some(([name, args]) => name === 'paginate:issues.listComments' && args.issue_number === 2), action)
    assert.ok(!result.calls.some(([name, args]) => name === 'paginate:issues.listComments' && args.issue_number === 1), action)
  }
})

test('comment collapse paginates comments and respects login and item filters', async () => {
  const result = await invoke('comment-collapse', {
    inputs: { 'event-type': 'issue', mode: 'delete', 'filter-login': 'wanted' },
    items: [pr(), pr(2, { pull_request: {} })],
    comments: [botComment('other'), botComment('wanted', { id: 11, user: { login: 'wanted' } })],
  })
  assert.deepEqual(writes(result), [['issues.deleteComment', { owner: 'org', repo: 'repo', comment_id: 11 }]])
  assert.equal(result.calls.filter(([name]) => name === 'paginate:issues.listComments').length, 1)
})

test('event-triggered behavior remains available for all actions', async () => {
  for (const action of ['template-enforcer', 'branch-guard', 'comment-collapse']) {
    const result = await invoke(action, {
      event: 'pull_request_target', payload: { action: 'opened', pull_request: pr() },
      inputs: { 'required-markers': 'missing', 'allowed-targets': 'main' }, comments: [botComment('old')],
    })
    assert.ok(writes(result).length > 0, action)
    assert.ok(!result.calls.some(([name]) => name === 'paginate:pulls.list' || name === 'paginate:issues.listForRepo'), action)
  }
})

test('branch double-star patterns match multiple path segments', async () => {
  const result = await invoke('branch-guard', {
    inputs: { 'allowed-targets': 'release/**' }, items: [pr(1, { base: { ref: 'release/one/two' } })],
  })
  assert.deepEqual(writes(result), [])
})

test('copied warning markers in human comments are not edited or deleted', async () => {
  const result = await invoke('branch-guard', {
    inputs: { 'allowed-targets': 'main' }, items: [pr(1, { base: { ref: 'main' } })],
    comments: [botComment('<!-- repo-bot:branch-guard -->', { user: { type: 'User' } })],
  })
  assert.deepEqual(writes(result), [])
})

test('member bypass fails safely when permission checks fail', async () => {
  for (const action of ['template-enforcer', 'branch-guard', 'comment-collapse']) {
    const result = await invoke(action, {
      inputs: { 'bypass-for-members': 'true', 'required-markers': 'missing', 'allowed-targets': 'main' },
      items: [pr()], comments: [botComment('old')], collaboratorError: 403,
    })
    assert.equal(result.failures.length, 1, action)
    assert.deepEqual(writes(result), [], action)
  }
})

test('batch loops process more than a page of items and comments', async () => {
  const result = await invoke('comment-collapse', {
    inputs: { mode: 'delete' },
    items: Array.from({ length: 101 }, (_, index) => pr(index + 1)),
    comments: Array.from({ length: 101 }, (_, index) => botComment('old', { id: index + 1 })),
  })
  assert.equal(result.calls.filter(([name]) => name === 'paginate:issues.listComments').length, 101)
  assert.equal(writes(result).length, 101 * 101)
})
