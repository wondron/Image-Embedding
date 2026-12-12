"""模型工具 · 业务搜图（POST /api/tools/auto-search/file、/api/tools/auto-search/url）：跑一次业务搜图，把
每一步用的参数和结果都返回，用来找「为什么是这些结果、为什么没有结果」的原因。

跑的就是业务搜图的代码（app.api.services.auto_search.run_auto_search，带一个 AutoSearchTrace），所以 answer
和业务搜图接口的响应一样。多出来的只有这几点：

    整图有结果时，目标检测、区域搜索和菜谱识别也跑完（业务搜图会取消它们），这几步的 used 为 false
    每次搜自建库另外列出场景里最相近的 top_k 张图，没过阈值的也在，各带它的去向（status）
    检测列出 GroundingDINO 给出的全部框，没用上的带原因；菜谱识别列出每个框最相近的几道菜
    请求可以只为这一次换整图阈值、区域阈值、检测参数和菜谱阈值（AutoSearchTraceOverrides），不动配置

调阈值看效果就靠这两点：每次搜索列出的最相近的图不受阈值影响，换一个阈值会返回哪些可以直接从它们的
相似度看出来（「模型工具 · 业务搜图」的阈值调节在浏览器里这样重新判断，不用再调用）；要连同后面几步一起
确认时，把两个阈值作为这一次的参数再跑一次。search 里同时给出这一次用的和配置里的阈值。

整图搜索失败时，和业务搜图一样让请求失败。其他步骤失败写在那一步里（status=failed），原因和「数据核对」一样
遮盖了密钥。Global 兜底是付费的外部服务，只在业务搜图会兜底时（global_fallback=true 且都没有结果）才调。

日志：各步骤的那几行和业务搜图一样（logger svc.auto_search，带同一个 trace_id）；请求自己的两行
（logger svc.auto_search_trace）：第一行是传入的参数，标题「模型工具·业务搜图(…)开始」，最后一行耗时，
标题「模型工具·业务搜图(…)」，和业务方的请求分得开。
"""

from __future__ import annotations

import logging
from collections.abc import Generator, Iterable, Mapping
from contextlib import contextmanager
from typing import TYPE_CHECKING, Any, Literal

from fastapi import UploadFile
from starlette.concurrency import run_in_threadpool

from app.api.deps import require_retrieval
from app.api.services.auto_search import (
    RECIPE_STEP,
    REGION_STEP,
    AutoSearchTrace,
    ignored_score_threshold,
    run_auto_search,
)
from app.api.services.recipe_detect import RecipeOutcome, recognised
from app.api.services.region_search import (
    JPEG_QUALITY,
    MIN_REGION_SIDE,
    Detection,
    Region,
    RegionOutcome,
    decode,
    too_small,
)
from app.api.uploads import read_upload, upload_params
from app.bootstrap.dependency_logging import redact_text
from app.bootstrap.state import ApplicationState
from app.clients.image_fetch import read_url_bytes
from app.core import errors as err
from app.core.config.settings import AutoSearchSettings
from app.core.observability.log_helper import log_params, log_timing, params_text
from app.schemas.auto_search import AutoSearchResponse
from app.schemas.auto_search_trace import (
    AutoSearchTraceOverrides,
    AutoSearchTraceResponse,
    AutoSearchTraceUrlRequest,
    TraceBox,
    TraceCandidate,
    TraceDetection,
    TraceDetector,
    TraceEncoder,
    TraceFallback,
    TraceImage,
    TraceRecipe,
    TraceRecipeRegion,
    TraceRegions,
    TraceRegionSearch,
    TraceRequest,
    TraceSearchParams,
    TraceTiming,
    TraceWholeImage,
)
from app.schemas.tools import RECIPE_TOP_K_DEFAULT, RecipeCandidate
from app.services.retrieval.score_threshold import resolve_score_threshold
from app.utils.timer import timer_tool

if TYPE_CHECKING:
    from app.bootstrap.retrieval_stack import RetrievalStack

logger = logging.getLogger("svc.auto_search_trace")

