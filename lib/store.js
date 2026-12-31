import { isDeepStrictEqual } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inspectPlan, problem, validatePlan } from './plan.js'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const labels = plan => [plan.name, ...(plan.aliases ?? [])]
export const summary = plan => ({
  app: plan.app, name: plan.name, aliases: plan.aliases ?? [], ...inspectPlan(plan), revision: digest(plan),
})

// One private profile library. Only the name index is searched by the agent, never the page history.
export function library(dir) {
  const file = dir && join(dir, 'android-workflows.json')
  const key = plan => JSON.stringify([plan.app, plan.name])
  let memory = { version: 1, plans: [], favorites: [] }
  function read() {
    if (!file) return memory
    if (!existsSync(file)) return { version: 1, plans: [], favorites: [] }
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (data.version !== 1 || !Array.isArray(data.plans)) throw problem('unsupported_library')
    for (const plan of data.plans) validatePlan(plan)
    if (data.favorites === undefined) data.favorites = []
    if (!Array.isArray(data.favorites)) throw problem('unsupported_library')
    return data
  }
  function write(data) {
    if (!file) { memory = structuredClone(data); return }
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temp = file + '.' + randomUUID()
    try {
      writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      renameSync(temp, file)
    } finally {
      if (existsSync(temp)) unlinkSync(temp)
    }
  }
  return {
    match(plan) {
      const names = new Set(labels(plan))
      const match = read().plans.find(p => p.app === plan.app &&
        (labels(p).some(label => names.has(label)) || isDeepStrictEqual(p.steps, plan.steps)))
      return match && summary(match)
    },
    find(app, query = '') {
      return read().plans.filter(p => labels(p).some(s => s.includes(query))).map(summary)
        .filter(item => !app || item.apps.includes(app))
    },
    get(app, name) {
      const plan = read().plans.find(p => p.app === app && labels(p).includes(name))
      if (!plan) throw problem('not_found')
      return structuredClone(plan)
    },
    list() {
      const { plans, favorites } = read()
      const starred = new Set(favorites)
      return plans.map(plan => ({ ...summary(plan), favorite: starred.has(key(plan)) }))
    },
    favorite(app, name, revision, value) {
      const data = read()
      const plan = data.plans.find(p => p.app === app && p.name === name)
      if (!plan || digest(plan) !== revision) throw problem('revision_conflict')
      if (typeof value !== 'boolean') throw problem('invalid_arguments')
      data.favorites = data.favorites.filter(k => k !== key(plan))
      if (value) data.favorites.push(key(plan))
      write(data)
    },
    save(plan, revision, previousName = plan.name) {
      const result = summary(plan)
      const data = read()
      const { plans } = data
      const old = plans.find(p => p.app === plan.app && p.name === previousName)
      if ((old && digest(old)) !== revision) throw problem('revision_conflict')
      const names = new Set(labels(plan))
      if (plans.some(p => p !== old && p.app === plan.app && labels(p).some(s => names.has(s)))) {
        throw problem('alias_conflict')
      }
      data.plans = [...plans.filter(p => p !== old), plan]
      if (old) data.favorites = data.favorites.map(k => k === key(old) ? key(plan) : k)
      write(data)
      return result
    },
    remove(app, name, revision) {
      const data = read()
      const { plans } = data
      const old = plans.find(p => p.app === app && p.name === name)
      if (!old || digest(old) !== revision) throw problem('revision_conflict')
      data.plans = plans.filter(p => p !== old)
      data.favorites = data.favorites.filter(k => k !== key(old))
      write(data)
    },
  }
}
