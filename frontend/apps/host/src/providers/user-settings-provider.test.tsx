// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useUserSettings } from "@camera-path/store";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import {
  getEditorSettings,
  updateEditorSettings,
} from "@camera-path/api/client/generated/client";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { EDITOR_SETTINGS_SESSION_HEADER } from "@camera-path/api/identity/editor-settings-session";
import { DesktopCommentReframeSettings } from "@camera-path/feature-camera-view/ui/desktop-comment-reframe-settings";
import { AccentColorSettings } from "@camera-path/feature-appearance/ui/accent-color-settings";
import { GridSettings } from "@camera-path/feature-scene-grid/ui/grid-settings";
import { RendererSettings } from "@camera-path/feature-renderer-preferences/ui/renderer-settings";
import { slots } from "@camera-path/feature-chat-agent";
import { Slot, SlotProvider } from "@camera-path/slots";
import { ThemeProvider } from "@camera-path/ui-kit/theme/theme-provider";
import { ProjectProviders } from "./project-providers";
import { UserSettingsProvider as MountedSettingsProvider } from "./user-settings-provider";

let client: QueryClient;
vi.mock("@camera-path/api/client/generated/client", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@camera-path/api/client/generated/client")
  >()),
  getEditorSettings: vi.fn(),
  updateEditorSettings: vi.fn(),
}));
const editorSession = {
  user_id: "editor-a",
  username: "a@example.test",
  session_id: "session-a",
};

function UserSettingsProvider({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={client}>
      <AuthProvider>
        <MountedSettingsProvider>{children}</MountedSettingsProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000 } },
  });
  client.setQueryData(editorSessionQueryKey, null);
  localStorage.clear();
  vi.clearAllMocks();
  vi.mocked(getEditorSettings).mockResolvedValue({
    data: {},
    status: 200,
    headers: new Headers(),
  });
  vi.mocked(updateEditorSettings).mockResolvedValue({
    data: {},
    status: 200,
    headers: new Headers(),
  });
});
afterEach(cleanup);

it.each(["Use WebGPU renderer (off: WebGL)", "Show grid"])(
  "gives %s the same checkbox treatment as desktop comment reframing",
  (name) => {
    render(
      <UserSettingsProvider>
        <RendererSettings />
        <DesktopCommentReframeSettings />
        <GridSettings />
      </UserSettingsProvider>,
    );
    const reference = screen.getByRole("checkbox", {
      name: "Always reframe when opening a comment on desktop",
    });
    const checkbox = screen.getByRole("checkbox", { name });
    expect(checkbox.className).toBe(reference.className);
  },
);

function ReadSettings() {
  const settings = useUserSettings();
  return (
    <output>
      {settings.showGrid ? "grid-on" : "grid-off"}:{settings.gaussianDpr}:
      {"save" in settings ? "has-actions" : "data-only"}
    </output>
  );
}

it("connects feature controls to a read-only selector and actions, across project switches and login/logout", async () => {
  const tree = (projectId: string) => (
    <StrictMode>
      <UserSettingsProvider>
        <GridSettings />
        <RendererSettings />
        <ProjectProviders key={projectId} projectId={projectId}>
          <ReadSettings />
        </ProjectProviders>
      </UserSettingsProvider>
    </StrictMode>
  );
  const view = render(tree("one"));
  const grid = screen.getByRole("checkbox", { name: "Show grid" });
  await waitFor(() => expect((grid as HTMLInputElement).disabled).toBe(false));
  fireEvent.click(grid);
  expect(screen.getByText("grid-off:1x:data-only")).toBeTruthy();
  expect(updateEditorSettings).not.toHaveBeenCalled();
  view.rerender(tree("two"));
  expect(screen.getByText("grid-off:1x:data-only")).toBeTruthy();
  expect(getEditorSettings).not.toHaveBeenCalled();
  act(() => client.setQueryData(editorSessionQueryKey, editorSession));
  view.rerender(tree("two"));
  fireEvent.change(screen.getByRole("combobox", { name: "Gaussian DPR" }), {
    target: { value: "system" },
  });
  await waitFor(() =>
    expect(updateEditorSettings).toHaveBeenCalledExactlyOnceWith(
      { gaussian_dpr: "system" },
      {
        headers: { [EDITOR_SETTINGS_SESSION_HEADER]: editorSession.session_id },
      },
    ),
  );
  await act(async () => {});
  expect(screen.getByText("grid-off:system:data-only")).toBeTruthy();
  act(() => client.setQueryData(editorSessionQueryKey, null));
  view.rerender(tree("two"));
  fireEvent.click(grid);
  expect(screen.getByText("grid-on:system:data-only")).toBeTruthy();
  expect(updateEditorSettings).toHaveBeenCalledTimes(1);
});

