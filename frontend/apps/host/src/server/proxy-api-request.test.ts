import { GET, PATCH, POST } from "@/app/api/v1/[...path]/route";
import {
  EDITOR_SETTINGS_PATH,
  EDITOR_SETTINGS_SESSION_HEADER,
} from "@camera-path/api/identity/editor-settings-session";
import { SCENE_HISTORY_SESSION_HEADER } from "@camera-path/api/identity/scene-history-session";
import { proxyApiRequest } from "@host/server/proxy-api-request";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const origin = "https://camera-path.vercel.app";
const backend = "https://backend.cloudfront.net";
const loopbackBackend = "http://127.0.0.1:8000";
const libraryContentPath = "/api/v1/library/asset/content";
const labelPath = "/api/v1/projects/p/scene-text-labels";
const savedLabel = {
  id: "label",
  project_id: "p",
  position: [1, 2, 3],
  text: "http://127.0.0.1:8000/api/v1/library/asset/content",
  format: "plain",
  line_mode: "single-line",
  width_px: null,
  max_height_px: null,
};
const fetchMock = vi.fn<typeof fetch>();
const threadPath = "/api/v1/projects/p/comment-pins/pin/thread";
const sessionId = "00000000-0000-4000-8000-000000000001";
const replacementId = "00000000-0000-4000-8000-000000000002";
const bindingHeader = "X-Camera-Path-Comment-Session";

function reviewedRequest(
  headers: Record<string, string>,
  path = threadPath,
  suffix = "/reviewed-send",
) {
  return new NextRequest(`${origin}${path}${suffix}`, {
    method: "POST",
    headers: {
      origin,
      cookie: "camera-path-session=fixture-cookie",
      "If-Match": '"6"',
      "Content-Type": "application/json",
      ...headers,
    },
    body: '{"text":"Reviewed"}',
  });
}

beforeEach(() => {
  vi.stubEnv("CAMERA_PATH_BACKEND_URL", backend);
  vi.stubEnv("NODE_ENV", "production");
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([
  ["group", '{"object_ids":["outer","root"]}', 201],
  ["outer/ungroup", undefined, 204],
] as const)(
  "forwards the hierarchy list revision unchanged: %s",
  async (suffix, body, status) => {
    const path = `/api/v1/projects/p/scene-objects/${suffix}`;
    fetchMock.mockResolvedValueOnce(
      new Response(status === 204 ? null : '{"id":"created"}', {
        status,
        headers: { ETag: '"8"' },
      }),
    );
    const request = new NextRequest(`${origin}${path}`, {
      method: "POST",
      headers: {
        origin,
        cookie: "camera-path-session=fixture-cookie",
        "If-Match": '"7"',
      },
      body,
    });
    const response = await POST(request);
    expect(response.status).toBe(status);
    expect(response.headers.get("ETag")).toBe('"8"');
    expect(fetchMock).toHaveBeenCalledOnce();
    const [[url, options]] = fetchMock.mock.calls;
    expect(String(url)).toBe(`${backend}${path}`);
    expect(new Headers(options?.headers).get("If-Match")).toBe('"7"');
    expect(options?.body).toBe(request.body);
  },
);

it.each([
  [threadPath, "/reviewed-send"],
  ["/api/v1/projects/p/comment-pins/thread", "/reviewed-send"],
  [threadPath, ""],
  ["/api/v1/projects/p/comment-pins/thread", ""],
])(
  "checks the exact cookie session before forwarding %s%s with unchanged revision and stream",
  async (path, suffix) => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ session_id: sessionId }))
      .mockResolvedValueOnce(
        Response.json({}, { status: 201, headers: { ETag: '"7"' } }),
      );
    const request = reviewedRequest(
      { [bindingHeader]: sessionId, Authorization: "Bearer ignored" },
      path,
      suffix,
    );
    const response = await POST(request);
    expect(response.status).toBe(201);
    expect(response.headers.get("ETag")).toBe('"7"');
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [[checkUrl, check], [writeUrl, write]] = fetchMock.mock.calls;
    expect(String(checkUrl)).toBe(`${backend}/api/v1/auth/session`);
    expect(check).toMatchObject({ cache: "no-store", redirect: "error" });
    expect(new Headers(check?.headers).get("Authorization")).toBe(
      "Bearer fixture-cookie",
    );
    expect(String(writeUrl)).toBe(`${backend}${path}`);
    expect(write?.method).toBe("POST");
    expect(write?.body).toBe(request.body);
    const headers = new Headers(write?.headers);
    expect(headers.get("Authorization")).toBe("Bearer fixture-cookie");
    expect(headers.get("If-Match")).toBe('"6"');
    expect(headers.has(bindingHeader)).toBe(false);
  },
);

