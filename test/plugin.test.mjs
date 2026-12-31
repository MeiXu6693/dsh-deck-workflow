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
    computerUse: { providerName: 'dsh-cua' },
    inject(keys, use) { if (keys.includes('cuaEnabled')) use(this) },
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
  }, scope => scope, () => false, () => true)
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
  const other = 'android:10:example.shop'
  const revised = { ...plan, steps: [{ op: 'open', app: other }, { op: 'back' }] }
  const invalid = { ...plan, steps: [{ op: 'open', app: 'example.shop' }] }
  assert.equal((await send('update', { id, ...item, plan: invalid })).error, 'invalid_plan')
  assert.equal((await send('update', { id, ...item, plan: { ...revised, app: other } })).error, 'invalid_arguments')
  const updated = await send('update', { id, ...item, plan: revised })
  assert.deepEqual(updated.items[0].apps, [plan.app, other])
  assert.equal(updated.items[0].favorite, true)
  assert.deepEqual((await send('read', { id, ...updated.items[0] })).plan, revised)
  assert.equal((await send('delete', { id, ...item })).error, 'revision_conflict')
  current = library()
  assert.equal((await send('delete', { id, ...updated.items[0] })).error, 'scope_changed')
  current = store
  assert.deepEqual((await send('delete', { id, ...updated.items[0] })).items, [])
  assert.equal((await send('list', { sessionId: 'other' })).error, 'unavailable')
})

test('the library survives Computer Use cycles, while old tools and skills stay withdrawn', async () => {
  let activate, route, tools, skill
  const connection = { signal: new AbortController().signal }
  const agent = { session: { id: 'main' } }
  const root = {
    get() {},
    deckPhoneBridge: { workflowScope: () => connection },
    inject(keys, fn) {
      if (keys.includes('connection')) fn({ connection: { fetch: { register(spec) { route = spec } } } })
      else {
        assert.ok(keys.includes('cuaEnabled') && keys.includes('computerUse'))
        activate = () => {
          let stop
          const scope = {
            ...root, computerUse: { providerName: 'dsh-cua' },
            on(name, listener) {
              if (name === 'session/event') listener(agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
            },
            effect(fn) { stop = fn() },
            skills: { registerProvider(factory) { skill = factory(new AbortController()) } },
            tools: { include(registry) { tools = registry } },
          }
          fn(scope)
          return stop
        }
      }
    },
  }
  apply(root)
  const send = async (action, opts) => (await route.fetch(new Request('https://example.org' + route.path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'main', action, ...opts }),
  }))).json()
  assert.equal((await send('list')).canRun, false)
  assert.equal(tools, undefined)
  const stop = activate()
  const tool = tools.get('android_workflow', agent)
  const plan = { app: 'android:0:example.shop', name: '签到', steps: [{ op: 'back' }] }
  const exec = { agent, signal: new AbortController().signal }
  await tool.execute({ action: 'save', plan }, exec)
  const { id, items: [item], canRun } = await send('list')
  assert.equal(canRun, true)
  const old = tools
  stop()
  assert.equal((await send('read', { id, ...item })).canRun, false)
  assert.equal((await send('favorite', { id, ...item, favorite: true })).items[0].favorite, true)
  const updated = await send('update', { id, ...item, plan: { ...plan, name: '新签到' } })
  assert.equal(updated.items[0].name, '新签到')
  assert.deepEqual(old.getAll(agent), [])
  assert.deepEqual(await skill.list({ scope: agent }), [])
  assert.equal((await tool.execute({ action: 'find' }, exec)).reason, 'interactive_phone_required')
  const stopAgain = activate()
  assert.equal((await send('list')).canRun, true)
  assert.equal(tools.getAll(agent).length, 1)
  assert.deepEqual(old.getAll(agent), [])
  stopAgain()
  assert.deepEqual((await send('delete', { id, ...updated.items[0] })).items, [])
})
