import { randomUUID } from 'node:crypto'
import { record, problem } from './plan.js'
import { summary } from './store.js'

// DSH's exact /api routes are owner-only. They manage plans, never run phone actions.
export function registerSettings(ctx, storeFor, busy, canRun) {
  const ids = new WeakMap()
  function handle(input) {
    if (!record(input) || typeof input.sessionId !== 'string') throw problem('invalid_arguments')
    const { action, app, name, revision } = input
    const scope = ctx.deckPhoneBridge.workflowScope?.(input.sessionId)
    const store = storeFor(scope)
    if (!store) throw problem('unavailable')
    if (!ids.has(store)) ids.set(store, randomUUID())
    const id = ids.get(store)
    if (action === 'list') return { id, items: store.list(), canRun: canRun(), temporary: scope !== 'local' }
    if (input.id !== id) throw problem('scope_changed')
    if (!revision || typeof app !== 'string' || typeof name !== 'string') throw problem('invalid_arguments')
    const plan = store.get(app, name)
    if (plan.name !== name || summary(plan).revision !== revision) throw problem('revision_conflict')
    if (action === 'read') return { plan, canRun: canRun() }
    if (action === 'favorite') store.favorite(app, name, revision, input.favorite)
    else if (busy(scope, plan)) throw problem('busy')
    else if (action === 'delete') store.remove(app, name, revision)
    else if (action === 'update' && input.plan?.app === app) store.save(input.plan, revision, name)
    else throw problem('invalid_arguments')
    return { items: store.list() }
  }
  ctx.inject?.(['connection'], scope => {
    scope.connection.fetch?.register({
      path: '/api/deck.workflows', methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        const reply = data => Response.json(data, { headers: { 'cache-control': 'no-store' } })
        if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '')) {
          return new Response(null, { status: 415 })
        }
        try {
          const body = await request.text()
          if (body.length > 100000) throw problem('invalid_arguments')
          return reply(handle(JSON.parse(body)))
        } catch (error) {
          return reply({ error: error.code || 'invalid_request' })
        }
      },
    })
  })
}
