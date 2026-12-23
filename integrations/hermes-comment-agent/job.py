"""One bound job: model-callable preview tools, then optional runner publication."""

import base64
import io
import json
import math
from copy import deepcopy
from threading import RLock
from time import monotonic
from uuid import uuid4

from PIL import Image, UnidentifiedImageError

from camera_path_api import Rejected, digest, identifier, without_urls
from model_inspection import MAX_ANNOTATED, annotated_view, parts_for, placement_transform
from workers import glb_check


def image_result(data, info):
    try:
        with Image.open(io.BytesIO(data)) as im:
            if im.format not in {"PNG", "JPEG", "WEBP"} or im.width * im.height > 12_000_000:
                raise Rejected("Unsupported or oversized image")
            im.load()
            im.thumbnail((1280, 1280))
            out = io.BytesIO()
            im.convert("RGB").save(out, "JPEG", quality=88)
    except (OSError, UnidentifiedImageError, Image.DecompressionBombError):
        raise Rejected("Cannot decode the bound image") from None
    text = json.dumps(info, ensure_ascii=False)
    return {"_multimodal": True, "text_summary": text, "content": [
        {"type": "text", "text": text},
        {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode()}},
    ]}


def expect_empty(proposal):
    if proposal.get("state") != "none" or proposal.get("revision") != 0:
        raise Rejected("Thread already has a proposal; this runner will not overwrite it")


