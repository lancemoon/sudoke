#!/usr/bin/env node
/**
 * 발행물 점검 — 빌드한 뒤 각 패키지의 tarball 내용(`npm pack --dry-run`)을 읽어, package.json의
 * `exports`·`main`·`types`가 가리키는 파일이 발행물에 실제로 들어 있는지 확인한다.
 * 소비 앱은 빌드된 JS + .d.ts(`dist/`)를 읽는다 — dist가 빠진 발행물은 설치는 되지만 import에서 깨진다.
 *
 *   npm run check-pack        (루트에서 — 먼저 `npm run build`를 실행한다)
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packEntryOf } from './npm-pack-json.mjs'
import { PACKAGES } from './packages.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const npm = (args) => execFileSync(npmBin, args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], shell: process.platform === 'win32' })

/** 워크스페이스 전용 조건 — 발행물 소비자는 쓰지 않으므로 dist 검사에서 제외(대신 src가 실려 있는지 본다) */
const SOURCE_CONDITION = '@sudoke/source'

const targetsOf = (node, out = []) => {
  if (typeof node === 'string') out.push(node)
  else if (node && typeof node === 'object') for (const v of Object.values(node)) targetsOf(v, out)
  return out
}

npm(['run', 'build'])
const problems = []
for (const { directory } of PACKAGES) {
  const pkg = JSON.parse(readFileSync(join(repo, 'packages', directory, 'package.json'), 'utf8'))
  // --ignore-scripts: 위에서 이미 의존 순서대로 빌드했다 — prepack이 한 번 더 돌 필요가 없다
  const packed = packEntryOf(npm(['pack', '--dry-run', '--json', '--ignore-scripts', '-w', pkg.name]), pkg.name)
  const files = new Set(packed.files.map((f) => f.path))
  const wanted = [...targetsOf(pkg.exports), pkg.main, pkg.types, 'LICENSE'].filter(Boolean).map((p) => p.replace(/^\.\//, ''))
  for (const target of new Set(wanted)) if (!files.has(target)) problems.push(`${pkg.name}: ${target} — 발행물에 있어야 하는데 없다`)
  // `files`에 적은 항목(dist·docs·sql …)은 저마다 실제 파일을 하나 이상 실어야 한다 — 생성 파일이 빠진 채 발행되는 것을 막는다
  for (const entry of pkg.files ?? [])
    if (![...files].some((f) => f === entry || f.startsWith(`${entry}/`))) problems.push(`${pkg.name}: files의 '${entry}'가 발행물에 아무 파일도 싣지 않는다`)
  const sourceTarget = pkg.exports?.['.']?.[SOURCE_CONDITION]
  const defaultTarget = pkg.exports?.['.']?.default
  if (sourceTarget && !/^\.\/dist\//.test(defaultTarget ?? '')) problems.push(`${pkg.name}: exports의 default가 dist를 가리키지 않는다 (${defaultTarget})`)
  if (pkg.exports && /\.ts$/.test(pkg.exports['.']?.types ?? '') && !/\.d\.ts$/.test(pkg.exports['.'].types))
    problems.push(`${pkg.name}: exports의 types가 .d.ts가 아니다 — 소비 앱의 tsc가 소스를 직접 검사하게 된다`)
  console.log(`  ${pkg.name}@${pkg.version}  ${packed.entryCount}개 파일, ${(packed.size / 1024).toFixed(1)}kB`)
}
if (problems.length > 0) {
  console.error(`\n✖ 발행물 점검 실패 (${problems.length}):`)
  for (const p of problems) console.error(`  - ${p}`)
  process.exit(1)
}
console.log('\n✔ 발행물 점검 통과 — exports·main·types가 가리키는 파일이 모두 tarball에 있다')
