import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";

// Each test file runs in its own process. Replace only the network and database adapters.
const load = createRequire(resolve("tests/workflow.test.ts"));
function fake(path: string, exports: object) {
    const id = load.resolve("../" + path);
    load.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
}

test("index, retrieve, review once, shrink and delete a file", async () => {
    const repo = {
        id: "r", githubRepositoryId: "1", owner: "owner", name: "app", defaultBranch: "main",
        installation: { githubInstallationId: "5", userId: "user" },
    };
    let file: { path: string; sha: string; chunks: number } | undefined;
    let review: { id: string; status: string; repositoryId: string } | undefined;
    const records = new Map<string, { metadata: { content: string } }>();
    fake("lib/db", {
        gitHubRepository: {
            findFirst: () => repo,
            update: ({ data }: { data: object }) => Object.assign(repo, data),
        },
        indexedFile: {
            findMany: () => file ? [file] : [],
            findUnique: () => file,
            upsert: ({ create }: { create: typeof file }) => { file = create },
            update: ({ data }: { data: object }) => Object.assign(file!, data),
            deleteMany: () => { file = undefined },
        },
        pullRequestReview: {
            findUnique: () => review,
            upsert: ({ create }: { create: typeof review }) => (review = { ...create!, id: "review" }),
            update: ({ data }: { data: object }) => Object.assign(review!, data),
        },
    });
    fake("inngest/client", { inngest: { createFunction: (_: unknown, fn: unknown) => fn } });
    fake("lib/usage", { charge: () => undefined });
    fake("lib/openai", { embedTexts: (texts: string[]) => texts.map(() => [1]) });
    fake("lib/pinecone", { index: { namespace: (id: string) => {
        assert.equal(id, "r");
        return {
            upsert: ({ records: batch }: { records: { id: string; metadata: { content: string } }[] }) =>
                batch.forEach(record => records.set(record.id, record)),
            query: () => ({ matches: [...records.values()] }),
            deleteMany: ({ ids }: { ids: string[] }) => ids.forEach(id => records.delete(id)),
        };
    } } });
    let content = "related code" + "x".repeat(2000);
    let posts = 0;
    let reads = 0;
    const paginate = Object.assign(() => [{ filename: "a.ts", patch: "+ ok", status: "modified" }], {
        async *iterator() { yield { data: [] } },
    });
    const api = {
        paginate,
        rest: {
            repos: { getBranch: () => ({ data: { commit: { commit: { tree: { sha: "root" } } } } }) },
            git: {
                getTree: () => ({ data: { tree: content ? [{ type: "blob", path: "a.ts", sha: String(content.length) }] : [] } }),
                getBlob: () => {
                    reads++;
                    return { data: { content: Buffer.from(content).toString("base64") } };
                },
            },
            pulls: { get: () => ({ data: { state: "open", head: { sha: "abc" }, changed_files: 1 } }) },
            issues: { createComment: () => posts++ },
        },
    };
    fake("features/github/lib/github-app", { getInstallationOctokit: () => api });
    fake("lib/agent-review", { generatePrReview: ({ codebaseContext }: { codebaseContext: string }) => {
        assert.match(codebaseContext, /related code/);
        return "Looks good";
    } });
    const { indexRepository } = load("../inngest/functions");
    const { reviewPullRequest } = load("../inngest/review-pull-request");
    const job = {
        event: { data: { repositoryId: "r", prNumber: 2, headSha: "abc" } },
        step: { run: (_: string, fn: () => unknown) => fn() },
        logger: { info() {} },
    };
    await indexRepository(job);
    await indexRepository(job);
    assert.equal(reads, 1);
    assert.equal(records.size, 2);
    await reviewPullRequest(job);
    await reviewPullRequest(job);
    assert.equal(posts, 1);
    content = "short";
    await indexRepository(job);
    assert.equal(records.size, 1);
    content = "";
    await indexRepository(job);
    assert.equal(records.size, 0);
});
