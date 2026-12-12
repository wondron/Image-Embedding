"""模型工具 · 业务搜图（POST /api/tools/auto-search/file、/url，app.api.services.auto_search_trace）：
跑一次业务搜图，返回每一步用的参数和结果。

最重要的一条：answer 和业务搜图接口的响应一样（跑的是同一份代码，这里用同样的请求对照）。其余检查每一步说的
是不是真的：最相近的图各去了哪里、检测框为什么没用上、整图有结果时后面几步跑完但不进 answer、换的参数只管
这一次、失败和没做的原因、不会多调付费的 Global。

相似度阈值不在业务搜图的请求里：整图搜索和区域搜索各用 AUTO_SEARCH_CONFIG 里自己的那个，这里的配置把两个
都设成 0.55；排查接口可以只为这一次换其中任何一个（full_score_threshold、region_score_threshold）。

不需要模型或 GPU：GdinoDetect 是真的（caption、NMS），只有推理换成固定结果；编码器按像素尺寸区分整图和
裁剪图，向量库按向量回答并像 Qdrant 那样按阈值过滤；菜谱识别模型按裁剪图的尺寸回答。
"""

import copy
import json
import logging
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import cv2
import numpy as np
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.v1 import auto_search, tools
from app.bootstrap.state import ApplicationState
from app.clients.ground_dino import GdinoDetect
from app.clients.recipe_classifier import RecipeMatch
from app.core import errors as err
from app.core.exceptions import register_exception_handlers
from app.core.middleware import TraceIdMiddleware
from app.services.predict.food_service import FoodService
from app.services.retrieval.active_model import ActiveModel
from app.services.retrieval.search_image import SearchImageUseCase

WIDTH, HEIGHT = 200, 100
ROW_A = "aaaaaaaa-0000-0000-0000-000000000001"
ROW_B = "bbbbbbbb-0000-0000-0000-000000000002"
ROW_C = "cccccccc-0000-0000-0000-000000000003"
ROW_D = "dddddddd-0000-0000-0000-000000000004"
GONE = "eeeeeeee-0000-0000-0000-000000000005"  # 向量库里有，数据库里没有

# 编码器对这个尺寸（高, 宽）的图给出的向量：整图、三个框的裁剪图
WHOLE, LEFT_CROP, RIGHT_CROP, EXTRA_CROP = (HEIGHT, WIDTH), (100, 100), (50, 50), (50, 26)
VECTORS = {
    WHOLE: [1.0, 0.0, 0.0, 0.0], LEFT_CROP: [0.0, 1.0, 0.0, 0.0],
    RIGHT_CROP: [0.0, 0.0, 1.0, 0.0], EXTRA_CROP: [0.0, 0.0, 0.0, 1.0],
}
# GroundingDINO 的输出（归一化的 cx, cy, w, h）和它们在图上的像素位置
LEFT, RIGHT = [0.25, 0.5, 0.5, 1.0], [0.875, 0.5, 0.25, 0.5]
TINY, EXTRA = [0.5, 0.5, 0.0625, 0.0625], [0.625, 0.5, 0.125, 0.5]
BOXES = {"left": [0, 0, 100, 100], "right": [150, 25, 200, 75], "tiny": [93, 46, 107, 54], "extra": [112, 25, 138, 75]}
DETECTED = {
    "boxes": [LEFT, RIGHT, TINY, EXTRA], "logits": [0.75, 0.5, 0.875, 0.4375], "phrases": ["food", "dish", "crumb", "food"],
}

SECRET = "pg-s3cret"
CONFIG = {
    "AUTO_SEARCH_CONFIG": {"full_score_threshold": 0.55, "region_score_threshold": 0.55},
    "AUTO_SEARCH_REGION_CONFIG": {
        "enabled": True, "caption": "food . dish", "box_threshold": 0.4, "text_threshold": 0.3, "max_regions": 2,
    },
    "RECIPE_DETECT_CONFIG": {"enabled": True, "threshold": 0.95},
    "GROUNDINGDINO_CONFIG": {
        "model_path": "gdino.onnx", "tokenizer_path": "bert-base-uncased", "caption": "object .",
        "box_threshold": 0.35, "text_threshold": 0.25, "nms_threshold": 0.5, "container_min_children": 0,
    },
    "FLAB_CONFIG": {
        "API_URL": "https://search.invalid/global_search", "API_KEY": "test-only-key", "DOC_COUNT": 5,
        "MAX_SNIPPET_LENGTH": 300, "THRESHOLD": 0.8, "EnableWaiting": False, "Timeout": 5,
    },
    "GLOBAL_FILTER": {"switch": False, "threshold": 0.7},
    "POSTGRES_CONFIG": {"host": "db", "user": "u", "database": "d", "password": SECRET},
}
GLOBAL_CARD = {"tags": "番茄", "description": "", "original_url": "https://img.example/a.jpg", "similarity": None, "details": {}}


def encoded(width=WIDTH, height=HEIGHT):
    ok, data = cv2.imencode(".png", np.full((height, width, 3), 127, dtype=np.uint8))
    assert ok
    return data.tobytes()


QUERY = encoded()


