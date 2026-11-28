"""按图片地址入库（现网搜索结果，POST /api/index/url）：取哪个地址、存成什么格式。

请求按顺序给出同一张图的地址：原图在前，缩略图按尺寸从大到小（前端 getImageSources、后端
app.utils.image.iter_image_urls 都是这个顺序）。逐个下载，用的是和按 URL 搜图同一个下载器
（app.clients.public_image：只允许公网地址、端口 80/443、限制大小和时间、内容校验为图片）；
下载失败、超时、超过大小、不是图片或解码不了，就试下一个，第一张取到的图入库。

存成什么格式：默认 JPEG（image_format=jpg）。已经是 JPEG 的字节原样存，其他格式重新编码
（storage_upload.to_jpeg）。image_format=original 时 JPEG / PNG / WebP / GIF 原样存，存储 key
认不出扩展名的格式（如 BMP、AVIF）仍转成 JPEG。图片 id 是存下来的字节的 SHA-256，所以同一个
地址再入库得到同一张图（created=false）。

这里只管取图，不写任何东西；入库仍由 IndexImageUseCase 完成。
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Literal

from app.clients.image_fetch import clean_url
from app.core import errors as err
from app.services.retrieval.storage_upload import to_jpeg
from app.utils.storage_keys import sniff_ext

logger = logging.getLogger("retrieval.index_url")

# 一个请求最多带几个地址（一张图的原图 + 各尺寸缩略图；FlyB 一般是原图 + 4 个尺寸）
MAX_INDEX_URLS = 10
# 一个请求里所有地址的下载时间加起来最多这么久（秒）；用完后剩下的地址不再试
DOWNLOAD_BUDGET_S = 60.0

ImageFormat = Literal["jpg", "original"]
IMAGE_FORMATS: tuple[ImageFormat, ...] = ("jpg", "original")
# 下载器：(url, max_bytes, timeout_s) -> (字节, 校验过的媒体类型)；失败抛 AppError
Fetch = Callable[[str, int, float], tuple[bytes, str]]


@dataclass(frozen=True)
class FailedAttempt:
    """一个没有用上的地址：错误码和给客户端看的原因。"""

    url: str
    error: str
    detail: str


@dataclass(frozen=True)
class SourceImage:
    """用上的那个地址，以及要入库的字节。"""

    data: bytes
    url: str
    # 在请求的地址列表里的位置；0 是第一个（通常是原图）
    index: int
    # 下载到的格式，如 image/webp
    media_type: str
    # 是否重新编码成了 JPEG
    converted: bool


def stored_bytes(content: bytes, image_format: ImageFormat) -> tuple[bytes, bool]:
    """要存的字节和是否转过格式：JPEG 原样；original 时 PNG / WebP / GIF 也原样；其余转成 JPEG。"""
    ext = sniff_ext(content)
    if ext == "jpg" or (image_format == "original" and ext is not None):
        return content, False
    return to_jpeg(content), True


def first_image(
    urls: Sequence[str],
    *,
    fetch: Fetch,
    image_format: ImageFormat = "jpg",
    max_bytes: int,
    timeout_s: float,
    budget_s: float = DOWNLOAD_BUDGET_S,
    clock: Callable[[], float] = time.monotonic,
) -> tuple[SourceImage | None, list[FailedAttempt]]:
    """按顺序试每个地址：(第一张取到的图, 在它之前失败的地址)；都没取到时为 (None, 每个地址的原因)。

    阻塞（网络 I/O、编码）：在线程池里调用。每个地址最多 timeout_s，全部加起来最多 budget_s。
    """
    attempts: list[FailedAttempt] = []
    deadline = clock() + budget_s
    for index, raw in enumerate(urls):
        remaining = deadline - clock()
        if remaining <= 0:
            attempts.extend(
                FailedAttempt(str(url), "DOWNLOAD_TIMEOUT", "not tried: the download time of this request ran out")
                for url in urls[index:]
            )
            break
        try:
            url = clean_url(str(raw))
            content, media_type = fetch(url, max_bytes, min(timeout_s, remaining))
            data, converted = stored_bytes(content, image_format)
        except err.AppError as exc:
            attempts.append(FailedAttempt(str(raw), exc.code, err.client_detail(exc)))
            logger.info("index url #%d not usable | %s: %s | url=%r", index + 1, exc.code, exc.detail, raw)
            continue
        logger.info(
            "index url #%d used | media_type=%s converted=%s bytes=%d tried_before=%d url=%r",
            index + 1, media_type, converted, len(data), len(attempts), url,
        )
        return SourceImage(data=data, url=url, index=index, media_type=media_type, converted=converted), attempts
    return None, attempts


def unavailable_detail(attempts: Sequence[FailedAttempt]) -> str:
    """INDEX_SOURCE_UNAVAILABLE 的 detail：每个地址一行原因。"""
    lines = [f"#{n} {attempt.error}: {attempt.detail}" for n, attempt in enumerate(attempts, start=1)]
    return f"none of the {len(attempts)} image URLs gave a usable image; " + " | ".join(lines)
