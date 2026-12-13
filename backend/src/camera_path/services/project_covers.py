from hashlib import sha256
from io import BytesIO

from PIL import Image, ImageOps
from sqlalchemy import select, update

from camera_path.models import ProjectMetadata
from camera_path.persistence.enums import LibraryAssetStatus
from camera_path.persistence.records import ProjectRecord
from camera_path.repositories.project import ProjectRepository
from camera_path.services.io import blocking_io
from camera_path.services.library import IMAGE_FORMATS, MAX_IMAGE_BYTES, LibraryService
from camera_path.services.library_metadata import LibraryError
from camera_path.services.library_storage import LibraryStorage
from camera_path.services.revisions import advance_project_revision

COVER_SIZE = (1200, 1200)


def normalize_cover(storage: LibraryStorage, key: str) -> bytes:
    try:
        with storage.open_reader(key) as stream:
            data = stream.read(MAX_IMAGE_BYTES + 1)
        if len(data) > MAX_IMAGE_BYTES:
            raise ValueError("Invalid cover size")
        with Image.open(BytesIO(data), formats=["PNG", "JPEG", "MPO", "WEBP"]) as source:
            if source.width * source.height > 40_000_000:
                raise ValueError("Invalid cover dimensions")
            image = ImageOps.exif_transpose(source)
            image.thumbnail(COVER_SIZE)
            rgba = image.convert("RGBA")
            flattened = Image.new("RGB", rgba.size, "#ffffff")
            flattened.paste(rgba, mask=rgba.getchannel("A"))
            output = BytesIO()
            flattened.save(output, format="JPEG", quality=85)
            return output.getvalue()
    except FileNotFoundError as error:
        raise LibraryError("cover_source_not_found", 404) from error
    except (ValueError, OSError, Image.DecompressionBombError) as error:
        raise LibraryError("invalid_project_cover", 422) from error


async def set_cover(
    repository: ProjectRepository,
    library: LibraryService,
    project_id: str,
    revision: int,
    asset_id: str | None,
) -> ProjectMetadata:
    image = None
    if asset_id is not None:
        asset = await library.get_record(asset_id)
        if (
            asset.status != LibraryAssetStatus.READY
            or asset.format not in IMAGE_FORMATS
            or not 0 < asset.size_bytes <= MAX_IMAGE_BYTES
        ):
            raise LibraryError("invalid_project_cover", 422)
        image = await blocking_io(lambda: normalize_cover(library.storage, asset.object_key))

    async with repository.session_factory.begin() as session:
        await advance_project_revision(session, project_id, revision)
        await session.execute(
            update(ProjectRecord)
            .where(ProjectRecord.id == project_id)
            .values(cover_image=image, cover_version=sha256(image).hexdigest() if image else None)
        )
    return await repository.get_metadata(project_id)


async def get_cover(repository: ProjectRepository, project_id: str, version: str) -> bytes:
    await repository.initialize()
    async with repository.session_factory() as session:
        image = await session.scalar(
            select(ProjectRecord.cover_image).where(
                ProjectRecord.id == project_id, ProjectRecord.cover_version == version
            )
        )
    if image is None:
        raise LibraryError("project_cover_not_found", 404)
    return image
