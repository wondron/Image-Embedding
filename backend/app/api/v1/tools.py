"""为诊断和集成开放的底层模型工具。"""

from __future__ import annotations

from fastapi import APIRouter, File, Form, Query, Request, UploadFile

from app.schemas.auto_search import (
    GLOBAL_FALLBACK_DOC,
    MACHINE_INFO_DOC,
    MACHINE_INFO_MAX_LENGTH,
    SCENE_DOC,
    TOP_K_DEFAULT,
    TOP_K_DOC,
    TOP_K_MAX,
    TRACE_ID_DOC,
)
from app.schemas.auto_search_trace import (
    BOX_THRESHOLD_DOC,
    CAPTION_DOC,
    MAX_REGIONS_DOC,
    RECIPE_THRESHOLD_DOC,
    REGION_SCORE_THRESHOLD_DOC,
    TEXT_THRESHOLD_DOC,
    FULL_SCORE_THRESHOLD_DOC,
    AutoSearchTraceOverrides,
    AutoSearchTraceResponse,
    AutoSearchTraceUrlRequest,
)
from app.schemas.tools import (
    RECIPE_TOP_K_DEFAULT,
    RECIPE_TOP_K_MAX,
    EmbeddingResponse,
    GdinoResponse,
    RecipeToolResponse,
    SegmentResponse,
)
from app.api.services import auto_search_trace, tools
from app.bootstrap.state import get_application_state
from app.core.config.settings import AUTO_SEARCH_MAX_REGIONS
from app.core.middleware import bind_trace_id


router = APIRouter(prefix="/api/tools", tags=["tools"])


@router.post("/segment", response_model=SegmentResponse)
async def segment(
    request: Request,
    file: UploadFile = File(..., description="待分割的图片文件"),
    output_vis: bool = Query(default=False, description="是否返回 mask 叠加可视化图"),
) -> SegmentResponse:
    return await tools.segment(get_application_state(request), file, output_vis=output_vis)


@router.post("/gdino", response_model=GdinoResponse)
async def gdino(
    request: Request,
    file: UploadFile = File(..., description="待检测的图片文件"),
    text_range: list[str] | None = Query(
        default=None,
        description="检测什么：一个 caption（如 `food . dish`），或重复这个参数传多个类别"
        "（`text_range=food&text_range=dish`）。不传时用 GROUNDINGDINO_CONFIG.caption",
    ),
    box_threshold: float | None = Query(
        default=None, ge=0, le=1,
        description="检测框置信度阈值，0～1，低于它的框不要。不传时用 GROUNDINGDINO_CONFIG.box_threshold",
    ),
    text_threshold: float | None = Query(
        default=None, ge=0, le=1,
        description="caption 里的词算作和框匹配的阈值，0～1，决定 label。不传时用 GROUNDINGDINO_CONFIG.text_threshold",
    ),
) -> GdinoResponse:
    """用 GroundingDINO 在上传的图片里检测 caption 说的目标，返回每个框的词、置信度和原图上的像素坐标。

    检测和业务搜图的区域搜索用同一个模型实例、同样的解码和坐标换算，可以用来调 caption 和阈值；
    和区域搜索轮流使用模型。模型没有加载（GROUNDINGDINO_CONFIG 缺失、关闭或加载失败）时返回 503。
    """
    return await tools.gdino(
        get_application_state(request),
        file,
        text_range=text_range,
        box_threshold=box_threshold,
        text_threshold=text_threshold,
    )


@router.post("/recipe", response_model=RecipeToolResponse)
async def recipe(
    request: Request,
    file: UploadFile = File(..., description="待识别的图片文件"),
    text_range: list[str] | None = Query(
        default=None,
        description="检测什么：一个 caption（如 `food . dish`），或重复这个参数传多个类别。"
        "不传时用 AUTO_SEARCH_REGION_CONFIG.caption（业务搜图用的）",
    ),
    box_threshold: float | None = Query(
        default=None, ge=0, le=1, description="检测框置信度阈值，0～1。不传时用 AUTO_SEARCH_REGION_CONFIG.box_threshold",
    ),
    text_threshold: float | None = Query(
        default=None, ge=0, le=1, description="文本匹配阈值，0～1。不传时用 AUTO_SEARCH_REGION_CONFIG.text_threshold",
    ),
    max_regions: int | None = Query(
        default=None, ge=1, le=AUTO_SEARCH_MAX_REGIONS,
        description=f"最多识别几个检测框（按置信度从高到低），1～{AUTO_SEARCH_MAX_REGIONS}。"
        "不传时用 AUTO_SEARCH_REGION_CONFIG.max_regions",
    ),
    threshold: float | None = Query(
        default=None, ge=0, le=1,
        description="菜谱阈值：框的裁剪图和底库菜品的余弦相似度高于它（不含等于）才算识别出这道菜，0～1。"
        "不传时用 RECIPE_DETECT_CONFIG.threshold",
    ),
    top_k: int = Query(
        default=RECIPE_TOP_K_DEFAULT, ge=1, le=RECIPE_TOP_K_MAX, description="每张图列出几道最相近的菜（菜名不重复）",
    ),
) -> RecipeToolResponse:
    """按业务搜图的菜谱识别处理上传的图片，把每一步都返回：GroundingDINO 的检测框（业务搜图用的那些）、
    每个框的裁剪图在底库里最相近的几道菜和相似度、哪些框过了阈值，以及业务搜图会给出的菜名；
    另附整张图最相近的几道菜作对比（业务搜图只识别检测框）。

    检测和业务搜图、/api/tools/gdino 轮流使用 GroundingDINO。菜谱识别模型或 GroundingDINO 没有加载
    （RECIPE_DETECT_CONFIG / GROUNDINGDINO_CONFIG 关闭或加载失败）、AUTO_SEARCH_REGION_CONFIG 配置有误时返回 503。
    """
    return await tools.recipe(
        get_application_state(request),
        file,
        text_range=text_range,
        box_threshold=box_threshold,
        text_threshold=text_threshold,
        max_regions=max_regions,
        threshold=threshold,
        top_k=top_k,
    )


