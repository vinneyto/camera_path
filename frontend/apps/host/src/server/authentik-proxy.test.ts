import { proxyApiRequest } from "@host/server/proxy-api-request";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const origin = "https://editor.example.test";
const backend = "https://backend.example.test";
const prefix = "/api/v1/auth/authentik";
const flowCookie = "__Host-camera-path-oidc";
const binding = "a".repeat(43);
const authorizeUrl =
  "https://idp.example.test/application/o/authorize/?state=state&redirect_uri=" +
  encodeURIComponent(`${origin}${prefix}/callback`);
const returnPath = "/cli/authorize?user_code=ABCD-2345";
const session = {
  access_token: "credential.fixture.jwt",
  expires_in: 900,
  token_type: "bearer",
  return_path: returnPath,
};
const fetchMock = vi.fn<typeof fetch>();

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

it("exposes the backend-selected method without setting cookies", async () => {
  fetchMock.mockResolvedValue(Response.json({ method: "authentik" }));
  const res = await proxyApiRequest(
    new NextRequest(`${origin}/api/v1/auth/method`),
  );
  expect(await res.json()).toEqual({ method: "authentik" });
  expect(res.headers.get("set-cookie")).toBeNull();
});

it("returns only the HTTPS IdP URL and keeps the browser binding host-only and HttpOnly", async () => {
  fetchMock.mockResolvedValue(
    Response.json({
      authorize_url: authorizeUrl,
      browser_binding: binding,
      extra: "secret",
    }),
  );
  const res = await proxyApiRequest(
    new NextRequest(`${origin}${prefix}/start`, {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        cookie: `camera-path-session=existing; ${flowCookie}=old-binding`,
      },
      body: JSON.stringify({ return_path: returnPath }),
    }),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ authorize_url: authorizeUrl });
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.cookies.getAll()).toEqual([
    expect.objectContaining({
      name: flowCookie,
      value: binding,
      maxAge: 300,
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
    }),
  ]);
  expect(res.headers.get("set-cookie")).not.toMatch(/domain=/i);
  const [[url, options]] = fetchMock.mock.calls;
  expect(String(url)).toBe(`${backend}${prefix}/start`);
  expect(options?.method).toBe("POST");
  expect(JSON.parse(String(options?.body))).toEqual({
    return_path: returnPath,
  });
  expect(new Headers(options?.headers).get("cookie")).toBeNull();
  expect(new Headers(options?.headers).get("authorization")).toBeNull();
});

it.each([undefined, "https://elsewhere.example.test"])(
  "blocks start with an untrusted Origin (%s)",
  async (source) => {
    const response = await proxyApiRequest(
      new NextRequest(`${origin}${prefix}/start`, {
        method: "POST",
        headers: {
          ...(source ? { origin: source } : {}),
          "content-type": "application/json",
        },
        body: JSON.stringify({ return_path: returnPath }),
      }),
    );
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it("keeps the return page but does not issue a flow cookie on an alternate hostname", async () => {
  fetchMock.mockResolvedValue(
    Response.json({ authorize_url: authorizeUrl, browser_binding: binding }),
  );
  const alternate = "https://www.example.test";
  const response = await proxyApiRequest(
    new NextRequest(`${alternate}${prefix}/start`, {
      method: "POST",
      headers: { origin: alternate, "content-type": "application/json" },
      body: JSON.stringify({ return_path: returnPath }),
    }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ authorize_url: origin + returnPath });
  expect(response.headers.get("set-cookie")).toBeNull();
});

it("refuses non-JSON start or malformed return paths without reaching upstream", async () => {
  const response = await proxyApiRequest(
    new NextRequest(`${origin}${prefix}/start`, {
      method: "POST",
      headers: { origin, "content-type": "text/plain" },
      body: JSON.stringify({ return_path: returnPath }),
    }),
  );
  expect(response.status).toBe(415);
  const badPath = await proxyApiRequest(
    new NextRequest(`${origin}${prefix}/start`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ return_path: "//elsewhere.example.test" }),
    }),
  );
  expect(badPath.status).toBe(400);
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([
  { authorize_url: "javascript:alert(1)", browser_binding: binding },
  { authorize_url: authorizeUrl, browser_binding: "invalid-binding" },
])("does not leak malformed upstream start metadata", async (payload) => {
  fetchMock.mockResolvedValue(Response.json(payload));
  const res = await proxyApiRequest(
    new NextRequest(`${origin}${prefix}/start`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ return_path: returnPath }),
    }),
  );
  expect(res.status).toBe(502);
  expect(await res.json()).toEqual({ detail: "Could not start sign-in" });
  expect(res.headers.get("set-cookie")).toBeNull();
});

