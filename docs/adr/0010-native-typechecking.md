# ADR 0010 — Native TypeScript checking

**Status** Accepted in M4.

## Decision

The backend, auth-service and test projects run the stable TypeScript 7.0.2 native checker with no emit and incremental state disabled. The dev alias `typescript-native` installs the official `typescript` package alongside `typescript@6.0.3`. Both packages ship a binary named `tsc`. Each public typecheck script runs its chosen local entrypoint through Node. Use `pnpm typecheck` or its four named scopes.

The package named `typescript` continues to provide the JavaScript compiler API to Nest CLI and ts-jest. The tools project uses that same version to check tooling and JavaScript/JSDoc in applications, libraries and tests. TypeScript 7 accepts an invalid boolean argument to a JavaScript arrow function with JSDoc overloads that admit only strings or numbers. The tooling gate rejects it. A regression test runs the actual package commands against disposable inputs. [Compiler tests](../../test/toolchain/compiler.test.cjs)

TypeScript 7 requires `esModuleInterop: true`. The root project supplies it for native discovery. The two build projects, Jest test config and tools config explicitly preserve the previous setting for TS6. The three native invocations select their required interop semantics on the command line. The callable CommonJS exports of `ms` and `supertest` use static import assignments with one rule-specific exception each. The existing CommonJS emit and decorator settings remain in force.

## Alternatives and reassessment

Replacing the package named `typescript` with 7 breaks active JavaScript API consumers. Using the native compiler for all four scopes also loses the JSDoc diagnostic. Retaining TS6 for all work remains the rollback. Reconsider removing TS6 when all active consumers support a replacement API, the overload regression still fails as expected, and the same build/runtime and coverage checks pass.
