-- CreateTable
CREATE TABLE "github_credentials" (
    "user_id" UUID NOT NULL,
    "access_token_enc" BYTEA NOT NULL,
    "access_token_expires_at" TIMESTAMPTZ(3),
    "refresh_token_enc" BYTEA,
    "refresh_token_expires_at" TIMESTAMPTZ(3),
    "key_version" SMALLINT NOT NULL DEFAULT 1,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "github_credentials_pkey" PRIMARY KEY ("user_id")
);

-- AddForeignKey
ALTER TABLE "github_credentials" ADD CONSTRAINT "github_credentials_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
