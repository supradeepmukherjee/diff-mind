import { NextRequest, NextResponse } from "next/server";
import { auth } from "./lib/auth";
import { headers } from "next/headers";

export async function proxy(request: NextRequest) {
    const { pathname } = request.nextUrl;
    
    const session = await auth.api.getSession({
        headers: await headers(),
    });
    
    const protectedRoutes = ["/", "/dashboard", "/settings"];
    const guestOnlyRoutes = ["/sign-in", "/sign-up"];

    const isProtected = protectedRoutes.includes(pathname);
    const isGuestOnly = guestOnlyRoutes.includes(pathname);

    if (isProtected && !session) {
        return NextResponse.redirect(new URL('/sign-in', request.url));
    }

    if (isGuestOnly && session) {
        return NextResponse.redirect(new URL('/', request.url));
    }

    return NextResponse.next();
}

export const config = {
    matcher: ["/", "/sign-in"],
};