REASON_MAX = 500  # 失败原因最长多少个字符（异常文本可能带一大段 SQL 或模型信息）


# -- 这一次用的配置 -----------------------------------------------------------------------

def _with_values(config: Mapping[str, Any], name: str, values: Mapping[str, Any]) -> dict[str, Any]:
    """config 的副本，name 这一节换上 values 里不为 None 的项；这一节不是映射时不动它（解析时会说明）。"""
    given = {key: value for key, value in values.items() if value is not None}
    section = config.get(name)
    if not given or not (section is None or isinstance(section, Mapping)):
        return dict(config)
    return {**config, name: {**(section or {}), **given}}


THRESHOLD_KEYS = ("full_score_threshold", "region_score_threshold")  # AUTO_SEARCH_CONFIG 的键，请求里同名


def _check_thresholds(overrides: AutoSearchTraceOverrides) -> None:
    """这一次换的两个相似度阈值：取值范围和配置里的一样（0，或 0.30～1），不在范围内时
    SEARCH_BAD_SCORE_THRESHOLD，说明是哪一个。不在这里检查的话，它会被当成配置写错（NOT_READY）。
    """
    for key in THRESHOLD_KEYS:
        try:
            resolve_score_threshold(getattr(overrides, key))  # 没传（None）的不用检查
        except err.AppError as exc:
            raise err.search_bad_score_threshold(f"{key}: {exc.detail}") from exc


def _configured_thresholds(config: Mapping[str, Any]) -> AutoSearchSettings | None:
    """配置里的两个相似度阈值（没写的是默认值），用来和这一次用的对照；这一节写错时为 None。"""
    try:
        return AutoSearchSettings.from_config(config)
    except ValueError:
        return None


def _config_for(config: Mapping[str, Any], overrides: AutoSearchTraceOverrides) -> dict[str, Any]:
    """当前配置，换上这一次请求给的两个相似度阈值、检测参数和菜谱阈值。"""
    config = _with_values(config, "AUTO_SEARCH_CONFIG", {key: getattr(overrides, key) for key in THRESHOLD_KEYS})
    config = _with_values(config, "AUTO_SEARCH_REGION_CONFIG", {
        "caption": (overrides.caption or "").strip() or None,
        "box_threshold": overrides.box_threshold,
        "text_threshold": overrides.text_threshold,
        "max_regions": overrides.max_regions,
    })
    return _with_values(config, "RECIPE_DETECT_CONFIG", {"threshold": overrides.recipe_threshold})


# -- 各步骤 -------------------------------------------------------------------------------

def _timing(steps: Iterable[tuple[str, float]]) -> list[TraceTiming]:
    return [TraceTiming(name=name, ms=round(seconds * 1000.0, 1)) for name, seconds in steps]


def _own_timing(timer: timer_tool | None, detection: Detection | None) -> list[TraceTiming]:
    """区域搜索、菜谱识别自己的阶段：它们的计时器上还有共用的那次检测的几步，列在目标检测里。"""
    if timer is None:
        return []
    shared = {name for name, _ in detection.steps} if detection is not None else set()
    return _timing((name, seconds) for name, seconds in timer.items() if name not in shared)


def _state(
    outcome: Detection | RegionOutcome | RecipeOutcome | None, not_started: str | None, config: Mapping[str, Any]
) -> dict[str, Any]:
    """一步的 status 和 reason。not_started：没有开始（outcome 为 None）的原因。"""
    if outcome is None:
        return {"status": "skipped", "reason": not_started}
    if outcome.skipped is not None:
        return {"status": "skipped", "reason": redact_text(outcome.skipped, config)[:REASON_MAX]}
    if outcome.error is not None:
        return {"status": "failed", "reason": redact_text(outcome.error, config)[:REASON_MAX]}
    return {"status": "done", "reason": None}


