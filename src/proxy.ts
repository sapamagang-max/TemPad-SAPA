import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE_NAME, verifySessionToken } from "@/lib/auth";

const PUBLIC_PATHS = ["/", "/login"];
const PUBLIC_API_PREFIXES = [
  "/api/health",
  "/api/auth/",
  "/api/lookup/",
  "/api/options",
];

export async function proxy(request: NextRequest) {
  const { pathname, searchParams } = request.nextUrl;

  if (PUBLIC_API_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return NextResponse.next();
  }

  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value ?? "";
  const session = await verifySessionToken(token);

  if (PUBLIC_PATHS.includes(pathname)) {
    const wantsSwitch =
      searchParams.get("ganti") === "1" || searchParams.has("toko");

    if (session && !wantsSwitch) {
      const target = session.role === "TOKO" ? "/toko" : "/ac-am";
      return NextResponse.redirect(new URL(target, request.url));
    }

    return NextResponse.next();
  }

  if (!session) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        {
          ok: false,
          error: "Silakan pilih Toko atau AC/AM terlebih dahulu.",
        },
        { status: 401 }
      );
    }

    return NextResponse.redirect(new URL("/", request.url));
  }

  if (pathname.startsWith("/toko") && session.role !== "TOKO") {
    return NextResponse.redirect(new URL("/ac-am", request.url));
  }

  if (pathname.startsWith("/ac-am") && session.role === "TOKO") {
    return NextResponse.redirect(new URL("/toko", request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
