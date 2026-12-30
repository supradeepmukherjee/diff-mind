import { beforeEach, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { GET as list } from "@/app/api/repositories/route"
import { POST as index } from "@/app/api/repositories/[id]/index/route"
import { GET as reviews } from "@/app/api/pull-requests/route"
import { GET as overview } from "@/app/api/overview/route"
import { GET as contributions } from "@/app/api/contributions/route"
import { GET as install } from "@/app/api/github/install/route"
import { GET as callback } from "@/app/api/github/callback/route"
import { deleteInstallation } from "@/features/dashboard/actions/delete-installation"

const mocks = vi.hoisted(() => ({
  session: vi.fn(), token: vi.fn(), send: vi.fn(), sync: vi.fn(),
  verify: vi.fn(), remove: vi.fn(), refresh: vi.fn(),
  db: {
    account: { findFirst: vi.fn() },
    gitHubRepository: { findMany: vi.fn(), findFirst: vi.fn(), count: vi.fn() },
    gitHubInstallation: { findFirst: vi.fn(), delete: vi.fn(), count: vi.fn() },
    pullRequestReview: { findMany: vi.fn(), count: vi.fn() },
  },
}))
vi.mock("next/headers", () => ({ headers: () => new Headers() }))
vi.mock("next/cache", () => ({ revalidatePath: mocks.refresh }))
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: mocks.session, getAccessToken: mocks.token } } }))
vi.mock("@/lib/db", () => ({ default: mocks.db }))
vi.mock("@/inngest/client", () => ({ inngest: { send: mocks.send } }))
vi.mock("@/features/github/lib/sync-installation", () => ({ syncInstallation: mocks.sync }))
vi.mock("@/features/github/lib/github-app", () => ({
  githubApp: { octokit: { rest: { apps: { deleteInstallation: mocks.remove } } } },
}))
vi.mock("@octokit/rest", () => ({ Octokit: class { request = mocks.verify } }))

const { gitHubRepository: repos, gitHubInstallation: installs, pullRequestReview: prs } = mocks.db
const base = "https://example.test"
const request = (query = "") => new NextRequest(base + "/" + query)
const scope = { installation: { userId: "u" } }
const start = () => index(request(), { params: Promise.resolve({ id: "r" }) })

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", base)
  vi.stubEnv("GITHUB_APP_SLUG", "demo")
  vi.stubGlobal("fetch", vi.fn())
  mocks.session.mockResolvedValue({ user: { id: "u" } })
  mocks.db.account.findFirst.mockResolvedValue({ id: "a" })
  mocks.token.mockResolvedValue({ accessToken: "test-token" })
})

for (const [name, handler] of Object.entries({ list, start, overview, reviews, contributions })) {
  it(name + " requires a session", async () => {
    mocks.session.mockResolvedValue(null)
    expect((await handler(request())).status).toBe(401)
    expect(mocks.send).not.toHaveBeenCalled()
  })
}

it.each([0, 1, 20, 21])("paginates %i repositories", async count => {
  const rows = Array.from({ length: count }, (_, id) => ({ id: String(id) }))
  repos.findMany.mockResolvedValue(rows)
  expect(await (await list(request())).json()).toEqual({
    repositories: rows.slice(0, 20), nextCursor: count > 20 ? "19" : null,
  })
  expect(repos.findMany.mock.calls[0][0].where).toEqual(scope)
})

it("searches within the user's installations after the cursor", async () => {
  repos.findMany.mockResolvedValue([])
  await list(request("?search=My%20Repo&cursor=last"))
  expect(repos.findMany.mock.calls[0][0]).toMatchObject({
    where: { ...scope, fullName: { contains: "My Repo", mode: "insensitive" } },
    cursor: { id: "last" }, skip: 1, take: 21, orderBy: { fullName: "asc" },
  })
})

it("prevents indexing inaccessible repositories", async () => {
  expect((await start()).status).toBe(404)
  expect(repos.findFirst).toHaveBeenCalledWith({ where: { id: "r", ...scope } })
  expect(mocks.send).not.toHaveBeenCalled()
})

it("queues the selected repository", async () => {
  repos.findFirst.mockResolvedValue({ id: "r" })
  expect((await start()).status).toBe(200)
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ name: "repo/index.requested", data: { repositoryId: "r" } })
})

it("returns the latest 50 reviews for the current user", async () => {
  prs.findMany.mockResolvedValue([{ id: 3 }])
  expect(await (await reviews()).json()).toEqual({ reviews: [{ id: 3 }] })
  expect(prs.findMany).toHaveBeenCalledWith({
    where: { repository: scope }, orderBy: { updatedAt: "desc" }, take: 50,
  })
})

it("separates completed and indexed counts from totals", async () => {
  installs.count.mockResolvedValue(2)
  repos.count.mockResolvedValueOnce(8).mockResolvedValueOnce(6)
  prs.count.mockResolvedValueOnce(9).mockResolvedValueOnce(7)
  prs.findMany.mockResolvedValue(["review"])
  repos.findMany.mockResolvedValue(["repo"])
  expect(await (await overview()).json()).toEqual({
    stats: { installations: 2, repositories: 8, indexedRepositories: 6, pullRequestReviews: 9, completedReviews: 7 },
    recentReviews: ["review"], recentRepositories: ["repo"],
  })
  expect(prs.count).toHaveBeenCalledWith({ where: { repository: scope, status: "COMPLETED" } })
  expect(repos.findMany.mock.calls[0][0]).toMatchObject({ where: { ...scope, indexStatus: "INDEXED" }, take: 5 })
})

