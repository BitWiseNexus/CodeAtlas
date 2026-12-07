-- CreateEnum
CREATE TYPE "symbol_kind" AS ENUM ('function', 'method', 'class', 'interface', 'type_alias', 'enum', 'variable', 'module');

-- CreateEnum
CREATE TYPE "chunk_type" AS ENUM ('function', 'method', 'class', 'class_header', 'module_preamble', 'block', 'doc', 'text');

-- CreateTable
CREATE TABLE "symbols" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "file_id" UUID NOT NULL,
    "parent_symbol_id" UUID,
    "name" TEXT NOT NULL,
    "qualified_name" TEXT NOT NULL,
    "kind" "symbol_kind" NOT NULL,
    "signature" TEXT,
    "docstring" TEXT,
    "start_line" INTEGER NOT NULL,
    "end_line" INTEGER NOT NULL,
    "is_exported" BOOLEAN NOT NULL,

    CONSTRAINT "symbols_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "code_chunks" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "file_id" UUID NOT NULL,
    "symbol_id" UUID,
    "chunk_type" "chunk_type" NOT NULL,
    "content" TEXT NOT NULL,
    "context_header" TEXT NOT NULL,
    "start_line" INTEGER NOT NULL,
    "end_line" INTEGER NOT NULL,
    "token_estimate" INTEGER NOT NULL,
    "content_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "code_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "symbols_file_id_idx" ON "symbols"("file_id");

-- CreateIndex
CREATE INDEX "symbols_repository_id_name_idx" ON "symbols"("repository_id", "name");

-- CreateIndex
CREATE INDEX "symbols_name_idx" ON "symbols" USING GIN ("name" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "symbols_parent_symbol_id_idx" ON "symbols"("parent_symbol_id");

-- CreateIndex
CREATE INDEX "code_chunks_file_id_start_line_idx" ON "code_chunks"("file_id", "start_line");

-- CreateIndex
CREATE INDEX "code_chunks_repository_id_content_hash_idx" ON "code_chunks"("repository_id", "content_hash");

-- CreateIndex
CREATE INDEX "code_chunks_symbol_id_idx" ON "code_chunks"("symbol_id");

-- AddForeignKey
ALTER TABLE "symbols" ADD CONSTRAINT "symbols_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "symbols" ADD CONSTRAINT "symbols_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "symbols" ADD CONSTRAINT "symbols_parent_symbol_id_fkey" FOREIGN KEY ("parent_symbol_id") REFERENCES "symbols"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_chunks" ADD CONSTRAINT "code_chunks_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_chunks" ADD CONSTRAINT "code_chunks_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_chunks" ADD CONSTRAINT "code_chunks_symbol_id_fkey" FOREIGN KEY ("symbol_id") REFERENCES "symbols"("id") ON DELETE SET NULL ON UPDATE CASCADE;
