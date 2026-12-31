import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

test('published archive contains the declared plugin entry and only runtime files', () => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], {
    cwd: root, encoding: 'utf8',
  }))
  assert.equal(pack.id, pkg.name + '@' + pkg.version)
  const paths = pack.files.map(file => file.path)
  for (const path of [pkg.main, pkg.dsh.bundle.patch.slice(2), 'package.json', 'README.md', 'LICENSE']) {
    assert.ok(paths.includes(path), path)
  }
  for (const path of paths) {
    assert.match(path, /^(?:lib\/.+\.js|cordis\.patch\.yml|package\.json|README\.md|LICENSE)$/)
  }
})
