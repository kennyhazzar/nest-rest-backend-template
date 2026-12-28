# PostgreSQL deployment roles

Use a dedicated PostgreSQL 17 database with a writable primary, verified TLS, a managed DNS name and distinct LOGIN roles. Run the release jobs and services with separate protected profiles. Do not mount the owner's credentials in application containers. Keep statement and bind-parameter logging off for credentials, payloads and administrative evidence.

## Before the maintenance window

- Rehearse on an isolated restored copy and verify that the application can recover its retained sessions, grants, templates and delivery work. Follow [the upgrade procedure](data-recovery.md) for a legacy installation. Coordinate the deployment under a single release lock.
- Have the database administrator provision separate roles. The migrator owns the dedicated database and its managed schemas and objects and can create schemas and temporary functions. Use an existing owner when upgrading without changing object ownership automatically. It does not need SUPERUSER. No service is a member of the owning role.
- Provision installer, backend, auth and personal operator logins without administrative attributes or role memberships. The working roles must never inherit or be able to assume an elevated login. Ensure the provider grants no broad default rights through PUBLIC, inherited roles, ownership, schema access or default privileges. Limit CONNECT and network access to this installation. Require verified TLS at both ends.
- The examples use `psql` identifier parameters `database`, `installer`, `auth`, `backend` and `operator` provided by the release environment. Use the actual database name and distinct login names. No passwords belong in these scripts. Set `ON_ERROR_STOP`, verify the connected database and use the administrator or grantor with the necessary rights. Review each step against the target installation. In particular, never apply database-wide PUBLIC changes on a shared installation.
- In production each role needs `APP_PROFILE=production`, `NODE_ENV=production` and an absolute `CONFIG_FILE` for its own profile. Set `database.ssl=true` and mount the optional dedicated CA under `/run/secrets/template/`. Pool identities use separate `database.username` and `database.password`. Do not set PG* overrides. Drizzle generation runs offline.

## Migrate and install

Run `node dist/apps/backend/apps/backend/scripts/migrate.cjs` from the backend image in the maintenance window before starting either app. The migrator still checks the full catalog even if no SQL remains. Account for all historical conversion and cutover prerequisites before passing maintenance arguments. A job that stops at an intermediate target cannot admit traffic.

