# 0028 Resource ownership and deadlines

Accepted for M5.2.

## Context

A timer racing a promise can return control while the database, sockets or a stream stay active. Reusing an unknown session can pass transaction state to another request.

## Decision

Keep pg and Drizzle, explicitly own transactions through BEGIN, settlement and release. Separate checkout, statement, lease and probe limits. Invalidate the affected connection on expiry. Share one readiness attempt. Track streams until completion and cancel owned transports at their cutoffs. Keep separate job profiles and budgets.

## Consequences

A lost COMMIT response has an unknown outcome. Reconcile from authoritative state before further action. A closed socket cannot prove server rollback. Driver-specific hooks require contract tests on upgrades. Large legitimate operations must fit the measured budget or be split.

## Verification

Exercise stalled startup, query and settlement, late connect, lease reuse, concurrent probes and stream cancellation. See [process budgets](../operations.md).
