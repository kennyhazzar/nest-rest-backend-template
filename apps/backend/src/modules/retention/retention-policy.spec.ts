import { resolveRetentionPolicy, retentionDefaults } from './retention-policy';

describe('retention configuration', () => {
  it('applies defaults and accepts longer security-history windows', () => {
    expect(resolveRetentionPolicy(undefined)).toEqual(retentionDefaults);
    expect(resolveRetentionPolicy({ refreshHistoryDays: 9, assetGraceDays: 3 })).toMatchObject({
      refreshHistoryDays: 9,
      assetGraceDays: 3,
      proofHistoryDays: 1,
    });
  });
  it.each([
    null,
    [],
    { unknown: 4 },
    { refreshHistoryDays: 0 },
    { recoveryHistoryDays: 6 },
    { proofHistoryDays: 0 },
    { assetGraceDays: 0 },
    { buildHistoryDays: 1.5 },
    { magicHistoryDays: '2' },
    { sessionHistoryDays: Infinity },
    { configHistoryDays: 36526 },
    { notificationUnreadDays: 30 },
    { mailHistoryDays: 5 },
  ])('rejects invalid time windows', (value) => {
    expect(() => resolveRetentionPolicy(value)).toThrow('retention.');
  });
});
