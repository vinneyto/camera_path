from __future__ import annotations

from fastapi import HTTPException, Response, status

from camera_path.models.project import Project, ProjectMetadata
from camera_path.routers.contract import (
    set_revision_etag,
)


def _metadata(project: Project) -> ProjectMetadata:
    return ProjectMetadata(
        id=project.id,
        name=project.name,
        cover_version=project.cover_version,
        bbox=project.bbox,
        viewport_appearance=project.viewport_appearance,
        revision=project.revision,
        anchor_count=len(project.anchors),
        segment_count=len(project.segments),
    )


def _with_revision(response: Response, project: Project):
    set_revision_etag(response, project.revision)


def _deleted(project: Project) -> Response:
    return Response(
        status_code=status.HTTP_204_NO_CONTENT,
        headers={"ETag": f'"{project.revision}"'},
    )


def _not_found(error: KeyError) -> HTTPException:
    return HTTPException(status_code=404, detail=str(error))
