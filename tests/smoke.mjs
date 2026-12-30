import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";

const port = "38149";
const base = "http://127.0.0.1:" + port;
const secret = randomUUID();
const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", port], {
    env: { ...process.env, GITHUB_WEBHOOK_SECRET: secret, DATABASE_URL: "postgres://localhost:1/test" },
    stdio: "inherit", windowsHide: true,
});
try {
    for (let i = 0; i < 60; i++) {
        if (child.exitCode !== null) throw new Error("Server exited");
        try {
            const response = await fetch(base + "/sign-in");
            assert.equal(response.status, 200);
            assert.match(await response.text(), /Welcome to DiffMind/);
            break;
        } catch (error) {
            if (!(error instanceof TypeError) || i === 59) throw error;
            await delay(250);
        }
    }
    const root = await fetch(base, { redirect: "manual" });
    assert.equal(new URL(root.headers.get("location"), base).pathname, "/sign-in");
    for (const path of ["repositories", "pull-requests", "overview", "contributions", "repositories/id/index", "pull-requests/id/retry"]) {
        const method = path.includes("/") ? "POST" : "GET";
        const result = await fetch(base + "/api/" + path, { method });
        assert.equal(result.status, 401, path);
    }
    const webhook = (signature) => fetch(base + "/api/webhooks/github", {
        method: "POST", body: "{}", headers: { "x-github-event": "ping", "x-hub-signature-256": signature },
    });
    assert.equal((await webhook("invalid")).status, 401);
    assert.equal((await webhook("sha256=" + createHmac("sha256", secret).update("{}").digest("hex"))).status, 200);
    console.log("Sign-in, redirects, six protected endpoints and webhook signatures passed.");
} finally {
    if (child.exitCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
    }
}
