import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('checks runtime entries of built current packages alongside type exports', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'x402-exports-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  const script = join(root, 'scripts/verify-package-exports.mjs')
  copyFileSync(new URL('./verify-package-exports.mjs', import.meta.url), script)
  const run = () => spawnSync(process.execPath, [script], { encoding: 'utf8' })
  const manifest = {
    name: '@x402/example',
    main: './dist/index.cjs',
    module: './dist/index.mjs',
    exports: { '.': { types: './dist/index.d.ts' } },
  }
  for (const dir of ['http/example', 'legacy/example', 'unbuilt']) {
    const location = join(root, 'packages', dir)
    mkdirSync(location, { recursive: true })
    writeFileSync(join(location, 'package.json'), JSON.stringify(manifest))
    if (dir !== 'unbuilt') {
      mkdirSync(join(location, 'dist'))
      writeFileSync(join(location, 'dist/index.d.ts'), '')
    }
  }
  const failure = run()
  assert.equal(failure.status, 1)
  assert.match(failure.stderr, /index\.cjs/)
  assert.match(failure.stderr, /index\.mjs/)
  const dist = join(root, 'packages/http/example/dist')
  for (const file of ['index.cjs', 'index.mjs']) writeFileSync(join(dist, file), '')
  assert.equal(run().status, 0)
  rmSync(join(dist, 'index.d.ts'))
  assert.equal(run().status, 1)
})
