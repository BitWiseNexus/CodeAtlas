-- CreateEnum
CREATE TYPE "dependency_kind" AS ENUM ('import', 'require', 'dynamic_import', 'reexport');

-- CreateEnum
CREATE TYPE "reference_kind" AS ENUM ('call', 'instantiate', 'extends', 'implements', 'type_ref');

-- CreateEnum
CREATE TYPE "reference_resolution" AS ENUM ('import_resolved', 'same_file', 'name_match', 'unresolved');

-- CreateTable
CREATE TABLE "file_dependencies" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "source_file_id" UUID NOT NULL,
    "target_file_id" UUID,
    "specifier" TEXT NOT NULL,
    "kind" "dependency_kind" NOT NULL,
    "is_external" BOOLEAN NOT NULL,
    "external_package" TEXT,
    "imported_names" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "line" INTEGER NOT NULL,

    CONSTRAINT "file_dependencies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "symbol_references" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "source_file_id" UUID NOT NULL,
    "source_symbol_id" UUID,
    "target_symbol_id" UUID,
    "target_name" TEXT NOT NULL,
    "kind" "reference_kind" NOT NULL,
    "resolution" "reference_resolution" NOT NULL,
    "line" INTEGER NOT NULL,

    CONSTRAINT "symbol_references_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "file_dependencies_source_file_id_idx" ON "file_dependencies"("source_file_id");

-- CreateIndex
CREATE INDEX "file_dependencies_target_file_id_idx" ON "file_dependencies"("target_file_id");

-- CreateIndex
CREATE INDEX "file_dependencies_repository_id_external_package_idx" ON "file_dependencies"("repository_id", "external_package");

-- CreateIndex
CREATE INDEX "symbol_references_source_file_id_idx" ON "symbol_references"("source_file_id");

-- CreateIndex
CREATE INDEX "symbol_references_source_symbol_id_idx" ON "symbol_references"("source_symbol_id");

-- CreateIndex
CREATE INDEX "symbol_references_target_symbol_id_idx" ON "symbol_references"("target_symbol_id");

-- AddForeignKey
ALTER TABLE "file_dependencies" ADD CONSTRAINT "file_dependencies_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_dependencies" ADD CONSTRAINT "file_dependencies_source_file_id_fkey" FOREIGN KEY ("source_file_id") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_dependencies" ADD CONSTRAINT "file_dependencies_target_file_id_fkey" FOREIGN KEY ("target_file_id") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "symbol_references" ADD CONSTRAINT "symbol_references_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "symbol_references" ADD CONSTRAINT "symbol_references_source_file_id_fkey" FOREIGN KEY ("source_file_id") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "symbol_references" ADD CONSTRAINT "symbol_references_source_symbol_id_fkey" FOREIGN KEY ("source_symbol_id") REFERENCES "symbols"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "symbol_references" ADD CONSTRAINT "symbol_references_target_symbol_id_fkey" FOREIGN KEY ("target_symbol_id") REFERENCES "symbols"("id") ON DELETE SET NULL ON UPDATE CASCADE;
