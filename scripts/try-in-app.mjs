#!/usr/bin/env node
/**
 * 발행 전 앱 시험 — 이 저장소의 패키지를 빌드(`npm run build` — dist)한 뒤 `npm pack`으로 tarball로 만들고,
 * (선택) 앱 저장소에 설치한다. 발행물과 똑같은 파일 묶음(package.json `files` — 빌드된 JS + .d.ts)이
 * 설치되므로 npm 발행 없이 실제 앱에서 시험할 수 있다.
 *
 *   npm run try-in-app                         tarball만 만든다 (패키지 전부)
 *   npm run try-in-app -- --app ../my-app      앱이 쓰는 @sudoke 패키지를 골라 tarball을 만들고 앱에 설치
 *   npm run try-in-app -- --only kernel,infra-sqlite --out ./tmp-try
 *   npm run try-in-app -- --app ../my-app --only kernel,infra-sqlite,identity,mcp    아직 앱의 package.json에 없는 패키지까지
 *
 * 앱 설치는 `npm install --no-save` — 앱의 package.json·package-lock.json은 바뀌지 않는다.
 * 되돌리기: 앱에서 `npm ci` (또는 `npm install`) — 잠금 파일의 발행 버전으로 돌아간다.
 *
 * npm workspaces인 앱은 루트와 모든 멤버에 함께 깐다(까닭은 app-install.mjs). `--app`에는 루트를 주어도 되고 멤버를 주어도 된다.
 * 되돌리는 `npm ci`는 루트에서 한다.
 *
 * 커널은 한 프로세스에 하나여야 한다(등록 상태가 프로세스 전역). infra·identity·mcp는 커널을 peer로 요구하므로 짝이 맞지 않으면
 * 설치가 실패한다. 그래서 그것들을 넣으면 커널도 함께 넣고, 설치 뒤 앱의 모든 폴더에서 넣은 패키지마다 읽히는 사본이 새 판 하나뿐인지
 * 본다 — 아니면 실패(종료 1).
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copiesIn, installInto, layoutOf, manifestIn } from './app-install.mjs'
import { packEntriesOf } from './npm-pack-json.mjs'
import { PACKAGES } from './packages.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ALL = PACKAGES.map((p) => p.directory)
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const npm = (args, cwd, { quiet = false } = {}) =>
  execFileSync(npmBin, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', quiet ? 'ignore' : 'inherit'], shell: process.platform === 'win32' })

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--app' || a === '--out' || a === '--only') out[a.slice(2)] = argv[++i]
    else if (a === '-h' || a === '--help') out.help = true
    else throw new Error(`알 수 없는 인자: ${a} (--app <경로> · --out <폴더> · --only <패키지,...>)`)
  }
  return out
}

const manifestOf = (name) => JSON.parse(readFileSync(join(repo, 'packages', name, 'package.json'), 'utf8'))

/** 앱의 의존성에서 @sudoke 패키지를 고른다(workspace면 루트와 모든 멤버에서) — 커널을 peer로 요구하는 패키지가 있으면 커널도 함께(커널 하나 규칙) */
function packagesForApp({ root, folders }) {
  const deps = Object.assign({}, ...folders.map(manifestIn).flatMap((m) => [m.dependencies, m.devDependencies, m.peerDependencies]))
  const used = ALL.filter((n) => `@sudoke/${n}` in deps)
  if (used.length === 0) throw new Error(`${root}의 package.json${folders.length > 1 ? '들' : ''}에 @sudoke 패키지 의존성이 없습니다 — --only로 직접 고르세요`)
  if (used.some((n) => '@sudoke/kernel' in (manifestOf(n).peerDependencies ?? {})) && !used.includes('kernel')) used.unshift('kernel')
  return used
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0])
    return
  }
  const appDir = args.app ? resolve(args.app) : null
  if (appDir && !existsSync(join(appDir, 'package.json'))) throw new Error(`앱 저장소가 아닙니다(package.json 없음): ${appDir}`)

  const app = appDir && layoutOf(appDir)
  const names = args.only ? args.only.split(',').map((s) => s.trim().replace(/^@sudoke\//, '')) : app ? packagesForApp(app) : ALL
  for (const n of names) if (!ALL.includes(n)) throw new Error(`모르는 패키지: ${n} (${ALL.join('·')})`)

  const outDir = args.out ? resolve(args.out) : mkdtempSync(join(tmpdir(), 'sudoke-try-'))
  mkdirSync(outDir, { recursive: true })

  // 발행물은 빌드된 dist — 의존 순서(kernel → infra)대로 먼저 빌드한다. 그래서 pack은 --ignore-scripts
  // (패키지별 prepack 빌드를 다시 돌리지 않는다 — infra 하나만 골라도 커널 dist가 이미 있다).
  console.log('빌드 중 (npm run build)')
  npm(['run', 'build'], repo, { quiet: true })
  console.log(`tarball 만드는 중 → ${outDir}`)
  const packed = packEntriesOf(npm(['pack', ...names.flatMap((n) => ['-w', `@sudoke/${n}`]), '--pack-destination', outDir, '--json', '--ignore-scripts'], repo))
  const tarballs = packed.map((p) => join(outDir, p.filename))
  for (const p of packed) console.log(`  ${p.name}@${p.version}  (${p.entryCount}개 파일, ${(p.size / 1024).toFixed(1)}kB)`)

  if (!appDir) {
    console.log('\n앱에 설치하려면 (앱의 package.json·잠금 파일은 바뀌지 않음):')
    console.log(`  cd <앱 저장소> && npm install --no-save ${tarballs.join(' ')}`)
    console.log('되돌리기: 앱에서 npm ci')
    console.log('npm workspaces인 앱에서는 이 명령으로 옛 판이 멤버 아래에 남습니다 — npm run try-in-app -- --app <앱 저장소>를 쓰세요')
    return
  }

  console.log(`\n${app.root}에 설치하는 중 (--no-save${app.workspace ? `, workspace ${app.folders.length - 1}개와 루트에 함께` : ''})`)
  try {
    await installInto(app, tarballs)
  } catch (err) {
    throw new Error(
      `앱 설치 실패 — ${err.message}(위 npm 오류 참고). ERESOLVE라면 infra가 요구하는 커널(peer)과 앱의 커널이 맞지 않는 것입니다 — --only에 kernel을 함께 넣으세요.`,
    )
  }

  // --only로 커널을 빼도 커널의 사본은 본다
  const wrong = []
  console.log('\n앱에 깔린 사본:')
  for (const [name, copies] of copiesIn(app, [...new Set(['@sudoke/kernel', ...names.map((n) => `@sudoke/${n}`)])])) {
    for (const c of copies) console.log(`  ${name} ${c.version}  ${c.path}`)
    const expected = names.some((n) => `@sudoke/${n}` === name) ? packed.find((p) => p.name === name).version : undefined
    if (copies.length !== 1) wrong.push(`${name} 사본이 ${copies.length}개입니다`)
    else if (expected && copies[0].version !== expected) wrong.push(`${name}이 ${copies[0].version}입니다 — 이 저장소의 ${expected}가 아닙니다`)
  }
  if (wrong.length > 0) {
    for (const w of wrong) console.error(`\n✖ ${w}`)
    console.error(
      `  이대로 돌리면 앱이 무엇을 시험했는지 알 수 없고, 커널이 둘이면 한쪽에 등록한 것을 다른 쪽이 모릅니다. ${app.root}에서 npm ci로 되돌린 뒤 다시 하세요. ` +
        '--only로 일부만 골랐다면 --app만 주고(앱이 쓰는 @sudoke 패키지를 모두 고릅니다), 그래도 남으면 위 목록에서 새 판이 아닌 폴더가 누구의 것인지 npm ls @sudoke/kernel --all로 찾아 그 패키지를 올리세요.',
    )
    process.exit(1)
  }
  console.log(`\n✔ 저마다 한 벌입니다. 이제 앱의 테스트를 평소처럼 돌리세요. 되돌리기: ${app.root}에서 npm ci`)
  console.log('  (앱 선언 범위 밖 버전이면 앱에서 npm ls가 invalid를 표시합니다 — --no-save 시험에서는 정상)')
  if (app.workspace) console.log('  (Turborepo처럼 잠금 파일로 캐시를 판단하는 도구는 이 설치를 모릅니다 — 옛 판의 "통과"를 돌려주지 않게 turbo run … --force로 돌리세요)')
}

try {
  await main()
} catch (e) {
  console.error(`✖ ${e.message}`)
  process.exit(1)
}
