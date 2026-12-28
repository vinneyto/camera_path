# Comment attachment pointer regression

From `frontend/` with the locked dependencies and Playwright's Chromium installed:

```sh
node scripts/comment-attachment-dismiss-browser.mjs
```

`CP_EDITOR_CHROMIUM_PATH` can point at an existing Chromium executable. The runner binds Vite to a temporary loopback port and closes it on exit. It intercepts disposable API reads and fails on writes, unexpected requests, form submissions, and browser exceptions. No Next server or backend is needed.

The fixture mounts the real desktop thread/panel, attachment and application menus, and the real native `SceneSelect` on a WebGL Canvas below the panel. A fixture marker opens the saved pin through the production selection action. The actual `ProjectCommentRoute` owns selection/history synchronization; only its Next navigation transport is replaced by browser history.

The test uses raw mouse coordinates outside the popup, comparing `elementFromPoint` and trusted event paths with the menu open and closed. Clicking the history or reply text must close only the attachment menu. Independent controls cover Escape/focus, picking a file and project into the unsent draft, the application and unrelated Radix menus, explicit Close, and Canvas deselection (with and without an open menu). A separate touch-emulated view mounts the real mobile sheet to confirm its attachment menu stays modal and its project picker still attaches without sending.
