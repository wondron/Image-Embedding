"""按图片地址入库（POST /api/index/url）：地址按顺序试、存成 JPEG、HTTP 接口和入库记录。"""

import asyncio
import io
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from app.api.services import retrieval as retrieval_service
from app.api.v1 import retrieval as routes
from app.bootstrap.state import ApplicationState
from app.core import errors as err
from app.core.enums import EXTERNAL_SOURCE_TYPE
from app.core.exceptions import register_exception_handlers
from app.services.retrieval import index_url
from app.services.retrieval.index_image import IndexImageUseCase
from app.services.retrieval.storage_upload import put_original_and_thumb, to_jpeg


def encode(image: Image.Image, fmt: str, **options) -> bytes:
    out = io.BytesIO()
    image.save(out, format=fmt, **options)
    return out.getvalue()


def decoded(data: bytes) -> Image.Image:
    image = Image.open(io.BytesIO(data))
    image.load()
    return image


def _off_event_loop() -> bool:
    try:
        asyncio.get_running_loop()
        return False
    except RuntimeError:
        return True


def is_white(pixel) -> bool:
    return all(channel > 240 for channel in pixel)


class ToJpegTests(unittest.TestCase):
    # 测试图要够大、取样点离颜色边界够远：JPEG 的色度抽样会把相邻像素的颜色带过来

    def test_transparency_goes_over_white_not_black(self):
        image = Image.new("RGBA", (64, 64), (255, 0, 0, 255))
        image.paste((0, 0, 0, 0), (0, 0, 32, 64))  # 左半边透明（颜色值是黑的）
        jpeg = decoded(to_jpeg(encode(image, "PNG")))
        self.assertEqual(jpeg.format, "JPEG")
        self.assertEqual(jpeg.mode, "RGB")
        self.assertTrue(is_white(jpeg.getpixel((4, 32))), jpeg.getpixel((4, 32)))
        red, green, blue = jpeg.getpixel((56, 32))
        self.assertGreater(red, 200)
        self.assertLess(max(green, blue), 60)

    def test_palette_transparency_and_grayscale_become_rgb(self):
        palette = Image.new("P", (64, 64), 0)
        palette.putpalette([0, 0, 0, 0, 255, 0] + [0] * 762)
        palette.paste(1, (48, 48, 64, 64))
        jpeg = decoded(to_jpeg(encode(palette, "PNG", transparency=0)))
        self.assertEqual(jpeg.mode, "RGB")
        self.assertTrue(is_white(jpeg.getpixel((4, 4))), jpeg.getpixel((4, 4)))  # 透明色铺白底
        self.assertEqual(decoded(to_jpeg(encode(Image.new("L", (3, 3), 128), "PNG"))).mode, "RGB")

    def test_exif_rotation_is_applied(self):
        exif = Image.Exif()
        exif[0x0112] = 6  # 顺时针转 90°
        webp = encode(Image.new("RGB", (8, 4), "blue"), "WEBP", exif=exif.tobytes(), lossless=True)
        self.assertEqual(decoded(to_jpeg(webp)).size, (4, 8))

    def test_the_icc_profile_is_kept_and_output_is_deterministic(self):
        icc = b"fake-icc-profile-bytes"
        png = encode(Image.new("RGB", (5, 5), "green"), "PNG", icc_profile=icc)
        first, second = to_jpeg(png), to_jpeg(png)
        self.assertEqual(first, second)  # 图片 id 是存下来的字节的 SHA-256
        self.assertEqual(decoded(first).info.get("icc_profile"), icc)

    def test_animation_keeps_the_first_frame(self):
        frames = [Image.new("RGB", (4, 4), color) for color in ("red", "blue")]
        out = io.BytesIO()
        frames[0].save(out, format="GIF", save_all=True, append_images=frames[1:])
        red, green, blue = decoded(to_jpeg(out.getvalue())).getpixel((2, 2))
        self.assertGreater(red, 200)
        self.assertLess(blue, 60)

    def test_undecodable_bytes_are_a_bad_image(self):
        with self.assertRaises(err.AppError) as caught:
            to_jpeg(b"\x89PNG\r\n\x1a\nnot really a png")
        self.assertEqual(caught.exception.code, "INDEX_BAD_IMAGE")


class StoredBytesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        image = Image.new("RGB", (6, 4), "orange")
        cls.jpeg = encode(image, "JPEG", quality=80)
        cls.png = encode(image, "PNG")
        cls.webp = encode(image, "WEBP")
        cls.bmp = encode(image, "BMP")

    def test_jpg_keeps_jpeg_bytes_and_converts_everything_else(self):
        self.assertEqual(index_url.stored_bytes(self.jpeg, "jpg"), (self.jpeg, False))
        for name in ("png", "webp", "bmp"):
            with self.subTest(source=name):
                data, converted = index_url.stored_bytes(getattr(self, name), "jpg")
                self.assertTrue(converted)
                self.assertEqual(decoded(data).format, "JPEG")

    def test_original_keeps_what_the_storage_keys_know(self):
        for name in ("jpeg", "png", "webp"):
            with self.subTest(source=name):
                self.assertEqual(index_url.stored_bytes(getattr(self, name), "original"), (getattr(self, name), False))
        data, converted = index_url.stored_bytes(self.bmp, "original")  # 存储 key 没有 .bmp
        self.assertTrue(converted)
        self.assertEqual(decoded(data).format, "JPEG")


class FirstImageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.webp = encode(Image.new("RGB", (6, 4), "purple"), "WEBP")
        cls.jpeg = encode(Image.new("RGB", (6, 4), "purple"), "JPEG")

    def run_with(self, responses, urls, **options):
        """responses：url -> (字节, 媒体类型) 或要抛出的 AppError。"""
        calls = []

        def fetch(url, max_bytes, timeout_s):
            calls.append((url, max_bytes, timeout_s))
            outcome = responses[url]
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        options.setdefault("max_bytes", 1000)
        options.setdefault("timeout_s", 15.0)
        source, attempts = index_url.first_image(urls, fetch=fetch, **options)
        return source, attempts, calls

    def test_the_original_is_used_when_it_downloads(self):
        source, attempts, calls = self.run_with(
            {"https://img.test/o.jpg": (self.jpeg, "image/jpeg"), "https://img.test/large.jpg": (self.jpeg, "image/jpeg")},
            ["https://img.test/o.jpg", "https://img.test/large.jpg"],
        )
        self.assertEqual((source.url, source.index, source.converted, source.data), ("https://img.test/o.jpg", 0, False, self.jpeg))
        self.assertEqual(attempts, [])
        self.assertEqual(calls, [("https://img.test/o.jpg", 1000, 15.0)])  # 后面的缩略图不下载

    def test_thumbnails_are_tried_in_order_after_the_original_fails(self):
        source, attempts, calls = self.run_with(
            {
                "https://img.test/o.webp": err.download_failed("Image download failed (upstream HTTP 403)."),
                "https://img.test/large.webp": err.file_too_large("Image exceeds the 15 MB download limit."),
                "https://img.test/medium.webp": (self.webp, "image/webp"),
                "https://img.test/small.webp": (self.webp, "image/webp"),
            },
            ["https://img.test/o.webp", "https://img.test/large.webp", "https://img.test/medium.webp", "https://img.test/small.webp"],
        )
        self.assertEqual((source.url, source.index, source.media_type, source.converted), ("https://img.test/medium.webp", 2, "image/webp", True))
        self.assertEqual(decoded(source.data).format, "JPEG")
        self.assertEqual([(a.url, a.error) for a in attempts], [
            ("https://img.test/o.webp", "DOWNLOAD_FAILED"), ("https://img.test/large.webp", "FILE_TOO_LARGE"),
        ])
        self.assertEqual(len(calls), 3)

    def test_an_image_that_does_not_decode_is_skipped(self):
        source, attempts, _ = self.run_with(
            {"https://img.test/broken.png": (b"\x89PNG\r\n\x1a\ntruncated", "image/png"), "https://img.test/ok.jpg": (self.jpeg, "image/jpeg")},
            ["https://img.test/broken.png", "https://img.test/ok.jpg"],
        )
        self.assertEqual(source.index, 1)
        self.assertEqual(attempts[0].error, "INDEX_BAD_IMAGE")

    def test_bad_links_are_reasons_not_crashes_and_protocol_relative_links_work(self):
        source, attempts, calls = self.run_with(
            {"https://img.test/large.jpg": (self.jpeg, "image/jpeg")},
            ["javascript:alert(1)", "//img.test/large.jpg"],
        )
        self.assertEqual(attempts[0].error, "INVALID_URL")
        self.assertEqual(source.url, "https://img.test/large.jpg")
        self.assertEqual([call[0] for call in calls], ["https://img.test/large.jpg"])

    def test_nothing_usable_reports_every_url(self):
        source, attempts, _ = self.run_with(
            {"https://img.test/a": err.download_timeout("The image download timed out."), "https://img.test/b": err.unsupported_media_type("not an image")},
            ["https://img.test/a", "https://img.test/b"],
        )
        self.assertIsNone(source)
        self.assertEqual([a.error for a in attempts], ["DOWNLOAD_TIMEOUT", "UNSUPPORTED_MEDIA_TYPE"])
        detail = index_url.unavailable_detail(attempts)
        self.assertIn("none of the 2 image URLs", detail)
        self.assertIn("#1 DOWNLOAD_TIMEOUT: The image download timed out.", detail)
        self.assertIn("#2 UNSUPPORTED_MEDIA_TYPE: not an image", detail)

    def test_the_request_budget_bounds_each_attempt_and_stops_when_used_up(self):
        now = [0.0]

        def slow_failure(seconds):
            def fail(*_):
                now[0] += seconds
                raise err.download_timeout("timed out")
            return fail

        fetches = {"https://img.test/a": slow_failure(15), "https://img.test/b": slow_failure(10)}
        timeouts = []

        def fetch(url, max_bytes, timeout_s):
            timeouts.append(timeout_s)
            return fetches[url](url)

        source, attempts = index_url.first_image(
            ["https://img.test/a", "https://img.test/b", "https://img.test/c", "https://img.test/d"],
            fetch=fetch, max_bytes=1000, timeout_s=15.0, budget_s=25.0, clock=lambda: now[0],
        )
        self.assertIsNone(source)
        self.assertEqual(timeouts, [15.0, 10.0])  # 第二个只剩 10 秒
        self.assertEqual([a.url for a in attempts], ["https://img.test/a", "https://img.test/b", "https://img.test/c", "https://img.test/d"])
        self.assertIn("not tried", attempts[2].detail)


