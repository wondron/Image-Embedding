"""检索的 wire：入库 / 搜索 / 列表（搜索和列表遵循契约 §6.1）。

路由把它们声明为 response_model；搜索 / 列表使用 exclude_unset，这样 §6.1 规定的
条件字段（scene_label、food_state、heating_group；在搜索结果里它们在 details 中）
只在用例设置了时才出现。
"""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field

from app.schemas.search_hit import SearchHitBase
from app.services.retrieval.index_url import MAX_INDEX_URLS


# -- 请求 ---------------------------------------------------------------------------------

class IndexAnnotationFields(BaseModel):
    """入库时和图片一起写入的标注：JSON 入库（本地路径）和按地址入库共用。"""

    description: str = Field(default="", description="图片描述，默认空字符串")
    category: str | None = None
    tags: list[str] | None = Field(
        default=None, description="图片标签，如 [\"红薯叶\"]；不传为空数组。去首尾空白、去重，最多 32 个，每个最长 64 字符"
    )
    scene: str | None = None
    scenes: list[Any] | None = None
    label_status: str | None = Field(
        default=None,
        description="标注状态 auto / verified（要有类别）；不传时有类别为 auto、没有类别为 unlabeled",
    )
    source_type: str | None = Field(default=None, description="来源，取值见 GET /api/enums/source_type；默认 user_upload")
    license: str | None = Field(default=None, description="许可，取值见 GET /api/enums/license；默认 unknown")
    # 可选的食物标注（存在 image_foods 里）；由用例检查
    # （app.core.rules.food_fields）。严格的整数：JSON 的 true 不能当成 1
    food_state: str | None = Field(default=None, description="食物状态，取值见 GET /api/enums/food_state")
    food_processing: str | None = Field(
        default=None, description="加工状态，取值见 GET /api/enums/food_processing"
    )
    food_count: int | None = Field(default=None, gt=0, strict=True, description="食物个数")
    total_mass_g: int | None = Field(default=None, gt=0, strict=True, description="总质量（克）")
    water_mass_g: int | None = Field(default=None, ge=0, strict=True, description="含水质量（克），可以为 0")
    main_ingredient_mass_g: int | None = Field(default=None, gt=0, strict=True, description="主食材质量（克）")


class IndexJsonRequest(IndexAnnotationFields):
    """文件已经在 API 进程能读取的路径上时用的 JSON 请求体（§3.1）。"""

    path: str = Field(..., description="Local path reachable by the API process")


class IndexUrlRequest(IndexAnnotationFields):
    """按图片地址入库（POST /api/index/url）：现网搜索结果的原图和各尺寸缩略图。"""

    urls: list[Annotated[str, Field(min_length=1, max_length=8192)]] = Field(
        ...,
        min_length=1,
        max_length=MAX_INDEX_URLS,
        description=(
            f"同一张图的地址（1～{MAX_INDEX_URLS} 个），按顺序尝试：原图在前，缩略图按尺寸从大到小；"
            "第一个下载得到、能解码的图入库"
        ),
    )
    filename: str | None = Field(
        default=None, max_length=255, description="入库记录（入库任务）里显示的名字，如搜索结果的标题；不传时为第一个地址"
    )
    image_format: Literal["jpg", "original"] = Field(
        default="jpg",
        description=(
            "原图存成什么格式：jpg（默认）已经是 JPEG 的原样存，其他格式转成 JPEG；"
            "original 时 JPEG / PNG / WebP / GIF 原样存，其他格式仍转成 JPEG"
        ),
    )
    source_type: str | None = Field(
        default=None, description="来源，取值见 GET /api/enums/source_type；默认 external（外部图搜）"
    )


class SearchJsonRequest(BaseModel):
    """JSON 搜索请求体（§3.2 B）。"""

    img_url: str = Field(..., description="Remote query image URL")
    scene: str | None = None
    top_k: int = Field(default=10, ge=1, le=50)
    score_threshold: float | None = Field(
        default=None,
        description="omit/null=0.55 reject; 0=off; else [0.30,1] (inclusive). SSOT section 3.2.1",
    )
    trace_id: str | None = None


# -- 共用部分 -----------------------------------------------------------------------------

class HeatingGroup(BaseModel):
    id: int
    code: str
    name: str


# -- POST /api/index ----------------------------------------------------------------------

class IndexedImage(BaseModel):
    id: str
    filename: str
    original_url: str
    thumb_url: str
    category_id: int | None = None
    scenes: list[str] = Field(default_factory=list)
    label_status: str
    food_state: str | None = None
    food_processing: str | None = None
    food_count: int | None = None
    total_mass_g: int | None = None
    water_mass_g: int | None = None
    main_ingredient_mass_g: int | None = None
    description: str = ""
    tags: list[str] = Field(default_factory=list)
    width: int
    height: int
    payload_version: int | None = None
    created_at: str | None = None
    created: bool | None = Field(
        default=None,
        description=(
            "true：这次请求新入库；false：相同图片（字节完全相同）此前已入库，"
            "保留首次入库的类别、标签等字段，本次请求里的标注没有写入"
        ),
    )


