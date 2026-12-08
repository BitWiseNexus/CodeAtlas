-- CreateEnum
CREATE TYPE "webhook_status" AS ENUM ('received', 'processed', 'ignored', 'failed');

-- AlterTable
ALTER TABLE "repositories" ADD COLUMN     "access_revoked_at" TIMESTAMPTZ(3);

-- Hand-written: repositories revoked before this column existed start their seven-day
-- grace period now, rather than being purged at once.
UPDATE "repositories" SET "access_revoked_at" = CURRENT_TIMESTAMP WHERE "status" = 'access_revoked';

-- CreateTable
CREATE TABLE "webhook_deliveries" (
    "id" UUID NOT NULL,
    "delivery_id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "action" TEXT,
    "installation_id" BIGINT,
    "github_repo_id" BIGINT,
    "status" "webhook_status" NOT NULL,
    "error_message" TEXT,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "webhook_deliveries_delivery_id_key" ON "webhook_deliveries"("delivery_id");

-- CreateIndex
CREATE INDEX "webhook_deliveries_github_repo_id_received_at_idx" ON "webhook_deliveries"("github_repo_id", "received_at");

-- CreateIndex
CREATE INDEX "webhook_deliveries_received_at_idx" ON "webhook_deliveries"("received_at");
