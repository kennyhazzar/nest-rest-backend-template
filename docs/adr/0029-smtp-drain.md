# 0029 Delivery ownership at the SMTP boundary

Accepted for M5.2.

## Context

Closing the queue alone leaves both a blocking connection and a window after dispatch authorization. Blind retry on shutdown can duplicate an externally accepted message.

## Decision

Stop acquisition and publication on drain. Bound both worker connections. Keep PostgreSQL as the authority for claims and generations. Check ownership and shutdown again after beginSend and enter the provider synchronously. With proof of no invocation use the existing fenced unsent transition, preserving ordinary expiry and retry limits.

## Consequences

An ambiguous commit does not authorize SMTP. Once invocation starts, only an explicit transport result establishes acceptance or rejection. Lost acknowledgements remain unknown. Partial and unknown cases require operator reconciliation. An unsent retry consumes normal attempt budget.

## Verification

Test two owners, interruption at the committed barrier, cancellation in send, broker loss and operator decisions. See [delivery recovery](../data-recovery.md).
