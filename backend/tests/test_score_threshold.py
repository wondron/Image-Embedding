"""相似度阈值：search/batch 的 score_threshold 取自请求，缺省 0.55；业务搜图的两个阈值取自配置
（AUTO_SEARCH_CONFIG，整图搜索和区域搜索各一个），缺省 0.8，请求里没有。取值范围是同一个。
"""

import math
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.v1 import auto_search as auto_routes
from app.api.v1 import batch_search as batch_routes
from app.api.v1 import retrieval as search_routes
from app.bootstrap import lifespan
from app.bootstrap.state import ApplicationState
from app.core import errors as err
from app.core.config.constant import SCORE_THRESHOLD_MAX, SCORE_THRESHOLD_MIN
from app.core.config.settings import AutoSearchSettings
from app.core.exceptions import register_exception_handlers
from app.schemas.auto_search import AutoSearchUrlRequest
from app.services.retrieval.active_model import ActiveModel
from app.services.retrieval.score_threshold import (
    DEFAULT_SCORE_THRESHOLD,
    MAX_SCORE_THRESHOLD,
    MIN_SCORE_THRESHOLD,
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
        self.assertEqual(resolve_score_threshold(None), 0.55)
        self.assertEqual(resolve_score_threshold(), 0.55)

    def test_another_default_can_be_given(self):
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


class AutoSearchSettingsTests(unittest.TestCase):
    """AUTO_SEARCH_CONFIG：业务搜图整图搜索和区域搜索的相似度阈值，各用各的。"""

    def section(self, **values):
        return AutoSearchSettings.from_config({"AUTO_SEARCH_CONFIG": values})

    def test_without_the_section_both_are_0_8(self):
        self.assertEqual(AutoSearchSettings(), AutoSearchSettings(full_score_threshold=0.8, region_score_threshold=0.8))
        for config in ({}, {"AUTO_SEARCH_CONFIG": None}, {"AUTO_SEARCH_CONFIG": {}}):
            with self.subTest(config=config):
                self.assertEqual(AutoSearchSettings.from_config(config), AutoSearchSettings())

    def test_each_is_set_on_its_own_and_the_other_keeps_its_default(self):
        self.assertEqual(
            self.section(full_score_threshold=0.9), AutoSearchSettings(full_score_threshold=0.9, region_score_threshold=0.8)
        )
        self.assertEqual(
            self.section(region_score_threshold=0.45), AutoSearchSettings(full_score_threshold=0.8, region_score_threshold=0.45)
        )
        self.assertEqual(
            self.section(full_score_threshold=0.85, region_score_threshold=0.6),
            AutoSearchSettings(full_score_threshold=0.85, region_score_threshold=0.6),
        )

    def test_yaml_scalars_are_coerced_and_an_empty_value_is_the_default(self):
        settings = self.section(full_score_threshold="0.75", region_score_threshold=1)
        self.assertEqual(settings, AutoSearchSettings(full_score_threshold=0.75, region_score_threshold=1.0))
        self.assertEqual(self.section(full_score_threshold="", region_score_threshold=None), AutoSearchSettings())

    def test_zero_turns_a_threshold_off_and_the_range_is_the_one_of_score_threshold(self):
        self.assertEqual((SCORE_THRESHOLD_MIN, SCORE_THRESHOLD_MAX), (0.30, 1.0))
        self.assertEqual((MIN_SCORE_THRESHOLD, MAX_SCORE_THRESHOLD), (SCORE_THRESHOLD_MIN, SCORE_THRESHOLD_MAX))
        self.assertEqual(
            self.section(full_score_threshold=0, region_score_threshold="0"),
            AutoSearchSettings(full_score_threshold=0.0, region_score_threshold=0.0),
        )
        for value in (0, 0.30, 0.55, 0.8, 1):
            with self.subTest(value=value):
                # 配置里能写的值，就是 POST /api/search 的 score_threshold 能传的值
                self.assertEqual(self.section(region_score_threshold=value).region_score_threshold, resolve_score_threshold(value))

    def test_a_value_that_cannot_be_used_names_its_key(self):
        for key in ("full_score_threshold", "region_score_threshold"):
            for value in (0.1, 0.29, 1.01, -1, "nan", "inf", "high", True, False, [0.8]):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError) as raised:
                    self.section(**{key: value})
                self.assertIn(f"AUTO_SEARCH_CONFIG.{key}", str(raised.exception))
        with self.assertRaises(ValueError) as raised:
            AutoSearchSettings.from_config({"AUTO_SEARCH_CONFIG": 0.8})
        self.assertIn("AUTO_SEARCH_CONFIG must be a mapping", str(raised.exception))


