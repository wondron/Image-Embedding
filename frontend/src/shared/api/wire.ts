/**
 * Backend wire types (snake_case) — the single place the frontend states the HTTP contract.
 *
 * Mirrors backend/app/schemas/{retrieval,common,predict}.py and
 * docs/image-search-pg-v01-data-contract.md §6.1. Update both sides together.
 * Responses are still read defensively (see shared/lib/parse `Untrusted`): these types say what
 * the backend promises, not what a proxy or an older server may actually send.
 */

// -- shared parts ------------------------------------------------------------------------

/**
 * Editable enum (config/param/enums.yaml): GET /api/enums/food_state lists the values and labels.
 * It starts with raw / cooked / frozen and can gain values at runtime (POST /api/enums/food_state/values).
 */
export type FoodStateWire = string
/** System enum (app.core.enums.LabelStatus): the values are fixed in code. */
export type LabelStatusWire = 'unlabeled' | 'auto' | 'verified'

/** schemas/retrieval.py HeatingGroup. */
export interface HeatingGroupWire {
  id: number
  code: string
  name: string
}

/** schemas/common.py ErrorResponse — every failure, any endpoint. */
export interface ErrorResponseWire {
  ok: false
  /** Stable code, e.g. SEARCH_BAD_IMAGE. */
  error: string
  detail: string
  trace_id: string
  /** Field-level list, VALIDATION_ERROR only. */
  errors?: Array<Record<string, unknown>>
}

// -- /api/enums (schemas/enums.py) ------------------------------------------------------

/** Success bodies do not include trace_id; read X-Trace-Id from the response header. */

export interface EnumValueWire {
  value: string
  label: string
  description?: string
}

export interface EnumItemWire {
  name: string
  label: string
  description?: string
  editable: boolean
  values: EnumValueWire[]
}

/** GET /api/enums */
export interface EnumListResponseWire {
  ok: true
  enums: EnumItemWire[]
  /** Present when the file is broken and the body is the last good cache. */
  file_error?: string | null
}

/** GET /api/enums/{name} and POST /api/enums/{name}/values (201). No file_error field. */
export interface EnumResponseWire {
  ok: true
  enum: EnumItemWire
}

/** POST /api/enums/{name}/values — only these three fields. */
export interface AddEnumValueRequestWire {
  value: string
  label: string
  description: string
}

// -- /api/categories (schemas/categories.py) --------------------------------------------

/** Success bodies do not include trace_id; read X-Trace-Id from the response header. */

/** System enum (app.core.enums.NameKind). */
export type CategoryNameKindWire = 'primary' | 'alias'

/** One row of category_names. */
export interface CategoryNameWire {
  /** Lowercase language code: zh, en, … */
  lang: string
  name: string
  kind: CategoryNameKindWire
}

/** schemas/categories.py CategoryItem. */
export interface CategoryItemWire {
  id: number
  code: string
  /** null for a root. */
  parent_id: number | null
  /** Id chain from the root, e.g. 2.15.137; maintained by the database. */
  path: string
  /** The zh primary name (the `category` of search hits); null when the node has none. */
  name: string | null
  names: CategoryNameWire[]
  /** The node's own cuisines; empty means it uses its nearest ancestor's. */
  cuisines: string[]
  /** The node's own heating group; null means it uses its nearest ancestor's. */
  heating_group: HeatingGroupWire | null
  sort_order: number
  is_active: boolean
  /** Images labeled with exactly this category. */
  image_count: number
  /** Scene rules that point at this category. */
  scene_rule_count: number
  created_at: string | null
  updated_at: string | null
}

/** GET /api/categories: the whole tree, parents before children, siblings in display order. */
export interface CategoryListResponseWire {
  ok: true
  categories: CategoryItemWire[]
  heating_groups: HeatingGroupWire[]
  /** The codes a root may use (the six domains). */
  root_codes: string[]
}

/** POST /api/categories (201) and PATCH /api/categories/{id}. */
export interface CategoryResponseWire {
  ok: true
  category: CategoryItemWire
}

/** schemas/categories.py CategorySceneSync: a move or a cuisines change, for the stored images below the node. */
export interface CategorySceneSyncWire {
  /** Images labelled with the node or one below it; their scenes were recomputed in the same transaction. */
  images: number
  /** Of them, whose effective scenes changed. */
  changed: number
  /** Of the changed, whose new payload is in the current vector collection. */
  pushed: number
  /** Of the changed, not yet there (the reconciler or POST /api/scenes/sync catches up). */
  pending: number
  vector_sync: 'pushed' | 'partial' | 'not_ready' | 'failed'
  sync_required: boolean
}

/** PATCH /api/categories/{id}. */
export interface CategoryUpdateResponseWire extends CategoryResponseWire {
  /** Only after a move or a cuisines change; null for any other patch. */
  scene_sync?: CategorySceneSyncWire | null
}

/** DELETE /api/categories/{id}. */
export interface CategoryDeleteResponseWire {
  ok: true
  deleted: { id: number; code: string }
}

/** POST /api/categories. */
export interface CategoryCreateRequestWire {
  code: string
  parent_id: number | null
  /** Must include the zh primary name. */
  names: CategoryNameWire[]
  cuisines: string[]
  heating_group_id: number | null
  sort_order: number
  is_active: boolean
}

/**
 * PATCH /api/categories/{id}: only the fields to change. parent_id null moves the node to the
 * root, heating_group_id null clears it; names replaces every name.
 */
export type CategoryUpdateRequestWire = Partial<CategoryCreateRequestWire>

// -- POST /api/search (§6.1.1) ----------------------------------------------------------

