import prisma from "./db";
import { NonRetriableError } from "inngest";

export async function consume(key: string, maximum: number, amount = 1, seconds = 3600) {
    const bucket = Math.floor(Date.now() / (seconds * 1000));
    const expiresAt = new Date((bucket + 1) * seconds * 1000);
    const result = await prisma.usageBucket.upsert({
        where: { key: key + ":" + bucket },
        create: { key: key + ":" + bucket, expiresAt, used: amount },
        update: { used: { increment: amount } },
    });
    return result.used <= maximum;
}

export async function charge(user: string, kind: "review" | "chunks", amount = 1) {
    if (!await consume(kind + ":" + user, kind === "review" ? 30 : 10000, amount)) {
        throw new NonRetriableError("Hourly " + kind + " limit reached");
    }
}
