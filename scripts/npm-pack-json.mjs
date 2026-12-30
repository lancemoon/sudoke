/**
 * `npm pack --json` 출력 읽기 — npm 버전에 따라 모양이 다르다:
 *   npm ≤ 11: 배열            [{ name, version, filename, files, entryCount, size, … }, …]
 *   npm ≥ 12: 이름이 키인 객체  { "@sudoke/kernel": { name, version, filename, files, … }, … }
 * 어느 쪽이든 항목 배열로 돌려준다. 그 밖의 모양(출력에 다른 것이 섞였거나 npm이 또 바꿨을 때)은
 * 조용히 넘기지 않고 무엇을 받았는지 알려 주며 실패한다.
 */
export function packEntriesOf(stdout) {
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error(`npm pack --json 출력을 JSON으로 읽을 수 없다: ${String(stdout).slice(0, 200)}`)
  }
  const entries = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? Object.values(parsed) : null
  if (!entries || entries.some((e) => !e || typeof e !== 'object' || typeof e.name !== 'string' || !Array.isArray(e.files)))
    throw new Error(`npm pack --json 출력 모양을 알 수 없다(배열도, 이름→항목 객체도 아니다): ${String(stdout).slice(0, 200)}`)
  return entries
}

/** 한 패키지의 항목 — 이름으로 찾는다(순서나 개수에 기대지 않는다) */
export function packEntryOf(stdout, packageName) {
  const entry = packEntriesOf(stdout).find((e) => e.name === packageName)
  if (!entry) throw new Error(`npm pack --json 출력에 ${packageName} 항목이 없다`)
  return entry
}
