"""Opt-in WebGL acceptance of mounted host slots + real loopback SQLite/HTTP."""

import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import ROOT

FRAMES = {
    "desktop-control": (
        "Measurement control",
        "Before any text labels are created; distance and area badges.",
    ),
    "desktop-layout": (
        "Desktop | same source, same width",
        "Left: single-line ellipsis. Right: multiline. Fit label below.",
    ),
    "desktop-scrolled": (
        "Desktop | scroll inside the note",
        "Wheel over the Markdown badge: more text, same camera pose.",
    ),
    "desktop-orbit": (
        "Desktop | orbit outside the note",
        "Drag the canvas: all badges follow their original world points.",
    ),
    "desktop-expanded": (
        "Desktop | change layout by API",
        "Left label changes mode without rewriting text; note grows uncapped.",
    ),
    "touch-layout": (
        "Touch | same text, same fixed width",
        "Emulated 393 px viewport. Single-line left; multiline right.",
    ),
    "touch-scrolled": (
        "Touch | swipe inside the note",
        "Reveal the remaining text without moving the scene.",
    ),
    "touch-orbit": (
        "Touch | swipe on the canvas",
        "Camera orbits; text and measurement badges stay anchored.",
    ),
    "touch-expanded": (
        "Touch | remove the height cap",
        "The multiline note expands vertically without a scrollbar.",
    ),
    "touch-deleted": (
        "Touch | delete by API and reload",
        "The note is gone; the other labels and both measurements remain.",
    ),
}


def _git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


@pytest.mark.skipif(
    os.environ.get("CP_TEST_SCENE_TEXT_LABELS") != "1",
    reason="requires opt-in Chromium and installed frontend dependencies",
)
def test_scene_text_labels_mounted_desktop_and_touch(editor):
    from PIL import Image, ImageChops, ImageDraw, ImageFont

    evidence = os.environ.get("CP_SCENE_LABEL_EVIDENCE")
    commit, tree = _git("rev-parse", "HEAD"), _git("rev-parse", "HEAD^{tree}")
    if evidence:
        assert not _git("status", "--porcelain"), "Capture only from a clean committed source tree"
    p = editor.project("Synthetic scene labels")
    p.mutate(
        "POST",
        "/distance-measurements",
        201,
        json={
            "start": [-1.5, -0.5, 0],
            "end": [-0.75, -0.5, 0],
        },
    )
    p.mutate(
        "POST",
        "/area-measurements",
        201,
        json={
            "vertices": [
                [-0.45, -1.7, -0.1],
                [0.45, -1.7, -0.1],
                [0.45, -0.85, -0.1],
                [-0.45, -0.85, -0.1],
            ],
        },
    )
    output = editor.directory / "frames"
    output.mkdir()
    env = {
        k: os.environ[k]
        for k in (
            "PATH",
            "HOME",
            "TMPDIR",
            "LANG",
            "CP_EDITOR_CHROMIUM_PATH",
            "PLAYWRIGHT_BROWSERS_PATH",
        )
        if k in os.environ
    }
    env.update(
        CI="1",
        CP_TEST_SCENE_TEXT_LABELS="1",
        CP_SCENE_LABEL_TOKEN=editor.token,
        CP_SCENE_LABEL_CONFIG=json.dumps(
            {"backend": editor.url, "project": p.id, "output": str(output)}
        ),
    )
    result = subprocess.run(
        ["node", "scripts/scene-text-labels-browser.mjs"],
        cwd=ROOT / "frontend",
        env=env,
        text=True,
        capture_output=True,
        timeout=220,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    report = json.loads((output / "browser-checks.json").read_text())
    before = Image.open(output / "desktop-control.png").convert("RGB")
    with_labels = Image.open(output / "desktop-layout.png").convert("RGB")
    crops = []
    for box in report["measurementCrops"]:
        left, top = math.floor(box["x"]), math.floor(box["y"])
        rect = (left, top, math.ceil(box["x"] + box["width"]), math.ceil(box["y"] + box["height"]))
        pixels = before.crop(rect)
        assert ImageChops.difference(pixels, with_labels.crop(rect)).getbbox() is None
        crops.append({"rect": rect, "rgb_sha256": hashlib.sha256(pixels.tobytes()).hexdigest()})
    assert len(crops) == 2
    report["measurementCrops"] = crops
    assert set(report["layouts"]) == {"desktop", "touch"}
    final = editor.request("GET", p.path + "/scene-text-labels", auth=False).json()
    assert len(final) == 3 and all(label["format"] == "plain" for label in final)
    if not evidence:
        return
    assert not _git("status", "--porcelain") and _git("rev-parse", "HEAD^{tree}") == tree

    destination = Path(evidence)
    originals = destination / "originals"
    originals.mkdir(parents=True, exist_ok=True)
    captures = []
    for stem, (title, description) in FRAMES.items():
        original = originals / f"{stem}.png"
        shutil.copyfile(output / original.name, original)
        raw = Image.open(original).convert("RGB")
        banner = 69 if raw.width < 500 else 76
        annotated = Image.new("RGB", (raw.width, raw.height + banner), "#121c2d")
        annotated.paste(raw, (0, banner))
        draw = ImageDraw.Draw(annotated)
        font = ImageFont.load_default(size=13 if raw.width < 500 else 17)
        draw.text((10, 9), title, fill="#f1f5f9", font=ImageFont.load_default(size=19))
        lines = [""]
        for word in description.split():
            next_line = (lines[-1] + " " + word).lstrip()
            if draw.textlength(next_line, font=font) > raw.width - 20:
                lines.append(word)
            else:
                lines[-1] = next_line
        draw.multiline_text((10, 36), "\n".join(lines), fill="#b7dafa", font=font, spacing=3)
        annotated_path = destination / f"{stem}.png"
        annotated.save(annotated_path)
        for kind, file, image in (
            ("original", original, raw),
            ("annotated", annotated_path, annotated),
        ):
            captures.append(
                {
                    "kind": kind,
                    "file": str(file.relative_to(destination)),
                    "sha256": hashlib.sha256(file.read_bytes()).hexdigest(),
                    "width": image.width,
                    "height": image.height,
                    "description": description,
                }
            )
    manifest = {
        "commit": commit,
        "tree": tree,
        "python": sys.version.split()[0],
        "runtime": (
            "Mounted host WebGL/Spark viewport (SwiftShader), isolated Vite proxy, "
            "real loopback HTTP/SQLite; touch emulated"
        ),
        "captures": captures,
        "checks": report,
    }
    (destination / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
