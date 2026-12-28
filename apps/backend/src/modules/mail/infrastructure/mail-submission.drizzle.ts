import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { randomUUID } from 'node:crypto';
import { user } from '@libs/database/users.schema';
import { mail } from '@libs/database/delivery.schema';
import {
  lockIncomingEmail,
  channelsFor,
  insertIntent,
  uuidPattern,
  type DeliveryTransaction,
} from '@libs/delivery/intent';
import { canonicalJson, PayloadVault } from '@libs/delivery/payload-vault';
import { DRIZZLE_CONNECTION } from '@/common/drizzle/drizzle.provider';
import { isEmailAddress, containsEmailHeaderControls } from '../application/email-message.validation';
import { MailTemplateType } from '../domain/enums/mail-template-type.enum';
import { DirectMail, MailSubmission } from '../application/ports/mail-submission';

export async function writeDirectMail(
  tx: DeliveryTransaction,
  vault: PayloadVault,
  input: DirectMail,
): Promise<string> {
  if (
    !uuidPattern.test(input.operationId) ||
    !isEmailAddress({ address: input.to }) ||
    typeof input.subject !== 'string' ||
    input.subject.length > 500 ||
    containsEmailHeaderControls(input.subject) ||
    !Object.values(MailTemplateType).includes(input.template) ||
    [MailTemplateType.PASSWORD_RESET, MailTemplateType.MAGIC_LINK_LOGIN].includes(input.template) ||
    !input.context ||
    typeof input.context !== 'object' ||
    Array.isArray(input.context)
  )
    throw new BadRequestException('mail.invalid_message');
  const body = canonicalJson({ context: input.context, subject: input.subject });
  const normalized = canonicalJson({ to: input.to, template: input.template, body });
  await lockIncomingEmail(tx, input.to);
  const [account] = await tx
    .select({
      id: user.id,
      blocked: user.blocked,
      deletedAt: user.deletedAt,
      notificationChannels: user.notificationChannels,
      tokenVersion: user.tokenVersion,
    })
    .from(user)
    .where(eq(user.email, input.to))
    .for('update');
  const blocked =
    !!account &&
    (!!account.blocked || !!account.deletedAt || !channelsFor(account.notificationChannels).includes('email'));
  const inputDigest = vault.fingerprint(vault.activeKeyId, input.operationId, normalized);
  const bytes = Buffer.from(body);
  try {
    const result = await insertIntent(
      tx,
      {
        mailId: randomUUID(),
        origin: 'direct',
        intentKey: input.operationId,
        purpose: 'direct',
        to: input.to,
        templateKey: input.template,
        recoveryId: null,
        recipientUserId: account?.id ?? null,
        expectedEpoch: account?.tokenVersion ?? null,
        expiresAt: new Date(Date.now() + 86_400_000),
        suppressed: blocked,
        requestDigest: inputDigest,
        requestKeyId: vault.activeKeyId,
      },
      { vault, bytes },
    );
    if (!result.created) {
      const [old] = await tx
        .select({ keyId: mail.requestKeyId, digest: mail.requestDigest })
        .from(mail)
        .where(eq(mail.id, result.id));
      if (!old?.keyId || !vault.hasKey(old.keyId)) throw new ConflictException('delivery.idempotency_unavailable');
      if (vault.fingerprint(old.keyId, input.operationId, normalized) !== old.digest)
        throw new ConflictException('delivery.intent_conflict');
    }
    return result.id;
  } finally {
    bytes.fill(0);
  }
}

@Injectable()
export class MailSubmissionDrizzle extends MailSubmission {
  constructor(
    @Inject(DRIZZLE_CONNECTION) private readonly db: NodePgDatabase,
    private readonly vault: PayloadVault,
  ) {
    super();
  }
  submit(input: DirectMail): Promise<string> {
    return this.db.transaction((tx) => writeDirectMail(tx, this.vault, input));
  }
}
