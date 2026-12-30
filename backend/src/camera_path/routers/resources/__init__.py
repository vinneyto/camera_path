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

router = APIRouter()
router.include_router(projects.router)
router.include_router(anchors.router)
router.include_router(scene_points.router)
router.include_router(trajectory.router)
router.include_router(project_timeline.router)
router.include_router(speed.router)
router.include_router(aim.router)
router.include_router(orientation.router)
router.include_router(depth_of_field.router)
router.include_router(lidar.router)
router.include_router(chat.router)
router.include_router(events.router)