it.each([
  ["another session for the same editor", 200, { session_id: replacementId }],
  ["revoked cookie session", 401, { detail: "Authentication required" }],
  ["unavailable authority", 503, { detail: "Unavailable" }],
  ["missing session ID in authority response", 200, { username: "editor" }],
] as const)(
  "does not forward a reviewed write: %s",
  async (_label, status, data) => {
    const write = vi.fn();
    fetchMock.mockImplementation(async (url, options) => {
      if (String(url) === `${backend}/api/v1/auth/session`) {
        expect(new Headers(options?.headers).get("Authorization")).toBe(
          "Bearer fixture-cookie",
        );
        return Response.json({ user_id: "same-editor", ...data }, { status });
      }
      write();
      return Response.json({}, { status: 201 });
    });
    const response = await POST(
      reviewedRequest({ [bindingHeader]: sessionId }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "reviewed_comment_session_unverified",
    });
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(write).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  },
);

it.each([
  {},
  { [bindingHeader]: "not-a-session" },
  { [bindingHeader]: `${sessionId}, ${replacementId}` },
  { [bindingHeader]: sessionId, cookie: "", Authorization: "Bearer ignored" },
])(
  "requires one valid binding and a cookie before calling upstream (%o)",
  async (headers) => {
    const response = await POST(
      reviewedRequest(headers as Record<string, string>),
    );
    expect(response.status).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it("keeps the same-origin gate ahead of session verification", async () => {
  const response = await POST(
    reviewedRequest({
      [bindingHeader]: sessionId,
      origin: "https://foreign.example",
    }),
  );
  expect(response.status).toBe(403);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("does not clear a replacement cookie when the backend revokes the matched session before the write", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json({ session_id: sessionId }))
    .mockResolvedValueOnce(Response.json({}, { status: 401 }));
  const response = await POST(reviewedRequest({ [bindingHeader]: sessionId }));
  expect(response.status).toBe(409);
  expect(response.headers.get("Set-Cookie")).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it.each(["GET", "PATCH"])(
  "binds personal settings %s to the initiating session without clearing a replacement cookie",
  async (method) => {
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    const request = new NextRequest(`${origin}${EDITOR_SETTINGS_PATH}`, {
      method,
      headers: {
        origin,
        cookie: "camera-path-session=actual-cookie",
        Authorization: "Bearer ignored",
        [EDITOR_SETTINGS_SESSION_HEADER]: sessionId,
      },
      ...(method === "PATCH" ? { body: '{"show_grid":false}' } : {}),
    });
    const response = await proxyApiRequest(request);
    expect(response.status).toBe(401);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
    const [[url, options]] = fetchMock.mock.calls;
    expect(String(url)).toBe(`${backend}${EDITOR_SETTINGS_PATH}`);
    const headers = new Headers(options?.headers);
    expect(headers.get("Authorization")).toBe("Bearer actual-cookie");
    expect(headers.get(EDITOR_SETTINGS_SESSION_HEADER)).toBe(sessionId);
  },
);

it("forwards an ordinary comment without a session preflight or binding", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({}, { status: 201 }));
  const response = await POST(
    new NextRequest(`${origin}${threadPath}`, {
      method: "POST",
      headers: {
        origin,
        cookie: "camera-path-session=fixture-cookie",
        "If-Match": '"6"',
      },
      body: '{"text":"Ordinary"}',
    }),
  );
  expect(response.status).toBe(201);
  expect(fetchMock).toHaveBeenCalledOnce();
  const [[url, options]] = fetchMock.mock.calls;
  expect(String(url)).toBe(`${backend}${threadPath}`);
  expect(new Headers(options?.headers).get("If-Match")).toBe('"6"');
});

it.each([200, 401, 404])(
  "binds a %s comment receipt read without affecting shared auth",
  async (status) => {
    const path = `/api/v1/projects/p/comment-pins/thread-receipts/${sessionId}`;
    fetchMock
      .mockResolvedValueOnce(Response.json({ session_id: sessionId }))
      .mockResolvedValueOnce(Response.json({ id: "pin" }, { status }));
    const request = new NextRequest(`${origin}${path}`, {
      headers: {
        cookie: "camera-path-session=fixture-cookie",
        [bindingHeader]: sessionId,
      },
    });
    const response = await proxyApiRequest(request);
    expect(response.status).toBe(status === 401 ? 409 : status);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [[check], [read, options]] = fetchMock.mock.calls;
    expect(String(check)).toBe(`${backend}/api/v1/auth/session`);
    expect(String(read)).toBe(`${backend}${path}`);
    expect(options?.method).toBe("GET");
    expect(options?.body).toBeUndefined();
    expect(new Headers(options?.headers).has(bindingHeader)).toBe(false);
  },
);

it("does not forward a receipt read for a replacement editor session", async () => {
  const path = `/api/v1/projects/p/comment-pins/thread-receipts/${sessionId}`;
  fetchMock.mockResolvedValueOnce(Response.json({ session_id: replacementId }));
  const request = new NextRequest(`${origin}${path}`, {
    headers: {
      cookie: "camera-path-session=fixture-cookie",
      [bindingHeader]: sessionId,
    },
  });
  const response = await proxyApiRequest(request);
  expect(response.status).toBe(409);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("Set-Cookie")).toBeNull();
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(String(fetchMock.mock.calls[0][0])).toBe(
    `${backend}/api/v1/auth/session`,
  );
});

it("does not forward a repaired comment using a replacement cookie session", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ session_id: replacementId }));
  const response = await POST(
    reviewedRequest({ [bindingHeader]: sessionId }, threadPath, ""),
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: "reviewed_comment_session_unverified",
  });
  expect(response.headers.get("Set-Cookie")).toBeNull();
  expect(fetchMock).toHaveBeenCalledOnce();
});

