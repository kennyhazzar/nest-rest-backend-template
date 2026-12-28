# ADR 0024 — Shared admission for login and password recovery

Accepted design for M5.1.

## Decision and consequences

Independent process counters multiply the allowed attempts across replicas. Use a dedicated Redis endpoint, DB 0, deployment namespace and quota identity. The key combines the operation and a digest of the canonical client IP. The digest is pseudonymous. Restrict access to it.

One [Lua script](../../apps/backend/src/common/throttle/auth-quota.ts) uses Redis time and records at most ten admissions per key. A sliding window admits ten logins per 60 seconds or three recovery requests per 900 seconds. The next request starts a block for that window. Later requests do not extend it. Return 429 with Retry-After in seconds. A timeout, bad state or unavailable service returns 503 before calling auth. Local counters continue to serve unrelated operations.

A lost reply can consume a slot. Redis data loss can remove a block. Run a protected noeviction instance with monitored capacity and a recovery policy. Account lockout and single-use proofs remain in PostgreSQL. Network admission limits still matter for NAT, IPv6 address churn and distributed traffic.

## Verification

Use [counter tests](../../test/unit/auth-quota.spec.ts) and [two production replicas](../../test/infrastructure/secure-io-edge.cjs). Check simultaneous requests, mapped addresses, block expiry, a replica restart, outage and unaffected logout.

[Production rollout](../production-deployment.md)
