from sqlalchemy import exists, select

SKYBOX_FORMAT = "png"


def has_skybox_file(files, asset_id, file_id):
    # PNG scene placements can only be created as skyboxes. The composite
    # foreign key already persists their exact, immutable Library file.
    return exists(
        select(1)
        .select_from(files)
        .where(
            files.c.asset_id == asset_id,
            files.c.id == file_id,
            files.c.format == SKYBOX_FORMAT,
        )
    ).correlate_except(files)
