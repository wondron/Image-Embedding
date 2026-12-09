"""读取上传的文件（所有接口共用的这个限长读取函数）。"""

from __future__ import annotations

from collections.abc import Collection
from typing import Any

from fastapi import UploadFile
from starlette.datastructures import UploadFile as StarletteUploadFile

from app.core import errors


async def read_upload(
    file: UploadFile,
    max_bytes: int,
    *,
    allowed_content_types: Collection[str] | None = None,
    empty_detail: str = "Uploaded file is empty.",
    too_large_detail: str | None = None,
) -> bytes:
    """最多读取 max_bytes + 1 个字节；可选地检查声明的 MIME 类型。

    EMPTY_FILE (400) / FILE_TOO_LARGE (413) / UNSUPPORTED_MEDIA_TYPE (415)。
    UploadFile 由调用方持有并关闭。
    """
    if allowed_content_types is not None and file.content_type and file.content_type not in allowed_content_types:
        raise errors.unsupported_media_type(f"unsupported image content type: {file.content_type}")
    data = await file.read(max_bytes + 1)
    if not data:
        raise errors.empty_file(empty_detail)
    if len(data) > max_bytes:
        raise errors.file_too_large(too_large_detail or f"File too large (> {max_bytes} bytes).")
    return data


def upload_params(file: UploadFile) -> dict[str, Any]:
    """上传文件在入参日志（log_helper.log_params）里的几项：文件名、大小（字节）和声明的 MIME 类型。

    在读取之前调用：进入接口时文件已经接收完，size 是收到的全部字节数（超过上限的也是实际大小）。
    """
    return {"file": file.filename, "file_size": file.size, "content_type": file.content_type}


def form_upload(value: Any) -> UploadFile | None:
    """表单字段的值是上传文件时返回它，否则为 None。"""
    return value if isinstance(value, (UploadFile, StarletteUploadFile)) else None