class Job:
    def __init__(self, client, message_id, folder, sculta, renderer, *, seconds=300):
        self.api = client
        self.folder = folder
        self.sculta_worker = sculta
        self.renderer = renderer
        self.deadline = monotonic() + seconds
        self.lock = RLock()
        self.project, self.thread, self.scene, self.etag = client.snapshot()
        message_id = identifier(message_id)
        ids = [row["id"] for row in self.thread["messages"]]
        if ids.count(message_id) != 1:
            raise Rejected("Message is not in the authorized thread")
        self.history = self.thread["messages"][:ids.index(message_id) + 1]
        self.message = self.history[-1]
        if not self.message.get("author_id") or self.message.get("author_kind") or self.message.get("is_solution"):
            raise Rejected("Select a message with an identified human author")
        expect_empty(client.json("GET", client.proposal)[0])
        self.binding = {
            "project_id": client.project_id, "scene_id": client.project_id,
            "thread_id": client.thread_id, "message_id": message_id,
            "message_version": digest(without_urls(self.message)),
        }
        self.anchored = next((row for row in self.scene if row["id"] == self.thread["pin"].get("scene_object_id")), None)
        self.artifacts = {}
        self.assets = {}
        self.inspected_parts = None
        self.inspection_image = None
        self.sculta_calls = 0
        self.draft = None
        self.frames = set()

    def remaining(self, cap):
        remaining = self.deadline - monotonic()
        if remaining <= 1:
            raise Rejected("Job deadline exceeded")
        return min(remaining, cap)

    def get_bytes(self, row):
        key = (row["library_asset_id"], row["library_asset_file_id"], row["format"])
        if key not in self.assets:
            lease = row.get("download_url")
            if not lease or len(self.assets) >= 16:
                raise Rejected("Missing scene file or too many asset dependencies")
            payload = self.api.asset("GET", lease)
            if sum(map(len, self.assets.values())) + len(payload) > 96 << 20:
                raise Rejected("Scene asset budget exhausted")
            self.assets[key] = payload
        return self.assets[key]

    def read_scene(self):
        return {"scene_id": self.binding["scene_id"], "objects": without_urls(self.scene),
                "anchored_object": without_urls(self.anchored),
                "sculta_input": "source.glb" if self.has_source() else None}

    def annotation(self):
        return self.message.get("annotation") or next(iter(self.message.get("attachments", [])), None)

    def annotation_bytes(self):
        if self.inspection_image is None:
            path = f"{self.api.thread}/messages/{self.message['id']}/annotation"
            self.inspection_image = self.api.binary(path)
        return self.inspection_image

    def read_thread(self, media=None, index=None):
        if media is None and index is None:
            return {"pin": without_urls(self.thread["pin"]), "messages": without_urls(self.history),
                    "message_version": self.binding["message_version"]}
        if media == "annotation" and index is None:
            annotation = self.annotation()
            if not annotation:
                raise Rejected("Selected message has no annotation")
            return image_result(self.annotation_bytes(), without_urls(annotation))
        if media == "attachment" and type(index) is int:
            attachments = self.message.get("file_attachments", [])
            if not 0 <= index < len(attachments):
                raise Rejected("Attachment index unavailable on this message")
            file = attachments[index]
            if file["media_type"] not in {"image/png", "image/jpeg", "image/webp"}:
                return {"attachment": without_urls(file), "image_available": False}
            aid, fid = map(identifier, (file["library_asset_id"], file["library_file_id"]))
            data = self.api.binary(f"/api/v1/library/{aid}/files/{fid}/original")
            if len(data) != file["size_bytes"]:
                raise Rejected("Attachment byte count does not match the authorized descriptor")
            return image_result(data, without_urls(file))
        raise Rejected("Use read_thread(), read_thread(media=annotation), or provide an attachment index")

    def has_source(self):
        return bool(self.anchored and self.anchored.get("format") == "glb" and self.anchored.get("download_url"))

    def inspect_model(self, part_ids=None):
        if not self.has_source():
            raise Rejected("Model inspection requires the comment's anchored static GLB")
        parts = self.inspected_parts
        if parts is None:
            placement = placement_transform(self.scene, self.anchored)
            parts = parts_for(self.get_bytes(self.anchored), placement)
        part_map = {part["part_id"]: part for part in parts}
        selected = set(part_ids if part_ids is not None else part_map)
        if not selected or not selected <= part_map.keys():
            raise Rejected("Unknown part ID for this anchored model; inspect without part_ids first")
        chosen_parts = [part for part in parts if part["part_id"] in selected]
        info = {"object_id": self.anchored["id"], "sculta_input": "source.glb", "part_count": len(parts),
                "parts": [{key: value for key, value in part.items() if key != "placed_corners"} for part in chosen_parts],
                "units": "meters; GLB and Camera Path Y-up (not Sculta DSL axes)",
                "note": "Bounds derived from POSITION metadata, not surface hits or exact edge IDs. "
                        "Part IDs label mesh nodes, not Sculta selectors. Overlays project the current model "
                        "on the saved camera, without depth testing; the screenshot may predate scene changes.",
                "annotation_status": "no_saved_screenshot", "marked_parts": []}
        image = None
        if annotation := self.annotation():
            try:
                image, marked = annotated_view(self.annotation_bytes(), annotation, parts, selected)
                info["marked_parts"] = marked
                info["annotation_status"] = "projected_bounds" if image else "no_projectable_box_edges"
                if part_ids is None and len(chosen_parts) > MAX_ANNOTATED:
                    info["annotation_limit"] = f"At most {MAX_ANNOTATED} labels; pass part_ids to focus the view."
            except (OSError, ValueError, KeyError, TypeError, Image.DecompressionBombError):
                info["annotation_status"] = "saved_screenshot_unavailable_or_incompatible"
        self.record("inspection", info)
        output = self.folder / "inspection.png"
        if image is not None:
            output.write_bytes(image)
            result = image_result(image, info)
        else:
            output.unlink(missing_ok=True)
            result = info
        self.inspected_parts = parts
        return result

    def sculta(self, program):
        if self.inspected_parts is None:
            raise Rejected("Call inspect_model for the bound GLB before authoring Sculta DSL")
        if not program.strip() or len(program.encode("utf-8")) > 16384 or self.sculta_calls >= 4:
            raise Rejected("Sculta program or invocation budget exceeded")
        self.sculta_calls += 1
        source = self.get_bytes(self.anchored)
        output = self.sculta_worker.run(self.folder, program, source, self.remaining(35))
        key = uuid4().hex
        path = self.folder / (key + ".glb")
        path.write_bytes(output)
        self.artifacts[key] = path
        return {"artifact_id": key, "diagnostics": {"strict": True, "format": "glb", "size_bytes": len(output)}}

    def create_proposal(self, operations, summary):
        if self.draft:
            raise Rejected("One local draft per job; start fresh to revise it")
        target = self.anchored
        op = operations[0]
        if (not target or target["id"] != op["object_id"] or target.get("light") or target.get("skybox")
                or not target["visible"]):
            raise Rejected("Only the existing visible model anchored by this comment may be updated")
        summary = summary.strip()
        if not summary or not op["changes"]:
            raise Rejected("Provide a summary and at least one change")
        changes = op["changes"]
        if "artifact_id" in changes and (changes["artifact_id"] not in self.artifacts or not self.has_source()):
            raise Rejected("Asset replacement needs an anchored GLB and this job's Sculta artifact")
        for field in ("position", "quaternion", "scale"):
            if field not in changes:
                continue
            vector = changes[field]
            if not all(type(v) in (float, int) and abs(v) <= 1e5 and math.isfinite(v) for v in vector):
                raise Rejected("Invalid transform")
            if field == "quaternion" and abs(sum(v * v for v in vector) - 1) > 1e-6:
                raise Rejected("Quaternion must be normalized")
            if field == "scale" and any(v <= 0 for v in vector):
                raise Rejected("Scale must be positive")
        if "artifact_id" not in changes and all(target[field] == value for field, value in changes.items()):
            raise Rejected("The candidate does not change the scene")
        draft = {"binding": self.binding, "state": "local_draft", "operations": deepcopy(operations), "summary": summary}
        self.record("draft", draft)
        self.draft = draft
        return {"state": "local_draft", "summary": summary}

    def record(self, name, data):
        (self.folder / (name + ".json")).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    def render_scene(self, variant):
        view = self.message.get("scene_view") or self.annotation()
        if not view or view["ndc_depth"] != "minus_one_to_one" or max(view["raster_width"], view["raster_height"]) > 2048:
            raise Rejected("Preview requires a saved WebGL view up to 2048 px per axis")
        if variant == "after" and self.draft is None:
            raise Rejected("Stage a local proposal before rendering After")
        if not self.scene:
            raise Rejected("Empty scene cannot be rendered")
        objects = without_urls(self.scene)
        edit = self.draft["operations"][0] if variant == "after" else None
        for i, (row, original) in enumerate(zip(objects, self.scene, strict=True)):
            row["download_url"] = None
            if not original["visible"]:
                continue
            changes = dict(edit["changes"]) if edit and edit["object_id"] == row["id"] else {}
            artifact = changes.pop("artifact_id", None)
            row.update(changes)
            if artifact:
                payload = self.artifacts[artifact].read_bytes()
                row.update(library_asset_id=artifact, library_asset_file_id=artifact, primitive=None, format="glb")
            elif original.get("download_url"):
                payload = self.get_bytes(original)
            elif row.get("format"):
                raise Rejected("A visible scene file is not available")
            else:
                continue
            if row["format"] == "glb":
                glb_check(payload)
            elif row["format"] != "png" or not row.get("skybox") or not payload.startswith(b"\x89PNG\r\n\x1a\n"):
                raise Rejected("Preview currently supports GLB, primitives, lights and PNG panoramas")
            name = f"asset-{i}.{row['format']}"
            (self.folder / name).write_bytes(payload)
            row["download_url"] = "/__comment_asset/" + name
        view = {key: view[key] for key in ("view_matrix", "projection_matrix", "raster_width", "raster_height")}
        output = self.renderer.run(self.folder, variant, objects, view, self.remaining(75))
        result = image_result(output.read_bytes(), {"variant": variant, "state": "local_preview", "frame": output.name})
        self.frames.add(variant)
        return result

    def fence(self):
        self.remaining(15)
        _, thread, scene, etag = self.api.snapshot()
        if (etag != self.etag or without_urls(scene) != without_urls(self.scene)
                or without_urls(thread) != without_urls(self.thread)):
            raise Rejected("Owner message, thread, or canonical scene changed; start a fresh job")
        subsequent = thread["messages"][len(self.history):]
        if any(not row.get("author_kind") for row in subsequent):
            raise Rejected("This request has a later human message")
        return thread

    def publish(self):
        """Called by the operator's launcher only. Never dispatched by Hermes."""
        if not self.api.base.startswith("http://127.0.0.1:"):
            raise Rejected("Publication is restricted to an explicitly selected loopback fixture")
        if not self.draft or self.frames != {"before", "after"}:
            raise Rejected("Publication needs the local draft and both confirmed frontend frames")
        self.fence()
        expect_empty(self.api.json("GET", self.api.proposal)[0])
        operations = deepcopy(self.draft["operations"])
        changes = operations[0]["changes"]
        artifact = changes.pop("artifact_id", None)
        if artifact:
            changes["asset"] = self.api.upload_glb(self.artifacts[artifact].read_bytes())
            self.record("dependency", changes["asset"])
        self.fence()
        expect_empty(self.api.json("GET", self.api.proposal)[0])
        self.record("proposal-intent", {"operations": operations, "revision": 0})
        self.api.json("PUT", self.api.proposal, {"operations": operations, "revision": 0})
        receipt, _ = self.api.json("GET", self.api.proposal)
        if (receipt.get("state") != "draft" or receipt.get("revision") != 1 or receipt.get("receipt") is not None
                or receipt.get("operations") != operations):
            raise Rejected("Exact unapplied proposal receipt not verified; no reply sent")
        self.record("proposal-receipt", receipt)
        baseline = self.fence()
        if artifact and self.has_source():
            if self.api.asset("GET", self.anchored["download_url"]) != self.get_bytes(self.anchored):
                raise Rejected("Original GLB bytes changed; no reply sent")
        if self.api.json("GET", self.api.proposal)[0] != receipt:
            raise Rejected("Verified proposal was replaced; no reply sent")
        body = {"client_message_id": str(uuid4()), "text": self.draft["summary"]}
        self.record("reply-intent", {"binding": self.binding, "if_match": self.etag, **body})
        sent, _ = self.api.json("POST", self.api.thread, body, self.etag)
        persisted, _ = self.api.json("GET", self.api.thread)
        msg = sent["message"]
        rows = [row for row in persisted["messages"] if row["id"] == msg["id"]]
        if (persisted["pin"]["id"] != self.binding["thread_id"] or len(rows) != 1 or rows[0]["text"] != body["text"]
                or rows[0].get("author_kind") != "local_agent" or any(row["id"] == msg["id"] for row in baseline["messages"])):
            raise Rejected("Reply attribution or same-thread readback not verified; do not retry")
        result = {"state": "unapplied", "revision": receipt["revision"], "reply_id": msg["id"]}
        self.record("publication", result)
        return result