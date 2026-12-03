/** Days of history after each entity's own cutoff. Auth clock skew is always applied separately. */
export const retentionDefaults = {
  refreshHistoryDays: 1,
  sessionHistoryDays: 7,
  recoveryHistoryDays: 7,
  magicHistoryDays: 1,
  proofHistoryDays: 1,
  challengeHistoryDays: 7,
  assetGraceDays: 1,
  buildHistoryDays: 7,
  configHistoryDays: 30,
  outboxHistoryDays: 7,
  attemptHistoryDays: 30,
  mailHistoryDays: 90,
  notificationDeletedDays: 30,
  notificationReadDays: 90,
  notificationUnreadDays: 180,
  operatorHistoryDays: 180,
} as const;

export type RetentionPolicy = { -readonly [K in keyof typeof retentionDefaults]: number };
const minima: Partial<RetentionPolicy> = {
  refreshHistoryDays: 1,
  sessionHistoryDays: 7,
  recoveryHistoryDays: 7,
  magicHistoryDays: 1,
  proofHistoryDays: 1,
  challengeHistoryDays: 7,
  assetGraceDays: 1,
};

/** The SQL predicates also retain live children, valid credentials and unfinished work. */
export function resolveRetentionPolicy(input: unknown): RetentionPolicy {
  const values: RetentionPolicy = { ...retentionDefaults };
  if (input === undefined) return values;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('retention.invalidConfiguration');
  for (const [k, value] of Object.entries(input)) {
    if (!Object.hasOwn(values, k)) throw new Error('retention.unknownSetting');
    const key = k as keyof RetentionPolicy;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (minima[key] ?? 1) || value > 36525)
      throw new Error('retention.invalidDays');
    values[key] = value;
  }
  if (values.notificationUnreadDays < values.notificationReadDays || values.mailHistoryDays < values.attemptHistoryDays)
    throw new Error('retention.inconsistentWindows');
  return values;
}
