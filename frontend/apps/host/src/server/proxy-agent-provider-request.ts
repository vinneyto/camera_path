import { NextRequest, NextResponse } from "next/server";
import {
  AGENT_PROVIDER_SESSION_HEADER,
  AGENT_PROVIDER_TEST_PATH,
} from "@camera-path/api/identity/agent-provider-session";
import {
  agentProviderModels,
  agentProviderTestStatuses,
} from "@camera-path/api/resources/agent-provider-options";
import { verifyBoundEditorSession } from "./verify-bound-editor-session";

/** Forward only with the initiating browser session and project a safe response. */
export async function proxyAgentProviderRequest(
  request: NextRequest,
  backend: URL,
  token: string | undefined,
): Promise<NextResponse> {
  const headers = { "Cache-Control": "no-store" };
  const reject = (status: number) =>
    NextResponse.json(
      { detail: "Agent provider request failed." },
      { status, headers },
    );

  const path = request.nextUrl.pathname;
  const test = path === AGENT_PROVIDER_TEST_PATH;
  const method = request.method;
  if (test ? method !== "POST" : method !== "GET" && method !== "PUT") {
    return new NextResponse(null, {
      status: 405,
      headers: { ...headers, Allow: test ? "POST" : "GET, PUT" },
    });
  }
  if (!token) return reject(401);
  const verified = await verifyBoundEditorSession(
    backend,
    token,
    request.headers.get(AGENT_PROVIDER_SESSION_HEADER),
    request.signal,
    "read",
  );
  if (verified !== "verified") return reject(verified);

  try {
    const upstream = await fetch(new URL(path, backend), {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      ...(method !== "GET" ? { body: request.body, duplex: "half" } : {}),
      cache: "no-store",
      redirect: "error",
      signal: request.signal,
    } as RequestInit);
    if (!upstream.ok) {
      // Validation/provider errors can include the submitted key. Never relay
      // their body or headers, including Set-Cookie on a delayed auth denial.
      void upstream.body?.cancel().catch(() => undefined);
      return reject(
        upstream.status >= 400 && upstream.status <= 599
          ? upstream.status
          : 502,
      );
    }
    if (upstream.status !== 200) return reject(502);
    const data = await upstream.json();
    if (!data || typeof data !== "object") return reject(502);
    if (test) {
      const { status } = data;
      if (
        typeof status !== "string" ||
        !Object.hasOwn(agentProviderTestStatuses, status)
      )
        return reject(502);
      return NextResponse.json({ status }, { headers });
    }
    const { provider, model, reasoning_effort, has_api_key } = data;
    if (
      provider !== "openai" ||
      typeof model !== "string" ||
      !Object.hasOwn(agentProviderModels, model) ||
      reasoning_effort !== "medium" ||
      typeof has_api_key !== "boolean"
    )
      return reject(502);
    return NextResponse.json(
      { provider, model, reasoning_effort, has_api_key },
      { headers },
    );
  } catch {
    return reject(502);
  }
}
