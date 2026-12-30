import { validSignature } from "@/lib/jobs";
import prisma from "@/lib/db";
import { syncInstallation } from "@/features/github/lib/sync-installation";
import { inngest } from "@/inngest/client";

export async function POST(request: Request) {
    const body = await request.text();
    const signature = request.headers.get("x-hub-signature-256") ?? "";
    if (!validSignature(body, signature, process.env.GITHUB_WEBHOOK_SECRET!)) {
        return new Response("Invalid webhook signature", { status: 401 });
    }

    const event = request.headers.get("x-github-event");
    let payload;
    try {
        payload = JSON.parse(body);
    } catch {
        return new Response("Invalid JSON", { status: 400 });
    }
    if (!payload || typeof payload !== "object") return new Response("Invalid payload", { status: 400 });
    const installationId = payload.installation?.id;

    if (!installationId) {
        return Response.json({ ok: true });
    }

    if (event === "installation" && payload.action === "deleted") {
        await prisma.gitHubInstallation.deleteMany({
            where: {
                githubInstallationId: String(installationId),
            },
        });
    }

    if (event === "installation" && payload.action === "suspend") {
        await prisma.gitHubInstallation.updateMany({
            where: {
                githubInstallationId: String(installationId),
            },
            data: {
                status: "SUSPENDED",
            },
        });
    }

    if (
        (event === "installation" &&
            ["created", "unsuspend", "new_permissions_accepted"].includes(
                payload.action,
            )) ||
        event === "installation_repositories"
    ) {
        await syncInstallation(installationId);
    }

    if (event === "push" || event === "pull_request") {
        const repository = await prisma.gitHubRepository.findFirst({
            where: {
                githubRepositoryId: String(payload.repository.id),
                installation: { githubInstallationId: String(installationId), status: "ACTIVE", userId: { not: null } },
            },
        });
        if (!repository) return Response.json({ ignored: true });
        if (event === "push" && !payload.deleted && payload.ref === "refs/heads/" + repository.defaultBranch &&
            (repository.indexStatus !== "NOT_INDEXED" || repository.indexedAt)) {
            await inngest.send({
                id: request.headers.get("x-github-delivery") ?? undefined,
                name: "repo/index.requested", data: { repositoryId: repository.id },
            });
        }
        if (event === "pull_request" && ["opened", "synchronize", "reopened"].includes(payload.action)) {
            const pr = payload.pull_request;
            await inngest.send({
                id: request.headers.get("x-github-delivery") ?? undefined,
                name: "pr/review.requested",
                data: { repositoryId: repository.id, prNumber: pr.number, headSha: pr.head.sha },
            });
        }
    }
    return Response.json({ ok: true });
}
