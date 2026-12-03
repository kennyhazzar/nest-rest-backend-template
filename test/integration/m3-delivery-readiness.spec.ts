import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { ConfigService } from '@nestjs/config';
import { Queue, QueueEvents, Worker } from 'bullmq';
import Redis from 'ioredis';
import { Pool } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import { deliveryOutbox, mail, mailAttempt, mailPayload, mailTemplate } from '@libs/database/delivery.schema';
import { PayloadVault } from '@libs/delivery/payload-vault';
import { MailTemplateType } from '@/modules/mail/domain';
import { MailSubmissionDrizzle } from '@/modules/mail/infrastructure/mail-submission.drizzle';
import { MailDeliveryStore } from '@/modules/mail/infrastructure/mail-delivery.store';
import { MailService } from '@/modules/mail/infrastructure/services/mail.service';
import { MailProcessor } from '@/modules/mail/infrastructure/processors/mail.processor';
import { jobId, type MailJob } from '@/modules/mail/infrastructure/delivery-outcome';
import { SmtpEmailProvider } from '@/modules/mail/infrastructure/smtp-email.provider';
import { assertTestDatabaseOwned, truncateAll } from '../setup/database';
import { parseTestDsn } from '../infrastructure/ownership.cjs';
import { SmtpFixture } from '../fixtures/smtp-fixture';

