const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const Module = require('node:module')
const ts = require('typescript')

const filename = resolve('actions/proposal-guard/src/test-paths.ts')
const source = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
const loaded = new Module(filename, module)
loaded.filename = filename
loaded._compile(source, filename)
const { isTestPath } = loaded.exports

test('excludes Dispatcharr Python and frontend tests and fixtures', () => {
  for (const path of [
    'tests/test_websocket_utils.py', 'core/tests/test_core.py', 'apps/accounts/tests/test_accounts.py',
    'apps/proxy/live_proxy/tests/test_hls_views.py', 'apps/epg/tests/fixtures/test_epg.xml',
    'frontend/src/__tests__/apiChannelsRequest.test.js',
    'frontend/src/components/forms/__tests__/Channel.test.jsx', 'frontend/src/test/setupTests.js',
  ]) assert.equal(isTestPath(path), true, path)
})

test('does not exclude production code or unrelated tests', () => {
  for (const path of [
    'apps/accounts/views.py', 'apps/accounts/tests.py', 'apps/tests_helper.py', 'core/views.py',
    'frontend/src/components/forms/Channel.jsx', 'frontend/src/testUtils.js',
    'frontend/src/components/__tests_helpers__/helper.js', 'docker/tests/test-puid-pgid.sh',
    'dispatcharr/test_runner.py',
  ]) assert.equal(isTestPath(path), false, path)
})