class AutoSearchConfigReloadTests(unittest.TestCase):
    """启动和 Nacos 重读配置时的 AUTO_SEARCH_CONFIG：写错的那次更新不生效，改对的不用重启就用上。"""

    def setUp(self):
        self.embedder = SimpleNamespace(model_path="embedding.onnx", warmup=Mock())
        for name, replacement in (
            ("create_embedder", Mock(return_value=self.embedder)),
            ("create_food_service", Mock(side_effect=lambda config, embedding: SimpleNamespace(embeddingTool=embedding))),
        ):
            patched = patch.object(lifespan, name, replacement)
            patched.start()
            self.addCleanup(patched.stop)
        self.config = {"AUTO_SEARCH_CONFIG": {"full_score_threshold": 0.8, "region_score_threshold": 0.8}}
        self.runtime = ApplicationState(
            config=self.config, config_info={"source": "test"}, http_client=Mock(),
            settings=SimpleNamespace(
                warmup=SimpleNamespace(enabled=False, embedding_runs=0, groundingdino_runs=0, segment_runs=0, recipe_runs=0),
                application=SimpleNamespace(env="test"),
                config=SimpleNamespace(yaml_path="config/param/config.yaml"),
            ),
        )
        self.provider = Mock()
        self.provider.source_info.return_value = {}

    def reload(self, config):
        return lifespan.apply_nacos_config_update(self.runtime, self.provider, SimpleNamespace(config=config, data_ids=("x",)))

    def test_new_thresholds_are_published_and_logged(self):
        updated = {"AUTO_SEARCH_CONFIG": {"full_score_threshold": 0.9, "region_score_threshold": 0.6}}
        with self.assertLogs("lifespan", level="INFO") as logs:
            self.assertTrue(self.reload(updated))
        self.assertIs(self.runtime.config, updated)
        self.assertEqual(AutoSearchSettings.from_config(self.runtime.config), AutoSearchSettings(0.9, 0.6))
        (line,) = [record.getMessage() for record in logs.records if "业务搜图阈值" in record.getMessage()]
        self.assertIn("整图=0.9 | 区域=0.6", line)

        # 别的配置变了、这一节没变：不重复记
        other = {**updated, "GLOBAL_FILTER": {"switch": False}}
        with self.assertLogs("lifespan", level="INFO") as logs:
            self.assertTrue(self.reload(other))
        self.assertEqual([record.getMessage() for record in logs.records if "业务搜图阈值" in record.getMessage()], [])

    def test_an_update_with_a_threshold_that_cannot_be_used_is_refused_before_any_model_is_loaded(self):
        for section in ({"region_score_threshold": 1.8}, {"full_score_threshold": "high"}, "0.8"):
            with self.subTest(section=section):
                with self.assertLogs("lifespan", level="ERROR"):
                    self.assertFalse(self.reload({"AUTO_SEARCH_CONFIG": section}))
                self.assertIs(self.runtime.config, self.config)  # 继续用原来的配置
                self.assertIn("AUTO_SEARCH_CONFIG", self.runtime.config_info["last_reload_error"])
        lifespan.create_embedder.assert_not_called()
        lifespan.create_food_service.assert_not_called()

    def test_startup_logs_the_thresholds_or_the_mistake_and_goes_on(self):
        with self.assertLogs("lifespan", level="INFO") as logs:
            lifespan.check_auto_search_config({})
        self.assertIn("业务搜图阈值 | 整图=0.8 | 区域=0.8", logs.records[0].getMessage())
        with self.assertLogs("lifespan", level="ERROR") as logs:
            lifespan.check_auto_search_config({"AUTO_SEARCH_CONFIG": {"full_score_threshold": 0.1}})
        self.assertIn("AUTO_SEARCH_CONFIG.full_score_threshold", logs.records[0].getMessage())


class AutoSearchRequestTests(unittest.TestCase):
    """业务搜图的请求定不了相似度阈值：只有为兼容旧调用方接收的 score_threshold，标为已废弃。"""

    def test_the_only_threshold_parameter_is_the_deprecated_score_threshold(self):
        self.assertTrue(AutoSearchUrlRequest.model_fields["score_threshold"].deprecated)
        app = FastAPI()
        app.include_router(auto_routes.router)
        schema = app.openapi()
        form = schema["paths"]["/api/search/auto/file"]["post"]["requestBody"]["content"]["multipart/form-data"]["schema"]
        (form_name,) = [name for name in schema["components"]["schemas"] if form.get("$ref", "").endswith(f"/{name}")]
        for name in (form_name, "AutoSearchUrlRequest"):
            with self.subTest(schema=name):
                properties = schema["components"]["schemas"][name]["properties"]
                self.assertIn("top_k", properties)
                self.assertEqual([key for key in properties if "threshold" in key], ["score_threshold"])
                self.assertIs(properties["score_threshold"].get("deprecated"), True)


if __name__ == "__main__":
    unittest.main()
