const sessionIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function verifyReviewedCommentSession(
  backend: URL,
  token: string | undefined,
  expectedSessionId: string | null,
  signal: AbortSignal,
  purpose: "read" | "write",
): Promise<"verified" | 401 | 502 | 503> {
  if (!token || !expectedSessionId || !sessionIdPattern.test(expectedSessionId))
    return 401;

  try {
    // The expectation is not authentication. Ask the authority to validate the
    // exact cookie bearer we are about to forward, including DB revocation.
    const response = await fetch(new URL("/api/v1/auth/session", backend), {
      headers: {
        Authorization: `Bearer ${token}`,
        "Cache-Control": "no-store",
      },
      cache: "no-store",
      redirect: "error",
      signal,
    });
    if (response.status === 401) return 401;
    if (response.status === 503) return 503;
    if (!response.ok || (purpose === "read" && response.status !== 200))
      return 502;
    const session = (await response.json()) as {
      session_id?: unknown;
      username?: unknown;
      user_id?: unknown;
    } | null;
    const id = session?.session_id;
    if (typeof id !== "string" || !sessionIdPattern.test(id)) return 502;
    // Reads distinguish malformed authority responses from actual denials.
    // Reviewed writes keep their existing matching-ID check and 409 contract.
    if (
      purpose === "read" &&
      (typeof session?.username !== "string" ||
        typeof session.user_id !== "string")
    )
      return 502;
    return id === expectedSessionId ? "verified" : 401;
  } catch {
    return 502;
  }
}
