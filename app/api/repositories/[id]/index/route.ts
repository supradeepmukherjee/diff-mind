import { consume } from "@/lib/usage";
import { inngest } from "@/inngest/client";
import { auth } from "@/lib/auth";
import prisma from "@/lib/db";
import { headers } from "next/headers";

export async function POST(
    _request: Request,
    { params }: { params: Promise<{ id: string }> },
) {
    const session = await auth.api.getSession({
        headers: await headers(),
    });

    if (!session) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;

    const repository = await prisma.gitHubRepository.findFirst({
        where: {
            id,
            installation: { status: "ACTIVE", userId: session.user.id },
        },
    });

    if (!repository) {
        return Response.json({ error: "Repository not found" }, { status: 404 });
    }


    if (repository.indexStatus === "INDEXING") return Response.json({ ok: true });
    if (!await consume("index:" + session.user.id, 10, 1, 60)) {
        return new Response("Too many indexing requests", { status: 429 });
    }
    await inngest.send({
        id: "index-" + repository.id + "-" + Math.floor(Date.now() / 10000),
        name: "repo/index.requested",
        data: { repositoryId: repository.id, force: true },
    });

    return Response.json({ ok: true, message: "Indexing started" });
}