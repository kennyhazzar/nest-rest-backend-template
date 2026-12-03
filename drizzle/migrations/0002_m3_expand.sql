CREATE SCHEMA IF NOT EXISTS "drizzle";

--> statement-breakpoint
CREATE SEQUENCE "public"."mail_payload_nonce_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;
--> statement-breakpoint
CREATE TABLE "template_seed_state" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"mode" text NOT NULL,
	"catalogVersion" integer DEFAULT 0 NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "CK_seed_singleton" CHECK ("template_seed_state"."id"),
	CONSTRAINT "CK_seed_mode" CHECK ("template_seed_state"."mode" in ('fresh_pending','existing','initialized')),
	CONSTRAINT "CK_seed_version" CHECK ("template_seed_state"."catalogVersion" >= 0)
);

--> statement-breakpoint
CREATE TABLE "mail_attempt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mailId" uuid NOT NULL,
	"cycle" integer NOT NULL,
	"workerIncarnation" uuid NOT NULL,
	"preparingAt" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatchStartedAt" timestamp with time zone,
	"finishedAt" timestamp with time zone,
	"outcome" varchar(64),
	"reasonCode" varchar(64),
	"acceptedCount" integer,
	"rejectedCount" integer,
	CONSTRAINT "UQ_mail_attempt_cycle" UNIQUE("mailId","cycle"),
	CONSTRAINT "CK_mail_attempt_counts" CHECK ("mail_attempt"."cycle" >= 1 and coalesce("mail_attempt"."acceptedCount",0) >= 0 and coalesce("mail_attempt"."rejectedCount",0) >= 0)
);

--> statement-breakpoint
CREATE TABLE "mail_payload" (
	"mailId" uuid PRIMARY KEY NOT NULL,
	"format" integer DEFAULT 1 NOT NULL,
	"keyId" varchar(64) NOT NULL,
	"nonce" "bytea" NOT NULL,
	"tag" "bytea" NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	CONSTRAINT "CK_mail_payload_shape" CHECK ("mail_payload"."format" = 1 and octet_length("mail_payload"."nonce") = 12 and octet_length("mail_payload"."tag") = 16 and octet_length("mail_payload"."ciphertext") between 1 and 32768)
);

--> statement-breakpoint
CREATE TABLE "delivery_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"eventType" text DEFAULT 'mail.submit' NOT NULL,
	"schemaVersion" integer DEFAULT 1 NOT NULL,
	"mailId" uuid NOT NULL,
	"cycle" integer NOT NULL,
	"state" text DEFAULT 'ready' NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"owner" uuid,
	"leaseUntil" timestamp with time zone,
	"publishCount" integer DEFAULT 0 NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"nextCheckAt" timestamp with time zone DEFAULT now() NOT NULL,
	"publishedAt" timestamp with time zone,
	"closedAt" timestamp with time zone,
	"reasonCode" varchar(64),
	CONSTRAINT "UQ_delivery_outbox_cycle" UNIQUE("mailId","cycle"),
	CONSTRAINT "CK_outbox_protocol" CHECK ("delivery_outbox"."eventType" = 'mail.submit' and "delivery_outbox"."schemaVersion" = 1 and "delivery_outbox"."cycle" >= 1 and "delivery_outbox"."generation" >= 0 and "delivery_outbox"."publishCount" >= 0),
	CONSTRAINT "CK_outbox_state" CHECK ("delivery_outbox"."state" in ('ready','leased','published','consumed','parked','closed')),
	CONSTRAINT "CK_outbox_owner" CHECK (("delivery_outbox"."state" = 'leased') = ("delivery_outbox"."owner" is not null) and ("delivery_outbox"."state" = 'leased') = ("delivery_outbox"."leaseUntil" is not null))
);

--> statement-breakpoint
CREATE TABLE "mail_operator_action" (
	"requestId" uuid PRIMARY KEY NOT NULL,
	"mailRef" uuid NOT NULL,
	"replacementMailRef" uuid,
	"expectedCycle" integer NOT NULL,
	"actorId" text NOT NULL,
	"requestKeyId" varchar(64) NOT NULL,
	"requestDigest" text NOT NULL,
	"action" text NOT NULL,
	"reason" varchar(64) NOT NULL,
	"evidenceRef" uuid,
	"duplicateRiskAcknowledged" boolean DEFAULT false NOT NULL,
	"decidedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "CK_mail_operator_action" CHECK ("mail_operator_action"."action" in ('rearm_publication','close_case','replace_proven_unsent') and "mail_operator_action"."expectedCycle" >= 0 and ("mail_operator_action"."action" <> 'replace_proven_unsent' or ("mail_operator_action"."duplicateRiskAcknowledged" and "mail_operator_action"."evidenceRef" is not null)))
);