it("keeps desktop chat visibility across project switches and reloads without a backend write", async () => {
  client.setQueryData(editorSessionQueryKey, editorSession);
  const tree = (projectId: string) => (
    <StrictMode>
      <UserSettingsProvider>
        <ProjectProviders key={projectId} projectId={projectId}>
          <SlotProvider features={[slots]}>
            <Slot name="project.headerStatus" />
          </SlotProvider>
        </ProjectProviders>
      </UserSettingsProvider>
    </StrictMode>
  );
  const view = render(tree("one"));
  const toggle = screen.getByRole("button", { name: "Hide chat" });
  expect(toggle.textContent).toBe("");
  toggle.focus();
  fireEvent.click(toggle);
  expect(screen.getByRole("button", { name: "Show chat" })).toBe(toggle);
  expect(document.activeElement).toBe(toggle);
  view.rerender(tree("two"));
  expect(screen.getByRole("button", { name: "Show chat" })).toBeTruthy();
  view.unmount();

  const reloaded = render(tree("two"));
  fireEvent.click(screen.getByRole("button", { name: "Show chat" }));
  expect(screen.getByRole("button", { name: "Hide chat" })).toBeTruthy();
  reloaded.unmount();

  render(tree("two"));
  expect(screen.getByRole("button", { name: "Hide chat" })).toBeTruthy();
  await act(async () => {});
  expect(updateEditorSettings).not.toHaveBeenCalled();
});

it("toggles desktop chat with blocked storage and keeps the editor permission gate", async () => {
  const storage = vi
    .spyOn(window, "localStorage", "get")
    .mockImplementation(() => {
      throw new Error("Storage blocked");
    });
  const tree = (
    <ThemeProvider>
      <UserSettingsProvider>
        <SlotProvider features={[slots]}>
          <Slot name="project.headerStatus" />
        </SlotProvider>
      </UserSettingsProvider>
    </ThemeProvider>
  );
  try {
    client.setQueryData(editorSessionQueryKey, editorSession);
    const view = render(tree);
    fireEvent.click(screen.getByRole("button", { name: "Hide chat" }));
    fireEvent.click(screen.getByRole("button", { name: "Show chat" }));
    expect(screen.getByRole("button", { name: "Hide chat" })).toBeTruthy();
    act(() => client.setQueryData(editorSessionQueryKey, null));
    view.rerender(<StrictMode>{tree}</StrictMode>);
    expect(screen.queryByRole("button", { name: /chat/i })).toBeNull();
    await act(async () => {});
  } finally {
    storage.mockRestore();
  }
});

it("applies the app accent immediately, remembers it across project changes and reloads, and resets", async () => {
  const tree = (projectId: string) => (
    <UserSettingsProvider>
      <AccentColorSettings />
      <ProjectProviders key={projectId} projectId={projectId}>
        <ReadSettings />
      </ProjectProviders>
    </UserSettingsProvider>
  );
  const view = render(tree("one"));
  const color = () => screen.getByLabelText("Accent color") as HTMLInputElement;
  const rootColor = () =>
    document.documentElement.style.getPropertyValue("--app-accent");
  expect(color().value).toBe("#c57642");
  expect(rootColor()).toBe("#c57642");
  const contrast = () =>
    document.documentElement.style.getPropertyValue("--app-accent-contrast");
  expect(contrast()).toBe("#000000");
  fireEvent.change(color(), { target: { value: "#6522ef" } });
  expect(contrast()).toBe("#ffffff");
  fireEvent.change(color(), { target: { value: "#ffffbb" } });
  expect(contrast()).toBe("#000000");
  fireEvent.change(color(), { target: { value: "#2266ee" } });
  expect(rootColor()).toBe("#2266ee");
  view.rerender(tree("two"));
  expect(color().value).toBe("#2266ee");
  view.unmount();
  render(tree("two"));
  expect(color().value).toBe("#2266ee");
  expect(rootColor()).toBe("#2266ee");
  expect(contrast()).toBe("#ffffff");
  fireEvent.click(screen.getByRole("button", { name: "Reset color" }));
  expect(rootColor()).toBe("#c57642");
  expect(contrast()).toBe("#000000");
  await act(async () => {});
  expect(updateEditorSettings).not.toHaveBeenCalled();
});

it("restores the desktop comment reframe setting across reloads and project switches", async () => {
  const tree = (projectId: string) => (
    <UserSettingsProvider>
      <DesktopCommentReframeSettings />
      <ProjectProviders key={projectId} projectId={projectId}>
        <ReadSettings />
      </ProjectProviders>
    </UserSettingsProvider>
  );
  const view = render(tree("one"));
  const checkbox = () =>
    screen.getByRole("checkbox", {
      name: "Always reframe when opening a comment on desktop",
    }) as HTMLInputElement;
  expect(checkbox().checked).toBe(false);
  fireEvent.click(checkbox());
  expect(checkbox().checked).toBe(true);
  view.rerender(tree("two"));
  expect(checkbox().checked).toBe(true);
  view.unmount();
  const next = render(tree("two"));
  expect(checkbox().checked).toBe(true);
  fireEvent.click(checkbox());
  expect(checkbox().checked).toBe(false);
  next.unmount();
  render(tree("one"));
  expect(checkbox().checked).toBe(false);
  await act(async () => {});
  expect(updateEditorSettings).not.toHaveBeenCalled();
});
