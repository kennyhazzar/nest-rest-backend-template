export const MAX_CAPTCHA_TTL_SECONDS = 3600;

export interface CaptchaDeployment {
  pepperId: string;
  namespace: string;
  issue: boolean;
  generate: boolean;
  challengeTtl: number;
}

/** Both applications must identify the same pepper generation during maintenance. */
export function resolveCaptchaDeployment(input: unknown): CaptchaDeployment {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('captcha.invalidConfiguration');
  const config = input as Record<string, unknown>;
  const pepperId = config.pepperId;
  const namespace = config.storageNamespace;
  const issue = config.issuanceEnabled === undefined ? true : config.issuanceEnabled;
  const generate = config.generationEnabled === undefined ? true : config.generationEnabled;
  const challengeTtl = config.challengeTtlSeconds === undefined ? 180 : config.challengeTtlSeconds;
  if (
    typeof pepperId !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(pepperId) ||
    typeof namespace !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(namespace) ||
    typeof issue !== 'boolean' ||
    typeof generate !== 'boolean' ||
    typeof challengeTtl !== 'number' ||
    !Number.isSafeInteger(challengeTtl) ||
    challengeTtl < 1 ||
    challengeTtl > MAX_CAPTCHA_TTL_SECONDS
  ) {
    throw new Error('captcha.invalidConfiguration');
  }
  return { pepperId, namespace, issue, generate, challengeTtl };
}
