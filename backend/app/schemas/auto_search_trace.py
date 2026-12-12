"""模型工具 · 业务搜图的 wire（POST /api/tools/auto-search/file、/api/tools/auto-search/url）。

请求和业务搜图（POST /api/search/auto/*，app.schemas.auto_search）一样，另外可以只为这一次换整图搜索和
区域搜索的相似度阈值、检测参数和菜谱阈值（AutoSearchTraceOverrides）。响应按业务搜图的步骤给出每一步用的
参数和结果，answer 是业务搜图会返回的响应（app.api.services.auto_search_trace）。

各步骤共用的三个字段（TraceStep）：status 和 reason 说明这一步跑了没有、为什么没跑成；used 说明业务搜图会不会
用它的结果：整图有结果时业务搜图直接返回，后面几步在这里照样跑完，只是 used 为 false，结果不进 answer。
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

from app.core.config.settings import AUTO_SEARCH_MAX_REGIONS
from app.schemas.auto_search import AutoSearchResponse, AutoSearchUrlRequest
from app.schemas.tools import RecipeCandidate

# 文件路由和 URL 路由共用的参数说明
FULL_SCORE_THRESHOLD_DOC = (
    "只为这一次换整图搜索的相似度阈值：0（不设阈值），或 0.30～1；"
    "不传时用 AUTO_SEARCH_CONFIG.full_score_threshold。其他值返回 SEARCH_BAD_SCORE_THRESHOLD"
)
REGION_SCORE_THRESHOLD_DOC = (
    "只为这一次换区域搜索的相似度阈值：0（不设阈值），或 0.30～1；"
    "不传时用 AUTO_SEARCH_CONFIG.region_score_threshold。其他值返回 SEARCH_BAD_SCORE_THRESHOLD"
)
CAPTION_DOC ="只为这一次换检测的 caption（如 food . dish）；不传或空白时用 AUTO_SEARCH_REGION_CONFIG.caption"
BOX_THRESHOLD_DOC = "只为这一次换检测框置信度阈值，0～1；不传时用 AUTO_SEARCH_REGION_CONFIG.box_threshold"
TEXT_THRESHOLD_DOC = "只为这一次换文本匹配阈值，0～1；不传时用 AUTO_SEARCH_REGION_CONFIG.text_threshold"
MAX_REGIONS_DOC = (
    f"只为这一次换最多用几个检测框，1～{AUTO_SEARCH_MAX_REGIONS}；不传时用 AUTO_SEARCH_REGION_CONFIG.max_regions"
)
RECIPE_THRESHOLD_DOC = "只为这一次换菜谱阈值，0～1；不传时用 RECIPE_DETECT_CONFIG.threshold"


# -- 请求 ---------------------------------------------------------------------------------

class AutoSearchTraceOverrides(BaseModel):
    """只为这一次换掉的配置值，不传的用当前配置；业务搜图接口没有这几个参数。

    两个相似度阈值的取值范围由 app.api.services.auto_search_trace 检查（SEARCH_BAD_SCORE_THRESHOLD），
    和 POST /api/search 的 score_threshold 一样，所以这里不写范围。
    """

    full_score_threshold: float | None = Field(default=None, description=FULL_SCORE_THRESHOLD_DOC)
    region_score_threshold: float | None = Field(default=None, description=REGION_SCORE_THRESHOLD_DOC)
    caption: str | None = Field(default=None, description=CAPTION_DOC)
    box_threshold: float | None = Field(default=None, ge=0, le=1, description=BOX_THRESHOLD_DOC)
    text_threshold: float | None = Field(default=None, ge=0, le=1, description=TEXT_THRESHOLD_DOC)
    max_regions: int | None = Field(default=None, ge=1, le=AUTO_SEARCH_MAX_REGIONS, description=MAX_REGIONS_DOC)
    recipe_threshold: float | None = Field(default=None, ge=0, le=1, description=RECIPE_THRESHOLD_DOC)


class AutoSearchTraceUrlRequest(AutoSearchTraceOverrides, AutoSearchUrlRequest):
    """POST /api/tools/auto-search/url 的 JSON 请求体：业务搜图的请求体加上换掉的配置值；未知字段返回 422。"""


# -- 响应 ---------------------------------------------------------------------------------

class TraceTiming(BaseModel):
    name: str = Field(description="阶段名，和业务搜图耗时日志里的一样；失败的那个带「失败」")
    ms: float


class TraceStep(BaseModel):
    """各步骤共用的字段。"""

    status: Literal["done", "failed", "skipped"] = Field(
        description="done 跑完了（可以没有结果）；failed 跑了但失败，业务搜图按没有结果处理；skipped 没有跑"
    )
    reason: str | None = Field(description="failed、skipped 的原因")
    used: bool = Field(description="业务搜图会不会用到这一步：整图有结果时，后面几步为 false")
    timing: list[TraceTiming] = Field(description="这一步自己的各阶段")


class TraceImage(BaseModel):
    """查询图。"""

    source: Literal["file", "url"]
    name: str = Field(description="文件名，或者图片链接")
    bytes: int
    width: int = Field(description="服务端解码后的宽；检测框的像素坐标按它")
    height: int


class TraceRequest(AutoSearchTraceOverrides):
    """收到的请求参数，没有传的为 null。"""

    scene: str | None
    top_k: int
    global_fallback: bool


class TraceEncoder(BaseModel):
    """embedding 编码器：整图和裁剪图怎样变成向量。"""

    model_path: str
    input_size: list[int] = Field(description="[高, 宽]：图片直接缩放到这个尺寸，不保持比例")
    interpolation: str
    output_name: str


class TraceSearchParams(BaseModel):
    """搜自建库实际用的参数：整图和每个检测框都一样，只有相似度阈值各用各的。"""

    scene: str = Field(description="按它过滤的场景 code")
    scene_name: str | None
    top_k: int
    full_score_threshold: float = Field(description="整图搜索这一次用的相似度阈值；0 = 不设阈值")
    region_score_threshold: float = Field(description="区域搜索（每个检测框）这一次用的相似度阈值；0 = 不设阈值")
    configured_full_score_threshold: float | None = Field(
        description="配置里的整图阈值（AUTO_SEARCH_CONFIG.full_score_threshold，没写时是默认值），业务搜图接口用的就是它；"
        "这一节写错时为 null"
    )
    configured_region_score_threshold: float | None = Field(
        description="配置里的区域阈值（AUTO_SEARCH_CONFIG.region_score_threshold），同上"
    )
    model: str = Field(description="当前模型版本 name:version")
    collection: str = Field(description="查的 Qdrant collection")
    dim: int
    distance: str
    encoder: TraceEncoder


class TraceCandidate(BaseModel):
    """场景里和一张查询图（整图或一个框的裁剪图）最相近的一张库图。"""

    id: str = Field(description="images.id")
    similarity: float
    status: Literal["returned", "below_threshold", "not_found", "duplicate", "over_top_k"] = Field(
        description=(
            "returned：在这一步的结果里；below_threshold：相似度低于阈值；"
            "not_found：过了阈值，但数据库里没有这张图或它不在这个场景里（向量库落后于数据库，见「数据核对」）。"
            "只有区域搜索：duplicate 另一个框搜到同一张图且相似度更高，合并时留那一条；over_top_k 合并后排在 top_k 之后"
        )
    )
    hit: dict[str, Any] | None = Field(description="它的搜索结果，同 POST /api/search 的 items[]；not_found 时为 null")


class TraceWholeImage(TraceStep):
    """整图搜索：整张查询图搜自建库。有结果时业务搜图直接返回它们。"""

    results: int = Field(description="返回的条数")
    candidates: list[TraceCandidate] = Field(description="最相近的 top_k 张图，从高到低，没过阈值的也在")


class TraceDetector(BaseModel):
    """GroundingDINO 加载时的参数（GROUNDINGDINO_CONFIG），请求里换不了。"""

    model_path: str
    short_side: int
    max_size: int
    nms_threshold: float | None
    nms_agnostic: bool
    container_min_children: int
    container_contain_ratio: float
    container_min_coverage: float


class TraceBox(BaseModel):
    """GroundingDINO 给出的一个框（已经过 NMS 和去容器框）。"""

    label: str = Field(description="caption 里和这个框匹配的词")
    score: float
    box: list[int] = Field(description="查询图上的像素坐标 [x1, y1, x2, y2]，已裁到图内")
    status: Literal["used", "too_small", "over_limit"] = Field(
        description="used：区域搜索和菜谱识别用它；too_small：有一边小于 min_side 像素，丢掉；over_limit：排在 max_regions 之后"
    )


class TraceDetection(TraceStep):
    """目标检测：一个请求只检测一次，区域搜索和菜谱识别共用它的框。"""

    caption: str | None = Field(description="实际用的检测参数；两步都不做、或者配置用不了时为 null")
    box_threshold: float | None
    text_threshold: float | None
    max_regions: int | None
    min_side: int = Field(description="框的边长小于它（像素）就丢掉")
    detector: TraceDetector | None = Field(description="模型没有加载时为 null")
    boxes: list[TraceBox] = Field(description="按置信度从高到低；status=used 的依次是 #1、#2……")


class TraceRegionSearch(BaseModel):
    """一个检测框的裁剪图搜自建库。"""

    ok: bool
    error: str | None = Field(description="ok=false 时的错误码")
    detail: str | None
    elapsed_ms: float
    candidates: list[TraceCandidate]


class TraceRegions(TraceStep):
    """区域搜索：每个检测框的裁剪图搜自建库，同一张库图只留相似度最高的，再取前 top_k 条。"""

    jpeg_quality: int = Field(description="裁剪图编码成 JPEG 的质量")
    results: int = Field(description="合并后的条数")
    regions: list[TraceRegionSearch] = Field(description="和 detection.boxes 里 status=used 的框一一对应")
    per_box_timing: list[TraceTiming] = Field(description="各框检索的阶段，所有框累计（同时进行，相加可能超过区域检索）")


class TraceRecipeRegion(BaseModel):
    """一个检测框的菜谱识别。"""

    candidates: list[RecipeCandidate] = Field(description="裁剪图最相近的几道菜，从高到低；第一个是业务搜图用的那个")
    accepted: bool = Field(description="第一个候选的相似度高于阈值（不含等于）：识别出这道菜")


class TraceRecipe(TraceStep):
    """菜谱识别：每个检测框的裁剪图交给菜谱识别模型。"""

    threshold: float | None = Field(description="实际用的菜谱阈值；没有开启时为 null")
    model_path: str | None = Field(description="模型没有加载时为 null")
    labels_path: str | None
    regions: list[TraceRecipeRegion] = Field(description="和 detection.boxes 里 status=used 的框一一对应")
    names: list[str] = Field(description="识别出的菜名：同名只留一个，按相似度从高到低")


class TraceFallback(BaseModel):
    """Global 兜底。"""

    status: Literal["not_needed", "disabled", "hit", "empty", "failed"] = Field(description="同 answer.fallback.status")
    error: str | None
    detail: str | None
    search_num: int = Field(description="向 Global 要几条，就是 top_k")
    timeout_s: float | None = Field(description="FLAB_CONFIG.Timeout")
    filter_enabled: bool | None = Field(description="GLOBAL_FILTER.switch：是否用 embedding 相似度过滤 Global 的结果")
    filter_threshold: float | None = Field(description="GLOBAL_FILTER.threshold")
    results: int
    timing: list[TraceTiming]


class AutoSearchTraceResponse(BaseModel):
    """一次业务搜图的每一步。"""

    ok: bool = True
    trace_id: str
    elapsed_ms: float = Field(description="总耗时，含诊断多做的部分（多查一次最相近的图、整图有结果时也跑完后面几步）")
    timing: list[TraceTiming] = Field(description="请求的各步骤，同业务搜图请求那一行耗时日志")
    image: TraceImage
    request: TraceRequest
    search: TraceSearchParams
    whole_image: TraceWholeImage
    detection: TraceDetection
    region_search: TraceRegions
    recipe: TraceRecipe
    fallback: TraceFallback
    answer: AutoSearchResponse = Field(description="业务搜图会返回的响应")
