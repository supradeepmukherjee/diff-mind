import { beforeEach, expect, it, vi } from "vitest"
import { indexRepository } from "@/inngest/functions"
import { reviewPullRequest } from "@/inngest/review-pull-request"

const m = vi.hoisted(() => ({
  repo: { update: vi.fn(), findUnique: vi.fn() },
  reviews: { update: vi.fn(), updateMany: vi.fn(), upsert: vi.fn() },
  git: { getRef: vi.fn(), getTree: vi.fn() },
  getContent: vi.fn(), listFiles: vi.fn(), createComment: vi.fn(),
  upsert: vi.fn(), query: vi.fn(), embed: vi.fn(), generate: vi.fn(),
}))
vi.mock("@/inngest/client", () => ({
  inngest: { createFunction: ({ onFailure }, run) => ({ onFailure, run }) },
}))
vi.mock("@/lib/db", () => ({ default: { gitHubRepository: m.repo, pullRequestReview: m.reviews } }))
vi.mock("@/lib/pinecone", () => ({ index: { documents: { upsert: m.upsert }, query: m.query } }))
vi.mock("@/lib/openai", () => ({ embedTexts: m.embed }))
vi.mock("@/lib/agent-review", () => ({ generatePrReview: m.generate }))
vi.mock("@/features/github/lib/github-app", () => ({
  getInstallationOctokit: () => ({ rest: {
    git: m.git, repos: { getContent: m.getContent },
    pulls: { listFiles: m.listFiles }, issues: { createComment: m.createComment },
  } }),
}))

const step = { run: (_, execute) => execute() }
const indexing = { event: { data: { repositoryId: "r" } }, step }
const review = { event: { data: {
  installationId: 42, owner: "org", repo: "app", prNumber: 8, githubRepositoryId: "3",
} }, step }

beforeEach(() => {
  m.repo.findUnique.mockResolvedValue({ id: "r", fullName: "org/app", defaultBranch: "main",
    installation: { githubInstallationId: "42" } })
  m.git.getRef.mockResolvedValue({ data: { object: { sha: "commit" } } })
  m.reviews.upsert.mockResolvedValue({ id: "review", repositoryId: "r" })
  m.listFiles.mockResolvedValue({ data: [{ filename: "app.ts", status: "modified", patch: "+line" }] })
  m.embed.mockResolvedValue([[1]])
  m.query.mockResolvedValue({ matches: [] })
  m.generate.mockResolvedValue("Looks good")
})

function fileTree(tree, text) {
  m.git.getTree.mockResolvedValue({ data: { tree } })
  m.getContent.mockResolvedValue({ data: { type: "file", content: Buffer.from(text).toString("base64") } })
}

it.each([0, 1, 2000, 2001])("indexes %i characters without losing text", async length => {
  const text = "x".repeat(length)
  fileTree([{ type: "blob", path: "app.ts" }], text)
  const result = await indexRepository.run(indexing)
  const docs = m.upsert.mock.calls.flatMap(([batch]) => batch.documents)
  expect(result.chunks).toBe(Math.ceil(length / 2000))
  expect(docs.map(doc => doc.chunk_text).join("")).toBe(text)
  expect(m.repo.update.mock.calls.map(([arg]) => arg.data.indexStatus)).toEqual(["INDEXING", "INDEXED"])
})

it("skips build artifacts, dependencies, directories, binaries and oversized files", async () => {
  fileTree([
    ...["dist/a.ts", "src/node_modules/b.js", "image.png"].map(path => ({ type: "blob", path })),
    { type: "tree", path: "dir.ts" }, { type: "blob", path: "big.ts", size: 100000 },
  ], "")
  expect((await indexRepository.run(indexing)).files).toBe(0)
  expect(m.getContent).not.toHaveBeenCalled()
  expect(m.upsert).not.toHaveBeenCalled()
})

it("limits each document upload to 50 chunks", async () => {
  fileTree(["a.ts", "b.ts"].map(path => ({ type: "blob", path })), "x".repeat(51000))
  await indexRepository.run(indexing)
  expect(m.upsert.mock.calls.map(([batch]) => batch.documents.length)).toEqual([50, 2])
})

it("stops before contacting GitHub for missing repositories", async () => {
  m.repo.findUnique.mockResolvedValue(null)
  await expect(indexRepository.run(indexing)).rejects.toThrow("Repository not found")
  expect(m.git.getRef).not.toHaveBeenCalled()
})

it("marks exhausted indexing attempts as failed", async () => {
  await indexRepository.onFailure({ event: { data: indexing } })
  expect(m.repo.update).toHaveBeenCalledWith({ where: { id: "r" }, data: { indexStatus: "FAILED" } })
})

it("retrieves repository context, posts the review and saves completion", async () => {
  m.query.mockResolvedValue({ matches: [{ metadata: { path: "a.ts", content: "context" } }] })
  await reviewPullRequest.run(review)
  expect(m.query.mock.calls[0][0].filter).toEqual({ repositoryId: "r" })
  expect(m.generate.mock.calls[0][0]).toMatchObject({
    diff: "--- app.ts [modified]\n+line", codebaseContext: "--- a.ts\ncontext",
  })
  expect(m.createComment.mock.calls[0][0]).toMatchObject({
    owner: "org", repo: "app", issue_number: 8, body: expect.stringContaining("Looks good"),
  })
  expect(m.reviews.update).toHaveBeenCalledWith({
    where: { id: "review" }, data: { status: "COMPLETED", reviewBody: "Looks good" },
  })
})

it("limits long patches and handles binary files", async () => {
  m.listFiles.mockResolvedValue({ data: [{ filename: "a", patch: "x".repeat(7000) }, { filename: "b" }] })
  await reviewPullRequest.run(review)
  expect(m.embed.mock.calls[0][0][0]).toHaveLength(6000)
  const { diff } = m.generate.mock.calls[0][0]
  expect(diff).toContain("no text diff")
  expect(diff).not.toContain("x".repeat(6001))
})

it("does not mark a review completed when posting fails", async () => {
  m.createComment.mockRejectedValue(new Error("offline"))
  await expect(reviewPullRequest.run(review)).rejects.toThrow("offline")
  expect(m.reviews.update).not.toHaveBeenCalled()
})

it("marks only the failed pull request", async () => {
  await reviewPullRequest.onFailure({ event: { data: review } })
  expect(m.reviews.updateMany).toHaveBeenCalledWith({
    where: { githubRepositoryId: "3", githubPrNumber: 8 }, data: { status: "FAILED" },
  })
})

it("passes indexed chunk text to the reviewer when metadata preserves document fields", async () => {
  fileTree([{ type: "blob", path: "app.ts" }], "export const value = 42")
  await indexRepository.run(indexing)
  const metadata = m.upsert.mock.calls[0][0].documents[0]
  m.query.mockResolvedValue({ matches: [{ metadata }] })
  await reviewPullRequest.run(review)
  expect(m.generate.mock.calls[0][0].codebaseContext).toContain("export const value = 42")
})
