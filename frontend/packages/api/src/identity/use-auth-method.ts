"use client";

import { useQuery } from "@tanstack/react-query";
import { orvalFetch } from "../client/orval-fetch";

export function useAuthMethod() {
  return useQuery({
    queryKey: ["auth-method"],
    queryFn: async ({ signal }) => {
      const { data } = await orvalFetch<{ data: { method: unknown } }>(
        "/api/v1/auth/method",
        { method: "GET", signal },
      );
      if (data?.method !== "password" && data?.method !== "authentik") {
        throw new Error("Sign-in method unavailable");
      }
      return data.method;
    },
    retry: false,
    staleTime: 60_000,
  });
}
