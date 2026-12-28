# Database upgrades and delivery recovery

Before any database restore or failover with uncertain history, follow [closed recovery admission](recovery-drill.md). The delivery procedures below apply within that sequence. Preserve direct-mail template review, reconciliation and the manual handling of ambiguous outcomes.

## Fresh installations

Give both applications the same PostgreSQL database, deployment-specific delivery keyring, CAPTCHA pepper and public pepper ID. Supply a dedicated lower-case CAPTCHA storage namespace and a bucket with versioning enabled. Store the keyring outside PostgreSQL. Production runs the [migration and bootstrap jobs](production-deployment.md) separately, before starting either application. The initial bootstrap installs roles, grants, administrator and templates in one transaction. Prepare CAPTCHA stock through the admin API before opening a login path that requires it.

New migration files use the Drizzle journal and statement breakpoints. Write transactional SQL. PostgreSQL must accept the operations within the runner's transaction. Keep transaction control and operations such as concurrent index builds outside these files. Every migration commits its tracking row and schema changes together. The advisory lock is specific to the target database and survives individual migration commits. A busy runner can exit with `MIGRATION_BUSY`. Retry after the current owner finishes. On history, checksum or physical schema mismatch, keep writers closed, preserve the database and compare with a known backup. Manually inserting an inferred tracking row can replay a credential epoch change.

## Upgrading an existing installation

1. Rehearse on an access-controlled restored copy. Record counts and timings. Verify the backup can be restored, and inventory all database writers, queues, bucket versions and old workers. Preflight database privileges, free space and DDL lock duration. Keep the old binaries, keys and deployment configuration available for the restore rehearsal.
2. Close ingress for operations that submit new work. Stop old producers and new job acquisition. Let already running workers finish, then confirm worker processes and SMTP sockets have stopped. Record unresolved submissions for manual review. Preserve the existing CAPTCHA pepper during drain. Close new issuance/generation while serving existing image/verify/proof consumption until no pending unexpired challenges or unconsumed unexpired proofs remain. Stop the remaining writers.
3. Apply `pnpm drizzle:migrate --maintenance --through 0002` with `CONFIG_FILE` pointing at the intended deployment. A pre-session-schema database also applies the historical sign-in/reset invalidation once. An existing session-schema database preserves current epochs. Expand, backfill and enforcement have separate durable checkpoints.
4. Run `pnpm drizzle:migrate --maintenance --captcha-map <absolute-mapping-file>`. Supply a JSON object with `pepperId` and `activeByTemplate` when migrating CAPTCHA. The mapping associates a template UUID with its chosen historical config UUID or an explicit null. Inspect ambiguous permissions individually. An equivalent duplicate group can be merged only after the owner confirms the IDs are deployment-local, no references depend on the discarded IDs, and supplies `permissionIdsLocal: true` and an absolute `permissionReport` filename prefix. The runner writes uniquely named ID reports. Resolve conflicting grants through a reviewed change of the source data. Keep grants disabled or tombstoned according to their original effective state.
5. Verify the full migration prefix, zero unresolved conversion records, unchanged existing M2 sessions/epochs and no delivery work for legacy mail. Review the old statuses separately. The converter clears legacy mail variables and free-text diagnostics, marks ambiguous historical submissions `legacy_hold` and retains identity and technical history. Legacy assets stay isolated until their ownership is established. Restarting the conversion resumes from committed batches.
6. Keep `delivery.workersEnabled: false` and isolate outgoing SMTP. Purge old jobs with the operator procedure below. Both applications must now use the same release and keys. Prepare each required new CAPTCHA version, verify its image, proof and login in the isolated deployment, then activate it. Enable delivery and reopen ingress after checking preferences, recovery issuance and feed behavior.

A restored broker must stay isolated from outgoing mail. SQL scrubbing and live queue cleanup leave WAL, replicas, old snapshots, backups and any already delivered messages subject to their own access and expiry policies. Restoring a pre-upgrade backup can resurrect old credentials, jobs and plaintext. After outgoing traffic has resumed, record later database commits and possible SMTP acceptances before deciding whether to restore. Use an approved forward repair or coordinated restore and explicit reauthentication policy.

## Switching from MJML to HTML

This procedure applies after the coordinated M3 upgrade. There is no new SQL migration, role grant, seed rewrite, queue purge or session invalidation. On a fresh installation bootstrap first. Check all seven template types. The four file fallbacks cover welcome, reset, notification and the dormant magic-link path. Contact and OAuth templates can lack a fallback while unused. Provide tested overrides before enabling them.

