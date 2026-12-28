import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { EmailTemplateError, type EmailTemplateVariables } from '../../application/ports/email-template-renderer';
import { MailTemplateType } from '../../domain/enums/mail-template-type.enum';
import { operatorLogin, OperatorError } from '../operator';
import { prepareEmailTemplate } from './handlebars-email-template.renderer';

const samples: { [K in keyof EmailTemplateVariables]: EmailTemplateVariables[K][] } = {
  welcome: [{ userName: 'Sample', appName: 'App', loginUrl: 'https://example.test/', year: 2026 }],
  'reset-password': [
    { resetUrl: 'https://example.test/reset', expiryMinutes: 60 },
    { resetUrl: 'https://example.test/reset', expiryMinutes: 1440 },
  ],
  'magic-link-login': [{ loginUrl: 'https://example.test/login', expiryMinutes: 10 }],
  notification: [
    { title: 'Sample', content: 'Notice' },
    { title: 'Sample', message: 'Locked', lockedUntil: '2026-01-01T00:00:00.000Z' },
  ],
};

type CatalogRow = {
  name: MailTemplateType;
  active: boolean | null;
  deleted: boolean;
  content: string | null;
  oversized: boolean;
};

function samplesFor(name: MailTemplateType): unknown[] | undefined {
  return Object.hasOwn(samples, name) ? samples[name as keyof EmailTemplateVariables] : undefined;
}

async function inspectSource(name: MailTemplateType, row?: CatalogRow) {
  const fixtures = samplesFor(name);
  if (!row) return fixtures ? 'missing_required' : 'absent';
  if (row.deleted) return 'deleted';
  if (row.active === null) return 'ambiguous';
  if (!row.content && !row.oversized && (!row.active || !fixtures)) return row.active ? 'no_fallback' : 'inactive';
  try {
    if (row.oversized) throw new EmailTemplateError('unsafe_template');
    const render = await prepareEmailTemplate(name, row.content, !fixtures);
    for (const fixture of fixtures ?? []) {
      if (!render(fixture)) throw new EmailTemplateError('render_failed');
    }
    if (!row.active) return 'inactive';
    return row.content ? 'override' : 'fallback';
  } catch (error) {
    if (!(error instanceof EmailTemplateError)) throw error;
    if (!row.active) return error.code === 'unsupported_template_format' ? 'inactive_legacy' : 'inactive_invalid';
    return error.code;
  }
}

const compatible = {
  welcome: 'welcome',
  recovery_user: 'reset-password',
  recovery_admin: 'reset-password',
  notice_optional: 'notification',
  lock_alert: 'notification',
} as const;

// Evaluate one snapshot in the operator's own session. Never read recipients, subjects or payloads.
export async function checkMailTemplates(db: NodePgDatabase, serviceAccount: string, expectedActor: string) {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
      // Refuse a filtered inventory. This setting raises on applied RLS, it grants no access.
      await tx.execute(sql`SET LOCAL row_security = off`);
      await operatorLogin(tx, serviceAccount, expectedActor);
      const { rows } = await tx.execute<CatalogRow>(sql`
      SELECT name, "isActive" AS active, "deletedAt" IS NOT NULL AS deleted,
        CASE WHEN "deletedAt" IS NULL AND length(content) <= 262144 THEN content END AS content,
        COALESCE(length(content) > 262144, false) AS oversized
      FROM public.mail_template ORDER BY name`);
      const names = Object.values(MailTemplateType);
      if (rows.some((row) => !names.includes(row.name))) throw new OperatorError('delivery.unknown_template');
      const templates = await Promise.all(
        names.map(async (name) => ({
          name,
          status: await inspectSource(
            name,
            rows.find((row) => row.name === name),
          ),
        })),
      );
      const counts = {
        queued: 0,
        retry_wait: 0,
        preparing: 0,
        dispatching: 0,
        expired: 0,
        leased: 0,
        parked: 0,
        unavailable: 0,
        directReviewRequired: 0,
      };
      let blocked = templates.some(
        ({ status }) =>
          ![
            'absent',
            'inactive',
            'inactive_invalid',
            'inactive_legacy',
            'deleted',
            'no_fallback',
            'override',
            'fallback',
          ].includes(status),
      );
      const { rows: pending } = await tx.execute<{
        name: MailTemplateType | null;
        purpose: keyof typeof compatible | 'direct';
        magic: boolean;
        state: 'queued' | 'retry_wait' | 'preparing' | 'dispatching';
        expired: boolean;
        publication: string | null;
        total: number;
      }>(sql`
      SELECT m."templateKey" AS name, m.purpose, m.origin = 'magic_link' AS magic, m.state,
        m."expiresAt" <= CURRENT_TIMESTAMP AS expired, o.state AS publication, count(*)::int AS total
      FROM public.mail m
      LEFT JOIN public.delivery_outbox o ON o."mailId" = m.id AND o.cycle = m.cycle
      WHERE m.state IN ('queued', 'retry_wait', 'preparing', 'dispatching')
      GROUP BY 1, 2, 3, 4, 5, 6`);
      for (const { name, purpose, magic, state, expired, publication, total } of pending) {
        counts[state] += total;
        if (expired) counts.expired += total;
        if (publication === 'leased' || publication === 'parked') counts[publication] += total;
        if (state === 'preparing' || state === 'dispatching' || publication === 'leased') blocked = true;
        if (expired) continue;
        const source = templates.find((template) => template.name === name)?.status;
        const matchesPurpose =
          purpose === 'direct'
            ? magic
              ? name === 'magic-link-login'
              : name !== 'magic-link-login' && name !== 'reset-password'
            : !magic && compatible[purpose] === name;
        if (
          !matchesPurpose ||
          (source !== 'fallback' && source !== 'override') ||
          !publication ||
          !['ready', 'published', 'leased', 'parked', 'consumed'].includes(publication) ||
          (publication === 'consumed' && (state === 'queued' || state === 'retry_wait'))
        )
          counts.unavailable += total;
        // A producer could have used a different override even if the current source is a fallback.
        if (purpose === 'direct' && !magic && (source === 'override' || source === 'fallback'))
          counts.directReviewRequired += total;
      }
      return {
        ok: !blocked && !counts.parked && !counts.unavailable && !counts.directReviewRequired,
        templates,
        counts,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