it.each(["account", "token"])("rejects missing GitHub %s", async missing => {
  if (missing === "account") mocks.db.account.findFirst.mockResolvedValue(null)
  else mocks.token.mockResolvedValue({})
  expect((await contributions(request())).status).toBe(400)
  expect(fetch).not.toHaveBeenCalled()
})

it.each([null, 2024])("loads the calendar for year %s", async year => {
  const calendar = { totalContributions: 10, weeks: [] }
  const viewer = { login: "alice", contributionsCollection: { contributionYears: [2024], contributionCalendar: calendar } }
  fetch.mockResolvedValue(Response.json({ data: { viewer } }))
  const response = await contributions(request(year ? "?year=2024" : ""))
  expect(await response.json()).toEqual({ ...calendar, login: "alice", years: [2024], year })
  const [url, options] = fetch.mock.calls[0]
  expect(url).toBe("https://api.github.com/graphql")
  expect(options.headers.Authorization).toBe("Bearer test-token")
  expect(JSON.parse(options.body).variables).toEqual(year
    ? { from: "2024-01-01T00:00:00.000Z", to: "2024-12-31T23:59:59.000Z" }
    : { from: null, to: null })
})

it.each([[{}, "GitHub GraphQL request failed (403)"], [{ errors: [{ message: "limited" }] }, "limited"]])(
  "reports GitHub failures for %j", async (payload, error) => {
    fetch.mockResolvedValue(Response.json(payload, { status: 403 }))
    const response = await contributions(request())
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error })
  },
)

it("redirects signed-out users before installation or callback", async () => {
  mocks.session.mockResolvedValue(null)
  for (const handler of [install, callback]) {
    expect((await handler(request())).headers.get("location")).toBe(base + "/sign-in")
  }
})

function returnRequest(query) {
  const req = request("?" + query)
  req.cookies.set("github_install_state", "valid")
  return req
}

it.each(["install", "update"])("checks GitHub access before syncing an %s", async action => {
  const redirect = await install(request())
  const url = new URL(redirect.headers.get("location"))
  expect(url.origin + url.pathname).toBe("https://github.com/apps/demo/installations/new")
  const cookie = redirect.cookies.get("github_install_state")
  expect(cookie).toMatchObject({ value: url.searchParams.get("state"), httpOnly: true, sameSite: "lax", maxAge: 600 })
  const req = request("?installation_id=42&setup_action=" + action + "&state=" + cookie.value)
  req.cookies.set(cookie.name, cookie.value)
  const response = await callback(req)
  expect(mocks.verify).toHaveBeenCalledBefore(mocks.sync)
  expect(mocks.sync).toHaveBeenCalledWith(42, "u")
  expect(response.headers.get("location")).toBe(base + "/")
  expect(response.cookies.get(cookie.name).value).toBe("")
})

it.each(["setup_action=install&state=valid", "installation_id=42&setup_action=delete&state=valid",
  "installation_id=42&setup_action=install", "installation_id=42&setup_action=install&state=wrong"])(
  "rejects invalid callback %s", async query => {
    expect((await callback(returnRequest(query))).status).toBe(400)
    expect(mocks.sync).not.toHaveBeenCalled()
  },
)

it("does not sync when GitHub denies access", async () => {
  mocks.verify.mockRejectedValue(new Error("denied"))
  await expect(callback(returnRequest("installation_id=42&setup_action=install&state=valid"))).rejects.toThrow("denied")
  expect(mocks.sync).not.toHaveBeenCalled()
})

it("requires a session to disconnect", async () => {
  mocks.session.mockResolvedValue(null)
  await expect(deleteInstallation("i")).rejects.toThrow("Not signed in")
  expect(mocks.remove).not.toHaveBeenCalled()
})

it("checks ownership before disconnecting", async () => {
  await expect(deleteInstallation("i")).rejects.toThrow("Installation not found")
  expect(installs.findFirst).toHaveBeenCalledWith({ where: { id: "i", userId: "u" } })
  expect(mocks.remove).not.toHaveBeenCalled()
})

it("keeps local records if GitHub deletion fails", async () => {
  installs.findFirst.mockResolvedValue({ id: "i", githubInstallationId: "42" })
  mocks.remove.mockRejectedValue(new Error("offline"))
  await expect(deleteInstallation("i")).rejects.toThrow("offline")
  expect(installs.delete).not.toHaveBeenCalled()
})

it("disconnects GitHub and refreshes the dashboard", async () => {
  installs.findFirst.mockResolvedValue({ id: "i", githubInstallationId: "42" })
  await deleteInstallation("i")
  expect(mocks.remove).toHaveBeenCalledWith({ installation_id: 42 })
  expect(installs.delete).toHaveBeenCalledWith({ where: { id: "i" } })
  expect(mocks.refresh).toHaveBeenCalledWith("/")
})
