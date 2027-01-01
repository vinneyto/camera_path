import { API_URL } from "@camera-path/api/config";
import { EDITOR_SETTINGS_PATH } from "@camera-path/api/identity/editor-settings-session";
import { PROJECT_DUPLICATE_SESSION_HEADER } from "@camera-path/api/identity/project-duplicate-session";
import { SCENE_HISTORY_PATH } from "@camera-path/api/identity/scene-history-session";
import type { ErrorResponse } from "@camera-path/types/api";

const revisions = new Map<string, number>();
const announcedRevisions = new Map<string, number>();
const revisionListeners = new Map<string, Set<() => void>>();

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly payload?: Partial<ErrorResponse>,
  ) {
    super(message);
  }
}

export class ProjectRevisionUnavailableError extends Error {}

export function rememberProjectRevision(projectId: string, revision: number) {
  const previous = getLatestObservedProjectRevision(projectId);
  revisions.set(projectId, Math.max(revision, revisions.get(projectId) ?? -1));
  notifyProjectRevision(projectId, previous);
}

export function forgetProjectRevision(projectId: string) {
  const previous = getLatestObservedProjectRevision(projectId);
  revisions.delete(projectId);
  announcedRevisions.delete(projectId);
  notifyProjectRevision(projectId, previous);
}

export function getProjectRevision(projectId: string) {
  return revisions.get(projectId);
}

export function rememberAnnouncedProjectRevision(
  projectId: string,
  revision: number,
) {
  const previous = getLatestObservedProjectRevision(projectId);
  announcedRevisions.set(
    projectId,
    Math.max(revision, announcedRevisions.get(projectId) ?? -1),
  );
  notifyProjectRevision(projectId, previous);
}

export function getLatestObservedProjectRevision(projectId: string) {
  // An event can invalidate a delayed receipt, but only HTTP sets If-Match.
  return Math.max(
    revisions.get(projectId) ?? -1,
    announcedRevisions.get(projectId) ?? -1,
  );
}

export function observeProjectRevision(
  projectId: string,
  listener: () => void,
) {
  const listeners = revisionListeners.get(projectId) ?? new Set<() => void>();
  revisionListeners.set(projectId, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && revisionListeners.get(projectId) === listeners)
      revisionListeners.delete(projectId);
  };
}

function notifyProjectRevision(projectId: string, previous: number) {
  if (getLatestObservedProjectRevision(projectId) !== previous)
    revisionListeners.get(projectId)?.forEach((listener) => listener());
}

export function orvalFetch<T>(url: string, options: RequestInit): Promise<T> {
  // The history shortcut owns both the exact reviewed If-Match and acceptance
  // of results; a late response must not update shared project/session state.
  if (SCENE_HISTORY_PATH.test(url))
    return fetchResource<T>(url, options, false, false);
  // Group operations must use the exact ETag the caller reviewed.
  if (
    options.method?.toUpperCase() === "POST" &&
    /^\/api\/v1\/projects\/[^/]+\/scene-objects\/(?:group|[^/]+\/ungroup)$/.test(
      url,
    )
  )
    return orvalFetchWithReviewedRevision<T>(url, options);
  return fetchResource<T>(url, options, true);
}

export function orvalFetchWithReviewedRevision<T>(
  url: string,
  options: RequestInit,
): Promise<T> {
  // Preserve the caller's If-Match for reviewed writes. Proposal-only writes
  // omit it and carry their own proposal revision in the body.
  return fetchResource<T>(url, options, false);
}

export function orvalFetchProposalOnly<T>(
  url: string,
  options: RequestInit,
): Promise<T> {
  const headers = new Headers(options.headers);
  headers.delete("If-Match");
  return fetchResource<T>(url, { ...options, headers }, false, false);
}

export function orvalFetchForNewProject<T>(
  url: string,
  options: RequestInit,
): Promise<T> {
  // The URL and If-Match name the source; the response and ETag name the copy.
  const bound = new Headers(options.headers).has(
    PROJECT_DUPLICATE_SESSION_HEADER,
  );
  return fetchResource<T>(url, options, false, false, !bound);
}

async function fetchResource<T>(
  url: string,
  options: RequestInit,
  useCachedRevision: boolean,
  rememberRevision = true,
  notifyAuthExpired = true,
): Promise<T> {
  const projectId = /^\/api\/v1\/projects\/([^/]+)/.exec(url)?.[1];
  const method = options.method?.toUpperCase() ?? "GET";
  const headers = new Headers(options.headers);
  if (options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (useCachedRevision && projectId && !["GET", "HEAD"].includes(method)) {
    const revision = revisions.get(projectId);
    if (revision === undefined) {
      throw new ProjectRevisionUnavailableError(
        "Project revision is unavailable; reload the project before editing.",
      );
    }
    headers.set("If-Match", `"${revision}"`);
  }

  let response = await fetch(`${API_URL}${url}`, {
    ...options,
    headers,
    cache: "no-store",
  });
  // Parallel resource reads can race with a mutation. Refetch an older response
  // so the separately cached resources converge on the latest project revision.
  const received = response.headers.get("ETag");
  const receivedRevision = received && /^"(\d+)"$/.exec(received)?.[1];
  if (
    projectId &&
    rememberRevision &&
    method === "GET" &&
    receivedRevision &&
    Number(receivedRevision) < (revisions.get(projectId) ?? 0)
  ) {
    response = await fetch(`${API_URL}${url}`, {
      ...options,
      headers,
      cache: "no-store",
    });
  }
  if (!response.ok) {
    if (
      response.status === 401 &&
      notifyAuthExpired &&
      typeof window !== "undefined" &&
      !SCENE_HISTORY_PATH.test(url) &&
      ![
        EDITOR_SETTINGS_PATH,
        // The session query itself accepts or discards this result. A late
        // 401 must not expire an unrelated replacement session.
        "/api/v1/auth/session",
        "/api/v1/auth/login",
        "/api/v1/auth/verify",
        "/api/v1/auth/resend",
      ].includes(url)
    ) {
      window.dispatchEvent(new Event("camera-path-auth-expired"));
    }
    const payload = (await response
      .json()
      .catch(() => null)) as Partial<ErrorResponse> | null;
    throw new ApiError(
      payload?.detail ?? `Request failed with status ${response.status}`,
      response.status,
      payload ?? undefined,
    );
  }

  if (projectId && rememberRevision) {
    const etag = response.headers.get("ETag");
    const revision = etag && /^"(\d+)"$/.exec(etag)?.[1];
    if (revision) rememberProjectRevision(projectId, Number(revision));
  }
  const mediaType = response.headers
    .get("Content-Type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
  let data: unknown;
  if (response.status !== 204) {
    data =
      mediaType?.startsWith("image/") ||
      mediaType === "application/octet-stream"
        ? await response.blob()
        : await response.json();
  }

  return {
    data,
    status: response.status,
    headers: response.headers,
  } as T;
}
