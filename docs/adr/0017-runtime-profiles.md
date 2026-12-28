# ADR 0017 — Explicit runtime profiles and secret boundaries

Accepted design for M5.1.

## Decision and consequences

The image default and a copied development file alone cannot identify a production deployment. Each launcher supplies APP_PROFILE and NODE_ENV. Both must match host.environment before the process can start. The executable determines the role. Production also requires an absolute CONFIG_FILE and an exact role in the file. The [common loader](../../libs/common/runtime-profile.cjs) accepts only the schema for that role and operator action.

Production parses YAML first and resolves whole scalars once. This preserves secret strings containing line breaks or YAML punctuation. Type conversion is explicit. Configuration providers disable implicit process environment lookups. Keep untrusted debug switches, alternate trust roots and credentials for other roles out of the environment. Private keys and CA files are read once per process from a read-only mount. Rotate them by replacing instances.

Development and test keep the existing substitution order. A launcher that controls all three selectors and the filesystem is trusted. The loader cannot enforce a cluster admission policy. Restrict launch privileges and inspect the actual mounted file and environment names before release.

## Verification

Run [profile tests](../../test/unit/runtime-profile.spec.ts) and negative entrypoint checks in both images. Exercise successful role profiles separately from the legacy local path.

[Production rollout](../production-deployment.md)
