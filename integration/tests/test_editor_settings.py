import secrets
import sqlite3
import subprocess
from contextlib import closing

SETTINGS = "/api/v1/profile/editor-settings"
VIEWER = "/api/v1/profile/settings"
SESSION = "/api/v1/auth/session"
BINDING = "X-Camera-Path-Settings-Session"


def test_editor_settings_are_sparse_and_owned_by_the_authenticated_profile(editor):
    a = editor.request("GET", SESSION).json()
    a_token = editor.token
    a_binding = {BINDING: a["session_id"]}
    legacy = {"webgpu_tile_renderer": True, "show_grid": False, "gaussian_dpr": "system"}
    assert editor.request("PATCH", VIEWER, json=legacy).json() == legacy
    editor.request("GET", SETTINGS, 401, auth=False, headers={**a_binding})
    editor.request("PATCH", SETTINGS, 401, auth=False, headers={**a_binding}, json={})
    response = editor.request("GET", SETTINGS, headers={**a_binding})
    assert response.json() == {} and response.headers["cache-control"] == "no-store"
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        assert db.execute("SELECT count(*) FROM editor_settings").fetchone() == (0,)

    saved = {"show_grid": False, "accent_color": "#182456"}
    assert editor.request("PATCH", SETTINGS, headers={**a_binding}, json=saved).json() == saved
    for invalid in (
        {"accent_color": "red"},
        {"accent_color": None},
        {"show_grid": "false"},
        {"gaussian_dpr": "bad"},
        {"user_id": "unused"},
    ):
        editor.request("PATCH", SETTINGS, 422, headers={**a_binding}, json=invalid)
    assert editor.request("GET", SETTINGS, headers={**a_binding}).json() == saved

    editor.login()  # A separate valid session sees the same account preferences.
    a_again = editor.request("GET", SESSION).json()
    assert a_again["user_id"] == a["user_id"] and a_again["session_id"] != a["session_id"]
    a_again_binding = {BINDING: a_again["session_id"]}
    editor.request("GET", SETTINGS, 409, headers={**a_binding})
    editor.request("PATCH", SETTINGS, 409, headers={**a_binding}, json={"show_grid": True})
    assert editor.request("GET", SETTINGS, headers=a_again_binding).json() == saved
    reset = {**saved, "accent_color": "#c57642"}
    assert (
        editor.request(
            "PATCH", SETTINGS, headers=a_again_binding, json={"accent_color": "#c57642"}
        ).json()
        == reset
    )
    assert (
        editor.request(
            "GET", SETTINGS, headers={**a_binding, "Authorization": f"Bearer {a_token}"}
        ).json()
        == reset
    )

    # The current product allows one login slot per deployment. Recreate it as
    # a different disposable account and keep the same physical settings DB.
    subprocess.run(
        [
            str(editor.editor_command[0]).replace("editor-create", "editor-delete"),
            editor.email,
            "--yes",
        ],
        check=True,
        cwd=editor.directory,
        env=editor.env,
        stdout=editor.log,
        stderr=editor.log,
        timeout=30,
    )
    editor.email = f"editor-b-{secrets.token_hex(4)}@example.test"
    editor.editor_command[-1] = editor.email
    editor.issue_temporary_editor()
    editor.login()
    b = editor.request("GET", SESSION).json()
    b_binding = {BINDING: b["session_id"]}
    assert b["user_id"] != a["user_id"]
    editor.request(
        "GET", SETTINGS, 401, headers={**a_binding, "Authorization": f"Bearer {a_token}"}
    )
    editor.request("PATCH", SETTINGS, 409, headers={**a_binding}, json=saved)
    assert editor.request("GET", SETTINGS, headers=b_binding).json() == {}
    assert editor.request(
        "PATCH", SETTINGS, headers=b_binding, json={"gaussian_dpr": "1x"}
    ).json() == {"gaussian_dpr": "1x"}
    assert editor.request("GET", VIEWER, auth=False).json() == legacy
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        rows = db.execute(
            "SELECT user_id, show_grid, gaussian_dpr, accent_color FROM editor_settings"
        ).fetchall()
    assert dict((row[0], row[1:]) for row in rows) == {
        a["user_id"]: (0, None, "#c57642"),
        b["user_id"]: (None, "1x", None),
    }


def test_camera_scroll_directions_are_independent_sparse_preferences(editor):
    session = editor.request("GET", SESSION).json()
    headers = {BINDING: session["session_id"]}
    assert editor.request("GET", SETTINGS, headers=headers).json() == {}
    touch = {"invert_touch_camera_scroll": True}
    wheel = {"invert_wheel_camera_scroll": True}
    assert editor.request("PATCH", SETTINGS, headers=headers, json=touch).json() == touch
    assert editor.request("PATCH", SETTINGS, headers=headers, json=wheel).json() == {
        **touch,
        **wheel,
    }
    wheel = {"invert_wheel_camera_scroll": False}
    assert editor.request("PATCH", SETTINGS, headers=headers, json=wheel).json() == {
        **touch,
        **wheel,
    }
    editor.request(
        "PATCH", SETTINGS, 422, headers=headers, json={"invert_wheel_camera_scroll": "true"}
    )
    editor.login()
    bound = {BINDING: editor.request("GET", SESSION).json()["session_id"]}
    assert editor.request("GET", SETTINGS, headers=bound).json() == {**touch, **wheel}
