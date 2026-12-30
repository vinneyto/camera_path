"""Public resource API, composed from domain-specific routers in original order."""

from fastapi import APIRouter

from camera_path.routers.resources import (
    aim,
    anchors,
    chat,
    depth_of_field,
    events,
    lidar,
    orientation,
    project_timeline,
    projects,
    scene_points,
    speed,
    trajectory,
)

RESOURCE_ROUTERS = (
    projects.router,
    anchors.router,
    scene_points.router,
    trajectory.router,
    project_timeline.router,
    speed.router,
    aim.router,
    orientation.router,
    depth_of_field.router,
    lidar.router,
    chat.router,
    events.router,
)

router = APIRouter()
for domain_router in RESOURCE_ROUTERS:
    router.include_router(domain_router)