_AUTO_SEARCH_DESCRIPTION = (
    "按业务搜图（POST /api/search/auto/*）处理一张图，返回每一步用的参数和结果：整图搜索、目标检测、区域搜索、菜谱识别、"
    "Global 兜底；answer 是业务搜图会返回的响应（跑的是同一份代码）。请求参数和业务搜图一样，另外可以只为这一次换"
    "整图搜索和区域搜索的相似度阈值（full_score_threshold、region_score_threshold：0 不设阈值，其余 0.30～1，"
    "不传时用 AUTO_SEARCH_CONFIG 里的）、检测参数（caption、box_threshold、text_threshold、max_regions）和"
    "菜谱阈值（recipe_threshold），不动配置；search 里同时给出这一次用的和配置里的两个阈值。"
    "和业务搜图不同的是：整图有结果时后面几步也跑完（used=false，结果不进 answer）；每次搜自建库另外列出场景里最相近的 "
    "top_k 张图，没过阈值的也在（换一个阈值会返回哪些，从它们的相似度就能看出来）；检测列出全部框，没用上的带原因；"
    "菜谱识别列出每个框最相近的几道菜。"
    "整图搜索失败时和业务搜图一样返回错误；其他步骤失败写在那一步的 status、reason 里。"
    "只在 global_fallback=true 且都没有结果时才调用付费的 Global。"
)


@router.post(
    "/auto-search/file",
    response_model=AutoSearchTraceResponse,
    response_model_exclude_unset=True,  # answer 和业务搜图的响应一样：只有设置了的字段
    summary="业务搜图逐步排查（上传文件）：每一步的参数和结果",
    description=_AUTO_SEARCH_DESCRIPTION,
)
async def auto_search_trace_by_file(
    request: Request,
    file: UploadFile = File(..., description="查询图片（JPG / PNG / WebP / BMP，最大 15 MB）"),
    scene: str | None = Form(default=None, description=SCENE_DOC),
    top_k: int = Form(default=TOP_K_DEFAULT, ge=1, le=TOP_K_MAX, description=TOP_K_DOC),
    global_fallback: bool = Form(default=False, description=GLOBAL_FALLBACK_DOC),
    full_score_threshold: float | None = Form(default=None, description=FULL_SCORE_THRESHOLD_DOC),
    region_score_threshold: float | None = Form(default=None, description=REGION_SCORE_THRESHOLD_DOC),
    caption: str | None = Form(default=None, description=CAPTION_DOC),
    box_threshold: float | None = Form(default=None, ge=0, le=1, description=BOX_THRESHOLD_DOC),
    text_threshold: float | None = Form(default=None, ge=0, le=1, description=TEXT_THRESHOLD_DOC),
    max_regions: int | None = Form(default=None, ge=1, le=AUTO_SEARCH_MAX_REGIONS, description=MAX_REGIONS_DOC),
    recipe_threshold: float | None = Form(default=None, ge=0, le=1, description=RECIPE_THRESHOLD_DOC),
    trace_id: str | None = Form(default=None, description=TRACE_ID_DOC),
    machine_info: str | None = Form(default=None, max_length=MACHINE_INFO_MAX_LENGTH, description=MACHINE_INFO_DOC),
) -> AutoSearchTraceResponse:
    """multipart/form-data：和 POST /api/search/auto/file 一样的 file 和表单字段，加上换掉的配置值。"""
    return await auto_search_trace.trace_file(
        get_application_state(request),
        file,
        scene=scene,
        top_k=top_k,
        global_fallback=global_fallback,
        machine_info=machine_info,
        overrides=AutoSearchTraceOverrides(
            full_score_threshold=full_score_threshold,
            region_score_threshold=region_score_threshold,
            caption=caption,
            box_threshold=box_threshold,
            text_threshold=text_threshold,
            max_regions=max_regions,
            recipe_threshold=recipe_threshold,
        ),
        trace_id=bind_trace_id(request, trace_id),
    )


@router.post(
    "/auto-search/url",
    response_model=AutoSearchTraceResponse,
    response_model_exclude_unset=True,
    summary="业务搜图逐步排查（图片链接）：每一步的参数和结果",
    description=_AUTO_SEARCH_DESCRIPTION + " 请求体为 JSON，未知字段返回 422。",
)
async def auto_search_trace_by_url(request: Request, body: AutoSearchTraceUrlRequest) -> AutoSearchTraceResponse:
    """application/json：和 POST /api/search/auto/url 一样的请求体，加上换掉的配置值。"""
    return await auto_search_trace.trace_url(
        get_application_state(request), body, trace_id=bind_trace_id(request, body.trace_id)
    )


@router.post("/embedding", response_model=EmbeddingResponse)
async def embedding(
    request: Request,
    file: UploadFile = File(..., description="待生成全局 embedding 的图片文件"),
) -> EmbeddingResponse:
    return await tools.embedding(get_application_state(request), file)