class CannedDetector(GdinoDetect):
    """真的 GdinoDetect，只把模型推理换成固定结果。"""

    def __init__(self):
        with patch.object(GdinoDetect, "load_model"):
            super().__init__(copy.deepcopy(CONFIG))
        self.sess = object()  # detect() 只检查它不是 None
        self.result = DETECTED
        self.error = None
        self.calls = []

    def predict_with_metadata(self, image, caption, box_threshold, text_threshold, *, validate_thresholds=True):
        self.calls.append((caption, box_threshold, text_threshold))
        if self.error is not None:
            raise self.error
        return copy.deepcopy(self.result), {}


class FakeClassifier:
    """按裁剪图的尺寸给出最相近的几道菜；classify 给出第一道，和真的一样。"""

    model_path, labels_path = "robam_model.onnx", "robam_labels.pkl"

    def __init__(self):
        self.dishes = {
            LEFT_CROP: [RecipeMatch("清蒸鲈鱼", 0.97), RecipeMatch("红烧肉", 0.6)],
            RIGHT_CROP: [RecipeMatch("玉米面", 0.92), RecipeMatch("荷塘小炒", 0.91)],
        }

    def rank(self, image, k):
        return self.dishes.get(image.shape[:2], [RecipeMatch("没见过的菜", 0.1)])[:k]

    def classify(self, images):
        return [self.rank(image, 1)[0] for image in images]


