// Packs the package and fails if a main/types/exports target is missing from the tarball.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const root = process.cwd()
const tmp = mkdtempSync(path.join(tmpdir(), 'pack-check-'))

try {
  const out = execFileSync('npm', ['pack', '--json', '--pack-destination', tmp], {
    cwd: root,
    encoding: 'utf8',
  })
  const parsed = JSON.parse(out.slice(out.search(/[[{]/)))
  const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
  const filename = entry.filename
  execFileSync('tar', ['-xzf', path.join(tmp, filename), '-C', tmp])
  const pkgDir = path.join(tmp, 'package')
  const pkg = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))

  const targets = new Set()
  const collect = (value) => {
    if (typeof value === 'string') {
      targets.add(value)
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(collect)
    }
  }
  collect(pkg.main)
  collect(pkg.types)
  collect(pkg.exports)

  const missing = [...targets].filter((t) => !existsSync(path.join(pkgDir, t)))
  if (targets.size === 0 || missing.length > 0) {
    console.error('Missing from the packed tarball:', missing.length ? missing : 'no targets found')
    process.exit(1)
  }
  console.log(`All ${targets.size} entry point targets are in the tarball.`)
} finally {
  rmSync(tmp, { force: true, recursive: true })
}
