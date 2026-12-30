# SUDOKE 커널 저장소 — 프로젝트 지시

에이전트 우선 3층 구조(SUDOKE)의 **커널 저장소**다. 커널, 물리 계층(엔진 둘), 로그인, MCP 표면, 검사 도구를 npm 패키지 여섯으로 발행하고, 앱(도메인·서피스)은 각자의 저장소에서 이 패키지들을 쓴다. 여기서 일하는 에이전트는 아래 규칙을 따른다.

## 지켜야 하는 규칙

1. **모든 쓰기는 게이트를 통과**한다 — 직접 DB UPDATE 금지.
2. **npm에 실리는 것은 모든 패키지가 전부 영어** — README·문서·소스 주석·거절 문구·도구가 출력하는 메시지·화면까지(커널의 `source-language` 시험이 지킨다). 이 저장소에서만 읽는 문서(`docs/`, 이 파일)는 한국어다. 루트에서 처음 만나는 문서(`README.md`, `CONTRIBUTING.md`, `SECURITY.md`)는 영어이고, `README.ko.md`는 `README.md`와 같은 내용을 유지한다. 앱은 각자의 저장소에서 각자의 언어 정책을 따른다.
3. **커널의 물리 저장 포트는 엔진 무관** — 포트 계약을 지키는 엔진이면 커널은 그대로 두고 물리 패키지만 새로 쓴다. 배포 전제는 앱마다 정한다.
4. **검증은 임시 DB·자유 포트로 자체완결** — 상시 서버·공유 데이터에 닿지 않는다. pkill·rm -rf 금지.
5. **계약 지문을 움직이지 않는다** — 같은 계약의 revision이 달라지면 모든 앱의 모든 쓰기가 한 번씩 거절된다. `contract-shape.ts`·`contract-tree.ts`·`catalog.ts`·`canonical.ts`·`protocol.ts`를 고칠 때는 지문이 그대로인지 확인한다.
6. **공개 저장소다.** 문서·주석·예제·커밋·PR에 특정 앱이나 고객의 이름, 비공개 저장소, 개인 경로, 비밀값을 적지 않는다. 예시는 가상의 것을 쓴다.
7. **문서는 지금의 상태를 적는다.** 핵심만 두고, 지난 경위는 git에 맡긴다.

## 구조

```
packages/kernel            커널 — 게이트·장부·권한·계약·되돌리기·카탈로그
  src/                     평평하다. 층과 경계는 test/structure.test.ts가 지킨다 (모듈 지도: docs/concept/kernel-principles.md 7장)
  docs/                    앱을 만드는 쪽이 읽는 문서 — npm에 함께 실린다
  test/storage-conformance.ts   저장소 포트 계약의 시험 묶음 — 모든 엔진이 같은 것을 돈다
packages/infra-sqlite      물리 계층 — node:sqlite. 커널 시험도 이 엔진 위에서 돈다
packages/infra-postgres    물리 계층 — 어느 Postgres에나 (sql/kernel-schema.sql은 생성 파일: npm run gen:sql -w @sudoke/infra-postgres)
packages/identity          로그인·토큰·첫 계정·비밀번호 보관소 — 커널의 공개 API만 쓴다 (커널은 이 패키지를 모른다)
packages/mcp               MCP 표면 — 등록부에서 도구를 만든다. 커널의 공개 API만 쓴다 (MCP SDK는 이 패키지에만 있고, 커널은 모른다)
packages/dev-checks        앱 저장소에서 돌리는 도구 — 조립된 앱을 보는 check-app·check-ledger·db-status·catalog-dump·catalog-view, 시험의 표준 오류를 모으는 collect-lines, 글자를 읽는 check-domain·check-ui (의존성 없음)
scripts/packages.json      패키지 목록 — 여기 한 곳에만 적는다. 순서가 곧 의존·발행 순서 (package-list 시험이 지킨다)
scripts/                   each-package(목록 순서로 돌리기) · check-pack(발행물 파일 점검) · check-dist(발행물을 소비자처럼 실행) · try-in-app(발행 전 앱 시험)
docs/concept/              왜, 무엇을, 어떤 원칙으로 — 커널을 고칠 때의 기준은 kernel-principles.md, 하지 않는 일과 다시 볼 조건은 roadmap.md
docs/agents/               기획자 양식(dev/) · 앱을 쓰는 외부 에이전트 안내(external/)
```

