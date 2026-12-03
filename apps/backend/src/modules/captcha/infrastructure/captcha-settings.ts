import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { resolveCaptchaDeployment } from '@libs/common/captcha-deployment';

@Injectable()
export class CaptchaSettings {
  readonly pepperId: string;
  readonly namespace: string;
  readonly issue: boolean;
  readonly generate: boolean;
  readonly challengeTtl: number;

  constructor(config: ConfigService) {
    const deployment = resolveCaptchaDeployment(config.get<unknown>('captcha'));
    this.pepperId = deployment.pepperId;
    this.namespace = deployment.namespace;
    this.issue = deployment.issue;
    this.generate = deployment.generate;
    this.challengeTtl = deployment.challengeTtl;
  }
}