describe('Mail worker admission during key rotation and shutdown', () => {
  let pool: Pool, db: NodePgDatabase, redis: Redis;
  let queue: Queue, events: QueueEvents, smtp: SmtpFixture, provider: SmtpEmailProvider;
  const keys = { old: randomBytes(32).toString('base64'), current: randomBytes(32).toString('base64') };
  const config = (all: boolean) =>
    new ConfigService({
      delivery: { payload: { activeKeyId: 'current', keys: all ? keys : { current: keys.current } } },
    });
  const oldVault = new PayloadVault(new ConfigService({ delivery: { payload: { keys, activeKeyId: 'old' } } }));
  const stops: (() => Promise<void>)[] = [];
  const redisOptions = () => ({
    host: redis.options.host,
    port: redis.options.port,
    password: redis.options.password,
    db: redis.options.db,
  });
  const waitEvent = (emitter: EventEmitter, event: string) =>
    once(emitter, event, { signal: AbortSignal.timeout(10000) });
  beforeAll(async () => {
    await assertTestDatabaseOwned();
    pool = new Pool({ ...parseTestDsn(), max: 6, connectionTimeoutMillis: 5000, query_timeout: 15000 });
    db = drizzle(pool);
    if (!process.env.TEST_REDIS_URL || !process.env.TEST_RUN_ID) throw new Error('test.redis_required');
    redis = new Redis(process.env.TEST_REDIS_URL, { maxRetriesPerRequest: 1, retryStrategy: () => null });
    if (!(await redis.get(process.env.TEST_RUN_ID + ':owner'))) throw new Error('test.redis_proof');
    await db
      .insert(mailTemplate)
      .values({ name: 'notification', subject: 'Fixture', isActive: true })
      .onConflictDoNothing();
  });
  beforeEach(async () => {
    await truncateAll();
    const name = 'm3-admission-' + randomUUID();
    queue = new Queue(name, { connection: redisOptions() });
    events = new QueueEvents(name, { connection: redisOptions() });
    await events.waitUntilReady();
    smtp = await new SmtpFixture().start();
    provider = new SmtpEmailProvider(
      new ConfigService({
        mailer: { host: '127.0.0.1', port: smtp.port, secure: false, from: 'sender@example.test', sendTimeoutMs: 3000 },
      }),
    );
  });
  afterEach(async () => {
    try {
      for (const stop of stops.splice(0)) await stop();
    } finally {
      await Promise.allSettled([events?.close(), queue?.close(), provider?.onModuleDestroy(), smtp?.close()]);
    }
  });
  afterAll(async () => {
    await redis?.quit();
    await pool?.end();
  });

  const submit = (vault: PayloadVault) =>
    new MailSubmissionDrizzle(db, vault).submit({
      operationId: randomUUID(),
      to: randomUUID() + '@example.test',
      template: MailTemplateType.NOTIFICATION,
      subject: 'Owned validation',
      context: { title: 'Fixture' },
    });
  const eventFor = async (id: string) =>
    (await db.select().from(deliveryOutbox).where(eq(deliveryOutbox.mailId, id)))[0];
  const rowFor = async (id: string) => (await db.select().from(mail).where(eq(mail.id, id)))[0];
  const attempts = async (id: string) =>
    (await db.select({ id: mailAttempt.id }).from(mailAttempt).where(eq(mailAttempt.mailId, id))).length;

  function replica(all: boolean, store = new MailDeliveryStore(db)) {
    const settings = config(all),
      vault = new PayloadVault(settings);
    const service = new MailService(
      queue,
      store,
      provider,
      { render: async () => ({ subject: 'Fixture', html: '<p>Owned validation</p>' }) },
      vault,
      settings,
    );
    // Nest's BullExplorer normally supplies this real local Worker through WorkerHost.
    class AttachedProcessor extends MailProcessor {
      override get worker(): Worker {
        return consumer;
      }
    }
    const processor = new AttachedProcessor(service, settings);
    const consumer = new Worker(queue.name, (job, token) => processor.process(job, token), {
      connection: redisOptions(),
      autorun: false,
      drainDelay: 0.1,
    });
    const stop = async () => {
      await service.beforeApplicationShutdown();
      await consumer.close();
      await service.onApplicationShutdown();
    };
    stops.push(stop);
    return { service, processor, consumer, vault, stop };
  }
  async function inspectUnconsumed(id: string, healthy: MailService) {
    const first = await eventFor(id);
    for (let i = 0; i < 12; i++) {
      await db
        .update(deliveryOutbox)
        .set({ nextCheckAt: new Date(0) })
        .where(eq(deliveryOutbox.id, first.id));
      await healthy.tick();
    }
    const current = await eventFor(id);
    expect(current).toMatchObject({ state: 'published', generation: first.generation, publishCount: 1 });
    expect(await attempts(id)).toBe(0);
    expect(smtp.recipientCount).toBe(0);
    return jobId(first.id, first.generation);
  }
  async function acceptedOnce(id: string) {
    expect((await rowFor(id)).state).toBe('smtp_accepted');
    expect(await attempts(id)).toBe(1);
    expect((await eventFor(id)).publishCount).toBe(1);
    expect(
      (await db.select({ id: mailPayload.mailId }).from(mailPayload).where(eq(mailPayload.mailId, id))).length,
    ).toBe(0);
  }

  it('starts only a ready replica, keeps the acknowledged job across twelve watch checks, and resumes the local worker after readiness returns', async () => {
    const first = await submit(oldVault),
      cold = replica(false),
      healthy = replica(true);
    await healthy.service.tick();
    await Promise.all([cold.processor.onApplicationBootstrap(), cold.service.onApplicationBootstrap()]);
    expect(cold.consumer.isRunning()).toBe(false);
    const id = await inspectUnconsumed(first, healthy.service);
    expect(await queue.getJobState(id)).toBe('waiting');
    const completed = waitEvent(events, 'completed');
    await healthy.processor.onApplicationBootstrap();
    await completed;
    await acceptedOnce(first);
    expect(smtp.recipientCount).toBe(1);
    await healthy.stop();
    await cold.service.tick();
    expect(cold.consumer.isRunning()).toBe(true);
    const next = await submit(cold.vault),
      resumed = waitEvent(events, 'completed');
    await cold.service.tick();
    await resumed;
    await acceptedOnce(next);
    expect(smtp.recipientCount).toBe(2);
  });
  it('defers a raced delivery under its original lock and generation, and a replica restarted with the restored key sends it once', async () => {
    const stale = replica(false),
      restored = replica(true);
    await stale.service.tick();
    await stale.processor.onApplicationBootstrap();
    expect(stale.consumer.isRunning()).toBe(true);
    const first = await submit(oldVault),
      deferred = waitEvent(events, 'delayed');
    await restored.service.tick();
    await deferred;
    expect(stale.consumer.isPaused()).toBe(true);
    const id = await inspectUnconsumed(first, restored.service);
    const job = await queue.getJob(id);
    expect(job?.attemptsMade).toBe(0);
    expect(['delayed', 'waiting']).toContain(await queue.getJobState(id));
    await stale.stop();
    const completed = waitEvent(events, 'completed');
    await restored.processor.onApplicationBootstrap();
    await completed;
    await acceptedOnce(first);
    expect(smtp.recipientCount).toBe(1);
  });
  it('returns a job acquired while shutdown is crossing the claim boundary and lets another replica finish the same job', async () => {
    const fence = new EventEmitter(),
      entered = waitEvent(fence, 'claim'),
      release = waitEvent(fence, 'release');
    const store = new (class extends MailDeliveryStore {
      override async claim(job: MailJob, admits: (id: string | null) => boolean) {
        fence.emit('claim');
        await release;
        return super.claim(job, admits);
      }
    })(db);
    const retiring = replica(true, store),
      healthy = replica(true);
    await retiring.service.tick();
    await retiring.processor.onApplicationBootstrap();
    const id = await submit(oldVault);
    try {
      await healthy.service.tick();
      await entered;
      const deferred = waitEvent(events, 'delayed');
      await retiring.service.beforeApplicationShutdown();
      fence.emit('release');
      await deferred;
      expect(await attempts(id)).toBe(0);
      expect((await eventFor(id)).generation).toBe(1);
      const completed = waitEvent(events, 'completed');
      await healthy.processor.onApplicationBootstrap();
      await completed;
      await acceptedOnce(id);
      expect(smtp.recipientCount).toBe(1);
    } finally {
      fence.emit('release');
    }
  });
  it('continues PostgreSQL expiry and outbox reconciliation while the local consumer is held', async () => {
    const stale = replica(false);
    const id = await submit(oldVault);
    await stale.service.tick();
    await stale.processor.onApplicationBootstrap();
    expect((await eventFor(id)).state).toBe('published');
    expect(stale.consumer.isRunning()).toBe(false);
    await db
      .update(mail)
      .set({ expiresAt: new Date(0) })
      .where(eq(mail.id, id));
    await stale.service.tick();
    expect((await eventFor(id)).state).toBe('closed');
    expect((await rowFor(id)).state).toBe('expired');
    expect(await attempts(id)).toBe(0);
    expect(smtp.recipientCount).toBe(0);
  });
});