def _search_params(
    stack: RetrievalStack, explain: Mapping[str, Any], used: AutoSearchSettings, configured: AutoSearchSettings | None
) -> TraceSearchParams:
    """搜自建库用的参数（整图搜索的 explain），加上编码器的预处理。used：这一次用的两个相似度阈值；
    configured：配置里的（_configured_thresholds）。
    """
    model, encoder = explain["model"], stack.embedding.fingerprint()["spec"]
    return TraceSearchParams(
        scene=explain["scene"],
        scene_name=explain["scene_name"],
        top_k=explain["top_k"],
        full_score_threshold=used.full_score_threshold,
        region_score_threshold=used.region_score_threshold,
        configured_full_score_threshold=configured.full_score_threshold if configured else None,
        configured_region_score_threshold=configured.region_score_threshold if configured else None,
        model=model["space_id"],
        collection=model["collection"],
        dim=model["dim"],
        distance=model["distance"],
        encoder=TraceEncoder(
            model_path=str(encoder["model_path"]),
            input_size=[int(side) for side in encoder["scale"]],
            interpolation=str(encoder["img_interp"]),
            output_name=str(encoder["output_name"]),
        ),
    )


def _boxes(detection: Detection) -> list[TraceBox]:
    """GroundingDINO 给出的全部框和它们的去向：去掉小的，前 len(regions) 个就是用到的（region_search.regions_of）。"""
    boxes, kept = [], 0
    for region in detection.found:
        if too_small(region):
            status = "too_small"
        elif kept < len(detection.regions):
            status, kept = "used", kept + 1
        else:
            status = "over_limit"
        boxes.append(TraceBox(label=region.label, score=round(region.score, 4), box=list(region.box), status=status))
    return boxes


def _detector(runtime: ApplicationState) -> TraceDetector | None:
    detector = runtime.detector
    if detector is None:
        return None
    return TraceDetector(
        model_path=str(detector.model_path),
        short_side=detector.short_side,
        max_size=detector.max_size,
        nms_threshold=detector.nms_threshold,
        nms_agnostic=bool(detector.nms_agnostic),
        container_min_children=detector.container_min_children,
        container_contain_ratio=detector.container_contain_ratio,
        container_min_coverage=detector.container_min_coverage,
    )


def _detection(runtime: ApplicationState, trace: AutoSearchTrace, used: bool) -> TraceDetection:
    detection, settings = trace.detection, trace.detect_settings
    return TraceDetection(
        **_state(detection, "区域搜索和菜谱识别都不做，不用检测", trace.config),
        used=used,
        timing=_timing(detection.steps) if detection is not None else [],
        caption=settings.caption if settings else None,
        box_threshold=settings.box_threshold if settings else None,
        text_threshold=settings.text_threshold if settings else None,
        max_regions=settings.max_regions if settings else None,
        min_side=MIN_REGION_SIDE,
        detector=_detector(runtime),
        boxes=_boxes(detection) if detection is not None else [],
    )


def _region_candidate(
    candidate: Mapping[str, Any], region: Region, merged: Mapping[Any, Mapping[str, Any]]
) -> TraceCandidate:
    """一个框搜到的一张图。这个框自己的搜索会返回它（returned）时，再看合并之后它还在不在、算哪个框的。"""
    status = candidate["status"]
    if status == "returned":
        winner = merged.get(candidate["hit"]["details"]["id"])
        if winner is None:
            status = "over_top_k"
        elif winner != region.wire():
            status = "duplicate"
    return TraceCandidate(**{**candidate, "status": status})


def _region_search(trace: AutoSearchTrace, used: bool) -> TraceRegions:
    outcome = trace.regions
    regions = []
    if outcome is not None and outcome.entries:
        # 合并后留下的每张库图：它算哪个框的（details.region）
        merged = {card["details"]["id"]: card["details"]["region"] for card in outcome.hits}
        for region, entry in zip(trace.detection.regions, outcome.entries):
            found = entry["explain"]["candidates"] if entry["ok"] else []
            regions.append(TraceRegionSearch(
                ok=entry["ok"],
                error=entry.get("error"),
                detail=entry.get("detail"),
                elapsed_ms=entry["elapsed_ms"],
                candidates=[_region_candidate(candidate, region, merged) for candidate in found],
            ))
    return TraceRegions(
        **_state(outcome, trace.skipped.get(REGION_STEP), trace.config),
        used=used,
        timing=_own_timing(trace.region_timer, trace.detection) if outcome is not None else [],
        jpeg_quality=JPEG_QUALITY,
        results=len(outcome.hits) if outcome is not None else 0,
        regions=regions,
        per_box_timing=_timing(outcome.searched) if outcome is not None else [],
    )


