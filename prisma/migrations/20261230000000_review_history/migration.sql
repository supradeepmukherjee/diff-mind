ALTER TABLE "PullRequestReview" ADD COLUMN "headSha" TEXT NOT NULL DEFAULT 'legacy';
DROP INDEX "PullRequestReview_githubRepositoryId_githubPrNumber_key";
CREATE UNIQUE INDEX "PullRequestReview_githubRepositoryId_githubPrNumber_headSha_key"
ON "PullRequestReview" ("githubRepositoryId", "githubPrNumber", "headSha");

CREATE TABLE "IndexedFile" (
  "repositoryId" TEXT NOT NULL REFERENCES "GitHubRepository"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "path" TEXT NOT NULL, "sha" TEXT NOT NULL, "chunks" INTEGER NOT NULL,
  PRIMARY KEY ("repositoryId", "path")
);
CREATE TABLE "UsageBucket" ("key" TEXT PRIMARY KEY, "expiresAt" TIMESTAMP(3) NOT NULL, "used" INTEGER NOT NULL);
CREATE INDEX "UsageBucket_expiresAt_idx" ON "UsageBucket"("expiresAt");
CREATE TABLE "VectorCleanup" ("repositoryId" TEXT PRIMARY KEY);
CREATE FUNCTION queue_vector_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "VectorCleanup" VALUES (OLD.id) ON CONFLICT DO NOTHING;
  RETURN OLD;
END;
$$;
CREATE TRIGGER cleanup_repository AFTER DELETE ON "GitHubRepository"
FOR EACH ROW EXECUTE FUNCTION queue_vector_cleanup();

-- Legacy document indexes must be rebuilt with the configured embedding model.
UPDATE "GitHubRepository" SET "indexStatus" = 'NOT_INDEXED', "indexedAt" = NULL;
