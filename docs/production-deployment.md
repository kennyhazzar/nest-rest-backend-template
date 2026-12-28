# Production deployment and recovery

Use a coordinated maintenance window for this change. The two services, their credentials, service discovery and the edge policy form a single release. No new SQL file, session epoch reset or blanket reauthentication is part of this transport change. For older databases first follow [the coordinated data upgrade](data-recovery.md). The development Compose file and its credentials must stay local.

## Launch contract

Set `APP_PROFILE=production`, `NODE_ENV=production` and an absolute `CONFIG_FILE` in the launcher of each process. Use a protected, read-only configuration outside the image. Match the role in the file to the executable. Do not copy one service's environment to another.

| Process and example | Command inside the image, from /app | Inputs |
| --- | --- | --- |
| [Migration](../config.production.migrate.yaml.example) | `node dist/apps/backend/apps/backend/scripts/migrate.cjs` | Owner login, database endpoint and trust |
| [Installation](../config.production.bootstrap.yaml.example) | `node dist/apps/backend/apps/backend/src/modules/migration/bootstrap-cli.js` | Temporary installer login. Include admin only for a proven fresh_pending database |
| [Auth](../config.production.auth.yaml.example) | `node dist/apps/auth-service/apps/auth-service/src/main.js` | Auth login, server chain and key, caller CA and exact client DNS name, shared auth and delivery settings |
| [Backend](../config.production.yaml.example) | `node dist/apps/backend/apps/backend/src/main.js` | Backend login, client chain and key, server CA, auth DNS, scoped queue, quota, cache, storage and relay access |
| [Operator](../config.production.operator.yaml.example) | `node dist/apps/backend/apps/backend/src/modules/mail/infrastructure/operator-cli.js --check-templates` | Verified database endpoint, service login exclusions and personal M3_OPERATOR_DSN. Use an action-specific profile for a decision or purge |
| [Snapshot reader](../config.production.inspect-snapshot.yaml.example) | `node dist/apps/backend/apps/backend/src/operations/inspect-cli.js snapshot` | Read-only aggregate monitoring with a separate database identity |
| [Recovery reader](../config.production.inspect-recovery.yaml.example) | `node dist/apps/backend/apps/backend/src/operations/inspect-cli.js verify-restore` | Closed recovery checks against PostgreSQL and exact object versions with dedicated read access |

Run release jobs and the operator from the same immutable backend image ID that passed your checks. Use the same auth image ID tested with it. Both applications need matching JWT signing configuration, cookie and CSRF policy, trusted origins, RPC secret, delivery keyring, CAPTCHA pepper ID, pepper and namespace. The auth role has no Redis, S3, SMTP, admin or backend field-encryption credentials. Keep diagnostics and build systems outside all trust domains.

## Prepare and rehearse

1. Rehearse on an isolated copy with disposable credentials. Inventory active logins and effective grants. Prepare a restorable backup and verify recovery with outbound mail disabled. See [PostgreSQL roles and revocations](postgres-roles.md) and [key recovery](data-recovery.md).
2. Provision read-only PEM files under `/run/secrets/template/`. Mount only the intended files. Allow the node UID 1000 to read them. Prefer 0400 for private keys or 0440 with a dedicated group. Keep directories controlled by the launcher. Each service needs its own leaf with the appropriate serverAuth or clientAuth usage, any issuing intermediates, a matching unencrypted key and the opposite role's CA bundle. Use separate PKI hierarchies. Require exact DNS SANs. In the examples the auth destination is `auth-service:50051` and the caller SAN is `backend.internal`. Keep bind addresses separate from authenticated names.
3. For PostgreSQL, Redis, SMTP and S3 use DNS hostnames and verified certificates. For private issuers add `caFile` to the corresponding section, including the individual Redis sections. Omit it to use Node's built-in roots. Do not enable debug/trace variables, transport overrides, driver PG* options or dotenv. Supply high-entropy independent secret values. Use 32–256 printable ASCII bytes without spaces or commas for the RPC secret. Use the documented JSON keyring format for delivery.
4. Reserve a separate quota endpoint and a stable deployment namespace across replicas. Use noeviction and monitor capacity, clock and availability. Configure the [ingress, broker, storage and SMTP policies](ingress.md). Do not share an S3 namespace or reuse a deployment quota namespace across installations. Verify conditional versioned writes and TLS certificate names against the actual provider.
5. Establish the budget from cold and warm authentication latency and Argon2 load. Keep the upstream timeout above the chosen RPC deadline and reserve time for HTTP validation and response handling. Disable automatic retry of mutations at clients, ingress and service mesh. Check the [unknown-outcome rules](authentication.md) with the client team.

