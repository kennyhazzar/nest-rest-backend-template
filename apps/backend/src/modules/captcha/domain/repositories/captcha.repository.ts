import {
  CaptchaAsset,
  CaptchaChallenge,
  CaptchaConfig,
  CaptchaDifficulty,
  CaptchaTemplate,
  CaptchaTemplateStatus,
} from '../captcha.types';

export interface CreateCaptchaTemplateData {
  code: string;
  name: string;
  type: 'image_text' | 'math_expression';
  status: CaptchaTemplateStatus;
  defaultDifficulty: CaptchaDifficulty;
  generator: string;
}

export interface VerifyCaptchaAttemptData {
  challengeId: string;
  answerHash: string;
  ipHash: string | null;
  userAgentHash: string | null;
  maxAttempts: number;
  proofDigest: string;
  proofExpiresAt: Date;
}

export type VerifyCaptchaAttemptResult =
  | { status: 'not-found' | 'closed' | 'expired' | 'too-many-attempts' | 'asset-unavailable' }
  | { status: 'verified'; success: boolean; attemptsLeft: number };

export abstract class CaptchaRepository {
  abstract createTemplate(data: CreateCaptchaTemplateData): Promise<CaptchaTemplate>;
  abstract listTemplates(): Promise<CaptchaTemplate[]>;
  abstract findTemplateById(id: string): Promise<CaptchaTemplate | null>;
  abstract findTemplateByCode(code: string): Promise<CaptchaTemplate | null>;

  abstract listConfigs(templateId: string): Promise<CaptchaConfig[]>;
  abstract findConfigById(id: string): Promise<CaptchaConfig | null>;
  abstract findActiveConfig(templateId: string): Promise<CaptchaConfig | null>;
  abstract findAssetById(id: string): Promise<CaptchaAsset | null>;
  abstract findChallengeById(id: string): Promise<CaptchaChallenge | null>;
  abstract verifyChallengeAttempt(data: VerifyCaptchaAttemptData): Promise<VerifyCaptchaAttemptResult>;

  abstract countAssetsByStatus(): Promise<Array<{ status: string; difficulty: string; count: number }>>;
  abstract countChallenges(): Promise<{ total: number; passed: number; failed: number; pending: number }>;
}
