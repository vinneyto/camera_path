"""Execute one claimed pass job using its persisted definition and outputs."""

import asyncio
import hashlib
import json
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID, uuid5

import httpx
from PIL import Image, ImageOps

from .artifacts import file_metadata, save_json

IMAGE_SUFFIXES = {"PNG": ".png", "JPEG": ".jpg", "WEBP": ".webp"}
MAX_IMAGE_BYTES = 20 * 1024**2
MAX_IMAGE_PIXELS = 40_000_000


class PassRejected(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def resolve_asset(reference, execution):
    if "$ref" not in reference:
        return reference
    upstream, name = reference["$ref"].split(".")
    if execution["passes"][upstream]["status"] != "succeeded":
        raise ValueError("Referenced pass has not succeeded.")
    (asset,) = execution["asset_bindings"][upstream][name]
    return asset


def verified_image(path, *, allow_mpo=False):
    if path.stat().st_size > MAX_IMAGE_BYTES:
        raise ValueError("Image exceeds the byte limit.")
    with Image.open(path) as image:
        mpo = allow_mpo and image.format == "MPO"
        extension = ".jpg" if mpo else IMAGE_SUFFIXES.get(image.format)
        if extension is None or image.width * image.height > MAX_IMAGE_PIXELS:
            raise ValueError("Unsupported image format or dimensions.")
        image.verify()
    destination = path.with_suffix(extension)
    with Image.open(path) as image:
        if mpo:
            primary = ImageOps.exif_transpose(image)
            primary.save(
                destination,
                "JPEG",
                quality=95,
                icc_profile=primary.info.get("icc_profile"),
            )
            return destination
        image.load()
    if destination != path:
        path.replace(destination)
    return destination


async def download_image(client, url, directory):
    target = urlsplit(str(url))
    if (
        target.scheme not in {"http", "https"}
        or not target.hostname
        or target.username is not None
        or target.password is not None
    ):
        raise ValueError("An HTTP(S) image URL without credentials is required.")
    path = directory / "source.download"
    try:
        async with (
            asyncio.timeout(120),
            client.stream("GET", url, follow_redirects=True) as response,
        ):
            response.raise_for_status()
            with path.open("wb") as output:
                size = 0
                async for block in response.aiter_bytes():
                    size += len(block)
                    if size > MAX_IMAGE_BYTES:
                        raise ValueError("Image exceeds the byte limit.")
                    output.write(block)
        return await asyncio.to_thread(verified_image, path, allow_mpo=True)
    finally:
        path.unlink(missing_ok=True)


async def pass_artifact(connection, definition, execution, attempt, directory):
    kind = definition["type"]
    params = definition["input"]
    source = None
    if "image" in params:
        ref = resolve_asset(params["image"], execution)
        try:
            asset = (
                await connection.retry(
                    lambda: connection.request("GET", f"library/{ref['asset_id']}")
                )
            ).json()
            url = asset["download_url"]
            if ref.get("file_id"):
                url = next(
                    (
                        file["download_url"]
                        for file in asset["files"]
                        if file["id"] == ref["file_id"]
                    ),
                    None,
                )
            if not url:
                raise ValueError("Library image has no download URL.")
            source = await download_image(
                connection.client, connection.client.base_url.join(url), directory
            )
        except (httpx.HTTPError, OSError, ValueError, Image.DecompressionBombError):
            raise PassRejected(
                "invalid_library_image",
                "Could not fetch or validate the library image.",
            ) from None

    if kind in {"generate_image", "edit_image"}:
        path = await connection.models.run_comfy(
            kind, params["prompt"], source, directory
        )
        return "image", await asyncio.to_thread(verified_image, path), None
    if kind != "generate_3dgs":
        raise ValueError(f"Unsupported pass type: {kind}.")

    if source is None:
        arguments = {"prompt": params["prompt"]}
    else:
        with source.open("rb") as file:
            digest = hashlib.file_digest(file, "sha256").hexdigest()
        arguments = {"image_path": str(source), "image_sha256": digest}
    result = await connection.models.run(
        "generate_model", attempt, arguments, directory
    )
    if result["status"] != "succeeded":
        raise PassRejected(result["error"]["code"], result["error"]["message"])
    artifact = directory / attempt
    manifest = json.loads((artifact / "result.json").read_text())
    return "model", artifact / "asset.ply", manifest["bbox"]


async def publish_pass(connection, route, definition, execution, attempt, directory):
    body = {"attempt_id": attempt}
    directory.mkdir(parents=True, exist_ok=True)
    publication_path = directory / "publication.json"
    if publication_path.is_file():
        receipt = json.loads(publication_path.read_text())
    else:
        # Keep the exact bytes if the worker stops after reserving an upload.
        artifact_path = directory / "artifact.json"
        if artifact_path.is_file():
            artifact = json.loads(artifact_path.read_text())
        else:
            output, path, bbox = await pass_artifact(
                connection, definition, execution, attempt, directory
            )
            artifact = {"output": output, "path": str(path), "bbox": bbox}
            save_json(artifact_path, artifact)
        path = Path(artifact["path"])
        file_id = str(uuid5(UUID(attempt), definition["id"]))
        metadata = await asyncio.to_thread(file_metadata, path, file_id)
        [upload] = await connection.retry(
            lambda: connection.stage_files(route, attempt, {path: file_id}, [metadata])
        )
        publication = {
            **body,
            "name": f"{definition['id']}{path.suffix}",
            "primary_upload_id": upload,
            "upload_ids": [upload],
        }
        if artifact["bbox"] is not None:
            publication["bbox"] = artifact["bbox"]
        receipt = {"output": artifact["output"], "publication": publication}
        save_json(publication_path, receipt)
    asset = (
        await connection.retry(
            lambda: connection.request(
                "POST", f"{route}/publish", json=receipt["publication"]
            )
        )
    ).json()
    complete = {**body, "outputs": {receipt["output"]: [{"asset_id": asset["id"]}]}}
    return (
        await connection.retry(
            lambda: connection.request("POST", f"{route}/complete", json=complete)
        )
    ).json()


async def replace_pass_anchor(connection, route, project_id, body):
    for _ in range(3):
        try:
            project = await connection.retry(
                lambda: connection.request("GET", f"projects/{project_id}")
            )
            response = await connection.retry(
                lambda revision=project.headers["etag"]: connection.request(
                    "POST",
                    f"{route}/replace-anchor",
                    headers={"If-Match": revision},
                    json=body,
                )
            )
            return response.json()
        except httpx.HTTPStatusError as error:
            status = error.response.status_code
            if (
                status == 404
                and error.response.json().get("code") == "project_not_found"
            ):
                raise PassRejected(
                    "project_not_found", "The target project no longer exists."
                ) from None
            if (
                status != 409
                or error.response.json().get("code") != "revision_conflict"
            ):
                raise
    raise PassRejected(
        "revision_conflict", "The project changed during anchor replacement."
    )


async def execute_pass(connection, definition, job, directory, prefix, attempt):
    pass_id = definition["id"]
    route = f"{prefix}/passes/{pass_id}"
    body = {"attempt_id": attempt}
    await connection.retry(
        lambda: connection.request("POST", f"{route}/start", json=body)
    )
    print(f"Job {job['id']}: {pass_id} ({definition['type']}) started.", flush=True)
    try:
        if definition["type"] == "replace_anchor_with_asset":
            updated = await replace_pass_anchor(
                connection, route, definition["input"]["project_id"], body
            )
        else:
            updated = await publish_pass(
                connection, route, definition, job["execution"], attempt, directory
            )
    except httpx.HTTPStatusError as error:
        if error.response.status_code not in {400, 413, 415, 422}:
            raise
        failure = {
            "code": "pass_request_rejected",
            "message": f"Camera Path rejected the pass request (HTTP {error.response.status_code}).",
        }
        print(f"Job {job['id']}: {pass_id}: {error.response.text[:1200]}", flush=True)
    except PassRejected as error:
        failure = {"code": error.code, "message": str(error)[:1000]}
    except (
        OSError,
        ValueError,
        RuntimeError,
        KeyError,
        Image.DecompressionBombError,
    ) as error:
        print(f"Job {job['id']}: {pass_id} failed: {error}", flush=True)
        failure = {
            "code": "local_inference_failed",
            "message": "The local pass failed.",
        }
    else:
        print(f"Job {job['id']}: {pass_id} succeeded.", flush=True)
        return updated
    response = await connection.retry(
        lambda: connection.request(
            "POST", f"{route}/fail", json={**body, "error": failure}
        )
    )
    print(f"Job {job['id']}: {pass_id} failed ({failure['code']}).", flush=True)
    return response.json()


async def run_pass_job(connection, job_id, attempt, job_dir):
    job = (
        await connection.retry(lambda: connection.request("GET", f"jobs/{job_id}"))
    ).json()
    if job["status"] not in {"queued", "running"}:
        return
    prefix = f"inference/jobs/{job_id}"
    await connection.retry(
        lambda: connection.request(
            "POST", f"{prefix}/heartbeat", json={"attempt_id": attempt}
        )
    )

    for definition in job["definition"]["passes"]:
        pass_id = definition["id"]
        if job["execution"]["passes"][pass_id]["status"] == "succeeded":
            continue
        job = await execute_pass(
            connection, definition, job, job_dir / attempt / pass_id, prefix, attempt
        )
        if job["status"] != "running":
            break
