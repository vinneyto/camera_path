import {
  AGENT_PROVIDER_PATH as path,
  AGENT_PROVIDER_SESSION_HEADER as sessionHeader,
  AGENT_PROVIDER_TEST_PATH as testPath,
} from "@camera-path/api/identity/agent-provider-session";
import { proxyApiRequest } from "@host/server/proxy-api-request";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const origin = "https://fixture.invalid";
const backend = "https://backend.invalid";
const sessionId = "00000000-0000-4000-8000-000000000001";
const otherSessionId = "00000000-0000-4000-8000-000000000002";
const session = {
  session_id: sessionId,
  username: "local editor",
  user_id: "synthetic-editor",
};
const config = {
  provider: "openai",
  model: "gpt-6.2-sol",
  reasoning_effort: "medium",
  has_api_key: true,
};
const candidate = "synthetic-must-not-return-or-log";
const fetchMock = vi.fn<typeof fetch>();

function request(
  method = "GET",
  url = path,
  overrides: Record<string, string> = {},
) {
  return new NextRequest(`${origin}${url}`, {
    method,
    headers: {
      origin,
      cookie: "camera-path-session=synthetic-cookie",
      [sessionHeader]: sessionId,
      "Content-Type": "application/json",
      ...overrides,
    },
    body:
      method === "GET"
        ? undefined
        : JSON.stringify({ model: config.model, api_key: candidate }),
  });
}

beforeEach(() => {
  vi.stubEnv("CAMERA_PATH_BACKEND_URL", backend);
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([
  ["GET", path, { cookie: "", Authorization: "Bearer ignored" }, 401],
  ["PUT", path, { [sessionHeader]: "" }, 401],
  ["POST", testPath, { origin: "https://foreign.invalid" }, 403],
  ["POST", path, {}, 405],
])(
  "does not contact upstream for a rejected %s %s request",
  async (method, url, overrides, status) => {
    const response = await proxyApiRequest(
      request(method, url, overrides as Record<string, string>),
    );
    expect(response.status).toBe(status);
    expect(response.headers.has("Set-Cookie")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it.each([
  ["GET", `${path}/`],
  ["GET", path.replace("agent-provider", "agent%2Dprovider")],
  ["PUT", path.replace("/admin/", "/admin%2F")],
  ["POST", testPath.replace("/test", "/%74est")],
  ["POST", `${testPath}/`],
])(
  "rejects noncanonical provider route %s %s without forwarding",
  async (method, url) => {
    fetchMock.mockResolvedValue(Response.json({}, { status: 418 }));
    const response = await proxyApiRequest(request(method, url));
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.has("Set-Cookie")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it.each([
  [200, { ...session, session_id: otherSessionId }, 401],
  [401, { detail: candidate }, 401],
  [503, { detail: candidate }, 503],
  [200, { session_id: sessionId }, 502],
])(
  "does not forward a key when session verification cannot confirm the initiating session",
  async (upstreamStatus, body, status) => {
    fetchMock.mockResolvedValueOnce(
      Response.json(body, { status: upstreamStatus }),
    );
    const response = await proxyApiRequest(request("PUT"));
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.has("Set-Cookie")).toBe(false);
    expect(await response.text()).not.toContain(candidate);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      `${backend}/api/v1/auth/session`,
    ]);
  },
);

it.each([
  ["GET", path, config],
  ["PUT", path, config],
  ["POST", testPath, { status: "connected" }],
])(
  "binds %s %s to the authenticated session and returns only safe metadata",
  async (method, url, payload) => {
    fetchMock.mockResolvedValueOnce(Response.json(session));
    fetchMock.mockImplementationOnce(async (_url, init) => {
      if (method === "GET") expect(init?.body).toBeUndefined();
      else
        expect(await new Response(init?.body).json()).toEqual({
          model: config.model,
          api_key: candidate,
        });
      return Response.json(
        { ...payload, api_key: candidate, other: { detail: candidate } },
        {
          headers: {
            "Set-Cookie": "upstream=not-for-browser",
            "X-Provider-Detail": candidate,
          },
        },
      );
    });
    const response = await proxyApiRequest(request(method, url));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.has("Set-Cookie")).toBe(false);
    expect(response.headers.has("X-Provider-Detail")).toBe(false);
    expect(await response.json()).toEqual(payload);
    expect(fetchMock.mock.calls.map(([callUrl]) => String(callUrl))).toEqual([
      `${backend}/api/v1/auth/session`,
      `${backend}${url}`,
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer synthetic-cookie",
      );
      expect(new Headers(init?.headers).has(sessionHeader)).toBe(false);
      expect(init).toMatchObject({ cache: "no-store", redirect: "error" });
    }
  },
);

it.each([
  [path, 401, { detail: candidate }, 401],
  [path, 422, { detail: [{ input: candidate }] }, 422],
  [path, 503, { detail: candidate }, 503],
  [path, 200, { ...config, model: candidate }, 502],
  [testPath, 200, { status: candidate }, 502],
])(
  "sanitizes %s status %i and never expires the browser session",
  async (url, upstreamStatus, payload, status) => {
    fetchMock.mockResolvedValueOnce(Response.json(session));
    fetchMock.mockResolvedValueOnce(
      Response.json(payload, {
        status: upstreamStatus,
        headers: { "Set-Cookie": "camera-path-session=retired" },
      }),
    );
    const response = await proxyApiRequest(
      request(url === path ? "PUT" : "POST", url),
    );
    expect(response.status).toBe(status);
    expect(response.headers.has("Set-Cookie")).toBe(false);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      detail: "Agent provider request failed.",
    });
  },
);
