"""Synthetic GLB and saved-screenshot fixtures for model inspection."""

import io
import json
import struct
import tempfile
import unittest
from pathlib import Path

from PIL import Image, ImageDraw

from camera_path_api import Rejected
from job import Job
from model_inspection import IDENTITY, annotated_view, compose, corners, parts_for, placement_transform, project_box
from test_profile import Fixture, PROFILE, tool_handler


def glb_fixture():
    # A rectangle split into two triangles, instanced by two named mesh nodes.
    positions = (-.2, -.12, 0, .2, -.12, 0, .2, .12, 0,
                 -.2, -.12, 0, .2, .12, 0, -.2, .12, 0)
    binary = struct.pack("<18f", *positions)
    model = {
        "asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}],
        "nodes": [{"name": "assembly", "children": [1, 2]},
                  {"name": "Mount", "mesh": 0, "translation": [-.4, -.12, 0]},
                  {"name": "Bracket", "mesh": 0, "translation": [.18, .18, 0], "scale": [1.5, 1, 1]}],
        "meshes": [{"name": "Panel mesh", "primitives": [{"attributes": {"POSITION": 0}}]}],
        "buffers": [{"byteLength": len(binary)}], "bufferViews": [{"buffer": 0, "byteLength": len(binary)}],
        "accessors": [{"bufferView": 0, "componentType": 5126, "type": "VEC3", "count": 6,
                       "min": [-.2, -.12, 0], "max": [.2, .12, 0]}],
    }
    doc = json.dumps(model).encode()
    doc += b" " * (-len(doc) % 4)
    return (struct.pack("<4sII", b"glTF", 2, 28 + len(doc) + len(binary))
            + struct.pack("<I4s", len(doc), b"JSON") + doc
            + struct.pack("<I4s", len(binary), b"BIN\x00") + binary)


def annotation_fixture():
    return {"view_matrix": IDENTITY, "projection_matrix": IDENTITY, "ndc_depth": "minus_one_to_one",
            "raster_width": 800, "raster_height": 500, "strokes": []}


def object_fixture():
    return {"id": "model-a", "project_id": "project-a", "parent_id": None,
            "position": [0, 0, 0], "quaternion": [0, 0, 0, 1], "scale": [1, 1, 1], "visible": True,
            "format": "glb", "library_asset_id": "asset-a", "library_asset_file_id": "file-a",
            "download_url": "/fixtures/mount.glb"}


def screenshot_fixture():
    """Pixels stand in for the saved frame; the test does not run the frontend."""
    image = Image.new("RGB", (800, 500), "#253242")
    draw = ImageDraw.Draw(image)
    draw.text((30, 28), "Synthetic comment screenshot", fill="#e2e8ee")
    draw.rectangle((160, 250, 320, 310), fill="#4c7b9b")
    draw.rectangle((352, 175, 592, 235), fill="#7a8a9e")
    # A user's red drawn stroke is already in the saved PNG.
    draw.line([(551, 167), (589, 167), (605, 185), (605, 218), (580, 248), (558, 248)], fill="#ff5a47", width=4)
    out = io.BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


class InspectionFixture(Fixture):
    def __init__(self):
        super().__init__()
        self.scene = [object_fixture()]
        self.thread_data["messages"][0]["annotation"] = annotation_fixture()
        self.reads = []
        self.source = glb_fixture()
        self.pixels = screenshot_fixture()

    def asset(self, method, lease):
        assert method == "GET" and lease == "/fixtures/mount.glb"
        self.reads.append(lease)
        return self.source

    def binary(self, path):
        assert path == self.thread + "/messages/message-a/annotation"
        self.reads.append(path)
        return self.pixels


