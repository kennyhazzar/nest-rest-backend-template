-- Maintenance cutover: stop both application writers before applying this migration.
-- All historical rows remain; legacy credentials are intentionally invalidated.
BEGIN;
--> statement-breakpoint
LOCK TABLE "user", "refresh", "password_reset_token", "magic_link_token" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "refresh" GROUP BY "refreshToken" HAVING count(*) > 1) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'AUTH_MIGRATION_DUPLICATE_REFRESH';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "auth_session" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "userId" uuid NOT NULL,
  "tokenVersion" integer NOT NULL,
  "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
  "expiresAt" timestamp with time zone NOT NULL,
  "revokedAt" timestamp with time zone,
  CONSTRAINT "UQ_auth_session_id_user" UNIQUE("id", "userId"),
  CONSTRAINT "CK_auth_session_epoch" CHECK ("tokenVersion" >= 1),
  CONSTRAINT "CK_auth_session_expiry" CHECK ("expiresAt" > "createdAt"),
  CONSTRAINT "auth_session_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX "IDX_auth_session_user" ON "auth_session" ("userId");
--> statement-breakpoint
ALTER TABLE "refresh" RENAME COLUMN "refreshToken" TO "tokenDigest";
--> statement-breakpoint
ALTER TABLE "refresh" ADD COLUMN "sessionId" uuid;
--> statement-breakpoint
ALTER TABLE "refresh" ADD COLUMN "consumedAt" timestamp with time zone;
--> statement-breakpoint
INSERT INTO "auth_session" ("id", "userId", "tokenVersion", "createdAt", "expiresAt", "revokedAt")
SELECT r."id", r."userId", u."tokenVersion",
  LEAST(r."createdAt", r."expiresAt" - interval '1 microsecond'), r."expiresAt", now()
FROM "refresh" r JOIN "user" u ON u."id" = r."userId";
--> statement-breakpoint
UPDATE "refresh" SET "tokenDigest" = encode(sha256(convert_to("tokenDigest", 'UTF8')), 'hex'),
  "sessionId" = "id", "isRevoked" = true;
--> statement-breakpoint
ALTER TABLE "refresh" ALTER COLUMN "sessionId" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "refresh" ALTER COLUMN "isRevoked" SET DEFAULT false;
--> statement-breakpoint
ALTER TABLE "refresh" ADD CONSTRAINT "FK_refresh_session_user"
  FOREIGN KEY ("sessionId", "userId") REFERENCES "auth_session"("id", "userId") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "refresh" ADD CONSTRAINT "CK_refresh_digest" CHECK ("tokenDigest" ~ '^[0-9a-f]{64}$');
--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_refresh_digest" ON "refresh" ("tokenDigest");
--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_refresh_live_session" ON "refresh" ("sessionId")
  WHERE "consumedAt" IS NULL AND "isRevoked" = false AND "deletedAt" IS NULL;
--> statement-breakpoint
ALTER TABLE "password_reset_token" RENAME COLUMN "token" TO "tokenDigest";
--> statement-breakpoint
ALTER TABLE "password_reset_token" RENAME CONSTRAINT "password_reset_token_token_unique"
  TO "password_reset_token_tokenDigest_unique";
--> statement-breakpoint
ALTER TABLE "password_reset_token" ADD COLUMN "tokenVersion" integer;
--> statement-breakpoint
ALTER TABLE "password_reset_token" ADD COLUMN "revokedAt" timestamp with time zone;
--> statement-breakpoint
UPDATE "password_reset_token" r SET "tokenDigest" = encode(sha256(convert_to(r."tokenDigest", 'UTF8')), 'hex'),
  "tokenVersion" = u."tokenVersion", "isUsed" = true, "revokedAt" = now()
FROM "user" u WHERE u."id" = r."userId";
--> statement-breakpoint
ALTER TABLE "password_reset_token" ALTER COLUMN "tokenVersion" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "password_reset_token" ADD CONSTRAINT "CK_prt_digest" CHECK ("tokenDigest" ~ '^[0-9a-f]{64}$');
--> statement-breakpoint
ALTER TABLE "password_reset_token" ADD CONSTRAINT "CK_prt_epoch" CHECK ("tokenVersion" >= 1);
--> statement-breakpoint
ALTER TABLE "magic_link_token" RENAME COLUMN "token" TO "tokenDigest";
--> statement-breakpoint
ALTER TABLE "magic_link_token" RENAME CONSTRAINT "magic_link_token_token_unique"
  TO "magic_link_token_tokenDigest_unique";
--> statement-breakpoint
UPDATE "magic_link_token" SET "tokenDigest" = encode(sha256(convert_to("tokenDigest", 'UTF8')), 'hex'),
  "isUsed" = true;
--> statement-breakpoint
ALTER TABLE "magic_link_token" ADD CONSTRAINT "CK_magic_digest" CHECK ("tokenDigest" ~ '^[0-9a-f]{64}$');
--> statement-breakpoint
UPDATE "user" SET "tokenVersion" = "tokenVersion" + 1;
--> statement-breakpoint
CREATE TABLE "captcha_proof" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "challengeId" uuid NOT NULL,
  "tokenDigest" text NOT NULL,
  "context" "captcha_challenge_context" NOT NULL,
  "subjectHash" text NOT NULL,
  "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
  "expiresAt" timestamp with time zone NOT NULL,
  "consumedAt" timestamp with time zone,
  CONSTRAINT "CK_captcha_proof_digest" CHECK ("tokenDigest" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CK_captcha_proof_subject" CHECK ("subjectHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "captcha_proof_challengeId_captcha_challenge_id_fk"
    FOREIGN KEY ("challengeId") REFERENCES "captcha_challenge"("id") ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_captcha_proof_challenge" ON "captcha_proof" ("challengeId");
--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_captcha_proof_digest" ON "captcha_proof" ("tokenDigest");
--> statement-breakpoint
COMMIT;
