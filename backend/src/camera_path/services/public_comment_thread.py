"""Read-only presentation of an active public project's comment history."""

from typing import Literal
from urllib.parse import quote

from pydantic import BaseModel

from camera_path.services.comment_files import CommentFileAttachment
from camera_path.services.comment_pins import CommentPin
from camera_path.services.comment_project_links import CommentProjectLink
from camera_path.services.comment_threads import CommentThread

PUBLIC_THREAD_PATH = "/{pin_id}/public-thread"
PUBLIC_MESSAGE_PATH = PUBLIC_THREAD_PATH + "/messages/{message_id}"
PUBLIC_ANNOTATION_PATH = PUBLIC_MESSAGE_PATH + "/annotation"
PUBLIC_FILE_PATH = PUBLIC_MESSAGE_PATH + "/files/{asset_id}/{file_id}"


class PublicCommentScreenshot(BaseModel):
    kind: Literal["screenshot"] = "screenshot"
    image_url: str
    thumbnail_url: str


class PublicCommentMessage(BaseModel):
    id: str
    text: str
    created_at: int | None
    edited_at: int | None
    is_solution: bool
    author_kind: Literal["local_agent"] | None
    attachments: list[PublicCommentScreenshot]
    file_attachments: list[CommentFileAttachment]
    linked_project: CommentProjectLink | None


class PublicCommentThread(BaseModel):
    pin: CommentPin
    messages: list[PublicCommentMessage]


def present_public_thread(project_id: str, thread: CommentThread) -> PublicCommentThread:
    def url(path: str, **values: str) -> str:
        params = {name: quote(value, safe="") for name, value in values.items()}
        return f"/api/v1/projects/{quote(project_id, safe='')}/comment-pins" + path.format(
            pin_id=quote(thread.pin.id, safe=""), **params
        )

    messages = []
    for message in thread.messages:
        # Tool rows are editor-only; a successful proposal activity's message
        # ID is also the immutable version ID. Keep ordinary replies intact.
        if message.tool_activity is not None:
            continue
        image = url(PUBLIC_ANNOTATION_PATH, message_id=message.id)
        files = []
        for file in message.file_attachments:
            link = url(
                PUBLIC_FILE_PATH,
                message_id=message.id,
                asset_id=file.library_asset_id,
                file_id=file.library_file_id,
            )
            files.append(
                file.model_copy(
                    update={
                        "download_url": link,
                        "thumbnail_url": f"{link}?thumbnail=true" if file.thumbnail_url else None,
                    }
                )
            )
        messages.append(
            PublicCommentMessage(
                id=message.id,
                text=message.text,
                created_at=message.created_at,
                edited_at=message.edited_at,
                is_solution=message.is_solution,
                author_kind=message.author_kind,
                attachments=[
                    PublicCommentScreenshot(
                        image_url=image, thumbnail_url=f"{image}?thumbnail=true"
                    )
                ]
                if message.annotation
                else [],
                file_attachments=files,
                linked_project=message.linked_project,
            )
        )
    return PublicCommentThread(pin=thread.pin, messages=messages)
