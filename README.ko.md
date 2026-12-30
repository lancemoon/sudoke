# SUDOKE — Surface · Domain · Kernel

[English](README.md) · **한국어**

> **"소프트웨어가 정해 놓은 방식으로 일하는 대신,
> 내가 원하는 방식으로 화면을 구성하고 프로세스를 실행하고 Agent에게 업무를 맡긴다. AI와 함께."**

SUDOKE는 사람과 AI 에이전트가 나란히 쓰는 업무 앱의 **실행 기반**입니다. 누가 하든 모든 쓰기는 이름 있는 커맨드 하나이고, 같은 아홉 단계 심사를 지나 장부에 남고, 다음 행동을 알려 주는 결과로 돌아옵니다. 거절도 그런 결과입니다.

## 세 층

| 층 | 맡은 것 | 은행으로 말하면 |
|---|---|---|
| **서피스** | 화면, 명령줄 도구, 에이전트, 예약 작업. 모두 같은 지위 | 창구를 쓰는 손님 |
| **도메인** | 한 업무의 커맨드, 규칙, 권한 | 이 은행의 업무 규정 |
| **커널** | 심사, 장부, 위임, 되돌리기. 업무 내용은 모른다 | 은행의 시스템 |

도메인만 새로 쓰면 새 앱이 됩니다. 심사와 권한과 기록과 복구는 커널에서 따라옵니다. **서피스가 자유로울 수 있는 이유는 통제가 이미 커널에 있기 때문입니다.**

## 모든 쓰기가 받는 것

- **아홉 단계 심사**: 식별 → 위임 → 정책 → 스키마 → 전제조건 → 불변식 → 전이 → 실행 → 감사
- **가르쳐 주는 거절**: 어디서 왜 막혔는지, 바뀌지 않는 코드, 다음에 할 일
- **먼저 물어보고, 다시 보내도 안전하게**: `dryRun`은 묻기만 하고, `requestKey`가 있으면 다시 보내도 한 번만 실행됩니다
- **장부**: 되돌리기도 새 기록이고, 읽기 테이블은 장부만으로 다시 만들 수 있습니다
- **스스로 설명하는 카탈로그**: 소스를 볼 수 없는 에이전트도 이것만 읽고 시작합니다
- **에이전트에게는 위임장**: 이 커맨드, 이 조회, 이 대상, 이 기간만

## 시작하기

```bash
npm install @sudoke/kernel @sudoke/infra-sqlite @sudoke/identity zod
```

[Quick start](packages/kernel/README.md#quick-start)는 그대로 실행되는 파일 하나입니다. Node 22.13 이상이 필요합니다.

| 패키지 | 하는 일 |
|---|---|
| [`@sudoke/kernel`](packages/kernel/README.md) | 게이트, 장부, 되돌리기, 카탈로그 |
| [`@sudoke/infra-sqlite`](packages/infra-sqlite/README.md) | 저장소: SQLite 파일 하나 |
| [`@sudoke/infra-postgres`](packages/infra-postgres/README.md) | 저장소: 어느 Postgres에나 |
| [`@sudoke/identity`](packages/identity/README.md) | 로그인, 사람과 에이전트의 토큰, 비밀번호 보관소. 계정이 다른 곳에 있으면 필요 없습니다 |
| [`@sudoke/mcp`](packages/mcp/README.md) | MCP 서버: 등록한 커맨드와 쿼리가 그대로 도구가 됩니다 |
| [`@sudoke/dev-checks`](packages/dev-checks/README.md) | 앱을 검사하고, 등록된 것을 한 화면으로 보여 주는 도구 |

**상태:** 0.x입니다. minor는 깨질 수 있고 patch는 깨지지 않습니다.

## 문서

패키지에 실리는 문서(앱을 만든다, 운영한다, 저장소 포트)는 영어입니다.

| 하려는 일 | 문서 |
|---|---|
| 생각을 이해한다 | [왜 이 아키텍처를 만드는가](docs/concept/why-this-architecture.ko.md) · [컨셉 정의서](docs/concept/agent-first-app-concept.ko.md) |
| 기능이나 화면을 요청한다 (기획자) | [기능 요청서](docs/agents/dev/feature-request-guide.ko.md) · [화면 구성서](docs/agents/dev/ui-request-guide.ko.md) |
| 앱을 만든다 | [도메인](packages/kernel/docs/domain-development-guide.md) · [REST와 인증](packages/kernel/docs/integration-guide.md) · [화면](packages/kernel/docs/surface-development-guide.md) · [되돌리기](packages/kernel/docs/undo-scope-guide.md) · [참조](packages/kernel/docs/reference.md) |
| 앱을 운영한다 | [운영](packages/kernel/docs/operations-guide.md) · [업그레이드](packages/kernel/docs/upgrading.md) |
| AI로 앱을 쓴다 | [AI로 앱을 쓰는 법](docs/agents/external/surface-agent-guide.ko.md) |
| 커널을 고친다 | [CONTRIBUTING](CONTRIBUTING.md) · [커널 원칙](docs/concept/kernel-principles.ko.md) · [저장소 포트](packages/kernel/docs/storage-port.md) · [범위와 로드맵](docs/concept/roadmap.ko.md) |

## 라이선스

[Apache-2.0](LICENSE)
