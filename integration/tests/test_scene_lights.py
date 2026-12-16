"""Exercise saved scene lights through the real, revision-guarded HTTP API."""


def test_scene_lights_round_trip_without_affecting_geometry(editor):
    p = editor.project()
    endpoint = "/scene-objects"
    color = "#d2afff"
    settings = [
        {"type": "ambient", "color": color, "intensity": 0.3},
        {"type": "point", "color": color, "intensity": 14, "cast_shadow": True},
        {
            "type": "directional",
            "color": color,
            "intensity": 1.5,
            "cast_shadow": True,
            "direction": [-3, -5, 1],
        },
    ]
    editor.request(
        "POST",
        p.path + endpoint,
        401,
        auth=False,
        headers={"If-Match": '"0"'},
        json={"light": settings[0]},
    )
    lights = []
    for light in settings:
        data = {"light": light}
        if light["type"] == "point":
            data["position"] = [400, 500, -600]
        obj = p.mutate("POST", endpoint, 201, json=data).json()
        lights.append(obj)
        assert obj["light"] == light
        assert obj["primitive"] is obj["library_asset_id"] is obj["library_asset_file_id"] is None
        assert obj["format"] is obj["download_url"] is None
        assert obj["parent_id"] is None
        assert p.get().json()["bbox"] is None
    mesh = p.mutate("POST", endpoint, 201, json={"primitive": '{"type":"cube"}'}).json()
    mesh_path = f"{endpoint}/{mesh['id']}"
    assert p.get().json()["bbox"] == {"min": [-0.5] * 3, "max": [0.5] * 3}

    ambient, point, directional = lights
    point_path = f"{endpoint}/{point['id']}"
    direct_path = f"{endpoint}/{directional['id']}"
    ambient_path = f"{endpoint}/{ambient['id']}"
    point_settings = {**settings[1], "cast_shadow": False, "color": "#eb163d", "intensity": 9}
    moved = p.mutate("PATCH", point_path, json={"light": point_settings, "position": [5, 12, 4]})
    assert moved.json()["light"] == point_settings
    assert moved.json()["position"] == [5, 12, 4]
    assert p.get().json()["bbox"] == {"min": [-0.5] * 3, "max": [0.5] * 3}
    direct_settings = {**settings[2], "cast_shadow": False, "direction": [1, -2, 0]}
    p.mutate("PATCH", direct_path, json={"light": direct_settings})
    ambient_settings = {**settings[0], "intensity": 0.5}
    p.mutate("PATCH", ambient_path, json={"light": ambient_settings, "visible": False})
    before = p.get().headers["etag"]
    editor.request(
        "PATCH",
        p.path + point_path,
        409,
        headers={"If-Match": '"0"'},
        json={"light": {**point_settings, "cast_shadow": True}},
    )
    for path, data in [
        (ambient_path, {"light": {**ambient_settings, "cast_shadow": False}}),
        (point_path, {"light": {**point_settings, "intensity": -1}}),
        (point_path, {"light": {**point_settings, "color": "blue"}}),
        (point_path, {"light": direct_settings}),
        (point_path, {"scale": [2, 2, 2]}),
        (point_path, {"parent_id": mesh["id"]}),
        (mesh_path, {"parent_id": point["id"]}),
        (mesh_path, {"light": point_settings}),
        (direct_path, {"light": {**direct_settings, "direction": [0, 0, 0]}}),
    ]:
        p.mutate("PATCH", path, 422, json=data)
    p.mutate(
        "POST", endpoint, 422, json={"light": ambient_settings, "primitive": mesh["primitive"]}
    )
    assert p.get().headers["etag"] == before
    p.mutate("PATCH", point_path, json={"light": {**point_settings, "cast_shadow": True}})
    saved = p.get(endpoint).json()
    assert saved[0]["light"] == ambient_settings and not saved[0]["visible"]
    assert saved[1]["light"]["cast_shadow"] is True
    assert saved[2]["light"] == direct_settings
    editor.stop()
    editor.start()
    assert p.get(endpoint).json() == saved
    assert editor.request("GET", p.path + endpoint, auth=False).json() == saved
    for path in (ambient_path, point_path, direct_path):
        p.mutate("DELETE", path, 204)
    assert p.get(endpoint).json() == [{**mesh, "sort_order": 0}]
    assert p.get().json()["bbox"] == {"min": [-0.5] * 3, "max": [0.5] * 3}