Run the candidate from its own build or runtime image with a dedicated check-only `CONFIG_FILE` and separate secret-store supplied `M3_OPERATOR_DSN` described in [Operator commands](#operator-commands). Use a named non-superuser operator on the configured database. The check needs schema access and SELECT on the following columns in `public`.

| Table | Columns |
| --- | --- |
| mail_template | name, isActive, deletedAt, content |
| mail | id, templateKey, purpose, origin, state, expiresAt, cycle |
| delivery_outbox | mailId, cycle, state |

```sh
node dist/apps/backend/apps/backend/src/modules/mail/infrastructure/operator-cli.js --check-templates
```

The command takes a read-only repeatable-read snapshot. It uses no request file, payloads, worker, SMTP or Redis. It reports fixed template statuses and aggregate counts. Exit 0 means the snapshot passed, 2 means a business blocker, and 1 means a technical failure, including insufficient visibility. Any failure stops cutover. A snapshot is valid only until a writer changes the data.

1. Rehearse on a protected copy. Prepare reviewed HTML/HBS for incompatible overrides. Preserve the expressions, URL meaning, locale, escaping, layout and both notification shapes. Exercise old and new binaries against synthetic Mailpit messages. Never save rendered sample values as the new template. Keep backups, bodies, tokens and operator credentials out of Git and CI.
2. Freeze catalog writes and new producers in both services. Resolve arbitrary pending direct contexts on the old version before switching. Drain in-flight deliveries, stop acquisition and publishing, reconcile leases and stop all writers. Disabling workers alone can leave recovery active. Re-run the check.
3. Investigate every blocker below. For an authorized content repair lock the exact rows in one short transaction and compare ID, previous content, timestamp and state against the reviewed copy. Change only `content` and `updatedAt`. Roll back the entire operation on a mismatch or unexpected row count. Preserve names, subjects, system keys, creation times, activation flags and tombstones. Never clear a bad override to force fallback or rewrite mail, outbox, payloads or Redis.
4. With writers still stopped, require exit 0 from the candidate. Confirm all expected producers have usable templates and keys. Deploy both services together, verify synthetic delivery, then restore workers and ingress. Monitor permanent failures and queue counts. A pending message resolves its template again. A template edit cannot recall a previously prepared message.

| Observation | Operator action |
| --- | --- |
| Active incompatible source, missing required source, NULL activation or invalid sample | Repair the reviewed content or resolve ambiguous state explicitly. Any required template must remain usable. |
| Inactive legacy or deleted record | Preserve the state. Repair before enabling. Investigate any dependent live work. |
| Preparing, dispatching, leased, parked or unavailable | Stop and reconcile with the delivery policy. Check the outbox for the same mail and cycle. Do not mark the job complete manually. |
| Live non-magic direct message | Finish it on the old release or postpone. Its arbitrary encrypted context cannot be certified from the current template, even if a fallback now exists. |
| Compatible queued or retrying message | Keep identity, generation, cycle and expiry. Verify changed templates against the producer contract before resuming. |
| Expired or terminal message | Keep the original deadline and terminal cleanup. No automatic resend, including partial, unknown and legacy outcomes. |

Before commit a content repair can be rolled back. Afterwards use the verified compatible HTML if the old code must return. Running an older vulnerable release requires a separate decision and closed traffic. Do not restore queues, session history or cleared payloads just to retry. A permanent format failure requires a new eligible business request, including fresh recovery issuance. Follow [key recovery](adr/0006-sensitive-delivery-payloads.md) and [maintenance restore](adr/0009-coordinated-maintenance-upgrade.md) for disaster recovery.

## Delivery keys and outcomes

`DELIVERY_PAYLOAD_KEYS` supplies a JSON object mapping public key IDs to base64-encoded random 32-byte keys. `DELIVERY_ACTIVE_KEY_ID` selects the write key. Distribute the same complete ring to both apps before switching the write ID. Use distinct key material per deployment and never reassign an ID. Retain the old key while live payloads use it and while exact replay of retained direct/operator requests is required. Retire expired keys under the deployment secret-store policy. A missing historical key pauses SMTP job acquisition on the affected replica. Publication of references, outbox reconciliation and expiry cleanup can continue. Restore the complete ring and roll the replica to resume processing. An invalid authentication tag cannot authorize a send.

Envelopes use AES-256-GCM with authenticated mail identity, purpose, recipient, recovery reference, epoch and expiry. Nonces combine random bytes with a non-cycling PostgreSQL sequence. Preserve the sequence on normal restart. After restore, point-in-time rewind, promotion with lost writes or cloning, install a fresh write key **before the first write**. Reusing the old key with a rewound sequence violates its uniqueness guarantee. Keep required old keys for decryption only. Restrict sequence reset/DDL privilege to the migration owner.

The backend writes `mail-v2` jobs with a version, outbox event ID and generation. An acknowledged Redis job remains subject to reconciliation until a PostgreSQL consumer claim exists. The consumer records its dispatch boundary before calling SMTP. A worker lost during preparation can be retried under a new cycle. A worker lost during submission can leave an unknown outcome. A partial response records accepted/rejected counts. Neither outcome triggers another automatic submission. `smtp_accepted` means the relay accepted the envelope. Mailbox receipt requires independent evidence.

Optional notifications default to in-app and email when the user has never chosen channels. Saving an empty list disables both. The preferences endpoint returns the effective channels. Mandatory recovery and account-lock messages require valid current security state. The in-app feed exposes visible events per user. Recheck the current authorization, recipient and recovery validity before addressing a delivery failure.

## Operator commands

For production set both `APP_PROFILE` and `NODE_ENV` to `production`. Use an absolute path to the [operator profile](../config.production.operator.yaml.example). List all service logins. Supply only the action-specific fields shown there. The personal DSN contains an explicit user, password, host, port and database, without query or fragment. Set the CA in the database profile. Use the same DNS name as the configured endpoint. See the [grant procedure](postgres-roles.md).

Use `node dist/apps/backend/apps/backend/src/modules/mail/infrastructure/operator-cli.js <request.json>` with `CONFIG_FILE` and a secret-store-supplied `M3_OPERATOR_DSN` for the configured database. Provision a distinct, named non-superuser LOGIN that belongs to the NOLOGIN role `m3_delivery_operator`, with the necessary table, sequence and schema privileges. The application service identity is ineligible. Restrict the input file to the operator. CLI output contains technical references. Record case evidence separately under controlled access.

Every mail decision supplies its own UUID `requestId`, `mailRef` and `expectedCycle`. Repeating the identical command with the original identity returns the existing result. A conflicting command or stale cycle requires fresh review.

| Action | Required evidence and result |
| --- | --- |
| `close_case` | Record an operator decision for one terminal case. No send occurs. |
| `rearm_publication` | Supply `expectedGeneration` for one parked, unclaimed outbox publication. Repair the underlying queue problem first. |
| `replace_proven_unsent` | Provide `evidenceRef` and `stoppedWorker` UUIDs, `proof: "provider_confirmed_nonacceptance"` and `duplicateRiskAcknowledged: true`. The provider evidence and process stop must have been established independently. For a direct message supply a fresh `direct` object with subject and context. Only an eligible replacement creates a new intent. Use normal fresh business issuance for recovery and account security messages. |

For a legacy queue cutover, pause v2 delivery and stop every legacy producer and consumer first. Establish exclusive ownership of the exact Redis deployment, database and `bull` prefix independently. Put the deployment UUID in `bull:m3-cutover-owner` using the deployment's authorized Redis administration process. Use a protected operator request with `action: "purge_legacy_queues"`, `prefix: "bull"`, the numeric `database`, matching `deploymentId`, `exclusiveNamespaceConfirmed: true` and `allLegacyProcessesStopped: true`. The CLI works on the three named legacy queues and returns counts. Unknown ownership, jobs still in flight, scheduling state or unaccounted job hashes require investigation before reopening. Never copy old job data or diagnostic logs into a case report.

## CAPTCHA preparation, rotation and retention

Create a draft under `/api/v1/admin/captcha/templates/:id/configs`. Prepare each difficulty using `POST /api/v1/admin/captcha/configs/:id/generate-batch`. Repeat the original UUID, config, count, difficulty and retry mode after a lost response. The original result is available while any slot in the batch is retained. Use a fresh UUID for an explicit retry of failed work. Check authoritative inventory and a ready candidate, then activate with `expectedActiveConfigId` (null for first activation). A stale expected version or insufficient stock requires a fresh read. Existing challenges use their original object version through verification and proof consumption. The backend rebuilds Redis hints from PostgreSQL.

Keep `CAPTCHA_HASH_PEPPER` and `CAPTCHA_PEPPER_ID` together. For rotation, close `CAPTCHA_ISSUANCE_ENABLED` and `CAPTCHA_GENERATION_ENABLED` on all replicas with the old key, drain pending challenges and proofs, and stop old writers. In maintenance deploy the new key and distinct public ID to both apps, enable generation with issuance closed, prepare replacement versions and activate them before opening issuance. Confirm a synthetic image/answer and real protected login through both binaries before admitting traffic. Preserve the database namespace marker and bucket versions during restore. Legacy or foreign objects require separate ownership evidence.

Failed CAPTCHA candidates remain available for an explicit retry for `retention.configHistoryDays` after their most recent failure. The default is 30 days. Once this period and the terminal slot's own retention period have elapsed, bounded cleanup removes eligible children before their configuration. An asset, challenge or proof that still needs a row keeps it alive.

`retention.*` configures integral days per entity. Refresh rows have a minimum of their own JWT expiry plus five minutes and one day. Sessions retain absolute expiry plus five minutes and seven days, and all referenced child history. Recovery, magic-link, proof, challenge and asset records also have enforced floors. Terminal mail defaults to 90 days, operator decisions to 180 days, and deleted/read/unread in-app records to 30/90/180 days. See the complete policy in `config.yaml.example`. Cleanup rechecks current state and dependencies in bounded transactions. Choose longer product/legal windows through configuration and verify live-state eligibility on a restored copy before changing a retention policy.
