import { NextRequest, NextResponse } from "next/server";
import {
  EDITOR_SETTINGS_PATH,
  EDITOR_SETTINGS_SESSION_HEADER,
} from "@camera-path/api/identity/editor-settings-session";
import { PROJECT_DUPLICATE_SESSION_HEADER } from "@camera-path/api/identity/project-duplicate-session";
import {
  REVIEWED_COMMENT_SESSION_HEADER,
  REVIEWED_COMMENT_SESSION_UNVERIFIED,
  REVIEWED_COMMENT_SUFFIX,
} from "@camera-path/api/identity/reviewed-comment-session";
import { PROJECT_TIMELINE_SESSION_HEADER } from "@camera-path/api/identity/project-timeline-session";
import {
  SCENE_HISTORY_PATH,
  SCENE_HISTORY_SESSION_HEADER,
} from "@camera-path/api/identity/scene-history-session";

import { proxyAuthentikRequest } from "./proxy-authentik-request";
import { SESSION_COOKIE, sessionCookieOptions } from "./session-cookie";
import { verifyEditorSession } from "./verify-editor-session";

export async function proxyApiRequest(
  request: NextRequest,
): Promise<NextResponse> {
  const backendAddress =
    process.env.CAMERA_PATH_BACKEND_URL ?? "http://127.0.0.1:8000";
  const path = request.nextUrl.pathname;
  const commentReceipt =
    /^\/api\/v1\/projects\/[^/]+\/comment-pins\/thread-receipts\/[^/]+$/.test(
      path,
    );
  const sessionBoundHistory = SCENE_HISTORY_PATH.test(path);
  // FastAPI matches decoded paths; the wire authority must also cover encoded aliases.
  const sessionBoundDuplicate =
    request.method === "POST" &&
    /^\/api\/v1\/projects\/[^/]+\/duplicate\/?$/.test(
      path
        .split("/")
        .map((segment) => {
          try {
            return decodeURIComponent(segment);
          } catch {
            return segment;
          }
        })
        .join("/"),
    );
  const cacheControl =
    commentReceipt || sessionBoundHistory || sessionBoundDuplicate
      ? "private, no-store"
      : "no-store";
  const editorSettings = path === EDITOR_SETTINGS_PATH;
  const writing = !["GET", "HEAD", "OPTIONS"].includes(request.method);
  const origin = request.headers.get("origin");
  let sameOrigin = false;
  try {
    const source = new URL(origin ?? "");
    // NextURL normalizes loopback IPs to localhost; Host preserves the browser address.
    sameOrigin =
      source.origin === origin &&
      source.protocol === request.nextUrl.protocol &&
      source.host === (request.headers.get("host") ?? request.nextUrl.host);
  } catch {
    /* Missing/malformed origins cannot authorize browser writes. */
  }
  const authentik = await proxyAuthentikRequest(
    request,
    backendAddress,
    sameOrigin,
  );
  if (authentik) return authentik;
  if (request.method === "OPTIONS") {
    return new NextResponse(null, {
      status: 204,
      headers: commentReceipt
        ? { Allow: "GET, OPTIONS", "Cache-Control": cacheControl }
        : { Allow: "DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT" },
    });
  }
  // Cookie-authenticated writes, including login/logout, must come from our UI.
  if (writing && !sameOrigin) {
    return NextResponse.json(
      { detail: "Same-origin request required" },
      {
        status: 403,
        ...((commentReceipt || sessionBoundDuplicate) && {
          headers: { "Cache-Control": cacheControl },
        }),
      },
    );
  }
  const backend = new URL(backendAddress);
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  const duplicateSessionError = (status: 401 | 503) =>
    NextResponse.json(
      {
        detail:
          status === 401
            ? "Could not verify the editor session for this project copy."
            : "Could not check the editor session for this project copy.",
      },
      { status, headers: { "Cache-Control": cacheControl } },
    );
  if (sessionBoundDuplicate) {
    const verification = await verifyEditorSession(
      backend,
      token,
      request.headers.get(PROJECT_DUPLICATE_SESSION_HEADER),
      request.signal,
    );
    if (verification !== "verified")
      return duplicateSessionError(verification === "denied" ? 401 : 503);
  }
  const canonicalPath = path.endsWith(REVIEWED_COMMENT_SUFFIX)
    ? path.slice(0, -REVIEWED_COMMENT_SUFFIX.length)
    : path;
  const commentThreadPath =
    /^\/api\/v1\/projects\/[^/]+\/comment-pins(?:\/[^/]+)?\/thread$/.test(
      canonicalPath,
    );
  const reviewedComment = canonicalPath !== path && commentThreadPath;
  // An edited recovery uses ordinary Send, but still binds the forwarded
  // credential to the editor session that opened the private draft.
  const expectedCommentSession = request.headers.get(
    REVIEWED_COMMENT_SESSION_HEADER,
  );
  const sessionBoundComment =
    commentReceipt ||
    reviewedComment ||
    (request.method === "POST" &&
      commentThreadPath &&
      expectedCommentSession !== null);
  const sessionBoundTimeline =
    request.method === "PATCH" &&
    /^\/api\/v1\/projects\/[^/]+\/timeline$/.test(path);
  const historyUnauthorized = () =>
    NextResponse.json(
      { detail: "Could not verify the editor session for scene history." },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    );
  const sessionUnverified = () =>
    NextResponse.json(
      sessionBoundTimeline
        ? {
            detail:
              "Could not verify the editor session. Review the timeline before saving again.",
          }
        : {
            code: REVIEWED_COMMENT_SESSION_UNVERIFIED,
            detail:
              "Could not verify the editor session for this reviewed comment.",
          },
      { status: 409, headers: { "Cache-Control": cacheControl } },
    );
  if (sessionBoundComment) {
    const method = commentReceipt ? "GET" : "POST";
    if (request.method !== method) {
      return new NextResponse(null, {
        status: 405,
        headers: {
          Allow: method,
          ...(commentReceipt && { "Cache-Control": cacheControl }),
        },
      });
    }
  }
  if (
    (sessionBoundComment || sessionBoundTimeline) &&
    (await verifyEditorSession(
      backend,
      token,
      sessionBoundTimeline
        ? request.headers.get(PROJECT_TIMELINE_SESSION_HEADER)
        : expectedCommentSession,
      request.signal,
    )) !== "verified"
  )
    return sessionUnverified();
  if (
    sessionBoundHistory &&
    (await verifyEditorSession(
      backend,
      token,
      request.headers.get(SCENE_HISTORY_SESSION_HEADER),
      request.signal,
    )) !== "verified"
  )
    return historyUnauthorized();
  const target = new URL(
    (reviewedComment ? canonicalPath : path) + request.nextUrl.search,
    backend,
  );
  const headers = new Headers();
  for (const name of [
    "content-type",
    "accept",
    "if-match",
    "range",
    "if-range",
    "last-event-id",
  ]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (editorSettings) {
    const expectedSession = request.headers.get(EDITOR_SETTINGS_SESSION_HEADER);
    if (expectedSession)
      headers.set(EDITOR_SETTINGS_SESSION_HEADER, expectedSession);
  }
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  // Stream PLY uploads and SSE without buffering. Forward only to the configured origin.
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers,
      body: writing ? request.body : undefined,
      ...(writing ? { duplex: "half" } : {}),
      cache: "no-store",
      redirect: "manual",
      signal: request.signal,
    } as RequestInit);
  } catch {
    return NextResponse.json(
      { detail: "Backend unavailable" },
      {
        status: 502,
        ...((commentReceipt || sessionBoundDuplicate) && {
          headers: { "Cache-Control": cacheControl },
        }),
      },
    );
  }
  // Upstream rechecks authentication itself. Revocation between the checks
  // must not clear a replacement cookie or expire the replacement editor UI.
  if (sessionBoundDuplicate && upstream.status === 401)
    return duplicateSessionError(401);
  if (sessionBoundHistory && upstream.status === 401)
    return historyUnauthorized();
  if ((sessionBoundComment || sessionBoundTimeline) && upstream.status === 401)
    return sessionUnverified();
  const responseHeaders = new Headers({ "Cache-Control": cacheControl });
  for (const name of [
    "content-type",
    "content-disposition",
    "etag",
    "www-authenticate",
    "retry-after",
    "content-range",
    "accept-ranges",
    "x-accel-buffering",
    "x-content-type-options",
  ]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  const cookieOptions = sessionCookieOptions();
  let response: NextResponse;
  if ([204, 205].includes(upstream.status) || request.method === "HEAD") {
    response = new NextResponse(null, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } else if (
    [
      "/api/v1/auth/login",
      "/api/v1/auth/verify",
      "/api/v1/auth/change-password",
    ].includes(path) &&
    upstream.ok
  ) {
    const result = (await upstream.json()) as {
      access_token?: string;
      challenge_id?: string;
      resend_after?: number;
      expires_in: number;
    };
    // The browser sees session metadata only; the JWT stays in an HttpOnly cookie.
    response = NextResponse.json(
      { expires_in: result.expires_in },
      { headers: responseHeaders },
    );
    if (result.access_token) {
      response.cookies.set(SESSION_COOKIE, result.access_token, {
        ...cookieOptions,
        maxAge: result.expires_in,
      });
    } else {
      response = NextResponse.json(result, { headers: responseHeaders });
      // Password verification alone must never grant/retain editor access.
      response.cookies.set(SESSION_COOKIE, "", { ...cookieOptions, maxAge: 0 });
    }
  } else if (
    upstream.headers.get("content-type")?.includes("application/json") &&
    // Scene labels hold authored text, not asset transport URLs.
    !/^\/api\/v1\/projects\/[^/]+\/scene-text-labels(?:\/[^/]+)?$/.test(path)
  ) {
    const data: unknown = await upstream.json();
    // The filesystem adapter returns backend URLs. Keep local content on our proxy;
    // signed URLs from external storage (S3) remain direct browser transfers.
    const rewrite = (value: unknown): unknown => {
      if (typeof value === "string") {
        try {
          const url = new URL(value);
          if (
            url.origin === backend.origin &&
            /^\/api\/v1\/library\/[^/]+\/content$/.test(url.pathname)
          ) {
            return url.pathname + url.search;
          }
        } catch {
          /* Non-URL strings are unchanged. */
        }
        return value;
      }
      if (Array.isArray(value)) return value.map(rewrite);
      if (value && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [key, rewrite(item)]),
        );
      }
      return value;
    };
    response = NextResponse.json(rewrite(data), {
      status: upstream.status,
      headers: responseHeaders,
    });
  } else {
    response = new NextResponse(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  }
  if (
    // A settings or session read may belong to a prior cookie. Let the client
    // accept or discard the result without clearing a replacement cookie.
    (upstream.status === 401 &&
      !editorSettings &&
      path !== "/api/v1/auth/session") ||
    (path === "/api/v1/auth/logout" && upstream.ok)
  ) {
    response.cookies.set(SESSION_COOKIE, "", { ...cookieOptions, maxAge: 0 });
  }
  return response;
}
