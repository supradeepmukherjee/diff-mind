import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export function validSignature(body: string, signature: string, secret: string) {
    const expected = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
    return signature.length === expected.length && /^sha256=[a-f0-9]{64}$/.test(signature) &&
        timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

export function chunkIds(path: string, count: number) {
    const prefix = createHash("sha256").update(path).digest("hex");
    return Array.from({ length: count }, (_, i) => prefix + "-" + i);
}

export function canClaim(current: string | null, claimant?: string) {
    return !claimant || !current || current === claimant;
}

export function reviewInput(files: { filename: string; patch?: string; status: string }[]) {
    // Reserve space for every filename before distributing the patch budget.
    const width = Math.min(180, Math.floor(24000 / Math.max(files.length, 1)));
    const limit = Math.floor(60000 / Math.max(files.length, 1));
    let partial = false;
    const diff = files.map(file => {
        const patch = file.patch || "";
        if (!patch || patch.length > limit || file.filename.length > width) partial = true;
        return "--- " + file.filename.slice(-width) + "\n" + (patch.slice(0, limit) || "(unavailable)");
    });
    const list = files.map(f => f.status + " " + f.filename).join("\n");
    return { fileList: list.slice(0, 16000), diff: diff.join("\n"), partial: partial || list.length > 16000 };
}
