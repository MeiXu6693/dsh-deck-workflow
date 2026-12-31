// Plans contain only data. Window handles, snapshots and user-supplied text inputs are per run.
export function problem(code, field) {
  return Object.assign(new Error(code), { code, field })
}

function check(ok, path) {
  if (!ok) throw problem('invalid_plan', path)
}

export function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fields(value, keys, path) {
  check(record(value), path)
  for (const key of Object.keys(value)) check(keys.includes(key), path + '.' + key)
}

function text(value, path) {
  check(typeof value === 'string' && value.trim() === value && value.length > 0 &&
    value.length <= 256 && !/[\x00-\x1f]/u.test(value), path)
}

// Keep the original entry syntax readable in existing libraries. A new
// target must also satisfy Android CUA's package and Android user limits.
function entryId(value) {
  return typeof value === 'string' && value.length <= 256 &&
    /^android:(0|[1-9]\d*):[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/.test(value)
}

export function isAppId(value) {
  return entryId(value) && value.includes('.') && Number(value.split(':')[1]) <= 2147483647
}

function number(value, path, max = 2147483647) {
  check(Number.isSafeInteger(value) && value > 0 && value <= max, path)
}

function condition(value, path) {
  fields(value, ['visible', 'gone'], path)
  check(Object.keys(value).length === 1, path)
  text(value.visible ?? value.gone, path)
}

const allowed = {
  open: ['app', 'expect', 'timeoutMs'],
  click: ['text', 'optional', 'timeoutMs', 'expect'],
  input: ['text', 'param', 'timeoutMs', 'expect'],
  back: ['expect'],
  scroll: ['direction', 'expect'],
  wait: ['ms', 'until', 'timeoutMs'],
  if: ['when', 'then', 'else'],
  repeat: ['times', 'until', 'steps'],
  watch: ['when', 'until', 'times', 'timeoutMs', 'steps'],
  break: [],
  finish: ['result'],
}

export function validatePlan(plan) {
  return inspectPlan(plan).params
}

// Include possible targets in branches that may not run. Only the entry ID
// identifies a stored plan, even when a query matches another participant.
export function inspectPlan(plan) {
  fields(plan, ['app', 'name', 'aliases', 'steps'], 'plan')
  check(entryId(plan.app), 'app')
  const apps = new Set([plan.app])
  text(plan.name, 'name')
  const aliases = plan.aliases === undefined ? [] : plan.aliases
  check(Array.isArray(aliases), 'aliases')
  for (const value of aliases) text(value, 'aliases')
  check(new Set([plan.name, ...aliases]).size === aliases.length + 1, 'aliases')
  const params = new Set()
  let size = 0
  function visit(steps, path, depth, loop) {
    check(Array.isArray(steps) && steps.length && depth <= 12, path)
    for (const [i, step] of steps.entries()) {
      const at = path + '[' + i + ']'
      check(++size <= 256 && record(step) && typeof step.op === 'string' && Object.hasOwn(allowed, step.op), at)
      fields(step, ['op', ...allowed[step.op]], at)
      if ('expect' in step) condition(step.expect, at + '.expect')
      if ('timeoutMs' in step) number(step.timeoutMs, at + '.timeoutMs')
      if ('times' in step) number(step.times, at + '.times')
      if ('until' in step) condition(step.until, at + '.until')
      if ('optional' in step) check(typeof step.optional === 'boolean', at + '.optional')
      switch (step.op) {
        case 'open':
          check(isAppId(step.app), at + '.app')
          check(!('timeoutMs' in step) || 'expect' in step, at + '.timeoutMs')
          apps.add(step.app)
          break
        case 'click':
        case 'input':
          text(step.text, at + '.text')
          if (step.op === 'input') {
            text(step.param, at + '.param')
            params.add(step.param)
          }
          break
        case 'scroll':
          check(['up', 'down'].includes(step.direction), at + '.direction')
          break
        case 'wait':
          check(('ms' in step) !== ('until' in step), at)
          if ('ms' in step) {
            number(step.ms, at + '.ms')
            check(!('timeoutMs' in step), at + '.timeoutMs')
          }
          break
        case 'if':
          condition(step.when, at + '.when')
          visit(step.then, at + '.then', depth + 1, loop)
          if ('else' in step) visit(step.else, at + '.else', depth + 1, loop)
          break
        case 'watch':
        case 'repeat':
          if (step.op === 'watch') {
            check(!loop, at)
            condition(step.when, at + '.when')
          } else check('times' in step || 'until' in step, at)
          visit(step.steps, at + '.steps', depth + 1, true)
          break
        case 'break': check(loop, at); break
        case 'finish': text(step.result, at + '.result'); break
      }
    }
  }
  visit(plan.steps, 'steps', 0, false)
  check(Buffer.byteLength(JSON.stringify(plan)) <= 65536, 'plan')
  return { params: [...params], apps: [...apps] }
}
