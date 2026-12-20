from base64 import b64encode
from io import BytesIO

import pytest
from PIL import Image

from camera_path.services.comment_files import (
    MAX_COMMENT_FILE_BYTES,
    CommentFileUpload,
    decode_comment_files,
    validate_and_preview,
)
from camera_path.services.library_metadata import LibraryError


def decoded(name, raw):
    return decode_comment_files(
        [CommentFileUpload(filename=name, content_base64=b64encode(raw).decode())]
    )[0]


@pytest.mark.parametrize(("suffix", "format"), [("png", "PNG"), ("jpg", "JPEG"), ("webp", "WEBP")])
def test_originals_keep_bytes_and_produce_safe_thumbnails(suffix, format):
    source = BytesIO()
    Image.new("RGB", (960, 200), "red").save(source, format=format, icc_profile=b"fixture only")
    file = decoded(f"upload.{suffix}", source.getvalue())
    preview = validate_and_preview(file, 0)
    assert file.raw == source.getvalue()
    with Image.open(BytesIO(preview)) as thumbnail:
        assert (thumbnail.format, thumbnail.size) == ("PNG", (480, 100))
        assert "icc_profile" not in thumbnail.info


def test_oversized_and_animated_rasters_and_decoded_byte_cap():
    for size, kwargs in [
        ((8193, 5), {}),
        ((3500, 3500), {}),
        ((9, 9), {"save_all": True, "append_images": [Image.new("RGB", (9, 9), "blue")]}),
    ]:
        source = BytesIO()
        Image.new("RGB", size, "red").save(source, format="PNG", **kwargs)
        with pytest.raises(LibraryError, match="invalid_comment_file"):
            validate_and_preview(decoded("original.png", source.getvalue()), 0)
    with pytest.raises(LibraryError, match="invalid_comment_file"):
        decoded("exact-base64-bound.pdf", b"p" * (MAX_COMMENT_FILE_BYTES + 1))
