# ADR 0009 — Coordinated upgrade and recovery of legacy state

Accepted in M3.

## Decision

Deploy the backend, auth service, workers and shared configuration in one maintenance window. Older producers can still enqueue plaintext, and an older sender can submit a message while the new system is classifying its history. A mixed-version rolling upgrade cannot establish which process owns that work.

1. Rehearse on a protected restored copy. Establish ownership of the database, queue namespace and object storage. Close new producers, retries, CAPTCHA issuance and generation. Drain in-flight SMTP and confirm that the old workers and sockets have stopped. Keep the old pepper available for existing images, verification and proof consumption until challenges and usable proofs have drained.
2. Apply `0002_m3_expand`. Convert legacy state in resumable batches, then apply `0003_m3_enforce`. An installation preceding the session schema runs its historical credential invalidation once. An installation already on that schema preserves current sessions and epochs.
3. Preserve existing grant identities and effective access. Equivalent permission duplicates require verified local ownership before merging. Conflicting grants or ambiguous CAPTCHA configuration choices require explicit resolution. Legacy assets stay isolated until their object identity is established.
4. Mark non-deleted legacy mail reported as sent `legacy_reported`. Other old mail becomes `legacy_hold`. Previously sent in-app notifications can remain visible. Legacy email statuses provide historical evidence only. Clear legacy mail subject, variables and free-text errors. Conversion creates no outbox event and authorizes no SMTP submission.
5. Keep new delivery disabled and outgoing SMTP isolated. Purge only the three named legacy queues after verifying the deployment, Redis database, prefix and stopped processes. Prepare CAPTCHA stock and confirm current keys, recovery issuance, the notification feed and protected login before restoring traffic.

## Recovery limits

Each committed conversion batch gives the next run a restart point. A failed preflight or inconsistent history leaves writers closed. After scrubbing payloads, creating new work or rotating the pepper, the supported recovery paths are a forward repair or a coordinated restore of database, object versions and configuration. An old binary alone cannot reconstruct discarded state.

Restoring an earlier database can revive credentials and jobs, discard later commits and rewind nonce allocation. Keep outbound delivery isolated, select a fresh encryption write key and make an explicit reconciliation and reauthentication decision. A restore cannot recall an SMTP acceptance. Backup and replica retention continue to apply to historical plaintext.

Migration regressions check old sessions, interrupted conversion and historical records. The operational guide specifies the commands, ownership proofs and cutover checks. [Migration regression tests](../../test/infrastructure/m3-migration.cjs) · [Maintenance runbook](../data-recovery.md#upgrading-an-existing-installation) · [Delivery key lifecycle](0006-sensitive-delivery-payloads.md)
