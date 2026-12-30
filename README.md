# DiffMind

DiffMind connects GitHub App installations to a Next.js dashboard. Inngest runs repository indexing and commit-specific pull request reviews. PostgreSQL stores ownership, file manifests, quotas and review history. Source chunks and OpenAI embeddings are stored in Pinecone. GitHub receives a review comment.

## Setup

1. Use Node.js 24 or newer and PostgreSQL. Copy `.env.example` to `.env` and supply credentials. Use a unique random Better Auth secret and a separate random webhook secret. Keep the GitHub App PEM outside source control and mount it at the configured path at runtime.
2. Configure the GitHub App OAuth callback at `/api/auth/callback/github`, setup URL at `/api/github/callback`, and webhook at `/api/webhooks/github` using your public origin. Select JSON delivery. Subscribe to installation changes, repository selection changes, pushes and pull requests. Grant repository contents and metadata read access, pull request read access and permission to comment on issues. Organization owner checks also require read access to organization members.
3. Use a Pinecone dense vector index with 1024 dimensions and cosine similarity. Both search and ingestion use the same OpenAI embedding model. Use an embedding model supporting the dimensions parameter.
4. Run `npm ci`, then `npm run migrate` against the intended database. Installation generates Prisma Client. Run `npm run generate` again after schema changes.
5. Run `npm run dev` and connect the Inngest dev server to `http://localhost:3000/api/inngest`. Expose the webhook to GitHub via a development tunnel if necessary. For production remove `INNGEST_DEV`, configure signing and event keys, and sync the deployed Inngest endpoint.
6. Sign in, install the app as the account owner or organization admin, and click **Index** on a repository. Indexing sends supported text files under 100,000 bytes to external providers. Review repository contents and provider permissions before indexing.

## Existing deployments

Pause old workers before migrating. Back up the database and check the target before running `npm run migrate`. The migration preserves existing reviews under the legacy revision and marks all repositories for a one-time manual reindex. It cannot reconstruct previously lost repository links. Use a new compatible vector index if the old one uses integrated document embeddings. Retire old document data separately after verifying the replacement. New cleanup jobs only manage the per-repository namespaces created by this version.

After the first index, default-branch pushes update changed files and remove stale chunks. **Re-index** forces a full refresh, including after switching embedding models. A truncated Git tree fails the job. A repository without a completed, current index gets a diff-only review. Large or unavailable patches are identified as partial reviews. Failed reviews can be retried on the current open commit. The dashboard shows the latest 50 reviews.

## Operations and checks

- `npm test` runs the in-memory PostgreSQL migration tests, workflow with fake external adapters, and unit tests.
- `npm run lint`, `npx tsc --noEmit` and `npm run build` check the application. Run `npm run test:smoke` after building. It starts a loopback server on port 38149 with a temporary webhook secret and disabled database access.
- Monitor Inngest failures, cleanup errors and review token counts. Cleanup runs every ten minutes. User limits are 30 review jobs and 10,000 indexed chunks per hour, 10 manual index requests and 10 review retries per minute, and 30 contribution requests per minute. Provider retries can incur extra cost. Configure provider spending alerts separately.
- For a live acceptance check, use a disposable repository. Index it, open a PR, redeliver the webhook and verify one comment. Push a new commit and check both revisions. Merge a file deletion and verify the next index removes its vectors. Disconnect the test installation and verify namespace cleanup.
