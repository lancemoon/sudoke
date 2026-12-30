/**
 * 앱에 tarball 깔기 — try-in-app이 쓴다. 앱의 package.json과 잠금 파일은 바뀌지 않고, 아무것도 직접 지우지 않는다. 되돌리기는 `npm ci`다.
 *
 * npm workspaces인 앱은 길이 다르다. 루트에서 `npm install --no-save <파일>`을 하면 새 판은 루트에만 놓이고, 멤버의 선언(`^0.14.0`)을
 * 채우려고 발행된 옛 판이 멤버 아래에 따로 깔려 앱은 그것으로 돈다. 그래서 새 판을 **모든 workspace와 루트에 함께** 넣는다(`--workspaces
 * --include-workspace-root`). 그러면 저마다의 선언이 새 판으로 바뀌어 루트의 한 벌로 모인다. 이때 tarball은 파일이 아니라 주소로 건넨다. npm(11.19)은
 * 파일 경로를 workspace마다 상대 경로로 바꾸는데, 깊이가 다르면 엉뚱한 곳을 가리켜 ENOENT로 끝나거나 멈추지 않는다. 주소는 어디서나 같다. 그 주소는
 * 설치하는 동안만 이 컴퓨터(127.0.0.1)에 열린다.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, globSync, readFileSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, dirname, join, sep } from 'node:path'
import { installedPackages } from '../packages/dev-checks/installed-copies.mjs'

const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
export const manifestIn = (dir) => (existsSync(join(dir, 'package.json')) ? JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) : undefined)

/** workspace 루트의 멤버 폴더들 — npm처럼 무늬를 차례로 읽고, `!`로 시작하면 뺀다. workspaces가 없으면 undefined */
function membersOf(root) {
  const { workspaces } = manifestIn(root) ?? {}
  const patterns = Array.isArray(workspaces) ? workspaces : workspaces?.packages
  if (!Array.isArray(patterns)) return undefined
  const members = new Set()
  for (const pattern of patterns) {
    const out = pattern.startsWith('!')
    for (const found of globSync(pattern.replace(/^!/, '').replace(/^\.?\//, '').replace(/\/+$/, ''), { cwd: root })) {
      if (found.split(sep).includes('node_modules') || !manifestIn(join(root, found))) continue
      if (out) members.delete(join(root, found))
      else members.add(join(root, found))
    }
  }
  return [...members]
}

/** 앱이 깔리는 곳: { root, folders, workspace }. workspace의 루트를 주든 멤버를 주든 답은 같다. `folders`는 @sudoke를 선언하거나 읽을 수 있는 폴더 전부 */
export function layoutOf(appDir) {
  const app = realpathSync(appDir)
  for (let dir = app; ; dir = dirname(dir)) {
    const members = membersOf(dir)
    if (members && (dir === app || members.includes(app))) return { root: dir, folders: [dir, ...members], workspace: true }
    if (dir === dirname(dir)) return { root: app, folders: [app], workspace: false }
  }
}

function npmInstall(root, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(npmBin, ['install', '--no-save', ...args], { cwd: root, env, stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' })
    child.on('error', reject)
    child.on('exit', (status, signal) => (status === 0 ? resolve() : reject(new Error(`npm install이 ${signal ?? `종료 ${status}`}로 끝났습니다`))))
  })
}

/** tarball을 앱에 깐다 (layoutOf의 답에) */
export async function installInto({ root, workspace }, tarballs) {
  if (!workspace) return npmInstall(root, tarballs)
  // 주소마다 한 번뿐인 이름: 같은 주소면 npm이 이미 깔린 것으로 보고 새로 만든 tarball을 읽지 않는다
  const files = new Map(tarballs.map((file) => [`/${randomUUID()}/${basename(file)}`, file]))
  const server = createServer((request, response) => {
    const file = files.get(request.url)
    response.statusCode = file ? 200 : 404
    response.end(file && readFileSync(file))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address()
    const direct = [process.env.NO_PROXY ?? process.env.no_proxy, '127.0.0.1'].filter(Boolean).join(',')
    await npmInstall(root, ['--workspaces', '--include-workspace-root', ...[...files.keys()].map((path) => `http://127.0.0.1:${port}${path}`)], { ...process.env, NO_PROXY: direct, no_proxy: direct })
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

/** 앱의 어느 폴더에서 출발하든 Node가 읽게 될 사본들: 이름 → [{ path, version }]. 같은 버전이라도 폴더가 둘이면 두 벌이다 */
export function copiesIn({ folders }, names) {
  const copies = new Map(names.map((name) => [name, new Map()]))
  for (const folder of folders)
    for (const { name, dir, version } of installedPackages(folder, names).values()) copies.get(name)?.set(dir, version)
  return new Map([...copies].map(([name, found]) => [name, [...found].map(([path, version]) => ({ path, version }))]))
}