it("keeps the JWT in a Secure HttpOnly cookie and returns only session metadata to the UI", async () => {
  fetchMock.mockResolvedValue(
    Response.json({ access_token: "secret-jwt", expires_in: 28800 }),
  );
  const request = new NextRequest(`${origin}/api/v1/auth/login`, {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ username: "editor", password: "password" }),
  });
  const response = await proxyApiRequest(request);
  expect(await response.json()).toEqual({ expires_in: 28800 });
  const cookie = response.headers.get("set-cookie")!;
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("Secure");
  expect(cookie).toContain("SameSite=strict");
  expect(cookie).toContain("Max-Age=28800");
  const [url, options] = fetchMock.mock.calls[0];
  expect(String(url)).toBe(`${backend}/api/v1/auth/login`);
  expect(options!.body).toBe(request.body);
});

it("forwards cookie JWT, method, body, query and revision without trusting client Authorization", async () => {
  fetchMock.mockResolvedValue(
    Response.json({ id: "p" }, { headers: { ETag: '"7"' } }),
  );
  const request = new NextRequest(`${origin}/api/v1/projects/p?test=1`, {
    method: "PATCH",
    headers: {
      origin,
      cookie: "camera-path-session=real-token",
      Authorization: "Bearer forged",
      "If-Match": '"6"',
      "Content-Type": "application/json",
    },
    body: '{"name":"New"}',
  });
  const response = await proxyApiRequest(request);
  const [url, options] = fetchMock.mock.calls[0];
  expect(String(url)).toBe(`${backend}/api/v1/projects/p?test=1`);
  expect(options!.method).toBe("PATCH");
  expect(new Headers(options!.headers).get("Authorization")).toBe(
    "Bearer real-token",
  );
  expect(new Headers(options!.headers).get("If-Match")).toBe('"6"');
  expect(response.headers.get("ETag")).toBe('"7"');
  expect(response.headers.get("cache-control")).toBe("no-store");
});