/** schemas/retrieval.py SearchJsonRequest (JSON body; multipart sends the same names). */
export interface SearchJsonRequestWire {
  img_url: string
  scene?: string | null
  top_k?: number
  /** Omit/null = server default 0.55; 0 = reject off; else [0.30, 1]. */
  score_threshold?: number | null
  trace_id?: string | null
}

/**
 * schemas/search_hit.py SearchHitBase — the result card both search channels answer with
 * (POST /api/search items[], POST /api/search/global/* result[]): these four fields at the
 * top level, everything else in `details`, whose content depends on the channel.
 */
export interface SearchHitBaseWire<Details> {
  /** 自建: images.tags joined with「、」(display text); FlyB: the result title. "" when none. */
  tags: string
  /** 自建: images.description; FlyB: the result's text snippets joined with spaces. "" when none. */
  description: string
  /** 自建: the stored original; FlyB: the result image (the one compared when the similarity filter ran). */
  original_url: string | null
  /** 自建: the vector score; FlyB: embedding similarity, null when the similarity filter is off. */
  similarity: number | null
  details: Details
}

/**
 * schemas/retrieval.py SearchHitImage — one image of a card (details.images[]); FlyB results use
 * the same keys. A FlyB thumbnail may be URLs keyed by size; a self-built one is the 512 px WebP.
 */
export interface SearchHitImageWire {
  image_url: string | null
  thumbnail_url: PredictThumbnailWire | null
  width: number | null
  height: number | null
  /** FlyB only. */
  alt?: string | null
}

/** schemas/retrieval.py SearchHitDetails — a self-built hit besides the card fields. */
export interface SearchHitDetailsWire {
  id: string
  category_id: number | null
  category: string | null
  scenes: string[] | null
  /** Present only when a scene label was mapped (exclude_unset). */
  scene_label?: string | null
  label_status: LabelStatusWire | null
  /** One entry: the hit's original, thumbnail and size. */
  images: SearchHitImageWire[]
  /** Present only when the scene has outputs_heating. */
  food_state?: FoodStateWire | null
  /** Present only when the scene has outputs_heating; null when the category has no heating group. */
  heating_group?: HeatingGroupWire | null
}

/** schemas/retrieval.py SearchHit. */
export type SearchHitWire = SearchHitBaseWire<SearchHitDetailsWire>

/** schemas/retrieval.py SearchResponse. */
export interface SearchResponseWire {
  ok: true
  trace_id: string
  source: 'self' | 'empty'
  scene: string
  outputs_heating: boolean
  /** Always an array; [] when source=empty (P3/P4). */
  items: SearchHitWire[]
  message?: string | null
}

// -- GET /api/images (§6.1.2) -----------------------------------------------------------

/** schemas/retrieval.py ListImageItem. */
export interface ListImageItemWire {
  id: string
  original_url: string | null
  thumb_url: string | null
  category_id: number | null
  category: string | null
  scenes: string[] | null
  label_status: LabelStatusWire | null
  description: string
  tags: string[]
  width: number | null
  height: number | null
  /** Present only when the scene has outputs_heating. */
  food_state?: FoodStateWire | null
  /** Present only when the scene has outputs_heating; null when the category has no heating group. */
  heating_group?: HeatingGroupWire | null
  created_at: string | null
  updated_at: string | null
  /** The image in the current collection (as the detail's vector.status); absent from older servers. */
  vector_status?: ImageVectorStateWire['status']
}

/** schemas/retrieval.py ListImagesResponse. */
export interface ListImagesResponseWire {
  ok: true
  trace_id: string
  scene: string
  page: number
  page_size: number
  total: number
  items: ListImageItemWire[]
}

// -- POST /api/index (§3.1) -------------------------------------------------------------

/** schemas/retrieval.py IndexedImage. */
export interface IndexedImageWire {
  id: string
  filename: string
  original_url: string
  thumb_url: string
  category_id: number | null
  scenes: string[]
  label_status: LabelStatusWire
  food_state: FoodStateWire | null
  description: string
  tags: string[]
  width: number
  height: number
  payload_version: number | null
  created_at: string | null
  /** false: the same bytes were stored before and their labels were kept (absent on older servers). */
  created?: boolean | null
}

/** schemas/retrieval.py IndexFailure. */
export interface IndexFailureWire {
  filename: string
  /** Error code, e.g. INDEX_BAD_IMAGE. */
  error: string
  detail: string
}

/** schemas/retrieval.py IndexResponse. */
export interface IndexResponseWire {
  ok: true
  trace_id: string
  indexed: IndexedImageWire[]
  failed: IndexFailureWire[]
}

// -- POST /api/index/url (按图片地址入库：现网搜索结果) ------------------------------------

/** schemas/retrieval.py IndexUrlRequest: the annotation fields are those of the JSON index body. */
export interface IndexUrlRequestWire {
  /** One image's addresses, tried in order: the original, then the thumbnails from large to small (1–10). */
  urls: string[]
  /** The name 入库任务 shows (the result's title); omitted: the first URL. */
  filename?: string
  /** jpg (default): stored as JPEG; original: JPEG / PNG / WebP / GIF kept as downloaded. */
  image_format?: 'jpg' | 'original'
  category?: string
  label_status?: 'auto' | 'verified'
  tags?: string[]
  description?: string
  /** Omitted: external (外部图搜). */
  source_type?: string
  license?: string
  food_state?: string
  food_processing?: string
  food_count?: number
  total_mass_g?: number
  water_mass_g?: number
  main_ingredient_mass_g?: number
}

/** schemas/retrieval.py IndexUrlSource: which address the stored image came from. */
export interface IndexUrlSourceWire {
  url: string
  /** Position in the request's urls; 0 is the first (the original). */
  index: number
  /** As downloaded, e.g. image/webp. */
  media_type: string
  /** true: re-encoded as JPEG before it was stored. */
  converted: boolean
}