After successful migration, isolate the newly created schemas and issue one-off installation privileges. PostgreSQL 17 MAINTAIN permits the original SHARE ROW EXCLUSIVE locks during fresh installation. It also permits maintenance commands, so keep its lifetime short. [PostgreSQL locking](https://www.postgresql.org/docs/17/sql-lock.html)

```sql
REVOKE CREATE, TEMPORARY ON DATABASE :"database" FROM PUBLIC;
REVOKE CREATE ON SCHEMA public, drizzle FROM PUBLIC;
GRANT CONNECT ON DATABASE :"database" TO :"installer";
GRANT USAGE ON SCHEMA public, drizzle TO :"installer";
GRANT SELECT ON drizzle.__drizzle_migrations TO :"installer";
GRANT SELECT, UPDATE (mode, "catalogVersion", "updatedAt") ON public.template_seed_state TO :"installer";
GRANT SELECT (id, "roleId", "deletedAt", blocked, verified), INSERT ON public."user" TO :"installer";
GRANT SELECT (id, name, "systemKey", type, "deletedAt"), INSERT ON public.user_role TO :"installer";
GRANT SELECT ("roleType", action, subject, "systemKey"), INSERT ON public.role_permission TO :"installer";
GRANT SELECT (name, "systemKey"), INSERT ON public.mail_template, public.notification_template TO :"installer";
GRANT SELECT (id) ON public.mail, public.notification, public.captcha_template, public.captcha_policy,
  public.file, public.access_log, public.magic_link_token TO :"installer";
GRANT SELECT (key) ON public.system_setting TO :"installer";
GRANT MAINTAIN ON public."user", public.user_role, public.role_permission,
  public.mail_template, public.notification_template, public.mail, public.notification,
  public.captcha_template, public.captcha_policy, public.file, public.system_setting,
  public.access_log, public.magic_link_token TO :"installer";
```

Run `node dist/apps/backend/apps/backend/src/modules/migration/bootstrap-cli.js` from the same image, with the installer login. Provide `admin.email` and `admin.password` only when the singleton is `fresh_pending`. For `existing` or `initialized` omit the admin section. On ambiguous completion, inspect installation state with the owner before choosing the profile for a new attempt. Never insert a new marker or delete rows to simulate a fresh installation.

The installer needs neither JWT keys nor a service account. It checks full migration history, locks the singleton, and applies the same catalog as local bootstrap. A failed component rolls back this transaction. Historical migration commits remain intact. Missing administrator eligibility, inconsistent history or a conflicting singleton requires investigation with traffic closed.

After the job exits, confirm its sessions have closed, revoke grants and remove its credentials. The example assumes a dedicated temporary role with no unrelated grants. Revoke inherited access separately if applicable. [PostgreSQL REVOKE](https://www.postgresql.org/docs/17/sql-revoke.html)

```sql
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public, drizzle FROM :"installer";
REVOKE ALL PRIVILEGES ON SCHEMA public, drizzle FROM :"installer";
REVOKE CONNECT ON DATABASE :"database" FROM :"installer";
ALTER ROLE :"installer" NOLOGIN;
```

## Application logins

Run the following after schema verification. The backend owns REST, administrative writes, retention, workers, files and CAPTCHA. Auth owns verification, session rotation and security transitions and can enqueue durable intents and retire sensitive envelopes. It cannot consume the outbound queue or read encrypted payload bodies. Both services need the payload nonce sequence. Neither can alter tracking or create operator audit records.

```sql
GRANT CONNECT ON DATABASE :"database" TO :"backend", :"auth";
GRANT USAGE ON SCHEMA public, drizzle TO :"backend", :"auth";
GRANT SELECT ON drizzle.__drizzle_migrations, public.template_seed_state TO :"backend", :"auth";
GRANT USAGE ON SEQUENCE public.mail_payload_nonce_seq TO :"backend", :"auth";
GRANT UPDATE ("updatedAt") ON public.template_seed_state TO :"backend";
GRANT SELECT, INSERT, UPDATE ON public."user", public.user_role, public.file, public.mail_template,
  public.system_setting, public.captcha_template, public.captcha_policy, public.captcha_gc_cursor TO :"backend";
GRANT SELECT, INSERT ON public."file-version", public.access_log TO :"backend";
GRANT SELECT ON public.notification_template TO :"backend";
GRANT SELECT, INSERT, UPDATE, DELETE ON public.role_permission, public.notification, public.mail,
  public.mail_attempt, public.delivery_outbox, public.magic_link_token, public.captcha_config,
  public.captcha_build_slot, public.captcha_asset, public.captcha_challenge TO :"backend";
GRANT SELECT, INSERT, DELETE, UPDATE ("expiresAt") ON public.mail_payload TO :"backend";
GRANT SELECT, INSERT, DELETE, UPDATE ("consumedAt") ON public.captcha_proof TO :"backend";
GRANT SELECT, INSERT, DELETE, UPDATE ("createdAt") ON public.captcha_attempt TO :"backend";
GRANT SELECT, INSERT, DELETE, UPDATE ("revokedAt", "isUsed") ON public.password_reset_token TO :"backend";
GRANT SELECT, DELETE, UPDATE ("revokedAt") ON public.auth_session TO :"backend";
GRANT SELECT (id, "sessionId", "userId", "expiresAt"), DELETE, UPDATE ("isRevoked") ON public.refresh TO :"backend";
GRANT SELECT ("requestId", "decidedAt"), DELETE, UPDATE (reason) ON public.mail_operator_action TO :"backend";

GRANT SELECT ON public."user", public.user_role TO :"auth";
GRANT UPDATE (password, "tokenVersion", "failedLoginAttempts", "failedLoginWindowStartedAt", "lockedUntil")
  ON public."user" TO :"auth";
GRANT SELECT, INSERT, UPDATE ("revokedAt") ON public.auth_session TO :"auth";
GRANT SELECT, INSERT, UPDATE ("consumedAt", "isRevoked", "updatedAt") ON public.refresh TO :"auth";
GRANT SELECT, INSERT, UPDATE ("revokedAt", "isUsed") ON public.password_reset_token TO :"auth";
GRANT SELECT (id, "tokenDigest", context, "subjectHash", "consumedAt", "expiresAt"), UPDATE ("consumedAt")
  ON public.captcha_proof TO :"auth";
GRANT SELECT (email), UPDATE ("isUsed", "updatedAt") ON public.magic_link_token TO :"auth";
GRANT INSERT, SELECT (id, origin, "intentKey", purpose, "recipientUserId", "recoveryId") ON public.mail TO :"auth";
GRANT INSERT, DELETE, SELECT ("mailId") ON public.mail_payload TO :"auth";
GRANT INSERT ON public.delivery_outbox TO :"auth";
```

A PostgreSQL locking read needs UPDATE on at least one column of each locked table. The backend uses limited column grants for locks, including the seed singleton and retention over operator actions. DELETE for retention and UPDATE of a locking column are real SQL privileges. These roles alone do not provide immutable audit storage against a malicious database principal. [PostgreSQL SELECT](https://www.postgresql.org/docs/17/sql-select.html)

Keep writes closed to the migrator after the window. Start auth, then backend. Both verify the actual login, primary status, encrypted session, exact tracking shape, ordered hashes, timestamps and installed seed version. The backend reconciles the initialized catalog before workers start. It can restore a missing catalog grant disabled. It cannot install a new administrator through this path. These startup checks do not detect a manual index deletion after the owner's catalog check. Repeat that job before opening traffic if another DDL writer may have intervened.

## Personal operator

The administrator creates `m3_delivery_operator` once as a NOLOGIN membership marker without data permissions. Issue grants to individual logins according to task. Review existing membership separately. Do not share a login with application services or enable implicit SET ROLE during connection. Supply the individual `M3_OPERATOR_DSN` with an explicit password, no query or fragment and the exact database endpoint. Use one level of percent encoding for reserved credential characters. The operator profile contains the backend login name as `database.username`, the list of all service and maintenance identities as `operator.serviceLogins` and no service password.

```sql
CREATE ROLE m3_delivery_operator NOLOGIN;
GRANT CONNECT ON DATABASE :"database" TO :"operator";
GRANT USAGE ON SCHEMA public TO :"operator";
GRANT m3_delivery_operator TO :"operator";
GRANT SELECT (name, "isActive", "deletedAt", content) ON public.mail_template TO :"operator";
GRANT SELECT (id, "templateKey", purpose, origin, state, "expiresAt", cycle) ON public.mail TO :"operator";
GRANT SELECT ("mailId", cycle, state) ON public.delivery_outbox TO :"operator";
```

The inspection grants above suffice for `--check-templates`. For a legacy purge the operator only needs the membership marker and database connection privileges, plus the isolated purge ACL and all [cutover guards](data-recovery.md). Use a separate time-limited personal login for manual delivery decisions. Extend the inspection role only for the duration of these operations and supply the protected delivery keyring solely to that command. Remove these grants and credentials when the task ends.

```sql
GRANT SELECT (id, email, name, surname, "roleId", "deletedAt", blocked, verified,
  "tokenVersion", "lockedUntil", "notificationChannels"), UPDATE ("updatedAt") ON public."user" TO :"operator";
GRANT SELECT (id, "deletedAt"), UPDATE ("updatedAt") ON public.user_role TO :"operator";
GRANT SELECT (id, "userId", "tokenVersion", "revokedAt", "isUsed", "expiresAt"), UPDATE ("createdAt")
  ON public.password_reset_token TO :"operator";
GRANT SELECT (id, email, "isUsed", "deletedAt", "expiresAt"), UPDATE ("updatedAt")
  ON public.magic_link_token TO :"operator";
GRANT SELECT (id, "userId", "operationId", channel, "deletedAt", state, title, content, type),
  INSERT, UPDATE ("updatedAt") ON public.notification TO :"operator";
GRANT SELECT, INSERT, UPDATE ("updatedAt") ON public.mail TO :"operator";
GRANT SELECT, UPDATE ("preparingAt") ON public.mail_attempt TO :"operator";
GRANT SELECT, INSERT, UPDATE (state, generation, "publishCount", "nextCheckAt", "reasonCode")
  ON public.delivery_outbox TO :"operator";
GRANT SELECT, INSERT ON public.mail_operator_action TO :"operator";
GRANT INSERT ON public.mail_payload TO :"operator";
GRANT USAGE ON SEQUENCE public.mail_payload_nonce_seq TO :"operator";
```

Verify the full actor identity on the same connection. The CLI also repeats its membership check inside the decision transaction. An unknown result after commit must be resolved using the original request ID. Never manufacture an automatic second submission after an ambiguous SMTP result.

## Inspection logins

Provision distinct named PostgreSQL 17 logins for [snapshot](../config.production.inspect-snapshot.yaml.example) and [verify-restore](../config.production.inspect-recovery.yaml.example). Bind the psql variables `snapshot` and `recovery` to those names. Both logins are nonadministrative and have no memberships, ownership or grant options. Include them in the operator profile's service exclusions. Keep recovery temporary. Provide it only to the recovery job after the restore owner has finished. The snapshot login is dedicated to the external scheduler.

On the dedicated database first apply the PUBLIC restrictions above, including the revocation of TEMPORARY. Check reachable roles and effective privileges, including default privileges and grants via PUBLIC. Remove access to user-defined executable routines and extra columns. An extension that exposes such routines requires a separate privileges review before using this procedure. The read-only default provides a second safeguard. A login can change its own session default.

```sql
ALTER ROLE :"snapshot" SET default_transaction_read_only = on;
ALTER ROLE :"recovery" SET default_transaction_read_only = on;
GRANT CONNECT ON DATABASE :"database" TO :"snapshot", :"recovery";
GRANT USAGE ON SCHEMA public TO :"snapshot", :"recovery";
GRANT USAGE ON SCHEMA drizzle TO :"recovery";
GRANT SELECT (id, origin, purpose, cycle, state, "createdAt", "expiresAt", "terminalAt", "deadlineAt", "deletedAt")
  ON public.mail TO :"snapshot";
GRANT SELECT ("mailId", cycle, state, "nextCheckAt", "publishedAt", "leaseUntil", "reasonCode")
  ON public.delivery_outbox TO :"snapshot";
GRANT SELECT (id, "mailId", cycle, outcome, "finishedAt", "reasonCode") ON public.mail_attempt TO :"snapshot";
GRANT SELECT ("mailRef", "expectedCycle", action, "decidedAt", "replacementMailRef")
  ON public.mail_operator_action TO :"snapshot";
GRANT SELECT (id, hash, created_at) ON drizzle.__drizzle_migrations TO :"recovery";
GRANT SELECT (id, mode, "catalogVersion") ON public.template_seed_state TO :"recovery";
GRANT SELECT ("keyId", "expiresAt") ON public.mail_payload TO :"recovery";
GRANT SELECT ("requestKeyId") ON public.mail, public.mail_operator_action TO :"recovery";
GRANT SELECT (namespace, "ownerId", "keyMarker", "versionMarker") ON public.captcha_gc_cursor TO :"recovery";
GRANT SELECT (id, status, "defaultDifficulty") ON public.captcha_template TO :"recovery";
GRANT SELECT (id, "templateId", state, "pepperId", version) ON public.captcha_config TO :"recovery";
GRANT SELECT (enabled, "poolLowWatermark", "poolTargetSize") ON public.captcha_policy TO :"recovery";
GRANT SELECT (id, "configId", "templateId", "identityVersion", "storageKey", "objectVersionId", "contentSHA256",
  state, difficulty, "usedCount", "maxUses", "expiresAt") ON public.captcha_asset TO :"recovery";
GRANT SELECT ("assetId", status, "expiresAt") ON public.captcha_challenge TO :"recovery";
GRANT SELECT ("configId", state, "winnerAssetId") ON public.captcha_build_slot TO :"recovery";
```

Connect through a fresh verified TLS session for each invocation. The CLI checks the primary, actor, database, read-only settings and effective rights inside repeatable-read transactions before reading data. Verify denied writes, cross-role reads and access to message bodies or credentials on a disposable target. Revoke the temporary grants, close sessions and remove the temporary login and credentials when the operation ends. Never issue an application login to either job.

## Acceptance

1. Check `session_user = current_user` and `current_database()` on each real connection. Confirm `ssl` for `pg_backend_pid()` in `pg_catalog.pg_stat_ssl`. Test wrong SAN, unknown CA, expired certificates and absence of TLS on an isolated installation.
2. Review effective rights using `has_database_privilege`, `has_schema_privilege`, `has_table_privilege`, `has_column_privilege` and `pg_has_role`. Check role membership and SET privileges for every reachable identity. Reject unexpected grants. [PostgreSQL GRANT](https://www.postgresql.org/docs/17/sql-grant.html)
3. Check bootstrap, restart, all auth methods, direct and notification intents, recovery invalidation, mail checks, operator attribution and retention. Verify failed DDL, failed tracking writes, denied operator actions under application logins and denied access to secrets from the inspection login. Run negative cases only inside disposable infrastructure.
4. [The isolated role fixture](../test/infrastructure/pg-grants.cjs) uses the same grant statements and repeats ownership validation on its control connection before applying them. Check the actual provider too, including server-side connection pooling, row security, TLS termination, default privileges and any additional tables or extensions in a derived project.
