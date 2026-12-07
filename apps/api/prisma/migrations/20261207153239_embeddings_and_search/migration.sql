-- AlterTable
ALTER TABLE "code_chunks" ADD COLUMN     "embedded_at" TIMESTAMPTZ(3),
ADD COLUMN     "embedding" vector(768),
ADD COLUMN     "embedding_error" TEXT,
ADD COLUMN     "embedding_model" TEXT;

-- Hand-written from here to the next marker: Prisma cannot express a function, a generated
-- column, or HNSW, GIN and partial indexes.

-- Turns code into words a text search can match: punctuation becomes spaces (so `a.b` and
-- `src/x.ts` are not taken for host names and file names), and every identifier is given
-- a second time split at its case boundaries, so `refreshToken` is found by `refresh`,
-- by `token` and by `refreshToken`. Immutable, as a generated column requires.
CREATE FUNCTION codeatlas_search_text(input text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE RETURNS NULL ON NULL INPUT
AS $$
  SELECT words || ' ' || regexp_replace(
    regexp_replace(words, '([[:lower:][:digit:]])([[:upper:]])', '\1 \2', 'g'),
    '([[:upper:]]+)([[:upper:]][[:lower:]])', '\1 \2', 'g'
  )
  FROM (SELECT regexp_replace(input, '[^[:alnum:]]+', ' ', 'g') AS words) AS cleaned
$$;

-- What the lexical search looks in. The header carries the path, the symbol and its
-- signature and weighs more (A) than the code (B); the labels of the header lines
-- (`// File:` and so on) are left out, because every chunk has them. The content is cut
-- at 100,000 characters: a tsvector holds at most 1 MB, and one enormous line must not
-- make a whole index run fail.
ALTER TABLE "code_chunks" ADD COLUMN "search_tsv" tsvector GENERATED ALWAYS AS (
  setweight(
    to_tsvector(
      'english'::regconfig,
      codeatlas_search_text(regexp_replace("context_header", '(^|\n)// [A-Za-z]+:', ' ', 'g'))
    ),
    'A'
  ) ||
  setweight(
    to_tsvector('english'::regconfig, codeatlas_search_text(left("content", 100000))),
    'B'
  )
) STORED;

CREATE INDEX "code_chunks_search_tsv_idx" ON "code_chunks" USING GIN ("search_tsv");

-- Nearest neighbours by cosine distance. One index for all repositories; queries filter
-- by repository and let the index scan on until enough rows pass (hnsw.iterative_scan).
CREATE INDEX "code_chunks_embedding_idx" ON "code_chunks"
  USING hnsw ("embedding" vector_cosine_ops) WITH (m = 16, ef_construction = 64);

-- The chunks still to embed, in the order the embedding job takes them.
CREATE INDEX "code_chunks_embedding_backlog_idx" ON "code_chunks" ("repository_id", "id")
  WHERE "embedding" IS NULL AND "embedding_error" IS NULL;

-- End of the hand-written part.

-- AlterTable
ALTER TABLE "index_runs" ADD COLUMN     "waiting_until" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "ai_usage" (
    "id" UUID NOT NULL,
    "user_id" UUID,
    "repository_id" UUID,
    "feature" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "success" BOOLEAN NOT NULL,
    "error_code" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_usage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_usage_created_at_idx" ON "ai_usage"("created_at");

-- CreateIndex
CREATE INDEX "ai_usage_model_created_at_idx" ON "ai_usage"("model", "created_at");

-- AddForeignKey
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE SET NULL ON UPDATE CASCADE;
