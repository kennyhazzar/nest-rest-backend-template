import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createServer, type Socket } from 'node:net';
import { MailQueuePublisher } from '@/modules/mail/infrastructure/mail-queue-publisher';
import Redis from 'ioredis';
import { Queue } from 'bullmq';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, eq, sql } from 'drizzle-orm';
import { ConfigService } from '@nestjs/config';
import { CommandBus, EventBus, QueryBus } from '@nestjs/cqrs';
import { UserController } from '@/modules/users/presentation/controllers/user.controller';
import { UserGetByIdHandler } from '@/modules/users/application/handlers/user-get-by-id.handler';
import { UserUpdateNotificationChannelsHandler } from '@/modules/users/application/handlers/user-update-notification-channels.handler';
import type { UserUpdateNotificationChannelsCommand } from '@/modules/users/application/commands';
import type { UserGetByIdQuery } from '@/modules/users/application/queries';
import { NotificationChannel } from '@/modules/notification/domain/enums';
import * as schema from '@/common/drizzle/schema';
import * as authSchema from '@libs/database/users.schema';
import { user, userRole, passwordResetToken } from '@libs/database/users.schema';
import {
  mail,
  mailAttempt,
  mailPayload,
  mailTemplate,
  deliveryOutbox,
  notification,
} from '@libs/database/delivery.schema';
import { PayloadVault } from '@libs/delivery/payload-vault';
import { digestAuthToken } from '@libs/auth/auth-token';
import type { EmailTemplateRequest } from '@/modules/mail/application/ports/email-template-renderer';
import { MailService } from '@/modules/mail/infrastructure/services/mail.service';
import { SmtpEmailProvider } from '@/modules/mail/infrastructure/smtp-email.provider';
import { SmtpFixture } from '../fixtures/smtp-fixture';
import { MailDeliveryStore } from '@/modules/mail/infrastructure/mail-delivery.store';
import { MailSubmissionDrizzle } from '@/modules/mail/infrastructure/mail-submission.drizzle';
import { jobId, mailJob, retryDelaysMs } from '@/modules/mail/infrastructure/delivery-outcome';
import { applyOperatorRequest, operatorLogin } from '@/modules/mail/infrastructure/operator';
import { operatorConnection } from '@/modules/mail/infrastructure/operator-cli';
import { grantFixtureOperator } from '../infrastructure/pg-grants.cjs';
import { purgeLegacyQueues } from '@/modules/mail/infrastructure/legacy-queue-purge';
import { MailTemplateType } from '@/modules/mail/domain';
import { UserRepositoryDrizzle } from '@/modules/users/infrastructure/repositories/drizzle/user-repository.drizzle';
import { PasswordResetTokenRepositoryDrizzle } from '@/modules/users/infrastructure/repositories/drizzle/password-reset-token-repository.drizzle';
import { AdminResetPasswordHandler } from '@/modules/users/application/handlers/admin-reset-password.handler';
import { User } from '@/modules/users/domain/entities';
import { NotificationRepositoryDrizzle } from '@/modules/notification/infrastructure/repositories/notification.repository.drizzle';
import { ForgotPasswordHandler } from '../../apps/auth-service/src/modules/auth/application/handlers/forgot-password.handler';
import { ForgotPasswordCommand } from '../../apps/auth-service/src/modules/auth/application/commands/forgot-password.command';
import { AuthTokenIssuer } from '../../apps/auth-service/src/modules/auth/application/ports/auth-token-issuer.port';
import { AuthStateRepositoryDrizzle } from '../../apps/auth-service/src/modules/auth/infrastructure/repositories/drizzle/auth-state-repository.drizzle';
import { truncateAll, assertTestDatabaseOwned } from '../setup/database';
import { inspectWindow } from '../setup/operational-snapshot';
import * as rules from '@libs/observability/rules';
import { verifyDelivery } from '../infrastructure/operational-signals.cjs';
import { parseTestDsn } from '../infrastructure/ownership.cjs';