/** schemas/retrieval.py IndexUrlAttempt: an address before the one used that gave no image. */
export interface IndexUrlAttemptWire {
  url: string
  /** e.g. DOWNLOAD_FAILED, DOWNLOAD_TIMEOUT, FILE_TOO_LARGE, UNSUPPORTED_MEDIA_TYPE. */
  error: string
  detail: string
}

/** schemas/retrieval.py IndexUrlResponse: `indexed` has the one image; `failed` is always empty. */
export interface IndexUrlResponseWire extends IndexResponseWire {
  source: IndexUrlSourceWire
  attempts: IndexUrlAttemptWire[]
}

// -- POST /api/search/global/* (现网 Global · FlyB; hits are §6.1.1 cards) ----------

/**
 * schemas/predict.py PredictUrlBody (POST /api/search/global/url JSON body).
 * POST /api/search/global/file takes the same search_num / machine_info / trace_id / save_res
 * as query parameters only.
 */
export interface PredictUrlBodyWire {
  img_url: string
  /** How many results FlyB returns (DocCount, 1–20); omitted = FLAB_CONFIG.DOC_COUNT. */
  search_num?: number | null
  machine_info?: string | null
  trace_id?: string | null
  save_res?: boolean | null
}

/** schemas/predict.py PredictResponse: `result` is a list of result cards, or the upstream-empty status. */
export interface PredictResponseWire {
  ok: true
  trace_id: string
  result: PredictHitWire[] | PredictUpstreamEmptyWire
}

/** schemas/predict.py PredictUpstreamEmpty — FlyB found nothing (status=upstream_empty_response). */
export interface PredictUpstreamEmptyWire {
  request_id: string | null
  total_doc_count: number
  result_count: number
  results: PredictHitWire[]
  status: string
  upstream_error: { code?: number; message?: string } | null
}

/** A thumbnail is one URL, or URLs keyed by size (large / medium / small / …). */
export type PredictThumbnailWire = string | Record<string, unknown>

/** schemas/predict.py PredictHitDetails — a FlyB result besides the card fields, values as FlyB sends them. */
export interface PredictHitDetailsWire {
  rank: number | null
  page_url: string | null
  /** FlyB HostInfo, sent today as `{ Hostname, IconUrl }` (Hostname is the site's name); a plain name or older keys are read too. */
  site: string | { Hostname?: string; IconUrl?: string; name?: string; Name?: string; host?: string; Host?: string } | null
  images: SearchHitImageWire[]
  document_info: unknown
}

/** schemas/predict.py PredictHit — the same card as a self-built hit (SearchHitWire). */
export type PredictHitWire = SearchHitBaseWire<PredictHitDetailsWire>

// -- POST /api/search/auto/* (业务搜图: 自建库整图 → 区域搜索 + 菜谱识别, 现网 Global 兜底; contract §6.6) ---

/**
 * schemas/auto_search.py AutoSearchUrlRequest — the JSON body of POST /api/search/auto/url; the
 * file route (multipart) takes the same names as form fields. The server refuses unknown fields.
 * The request does not set the similarity thresholds: the whole-image search and the region search each
 * use their own from the server's configuration (AUTO_SEARCH_CONFIG). `score_threshold` is still taken
 * for older callers (2026-12-12) but does nothing, so it is left out here.
 */
export interface AutoSearchUrlRequestWire {
  image_url: string
  scene?: string | null
  /** 1–20, default 10: the self-built top-K over the threshold, or how many results Global is asked for. */
  top_k?: number
  /** Ask 现网 Global when the whole image, region search and 菜谱识别 (those on) all have nothing; default false. */
  global_fallback?: boolean
  trace_id?: string | null
  /** The caller's device, for the logs; at most 128 characters. */
  machine_info?: string | null
}

/** schemas/auto_search.py AutoSearchFallback — what happened to the Global fallback. */
export interface AutoSearchFallbackWire {
  status: 'not_needed' | 'disabled' | 'hit' | 'empty' | 'failed'
  /** status=failed only: the error code, e.g. UPSTREAM_TIMEOUT. */
  error?: string | null
  detail?: string | null
}

/** `details` of a self-built card of 业务搜图: as POST /api/search answers, plus its heating flag. */
export interface AutoSearchSelfDetailsWire extends SearchHitDetailsWire {
  /**
   * Whether these details carry the heating information (the scene's outputs_heating). Absent
   * from older servers, which said it on the envelope.
   */
  outputs_heating?: boolean
  /**
   * Which search found it: 'full' the whole image (整图, 全局), 'region' a box of it (区域, 局部). The rest of the details are
   * the library image's own (`scenes` are the scenes it belongs to), the same whichever search found
   * it. Absent from servers before 2026-12-10, where `region` alone tells them apart.
   */
  match?: 'full' | 'region'
  /**
   * Region search only (the whole image had nothing): the GroundingDINO box of the query image
   * whose crop found this hit. Absent for whole-image hits.
   */
  region?: AutoSearchRegionWire
}

/** `details.region` of a region-search hit: the box in pixels of the query image as the server decoded it. */
export interface AutoSearchRegionWire {
  /** GroundingDINO's word for the box (AUTO_SEARCH_REGION_CONFIG.caption). */
  label: string
  /** Detection confidence, 0–1. */
  score: number
  /** [x1, y1, x2, y2]. */
  box: number[]
}

/**
 * schemas/auto_search.py AutoSearchHit — `source`, the channel the card came from, then the shared
 * card: a self-built hit (as POST /api/search answers, with `details.outputs_heating`), a Global
 * result (as POST /api/search/global/*), or 菜谱识别's one card: `tags` are the recognised dish
 * names joined with「、」, `description` is "", `original_url` and `similarity` are null, `details`
 * is {}.
 */
