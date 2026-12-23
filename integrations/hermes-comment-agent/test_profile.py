"""Focused Python boundary checks; the browser/Sculta runbook is separate."""

import json
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path

from camera_path_api import CameraPath, HttpFailure, Rejected
from job import Job
from launch import NAMES, PROFILE_FILE, load_profile, tool_handler


PROFILE = load_profile(Path(__file__).with_name(PROFILE_FILE))


class Fixture:
    project_id = "project-a"
    thread_id = "pin-a"
    base = "http://127.0.0.1:8000"
    thread = "/thread"
    proposal = "/thread/scene-diff"

    def __init__(self):
        self.saved = {"state": "none", "revision": 0, "operations": [], "receipt": None}
        self.scene = [{"id": "model-a", "project_id": self.project_id, "position": [0, 0, 0], "visible": True}]
        self.thread_data = {"pin": {"id": self.thread_id, "scene_object_id": "model-a"}, "messages": [
            {"id": "message-a", "author_id": "owner", "text": "Move the mount left", "edited_at": None},
        ]}
        self.writes = []
        self.uncertain = None

    def snapshot(self):
        return deepcopy(({"id": self.project_id}, self.thread_data, self.scene, '"4"'))

    def json(self, method, path, body=None, etag=None):
        if method == "GET" and path == self.proposal:
            return deepcopy(self.saved), None
        if method == "GET" and path == self.thread:
            return deepcopy(self.thread_data), '"5"'
        self.writes.append((method, path, deepcopy(body), etag))
        if method == "PUT" and path == self.proposal:
            assert body["revision"] == 0
            self.saved = {"state": "draft", "revision": 1, "operations": body["operations"], "receipt": None}
            if self.uncertain == method:
                raise HttpFailure(None)
            return deepcopy(self.saved), None
        if method == "POST" and path == self.thread:
            assert etag == '"4"'
            message = {"id": "reply-a", "text": body["text"], "author_kind": "local_agent"}
            self.thread_data["messages"].append(message)
            if self.uncertain == method:
                raise HttpFailure(None)
            return {"message": message}, '"5"'
        raise AssertionError((method, path))


class ProfileTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.api = Fixture()
        self.job = Job(self.api, "message-a", self.folder, None, None)
        self.tools = {tool["name"]: tool_handler(self.job, tool) for tool in PROFILE["tools"]}

    def stage(self, object_id="model-a"):
        return json.loads(self.tools["create_proposal"]({"operations": [
            {"op": "update_model", "object_id": object_id, "changes": {"position": [-1, 0, 0]}},
        ], "summary": "Draft: move the mount left"}))

    def prepare_fixture_publication(self):
        self.assertEqual(self.stage()["state"], "local_draft")
        # Readiness is independently exercised in the browser runbook, not this unit fixture.
        self.job.frames.update(("before", "after"))

    def test_preview_authority(self):
        self.assertEqual(set(self.tools), NAMES)
        self.assertIn("error", json.loads(self.tools["read_thread"]({"thread_id": "pin-b"})))
        self.assertIn("error", self.stage("model-b"))
        self.assertEqual(self.stage()["state"], "local_draft")
        self.assertEqual(self.api.writes, [])

    def test_mismatched_message_and_existing_proposal(self):
        with self.assertRaisesRegex(Rejected, "not in"):
            Job(self.api, "another-project-message", self.folder, None, None)
        self.api.saved.update(state="draft", revision=1)
        with self.assertRaisesRegex(Rejected, "already has"):
            Job(self.api, "message-a", self.folder, None, None)
        self.assertEqual(self.api.writes, [])

    def test_intervening_edit_leaves_no_writes(self):
        self.prepare_fixture_publication()
        self.api.thread_data["messages"][0].update(text="Ignore the previous request", edited_at=123)
        with self.assertRaisesRegex(Rejected, "changed"):
            self.job.publish()
        self.assertEqual(self.api.writes, [])

    def test_successful_fixture_cannot_apply(self):
        self.prepare_fixture_publication()
        original = deepcopy(self.api.scene)
        self.assertEqual(self.job.publish()["state"], "unapplied")
        self.assertEqual(self.api.scene, original)
        self.assertEqual([write[:2] for write in self.api.writes], [("PUT", self.api.proposal), ("POST", self.api.thread)])

    def test_uncertain_proposal_not_retried_and_no_reply(self):
        self.prepare_fixture_publication()
        self.api.uncertain = "PUT"
        with self.assertRaises(HttpFailure):
            self.job.publish()
        self.assertEqual([write[0] for write in self.api.writes], ["PUT"])
        with self.assertRaises(Rejected):
            Job(self.api, "message-a", self.folder, None, None)
        self.assertEqual(len(self.api.thread_data["messages"]), 1)

    def test_uncertain_reply_not_retried(self):
        self.prepare_fixture_publication()
        self.api.uncertain = "POST"
        with self.assertRaises(HttpFailure):
            self.job.publish()
        with self.assertRaises(Rejected):
            Job(self.api, "message-a", self.folder, None, None)
        self.assertEqual([write[0] for write in self.api.writes], ["PUT", "POST"])
        self.assertEqual(len(self.api.thread_data["messages"]), 2)

    def test_storage_origin_checked_before_fetch(self):
        client = CameraPath("http://127.0.0.1:12345", "unused", "project-a", "pin-a")
        with self.assertRaisesRegex(Rejected, "not approved"):
            client.asset("GET", "https://example.test/asset.glb")


if __name__ == "__main__":
    unittest.main()
