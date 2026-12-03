import { CaptchaChallengeContext, CaptchaConfig, CaptchaDifficulty } from '../captcha.types';

export interface IssueChallenge {
  templateId: string;
  difficulty: CaptchaDifficulty;
  subjectHash: string;
  context: CaptchaChallengeContext;
  riskScore: number;
  hint: string | null;
}
export interface PoolStock {
  difficulty: CaptchaDifficulty;
  size: number;
}
export abstract class CaptchaPoolRepository {
  abstract createDraft(
    templateId: string,
    configJson: Record<string, unknown>,
    createdByUserId?: string | null,
  ): Promise<CaptchaConfig>;
  abstract activate(configId: string, expectedActiveConfigId: string | null): Promise<CaptchaConfig>;
  abstract prepare(
    configId: string,
    count: number,
    difficulty: CaptchaDifficulty,
    requestId?: string,
    retryFailed?: boolean,
  ): Promise<{ queued: true; count: number; difficulty: CaptchaDifficulty; batchId: string }>;
  abstract issue(input: IssueChallenge): Promise<{ id: string; ttl: number } | null>;
  abstract stock(configId: string): Promise<PoolStock[]>;
}
