import { randomUUID } from 'node:crypto';
import { NotificationType } from '@/enums/notification-type.enum';
import { NotificationCreateHandler } from './notification-create.handler';
import { NotificationCreateCommand } from '../commands/notification-create.command';
import { NotificationRepository } from '../../domain/repositories/notification.repository';
import { channelsFor } from '@libs/delivery/intent';

describe('Optional channel decisions', () => {
  it.each([
    [null, undefined, ['in_app', 'email']],
    [[], undefined, []],
    [['sms', 'email', 'email', 'in_app'], ['email', 'sms'], ['email']],
    ['email', undefined, []],
    [['email'], [], []],
  ] as [unknown, string[] | undefined, string[]][])(
    'intersects current preferences and requested channels',
    (preferences, requested, expected) => {
      expect(channelsFor(preferences, requested)).toEqual(expected);
    },
  );
  it('returns the durable decision for the same operation without publishing another job', async () => {
    const stored = { ids: [], skipped: ['telegram'] };
    const repository = { createIntent: jest.fn().mockResolvedValue(stored) };
    const handler = new NotificationCreateHandler(repository as unknown as NotificationRepository);
    const payload = { userId: randomUUID(), title: 'Fixture', content: 'Fixture', operationId: randomUUID() };
    const command = new NotificationCreateCommand(payload);
    expect(await handler.execute(command)).toBe(stored);
    expect(repository.createIntent).toHaveBeenCalledWith({ ...payload, type: NotificationType.INFO });
  });
});