export type AutoSearchHitWire = (
  SearchHitBaseWire<AutoSearchSelfDetailsWire> | PredictHitWire | SearchHitBaseWire<Record<string, never>>
) & {
  /** Absent from servers older than 菜谱识别: every card then comes from the envelope's `source`. */
  source?: 'self' | 'recipe' | 'global' | null
}

/**
 * schemas/auto_search.py AutoSearchResponse. Where the results came from and whether they carry
 * heating information is on each card (`source`, `details.outputs_heating`); `items` is [] when
 * nothing was found, and `fallback.status` says why.
 */
export interface AutoSearchResponseWire {
  ok: true
  trace_id: string
  scene: string
  items: AutoSearchHitWire[]
  fallback: AutoSearchFallbackWire
  message?: string | null
  /** Older servers only: the cards summed up (self / recipe / global, empty = nothing). */
  source?: 'self' | 'recipe' | 'global' | 'empty'
  /** Older servers only: what `details.outputs_heating` of a self-built card says now. */
  outputs_heating?: boolean
}

// -- POST /api/search/batch/* (多图搜索: 自建库; contract §6.7) -------------------------------

/**
 * schemas/batch_search.py BatchSearchUrlsRequest — the JSON body of POST /api/search/batch/urls;
 * the files route (multipart) takes `files` (repeated) and the other names as form fields.
 */
export interface BatchSearchUrlsRequestWire {
  /** 1–30 image links. */
  image_urls: string[]
  scene?: string | null
  /** 1–50, default 10, per query image. */
  top_k?: number
  /** Omit/null = 0.55; 0 = no threshold; else [0.30, 1]. One for the whole batch. */
  score_threshold?: number | null
  trace_id?: string | null
}

/**
 * schemas/batch_search.py BatchSearchResult — one query image's outcome. ok=true: source / items
 * (message when nothing was found); ok=false: error / detail. The other case's fields are absent.
 */
export interface BatchSearchResultWire {
  /** Position in the request, from 0. */
  index: number
  /** The file name, or the image link. */
  input: string
  ok: boolean
  source?: 'self' | 'empty' | null
  items?: SearchHitWire[]
  message?: string | null
  /** ok=false: e.g. SEARCH_BAD_IMAGE, EMPTY_FILE, FILE_TOO_LARGE, DOWNLOAD_FAILED. */
  error?: string | null
  detail?: string | null
  /** Reading (or downloading) plus searching this image, in milliseconds. */
  elapsed_ms?: number | null
}

/** schemas/batch_search.py BatchSearchResponse. */
export interface BatchSearchResponseWire {
  ok: true
  trace_id: string
  scene: string
  outputs_heating: boolean
  top_k: number
  /** The effective threshold; 0 = none. */
  score_threshold: number
  total: number
  /** Searched (ok=true), with or without hits. */
  succeeded: number
  /** Searched and found something. */
  matched: number
  failed: number
  /** One entry per query image, in request order. */
  results: BatchSearchResultWire[]
}

// -- POST /api/categories/import, POST /api/scenes/import (配置导入; contract §6.8) -------------

/** schemas/config_import.py ImportChange. */
export interface ImportChangeWire {
  field: string
  before: string | null
  after: string | null
}

/** schemas/config_import.py ImportRow — one item created / updated / deleted, or not imported. */
export interface ImportRowWire {
  kind: 'category' | 'scene' | 'label' | 'rule'
  /** Category code; scene code; 「scene/label」; 「scene/category:code」 or 「scene/cuisine:name」. */
  key: string
  action: 'create' | 'update' | 'delete' | 'error'
  name: string | null
  scene: string | null
  /** Its place in the file, e.g. categories[0].children[2]. */
  where: string | null
  changes: ImportChangeWire[]
  error: string | null
  detail: string | null
}

/** schemas/config_import.py ImportSummary. */
export interface ImportSummaryWire {
  total: number
  create: number
  update: number
  delete: number
  unchanged: number
  error: number
  not_in_file: number
}

/** schemas/config_import.py ImportLeftover — stored, but not listed in the file. */
export interface ImportLeftoverWire {
  id: number
  code: string
  name: string | null
}

/**
 * schemas/config_import.py CategoryImportResponse / SceneImportResponse (the same report).
 * scene_sync: categories only; prune / sync_required: scenes only.
 */
export interface ImportResponseWire {
  ok: true
  /** true: a preview, nothing was written. */
  dry_run: boolean
  summary: ImportSummaryWire
  /** Items with a change or a problem (at most 1000; unchanged ones are only counted). */
  rows: ImportRowWire[]
  rows_truncated: boolean
  not_in_file: ImportLeftoverWire[]
  scene_sync?: CategorySceneSyncWire | null
  prune?: boolean
  sync_required?: boolean
}

// -- one stored image: GET / PATCH / DELETE /api/images/{id}, POST …/vector-sync ----------

/** schemas/images.py ImageEmbeddingRecord. */
export interface ImageLedgerEntryWire {
  model_id: number
  name: string
  version: string
  collection: string
  model_status: string
  synced_version: number
  embedded_at: string | null
}

/** schemas/images.py ImageDetail: the list item's fields plus what only the detail shows. */
export interface ImageDetailWire {
  id: string
  sha256: string
  original_url: string
  thumb_url: string
  width: number
  height: number
  category_id: number | null
  category: string | null
  category_code: string | null
  label_status: LabelStatusWire
  scenes: string[]
  description: string
  tags: string[]
  source_type: string
  license: string
  food_state: FoodStateWire | null
  food_processing: string | null
  food_count: number | null
  total_mass_g: number | null
  water_mass_g: number | null
  main_ingredient_mass_g: number | null
  heating_group: HeatingGroupWire | null
  payload_version: number
  created_at: string | null
  updated_at: string | null
  embeddings: ImageLedgerEntryWire[]
}

