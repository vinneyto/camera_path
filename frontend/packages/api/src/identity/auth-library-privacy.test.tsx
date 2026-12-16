// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useLibraryAssetResource } from "../resources/use-library-asset-resource";
import { useLibraryCatalog } from "../resources/use-library-catalog";
import { AuthProvider, useAuth } from "./auth-provider";

function Library() {
  const { logout } = useAuth();
  const catalog = useLibraryCatalog();
  const asset = useLibraryAssetResource("private-screenshot");
  return (
    <>
      <button onClick={() => void logout()}>Logout</button>
      <p>{catalog.data?.data.map(({ name }) => name).join(", ")}</p>
      <p>{asset.data?.data.name}</p>
    </>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each(["logout", "expired"])(
  "removes authenticated Library list and detail on %s without reusing private metadata",
  async (transition) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    const publicAsset = { id: "public", name: "Public asset" };
    const privateAsset = {
      id: "private-screenshot",
      name: "Private annotation",
    };
    const receivedCredentials: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/auth/session"))
          return Response.json({ username: "editor@example.test" });
        if (url.endsWith("/auth/logout"))
          return new Response(null, { status: 204 });
        const editor = init?.credentials === "same-origin";
        if (init?.credentials) receivedCredentials.push(init.credentials);
        if (url.endsWith("/library"))
          return Response.json(
            editor ? [publicAsset, privateAsset] : [publicAsset],
          );
        if (url.endsWith("/library/private-screenshot"))
          return editor
            ? Response.json(privateAsset)
            : Response.json({ detail: "Not found" }, { status: 404 });
        throw new Error(`Unexpected request: ${url}`);
      }),
    );
    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <Library />
        </AuthProvider>
      </QueryClientProvider>,
    );
    await screen.findByText("Public asset, Private annotation");
    await screen.findByText("Private annotation");
    const getPrivateKeys = () =>
      client
        .getQueryCache()
        .getAll()
        .filter((query) => query.meta?.privateLibrary)
        .map((query) => query.queryKey);
    expect(getPrivateKeys()).toHaveLength(2);
    if (transition === "logout") {
      fireEvent.click(screen.getByRole("button", { name: "Logout" }));
    } else {
      act(() => window.dispatchEvent(new Event("camera-path-auth-expired")));
    }
    await screen.findByText("Public asset");
    await waitFor(() => expect(getPrivateKeys()).toEqual([]));
    expect(screen.queryByText(/Private annotation/)).toBeNull();
    expect(receivedCredentials).toContain("omit");
    client.clear();
  },
);
