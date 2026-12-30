import { getInstallationOctokit } from "@/features/github/lib/github-app";
import { chunkIds } from "@/lib/jobs";
import { charge } from "@/lib/usage";
import { embedTexts } from "@/lib/openai";
import prisma from "@/lib/db";
import { index } from "@/lib/pinecone";
import { inngest } from "./client";

const CODE_EXTENSIONS = [
    // JavaScript & TypeScript
    ".js", ".jsx", ".mjs", ".cjs",
    ".ts", ".tsx", ".mts", ".cts",

    // Python
    ".py", ".pyi", ".pyw",

    // .NET
    ".cs", ".csx", ".razor", ".cshtml", ".xaml",
    ".csproj", ".sln", ".props", ".targets",

    // JVM
    ".java", ".kt", ".kts", ".scala", ".sc",

    // Systems programming
    ".go", ".rs", ".c", ".cpp", ".cc",
    ".cxx", ".h", ".hpp",

    // Other languages
    ".php", ".phtml", ".rb", ".erb",
    ".swift", ".dart", ".lua", ".r",
    ".ex", ".exs", ".clj", ".hs",

    // Frontend
    ".vue", ".svelte", ".astro",
    ".html", ".htm", ".xml",
    ".css", ".scss", ".sass", ".less",

    // Database & API
    ".sql", ".prisma", ".graphql", ".gql",
    ".proto",

    // Configuration
    ".json", ".jsonc", ".yaml", ".yml",
    ".toml", ".ini", ".config",

    // Documentation
    ".md", ".mdx", ".rst", ".txt",

    // Scripts
    ".sh", ".bash", ".zsh", ".ps1",
    ".bat", ".cmd",

    // Infrastructure
    ".tf", ".hcl", ".bicep",
]

const SKIP_DIRS = [
    "node_modules",
    ".git",
    ".next",
    ".nuxt",
    ".turbo",
    ".cache",
    ".output",
    "dist",
    "build",
    "coverage",
    "out",
    "bin",
    "obj",
    "vendor",
    "target",
    "__pycache__",
    ".venv",
    "venv",
    ".pytest_cache",
    ".mypy_cache",
    ".idea",
    ".vs",
    ".gradle",
    ".angular",
    ".terraform",
    "generated",
]

function chunkText(text: string) {
    const chunkSize = 2000;
    const chunks = [];

    for (let i = 0; i < text.length; i += chunkSize) {
        chunks.push(text.slice(i, i + chunkSize));
    }

    return chunks;
}

function shouldSkipPath(path: string) {
    return SKIP_DIRS.some(
        (dir) => path.startsWith(`${dir}/`) || path.includes(`/${dir}/`),
    );
}

