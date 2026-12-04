"""score_threshold 解析：auto 缺省 0.8，search/batch 缺省仍 0.55。"""

import math
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.v1 import batch_search as batch_routes
from app.api.v1 import retrieval as search_routes
from app.bootstrap.state import ApplicationState
from app.core import errors as err
from app.core.exceptions import register_exception_handlers
from app.schemas.auto_search import SCORE_THRESHOLD_DOC
from app.services.retrieval.active_model import ActiveModel
from app.services.retrieval.score_threshold import (
    DEFAULT_AUTO_SCORE_THRESHOLD,
    DEFAULT_SCORE_THRESHOLD,
    resolve_score_threshold,
)
from app.services.retrieval.search_image import SearchImageUseCase


class FakeMetadata:
    def get_scene_by_code(self, code):
        if code != "general":
            return None
        return {"id": 1, "code": "general", "name": "通用", "outputs_heating": False, "is_active": True}

    def list_scene_codes(self, active_only=True):
        return ["general"]


MODEL = ActiveModel(id=1, name="m", version="v", collection="c", dim=4, distance="cosine")


def use_case():
    return SearchImageUseCase(Mock(), Mock(), FakeMetadata(), model=MODEL)


class ResolveScoreThresholdTests(unittest.TestCase):
    def test_shared_default_remains_0_55(self):
        self.assertEqual(DEFAULT_SCORE_THRESHOLD, 0.55)
        self.assertEqual(DEFAULT_AUTO_SCORE_THRESHOLD, 0.8)
        self.assertEqual(resolve_score_threshold(None), 0.55)
        self.assertEqual(resolve_score_threshold(), 0.55)

    def test_auto_default_is_0_8(self):
        self.assertEqual(resolve_score_threshold(None, default=DEFAULT_AUTO_SCORE_THRESHOLD), 0.8)
        self.assertEqual(resolve_score_threshold(None, default=0.8), 0.8)

    def test_explicit_legal_values(self):
        self.assertEqual(resolve_score_threshold(0), 0.0)
        self.assertEqual(resolve_score_threshold(0, default=0.8), 0.0)
        self.assertEqual(resolve_score_threshold(0.30), 0.30)
        self.assertEqual(resolve_score_threshold(0.55, default=0.8), 0.55)
        self.assertEqual(resolve_score_threshold(0.8), 0.8)
        self.assertEqual(resolve_score_threshold(1), 1.0)
        self.assertEqual(resolve_score_threshold(1.0, default=0.8), 1.0)

    def test_out_of_range_and_non_finite(self):
        for value in (0.1, 0.29, 1.01, -1, math.inf, math.nan):
            with self.subTest(value=value):
                with self.assertRaises(err.AppError) as raised:
                    resolve_score_threshold(value)
                self.assertEqual(raised.exception.code, "SEARCH_BAD_SCORE_THRESHOLD")
        with self.assertRaises(err.AppError) as raised:
            resolve_score_threshold("high")
        self.assertEqual(raised.exception.code, "SEARCH_BAD_SCORE_THRESHOLD")


class SearchAndBatchDefaultTests(unittest.TestCase):
    """POST /api/search 与 /api/search/batch/* 省略或 null 仍为 0.55。"""

    def test_use_case_check_omits_to_0_55(self):
        self.assertEqual(use_case().check()["score_threshold"], 0.55)
        self.assertEqual(use_case().check(score_threshold=None)["score_threshold"], 0.55)
        self.assertEqual(use_case().check(score_threshold=0)["score_threshold"], 0.0)
        self.assertEqual(use_case().check(score_threshold=0.8)["score_threshold"], 0.8)
        with self.assertRaises(err.AppError) as raised:
            use_case().check(score_threshold=0.1)
        self.assertEqual(raised.exception.code, "SEARCH_BAD_SCORE_THRESHOLD")

    def test_search_http_omit_and_json_null_pass_none_and_use_case_defaults_to_0_55(self):
        calls = []

        def execute(**kwargs):
            calls.append(kwargs.get("score_threshold"))
            resolved = resolve_score_threshold(kwargs.get("score_threshold"))
            return {"source": "empty", "scene": "general", "outputs_heating": False,
                    "items": [], "score_threshold": resolved}

        runtime = ApplicationState(
            config={}, config_info={}, http_client=Mock(),
            settings=SimpleNamespace(predict=SimpleNamespace(max_image_bytes=1024, http_timeout=5.0)),
            retrieval=SimpleNamespace(search_uc=SimpleNamespace(execute=execute)),
        )
        app = FastAPI()
        register_exception_handlers(app)
        app.include_router(search_routes.router)
        client = TestClient(app)
        self.addCleanup(client.close)
        patch.object(search_routes, "get_application_state", return_value=runtime).start()
        self.addCleanup(patch.stopall)
        fetch = patch("app.api.services.retrieval.read_url_bytes", return_value=b"downloaded")
        fetch.start()
        self.addCleanup(fetch.stop)

        omitted = client.post("/api/search", data={"img_url": "https://x/a.jpg"})
        self.assertEqual(omitted.status_code, 200, omitted.text)
        self.assertIsNone(calls[-1])
        self.assertEqual(resolve_score_threshold(calls[-1]), 0.55)

        nulled = client.post("/api/search", json={"img_url": "https://x/a.jpg", "score_threshold": None})
        self.assertEqual(nulled.status_code, 200, nulled.text)
        self.assertIsNone(calls[-1])
        self.assertEqual(resolve_score_threshold(calls[-1]), 0.55)

    def test_batch_http_omit_reports_0_55(self):
        real = use_case()
        search = SimpleNamespace(
            check=real.check,
            execute=Mock(return_value={"source": "empty", "items": [], "message": "no matches"}),
        )
        runtime = ApplicationState(
            config={}, config_info={}, http_client=Mock(),
            settings=SimpleNamespace(predict=SimpleNamespace(max_image_bytes=8, http_timeout=3.0)),
            retrieval=SimpleNamespace(search_uc=search),
        )
        app = FastAPI()
        register_exception_handlers(app)
        app.include_router(batch_routes.router)
        client = TestClient(app)
        self.addCleanup(client.close)
        patch.object(batch_routes, "get_application_state", return_value=runtime).start()
        self.addCleanup(patch.stopall)

        response = client.post(
            "/api/search/batch/files",
            files=[("files", ("valid.png", b"valid", "image/png"))],
        )
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["score_threshold"], 0.55)
        search.execute.assert_called()
        self.assertIsNone(search.execute.call_args.kwargs["score_threshold"])
        self.assertEqual(resolve_score_threshold(search.execute.call_args.kwargs["score_threshold"]), 0.55)

    def test_auto_schema_documents_the_0_8_default(self):
        self.assertIn("不传为 0.8", SCORE_THRESHOLD_DOC)
        self.assertNotIn("不传为 0.55", SCORE_THRESHOLD_DOC)


if __name__ == "__main__":
    unittest.main()
