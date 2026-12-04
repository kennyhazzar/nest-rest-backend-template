# ADR 0011 — Production emit and test transformation

**Status** Accepted in M4.

## Decision

Nest CLI 11 and TypeScript 6 emit both CommonJS applications. The two Nest projects keep their existing output paths, assets, watch/debug commands, source maps and legacy decorator metadata. Jest and ts-jest remain the transformer pipeline for unit, coverage, integration and E2E. Keep the existing Node VM/Fastify plugin bridges and component coverage floors. [Build verifier](../../scripts/verify-build.cjs) · [Coverage policy](../../test/coverage-baseline.json)

## Evidence and alternatives

In the comparison on the accepted M3 source, stock Nest SWC first failed on the configured aliases. After setting its base URL it put the backend entrypoint in the auth output and omitted shared modules. Webpack/SWC emitted a bundle layout that failed the same packaging contract. A custom per-file SWC implementation produced the required runtime files but would make the template responsible for aliases, assets, watching, debugging and incremental rebuilds.

The SWC Jest transformer passed all 374 existing unit tests. Under identical coverage globs it counted 286 source files where ts-jest counted 354. Auth-service branch counts changed from 358/447 to 239/271. A passing test run with different measurement denominators would invalidate the accepted regression baseline.

## Reassessment

Consider a different builder when both entrypoints, packaged assets, source maps, Nest metadata/DI, watch/debug and full Docker startup hold and comparable measurements justify the maintenance cost. Consider a different test transformer when the same files, meaningful branches, source locations and mock/interop behavior are verified, or after a separate reviewed change to the coverage measurement itself. The 85% coverage objective remains independent of this decision.
