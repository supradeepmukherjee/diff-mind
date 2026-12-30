import { getInstallationOctokit } from "@/features/github/lib/github-app";
import { generatePrReview } from "@/lib/agent-review";
import prisma from "@/lib/db";
import { embedTexts } from "@/lib/openai";
import { index } from "@/lib/pinecone";
import { reviewInput } from "@/lib/jobs";
import { charge } from "@/lib/usage";
import { inngest } from "./client";

type RequestData = { repositoryId: string; prNumber: number; headSha: string };

export const reviewPullRequest = inngest.createFunction(
    {
        id: "review-pull-request",
        triggers: { event: "pr/review.requested" },
        concurrency: { limit: 1, key: "event.data.repositoryId" },
        onFailure: async ({ event, logger }) => {
            const { repositoryId, prNumber, headSha } = event.data.event.data as RequestData;
            logger.error("Review failed", { repositoryId, prNumber, headSha });
            await prisma.pullRequestReview.updateMany({
                where: { repositoryId, githubPrNumber: prNumber, headSha, status: "REVIEWING" },
                data: { status: "FAILED" },
            });
        },
    },
    async ({ event, step }) => {
        const { repositoryId, prNumber, headSha } = event.data as RequestData;
        const repo = await step.run("repository", () => prisma.gitHubRepository.findFirst({
            where: { id: repositoryId, installation: { status: "ACTIVE", userId: { not: null } } },
            include: { installation: true },
        }));
        if (!repo || !headSha) return;
        const client = () => getInstallationOctokit(Number(repo.installation.githubInstallationId));
        const coordinates = { owner: repo.owner, repo: repo.name };
        const pull = { ...coordinates, pull_number: prNumber };
        const review = await step.run("start", async () => {
            const api = await client();
            const { data: pr } = await api.rest.pulls.get(pull);
            if (pr.head.sha !== headSha || pr.state !== "open") return null;
            const key = { githubRepositoryId: repo.githubRepositoryId, githubPrNumber: prNumber, headSha };
            const where = { githubRepositoryId_githubPrNumber_headSha: key };
            const existing = await prisma.pullRequestReview.findUnique({ where });
            if (existing?.status === "COMPLETED" || (existing && existing.repositoryId !== repositoryId)) return null;
            const fields = {
                repositoryId, title: pr.title, author: pr.user?.login ?? "unknown", prUrl: pr.html_url,
                status: "REVIEWING", owner: repo.owner, repoName: repo.name, fullName: repo.fullName,
            };
            const row = await prisma.pullRequestReview.upsert({
                where, create: { ...key, ...fields }, update: fields,
            });
            return { id: row.id, title: row.title, author: row.author, body: pr.body?.slice(0, 8000) ?? "", count: pr.changed_files };
        });
        if (!review) return;
        const input = await step.run("diff", async () => {
            const api = await client();
            const files = await api.paginate(api.rest.pulls.listFiles, { ...pull, per_page: 100 });
            const result = reviewInput(files);
            return { ...result, partial: result.partial || files.length < review.count };
        });
        await step.run("reserve-review", () => charge(repo.installation.userId!, "review"));
        const codebaseContext = await step.run("context", async () => {
            if (!repo.indexedAt || repo.indexStatus !== "INDEXED" || !input.diff) return "";
            const [vector] = await embedTexts([input.diff.slice(0, 6000)]);
            const result = await index.namespace(repositoryId).query({ vector, topK: 8, includeMetadata: true });
            return result.matches.filter(m => typeof m.metadata?.content === "string")
                .map(m => "--- " + m.metadata?.path + "\n" + m.metadata?.content).join("\n");
        });
        const body = await step.run("generate", async () => {
            const text = await generatePrReview({
                ...review, files: input.fileList, diff: input.diff, codebaseContext,
            });
            return (input.partial ? "> Partial review. Some patches were shortened or unavailable.\n\n" : "") + text;
        });
        const status = await step.run("publish", async () => {
            const api = await client();
            const issue = { ...coordinates, issue_number: prNumber };
            const marker = "<!-- diffmind:" + review.id + " -->";
            for await (const page of api.paginate.iterator(api.rest.issues.listComments, { ...issue, per_page: 100 })) {
                if (page.data.some(comment => comment.user?.login === process.env.GITHUB_APP_SLUG + "[bot]" &&
                    comment.body?.includes(marker))) return "COMPLETED";
            }
            const { data: current } = await api.rest.pulls.get(pull);
            if (current.head.sha !== headSha || current.state !== "open") return "SUPERSEDED";
            await api.rest.issues.createComment({
                ...issue, body: "## DiffMind Review ? " + headSha.slice(0, 7) + "\n\n" + body + "\n\n" + marker,
            });
            return "COMPLETED";
        });
        await step.run("save", async () => {
            await prisma.pullRequestReview.update({
                where: { id: review.id }, data: { status, reviewBody: body },
            });
        });
    }
);
