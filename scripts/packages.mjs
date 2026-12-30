/**
 * 이 저장소의 패키지 목록 — `packages.json` 한 곳에만 적는다. 빌드·시험·점검 스크립트와 커널의 시험이 모두 이것을 읽는다.
 * 순서는 의존 순서이자 발행 순서다. 패키지를 더할 때는 `packages.json`에 한 줄을 더한다.
 *
 *   directory   packages/ 아래 폴더 이름
 *   name        npm 이름
 *   typescript  tsc로 dist를 빌드하고 타입 검사를 하는 패키지인가 (아니면 적힌 파일을 그대로 발행한다)
 *   engine      저장 엔진인가 (엔진끼리는 버전이 함께 움직이고, 이 저장소의 커널을 peer로 요구한다)
 *
 * 목록이 실제 폴더·package.json과 맞는지, 다른 곳에 사본이 생기지 않았는지는 커널의 package-list 시험이 지킨다.
 */
import { readFileSync } from 'node:fs'

export const PACKAGES = JSON.parse(readFileSync(new URL('./packages.json', import.meta.url), 'utf8'))
