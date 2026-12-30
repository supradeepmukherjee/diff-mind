import { auth } from "@/lib/auth";
import prisma from "@/lib/db";
import { consume } from "@/lib/usage";
import { inngest } from "@/inngest/client";
import { getInstallationOctokit } from "@/features/github/lib/github-app";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) return new Response("Unauthorized", { status: 401 });
    const { id } = await params;
    const row = await prisma.pullRequestReview.findFirst({
        where: { id, status: "FAILED", repository: { installation: { userId: session.user.id, status: "ACTIVE" } } },
        include: { repository: { include: { installation: true } } },
    });
    if (!row?.repository) return new Response("Failed review unavailable", { status: 404 });
    if (!await consume("retry:" + session.user.id, 10, 1, 60)) {
        return new Response("Retry limit reached", { status: 429 });
    }
    const repo = row.repository;
    const api = await getInstallationOctokit(Number(repo.installation.githubInstallationId));
    const { data: pr } = await api.rest.pulls.get({
        owner: repo.owner, repo: repo.name, pull_number: row.githubPrNumber,
    });
    if (pr.state !== "open" || (row.headSha !== "legacy" && pr.head.sha !== row.headSha)) {
        return new Response("Only the current commit on an open PR can be retried", { status: 409 });
    }
    await inngest.send({
        id: "retry-" + id + "-" + Math.floor(Date.now() / 10000),
        name: "pr/review.requested",
        data: { repositoryId: repo.id, prNumber: row.githubPrNumber, headSha: pr.head.sha },
    });
    return Response.json({ queued: true }, { status: 202 });
}
