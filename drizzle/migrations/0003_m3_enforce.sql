DO $m3$ BEGIN IF NOT EXISTS (SELECT 1 FROM drizzle.__m3_upgrade WHERE id AND phase='ready') THEN RAISE EXCEPTION 'M3_CONVERSION_REQUIRED'; END IF; END $m3$;
--> statement-breakpoint
ALTER TABLE "mail" ALTER COLUMN "origin" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "mail" ALTER COLUMN "purpose" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "mail" ALTER COLUMN "state" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "mail" ALTER COLUMN "expiresAt" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "notification" ALTER COLUMN "state" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "captcha_config" ALTER COLUMN "state" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "captcha_config" ALTER COLUMN "pepperId" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "captcha_asset" ALTER COLUMN "identityVersion" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "captcha_asset" ALTER COLUMN "state" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "drizzle"."__drizzle_migrations" ALTER COLUMN "created_at" SET NOT NULL;
--> statement-breakpoint
CREATE INDEX "IDX_auth_session_expiry_id" ON "auth_session" USING btree ("expiresAt","id");
--> statement-breakpoint
CREATE INDEX "IDX_refresh_user_all" ON "refresh" USING btree ("userId");
--> statement-breakpoint
CREATE INDEX "IDX_refresh_family_all" ON "refresh" USING btree ("sessionId","userId");
--> statement-breakpoint
CREATE INDEX "IDX_refresh_expiry_id" ON "refresh" USING btree ("expiresAt","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_mail_intent" ON "mail" USING btree ("origin","intentKey") WHERE "mail"."origin" <> 'legacy';
--> statement-breakpoint
CREATE INDEX "IDX_mail_attempt_deadline" ON "mail" USING btree ("deadlineAt","id") WHERE "mail"."state" in ('preparing','dispatching');
--> statement-breakpoint
CREATE INDEX "IDX_mail_unsent_expiry" ON "mail" USING btree ("expiresAt","id") WHERE "mail"."state" in ('queued','retry_wait','preparing');
--> statement-breakpoint
CREATE INDEX "IDX_mail_terminal_date" ON "mail" USING btree ("terminalAt","id") WHERE "mail"."terminalAt" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_captcha_config_active" ON "captcha_config" USING btree ("templateId") WHERE "captcha_config"."state" = 'active';
--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_captcha_v2_key" ON "captcha_asset" USING btree ("storageKey") WHERE "captcha_asset"."identityVersion" = 'v2';
--> statement-breakpoint
CREATE INDEX "IDX_captcha_version_stock" ON "captcha_asset" USING btree ("configId","difficulty","expiresAt","id") WHERE "captcha_asset"."state" = 'available';
--> statement-breakpoint
CREATE INDEX "IDX_captcha_asset_gc" ON "captcha_asset" USING btree ("gcDueAt","id") WHERE "captcha_asset"."state" in ('abandoned','gc_pending','expired','used','archived');
--> statement-breakpoint
ALTER TABLE "user_role" ADD CONSTRAINT "user_role_systemKey_unique" UNIQUE("systemKey");
--> statement-breakpoint
ALTER TABLE "role_permission" ADD CONSTRAINT "role_permission_systemKey_unique" UNIQUE("systemKey");
--> statement-breakpoint
ALTER TABLE "role_permission" ADD CONSTRAINT "UQ_permission_role_action_subject" UNIQUE("roleType","action","subject");
--> statement-breakpoint
ALTER TABLE "mail" ADD CONSTRAINT "UQ_mail_notification" UNIQUE("notificationId");
--> statement-breakpoint
ALTER TABLE "mail" ADD CONSTRAINT "UQ_mail_recovery" UNIQUE("recoveryId");
--> statement-breakpoint
ALTER TABLE "mail_template" ADD CONSTRAINT "mail_template_systemKey_unique" UNIQUE("systemKey");
--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "UQ_notification_operation_channel" UNIQUE("operationId","channel");
--> statement-breakpoint
ALTER TABLE "notification_template" ADD CONSTRAINT "notification_template_systemKey_unique" UNIQUE("systemKey");
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD CONSTRAINT "UQ_captcha_candidate_generation" UNIQUE("slotId","generation");
--> statement-breakpoint
ALTER TABLE "drizzle"."__drizzle_migrations" ADD CONSTRAINT "UQ_template_migration_when" UNIQUE("created_at");
--> statement-breakpoint
ALTER TABLE "mail" ADD CONSTRAINT "CK_mail_state" CHECK ("mail"."state" in ('queued','preparing','dispatching','retry_wait','smtp_accepted','smtp_partial','outcome_unknown','failed_permanent','failed_exhausted','suppressed','expired','legacy_reported','legacy_hold'));
--> statement-breakpoint
ALTER TABLE "mail" ADD CONSTRAINT "CK_mail_purpose" CHECK ("mail"."purpose" in ('welcome','notice_optional','lock_alert','recovery_user','recovery_admin','direct','legacy'));
--> statement-breakpoint
ALTER TABLE "mail" ADD CONSTRAINT "CK_mail_fence" CHECK (("mail"."state" in ('preparing','dispatching')) = ("mail"."workerIncarnation" is not null) and ("mail"."state" in ('preparing','dispatching')) = ("mail"."deadlineAt" is not null));
--> statement-breakpoint
ALTER TABLE "mail" ADD CONSTRAINT "CK_mail_terminal" CHECK (("mail"."state" not in ('queued','preparing','dispatching','retry_wait')) = ("mail"."terminalAt" is not null));
--> statement-breakpoint
ALTER TABLE "mail" ADD CONSTRAINT "CK_mail_identity" CHECK (("mail"."origin" = 'legacy' and "mail"."purpose" = 'legacy' and "mail"."state" in ('legacy_reported','legacy_hold')) or ("mail"."origin" <> 'legacy' and "mail"."purpose" <> 'legacy' and "mail"."intentKey" is not null and "mail"."cycle" >= 1));
--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "CK_notification_state" CHECK ("notification"."state" in ('visible','linked','suppressed','legacy_reported','legacy_hold') and "notification"."policyClass" = 'optional');
--> statement-breakpoint
ALTER TABLE "captcha_config" ADD CONSTRAINT "CK_captcha_config_state" CHECK ("captcha_config"."state" in ('draft','preparing','ready','active','retired','failed'));
--> statement-breakpoint
ALTER TABLE "captcha_config" ADD CONSTRAINT "CK_captcha_config_failure_time" CHECK (("captcha_config"."state" = 'failed') = ("captcha_config"."failedAt" is not null));
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD CONSTRAINT "CK_captcha_asset_state" CHECK ("captcha_asset"."state" in ('staging','available','reserved','used','expired','archived','abandoned','gc_pending'));
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD CONSTRAINT "CK_captcha_asset_identity" CHECK ("captcha_asset"."identityVersion" in ('legacy','v2') and ("captcha_asset"."identityVersion" <> 'v2' or ("captcha_asset"."maxUses" = 1 and "captcha_asset"."contentSHA256" is not null and "captcha_asset"."contentSHA256" ~ '^[0-9a-f]{64}$')));
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD CONSTRAINT "CK_captcha_generations" CHECK ("captcha_asset"."generation" >= 0 and "captcha_asset"."gcGeneration" >= 0);
