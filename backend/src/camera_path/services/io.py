"""Finish blocking I/O before allowing cancellation to start rollback."""

import asyncio

from anyio import CancelScope


async def finish_on_cancel(operation):
    """Join irreversible work before propagating request cancellation."""
    task = asyncio.create_task(operation)
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        with CancelScope(shield=True):
            while not task.done():
                try:
                    await asyncio.wait((task,))
                except asyncio.CancelledError:
                    # A second Task.cancel() must not detach the operation.
                    continue
        if not task.cancelled():
            task.exception()  # Retrieve a commit failure even if the request has no response.
        raise


async def blocking_io(operation):
    task = asyncio.create_task(asyncio.to_thread(operation))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise
