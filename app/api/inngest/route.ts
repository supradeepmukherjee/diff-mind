import { serve } from "inngest/next";
import { inngest } from "../../../inngest/client";
import { cleanup, indexRepository } from "@/inngest/functions";
import { reviewPullRequest } from "@/inngest/review-pull-request";

export const { GET, POST, PUT } = serve({
    client: inngest,
    functions: [cleanup, indexRepository, reviewPullRequest],
});