# 0031 Database snapshot and operator signals

Accepted for M5.2.

## Context

Summing a shared backlog across replicas gives incorrect counts. Last publication age differs from the next reconciliation time. A disappeared decision record cannot prove resolution of a partial submission.

## Decision

Use one read-only snapshot per deployment interval and separate reader credentials. Distinguish current outbox cycle, overdue work, published age, expired claims, pending mail, visible notifications and security lock transitions. Join the private case history outside the service. Evaluate bounded process events independently per producer and RPC side.

## Consequences

Persist observation checkpoints, incident revisions and receiver acknowledgements externally. A gap or low sample size cannot clear a case. Verify relay and operator decisions separately. The platform supplies a durable scheduler, storage, receiver and independent silence monitor.

## Verification

Use real SQL fixtures, independent expected counts and a local HTTPS receiver with lost acknowledgement and restart. Calibrate [operational rules](../operational-signals.md) on the deployment.