export const indexRepository = inngest.createFunction(
    {
        id: "index-repository",
        triggers: { event: "repo/index.requested" },
        concurrency: { limit: 1, key: "event.data.repositoryId" },
        onFailure: async ({ event, logger }) => {
            const { repositoryId } = event.data.event.data;
            logger.error("Indexing failed", { repositoryId });
            await prisma.gitHubRepository.updateMany({
                where: { id: repositoryId, indexStatus: "INDEXING" },
                data: { indexStatus: "FAILED" },
            });
        },
    },
    async ({ event, step, logger }) => {
        const repositoryId = event.data.repositoryId as string;
        const repo = await step.run("load", async () => {
            const repo = await prisma.gitHubRepository.findFirst({
                where: { id: repositoryId, installation: { status: "ACTIVE", userId: { not: null } } },
                include: { installation: true },
            });
            if (!repo) return null;
            await prisma.gitHubRepository.update({
                where: { id: repositoryId }, data: { indexStatus: "INDEXING" },
            });
            return repo;
        });
        if (!repo) return;
        const namespace = index.namespace(repositoryId);
        const git = { owner: repo.owner, repo: repo.name };
        const client = () => getInstallationOctokit(Number(repo.installation.githubInstallationId));
        const changes = await step.run("plan", async () => {
            const api = await client();
            const { data: branch } = await api.rest.repos.getBranch({ ...git, branch: repo.defaultBranch });
            const { data: tree } = await api.rest.git.getTree({
                ...git, tree_sha: branch.commit.commit.tree.sha, recursive: "true",
            });
            if (tree.truncated) throw new Error("Incomplete Git tree");
            const previous = new Map((await prisma.indexedFile.findMany({
                where: { repositoryId },
            })).map(f => [f.path, f.sha]));
            const changes: { path: string; sha: string | null }[] = [];
            for (const item of tree.tree) {
                const { path, sha } = item;
                if (!path || !sha || item.type !== "blob" || shouldSkipPath(path) ||
                    !CODE_EXTENSIONS.some(ext => path.endsWith(ext)) || (item.size ?? 0) >= 100000) continue;
                if (event.data.force || previous.get(path) !== sha) changes.push({ path, sha });
                previous.delete(path);
            }
            for (const path of previous.keys()) changes.push({ path, sha: null });
            return changes;
        });

        for (let i = 0; i < changes.length; i += 20) {
            await step.run("batch-" + i, async () => {
                const api = await client();
                for (const { path, sha } of changes.slice(i, i + 20)) {
                    const where = { repositoryId_path: { repositoryId, path } };
                    const old = await prisma.indexedFile.findUnique({ where });
                    if (!sha) {
                        if (old?.chunks) await namespace.deleteMany({ ids: chunkIds(path, old.chunks) });
                        await prisma.indexedFile.deleteMany({ where: { repositoryId, path } });
                        continue;
                    }
                    if (old?.sha === sha && !event.data.force) continue;
                    const { data } = await api.rest.git.getBlob({ ...git, file_sha: sha });
                    const chunks = chunkText(Buffer.from(data.content, "base64").toString("utf8")).filter(t => t.trim());
                    const count = Math.max(old?.chunks ?? 0, chunks.length);
                    const ids = chunkIds(path, count);
                    // Keep the high-water mark until every write and deletion succeeds.
                    await prisma.indexedFile.upsert({
                        where, create: { repositoryId, path, sha: "", chunks: count },
                        update: { sha: "", chunks: count },
                    });
                    if (chunks.length) {
                        await charge(repo.installation.userId!, "chunks", chunks.length);
                        const vectors = await embedTexts(chunks);
                        await namespace.upsert({ records: chunks.map((content, j) => ({
                            id: ids[j], values: vectors[j], metadata: { content, path, repositoryId },
                        })) });
                    }
                    if (chunks.length < count) await namespace.deleteMany({ ids: ids.slice(chunks.length) });
                    await prisma.indexedFile.update({ where, data: { sha, chunks: chunks.length } });
                }
            });
        }
        await step.run("finish", async () => {
            await prisma.gitHubRepository.update({
                where: { id: repositoryId }, data: { indexStatus: "INDEXED", indexedAt: new Date() },
            });
        });
        logger.info("Index updated", { repositoryId, changed: changes.length });
    }
);

export const cleanup = inngest.createFunction(
    { id: "cleanup", triggers: { cron: "*/10 * * * *" }, concurrency: 1 },
    // Keep failed deletions queued so another cleanup run can retry them.
    async ({ step, logger }) => {
        const pending = await step.run("pending", async () => {
            await prisma.usageBucket.deleteMany({ where: { expiresAt: { lt: new Date() } } });
            return prisma.vectorCleanup.findMany({ take: 100 });
        });
        for (const { repositoryId } of pending) {
            await step.run("remove-" + repositoryId, async () => {
                try {
                    await index.namespace(repositoryId).deleteAll();
                } catch (error) {
                    if (!(error instanceof Error && error.name === "PineconeNotFoundError")) {
                        logger.error("Namespace cleanup failed", { repositoryId });
                        return;
                    }
                }
                await prisma.vectorCleanup.deleteMany({ where: { repositoryId } });
            });
        }
    }
);
