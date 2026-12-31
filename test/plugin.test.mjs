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

test('settings only manage the current library and cannot execute or replay stale changes', async () => {
  const { registerSettings } = await import('../lib/settings.js')
  const { library } = await import('../lib/store.js')
  const store = library()
  const plan = { app: 'android:0:example.shop', name: '签到', steps: [{ op: 'click', text: '签到' }] }
  const item = store.save(plan)
  let route
  let current = store
  registerSettings({
    inject(_, callback) { callback({ connection: { fetch: { register(spec) { route = spec } } } }) },
    deckPhoneBridge: { workflowScope: id => id === 'one' && current },
  }, scope => scope, () => false)
  assert.deepEqual(route.methods, ['POST'])
  const send = async (action, opts) => (await route.fetch(new Request('https://example.org' + route.path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'one', action, ...opts }),
  }))).json()
  const { id, items } = await send('list')
  assert.equal(items[0].name, plan.name)
  assert.equal(items[0].steps, undefined)
  assert.equal((await send('run', { id, ...item })).error, 'invalid_arguments')
  assert.equal((await send('favorite', { id, ...item, favorite: true })).items[0].favorite, true)
  assert.deepEqual((await send('read', { id, ...item })).plan, plan)
  const updated = await send('update', { id, ...item, plan: { ...plan, steps: [{ op: 'back' }] } })
  assert.equal((await send('delete', { id, ...item })).error, 'revision_conflict')
  current = library()
  assert.equal((await send('delete', { id, ...updated.items[0] })).error, 'scope_changed')
  current = store
  assert.deepEqual((await send('delete', { id, ...updated.items[0] })).items, [])
  assert.equal((await send('list', { sessionId: 'other' })).error, 'unavailable')
})
