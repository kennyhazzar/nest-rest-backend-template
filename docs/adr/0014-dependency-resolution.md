# ADR 0014 — Targeted dependency resolution

**Status** Accepted in M5.0. Advisory decisions are recorded separately.

## Decision

Use the integrity-pinned pnpm 11.29.0 and one lockfile for both apps. Remove only the two MJML roots. Removing imports alone would keep unnecessary packages in the build. Dropping every optional dependency would also disable platform packages used by the native tools.

Recompute the affected peer resolution with pnpm. The Webpack minimizer has optional peers for `cssnano` and `svgo`. The old lock could retain them after the mail compiler disappeared. Re-resolve those peer edges without the unused implementations, then regenerate with the final workspace settings. Remove the orphaned `htmlnano`, `svgo` and `postcss-selector-parser` overrides. No optional-peer suppression is needed in the final configuration. Reassess the peer graph if a new build plugin uses either minimizer.

| Retained line | Selected version | Reason |
| --- | --- | --- |
| http-cache-semantics | 4.3.0 | Resolve the compatible cacheable-request path |
| protobufjs | 7.6.6 | Preserve gRPC loading, postinstall and wire contracts |
| semver 6 | 6.3.2 | Patch the older line independently of version 7 |
| minimatch 11 | 11.0.10 | Patch the compatible glob path without forcing older consumers across majors |

These are lockfile resolutions. No permanent override for these four updates is necessary. A parent pin outside a patched range requires a separate compatibility decision. Never apply a blanket audit fix or infer the safety of another installed version from one patched copy.

## Verification

Compare package identities, integrity, lifecycle approvals and peer constraints. Run frozen installation and `pnpm peers check`, both compiler paths, native tests, build and the RPC suite. Check both npm scopes and the physical production inventories under [ADR 0016](0016-supply-chain-checks.md). New advisory paths require owner review. A clean install alone cannot settle that decision.
