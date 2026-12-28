// Invoke only from the disposable infrastructure runner, using the same proven
// control session. The statements below also exercise the PostgreSQL 17 runbook.
const assert = require('node:assert/strict');
const { assertOwnedDatabase, parseTestDsn } = require('./ownership.cjs');

const policies = {
  inspections: `ALTER ROLE :"snapshot" SET default_transaction_read_only = on;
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
GRANT SELECT ("configId", state, "winnerAssetId") ON public.captcha_build_slot TO :"recovery";`,
  bounds: `REVOKE CREATE, TEMPORARY ON DATABASE :"database" FROM PUBLIC;
REVOKE CREATE ON SCHEMA public, drizzle FROM PUBLIC;`,
  installer: `GRANT CONNECT ON DATABASE :"database" TO :"installer";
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
  public.access_log, public.magic_link_token TO :"installer";`,
  close: `REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public, drizzle FROM :"installer";
REVOKE ALL PRIVILEGES ON SCHEMA public, drizzle FROM :"installer";
REVOKE CONNECT ON DATABASE :"database" FROM :"installer";
ALTER ROLE :"installer" NOLOGIN;`,
  runtime: `GRANT CONNECT ON DATABASE :"database" TO :"backend", :"auth";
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
GRANT INSERT ON public.delivery_outbox TO :"auth";`,
  inspect: `GRANT CONNECT ON DATABASE :"database" TO :"operator";
GRANT USAGE ON SCHEMA public TO :"operator";
GRANT m3_delivery_operator TO :"operator";
GRANT SELECT (name, "isActive", "deletedAt", content) ON public.mail_template TO :"operator";
GRANT SELECT (id, "templateKey", purpose, origin, state, "expiresAt", cycle) ON public.mail TO :"operator";
GRANT SELECT ("mailId", cycle, state) ON public.delivery_outbox TO :"operator";`,
  operator: `GRANT SELECT (id, email, name, surname, "roleId", "deletedAt", blocked, verified,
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
GRANT USAGE ON SEQUENCE public.mail_payload_nonce_seq TO :"operator";`,
};

/** @param {string} name */
function identifier(name) {
  assert(/^[a-z][a-z0-9_]{0,62}$/.test(name), 'Invalid fixture identifier');
  return '"' + name + '"';
}

/** @param {import('pg').Client} client
 * @param {Record<string, string>} roles
 * @param {(keyof typeof policies)[]} steps
 */
async function grants(client, roles, steps) {
  const values = { ...roles, database: client.database };
  for (const step of steps) {
    const sql = policies[step].replace(/:"([a-z]+)"/g, (_match, key) => identifier(values[key]));
    await client.query(sql);
  }
}

/** @param {import('pg').Client} client @param {string} installer */
async function grantBootstrap(client, installer) {
  await assertOwnedDatabase(client, parseTestDsn());
  await grants(client, { installer }, ['bounds', 'installer']);
}

/** @param {import('pg').Client} client @param {string} name @param {string[]} prohibited */
async function assertDenied(client, name, prohibited) {
  for (const sql of prohibited) {
    await client.query('BEGIN');
    try {
      await client.query('SET LOCAL ROLE ' + identifier(name));
      await assert.rejects(client.query(sql), { code: '42501' });
    } finally {
      await client.query('ROLLBACK');
    }
  }
}

/** @param {import('pg').Client} client @param {string} operator @param {boolean} [additional] */
async function grantFixtureOperator(client, operator, additional = false) {
  await assertOwnedDatabase(client, parseTestDsn());
  if (!additional) await client.query('CREATE ROLE m3_delivery_operator NOLOGIN');
  await grants(client, { operator }, ['inspect']);
  await assertDenied(client, operator, [
    'SELECT password FROM public."user" LIMIT 0',
    'INSERT INTO public.mail_operator_action DEFAULT VALUES',
  ]);
  await grants(client, { operator }, ['operator']);
  await assertDenied(client, operator, [
    'SELECT password FROM public."user" LIMIT 0',
    'SELECT "tokenDigest" FROM public.password_reset_token LIMIT 0',
    'SELECT ciphertext FROM public.mail_payload LIMIT 0',
    'UPDATE public.role_permission SET "isActive"=true WHERE false',
  ]);
}

/** @typedef {{backend:string, auth:string, installer:string, operator:string, migrator:string}} Logins */

/** Negative tests use rollback even if a supposedly denied statement succeeds.
 * @param {import('pg').Client} client @param {Logins} logins
 */
async function applyFixtureGrants(client, logins) {
  await assertOwnedDatabase(client, parseTestDsn());
  assert.equal(new Set(Object.values(logins)).size, 5);
  await grants(client, logins, ['close', 'runtime']);
  await grantFixtureOperator(client, logins.operator);
  for (const role of [logins.auth, logins.backend]) {
    const { rows } = await client.query(
      `SELECT has_database_privilege($1::name, current_database(), 'CREATE,TEMPORARY')
        OR pg_has_role($1::name, $2::name, 'MEMBER')
        OR pg_has_role($1::name, $3::name, 'MEMBER')
        OR pg_has_role($1::name, 'm3_delivery_operator'::name, 'MEMBER') AS elevated`,
      [role, logins.migrator, logins.installer],
    );
    assert.equal(rows[0].elevated, false);
    await assertDenied(client, role, [
      'CREATE TABLE public.m51_forbidden_probe (id int)',
      'UPDATE drizzle.__drizzle_migrations SET hash=hash WHERE false',
      'UPDATE public.template_seed_state SET mode=mode WHERE false',
      'INSERT INTO public.mail_operator_action DEFAULT VALUES',
    ]);
  }
  await assertDenied(client, logins.auth, [
    'SELECT content FROM public.mail_template LIMIT 0',
    'SELECT ciphertext FROM public.mail_payload LIMIT 0',
    'UPDATE public.mail SET state=state WHERE false',
    'UPDATE public."user" SET "roleId"="roleId" WHERE false',
    'UPDATE public.role_permission SET "isActive"=true WHERE false',
  ]);
}

/** @param {import('pg').Client} client @param {{snapshot:string,recovery:string}} roles
 * @param {boolean} [beforeMaintenance] A fresh cluster has not yet run grantBootstrap. */
async function grantInspection(client, roles, beforeMaintenance = false) {
  await assertOwnedDatabase(client, parseTestDsn());
  assert.notEqual(roles.snapshot, roles.recovery);
  if (beforeMaintenance) await grants(client, roles, ['bounds']);
  await grants(client, roles, ['inspections']);
  const forbidden = [
    'CREATE TEMP TABLE m52_forbidden(id int)',
    'UPDATE public.mail SET state=state WHERE false',
    'SELECT "to" FROM public.mail LIMIT 0',
    'SELECT ciphertext FROM public.mail_payload LIMIT 0',
    'SELECT "actorId" FROM public.mail_operator_action LIMIT 0',
    'SELECT password FROM public."user" LIMIT 0',
  ];
  await assertDenied(client, roles.snapshot, [...forbidden, 'SELECT "keyId" FROM public.mail_payload LIMIT 0']);
  await assertDenied(client, roles.recovery, [...forbidden, 'SELECT state FROM public.mail LIMIT 0']);
}

module.exports = { grantBootstrap, applyFixtureGrants, grantFixtureOperator, grantInspection, policies };
