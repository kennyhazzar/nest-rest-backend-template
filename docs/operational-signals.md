# Operational signals

## Collect

Collect each production process from its first byte. Consume newline-delimited v1 events against [the closed contract](../libs/observability/events.ts). Treat the small stderr bootstrap failure separately. Reject unrecognized records and count lost observation. Keep raw stdout, stderr, sender credentials, case data and request identifiers out of CI artifacts. Protect ingress, supervisor, SDK crash reporting and database audit records independently.

Register expected instances at rollout. Deduplicate by service, boot_id and seq. Persist cursors across windows. A gap, changed drop counter, missing heartbeat or invalid record makes that window incomplete. Retire a cursor only after confirmed removal of the replica. Heartbeats run every 15 seconds. Monitor the collector and receiver from a separate failure domain. Correlate selected traces by server request ID and call ID in protected storage. Never group metrics by ID, account, address, URL, arbitrary error text or exception.

Use [measurements](../libs/observability/measurements.ts) for bounded HTTP and RPC histograms. Preserve client and server sides separately. Merge corresponding buckets before taking a percentile. Use closed 60-second auth windows. A server rejection, a deliberate denial and an unreachable channel carry different evidence. Missing transport evidence cannot establish a TLS cause.

## Sample the database once per deployment

Every 15 seconds run one non-overlapping job in the approved backend image with both runtime profile variables set to production. Mount the [snapshot profile](../config.production.inspect-snapshot.yaml.example) through an absolute CONFIG_FILE path, the database CA, [only the snapshot login](postgres-roles.md) and an empty tmpfs at `/run/inspection` owned by UID 1000 with mode 0700.

```sh
node dist/apps/backend/apps/backend/src/operations/inspect-cli.js snapshot
```

The budget is 5 seconds. Require process exit 0, one valid aggregate report with code OK and its matching private `/run/inspection/cases.json` sample. Securely transfer the private sample to the authorized reconciler and dispose of the mount. A failed, stale, oversized or unpaired sample cannot replace the last known state. Keep a single authoritative observation per database. Summing replica copies overstates the backlog.

Dashboard pending mail counts unexpired, nondeleted queued and retry-wait messages without a terminal time whose current outbox cycle is ready, leased or published. A future retry is pending even before becoming due. The inbox count includes unread, nondeleted, visible in-app records. [Shared predicates](../libs/database/delivery-predicates.ts) keep these distinct from overdue work, missing publications, parked work and completed submissions. Use committed lock_alert intents to count new lockouts. A request to an already locked account creates no new transition.

## Evaluate and escalate

Use the [reference rules](../libs/observability/rules.ts). Each rule advances once per completed window. These thresholds describe the rehearsal profile. Calibrate them against real traffic and independently test silence.

| Rule | Trigger | Owner and action |
| --- | --- | --- |
| OBS_GAP | Gap, drop, 45 s silence or two failed samples | Platform checks expected sources and reconstructs gaps. Reconcile before clearing. |
| AUTH_IO | At least 3 technical failures and at least 5% of 10 or more client calls in a minute. Peer rejection or unknown refresh is urgent. | API owner checks server, network and PostgreSQL. Reconcile unknown effects. |
| AUTH_LATENCY | p99 above 2500 ms in two consecutive windows with at least 100 calls each | API owner checks pool wait, hashing capacity and TLS. Low volume is insufficient data. |
| AUTH_PROTECTION | At least 10 HTTP 429 responses on POST login and forgot-password in a minute or 3 committed lockouts in five minutes. Quota loss is urgent. | Security checks quotas and verified availability without including IP addresses. |
| DELIVERY_LAG | Two consecutive late samples. Overdue above 30 s, published age above 120 s, expired claims or tick age above 30 s while enabled. Parked or invalid publication is urgent. | Worker owner checks current cycle, queue, ACL, consumer and relay independently. |
| SMTP_CASE | First complete sample showing a new partial or unknown outcome. Escalate after five minutes unresolved. | Delivery operator checks [the recorded outcome and decision procedure](data-recovery.md). Preserve the historical result. |
| STOP_FAILED | Failed drain, exceeded budget, forced termination or remaining work | Platform checks the supervisor and prior generation. Require a reviewed outcome before clearing. |

Two complete healthy windows clear ordinary incidents. A missing window cannot count as healthy. Reviewed shutdown and positively resolved SMTP cases use one confirming sample. Persist the SMTP ledger separately. Disappearing history, a mismatched decision or a missed sample cannot resolve an incident.

## Deliver

Commit the cursor, private case state, rule state and pending alert together in the platform's durable store before sending. Send only the eight fields accepted by `isAlert` through an authenticated HTTPS channel. Deduplicate on incident_id and revision. A timeout, 503 or lost acknowledgement requires retrying the same revision. Preserve unresolved revisions through restart. Escalate a missing acknowledgement to the independent monitor after 30 seconds in the rehearsal profile. Verify positive receipt and recovery with the actual on-call owner before rollout.

The [loopback receiver test](../test/infrastructure/operational-signals.cjs) exercises the reference protocol. The template supplies no hosted monitoring backend, personal routing or production persistence. See [production events](adr/0030-production-events.md) and [snapshot decision](adr/0031-operations-snapshot.md).
