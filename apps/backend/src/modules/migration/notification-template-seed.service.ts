import { Injectable } from '@nestjs/common';
import { eq, or } from 'drizzle-orm';
import { mailTemplate, notificationTemplate } from '@/common/drizzle/schema';
import { NotificationTemplateType } from '@/modules/notification/domain/enums';
import { mailTemplateDefaults } from '@/modules/mail/infrastructure/services/template-seed.service';
import type { SeedTransaction } from './seed-transaction';

const defaults: Record<NotificationTemplateType, { subject: string; content: string }> = {
  [NotificationTemplateType.WELCOME]: {
    subject: 'Welcome to the platform!',
    content: 'Hello {userName}! Welcome to our platform.',
  },
  [NotificationTemplateType.PASSWORD_CHANGED]: {
    subject: 'Your password has been changed',
    content: 'Hello {userName}, your password was successfully changed on {date}.',
  },
  [NotificationTemplateType.PROFILE_UPDATED]: {
    subject: 'Profile updated successfully',
    content: 'Hello {userName}, your profile information has been updated successfully.',
  },
  [NotificationTemplateType.SYSTEM_MAINTENANCE]: {
    subject: 'Scheduled system maintenance',
    content: 'Scheduled maintenance on {date}. Expected downtime: {duration}.',
  },
  [NotificationTemplateType.SYSTEM]: { subject: 'System notification', content: '{content}' },
  [NotificationTemplateType.FEATURE_ANNOUNCEMENT]: {
    subject: 'New feature available: {featureName}',
    content: '{description}',
  },
  [NotificationTemplateType.NEW_LOGIN]: {
    subject: 'New login to your account',
    content: 'New login detected on {date} from {location}. Device: {device}.',
  },
  [NotificationTemplateType.SECURITY_ALERT]: { subject: 'Security alert', content: '{details}' },
};
export const notificationDefaults = Object.values(NotificationTemplateType).map((name) => ({
  name,
  ...defaults[name],
  introducedIn: 1,
}));

@Injectable()
export class NotificationTemplateSeedService {
  async apply(tx: SeedTransaction, previousVersion: number): Promise<void> {
    for (const { name, subject, introducedIn } of mailTemplateDefaults) {
      if (introducedIn <= previousVersion) continue;
      const systemKey = 'mail.' + name;
      await tx.insert(mailTemplate).values({ name, subject, systemKey, isActive: true }).onConflictDoNothing();
      const matches = await tx
        .select({ systemKey: mailTemplate.systemKey })
        .from(mailTemplate)
        .where(or(eq(mailTemplate.name, name), eq(mailTemplate.systemKey, systemKey)));
      this.assertIdentity(matches, systemKey);
    }
    for (const { name, subject, content, introducedIn } of notificationDefaults) {
      if (introducedIn <= previousVersion) continue;
      const systemKey = 'notification.' + name;
      await tx
        .insert(notificationTemplate)
        .values({ name, subject, content, systemKey, isActive: true })
        .onConflictDoNothing();
      const matches = await tx
        .select({ systemKey: notificationTemplate.systemKey })
        .from(notificationTemplate)
        .where(or(eq(notificationTemplate.name, name), eq(notificationTemplate.systemKey, systemKey)));
      this.assertIdentity(matches, systemKey);
    }
  }

  private assertIdentity(rows: { systemKey: string | null }[], key: string): void {
    if (rows.length !== 1 || (rows[0].systemKey !== null && rows[0].systemKey !== key)) {
      throw new Error('SEED_TEMPLATE_IDENTITY_CONFLICT');
    }
  }
}