/** schemas/images.py ImageVectorState. */
export interface ImageVectorStateWire {
  status: 'synced' | 'stale' | 'missing' | 'unavailable'
  collection?: string | null
  embedding_space_id?: string | null
  exists?: boolean | null
  payload?: Record<string, unknown> | null
  expected_payload?: Record<string, unknown> | null
  payload_matches?: boolean | null
  payload_version?: number | null
  synced_version?: number | null
  embedded_at?: string | null
  detail?: string | null
}

export type VectorSyncWire = 'pushed' | 'missing' | 'not_ready' | 'failed'

/** GET /api/images/{id}. */
export interface ImageDetailResponseWire {
  ok: true
  image: ImageDetailWire
  vector: ImageVectorStateWire
}

/** PATCH /api/images/{id}: only the fields to change; null clears (label_status never null). */
export interface ImageUpdateRequestWire {
  category_id?: number | null
  label_status?: LabelStatusWire
  description?: string | null
  tags?: string[] | null
  food_state?: string | null
  food_processing?: string | null
  food_count?: number | null
  total_mass_g?: number | null
  water_mass_g?: number | null
  main_ingredient_mass_g?: number | null
}

export interface ImageUpdateResponseWire {
  ok: true
  image: ImageDetailWire
  /** The vector state after the push (as GET's vector); absent from older servers. */
  vector?: ImageVectorStateWire | null
  vector_sync: VectorSyncWire
  sync_required: boolean
}

/** POST /api/images/{id}/vector-sync. */
export interface ImageVectorSyncResponseWire {
  ok: true
  image_id: string
  payload_version: number
  /** The vector state after the push (as GET's vector); absent from older servers. */
  vector?: ImageVectorStateWire | null
  vector_sync: VectorSyncWire
  sync_required: boolean
}

/** DELETE /api/images/{id}. */
export interface ImageDeleteResponseWire {
  ok: true
  image_id: string
  deleted_at: string | null
  cleanup: 'done' | 'queued'
}

// -- task center: /api/index-tasks, /api/image-deletions (schemas/tasks.py) ----------------

/** System enum (app.core.enums.IndexTaskStatus): an index is synchronous, so only the outcome. */
export type IndexTaskStatusWire = 'succeeded' | 'failed'
/** A succeeded record's image now: still stored, or deleted since (the record stays). Derived, not a column. */
export type IndexTaskImageStateWire = 'present' | 'deleted'

/** schemas/tasks.py IndexTaskImage: the record's image as it is now. */
export interface IndexTaskImageWire {
  id: string
  thumb_url: string | null
  category_id: number | null
  category: string | null
  label_status: LabelStatusWire | null
}

/** schemas/tasks.py IndexTaskItem: one file of an index request. */
export interface IndexTaskWire {
  id: number
  filename: string
  status: IndexTaskStatusWire
  /** Kept after the image is deleted; null when the file failed. */
  image_id: string | null
  /** false: the same bytes were stored before (their annotation was kept); null when failed. */
  new_image: boolean | null
  error_code: string | null
  error_detail: string | null
  duration_ms: number | null
  trace_id: string | null
  created_at: string | null
  /** Succeeded records only (null when failed): is the image still stored? */
  image_state: IndexTaskImageStateWire | null
  /** null when the file failed, or its image was deleted since. */
  image: IndexTaskImageWire | null
}

/** GET /api/index-tasks?status=&image_state=&new_image=&page=&page_size= (newest first). */
export interface IndexTaskListResponseWire {
  ok: true
  status: IndexTaskStatusWire | null
  /** The image-state filter (succeeded records only); null: not filtered. */
  image_state: IndexTaskImageStateWire | null
  /** The new-image filter (succeeded records only): true stored a new image / false a repeat; null: not filtered. Absent from an older server. */
  new_image?: boolean | null
  page: number
  page_size: number
  /** Records matching the filter. */
  total: number
  /**
   * Every record, whatever the filter. A record is one upload, not one image. image_deleted:
   * succeeded records whose image was deleted; repeated: succeeded records of a still-stored image
   * that was stored before that upload (absent from an older server). Both are in succeeded too
   * and never overlap.
   */
  counts: Record<IndexTaskStatusWire, number> & { image_deleted: number; repeated?: number }
  items: IndexTaskWire[]
}

/** DELETE /api/index-tasks?status=&image_state= (at least one): removes what that filter lists; only records. */
export interface IndexTaskClearResponseWire {
  ok: true
  status: IndexTaskStatusWire | null
  image_state: IndexTaskImageStateWire | null
  deleted: number
}

/** DELETE /api/index-tasks/{id}: one record (never its image); deleted 0 when it was already gone. */
export interface IndexTaskDeleteResponseWire {
  ok: true
  id: number
  deleted: number
}

/** schemas/tasks.py ImageDeletionItem: deleted from the gallery, point and files not yet removed. */
export interface ImageDeletionWire {
  image_id: string
  original_url: string | null
  thumb_url: string | null
  deleted_at: string | null
}

/** GET /api/image-deletions?limit= (oldest first). */
export interface ImageDeletionListResponseWire {
  ok: true
  total: number
  items: ImageDeletionWire[]
  /** false: POST /api/image-deletions/process answers NOT_READY now. */
  cleanup_ready: boolean
}

export interface ImageDeletionFailureWire {
  image_id: string
  error: string
  detail: string
}

