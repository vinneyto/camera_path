from typing import TYPE_CHECKING

from camera_path.chat_agent import AgentUnavailableError

if TYPE_CHECKING:
    from camera_path.agent.trajectory_agent import TrajectoryAgent

__all__ = ["AgentUnavailableError", "TrajectoryAgent"]


def __getattr__(name: str):
    if name == "TrajectoryAgent":
        from camera_path.agent.trajectory_agent import TrajectoryAgent

        return TrajectoryAgent
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
