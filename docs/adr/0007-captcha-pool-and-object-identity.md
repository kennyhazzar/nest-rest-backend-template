# ADR 0007 — Prepare CAPTCHA stock before switching versions

Accepted in M3.

## Decision

PostgreSQL owns CAPTCHA configuration versions, generation slots, assets and challenges. Redis holds replaceable hints. Object storage holds immutable image bytes. This keeps activation and issuance consistent when Redis is empty or a generator loses an object-store acknowledgement.

| Operation | Guarantee |
| --- | --- |
| Prepare | A draft accumulates durable slots for each difficulty. A repeated batch request with the same identity and parameters returns the original result while any slot in that batch remains. Failed work has a bounded retry budget and can be reopened explicitly. |
| Activate | Lock the template and compare `expectedActiveConfigId`. Recheck the pepper and ready stock for every difficulty. Retire the old version and activate the candidate in one transaction. A partial unique index enforces one active version per template. A failed replacement leaves the current pool usable. |
| Issue | Recheck any Redis hint against the active version in PostgreSQL. Fall back to an indexed database claim. Reserve one eligible asset and insert its challenge in the same transaction. An insertion failure returns the reservation to the pool. |
| Verify | Read the object identity recorded for the issued challenge. Switching the active configuration preserves that image and the existing challenge/proof lifecycle. |

Generation records a candidate UUID and its storage identity before a conditional create-only PUT. A versioned deployment records the concrete object version and verifies the expected checksum before accepting a recovered write. A slot generation and owner fence publication of the winning candidate. Uncertain writes remain recoverable by their own object identity. Cleanup verifies the deployment namespace, database references and version before deletion. Redis hints can be rebuilt from PostgreSQL.

## Pepper rotation

Schedule a coordinated drain. Close new issuance and generation on every replica using the old pepper. Keep verification and proof consumption available until pending challenges and usable proofs are drained. Stop the old writers. Give both services the new pepper and a new public pepper ID. Prepare stock with issuance closed, activate the replacement versions and exercise image verification and protected login before reopening traffic.

A dual-pepper rollout would require both services to negotiate historical proof subjects. The maintenance window keeps the credential protocol stable. Pool exhaustion can temporarily prevent issuance. A failed candidate retains its retry window from its latest failure. Legacy or foreign objects require separate ownership evidence.

The end-to-end suite exercises concurrent activation, lost Redis hints, object recovery and the lifetime of an issued challenge. [CAPTCHA end-to-end tests](../../test/e2e/m3-captcha.e2e-spec.ts) · [Preparation and rotation](../data-recovery.md#captcha-preparation-rotation-and-retention)
