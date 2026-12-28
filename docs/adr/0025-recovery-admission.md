# 0025 Admission after restore

Accepted for M5.2.

## Context

A database can have a valid catalog and still be missing a revocation or a committed send. A restored admission row would rewind with it. A blanket logout cannot recover an omitted message or an irreversible relay acceptance.

## Decision

Keep authorization to run outside the data plane. Fence writers on both sides, including scheduled work. An independent release owner checks the exact cut, release and writer generation, the full access history and committed intents against durable evidence. Grant maintenance, process start and ingress separately. A database rewind with an unbounded gap stays closed.

## Consequences

With continuous SQL history and broker loss, use the existing fenced M3 reconciliation. If commit coverage, prior dispatch or exclusive ownership is uncertain, halt and recover history. This sacrifices availability. No blanket automatic repair, cross-site replication or delivery guarantee is implied.

## Verification

Exercise old and complete cuts in the [recovery drill](../recovery-drill.md). Count-preserving substitutions, stale permissions and session history must fail the external comparison.
