import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { DashboardHandler } from '@/modules/admin/application/handlers/admin.handlers';
import { NotificationRepositoryDrizzle } from '@/modules/notification/infrastructure/repositories/notification.repository.drizzle';
import * as schema from '@/common/drizzle/schema';
import { deliveryOutbox, mail, notification } from '@libs/database/delivery.schema';
import { queuedMail, unreadNotification } from '@libs/database/delivery-predicates';
import { advance, delivery } from '@libs/observability/rules';
import { collectSnapshot } from '@/operations/snapshot';
import { assertOwnedDatabase, parseTestDsn } from '../infrastructure/ownership.cjs';
import { truncateAll } from '../setup/database';

it('distinguishes inbox visibility, queued work, expired mail and physical outbox lag at one SQL instant', async () => {
  await truncateAll();
  const dsn = parseTestDsn();
  const client = new Client({ ...dsn, connectionTimeoutMillis: 5000, query_timeout: 15000 });
  await client.connect();
  try {
    await assertOwnedDatabase(client, dsn);
    const db = drizzle(client, { schema });
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      const roleId = randomUUID();
      await db.insert(schema.userRole).values({ id: roleId, name: roleId });
      const users = [randomUUID(), randomUUID()];
      await db
        .insert(schema.user)
        .values(users.map((id) => ({ id, roleId, email: id + '@example.invalid', name: 'test', surname: 'test' })));
      const visible = users.map(() => randomUUID());
      const common = { title: 'title', content: 'content', userId: users[0] };
      const extra: (typeof notification.$inferInsert)[] = [];
      for (const state of ['linked', 'suppressed', 'legacy_hold', 'legacy_reported'] as const) {
        for (const channel of ['in_app', 'sms', 'email', 'telegram'] as const)
          extra.push({ ...common, state, channel });
      }
      for (const channel of ['sms', 'email', 'telegram'] as const) extra.push({ ...common, state: 'visible', channel });
      await db
        .insert(notification)
        .values([
          ...users.map((userId, i) => ({ ...common, id: visible[i], userId, state: 'visible' as const })),
          ...extra,
          { ...common, state: 'visible', isRead: true },
          { ...common, state: 'visible', isRead: null },
          { ...common, state: 'visible', deletedAt: new Date() },
        ]);
      const now = sql`transaction_timestamp()`;
      const later = sql`transaction_timestamp()+interval '10 minutes'`;
      const before = sql`transaction_timestamp()-interval '45 seconds'`;
      type State = typeof mail.$inferInsert.state;
      type Outbox = typeof deliveryOutbox.$inferInsert.state;
      const create = async (
        state: State,
        event?: Outbox,
        variant?: 'expired' | 'equal' | 'deleted' | 'stale' | 'multiple',
      ) => {
        const id = randomUUID();
        const active = state === 'preparing' || state === 'dispatching';
        const legacy = state === 'legacy_hold' || state === 'legacy_reported';
        await db.insert(mail).values({
          id,
          state,
          cycle: 2,
          to: 'test@example.invalid',
          status: state === 'queued' ? 'sent' : 'pending',
          origin: legacy ? 'legacy' : 'direct',
          purpose: legacy ? 'legacy' : 'direct',
          intentKey: legacy ? null : randomUUID(),
          expiresAt: variant === 'equal' ? now : variant === 'expired' ? before : later,
          deletedAt: variant === 'deleted' ? now : null,
          terminalAt: active || state === 'queued' || state === 'retry_wait' ? null : now,
          workerIncarnation: active ? randomUUID() : null,
          deadlineAt: active ? before : null,
        });
        if (variant === 'stale' || variant === 'multiple') {
          await db.insert(deliveryOutbox).values({ mailId: id, cycle: 1, state: 'ready', nextCheckAt: later });
        }
        if (event)
          await db.insert(deliveryOutbox).values({
            mailId: id,
            cycle: 2,
            state: event,
            nextCheckAt: variant === 'expired' ? before : later,
            owner: event === 'leased' ? randomUUID() : null,
            leaseUntil: event === 'leased' ? before : null,
            publishedAt: event === 'published' ? sql`transaction_timestamp()-interval '130 seconds'` : null,
          });
        return id;
      };
      const expected = [
        await create('queued', 'ready', 'multiple'),
        await create('queued', 'leased'),
        await create('retry_wait', 'published'),
      ];
      await create('queued', 'ready', 'expired');
      await create('retry_wait', 'ready', 'equal');
      await create('queued', 'ready', 'deleted');
      await create('queued', undefined, 'stale');
      for (const event of ['consumed', 'closed', 'parked', undefined] as const) await create('queued', event);
      for (const state of [
        'preparing',
        'dispatching',
        'smtp_accepted',
        'smtp_partial',
        'outcome_unknown',
        'failed_permanent',
        'failed_exhausted',
        'expired',
        'suppressed',
        'legacy_hold',
        'legacy_reported',
      ] as const)
        await create(state, 'ready');
      const queued = await db.select({ id: mail.id }).from(mail).where(queuedMail());
      const unread = await db.select({ id: notification.id }).from(notification).where(unreadNotification());
      expect(queued.map((row) => row.id).sort()).toEqual(expected.sort());
      expect(unread.map((row) => row.id).sort()).toEqual([...visible].sort());
      expect(await new DashboardHandler(db).execute()).toMatchObject({ unreadNotifications: 2, queuedMails: 3 });
      const inbox = new NotificationRepositoryDrizzle(db);
      for (const [i, user] of users.entries()) {
        const rows = await inbox.findByUserId(user, { isRead: false });
        expect(rows.unreadCount).toBe(1);
        expect([...rows].map((row) => row.id)).toEqual([visible[i]]);
      }
      const { report } = await collectSnapshot(client);
      expect(report.counters).toMatchObject({
        dueCount: 1,
        overdueMs: 45000,
        publishedAgeMs: 130000,
        expiredLeases: 1,
        expiredPreparing: 1,
        expiredDispatching: 1,
        parkedCount: 1,
      });
      const alert = advance(undefined, delivery(report.counters, 0, true), Date.parse(report.observedAt), randomUUID());
      expect(alert.message).toMatchObject({
        rule: 'DELIVERY_LAG',
        state: 'firing',
        runbook_code: 'CHECK_PUBLISHER_CONSUMER',
      });
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
});
