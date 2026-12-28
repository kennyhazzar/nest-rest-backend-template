# Running the two services

Use the [deployment procedure](production-deployment.md) for a new release. For any database rewind, clone or uncertain failover, start with [recovery admission](recovery-drill.md). The supervisor, release owner and platform monitoring are required parts of this design. No application probe grants permission to boot a restored deployment.

## Start and route

1. Confirm the two approved image digests, configuration and trust material. Verify migration history, seed state, role restrictions, template eligibility and CAPTCHA stock. Confirm the deployment's operator receiver and [event ingestion](operational-signals.md).
2. Start auth-service on its private listener and verify a real authorized mTLS call. Start backend with external ingress closed. Most failures of dependencies other than PostgreSQL are capability failures. Check them before opening the relevant routes. A bound TCP port alone cannot verify the peer.
3. For the reference rehearsal allow up to 90 seconds to observe startup. Require two successful private readiness responses five seconds apart before returning a replica to service. Also check the application-specific controls below. A deployment owner must measure its actual rollout limits.

| Failure | Expected behavior | What to verify |
| --- | --- | --- |
| Draining or unavailable database | Ready and aggregate health fail. Live remains available until listener close. | Warm the probe first. Try an existing connection, a fresh one and a partial request. Verify refusal and return to normal after repair. |
| Auth unreachable, peer rejected or deadline exceeded | Close affected auth operations with the [existing transport semantics](authentication.md). An ambiguous refresh requires sign-in. | Verify both directions of trust and the server identity. Never retry a mutation automatically. |
| Quota Redis down | Login and recovery receive 503 before RPC. Actual quota excess receives 429 with Retry-After. | Check logout separately. On quota data loss apply the [900-second recovery rule](ingress.md). |
| CAPTCHA storage, current version or stock missing | Keep affected paths closed. A mandatory proof must still be consumed. | Check the versioned image, answer, one-time proof and current pepper. Redis hints can be rebuilt from PostgreSQL. |
| Mail broker or relay missing | A committed intent remains authoritative. Inspect reconciliation and outcomes. | Confirm tick and consumer, then check generation and submission history before any manual action. |

## Drain and stop

Withdraw the replica from routing, stop new producers and allow propagation time. Send SIGTERM or SIGINT to the real foreground Node process. For maintenance, withdraw backend before stopping the auth instances it still uses. Keep network, database and settlement credentials available throughout drain.

| Boundary from the first signal | Reference with a 10 s send and 5 s RPC | Action |
| --- | --- | --- |
| T0 | 0 s | Block new requests, RPCs, acquisitions, sends and scheduled work. Ready returns 503 while listening. Repeated signals share this shutdown. |
| D = B − 10 s | 15 s | Cancel remaining owned I/O. Preserve time for recording outcomes. |
| S = B − 5 s | 20 s | Force owned transports if required. Lost acknowledgements require reconciliation. |
| C = B − 1 s | 24 s | Finish the bounded resource and Nest close sequence. Allow up to 500 ms for final telemetry. |
| B | 25 s | The last watchdog terminates leaked processes with failure. A stalled event loop requires an independent supervisor. |

Backend B in milliseconds is `max(25000, mailer.sendTimeoutMs + 15000, grpc.authService.deadlineMs + 15000)`. Auth-service uses 25 seconds. Allow at least B plus five seconds from signal delivery on the rehearsal supervisor, in addition to prior routing delay. A 120 s send needs at least 140 s of supervisor allowance. Budget the actual pod termination sequence accordingly. Reject an incompatible release. Do not silently shorten the SMTP timeout.

Confirm the final close event, exit status, completed operations, both worker connections, no OOM or external kill, stopped sockets and actual elapsed time. The log alone cannot prove exit. An interrupted outstanding operation, timeout, nonzero exit, forced process termination or absent evidence requires investigation. Inspect PostgreSQL before restarting workers. [SMTP outcomes](data-recovery.md) distinguish a proven unstarted send from an unknown one.

## Resource budgets

The live probe reads process state. Ready uses a single shared database attempt with a 950 ms budget and immediate drain refusal. The aggregate probe also checks memory. Saturated pools fail the probe without adding work. The reference targets a response within one second and a drain refusal within 250 ms on a responsive event loop. Instrument the target network separately.

Production limits in [pg-policy](../libs/database/pg-policy.cjs) and [the pool owner](../libs/database/runtime-pool.ts) cover connection establishment, verified identity, individual SQL and the whole client checkout. Backend and auth leases are 10 and 6 seconds. Statement limits are 5 and 3 seconds, with a 1 second lock limit. Late responses and interrupted transactions cannot authorize an automatic retry. Keep migration, operator and inspector budgets separate. Recheck measured pool wait, throughput, memory, shutdown percentiles and recovery time for every deployment class.

See [lifecycle](adr/0027-service-lifecycle.md), [I/O](adr/0028-io-ownership.md) and [SMTP](adr/0029-smtp-drain.md).