/** POST /api/image-deletions/process {limit?} */
export interface ImageDeletionProcessResponseWire {
  ok: true
  scanned: number
  processed: string[]
  failed: ImageDeletionFailureWire[]
  remaining: number
}

// -- model versions: /api/embedding-models (schemas/embedding_models.py) --------------------

/** building 生成向量中 / ready 可切换 / current 当前 / retired 已下线 */
export type EmbeddingModelStatusWire = 'building' | 'ready' | 'current' | 'retired'
/** configured: the EMBEDDING_CONFIG encoder; serving: the one retrieval holds; recorded: loadable from its fingerprint. */
export type EmbeddingEncoderSourceWire = 'configured' | 'serving' | 'recorded'
export type EmbeddingBuildStateWire = 'running' | 'stopping' | 'done' | 'stopped' | 'failed'
/** The version's weight files in this image: ok / missing / changed (replaced). */
export type EmbeddingWeightsStatusWire = 'ok' | 'missing' | 'changed'

export interface EmbeddingModelWire {
  id: number
  name: string
  version: string
  status: EmbeddingModelStatusWire
  collection: string
  dim: number
  distance: string
  weights_uri: string
  created_at: string | null
  activated_at: string | null
  /** Images with a vector in its collection. */
  embedded: number
  /** Images without one (0 once retired). */
  missing: number
  /** Images whose filter payload lags behind the database. */
  behind: number
  /** Points really in its collection; null when it cannot be read (or the collection is gone). */
  points: number | null
  /** Its weight files in this image; null: no files recorded, or retired. */
  weights: EmbeddingWeightsStatusWire | null
  /** SHA-256 over its weight files (names the embeddingcls-<hash> folder). */
  artifact: string | null
  /** Whether its encoder fingerprint is recorded. */
  fingerprint: boolean
  configured: boolean
  serving: boolean
  encoder: EmbeddingEncoderSourceWire | null
}

export interface EmbeddingConfiguredWire {
  loaded: boolean
  model_path: string | null
  dim: number | null
  artifact: string | null
  /** The version it is; null: not registered yet. */
  model_id: number | null
  detail: string | null
}

export interface EmbeddingRetrievalWire {
  ready: boolean
  model_id: number | null
  encoder: 'configured' | 'own' | null
  code: string | null
  detail: string | null
}

export interface EmbeddingBuildFailureWire {
  image_id: string
  code: string
  detail: string
}

export interface EmbeddingBuildWire {
  model_id: number
  state: EmbeddingBuildStateWire
  started_at: string
  finished_at: string | null
  /** Ledger rows checked against the collection's points first; repaired: of them, lost points. */
  verified: number
  repaired: number
  embedded: number
  failed: number
  gone: number
  payloads: number
  passes: number
  remaining: number | null
  error: string | null
  failures: EmbeddingBuildFailureWire[]
}

/** GET /api/embedding-models */
export interface EmbeddingModelsResponseWire {
  ok: true
  images: number
  configured: EmbeddingConfiguredWire
  retrieval: EmbeddingRetrievalWire
  build: EmbeddingBuildWire | null
  /** A switch embeds at most this many missing images itself (index requests wait meanwhile). */
  switch_catch_up_max: number
  models: EmbeddingModelWire[]
}

/** POST /api/embedding-models {name?, version?} (201) */
export interface EmbeddingModelResponseWire {
  ok: true
  model: EmbeddingModelWire
}

/** POST /api/embedding-models/{id}/activate {allow_missing?} */
export interface EmbeddingModelActivateResponseWire {
  ok: true
  model: EmbeddingModelWire
  previous_id: number | null
  switched: boolean
  /** Images the switch embedded itself while index requests waited. */
  caught_up: number
  /** Images still without a vector after the switch (allow_missing). */
  remaining: number
}

/** POST /api/embedding-models/{id}/retire */
export interface EmbeddingModelRetireResponseWire {
  ok: true
  model: EmbeddingModelWire
  dropped: boolean
  ledger_rows: number
}

/** POST /api/embedding-models/{id}/build and …/build/stop */
export interface EmbeddingBuildResponseWire {
  ok: true
  build: EmbeddingBuildWire | null
}

// -- model tools: POST /api/tools/* (schemas/tools.py; 诊断用的底层模型工具) -------------------

/**
 * POST /api/tools/segment (multipart `file`; query `output_vis`). `mask_png_base64` is a grayscale PNG
 * the size of the image: each pixel's class id (0 = background) for a multi-class model, a 0–255
 * probability for a single-channel one. `visual_png_base64` only with output_vis=true.
 */
export interface SegmentResponseWire {
  ok: true
  filename: string
  width: number
  height: number
  latency_ms: number
  mask_png_base64: string
  visual_png_base64: string | null
}

/** schemas/tools.py GdinoDetection. */
export interface GdinoDetectionWire {
  /** The caption's word(s) matched to the box; '' when no word passed text_threshold. */
  label: string
  score: number
  /** [x1, y1, x2, y2] in pixels of the image as the server decoded it, clipped to it. */
  box: number[]
}

/**
 * POST /api/tools/gdino (multipart `file`; query `text_range` (repeatable), `box_threshold`,
 * `text_threshold`). caption and the thresholds are the ones used: GROUNDINGDINO_CONFIG fills in
 * what the request left out. detections: highest score first, after NMS.
 */
export interface GdinoResponseWire {
  ok: true
  filename: string
  width: number
  height: number
  caption: string
  box_threshold: number
  text_threshold: number
  latency_ms: number
  detections: GdinoDetectionWire[]
}

/** schemas/tools.py RecipeCandidate — one dish of the recipe model's gallery close to an image. */
export interface RecipeCandidateWire {
  label: string
  /** Cosine similarity, -1–1: the dish's closest gallery feature. */
  score: number
}

