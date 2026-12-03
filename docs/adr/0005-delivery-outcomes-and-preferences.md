# ADR 0005 — SMTP outcomes, notification preferences and operator recovery

Accepted in M3.

## Decision

Only the owner of the current mail attempt can authorize an SMTP submission. Claiming a cycle records `preparing`. A second transaction rechecks the recipient, account, channel, expiry, recovery or lock episode, and attempt ownership. Its commit changes the attempt to `dispatching`. The worker must receive confirmation of this commit before it calls the email provider. Completion checks the same cycle and owner.

| Observation | Durable outcome and action |
| --- | --- |
| Worker lost during preparation | The expired claim can start a new cycle within the retry budget. The old owner loses dispatch authority. |
| Temporary rejection with confirmed zero acceptance | Retry at a bounded delay, while the message is eligible. Five cycles exhaust the budget. |
| Permanent rejection | Record `failed_permanent`. An operator can investigate the cause. |
| Expected mailbox accepted with no rejection | Record `smtp_accepted`. This confirms relay acceptance. |
| Some acceptance and some rejection | Record `smtp_partial` with counts and close automatic submission. |
| Ambiguous response, or no durable result after submission | Record `outcome_unknown`. A lost database receipt permits retrying the result write. It supplies no authority for another SMTP call. |

PostgreSQL and SMTP have separate commit points. An automatic retry after a lost reply could duplicate a delivered message. An operator acting through a separate named database login can close a case, rearm one unclaimed publication, or replace an eligible proven-unsent mail. Replacement requires positive provider evidence, a stopped worker, acknowledgement of duplicate risk and the current cycle. The operator command is idempotent by request identity. A contradictory partial result for the single supported mailbox is ineligible for replacement. Recovery and account-security messages use fresh business issuance.

## Notification policy

A user with no saved preference receives optional in-app and email notifications by default. A saved empty list disables both. Creation intersects the requested and permitted channels. The final dispatch check respects a subsequent opt-out. A change after dispatch authorization cannot recall an in-flight message. The in-app feed and unread count use visible in-app rows.

Only trusted recovery issuance and an actual transition into account lock authorize mandatory security mail. A notification title, template name or caller-supplied category cannot grant this exception. The account, exact recipient and relevant recovery or lock episode must still be current.

Regression cases include lost receipts after real SMTP acceptance, retries, recipient changes and concurrent operator decisions. [Delivery integration tests](../../test/integration/m3-delivery.spec.ts) · [Operator commands](../data-recovery.md#operator-commands)