class IndexFailure(BaseModel):
    filename: str
    error: str
    detail: str


class IndexResponse(BaseModel):
    ok: bool = True
    trace_id: str
    indexed: list[IndexedImage] = Field(default_factory=list)
    failed: list[IndexFailure] = Field(default_factory=list)


# -- POST /api/index/url ------------------------------------------------------------------

class IndexUrlSource(BaseModel):
    """入库用的是哪个地址。"""

    url: str = Field(..., description="入库用的地址（规范化后）")
    index: int = Field(..., description="在请求 urls 里的位置，从 0 开始；0 一般是原图，之后是缩略图")
    media_type: str = Field(..., description="下载到的格式，如 image/webp")
    converted: bool = Field(..., description="true：重新编码成 JPEG 后存；false：下载到的字节原样存")


class IndexUrlAttempt(BaseModel):
    """在用上的地址之前，没有取到图的一个地址。"""

    url: str
    error: str = Field(..., description="错误码，如 DOWNLOAD_FAILED、DOWNLOAD_TIMEOUT、FILE_TOO_LARGE、UNSUPPORTED_MEDIA_TYPE")
    detail: str


class IndexUrlResponse(IndexResponse):
    """indexed 只有一项（failed 总是空：失败时整个请求失败）。"""

    source: IndexUrlSource
    attempts: list[IndexUrlAttempt] = Field(default_factory=list, description="用上的地址之前没取到图的地址和原因，按请求顺序")


# -- POST /api/search（§6.1.1）------------------------------------------------------------

class SearchHitImage(BaseModel):
    """结果的图片（details.images[0]）：和 FlyB 结果 details.images[] 的键相同。"""

    image_url: str | None = Field(default=None, description="原图，同卡片的 original_url")
    thumbnail_url: str | None = Field(default=None, description="缩略图（512px WebP）")
    width: int | None = None
    height: int | None = None


class SearchHitDetails(BaseModel):
    """自建库结果中除卡片字段之外的全部内容。"""

    id: str = Field(..., description="images.id，也是 Qdrant point id")
    category_id: int | None = None
    category: str | None = None
    scenes: list[str] | None = None
    scene_label: str | None = Field(default=None, description="检索场景下的场景类别名；场景没有标签映射时不出现")
    label_status: str | None = None
    images: list[SearchHitImage] = Field(default_factory=list)
    # 食物标注：只在场景开启 outputs_heating 时出现（§6.1 P9），和 heating_group 一样
    food_state: str | None = None
    food_processing: str | None = None
    food_count: int | None = None
    total_mass_g: int | None = None
    water_mass_g: int | None = None
    main_ingredient_mass_g: int | None = None
    heating_group: HeatingGroup | None = None


class SearchHit(SearchHitBase):
    details: SearchHitDetails


class SearchResponse(BaseModel):
    ok: bool = True
    trace_id: str
    source: Literal["self", "empty"]
    scene: str
    outputs_heating: bool = False
    items: list[SearchHit] = Field(default_factory=list)
    message: str | None = None


# -- GET /api/images（§6.1.2）-------------------------------------------------------------

class ListImageItem(BaseModel):
    id: str
    original_url: str | None = None
    thumb_url: str | None = None
    category_id: int | None = None
    category: str | None = None
    scenes: list[str] | None = None
    label_status: str | None = None
    description: str = ""
    tags: list[str] = Field(default_factory=list)
    width: int | None = None
    height: int | None = None
    # 食物标注：只在场景开启 outputs_heating 时出现（§6.1 P9），和 heating_group 一样
    food_state: str | None = None
    food_processing: str | None = None
    food_count: int | None = None
    total_mass_g: int | None = None
    water_mass_g: int | None = None
    main_ingredient_mass_g: int | None = None
    heating_group: HeatingGroup | None = None
    created_at: str | None = None
    updated_at: str | None = None
    vector_status: Literal["synced", "stale", "missing", "unavailable"] | None = Field(
        default=None,
        description=(
            "这张图在当前模型 collection 里的状态（同 GET /api/images/{image_id} 的 vector.status）："
            "synced 一致；stale payload 落后于 PostgreSQL；missing 没有向量；unavailable 检索栈未就绪或读向量库失败"
        ),
    )


class ListImagesResponse(BaseModel):
    ok: bool = True
    trace_id: str
    scene: str
    page: int
    page_size: int
    total: int
    items: list[ListImageItem] = Field(default_factory=list)
