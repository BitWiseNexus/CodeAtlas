-- CreateEnum
CREATE TYPE "analysis_type" AS ENUM ('architecture', 'findings_scan', 'onboarding', 'file_summaries', 'pr_analysis');

-- CreateEnum
CREATE TYPE "artifact_type" AS ENUM ('architecture_diagram', 'dependency_diagram', 'onboarding_doc', 'repo_overview', 'module_summary');

-- CreateEnum
CREATE TYPE "artifact_status" AS ENUM ('generating', 'ready', 'failed', 'stale');

-- CreateTable
CREATE TABLE "analysis_runs" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "requested_by" UUID,
    "type" "analysis_type" NOT NULL,
    "scope" JSONB,
    "status" "run_status" NOT NULL DEFAULT 'queued',
    "progress_done" INTEGER NOT NULL DEFAULT 0,
    "progress_total" INTEGER NOT NULL DEFAULT 0,
    "commit_sha" TEXT,
    "error_code" TEXT,
    "error_message" TEXT,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "analysis_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_artifacts" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "analysis_run_id" UUID,
    "type" "artifact_type" NOT NULL,
    "scope_key" TEXT NOT NULL DEFAULT '',
    "title" TEXT NOT NULL,
    "format" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "data" JSONB,
    "status" "artifact_status" NOT NULL,
    "commit_sha" TEXT,
    "input_hash" TEXT,
    "model" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ai_artifacts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "analysis_runs_repository_id_type_created_at_idx" ON "analysis_runs"("repository_id", "type", "created_at" DESC);

-- CreateIndex
CREATE INDEX "ai_artifacts_analysis_run_id_idx" ON "ai_artifacts"("analysis_run_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_artifacts_repository_id_type_scope_key_key" ON "ai_artifacts"("repository_id", "type", "scope_key");

-- AddForeignKey
ALTER TABLE "analysis_runs" ADD CONSTRAINT "analysis_runs_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "analysis_runs" ADD CONSTRAINT "analysis_runs_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_artifacts" ADD CONSTRAINT "ai_artifacts_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_artifacts" ADD CONSTRAINT "ai_artifacts_analysis_run_id_fkey" FOREIGN KEY ("analysis_run_id") REFERENCES "analysis_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Written by hand: Prisma cannot express a partial unique index. At most one analysis of
-- each type per repository may be queued or running; a second start finds the first
-- through this index and hands it back.
CREATE UNIQUE INDEX "analysis_runs_one_active_per_repository_type" ON "analysis_runs"("repository_id", "type") WHERE "status" IN ('queued', 'running');
