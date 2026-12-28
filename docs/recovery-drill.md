# Recovery admission and rehearsal

The objective is zero lost confirmed intents inside the declared failure model and no blind repeat of an ambiguous send. Receipt in a mailbox is outside the SQL guarantee. A restored database can be consistent and still omit an acknowledged commit. The release owner must keep the admission record outside that database, independently protected against rollback. Reserve a new operation ID and record the deployment, immutable image pair, target identity, authorized cut, storage and secret versions, owner, timestamps, expiry and decision at every step. Expiry or a changed input closes admission.

## Control sequence

| State | Allowed activity | Evidence for the next permission |
| --- | --- | --- |
| R0 closed | Control plane only | Disable automated rollout, restart and scale-up. Inventory writers, credentials, dispatchers, GC, retention, scheduled jobs and personal operator access. |
| R1 isolated | Fence old writers and prepare transfer | Drain the source and verify terminated connections. Deny source access at the network and credential layers. Block customer mail, old brokers, unapproved storage and ingress. A training fixture has its own resources and cannot operate on a live installation. |
| R2 restored | Trusted transfer, target administration and temporary readers | Verify source lineage, archive integrity, target ownership and timeline independently. Use a clean destination. Establish the fresh write key before any new application write. |
| R3 reconciled | Read-only checks and a separate operator decision | Require complete access and intent history, [offline verification](#offline-verification), positive secret and authority checks and externally verified dispatch outcomes. Accept only the reviewed maintenance operation. |
| R4 maintenance | Migration owner, then temporary installer without admin | Validate the exact journal and catalog through the transactional job. Reconcile installation, revoke temporary privileges, test negative permissions and run the template check. Repeat inventory and history checks. Authorize all background writers, including GC and retention, before boot. |
| R5 internal | Auth, then backend behind closed ingress with delivery disabled | Verify the two identities, private probes twice, real mTLS call, negative access controls, CAPTCHA stock and telemetry. A closed mail worker alone cannot isolate backend. |
| R6 delivery | Explicit coordinated restart with authorized broker and delivery | Check the consumer, successful reconciliation, controlled sink and operator visibility. Keep partial and unknown cases separate. Verify no duplicate effects. |
| R7 admission | Only the approved [route set](ingress.md) | Confirm platform controls and the agreed availability, recovery and load measurements. The rehearsal only authorizes simulated traffic inside the fixture. |

On any failure, close access and preserve protected evidence. Never start the normal backend to unblock an unresolved inspection. Repair on a fresh isolated branch. Do not repair by modifying account authority, queue outcomes, asset references or migration tracking manually. Rollback requires a tested, protected and compatible pair with current policy, keyring, credentials and data. A previous image digest alone cannot establish that compatibility.

## Evidence independent of the target

- Require a trusted backup chain and demonstrable coverage through the acknowledged cut. For a coordinated transfer confirm the final write barrier, all commit positions, replicated or archived WAL continuity and no writers on the old branch. A successful dump, maximum timestamp and matching counts are each insufficient. An older restore or uncertain promotion stays closed. Forced login alone cannot repair missing revocations or missing messages.
- Compare protected sets and state transitions for role membership, blocked/deleted accounts, permissions, session IDs, epochs, consumed refresh generations, reset and CAPTCHA proofs. Include a same-epoch revoked family. Check representative grants, disabled rows, tombstones and custom permissions. Exercise the current password and mandatory rejection paths with synthetic controls.
- Compare each authorized intent and its cycle, outbox, generation, attempts, terminal decision, pending encrypted payload and operator decision. Include provider evidence for any attempt that may have left the process. Distinguish a missing event from a deliberately suppressed or legally expired one. Never infer nonacceptance from an absent receipt. Follow [delivery recovery](data-recovery.md). Cases requiring online code to repair an untrusted snapshot block this procedure.
- A lost broker with continuous SQL history uses normal reconciliation. At restore isolate the previous broker. Check the same cut with stale and empty queues. Use fresh scoped credentials. Preserve quota history independently or close protected paths for the full [quota window](ingress.md).
- Verify deployment key IDs **and actual secret-store versions** on both applications. Generate new, independent 32-byte write material and a new ID after a rewind, clone or uncertain promotion. Check the old ring can still open required envelopes and verify retained direct and operator fingerprints. Check the actual CAPTCHA pepper and public ID. Do not rotate pepper during a transfer. Never include secret bytes, signed URLs, raw email, recovery links or the archive in CI evidence.
- Preserve exact storage identity. Fence the previous writer, verify versioning and the owner marker, then transfer exclusive access. Copying content to a new VersionId fails this contract. Resolve extra versions, delete markers, partial builds, legacy references and unverified objects before GC. Do not bind a new owner or use the latest version as a substitute. Keep file routes denied until product data has a separately verified inventory and policy.

## Offline verification

Use the approved backend image with `NODE_ENV=production`, `APP_PROFILE=production`, and CONFIG_FILE set to the absolute path of a fully populated [restore profile](../config.production.inspect-recovery.yaml.example). Grant the [restore reader](postgres-roles.md) and a temporary storage identity restricted to bucket versioning, namespace listing and versioned reads. Block the source and all mutation paths. No application JWT, decryption key, admin access or SMTP credentials belong here.

```sh
node dist/apps/backend/apps/backend/src/operations/inspect-cli.js verify-restore
```

Mount a trusted regular file at `/run/secrets/template/restore.ndjson` on a read-only Linux mount. Generate it using the frozen source inventory and a separately authorized destination. Verify its digest, origin, operation ID and cut through the external control plane. Use compact UTF-8 JSON, one record per line with LF including the last line, no additional properties, aliases or hard links, at most 4096 bytes per line. See [the parser](../apps/backend/src/operations/restore-manifest.ts).

| Record | Exact information |
| --- | --- |
| First | v=1, operationId and cut UUIDs, target, namespace, ownerId UUID, markerVersion, keyMarker and versionMarker (nullable cursor), pepperId, pepperVersion, challengeTtlSeconds, activeKeyId, activeKeyVersion, historicalKeys and configurations |
| target | host, port, database, endpoint, bucket, region, forcePathStyle. Bind all values to the verified configuration. |
| historicalKeys entries | id and version. Include retained direct and operator history. Use immutable, distinct secret references. |
| configurations entries | id, templateId, positive version and difficulties in order easy, hard, medium. Include each required active configuration. |
| Remaining records | Strictly increasing key, version, integer size and lowercase sha256. Keys have form `<namespace>/captcha/v2/<uuid>.svg`. Limit 100000 objects, 1 MiB per object. |

Require exit 0 and the single OK result within 300 seconds. A mismatch emits a finite code and exit 2. Invalid input, timeout, unverified access or unavailable evidence gives exit 1. Both failures block release. Grant no rights on a partial stream. Revoke reader credentials after use. Validate material uniqueness, network scope, inventory provenance and the business comparisons separately.

If stock alone is below the effective watermark, keep issuance closed. After all other independent checks and explicit authorization of GC, retention and target writes, use isolated generation with delivery disabled. Stop writers, capture a new trusted inventory and repeat verification. Never use this exception for an unknown namespace, version, owner or history.

## Rehearsal and exit criteria

The disposable runner performs the [legacy restore](../test/infrastructure/restore.cjs) and the [current transfer](../test/infrastructure/production-drill.cjs) separately. It verifies independent Docker labels, PostgreSQL system identifiers and nonce markers. Archives remain in memory. Reference populations are synthetic. Controlled failure injection in the inspection driver is separate from the successful reads of the actual bucket.

For each supported product failure class perform at least three comparable rehearsals on the intended topology. Include simultaneous failures within the declared model, load, connection budgets, full access and delivery references, old-writer fencing, real backup and relay evidence, actual receiver acknowledgement, recovery duration and worst observed result. Include missing observations and failed runs. Verify forward repair and a real protected rollback pair before claiming either. Without those inputs there is no product RTO, RPO or release verdict.

See [recovery admission](adr/0025-recovery-admission.md), [inspection](adr/0026-restore-inspection.md), [process control](operations.md) and [monitoring](operational-signals.md).
