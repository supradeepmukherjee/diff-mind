import { createHmac } from "node:crypto"
import { beforeEach, expect, it, vi } from "vitest"
import { POST } from "@/app/api/webhooks/github/route"

const m = vi.hoisted(() => ({
  send: vi.fn(), getInstallation: vi.fn(), paginate: vi.fn(),
  installation: { deleteMany: vi.fn(), updateMany: vi.fn(), upsert: vi.fn() },
  repo: { deleteMany: vi.fn(), createMany: vi.fn() },
}))
vi.mock("@/inngest/client", () => ({ inngest: { send: m.send } }))
vi.mock("@/lib/db", () => ({ default: {
  gitHubInstallation: m.installation,
  $transaction: run => run({ gitHubInstallation: m.installation, gitHubRepository: m.repo }),
} }))
vi.mock("@/features/github/lib/github-app", () => ({
  githubApp: { octokit: { rest: { apps: { getInstallation: m.getInstallation } } } },
  getInstallationOctokit: () => ({ paginate: m.paginate, rest: { apps: {} } }),
}))

beforeEach(() => vi.stubEnv("GITHUB_WEBHOOK_SECRET", "fixture"))

function deliver(event, action, extra = {}, signature) {
  const body = JSON.stringify({ installation: { id: 42 }, action, ...extra })
  const headers = { "x-github-event": event }
  if (signature !== null) {
    headers["x-hub-signature-256"] = signature ?? "sha256=" + createHmac("sha256", "fixture").update(body).digest("hex")
  }
  return POST(new Request("https://example.test", { method: "POST", body, headers }))
}

it.each([null, "short", "sha256=" + "0".repeat(64)])("rejects invalid signature %s", async signature => {
  expect((await deliver("installation", "deleted", {}, signature)).status).toBe(401)
  expect(m.installation.deleteMany).not.toHaveBeenCalled()
})

it("ignores events without an installation", async () => {
  expect((await deliver("installation", "deleted", { installation: null })).status).toBe(200)
  expect(m.installation.deleteMany).not.toHaveBeenCalled()
})

it("removes only the deleted installation", async () => {
  await deliver("installation", "deleted")
  expect(m.installation.deleteMany).toHaveBeenCalledWith({ where: { githubInstallationId: "42" } })
})

it("marks suspended installations", async () => {
  await deliver("installation", "suspend")
  expect(m.installation.updateMany).toHaveBeenCalledWith({
    where: { githubInstallationId: "42" }, data: { status: "SUSPENDED" },
  })
})

it.each([["installation", "created"], ["installation", "unsuspend"],
  ["installation", "new_permissions_accepted"], ["installation_repositories", "added"],
  ["installation_repositories", "removed"]])("syncs %s %s without replacing ownership", async (event, action) => {
  m.getInstallation.mockResolvedValue({ data: { account: { slug: "org" }, target_id: 1 } })
  m.paginate.mockResolvedValue([{ id: 9, name: "app", owner: { login: "org" }, default_branch: "main" }])
  m.installation.upsert.mockResolvedValue({ id: "local" })
  expect((await deliver(event, action)).status).toBe(200)
  expect(m.getInstallation).toHaveBeenCalledWith({ installation_id: 42 })
  const { update } = m.installation.upsert.mock.calls[0][0]
  expect(update).toMatchObject({ targetLogin: "org", status: "ACTIVE" })
  expect(update).not.toHaveProperty("userId")
  expect(m.repo.createMany.mock.calls[0][0].data).toMatchObject([{
    githubRepositoryId: "9", owner: "org", installationId: "local", defaultBranch: "main",
  }])
})

it.each(["opened", "reopened", "synchronize"])("queues reviews for %s", async action => {
  await deliver("pull_request", action, {
    repository: { id: 9, owner: { login: "org" }, name: "app" },
    pull_request: { number: 2, title: "fix", user: { login: "dev" }, html_url: "url", body: null },
  })
  expect(m.send).toHaveBeenCalledExactlyOnceWith({
    name: "pr/review.requested",
    data: { installationId: 42, owner: "org", repo: "app", prNumber: 2, prTitle: "fix",
      prAuthor: "dev", prUrl: "url", githubRepositoryId: "9", prBody: "" },
  })
})

it.each(["closed", "edited"])("skips %s pull requests", async action => {
  await deliver("pull_request", action)
  expect(m.send).not.toHaveBeenCalled()
})
