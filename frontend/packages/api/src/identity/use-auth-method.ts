"use client";

import { useQuery } from "@tanstack/react-query";
import { ApiError, orvalFetch } from "../client/orval-fetch";

export function useAuthMethod() {
  return useQuery({
    queryKey: ["auth-method"],
    queryFn: async ({ signal }) => {
      try {
        const { data } = await orvalFetch<{ data: { method: unknown } }>(
          "/api/v1/auth/method",
          { method: "GET", signal },
        );
        if (data?.method === "password" || data?.method === "authentik") {
          return data.method;
        }
      } catch (error) {
        // The pre-Authentik API did not have method discovery. The backend,
        // not this UI selection, decides whether password sign-in is allowed.
        if (error instanceof ApiError && error.status === 404)
          return "password";
        throw error;
      }
      throw new Error("Sign-in method unavailable");
    },
    retry: false,
    staleTime: 60_000,
  });
}
