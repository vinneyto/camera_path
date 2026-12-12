import { NextRequest, NextResponse } from "next/server";

import { normalizeAuthentikReturnPath } from "./normalize-authentik-return-path";
import { SESSION_COOKIE, sessionCookieOptions } from "./session-cookie";

const prefix = "/api/v1/auth/authentik";
const startPath = `${prefix}/start`;
const callbackPath = `${prefix}/callback`;
const flowCookie = "__Host-camera-path-oidc";
const flowCookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: "lax" as const,
  path: "/",
};
const privateHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};
const bindingPattern = /^[A-Za-z0-9_-]{43}$/;

export async function proxyAuthentikRequest(
  request: NextRequest,
  backendAddress: string,
  sameOrigin: boolean,
): Promise<NextResponse | null> {
  const path = request.nextUrl.pathname;
  const failStart = (detail: string, status: number) =>
    NextResponse.json({ detail }, { status, headers: privateHeaders });
  const finishCallback = (location = "/?sign-in=failed") => {
    const response = new NextResponse(null, {
      status: 303,
      headers: { ...privateHeaders, Location: location },
    });
    response.cookies.set(flowCookie, "", { ...flowCookieOptions, maxAge: 0 });
    return response;
  };

  if (path !== startPath && path !== callbackPath) {
    // Keep trailing slashes and encoded aliases out of the generic pass-through.
    const candidates = [path];
    if (path.includes("%")) {
      const decoded = path.replace(
        /%([\da-f]{2})/gi,
        (_escape: string, hex: string) =>
          String.fromCharCode(parseInt(hex, 16)),
      );
      candidates.push(
        decoded,
        new URL(`https://camera-path.invalid${decoded}`).pathname,
      );
    }
    return candidates.some(
      (candidate) => candidate === prefix || candidate.startsWith(`${prefix}/`),
    )
      ? new NextResponse(null, { status: 404, headers: privateHeaders })
      : null;
  }

  const method = path === callbackPath ? "GET" : "POST";
  if (request.method !== method) {
    return new NextResponse(null, {
      status: 405,
      headers: { ...privateHeaders, Allow: method },
    });
  }
  const fetchOptions = {
    method,
    redirect: "manual",
    cache: "no-store",
    signal: request.signal,
  } as const;

  if (path === callbackPath) {
    const binding = request.cookies.get(flowCookie)?.value;
    if (!binding || !bindingPattern.test(binding)) return finishCallback();
    try {
      const target = new URL(
        callbackPath + request.nextUrl.search,
        backendAddress,
      );
      const upstream = await fetch(target, {
        ...fetchOptions,
        headers: { Cookie: `${flowCookie}=${binding}` },
      });
      if (!upstream.ok) return finishCallback();
      const result = await upstream.json();
      const returnPath = normalizeAuthentikReturnPath(result?.return_path);
      if (
        !returnPath ||
        typeof result.access_token !== "string" ||
        !/^[A-Za-z0-9_.-]+$/.test(result.access_token) ||
        !Number.isSafeInteger(result.expires_in) ||
        result.expires_in <= 0 ||
        result.token_type !== "bearer"
      ) {
        return finishCallback();
      }
      const response = finishCallback(returnPath);
      response.cookies.set(SESSION_COOKIE, result.access_token, {
        ...sessionCookieOptions(),
        secure: true,
        // The IdP initiated this navigation. Lax carries the new session on the
        // same-origin redirect while leaving the write Origin check in place.
        sameSite: "lax",
        maxAge: result.expires_in,
      });
      return response;
    } catch {
      return finishCallback();
    }
  }

  if (!sameOrigin) return failStart("Same-origin request required", 403);
  const contentType = request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/json")
    return failStart("JSON required", 415);
  const body = await request.json().catch(() => null);
  const returnPath = normalizeAuthentikReturnPath(body?.return_path);
  if (!returnPath) return failStart("Invalid return path", 400);
  const unavailable = () => failStart("Could not start sign-in", 502);
  try {
    const upstream = await fetch(new URL(startPath, backendAddress), {
      ...fetchOptions,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ return_path: returnPath }),
    });
    if (!upstream.ok) return unavailable();
    const result = await upstream.json();
    if (
      typeof result?.authorize_url !== "string" ||
      typeof result.browser_binding !== "string" ||
      !bindingPattern.test(result.browser_binding)
    ) {
      return unavailable();
    }
    const authorizeUrl = new URL(result.authorize_url);
    if (
      authorizeUrl.protocol !== "https:" ||
      authorizeUrl.username ||
      authorizeUrl.password
    ) {
      return unavailable();
    }
    const callback = new URL(
      authorizeUrl.searchParams.get("redirect_uri") ?? "",
    );
    if (
      callback.protocol !== "https:" ||
      callback.username ||
      callback.password ||
      callback.pathname !== callbackPath ||
      callback.search ||
      callback.hash
    ) {
      return unavailable();
    }
    if (callback.origin !== request.headers.get("origin")) {
      // Other hosted copies must start on the registered origin: a binding
      // cookie issued on this host could not authorize that host's callback.
      return NextResponse.json(
        { authorize_url: new URL(returnPath, callback.origin).href },
        { headers: privateHeaders },
      );
    }
    const response = NextResponse.json(
      { authorize_url: authorizeUrl.href },
      { headers: privateHeaders },
    );
    response.cookies.set(flowCookie, result.browser_binding, {
      ...flowCookieOptions,
      maxAge: 300,
    });
    return response;
  } catch {
    return unavailable();
  }
}
