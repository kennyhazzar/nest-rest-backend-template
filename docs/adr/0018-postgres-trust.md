# ADR 0018 — Authenticated PostgreSQL sessions

Accepted design for M5.1.

## Decision and consequences

The pools, migration job, seed job, preflight and operator use the same [driver policy](../../libs/database/pg-policy.cjs). Production requires structured fields, DNS, a verified chain and a matching DNS SAN. A private CA replaces built-in trust for that client. An operator DSN supplies only a named login and password after the endpoint matches. It cannot change transport options. A driver-parsed URL could otherwise replace verified settings.

Check the active login, primary status, database and TLS on the connected session. Runtime roles must also pass the privilege checks. A failed check ends the connection. Pool acquisition has a finite verification budget. The auth transaction uses bounded statement and lock waits. Database errors after an admitted mutation can leave the caller uncertain about its outcome.

Schema generation uses [offline Drizzle configuration](../../drizzle.config.ts). Only the transactional runner applies SQL. A compatible endpoint must preserve session ownership and advisory locks. A transaction-pooling proxy is unsuitable for release jobs.

## Verification

Exercise [TLS negotiation](../../test/unit/postgres-tls.spec.ts), [operator endpoints](../../test/unit/operator-endpoint.spec.ts), migrations on fresh and upgraded fixtures, then check effective grants and pg_stat_ssl at deployment.

[Production rollout](../production-deployment.md)
