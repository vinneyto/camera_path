def test_independent_trajectory_objects(editor):
    project = editor.project("Independent curves")
    curve = {
        "id": "route-a",
        "name": "Curve",
        "segments": [{"p0": [0, 0, 0], "p1": [0, 1, 0], "p2": [1, 1, 0], "p3": [1, 0, 0]}],
    }
    response = project.mutate("PUT", "/trajectory-objects", json={"trajectory_objects": [curve]})
    assert response.json()["trajectory_objects"][0]["id"] == "route-a"
    assert not response.json()["position_segments"]
    track = {
        "kind": "camera_position",
        "keys": [
            {
                "id": "start",
                "time_seconds": 0,
                "value": {"kind": "trajectory", "trajectory_id": "route-a", "u": 0},
            },
            {
                "id": "finish",
                "time_seconds": 3,
                "value": {"kind": "trajectory", "trajectory_id": "route-a", "u": 1},
            },
        ],
    }
    saved = project.mutate("PATCH", "/timeline", json={"camera_position": track})
    assert saved.json()["timeline"]["camera_position"]["keys"][1]["value"]["u"] == 1
    project.mutate("PUT", "/trajectory-objects", 422, json={"trajectory_objects": []})