def _recipe(runtime: ApplicationState, trace: AutoSearchTrace, used: bool) -> TraceRecipe:
    outcome, settings, classifier = trace.recipe, trace.recipe_settings, runtime.recipe_classifier
    return TraceRecipe(
        **_state(outcome, trace.skipped.get(RECIPE_STEP), trace.config),
        used=used,
        timing=_own_timing(trace.recipe_timer, trace.detection) if outcome is not None else [],
        threshold=settings.threshold if settings else None,
        model_path=str(classifier.model_path) if classifier is not None else None,
        labels_path=str(classifier.labels_path) if classifier is not None else None,
        regions=[
            TraceRecipeRegion(
                candidates=[RecipeCandidate(label=match.label, score=match.score) for match in ranked],
                accepted=recognised(ranked[0], settings.threshold),
            )
            for ranked in (outcome.candidates if outcome is not None else [])
        ],
        names=outcome.names if outcome is not None else [],
    )


def _number(config: Mapping[str, Any], name: str, key: str) -> float | None:
    """只用来显示的配置值：不是数字（或者没有）时为 None。"""
    section = config.get(name)
    value = section.get(key) if isinstance(section, Mapping) else None
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _fallback(trace: AutoSearchTrace, answer: Mapping[str, Any], top_k: int) -> TraceFallback:
    came_to = answer["fallback"]
    filtering = trace.config.get("GLOBAL_FILTER")
    return TraceFallback(
        status=came_to["status"],
        error=came_to.get("error"),
        detail=came_to.get("detail"),
        search_num=top_k,
        timeout_s=_number(trace.config, "FLAB_CONFIG", "Timeout"),
        filter_enabled=bool(filtering.get("switch")) if isinstance(filtering, Mapping) else None,
        filter_threshold=_number(trace.config, "GLOBAL_FILTER", "threshold"),
        results=sum(1 for card in answer["items"] if card["source"] == "global"),
        timing=_timing(trace.fallback_timer.items()) if trace.fallback_timer is not None else [],
    )


# -- 跑一次 -------------------------------------------------------------------------------

async def _trace(
    runtime: ApplicationState,
    *,
    image_bytes: bytes,
    source: Literal["file", "url"],
    name: str,
    scene: str | None,
    top_k: int,
    global_fallback: bool,
    machine_info: str | None,
    overrides: AutoSearchTraceOverrides,
    trace_id: str,
    timer: timer_tool,
) -> AutoSearchTraceResponse:
    stack = require_retrieval(runtime)
    configured = _configured_thresholds(runtime.config)
    trace = AutoSearchTrace(config=_config_for(runtime.config, overrides), recipe_top_k=RECIPE_TOP_K_DEFAULT)
    answer = await run_auto_search(
        runtime,
        image_bytes=image_bytes,
        scene=scene,
        top_k=top_k,
        global_fallback=global_fallback,
        machine_info=machine_info,
        trace_id=trace_id,
        input_label=f"{source}:{name}",
        timer=timer,
        trace=trace,
    )
    timer.stop()  # 后面只是整理响应

    def prepare() -> tuple[tuple[int, int], TraceSearchParams]:
        """在工作线程里：查询图的高和宽（和检测一样解码），以及搜索参数（编码器的指纹第一次用时要算）。"""
        return decode(image_bytes).shape[:2], _search_params(stack, trace.whole["explain"], trace.thresholds, configured)

    (height, width), search = await run_in_threadpool(prepare)
    candidates = trace.whole["explain"]["candidates"]
    used = not trace.whole["items"]  # 整图有结果时，业务搜图不用后面几步
    return AutoSearchTraceResponse(
        ok=True,
        trace_id=trace_id,
        elapsed_ms=round(timer.elapsed * 1000.0, 1),
        timing=_timing(timer.items()),
        image=TraceImage(source=source, name=name, bytes=len(image_bytes), width=int(width), height=int(height)),
        request=TraceRequest(
            scene=scene, top_k=top_k, global_fallback=global_fallback,
            **overrides.model_dump(include=set(AutoSearchTraceOverrides.model_fields)),
        ),
        search=search,
        whole_image=TraceWholeImage(
            status="done",
            reason=None,
            used=True,
            timing=_timing(trace.whole_timer.items()),
            results=len(trace.whole["items"]),
            candidates=[TraceCandidate(**candidate) for candidate in candidates],
        ),
        detection=_detection(runtime, trace, used),
        region_search=_region_search(trace, used),
        recipe=_recipe(runtime, trace, used),
        fallback=_fallback(trace, answer, top_k),
        answer=AutoSearchResponse.model_validate(answer),
    )


