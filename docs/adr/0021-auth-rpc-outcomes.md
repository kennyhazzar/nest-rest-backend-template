# ADR 0021 — Bounded authentication calls and uncertain outcomes

Accepted design for M5.1.

## Decision and consequences

Each of the seven unary operations uses one absolute deadline, defaulting to 5 seconds in the example, with a configurable range of 250 to 15000 ms. Automatic retries and service-config overrides are disabled. HTTP disconnect cancels pending work on the caller. The server rejects expired, cancelled or invalid calls before dispatch. Once admitted, the handler keeps the transaction rules for login attempts, proof consumption, revocation and required notifications.

A cancelled wait cannot undo a commit. Retrying an uncertain rotation can trigger family revocation. Clients must discard the previous pair and sign in again when the refresh outcome is unknown. A failed logout clears local credentials but cannot confirm revocation. A dependency failure returns a safe 503. Expected denials keep their business semantics. Never log token material or return raw transport errors.

This bounds caller waiting. CPU work, database transactions, a disconnected socket and client-side timeout handling have distinct lifetimes. Measure queueing, cold TLS and p99 on the target hardware before adjusting deadlines.

## Verification

Exercise [seven deadlines and cancellation](../../test/unit/auth-rpc-lifecycle.spec.ts) and [transaction barriers](../../test/infrastructure/secure-rpc.cjs). See the [client recovery procedure](../authentication.md).

[Production rollout](../production-deployment.md)