class FakeEmbedding:
    def __init__(self):
        self.sizes = []
        self.broken = set()  # 这些尺寸的图编码失败

    def embed_bytes(self, image_bytes):
        image = cv2.imdecode(np.frombuffer(image_bytes, dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None or image.shape[:2] in self.broken:
            raise ValueError("cannot decode")
        self.sizes.append(image.shape[:2])
        return VECTORS[image.shape[:2]]

    def fingerprint(self):
        return {"spec": {"model_path": "emb/multitask_cls.onnx", "output_name": "cls_emb", "scale": [224, 224],
                         "mean": [0.485], "std": [0.229], "img_interp": "cubic"}}


class FakeVectors:
    """像 Qdrant 那样：取最相近的 top_k，再按阈值过滤。"""

    def __init__(self):
        self.near = {
            WHOLE: [(ROW_D, 0.53), (ROW_A, 0.41)],
            LEFT_CROP: [(ROW_A, 0.8), (ROW_B, 0.6)],
            RIGHT_CROP: [(ROW_B, 0.7), (ROW_C, 0.65), (ROW_D, 0.5)],
        }
        self.thresholds = []

    def search(self, vector, *, top_k, score_threshold, scene):
        self.thresholds.append(score_threshold)
        size = {tuple(known): size for size, known in VECTORS.items()}[tuple(vector)]
        nearest = self.near.get(size, [])[:top_k]
        return [{"id": i, "score": s} for i, s in nearest if score_threshold is None or s > score_threshold]


class FakeMetadata:
    def get_scene_by_code(self, code):
        if code not in ("general", "oven"):
            return None
        return {"id": 1, "code": code, "name": {"general": "通用", "oven": "一体机"}[code],
                "outputs_heating": code == "oven", "is_active": True}

    def list_scene_codes(self, active_only=True):
        return ["general", "oven"]

    def get_active_by_ids(self, ids, scene=None):
        return {
            i: {"id": i, "category_id": 7, "category_name": "牛排", "original_url": f"https://cdn/{i}.jpg",
                "thumb_url": f"https://cdn/{i}.webp", "tags": ["牛排"], "food_state": "raw"}
            for i in ids if i != GONE
        }

    def map_categories_to_scene_labels(self, scene_id, category_ids):
        return {category_id: {"name": "肉类"} for category_id in category_ids}


class AutoSearchTraceTests(unittest.TestCase):
    def setUp(self):
        self.embedding, self.vectors = FakeEmbedding(), FakeVectors()
        self.detector, self.classifier = CannedDetector(), FakeClassifier()
        model = ActiveModel(id=3, name="cls", version="v2", collection="images_v2", dim=4, distance="cosine")
        search = SearchImageUseCase(self.embedding, self.vectors, FakeMetadata(), model=model)
        food = FoodService(CONFIG, Mock())
        food.searchTool, food.searchFilter = Mock(), Mock()
        food.searchTool.detect.return_value = [dict(GLOBAL_CARD)]
        food.searchFilter.detect.return_value = [dict(GLOBAL_CARD)]
        self.global_search = food.searchTool.detect
        self.runtime = ApplicationState(
            config=copy.deepcopy(CONFIG), config_info={}, http_client=Mock(),
            settings=SimpleNamespace(predict=SimpleNamespace(max_image_bytes=1 << 20, http_timeout=3.0)),
            retrieval=SimpleNamespace(search_uc=search, embedding=self.embedding),
            food_service=food, detector=self.detector, recipe_classifier=self.classifier,
        )
        app = FastAPI()
        register_exception_handlers(app)
        app.add_middleware(TraceIdMiddleware)
        for module in (auto_search, tools):
            app.include_router(module.router)
            state = patch.object(module, "get_application_state", return_value=self.runtime)
            state.start()
            self.addCleanup(state.stop)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        fetch = patch("app.clients.image_fetch.public_image.fetch_image", return_value=(QUERY, "image/png"))
        self.fetch = fetch.start()
        self.addCleanup(fetch.stop)

    def post(self, path, *, status=200, **request):
        response = self.client.post(path, **request)
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def trace(self, *, data=QUERY, status=200, **fields):
        return self.post("/api/tools/auto-search/file", status=status, data=fields,
                         files={"file": ("dish.png", data, "image/png")})

    def business(self, *, status=200, **fields):
        return self.post("/api/search/auto/file", status=status, data=fields, files={"file": ("dish.png", QUERY, "image/png")})

    def statuses(self, candidates):
        return [(candidate["id"], candidate["status"]) for candidate in candidates]

    def configure(self, section, **values):
        """改配置里的一节（像 Nacos 重读那样，下一次请求起生效）。"""
        self.runtime.config[section] = {**self.runtime.config.get(section, {}), **values}

    def thresholds(self, body):
        """响应里这一次用的（整图阈值, 区域阈值），以及配置里的。"""
        search = body["search"]
        return (
            (search["full_score_threshold"], search["region_score_threshold"]),
            (search["configured_full_score_threshold"], search["configured_region_score_threshold"]),
        )

    def searched_with(self):
        """向量库收到的阈值，按次数：带阈值的那几次（整图 + 每个框），以及 explain 不设阈值的那几次。"""
        given = self.vectors.thresholds
        return sorted(value for value in given if value is not None), given.count(None)

    # -- answer 就是业务搜图的响应 --------------------------------------------------------

    def test_the_answer_is_what_the_business_search_returns(self):
        def whole_hit():
            self.vectors.near[WHOLE] = [(ROW_D, 0.9), (GONE, 0.8), (ROW_A, 0.3)]

        def nothing():
            self.vectors.near = {}
            self.classifier.dishes = {}

        def failing_global():
            nothing()
            self.global_search.side_effect = RuntimeError("boom")

        cases = (
            ("区域搜索和菜谱识别", lambda: None, {}, ["self", "self", "self", "recipe"]),
            ("整图有结果", whole_hit, {"scene": "oven"}, ["self"]),
            ("只有菜名", lambda: self.vectors.near.clear(), {"global_fallback": "true"}, ["recipe"]),
            ("都没有，没开兜底", nothing, {}, []),
            ("都没有，Global 有结果", nothing, {"global_fallback": "true", "top_k": "3"}, ["global"]),
            ("都没有，Global 失败", failing_global, {"global_fallback": "true"}, []),
            ("整图不设阈值", lambda: self.configure("AUTO_SEARCH_CONFIG", full_score_threshold=0), {}, ["self", "self"]),
            ("区域阈值更严", lambda: self.configure("AUTO_SEARCH_CONFIG", region_score_threshold=0.75), {}, ["self", "recipe"]),
            ("区域不设阈值", lambda: self.configure("AUTO_SEARCH_CONFIG", region_score_threshold=0), {},
             ["self", "self", "self", "self", "recipe"]),
        )
        for name, arrange, fields, sources in cases:
            with self.subTest(name):
                self.setUp()
                arrange()
                expected = self.business(trace_id="t-1", **fields)
                body = self.trace(trace_id="t-1", **fields)
                self.assertEqual(body["answer"], expected)
                self.assertEqual([item["source"] for item in body["answer"]["items"]], sources)
                self.assertEqual((body["trace_id"], body["fallback"]["status"]), ("t-1", expected["fallback"]["status"]))

    # -- 每一步的参数和结果 ---------------------------------------------------------------

    def test_every_step_shows_the_parameters_it_used_and_what_it_found(self):
        body = self.trace(trace_id="t-2")
        self.assertEqual(body["image"], {"source": "file", "name": "dish.png", "bytes": len(QUERY), "width": 200, "height": 100})
        self.assertEqual(body["request"], {
            "scene": None, "top_k": 10, "global_fallback": False,
            "full_score_threshold": None, "region_score_threshold": None,
            "caption": None, "box_threshold": None, "text_threshold": None, "max_regions": None, "recipe_threshold": None,
        })
        # 没传的场景：写的是实际生效的。两个相似度阈值：这一次用的，和配置里的（这一次没有换，所以一样）
        self.assertEqual(body["search"], {
            "scene": "general", "scene_name": "通用", "top_k": 10,
            "full_score_threshold": 0.55, "region_score_threshold": 0.55,
            "configured_full_score_threshold": 0.55, "configured_region_score_threshold": 0.55,
            "model": "cls:v2", "collection": "images_v2", "dim": 4, "distance": "cosine",
            "encoder": {"model_path": "emb/multitask_cls.onnx", "input_size": [224, 224], "interpolation": "cubic",
                        "output_name": "cls_emb"},
        })

        whole = body["whole_image"]
        self.assertEqual((whole["status"], whole["used"], whole["results"]), ("done", True, 0))
        # 没过阈值的也列出来：差多少一眼能看到
        self.assertEqual(self.statuses(whole["candidates"]), [(ROW_D, "below_threshold"), (ROW_A, "below_threshold")])
        self.assertEqual(whole["candidates"][0]["similarity"], 0.53)
        hit = whole["candidates"][0]["hit"]
        self.assertEqual((hit["similarity"], hit["details"]["category"], hit["details"]["scene_label"]), (0.53, "牛排", "肉类"))
        self.assertEqual([step["name"] for step in whole["timing"]], ["embedding推理", "vector搜索", "后处理"])

        detection = body["detection"]
        self.assertEqual((detection["status"], detection["used"], detection["min_side"]), ("done", True, 16))
        self.assertEqual(
            (detection["caption"], detection["box_threshold"], detection["text_threshold"], detection["max_regions"]),
            ("food . dish", 0.4, 0.3, 2),
        )
        self.assertEqual(self.detector.calls, [("food . dish", 0.4, 0.3)])  # 只检测一次，用的就是这些参数
        self.assertEqual(detection["detector"]["nms_threshold"], 0.5)
        # 全部的框，按置信度：没用上的带原因
        self.assertEqual([(box["label"], box["score"], box["box"], box["status"]) for box in detection["boxes"]], [
            ("crumb", 0.875, BOXES["tiny"], "too_small"),
            ("food", 0.75, BOXES["left"], "used"),
            ("dish", 0.5, BOXES["right"], "used"),
            ("food", 0.4375, BOXES["extra"], "over_limit"),
        ])
        self.assertEqual([step["name"] for step in detection["timing"]], ["排队", "图像解码", "目标检测", "区域裁剪"])

        regions = body["region_search"]
        self.assertEqual((regions["status"], regions["used"], regions["results"]), ("done", True, 3))
        # 每个框最相近的图各去了哪里：B 两个框都搜到，留相似度高的右边那个；D 低于阈值
        self.assertEqual([self.statuses(region["candidates"]) for region in regions["regions"]], [
            [(ROW_A, "returned"), (ROW_B, "duplicate")],
            [(ROW_B, "returned"), (ROW_C, "returned"), (ROW_D, "below_threshold")],
        ])
        self.assertEqual([step["name"] for step in regions["timing"]], ["区域检索"])  # 检测的几步不重复列
        self.assertEqual([step["name"] for step in regions["per_box_timing"]], ["embedding推理", "vector搜索", "后处理"])

        recipe = body["recipe"]
        self.assertEqual((recipe["status"], recipe["used"], recipe["threshold"], recipe["names"]), ("done", True, 0.95, ["清蒸鲈鱼"]))
        self.assertEqual([region["accepted"] for region in recipe["regions"]], [True, False])
        self.assertEqual(recipe["regions"][1]["candidates"], [{"label": "玉米面", "score": 0.92}, {"label": "荷塘小炒", "score": 0.91}])
        self.assertEqual((recipe["model_path"], recipe["labels_path"]), ("robam_model.onnx", "robam_labels.pkl"))
        self.assertEqual([step["name"] for step in recipe["timing"]], ["菜谱推理"])

        self.assertEqual(body["fallback"], {
            "status": "not_needed", "error": None, "detail": None, "search_num": 10, "timeout_s": 5.0,
            "filter_enabled": False, "filter_threshold": 0.7, "results": 0, "timing": [],
        })
        self.assertEqual([step["name"] for step in body["timing"]], ["读取上传", "整图搜索", "等待区域搜索", "等待菜谱识别"])

    def test_the_top_k_cut_after_merging_is_named(self):
        regions = self.trace(top_k="2")["region_search"]
        self.assertEqual(regions["results"], 2)
        self.assertEqual([self.statuses(region["candidates"]) for region in regions["regions"]], [
            [(ROW_A, "returned"), (ROW_B, "duplicate")],
            [(ROW_B, "returned"), (ROW_C, "over_top_k")],  # 每个框各取 2 条，合并后 C 排第三
        ])

    def test_an_image_the_database_does_not_have_is_named_not_dropped_silently(self):
        self.vectors.near[WHOLE] = [(GONE, 0.9), (ROW_A, 0.3)]
        whole = self.trace()["whole_image"]
        self.assertEqual(self.statuses(whole["candidates"]), [(GONE, "not_found"), (ROW_A, "below_threshold")])
        self.assertIsNone(whole["candidates"][0]["hit"])
        self.assertEqual(whole["results"], 0)

    def test_after_a_whole_image_hit_the_other_steps_still_run_but_are_not_part_of_the_answer(self):
        self.vectors.near[WHOLE] = [(ROW_D, 0.9)]
        body = self.trace()
        self.assertEqual([item["details"]["id"] for item in body["answer"]["items"]], [ROW_D])
        self.assertEqual(self.statuses(body["whole_image"]["candidates"]), [(ROW_D, "returned")])
        for step in ("detection", "region_search", "recipe"):
            with self.subTest(step):
                self.assertEqual((body[step]["status"], body[step]["used"]), ("done", False))
        self.assertEqual((body["region_search"]["results"], body["recipe"]["names"]), (3, ["清蒸鲈鱼"]))

    def test_the_search_itself_is_the_one_the_business_search_does(self):
        """带阈值的那次查询照旧；列出最相近的图是另外不设阈值的一次，编码器不多跑。"""
        self.trace()
        self.assertEqual(sorted(self.embedding.sizes), sorted([WHOLE, LEFT_CROP, RIGHT_CROP]))
        self.assertEqual(self.searched_with(), ([0.55] * 3, 3))

    # -- 只为这一次换参数 -----------------------------------------------------------------

    def test_detection_parameters_and_the_recipe_threshold_can_be_changed_for_one_request(self):
        before = copy.deepcopy(self.runtime.config)
        body = self.trace(caption="plate", box_threshold="0.2", text_threshold="0.1", max_regions="3", recipe_threshold="0.9")
        self.assertEqual(self.detector.calls, [("plate", 0.2, 0.1)])
        self.assertEqual([box["status"] for box in body["detection"]["boxes"]], ["too_small", "used", "used", "used"])
        self.assertEqual((body["detection"]["caption"], body["detection"]["max_regions"]), ("plate", 3))
        self.assertEqual((body["recipe"]["threshold"], body["recipe"]["names"]), (0.9, ["清蒸鲈鱼", "玉米面"]))
        self.assertEqual(body["request"]["recipe_threshold"], 0.9)
        # 配置没有动：业务搜图照旧，下一次诊断也照旧
        self.assertEqual(self.runtime.config, before)
        self.assertEqual(self.business()["items"][-1]["tags"], "清蒸鲈鱼")
        self.assertEqual(self.trace(caption="  ")["detection"]["caption"], "food . dish")  # 空白：用配置的

    # -- 没做的和失败的步骤 ---------------------------------------------------------------

    def test_a_step_that_did_not_run_says_why(self):
        def config(section, **values):
            def arrange():
                self.runtime.config[section].update(values)
            return arrange

        def no_detector():
            self.runtime.detector, self.runtime.detector_error = None, "RuntimeError: no CUDA device"

        def no_classifier():
            self.runtime.recipe_classifier, self.runtime.recipe_classifier_error = None, "FileNotFoundError: robam_model.onnx"

        region_config, recipe_config = "AUTO_SEARCH_REGION_CONFIG", "RECIPE_DETECT_CONFIG"
        cases = (
            # 安排、请求、区域搜索 / 菜谱识别 / 目标检测没做的原因（None：做了）
            (config(region_config, enabled=False), {}, "没有开启（AUTO_SEARCH_REGION_CONFIG.enabled 为 false）", None, None),
            # 整图不设阈值（配置里的，或者只为这一次换的）：区域搜索用不上；区域不设阈值不影响任何一步
            (config("AUTO_SEARCH_CONFIG", full_score_threshold=0), {}, "整图不设阈值（full_score_threshold 为 0）", None, None),
            (lambda: None, {"full_score_threshold": "0"}, "整图不设阈值（full_score_threshold 为 0）", None, None),
            (lambda: None, {"region_score_threshold": "0"}, None, None, None),
            (config(recipe_config, enabled=False), {}, None, "没有开启（RECIPE_DETECT_CONFIG.enabled 为 false）", None),
            (config(recipe_config, threshold=2), {}, None, "RECIPE_DETECT_CONFIG.threshold must be between 0 and 1", None),
            (config(region_config, box_threshold=2), {}, *["AUTO_SEARCH_REGION_CONFIG.box_threshold must be between"] * 2, "不用检测"),
            (no_classifier, {}, None, "菜谱识别模型未就绪：FileNotFoundError: robam_model.onnx", None),
            (no_detector, {}, *["GroundingDINO 未就绪：RuntimeError: no CUDA device"] * 3),
        )
        for arrange, fields, region_reason, recipe_reason, detection_reason in cases:
            with self.subTest(region=region_reason, recipe=recipe_reason):
                self.setUp()
                arrange()
                body = self.trace(**fields)
                for step, reason in (("region_search", region_reason), ("recipe", recipe_reason), ("detection", detection_reason)):
                    if reason is None:
                        self.assertEqual((body[step]["status"], body[step]["reason"]), ("done", None), step)
                    else:
                        self.assertEqual(body[step]["status"], "skipped", step)
                        self.assertIn(reason, body[step]["reason"], step)

    def test_a_failed_step_is_shown_without_secrets_and_does_not_fail_the_request(self):
        self.detector.error = RuntimeError(f"cannot read postgresql://u:{SECRET}@db/d ({SECRET})")
        body = self.trace()
        for step in ("detection", "region_search", "recipe"):
            with self.subTest(step):
                self.assertEqual(body[step]["status"], "failed")
                self.assertIn("RuntimeError: cannot read postgresql://***@db/d (***)", body[step]["reason"])
        self.assertNotIn(SECRET, json.dumps(body))
        self.assertNotIn("test-only-key", json.dumps(body))
        self.assertEqual([step["name"] for step in body["detection"]["timing"]][-1], "目标检测失败")
        self.assertEqual((body["region_search"]["regions"], body["recipe"]["regions"]), ([], []))

    def test_one_box_that_cannot_be_searched_leaves_the_others(self):
        self.embedding.broken = {RIGHT_CROP}
        regions = self.trace()["region_search"]
        self.assertEqual([region["ok"] for region in regions["regions"]], [True, False])
        self.assertEqual((regions["regions"][1]["error"], regions["regions"][1]["candidates"]), ("SEARCH_BAD_IMAGE", []))
        self.assertEqual(self.statuses(regions["regions"][0]["candidates"]), [(ROW_A, "returned"), (ROW_B, "returned")])

    def test_a_request_the_business_search_refuses_is_refused_the_same_way(self):
        for fields, status, code in (
            ({"scene": "missing"}, 422, "SEARCH_UNKNOWN_SCENE"),
            ({"data": b"not an image"}, 422, "SEARCH_BAD_IMAGE"),
            ({"data": b""}, 400, "EMPTY_FILE"),
            ({"top_k": "21"}, 422, "VALIDATION_ERROR"),
            ({"max_regions": "0"}, 422, "VALIDATION_ERROR"),
        ):
            with self.subTest(code=code, fields=fields):
                self.assertEqual(self.trace(status=status, **fields)["error"], code)
        self.runtime.retrieval = None
        self.assertEqual(self.trace(status=503)["error"], "NOT_READY")

    # -- Global 兜底 ----------------------------------------------------------------------

    def test_global_is_only_called_where_the_business_search_would_call_it(self):
        self.trace(global_fallback="true")  # 区域搜索有结果
        self.vectors.near, self.classifier.dishes = {}, {}
        self.trace()  # 都没有结果，但没有开兜底
        self.global_search.assert_not_called()

        body = self.trace(global_fallback="true", top_k="4")
        self.assertEqual(self.global_search.call_args.args[1], 4)  # search_num
        fallback = body["fallback"]
        self.assertEqual((fallback["status"], fallback["results"], fallback["search_num"]), ("hit", 1, 4))
        self.assertEqual([step["name"] for step in fallback["timing"]], ["global搜索", "后处理"])

        self.global_search.side_effect = err.upstream_timeout("上游超时")
        fallback = self.trace(global_fallback="true")["fallback"]
        self.assertEqual((fallback["status"], fallback["error"], fallback["detail"]), ("failed", "UPSTREAM_TIMEOUT", "上游超时"))
        self.assertEqual([step["name"] for step in fallback["timing"]], ["global搜索失败"])

    # -- 图片链接 -------------------------------------------------------------------------

    def test_an_image_link_is_downloaded_by_the_server_and_takes_the_same_parameters(self):
        link = "https://x.example/dish.png"
        fields = {"scene": "oven", "top_k": 5}
        self.configure("AUTO_SEARCH_CONFIG", full_score_threshold=0.6, region_score_threshold=0.62)
        expected = self.post("/api/search/auto/url", json={"image_url": link, "trace_id": "t-3", **fields})
        body = self.post("/api/tools/auto-search/url", json={"image_url": link, "trace_id": "t-3", "max_regions": 1, **fields})
        self.assertEqual((body["image"]["source"], body["image"]["name"]), ("url", link))
        self.assertEqual(body["search"]["scene"], "oven")
        self.assertEqual(self.thresholds(body), ((0.6, 0.62), (0.6, 0.62)))
        self.assertEqual(body["timing"][0]["name"], "图像下载")
        self.assertEqual([box["status"] for box in body["detection"]["boxes"]], ["too_small", "used", "over_limit", "over_limit"])
        # 换了 max_regions：只剩左边的框；其余和业务搜图一样
        self.assertEqual([item for item in expected["items"] if item["details"].get("region", {}).get("label") == "food"],
                         [item for item in body["answer"]["items"] if item["source"] == "self"])

        body = self.post("/api/tools/auto-search/url", status=422, json={"image_url": link, "img_url": link})
        self.assertEqual(body["error"], "VALIDATION_ERROR")
        self.fetch.side_effect = err.forbidden_host("private address")
        body = self.post("/api/tools/auto-search/url", status=403, json={"image_url": "http://10.0.0.1/a.png"})
        self.assertEqual(body["error"], "FORBIDDEN_HOST")

    # -- 日志 -----------------------------------------------------------------------------

    def test_the_first_and_last_lines_of_the_log_tell_it_apart_from_a_business_request(self):
        with self.assertLogs(level="INFO") as logs:
            self.trace(trace_id="t-4", max_regions="1")
        lines = [(record.name, record.getMessage()) for record in logs.records]
        steps = [text.split(" | ")[0] for name, text in lines if name == "svc.auto_search"]
        self.assertEqual(steps, ["整图搜索完成", "区域搜索完成", "菜谱识别完成"])
        (_, first), (_, last) = [line for line in lines if line[0] == "svc.auto_search_trace"]
        # 进来时一行传入的参数（上传文件另有文件名、大小和类型），在各步骤之前
        self.assertEqual(
            first,
            f"模型工具·业务搜图(上传文件)开始 | 参数=file=dish.png, file_size={len(QUERY)}, content_type=image/png,"
            " top_k=10, global_fallback=False, max_regions=1 | trace_id=t-4",
        )
        names = [name for name, _ in lines]
        self.assertLess(names.index("svc.auto_search_trace"), names.index("svc.auto_search"))
        self.assertTrue(last.startswith("模型工具·业务搜图(上传文件) | "), last)
        self.assertTrue(last.endswith("参数=top_k=10, global_fallback=False, max_regions=1 | trace_id=t-4"), last)

        # 只为这一次换的值也在参数里（两个相似度阈值在前）
        with self.assertLogs(level="INFO") as logs:
            self.post("/api/tools/auto-search/url", json={
                "image_url": "https://x.example/dish.png", "caption": "food", "trace_id": "t-5",
                "full_score_threshold": 0.9, "region_score_threshold": 0.75,
            })
        (first, _) = [record.getMessage() for record in logs.records if record.name == "svc.auto_search_trace"]
        self.assertEqual(
            first,
            "模型工具·业务搜图(图片链接)开始 | 参数=image_url=https://x.example/dish.png, top_k=10,"
            " global_fallback=False, full_score_threshold=0.9, region_score_threshold=0.75, caption=food | trace_id=t-5",
        )
        # 各步骤那几行写的是这一次实际用的阈值
        steps = {text.split(" | ")[0]: text for text in (r.getMessage() for r in logs.records if r.name == "svc.auto_search")}
        self.assertIn(" | 结果=0 | 阈值=0.9 | trace_id=t-5", steps["整图搜索完成"])
        self.assertIn(" | 检测框=2 | 结果=1 | 阈值=0.75 | ", steps["区域搜索完成"])

        # 请求失败也先有进来时的那一行
        with self.assertLogs("svc.auto_search_trace", level="INFO") as logs:
            self.trace(scene="missing", status=422)
        first, last = logs.records
        self.assertEqual(first.levelno, logging.INFO)
        self.assertTrue(first.getMessage().startswith("模型工具·业务搜图(上传文件)开始 | 参数=file=dish.png, "))
        self.assertIn(", scene=missing, ", first.getMessage())
        self.assertEqual(last.levelno, logging.WARNING)
        self.assertTrue(last.getMessage().startswith("模型工具·业务搜图(上传文件)失败 | "))

    # -- 两个相似度阈值：取自配置，整图和区域各用各的 --------------------------------------

    def test_without_the_section_both_thresholds_are_0_8(self):
        del self.runtime.config["AUTO_SEARCH_CONFIG"]
        self.vectors.near[LEFT_CROP] = [(ROW_A, 0.85), (ROW_B, 0.6)]
        body = self.trace(trace_id="t-default")
        self.assertEqual(self.thresholds(body), ((0.8, 0.8), (0.8, 0.8)))
        self.assertEqual((body["request"]["full_score_threshold"], body["request"]["region_score_threshold"]), (None, None))
        self.assertEqual(self.searched_with(), ([0.8] * 3, 3))  # 整图 + 两个框；最相近的图另外三次不设阈值
        self.assertEqual([item["details"].get("id") for item in body["answer"]["items"]], [ROW_A, None])  # A 和菜谱卡
        self.assertEqual(body["answer"], self.business(trace_id="t-default"))

    def test_the_whole_image_and_the_regions_each_use_their_own_threshold(self):
        self.configure("AUTO_SEARCH_CONFIG", full_score_threshold=0.9, region_score_threshold=0.62)
        self.vectors.near[WHOLE] = [(ROW_D, 0.85), (ROW_A, 0.41)]
        body = self.trace(trace_id="t-own")
        self.assertEqual(self.thresholds(body), ((0.9, 0.62), (0.9, 0.62)))
        self.assertEqual(self.searched_with(), ([0.62, 0.62, 0.9], 3))  # 整图按 0.9，两个框按 0.62
        # 整图的 0.85 不够它的 0.9；区域里更低的 0.65 却够区域的 0.62
        self.assertEqual(
            self.statuses(body["whole_image"]["candidates"]), [(ROW_D, "below_threshold"), (ROW_A, "below_threshold")]
        )
        left, right = (region["candidates"] for region in body["region_search"]["regions"])
        self.assertEqual(self.statuses(left), [(ROW_A, "returned"), (ROW_B, "below_threshold")])
        self.assertEqual(self.statuses(right), [(ROW_B, "returned"), (ROW_C, "returned"), (ROW_D, "below_threshold")])
        self.assertEqual((body["whole_image"]["results"], body["region_search"]["results"]), (0, 3))
        self.assertEqual(body["answer"], self.business(trace_id="t-own"))

        # 反过来，整图松、区域严：整图的结果就是答案，区域只剩 0.8 的 A
        self.setUp()
        self.configure("AUTO_SEARCH_CONFIG", full_score_threshold=0.5, region_score_threshold=0.75)
        body = self.trace(trace_id="t-own")
        self.assertEqual(self.searched_with(), ([0.5, 0.75, 0.75], 3))
        self.assertEqual(self.statuses(body["whole_image"]["candidates"]), [(ROW_D, "returned"), (ROW_A, "below_threshold")])
        left, right = (region["candidates"] for region in body["region_search"]["regions"])
        self.assertEqual(self.statuses(left), [(ROW_A, "returned"), (ROW_B, "below_threshold")])
        self.assertEqual(
            self.statuses(right), [(ROW_B, "below_threshold"), (ROW_C, "below_threshold"), (ROW_D, "below_threshold")]
        )
        self.assertEqual([item["details"]["id"] for item in body["answer"]["items"]], [ROW_D])
        self.assertEqual(body["answer"], self.business(trace_id="t-own"))

    def test_either_threshold_can_be_changed_for_one_request(self):
        before = copy.deepcopy(self.runtime.config)
        body = self.trace(full_score_threshold="0.5", region_score_threshold="0.75")
        self.assertEqual((body["request"]["full_score_threshold"], body["request"]["region_score_threshold"]), (0.5, 0.75))
        # 这一次用的是请求给的；配置里的还是原来的，一起给出来对照
        self.assertEqual(self.thresholds(body), ((0.5, 0.75), (0.55, 0.55)))
        self.assertEqual(self.searched_with(), ([0.5, 0.75, 0.75], 3))
        self.assertEqual(self.statuses(body["whole_image"]["candidates"]), [(ROW_D, "returned"), (ROW_A, "below_threshold")])
        self.assertEqual([item["details"]["id"] for item in body["answer"]["items"]], [ROW_D])
        self.assertEqual(body["region_search"]["results"], 1)  # 0.75：只有 0.8 的 A

        # 只换一个：另一个用配置里的。0 是不设阈值，1 是最严的
        for fields, used in (
            ({"full_score_threshold": "0.9"}, (0.9, 0.55)),
            ({"region_score_threshold": "0.3"}, (0.55, 0.3)),
            ({"region_score_threshold": "0"}, (0.55, 0.0)),
            ({"full_score_threshold": "1", "region_score_threshold": "0.3"}, (1.0, 0.3)),
        ):
            with self.subTest(fields=fields):
                self.assertEqual(self.thresholds(self.trace(**fields)), (used, (0.55, 0.55)))
        # 配置没有动：业务搜图照旧
        self.assertEqual(self.runtime.config, before)
        self.assertEqual([item["source"] for item in self.business()["items"]], ["self", "self", "self", "recipe"])

    def test_a_threshold_given_outside_the_range_is_refused_before_anything_runs(self):
        for field in ("full_score_threshold", "region_score_threshold"):
            for raw in ("0.1", "0.29", "1.01", "-1", "nan"):
                with self.subTest(field=field, raw=raw):
                    body = self.trace(status=422, **{field: raw})
                    self.assertEqual(body["error"], "SEARCH_BAD_SCORE_THRESHOLD")
                    self.assertIn(f"{field}: ", body["detail"])  # 说明是哪一个
        body = self.post("/api/tools/auto-search/url", status=422, json={
            "image_url": "https://x.example/dish.png", "region_score_threshold": 0.1,
        })
        self.assertEqual(body["error"], "SEARCH_BAD_SCORE_THRESHOLD")
        # 没读图、没下载、没搜
        self.assertEqual((self.embedding.sizes, self.detector.calls, self.fetch.call_count), ([], [], 0))

    def test_a_section_that_cannot_be_used_fails_the_request_and_names_the_key(self):
        """阈值决定返回什么：配置里的读不出来时不猜一个值继续。业务搜图和排查都返回 NOT_READY。"""
        self.configure("AUTO_SEARCH_CONFIG", region_score_threshold=1.8)
        for call in (self.business, self.trace):
            with self.subTest(call=call.__name__):
                body = call(status=503)
                self.assertEqual(body["error"], "NOT_READY")
                self.assertIn("AUTO_SEARCH_CONFIG 配置有误：AUTO_SEARCH_CONFIG.region_score_threshold", body["detail"])
        self.assertEqual((self.embedding.sizes, self.detector.calls), ([], []))
        # 只为这一次把写错的那一项换掉，排查照样能跑；配置里的读不出来，给 null
        body = self.trace(region_score_threshold="0.62")
        self.assertEqual(self.thresholds(body), ((0.55, 0.62), (None, None)))
        self.assertEqual(body["region_search"]["results"], 3)

    def test_score_threshold_is_accepted_and_has_no_effect(self):
        """score_threshold 只为兼容旧调用方接收（业务搜图和排查一样），不起作用：照样按配置的阈值。"""
        link = "https://x.example/dish.png"
        for value in (0.3, 0):  # 0 原来是「不设阈值」
            with self.subTest(value=value):
                self.assertEqual(
                    self.post("/api/search/auto/url", json={"image_url": link, "trace_id": "t-6", "score_threshold": value}),
                    self.post("/api/search/auto/url", json={"image_url": link, "trace_id": "t-6"}),
                )
                with self.assertLogs("svc.auto_search_trace", level="INFO") as logs:
                    body = self.post("/api/tools/auto-search/url", json={"image_url": link, "score_threshold": value})
                self.assertEqual(self.thresholds(body), ((0.55, 0.55), (0.55, 0.55)))
                self.assertNotIn("score_threshold", body["request"])
                self.assertIn(f", score_threshold={value:g}（已忽略）, ", logs.records[0].getMessage())
        self.assertEqual(self.business(trace_id="t-6", score_threshold="0"), self.business(trace_id="t-6"))
        self.assertEqual(self.thresholds(self.trace(score_threshold="0")), ((0.55, 0.55), (0.55, 0.55)))


if __name__ == "__main__":
    unittest.main()
