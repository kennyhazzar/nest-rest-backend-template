# Repository engineering instructions

## Baseline and commands

- Use Node.js from `.nvmrc` and the exact pnpm version/integrity in `package.json#packageManager`.
- Install with `corepack enable`, `corepack install`, then `pnpm install --frozen-lockfile`. Approved native build scripts must run.
- `pnpm check` runs the local checks without Docker. Individual commands are `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm build:all`, `pnpm test:infrastructure`, `pnpm test:unit`, and `pnpm test:coverage`.
- `lint` and `format:check` must not rewrite source files. Use `lint:fix` or `format` only for intentional, scoped changes.
- After `pnpm build:all`, run `pnpm test:integration`, `pnpm test:e2e`, and `pnpm test:docker` when the change affects external I/O or runtime packaging. These commands require Docker.

## Test safety

- Only the disposable runner in `test/infrastructure/` may create or reset test databases. It verifies run provenance through Docker ownership, generated proof and a PostgreSQL nonce marker.
- `NODE_ENV=test` and a database name containing `test` are not authorization to delete data. Unknown or mismatched database ownership must fail closed.
- Do not use existing development/shared/production databases for tests or bypass the ownership guard. Test configuration and credentials are generated outside the repository; `config.test.yaml.example` is reference documentation.
- Never run `pnpm docker:down`, broad Docker pruning, or unrelated resource deletion for diagnostics. Cleanup must target only resources owned by the current run.
- Do not suppress unexpected unhandled rejections or use `--passWithNoTests` to pass an empty required test tier.
- Readiness probes must consume their AbortSignal and close owned I/O. Required child exits must remain failures until the test run finishes; teardown must await process close. Test-network CIDR overrides use the documented shell/CI variables; never change host routes or daemon settings for tests.
- CI diagnostics must use the strict flat contract in `test/infrastructure/diagnostics.cjs` and its validated upload snapshot. Never copy free-text errors or raw logs into CI artifacts. Raw capture requires explicit local opt-in outside the repository and is forbidden in CI. Run `pnpm test:diagnostics:runtime` when changing diagnostics or artifact upload; preserve generated evidence in a fresh external `backend-m0v-fix-*` directory.

## Architecture and artifacts

- `apps/backend` owns REST, feature orchestration, workers and schema migrations; `apps/auth-service` owns credential verification and auth RPCs. They use shared contracts/schema under `libs/`.
- Keep HTTP parsing/response configuration in `apps/backend/src/bootstrap.ts`; production and E2E must use the same pipeline.
- For changed use cases, keep domain/application inputs independent of Fastify and presentation types; bind external I/O through explicit DI tokens. Avoid unrelated architecture rewrites.
- Synchronize `auth.proto` and its TypeScript interfaces. Proto must be packaged beside compiled contracts in each application's dist tree.
- Apply new Drizzle SQL through the transactional migration runner and update the journal and snapshots together. Keep the two historical compatibility programs immutable. Run migration and upgrade tests on owned disposable databases. Preserve custom grants, disabled permissions and tombstones during bootstrap.
- `pnpm build:all` must preserve both application outputs and pass `scripts/verify-build.cjs`, including JSON/HBS/proto and CJS/ESM runtime assets.
- Keep mail application/domain contracts independent of SMTP SDK types. Commit each required delivery intent in its business transaction. The mail-v2 queue carries only version, event ID and generation. Preserve fenced claims, payload expiry and distinct accepted, partial and unknown SMTP outcomes.
- Mail templates are trusted HTML with optional Handlebars expressions. Keep escaping, JSON-only variables, the restricted AST and disabled prototype access. Reject MJML tags on writes, activation and both sides of rendering. Do not reintroduce a compiler or config loader. Size caps provide no hostile-template CPU/heap isolation. Exercise `--check-templates` against owned PostgreSQL and use only owned Mailpit/loopback fixtures. Keep auth tokens and MIME out of snapshots and evidence.

## Quality and scope

- Close each completed milestone with its checks, any required independent review and an authorized commit before starting the next milestone; avoid accumulating several milestones in one dirty working tree.
- Typechecks cover production apps/libraries, tests and tooling separately. Fix root causes; do not introduce blanket suppressions, unjustified `any`, or exclusions to hide errors.
- Use the four named typecheck scripts. The first three select the native TypeScript compiler. Tooling, JavaScript/JSDoc, Nest emit and ts-jest require the legacy TypeScript API. Preserve the JS overload regression and the existing coverage measurement.
- Keep both lint scope guards in the canonical check, including verification of actual type-aware execution. New TS/MTS/CTS sources in apps, libs and test must pass them before Git tracking. Keep standalone Prettier checks and the explicit fix command. Run the tooling regressions when changing native packages or their reporting formats.
- Read the applicable decisions in `docs/adr/` before changing a subsystem. Store accepted ADRs alongside their implementation and update them when the implementation changes the decision.
- Component coverage regression is enforced against `test/coverage-baseline.json` for backend, auth-service and libraries. New auth work must preserve the reviewed auth-service floors (81.18% statements, 78.34% branches, 74.75% functions, 81.06% lines). Re-recording requires an explained, reviewed measurement.
- The separate `pnpm test:coverage:strict` objective remains 85% lines and branches. Passing the regression gate does not mean this objective is achieved.
- Preserve existing user changes. Do not combine dependency major upgrades, feature behavior changes or repository-wide formatting with a baseline fix.
- Change dependency manifests and the lockfile together only within the approved task scope, using the pinned pnpm version; never hand-edit the lockfile or silently regenerate it during checks.
- For dependency or packaging changes run `pnpm audit:security` and `pnpm test:docker:security` per [ADR 0016](docs/adr/0016-supply-chain-checks.md). Keep both tested image IDs, production-only dependencies and the scanner isolated from fixture credentials. Never upload raw scans, archives or SBOMs as CI diagnostics. New findings require explicit review before editing the risk ledger.
- Report changed behavior, relevant checks, remaining failures and runtime limitations. A local workflow review does not establish that GitHub Actions passed remotely.
