// @ts-check
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { ConfigService } = require('@nestjs/config');
const { drizzle } = require('drizzle-orm/node-postgres');
const { withPostgres } = require('./readiness.cjs');
const { assertOwnedDatabase } = require('./ownership.cjs');
/** @typedef {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>>} Context */
/** @typedef {Awaited<ReturnType<typeof import('./secure-smoke.cjs').provision>>} Accounts */
const dist = join(__dirname, '../../dist/apps/backend/');
/** @template T @param {Context} ctx @param {(client:import('pg').Client)=>Promise<T>} work */
const owned = (ctx, work) =>
  withPostgres(ctx.dsn, ctx.signal, async (client) => {
    await assertOwnedDatabase(client, ctx.dsn, ctx.proofPath, ctx.signal);
    return work(client);
  });

/** These are independent, ephemeral controls for a known, fenced population of synthetic
 * accounts and intents. A restored database cannot certify its own completeness.
 * @param {Context} ctx */
async function reference(ctx) {
  return owned(ctx, async (db) => {
    const access =
      await db.query(`SELECT 'user:'||id::text AS k, "tokenVersion"::text||':'||blocked::text||':'||"roleId"::text AS v FROM "user"
      UNION ALL SELECT 'role:'||id,("deletedAt" IS NOT NULL)::text FROM user_role
      UNION ALL SELECT 'session:'||id,"tokenVersion"::text||':'||("revokedAt" IS NOT NULL)::text FROM auth_session
      UNION ALL SELECT 'refresh:'||id,"sessionId"::text||':'||"isRevoked"::text||':'||("consumedAt" IS NOT NULL)::text FROM refresh
      UNION ALL SELECT 'reset:'||id,"isUsed"::text||':'||("revokedAt" IS NOT NULL)::text FROM password_reset_token
      UNION ALL SELECT 'permission:'||id, concat_ws(':',"roleType",action,subject,"isActive","deletedAt" IS NOT NULL) FROM role_permission
      UNION ALL SELECT 'proof:'||id,("consumedAt" IS NOT NULL)::text FROM captcha_proof ORDER BY 1`);
    const effects = await db.query(`SELECT m.id,m.origin,m."intentKey",m.state,m.cycle,m."recoveryId",
       m."requestKeyId",o.id AS event,o.state AS publication,o.generation,p."keyId",a.id AS attempt,a.outcome,
       r."requestId",r."actorId",r.action,r."expectedCycle",r."replacementMailRef"
       FROM mail m LEFT JOIN delivery_outbox o ON o."mailId"=m.id
       LEFT JOIN mail_payload p ON p."mailId"=m.id
       LEFT JOIN mail_attempt a ON a."mailId"=m.id LEFT JOIN mail_operator_action r ON r."mailRef"=m.id
       ORDER BY m.id,o.id,a.id,r."requestId"`);
    return { access: access.rows, effects: effects.rows };
  });
}
/** @typedef {Awaited<ReturnType<typeof reference>>} Reference */
/** @param {Reference} actual @param {Reference} expected */
function matches(actual, expected) {
  const access = JSON.stringify(actual.access) === JSON.stringify(expected.access);
  const delivery = JSON.stringify(actual.effects) === JSON.stringify(expected.effects);
  return { access, delivery, admit: access && delivery };
}

/** @param {object} config */
function vault(config) {
  const { PayloadVault } = require(join(dist, 'libs/delivery/payload-vault.js'));
  return new PayloadVault(new ConfigService(config));
}
/** @param {Context} ctx @param {object} config @param {string} operationId */
async function direct(ctx, config, operationId) {
  const { writeDirectMail } = require(
    join(dist, 'apps/backend/src/modules/mail/infrastructure/mail-submission.drizzle.js'),
  );
  return owned(ctx, (db) =>
    drizzle(db).transaction(async (tx) =>
      String(
        await writeDirectMail(tx, vault(config), {
          operationId,
          template: 'welcome',
          subject: 'Fixture',
          to: operationId + '@example.test',
          context: { appName: 'Fixture', userName: 'Fixture', loginUrl: 'https://example.test/login', year: 2026 },
        }),
      ),
    ),
  );
}
/** @param {Context} ctx @param {Accounts} accounts @param {string} mailRef @param {object} [config] @param {string} [requestId] */
async function recordDecision(ctx, accounts, mailRef, config = ctx.config, requestId = randomUUID()) {
  const { applyOperatorRequest } = require(join(dist, 'apps/backend/src/modules/mail/infrastructure/operator.js'));
  const actor = accounts.operator.username;
  await owned(ctx, async () =>
    withPostgres({ ...ctx.dsn, user: actor, password: accounts.operator.password }, ctx.signal, async (connection) => {
      const db = drizzle(connection);
      const request = { requestId, mailRef, expectedCycle: 1, action: 'close_case' };
      const submit = () => applyOperatorRequest(db, accounts.backend.username, actor, vault(config), request);
      await submit();
      await submit();
      await assert.rejects(
        applyOperatorRequest(db, accounts.backend.username, actor, vault(config), { ...request, expectedCycle: 2 }),
        /operator_request_conflict/,
      );
    }),
  );
  return requestId;
}

/** Reissue the previous operator's credentials and distinguish that identity
 * from a second authorized person. Neither replay creates a new decision.
 * @param {Context} ctx @param {Accounts} accounts @param {object} config @param {{requestId:string,mailRef:string}} decision */
async function verifyDecision(ctx, accounts, config, decision) {
  await recordDecision(ctx, accounts, decision.mailRef, config, decision.requestId);
  const username = 'reviewer_' + ctx.runId.slice(3, 13);
  const password = randomUUID().replaceAll('-', '');
  assert(/^reviewer_[a-f0-9]{10}$/.test(username));
  await owned(ctx, async (client) => {
    await client.query('CREATE ROLE ' + username + " LOGIN PASSWORD '" + password + "'");
    try {
      await require('./pg-grants.cjs').grantFixtureOperator(client, username, true);
      const other = { ...accounts, operator: { ...accounts.operator, username, password } };
      await assert.rejects(
        recordDecision(ctx, other, decision.mailRef, config, decision.requestId),
        /operator_request_conflict/,
      );
    } finally {
      await client.query('ALTER ROLE ' + username + ' NOLOGIN');
    }
  });
}
/** @param {Context} ctx @param {object} config */
async function openRecovery(ctx, config) {
  return owned(ctx, async (db) => {
    const query =
      await db.query(`SELECT p.*,m.purpose,m."recipientUserId",m."recoveryId",m."expectedEpoch",m."to",t."tokenDigest"
       FROM mail_payload p JOIN mail m ON m.id=p."mailId" JOIN password_reset_token t ON t.id=m."recoveryId"
       WHERE m.state='queued' AND NOT t."isUsed" AND t."revokedAt" IS NULL`);
    assert.equal(query.rows.length, 1);
    const row = query.rows[0];
    const bytes = vault(config).open(row, row);
    try {
      assert(createHash('sha256').update(bytes).digest('hex') === row.tokenDigest);
      return bytes.toString();
    } finally {
      bytes.fill(0);
    }
  });
}
/** @param {Context} ctx */
function permissionChanges(ctx) {
  return owned(ctx, async (db) => {
    const { rows } = await db.query('SELECT id FROM role_permission WHERE "systemKey" IS NOT NULL ORDER BY id LIMIT 2');
    assert.equal(rows.length, 2);
    await db.query('UPDATE role_permission SET "isActive"=false WHERE id=$1', [rows[0].id]);
    await db.query('UPDATE role_permission SET "deletedAt"=now() WHERE id=$1', [rows[1].id]);
    await db.query(
      `INSERT INTO role_permission("roleType",action,subject,description) VALUES('public','read','UserAdmin','custom')`,
    );
  });
}

