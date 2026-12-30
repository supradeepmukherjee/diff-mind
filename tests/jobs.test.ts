import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { canClaim, chunkIds, reviewInput, validSignature } from "../lib/jobs";

test("only the linked user can reclaim an installation", () => {
    assert.equal(canClaim(null, "alice"), true);
    assert.equal(canClaim("alice", "alice"), true);
    assert.equal(canClaim("alice", "bob"), false);
    assert.equal(canClaim("alice"), true);
});

test("webhook verification rejects altered bodies and malformed signatures", () => {
    const signature = "sha256=" + createHmac("sha256", "test").update("{}").digest("hex");
    assert.ok(validSignature("{}", signature, "test"));
    assert.ok(!validSignature("{ }", signature, "test"));
    assert.ok(!validSignature("{}", "?".repeat(signature.length), "test"));
});

test("shrunken files keep stable ids and expose the exact obsolete suffix", () => {
    const ids = chunkIds("src/main.ts", 4);
    assert.deepEqual(ids.slice(0, 2), chunkIds("src/main.ts", 2));
    assert.notEqual(ids[0], chunkIds("main.ts", 1)[0]);
});

test("review budget covers files beyond page one and flags partial diffs", () => {
    const files = Array.from({length: 201}, (_, i) => ({
        filename: "file-" + i, status: "added", patch: "x".repeat(3000),
    }));
    const input = reviewInput(files);
    assert.match(input.diff, /file-200/);
    assert.ok(input.partial && input.diff.length < 90000);
    assert.equal(reviewInput([files[0]]).partial, false);
    assert.equal(reviewInput([{ filename: "binary", status: "added" }]).partial, true);
});
