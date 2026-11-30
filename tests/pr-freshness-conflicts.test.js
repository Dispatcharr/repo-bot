const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { execFileSync } = require('node:child_process')
const Module = require('node:module')
const ts = require('typescript')

const filename = resolve('actions/pr-freshness/src/conflicts.ts')
const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText
const loaded = new Module(filename, module)
loaded.filename = filename
loaded.paths = module.paths
loaded._compile(compiled, filename)
const { conflictPaths, matchesPattern, parseConflictPaths } = loaded.exports

test('parses conflict paths safely and matches nested markdown', () => {
  assert.deepEqual(parseConflictPaths(`${'a'.repeat(40)}\0CHANGELOG.md\0src/app.ts\0\0message\0`), ['CHANGELOG.md', 'src/app.ts'])
  assert.throws(() => parseConflictPaths('bad output'), /Unexpected/)
  assert.throws(() => parseConflictPaths(`${'a'.repeat(40)}\0path`), /Incomplete/)
  assert.equal(matchesPattern('docs/CHANGELOG.md', '*.md'), true)
  assert.equal(matchesPattern('src/app.ts', '*.md'), false)
})

for (const mixed of [false, true]) {
  test(`detects actual conflict paths with ${mixed ? 'mixed code and markdown conflicts' : 'markdown conflict and nonconflicting code changes'}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'freshness-conflicts-test-'))
    const repo = join(root, 'org', 'sample.git')
    mkdirSync(repo, { recursive: true })
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    try {
      git('init', '-b', 'main')
      git('config', 'user.name', 'Test')
      git('config', 'user.email', 'test@example.com')
      git('config', 'uploadpack.allowFilter', 'true')
      writeFileSync(join(repo, 'CHANGELOG.md'), 'original\n')
      writeFileSync(join(repo, 'app.ts'), 'original\n')
      git('add', '.')
      git('commit', '-m', 'initial')
      git('checkout', '-b', 'feature')
      writeFileSync(join(repo, 'CHANGELOG.md'), 'feature\n')
      writeFileSync(join(repo, 'app.ts'), 'feature\n')
      git('commit', '-am', 'feature')
      const headSha = git('rev-parse', 'HEAD')
      git('update-ref', 'refs/pull/1/head', headSha)
      git('checkout', 'main')
      writeFileSync(join(repo, 'CHANGELOG.md'), 'base\n')
      if (mixed) writeFileSync(join(repo, 'app.ts'), 'base\n')
      git('commit', '-am', 'base')
      const baseSha = git('rev-parse', 'HEAD')
      const input = { serverUrl: `file://${root}`, owner: 'org', repo: 'sample', number: 1, baseRef: 'main', headSha, token: 'test-token' }
      const paths = await conflictPaths(input)
      assert.deepEqual(new Set(paths), new Set(mixed ? ['CHANGELOG.md', 'app.ts'] : ['CHANGELOG.md']))
      assert.equal(paths.some(path => !matchesPattern(path, '*.md')), mixed)
      await assert.rejects(conflictPaths({ ...input, headSha: baseSha }), /head changed/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}
