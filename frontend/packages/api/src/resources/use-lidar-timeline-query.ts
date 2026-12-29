"use client";
import {
  getLidarTimeline,
  useGetLidarTimeline,
} from "../client/generated/client";
import { ApiError } from "../client/orval-fetch";
import { useAuth } from "../identity/auth-provider";
import type { EditorSettingsAuth } from "../identity/create-editor-settings-auth";
import {
  useQueryClient,
  type Query,
  type UseQueryOptions,
} from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";

type Response = Awaited<ReturnType<typeof getLidarTimeline>>;
type ReadOptions = Pick<
  UseQueryOptions<Response, ApiError>,
  "enabled" | "notifyOnChangeProps"
>;

// A query's identity limits this evidence to one client, project and cache
// lifetime. The accepted session snapshot also fences in-flight and ABA reads.
type ScopedRead = { owner: object; scope: EditorSettingsAuth };
const evidence = new WeakMap<object, ScopedRead | { denial: ApiError }>();

// TanStack gives each fetch cycle a new signal, reused by retries and callers
// joining it. Only a pristine query's initial observer read is public startup.
const seenReads = new WeakSet<Query>();
const publicStartupReads = new WeakMap<AbortSignal, ScopedRead>();

function isSettled(scope: EditorSettingsAuth) {
  return scope.kind === "editor" || scope.kind === "guest";
}

function isReadInScope(start: EditorSettingsAuth, current: EditorSettingsAuth) {
  return (
    start === current ||
    // Session discovery can fail before or after a public startup GET. Match
    // the bootstrap attempt, which is not carried across credential changes.
    (start.kind === "bootstrap" &&
      current.kind === "failed" &&
      start.attempt === current.attempt)
  );
}

function rememberPublicStartup(
  query: Query,
  fetch: { readonly signal: AbortSignal },
  read: ScopedRead,
) {
  if (seenReads.has(query)) return;
  seenReads.add(query);
  const isPristine = () =>
    query.state.data === undefined &&
    !query.isFetched() &&
    !query.state.isInvalidated;
  if (
    !query.getObserversCount() ||
    !isPristine() ||
    isSettled(read.scope) ||
    read.scope.kind === "transition"
  )
    return;

  // Reading this getter marks the signal as consumed in TanStack. Leave it
  // untouched for ordinary refetches so their cancellation stays unchanged.
  const { signal } = fetch;
  publicStartupReads.set(signal, read);
  signal.addEventListener(
    "abort",
    () => {
      // Strict Mode can abandon the initial read before leaving any cache state.
      // Only an unobserved, still-pristine cancellation permits a new startup.
      if (!query.getObserversCount() && isPristine()) seenReads.delete(query);
    },
    { once: true },
  );
}

export function useLidarTimelineQuery(
  projectId: string,
  {
    establishWorkspace = false,
    ...options
  }: ReadOptions & { establishWorkspace?: boolean } = {},
) {
  const client = useQueryClient();
  const { editorSettingsAuth: session } = useAuth();
  const scope = useSyncExternalStore(
    session.subscribe,
    session.read,
    session.read,
  );
  const settled = isSettled(scope);
  const query = useGetLidarTimeline<Response, ApiError>(projectId, {
    query: {
      ...options,
      behavior: {
        onFetch(fetch, owner) {
          // Bind the initiating scope before TanStack can pause an offline
          // cycle. queryFn runs only on transport and may see a replacement.
          rememberPublicStartup(owner, fetch, {
            owner: session,
            scope: session.read(),
          });
        },
      },
      async queryFn({ signal, client: fetchClient, queryKey }) {
        const owner = fetchClient
          .getQueryCache()
          .find({ queryKey, exact: true });
        const startingScope = session.read();
        try {
          const response = await getLidarTimeline(projectId, { signal });
          const currentScope = session.read();
          const startup = publicStartupReads.get(signal);
          if (
            owner &&
            !signal.aborted &&
            isReadInScope(startingScope, currentScope) &&
            (isSettled(startingScope) ||
              (startup?.owner === session &&
                isReadInScope(startup.scope, startingScope) &&
                isReadInScope(startup.scope, currentScope) &&
                !evidence.has(owner))) &&
            response.status === 200
          )
            evidence.set(owner, { owner: session, scope: startingScope });
          return response;
        } catch (error) {
          if (
            owner &&
            !signal.aborted &&
            error instanceof ApiError &&
            [401, 403, 404].includes(error.status)
          ) {
            // Record the denial at the first response, not the last retry's error.
            // A 401 expires the session in transport before reaching this catch.
            // It must still revoke the previous success for this query.
            const previous = evidence.get(owner);
            evidence.set(owner, {
              denial:
                previous && "denial" in previous ? previous.denial : error,
            });
          }
          throw error;
        }
      },
    },
  });
  const owner = client
    .getQueryCache()
    .find({ queryKey: query.queryKey, exact: true });
  const record = owner && evidence.get(owner);
  const denied = record && "denial" in record ? record.denial : undefined;
  const hasScopedRead =
    !!record &&
    "owner" in record &&
    record.owner === session &&
    isReadInScope(record.scope, scope);
  // The cache payload is separate evidence: Apply may publish it without an
  // observer GET. A publication neither confers nor revokes transport authority.
  const readableInScope = settled && hasScopedRead;
  // A direct cold public read can render during ordinary startup, even when
  // the session endpoint is unavailable. It never grants the 503 exception.
  const coldPublicRead = !settled && hasScopedRead;
  const needsWorkspaceRead = establishWorkspace && !readableInScope;
  const discoverInScope =
    needsWorkspaceRead &&
    settled &&
    query.isSuccess &&
    query.fetchStatus === "idle";
  const isConfirmingWorkspaceRead =
    needsWorkspaceRead && !coldPublicRead && !denied && query.isSuccess;
  const { refetch } = query;
  useEffect(() => {
    if (discoverInScope) void refetch({ cancelRefetch: false });
  }, [discoverInScope, refetch]);
  return {
    ...query,
    denied,
    readableInScope,
    isConfirmingWorkspaceRead,
  };
}