--> statement-breakpoint
CREATE TABLE "captcha_build_slot" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"configId" uuid NOT NULL,
	"batchId" uuid NOT NULL,
	"batchSize" integer DEFAULT 1 NOT NULL,
	"retryFailed" boolean DEFAULT false NOT NULL,
	"ordinal" integer NOT NULL,
	"difficulty" "captcha_difficulty" NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"owner" uuid,
	"leaseUntil" timestamp with time zone,
	"nextCheckAt" timestamp with time zone DEFAULT now() NOT NULL,
	"attemptCount" integer DEFAULT 0 NOT NULL,
	"winnerAssetId" uuid,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"finishedAt" timestamp with time zone,
	"reasonCode" varchar(64),
	CONSTRAINT "UQ_captcha_slot_ordinal" UNIQUE("batchId","ordinal"),
	CONSTRAINT "CK_captcha_slot_batch_size" CHECK ("captcha_build_slot"."batchSize" between 1 and 500 and "captcha_build_slot"."ordinal" < "captcha_build_slot"."batchSize"),
	CONSTRAINT "UQ_captcha_slot_winner" UNIQUE("winnerAssetId"),
	CONSTRAINT "CK_captcha_slot_state" CHECK ("captcha_build_slot"."state" in ('pending','claimed','done','failed','cancelled') and "captcha_build_slot"."ordinal" >= 0 and "captcha_build_slot"."attemptCount" >= 0 and "captcha_build_slot"."generation" >= 0),
	CONSTRAINT "CK_captcha_slot_owner" CHECK (("captcha_build_slot"."state" = 'claimed') = ("captcha_build_slot"."owner" is not null) and ("captcha_build_slot"."state" = 'claimed') = ("captcha_build_slot"."leaseUntil" is not null))
);

--> statement-breakpoint
CREATE TABLE "captcha_gc_cursor" (
	"namespace" text PRIMARY KEY NOT NULL,
	"ownerId" uuid DEFAULT gen_random_uuid() NOT NULL,
	"keyMarker" text,
	"versionMarker" text,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);

--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
	"id" serial PRIMARY KEY NOT NULL,
	"hash" text NOT NULL,
	"created_at" bigint
);

--> statement-breakpoint
CREATE TABLE "drizzle"."__m3_upgrade" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"cutoverAt" timestamp with time zone DEFAULT now() NOT NULL,
	"phase" text DEFAULT 'converting' NOT NULL,
	CONSTRAINT "CK_m3_upgrade_singleton" CHECK ("drizzle"."__m3_upgrade"."id"),
	CONSTRAINT "CK_m3_upgrade_phase" CHECK ("drizzle"."__m3_upgrade"."phase" in ('converting','ready'))
);

--> statement-breakpoint
ALTER TABLE "mail" DROP CONSTRAINT "mail_templateId_mail_template_id_fk";