/** schemas/tools.py RecipeRegion — a box 业务搜图's 菜谱识别 classifies, in the order it does. */
export interface RecipeRegionWire {
  /** GroundingDINO's word for the box. */
  label: string
  /** Detection confidence, 0–1. */
  score: number
  /** [x1, y1, x2, y2] in pixels of the image as the server decoded it: the crop that was classified. */
  box: number[]
  /** The crop's closest dishes (distinct names), best first; the first is the one 业务搜图 uses. */
  candidates: RecipeCandidateWire[]
  /** The first candidate is above `threshold` (strictly): 业务搜图 returns its name. */
  accepted: boolean
}

/**
 * POST /api/tools/recipe (multipart `file`; query `text_range` (repeatable), `box_threshold`,
 * `text_threshold`, `max_regions`, `threshold`, `top_k`). 业务搜图's 菜谱识别 laid open: the detection
 * parameters are AUTO_SEARCH_REGION_CONFIG's and the threshold RECIPE_DETECT_CONFIG's where the
 * request left them out.
 */
export interface RecipeToolResponseWire {
  ok: true
  filename: string
  width: number
  height: number
  caption: string
  box_threshold: number
  text_threshold: number
  max_regions: number
  threshold: number
  top_k: number
  /** Boxes GroundingDINO gave, before the small ones were dropped and max_regions applied. */
  detected: number
  /** Highest detection score first, at most max_regions. */
  regions: RecipeRegionWire[]
  /** What 业务搜图 returns at `threshold`: accepted names, each once, best first. */
  names: string[]
  /** The whole image's closest dishes, for comparison only: 业务搜图 classifies the boxes alone. */
  whole_image: RecipeCandidateWire[]
  latency_ms: number
  /** Of latency_ms, the recipe model's part. */
  classify_ms: number
}

// -- 模型工具 · 业务搜图: POST /api/tools/auto-search/file | /url (schemas/auto_search_trace.py) ---------

/** schemas/auto_search_trace.py AutoSearchTraceOverrides — configured values replaced for one request. */
export interface AutoSearchTraceOverridesWire {
  /** AUTO_SEARCH_CONFIG.full_score_threshold: 0 (none) or [0.30, 1]; else SEARCH_BAD_SCORE_THRESHOLD. */
  full_score_threshold?: number | null
  /** AUTO_SEARCH_CONFIG.region_score_threshold, as above. */
  region_score_threshold?: number | null
  /** AUTO_SEARCH_REGION_CONFIG.caption. */
  caption?: string | null
  /** AUTO_SEARCH_REGION_CONFIG.box_threshold. */
  box_threshold?: number | null
  /** AUTO_SEARCH_REGION_CONFIG.text_threshold. */
  text_threshold?: number | null
  /** AUTO_SEARCH_REGION_CONFIG.max_regions. */
  max_regions?: number | null
  /** RECIPE_DETECT_CONFIG.threshold. */
  recipe_threshold?: number | null
}

/**
 * The JSON body of the /url route: 业务搜图's own (unknown fields → 422) plus the overrides. The /file
 * route takes the same names as form fields next to `file`.
 */
export interface AutoSearchTraceUrlRequestWire extends AutoSearchUrlRequestWire, AutoSearchTraceOverridesWire {}

export interface TraceTimingWire {
  /** As in 业务搜图's timing log; a failed one ends with 失败. */
  name: string
  ms: number
}

/** What every step says: whether it ran, why not, and whether 业务搜图 would have used it. */
export interface TraceStepWire {
  status: 'done' | 'failed' | 'skipped'
  reason: string | null
  /** false for the later steps once the whole image had hits: 业务搜图 returns those at once. */
  used: boolean
  timing: TraceTimingWire[]
}

/** A library image close to the query (the whole image, or one box's crop). */
export interface TraceCandidateWire {
  id: string
  similarity: number
  /** duplicate / over_top_k: region search only, what the merge of the boxes did with it. */
  status: 'returned' | 'below_threshold' | 'not_found' | 'duplicate' | 'over_top_k'
  /** As POST /api/search answers; null when the database does not have the image (not_found). */
  hit: SearchHitWire | null
}

export interface TraceBoxWire extends GdinoDetectionWire {
  status: 'used' | 'too_small' | 'over_limit'
}