it("forwards only the flow cookie on callback, sets the session, and sends a relative CLI redirect without a body", async () => {
  fetchMock.mockResolvedValue(
    Response.json(session, {
      headers: { "set-cookie": "unexpected=upstream" },
    }),
  );
  const res = await proxyApiRequest(
    new NextRequest(
      `${origin}${prefix}/callback?code=private-code&state=s%2B1`,
      {
        headers: {
          cookie: `camera-path-session=existing; unrelated=x; ${flowCookie}=${binding}`,
          authorization: "Bearer forged",
        },
      },
    ),
  );
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe(returnPath);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("content-type")).toBeNull();
  expect(await res.text()).toBe("");
  expect(res.cookies.getAll()).toHaveLength(2);
  expect(res.cookies.get(flowCookie)).toMatchObject({
    value: "",
    maxAge: 0,
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
  });
  expect(res.cookies.get("camera-path-session")).toMatchObject({
    value: session.access_token,
    maxAge: 900,
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    path: "/",
  });
  expect(res.cookies.has("unexpected")).toBe(false);
  const [[url, options]] = fetchMock.mock.calls;
  expect(String(url)).toBe(
    `${backend}${prefix}/callback?code=private-code&state=s%2B1`,
  );
  expect(options?.method).toBe("GET");
  expect(options?.redirect).toBe("manual");
  expect([...new Headers(options?.headers)]).toEqual([
    ["cookie", `${flowCookie}=${binding}`],
  ]);
});

it.each(["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])(
  "does not exchange or clear the flow cookie for callback %s",
  async (method) => {
    const res = await proxyApiRequest(
      new NextRequest(`${origin}${prefix}/callback?code=secret`, {
        method,
        headers: { origin, cookie: `${flowCookie}=${binding}` },
      }),
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it.each([
  `${prefix}/callback/`,
  `${prefix}/%63allback`,
  `/api/v1/auth%2fauthentik/start`,
  `${prefix}/st%61rt`,
  `${prefix}/start/`,
])("does not forward an alias to the Authentik upstream (%s)", async (path) => {
  const res = await proxyApiRequest(
    new NextRequest(`${origin}${path}`, {
      method: "POST",
      headers: { origin, cookie: `${flowCookie}=${binding}` },
    }),
  );
  expect(res.status).toBe(404);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("never forwards the flow cookie to another API", async () => {
  fetchMock.mockResolvedValue(
    Response.json({ username: "editor@example.test" }),
  );
  await proxyApiRequest(
    new NextRequest(`${origin}/api/v1/auth/session`, {
      headers: {
        cookie: `${flowCookie}=${binding}; camera-path-session=existing`,
      },
    }),
  );
  const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);
  expect(headers.get("cookie")).toBeNull();
  expect(headers.get("authorization")).toBe("Bearer existing");
});

it.each([
  "https://elsewhere.example.test/",
  "//elsewhere.example.test/",
  "/\\elsewhere.example.test/",
  "/projects/..//elsewhere.example.test/",
  "/%2Felsewhere.example.test/",
  "/\t/elsewhere.example.test/",
  "/projects/%2e%2e/api/v1/auth/session",
  "/%61pi/v1/auth/session",
  "/api",
])("fails closed for an unsafe callback return path (%j)", async (path) => {
  fetchMock.mockResolvedValue(Response.json({ ...session, return_path: path }));
  await expectCallbackFailure(binding);
});

it("clears only the flow cookie on upstream rejection, malformed response or missing binding", async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json(
      { error_description: "secret-provider-error" },
      { status: 401 },
    ),
  );
  fetchMock.mockResolvedValueOnce(new Response("invalid response"));
  fetchMock.mockRejectedValueOnce(new Error("unavailable"));
  await expectCallbackFailure(binding);
  await expectCallbackFailure(binding);
  await expectCallbackFailure(binding);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  await expectCallbackFailure(undefined);
  await expectCallbackFailure("malformed");
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

async function expectCallbackFailure(browserBinding: string | undefined) {
  const res = await proxyApiRequest(
    new NextRequest(
      `${origin}${prefix}/callback?code=private&error=identity-provider-error`,
      {
        headers: {
          cookie: [
            "camera-path-session=existing",
            ...(browserBinding ? [`${flowCookie}=${browserBinding}`] : []),
          ].join("; "),
        },
      },
    ),
  );
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe("/?sign-in=failed");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await res.text()).toBe("");
  expect(res.cookies.getAll()).toEqual([
    expect.objectContaining({
      name: flowCookie,
      value: "",
      maxAge: 0,
      path: "/",
      secure: true,
    }),
  ]);
}
