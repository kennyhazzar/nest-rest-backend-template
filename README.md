# Nest REST Backend Template

NestJS REST API template with CQRS, CASL authorization, cookie/JWT authentication, PostgreSQL-backed delivery and a YAML configuration shared by the backend and auth-service.

## Table of contents

- [Feature summary](#feature-summary)
- [Tech stack](#tech-stack)
- [Architecture](#architecture)
- [Project structure](#project-structure)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Modules](#modules)
- [Authentication & security](#authentication--security)
- [Background jobs](#background-jobs)
- [i18n](#i18n)
- [Observability](#observability)
- [Database & migrations](#database--migrations)
- [Testing](#testing)
- [Quality gates](#quality-gates)
- [Deployment](#deployment)
- [Dependencies](#dependencies)
- [Roadmap](#roadmap)

## Feature summary

- NestJS 11 on Fastify
- Drizzle ORM over PostgreSQL, SQL-first migrations
- CQRS via `@nestjs/cqrs` — controllers only dispatch commands/queries
- RBAC with CASL, permissions seeded per role, checked via `@Policy()` + `PoliciesGuard`
- Cookie-based JWT auth (access + refresh), CSRF double-submit protection, brute-force lockout, passwordless magic-link login, password reset/change
- i18n-aware error responses and validation messages (`ru`/`en`)
- File storage via any S3-compatible backend (MinIO locally)
- PostgreSQL transactional outbox and BullMQ dispatch for templated SMTP submissions
- In-app feed and optional email notifications respecting user preferences
- SVG CAPTCHA preparation and activation with a PostgreSQL inventory, Redis hints and versioned S3 assets
- Admin module: dashboard stats, access-log audit trail, system settings
- Health checks (`@nestjs/terminus`), request IDs, structured Pino logs, optional Graylog/Elasticsearch/Zabbix
- Field-level AES-256-GCM encryption service for sensitive columns
- Docker Compose for local infra (Postgres, Redis, MinIO, Mailpit)

## Tech stack

| Concern            | Choice                                                             |
| ------------------ | ------------------------------------------------------------------- |
| Framework           | NestJS 11 + Fastify adapter                                        |
| Database / ORM      | PostgreSQL + Drizzle ORM (`drizzle-orm`, `drizzle-kit`)              |
| App-level pattern   | CQRS (`@nestjs/cqrs`) + feature modules with DDD-style layers       |
| Auth                | `@nestjs/jwt`, `@nestjs/passport` (JWT strategy), `argon2` hashing  |
| Authorization       | `@casl/ability` (RBAC, permission-based)                            |
| Queues              | BullMQ over Redis (`@nestjs/bullmq`)                                |
| Object storage      | S3-compatible (`nestjs-s3`, `@aws-sdk/client-s3`) — MinIO locally    |
| Mail                | Own `EmailProvider` + Nodemailer 10 SMTP; separate Handlebars/MJML renderer |
| Logging             | `nestjs-pino` (Pino), optional Graylog/Elasticsearch transports     |
| Config              | `@nestjs/config` + custom YAML loader with `${VAR}` env substitution |
| Validation          | `class-validator` / `class-transformer`                             |
| API docs            | `@nestjs/swagger`, served at `/api/docs`                             |
| Tests               | Jest (unit / integration / e2e, separate configs)                   |
| Package manager     | pnpm (via Corepack) — see [Dependencies](#dependencies)              |

## Architecture

This is an **Nest CLI monorepo** with two deployable apps and a `libs/` layer shared between them:

- `apps/backend` — the main REST API (Fastify, HTTP), everything except credential verification/token issuance.
- `apps/auth-service` — a standalone **gRPC microservice** that owns login, refresh-token rotation, logout, and password reset/change. It exists because Argon2id password verification is CPU-bound work: a load test showed a login surge pinning the single backend process at >1000% CPU and dragging every other endpoint's latency up 40-70% along with it. Isolating that work into its own process/container means a login flood degrades login, not the rest of the product. `docker/docker-compose.yaml` caps it at `cpus: 4.0` for the same reason — without a quota, one noisy container can still starve CPU-scheduling for its neighbors even on a single Docker host.
- `libs/` contains the shared REST/gRPC types, auth policies, database schemas and delivery intent writer. Each application opens its own PostgreSQL pool. `libs/common` owns shared configuration parsing.

Backend CQRS handlers call `AuthGatewayPort`, implemented by `AuthGrpcGatewayAdapter`. Auth-service owns credential verification and short authoritative authentication transactions; HTTP controllers own credential transport and cookie emission. Profile fields (name, theme, notification preferences) remain in backend. Browser clients must use the CSRF bootstrap; native HYBRID clients select bearer transport explicitly. See [authentication contracts and upgrade notes](docs/authentication.md) before upgrading an existing deployment.

**Feature modules** live under `apps/backend/src/modules/*` (`users`, `file`, `mail`, `notification`, `captcha`, `admin`, `health`, `migration`). Each non-trivial module is internally layered:

```
modules/<name>/
  domain/           # plain TS entities, abstract repository classes, interfaces — no ORM/framework imports
  application/       # CQRS commands, queries, handlers, domain events
  infrastructure/     # Drizzle repository implementations, adapters, Passport strategies, queue processors
  presentation/       # controllers, request/response DTOs, entity→DTO mappers
```

Rules that hold across the codebase:

- **Controllers never contain business logic.** They validate input (DTO + `ValidationPipe`) and dispatch a `CommandBus`/`QueryBus` call. All decision-making lives in a handler.
- **Nothing holds an infrastructure dependency (ORM, HTTP/gRPC client) directly** — only an abstract class (the port), with exactly one adapter implementing it, bound in the module's `providers`. `UserRepository → UserRepositoryDrizzle` and `AuthGatewayPort → AuthGrpcGatewayAdapter` are the same pattern; swapping an implementation later means writing a new adapter, not touching application code.
- Account creation, password recovery and account lock commit their delivery intents together with the business change. The event bus continues to carry audit notifications.
- Authentication's HTTP surface still lives inside `UsersModule` (`presentation/controllers/auth.controller.ts`) — tightly coupled to the user aggregate (login attempts, lockout state, roles) even though the CPU-heavy verification now runs in `apps/auth-service`.
- Global cross-cutting pieces (guards, decorators, exceptions, interceptors, i18n, config, CASL ability factory) live directly under `apps/backend/src/*`, not inside a module. CASL/RBAC in particular stays entirely in `apps/backend` — it's authorization checked on every protected request across every module, not an auth-service concern.

## Project structure

```
apps/backend/
  src/
    main.ts                  # Fastify bootstrap, Swagger, security headers, global pipes/filters
    app.module.ts             # root module wiring
    config/                   # YAML config loader (re-exports libs/common/configuration)
    common/
      drizzle/                 # DB connection, schema (non-auth tables), migration module
      crypto/                   # AES-256-GCM field encryption service
    decorators/                # @CurrentUserId, @CurrentRoleId, @CurrentRoleType, @Policy
    guards/                    # JwtAuthGuard, PoliciesGuard, CsrfGuard
    factories/                 # CaslAbilityFactory
    i18n/                      # translation files (ru/en) + i18n service
    interceptors/, exceptions/ # response shaping, global exception filter
    enums/, interfaces/        # shared enums/types — several are thin re-exports of libs/* (see below)
    options/                   # async module option factories (bullmq, mailer, s3, throttler, logger)
    modules/
      users/                   # accounts, roles/permissions, auth HTTP surface (AuthGatewayPort → gRPC)
      file/                    # S3-backed file storage with versioning
      mail/                    # templated email delivery via queue (no HTTP surface)
      notification/            # in-app notifications
      captcha/                 # SVG captcha challenges + admin authoring
      admin/                   # dashboard, access logs, system settings
      health/                  # liveness/readiness checks
      migration/               # boot-time seeding (roles, admin user, templates)
  scripts/                    # migrate.cjs, load-config.cjs

apps/auth-service/
  src/
    main.ts                  # gRPC microservice bootstrap (Transport.GRPC, no HTTP surface)
    app.module.ts
    drizzle.provider.ts       # own connection pool against libs/database's schema
    modules/auth/
      domain/                 # AuthUser/RefreshTokenRecord/PasswordResetToken — narrow, auth-only fields
      application/             # LoginCommand/Handler + 5 more, mirror apps/backend's former logic
      infrastructure/          # transactional auth state, token issuer and delivery intent writer
      presentation/            # AuthGrpcController (@GrpcMethod, converts proto ↔ commands)

libs/
  contracts/
    auth/                    # auth.proto + hand-written TS types + failure-reason enums
    users/                   # RoleType (shared JWT payload / CASL contract)
  auth/                      # PasswordService/PasswordServiceAdapter, JWT payload shape, AuthMode
  database/                  # shared user, auth, delivery and CAPTCHA schemas
  delivery/                  # transaction-scoped delivery intents and protected payloads
  common/                    # IdType, IBaseEntity, YAML config loader

drizzle/migrations/           # generated SQL migrations (schema is centrally owned/migrated by apps/backend)
docker/                       # docker-compose.yaml, both Dockerfiles, .env.example, config.docker.yaml
test/                         # e2e harness, integration tests, shared setup
config.yaml.example           # documented local config template
config.production.yaml.example
config.test.yaml.example      # reference; the disposable runner generates the actual test config
```

## Quick start

The pinned M1/M1.1 baseline uses **Node.js 22.23.5** from `.nvmrc` and **pnpm 11.29.0** with integrity pinned in `package.json#packageManager`. Use Docker Desktop with its Linux Engine, or Docker Engine on Linux, for infrastructure tests and the development stack. Other Node versions allowed by `engines` are not the pinned CI baseline.

```bash
corepack enable
corepack install
pnpm install --frozen-lockfile
pnpm check
```

The install runs approved native build scripts. Hooks are not installed: no Husky hooks are configured. A stale installation fails before package scripts run; explicitly repeat the frozen install after an intentional manifest/workspace change.

To start the persistent development stack:

```bash
cp docker/.env.example docker/.env
# Set deployment secrets, a dedicated CAPTCHA storage namespace and the delivery keyring.
pnpm docker
```

`cp` also works in PowerShell; `Copy-Item docker/.env.example docker/.env` is its explicit equivalent. Keep local secrets untracked. Compose starts PostgreSQL, Redis, MinIO, Mailpit, auth-service and backend. The backend container applies SQL migrations before listening; there is no additional host migration step for this flow.

The API is at `http://localhost:3000/api/v1`, Swagger UI at `http://localhost:3000/api/docs`. This persistent development stack is separate from the disposable test environment.

**On first boot the app self-seeds** (see `modules/migration/migration.module.ts`, runs in `onModuleInit`):

- 4 roles: `admin`, `manager`, `user`, `public` (`modules/migration/configs/roles.config.ts`), each with a fixed permission set
- One admin user, built from `ADMIN_EMAIL` / `ADMIN_PASSWORD` in `docker/.env` — password must satisfy `isStrongPassword` (8+ chars, upper/lower/number/symbol) or boot fails
- Default notification and mail templates

A fresh database receives the initial catalog and bootstrap administrator in one transaction. Subsequent startups preserve custom grants, disabled permissions and tombstones. An upgraded installation records missing default grants as inactive. See [migration and recovery operations](docs/data-recovery.md).

For a bare-metal (non-Docker) dev loop:

```bash
cp config.yaml.example config.yaml
# Configure dedicated development services and required environment values.
pnpm drizzle:migrate
pnpm start:auth-service:dev            # terminal 1
pnpm start:dev                         # terminal 2
```

Provide the required variables through the shell or a local `.env` file used by both the migration script and application. The test runner described below provisions its own services and does not reuse this configuration.

## Configuration

Config is **YAML-first**, not raw `process.env` reads scattered through the code. `apps/backend/src/config/configuration.ts` loads a YAML file and substitutes `${VAR}` placeholders from the environment before parsing:

- `${VAR}` — replaced with the env var, or empty string if unset
- `${VAR:-default}` — falls back to `default` if unset
- `${VAR:?message}` — **throws at boot** if unset (used for every secret)

Which file loads is controlled by `CONFIG_FILE` (defaults to `config.yaml`, or `config.test.yaml` when `NODE_ENV=test`). Access values via `ConfigService.get('jwt.access.token')`-style dot paths — never `process.env.X` directly in application code.

| File                              | Used for                                                        |
| ---------------------------------- | ---------------------------------------------------------------- |
| `config.yaml.example`               | Documented template — copy to `config.yaml` for local, non-Docker dev |
| `config.production.yaml.example`    | Documented template for a production deployment                  |
| `config.test.yaml.example`          | Reference only; actual disposable configuration is generated outside the repository |
| `docker/config.docker.yaml`         | Mounted into the `backend` container by `docker-compose.yaml`    |
| `docker/.env.example`               | Secrets/ports consumed by `docker-compose.yaml` and `config.docker.yaml` |

Key top-level config sections (see `config.yaml.example` for the full annotated list):

| Section     | Controls                                                                 |
| ----------- | ------------------------------------------------------------------------- |
| `host`      | hostname/port/origin/environment                                         |
| `database`  | Postgres connection (or a single `uri`)                                  |
| `redis`     | Redis connection, backs BullMQ and the captcha pool                      |
| `jwt`       | access/refresh secrets, algorithms, expiry                               |
| `auth`      | `mode` (`HYBRID`/`COOKIES_ONLY`/`RESPONSE_ONLY`), cookie flags, CSRF toggle |
| `security`  | `encryptionKey` for field-level AES-256-GCM encryption                    |
| `admin`     | bootstrap admin email/password                                            |
| `swagger`   | enable + optional Basic Auth in front of `/api/docs`                      |
| `s3`        | object storage credentials/endpoint (optional — file uploads no-op without it) |
| `mailer`    | Required SMTP provider configuration; invalid/missing values fail at boot |
| `throttle`  | global rate-limit window/limit                                            |
| `graylog`   | optional GELF log shipping                                                |
| `kibana`    | optional Elasticsearch log shipping (via `pino-elasticsearch`)            |

## Modules

### Users (accounts, roles, auth)

Owns the `user`, `user_role`, `role_permission`, `refresh`, `password_reset_token`, `magic_link_token` tables.

| Method | Path                        | Auth        | Purpose                                   |
| ------ | ---------------------------- | ----------- | ------------------------------------------ |
| GET    | `/auth/me`                  | JWT         | Current authenticated user                 |
| POST   | `/auth/login`                | —           | Email/password login (rate-limited)        |
| POST   | `/auth/refresh`              | refresh cookie/body | Rotate access+refresh token pair   |
| POST   | `/auth/logout`               | refresh cookie/body | Revoke refresh token               |
| POST   | `/auth/forgot-password`      | —           | Send password-reset email (rate-limited)   |
| POST   | `/auth/reset-password`       | —           | Consume reset token, set new password      |
| POST   | `/auth/change-password`      | JWT         | Change password (requires current one)     |
| POST   | `/auth/magic-link/request`   | —           | Email a one-time passwordless login link   |
| POST   | `/auth/magic-link/authenticate` | —        | Exchange magic-link token for a session    |
| CRUD   | `/users`, `/users/roles`     | JWT + policy | User & role management                    |

See [Authentication & security](#authentication--security) below for how login, lockout, tokens and RBAC actually work.

### File

Owns the `file` (+ version) tables; storage itself lives in S3/MinIO, not the DB.

| Method | Path                              | Auth   | Purpose                                  |
| ------ | ----------------------------------- | ------ | ------------------------------------------ |
| POST   | `/file/users/me`                    | JWT    | Multipart upload, one or more files        |
| GET    | `/file/:fileId[/:versionId]`        | JWT    | Download a private file (ownership/role checked) |
| GET    | `/file/public/:fileId[/:versionId]` | —      | Download a public file, no auth            |

Files are versioned (`file_version`), streamed through the backend rather than redirecting to a signed S3 URL — see `infrastructure/adapters/s3.adapter.ts`.

### Mail

Business callers use `SendMailCommand` with an operation identity or write an intent through the transaction that changes account or notification state. Both applications write to PostgreSQL. The backend publishes `mail-v2` jobs containing only `{v,eventId,generation}`. At consumption it resolves the authoritative mail, rechecks eligibility and obtains the rendering context. Upgrading a deployment with legacy jobs requires the [drain and purge procedure](docs/data-recovery.md).

`mail/application/ports/email-provider.ts` defines application-owned mailbox, body, attachment, correlation and outcome types. The infrastructure SMTP adapter is the only production owner of Nodemailer types and API calls. `@nestjs-modules/mailer` was removed because production already supplied rendered HTML and bypassed its template adapter; its unused template engines and preview dependencies added no required behavior. No HTTP provider SDK is installed. To use another provider, implement `EmailProvider`, bind it in `MailModule` and add its configuration validation and controlled fixture tests. Only `mailer.provider: smtp` is currently supported; selecting another name fails at boot.

The direct SMTP port supports named From, multiple To, CC/BCC, Reply-To, HTML and/or plain text, in-memory byte attachments (including content IDs) and an optional safe correlation header. File/URL attachment sources, raw MIME and arbitrary transport options are excluded. Limits are 100 recipient/reply addresses, 10 attachments/10 MiB total, 1 MiB per body and a 500-character subject. Header controls and invalid addresses are rejected before I/O. SMTP has no idempotency guarantee: `capabilities.idempotency` is false and an `idempotencyKey` is explicitly rejected. A stable Message-ID or correlation header is not deduplication.

Submission outcomes are deliberately separate:

- `accepted` means the SMTP server acknowledged the message, with `delivery: unconfirmed`. Partial acceptance includes each rejected recipient and its temporary/permanent/unknown classification.
- `rejected` distinguishes explicit temporary/permanent failures. No raw SMTP response or SDK error escapes the adapter.
- `unknown` means a timeout, cancellation or lost response after dispatch may have occurred after acceptance. Retrying can duplicate the message.

Use `mail.state` and the attempt ledger for submission outcomes. Known temporary rejections have bounded retries. Partial acceptance, ambiguous transport errors and a lost acknowledgement after dispatch require an operator decision. A delivery receipt requires a separate external mechanism. See [recovery operations](docs/data-recovery.md).

SMTP connection/greeting/socket timeouts default to 5 seconds and the overall send deadline to 10 seconds. Native per-message cancellation closes the owned connection; an already-aborted signal prevents dispatch. Shutdown hooks are enabled for SIGINT/SIGTERM: the adapter stops new work, aborts active sends, awaits their completion and closes its transport. TLS certificate validation stays enabled. Port 465 defaults to implicit TLS; production non-implicit SMTP defaults to required STARTTLS. Mailpit uses `secure: false`, `requireTLS: false` and needs no credentials. Raw SMTP logging is disabled, and submission logs contain only category/counts, with no addresses, subjects, bodies, reset links, credentials or provider message IDs.

#### Local SMTP configuration

The existing `mailer.*` keys remain supported. Minimal host-run Mailpit configuration is:

```yaml
mailer:
  provider: smtp
  host: 127.0.0.1
  port: 1025
  secure: false
  requireTLS: false
  from: noreply@example.test
```

Compose already provides `mailpit:1025` and its loopback web UI at `http://127.0.0.1:8025` (ports are configurable in `docker/.env.example`). For a real relay, configure `host`, `port`, `secure`, `requireTLS`, `from` and optional paired `user`/`pass`; use required environment substitutions for credentials. Optional positive integer timeout keys are `connectionTimeoutMs`, `greetingTimeoutMs`, `socketTimeoutMs`, `sendTimeoutMs` (50–120000 ms). Missing or invalid mail configuration fails at boot; it does not silently discard mail.

#### Template development

`EmailTemplateRenderer` is a separate application port. It loads an active `mail_template` record; nonempty DB `content` takes precedence, otherwise it reads the packaged `options/templates/<identifier>.hbs`. Callers pass an identifier, never a path. Identifiers use lowercase letters/digits and hyphens, beginning with a letter. The DB subject remains the existing fallback when the queued subject is empty; it is not interpolated by the transport.

Packaged templates are `welcome`, `notification`, `reset-password` and `magic-link-login`. Reset/magic-link fallbacks previously were missing despite real producers; they now use the unchanged `resetUrl`/`loginUrl` and `expiryMinutes` payloads. Welcome requires `userName`, `appName`, `loginUrl`, `year`. Notification accepts the existing `title` plus `content`, or lockout `message`. The typed variable map is in `email-template-renderer.ts`; arbitrary DB template data is still validated at runtime. Contact/OAuth enum values have no packaged fallbacks or active producers added here: provide trusted DB content before using them, otherwise missing templates fail closed.

Handlebars escapes variable values and rejects missing fields used directly in the template. Built-in `if`/`unless`/`each`/`with` are available; an absent optional field can be guarded with `#if`. Triple braces, partials/decorators, subexpressions, `log`, `lookup`, external helpers, prototype access, functions and getter-bearing context objects/arrays are rejected. The renderer does not log source or variables. Existing HTML templates retain their markup.

For MJML, store Handlebars source beginning with `<mjml>` in DB content (or a trusted `.hbs` fallback); the renderer first expands Handlebars, then runs the real MJML HTML/CSS/SVG pipeline. `mj-include` is rejected and includes/config options are disabled. MJML 5.4.1 also loads CWD configuration during module import, so the renderer checks for `.mjmlconfig`/`.mjmlconfig.js` before its lazy import and fails closed if either exists or cannot be checked. Custom components/config files are unsupported. Server filesystem writers remain trusted: this guard is not isolation from someone who can replace application files concurrently.

Template source is trusted admin/server content, not an arbitrary hostile-template sandbox. Context/source/output size and depth limits reduce accidental misuse; the post-render output cap does not enforce a hard CPU/heap execution budget for nested template loops. Supporting user-authored hostile templates would require separately designed resource isolation. Renderer unit tests need no SMTP. E2E tests verify real received Mailpit MIME/attachments and auth/notification delivery flows; controlled loopback SMTP tests cover actual rejection, unknown outcomes, cancellation and connection cleanup. Runtime tokens/MIME from auth tests stay in memory and are never snapshotted.

### Notification

The feed lists visible in-app notifications for the authenticated user. Optional email creates one linked mail intent when channel preferences permit it. Account recovery and account-lock notices follow the security-mail policy.

| Method | Path                          | Auth        | Purpose                       |
| ------ | ------------------------------ | ----------- | -------------------------------- |
| GET    | `/notifications`               | JWT + policy | List current user's notifications |
| GET    | `/notifications/unread-count`  | JWT + policy | Unread count                     |
| PATCH  | `/notifications/:id/read`      | JWT + policy | Mark one as read                 |
| PATCH  | `/notifications/read-all`      | JWT + policy | Mark all as read                 |
| DELETE | `/notifications/:id`           | JWT + policy | Delete a notification            |

### Captcha

Home-grown SVG text captcha — no third-party captcha service dependency.

| Method | Path                                       | Auth        | Purpose                                  |
| ------ | --------------------------------------------- | ----------- | ------------------------------------------- |
| POST   | `/captcha/challenges`                        | —           | Issue a challenge from the pre-generated pool |
| GET    | `/captcha/challenges/:id/image`              | —           | Stream the challenge image                  |
| POST   | `/captcha/challenges/:id/verify`             | —           | Verify a submitted answer                    |
| CRUD   | `/admin/captcha/templates`, `/configs`, `/pools`, `/metrics` | JWT + policy | Prepare and activate versions, inspect available inventory and Redis hints |

Workers pre-generate SVG images against durable PostgreSQL build slots. A challenge transaction reserves one verified, versioned S3 asset from the active config. Image reads use its precise object version. Redis caches inventory hints and can be rebuilt from PostgreSQL.

A fresh deployment needs an administrator to create the `svg-text-ru-v1` template and a draft, prepare stock in each configured difficulty and activate it with the expected current config. Configure the deployment namespace and pepper generation before opening CAPTCHA-protected login. See [CAPTCHA operations](docs/data-recovery.md).

### Admin

| Method | Path                     | Auth               | Purpose                          |
| ------ | -------------------------- | -------------------- | ----------------------------------- |
| GET    | `/admin/dashboard`         | JWT + `ADMIN_DASHBOARD` | System-wide stats                  |
| GET    | `/admin/access-logs`       | JWT + `ADMIN_ACCESS_LOG` | Paginated audit trail             |
| GET    | `/admin/system-settings`   | JWT + `ADMIN_SETTINGS` | Read key/value system settings     |
| PATCH  | `/admin/system-settings`   | JWT + `ADMIN_SETTINGS` | Upsert a system setting            |

The access-log audit trail is populated by event handlers (`admin/application/handlers/events/auth-audit.handlers.ts`) reacting to `UserLoginSucceededEvent`/`UserLoginFailedEvent`/etc. published from the `users` module — admin doesn't know about login internals directly, it just listens.

### Health

| Method | Path            | Checks                                          |
| ------ | ---------------- | -------------------------------------------------- |
| GET    | `/health`         | DB ping + heap/RSS memory thresholds (`@nestjs/terminus`) |
| GET    | `/health/ready`   | DB ping only                                       |
| GET    | `/health/live`    | Process liveness (no dependencies)                 |

Exempt from global rate limiting (`@SkipThrottle()`) and from the global `/api/v1` prefix (see `main.ts` — `internal/v1/*` is excluded), so orchestrators can hit it predictably.

### Migration

Not a REST module — an `OnModuleInit` hook that runs seeding (roles, permissions, admin user, notification/mail templates) every time the app boots. See [Quick start](#quick-start).

## Authentication & security

- **Sessions**: auth-service signs access/refresh JWTs with separate secrets, explicit algorithms, purpose and a stable session ID. PostgreSQL user/session/active-role state is authoritative at access validation. Refresh and recovery tables store SHA256 digests, not bearer secrets. Logout revokes one session; logout-all and password changes revoke all sessions. Redis does not authorize stale credentials.
- **Transport modes**: `COOKIES_ONLY` uses cookies and excludes access/refresh tokens from JSON; `RESPONSE_ONLY` uses explicit bearer/body credentials and emits no auth cookies; `HYBRID` supports browser cookies or explicit `X-Auth-Transport: bearer` login. Conflicting credential sources are rejected. Browser HYBRID responses still include tokens, so choose the mode for the client trust model.
- **CSRF**: `GET /api/v1/auth/csrf` bootstraps a signed preauth proof; browser login replaces it with a proof bound to the refresh credential. Cookie-authenticated unsafe methods require the bound proof in `X-CSRF-Token`; exact trusted-origin checks also apply. Refresh works after access expiration. There is no blanket auth-route exemption. Anonymous nonambient forgot/reset and native bearer requests do not require a fictitious cookie pair.
- **Brute-force protection**: auth-service serializes current account decisions in PostgreSQL: fixed 15-minute failure window, CAPTCHA at 3 failures, lock at 5 for 30 minutes. Successful CAPTCHA verification issues one expiring purpose/account-bound proof, consumed atomically by the protected login attempt. Only the committed lock transition schedules its notification.
- **Refresh replay**: one rotation transaction consumes the predecessor and persists one successor. Reuse of a known consumed token revokes only its session family. Clients must serialize refresh: concurrent refresh or retry after a lost response can require signing in again. Session lifetime is capped absolutely by the configured refresh duration.
- **Magic links**: request-side CQRS code and a table exist, but no public request/consume endpoint or login RPC is registered. This remains dormant; it is not an available passwordless authentication method.
- **RBAC**: `user_role` + `role_permission` define `(roleType, action, subject)` triples. Access checks use the current active user/session/role; permission decisions read PostgreSQL rather than treating a process/Redis cache as authority. `@Policy` and `JwtAuthGuard`/`PoliciesGuard` remain the route conventions.
- **Field-level encryption**: `EncryptionService` (`common/crypto/encryption.service.ts`) does AES-256-GCM for sensitive columns that need to be stored reversibly, plus a one-way SHA-256 mode for values that only need equality lookups (e.g. device tokens). Not currently wired into the `user` table's own fields — available for any module that needs it.
- **Auth diagnostics**: authentication RPC failures use finite technical codes before framework logging. Pino structural redaction and allowlisted CI artifacts remain useful controls; they do not prove that arbitrary free-text logs across the entire application are secret-free. Global logging modernization remains separate work.

## Background jobs

The backend uses Redis for mail transport and CAPTCHA inventory hints. PostgreSQL records delivery and generation work.

| Queue                | Producer                          | Consumer                                 |
| --------------------- | ------------------------------------ | ------------------------------------------- |
| `mail-v2` | PostgreSQL outbox dispatcher | `MailProcessor` checks cycle and ownership before SMTP |
| In-app notifications | Business transaction | Visible immediately after commit |
| CAPTCHA build slots | Admin preparation and low-watermark refill | Backend workers claim bounded batches in PostgreSQL |

## i18n

Translation files live under `apps/backend/src/i18n/{ru,en}/*.json`, split by namespace: `common`, `user`, `notification`, `validation`. Default language/locale/country come from `settings.*` in config; a request-scoped `LanguageInterceptor` resolves the active language per request. `class-validator` errors are translated by `createValidationException` (`i18n/validation-exception.factory.ts`) before reaching the client — validation failures are never raw English `class-validator` strings in production.

## Observability

- **Logging**: `nestjs-pino`, pretty-printed in dev, JSON in prod. Optional additional transports, toggled purely by config presence: file (`log.file.*`), Graylog/GELF (`graylog.*`), Elasticsearch (`kibana.host`, via `pino-elasticsearch`).
- **Health checks**: see [Health module](#health) above.
- **Zabbix**: no Zabbix client code exists in the app itself — `observability.zabbix.enabled` is a config flag that makes `main.ts` log a warning at boot when monitoring isn't wired up. The integration is a **separate, optional** `docker/docker-compose.zabbix.yaml` stack (zabbix-server/web/agent2) that attaches to the same Docker network and monitors the backend by tailing the same `./logs` volume the backend writes to when `LOG_FILE_ENABLED=true`. It is not started by `pnpm docker` and must be brought up explicitly.
- **Request IDs**: every response carries `X-Request-Id` (respects an inbound `x-request-id` header if it matches a safe pattern, otherwise generates one) — correlate a client-reported issue with server logs.

## Database & migrations

Schema is Drizzle, defined in `apps/backend/src/common/drizzle/schema/*.schema.ts` (one file per bounded area, barrelled in `schema/index.ts`). Domain entities are separate plain classes — nothing in `domain/` imports Drizzle.

```bash
pnpm drizzle:generate     # diff schema/*.schema.ts against drizzle/migrations, write new SQL
pnpm drizzle:migrate       # apply pending migrations (apps/backend/scripts/migrate.cjs)
```

Migrations are plain SQL files under `drizzle/migrations/`, applied via a custom runner (not `drizzle-kit migrate`) that tracks applied hashes in `drizzle.__drizzle_migrations` — this runs automatically as the first step of the Docker image's container command (see [Deployment](#deployment)).

The migration runner holds one PostgreSQL session advisory lock, verifies the recorded prefix against local SQL and physical schema, and commits each migration together with its tracking entry. Forward SQL uses Drizzle statement breakpoints. The two immutable historical migrations have an exact-byte compatibility adapter. Read the [maintenance procedure](docs/data-recovery.md) before upgrading an existing deployment.

## Testing

Unit tests, infrastructure safety tests, integration tests and E2E have separate scopes. Standard commands use portable discovery on Windows and Linux; an empty required Jest tier fails.

```bash
pnpm test:unit             # colocated specs; no external services
pnpm test:infrastructure   # ownership guard, native modules and coverage-policy regression tests
pnpm test:integration      # owned disposable PostgreSQL + Redis and real migrations/repositories
pnpm build:all             # both compiled apps and packaged runtime assets
pnpm test:e2e              # builds both apps, then tests the real HTTP pipeline with disposable services
pnpm test:docker           # build both images and run their compiled artifacts in disposable containers
pnpm test:all              # unit, integration, then the build + E2E sequence
pnpm test:coverage         # reporting + component regression gate
pnpm test:coverage:strict  # separate 85% lines/branches objective; currently unmet
```

Integration/E2E commands use `test/infrastructure/run.cjs`. Integration starts only PostgreSQL and Redis. E2E additionally starts MinIO and Mailpit, runs the compiled auth-service and initializes the real backend through `test/setup/app.ts`. Production and E2E share `apps/backend/src/bootstrap.ts`: Fastify options, cookies, multipart, CORS, Helmet, request IDs, API prefix, validation, interceptors, filters and Swagger.

These test tiers apply migrations after proving database ownership. The old `drizzle:migrate:test` shortcut has been removed because it selected a configuration file without proving database ownership; no separate manual migration step is needed for tests.

Docker smoke also exports a scratch build context and checks that temporary private/env/config sentinels are absent while required sources, runtime assets and safe examples remain. The context probe creates no runtime container or image tag.

Each run creates unique credentials/database names, a labelled Docker network and containers, and automatically assigned loopback ports. Configuration is generated as JSON (valid YAML) in a runner-owned OS temporary directory; `CONFIG_FILE` selects it. `config.test.yaml.example` documents the shape and contains no usable credentials. No copied `config.test.yaml` or user-provided secrets are needed for the canonical test commands.

The runner issues `TEST_DATABASE_URL`, `TEST_REDIS_URL`, `TEST_RUN_ID` and `TEST_PROOF_FILE`, and creates a PostgreSQL nonce marker. Ownership checks verify their consistency with the actual Docker resources and require `CONFIG_FILE.database` to identify that same database before migrations/reset; E2E verifies ownership before importing/initializing AppModule. An unknown database, a mismatched proof or missing configuration is rejected. Setting `NODE_ENV=test` or choosing a database name containing `test` does not authorize cleanup.

Normal completion, failures and handled SIGINT/SIGTERM run cleanup in `finally`, targeting only resources belonging to this run, including smoke-image tags. Interruption blocks new work and stops tracked child processes; in-flight Docker mutations finish before cleanup, so a build can delay cancellation up to its ten-minute timeout. A forced process/host termination or Docker daemon failure can prevent automatic cleanup. Existing Docker resources and the persistent development stack are not cleanup targets. Do not invoke `pnpm docker:down` for testing: that development command removes volumes/images. Startup and child commands have bounded timeouts; Docker/registry failures fail the test command.

Readiness has an overall deadline and a maximum five-second attempt. Probe callbacks receive an AbortSignal; the owned Redis/PG/TCP/HTTP adapters cancel and close their I/O when that signal fires. A callback that ignores cancellation cannot have arbitrary external I/O cancelled by the wrapper. Docker resource-creating mutations are awaited separately before cleanup. E2E supervises its required auth-service until tests finish: unexpected exit or spawn failure fails the run and stops the test process; controlled teardown is expected.

Test networks use Docker's configured automatic allocation first. Only automatic-pool exhaustion enables the default `198.18.0.0/15` fallback, selecting at most 16 distinct `/28` candidates. Set these variables in the shell or CI environment (not application YAML):

| Variable | Meaning |
| --- | --- |
| `M0_TEST_NETWORK_CIDR` | Explicit allowed range; bypasses automatic allocation |
| `M0_TEST_NETWORK_FALLBACK_CIDR` | Fallback range; default `198.18.0.0/15`, or `none` to disable fallback |

Ranges must be canonical, network-aligned IPv4 `/8` through `/28`, wholly inside RFC1918 or `198.18.0.0/15`; a supplied `/28` permits one candidate. Docker still checks network overlap. Host/VPN routes are not inspected: choose a range approved for your environment. No daemon, routing or VPN configuration is changed, and existing networks are never removed to free a pool.

Infrastructure failures generate safe structured records under `.tmp/ci-diagnostics/`. Container logs and arbitrary exception messages are never inputs to CI artifacts. The flat contract permits only these fields:

| Field | Type and restriction |
| --- | --- |
| `version` | Literal integer `1` |
| `timestamp` | Canonical UTC ISO timestamp, generated by the harness |
| `tier` | `integration`, `e2e`, or `docker` |
| `runId` | Generated `m0-` plus 20 hexadecimal digits, or `startup`; never the ownership nonce |
| `service` | `runner`, `postgres`, `redis`, `minio`, `mailpit`, `auth-service`, or `backend` |
| `operation` | Fixed harness phase from `OPERATIONS` in `test/infrastructure/diagnostics.cjs` |
| `code` | Fixed technical category from `CODES`; unrecognized exceptions become `OPERATION_FAILED` |
| `containerStatus`, `health` | Fixed Docker state/health enums, with `unknown` for unavailable values |
| `exitCode` | Integer 0–255 or `null` |
| `oomKilled` | Boolean or `null` |

Unknown fields, arbitrary nested objects, free text, SQL/parameters, bodies, credentials, headers and cryptographic material are rejected or excluded. Exception messages, causes and Docker stderr are not serialized. Container collection requests only state/exit/health/OOM scalars, not Docker logs, environment or health-check output.

Before upload, `node test/infrastructure/diagnostics.cjs prepare` validates **every** source entry (maximum 256 records, 4096 bytes each), rejects extra files/directories/links or malformed data, and creates a new canonical JSON-only snapshot in the runner's OS temporary directory. CI uploads only that exact validated directory after a successful preparer step with `ready=true`; missing/empty diagnostics skip upload, invalid diagnostics block it. Artifact names remain unique per tier/attempt and retention is seven days. A failed original check remains failed. The old `.tmp/infrastructure/` and `.tmp/docker-smoke-*` paths are not upload targets. Remote behavior still requires a real workflow run.

Local raw diagnostics are a separate, explicitly authorized option. They are **disabled by default** and refused whenever `CI` is defined. Only after an explicit local request, set `M0_LOCAL_RAW_DIAGNOSTICS_DIR` to an existing absolute directory outside the repository; failure capture creates a new `m0-local-raw-*` child with `*.raw.log`. These files can contain secrets, are never copied by the CI preparer and must be handled locally. Production application logging is unchanged.

`pnpm test:diagnostics:runtime` runs the real compiled Docker stack and authenticates a ForgotPassword RPC against a controlled INSERT failure. An external preload instruments only the owned fixture's recovery generator; no production test branch is present. A guarded PostgreSQL trigger/sequence proves the exact known digest reached the INSERT despite rollback. The test requires a normalized persistence error, scans all source/prepared artifact files for the memory-held secret and additional synthetic material, and preserves safe technical state. Evidence contains fingerprints, counts and file manifests. Each run creates a new external `backend-m0v-fix-*` directory (`M0_DIAGNOSTICS_EVIDENCE_ROOT`, default OS temp). The Docker CI tier runs it after the smoke test.

### Coverage policy

Coverage now includes backend, auth-service and shared libraries, including TS/MTS/CTS sources and auxiliary transports, reported separately in `coverage/components.json`, with HTML/LCOV and the JSON summary under `coverage/`. `pnpm test:coverage` checks the committed `test/coverage-baseline.json` per component and metric to prevent regression. It does not lower or claim achievement of the 85% target.

`pnpm test:coverage:strict` keeps the strict **85% lines and branches** objective for all three components and returns a failure until it is achieved. `test:unit:cov` is an alias for that strict check. Re-record a baseline only as an explicit reviewed measurement change with `node scripts/coverage.cjs --record-baseline`; recording is refused in CI and strict mode. Never refresh it merely to hide a regression.

## Quality gates

`pnpm check` runs the Docker-free local checks. The canonical checks are:

```bash
pnpm typecheck             # backend, auth-service/shared libs, tests and tooling
pnpm lint                  # no --fix, warnings fail
pnpm format:check          # no file writes
pnpm build:all             # both app builds + verify-build runtime asset checks
pnpm test:infrastructure
pnpm test:unit
pnpm test:coverage          # component regression gate
```

`pnpm lint:fix` and `pnpm format` are explicit write operations. Apply them only to intentional changes. Build/coverage outputs are generated artifacts; ordinary checks must not change tracked source/configuration/lock files. Dependency installation is always explicit and frozen.

Use the Node version in `.nvmrc` and the Corepack pin in `package.json` on Windows x64 or Linux x64 (glibc and Alpine/musl). Keep optional platform packages enabled. `pnpm typecheck:backend`, `pnpm typecheck:auth-service` and `pnpm typecheck:test` run the pinned native TypeScript 7 checker. `pnpm typecheck:tools` uses TypeScript 6 for tooling and JavaScript/JSDoc. Nest CLI and ts-jest use its JavaScript compiler API for production builds and tests. Both installed packages publish a command called `tsc`, so use the named scripts to select a compiler. [Compiler decision](docs/adr/0010-native-typechecking.md) · [Build and test decision](docs/adr/0011-production-emit-and-test-transform.md)

Oxlint checks TypeScript files below `apps`, `libs` and `test`, including new untracked files. Lint verifies discovery, root TS project membership and the files actually visited by the pinned type-aware engine. If it reports a missing path, check the filename, ignore patterns and the root project includes. Some minified source names require renaming. Warnings fail the check. Prettier checks the same source scope and `format:check` also covers tooling/configuration. [Lint policy and troubleshooting](docs/adr/0012-type-aware-lint-and-scope.md)

`.github/workflows/quality.yml` checks pull requests and pushes to `main`: the pinned Node/pnpm baseline on Ubuntu and Windows, full frozen installation including approved native scripts, typechecks, lint/format checks, both builds, unit/safety tests and component coverage regression. Separate Ubuntu jobs run integration, E2E and Docker smoke on disposable infrastructure. The workflow has read-only repository permissions, bounded jobs, no production secrets, and preserves coverage diagnostics after failure.

`.github/workflows/coverage-objective.yml` is a manually triggered strict coverage check. Its expected failure while coverage is below 85% is visible; required baseline gates do not use `continue-on-error` to hide failures. Local checks and workflow inspection do not prove a successful GitHub-hosted run; that requires a real run after publishing the changes.

See [AGENTS.md](AGENTS.md) for commands, ownership constraints, architecture boundaries and generated-artifact rules. M0 establishes a safe engineering baseline; security/session/delivery findings and wider documentation cleanup remain subsequent modernization work.

## Deployment

`docker/docker-compose.yaml` defines the full local/production-shaped stack:

| Service      | Image                    | Purpose                                    |
| ------------- | --------------------------- | ---------------------------------------------- |
| `postgres`     | `postgres:17-alpine`        | primary database                                |
| `redis`        | `redis:8-alpine`            | BullMQ transport + CAPTCHA hints                    |
| `minio`        | `minio/minio`               | S3-compatible object storage                    |
| `minio-init`   | `minio/mc`                  | one-shot bucket creation + versioning           |
| `mailpit`      | `axllent/mailpit`           | local SMTP catcher + web UI (dev/test only)     |
| `auth-service` | built from `docker/auth-service.Dockerfile` | gRPC-only credential/token service, capped at `cpus: 4.0` |
| `backend`      | built from `docker/backend.Dockerfile` | the API itself, dials `auth-service` via gRPC (`AUTH_SERVICE_GRPC_URL`) |

Both images are two-stage builds with digest-pinned `node:22.23.5-alpine` build/runtime stages. Shared TypeScript libraries/schema are compiled into each application's dist tree; Nest copies `auth.proto` beside the compiled contracts. Runtime resolution uses `__dirname` and does not require source `libs/` or the source checkout. Backend JSON translations, all four Handlebars fallbacks and CJS/ESM logging transports are packaged and checked by `pnpm build:all`. Both images currently copy the full installed `node_modules`, so dependency security review must include every installed production path. The backend container runs `node apps/backend/scripts/migrate.cjs && node dist/apps/backend/apps/backend/src/main.js`: SQL migrations run automatically before HTTP startup. `auth-service` has no separate migration runner and uses the shared database. Backends share one migration lock per database. Existing installations require the coordinated maintenance procedure.

Steps for a real deployment:

1. Copy `config.production.yaml.example` → your production config; mount it wherever `CONFIG_FILE` points (see `docker-compose.yaml`'s `backend.volumes` for the pattern).
2. Provide every `${VAR:?...}` referenced in that file as a real secret — the app **refuses to boot** if any required one is missing (fail-fast by design, not a runtime surprise).
3. Use HTTPS trusted origins, Secure host-only `__Host-` cookies with `Path=/`, CSRF for browser modes and an explicit trusted-proxy allowlist (default: none). Supply distinct RPC, CAPTCHA and delivery keys and a deployment-specific CAPTCHA storage namespace. Follow [authentication migration notes](docs/authentication.md) for the required coordinated deployment and legacy sign-in/reset-link invalidation.
4. Set real `swagger.user`/`swagger.password` (Basic Auth in front of `/api/docs`) or disable Swagger entirely in production.
5. Point `s3.*` at your real object storage and configure `mailer.*` for a real SMTP relay, including TLS and credentials as described in [Mail](#mail). Missing/invalid mail configuration fails at boot.
6. `docker compose --env-file docker/.env -f docker/docker-compose.yaml up -d` (or run the built image directly against your own Postgres/Redis/S3).

## Dependencies

Package management is **pnpm** (via Corepack, pinned in `package.json#packageManager`). Override and build-script configuration lives in `pnpm-workspace.yaml`: `overrides` forces specific versions for transitive dependencies (pnpm's equivalent of Yarn's `resolutions`), and `allowBuilds` is an explicit allowlist of packages permitted to run native/postinstall build scripts — a pnpm 11 security feature that silently skips unlisted packages.

Dependencies track their latest published version, with the following exceptions:

| Package              | Pinned at | Reason                                                                 |
| --------------------- | --------- | ------------------------------------------------------------------------ |
| `sonic-boom`           | `^4.2.0`  | `pino@10` depends on `sonic-boom@^4.0.1` internally, and the custom GELF transport (`utils/pino-gelf.mts`) constructs `SonicBoom` directly; kept aligned with pino's own dependency rather than ahead of it. |
| `@swc/cli`             | `^0.7.10` | Not used by the build or test pipeline (`nest build` compiles via `tsc`, tests run via `ts-jest`); the 0.8 line was not taken since 0.x version bumps are semver-breaking by convention. |

Dependencies removed during modernization include:

- **`uuid`** — v12+ releases are ESM-only and do not `require()` from this project's CommonJS build output. The only usages (`uuid.v4()` for refresh-token JWT IDs and CSRF tokens, and the `NIL` constant) were replaced with `node:crypto`'s `randomUUID()` and a literal string.
- **`@golevelup/ts-jest`** — declared in `package.json` but not referenced anywhere in the codebase; removed.
- **`@nestjs-modules/mailer`** — replaced by a direct, patched Nodemailer 10.6.2 infrastructure adapter and the independent renderer. Its unused preview/parser/template-engine closure is no longer required. Nodemailer 10 supplies its own types; no `@types/nodemailer` package is needed.
- **`@types/pug`** — no Pug consumer remains after removing the mailer wrapper.

MJML remains at the reviewed 5.4.1 runtime release, now a direct dependency with `@types/mjml` 5.4.2 for its asynchronous API. The eight M1 security/compatibility overrides remain because the retained MJML/tooling parent paths still require them; a healthy Nodemailer 10 copy does not patch an affected 9.x copy. Final dependency acceptance requires fresh full/production audits and inspection of both actual runtime images, not just package declarations.

Two upgrades required source changes beyond the version bump:

- **`@casl/ability` 6→7** removed the `PureAbility` export in favor of a single `Ability` class. `CaslAbilityFactory` builds on `Ability` instead; behavior is unchanged.
- **TypeScript 5→6** removed `baseUrl` (path aliases already resolve relative to the config file without it), requires `"ignoreDeprecations": "6.0"` to keep `esModuleInterop: false`, and requires an explicit `rootDir` alongside `outDir` in `apps/backend/tsconfig.app.json`.

Two pre-existing defects, unrelated to any specific dependency version, were also identified and fixed: a phantom `jsonwebtoken`/`ms` dependency (imported in source but never declared in `package.json`, working previously only because Yarn's flat `node_modules` hoisted them), and an incorrect relative import path in `mail/infrastructure/services/mail.service.ts` that caused template-file-fallback emails (any template without DB-stored content, e.g. the welcome email) to fail silently.

## Roadmap

- Third-party OAuth login (Google, Yandex — VK deferred pending its VK ID/OAuth2+PKCE migration) as an additional `apps/auth-service` RPC + a new entry in `AuthGatewayPort`, alongside password login.
- Magic-link authentication remains a separate future product decision: current request-side code is dormant and no public consumption flow is registered.
