# ADR 0008 — Retain replay evidence and clean up by dependency

Accepted in M3.

## Decision

The backend runs bounded cleanup using PostgreSQL time, indexed expiry or state predicates and row locks. It rechecks eligibility and dependent rows before deletion. A single age limit on creation time could erase a consumed refresh token while a replay could still revoke its session family. A cascading delete could remove live children or exceed the batch limit.

| Data | Eligibility and default retention |
| --- | --- |
| Refresh tokens and sessions | Keep every refresh generation until its own expiry plus five minutes and at least one day. Keep a session until its absolute expiry plus five minutes and at least seven days, and until all its refresh rows are gone. Revocation or consumption alone never makes either row eligible. |
| Recovery, magic links and CAPTCHA proofs | Keep recovery history for at least seven days after expiry, magic links and proofs for at least one day. A live related delivery or payload protects its recovery row. |
| Challenges, assets and configuration | Expire pending challenges first. Keep terminal challenges for at least seven days after expiry and while proofs or attempts reference them. Keep referenced assets and apply at least one day's asset grace. Default build history is seven days. Failed and retired configurations default to 30 days and require their assets and slots to be gone. A failed candidate's clock starts at its latest failure. |
| Delivery | Terminal outcomes and expiry make sensitive payloads eligible for removal. Keep closed or consumed outbox history for seven days when the cycle is finished and has no live attempt. Finished attempts default to 30 days. Partial and unknown outcomes retain the longer mail window. Terminal mail defaults to 90 days and is removed only after its dependants permit cleanup. Operator decisions default to 180 days. |
| In-app notifications | Defaults are 30 days after deletion, 90 days after the last update of a read notification and 180 days after creation. RBAC and template tombstones have no periodic cleanup. |

## Consequences

The configurable day counts apply on top of state and dependency checks. Enforced security minimums preserve replay detection and valid proof use when a deployment shortens other windows. Reference checks and child-first batches bound the effects of foreign keys. A stopped sweeper delays physical deletion while credential expiry remains effective. Historical idempotency is bounded by the lifetime of the retained record.

Separate indexes serve refresh lookups by user and session, expiry scans, due outbox claims and eligible CAPTCHA stock. These indexes add write and storage cost. Evaluate plans against representative distributions when changing predicates or batch sizes. Object cleanup can lag SQL cleanup during an S3 outage and must resume against the same owned object identity.

The regression suite exercises retained replay evidence, foreign-key dependencies, terminal mail and configurable windows. [Retention integration tests](../../test/integration/m3-retention.spec.ts) · [Configuration defaults and minimums](../../apps/backend/src/modules/retention/retention-policy.ts)
