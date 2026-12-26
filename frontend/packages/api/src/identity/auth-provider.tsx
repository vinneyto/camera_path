"use client";
import { getEditorSession } from "@camera-path/api/client/generated/client";
import { ApiError, orvalFetch } from "@camera-path/api/client/orval-fetch";
import type {
  ChallengeResponse,
  ChangePasswordRequest,
} from "@camera-path/types/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createEditorSettingsAuth } from "./create-editor-settings-auth";
import { editorSessionQueryKey as SESSION_KEY } from "./editor-session-query-key";

interface AuthContextValue {
  canEdit: boolean;
  loading: boolean;
  username: string | null;
  userId: string | null;
  sessionId: string | null;
  error: Error | null;
  pending: boolean;
  challenge: ChallengeResponse | null;
  editorSettingsAuth: Pick<
    ReturnType<typeof createEditorSettingsAuth>,
    "read" | "subscribe"
  >;
  login: (username: string, password: string) => Promise<boolean>;
  verify: (code: string) => Promise<void>;
  resend: () => Promise<void>;
  cancelLogin: () => void;
  changePassword: (data: ChangePasswordRequest) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const [editorSettingsAuth] = useState(() =>
    createEditorSettingsAuth(queryClient),
  );
  const [challenge, setChallenge] = useState<ChallengeResponse | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const session = useQuery({
    queryKey: SESSION_KEY,
    // Evaluate the fence when TanStack schedules a read, not at React render.
    enabled: editorSettingsAuth.canReadSession,
    queryFn: async ({ signal }) => {
      editorSettingsAuth.startAttempt(signal);
      try {
        const response = await getEditorSession({ signal });
        return response.data;
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) return null;
        throw error;
      }
    },
    retry: false,
    // Let an offline check fail locally instead of leaving startup edits queued
    // behind a paused fetch. Reconnection can still confirm a session later.
    networkMode: "always",
    refetchOnReconnect: true,
    refetchOnWindowFocus: true,
    refetchInterval: () =>
      editorSettingsAuth.canReadSession() ? 60_000 : false,
  });

  const editor = session.isError ? null : (session.data?.username ?? null);
  const userId = session.isError ? null : (session.data?.user_id ?? null);
  const previousEditor = useRef({ editor, userId });
  useLayoutEffect(() => {
    const previous = previousEditor.current;
    previousEditor.current = { editor, userId };
    if (
      previous.editor === null ||
      (previous.editor === editor && previous.userId === userId)
    )
      return;
    // Drop old authenticated caches, including requests in flight. Public
    // Library queries have separate keys and never send a session cookie.
    queryClient.removeQueries({
      predicate: ({ meta, queryKey }) =>
        typeof meta?.commentThreadProjectId === "string" ||
        (meta?.privateLibrary === true &&
          Array.isArray(queryKey[1]) &&
          queryKey[1][1] === previous.editor),
    });
  }, [editor, userId, queryClient]);

  useLayoutEffect(() => {
    const unsubscribe = editorSettingsAuth.observe();
    const expire = () => {
      const transition = editorSettingsAuth.beginTransition();
      transition.confirmGuest();
      transition.finish();
    };
    window.addEventListener("camera-path-auth-expired", expire);
    return () => {
      unsubscribe();
      window.removeEventListener("camera-path-auth-expired", expire);
    };
  }, [editorSettingsAuth, queryClient]);

  async function login(username: string, password: string) {
    const transition = editorSettingsAuth.beginTransition();
    setPending(true);
    setError(null);
    try {
      await transition.cancelled;
      const response = await orvalFetch<{
        data: ChallengeResponse | { expires_in: number };
      }>("/api/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password }),
      });
      if ("challenge_id" in response.data) {
        setChallenge(response.data);
        transition.confirmGuest();
        return false;
      }
      setChallenge(null);
      await transition.refresh();
      return true;
    } catch (error) {
      setError(error instanceof Error ? error : new Error("Sign in failed"));
      throw error;
    } finally {
      transition.finish();
      setPending(false);
    }
  }

  async function verify(code: string) {
    if (!challenge || pending) return;
    const transition = editorSettingsAuth.beginTransition();
    setPending(true);
    setError(null);
    try {
      await transition.cancelled;
      await orvalFetch("/api/v1/auth/verify", {
        method: "POST",
        body: JSON.stringify({ challenge_id: challenge.challenge_id, code }),
      });
      setChallenge(null);
      await transition.refresh();
    } catch (error) {
      setError(
        error instanceof Error ? error : new Error("Verification failed"),
      );
      throw error;
    } finally {
      transition.finish();
      setPending(false);
    }
  }

  async function resend() {
    if (!challenge || pending) return;
    setPending(true);
    setError(null);
    try {
      const response = await orvalFetch<{ data: ChallengeResponse }>(
        "/api/v1/auth/resend",
        {
          method: "POST",
          body: JSON.stringify({ challenge_id: challenge.challenge_id }),
        },
      );
      setChallenge(response.data);
    } catch (error) {
      setError(error instanceof Error ? error : new Error("Resend failed"));
      throw error;
    } finally {
      setPending(false);
    }
  }

  function cancelLogin() {
    setChallenge(null);
    setError(null);
  }

  async function changePassword(data: ChangePasswordRequest) {
    const transition = editorSettingsAuth.beginTransition();
    setPending(true);
    try {
      try {
        await transition.cancelled;
        await orvalFetch("/api/v1/auth/change-password", {
          method: "POST",
          body: JSON.stringify(data),
        });
      } finally {
        setPending(false);
      }
      await transition.refresh();
    } finally {
      transition.finish();
    }
  }

  async function logout() {
    const transition = editorSettingsAuth.beginTransition();
    setPending(true);
    setError(null);
    try {
      await transition.cancelled;
      await orvalFetch("/api/v1/auth/logout", { method: "POST" });
      transition.confirmGuest();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401)
        transition.confirmGuest();
      else
        setError(error instanceof Error ? error : new Error("Sign out failed"));
    } finally {
      transition.finish();
      setPending(false);
    }
  }

  return (
    <AuthContext.Provider
      value={{
        canEdit: editor !== null,
        loading: session.isPending,
        username: session.data?.username ?? null,
        userId,
        sessionId: editor ? (session.data?.session_id ?? null) : null,
        error: error ?? session.error,
        pending,
        challenge,
        editorSettingsAuth,
        login,
        verify,
        resend,
        cancelLogin,
        changePassword,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error("AuthProvider is required");
  return value;
}
