import { PGlite } from "@electric-sql/pglite";
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

test("migrations preserve reviews, deduplicate commits and queue cleanup on cascade", async t => {
    const db = new PGlite();
    t.after(() => db.close());
    const migrations = readdirSync("prisma/migrations").filter(name => /^\d/.test(name)).sort();
    for (const name of migrations) {
        if (name === "20261230000000_review_history") {
            await db.exec(`
                INSERT INTO "GitHubInstallation" VALUES ('i','1','2','user','User','all','ACTIVE',null,now(),now());
                INSERT INTO "GitHubRepository" VALUES ('r','3','n','user','app','user/app',false,'main','i',now(),now(),'INDEXED',now());
                INSERT INTO "PullRequestReview" VALUES ('legacy',1,'3','r','user','app','user/app','test','user','url','COMPLETED','old review',now(),now());
            `);
        }
        await db.exec(readFileSync("prisma/migrations/" + name + "/migration.sql", "utf8"));
    }
    const insert = `INSERT INTO "PullRequestReview" ("id","headSha","githubPrNumber","githubRepositoryId","repositoryId","owner","repoName","fullName","title","author","prUrl","updatedAt")
        VALUES ($1,$2,1,'3','r','user','app','user/app','test','user','url',now())`;
    await db.query(insert, ["a","sha1"]);
    await db.query(insert, ["b","sha2"]);
    await assert.rejects(db.query(insert, ["c","sha1"]), /unique constraint/);
    await db.exec(`INSERT INTO "IndexedFile" VALUES ('r','main.ts','sha',1);
        DELETE FROM "GitHubInstallation" WHERE id='i';`);
    assert.deepEqual((await db.query('SELECT * FROM "VectorCleanup"')).rows, [{repositoryId: "r"}]);
    assert.equal((await db.query('SELECT * FROM "IndexedFile"')).rows.length, 0);
    assert.equal((await db.query('SELECT * FROM "PullRequestReview" WHERE "repositoryId" IS NULL')).rows.length, 3);
});
