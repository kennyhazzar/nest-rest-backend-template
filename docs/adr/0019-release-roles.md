# ADR 0019 — Separate migration, installation and runtime privileges

Accepted design for M5.1.

## Decision and consequences

Running schema changes in every replica would keep owner credentials in a long-lived service. The production backend image provides two one-shot jobs in order. The migrator verifies the managed catalog and commits SQL with tracking. The installer uses a different login and applies the [existing seed rules](0003-safe-bootstrap.md). Only fresh_pending accepts bootstrap administrator credentials. Disable that login and remove those credentials after installation.

Both services take the migration lock for preflight, require the exact shipped history and an initialized singleton at the expected catalog version. Backend checks the installed catalog in a restricted transaction. It can restore missing catalog grants disabled. It cannot initialize the singleton or seed an administrator. A hash, marker or privilege failure prevents startup. Only the release job performs full physical schema validation.

Development and test retain the local migration launcher. A personal operator login is separate from application and job logins. Its actions are attributable in PostgreSQL. Runtime retention still needs limited access to audit rows. Maintain an independent audit trail where stronger separation is required.

## Verification

Use [the grant matrix](../postgres-roles.md) and [production smoke](../../test/infrastructure/secure-smoke.cjs) to test positive work and denied DDL and operator writes. Keep the migration, seed and recovery suites mandatory.

[Production rollout](../production-deployment.md)
