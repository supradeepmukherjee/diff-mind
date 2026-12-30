import { Octokit } from "@octokit/rest";
import { auth } from "@/lib/auth";
import { NextResponse, NextRequest } from "next/server";
import prisma from "@/lib/db";
import { githubApp } from "@/features/github/lib/github-app";
import { syncInstallation } from "@/features/github/lib/sync-installation";

export async function GET(request: NextRequest) {
    const session = await auth.api.getSession({
        headers: request.headers,
    });

    if (!session) {
        return NextResponse.redirect(new URL("/sign-in", process.env.NEXT_PUBLIC_APP_URL));
    }

    const installationId = request.nextUrl.searchParams.get("installation_id");
    const setupAction = request.nextUrl.searchParams.get("setup_action");
    const state = request.nextUrl.searchParams.get("state");
    const savedState = request.cookies.get("github_install_state")?.value;

    if (
        !installationId || !/^\d+$/.test(installationId) || !Number.isSafeInteger(Number(installationId)) ||
        !["install", "update"].includes(setupAction ?? "") ||
        !state ||
        state !== savedState
    ) {
        return new Response("Invalid GitHub installation callback", {
            status: 400,
        });
    }

    const account = await prisma.account.findFirst({
        where: {
            userId: session.user.id,
            providerId: "github",
        },
    });

    if (!account) {
        return new Response("GitHub account is not connected", { status: 400 });
    }

    const { accessToken } = await auth.api.getAccessToken({
        body: {
            accountId: account.id,

        },
        headers: request.headers,
    });

    if (!accessToken) return new Response("GitHub token unavailable", { status: 401 });
    const userOctokit = new Octokit({ auth: accessToken });

    const { data: viewer } = await userOctokit.rest.users.getAuthenticated();
    const { data: installation } = await githubApp.octokit.rest.apps.getInstallation({
        installation_id: Number(installationId),
    });
    if (installation.target_type === "Organization" && installation.account && "login" in installation.account) {
        const { data } = await userOctokit.rest.orgs.getMembershipForAuthenticatedUser({
            org: installation.account.login,
        });
        if (data.role !== "admin" || data.state !== "active") return new Response("Owner required", { status: 403 });
    } else if (viewer.id !== installation.target_id || installation.target_type !== "User") {
        return new Response("Owner required", { status: 403 });
    }

    await userOctokit.request(
        "GET /user/installations/{installation_id}/repositories",
        {
            installation_id: Number(installationId),
            per_page: 1,
        },
    );

    await syncInstallation(Number(installationId), session.user.id);

    const response = NextResponse.redirect(new URL("/", process.env.NEXT_PUBLIC_APP_URL));

    response.cookies.delete("github_install_state")
    return response;

}