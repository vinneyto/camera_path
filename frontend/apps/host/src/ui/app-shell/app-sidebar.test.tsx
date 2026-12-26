// @vitest-environment happy-dom
import { slots as identity } from "@camera-path/feature-identity";
import type { ComponentProps } from "react";
import { SlotProvider } from "@camera-path/slots";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AppSidebar } from "./app-sidebar";

const route = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => route.pathname }));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true, username: "editor" }),
}));
vi.mock("@camera-path/api/identity/use-confirmed-editor-session", () => ({
  useConfirmedEditorSession: () => null,
}));
vi.mock("@camera-path/api/identity/use-auth-method", () => ({
  useAuthMethod: () => ({ data: "password" }),
}));
vi.mock(
  import("@camera-path/api/client/generated/client"),
  async (original) => ({
    ...(await original()),
    useGetTelegramLink: vi.fn().mockReturnValue({}),
  }),
);
vi.mock("next/link", () => ({
  default: ({
    onNavigate,
    ...props
  }: ComponentProps<"a"> & { onNavigate?: () => void }) => (
    <a
      {...props}
      onClick={(event) => {
        event.preventDefault();
        onNavigate?.();
      }}
    />
  ),
}));
vi.mock("./inference-worker-indicator", () => ({
  InferenceWorkerIndicator: () => null,
}));

afterEach(cleanup);

it.each([
  ["/", "Projects"],
  ["/projects/scene", "Projects"],
  ["/library", "Library"],
  ["/library/cloud", "Library"],
  ["/jobs", "Jobs"],
  ["/jobs/job-1", "Jobs"],
  ["/unknown", null],
])("highlights the current section at %s", (pathname, active) => {
  route.pathname = pathname;
  render(
    <SlotProvider features={[]}>
      <AppSidebar />
    </SlotProvider>,
  );
  const links = {
    Projects: "/",
    Library: "/library",
    Jobs: "/jobs",
  };
  for (const [label, href] of Object.entries(links)) {
    const link = screen.getByRole("link", { name: label });
    expect(link.getAttribute("aria-current")).toBe(
      label === active ? "page" : null,
    );
    expect(link.getAttribute("href")).toBe(href);
  }
  expect(screen.getAllByRole("link", { name: "Jobs" })).toHaveLength(1);
});

it("does not offer the retired SIFT Lab in desktop navigation", () => {
  route.pathname = "/";
  render(
    <SlotProvider features={[]}>
      <AppSidebar />
    </SlotProvider>,
  );
  expect(
    screen.getAllByRole("link").map((link) => link.getAttribute("href")),
  ).not.toContain("/sift");
});

it("opens Profile and switches to Editor from the persistent sidebar", async () => {
  render(
    <SlotProvider
      features={[
        {
          profile: { account: [() => <p>Current account</p>] },
          settings: {
            editor: [
              () => (
                <label>
                  Show grid
                  <input type="checkbox" />
                </label>
              ),
            ],
          },
        },
      ]}
    >
      <AppSidebar />
    </SlotProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Profile & settings" }));
  expect(
    await screen.findByRole("dialog", { name: "Profile & settings" }),
  ).toBeTruthy();
  expect(screen.getByRole("tabpanel", { name: "Profile" })).toBeTruthy();
  expect(screen.queryByRole("checkbox", { name: "Show grid" })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Editor" }));
  expect(screen.queryByRole("tabpanel", { name: "Profile" })).toBeNull();
  expect(screen.getByRole("checkbox", { name: "Show grid" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("dismisses profile settings when navigating to change the password", async () => {
  render(
    <SlotProvider features={[identity]}>
      <AppSidebar />
    </SlotProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Profile & settings" }));
  const changePassword = await screen.findByRole("link", {
    name: "Change password",
  });
  expect(changePassword.getAttribute("href")).toBe("/change-password");
  fireEvent.click(changePassword);
  expect(screen.queryByRole("dialog")).toBeNull();
});
