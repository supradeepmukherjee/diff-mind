import { auth } from "@/lib/auth";
import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";

export async function GET(request: NextRequest) {
    const session = await auth.api.getSession({ headers: request.headers });

    if (!session) return NextResponse.redirect(new URL("/sign-in", process.env.NEXT_PUBLIC_APP_URL));

    const state = randomUUID();

    const installUrl = new URL(`https://github.com/apps/${process.env.GITHUB_APP_SLUG}/installations/new`);
    installUrl.searchParams.set("state", state);

    const response = NextResponse.redirect(installUrl);
    response.cookies.set("github_install_state", state, {
        httpOnly: true,
        secure: request.nextUrl.protocol === "https:",
        sameSite: "lax",
        maxAge: 60 * 10,
        path: "/",
    });

    return response;
}