## Cutover and go-live checks

1. Close public admission and pause new work. Drain outstanding authentication, SQL, queues and SMTP. Record uncertain submissions under the existing operator policy. Stop old workers, replicas and RPC channels. Permit one release owner and no competing DDL.
2. Run migration even with no pending SQL. Stop on failure. Confirm history and physical catalog. Run installation with the temporary role, remove installer rights and credentials, then apply and verify runtime grants. Check disabled grants, tombstones and the administrator's ability to sign in. Never infer successful initialization from a row count. Run the operator template check with its own profile.
3. Start auth, then backend behind closed ingress. Start with delivery isolated until outbound handling is approved. Verify both processes reject incompatible history. Confirm real TLS sessions and DNS identities, the restricted logins and negative privilege checks. A successful DB readiness response alone cannot certify ingress or any external client.
4. From each target network verify the method/path allowlist including private health, administration and service listeners. Test a real browser with its deployed domains, preflight, credentials, CSRF, refresh and logout. Verify client IP handling, shared quota and its failure mode on two replicas. Check the broker, outage reconciliation, storage, CAPTCHA and a controlled mail sink. Do not contact real recipients in a rehearsal.
5. Open workers and ingress only after these checks. Observe p99, 429/503, auth lockouts, quota memory, failed TLS sessions, oldest due outbox age and uncertain delivery counts. Stop admission for an identity mismatch, unexpected replay, sustained outage or unexplained delivery. Collect only sanitized categories, counts and timings.

## Rotation, failures and rollback

- Add the replacement CA alongside the old one for the same peer role, restart all verifiers and close old channels. Replace the peer key and chain, observe a fresh successful handshake, remove old trust, drain again and verify the old identity fails on a new channel. Repeat for the other direction. Replacing a file alone does not update a running process. On compromise revoke trust immediately and accept downtime. Switch the shared RPC secret synchronously in both roles.
- A lost job acknowledgement requires a history and seed-state check under the release lock. Re-run only the appropriate job with the corresponding rights. A personal operator can reconcile delivery outcomes independently. An unknown refresh outcome requires a fresh sign-in.
- With compatible data, return to a previously verified protected image/configuration pair behind closed access. During the first transition the previous plaintext release cannot meet the new contract. Keep traffic closed and repair forward. Never bypass certificate verification, allow mixed RPC protocols, disable quotas or restore a database in isolation. Follow the [restore and nonce procedure](data-recovery.md) for a rollback involving data.

## Shutdown and recovery

Follow [service operations](operations.md) to close admission, size the supervisor grace period and observe settlement. Test with both workers and the installed supervisor. Alert on forced termination, restore broker connectivity, inspect leases and reconcile from PostgreSQL before resuming. Never automatically resubmit a message with an unknown or partial SMTP outcome. Verify each Redis ACL, including Lua commands. The disposable fixture checks key isolation and SELECT handling.

Monitor [operational signals](operational-signals.md) with a receiver outside the two services. For restore or uncertain history, apply [the recovery sequence](recovery-drill.md) before reopening traffic or workers. A clean inspector exit alone cannot establish continuity.

## Decisions

[Profiles](adr/0017-runtime-profiles.md) · [PostgreSQL](adr/0018-postgres-trust.md) · [Release roles](adr/0019-release-roles.md) · [RPC identity](adr/0020-auth-rpc-identity.md) · [RPC outcomes](adr/0021-auth-rpc-outcomes.md) · [Outbound services](adr/0022-protected-io.md) · [Ingress](adr/0023-ingress-boundaries.md) · [Quota](adr/0024-shared-auth-quota.md)
