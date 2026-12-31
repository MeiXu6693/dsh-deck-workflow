import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { apply, name, inject } from '../lib/index.js'

test('package and Cordis mount agree', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  const patch = readFileSync(new URL('../' + pkg.dsh.bundle.patch, import.meta.url), 'utf8')
  assert.equal(name, pkg.name)
  assert.ok(patch.includes('name: ' + name + '\n'))
  assert.ok(patch.includes('inject: [' + inject.join(', ') + ']'))
  apply({}, { enabled: false })
})

test('one lazy skill for main sessions, withdrawn on unload', async () => {
  const control = new AbortController()
  const providers = []
  apply({
    skills: { registerProvider: factory => providers.push(factory(control)) },
    deckPhoneBridge: { workflowScope: () => 'local' },
    get() {}, on() {}, effect() {}, tools: { include() {} },
  })
  assert.equal(providers.length, 1)
  const [provider] = providers
  const main = { scope: { session: { id: 'main' } } }
  const entries = await provider.list(main)
  assert.equal(entries.length, 1)
  const [entry] = entries
  assert.equal(entry.name, 'android-workflow')
  assert.equal(entry.content, undefined)
  assert.match((await provider.get(entry, main)).content, /computer-use/)
  assert.equal(await provider.get({ locator: 'other' }, main), undefined)
  for (const options of [{}, { scope: { session: { id: 'child', header: { origin: 'subagent' } } } },
    { ...main, signal: AbortSignal.abort() }]) {
    assert.deepEqual(await provider.list(options), [])
    assert.equal(await provider.get(entry, options), undefined)
  }
  control.abort()
  assert.deepEqual(await provider.list(main), [])
  assert.equal(await provider.get(entry, main), undefined)
})