export interface AutoSearchTraceResponseWire {
  ok: true
  trace_id: string
  elapsed_ms: number
  timing: TraceTimingWire[]
  /** width × height as the server decoded it: the space of every box. */
  image: { source: 'file' | 'url'; name: string; bytes: number; width: number; height: number }
  /** As received; null where the request left a value out. */
  request: Required<AutoSearchTraceOverridesWire> & {
    scene: string | null
    top_k: number
    global_fallback: boolean
  }
  /** What the library is searched with, the whole image and every box alike but for the thresholds. */
  search: {
    scene: string
    scene_name: string | null
    top_k: number
    /** The whole-image search's threshold in effect for this call; 0 = none. */
    full_score_threshold: number
    /** Every box's threshold in effect for this call; 0 = none. */
    region_score_threshold: number
    /** AUTO_SEARCH_CONFIG's, what 业务搜图 itself uses; null when the section cannot be used. */
    configured_full_score_threshold: number | null
    configured_region_score_threshold: number | null
    model: string
    collection: string
    dim: number
    distance: string
    encoder: { model_path: string; input_size: number[]; interpolation: string; output_name: string }
  }
  whole_image: TraceStepWire & { results: number; candidates: TraceCandidateWire[] }
  detection: TraceStepWire & {
    /** null when nothing detects (both steps off) or the section cannot be used. */
    caption: string | null
    box_threshold: number | null
    text_threshold: number | null
    max_regions: number | null
    /** A box with a side below this many pixels is dropped. */
    min_side: number
    /** GROUNDINGDINO_CONFIG, read when the model was loaded; null when it is not loaded. */
    detector: {
      model_path: string
      short_side: number
      max_size: number
      nms_threshold: number | null
      nms_agnostic: boolean
      container_min_children: number
      container_contain_ratio: number
      container_min_coverage: number
    } | null
    /** Every box, highest confidence first; the used ones are #1, #2 … of the next two steps. */
    boxes: TraceBoxWire[]
  }
  region_search: TraceStepWire & {
    jpeg_quality: number
    results: number
    /** One per used box. */
    regions: Array<{ ok: boolean; error: string | null; detail: string | null; elapsed_ms: number; candidates: TraceCandidateWire[] }>
    /** Summed over the boxes, which run at the same time. */
    per_box_timing: TraceTimingWire[]
  }
  recipe: TraceStepWire & {
    threshold: number | null
    model_path: string | null
    labels_path: string | null
    /** One per used box. */
    regions: Array<{ candidates: RecipeCandidateWire[]; accepted: boolean }>
    names: string[]
  }
  fallback: {
    status: AutoSearchFallbackWire['status']
    error: string | null
    detail: string | null
    search_num: number
    timeout_s: number | null
    filter_enabled: boolean | null
    filter_threshold: number | null
    results: number
    timing: TraceTimingWire[]
  }
  /** What POST /api/search/auto/* answers for the same request. */
  answer: AutoSearchResponseWire
}

// -- GET /api/ping ------------------------------------------------------------------------

/** schemas/predict.py PingResponse. */
export interface PingResponseWire {
  ok: boolean
  ts: string
  timeout_s: number
  max_image_bytes: number
}

// -- /api/consistency ---------------------------------------------------------------------

/** schemas/consistency.py: one kind of difference, its total and the first 20 ids (or object keys). */
export interface ConsistencyFindingWire {
  count: number
  samples: string[]
}

export type ConsistencyCheckStateWire = 'running' | 'stopping' | 'done' | 'stopped' | 'failed'
export type ConsistencyIssueLevelWire = 'error' | 'warn' | 'info'
export type ConsistencyEncoderStatusWire = 'ok' | 'mismatch' | 'unchecked' | 'not_loaded' | 'off'

export interface ConsistencyOptionsWire {
  vectors: boolean
  files: boolean
  orphans: boolean
  content: boolean
  encoders: boolean
}

export interface ConsistencyProgressWire {
  phase: string
  done: number
  total: number | null
  label: string | null
}

export interface ConsistencyConnectionsWire {
  postgres: { ok: boolean; host: string | null; database: string | null; detail: string | null }
  /** url: the Qdrant this process is connected to (startup QDRANT_CONFIG); configured_url only when the config now says otherwise. */
  qdrant: { ok: boolean; url: string | null; configured_url: string | null; restart_required: boolean; collections: number | null; detail: string | null }
  storage: { ok: boolean; driver: string | null; bucket: string | null; endpoint_url: string | null; public_base_url: string | null; key_prefix: string | null; detail: string | null }
  serving: { model_id: number | null; label: string | null; detail: string | null }
}

export interface ConsistencyDatabaseWire {
  images: number
  pending_deletions: number
  oldest_deletion_at: string | null
  current_models: number
}

export interface ConsistencyVersionWire {
  id: number
  label: string
  status: string
  collection: string
  dim: number
  distance: string
  serving: boolean
  weights: 'ok' | 'missing' | 'changed' | null
  qdrant: { exists: boolean | null; dim: number | null; distance: string | null; points: number | null; matches: boolean | null }
  error: string | null
  scanned: number
  ledger: number
  with_vector: number
  findings: Record<'missing' | 'lost' | 'unrecorded' | 'ledger_behind' | 'stale_payload' | 'orphan_points' | 'pending_points', ConsistencyFindingWire>
  vs_current: { only_current: ConsistencyFindingWire; only_this: ConsistencyFindingWire } | null
  encoder: { status: ConsistencyEncoderStatusWire; source: 'configured' | 'serving' | null; checked: number; min_similarity: number | null; detail: string | null }
}

export interface ConsistencyFilesWire {
  skipped: string | null
  checked: number
  first_error: string | null
  listed: number | null
  referenced: number | null
  truncated: boolean
  list_error: string | null
  findings: Record<'missing_original' | 'missing_thumb' | 'unreadable' | 'content_mismatch' | 'orphan_files' | 'pending_files', ConsistencyFindingWire>
}

export interface ConsistencyIssueWire {
  level: ConsistencyIssueLevelWire
  code: string
  count: number | null
  version_id: number | null
  label: string | null
  detail: string | null
}

export interface ConsistencyReportWire {
  status: 'ok' | 'warn' | 'error'
  complete: boolean
  options: ConsistencyOptionsWire
  duration_ms: number
  connections: ConsistencyConnectionsWire
  database: ConsistencyDatabaseWire
  versions: ConsistencyVersionWire[]
  stray_collections: { name: string; model_id: number | null; label: string | null; status: string | null }[] | null
  stray_error: string | null
  files: ConsistencyFilesWire | null
  issues: ConsistencyIssueWire[]
}

export interface ConsistencyRunWire {
  state: ConsistencyCheckStateWire
  started_at: string
  finished_at: string | null
  options: ConsistencyOptionsWire
  progress: ConsistencyProgressWire
  error: string | null
  report: ConsistencyReportWire | null
}

/** GET /api/consistency, POST /api/consistency/check(/stop). */
export interface ConsistencyResponseWire {
  ok: boolean
  check: ConsistencyRunWire | null
}
