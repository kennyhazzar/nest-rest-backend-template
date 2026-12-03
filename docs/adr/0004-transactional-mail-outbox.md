# ADR 0004 — Commit mail intent with its business operation

Accepted in M3.

## Decision

PostgreSQL owns the intent to send. User creation, password recovery, administrative reset and the transition into account lock each write their required delivery rows in the same transaction as the business change. Notification creation writes the chosen channel rows and any linked mail in that transaction. Direct mail uses a caller-supplied operation identity so a repeated request can return its original result. A conflicting request with the same identity fails.

A mail cycle has one durable outbox event. The auth service writes through its transaction-scoped repository. Backend replicas publish and consume the work. The producer transaction can commit while Redis or SMTP is unavailable. An error inserting a required intent rolls the business change back. In-app notifications become visible at commit. A linked email notification takes its outcome from its mail row.

| Outbox state | Ownership and next action |
| --- | --- |
| `ready` | A backend publisher claims due rows using PostgreSQL row locks and `SKIP LOCKED`. Each claim assigns a lease owner and increments the generation. |
| `leased` | Publish outside the transaction. A `mail-v2` job contains exactly `v`, `eventId` and `generation`. An acknowledgement updates the matching live lease. |
| `published` | Reconcile until PostgreSQL records a consumer claim. A missing or terminal broker job can return the event to `ready`. A broker connection error leaves its presence unresolved. |
| `consumed` | One transaction checks eligibility, mail cycle and generation, records the delivery attempt and consumes the event. A late acknowledgement or duplicate job cannot create a second attempt. |
| `parked` | A publication budget or deadline was reached. An operator can rearm an eligible unclaimed publication after checking its cycle and generation. |

## Consequences

Publishing directly after the business commit loses work on a process crash. Removing the event after a Redis acknowledgement loses the ability to recover a later job deletion. The retained event covers both failures while keeping BullMQ as the existing worker transport. The publication budget and SMTP attempt budget are independent. Delivery still depends on a working consumer, broker and provider before the intent expires.

The integration suite interrupts the business write, removes an acknowledged job and races claimants and acknowledgements. [Outbox integration tests](../../test/integration/m3-delivery.spec.ts) · [SMTP attempt decisions](0005-delivery-outcomes-and-preferences.md)
