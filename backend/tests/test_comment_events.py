import asyncio

import pytest
from pydantic import ValidationError

from camera_path.services.comment_events import CommentEvent, CommentEventHub, SubscriptionClosed


def event(project_id="project-a", comment_id="pin"):
    return CommentEvent(
        entity="comment", action="created", project_id=project_id, comment_id=comment_id
    )


def test_event_envelope_only_contains_ids():
    fields = event().model_dump(exclude_none=True)
    assert fields == {
        "entity": "comment",
        "action": "created",
        "project_id": "project-a",
        "comment_id": "pin",
    }
    with pytest.raises(ValidationError):
        CommentEvent.model_validate({**fields, "text": "private"})
    with pytest.raises(ValidationError):
        CommentEvent.model_validate({**fields, "entity": "message"})
    with pytest.raises(ValidationError):
        CommentEvent.model_validate({**fields, "message_id": "reply"})
    message = CommentEvent.model_validate({**fields, "entity": "message", "message_id": "reply"})
    assert message.model_dump(exclude_none=True)["message_id"] == "reply"


async def test_fanout_is_project_scoped_live_only_and_includes_originating_subscriber():
    hub = CommentEventHub(queue_size=2)
    hub.publish_committed(event(comment_id="before"))
    with (
        hub.subscribe("project-a") as sender,
        hub.subscribe("project-a") as peer,
        hub.subscribe("project-b") as other,
    ):
        first = event(comment_id="first")
        second = event(comment_id="second")
        scoped = event(project_id="project-b")
        hub.publish_committed(first, second, scoped)
        async with asyncio.timeout(1):
            assert [await sender.receive(), await sender.receive()] == [first, second]
            assert [await peer.receive(), await peer.receive()] == [first, second]
            assert await other.receive() == scoped
    assert not hub._projects
    with pytest.raises(SubscriptionClosed):
        await peer.receive()


async def test_overflow_drops_only_slow_subscriber_and_reconnect_has_no_replay():
    hub = CommentEventHub(queue_size=1)
    with hub.subscribe("project-a") as slow, hub.subscribe("project-a") as fast:
        async with asyncio.timeout(1):
            hub.publish_committed(event())
            await fast.receive()
            next_event = event(comment_id="next")
            hub.publish_committed(next_event)
            assert await fast.receive() == next_event
            with pytest.raises(SubscriptionClosed):
                await slow.receive()
            assert hub._projects == {"project-a": {fast}}
            with hub.subscribe("project-a") as reconnected:
                live = event(comment_id="live")
                hub.publish_committed(live)
                assert await reconnected.receive() == live
                assert await fast.receive() == live
    assert not hub._projects


async def test_unsubscribing_wakes_waiting_receiver():
    hub = CommentEventHub()
    with hub.subscribe("project-a") as subscriber:
        receive = asyncio.create_task(subscriber.receive())
        await asyncio.sleep(0)
        assert not receive.done()
    with pytest.raises(SubscriptionClosed):
        await asyncio.wait_for(receive, timeout=1)