/** @param {Context} ctx @param {ReturnType<typeof import('./rpc-fixture.cjs').authCalls>} rpc */
async function securityCanaries(ctx, rpc) {
  const credentials = await owned(ctx, async (db) => {
    const role = (await db.query("INSERT INTO user_role(name,type) VALUES('Revocable fixture','user') RETURNING id"))
      .rows[0].id;
    const emails = [randomUUID() + '@example.test', randomUUID() + '@example.test'];
    for (const [index, email] of emails.entries()) {
      await db.query(
        `INSERT INTO "user"(name,surname,email,verified,password,"roleId","tokenVersion")
        SELECT 'Controlled','Account',$1,true,password,CASE WHEN $2 THEN $3 ELSE "roleId" END,12 FROM "user" WHERE email=$4`,
        [email, index === 0, role, ctx.config.admin.email],
      );
    }
    return { role, emails };
  });
  const sessions = [];
  for (const email of credentials.emails)
    sessions.push(await rpc.call('Login', { email, password: ctx.config.admin.password }));
  return {
    sessions,
    revoke: () =>
      owned(ctx, async (db) => {
        assert.equal(
          (await db.query('UPDATE user_role SET "deletedAt"=now() WHERE id=$1', [credentials.role])).rowCount,
          1,
        );
        assert.equal(
          (await db.query('UPDATE "user" SET blocked=true WHERE email=$1', [credentials.emails[1]])).rowCount,
          1,
        );
      }),
  };
}

/** Drive the real SQL state machine with a controlled ambiguous adapter outcome and a live
 * reference-only queue. There are no workers at this barrier. @param {Context} ctx
 * @param {Accounts} accounts @param {object} oldBroker */
async function freezeDelivery(ctx, accounts, oldBroker) {
  const root = join(dist, 'apps/backend/src/modules/mail/infrastructure');
  const { MailDeliveryStore } = require(join(root, 'mail-delivery.store.js'));
  const { MailQueuePublisher } = require(join(root, 'mail-queue-publisher.js'));
  const { jobId } = require(join(root, 'delivery-outcome.js'));
  const ambiguous = await direct(ctx, ctx.config, randomUUID());
  await owned(ctx, async (client) => {
    const store = new MailDeliveryStore(drizzle(client));
    const [item] = await store.duePublications();
    assert(item?.kind === 'publish');
    const claim = await store.claim({ v: 1, eventId: item.eventId, generation: item.generation }, () => true);
    assert(claim && claim.mail.id === ambiguous && (await store.beginSend(claim, 10000)));
    assert.equal(await store.finish(claim, 'dispatching', { state: 'outcome_unknown', reason: 'timeout' }), 'settled');
  });
  const requestId = await recordDecision(ctx, accounts, ambiguous);
  // Pending direct mail correctly blocks the operator's template preflight.
  // Exercise replay with a typed notification whose template contract is known.
  const { recordNotification } = require(join(dist, 'libs/delivery/intent.js'));
  const lost = await owned(ctx, async (client) => {
    const operationId = randomUUID();
    const {
      rows: [account],
    } = await client.query('SELECT id FROM public."user" WHERE email=$1', [ctx.config.admin.email]);
    const decision = await drizzle(client).transaction((tx) =>
      recordNotification(tx, {
        operationId,
        userId: account.id,
        title: 'Recovery fixture',
        content: 'Synthetic notification',
        type: 'INFO',
        channels: ['email'],
      }),
    );
    assert.equal(decision.ids.length, 1);
    const {
      rows: [mail],
    } = await client.query('SELECT id FROM public.mail WHERE "notificationId"=$1', [decision.ids[0]]);
    return String(mail.id);
  });
  /** @param {object} config */
  const publisher = (config) =>
    new MailQueuePublisher(new ConfigService({ ...config, host: { environment: 'production' } }));
  const job = await owned(ctx, async (client) => {
    const store = new MailDeliveryStore(drizzle(client));
    const [item] = await store.duePublications();
    assert(item?.kind === 'publish');
    const id = jobId(item.eventId, item.generation);
    const queue = publisher(oldBroker);
    try {
      await queue.add(
        'submit',
        { v: 1, eventId: item.eventId, generation: item.generation },
        { jobId: id, attempts: 1 },
      );
      await store.publicationResult(item, 'ack');
    } finally {
      await queue.onApplicationShutdown();
    }
    return { id, generation: Number(item.generation) };
  });
  return {
    lost,
    decision: { mailRef: ambiguous, requestId },
    ...job,
    state: async (/** @type {object} */ settings) => {
      const queue = publisher(settings);
      try {
        return String(await queue.getJobState(job.id));
      } finally {
        await queue.onApplicationShutdown();
      }
    },
  };
}

module.exports = {
  owned,
  reference,
  matches,
  direct,
  verifyDecision,
  openRecovery,
  permissionChanges,
  securityCanaries,
  freezeDelivery,
};
