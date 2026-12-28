import { Readable } from 'node:stream';
import { CaptchaDifficulty } from '../../domain/captcha.types';

export interface PutCaptchaObjectInput {
  key: string;
  body: Buffer;
  contentType: string;
  metadata?: Record<string, string>;
}

export interface CaptchaObject {
  key: string;
  version: string | null;
}

export interface ObjectCursor {
  keyMarker?: string;
  versionMarker?: string;
}
export interface CaptchaObjectPage {
  objects: (CaptchaObject & { modified: Date })[];
  next: ObjectCursor;
}

export abstract class CaptchaAssetStoragePort {
  abstract objectKey(id: string): string;
  abstract putObject(input: PutCaptchaObjectInput): Promise<{ version: string | null }>;
  abstract inspect(key: string, digest: string, version?: string | null): Promise<{ version: string | null } | null>;
  abstract getObjectStream(
    storageKey: string,
    version?: string | null,
  ): Promise<{ stream: Readable; contentType?: string }>;
  abstract remove(object: CaptchaObject, stillOwned?: () => Promise<boolean>): Promise<void>;
  abstract list(cursor: ObjectCursor): Promise<CaptchaObjectPage>;
}

export interface PopCaptchaAssetInput {
  templateId: string;
  configId: string;
  difficulty: CaptchaDifficulty;
}
export interface PushCaptchaAssetInput extends PopCaptchaAssetInput {
  assetId: string;
}

export abstract class CaptchaPoolPort {
  abstract pushAsset(input: PushCaptchaAssetInput): Promise<void>;
  abstract popAsset(input: PopCaptchaAssetInput): Promise<string | null>;
  abstract getPoolSize(input: PopCaptchaAssetInput): Promise<number>;
}

export interface GeneratedCaptcha {
  answer: string;
  image: Buffer;
  contentType: string;
  metadata: Record<string, unknown>;
}

export interface GenerateCaptchaInput {
  config: Record<string, unknown>;
  difficulty: CaptchaDifficulty;
}

export abstract class CaptchaGeneratorPort {
  abstract readonly code: string;
  abstract generate(input: GenerateCaptchaInput): Promise<GeneratedCaptcha>;
  abstract preview(input: GenerateCaptchaInput & { count: number }): Promise<GeneratedCaptcha[]>;
  abstract validateConfig(config: unknown): Promise<Record<string, unknown>>;
}

export abstract class CaptchaHashingPort {
  abstract hashAnswer(normalizedAnswer: string): string;
  abstract compareAnswer(normalizedAnswer: string, hash: string): boolean;
  abstract hashLookup(value: string): string;
}
