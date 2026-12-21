const sessionIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function verifyReviewedCommentSession(
  backend: URL,
  token: string | undefined,
  expectedSessionId: string | null,
  signal: AbortSignal,
): Promise<boolean> {
  if (!token || !expectedSessionId || !sessionIdPattern.test(expectedSessionId))
    return false;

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
    if (!response.ok) return false;
    const session = (await response.json()) as { session_id?: unknown } | null;
    return session?.session_id === expectedSessionId;
  } catch {
    return false;
  }
}