**문서를 어디에 두나**: npm에 실려야 하면 패키지 안에, 아니면 독자의 폴더에. 같은 내용을 두 곳에 적지 않고 링크한다.

## 개발·검증

```bash
npm install               # 루트에서 (workspaces)
npm run typecheck         # TypeScript 패키지들의 소스와 시험
npm run test:kernel       # 모든 패키지의 시험을 목록 순서대로 (커널부터)
npm run check-pack        # 빌드하고 발행물에 파일이 다 실리는지
npm run check-dist        # 발행물을 임시 앱에 설치해 순수 node로 실행하고 .d.ts로 타입 검사 (네트워크 필요)
```

- 시험과 타입 검사는 **소스**를 직접 읽는다(워크스페이스 전용 조건 `@sudoke/source`). 빌드가 필요 없는 대신, 빌드된 `dist`가 실제로 도는지는 `check-dist`만이 증명한다.
- **Postgres 시험**은 `PG_TEST_URL`이 있을 때만 돈다(없으면 건너뛰고, CI에서는 실패). 일회용 DB만 쓴다 — 이름에 `test`가 없으면 시작 전에 거부한다. 공유 개발 DB라면 `PG_TEST_ALLOW_DATABASE=<DB 이름>`으로 명시하고, `PG_TEST_DATA_DIR_MARKER`로 서버까지 고정할 수 있다.

```bash
PG_TEST_URL=postgres://postgres@127.0.0.1:<임시 포트>/sudoke_kernel_test npm run test:kernel
```

- **고친 것에는 예전 코드에서 실패하는 시험을 붙인다.** 처음부터 통과하는 시험은 아무것도 증명하지 않는다.
- **문서도 시험한다.** 커널 README와 `docs/`의 예제 중 `<!-- runnable: 파일 -->` 표시가 있는 것은 시험이 그대로 컴파일하고 실행한다. 링크, 오류 코드, 버전 표기도 확인한다. 새 예제는 되도록 이 표시를 붙인다.

## 발행

1. 버전을 올린다. 0.x에서 깨지는 변경은 minor, 나머지는 patch. 커널 minor를 올리면 커널을 peer로 요구하는 패키지 넷(infra 둘, identity, mcp)의 peer 범위와 버전도 함께 올린다. 버전은 `package.json` 말고 두 곳에 더 적혀 있다: 커널의 판은 `packages/kernel/src/version.ts`, 네 패키지가 요구하는 커널 범위는 각자의 `KERNEL_NEEDS`(infra 둘은 `src/kernel-needs.ts`, identity와 mcp는 `src/kernel.ts`). `kernel-version.test.ts`가 이들이 서로 맞는지 지킨다. 잠금 파일은 `npm install --package-lock-only`로 맞춘다.
2. `packages/kernel/docs/kernel-upgrade-guide.md`에 그 버전의 결과를 몇 줄로 쓰고, 앱이 할 일이 있으면 `upgrading.md` 2장에 적는다(버전이 어긋나면 시험이 실패한다).
3. **앱에서 먼저 시험한다.** 앱의 `package.json`과 잠금 파일은 바뀌지 않고, 되돌리기는 앱에서 `npm ci`다.

```bash
npm run try-in-app -- --app ../<앱 저장소>
```

4. **GitHub Actions는 쓰지 않는다**(CI·발행 워크플로 없음). 발행할 커밋에서 위 「개발·검증」의 네 단계를 로컬에서 모두 통과시킨다 — Postgres 시험은 `PG_TEST_URL`을 주어 반드시 돌린다.
5. 로컬에서 의존 순서대로 발행한다 — `scripts/packages.json`에 적힌 순서다. 이미 레지스트리에 있는 버전은 건너뛴다. 사람이 `npm login`한 실제 터미널에서 패키지 디렉터리로 들어가 `npm publish --access public`을 실행하고, 발행마다 2FA 승인 링크를 사람이 승인한다(TTY가 없는 환경에서는 실패한다). 승인 링크는 기다리기를 멈춰도 살아 있어 나중에 발행될 수 있으니, 아직 바꿀 수 있는 빌드의 링크는 넘기지 않는다.

```bash
cd packages/kernel && npm view @sudoke/kernel@"$(node -p "require('./package.json').version")" version || npm publish --access public
```

커널은 한 프로세스에 하나여야 한다. infra·identity·mcp 패키지는 커널을 peer로 요구하므로 짝이 맞지 않으면 설치가 실패한다.
