"""Offline Hermes tool-surface smoke. Stub HTTP; not Sculta/browser acceptance."""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from job import image_result
from launch import NAMES
from test_inspection import annotation_fixture, glb_fixture, object_fixture, screenshot_fixture


class Handler(BaseHTTPRequestHandler):
    seen = []
    writes = []
    reads = []
    thread = "/api/v1/projects/p/comment-pins/t/thread"

    def log_message(self, *_):
        pass

    def json(self, result, status=200, etag=None):
        self.payload(json.dumps(result).encode(), "application/json", status, etag)

    def payload(self, data, content_type, status=200, etag=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        if etag:
            self.send_header("ETag", etag)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/api/v1/") and self.headers.get("Authorization") != "Bearer fixture-cp-key":
            self.json({}, 401)
            return
        if self.path == self.thread + "/messages/m/annotation":
            self.reads.append(self.path)
            self.payload(screenshot_fixture(), "image/png")
            return
        if self.path == "/fixtures/mount.glb":
            assert "Authorization" not in self.headers
            self.reads.append(self.path)
            self.payload(glb_fixture(), "model/gltf-binary")
            return
        payloads = {
            "/v1/models": {"object": "list", "data": [{"id": "fixture", "object": "model", "owned_by": "fixture"}]},
            "/api/v1/projects/p": {"id": "p"},
            self.thread: {"pin": {"id": "t", "scene_object_id": "model-a"}, "messages": [
                {"id": "m", "author_id": "a", "text": "fixture-bound-comment", "annotation": annotation_fixture()},
            ]},
            self.thread + "/scene-diff": {"state": "none", "revision": 0},
            "/api/v1/projects/p/scene-objects": [{**object_fixture(), "project_id": "p"}],
        }
        if self.path not in payloads:
            self.json({}, 404)
            return
        self.json(payloads[self.path], etag='"1"')

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            if self.path.startswith("/api/v1/"):
                self.writes.append(self.path)
            self.json({}, 404)
            return
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.seen.append(payload)
        tool_calls = [
            {"id": "scope-check", "type": "function", "function": {"name": "read_thread", "arguments": '{"project_id":"wrong"}'}},
            {"id": "surface-check", "type": "function", "function": {"name": "terminal", "arguments": "{}"}},
            {"id": "bound-read", "type": "function", "function": {"name": "read_thread", "arguments": "{}"}},
            {"id": "inspect-bound", "type": "function", "function": {"name": "inspect_model", "arguments": "{}"}},
        ]
        first = len(self.seen) == 1
        message = {"role": "assistant", "content": None, "tool_calls": tool_calls} if first else {"role": "assistant", "content": "fixture-complete"}
        if payload.get("stream"):
            delta = dict(message)
            if first:
                delta["tool_calls"] = [dict(call, index=i) for i, call in enumerate(tool_calls)]
            chunk = {"id": "fixture", "created": 1, "object": "chat.completion.chunk", "model": "fixture",
                     "choices": [{"index": 0, "delta": delta, "finish_reason": "tool_calls" if first else "stop"}]}
            data = ("data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n").encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        self.json({"id": "fixture", "created": 1, "object": "chat.completion", "model": "fixture",
                   "choices": [{"index": 0, "message": message, "finish_reason": "tool_calls" if first else "stop"}],
                   "usage": {"prompt_tokens": 9, "completion_tokens": 5, "total_tokens": 14}})

    do_PUT = do_POST


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence-dir", type=Path, help="New directory for synthetic review artifacts")
    evidence = parser.parse_args().evidence_dir
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, tempfile.TemporaryDirectory() as work:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{server.server_port}"
            key = Path(work) / "key"
            key.write_text("fixture-cp-key\n")
            key.chmod(0o600)
            launcher = Path(__file__).with_name("launch.py")
            result = subprocess.run([sys.executable, str(launcher), "--api", base, "--project", "p", "--thread", "t",
                                     "--message", "m", "--api-key-file", str(key), "--jobs-dir", work,
                                     "--model-url", base + "/v1", "--model", "fixture"],
                                    check=False, env=os.environ.copy(), capture_output=True, text=True, timeout=90)
            if result.returncode:
                raise SystemExit(result.stdout + result.stderr)
            assert len(Handler.seen) == 2, Handler.seen
            for request in Handler.seen:
                assert len(request["tools"]) == len(NAMES)
                assert {tool["function"]["name"] for tool in request["tools"]} == NAMES
                assert "fixture-cp-key" not in json.dumps(request)
            outputs = {item.get("tool_call_id"): item["content"] for item in Handler.seen[-1]["messages"] if item["role"] == "tool"}
            assert "fixture-bound-comment" in str(outputs["bound-read"])
            assert "fixture-bound-comment" not in str(outputs["scope-check"])
            assert outputs["surface-check"]
            job_dir = Path(next(json.loads(line)["job_dir"] for line in result.stdout.splitlines()
                                if line.startswith('{"job_dir":')))
            inspection = json.loads((job_dir / "inspection.json").read_text())
            assert [part["part_id"] for part in inspection["marked_parts"]] == ["P2", "P3"]
            assert inspection["annotation_status"] == "projected_bounds"
            assert "P3" in str(outputs["inspect-bound"])
            labeled = image_result((job_dir / "inspection.png").read_bytes(), inspection)
            image_url = labeled["content"][1]["image_url"]["url"]
            assert image_url in json.dumps(Handler.seen[-1]["messages"]), "Hermes did not forward the labeled image"
            assert sorted(Handler.reads) == [Handler.thread + "/messages/m/annotation", "/fixtures/mount.glb"]
            assert not Handler.writes, Handler.writes
            if evidence:
                evidence.mkdir(mode=0o700)
                for name in ("inspection.png", "inspection.json"):
                    shutil.copyfile(job_dir / name, evidence / name)
                (evidence / "original.png").write_bytes(screenshot_fixture())
            print("Exact six Hermes tools advertised; scoped GLB and screenshot GETs; labeled pixels reached model; no writes.")
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
