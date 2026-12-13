from fastapi.responses import StreamingResponse
from starlette.types import Receive, Scope, Send

from camera_path.services.job_events import ResourceEventStreams, ResourceStream, Snapshot


class ResourceEventResponse(StreamingResponse):
    def __init__(
        self, service: ResourceEventStreams[Snapshot], stream: ResourceStream[Snapshot]
    ) -> None:
        super().__init__(
            service.events(stream),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
        self.service = service
        self.stream = stream

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self.service.close(self.stream)