@contextmanager
def _logged(
    input_type: str,
    timer: timer_tool,
    params: Mapping[str, Any],
    trace_id: str,
    *,
    file: UploadFile | None = None,
) -> Generator[None, None, None]:
    """请求自己的两行日志：进来时一行传入的参数（file：上传的文件，另列文件名、大小和类型），
    最后一行耗时；没传的参数（None）不输出。
    """
    title = f"模型工具·业务搜图({input_type})"
    log_params(logger, f"{title}开始", params if file is None else {**upload_params(file), **params}, trace_id=trace_id)
    failed = True
    try:
        yield
        failed = False
    finally:
        log_timing(logger, title, timer, trace_id=trace_id, failed=failed, extra=f"参数={params_text(params)}")


async def trace_file(
    runtime: ApplicationState,
    file: UploadFile,
    *,
    scene: str | None,
    top_k: int,
    global_fallback: bool,
    machine_info: str | None,
    overrides: AutoSearchTraceOverrides,
    trace_id: str,
) -> AutoSearchTraceResponse:
    """上传的查询图：读取方式和业务搜图的 /file 一样。"""
    timer = timer_tool()
    params = {
        "scene": scene, "top_k": top_k, "global_fallback": global_fallback,
        "machine_info": machine_info, **overrides.model_dump(),
    }
    with _logged("上传文件", timer, params, trace_id, file=file):
        _check_thresholds(overrides)
        require_retrieval(runtime)  # 在读取上传文件之前先确定 NOT_READY
        with timer.step("读取上传"):
            image_bytes = await read_upload(file, runtime.max_image_bytes)
        return await _trace(
            runtime, image_bytes=image_bytes, source="file", name=file.filename or "upload",
            scene=scene, top_k=top_k, global_fallback=global_fallback,
            machine_info=machine_info, overrides=overrides, trace_id=trace_id, timer=timer,
        )


async def trace_url(
    runtime: ApplicationState, body: AutoSearchTraceUrlRequest, *, trace_id: str
) -> AutoSearchTraceResponse:
    """图片链接：由服务端下载，规则和业务搜图的 /url 一样（只允许公网地址）。请求体也一样：
    score_threshold 只为兼容接收，不起作用（换阈值用 full_score_threshold、region_score_threshold）。
    """
    timer = timer_tool()
    params = body.model_dump(mode="json", exclude={"trace_id"})
    params["score_threshold"] = ignored_score_threshold(params["score_threshold"])
    with _logged("图片链接", timer, params, trace_id):
        _check_thresholds(body)
        require_retrieval(runtime)  # 在下载任何东西之前先确定 NOT_READY
        with timer.step("图像下载"):
            image_bytes = await read_url_bytes(
                body.image_url, max_image_bytes=runtime.max_image_bytes, timeout_s=runtime.http_timeout
            )
        return await _trace(
            runtime, image_bytes=image_bytes, source="url", name=body.image_url,
            scene=body.scene, top_k=body.top_k,
            global_fallback=body.global_fallback, machine_info=body.machine_info, overrides=body,
            trace_id=trace_id, timer=timer,
        )