--> statement-breakpoint
ALTER TABLE "mail" ALTER COLUMN "subject" SET DEFAULT '';
--> statement-breakpoint
ALTER TABLE "mail" ALTER COLUMN "templateId" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "mail" ALTER COLUMN "variables" SET DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE "role_permission" ADD COLUMN "systemKey" text;
--> statement-breakpoint
ALTER TABLE "user_role" ADD COLUMN "systemKey" text;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "origin" text;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "intentKey" text;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "requestKeyId" varchar(64);
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "requestDigest" text;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "purpose" text;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "templateKey" "MailTemplateType";
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "recipientUserId" uuid;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "notificationId" uuid;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "recoveryId" uuid;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "expectedEpoch" integer;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "lockEpisodeUntil" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "state" text;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "cycle" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "expiresAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "deadlineAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "workerIncarnation" uuid;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "terminalAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "mail" ADD COLUMN "reasonCode" varchar(64);
--> statement-breakpoint
ALTER TABLE "mail_template" ADD COLUMN "systemKey" text;
--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "operationId" uuid;
--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "policyClass" text DEFAULT 'optional' NOT NULL;
--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "state" text;
--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "terminalAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "notification_template" ADD COLUMN "systemKey" text;
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD COLUMN "identityVersion" text;
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD COLUMN "state" text;
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD COLUMN "slotId" uuid;
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD COLUMN "generation" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD COLUMN "contentSHA256" text;
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD COLUMN "objectVersionId" text;
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD COLUMN "gcDueAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD COLUMN "gcGeneration" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "captcha_config" ADD COLUMN "state" text;
--> statement-breakpoint
ALTER TABLE "captcha_config" ADD COLUMN "pepperId" varchar(64);
--> statement-breakpoint
ALTER TABLE "captcha_config" ADD COLUMN "retiredAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "captcha_config" ADD COLUMN "failedAt" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "mail_attempt" ADD CONSTRAINT "mail_attempt_mailId_mail_id_fk" FOREIGN KEY ("mailId") REFERENCES "public"."mail"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "mail_payload" ADD CONSTRAINT "mail_payload_mailId_mail_id_fk" FOREIGN KEY ("mailId") REFERENCES "public"."mail"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "delivery_outbox" ADD CONSTRAINT "delivery_outbox_mailId_mail_id_fk" FOREIGN KEY ("mailId") REFERENCES "public"."mail"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "captcha_build_slot" ADD CONSTRAINT "captcha_build_slot_configId_captcha_config_id_fk" FOREIGN KEY ("configId") REFERENCES "public"."captcha_config"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "captcha_build_slot" ADD CONSTRAINT "captcha_build_slot_winnerAssetId_captcha_asset_id_fk" FOREIGN KEY ("winnerAssetId") REFERENCES "public"."captcha_asset"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "IDX_mail_attempt_finished" ON "mail_attempt" USING btree ("finishedAt","id") WHERE "mail_attempt"."finishedAt" is not null;
--> statement-breakpoint
CREATE INDEX "IDX_mail_payload_expiry" ON "mail_payload" USING btree ("expiresAt","mailId");
--> statement-breakpoint
CREATE INDEX "IDX_delivery_outbox_due" ON "delivery_outbox" USING btree ("nextCheckAt","id") WHERE "delivery_outbox"."state" in ('ready','leased','published');
--> statement-breakpoint
CREATE INDEX "IDX_delivery_outbox_closed" ON "delivery_outbox" USING btree ("closedAt","id") WHERE "delivery_outbox"."state" in ('consumed','closed');
--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_mail_operator_replacement" ON "mail_operator_action" USING btree ("mailRef","expectedCycle") WHERE "mail_operator_action"."action" = 'replace_proven_unsent';
--> statement-breakpoint
CREATE INDEX "IDX_mail_operator_date" ON "mail_operator_action" USING btree ("decidedAt","requestId");
--> statement-breakpoint
CREATE INDEX "IDX_captcha_slot_due" ON "captcha_build_slot" USING btree ("nextCheckAt","id") WHERE "captcha_build_slot"."state" in ('pending','claimed');
--> statement-breakpoint
CREATE INDEX "IDX_captcha_slot_stock" ON "captcha_build_slot" USING btree ("configId","difficulty","state");
--> statement-breakpoint
ALTER TABLE "mail" ADD CONSTRAINT "mail_recipientUserId_user_id_fk" FOREIGN KEY ("recipientUserId") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "mail" ADD CONSTRAINT "mail_notificationId_notification_id_fk" FOREIGN KEY ("notificationId") REFERENCES "public"."notification"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "mail" ADD CONSTRAINT "mail_recoveryId_password_reset_token_id_fk" FOREIGN KEY ("recoveryId") REFERENCES "public"."password_reset_token"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "mail" ADD CONSTRAINT "mail_templateId_mail_template_id_fk" FOREIGN KEY ("templateId") REFERENCES "public"."mail_template"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "captcha_asset" ADD CONSTRAINT "captcha_asset_slotId_captcha_build_slot_id_fk" FOREIGN KEY ("slotId") REFERENCES "public"."captcha_build_slot"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
INSERT INTO drizzle.__m3_upgrade (id) VALUES (true);
--> statement-breakpoint
INSERT INTO public.template_seed_state (id, mode, "catalogVersion") VALUES (true, CASE WHEN current_setting('m3.fresh_install', true) = 'on' THEN 'fresh_pending' ELSE 'existing' END, 0);
