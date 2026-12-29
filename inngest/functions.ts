import prisma from "@/lib/db";
import { inngest } from "./client";
import { index } from "@/lib/pinecone";
import { getInstallationOctokit } from "@/features/github/lib/github-app";
import { embedTexts } from "@/lib/openai";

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
        onFailure: async ({ event }) => {
            const repositoryId = event.data.event.data.repositoryId as string;

            await prisma.gitHubRepository.update({
                where: { id: repositoryId },
                data: { indexStatus: "FAILED" },
            });
        },
    },
    async ({ event, step }) => {
        const repositoryId = event.data.repositoryId as string;

        await step.run("mark-indexing", async () => {
            await prisma.gitHubRepository.update({
                where: { id: repositoryId },
                data: { indexStatus: "INDEXING", indexedAt: null },
            })
        })

        const repo = await step.run("load-repository", async () => {
            return prisma.gitHubRepository.findUnique({
                where: { id: repositoryId },
                include: { installation: true },
            });
        });

        if (!repo) {
            throw new Error("Repository not found");
        }

        const files = await step.run("fetch-files", async () => {
            const octokit = await getInstallationOctokit(Number(repo.installation.githubInstallationId));

            const { data: ref } = await octokit.rest.git.getRef({
                owner: repo.owner,
                repo: repo.name,
                ref: `heads/${repo.defaultBranch}`
            });

            const { data: tree } = await octokit.rest.git.getTree({
                owner: repo.owner,
                repo: repo.name,
                tree_sha: ref.object.sha,
                recursive: "true",
            });

            return tree.tree.filter(
                (item) =>
                    item.type === "blob" &&
                    item.path &&
                    !shouldSkipPath(item.path) &&
                    CODE_EXTENSIONS.some((ext) => item.path!.endsWith(ext)) &&
                    (item.size ?? 0) < 100_000,
            );

        });

        let indexedChunks = 0;
        const batchSize = 20;

        for (let i = 0; i < files.length; i += batchSize) {
            const batch = files.slice(i, i + batchSize);

            const chunksIndexed = await step.run(`index-batch-${i / batchSize}`, async () => {
                const octokit = await getInstallationOctokit(
                    Number(repo.installation.githubInstallationId),
                );

                const fileContents = await Promise.all(
                    batch.map(async (file) => {
                        const { data } = await octokit.rest.repos.getContent({
                            owner: repo.owner,
                            repo: repo.name,
                            path: file.path!,
                        });

                        if (Array.isArray(data) || data.type !== "file") {
                            return null;
                        }

                        return {
                            path: file.path!,
                            content: Buffer.from(data.content, "base64").toString("utf8"),
                        };
                    }),
                );

                const allChunks: { path: string; chunk: string; chunkIndex: number }[] =
                    [];

                for (const file of fileContents) {
                    if (!file) continue;

                    const chunks = chunkText(file.content);

                    chunks.forEach((chunk, chunkIndex) => {
                        allChunks.push({
                            path: file.path,
                            chunk,
                            chunkIndex,
                        });
                    });
                }

                if (allChunks.length === 0) return 0;

                const documents = allChunks.map((item) => ({
                    _id: `${repositoryId}-${item.path}-${item.chunkIndex}`,
                    chunk_text: item.chunk,
                    title: item.path,
                    repositoryId,
                    fullName: repo.fullName,
                    path: item.path,
                    chunk: item.chunkIndex,
                }));

                const upsertBatchSize = 50;

                for (let j = 0; j < documents.length; j += upsertBatchSize) {
                    const documentBatch = documents.slice(j, j + upsertBatchSize);

                    await index.documents.upsert({
                        documents: documentBatch,
                    });
                }

                return allChunks.length;
            });

            indexedChunks += chunksIndexed;
        }

        await step.run("mark-indexed", async () => {
            await prisma.gitHubRepository.update({
                where: { id: repositoryId },
                data: { indexStatus: "INDEXED", indexedAt: new Date() },
            });
        });

        return {
            repositoryId,
            fullName: repo.fullName,
            files: files.length,
            chunks: indexedChunks,
        };
    }
);