it.each([undefined, "https://attacker.example"])(
  "rejects writes with missing or foreign Origin (%s)",
  async (supplied) => {
    const response = await proxyApiRequest(
      new NextRequest(`${origin}/api/v1/auth/login`, {
        method: "POST",
        headers: supplied ? { origin: supplied } : {},
      }),
    );
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it("preserves SSE streaming without reading/buffering the upstream stream", async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode('event: delta\ndata: {"text":"Hello"}\n\n'),
      );
      controller.close();
    },
  });
  fetchMock.mockResolvedValue(
    new Response(body, {
      headers: {
        "Content-Type": "text/event-stream",
        "X-Accel-Buffering": "no",
      },
    }),
  );
  const response = await proxyApiRequest(
    new NextRequest(`${origin}/api/v1/projects/p/chat/messages/stream`, {
      method: "POST",
      headers: { origin, cookie: "camera-path-session=token" },
    }),
  );
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(await response.text()).toContain('"Hello"');
});

it("forwards the pipeline SSE replay cursor on reconnect", async () => {
  fetchMock.mockResolvedValue(
    new Response("event: snapshot\ndata: []\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    }),
  );
  const response = await proxyApiRequest(
    new NextRequest(`${origin}/api/v1/projects/p/pipelines/events`, {
      headers: { "Last-Event-ID": "17", cookie: "camera-path-session=token" },
    }),
  );
  const [, options] = fetchMock.mock.calls[0] as [URL, RequestInit];
  expect(new Headers(options.headers).get("Last-Event-ID")).toBe("17");
  expect(response.headers.get("content-type")).toBe("text/event-stream");
});

it.each([
  [labelPath, [savedLabel]],
  [`${labelPath}/${savedLabel.id}`, savedLabel],
] as const)(
  "preserves authored scene label text on GET %s",
  async (path, data) => {
    vi.stubEnv("CAMERA_PATH_BACKEND_URL", loopbackBackend);
    fetchMock.mockResolvedValueOnce(
      Response.json(data, { headers: { ETag: '"7"' } }),
    );

    const response = await GET(new NextRequest(`${origin}${path}`));

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      `${loopbackBackend}${path}`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toBe('"7"');
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual(data);
  },
);

it.each([
  ["POST", POST, labelPath, 201, savedLabel.text],
  [
    "PATCH",
    PATCH,
    `${labelPath}/${savedLabel.id}`,
    200,
    `${savedLabel.text}\r\n`,
  ],
] as const)(
  "preserves authored Markdown in the scene label %s receipt",
  async (method, handler, path, status, text) => {
    vi.stubEnv("CAMERA_PATH_BACKEND_URL", loopbackBackend);
    const data = {
      ...savedLabel,
      text,
      format: "markdown",
      line_mode: "multiline",
    };
    const body = JSON.stringify({
      position: data.position,
      text: data.text,
      format: data.format,
      line_mode: data.line_mode,
    });
    fetchMock.mockResolvedValueOnce(
      Response.json(data, { status, headers: { ETag: '"8"' } }),
    );
    const request = new NextRequest(`${origin}${path}`, {
      method,
      headers: {
        origin,
        cookie: "camera-path-session=fixture-cookie",
        "Content-Type": "application/json",
        "If-Match": '"7"',
      },
      body,
    });

    const response = await handler(request);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [[url, options]] = fetchMock.mock.calls;
    expect(String(url)).toBe(`${loopbackBackend}${path}`);
    expect(options).toMatchObject({ method, body: request.body });
    expect(new Headers(options?.headers).get("If-Match")).toBe('"7"');
    expect(response.status).toBe(status);
    expect(response.headers.get("ETag")).toBe('"8"');
    expect(await response.json()).toEqual(data);
  },
);

it.each([backend, loopbackBackend])(
  "routes %s local content URLs through the proxy and leaves signed S3 URLs direct",
  async (backendAddress) => {
    vi.stubEnv("CAMERA_PATH_BACKEND_URL", backendAddress);
    fetchMock.mockResolvedValueOnce(
      Response.json([
        {
          upload_url: `${backendAddress}${libraryContentPath}`,
          download_url: "https://bucket.s3.amazonaws.com/a?signature=abc",
        },
      ]),
    );
    const response = await GET(new NextRequest(`${origin}/api/v1/library`));
    expect(await response.json()).toEqual([
      {
        upload_url: libraryContentPath,
        download_url: "https://bucket.s3.amazonaws.com/a?signature=abc",
      },
    ]);
  },
);

it("still rewrites local Library content URLs on project scene objects", async () => {
  vi.stubEnv("CAMERA_PATH_BACKEND_URL", loopbackBackend);
  fetchMock.mockResolvedValueOnce(
    Response.json([{ download_url: `${savedLabel.text}?file_id=model` }]),
  );
  const response = await GET(
    new NextRequest(`${origin}/api/v1/projects/p/scene-objects`),
  );
  expect(await response.json()).toEqual([
    { download_url: `${libraryContentPath}?file_id=model` },
  ]);
});

it("streams local binary uploads and forwards download ranges", async () => {
  fetchMock.mockResolvedValue(
    new Response(null, {
      status: 204,
      headers: { "Content-Type": "application/json" },
    }),
  );
  const request = new NextRequest(`${origin}/api/v1/library/a/content`, {
    method: "PUT",
    headers: {
      origin,
      cookie: "camera-path-session=token",
      "Content-Type": "application/octet-stream",
    },
    body: new Uint8Array([1, 2, 3]),
  });
  expect((await proxyApiRequest(request)).status).toBe(204);
  expect(fetchMock.mock.calls[0][1]!.body).toBe(request.body);
  fetchMock.mockResolvedValue(
    new Response(new Uint8Array([1, 2]), {
      status: 206,
      headers: { "Content-Range": "bytes 0-1/3" },
    }),
  );
  const download = await proxyApiRequest(
    new NextRequest(`${origin}/api/v1/library/a/content`, {
      headers: { Range: "bytes=0-1" },
    }),
  );
  expect(download.status).toBe(206);
  expect(download.headers.get("content-range")).toBe("bytes 0-1/3");
  expect(new Headers(fetchMock.mock.calls[1][1]!.headers).get("Range")).toBe(
    "bytes=0-1",
  );
});

it("keeps logout and ordinary unauthorized cookie cleanup, but makes session reads non-mutating", async () => {
  const logout = new NextRequest(`${origin}/api/v1/auth/logout`, {
    method: "POST",
    headers: { origin, cookie: "camera-path-session=token" },
  });
  fetchMock.mockResolvedValue(
    Response.json({ detail: "Unavailable" }, { status: 503 }),
  );
  expect((await proxyApiRequest(logout)).headers.get("set-cookie")).toBeNull();
  fetchMock.mockResolvedValue(
    new Response(null, {
      status: 204,
      headers: { "Content-Type": "application/json" },
    }),
  );
  expect((await proxyApiRequest(logout)).headers.get("set-cookie")).toContain(
    "Max-Age=0",
  );
  fetchMock.mockResolvedValue(
    Response.json({ detail: "Authentication required" }, { status: 401 }),
  );
  const session = await proxyApiRequest(
    new NextRequest(`${origin}/api/v1/auth/session`, {
      headers: { cookie: "camera-path-session=token" },
    }),
  );
  expect(session.status).toBe(401);
  expect(session.headers.get("set-cookie")).toBeNull();
  fetchMock.mockResolvedValueOnce(Response.json({}, { status: 401 }));
  expect(
    (
      await proxyApiRequest(new NextRequest(`${origin}/api/v1/library`))
    ).headers.get("set-cookie"),
  ).toContain("Max-Age=0");
});

it("accepts loopback browser Origin even when NextURL normalizes 127.0.0.1 to localhost", async () => {
  fetchMock.mockResolvedValue(
    new Response(null, {
      status: 204,
      headers: { "Content-Type": "application/json" },
    }),
  );
  const request = new NextRequest("http://127.0.0.1:3000/api/v1/auth/logout", {
    method: "POST",
    headers: { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" },
  });
  expect(request.nextUrl.host).toBe("localhost:3000");
  expect((await proxyApiRequest(request)).status).toBe(204);
  expect(fetchMock).toHaveBeenCalledOnce();
});

it("does not create an authenticated cookie after password-only challenge issuance", async () => {
  const challenge = {
    challenge_id: "pending-id",
    expires_in: 300,
    resend_after: 60,
  };
  fetchMock.mockResolvedValue(Response.json(challenge));
  const response = await proxyApiRequest(
    new NextRequest(`${origin}/api/v1/auth/login`, {
      method: "POST",
      headers: { origin, cookie: "camera-path-session=old-token" },
    }),
  );
  expect(await response.json()).toEqual(challenge);
  expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(response.headers.get("set-cookie")).not.toContain("pending-id");
});

it("only sets the HttpOnly session cookie after code verification", async () => {
  fetchMock.mockResolvedValue(
    Response.json({ access_token: "verified-jwt", expires_in: 28800 }),
  );
  const response = await proxyApiRequest(
    new NextRequest(`${origin}/api/v1/auth/verify`, {
      method: "POST",
      headers: { origin },
    }),
  );
  expect(await response.json()).toEqual({ expires_in: 28800 });
  expect(response.headers.get("set-cookie")).toContain("verified-jwt");
  expect(response.headers.get("set-cookie")).toContain("HttpOnly");
});

it.each(["GET", "POST"])(
  "isolates %s scene history requests to the initiating cookie",
  async (method) => {
    const path = `/api/v1/projects/p/scene-history${method === "POST" ? "/replay" : ""}`;
    const request = () =>
      new NextRequest(`${origin}${path}`, {
        method,
        headers: {
          origin,
          cookie: "camera-path-session=captured-cookie",
          [SCENE_HISTORY_SESSION_HEADER]: sessionId,
          "If-Match": '"6"',
        },
        ...(method === "POST"
          ? { body: '{"entry_id":5,"direction":"undo"}' }
          : {}),
      });

    // Same editor with a replacement session cannot forward the retired request.
    fetchMock.mockResolvedValueOnce(
      Response.json({ session_id: replacementId }),
    );
    const mismatch = await proxyApiRequest(request());
    expect(mismatch.status).toBe(401);
    expect(mismatch.headers.get("Set-Cookie")).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();

    fetchMock.mockClear();
    fetchMock
      .mockResolvedValueOnce(Response.json({ session_id: sessionId }))
      .mockResolvedValueOnce(Response.json({}, { status: 401 }));
    const retired = await proxyApiRequest(request());
    expect(retired.status).toBe(401);
    expect(retired.headers.get("Set-Cookie")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [[check, checked], [forward, forwarded]] = fetchMock.mock.calls;
    expect(String(check)).toBe(`${backend}/api/v1/auth/session`);
    expect(String(forward)).toBe(`${backend}${path}`);
    expect(new Headers(checked?.headers).get("Authorization")).toBe(
      "Bearer captured-cookie",
    );
    const headers = new Headers(forwarded?.headers);
    expect(headers.get("Authorization")).toBe("Bearer captured-cookie");
    expect(headers.get("If-Match")).toBe('"6"');
    expect(headers.has(SCENE_HISTORY_SESSION_HEADER)).toBe(false);
  },
);