class RecordFailureTests(unittest.TestCase):
    def test_a_request_that_never_reached_the_index_is_recorded_as_failed(self):
        metadata = Mock()
        use_case = IndexImageUseCase(Mock(), Mock(), metadata, model=Mock())
        use_case.record_failure("南瓜", err.index_source_unavailable("none of the 2 image URLs gave a usable image"), started=0.0, trace_id="t-1")
        (row,), = metadata.record_index_tasks.call_args.args
        self.assertEqual(row["filename"], "南瓜")
        self.assertEqual(row["status"], "failed")
        self.assertEqual(row["error_code"], "INDEX_SOURCE_UNAVAILABLE")
        self.assertIn("none of the 2", row["error_detail"])
        self.assertEqual(row["trace_id"], "t-1")

    def test_a_record_that_cannot_be_written_does_not_raise(self):
        metadata = Mock()
        metadata.record_index_tasks.side_effect = RuntimeError("db down")
        with self.assertLogs("retrieval.index", level="ERROR") as logs:
            IndexImageUseCase(Mock(), Mock(), metadata, model=Mock()).record_failure("x", err.download_failed("no"), started=0.0)
        self.assertIn("index task record not written", logs.output[0])


class OriginalContentTypeTests(unittest.TestCase):
    def test_the_original_gets_its_content_type_from_its_bytes(self):
        storage = MagicMock()
        jpeg = encode(Image.new("RGB", (4, 4), "red"), "JPEG")
        put_original_and_thumb(storage, "00000000-0000-4000-8000-000000000001", jpeg, ext="jpg")
        self.assertEqual(storage.put_original.call_args.kwargs["content_type"], "image/jpeg")

    def test_formats_the_header_check_does_not_know_get_none(self):
        storage = MagicMock()
        bmp = encode(Image.new("RGB", (4, 4), "red"), "BMP")
        put_original_and_thumb(storage, "00000000-0000-4000-8000-000000000001", bmp, ext="jpg")
        self.assertIsNone(storage.put_original.call_args.kwargs["content_type"])


