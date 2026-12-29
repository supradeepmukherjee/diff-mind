import OpenAI from "openai";

export const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY! })

export async function embedTexts(texts: string[]) {
    const response = await openai.embeddings.create({
        model: process.env.OPENAI_EMBEDDING_MODEL!,
        input: texts,
        dimensions: 1024
    });

    return response.data.map((item) => item.embedding);
}