#!/usr/bin/env node
/**
 * 패키지마다 npm 스크립트 하나를 돌린다 — 목록(packages.json)의 순서대로, 하나라도 실패하면 거기서 멈춘다.
 *
 *   node scripts/each-package.mjs test
 *   node scripts/each-package.mjs build --typescript     (tsc로 빌드하는 패키지만)
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { PACKAGES } from './packages.mjs'

const [script, only, ...rest] = process.argv.slice(2)
if (!script || script.startsWith('-') || (only !== undefined && only !== '--typescript') || rest.length > 0) {
  console.error('사용법: node scripts/each-package.mjs <스크립트> [--typescript]')
  process.exit(1)
}

const win = process.platform === 'win32'
for (const { name } of PACKAGES.filter((p) => !only || p.typescript)) {
  const { status, error } = spawnSync(win ? 'npm.cmd' : 'npm', ['run', script, '-w', name], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: 'inherit',
    shell: win,
  })
  if (error) console.error(`✖ ${name}: ${error.message}`)
  if (status !== 0) process.exit(status ?? 1)
}
