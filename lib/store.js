import { isDeepStrictEqual } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { problem, validatePlan } from './plan.js'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const labels = plan => [plan.name, ...(plan.aliases ?? [])]
export const summary = plan => ({
  app: plan.app, name: plan.name, aliases: plan.aliases ?? [], params: validatePlan(plan), revision: digest(plan),
})

// One private profile library. Only the name index is searched by the agent, never the page history.
export function library(dir) {
  const file = dir && join(dir, 'android-workflows.json')
  let memory = []
  function read() {
    if (!file) return memory
    if (!existsSync(file)) return []
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (data.version !== 1 || !Array.isArray(data.plans)) throw problem('unsupported_library')
    for (const plan of data.plans) validatePlan(plan)
    return data.plans
  }
  function write(plans) {
    if (!file) { memory = structuredClone(plans); return }
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temp = file + '.' + randomUUID()
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, plans }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      renameSync(temp, file)
    } finally {
      if (existsSync(temp)) unlinkSync(temp)
    }
  }
  return {
    match(plan) {
      const names = new Set(labels(plan))
      const match = read().find(p => p.app === plan.app &&
        (labels(p).some(label => names.has(label)) || isDeepStrictEqual(p.steps, plan.steps)))
      return match && summary(match)
    },
    find(app, query = '') {
      return read().filter(p => (!app || p.app === app) && labels(p).some(s => s.includes(query))).map(summary)
    },
    get(app, name) {
      const plan = read().find(p => p.app === app && labels(p).includes(name))
      if (!plan) throw problem('not_found')
      return structuredClone(plan)
    },
    save(plan, revision) {
      const result = summary(plan)
      const plans = read()
      const old = plans.find(p => p.app === plan.app && p.name === plan.name)
      if ((old && digest(old)) !== revision) throw problem('revision_conflict')
      const names = new Set(labels(plan))
      if (plans.some(p => p !== old && p.app === plan.app && labels(p).some(s => names.has(s)))) {
        throw problem('alias_conflict')
      }
      write([...plans.filter(p => p !== old), plan])
      return result
    },
    remove(app, name, revision) {
      const plans = read()
      const old = plans.find(p => p.app === app && p.name === name)
      if (!old || digest(old) !== revision) throw problem('revision_conflict')
      write(plans.filter(p => p !== old))
    },
  }
}
