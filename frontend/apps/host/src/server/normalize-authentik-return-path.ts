const returnBase = new URL("https://camera-path.invalid");

export function normalizeAuthentikReturnPath(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    /[\s\\#]/.test(value)
  ) {
    return null;
  }
  try {
    const url = new URL(value, returnBase);
    // Reject encoded path delimiters and check the decoded path for API routes.
    if (/%(?:2f|5c|25)/i.test(url.pathname)) return null;
    const pathname = decodeURIComponent(url.pathname);
    if (
      url.origin !== returnBase.origin ||
      pathname.startsWith("//") ||
      [...pathname].some((char) => char < " " || char === "\x7f") ||
      /^\/api(?:\/|$)/i.test(pathname)
    ) {
      return null;
    }
    return url.pathname + url.search;
  } catch {
    return null;
  }
}