class InspectorTests(unittest.TestCase):
    def test_part_transforms_and_sizes(self):
        obj = object_fixture()
        obj.update(parent_id="parent", scale=[2, 3, 1])
        root = {**obj, "id": "parent", "parent_id": None, "position": [10, 0, 0],
                "scale": [1, 1, 1], "quaternion": [0, 0, 2 ** -.5, 2 ** -.5]}
        p2, p3 = parts_for(glb_fixture(), placement_transform([obj, root], obj))
        self.assertEqual((p2["part_id"], p3["part_id"]), ("P2", "P3"))
        self.assertEqual((p2["node_name"], p3["node_name"]), ("Mount", "Bracket"))
        self.assertEqual(p3["position_accessor_vertices"], 6)
        for actual, expected in zip(p3["model_bounds_m"]["size"], [.6, .24, 0]):
            self.assertAlmostEqual(actual, expected)
        for actual, expected in zip(p3["placed_bounds_m"]["size"], [.72, 1.2, 0]):
            self.assertAlmostEqual(actual, expected)
        for actual, expected in zip(p2["placed_bounds_m"]["min"], [10, -1.2, 0]):
            self.assertAlmostEqual(actual, expected)

    def test_projection_same_view_with_per_part_label_and_original_pixels(self):
        image, marked = annotated_view(screenshot_fixture(), annotation_fixture(), parts_for(glb_fixture(), IDENTITY), {"P3"})
        self.assertEqual([entry["part_id"] for entry in marked], ["P3"])
        for actual, expected in zip(marked[0]["screen_bbox_uv"], [.44, .35, .74, .47]):
            self.assertAlmostEqual(actual, expected)
        with Image.open(io.BytesIO(image)) as overlay, Image.open(io.BytesIO(screenshot_fixture())) as before:
            self.assertEqual(overlay.size, before.size)
            self.assertEqual(overlay.getpixel((605, 197)), before.getpixel((605, 197)))
            self.assertNotEqual(overlay.getpixel((352, 209)), before.getpixel((352, 209)))
            self.assertEqual(overlay.getpixel((160, 315)), before.getpixel((160, 315)))

    def test_clipping_and_camera_depth(self):
        self.assertIsNone(project_box(corners((2, 2, 0), (3, 3, .5)), IDENTITY, "minus_one_to_one"))
        self.assertIsNone(project_box(corners((-.5, -.5, -.8), (.5, .5, -.2)), IDENTITY, "zero_to_one"))
        self.assertEqual(project_box(corners((.5, -.5, -.2), (1.5, .5, .2)), IDENTITY, "zero_to_one"), (.75, .25, 1, .75))
        camera = compose((-.25, .25, 0), (0, 0, 0, 1), (1, 1, 1))
        self.assertEqual(project_box(corners((0, 0, 0), (.5, .25, .5)), camera, "minus_one_to_one"), (.375, .25, .625, .375))

    def test_dsl_requires_inspection_and_uses_same_read_only_bytes(self):
        api = InspectionFixture()
        calls = []

        class ScultaProbe:
            def run(self, folder, program, source, timeout):
                calls.append((source, program))
                return source

        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            job = Job(api, "message-a", folder, ScultaProbe(), None)
            with self.assertRaisesRegex(Rejected, "Call inspect_model"):
                job.sculta('load("source.glb")')
            info = job.inspect_model()
            self.assertTrue(info["_multimodal"])
            self.assertTrue((folder / "inspection.png").is_file())
            fixture_result = json.loads((folder / "inspection.json").read_text())
            self.assertEqual(fixture_result["part_count"], 2)
            self.assertNotIn("download_url", str(fixture_result))
            job.inspect_model(["P3"])
            self.assertEqual(len(api.reads), 2)
            artifact = job.sculta('load("source.glb")')
            self.assertEqual(calls, [(api.source, 'load("source.glb")')])
            self.assertEqual(job.artifacts[artifact["artifact_id"]].read_bytes(), api.source)
            self.assertEqual(api.writes, [])

    def test_foreign_target_hidden_parent_and_incompatible_screenshot(self):
        api = InspectionFixture()
        with tempfile.TemporaryDirectory() as work:
            job = Job(api, "message-a", Path(work), None, None)
            tool = next(tool for tool in PROFILE["tools"] if tool["name"] == "inspect_model")
            reject_foreign = tool_handler(job, tool)({"object_id": "other-scene"})
            self.assertIn("error", json.loads(reject_foreign))
            self.assertEqual(api.reads, [])
            job.message["annotation"]["raster_width"] = 799
            info = job.inspect_model()
            self.assertEqual(info["annotation_status"], "saved_screenshot_unavailable_or_incompatible")
            self.assertFalse((Path(work) / "inspection.png").exists())
            with self.assertRaisesRegex(Rejected, "Unknown part ID"):
                job.inspect_model(["P99"])
        root = {**object_fixture(), "id": "parent", "visible": False}
        with self.assertRaisesRegex(Rejected, "hidden"):
            placement_transform([root], {**object_fixture(), "parent_id": "parent"})


if __name__ == "__main__":
    unittest.main()