class IndexUrlHttpTests(unittest.TestCase):
    def setUp(self):
        self.calls = {}
        self.jpeg = encode(Image.new("RGB", (6, 4), "teal"), "JPEG")
        self.png = encode(Image.new("RGBA", (6, 4), (0, 128, 128, 255)), "PNG")

        def execute_file(item, *, trace_id=None):
            self.calls["index_file"] = {**item, "trace_id": trace_id, "off_loop": _off_event_loop()}
            return {
                "id": "img-1", "filename": item["filename"], "original_url": "https://cdn/o/img-1.jpg",
                "thumb_url": "https://cdn/t/img-1.webp", "scenes": ["general"], "label_status": "unlabeled",
                "width": 6, "height": 4, "created": True,
            }

        self.record_failure = Mock()
        self.stack = SimpleNamespace(index_uc=SimpleNamespace(execute_file=execute_file, record_failure=self.record_failure))
        self.runtime = ApplicationState(
            config={},
            config_info={},
            http_client=Mock(),
            settings=SimpleNamespace(
                predict=SimpleNamespace(max_image_bytes=1024 * 1024, http_timeout=5.0),
                qdrant=SimpleNamespace(collection=""),
            ),
            retrieval=self.stack,
        )
        app = FastAPI()
        register_exception_handlers(app)
        app.include_router(routes.router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        p = patch.object(routes, "get_application_state", return_value=self.runtime)
        p.start()
        self.addCleanup(p.stop)
        self.responses = {}
        self.fetched = []

        def fetch(url, max_bytes, timeout_s):
            self.fetched.append((url, max_bytes, timeout_s, _off_event_loop()))
            outcome = self.responses[url]
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        p = patch.object(retrieval_service, "_fetch_public_image", fetch)
        p.start()
        self.addCleanup(p.stop)

    def test_falls_back_to_a_thumbnail_and_stores_it_as_jpeg_with_the_annotation(self):
        self.responses = {
            "https://img.test/o.png": err.download_failed("Image download failed (upstream HTTP 404)."),
            "https://img.test/large.png": (self.png, "image/png"),
        }
        response = self.client.post("/api/index/url", json={
            "urls": ["https://img.test/o.png", "https://img.test/large.png"],
            "filename": "  永佳 青贝贝南瓜  ", "category": "ingredient.pumpkin", "label_status": "verified",
            "tags": ["南瓜"], "description": "整个南瓜", "food_state": "raw", "license": "unknown",
        })
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["indexed"][0]["id"], "img-1")
        self.assertEqual(body["failed"], [])
        self.assertEqual(body["source"], {"url": "https://img.test/large.png", "index": 1, "media_type": "image/png", "converted": True})
        self.assertEqual(body["attempts"], [{
            "url": "https://img.test/o.png", "error": "DOWNLOAD_FAILED", "detail": "Image download failed (upstream HTTP 404).",
        }])
        item = self.calls["index_file"]
        self.assertEqual(decoded(item["image_bytes"]).format, "JPEG")
        self.assertEqual(item["filename"], "永佳 青贝贝南瓜")
        self.assertEqual((item["category"], item["label_status"], item["tags"], item["description"], item["food_state"]),
                         ("ingredient.pumpkin", "verified", ["南瓜"], "整个南瓜", "raw"))
        self.assertEqual(item["source_type"], EXTERNAL_SOURCE_TYPE)  # 没给来源：外部图搜
        self.assertEqual(item["trace_id"], body["trace_id"])
        self.assertTrue(item["off_loop"])
        self.assertTrue(all(fetch[3] for fetch in self.fetched))  # 下载也不在事件循环上
        self.assertEqual([fetch[1:3] for fetch in self.fetched], [(1024 * 1024, 5.0)] * 2)
        self.record_failure.assert_not_called()

    def test_jpeg_bytes_are_stored_as_downloaded_and_the_source_type_can_be_given(self):
        self.responses = {"https://img.test/o.jpg": (self.jpeg, "image/jpeg")}
        response = self.client.post("/api/index/url", json={"urls": ["https://img.test/o.jpg"], "source_type": "crawled"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["source"]["converted"], False)
        item = self.calls["index_file"]
        self.assertEqual(item["image_bytes"], self.jpeg)
        self.assertEqual(item["source_type"], "crawled")
        self.assertEqual(item["filename"], "https://img.test/o.jpg")  # 没给 filename：第一个地址

    def test_image_format_original_keeps_a_png(self):
        self.responses = {"https://img.test/o.png": (self.png, "image/png")}
        response = self.client.post("/api/index/url", json={"urls": ["https://img.test/o.png"], "image_format": "original"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.calls["index_file"]["image_bytes"], self.png)

    def test_no_usable_url_is_502_with_every_reason_and_a_failed_record(self):
        self.responses = {
            "https://img.test/o.jpg": err.download_timeout("The image download timed out."),
            "https://img.test/large.jpg": err.forbidden_host("Only public image hosts are allowed."),
        }
        response = self.client.post("/api/index/url", json={"urls": ["https://img.test/o.jpg", "https://img.test/large.jpg"], "filename": "南瓜"})
        self.assertEqual(response.status_code, 502, response.text)
        body = response.json()
        self.assertEqual(body["error"], "INDEX_SOURCE_UNAVAILABLE")
        self.assertIn("#1 DOWNLOAD_TIMEOUT", body["detail"])
        self.assertIn("#2 FORBIDDEN_HOST", body["detail"])
        self.assertEqual(body["errors"], [  # 每个地址的原因，前端逐条显示
            {"url": "https://img.test/o.jpg", "error": "DOWNLOAD_TIMEOUT", "detail": "The image download timed out."},
            {"url": "https://img.test/large.jpg", "error": "FORBIDDEN_HOST", "detail": "Only public image hosts are allowed."},
        ])
        self.assertNotIn("index_file", self.calls)
        label, failure = self.record_failure.call_args.args
        self.assertEqual(label, "南瓜")
        self.assertEqual(failure.code, "INDEX_SOURCE_UNAVAILABLE")
        self.assertEqual(self.record_failure.call_args.kwargs["trace_id"], body["trace_id"])

    def test_index_failures_keep_their_code_and_status(self):
        self.responses = {"https://img.test/o.jpg": (self.jpeg, "image/jpeg")}
        self.stack.index_uc.execute_file = Mock(side_effect=err.AppError("INDEX_UNKNOWN_SCENE", "unknown scene 'x'"))
        response = self.client.post("/api/index/url", json={"urls": ["https://img.test/o.jpg"], "scene": "x"})
        self.assertEqual(response.status_code, 422, response.text)
        self.assertEqual(response.json()["error"], "INDEX_UNKNOWN_SCENE")

    def test_the_url_list_is_validated_before_anything_is_downloaded(self):
        for body in (
            {"urls": []},
            {"urls": [f"https://img.test/{n}.jpg" for n in range(index_url.MAX_INDEX_URLS + 1)]},
            {"urls": [""]},
            {"urls": ["https://img.test/a.jpg"], "image_format": "png"},
            {},
        ):
            with self.subTest(body=body):
                response = self.client.post("/api/index/url", json=body)
                self.assertEqual(response.status_code, 422, response.text)
                self.assertEqual(response.json()["error"], "VALIDATION_ERROR")
        self.assertEqual(self.fetched, [])

    def test_without_a_retrieval_stack_nothing_is_downloaded(self):
        self.runtime.retrieval = None
        self.runtime.retrieval_error = "qdrant down"
        response = self.client.post("/api/index/url", json={"urls": ["https://img.test/o.jpg"]})
        self.assertEqual(response.status_code, 503, response.text)
        self.assertEqual(response.json()["error"], "NOT_READY")
        self.assertEqual(self.fetched, [])


if __name__ == "__main__":
    unittest.main()
