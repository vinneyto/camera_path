from io import BytesIO

from PIL import Image

from camera_path.persistence.comment_annotations import is_comment_annotation
from camera_path.persistence.records import LibraryAssetFileRecord, LibraryAssetRecord
from camera_path.persistence.skybox import SKYBOX_FORMAT
from camera_path.services.library import MAX_IMAGE_BYTES
from camera_path.services.library_storage import LibraryStorage


def skybox_file(asset: LibraryAssetRecord | None, file_id: str | None) -> LibraryAssetFileRecord:
    if asset is None or asset.status != "ready" or is_comment_annotation(asset.object_key):
        raise KeyError("Library asset not found or not ready")
    primary = next((file for file in asset.files if file.is_primary), None)
    if primary is None or (file_id is not None and primary.id != file_id):
        raise KeyError("Skybox must reference the primary file of this Library asset")
    if primary.format != SKYBOX_FORMAT or primary.size_bytes > MAX_IMAGE_BYTES:
        raise ValueError("Choose a Library PNG for the skybox")
    return primary


def validate_skybox_image(storage: LibraryStorage, key: str) -> None:
    # Ready Library images have already been decoded at publication. Check the
    # projection dimensions and PNG header before opening the writer transaction.
    with storage.open_reader(key) as stream:
        payload = stream.read(MAX_IMAGE_BYTES + 1)
    try:
        if len(payload) <= MAX_IMAGE_BYTES:
            with Image.open(BytesIO(payload), formats=["PNG"]) as image:
                if (
                    image.width == 2 * image.height
                    and image.width <= 4096
                    and image.mode == "RGB"
                    and "transparency" not in image.info
                    and getattr(image, "n_frames", 1) == 1
                    and image.getexif().get(274, 1) == 1
                ):
                    image.load()
                    return
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        raise ValueError("Skybox PNG is invalid") from error
    raise ValueError("Choose an opaque RGB 2:1 panorama PNG, up to 4096 × 2048 pixels")
