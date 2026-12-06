-- CreateEnum
CREATE TYPE "index_run_type" AS ENUM ('full', 'incremental');

-- CreateEnum
CREATE TYPE "index_run_trigger" AS ENUM ('initial', 'manual', 'webhook', 'reconcile');

-- CreateEnum
CREATE TYPE "run_status" AS ENUM ('queued', 'running', 'completed', 'failed', 'cancelled');

-- CreateEnum
CREATE TYPE "index_stage" AS ENUM ('fetching', 'filtering', 'parsing', 'graph', 'embedding', 'finalizing');

-- CreateEnum
CREATE TYPE "parse_status" AS ENUM ('pending', 'parsed', 'fallback', 'skipped', 'error');

-- CreateTable
CREATE TABLE "index_runs" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "type" "index_run_type" NOT NULL,
    "trigger" "index_run_trigger" NOT NULL,
    "status" "run_status" NOT NULL DEFAULT 'queued',
    "stage" "index_stage",
    "base_commit_sha" TEXT,
    "head_commit_sha" TEXT,
    "files_total" INTEGER NOT NULL DEFAULT 0,
    "files_processed" INTEGER NOT NULL DEFAULT 0,
    "files_changed" INTEGER NOT NULL DEFAULT 0,
    "chunks_total" INTEGER NOT NULL DEFAULT 0,
    "chunks_embedded" INTEGER NOT NULL DEFAULT 0,
    "error_code" TEXT,
    "error_message" TEXT,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "index_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "files" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "path" TEXT NOT NULL,
    "language" TEXT,
    "size_bytes" INTEGER NOT NULL,
    "line_count" INTEGER NOT NULL,
    "blob_sha" TEXT NOT NULL,
    "parse_status" "parse_status" NOT NULL,
    "skip_reason" TEXT,
    "summary" TEXT,
    "summary_input_hash" TEXT,
    "last_index_run_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "activity_events" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "user_id" UUID,
    "type" TEXT NOT NULL,
    "data" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "activity_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "index_runs_repository_id_created_at_idx" ON "index_runs"("repository_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "files_repository_id_language_idx" ON "files"("repository_id", "language");

-- CreateIndex
CREATE INDEX "files_last_index_run_id_idx" ON "files"("last_index_run_id");

-- CreateIndex
CREATE UNIQUE INDEX "files_repository_id_path_key" ON "files"("repository_id", "path");

-- CreateIndex
CREATE INDEX "activity_events_repository_id_created_at_idx" ON "activity_events"("repository_id", "created_at" DESC);

-- AddForeignKey
ALTER TABLE "index_runs" ADD CONSTRAINT "index_runs_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "files" ADD CONSTRAINT "files_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "files" ADD CONSTRAINT "files_last_index_run_id_fkey" FOREIGN KEY ("last_index_run_id") REFERENCES "index_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "activity_events" ADD CONSTRAINT "activity_events_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "activity_events" ADD CONSTRAINT "activity_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Hand-written: Prisma cannot express a partial index.
-- At most one run per repository may be queued or running. Starting a second one fails
-- on this index, which is how concurrent triggers are coalesced into the active run.
CREATE UNIQUE INDEX "index_runs_one_active_per_repository" ON "index_runs"("repository_id") WHERE "status" IN ('queued', 'running');