describe('M3 transactional delivery on owned PostgreSQL and Redis', () => {
  let postgres: Pool,
    db: NodePgDatabase<typeof schema>,
    plain: NodePgDatabase,
    connection: Redis,
    queue: Queue,
    config: ConfigService,
    vault: PayloadVault;
  let roleId: string;
  const admitted = (keyId: string | null) => keyId === null || vault.hasKey(keyId);
  const sentinel = randomBytes(32).toString('base64url');
  const account = async (channels: string[] | null = null) => {
    const [row] = await db
      .insert(user)
      .values({
        email: randomUUID() + '@example.test',
        roleId,
        name: 'Owned',
        surname: 'Fixture',
        verified: true,
        notificationChannels: channels,
      })
      .returning();
    return row;
  };
  const submit = (email = randomUUID() + '@example.test', operationId = randomUUID(), subject = 'Fixture') =>
    new MailSubmissionDrizzle(plain, vault).submit({
      operationId,
      to: email,
      subject,
      template: MailTemplateType.NOTIFICATION,
      context: { title: 'Fixture', content: 'Fixture' },
    });
  const rowFor = async (id: string) => (await db.select().from(mail).where(eq(mail.id, id)))[0];
  const envelopeCount = async (id: string) =>
    (await db.select({ id: mailPayload.mailId }).from(mailPayload).where(eq(mailPayload.mailId, id))).length;
  const eventFor = async (id: string, cycle = 1) =>
    (
      await db
        .select()
        .from(deliveryOutbox)
        .where(and(eq(deliveryOutbox.mailId, id), eq(deliveryOutbox.cycle, cycle)))
    )[0];
  const reference = (event: { id: string; generation: number }) => ({
    v: 1 as const,
    eventId: event.id,
    generation: event.generation,
  });
  async function lease(id: string, store: MailDeliveryStore, cycle = 1) {
    const event = await eventFor(id, cycle);
    await db
      .update(deliveryOutbox)
      .set({ nextCheckAt: sql`clock_timestamp()-interval '1 second'` })
      .where(eq(deliveryOutbox.id, event.id));
    const publication = (await store.duePublications()).find((p) => p.eventId === event.id);
    if (!publication) throw new Error('test.publication_missing');
    return { publication, ref: { v: 1 as const, eventId: event.id, generation: publication.generation } };
  }
  function worker(store = new MailDeliveryStore(plain)) {
    const send = jest.fn().mockImplementation(async () => ({ outcome: 'unknown', code: 'timeout' }));
    const render = jest.fn().mockResolvedValue({ subject: 'Fixture', html: '<p>Fixture</p>' });
    const service = new MailService(
      queue,
      store,
      { capabilities: { cancellation: 'none', idempotency: false }, send },
      { render },
      vault,
      config,
    );
    return { service, send, render, store };
  }
  const forgot = (email: string, token = sentinel) =>
    new ForgotPasswordHandler(new AuthStateRepositoryDrizzle(drizzle(postgres, { schema: authSchema }), vault), {
      generateRecoveryToken: () => token,
    } as AuthTokenIssuer).execute(new ForgotPasswordCommand(email));
  beforeAll(async () => {
    await assertTestDatabaseOwned();
    postgres = new Pool({ ...parseTestDsn(), max: 5, connectionTimeoutMillis: 5000, query_timeout: 15000 });
    db = drizzle(postgres, { schema });
    plain = drizzle(postgres);
    if (!process.env.TEST_REDIS_URL || !process.env.TEST_RUN_ID) throw new Error('test.redis_required');
    connection = new Redis(process.env.TEST_REDIS_URL, { maxRetriesPerRequest: 1, retryStrategy: () => null });
    if (!(await connection.get(process.env.TEST_RUN_ID + ':owner'))) throw new Error('test.redis_proof');
    queue = new Queue('m3-owned-' + randomUUID(), {
      connection: {
        host: connection.options.host,
        port: connection.options.port,
        password: connection.options.password,
        db: connection.options.db,
      },
    });
    config = new ConfigService({
      delivery: { payload: { activeKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } } },
      host: { origin: 'https://example.test' },
    });
    vault = new PayloadVault(config);
    [roleId] = (
      await db.insert(userRole).values({ name: randomUUID(), type: 'user' }).returning({ id: userRole.id })
    ).map((row) => row.id);
    for (const name of ['welcome', 'notification', 'reset-password'] as const)
      await db.insert(mailTemplate).values({ name, subject: 'Fixture', isActive: true }).onConflictDoNothing();
  });
  beforeEach(async () => {
    await truncateAll();
  });
  afterAll(async () => {
    await queue?.close();
    await connection?.quit();
    await postgres?.end();
  });

  it('T06 rolls back welcome, Forgot and admin reset at a real outbox insert failure; retries commit whole business transactions', async () => {
    const existing = await account([]);
    const users = new UserRepositoryDrizzle(db);
    const admin = new AdminResetPasswordHandler(users, new PasswordResetTokenRepositoryDrizzle(db, vault), {
      publish: jest.fn(),
    } as unknown as EventBus);
    const createdEmail = randomUUID() + '@example.test';
    const create = () =>
      users.create(User.create({ email: createdEmail, roleId, name: 'Owned', surname: 'Fixture', verified: true }), {
        welcome: true,
      });
    await postgres.query(
      "CREATE FUNCTION m3_owned_delivery_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture barrier'; END $$",
    );
    await postgres.query(
      'CREATE TRIGGER m3_owned_delivery_failure BEFORE INSERT ON delivery_outbox FOR EACH ROW EXECUTE FUNCTION m3_owned_delivery_failure()',
    );
    try {
      expect(
        await create().then(
          () => false,
          () => true,
        ),
      ).toBe(true);
      expect((await forgot(existing.email)).userId).toBe('');
      expect(
        await admin.execute({ userId: existing.id }).then(
          () => false,
          () => true,
        ),
      ).toBe(true);
      expect((await db.select().from(user).where(eq(user.email, createdEmail))).length).toBe(0);
      for (const table of [passwordResetToken, mailPayload, mail, notification, deliveryOutbox])
        expect((await db.select().from(table)).length).toBe(0);
    } finally {
      await postgres.query('DROP TRIGGER m3_owned_delivery_failure ON delivery_outbox');
      await postgres.query('DROP FUNCTION m3_owned_delivery_failure()');
    }
    const created = await create();
    expect((await db.select().from(notification).where(eq(notification.userId, created.id))).length).toBe(2);
    expect((await forgot(existing.email)).success).toBe(true);
    expect((await admin.execute({ userId: existing.id })).success).toBe(true);
    expect((await db.select().from(deliveryOutbox)).length).toBe(3);
    const rows = await db.select().from(mail).where(eq(mail.recipientUserId, existing.id));
    expect(rows.map((row) => row.purpose).sort()).toEqual(['recovery_admin', 'recovery_user']);
    expect((await db.select().from(mailPayload)).length).toBe(1);
    const reset = rows.find((row) => row.purpose === 'recovery_admin');
    if (!reset) throw new Error('test.admin_recovery_missing');
    const w = worker();
    w.send.mockResolvedValue({ outcome: 'accepted', accepted: [existing.email], rejected: [] });
    await w.service.tick();
    await w.service.process(reference(await eventFor(reset.id)));
    const request = w.render.mock.calls[0]?.[0] as EmailTemplateRequest<'reset-password'> | undefined;
    w.render.mockClear();
    expect(request?.identifier === 'reset-password' && request.variables.expiryMinutes === 1440).toBe(true);
    expect((await rowFor(reset.id)).state === 'smtp_accepted').toBe(true);
  });
  it('prepares the current lock alert with message and deadline despite email opt-out', async () => {
    const a = await account([]);
    const lockedUntil = new Date(Date.now() + 600000);
    const auth = new AuthStateRepositoryDrizzle(drizzle(postgres, { schema: authSchema }), vault);
    await auth.withUserTransaction(a.id, async (tx) => {
      await tx.updateUser({ lockedUntil });
      await tx.recordMailIntent({
        purpose: 'lock_alert',
        userId: a.id,
        to: a.email,
        expectedEpoch: a.tokenVersion,
        lockedUntil,
      });
    });
    const [alert] = await db.select().from(mail).where(eq(mail.purpose, 'lock_alert'));
    const w = worker();
    w.send.mockResolvedValue({ outcome: 'accepted', accepted: [a.email], rejected: [] });
    await w.service.tick();
    await w.service.process(reference(await eventFor(alert.id)));
    const request = w.render.mock.calls[0]?.[0] as EmailTemplateRequest<'notification'> | undefined;
    expect(request?.identifier === 'notification' && !!request.variables.message?.trim()).toBe(true);
    expect(request?.variables.lockedUntil === lockedUntil.toISOString()).toBe(true);
    expect((await rowFor(alert.id)).state === 'smtp_accepted').toBe(true);
  });
  it('T07 persists one direct operation across concurrent writers and returns the original suppressed decision after opt-in', async () => {
    const a = await account([]);
    const id = randomUUID();
    const results = await Promise.all([submit(a.email, id), submit(a.email, id)]);
    expect(results[0] === results[1]).toBe(true);
    expect((await rowFor(results[0])).state).toBe('suppressed');
    await db
      .update(user)
      .set({ notificationChannels: ['email'] })
      .where(eq(user.id, a.id));
    expect(await submit(a.email, id)).toBe(results[0]);
    await expect(submit(a.email, id, 'Different')).rejects.toThrow('delivery.intent_conflict');
    expect((await db.select().from(deliveryOutbox)).length).toBe(0);
  });
  it('T07 persists the business intent during an unresponsive Redis connection and publishes it after reconnect', async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise<void>((ok, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', ok);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test.loopback_port');
    const brokerConfig = new ConfigService({
      host: { environment: 'test' },
      redis: { host: '127.0.0.1', port: address.port, password: connection.options.password },
    });
    const publisher = new MailQueuePublisher(brokerConfig);
    const isolated = worker();
    const manager = new MailService(
      publisher,
      isolated.store,
      { capabilities: { cancellation: 'none', idempotency: false }, send: isolated.send },
      { render: isolated.render },
      vault,
      config,
    );
    try {
      const a = await account([]);
      await forgot(a.email);
      const [row] = await db.select().from(mail);
      expect((await eventFor(row.id)).state).toBe('ready');
      await manager.tick();
      expect((await eventFor(row.id)).reasonCode).toBe('enqueue_unavailable');
      expect(await envelopeCount(row.id)).toBe(1);
      brokerConfig.set('redis.port', connection.options.port);
      await db
        .update(deliveryOutbox)
        .set({ nextCheckAt: new Date(0) })
        .where(eq(deliveryOutbox.mailId, row.id));
      await manager.tick();
      const event = await eventFor(row.id);
      expect(event.state).toBe('published');
      await manager.process(reference(event));
      expect(isolated.send).toHaveBeenCalledTimes(1);
      expect(await envelopeCount(row.id)).toBe(0);
    } finally {
      await publisher.onApplicationShutdown();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((ok, fail) => server.close((e) => (e ? fail(e) : ok())));
    }
  });
  it('T08 fences late publisher ACK, consumer before ACK and two independent claimants', async () => {
    const id = await submit(),
      left = new MailDeliveryStore(plain),
      right = new MailDeliveryStore(plain);
    const first = await lease(id, left);
    const second = await lease(id, right);
    await left.publicationResult(first.publication, 'ack');
    expect(await left.claim(first.ref, admitted)).toBeNull();
    const competing = await Promise.all([left.claim(second.ref, admitted), right.claim(second.ref, admitted)]);
    expect(competing.filter(Boolean)).toHaveLength(1);
    await right.publicationResult(second.publication, 'ack');
    expect((await eventFor(id)).state).toBe('consumed');
    expect((await db.select().from(mailAttempt)).length).toBe(1);
  });
  it('T09 re-publishes a genuinely deleted acknowledged Redis job and leaves a waiting or consumed generation alone', async () => {
    const { service } = worker();
    const id = await submit();
    await service.tick();
    const first = await eventFor(id);
    expect(first.state).toBe('published');
    const actual = await queue.getJob(jobId(first.id, first.generation));
    expect(!!actual && !!mailJob(actual.data)).toBe(true);
    await db
      .update(deliveryOutbox)
      .set({ nextCheckAt: new Date(0) })
      .where(eq(deliveryOutbox.id, first.id));
    await service.tick();
    expect((await eventFor(id)).generation).toBe(first.generation);
    if (!actual) throw new Error('test.job_missing');
    await actual.remove();
    await db
      .update(deliveryOutbox)
      .set({ nextCheckAt: new Date(0) })
      .where(eq(deliveryOutbox.id, first.id));
    await service.tick();
    await service.tick();
    const next = await eventFor(id);
    expect(next.generation).toBe(first.generation + 1);
    await service.process(reference(next));
    await service.tick();
    await service.process(reference(next));
    expect((await rowFor(id)).state).toBe('outcome_unknown');
    expect((await eventFor(id)).state).toBe('consumed');
  });
  it('only the current preparing owner can close an unsupported template and erase the payload', async () => {
    const id = await submit();
    const store = new MailDeliveryStore(plain);
    const { ref } = await lease(id, store);
    const claim = await store.claim(ref, admitted);
    if (!claim) throw new Error('test.claim');
    const decision = { state: 'failed_permanent', reason: 'unsupported_template_format' } as const;
    await store.finish({ ...claim, owner: randomUUID() }, 'preparing', decision);
    expect((await rowFor(id)).state).toBe('preparing');
    expect(await envelopeCount(id)).toBe(1);
    await store.finish(claim, 'preparing', decision);
    expect(await store.claim(ref, admitted)).toBeNull();
    expect((await rowFor(id)).state).toBe(decision.state);
    expect(await envelopeCount(id)).toBe(0);
    expect((await eventFor(id)).state).toBe('consumed');
    const attempts = await db
      .select({
        outcome: mailAttempt.outcome,
        reason: mailAttempt.reasonCode,
        dispatch: mailAttempt.dispatchStartedAt,
      })
      .from(mailAttempt)
      .where(eq(mailAttempt.mailId, id));
    expect(attempts).toEqual([{ outcome: decision.state, reason: decision.reason, dispatch: null }]);
  });
  it.each(['confirmed', 'lost'] as const)('M5.2 stops after dispatch commit with a %s response', async (mode) => {
    const first = worker();
    const second = new MailDeliveryStore(plain);
    const id = await submit();
    await first.service.tick();
    const event = await eventFor(id);
    const committed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const original = first.store.beginSend.bind(first.store);
    const begin = jest.spyOn(first.store, 'beginSend').mockImplementation(async (...args) => {
      const confirmed = await original(...args);
      if (!confirmed) throw new Error('test.dispatch_not_confirmed');
      committed.resolve();
      await resume.promise;
      if (mode === 'lost') throw new Error('test.lost_commit_response');
      return true;
    });
    const processing = first.service.process(reference(event));
    try {
      await Promise.race([committed.promise, processing]);
      expect((await rowFor(id)).state).toBe('dispatching');
      await first.service.beforeApplicationShutdown();
    } finally {
      resume.resolve();
    }
    if (mode === 'lost') await expect(processing).rejects.toThrow('test.lost_commit_response');
    else await processing;
    expect(first.send).not.toHaveBeenCalled();
    const old = begin.mock.calls[0][0];
    if (mode === 'lost') {
      expect((await rowFor(id)).state).toBe('dispatching');
      await db
        .update(mail)
        .set({ deadlineAt: new Date(0) })
        .where(eq(mail.id, id));
      await second.recoverAbandoned();
      expect((await rowFor(id)).state).toBe('outcome_unknown');
      expect(await envelopeCount(id)).toBe(0);
      expect(await db.select().from(deliveryOutbox)).toHaveLength(1);
    } else {
      expect(await rowFor(id)).toMatchObject({ state: 'retry_wait', cycle: 2, reasonCode: 'shutdown' });
      expect(await db.select().from(deliveryOutbox)).toHaveLength(2);
      expect(await envelopeCount(id)).toBe(1);
      const next = await lease(id, second, 2);
      const current = await second.claim(next.ref, admitted);
      if (!current) throw new Error('test.claim');
      expect(current.owner).not.toEqual(old.owner);
    }
    await expect(first.store.finish(old, 'dispatching', { state: 'retry_wait', reason: 'shutdown' })).resolves.toBe(
      'lost_ownership',
    );
    expect((await rowFor(id)).state).toBe(mode === 'lost' ? 'outcome_unknown' : 'preparing');
  });
  it('T10 fences expired preparing and dispatching workers through independent stores', async () => {
    const id = await submit(),
      first = new MailDeliveryStore(plain),
      second = new MailDeliveryStore(plain);
    const p = await lease(id, first);
    const old = await first.claim(p.ref, admitted);
    if (!old) throw new Error('test.claim');
    await db
      .update(mail)
      .set({ deadlineAt: new Date(0) })
      .where(eq(mail.id, id));
    expect(await first.beginSend(old, 1000)).toBe(false);
    await second.recoverAbandoned();
    const next = await lease(id, second, 2);
    const active = await second.claim(next.ref, admitted);
    if (!active) throw new Error('test.claim');
    expect(await first.beginSend(old, 1000)).toBe(false);
    expect(await second.beginSend(active, 1000)).toBe(true);
    await db
      .update(mail)
      .set({ deadlineAt: new Date(0) })
      .where(eq(mail.id, id));
    await first.recoverAbandoned();
    await second.finish(active, 'dispatching', { state: 'smtp_accepted', reason: 'smtp_accepted', accepted: 1 });
    expect((await rowFor(id)).state).toBe('outcome_unknown');
    expect(await envelopeCount(id)).toBe(0);
    expect((await db.select().from(deliveryOutbox)).length).toBe(2);
  });
  it('T11 a lost PostgreSQL result after one real SMTP acceptance becomes unknown with no repeat on recovery', async () => {
    const smtp = await new SmtpFixture().start();
    const provider = new SmtpEmailProvider(
      new ConfigService({
        mailer: { host: '127.0.0.1', port: smtp.port, secure: false, from: 'sender@example.test', sendTimeoutMs: 3000 },
      }),
    );
    try {
      const store = new MailDeliveryStore(plain);
      const actual = new MailService(
        queue,
        store,
        provider,
        { render: async () => ({ html: '<p>Owned fixture</p>', subject: 'Fixture' }) },
        vault,
        config,
      );
      const id = await submit();
      await actual.tick();
      const event = await eventFor(id);
      await postgres.query(
        "CREATE FUNCTION m3_owned_receipt_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture receipt barrier'; END $$",
      );
      await postgres.query(
        "CREATE TRIGGER m3_owned_receipt_fault BEFORE UPDATE OF state ON mail FOR EACH ROW WHEN (NEW.state='smtp_accepted') EXECUTE FUNCTION m3_owned_receipt_fault()",
      );
      try {
        expect(
          await actual.process(reference(event)).then(
            () => false,
            () => true,
          ),
        ).toBe(true);
      } finally {
        await postgres.query('DROP TRIGGER m3_owned_receipt_fault ON mail');
        await postgres.query('DROP FUNCTION m3_owned_receipt_fault()');
      }
      expect(smtp.recipientCount).toBe(1);
      expect((await rowFor(id)).state).toBe('dispatching');
      await db
        .update(mail)
        .set({ deadlineAt: new Date(0) })
        .where(eq(mail.id, id));
      await actual.tick();
      await actual.process(reference(event));
      expect((await rowFor(id)).state).toBe('outcome_unknown');
      expect(smtp.recipientCount).toBe(1);
      expect(await envelopeCount(id)).toBe(0);
    } finally {
      await provider.onModuleDestroy();
      await smtp.close();
    }
  });
  it('T11 retry windows are bounded across five proven temporary outcomes', async () => {
    const id = await submit(),
      store = new MailDeliveryStore(plain);
    for (let cycle = 1; cycle <= 5; cycle++) {
      const p = await lease(id, store, cycle);
      const claim = await store.claim(p.ref, admitted);
      if (!claim) throw new Error('test.claim');
      expect(await store.beginSend(claim, 1000)).toBe(true);
      await store.finish(claim, 'dispatching', { state: 'retry_wait', reason: 'unavailable' });
      if (cycle < 5) {
        const due = await eventFor(id, cycle + 1);
        const [attempt] = await db
          .select()
          .from(mailAttempt)
          .where(and(eq(mailAttempt.mailId, id), eq(mailAttempt.cycle, cycle)));
        expect(due.nextCheckAt.getTime() - attempt.finishedAt!.getTime()).toBe(retryDelaysMs[cycle - 1]);
      }
    }
    expect((await rowFor(id)).state).toBe('failed_exhausted');
    expect((await db.select().from(deliveryOutbox)).length).toBe(5);
    expect(await envelopeCount(id)).toBe(0);
  });
  it('T12 requires an individual operator login, a matching fence and positive receipt; only one addressed decision survives concurrent replacements', async () => {
    const id = await submit(),
      store = new MailDeliveryStore(plain),
      deploymentUser = parseTestDsn().user;
    const [event] = await db
      .update(deliveryOutbox)
      .set({ publishCount: 12 })
      .where(eq(deliveryOutbox.mailId, id))
      .returning();
    await store.duePublications();
    expect((await eventFor(id)).state).toBe('parked');
    expect((await inspectWindow(postgres)).report.counters.parkedCount).toBe(1);
    const rearm = {
      action: 'rearm_publication',
      requestId: randomUUID(),
      mailRef: id,
      expectedCycle: 1,
      expectedGeneration: event.generation,
    };
    await expect(applyOperatorRequest(plain, deploymentUser, deploymentUser, vault, rearm)).rejects.toThrow(
      'operator_forbidden',
    );
    const name = 'm3_op_' + randomBytes(8).toString('hex'),
      password = randomBytes(32).toString('hex');
    // The runner owns this whole ephemeral PostgreSQL cluster. No shared/service role is ever granted membership.
    await postgres.query('CREATE ROLE ' + name + " LOGIN PASSWORD '" + password + "'");
    const control = await postgres.connect();
    try {
      await grantFixtureOperator(control, name);
    } finally {
      control.release();
    }
    const individual = new Pool({ ...parseTestDsn(), user: name, password, max: 3 });
    const asOperator = (input: unknown) =>
      applyOperatorRequest(drizzle(individual), deploymentUser, name, vault, input);
    try {
      // The DSN and all credentials belong to this runner. Verify the resolved client and actual session role.
      const current = parseTestDsn();
      const baseURL = new URL('postgresql://127.0.0.1');
      baseURL.hostname = current.host;
      baseURL.port = String(current.port);
      baseURL.pathname = '/' + current.database;
      baseURL.username = name;
      baseURL.password = password;
      const misleading = new URL(baseURL);
      misleading.pathname = '/unrelated';
      misleading.username = 'unrelated';
      for (const uri of [undefined, baseURL.href, misleading.href]) {
        const settings = new ConfigService({
          host: { environment: 'test' },
          database: { host: current.host, port: current.port, db: current.database, username: deploymentUser, uri },
        });
        const scoped = operatorConnection(settings, baseURL.href);
        try {
          await scoped.client.connect();
          await scoped.verify();
          const actual = await scoped.client.query('SELECT current_database() AS database,session_user AS login');
          expect(actual.rows[0].database === current.database && actual.rows[0].login === name).toBe(true);
          const personal = drizzle(scoped.client);
          expect(await operatorLogin(personal, scoped.serviceAccount, scoped.expectedActor)).toBe(name);
          await expect(applyOperatorRequest(personal, deploymentUser, 'unrelated', vault, rearm)).rejects.toThrow(
            'operator_forbidden',
          );
          await scoped.client.query('SET ROLE m3_delivery_operator');
          await expect(applyOperatorRequest(personal, deploymentUser, name, vault, rearm)).rejects.toThrow(
            'operator_forbidden',
          );
        } finally {
          await scoped.client.end();
        }
      }
      await expect(asOperator({ ...rearm, action: ['close_case'] })).rejects.toThrow('invalid_operator_request');
      await expect(asOperator({ ...rearm, actor: name })).rejects.toThrow('invalid_operator_request');
      await expect(asOperator({ ...rearm, expectedGeneration: 10 })).rejects.toThrow('operator_stale');
      await asOperator(rearm);
      await asOperator(rearm);
      expect((await inspectWindow(postgres)).report.counters.parkedCount).toBe(0);
      await expect(asOperator({ ...rearm, expectedGeneration: 2 })).rejects.toThrow('operator_request_conflict');
      const p = await lease(id, store);
      const claim = await store.claim(p.ref, admitted);
      if (!claim) throw new Error('test.claim');
      expect(await store.beginSend(claim, 1000)).toBe(true);
      await store.finish(claim, 'dispatching', { state: 'outcome_unknown', reason: 'timeout' });
      const observed = await inspectWindow(postgres);
      const opened = rules.reconcileCases([], observed.report, observed.privateSample);
      expect(opened.summary.open).toBe(1);
      const replace = {
        requestId: randomUUID(),
        action: 'replace_proven_unsent',
        mailRef: id,
        expectedCycle: 1,
        evidenceRef: randomUUID(),
        stoppedWorker: claim.owner,
        duplicateRiskAcknowledged: true,
        proof: 'provider_confirmed_nonacceptance',
        direct: { subject: 'Trusted fresh content', context: { title: 'Fixture' } },
      };
      await verifyDelivery(rules, {
        opened: opened.summary,
        afterAcknowledgement: async () => {
          await expect(asOperator({ ...replace, proof: 'expired_lease' })).rejects.toThrow('invalid_operator_request');
          await expect(asOperator({ ...replace, stoppedWorker: randomUUID() })).rejects.toThrow('operator_ineligible');
          expect((await inspectWindow(postgres)).report.counters.openUnknown).toBe(1);
          const attempts = await Promise.allSettled([
            asOperator(replace),
            asOperator({ ...replace, requestId: randomUUID() }),
          ]);
          const success = attempts.find((attempt) => attempt.status === 'fulfilled');
          if (!success || success.status !== 'fulfilled') throw new Error('test.operator_replacement');
          expect(attempts.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
          const idempotent = await asOperator({ ...replace, requestId: success.value.requestId });
          expect(idempotent).toEqual(success.value);
          expect((await rowFor(id)).state).toBe('outcome_unknown');
          const afterReplacement = await inspectWindow(postgres);
          const handled = rules.reconcileCases(opened.ledger, afterReplacement.report, afterReplacement.privateSample);
          expect(handled.summary).toMatchObject({ open: 0, historyGap: false });
          return handled.summary;
        },
      });
      await asOperator({ action: 'close_case', requestId: randomUUID(), mailRef: id, expectedCycle: 1 });
      expect((await inspectWindow(postgres)).report.counters).toMatchObject({ caseCount: 1, openUnknown: 0 });
    } finally {
      await individual.end();
    }
  });
  it('returns and stores the effective preferences used by the real notification producer', async () => {
    const a = await account(null);
    const users = new UserRepositoryDrizzle(db),
      notices = new NotificationRepositoryDrizzle(db);
    const update = new UserUpdateNotificationChannelsHandler(users),
      read = new UserGetByIdHandler(users);
    const api = new UserController(
      { execute: (command: UserUpdateNotificationChannelsCommand) => update.execute(command) } as unknown as CommandBus,
      { execute: (query: UserGetByIdQuery) => read.execute(query) } as unknown as QueryBus,
    );
    async function verify(expected: NotificationChannel[]) {
      expect((await api.getNotificationPreferences(a.id)).channels).toEqual(expected);
      const operationId = randomUUID();
      await notices.createIntent({ operationId, userId: a.id, title: 'Fixture', content: 'Fixture', type: 'INFO' });
      const rows = await db.select().from(notification).where(eq(notification.operationId, operationId));
      expect(
        rows
          .filter((row) => row.state === 'visible' || row.state === 'linked')
          .map((row) => row.channel)
          .sort(),
      ).toEqual([...expected].sort());
      const jobs = await db
        .select({ id: deliveryOutbox.id })
        .from(mail)
        .innerJoin(deliveryOutbox, eq(deliveryOutbox.mailId, mail.id))
        .where(eq(mail.intentKey, operationId));
      expect(jobs.length).toBe(expected.includes(NotificationChannel.EMAIL) ? 1 : 0);
    }
    await verify([NotificationChannel.IN_APP, NotificationChannel.EMAIL]);
    for (const [request, expected] of [
      [[], []],
      [[NotificationChannel.SMS, NotificationChannel.EMAIL, NotificationChannel.EMAIL], [NotificationChannel.EMAIL]],
      [[NotificationChannel.IN_APP], [NotificationChannel.IN_APP]],
    ] as [NotificationChannel[], NotificationChannel[]][]) {
      expect((await api.updateNotificationPreferences(a.id, { channels: request })).channels).toEqual(expected);
      expect((await users.findById(a.id))?.notificationChannels).toEqual(expected);
      await verify(expected);
    }
    // A JSON scalar in an old row fails closed through the public mapper and the producer alike.
    await db
      .update(user)
      .set({ notificationChannels: sql`to_jsonb('email'::text)` })
      .where(eq(user.id, a.id));
    await verify([]);
  });
  it('T13/T14 derives email outcome from its unique mail and keeps in-app count/read/delete coherent with fence-time preferences', async () => {
    const a = await account(),
      repository = new NotificationRepositoryDrizzle(db);
    const input = {
      operationId: randomUUID(),
      userId: a.id,
      title: 'Fixture',
      content: 'Fixture',
      type: 'SYSTEM' as const,
      channels: ['telegram', 'email', 'in_app', 'email'],
      metadata: { mandatory: true },
    };
    const result = await repository.createIntent(input);
    expect(result.ids).toHaveLength(2);
    expect(result.skipped).toEqual(['telegram']);
    expect((await repository.createIntent(input)).ids.sort()).toEqual([...result.ids].sort());
    const visible = (await repository.findByUserId(a.id))[0];
    const [linked] = await db.select().from(notification).where(eq(notification.state, 'linked'));
    expect(visible.id).toBeTruthy();
    expect(await repository.getUnreadCount(a.id)).toBe(1);
    expect(await repository.deliveryOutcome(linked.id)).toBe('pending');
    await repository.markAsRead(visible.id, a.id);
    expect(await repository.getUnreadCount(a.id)).toBe(0);
    const [pending] = await db.select().from(mail);
    const store = new MailDeliveryStore(plain);
    const { ref } = await lease(pending.id, store);
    const held = await store.claim(ref, admitted);
    if (!held) throw new Error('test.claim');
    await db.update(user).set({ notificationChannels: [] }).where(eq(user.id, a.id));
    expect(await store.beginSend(held, 1000)).toBe(false);
    expect(await repository.deliveryOutcome(linked.id)).toBe('suppressed');
    const disabled = { ...input, operationId: randomUUID() };
    expect((await repository.createIntent(disabled)).ids).toHaveLength(0);
    await db
      .update(user)
      .set({ notificationChannels: ['email', 'in_app'] })
      .where(eq(user.id, a.id));
    expect((await repository.createIntent(disabled)).ids).toHaveLength(0);
    const fresh = await repository.createIntent({ ...input, operationId: randomUUID() });
    const [visibleFresh] = await db
      .select()
      .from(notification)
      .where(and(eq(notification.id, fresh.ids[0]), eq(notification.state, 'visible')));
    expect(await repository.delete(visibleFresh.id, a.id)).toBe(true);
    const [emailFresh] = await db.select().from(mail).where(eq(mail.notificationId, fresh.ids[1]));
    expect(await store.claim((await lease(emailFresh.id, store)).ref, admitted)).toBeNull();
    expect((await rowFor(emailFresh.id)).state).toBe('suppressed');
  });
  it('T14 retains partial transport facts for the linked email without marking an in-app notification read', async () => {
    const a = await account(),
      notices = new NotificationRepositoryDrizzle(db);
    await notices.createIntent({
      operationId: randomUUID(),
      userId: a.id,
      title: 'Fixture',
      content: 'Fixture',
      type: 'INFO',
    });
    const [m] = await db.select().from(mail);
    if (!m.notificationId) throw new Error('test.notification_link');
    const w = worker();
    w.send.mockResolvedValue({
      outcome: 'accepted',
      accepted: [a.email],
      rejected: [{ address: a.email, kind: 'permanent' }],
    });
    await w.service.tick();
    const ev = await eventFor(m.id);
    await Promise.all([w.service.process(reference(ev)), w.service.process(reference(ev))]);
    expect(w.send).toHaveBeenCalledTimes(1);
    expect(await notices.deliveryOutcome(m.notificationId)).toBe('smtp_partial');
    const observed = await inspectWindow(postgres);
    expect(observed.report.counters).toMatchObject({ caseCount: 1, openPartial: 1 });
    expect(rules.reconcileCases([], observed.report, observed.privateSample).summary).toMatchObject({
      newCases: 1,
      open: 1,
    });
    expect(await notices.getUnreadCount(a.id)).toBe(1);
  });
  it('T07 an external intent is withdrawn when the address acquires its first account before dispatch', async () => {
    const email = randomUUID() + '@example.test';
    const id = await submit(email),
      store = new MailDeliveryStore(plain);
    const c = await store.claim((await lease(id, store)).ref, admitted);
    if (!c) throw new Error('test.claim');
    const users = new UserRepositoryDrizzle(db);
    await users.create(User.create({ email, roleId, name: 'New', surname: 'Owner', verified: true }));
    expect(await store.beginSend(c, 1000)).toBe(false);
    expect((await rowFor(id)).state).toBe('suppressed');
  });
  it.each(['smtp_accepted', 'smtp_partial', 'outcome_unknown', 'failed_permanent', 'expired'] as const)(
    'T15 scrubs the only decryptable recovery copy on %s and keeps opaque bytes out of PG/Redis history',
    async (state) => {
      const a = await account([]);
      await forgot(a.email);
      const [row] = await db.select().from(mail);
      const [sealed] = await db.select().from(mailPayload);
      const [auth] = await db.select().from(passwordResetToken);
      const payload = vault.open(
        {
          mailId: row.id,
          purpose: row.purpose,
          recoveryId: row.recoveryId,
          recipientUserId: a.id,
          expectedEpoch: row.expectedEpoch,
          to: row.to,
          expiresAt: row.expiresAt,
        },
        sealed,
      );
      try {
        expect(payload.equals(Buffer.from(sentinel))).toBe(true);
      } finally {
        payload.fill(0);
      }
      expect(auth.tokenDigest === digestAuthToken(sentinel)).toBe(true);
      const { service, store } = worker();
      await service.tick();
      const event = await eventFor(row.id);
      const job = await queue.getJob(jobId(event.id, event.generation));
      expect(!!job && !!mailJob(job.data)).toBe(true);
      expect(JSON.stringify([row, sealed, auth, event, job?.data]).includes(sentinel)).toBe(false);
      if (state === 'expired') {
        await db
          .update(mail)
          .set({ expiresAt: new Date(0) })
          .where(eq(mail.id, row.id));
        await store.recoverAbandoned();
      } else {
        const claimed = await store.claim(reference(event), admitted);
        if (!claimed) throw new Error('test.claim');
        expect(await store.beginSend(claimed, 1000, digestAuthToken(sentinel))).toBe(true);
        await store.finish(claimed, 'dispatching', { state, reason: state });
      }
      expect((await rowFor(row.id)).state).toBe(state);
      expect(await envelopeCount(row.id)).toBe(0);
      const history = await db.select().from(mailAttempt);
      expect(JSON.stringify(history).includes(sentinel)).toBe(false);
    },
  );
  it('T15 an unavailable historical key holds work until overlap rotation restores access; a bad tag is terminal', async () => {
    const a = await account([]);
    await forgot(a.email);
    const [row] = await db.select().from(mail);
    const fresh = new PayloadVault(
      new ConfigService({
        delivery: { payload: { activeKeyId: 'rotated', keys: { rotated: randomBytes(32).toString('base64') } } },
      }),
    );
    const owner = worker();
    const unavailable = new MailService(
      queue,
      owner.store,
      { capabilities: { cancellation: 'none', idempotency: false }, send: owner.send },
      { render: owner.render },
      fresh,
      config,
    );
    await unavailable.tick();
    expect((await eventFor(row.id)).state).toBe('published');
    expect(await unavailable.process(reference(await eventFor(row.id)))).toBe('defer');
    await db
      .update(mailPayload)
      .set({ tag: randomBytes(16) })
      .where(eq(mailPayload.mailId, row.id));
    await owner.service.tick();
    await owner.service.process(reference(await eventFor(row.id)));
    expect((await rowFor(row.id)).state).toBe('failed_permanent');
    expect((await rowFor(row.id)).reasonCode).toBe('integrity_failure');
    expect(owner.send).not.toHaveBeenCalled();
    expect(await envelopeCount(row.id)).toBe(0);
  });
  it.each(['recipient', 'epoch', 'revoke', 'used', 'expire', 'wrong_digest'] as const)(
    'T16 checks current recovery authority again after prepare when %s changes',
    async (change) => {
      const a = await account([]);
      await forgot(a.email);
      const [row] = await db.select().from(mail);
      const store = new MailDeliveryStore(plain);
      const claim = await store.claim((await lease(row.id, store)).ref, admitted);
      if (!claim || !row.recoveryId) throw new Error('test.claim');
      if (change === 'recipient') await db.update(user).set({ email: a.email.toUpperCase() }).where(eq(user.id, a.id));
      if (change === 'epoch')
        await db
          .update(user)
          .set({ tokenVersion: a.tokenVersion + 1 })
          .where(eq(user.id, a.id));
      if (change === 'revoke')
        await db
          .update(passwordResetToken)
          .set({ revokedAt: new Date() })
          .where(eq(passwordResetToken.id, row.recoveryId));
      if (change === 'used')
        await db.update(passwordResetToken).set({ isUsed: true }).where(eq(passwordResetToken.id, row.recoveryId));
      if (change === 'expire')
        await db
          .update(passwordResetToken)
          .set({ expiresAt: new Date(0) })
          .where(eq(passwordResetToken.id, row.recoveryId));
      expect(
        await store.beginSend(claim, 1000, digestAuthToken(change === 'wrong_digest' ? 'different' : sentinel)),
      ).toBe(false);
      expect((await rowFor(row.id)).state).toBe(change === 'wrong_digest' ? 'failed_permanent' : 'suppressed');
      expect(await envelopeCount(row.id)).toBe(0);
    },
  );
  it('T15 purges addressed legacy Redis jobs under an exclusive marker and preserves the adjacent v2 queue', async () => {
    const r = connection.options;
    const opts = { host: r.host, port: r.port, password: r.password, db: 2 };
    const deploymentId = randomUUID();
    const legacy = new Queue('mail', { connection: opts }),
      v2 = new Queue('mail-v2', { connection: opts });
    const redis = await legacy.client;
    const c = new ConfigService({
      host: { environment: 'test' },
      delivery: { workersEnabled: false },
      redis: { host: r.host, port: r.port, password: r.password },
    });
    const req = {
      action: 'purge_legacy_queues',
      database: 2,
      prefix: 'bull',
      deploymentId,
      exclusiveNamespaceConfirmed: true,
      allLegacyProcessesStopped: true,
    };
    try {
      await expect(purgeLegacyQueues(c, req)).rejects.toThrow('legacy_purge_guard');
      await redis.set('bull:m3-cutover-owner', deploymentId);
      const raw = await legacy.add('old', { synthetic: sentinel }),
        adjacent = await v2.add('submit', { v: 1, eventId: randomUUID(), generation: 1 });
      expect((await purgeLegacyQueues(c, req)).removed).toBe(1);
      expect((await legacy.getJob(raw.id!)) === undefined).toBe(true);
      expect(!!(await v2.getJob(adjacent.id!))).toBe(true);
      await adjacent.remove();
    } finally {
      await redis.del('bull:m3-cutover-owner');
      await Promise.all([legacy.close(), v2.close()]);
    }
  });
});
