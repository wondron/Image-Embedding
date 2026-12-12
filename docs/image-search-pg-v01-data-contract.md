# 图搜图 · PostgreSQL 数据契约 v0.1（M1 草案）

> **状态**：草案 · 待 PM/总裁审（文档 only；不写业务代码、不自测、不 commit）  
> **仓**：`D:\01-code\Image-Embedding`  
> **权威设计**：《图搜图数据结构设计 v0.1》（Nov 4, 2026 · @Dady）  
> **本文件**：`docs/image-search-pg-v01-data-contract.md`  
> **相对旧 SSOT**：取代 `docs/image-search-mvp-data-contract.md` 中 **MySQL 元数据 / 单 collection / path 唯一** 方向；`score_threshold` 合法域/显式 0/错误码**沿用 MVP**；`POST /api/search` 与 batch 缺省仍 0.55；业务搜图 auto-search 的阈值由配置决定，整图、区域各用 `AUTO_SEARCH_CONFIG` 里的一个（缺省都是 0.8，2026-12-10；请求里的 `score_threshold` 只为兼容旧调用方接收，不起作用）；**FlyB 空兜底本轮 OUT OF SCOPE**（M0 总裁已拍）。  
> **编码**：UTF-8（无 BOM）
>
> **Global 接口命名更新（2026-11-13）**：现网 Global 规范入口为 `POST /api/search/global/file`（上传文件）和 `POST /api/search/global/url`（图片链接）；两者共用原有检索逻辑，参数和响应不变。前端使用新地址；旧 `/api/predict/searchImage_file`、`/api/predict/searchImage_url` 保留为兼容别名，不在 Swagger 中展示。下文带日期的历史变更记录保留当时名称。

---

## 0. 文首 ASSUMPTION（**M0 总裁已拍 · 冻结**）

| # | ASSUMPTION | 说明 |
|---|---|---|
| A1 | **`scene_labels` 纳入本轮** | 设计原文「待确认」项按建议做；一体机等场景可有自己的类别划分（**未否决 → 冻结纳入**） |
| A2 | **空库重建** | **旧 MySQL 数据清零**；以空 PG + 新 Qdrant collections + 新 S3 前缀重建；现网样图若要用须**重嵌重标** |
| A3 | **本轮不做数据迁移脚本** | MySQL→PG **OUT OF SCOPE**（无 M7 交付）；附录 M 仅作历史字段对照参考，**不**作为迁移工单 |
| A4 | **FlyB 本轮不工作** | 空结果兜底工作流 / 接口编排 **OUT OF SCOPE**；`POST /api/search` 自建空 → `source=empty`，**不**调 FlyB；旧 predict/FlyB 路径是否物理删除另刀，本契约不编排 |
| A5 | **场景 code 以 v0.1 为准** | 初始：`general` / `oven` / `range_hood` / `us_diet` / `cn_diet` / `jp_diet`。MVP 的 `normal`→应对 `general`，`device`→应对 `oven`（产品映射；实现另刀） |
| A6 | **检索拒识数字沿用 MVP（auto-search 改为配置）** | 合法域/显式 `0`/错误码沿用 MVP：`{0}∪[0.30,1]`、显式 `0` 关拒识、越界 `SEARCH_BAD_SCORE_THRESHOLD`。`POST /api/search` 与 `/api/search/batch/*` 缺省仍 **0.55**；业务搜图 `POST /api/search/auto/*` 的阈值由配置决定（2026-12-10 起；请求里的 `score_threshold` 只为兼容旧调用方接收，不起作用，2026-12-12），整图、区域各用 `AUTO_SEARCH_CONFIG` 里的一个，缺省都是 **0.8**（2026-12-03 总裁拍板的 0.8），合法域同上，见 §6.6.1 |

---

## 0.1 作废声明（必读）

**本契约明确作废**以下方向（不得再按此实现入库/元数据）：

1. 旧 SSOT **§9 · 入库/元数据优化草案**（path + OSS 双轨、按 scene 业务字段回落、统一结果卡 wire 草案等）——**已被本 pg-v01 契约取代（草案）**。
2. 相关 **ALIGNMENT-ASK** / 待拍板项中「本地 `path` + 云端 OSS `url` 双轨并存、展示优先 url、允许日后不落盘但仍保留 path 权威」的方案。
3. MVP **`images.path` UNIQUE**、**`scenes` JSON 列挂在 images 上**、**单表 `embedding_collection_meta` + 单 collection `image_embeddings`**、**point id = BIGINT images.id** 作为目标态（仅作历史对照；**不做**本轮数据迁移）。

**v0.1 目标态要点（取代上述）**：

- 元数据权威在 **PostgreSQL**；**无本地 path 列**；只存完整 **https**（`original_url` / `thumb_url`）。
- 场景可配置（`scenes` + `scene_rules` + `image_scenes` [+ `scene_labels`]）；一张图多场景。
- **每个 `embedding_models` 行对应一个 Qdrant collection**；point id = **`images.id`（uuid）**。
- 删除经 **`image_deletions`** 驱动清 Qdrant + S3。

旧文件 `docs/image-search-mvp-data-contract.md` 文首应有交叉引用一行（见本刀对旧 SSOT 的单行补丁）。

---

## 1. 总览

| 层 | 职责 | 键对齐 |
|---|---|---|
| **PostgreSQL** | 类别、图片、场景、模型注册、嵌入同步账、外部候选 | `images.id` = uuid |
| **Qdrant** | 每模型版本一个 collection；向量 + 过滤用 payload | point id = `images.id` |
| **S3** | 原图 / 缩略图 / 外部候选暂存 | 对象名含同一 `image_id`（或候选 id） |

共 **12 张表**，5 组：

| 组 | 表 |
|---|---|
| 类别 | `categories` · `category_names` · `heating_groups` |
| 图片 | `images` · `image_deletions` |
| 场景 | `scenes` · `scene_rules` · `scene_labels` · `image_scenes` |
| 模型与向量账 | `embedding_models` · `image_embeddings` |
| 外部候选 | `external_candidates` |

**扩展（PG）**：须启用 **`ltree`**（`CREATE EXTENSION IF NOT EXISTS ltree;`）。

---

## 2. 十二表字段字典（PG 类型 / 约束 / 索引）

> 类型与设计原文一致；下列补齐 **NULL / PK / FK / UNIQUE / 推荐索引** 与实现约束。Wire 字段名英文。时间一律 **`timestamptz`**。
>
> **2026-11-05 起表结构权威 = `backend/app/models/`（ORM）**，迁移 `0001` + `0002` 把库变成该结构（`alembic check` 可核对）。枚举列存 `varchar(32)`，取值见 `backend/config/param/enums.yaml`（系统枚举另有 CHECK，以 `backend/app/core/enums.py` 为准；`images.source_type`/`license` 与 `image_foods.food_state`/`food_processing` 为可编辑枚举，可经 `POST /api/enums/{name}/values` 追加，库里无 CHECK，见迁移 `0004`/`0006`）；约束/索引命名 `pk_/fk_/uq_/ck_/ix_`。本节表格与 ORM 冲突时以 ORM 为准。

### 2.1 `heating_groups`

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `id` | `integer` | NO | PK, generated identity / serial | 加热组 |
| `code` | `text` | NO | UNIQUE | 稳定编码 |
| `name` | `text` | NO | — | 展示名 |
| `description` | `text` | YES | — | 说明 |

**索引**：`UNIQUE (code)`。

---

### 2.2 `categories`

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `id` | `integer` | NO | PK, identity | 自增 |
| `code` | `text` | NO | UNIQUE | 如 `dish.pizza`；配置/规则引用 |
| `parent_id` | `integer` | YES | FK → `categories.id`；根为空 | 四根：食材、菜品、甜点烘焙、饮品 |
| `path` | `ltree` | NO | UNIQUE | ID 链如 `2.15.137`；**系统自动维护，禁止手写** |
| `cuisines` | `text[]` | NO | 默认 `'{}'` | 如 `{chinese}`；子孙沿用祖先（应用层规则） |
| `heating_group_id` | `integer` | YES | FK → `heating_groups.id` | 可挂任意节点；子孙未设则沿用最近祖先 |
| `sort_order` | `integer` | NO | 默认 `0` | 同级排序 |
| `is_active` | `boolean` | NO | 默认 `true` | 停用后不再用于标注 |
| `created_at` | `timestamptz` | NO | 默认 `now()` | |
| `updated_at` | `timestamptz` | NO | 默认 `now()` | |

**约束 / 行为**：

- 插入或移动时重算 `path`，整棵子树更新；**禁止**挂到自己的子孙下（触发器/应用校验）。
- 深度、是否叶子、所属域 **不存列**，由 `path` 推导。
- 名称不在本表 → `category_names`。

**索引**：`UNIQUE (code)`；`UNIQUE (path)`；`INDEX (parent_id)`；`INDEX (heating_group_id)`；`INDEX (is_active)`；推荐 `INDEX USING GIST (path)`（ltree 祖先/子孙查询）。

---

### 2.3 `category_names`

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `category_id` | `integer` | NO | FK → `categories.id` ON DELETE CASCADE | |
| `lang` | `text` | NO | 如 `zh`/`en`/`fr`/`ja` | |
| `name` | `text` | NO | — | |
| `kind` | `text` | NO | CHECK `kind IN ('primary','alias')` | 主名或别名 |

**约束**：每个类别每种语言 **至多一个** `kind='primary'` → `UNIQUE (category_id, lang) WHERE kind = 'primary'`（部分唯一索引）。  
**PK 建议**：`(category_id, lang, name)` 或代理 `id` + `UNIQUE (category_id, lang, name)`。  
**索引**：`INDEX (category_id)`；`INDEX (lang, name)`（按名搜可选）。

---

### 2.4 `images`

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `id` | `uuid` | NO | PK | **原图 SHA-256 的前 16 字节**；兼 S3 文件名与 Qdrant point id |
| `sha256` | `bytea` | NO | UNIQUE | 全 32 字节；校验与去重 |
| `original_url` | `text` | NO | — | 完整 https |
| `thumb_url` | `text` | NO | — | 完整 https；长边 512 WebP |
| `width` | `integer` | NO | CHECK `> 0` | 原图像素宽 |
| `height` | `integer` | NO | CHECK `> 0` | 原图像素高 |
| `source_type` | `text` | NO | 可编辑枚举，应用层按 `enums.yaml` 校验（无 CHECK，迁移 `0004`） | 初始 `crawled` / `device` / `open_dataset` / `user_upload` / `external` |
| `license` | `text` | NO | 可编辑枚举，同上 | 初始 `commercial` / `research_only` / `unknown` |
| `category_id` | `integer` | YES | FK → `categories.id` ON DELETE RESTRICT | 可标到任意层级；未标注为空 |
| `label_status` | `text` | NO | CHECK ∈ `unlabeled`/`auto`/`verified` | **未标注 ⇔ 没有类别**（库约束 `ck_images_label_matches_category`：`(label_status = 'unlabeled') = (category_id IS NULL)`）；默认 `unlabeled` |
| `description` | `text` | NO | 默认 `''` | 图片描述（迁移 `0003`）；API 侧上限 1000 字符；不进 Qdrant payload，修改不 bump `payload_version`；同图重复上传保留首次的描述 |
| `tags` | `text[]` | NO | 默认 `'{}'`；GIN 索引 `ix_images_tags_gin` | 图片标签，如 `{红薯叶,带皮}`（迁移 `0007`）；写入时去首尾空白、丢空串、去重，API 侧最多 32 个、每个最长 64 字符；不进 Qdrant payload，修改不 bump `payload_version`；同图重复上传保留首次的标签 |
| `payload_version` | `bigint` | NO | 默认 `1` | 类别/状态/所属场景变化时递增；与 Qdrant payload 同步 |
| `created_at` | `timestamptz` | NO | 默认 `now()` | |
| `updated_at` | `timestamptz` | NO | 默认 `now()` | |

**明确取消**：本地 `path`、软删 `status` 枚举挂本表（删除走 `image_deletions` + 物理删行，见 §2.5）。

**索引**：`UNIQUE (sha256)`；`INDEX (category_id)`；`INDEX (label_status)`；`INDEX (source_type)`；`INDEX (license)`；`INDEX (created_at)`（btree 反向扫描服务倒序分页）。另有 CHECK `octet_length(sha256) = 32`。

**id 生成（写死）**：

```
id = uuid_from_bytes(sha256(original_bytes)[0:16])  # RFC 4122 变体/版本位是否改写：实现须固定一种并文档化；推荐保留内容哈希字节、不强制 RFC version nibble，以免破坏去重
```

**ASSUMPTION A7**：同一字节图重复入库 → 同一 `id`/`sha256` 行；**来源只记第一次**（与设计确认记录一致）。冲突策略：`ON CONFLICT (sha256) DO NOTHING` 或返回已有 id（API 另刀）。

#### 食物标注 `image_foods`（2026-11-09 新增 · 迁移 `0006`；第 13 张表）

食物标注和 `image_embeddings` 一样单独成表：**每张图最多一行**（PK = `image_id`，FK → `images.id` ON DELETE CASCADE），**整行与每个字段都非必填**，没有标注的图没有这一行（读时按 NULL）。原 `images.food_state` 迁入本表；同图重复上传保留首次的标注。

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `image_id` | `uuid` | NO | PK；FK → `images.id` ON DELETE CASCADE | |
| `food_state` | `varchar(32)` | YES | 可编辑枚举（无 CHECK） | 食物状态，初始 `raw`/`cooked`/`frozen`（生/熟/冷冻）；**唯一进 Qdrant payload 的字段**，修改 bump `images.payload_version` |
| `food_processing` | `varchar(32)` | YES | 可编辑枚举（无 CHECK） | 加工状态，初始 `sliced`/`chunked`/`whole`/`shredded`（切片/切块/整个/切丝） |
| `food_count` | `integer` | YES | CHECK `> 0` | 食物个数 |
| `total_mass_g` | `integer` | YES | CHECK `> 0` | 总质量（克） |
| `water_mass_g` | `integer` | YES | CHECK `>= 0` | 含水质量（克），可以为 0 |
| `main_ingredient_mass_g` | `integer` | YES | CHECK `> 0` | 主食材质量（克） |
| `updated_at` | `timestamptz` | NO | 默认 `now()` | |

除 `food_state` 外不进 Qdrant payload，修改不 bump `payload_version`。共用规则见 `backend/app/core/rules/food_fields.py`。

---

### 2.5 `image_deletions`

剔除任务写入本表；清理 worker 删 Qdrant 点 + S3 对象；处理完再删本行。

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `image_id` | `uuid` | NO | PK | 被删图片（原 `images.id`） |
| `original_url` | `text` | NO | — | 待清 S3 |
| `thumb_url` | `text` | NO | — | 待清 S3 |
| `deleted_at` | `timestamptz` | NO | 默认 `now()` | |

**索引**：`INDEX (deleted_at)`（清理队列扫描）。

**流程（契约层）**：事务内从 `images`（及依赖行）删除 → 插入 `image_deletions` → 异步清外部存储 → 删本行。失败可重试（本行仍在）。

---

### 2.6 `scenes`

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `id` | `integer` | NO | PK, identity | |
| `code` | `text` | NO | UNIQUE | 写入 Qdrant payload，如 `general`、`oven` |
| `name` | `text` | NO | — | 如 通用、一体机 |
| `description` | `text` | YES | — | |
| `include_all` | `boolean` | NO | 默认 `false` | 通用场景为 `true`（含全部图片） |
| `outputs_heating` | `boolean` | NO | 默认 `false` | 一体机为 `true`：结果另带加热组与食物状态 |
| `is_active` | `boolean` | NO | 默认 `true` | 停用后不再分配新图片 |
| `created_at` | `timestamptz` | NO | 默认 `now()` | |

**初始场景（种子数据 · 契约要求）**：

| name | code | 分配方式 |
|---|---|---|
| 通用（日常） | `general` | `include_all=true` |
| 一体机 | `oven` | 按类别规则 + `scene_labels`；`outputs_heating=true` |
| 抽油烟机 | `range_hood` | 待配置 |
| 美国饮食 | `us_diet` | 菜系含 `american` |
| 中国饮食 | `cn_diet` | 菜系含 `chinese` |
| 日本饮食 | `jp_diet` | 菜系含 `japanese` |

---

### 2.7 `scene_labels`（ASSUMPTION A1：本轮纳入）

场景自有类别（如一体机）；经 `scene_rules.label_id` 与通用类别对应。

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `id` | `integer` | NO | PK, identity | |
| `scene_id` | `integer` | NO | FK → `scenes.id` | |
| `code` | `text` | NO | — | 场景内唯一，如 `steak` |
| `name` | `text` | NO | — | 如 牛排 |
| `sort_order` | `integer` | NO | 默认 `0` | |
| `is_active` | `boolean` | NO | 默认 `true` | |

**约束**：`UNIQUE (scene_id, code)`。  
**索引**：`INDEX (scene_id)`。

无自有类别的场景：检索结果直接给通用 `category_id` / 名称。

---

### 2.8 `scene_rules`

每条规则在「按类别 / 按菜系」二选一：`category_id` 与 `cuisine` **只填一个**。

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `id` | `integer` | NO | PK, identity | |
| `scene_id` | `integer` | NO | FK → `scenes.id` | |
| `category_id` | `integer` | YES | FK → `categories.id` | 该类及其所有子孙 |
| `cuisine` | `text` | YES | — | 菜系包含它的类别 |
| `label_id` | `integer` | YES | FK → `scene_labels.id` | 映射到场景自有类别；可空 |

**CHECK**：`(category_id IS NOT NULL AND cuisine IS NULL) OR (category_id IS NULL AND cuisine IS NOT NULL)`。  
一个场景多条规则：**满足任意一条**即候选属于该场景。多规则覆盖同一图且带 `label_id` 时：取 **类别最具体**（path 最深）的那条。  
**索引**：`INDEX (scene_id)`；`INDEX (category_id)`；`INDEX (cuisine)`。

---

### 2.9 `image_scenes`

人工优先于规则；删掉人工记录则恢复按规则分配。

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `image_id` | `uuid` | NO | FK → `images.id` ON DELETE CASCADE | |
| `scene_id` | `integer` | NO | FK → `scenes.id` ON DELETE CASCADE | |
| `origin` | `text` | NO | CHECK ∈ `rule`/`manual` | |
| `is_member` | `boolean` | NO | 默认 `true`；CHECK `is_member OR origin = 'manual'` | 人工排除时为 `false`（只有人工行能排除） |
| `updated_at` | `timestamptz` | NO | 默认 `now()` | |

**PK**：`(image_id, scene_id)`。  
**语义**：有效成员 = 规则推导结果，再被本表 `origin='manual'` 行覆盖（含排除）。**物化策略：写时展开**（`recompute_image_scenes`）。**`include_all` 场景（`general`）启用时包含全部图片，不在本表写记录，也不接受人工覆盖**（迁移 `0002` 删除了这类行）。Qdrant payload `scenes` = 启用的 include_all 场景 ∪ 本表成员，必须与「有效成员」一致，并在变更时 bump `images.payload_version`。部分索引 `ix_image_scenes_scene_member (scene_id) WHERE is_member`。

---

### 2.10 `embedding_models`

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `id` | `integer` | NO | PK, identity | |
| `name` | `text` | NO | — | 如 `dinov3_vith16plus_lora` |
| `version` | `text` | NO | — | 与 name 组合唯一 |
| `dim` | `integer` | NO | — | 如 1024 |
| `distance` | `text` | NO | CHECK ∈ `cosine`/`dot`/`euclid` | |
| `input_size` | `integer` | NO | — | 如 336 |
| `preprocess` | `jsonb` | NO | 默认 `'{}'` | 均值方差、缩放等 |
| `weights_uri` | `text` | NO | — | 权重位置（含 LoRA） |
| `collection` | `text` | NO | UNIQUE | 对应 Qdrant collection 名 |
| `status` | `text` | NO | CHECK ∈ `building`/`ready`/`current`/`retired` | **同一时间只有一个 `current`** |
| `created_at` | `timestamptz` | NO | 默认 `now()` | |
| `activated_at` | `timestamptz` | YES | — | 切为 current 的时间 |
| `fingerprint` | `jsonb` | YES | — | 编码器指纹 `{spec, probe}`（2026-11-12 · 迁移 `0009`）：写这个 collection 的编码器的预处理、权重位置，以及它对固定测试图的向量；为空表示还没记录（0009 之前登记的，启动时核对后记录）。规则见 §6.5 |

**约束**：`UNIQUE (name, version)`；`UNIQUE (collection)`；部分唯一 `UNIQUE (status) WHERE status = 'current'`（或等价应用门禁）。  
**切换**：新版本补齐 → `ready` → `current`；旧 `current` → `ready`；回滚即旧版再设 `current`。2026-11-12 起由 `/api/embedding-models` 完成（登记 → 后台生成向量 → 切换 / 回滚 → 下线），见 §6.5。

**相对 MVP**：取代 `embedding_collection_meta` 单行 + 配置里写死单 collection；`embedding_space_id` 语义由 **`(name, version, dim, preprocess, weights_uri/fingerprint)`** 表达——不另增 `embedding_space_id` 列：哪个编码器写的由 `fingerprint` 判断，接口里的 `embedding_space_id` 仍是 `name:version`。

---

### 2.11 `image_embeddings`

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `model_id` | `integer` | NO | FK → `embedding_models.id` | |
| `image_id` | `uuid` | NO | FK → `images.id` ON DELETE CASCADE | |
| `synced_version` | `bigint` | NO | — | 写入 Qdrant 时的 `images.payload_version` |
| `embedded_at` | `timestamptz` | NO | 默认 `now()` | |

**PK**：`(model_id, image_id)`。  
**同步规则**：若 `synced_version <> images.payload_version` → 须重推该点 payload（向量可不变）。缺行 → 须（重新）embed + upsert 点。

**后台对账**（2026-11-11，`app/services/retrieval/reconcile.py`）：API 进程按 `RECONCILE_CONFIG`（默认开启；每 `interval_seconds`=300 秒一轮，首轮在启动 `initial_delay_seconds`=30 秒后）在后台执行上面的规则：① 当前模型下记账落后（有记账行且 `synced_version < payload_version`）的图片补推 payload，每轮至多 `max_payloads`（2000）张，按 id 从上一轮停下的位置接着走、走完一圈再从头，一直推不上的（点已不在 collection，要重新生成向量）不会挡住其他图片；② 清理删除队列 `image_deletions`（§2.5），每轮至多 `max_deletions`（200）条，某批一条也没清掉就停（最早的几条一直失败，留给下一轮）。缺记账行的（当前模型下没有向量）推 payload 补不上，不在此列。多进程靠 PG 会话级咨询锁互斥，拿不到锁的进程跳过这一轮；停服时进行中的一轮在下一批之前结束。不开 API 或关掉后台对账时，用 `python -m app.workers.reconcile`（cron，或 `--loop`）。

---

### 2.12 `external_candidates`

外部图搜结果先入本表人工审核，**不写 Qdrant**；通过后以 `source_type='external'` 普通图片入库。

| 字段 | 类型 | Null | 约束 | 说明 |
|---|---|---|---|---|
| `id` | `uuid` | NO | PK | 候选 id（建议随机 uuid，非内容哈希） |
| `provider` | `text` | NO | — | 外部服务名 |
| `source_url` | `text` | NO | — | 结果原链接 |
| `staged_url` | `text` | NO | — | S3 `staging/` 完整 https |
| `external_label` | `text` | YES | — | 外部标签文字 |
| `query_ref` | `text` | YES | — | 触发查询引用（请求 ID 等） |
| `review_status` | `text` | NO | CHECK ∈ `pending`/`accepted`/`rejected`；默认 `pending` | |
| `reviewed_at` | `timestamptz` | YES | — | 待审为空 |
| `image_id` | `uuid` | YES | FK → `images.id` | 入库后回填 |
| `created_at` | `timestamptz` | NO | 默认 `now()` | |

**约束**：`UNIQUE (provider, source_url)`。  
**索引**：`INDEX (review_status, created_at)`。

---

### 2.13 DDL 草案骨架（非可执行定稿 · 供后端对照）

```sql
CREATE EXTENSION IF NOT EXISTS ltree;

-- heating_groups, categories, category_names,
-- images, image_deletions,
-- scenes, scene_labels, scene_rules, image_scenes,
-- embedding_models, image_embeddings,
-- external_candidates
-- （字段与 §2.1–2.12 一致；触发器：categories.path 维护、current 模型唯一等 → 实现刀）
```

完整可跑 DDL **不在 M1 契约必交**；后端落地时以本字典为准出 migration。

**已落地（2026-11-05）**：`backend/app/models/`（ORM，SSOT）+ `backend/alembic/versions/` `0001`（建表 + ltree + path 触发器 + 场景种子）/ `0002`（对齐 ORM：命名、ON DELETE、CHECK、默认值、索引、注释）。

---

## 3. 与现网 MVP SSOT 差量表

| 维度 | MVP SSOT（现网目标态） | PG v0.1（本契约） |
|---|---|---|
| 元数据库 | MySQL InnoDB | **PostgreSQL** + `ltree` |
| 图片主键 | `BIGINT UNSIGNED` 自增 | **`uuid`** = SHA-256 前 16 字节 |
| 去重 | `path` UNIQUE（前缀 768） | **`sha256` UNIQUE**；无 path |
| 文件定位 | `path` + 可选 `url` | **仅** `original_url` / `thumb_url`（完整 https） |
| 软删 | `status active/deleted` | **`image_deletions` + 删行**；清 Qdrant/S3 |
| 场景存储 | `images.scenes` JSON 数组 | **`scenes` 登记表 + `image_scenes` + 规则** |
| 场景取值 | 登记 `normal`/`device` | **`general`/`oven`/…**（可配置加行） |
| 类别 | `images.category` VARCHAR | **`categories` 树 + 多语言名 + heating** |
| 向量注册 | `embedding_collection_meta` + 配置单 collection | **`embedding_models` 一行一 collection** |
| Qdrant collection | 固定 `image_embeddings` | **`embedding_models.collection`**（current 模型） |
| Point id | = BIGINT `images.id` | = **uuid `images.id`** |
| Payload | MVP 几乎不落业务 payload（权威 MySQL） | **`category_id`/`scenes`/`food_state`/`label_status` + 索引** |
| 外部图 | FlyB 同步进结果；无候选表 | **`external_candidates` 审核后入库**；**FlyB 检索兜底本轮不做** |
| 入库优化 §9 | path+OSS 双轨草案 | **作废**，见 §0.1 |

---

## 4. Qdrant

### 4.1 Collection

| 项 | 约定 |
|---|---|
| 数量 | **每个 `embedding_models` 行一个** collection |
| 名称 | `embedding_models.collection`（如 `food_dinov3h_v1`） |
| 向量 | 命名向量 **`global`**；`size`=`dim`；距离映射：`cosine`→Cosine，`dot`→Dot，`euclid`→Euclid |
| 点 ID | **`images.id`（uuid）** |
| V2 patch | 以后新 collection 再加；本契约不建 |

### 4.2 Payload（过滤权威副本；元数据权威仍在 PG）

| 字段 | 类型（Qdrant） | 来源 |
|---|---|---|
| `category_id` | integer（可 null） | `images.category_id` |
| `scenes` | string[] | 有效场景 **code** 列表（非 id） |
| `food_state` | keyword / string（可 null） | `image_foods.food_state`（2026-11-09 起；无标注行时为 null） |
| `label_status` | keyword | `images.label_status` |

**Payload 索引**：

- `scenes` → **keyword**
- `label_status` → **keyword**
- `category_id` → **integer**

### 4.3 检索时（与设计一致）

1. API 传入场景 **code**（如 `oven`）。
2. 只在 `scenes` 含该 code 的点中搜 top-k（`include_all` 场景的成员集合由规则/账表保证写入 payload）。
3. 若场景有 `scene_labels`：将命中图的通用类别映射为场景类别再投票；否则按通用类别投票。
4. `outputs_heating=true` 时结果另带加热组与 `food_state`。

### 4.4 与 `image_embeddings` / `payload_version`

- Upsert 点成功后写/更新 `image_embeddings (model_id, image_id, synced_version=images.payload_version)`。
- 元数据变 → `payload_version++` → worker 重推 payload。
- 删图 → 各 collection 删同 uuid 点（由 `image_deletions` 驱动）：2026-11-12 起清理当前版本和所有 `building` / `ready` 版本的 collection（§6.5），`retired` 的 collection 已删除。

---

## 5. S3 路径约定

数据库只存 **完整 https**；对象键 **不** 含场景/类别（改标签不搬文件）。

下表是相对键（无对象键前缀时的完整对象键；有前缀时为后缀）。扩展名、id 规则不因前缀改变。

| 对象键（相对） | 内容 | 落库字段 |
|---|---|---|
| `original/{shard}/{image_id}.{ext}` | 原图 | `images.original_url` |
| `thumb/{shard}/{image_id}.webp` | 缩略图，长边 512 | `images.thumb_url` |
| `staging/{candidate_id}.{ext}` | 外部候选暂存 | `external_candidates.staged_url` |

**分片目录 `{shard}`**（2026-11-15）：原图 SHA-256 的前 2 位十六进制字符（小写，`00`–`ff` 共 256 个目录），避免单目录堆积。按 A7，`image_id` 即 SHA-256 前 16 字节，所以 `{shard}` 也就是 `image_id` 的前 2 个字符，原图和缩略图落在同一目录，例如 `original/a3/{image_id}.jpg`、`thumb/a3/{image_id}.webp`。`staging` 不分片：`candidate_id` 是随机 uuid，不是内容哈希。

**可选对象键前缀 `key_prefix`**（本刀实施规范 · 本地已实现，待独立验收，非「总裁已拍」细字）：`IMAGE_STORAGE_CONFIG` 顶层可选字符串，与 `bucket` / `public_base_url` 同层。省略、`null`、空串或规范化后为空则不上前缀，键即上表，行为与现网一致。非空时去首尾空白与斜杠、把反斜杠/全角斜杠换成 `/` 并压缩重复斜杠，作为所有 `original` / `thumb` / `staging` 键的前缀，例如 `ImageEmbedding/original/{shard}/{image_id}.jpg`。规范化拒绝 `.` / `..` 段、段名恰好为 `original`/`thumb`/`staging`、中间空白与非法字符、以及过长值（实施默认 128，报错不裁剪）；允许多级目录；以 `/` 开头只去掉首斜杠，不当文件系统绝对路径。大小写保持原样。不要把桶名、账号或密钥写进默认值。

**ASSUMPTION A8**：bucket/CDN 前缀由部署配置拼进完整 URL；契约不绑死域名。  
此处「bucket/CDN 前缀」指 `public_base_url`（桶或 CDN 的 URL 根），**不是**对象键前缀。公开 URL 为 `public_base_url.rstrip("/") + "/" + key.lstrip("/")`，其中 `key` 已是可能带 `key_prefix` 的对象键。同一前缀不要既写进 `public_base_url` 又写进 `key_prefix`，否则 URL 路径会加倍。真传 OSS/S3 SDK、凭证与生命周期 **另刀**（本契约只定键与字段）。

已落盘对象与已入库的 `original_url` / `thumb_url` / `staged_url` **不迁移**；`key_prefix` 与分片目录只影响新写入键（分片之前的图仍在 `original/{image_id}.{ext}`）。读取、删除、reembed 走存库 URL（或已记录的键），不得用当前前缀或分片回推旧键。前端只消费接口已有完整 URL，不拼对象键，不加签名 URL。

同一张图（同字节、同 id）在键规则变化前后的键不同，因此：① 重复上传先写了新键，库里那行保留首次 URL；两者相对键不同时，本次写的新键副本不被任何行引用，提交后尽力删除（失败只记日志，不影响入库结果）。② 删图清理时这张图已被重新入库：向量点和新行引用的文件保留，队列里相对键与新行不同的旧文件照删。「相对键」从 URL 路径里最后一个 `original` / `thumb` / `staging` 段取起（`key_prefix` 不得含这些段，URL 根在它之前）；取不到或相同则按可能是同一对象处理，一律不删。

---

## 6. API 差量提纲（资源边界 · 细路径多标 TBD）

> 前缀仍建议 `/api/...`。下列为相对 MVP 的资源边界；细 path/body **TBD**，实现前须回写本契约一小节。

| 资源 | MVP | PG v0.1 差量 |
|---|---|---|
| **Index** `POST /api/index` | 本地 path 入库、scenes JSON、BIGINT id | 收字节或可拉 URL → 算 sha256/uuid → 写 S3 → 写 `images` → embed → upsert **current** collection；场景经规则/`image_scenes`；**无 path**。**2026-11-11**：multipart / JSON 另可传 `label_status`（`auto`/`verified`，要有类别）、`source_type`、`license`（取值见 `/api/enums`，不传为 `user_upload` / `unknown`）；`indexed[].created` 为 `false` 表示相同图片此前已入库、沿用首次的标注 |
| **Search** `POST /api/search` | `scene` 默认 `normal`；拒识；仅 normal 空→FlyB | `scene` 改为默认 **`general`**（A5）；按 payload `scenes` 过滤；场景标签投票；`outputs_heating` 附加字段；**`score_threshold` 沿用 MVP（A6）**；自建空 → **`source=empty`**；**FlyB 编排 OUT OF SCOPE（A4 / M0）** |
| **业务搜图** `POST /api/search/auto/file`、`POST /api/search/auto/url`（**2026-11-13 新增**） | 无 | 给业务方的统一入口：自建库优先，自建库没有达到阈值的结果且请求 `global_fallback=true` 时用现网 Global 兜底；`top_k`（1–20）对两个通道都生效；结果卡同 §6.1.1，`source` 为 `self` / `global` / `empty`，`fallback.status` 说明兜底情况；Global 失败不让请求失败。原 `/api/search`、`/api/search/global/*` 不变。**2026-11-16**：配置 `RECIPE_DETECT_CONFIG.enabled` 开启时并行调用菜谱识别，菜名作为一条 `source=recipe` 的结果卡并入 `items`，`source` 增加 `recipe`，每条结果卡带自己的 `source`。**同日响应格式调整**：顶层不再有 `source`、`outputs_heating`，来源只在每条结果卡的 `source`（`self` / `recipe` / `global`）上，自建库结果卡的 `details.outputs_heating` 说明是否带加热信息。**2026-11-19**：先用整图查自建库，有结果直接返回（不再附菜谱识别的结果卡）；同时启动区域搜索（GroundingDINO 检测 → 按框裁剪 → 逐个区域查自建库，`AUTO_SEARCH_REGION_CONFIG`），整图没有结果时返回区域搜索的结果和菜谱识别的结果卡。**2026-12-10**：阈值改由配置决定，请求里的 `score_threshold` 不起作用（2026-12-12 起为兼容旧调用方仍然接收），整图和区域搜索各用 `AUTO_SEARCH_CONFIG` 里的一个阈值（缺省都是 0.8）；自建库结果卡的 `details.match` 标明是整图（`full`）还是区域（`region`）搜到的。见 §6.6 |
| **业务搜图排查** `POST /api/tools/auto-search/file`、`POST /api/tools/auto-search/url`（**2026-12-02 新增**） | 无 | 给算法和开发用，不给业务方：按业务搜图跑一次，返回每一步用的参数和结果（没过阈值的图、没用上的检测框和原因），`answer` 和业务搜图的响应一样；可以只为这一次换整图、区域两个相似度阈值和检测参数、菜谱阈值。只读。前端「模型工具 · 业务搜图」，跑完可以拖动两个相似度阈值直接看结果怎么变。见 §6.6.9 |
| **按地址入库** `POST /api/index/url`（**2026-11-27 新增**） | 无 | 现网搜索结果直接入库：同一张图的地址（原图在前，缩略图从大到小）按顺序下载，第一张取到的默认存成 JPEG 再普通入库，`source_type` 默认 `external`；都取不到时 `INDEX_SOURCE_UNAVAILABLE` 502。见 §6.10 |
| **多图搜索** `POST /api/search/batch/files`、`POST /api/search/batch/urls`（**2026-11-15 新增**） | 无 | 一次请求 1–30 张查询图，每张各自查自建库（服务端同时处理最多 5 张），整批共用 `scene`、`top_k`（1–50）、`score_threshold`；`results[]` 每张图一项（顺序同请求）：`ok=true` 时是它的结果卡（同 `POST /api/search`），`ok=false` 时是这张图的错误码和说明，不影响其他图片；共用参数不合法、或所有图片都因同一个服务故障失败时整个请求失败。不调用 Global。见 §6.7 |
| **配置导入** `POST /api/categories/import`、`POST /api/scenes/import`（**2026-11-15 新增**） | 无 | 上传类别树 / 场景配置文件（页面下载的 JSON，或 `GET /api/categories`、`GET /api/scenes` 的响应体，可编辑、可只留要改的部分）：按编码 upsert，逐项走现有管理用例；`dry_run` 默认 `true` 只预览，`false` 才写入；类别不移动、不改编码、不删除；场景 `prune=true` 时删除文件里没列出的规则和场景类别，场景本身不删；响应是逐项报告（`summary` + `rows` + `not_in_file`）。见 §6.8 |
| **List** `GET /api/images` | 分页、scene、title/category、仅 active | 无 soft-status：未删即在库；scene 成员过滤；返回 `original_url`/`thumb_url`、类别树字段、场景 codes；category 改 ID/code。**2026-11-11**：新增 `category_id`（正整数，这个类别及其所有下级类别，ltree 子树；未标注的图片不匹配）和 `label_status`（`unlabeled`/`auto`/`verified`，非法值 422）筛选；原 `category`（编码 / 名称 / ID，只匹配一个类别）保留 |
| **单图** `/api/images/{image_id}`（**已落地 2026-11-11**） | 无 | `GET` 详情（全部字段 + 向量写入记录 + 当前 collection 里的向量状态 `synced`/`stale`/`missing`/`unavailable`）、`PATCH` 改类别 / 标注状态 / 描述 / 标签 / 食物标注（提交后推 payload）、`POST …/vector-sync` 重推这张图的 payload、`DELETE` 删除、`GET …/file` 读回存储里的缩略图或原图。见 §6.3。新错误码 `IMAGE_NOT_FOUND` 404 |
| **类别** `/api/categories`（**已落地 2026-11-10**） | 无独立 API | `GET /api/categories` 返回整棵树（不分页）`{ ok, categories: CategoryItem[], heating_groups: [{id, code, name}], root_codes: string[] }`，节点按「父在子前、同级 `sort_order`、`id`」排好；`POST /api/categories`（201）新建；`PATCH /api/categories/{id}` 只改请求里给了的字段（`parent_id` 换父节点，整棵子树一起移动，并按新父级编码与当前节点最后一段递归更新所有后代编码，`null` 移到根；只改 `code` 时也递归更新后代编码；写入前统一检查大小写冲突和长度，失败整体回滚；`names` 给了就整体替换；`heating_group_id: null` 清空）；`DELETE /api/categories/{id}` 返回 `{ ok, deleted: {id, code} }`。`CategoryItem` = `{ id, code, parent_id, path, name, names: [{lang, name, kind}], cuisines, heating_group, sort_order, is_active, image_count, scene_rule_count, created_at, updated_at }`（`name` 是中文主名；`cuisines` / `heating_group` 是节点自己设的，不含沿用祖先的）。规则：`code` 匹配 `^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$`，保留大小写、按 `lower(code)` 全局唯一（迁移 `20261113_0010` 新增唯一表达式索引，历史冲突须手动处理），同一节点仅修改大小写允许；根节点只能用六个域的编码（ingredient / dish / dessert / beverage / mixed / other；新建、移到根、给根改编码时校验），新增或移到根层级时在目录写锁内检查根节点总数最多六个（含停用和旧根节点）；`names` 必须含中文（`zh`）主名，每种语言至多一个主名；不能移到自己或子孙下面；还有子类别、图片或场景规则引用时不能删除（场景规则不再被级联悄悄删掉）。错误码 `CATEGORY_NOT_FOUND` 404、`CATEGORY_CODE_EXISTS` 409、`CATEGORY_IN_USE` 409、`CATEGORY_POSTGRES_FAILED` 502、`VALIDATION_ERROR` 422。成功体不带 `trace_id`（在响应头 `X-Trace-Id`）。字段和上限见 `backend/app/schemas/categories.py`、`backend/app/core/category_rules.py`。加热组只随列表只读返回，管理仍 **TBD**。**2026-11-11 起**移动类别（`parent_id` 变化）或改菜系（集合有变化）时，同一事务里重算标在该节点及其子孙上的图片的 `image_scenes`，有效场景集合变化的图片 `payload_version` +1；提交后检索栈可用时把这些图片的 payload 推到当前 collection（一次请求至多 2000 张，分批），结果在 `PATCH` 成功体的 `scene_sync`：`{ images, changed, pushed, pending, vector_sync: pushed\|partial\|not_ready\|failed, sync_required }`，其余修改为 `null`；推送失败不影响 200，没推上的由后台对账补上（§2.11 同步规则下的「后台对账」） |
| **场景** | 写死登记 | `scenes` / `scene_rules` / `scene_labels` 管理（`/api/scenes`，字段见 `backend/app/schemas/scenes.py`）；图片成员人工覆盖三接口见 §6.2（本地实现，待独立验收）。**2026-11-10 链路优化**：配置写接口的成功体除 `scene`（删除时 `deleted`）外另带 `sync_required: boolean`——`true` 表示改动要经 `POST /api/scenes/sync` 才作用到已入库图片（规则增删、规则换目标、场景 `is_active` / `include_all` 实际变化、新建启用的 `include_all` 场景、删除有成员的场景），`false` 表示已生效（场景类别、名称、描述、`outputs_heating`、只改规则映射的类别，均在请求时读取）。`PATCH /api/scenes/{id}/rules/{rule_id}` 现可原地换目标：给 `category_id` 或 `cuisine`（恰好一个非空，另一个清空）即替换，单事务、规则 id 不变；与本场景其他规则重复 `SCENE_RULE_EXISTS` 409；按菜系的规则不能带 `label_id`（换成菜系时同请求传 `label_id: null`，否则 422）。不再需要「删旧建新」两次请求 |
| **审核候选** | 无 | `external_candidates` list/accept/reject；accept → 入库流水线 |
| **模型**（**已落地 2026-11-12**） | 配置 + meta 表 | `embedding_models` 状态机 + 编码器指纹；`/api/embedding-models` 登记 / 后台生成向量（进度、停止、续做）/ 切换（回滚）/ 下线；启动按指纹配对编码器与 collection。见 §6.5。新错误码 `EMBEDDING_MODEL_NOT_FOUND` 404、`EMBEDDING_MODEL_EXISTS` / `EMBEDDING_MODEL_STATE` / `EMBEDDING_MODEL_INCOMPLETE` / `EMBEDDING_ENCODER_UNAVAILABLE` / `EMBEDDING_BUILD_RUNNING` 409、`EMBEDDING_MODEL_MISMATCH` 503 |
| **删除** | 软删 status | `DELETE /api/images/{image_id}`（**已落地 2026-11-11**，§6.3）→ `image_deletions` 流水线；检索栈可用时同一请求里清掉当前 collection 的点和两个文件 |
| **Health** | 聚合 Qdrant+MySQL | 改探 PG + Qdrant(current collection) +（可选）S3；回报 current model/collection |
| **枚举** `/api/enums`（**已落地 2026-11-09**） | 写死在代码 | `GET /api/enums`、`GET /api/enums/{name}` 返回取值 + 中文名 + `editable`；`POST /api/enums/{name}/values` `{value, label, description?}` 给可编辑枚举追加取值（201，返回整个枚举），写回 `backend/config/param/enums.yaml`。错误码 `ENUM_NOT_FOUND` 404、`ENUM_NOT_EDITABLE` 403（系统枚举）、`ENUM_VALUE_EXISTS` 409、`ENUM_FILE_INVALID` 503、`VALIDATION_ERROR` 422。字段见 `backend/app/schemas/enums.py` |

**结果卡形状**：旧 SSOT §9 统一 wire **仍作废**（见 §0.1）。前后端统一 wire 见 **§6.1（已拍 2026-11-05 · 一刀切；2026-11-08 更正 `description` 允许、`heating_group` 为对象；2026-11-12 更正：自建 hit 与 FlyB 结果同为一张结果卡，见 §6.1.1）**；实现须按已拍定案改 BE hit/list 与 FE 适配层。

**错误码**：MVP 已定码能复用的复用（如 `SEARCH_BAD_SCORE_THRESHOLD`）；uuid/sha 冲突、未知 scene code、无 current 模型等 **TBD 补表**。

**成功响应（2026-11-06 起）**：每个 JSON 响应体带 `ok`；predict / 检索的响应体同时带 `trace_id`（与响应头 `X-Trace-Id` 一致，客户端未传时由服务端生成）。Index 结果字段与 List 对齐：`filename` 取代 `title`，去掉 `qdrant_point_id`；失败项为 `{filename, error, detail}`。字段定义见 `backend/app/schemas/`。

**错误响应（2026-11-06 起全部接口统一）**：`{"ok": false, "error": "<CODE>", "detail": "<说明>", "trace_id": "<id>"}`，请求参数校验失败另带 `errors`（字段级列表）；响应头 `X-Trace-Id` 与 `trace_id` 相同（客户端可用请求头 `X-Trace-Id` 指定）。通用码：`VALIDATION_ERROR` 422、`NOT_READY` 503、`EMPTY_FILE` 400、`FILE_TOO_LARGE` 413、`UNSUPPORTED_MEDIA_TYPE` 415、`INVALID_URL` 422、`FORBIDDEN_HOST` 403、`DOWNLOAD_FAILED` 502（或上游状态码）、`DOWNLOAD_TIMEOUT` 504、`UPSTREAM_ERROR` 502、`UPSTREAM_TIMEOUT` 504、`INTERNAL_ERROR` 500（不回传异常原文）；检索专用码见 `backend/app/services/retrieval/errors.py`，定义见 `backend/app/core/errors.py`。

---

---

## 6.1 前后端 Wire / 结果卡（**已拍 · 2026-11-05 · 一刀切**；**2026-11-08 更正**）

> **状态**：**已拍 · 2026-11-05 · 一刀切**（P1–P12）。**2026-11-08 总裁拍更正**（以 `backend/app/schemas/retrieval.py` 为准）：`description` 允许（更正 P6）；`heating_group` 改为对象 `{id, code, name}`（更正 W2）。**2026-11-12 更正（结果卡统一）**：自建检索 hit 与 FlyB 结果（`POST /api/predict/searchImage_*`）改为同一张结果卡——顶层只有 `tags` / `description` / `original_url` / `similarity`，其余字段一律放进 `details`；Search hit 的 `tags` 改为字符串（更正 P1 缩略图位置、P7、`tags` 类型）。以 `backend/app/schemas/search_hit.py` 为准，见 §6.1.1。  
> **本刀交付**：补齐 §6「细字段 TBD（FE 对齐刀）」——只定 **HTTP JSON wire**（snake_case），不复活旧 §9，不写业务代码。  
> **摸底基线（2026-11-05 本机核实）**：  
> - BE Search hit（`application/retrieval/search_image.py`）仍吐 FlyB 旧壳：`image_url`/`thumbnail_url`、`site_name`、`text_snippets:[]`、嵌套 `details.{page_url,site,text_snippets,images[]}`；加热时另带 `scene_label`/`heating_group`/`food_state`；envelope 用 `result` + `source=self|empty`（空时 `result` 竟为嵌套 `{results,status,message}` 对象）。  
> - BE List（`list_images.py`）权威已偏 PG：`original_url`/`thumb_url`，同时兼容吐 `image_url`/`thumbnail_url`。  
> - FE Search（`frontend/src/lib/search.ts` + `entities/search-result`）：UI camel；`normalize` 仍读 `text_snippets`/`details`；`pickSearchImageUrls` 优先 `thumb_url`/`original_url`。  
> - FE Library（`entities/image`）：已偏 PG https-only（`thumb_url`→`original_url`→遗留别名）。  
> - 表侧 `external_candidates` 已有（§2.12）；API 差量已列（§6），细 wire 本小节补形状，**实现标 TBD 刀**。  
> **M0 冻结不回退**：空库重建；FlyB OUT OF SCOPE；`scene_labels` 纳入；空搜 → `source=empty` 不调外搜。

### 6.1.0 已拍定案清单（P1…Pn）

> **拍板日期**：2026-11-05 · **迁移**：**一刀切**（P10）· P1–P12 **全按建议**。

| # | 议题 | 已拍定案 | 备注 |
|---|---|---|---|
| **P1** | Search/List 权威 URL 字段名 | **已拍**：`original_url` / `thumb_url` 为唯一权威（完整 https） | 与 §2.4 / §5 一致 · 拍板日期 2026-11-05。**2026-11-12**：Search hit 顶层只留 `original_url`，缩略图在 `details.images[0].thumbnail_url`（§6.1.1）；List 不变 |
| **P2** | 是否一期保留 `image_url` / `thumbnail_url` 别名 | **已拍**：**不保留**（一刀切）；无兼容窗 | 现状 BE search 只吐别名、list 双吐 → 实现刀须同发删。**2026-11-12**：顶层别名仍禁；`details.images[]` 里的 `image_url` / `thumbnail_url` 是图片条目的键名（与 FlyB 同名），不是别名 |
| **P3** | Search envelope 数组键名 | **已拍**：权威键 = `items`（始终 array）；**禁**把对象塞进 `result` | 现状 BE 用 `result`；FE 须只读 `items` |
| **P4** | 空结果形态 | **已拍**：`source=empty` + `items: []`；可选顶层 `message`；**禁**嵌套空壳 | 对齐 A4；FE 可简化 |
| **P5** | `title` 是否出现在 wire | **已拍**：**禁**（`images` 无 title 列）；展示名用 `category` / `scene_label` | 现状 BE 用 category_name 冒充 title |
| **P6** | `description` | **已拍更正 2026-11-08**：**允许**。类型 `string`，默认 `""`。Index 请求（`IndexJsonRequest.description`）、Index 响应（`IndexedImage.description`）、Search hit（`SearchHit.description`）、List item（`ListImageItem.description`）均带此字段 | 对应 `images.description`（§2.4 / 迁移 `0003`）；**不进** Qdrant payload；改描述不 bump `payload_version` |
| **P7** | `site` / `site_name` / `page_url` / `snippets` / `text_snippets` / `details.*` | **已拍**：**全禁**（FlyB 壳）。**2026-11-12 更正**：`details` 是结果卡的必有字段（两通道同名，内容按通道）；`page_url` / `site` 只出现在 FlyB 结果的 `details` 里；`snippets` / `text_snippets` 仍禁（FlyB 文字片段并入 `description`） | 见 §6.1.1 |
| **P8** | `scene_label` 类型 | **已拍**：`string \| null`（场景展示名）；禁止随意 object | 若需 id+name 对象另开拍板（见 ASSUMPTION W3） |
| **P9** | `outputs_heating` 放哪 | **已拍**：**仅 envelope** 布尔；hit 上仅当 true 出现 `heating_group`/`food_state` | 避免双源 |
| **P10** | 迁移策略 | **已拍**：**一刀切**（BE 改吐 + FE 适配同发）；B 兼容窗 **未采纳** | 见 §6.1.6 |
| **P11** | List 是否保留 `qdrant_point_id` | **已拍**：**禁**（恒等于 `id`） | 现状 list 仍吐 |
| **P12** | `external_candidates` API 本轮是否实现 | **已拍**：本契约**只定最小 wire**；落地 **TBD 实现刀** | 见 §6.1.3 |

> P1–P12 已全部冻结。未出现在上表且未标「已定 / M0 / 已拍」的条款，一律视为 **ASSUMPTION / 草案**，不得当已拍板实现。

### 6.1.1 Search 候选 / 结果卡（`POST /api/search`）

#### Envelope（响应顶层）

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `ok` | 是 | `boolean` | 成功为 `true`（业务空结果仍 `true` + `source=empty`） |
| `trace_id` | 否 | `string \| null` | 请求追踪 |
| `source` | 是 | `"self" \| "empty"` | **本轮禁止 `"flyb"`**（A4 / M0）；有命中 → `self`；无命中 → `empty` |
| `scene` | 是 | `string` | 实际检索场景 code（默认 `general`，A5） |
| `outputs_heating` | 否 | `boolean` | **仅 envelope**（P9 已拍）；回显该 scene 是否加热输出；缺省时 FE 不得猜 |
| `items` | 是 | `array` | **始终为数组**；`source=empty` 时必须 `[]` |
| `message` | 否 | `string` | 给人看的空结果说明；仅建议在 `empty` 时出现 |

**禁（envelope）**：把空结果做成非 array 的 `result` 对象；顶层再挂一套 `results`/`status`/`upstream_error` 双轨（旧 FlyB 空壳）。  
**`result` 键**：**禁**（P3 已拍 · 一刀切）。不得再吐 `result`/`results` 别名；空结果亦不得把对象塞进 `result`。B 兼容窗 **未采纳**。

请求侧沿用 §6 / 附录 Q：`scene`、`top_k`、`score_threshold`（A6）、file 或 `img_url`；细 path **已有实现者不在本刀重开**。

#### Hit = 结果卡（`items[]` 元素；**2026-11-12 起与 FlyB 结果同形**）

自建检索 hit 与 FlyB 结果（`POST /api/search/global/file`、`POST /api/search/global/url` 的 `result[]`）是同一张结果卡：顶层只有下面四个字段和 `details`，其余字段一律在 `details` 里（`backend/app/schemas/search_hit.py` `SearchHitBase`；自建 `SearchHit`、FlyB `PredictHit` 都继承它）。

| 字段 | 必填 | 类型 | 自建（`POST /api/search`） | FlyB（`POST /api/search/global/file`、`/api/search/global/url`） |
|---|---|---|---|---|
| `tags` | 是 | `string` | `images.tags` 用「、」连接；无标签为 `""`。仅供展示：标签本身可能含「、」，要标签数组请读单图 / List | 结果标题（`Title`）；没有为 `""` |
| `description` | 是 | `string` | `images.description`；默认 `""`；不进 Qdrant payload | 文字片段（`Snippet` 中 `Type=text`）去首尾空白后用空格连接；没有为 `""` |
| `original_url` | 是 | `string \| null` | 原图（https）；**权威** | 第一张图的原图；没有原图时为最大的缩略图（总是 URL 字符串，不会是尺寸字典）；开了相似度过滤时为实际下载、比对过的那张 |
| `similarity` | 是 | `number \| null` | 向量检索分数；合法有限数；**禁止**拼写 `similiar` | 与查询图的 embedding 相似度；没开相似度过滤（`GLOBAL_FILTER.switch=false`）时为 `null` |
| `details` | 是 | `object` | 见「自建 `details`」 | 见「FlyB `details`」 |

**自建 `details`**（`SearchHitDetails`）：

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `id` | 是 | `string`（uuid） | = `images.id` = Qdrant point id |
| `category_id` | 否 | `integer \| null` | |
| `category` | 否 | `string \| null` | 通用类别**展示名**（由 `category_names` 解析；非 code） |
| `scenes` | 否 | `string[]` | 有效场景 code 列表 |
| `scene_label` | 条件 | `string \| null` | 当前检索 scene 下的场景类别展示名；做了场景标签映射才出现（映射到无标签时为 `null`） |
| `label_status` | 否 | `string` | `unlabeled`/`auto`/`verified` |
| `images` | 是 | `array` | 一项 `{image_url, thumbnail_url, width, height}`：原图（同顶层 `original_url`）、缩略图（512px WebP；**权威**，即 List 的 `thumb_url`）、宽高。键名与 FlyB `details.images[]` 相同 |
| `food_state` | 条件 | `string \| null` | 食物状态，取值见 `GET /api/enums/food_state`（初始 `raw`/`cooked`/`frozen`）。**仅当**该 scene `outputs_heating=true` 时可出现 |
| `food_processing` | 条件 | `string \| null` | 加工状态，取值见 `GET /api/enums/food_processing`；出现条件同 `food_state`（2026-11-09 新增） |
| `food_count` | 条件 | `integer \| null` | 食物个数；出现条件同 `food_state`（2026-11-09 新增） |
| `total_mass_g` / `water_mass_g` / `main_ingredient_mass_g` | 条件 | `integer \| null` | 总质量 / 含水质量 / 主食材质量（克）；出现条件同 `food_state`（2026-11-09 新增）。六个食物字段存于 `image_foods`（§2.4） |
| `heating_group` | 条件 | `{ "id": int, "code": string, "name": string }` | `HeatingGroup` 对象。**仅当**该次检索对应 scene 的 `outputs_heating=true` 且用例已设置时出现（实现 `exclude_unset`，嵌套的 `details` 同样生效：未设置则键不出现）；`outputs_heating=false` 时不出现 |

**FlyB `details`**（`PredictHitDetails`，值按上游原样）：`rank`（`Rank`）、`page_url`（`Url`）、`site`（`HostInfo`，目前为 `{Hostname, IconUrl}`，`Hostname` 是站点名）、`images[]`（`{image_url, thumbnail_url, alt, width, height}`；`thumbnail_url` 是按尺寸给的字典，目前为 `{Tiny, Small, Medium, Large}`，BE / FE 选图时尺寸名不区分大小写，按 large → medium → small → 其他）、`document_info`（`DocumentInfo`）。

**FlyB envelope**（不变）：`{ ok, trace_id, result }`，`result` 为结果卡数组；上游返回空结果时为 `{ request_id, total_doc_count, result_count, results: [], status: "upstream_empty_response", upstream_error: {code, message} }`。

**禁字段（结果卡顶层）**——出现即视为违约：

| 禁字段 | 原因 |
|---|---|
| `id` / `thumb_url` / `category_id` / `category` / `scenes` / `scene_label` / `label_status` / `width` / `height` / 六个食物字段 / `heating_group` | 2026-11-12 起都在 `details` 里 |
| `image_url` / `thumbnail_url` | 非权威 URL；**P2 已拍禁**（图片条目的这两个键只在 `details.images[]` 里） |
| `text_snippets` / `snippets` | FlyB 文字片段并入 `description` |
| `page_url` / `site` / `site_name` / `rank` | FlyB 的在 `details` 里；自建没有 |
| `similiar` | 错误拼写 |
| `title` | 表无列；**P5 已拍禁**；FlyB 的标题放在 `tags` |
| `source`（hit 级） | 渠道只在 envelope；禁止 hit 自报 flyb/self |

**`description` 三接口口径（2026-11-08 已拍更正）**：

- Index 请求 `IndexJsonRequest.description`：`string`，默认 `""`。
- Index 响应 `IndexedImage.description`：`string`，默认 `""`。
- Search `SearchHit.description` 与 List `ListImageItem.description`：`string`，默认 `""`。
- 列存 `images.description`（§2.4）；**不进** Qdrant payload；修改不 bump `payload_version`。

**`tags` 口径（2026-11-09 新增）**：

- Index 请求：JSON `IndexJsonRequest.tags` 为 `string[]`；multipart 的 `tags` 是 JSON 字符串数组文本，如 `["红薯叶"]`。不传即 `[]`。不是字符串数组 → 422 `VALIDATION_ERROR`。
- Index 响应 `IndexedImage.tags`、List `ListImageItem.tags`：`string[]`，默认 `[]`，总是出现。
- Search hit（结果卡）`tags`：**2026-11-12 起为 `string`**，`images.tags` 用「、」连接，无标签为 `""`，总是出现（与 FlyB 结果的标题同一个字段）。
- List 查询：`q` 的子串匹配范围加上标签（任一标签含 `q` 即命中）；新增 `tag`，精确匹配 `tags` 中的一个元素（区分大小写，走 GIN 索引），trim 后为空视为未传。
- Search 不按标签过滤（标签不在 Qdrant payload 里）。
- 列存 `images.tags`（§2.4）；**不进** Qdrant payload；修改不 bump `payload_version`。

**`heating_group` 对象口径（2026-11-08 已拍更正）**：形状为 `{ "id": <int>, "code": <string>, "name": <string> }`（`HeatingGroup`）。Search hit（2026-11-12 起在 `details` 里）与 List `ListImageItem` 仅当该次请求所针对 scene 的 `outputs_heating=true` 且用例已赋值时出现；实现用 `exclude_unset`，未设置则 JSON 键不出现。`outputs_heating=false` 时不出现。Search envelope 的 `outputs_heating` 布尔仍仅在 envelope（P9 不变）。

### 6.1.2 List item 与 Search 对齐 / 差量（`GET /api/images`）

#### List envelope

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `ok` | 是 | `boolean` | |
| `trace_id` | 否 | `string \| null` | |
| `scene` | 是 | `string` | 过滤场景 code（默认 `general`） |
| `page` | 是 | `integer` | ≥1 |
| `page_size` | 是 | `integer` | 1..100 |
| `total` | 是 | `integer` | |
| `items` | 是 | `array` | |

#### List item vs Search hit

> 2026-11-12 起 Search hit 是结果卡（§6.1.1）：下表 Search 列写了字段在卡里的位置；List item 仍是扁平结构。

| 字段 | Search | List | 差量说明 |
|---|---|---|---|
| `id` | ✓ `details.id` | ✓ | 同值 |
| `original_url` / `thumb_url` | `original_url` 顶层；缩略图 `details.images[0].thumbnail_url` | ✓ 权威 | 同值；https-only |
| `similarity` | ✓ 顶层 | **禁** | List 非检索打分 |
| `category_id` / `category` | ✓ `details.*` | ✓ | 同值 |
| `scenes` | ✓ `details.scenes` | ✓ | 同值 |
| `scene_label` | ✓ `details.scene_label`（按检索 scene） | **通常不出现** | List 无「当前投票 scene 标签」语义；若产品要展示另刀 |
| `label_status` | 可选 `details.label_status` | 可选 | 同值 |
| `width` / `height` | 可选 `details.images[0].*` | 可选 | 同值 |
| `description` | ✓ 顶层，默认 `""` | ✓ 默认 `""` | 同；Index `IndexedImage` 亦同 |
| `tags` | ✓ 顶层 `string`（「、」连接），默认 `""` | ✓ `string[]`，默认 `[]` | **类型不同**（2026-11-12）；Index `IndexedImage` 同 List；List 可按 `tag` 精确筛选、`q` 子串命中标签 |
| `food_state` / `food_processing` / `food_count` / `total_mass_g` / `water_mass_g` / `main_ingredient_mass_g` / `heating_group` | 加热 scene 条件出现，在 `details` 里 | 同（该 scene `outputs_heating=true`） | `heating_group` 为对象 `{id,code,name}`，非 string；出现规则见 §6.1.1；Index `IndexedImage` 总是带六个食物字段 |
| `created_at` / `updated_at` | **禁**（非检索所需） | 可选 `string`（ISO-8601 / timestamptz 序列化） | List 可展示入库时间 |
| `image_url` / `thumbnail_url` | **禁**（P2 已拍） | **禁**（P2 已拍） | 双边同时删除（一刀切） |
| `qdrant_point_id` | 禁 | **禁**（P11 已拍） | 与 `id` 重复 |
| `title` | 见 P5；表无列 | 同 | 附录 M：title 无对等列（`tags` 见上，迁移 `0007` 起有列） |

### 6.1.3 `external_candidates` 最小 wire（**形状已拍 · 实现 TBD · P12**）

> 表字典见 §2.12。下列 API **本轮只定 JSON 形状**，路由落地、鉴权、入库流水线 → **TBD 实现刀**（P12）。

#### `GET` 列表（建议路径 TBD，如 `/api/external-candidates`）

**Query（建议）**：`review_status`（默认 `pending`）、`page`、`page_size`。

**Envelope**：同 List 风格 — `ok`、`page`、`page_size`、`total`、`items`。

**Item**：

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `id` | 是 | `string`（uuid） | 候选 id |
| `provider` | 是 | `string` | |
| `source_url` | 是 | `string`（https） | 外部原链 |
| `staged_url` | 是 | `string`（https） | S3 staging |
| `external_label` | 否 | `string \| null` | |
| `query_ref` | 否 | `string \| null` | |
| `review_status` | 是 | `"pending"\|"accepted"\|"rejected"` | |
| `reviewed_at` | 否 | `string \| null` | |
| `image_id` | 否 | `string \| null` | 入库后回填 |
| `created_at` | 是 | `string` | |

#### `POST …/{id}/accept`（路径 TBD）

**Request body（最小）**：可空对象 `{}`；可选标注字段（`category_id` / `food_state` 等）**TBD 实现刀**补表。  
**Response（最小）**：

```json
{ "ok": true, "id": "<candidate_uuid>", "review_status": "accepted", "image_id": "<images.uuid>" }
```

#### `POST …/{id}/reject`（路径 TBD）

**Request body（最小）**：`{}` 或 `{ "reason": "…" }`（reason 是否落库 TBD）。  
**Response（最小）**：

```json
{ "ok": true, "id": "<candidate_uuid>", "review_status": "rejected", "image_id": null }
```

**说明**：accept 成功后须走普通入库（`source_type='external'`），写 `images` + embed + Qdrant；**不**在候选表写向量。FlyB **自动**灌入本表的编排仍 OUT OF SCOPE（A4）；本 API 供人工/日后导入通道使用。

### 6.1.4 FE 映射规则（wire snake → UI camel）

**硬规则**：

1. **Wire 一律 snake_case**；UI 层 camelCase **只**由 FE 适配层转换。  
2. **禁止双源猜字段**：某一 UI 属性只对应一张映射表中的**一个** wire 字段；不得再回落读 `details.*` / 旧别名（P2/P10 已拍一刀切，**无**兼容窗）。  
3. Library 与 Search 对 URL 的映射必须一致：展示缩略图 ← List `thumb_url` / Search `details.images[0].thumbnail_url`；打开原图 ← `original_url`。
4. 两个搜索通道的结果卡字段（`tags` / `description` / `original_url` / `similarity`）用同一个读法（FE `readCardFields`）；只有 `details` 按通道各读各的（2026-11-12）。

#### Search 一一对应

| Wire（snake） | UI（camel） | 备注 |
|---|---|---|
| `items[]` | `SearchResponse.items` | envelope |
| `source` | `SearchResponse.source` | 仅 `self`/`empty`；缺省不发明 |
| `scene` | `SearchResponse.scene` | |
| `outputs_heating` | `SearchResponse.outputsHeating` | |
| `trace_id` | `SearchResponse.traceId` | |
| `message` | `SearchResponse.message` | |
| `tags` | `tags`；`title` 依次取 `details.scene_label` → `details.category` → `tags` → 「未命名图片 N」 | string |
| `description` | `description` | 默认 `""`；一对一，勿猜其它字段 |
| `original_url` | → 适配为 `imageUrl`（原图） | **勿**再读 `image_url`（P2 已拍禁） |
| `similarity` | `similarity` | 禁读 `similiar` |
| `details.id` | `SearchImage.id` | |
| `details.images[0].thumbnail_url` | → 适配为 `thumbnailUrl` | 512px WebP |
| `details.images[0].width` / `.height` | `width` / `height` | |
| `details.category` | `category` | |
| `details.category_id` | `categoryId` | |
| `details.scenes` | `scenes` | |
| `details.scene_label` | `sceneLabel` | string |
| `details.heating_group` | `heatingGroup` | **对象**；子字段 `id` / `code` / `name` 保持，勿把 `name` 抽成顶层 string |
| `details.food_state` | `foodState` | |
| `details.food_processing` / `food_count` / `total_mass_g` / `water_mass_g` / `main_ingredient_mass_g` | `foodProcessing` / `foodCount` / `totalMassG` / `waterMassG` / `mainIngredientMassG` | 2026-11-09 新增；FE 适配 TBD |
| — | `pageUrl` / `siteName` | 自建恒为 `null` |

**现网 Global（predict）**：同一张卡、同样的四个字段读法；`title` 取 `tags`（FlyB 标题）→ 图片 `alt` → 「未命名图片 N」；`id` 为「image-N」；`imageUrl` ← `original_url`（不是安全 https 时取第一张有安全原图的 `details.images[]`）；`thumbnailUrl` / `alternateUrls` ← `details.images[].thumbnail_url` 按 large → medium → small → 其他（如 tiny）排，尺寸名不区分大小写；`pageUrl` ← `details.page_url`；`siteName` ← `details.site`（字符串，或 `{Hostname}` / `{name/Name/host/Host}`）→ 来源网页域名；类别、场景、食物字段恒为空。

#### List 一一对应

| Wire（snake） | UI（camel） | 备注 |
|---|---|---|
| `items[]` | `ListImagesResponse.items` | |
| `page` / `page_size` / `total` | `page` / `pageSize` / `total` | |
| `thumb_url` | → `LibraryImageItem.imageUrl`（展示） | 与现 `pickImageDisplayUrl` 目标一致，但**最终只认** `thumb_url` |
| `original_url` | `originalUrl` | |
| `description` | `description` | 默认 `""`；一对一 |
| `created_at` | `createdAt` | |
| `food_state` | `foodState` | |
| `food_processing` / `food_count` / `total_mass_g` / `water_mass_g` / `main_ingredient_mass_g` | `foodProcessing` / `foodCount` / `totalMassG` / `waterMassG` / `mainIngredientMassG` | 仅加热 scene；2026-11-09 新增，FE 适配 TBD |
| `heating_group` | `heatingGroup` | 对象 `{id,code,name}`；仅加热 scene |
| `scenes` | `scenes` / `sceneMemberships` | 若未来提供 `scene_memberships` 再扩展；本草案不强制 |

### 6.1.5 相对现状的删除 / 改名清单（破坏性）

| 对象 | 现状（本机核实） | 定案目标（已拍） | 动作 |
|---|---|---|---|
| Search hit URL | 只吐 `image_url`/`thumbnail_url` | `original_url`/`thumb_url` | **改名 + 删旧键**（P2 一刀切） |
| Search hit 壳 | `text_snippets`、`details.*`、`page_url`、`site_name` | 无 | **删除**（P7） |
| Search hit `title` | 用 category_name 冒充 | 无 title（P5 已拍禁） | **删除**（展示走 category/scene_label） |
| Search/List/Index `description` | 原 P6 结果卡禁 | 允许 `string`，默认 `""`；三接口都有 | **更正 2026-11-08**（以 `retrieval.py` 为准） |
| Search/List `heating_group` | W2 一期展示名 string | 对象 `{id, code, name}` | **更正 2026-11-08** |
| Search envelope 键 | `result`（空时可为对象） | `items` 恒 array（P3/P4 已拍） | **改名 + 形态修复**；禁 `result` |
| Search `source` | `self`/`empty` | 同；禁 flyb | **保持**；文档冻结 |
| List URL | 双吐权威+别名 | 仅权威（P2 已拍） | **删除别名** |
| List `qdrant_point_id` | 有 | 无（P11 已拍禁） | **删除** |
| 元数据库错误码（2026-11-07） | `INDEX_/SEARCH_/LIST_MYSQL_FAILED` | `INDEX_/SEARCH_/LIST_POSTGRES_FAILED`（HTTP 502 不变） | **改名** |
| `/api/health` 元数据组件（2026-11-07） | `components.mysql` | `components.postgres` | **改名** |
| FE `normalizeItem` | 读 `details`/`text_snippets`/`similiar`、多 URL 回落 | 单源映射表 | **删除回落枝**（实现刀） |
| FE `pickSearchImageUrls` | 仍回落 `thumbnail_url`/`image_url` | 只读 thumb/original | **收紧** |
| 旧 §9 结果卡 | 已作废 | 不复活 | **保持作废** |
| Search hit 形状（2026-11-12） | 扁平：`id` / `thumb_url` / `category` / 食物字段 … 都在顶层 | 结果卡：顶层 `tags` / `description` / `original_url` / `similarity`，其余进 `details`（§6.1.1） | **改形**（BE 改吐 + FE 适配同发） |
| Search hit `tags`（2026-11-12） | `string[]` | `string`（「、」连接） | **改类型**；Index / List 仍为 `string[]` |
| FlyB 结果（predict，2026-11-12） | `title` / `image_url` / `similiar`，`details.text_snippets` | 同一张结果卡：`tags` = 标题、`description` = 文字片段、`original_url`（总是 URL 字符串）、`similarity`；`details.{rank, page_url, site, images, document_info}` | **改名 + 改形**；直接调 `/api/predict/searchImage_*` 的设备端须同步改读法 |

### 6.1.6 迁移策略（**已拍 · P10 · 一刀切**）

| 方案 | 做法 | 定案 |
|---|---|---|
| **A · 一刀切** | 同一发布：BE 按 §6.1 吐字段；FE 适配层按映射表改；测试 bot 验搜索+图库 | **已拍采纳**（2026-11-05） |
| **B · 兼容窗** | BE 同时吐权威+别名 N 天；FE 只读权威；到期 BE 删别名 | **未采纳** |

**定案 = A · 一刀切**：BE 改吐与 FE 适配同发；无 URL 别名窗、无 `result` 别名窗。

### 6.1.7 本节 ASSUMPTION（**与已拍不冲突**；P1–P12 本身不再标 ASSUMPTION）

> 下列 W1–W5 **不是**对 P1–P12 的再开放；P1–P12 已于 2026-11-05 冻结。此处仅保留实现细节假设，且与已拍定案不冲突。

| # | ASSUMPTION | 说明 |
|---|---|---|
| W1 | Wire 编码 snake_case；时间字段 ISO-8601 / timestamptz JSON 字符串 | 与全文「Wire 字段名英文」一致；与已拍不冲突 |
| W2 | **已拍更正 2026-11-08**：`heating_group` 为对象 `{id: int, code: string, name: string}`（`HeatingGroup`）；不再使用展示名 string | 以 `backend/app/schemas/retrieval.py` 为准；出现条件见 §6.1.1；与 P9 不冲突 |
| W3 | `scene_label` 类型 **已由 P8 拍为** `string \| null`；若要 `{id,name,code}` 对象须**另开拍板**，不得默默改类型 | 对象形态仍属 ASSUMPTION / 未拍；string 本身已是已拍 |
| W4 | `source=empty` 时 **HTTP 仍 200** + `ok=true`（与现 BE 一致）；真正校验错误仍走既有 4xx 码 | 与 P4 不冲突 |
| W5 | 本轮 Search `source` 枚举**不包含** `flyb`；FE 类型里遗留 `flyb` 仅历史兼容，不得新写 | A4 / M0；与已拍不冲突 |

---

## 6.2 图片场景人工覆盖（2026-11-10 MST · 本地实现，待独立测试验收）

> 本节补细路径及 wire，不改变 Index/Search/List。无新增表/迁移/DB 枚举/CAS/权限系统。**2026-11-10 链路优化**：写成功后立即把这张图的 payload 推进当前向量库（见下方「写后推送」），不再必须跑全库同步。

| method + path | 请求 | 成功 |
|---|---|---|
| GET `/api/images/{image_id}/scene-memberships` | 无 | 200，下面的快照，不带 sync 字段 |
| PUT `/api/images/{image_id}/scene-memberships/{scene_id}` | `{is_member:boolean}` 必填、严格布尔、extra forbid | 200，同快照另带 `vector_sync`、`sync_required` |
| DELETE 同 PUT 路径 | 无 | 200，同快照另带 `vector_sync`、`sync_required`，只清该对 manual 覆盖并恢复当前规则 |

`image_id` 为 UUID，`scene_id` 为正整数且 ≤2147483647，使用目录 ID，不用 alias。成功体所有业务键必返，trace 在 `X-Trace-Id`；错误沿 §6 统一信封。

```text
{
  ok:true, image_id:string(uuid), payload_version:integer, scenes:string[],
  memberships:[{
    scene_id:integer, scene_code:string, is_active:boolean, include_all:boolean,
    is_member:boolean, origin:"implicit"|"rule"|"manual"|null,
    manual_override:boolean|null
  }]
}
```

- memberships 是全目录（含 inactive/include_all/无归属项），与有效 scenes code[] 均按 scene id 排序。name/outputs_heating 从共享场景配置按 ID 关联，不新增在本快照里。
- include_all：origin=implicit、manual_override=null、成员取 is_active，忽略历史行；implicit 不落 DB。普通场景有 manual 行：origin=manual、override=行值；否则 rule 行为 rule、override=null，无行为两个 null。所有普通场景成员受 active 门控；inactive 仍展示旧 manual_override。
- GET 用单条 PG 查询的一致读视图，只读已物化行，不预演新规则、不写库。PUT/DELETE 同事务按 catalog 共享锁→image 行锁，锁内核 scene 存在/active/include_all，保存修改前有效集合，再 upsert manual/仅删 manual、复用 planner 重算及条件 bump，最后锁内返回一致快照；数据库失败全回滚。
- manual 优先规则；同值 PUT 不重复行，无 manual DELETE 仍重算并 200。include_all 禁 PUT/DELETE；inactive 普通 scene 禁 PUT、可 DELETE 清旧覆盖。无目标 scene 不算幂等成功。
- 仅有效 scene 集合变化 bump payload_version；来源切换但集合相同不 bump，保留原有其它 payload 字段版本逻辑。无 CAS，现有锁范围内串行、最后提交生效；直接绕仓储写库不在锁保障内。
- UUID/path/请求校验、无图片、inactive PUT、include_all 写：VALIDATION_ERROR 422；无 scene：SCENE_NOT_FOUND 404；PG 快照/事务失败：INDEX_POSTGRES_FAILED 502；catalog 未就绪：NOT_READY 503；未预期异常：统一 INTERNAL_ERROR 500（不漏内部原文）。
- 写后推送（2026-11-10）：PG 事务提交后，检索栈可用时立即读这张图提交后的 payload（`category_id`/`scenes`/`food_state`/`label_status`）写进当前模型的 collection，并记账 `image_embeddings.synced_version`；不调用编码器/OSS，不启动后台任务。推送是尽力而为，**任何推送失败都不影响 200**（PG 已提交）：

  | `vector_sync` | `sync_required` | 含义 |
  |---|---|---|
  | `pushed` | `false` | 当前 collection 已是新 payload，检索立即可见 |
  | `missing` | `true` | 这张图在当前 collection 没有向量（需重新入库），检索查不到 |
  | `not_ready` | `true` | 检索栈未构建（NOT_READY），只保存了 PG；稍后 `POST /api/scenes/sync` |
  | `failed` | `true` | Qdrant / 记账失败，或推送期间图片一直被别人改（服务端日志有原因）|

  幂等写也会推送（单点 payload，代价很小）。`POST /api/scenes/sync` 仍是配置改动的传播入口，也能补上 `sync_required:true` 的图片；2026-11-11 起后台对账（§2.11）也会定时补推记账落后的图片（`missing` 的补不上，要重新生成向量）。当前部署未补角色鉴权，不宣称管理员授权已存在。
- 记账只记「仍是当前版本」的 payload（2026-11-10，`mark_payloads_pushed`，sync 与写后推送共用）：读 payload 之后图片又被改（`payload_version` 变了）时不记，并重新读、重新推，最多 3 轮；所以后写入的推送总会覆盖先读到的旧 payload，账本不会声称 collection 里有它没有的版本。图片已被删除时也不记（不再因外键失败整批 502）。场景开关（`is_active`/`include_all`）改变有效集合但不改版本号，这类改动仍以全库同步为准。

---

## 6.3 图片单图管理（2026-11-11 · 本地实现，待独立测试验收）

> 图库对单张图片的读、改、删和重推 payload。无新增表/迁移。PostgreSQL 部分走 catalog（只依赖 PG：检索栈未就绪时也能改、能删）；向量库部分在检索栈可用时跟上，失败不影响已提交的 PG 修改。实现：`backend/app/api/v1/images.py`、`backend/app/schemas/images.py`、`backend/app/services/retrieval/{manage_images,vector_status}.py`；共用字段规则为 `backend/app/core/rules/image_fields.py`。元数据编辑统一经仓储 `patch_image()`，直接调用该入口也会执行字段规范化及事务内状态校验。

| method + path | 请求 | 成功 |
|---|---|---|
| GET `/api/images/{image_id}` | 无 | 200 `{ok, image, vector}` |
| PATCH `/api/images/{image_id}` | 只传要改的字段（见下表），extra forbid、整数字段严格 | 200 `{ok, image, vector_sync, sync_required}` |
| POST `/api/images/{image_id}/vector-sync` | 无 | 200 `{ok, image_id, payload_version, vector_sync, sync_required}` |
| DELETE `/api/images/{image_id}` | 无 | 200 `{ok, image_id, deleted_at, cleanup:"done"\|"queued"}` |
| GET `/api/images/{image_id}/file?variant=thumb\|original`（2026-11-11） | 无（`variant` 默认 `thumb`） | 200 图片字节 |

`image_id` 为 UUID（非法 422）；图片不存在 `IMAGE_NOT_FOUND` 404。成功体不带 `trace_id`（在 `X-Trace-Id` 头）；错误沿 §6 统一信封。

`…/file`：从对象存储读回这张图的缩略图（没有缩略图时给原图）或原图，供 `thumb_url` / `original_url` 在浏览器里打不开时使用（mock 存储的占位域名、私有桶）；前端先用 URL，失败再用它，并记住失败的域名、之后直接用它。检索栈可用时用它的存储实例（mock 驱动内存里的字节也读得到），否则按同一份 `IMAGE_STORAGE_CONFIG` 另建一个（mock 驱动只能读 `mock_mirror_dir`）。已删除、文件还在等清理的图片也能读（查 `image_deletions`）。按文件头判断类型，只返回 JPEG / PNG / WebP / GIF / BMP，带 `Cache-Control: public, max-age=31536000, immutable`（id 是内容哈希，字节不会变）、`X-Content-Type-Options: nosniff` 和 sandbox 的 CSP；存储里读不到或不是这些图片类型 `IMAGE_FILE_UNAVAILABLE` 502，对象存储配置不可用 `NOT_READY` 503。

`image`：字段名与 List item（§6.1.2）一致，另加详情专有字段；食物字段和 `heating_group` 总带，不看场景。

```text
{
  id, sha256(hex), original_url, thumb_url, width, height,
  category_id|null, category|null（中文主名）, category_code|null, label_status, scenes:string[],
  description, tags:string[], source_type, license,
  food_state, food_processing, food_count, total_mass_g, water_mass_g, main_ingredient_mass_g,
  heating_group:{id, code, name}|null, payload_version, created_at, updated_at,
  embeddings:[{model_id, name, version, collection, model_status, synced_version, embedded_at}]
}
```

`vector`：按 PG 现值算出这张图应有的 payload（§4.2 四个字段，与入库 / 同步写的是同一份），和当前模型 collection 里这个点的 payload 比较（`scenes` 按集合比）。

| `status` | 含义 |
|---|---|
| `synced` | 有点，payload 与 PG 一致：检索过滤看到的就是库里的状态 |
| `stale` | 有点，payload 落后：`POST …/vector-sync` 修复（或 `POST /api/scenes/sync` 全量） |
| `missing` | 当前 collection 没有这张图的点：检索查不到，需要重新入库 |
| `unavailable` | 检索栈未就绪或读向量库失败；`detail` 给原因（不含内部地址），接口仍 200 |

其余字段：`collection`、`embedding_space_id`、`exists`、`payload`（点上现有）、`expected_payload`（应有）、`payload_matches`、`payload_version`、`synced_version`（当前模型的记账，没有为 null）、`embedded_at`。

PATCH 字段（不传 = 不变）：

| 字段 | `null` 表示 | 进 payload |
|---|---|---|
| `category_id`（正整数，必须存在且启用） | 清空，图片变成未标注 | 是；换类别时同事务重算这张图的规则场景 |
| `label_status`（`unlabeled`/`auto`/`verified`） | 不允许 | 是 |
| `description` | `""` | 否 |
| `tags`（整体替换，规范化同入库） | `[]` | 否 |
| `food_state` | 清空 | 是 |
| `food_processing`、`food_count`、`total_mass_g`、`water_mass_g`、`main_ingredient_mass_g` | 清空 | 否 |

- `label_status` 不传时跟着类别走：清空类别 → `unlabeled`；设置或更换类别 → `verified`（人在图库里选的）；类别不变 → 保持。传了必须满足 unlabeled ⟺ 无类别，否则 422。
- 单事务：catalog 共享锁 → 图片行锁（与其它图片写入同序），锁内校验类别；payload 字段**实际变化**才 bump 一次 `payload_version`（同值不 bump）；锁内读回提交后的 `image`。
- 提交后推送同 §6.2「写后推送」（`vector_sync` / `sync_required` 四个取值含义相同）；每次 PATCH 都推一次（单点，顺带修复漂移）。`POST …/vector-sync` 只做推送。
- DELETE：PG 单事务删 `images`（CASCADE `image_scenes` / `image_embeddings` / `image_foods`）并写 `image_deletions`，图库和检索结果立即看不到（两者都读 PG）；检索栈可用时同一请求删当前 collection 的点和原图、缩略图，再删队列行（`cleanup=done`），否则 `cleanup=queued`，由后台对账（§2.11）定时补删，也可用 `python -m app.workers.process_deletions` 或任务中心「待清理图片」的「立即清理」。已删且仍在队列中再删：返回同一队列行。同一图片（同字节即同 id）在清理前又被入库：再删会重新删除；清理时发现已重新入库则保留点和文件、只删队列行。仍只清当前 collection（旧模型版本的点不动，同 §2.5）。
- 错误：`VALIDATION_ERROR` 422（字段、类别不存在或停用、label 与类别矛盾）；`IMAGE_NOT_FOUND` 404；`SEARCH_POSTGRES_FAILED` / `INDEX_POSTGRES_FAILED` 502；catalog 未就绪 `NOT_READY` 503。未补角色鉴权（同 §6.2）。

---

## 6.4 入库结果历史记录（2026-11-11 America/Denver · 工作区已有接口，FE 待接线，未实测）

> 依据新 C 仓本轮实际 HEAD `54547ad960fed37c9c742fa96d2912953a28ca3d` 及未提交差异。`backend/app/{api/v1/tasks.py,schemas/tasks.py,repositories/tasks.py,services/retrieval/task_center.py}`、`models/task.py`、迁移 `20261111_0008`、FE `entities/task` 为当前工作区成果，**不等于已合并、已迁移或已验收**。本刀只补文档，无应用/DB/服务/测试操作。完整设计/实施交接为共享电脑 `/workspace/deliverables/ingest-tasks-contract.md`，本节压缩记录现有 wire 与最小范围。

### 6.4.1 已有查询与字段

- **GET `/api/index-tasks`**（已在 `api/router.py` 注册，无额外 `/v1`），无 body。query：`status` 可省略（全部），否则仅 `succeeded` / `failed`；`image_state` 可省略，否则仅 `present`（图片仍在图库的成功记录）/ `deleted`（图片之后被删除的成功记录），与 `status` 同时给时取交集（`status=failed&image_state=…` 为空）；`new_image` 可省略（2026-11-15 新增），否则 `true`（新入库的成功记录）/ `false`（重复上传的成功记录：相同图片此前已入库），同样只选成功记录、与其他筛选取交集；`page=1`（1..1000000）、`page_size=50`（1..100）。已有 FE `listIndexTasks` 默认显式发 `page_size=20`，与 BE 缺省 50 区分；本轮页面沿 FE 每页 20。
- 只需 catalog/PG，不依赖编码器/Qdrant/OSS 就绪。HTTP 200：`{ok:true,status:"succeeded"|"failed"|null,image_state:"present"|"deleted"|null,new_image:bool|null,page:int,page_size:int,total:int,counts:{succeeded:int,failed:int,image_deleted:int,repeated:int},items:IndexTaskItem[]}`，业务键必返，空 items 为 []。`total` 是当前筛选**记录行数**，counts 是不受筛选/分页影响的全历史行数（`image_deleted` 是图片已删除的成功记录数，**也计在 `succeeded` 里**），不是图片去重数/请求数/本页数。`repeated`（2026-11-15 新增）是重复上传的成功记录数：图片仍在图库、但在这次上传之前就已入库（`new_image=false`），也计在 `succeeded` 里、与 `image_deleted` 不重叠（重复上传的图片之后被删除时只算 `image_deleted`）；**`succeeded - image_deleted - repeated` 才是这些上传新入库且仍在图库的图片数**，和图库数量对照用它，不用 `succeeded`。
- OFFSET/LIMIT，`created_at DESC, id DESC`（id 为同时间 tie-breaker）。counts/items 分开 SQL，无整页/跨页一致快照保证，并发新增或外部清记录可令页偏移；超出总页数不自动纠正。
- `IndexTaskItem`：`id:int`（bigint identity，记录 ID，非图片 UUID）、`filename:string`、`status:"succeeded"|"failed"`；以下键必返且可 null：`image_id:UUID string|null`、`new_image:bool|null`、`error_code:string|null`、`error_detail:string|null`、`duration_ms:int|null`、`trace_id:string|null`、`created_at:string|null`（schema 默认 null）、`image_state:"present"|"deleted"|null`（2026-11-12 新增：成功记录的图片现在在不在图库，按 LEFT JOIN 现算，不是列；失败记录为 null）、`image:IndexTaskImage|null`。其余 nullable 键无 schema 缺省值。
- `IndexTaskImage`：`id:string` 必填，`thumb_url:string|null=null`、`category_id:int|null=null`、`category:string|null=null`（中文主名）、`label_status:"unlabeled"|"auto"|"verified"|null=null`。LEFT JOIN 取得**当前图片投影**，不是入库时快照。成功图删除后历史仍 succeeded、image_id 保留、image=null；同 ID 重新入库后可能重新有投影。无缩略图不等于图已删。
- **无独立 `GET /api/index-tasks/{id}`**。本轮明细直接用列表 item 全字段；图库 `GET /api/images/{image_id}` 不是任务记录详情，本轮不依赖它、不新增详情 API。
- **清理记录（2026-11-12）**：`DELETE /api/index-tasks?status=&image_state=`：删掉同样筛选下列表列出的那些记录，`status` 与 `image_state` **至少给一个**（都不给 422 `VALIDATION_ERROR`，不会一次删光），如 `?image_state=deleted` 清理图片已删除的记录、`?status=failed` 清空失败记录；200 `{ok:true,status:…|null,image_state:…|null,deleted:int}`。`DELETE /api/index-tasks/{id}`（记录 id，1..2^63-1，否则 422）删一条：200 `{ok:true,id:int,deleted:0|1}`，记录本来就不在为 0（幂等，不报 404）。两者都**只删记录、不动图片**，只需 catalog/PG；错误同上（`INDEX_POSTGRES_FAILED` 502、`NOT_READY` 503）。
- 成功列表顶层无 trace_id，当前 GET trace 取 `X-Trace-Id`；item.trace_id 是原入库请求 trace，不能混用。失败沿 §6 信封：`VALIDATION_ERROR` 422、`NOT_READY` 503、`LIST_POSTGRES_FAILED` 502；schema/建连接失败还可 `INDEX_POSTGRES_FAILED` 502；未预期错误 `INTERNAL_ERROR` 500。

### 6.4.2 结果粒度、失败与保留边界

- `POST /api/index` / `/api/index/file` 正常进入执行后，**每文件完成即独立记最终结果**；多文件请求部分成功为不同 succeeded/failed 行，无 request-level partial/running/progress/job 状态。相同图片重复处理可多条成功，`new_image=false` 代表沿用已有图标注，失败为 null。
- `created_at` 为 PG 插入事务时间（timestamptz，正常非空），非请求/文件创建时间；`duration_ms` 是服务端单文件用例耗时（正常非负、可 0），不是上传/排队/后续 manual 场景 PUT 耗时。前端解析自带时区后以 America/Denver（MST）展示，null 显示未提供。
- 成功记录只表示 index 用例成功，FE 后续人工场景调整及 notes 不回写记录。failed 表示用例抛错，**不保证零写入或跨存储完全回滚**（后阶段失败可能已有 PG/OSS/Qdrant 副作用）；不能沿 enum 陈旧注释宣称“失败未写任何东西”。
- 解析/预读上传/整请求格式校验/NOT_READY 在执行前拒绝不产生逐文件记录；已执行失败被记录后，HTTP 适配器仍可能把全失败提升为非 2xx。因此非 200 不等于没历史；浏览器超时/取消不保证服务端停止。
- 历史失败用 item 的 `error_code/error_detail`（非 index 响应 failed[].error/detail），公开说明已净化；未知异常为 INTERNAL_ERROR。filename 仅文本、可能为源路径，不作图片 URL/文件恢复 token。
- 记录写入独立事务、best effort：失败只日志，不改变入库结果，无可靠补偿重试保证，可缺行。裁剪上限 filename 255、error_code 64、error_detail 1000、trace_id 128 字符；不伪造被截原文。
- image_id 无 FK，删图保留历史。**保留政策（2026-11-12）：默认保留、标记、按需清理**——删图不联动删记录（记录用来追溯哪天入过哪些文件、trace 查日志），图片删除后记录 `image_state=deleted`，前端标「图片已删除」、可单独筛选，由人用「清理图片已删除的记录」/「清空失败记录」/ 单条删除处理（均二次确认）。仍无 TTL/自动轮转，不承诺永久或固定天数；如需自动过期（如图片删除 N 天后自动清记录）另刀，需要记录删除时间（加列 + 迁移）。同字节图片删除后又重新入库：同一 image_id 重新有图，旧记录随之回到 `present`（LEFT JOIN 现算）。0008 文件存在不证明实际 DB 已迁移，schema 检查不自动迁移，本刀不执行迁移。

### 6.4.3 最小 FE 接线规范（待实施）

- 历史列表只做全部/成功（图片在库，2026-11-12 起不含图片已删除的）/图片已删除/失败、分页、手动刷新、已有明细；与本会话 jobs（pending/running/success/error/cancelled、File/进度/本地重传）明确分区、计数不混算。刷新/卸载丢本地队列不删除服务端历史；不假称 abort 撤销服务端。
- 复用 `entities/task/listIndexTasks`、DTO 与共享 client/error，映射 `page_size→pageSize`、`image_id→imageId`、`new_image→newImage`、`error_code/detail→errorCode/Detail`、`duration_ms→durationMs`、`trace_id→traceId`、`created_at→createdAt`、`image.thumb_url→image.imageUrl`、`category_id/label_status→categoryId/labelStatus`；其余原名。nullable bool/0 不得变成假默认；现有 mapper 宽松兜底/过滤不是严格协议保障，关键缺字段/整页被滤掉不能伪装正常空页。
- 首入/重新进入/分页筛选或 baseUrl 改变读取，切筛选/页大小回 1；手动刷新保留当前页/筛选。成功后发现页越界只有限一次回合法末页重读，total=0 回第一页；持续并发空页提示刷新，不无限循环。
- 首次加载、全空、筛选空、网络/HTTP/JSON/协议失败明确区分；刷新失败可留旧行但标旧数据，不能归零/回退成本地假历史。带取消信号及请求 token 防迟到覆盖；baseUrl 改变清旧历史/详情；无后台轮询、无页面 fetch、不继续加厚 ManagementViews。
- 明细只读 item；选中行不在刷新返回页时关闭提示重新选择，不推断记录已删除。失败/error/filename 纯文本转义，缺图/缺字段显示占位。容器交设计，不修改受保护 Dialog/.qa。
- ~~既有 `DELETE /api/index-tasks?status=...` 不纳本轮，不展示清空操作~~（2026-11-12 起已接入：「清理图片已删除的记录」`?image_state=deleted`、「清空失败记录」`?status=failed`、详情「删除这条记录」`DELETE /{id}`，均先确认，按钮在对应计数为 0 时不可用）；`GET /api/image-deletions`、`POST /api/image-deletions/process` 已于 2026-11-11 接入「入库任务」的「待清理图片」页签（见变更记录）。process 不是失败入库重试。无服务端 cancel/replay/retry/progress API，不造异步 job；失败可展示，重传需用户重新提供 File。
- 本范围**无需新增 BE API/schema**，列表已有明细；需 FE 接线及独立测试验证未提交实现/迁移部署。测试应覆盖真实分页/统计/trace/null/重复图/混合失败/best-effort 缺行、服务端和本地状态分离、刷新越界/错误/迟到请求。本刀不执行验收，不借旧 scene 测试结论。

## 6.5 模型版本：换 embedding 模型（2026-11-12 · 本地实现，待独立验收）

**为什么**：每个模型版本的向量只能和同一个编码器的查询向量比较。此前启动时只比向量维度：EMBEDDING_CONFIG 换成同维度的新模型后，检索会拿新编码器查旧模型写的向量，新入库的图也写进同一个 collection，结果悄悄变差；而且没有工具为新模型补齐向量、切换、回滚。

**同一个模型的判断**（`embedding_models.fingerprint`，迁移 `0009`，§2.10）：指纹 `{spec, files, artifact, probe}`。`spec` 是预处理（实际输入尺寸、均值方差、插值、输出节点）和权重路径；`files` 是权重文件（.onnx 和它引用的外部数据文件）的名字、大小、SHA-256，`artifact` 是它们的合并 hash（单文件时就是该文件的 hash）；`probe` 是编码器对一张固定测试图（公式生成，`app/clients/inference.py` `probe_image`）的 L2 归一化向量。两个编码器「是同一个」= 预处理相同 + 文件 hash 相同（两边都记录了时）+ 测试图向量余弦 ≥ `0.9999`（`services/retrieval/model_versions.py` `same_encoder`）；路径和文件名不比较，挪目录、改名不算换模型。实测：同一模型 GPU 对 CPU 0.9999998；只把 cubic 换成 linear 插值 0.99907；把 100 万个权重放大 0.1%（模拟轻微微调）测试图余弦仍为 1.000000，只有文件 hash 能分开——所以以 hash 为准，测试图只核对同一份权重在这里算得一样。算 1.2 GB 权重的 hash 约 1.2 秒，按（路径、大小、修改时间）缓存。

**权重放在镜像里（不挂载）**：每个版本的权重放在 `config/model/embedding/embeddingcls-<artifact 前 12 位>/`，里面是导出时的原文件（.onnx 和外部数据文件，文件名不改：.onnx 里写着外部数据的文件名）。`python scripts/package_embedding_model.py <导出的 .onnx>` 计算 hash、复制成这个目录（复制后核对 hash；`--move` 改为移动、只留一份）、打印 `EMBEDDING_CONFIG.model_path`。2026-11-12 起在用的模型位于 `config/model/embedding/embeddingcls-7c11052d2dc4/multitask_cls.onnx`（从 `config/model/dino/` 移来）。换模型时镜像里同时带新旧两个目录：新的给 EMBEDDING_CONFIG，旧的给检索（按指纹记录的路径加载）、生成旧版本缺的向量、回滚；旧版本下线后，下一次构建镜像才能去掉它的目录。页面上每个版本显示 `weights`（`ok` / `missing` 不在镜像里 / `changed` 被换过），据此判断哪些目录必须保留。同一份权重换了路径（例如第一次按这个规则搬目录），启动配对时自动更新记录的路径。

**启动配对**（`bootstrap/retrieval_stack.py` `pair_encoder`）：当前版本有指纹时，配置的编码器与它一致就直接用（权重换了路径则更新记录）；不一致说明 EMBEDDING_CONFIG 换了模型：先看这个版本记录的权重文件还在不在、有没有被换过，不在或被换过直接 `EMBEDDING_MODEL_MISMATCH`（503，不白加载），否则按指纹里的 `spec` 加载这个版本自己的编码器继续检索（GPU / io-binding / 设备号用本进程的配置），加载后再核对指纹。当前版本还没有指纹（0009 之前登记的）：先用配置的编码器重新算最近写入的至多 3 张原图，与 collection 里的向量比较，一致才记录指纹；不一致 `EMBEDDING_MODEL_MISMATCH`；原图或向量读不到时照旧启动但不记录，下次启动再核对（这一条按决定不改）。启动时 collection 不存在而新建的，这个版本的写入记录全部作废（点都不在了）。Nacos 热更新 EMBEDDING_CONFIG：predict 立即用新编码器；只有权重文件和加载时一样（大小、修改时间）才复用已有会话，同路径覆盖的权重会重新加载；检索保持原配对，直到在模型版本里切换。

**接口**（`/api/embedding-models`，`app/api/v1/embedding_models.py`，wire 见 `app/schemas/embedding_models.py`；成功体不带 `trace_id`）：

| 方法与路径 | 作用 |
|---|---|
| `GET /api/embedding-models` | `{ok, images, configured: {loaded, model_path, dim, artifact, model_id, detail}, retrieval: {ready, model_id, encoder: configured\|own\|null, code, detail}, build, switch_catch_up_max, models[]}`。`models[]` 每个版本：`id, name, version, status, collection, dim, distance, weights_uri, created_at, activated_at, embedded`（写入记录行数）`, missing`（图库里没有它向量的图片数；retired 为 0）`, behind`（payload 落后）`, points`（collection 里实际的点数，读不到为 null；少于 `embedded` 说明有向量丢了）`, weights`（权重文件在本镜像里：`ok` / `missing` / `changed`；没记录文件或已下线为 null）`, artifact, fingerprint`（是否已记录）`, configured`（就是配置的编码器）`, serving`（本进程检索在用）`, encoder`（`configured` / `serving` 已加载；`recorded` 未加载、要用时从镜像加载；`null` 没有指纹）。`configured.model_id` 为 null：配置的是还没登记的新模型 |
| `POST /api/embedding-models` `{name?, version?}` | 201。把配置的编码器登记为新版本（`building`），新建它自己的空 collection（`{name}_{version}` 小写、非 `[a-z0-9_]` 换 `_`，被行或 Qdrant 里已有的 collection 占用时加 `_2`…，绝不复用别人的点）。`name` 默认权重文件名，`version` 默认 `YYYYMMDD-HHMM`；只允许字母数字 `. _ -`、字母数字开头、≤64。配置的编码器已是某个未下线版本 / 名称加版本已占用：`EMBEDDING_MODEL_EXISTS` 409；编码器没加载 `NOT_READY` 503。PG 写入失败时删掉刚建的空 collection |
| `POST /api/embedding-models/{id}/build` | 后台线程：① collection 不在就新建（写入记录作废）；② **核对**：按写入记录逐批查 collection 里是否真有这些点，点已不在的记录删掉（`verified` / `repaired`）；③ 按 id 顺序取没有它写入记录的图片，从对象存储读原图 → 这个版本的编码器 → 按 PostgreSQL 现在的数据写 payload → 记账（`record_embeddings`，记下读到的 `payload_version`）。每批 16 张；单张失败（`IMAGE_FILE_UNAVAILABLE` / `INDEX_BAD_IMAGE` / `INDEX_BAD_EMBEDDING`）记下继续，本次不再重试；同一错误连续 25 张即中止；Qdrant / PG 失败中止。一遍走完再走一遍补上期间新入库的（至多 3 遍）；处理中被删的图片会删掉刚写的点。非当前版本结束时再补推期间改过的 payload。没有图片落下时 `building` → `ready`。编码器：配置的、检索在用的，或**按指纹从镜像里的权重加载**（旧版本回滚前补齐用；权重 `missing` / `changed` 时 `EMBEDDING_ENCODER_UNAVAILABLE` 409）。同一时间一个（`EMBEDDING_BUILD_RUNNING` 409），多进程用 PG 咨询锁（键 `0x454D4200 + id`）。进度在 `GET` 的 `build`：`{model_id, state, started_at, finished_at, verified, repaired, embedded, failed, gone, payloads, passes, remaining, error, failures[≤50]}`；写入记录就是进度，停止后再开始接着做 |
| `POST /api/embedding-models/{id}/build/stop` | 当前这一批之后停下；没有在做时原样返回 |
| `POST /api/embedding-models/{id}/activate` `{allow_missing?}` | ① 先按 collection 里实际的点核对目标的写入记录；② 缺向量的图片多于 `switch_catch_up_max`（200）时 `EMBEDDING_MODEL_INCOMPLETE` 409，除非 `allow_missing=true`；③ 建好目标的检索栈（编码器：配置的、检索在用的，或按指纹从镜像加载）；④ **关闭向量写入闸门**（`app/bootstrap/write_gate.py`：新的入库 / 重新生成请求排队等待，进行中的写完）；⑤ 用目标的编码器补上它还缺的图片（生成之后新入库的，≤200 张）；还补不上（原图读不到）且没有 `allow_missing` 时 409（写明原因），什么都不切；⑥ 一个事务里设为 `current`（原当前版本 → `ready`）；⑦ 换上新检索栈、打开闸门，排队的请求写进新版本。旧栈 30 秒后关闭；后台对账没在跑时启动它。成功体另有 `caught_up`（切换时补上的张数）、`remaining`（仍缺的张数）。回滚就是对旧版本调同一个接口。正在为它生成向量 `EMBEDDING_BUILD_RUNNING`；编码器加载不了 `EMBEDDING_ENCODER_UNAVAILABLE`；retired `EMBEDDING_MODEL_STATE`；已是当前且检索在用时 `switched=false`；检索栈因 `EMBEDDING_MODEL_MISMATCH` 没起来时，对当前版本调用即「重新启用」 |
| `POST /api/embedding-models/{id}/retire` | 非当前版本：先删它的 collection，再删写入记录、状态改 `retired`（行保留作历史，不能再切换，要用须重新登记）。当前版本 `EMBEDDING_MODEL_STATE` 409；已下线原样返回 |

**期间的其他写入**：入库、改标注只写当前版本；新版本缺的由生成补上，切换时再补最后一段（见上）。改过的 payload 在生成结束或切换后由后台对账补推。**删图**清理当前 collection 和所有 `building` / `ready` 版本的 collection（`RetrievalInfra.other_vectors`，Qdrant 里已不存在的 collection 跳过；API、`process_deletions`、`reconcile` worker 一致）。观察期不维护旧版本（按决定）：切回前它缺的图片可以先「生成向量」，切换时也会补 200 张以内的差额。

**后台对账**（`RECONCILE_CONFIG`，§2.11）每轮除补推 payload、清理删除队列外：按写入记录抽查当前版本一段（`max_verifications`，默认 2000 条，从上一轮停下的地方接着查），点已不在的记录删掉；再为当前版本补上没有向量的图片（`max_embeddings`，默认 100 张，用当前编码器，每批都过写入闸门）——例如别的进程在跟随切换前写进旧库的图、丢失的点；补推 payload 时发现点不在，也直接删掉那条记录。两项设为 0 关闭；`python -m app.workers.reconcile` 没有编码器，只核对不补。

**多进程**：切换只替换本进程的检索栈并只拦本进程的写入；其他进程的后台对账每轮开始前核对 PG 的当前版本，不一致就跟随切换（默认 5 分钟内），它们这期间写进旧库的图由后台对账补进新版本。关掉后台对账的进程需要重启。

**部署**：先 `alembic upgrade head`（`0009` 只加一个可空列）。第一次启动会为当前版本核对并记录指纹（含文件 hash）；如果此前已经在原地换过模型，这一步会报 `EMBEDDING_MODEL_MISMATCH`，按页面提示登记新版本、生成向量、切换即可。

**前端**：数据管理「模型版本」页（`?view=models`）：指标（检索在用 / 配置的模型及权重 hash / 图库图片）、按状态给出下一步（登记 → 生成向量 → 切换；当前版本向量丢了时提示核对并补齐；检索因编码器对不上暂停时红色说明）、生成进度（2 秒轮询，可停止，含核对数和丢失重补数，没生成的图片列出原因）、版本列表（覆盖率、实际点数不足时提示、权重 hash、「镜像里没有它的权重」「权重文件被改过」标记、生成 / 继续 / 补齐 / 核对并补齐、切换为当前 / 切回、下线）。切换弹窗：缺 200 张以内时说明切换时会先补上（期间入库排队），超过时要勾选「仍然切换」；下线有确认弹窗。

---

## 6.6 业务搜图：自建库优先，Global 兜底（2026-11-13 · 本地实现，未测试）

给业务方（设备、业务后台）的一个搜图入口：先查自建库；自建库没有达到阈值的结果、且请求开启了兜底时，再用现网 Global 搜图，返回最终结果。**2026-11-16 起**：配置开启时，和自建库搜索并行调用菜谱识别，识别出的菜名作为一条结果卡和自建库结果合并返回；合并后没有结果才走兜底（§6.6.2、§6.6.6）。**2026-11-19 起**：先用整图查自建库，有结果就直接返回；同时启动的区域搜索（GroundingDINO 在查询图里检测目标，按检测框裁出区域逐个查自建库，§6.6.7）和菜谱识别，只在整图没有结果时使用（§6.6.2）。**2026-11-22 起**：菜谱识别不再调用外部接口，改用本服务加载的菜谱识别模型：用区域搜索同一次 GroundingDINO 检测的框（一个请求只检测一次），逐个裁出来识别，和底库菜品的相似度高于 `RECIPE_DETECT_CONFIG.threshold` 的菜名作为那一条结果卡（§6.6.6）。**2026-12-10 起**：相似度阈值由配置决定，整图搜索和区域搜索各用 `AUTO_SEARCH_CONFIG` 里的一个，请求里的 `score_threshold` 不起作用（§6.6.1）。原有 `POST /api/search`（只查自建库，`source` 只有 `self` / `empty`）和 `POST /api/search/global/file`、`/url` 不变。

**响应格式调整（2026-11-16，破坏性）**：响应顶层不再有 `source` 和 `outputs_heating`。一次响应里可以同时有自建库和菜谱识别的结果，所以来源只写在每条结果卡上（`source`，放在结果卡的第一个字段）；是否带加热信息只和自建库的结果有关，写在自建库结果卡的 `details.outputs_heating` 里。没有结果时 `items` 为 `[]`，原因看 `fallback.status` 和 `message`。原来读顶层 `source` / `outputs_heating` 的调用方要改成读结果卡（§6.6.3）。

代码：路由 `backend/app/api/v1/auto_search.py`，编排 `backend/app/api/services/auto_search.py`，wire `backend/app/schemas/auto_search.py`。两个通道都走现有链路：自建库同 `POST /api/search` 的用例，Global 同 `POST /api/search/global/*`（`FLAB_CONFIG`，相似度过滤按 `GLOBAL_FILTER`）。查询图只读一次（上传或下载），各通道共用。区域搜索和两步共用的目标检测在 `backend/app/api/services/region_search.py`（检测器 `backend/app/clients/ground_dino.py`，模型配置 `GROUNDINGDINO_CONFIG`），配置段 `AUTO_SEARCH_REGION_CONFIG`（`backend/app/core/config/settings.py` 的 `AutoSearchRegionSettings`）。两个相似度阈值在配置段 `AUTO_SEARCH_CONFIG`（同一文件的 `AutoSearchSettings`）。菜谱识别在 `backend/app/api/services/recipe_detect.py`（模型 `backend/app/clients/recipe_classifier.py`，权重和底库在 `backend/config/model/recipe/`），配置段 `RECIPE_DETECT_CONFIG`（`RecipeDetectSettings`）。

### 6.6.1 请求

| 接口 | 请求体 |
|---|---|
| `POST /api/search/auto/file` | `multipart/form-data`：`file` 加下表其余字段（表单字段） |
| `POST /api/search/auto/url` | `application/json`：`image_url` 加下表其余字段；**未知字段返回 422**，避免 `img_url`、`search_num`、`global_switch` 这类旧名或拼错的参数被悄悄忽略 |

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `file` / `image_url` | 文件 / `string` | 必填 | 查询图片，最大 15 MB。`image_url` 由服务端下载，只允许公网 http(s)，规则同其他按 URL 搜图的接口 |
| `scene` | `string` | `general` | 检测场景 code（`GET /api/scenes`），如 `oven`（一体机）、`range_hood`（抽油烟机）。只作用于自建库：按场景过滤，场景类别名和加热信息也按它；未知或停用的场景返回 `SEARCH_UNKNOWN_SCENE` 422。Global 不分场景 |
| `top_k` | `integer` | `10` | 最多返回多少条，1–20。自建库：相似度达到阈值的前 `top_k` 条（区域搜索时每个检测框各取前 `top_k` 条，合并后再取前 `top_k` 条）；Global：向上游要 `top_k` 条（即 Global 接口的 `search_num`）。上限 20 是 Global 的上限。菜谱识别的那一条结果卡不占这个数量 |
| `score_threshold` | `number` | — | **已废弃，不起作用**（2026-12-12 起为兼容旧调用方仍然接收，接口文档里标为 deprecated）：传不传、传多少都一样，不校验取值，阈值按 `AUTO_SEARCH_CONFIG`（见下）。传了的话入参那行日志写成 `score_threshold=0.55（已忽略）`（§6.6.8） |
| `global_fallback` | `boolean` | `false` | 整图和区域搜索都没有结果、菜谱识别（开启时）也没有识别到菜名时，是否用 Global 兜底。Global 是外部付费服务，没命中的请求会多花几秒：上游超时 `FLAB_CONFIG.Timeout`，开了 `GLOBAL_FILTER.switch` 还要下载候选图做比对 |
| `trace_id` | `string` | 服务端生成 | 1–64 位字母、数字或 `. _ : -`，原样回在响应体 `trace_id` 和响应头 `X-Trace-Id`；不传或不合规时由服务端生成。也可以用请求头 `X-Trace-Id` 传；参数校验失败（422）的响应只认请求头 |
| `machine_info` | `string` | — | 调用方设备信息（如设备型号），只写日志，最长 128 个字符 |

**相似度阈值由配置决定（2026-12-10 起）**：整图搜索和区域搜索各用配置段 `AUTO_SEARCH_CONFIG` 里的一个阈值，调用方改不了。原来整图和区域共用请求里的 `score_threshold`（缺省 0.8）；现在它只为兼容旧调用方接收（2026-12-12），不起作用（见上表）。配置段（Nacos / 本地 YAML，**每次请求都读**，Nacos 改了下一次请求起生效，不用重启）：

| `AUTO_SEARCH_CONFIG` | 默认 | 说明 |
|---|---|---|
| `full_score_threshold` | `0.8` | 整图搜索的相似度阈值：取相似度 ≥ 它的前 `top_k` 条。`0` 表示不设阈值：只要场景里有图整图就有结果，所以不做目标检测、区域搜索和菜谱识别，也不会走兜底 |
| `region_score_threshold` | `0.8` | 区域搜索的相似度阈值：每个检测框的裁剪图取相似度 ≥ 它的前 `top_k` 条，再合并（§6.6.7）。`0` 表示不设阈值 |

两项的合法域同 `POST /api/search` 的 `score_threshold`（§3.2.1 / A6）：`0`，或 0.30–1。没有这一节或缺某一项时用默认值 0.8（2026-12-03 总裁拍板的缺省）。**写错**（不是数字、是布尔值、越界）时：不影响启动，写一条 error 日志，业务搜图返回 `NOT_READY` 503，`detail` 指出是哪一项；Nacos 推来的配置里这一节写错时，这次更新整体不生效（仍用上一份配置）。启动时写一行 `业务搜图阈值 | 整图=0.8 | 区域=0.8（0 为不设阈值）`，Nacos 改了这一节时写 `业务搜图阈值已更新，下一次请求起生效 | …`；整图和区域搜索那两行日志带 `阈值=`（§6.6.8）。

调阈值：前端「模型工具 · 业务搜图」（§6.6.9）跑一遍后拖动两个阈值，按这次搜到的候选在浏览器里重算每一步和返回的结果，调好再改 Nacos。

### 6.6.2 流程

1. **同时启动**：整图搜索；目标检测（GroundingDINO，参数见 `AUTO_SEARCH_REGION_CONFIG`，下面两步有一个开着才做，**一个请求只检测一次**），检测完后它的框交给区域搜索（`AUTO_SEARCH_REGION_CONFIG.enabled=true` 时，§6.6.7）和菜谱识别（`RECIPE_DETECT_CONFIG.enabled=true` 时，§6.6.6），两步同时进行。
2. 整图搜索：按 `scene` 过滤，取相似度 ≥ 整图阈值（`full_score_threshold`）的前 `top_k` 条。**有结果就直接返回**（每条 `source=self`，按相似度从高到低，`fallback.status=not_needed`），不等另外两步，它们和目标检测被取消：这时 `items` 里没有区域搜索的结果，也没有菜谱识别的结果卡。
3. 整图没有结果：等区域搜索和菜谱识别结束后合并。区域搜索的结果在前（每条 `source=self`，每个框按区域阈值 `region_score_threshold` 取，合并后按相似度从高到低，最多 `top_k` 条，`details.region` 标明来自哪个检测框），菜谱识别的一条排在最后，不占 `top_k`。菜谱识别的结果卡：`source=recipe`，`tags` 为菜名用「、」连接，`description` 为 `""`，`original_url`、`similarity` 为 `null`，`details` 为 `{}`。两者有一个有结果就返回（`fallback.status=not_needed`）：`items` 可以只有区域搜索的结果、只有菜谱识别的一条，或两种都有。
4. 合并后没有结果：`global_fallback=false` → `items` 为 `[]`（`fallback.status=disabled`）；`true` → 用同一张图查 Global，有结果 → `items` 是 Global 的结果卡（每条 `source=global`，`fallback.status=hit`），没有 → `items` 为 `[]`（`fallback.status=empty`）。
5. 只有「整图搜索成功但没有结果、区域搜索也没有结果、菜谱识别也没有识别到菜名」才兜底。整图搜索出错（未知场景、图片无法解码、检索服务未就绪、向量库 / 数据库失败）按统一错误格式返回，不走 Global，还在进行的区域搜索和菜谱识别会被取消。Global 兜底失败不让请求失败：返回空结果，`fallback.status=failed` 并给出错误码，调用方能区分「没找到」和「兜底没跑成」。
6. 区域搜索失败（检测出错、检测器未就绪、配置有误、区域检索出错）和菜谱识别失败（检测出错、模型推理出错、配置有误）也不让请求失败：按没有结果处理，原因写日志（§6.6.6、§6.6.7）。检测出错时两步都失败。菜谱识别失败且最终没有结果时，`message` 里会写「菜谱识别失败」；检测器或菜谱识别模型未就绪、这一步没有运行时写「菜谱识别没有运行」。

### 6.6.3 响应（`AutoSearchResponse`）

| 字段 | 类型 | 说明 |
|---|---|---|
| `ok` | `boolean` | 成功为 `true`；没有结果、兜底失败也是 `true` |
| `trace_id` | `string` | 同响应头 `X-Trace-Id` |
| `scene` | `string` | 实际使用的场景 code |
| `items` | `array` | 结果卡，见下表。整图有结果时只有整图的结果（按相似度从高到低）；整图没有结果时，区域搜索的结果（按相似度从高到低）在前，菜谱识别的一条排在后面；Global 的按上游排名；没有结果时为 `[]` |
| `fallback` | `object` | 总是出现：`status` 见下表；`status=failed` 时另有 `error`（错误码）和 `detail`（说明） |
| `message` | `string` | 没有结果时给人看的说明，可选 |

响应顶层没有 `source` 和 `outputs_heating`（2026-11-16 起）：来源在每条结果卡上，是否带加热信息在自建库结果卡的 `details` 里。

结果卡（`items[]` 的元素，`AutoSearchHit`；字段按这个顺序返回）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `source` | `"self" \| "recipe" \| "global"` | 这条结果卡来自哪里，总是出现：`self` 自建库；`recipe` 菜谱识别；`global` 现网 Global（兜底） |
| `tags` / `description` / `original_url` / `similarity` | — | 结果卡的四个公共字段（§6.1.1），各通道同形。`source=recipe`：`tags` 为识别出的菜名（「、」连接），`description` 为 `""`，`original_url`、`similarity` 为 `null` |
| `details` | `object` | 其余字段，内容按来源。`source=self`：同 `POST /api/search` 的 `details`（`id`、`category_id`、`category`、`scenes`、`label_status`、`images[]`、`scene_label` 等），**另有 `outputs_heating`**（`boolean`，排在最后）：这条结果是否带加热信息，按场景配置；为 `true` 时 `details` 里另有六个食物字段和 `heating_group`。区域搜索的结果另有 `region`（排在 `outputs_heating` 之前）：`{"label": 检测到的类别, "score": 检测置信度, "box": [x1, y1, x2, y2]}`，`box` 是查询图上的像素坐标；整图搜索的结果没有 `region`。**2026-12-10 起**另有 `match`（排在 `region` 之后、`outputs_heating` 之前）：`"full"` 整图搜到的，`"region"` 区域搜到的。`scenes` 是这张库图所属的场景（同 `POST /api/search`），和是整图还是区域搜到的无关，两种结果里含义一样；要区分来源看 `match`。`source=global`：同 Global 搜图（`rank`、`page_url`、`site`、`images[]`、`document_info`），没有 `outputs_heating`。`source=recipe`：`{}` |

| `fallback.status` | `items` | 含义 |
|---|---|---|
| `not_needed` | 整图的 `source=self` 结果卡；或区域搜索的 `source=self` 结果卡、`source=recipe` 的一条，或这两种都有 | 整图、区域搜索或菜谱识别有结果，没有走兜底 |
| `disabled` | `[]` | 整图、区域搜索和菜谱识别都没有结果，`global_fallback=false` |
| `hit` | `source=global` 的结果卡 | Global 有结果 |
| `empty` | `[]` | Global 也没有结果（含上游的空结果响应） |
| `failed` | `[]` | Global 失败，`error` 如 `UPSTREAM_TIMEOUT`、`UPSTREAM_ERROR`、`NOT_READY`（Global 服务没有初始化）、`PREDICT_FAILED` |

### 6.6.4 错误

统一错误格式（§6）：`VALIDATION_ERROR` 422（参数不合法，如 `top_k` 超范围、JSON 里有未知字段）、`SEARCH_BAD_SCORE_THRESHOLD` 422、`SEARCH_UNKNOWN_SCENE` 422、`SEARCH_BAD_IMAGE` 422、`EMPTY_FILE` 400、`FILE_TOO_LARGE` 413、`INVALID_URL` 422、`FORBIDDEN_HOST` 403、`DOWNLOAD_FAILED` 502、`DOWNLOAD_TIMEOUT` 504、`SEARCH_QDRANT_FAILED` / `SEARCH_POSTGRES_FAILED` 502、`NOT_READY` 503（自建检索未就绪）。Global 的失败不在这里，见 `fallback.status=failed`；区域搜索和菜谱识别的失败也不在这里，只写日志（§6.6.6、§6.6.7）。

### 6.6.5 示例

```http
POST /api/search/auto/url
Content-Type: application/json
X-Trace-Id: biz-20261113-0001

{"image_url": "https://example.com/food.jpg", "scene": "oven", "top_k": 5, "global_fallback": true, "machine_info": "device-model-001"}
```

```shell
curl -X POST "http://<host>:8320/api/search/auto/file" \
  -H "X-Trace-Id: biz-20261113-0002" \
  -F "file=@food.jpg" -F "scene=oven" -F "top_k=5" -F "global_fallback=true"
```

自建库命中（加热场景：`details.outputs_heating` 为 `true`，带食物字段和 `heating_group`）：

```json
{"ok": true, "trace_id": "biz-20261113-0001", "scene": "oven",
 "items": [{"source": "self", "tags": "带骨", "description": "煎牛排", "original_url": "https://cdn.example.com/original/0c/0cf457e2.jpg", "similarity": 0.83,
            "details": {"id": "0cf457e2-4a47-9f02-fd4d-34540389f720", "category_id": 12, "category": "牛排", "scenes": ["general", "oven"],
                        "label_status": "verified", "images": [{"image_url": "https://cdn.example.com/original/0c/0cf457e2.jpg", "thumbnail_url": "https://cdn.example.com/thumb/0c/0cf457e2.webp", "width": 640, "height": 480}],
                        "food_state": "raw", "food_processing": null, "food_count": null, "total_mass_g": null, "water_mass_g": null, "main_ingredient_mass_g": null,
                        "heating_group": {"id": 2, "code": "grill", "name": "烤"}, "match": "full", "outputs_heating": true}}],
 "fallback": {"status": "not_needed"}}
```

自建库没有结果，Global 兜底超时：

```json
{"ok": true, "trace_id": "biz-20261113-0001", "scene": "oven", "items": [],
 "fallback": {"status": "failed", "error": "UPSTREAM_TIMEOUT", "detail": "上游搜索服务响应超时，请稍后重试。"},
 "message": "自建库没有达到阈值的结果，Global 兜底失败"}
```

整图没有结果，区域搜索命中，菜谱识别也识别出菜名（2026-11-19 起整图命中时不会有菜谱识别的结果卡）：

```json
{"ok": true, "trace_id": "biz-20261119-0001", "scene": "general",
 "items": [{"source": "self", "tags": "麻辣小龙虾", "description": "", "original_url": "https://cdn.example.com/original/70/703a8e41.jpg", "similarity": 0.81,
            "details": {"id": "703a8e41-a86f-2d7e-1a59-ef25e308ac55", "category_id": 640, "category": "炖煮类", "scenes": ["general"],
                        "label_status": "auto", "images": [{"image_url": "https://cdn.example.com/original/70/703a8e41.jpg", "thumbnail_url": "https://cdn.example.com/thumb/70/703a8e41.webp", "width": 4032, "height": 3024}],
                        "scene_label": null, "region": {"label": "food", "score": 0.7381, "box": [72, 105, 1158, 717]}, "match": "region", "outputs_heating": false}},
           {"source": "recipe", "tags": "麻辣小龙虾", "description": "", "original_url": null, "similarity": null, "details": {}}],
 "fallback": {"status": "not_needed"}}
```

整图和区域搜索都没有结果，只有菜谱识别的结果（不走兜底）：

```json
{"ok": true, "trace_id": "biz-20261116-0002", "scene": "general",
 "items": [{"source": "recipe", "tags": "荷塘小炒、凉拌猪耳、清蒸鲈鱼", "description": "", "original_url": null, "similarity": null, "details": {}}],
 "fallback": {"status": "not_needed"}}
```

### 6.6.6 菜谱识别（2026-11-16；2026-11-22 改为本地模型）

和整图搜索同时启动的一步，识别查询图里的菜名，只在整图没有结果时使用：整图有结果时请求直接返回，还在进行的识别被取消（整图那一行日志用「已取消=菜谱识别」说明），已经结束的识别结果不用；这时不生成结果卡，也不写识别那一行日志。

**2026-11-22 起不再调用外部识别接口**（原来的 `url`、`timeout` 不再使用，写了也忽略），改用本服务启动时加载的菜谱识别模型（`backend/config/model/recipe/`：`robam_model.onnx` 输出 256 维特征，`robam_base_featrures_labels.pkl` 是底库，2384 条特征、2015 个菜名）。步骤：

1. 目标检测：和区域搜索**同一次** GroundingDINO 检测（§6.6.7 的步骤 1–2，参数按 `AUTO_SEARCH_REGION_CONFIG` 的 `caption`、两个阈值和 `max_regions`；区域搜索关闭时照样按这些参数检测），得到最多 `max_regions` 个检测框和它们的裁剪图。没有检测框时没有菜名（不会拿整张图去识别）。
2. 每个框的裁剪图交给菜谱识别模型：保持比例缩放到 224×224 以内、补黑边，推理得到特征，和底库每条特征算余弦相似度，取最相近的一道菜和它的相似度。预处理和比对和模型自带的脚本 `robam_recipe_classifier.py` 一致。
3. 留下相似度**高于** `threshold`（不含等于）的菜名；几个框是同一道菜时只留一个（按它最高的相似度）；按相似度从高到低用「、」连接成结果卡的 `tags`。**每个框最多一个菜名**，没过阈值的框不给，所以菜名数不超过检测框数，可以更少；一个都没有时不生成结果卡。

配置段（Nacos / 本地 YAML）：

| `RECIPE_DETECT_CONFIG` | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否识别；没有这一节也是不识别，也不加载模型。关闭时 `items` 里不会有 `source=recipe` 的结果卡。**每次请求都读** |
| `threshold` | `0.95` | 置信度阈值：裁剪图和底库菜品的余弦相似度高于它才算识别出这道菜，0–1（默认是模型自带脚本的阈值）。**每次请求都读**，改了不用重启 |
| `model_path` | — | 模型文件，如 `config/model/recipe/robam_model.onnx`；`enabled=true` 时必填 |
| `labels_path` | — | 底库文件（特征和菜名），如 `config/model/recipe/robam_base_featrures_labels.pkl`；`enabled=true` 时必填。读取时只接受 numpy 数组，别的对象一律拒绝（pickle 能执行代码） |
| `use_gpu` | `false` | 是否用 GPU（`TOTAL_CONFIG.device_id` 那张卡）；CUDA 不可用时退回 CPU |

模型在启动时加载并预热（`enabled=true` 时）；加载失败只让这一步跳过，不影响其他接口。Nacos 改了 `enabled`、`model_path`、`labels_path`、`use_gpu` 或 `TOTAL_CONFIG.device_id` 时，先加载、预热新模型，成功后再替换（失败则这次配置更新整体不生效）；只改 `threshold` 不重新加载。

一次推理一张裁剪图：模型支持动态 batch，但在 CUDA 上每种新的 batch 大小第一次运行要多花 3–4 秒（cuDNN 选算法），而一次推理 5 张和逐张推理 5 次一样快。在本地开发机上（CUDA）每张裁剪图约 25 ms（含预处理和比对），CPU 上约 160 ms；这一步在检测之后，和区域检索同时进行。启动时加载、预热约 4 秒，多占约 0.3 GB 显存。

不做菜谱识别的情况：配置关闭；配置有误（`RECIPE_DETECT_CONFIG.threshold` 或区域搜索关闭时 `AUTO_SEARCH_REGION_CONFIG` 的检测参数不对，写一条 warning 日志）；菜谱识别模型或 GroundingDINO 未就绪（写一条 info 日志「菜谱识别已跳过」）。

日志：用到识别的结果时（整图没有结果），写一行它的各阶段、耗时和结果（logger `svc.auto_search`，同时写平台日志；这几行日志的整体说明见 §6.6.8）。阶段：和区域搜索共用的那次检测的几步（排队 / 图像解码 / 目标检测 / 区域裁剪，见 §6.6.7，两行里的数一样），加上自己的「菜谱推理」（逐张推理所有裁剪图、和底库比对）。`各框最相近=` 列出每个检测框（按检测置信度从高到低）最相近的菜和相似度，没过阈值的也列出来，用来调 `threshold`。失败的那一步记为「…失败」，原因在「错误=」里：

```text
菜谱识别完成 | 排队 0.000s | 图像解码 0.006s | 目标检测 0.431s | 区域裁剪 0.004s | 菜谱推理 0.031s | 耗时 0.474s | 检测框=2 | 结果=["荷塘小炒"] | 阈值=0.95 | 各框最相近=荷塘小炒 0.9712、清蒸鲈鱼 0.9031 | trace_id=biz-20261122-0001
菜谱识别完成 | 排队 0.000s | 图像解码 0.005s | 目标检测 0.420s | 区域裁剪 0.000s | 耗时 0.426s | 检测框=0 | 结果=[] | 阈值=0.95 | trace_id=biz-20261122-0002
菜谱识别失败 | 排队 0.000s | 图像解码 0.006s | 目标检测 0.431s | 区域裁剪 0.004s | 菜谱推理失败 0.012s | 耗时 0.455s | 检测框=2 | 错误=RuntimeError: ... | trace_id=biz-20261122-0003
菜谱识别已跳过：菜谱识别模型未就绪：FileNotFoundError: 菜谱识别模型文件不存在: config/model/recipe/robam_model.onnx | trace_id=biz-20261122-0004
```

前端：「图搜图 → 业务搜图」把菜谱识别的那一条显示成一张标「菜谱识别」的结果卡（没有图片，不能勾选和下载），底部统计把它和图片分开计数。结果卡的格式没有变，前端不用改。

### 6.6.7 区域搜索（2026-11-19）

和整图搜索同时启动的一步，只在整图没有结果时使用：用 GroundingDINO 在查询图里检测 `caption` 说的目标，按检测框裁出区域，每个区域当作一张查询图查自建库，合并后返回。用来处理整图背景多（烤盘、锡纸、网架）查不到、只看食物本身能查到的图。配置段（Nacos / 本地 YAML，**每次请求都读**，改了不用重启；检测模型本身按 `GROUNDINGDINO_CONFIG`，启动时加载）：

| `AUTO_SEARCH_REGION_CONFIG` | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否做区域搜索；没有这一节也是不做。GroundingDINO 没有加载（`GROUNDINGDINO_CONFIG` 关闭或加载失败）时自动跳过 |
| `caption` | `food` | 检测什么（英文）；多个类别用「 . 」隔开，如 `food . dish` |
| `box_threshold` | `0.4` | 检测框置信度阈值，0–1 |
| `text_threshold` | `0.4` | 文本匹配阈值，0–1 |
| `max_regions` | `5` | 最多用几个检测框（按置信度从高到低），1–20 |

后四项是检测的参数，菜谱识别也用（2026-11-22 起，§6.6.6）：一个请求只检测一次，区域搜索和菜谱识别共用检测框；`enabled=false` 时只是不做区域搜索，菜谱识别开着时照样按这些参数检测（这时也检查它们的取值）。

步骤：

1. 解码查询图（和 embedding 模型一样用 OpenCV），按上面的参数检测一次（同类别的框按 `GROUNDINGDINO_CONFIG.nms_threshold` 去重），再去掉容器框：装着至少 `container_min_children`（默认 2）个更小的框、这些小框又盖住它至少 `container_min_coverage`（默认 0.5）的大框，即把一堆、一盘目标框在一起的框，留下里面的小框（2026-11-20）。
2. 检测框换成查询图上的像素坐标并裁到图内；任一边不到 16 像素的丢掉；按置信度从高到低取前 `max_regions` 个，裁出来（区域搜索开着时再编码成 JPEG；菜谱识别直接用裁出来的像素）。
3. 每个区域按请求的 `scene`、`top_k` 和区域阈值（`AUTO_SEARCH_CONFIG.region_score_threshold`，§6.6.1）查自建库，并发方式同多图搜索（§6.7，同时最多 5 个）。一个区域查询失败不影响其他区域。
4. 合并：同一张库图只留相似度最高的那条，按相似度从高到低取前 `top_k` 条；每条的 `details.region` 写明是哪个检测框找到的。

不做区域搜索的情况：`AUTO_SEARCH_CONFIG.full_score_threshold=0`（整图总有结果）；配置关闭；配置有误（写一条 warning 日志）；GroundingDINO 未就绪（写一条 info 日志）。整图有结果时区域搜索被取消，结果不用，也不写它那一行日志（整图那一行用「已取消=区域搜索」说明）；已经在 GPU 上跑的那次检测或 embedding 会跑完，结果丢弃。

排队：GroundingDINO 一次只处理一张图，每个请求都会启动检测（区域搜索或菜谱识别开着时），所以各请求排队使用它。整图已经命中的请求如果还在排队，就直接退出，不占用模型；正在跑的那次检测跑完，才轮到下一个。这样整图命中的请求最多让一次检测白跑，不会让后面没命中的请求排在一串白跑的检测后面。模拟（每次检测 0.4 秒，先同时来 10 个整图命中的请求，再来 1 个没命中的）：检测从 11 次降到 2 次，没命中的请求从 4.36 秒降到 0.78 秒。

耗时：在本地开发机上（CUDA），一张 1280×720 的图解码、检测、裁剪约 0.44 秒；每个区域的检索另算（embedding 模型一次只推理一张，§6.7）。这一步和整图搜索同时开始，所以整图没有结果时多等的主要就是这段时间；菜谱识别用同一次检测，之后每个框再加约 25 ms（§6.6.6）。只算没命中的请求，GroundingDINO 每秒最多处理 2 张左右，持续超过这个量时，没命中的请求会在队列里越等越久。

日志：用到区域搜索的结果时（整图没有结果），写一行它的各阶段、耗时和结果（logger `svc.auto_search`，同时写平台日志；整体说明见 §6.6.8）：

| 阶段 | 含义 |
|---|---|
| 排队 | 等别的请求用完 GroundingDINO（见上面的排队），加上等工作线程。排队到区域裁剪这四步是检测的，和菜谱识别那一行的一样 |
| 图像解码 | 解码查询图 |
| 目标检测 | GroundingDINO 检测。检测器自己另写一行 `推理完成`（logger `g-dino`，不带 trace_id），分开预处理、推理、后处理 |
| 区域裁剪 | 检测框换成像素坐标、裁剪并编码成 JPEG（区域搜索关着、只有菜谱识别时不编码） |
| 区域检索 | 查所有区域，从开始到全部结束；没有检测框时没有这一步 |

「区域检索明细（各框累计）」是各区域的 embedding推理 / vector搜索 / 后处理 分别加在一起的时间；区域同时检索，所以加起来可能超过「区域检索」。失败的那一步记为「…失败」（区域检索：每个区域都失败了），原因在「错误=」里。有区域查询失败时带「失败=」并用 warning 级别：

```text
区域搜索完成 | 排队 0.000s | 图像解码 0.006s | 目标检测 0.431s | 区域裁剪 0.004s | 区域检索 0.072s | 耗时 0.515s | 检测框=2 | 结果=3 | 阈值=0.8 | 区域检索明细（各框累计）=embedding推理 0.061s, vector搜索 0.012s, 后处理 0.004s | trace_id=biz-20261119-0001
区域搜索完成 | 排队 0.000s | 图像解码 0.006s | 目标检测 0.428s | 区域裁剪 0.004s | 区域检索 0.090s | 耗时 0.530s | 检测框=2 | 结果=1 | 阈值=0.8 | 失败=1 | 区域检索明细（各框累计）=embedding推理 0.031s, vector搜索 0.006s, 后处理 0.002s, embedding推理失败 0.001s | trace_id=biz-20261119-0002
区域搜索失败 | 排队 0.000s | 图像解码 0.006s | 目标检测失败 0.112s | 耗时 0.120s | 错误=RuntimeError: ... | trace_id=biz-20261119-0003
区域搜索已跳过：GroundingDINO 未就绪：GroundingDINO is disabled or not initialized | trace_id=biz-20261119-0004
```

前端不用改：区域搜索的结果和整图的结果一样是 `source=self` 的结果卡，多出的 `details.region` 不影响显示。

### 6.6.8 耗时日志（2026-11-19）

每个请求按固定的顺序写几行日志，不管哪一步先结束（同一个 `trace_id`，都同时写平台日志）：进入接口时先写一行这次调用传入的参数，然后是各步骤自己的一行（logger `svc.auto_search`），最后是请求的耗时行（请求的这头尾两行 logger 为 `autosearch`）。除了入参那一行，格式都是「标题 | 各阶段 | 耗时 | 其他信息」：

| 行 | 什么时候写 | 阶段 | 其他信息 |
|---|---|---|---|
| `业务搜图(上传文件)开始` / `业务搜图(图片链接)开始` | 每个请求，进入接口时的第一行（2026-12-08） | — | `参数=`：这次调用传入的参数；`/file` 另有 `file`（文件名）、`file_size`（收到的字节数）、`content_type`（声明的类型）。传了不起作用的 `score_threshold` 时写成 `score_threshold=0.55（已忽略）`（2026-12-12） |
| `整图搜索完成` / `整图搜索失败` | 每个请求 | embedding推理、vector搜索、后处理（同 `POST /api/search`） | `结果=` 条数、`阈值=`（这一次用的整图阈值，2026-12-10）；整图有结果时，`已取消=` 列出还在进行、被取消的步骤；失败时 `错误=` |
| `区域搜索完成` / `区域搜索失败` | 整图没有结果 | 见 §6.6.7 | `检测框=`、`结果=`、`阈值=`（区域阈值）、`失败=`、`区域检索明细（各框累计）=`、`错误=` |
| `菜谱识别完成` / `菜谱识别失败` | 整图没有结果 | 见 §6.6.6 | `检测框=`、`结果=`（菜名）、`阈值=`、`各框最相近=`、`错误=` |
| `Global兜底完成` / `Global兜底失败` | 走了兜底 | global搜索、后处理（同 Global 搜图） | `结果=` 条数、`错误=` |
| `业务搜图(上传文件)` / `业务搜图(图片链接)` | 每个请求，最后一行 | 见下表 | `参数=` |

请求那一行从请求到达服务算起，到接口返回结果为止（不含响应的序列化和发送）。它的步骤一个接一个，加起来约等于总耗时；各步骤自己的阶段在它们各自的那一行里：

| 步骤 | 含义 |
|---|---|
| 接收请求 | 从请求到达到进入接口。表单和 JSON 请求体读完才进入接口，所以 `/file` 时主要是接收上传的文件，客户端上传慢时时间花在这里 |
| 读取上传 / 图像下载 | `/file` 读取收到的文件；`/url` 下载图片 |
| 整图搜索 | 就是整图那一行的耗时 |
| 等待区域搜索、等待菜谱识别 | 整图没有结果时，整图搜索结束后还要等它们的时间。它们和整图搜索同时开始，都要等同一次检测；先等区域搜索，再等菜谱识别，所以先结束的那个可能是 0 |
| Global兜底 | 就是兜底那一行的耗时 |

`参数=` 的写法是 `key=value, key=value`：没传的参数（`null`）不输出，值里的换行写成 `\r`、`\n`（参数来自调用方，这样一个请求的参数总在一行里）。请求失败也先有入参那一行；参数校验不通过（422 `VALIDATION_ERROR`）的请求不进入接口，这两行都没有。

失败的步骤记为「…失败」；请求失败时标题后加「失败」，用 warning 级别。整图有结果时只有三行：

```text
业务搜图(上传文件)开始 | 参数=file=dish.jpg, file_size=183244, content_type=image/jpeg, top_k=10, global_fallback=False | trace_id=biz-20261119-0011
整图搜索完成 | embedding推理 0.045s | vector搜索 0.012s | 后处理 0.003s | 耗时 0.061s | 结果=3 | 阈值=0.8 | 已取消=区域搜索、菜谱识别 | trace_id=biz-20261119-0011
业务搜图(上传文件) | 接收请求 0.310s | 读取上传 0.001s | 整图搜索 0.061s | 总耗时 0.373s | 参数=top_k=10, global_fallback=False | trace_id=biz-20261119-0011
```

整图、区域搜索和菜谱识别都没有结果，走了兜底：

```text
业务搜图(图片链接)开始 | 参数=image_url=..., top_k=10, global_fallback=True | trace_id=biz-20261119-0012
整图搜索完成 | embedding推理 0.045s | vector搜索 0.012s | 后处理 0.003s | 耗时 0.061s | 结果=0 | 阈值=0.8 | trace_id=biz-20261119-0012
区域搜索完成 | 排队 0.000s | 图像解码 0.006s | 目标检测 0.431s | 区域裁剪 0.004s | 区域检索 0.070s | 耗时 0.513s | 检测框=2 | 结果=0 | 阈值=0.8 | 区域检索明细（各框累计）=embedding推理 0.060s, vector搜索 0.011s, 后处理 0.003s | trace_id=biz-20261119-0012
菜谱识别完成 | 排队 0.000s | 图像解码 0.006s | 目标检测 0.431s | 区域裁剪 0.004s | 菜谱推理 0.030s | 耗时 0.472s | 检测框=2 | 结果=[] | 阈值=0.95 | 各框最相近=荷塘小炒 0.9214、清蒸鲈鱼 0.8807 | trace_id=biz-20261119-0012
Global兜底完成 | global搜索 1.204s | 后处理 0.380s | 耗时 1.585s | 结果=5 | trace_id=biz-20261119-0012
业务搜图(图片链接) | 接收请求 0.001s | 图像下载 0.120s | 整图搜索 0.061s | 等待区域搜索 0.452s | 等待菜谱识别 0.000s | Global兜底 1.585s | 总耗时 2.221s | 参数=image_url=..., top_k=10, global_fallback=True | trace_id=biz-20261119-0012
```

代码：各步骤的那一行在 `backend/app/api/services/auto_search.py`，请求的头尾两行在 `backend/app/api/v1/auto_search.py`（入参行用 `log_params`，`参数=` 的写法是 `params_text`，都在 `backend/app/core/observability/log_helper.py`）；请求到达的时间由 `TraceIdMiddleware`（`backend/app/core/middleware.py`）记下。

### 6.6.9 逐步排查（模型工具 · 业务搜图，2026-12-02）

给算法和开发排查用，不给业务方：跑一次业务搜图，返回每一步用的参数和结果。只读，不写任何数据。前端在「模型工具 · 业务搜图」。

| 接口 | 请求体 |
|---|---|
| `POST /api/tools/auto-search/file` | `multipart/form-data`：和 `POST /api/search/auto/file` 一样的 `file` 和表单字段，加下表几项 |
| `POST /api/tools/auto-search/url` | `application/json`：和 `POST /api/search/auto/url` 一样的字段，加下表几项；未知字段返回 422 |

业务搜图接口没有下面几个参数（用的是配置值）。这里给了只对这一次生效，不改配置；不传、或 `caption` 是空白时用配置值。两个相似度阈值的取值同 §6.6.1（`0`，或 0.30–1），超出返回 `SEARCH_BAD_SCORE_THRESHOLD` 422，什么都不跑；`AUTO_SEARCH_CONFIG` 写错时，写错的那一项在这里给了值就能跑，否则同业务搜图返回 `NOT_READY`。`score_threshold` 和业务搜图一样只为兼容接收，不起作用，只为这一次换阈值用下表的两项：

| 参数 | 代替的配置 |
|---|---|
| `full_score_threshold`、`region_score_threshold` | `AUTO_SEARCH_CONFIG` 里同名的项（§6.6.1） |
| `caption`、`box_threshold`、`text_threshold`、`max_regions` | `AUTO_SEARCH_REGION_CONFIG` 里同名的项 |
| `recipe_threshold` | `RECIPE_DETECT_CONFIG.threshold` |

跑的就是业务搜图的代码（`run_auto_search` 多带一个 `AutoSearchTrace`），所以响应里的 `answer` 和业务搜图接口返回的一样。和业务搜图不同的只有：

1. 整图有结果时，目标检测、区域搜索和菜谱识别也跑完（业务搜图会取消它们），这几步的 `used` 为 `false`，结果不进 `answer`。
2. 每次搜自建库多查一次：同一个向量不设阈值再查，列出场景里最相近的 `top_k` 张图。带阈值的那次查询照旧。多查的时间不算在 `embedding推理`、`vector搜索`、`后处理` 里，但算在请求的 `整图搜索`、`区域检索` 和总耗时里。
3. 检测列出 GroundingDINO 给出的全部框（已经过 NMS 和去容器框）；菜谱识别列出每个框最相近的 5 道菜。

响应（`AutoSearchTraceResponse`，`backend/app/schemas/auto_search_trace.py`）：

| 字段 | 说明 |
|---|---|
| `trace_id`、`elapsed_ms`、`timing[]` | 请求 ID、总耗时、请求的各步骤（同 §6.6.8 请求那一行） |
| `image` | 查询图：`source`（`file` / `url`）、`name`、`bytes`、服务端解码后的 `width`、`height` |
| `request` | 收到的参数，没传的为 `null` |
| `search` | 搜自建库实际用的参数（整图和每个框一样，只有阈值各用各的）：`scene`、`scene_name`、`top_k`、`full_score_threshold`、`region_score_threshold`（这一次用的，`0` 为不设）、`configured_full_score_threshold`、`configured_region_score_threshold`（配置里的，业务搜图接口用的就是它们；这一节写错时为 `null`）、`model`、`collection`、`dim`、`distance`、`encoder` |
| `whole_image` | `results` 条数；`candidates[]`：`id`、`similarity`、`status`、`hit`（同 `POST /api/search` 的 `items[]`） |
| `detection` | 实际用的检测参数；`detector`（`GROUNDINGDINO_CONFIG` 的 NMS、去容器框等）；`boxes[]`：`label`、`score`、`box`、`status` |
| `region_search` | `results` 合并后的条数；`regions[]` 和 `detection.boxes` 里 `status=used` 的框一一对应：`ok`、`error`、`detail`、`elapsed_ms`、`candidates[]` |
| `recipe` | `threshold`、`model_path`、`labels_path`、`names`；`regions[]` 同样和用到的框一一对应：`candidates[]`（菜名和相似度）、`accepted` |
| `fallback` | `status`、`error`、`detail`（同 `answer.fallback`），`search_num`、`timeout_s`、`filter_enabled`、`filter_threshold`、`results`、`timing[]` |
| `answer` | 业务搜图会返回的响应（§6.6.3） |

`whole_image`、`detection`、`region_search`、`recipe` 都有 `status`（`done` 跑完 / `failed` 失败 / `skipped` 没有做）、`reason`（失败或没有做的原因，遮盖了密钥，最长 500 字符）、`used`、`timing[]`（这一步自己的阶段）。

| `candidates[].status` | 含义 |
|---|---|
| `returned` | 在这一步的结果里 |
| `below_threshold` | 相似度低于这一步的阈值（整图阈值或区域阈值） |
| `not_found` | 过了阈值，但数据库里没有这张图，或它不在这个场景里（向量库落后于数据库，用「数据核对」查）；`hit` 为 `null` |
| `duplicate` | 只有区域搜索：另一个框搜到同一张图且相似度更高，合并时留那一条 |
| `over_top_k` | 只有区域搜索：合并后排在 `top_k` 之后 |

| `boxes[].status` | 含义 |
|---|---|
| `used` | 区域搜索和菜谱识别用它，依次是 #1、#2…… |
| `too_small` | 有一边小于 `min_side`（16）像素 |
| `over_limit` | 按置信度排在 `max_regions` 之后 |

错误：整图搜索失败、参数不合法、图片下载失败等和业务搜图一样（§6.6.4）。目标检测、区域搜索、菜谱识别失败写在那一步里，Global 失败写在 `fallback` 里，都不让请求失败。Global 只在业务搜图会兜底时（`global_fallback=true` 且都没有结果）才调用。

日志：各步骤的那几行和业务搜图一样（同一个 `trace_id`）。请求自己的头尾两行也和业务搜图一样（logger `svc.auto_search_trace`）：第一行入参，标题 `模型工具·业务搜图(上传文件)开始` / `模型工具·业务搜图(图片链接)开始`，`参数=` 里另有这次换的配置值；最后一行耗时，标题 `模型工具·业务搜图(上传文件)` / `模型工具·业务搜图(图片链接)`。按标题和业务方的请求区分开。

前端「阈值调节」（2026-12-10）：跑完一次后，结果上方有整图、区域两个阈值（滑块 0.30–1、数值、「不设阈值」），初值是这次调用用的，旁边列出配置值。拖动时按这次返回的候选在浏览器里重算，不重新调用：整图和每个框都列了不设阈值时最相近的 `top_k` 张，按服务端的规则重新判断每张图的去向（相似度低于阈值为 `below_threshold`；区域合并时同一张图留相似度最高的框，相同时留前面的框，取前 `top_k` 条）、各步结论和 `answer`。算不出来的两种情况会说明，并给出「按这组阈值重新运行」：这次调用整图不设阈值、后面几步没有跑；需要 Global 兜底而这次调用没有调 Global。重新运行时把这组阈值填进左边的参数（等于配置值的留空）。「图搜图 → 业务搜图」的「调阈值看效果」带上查询图（或链接）、场景和 `top_k` 打开这里。

代码：路由 `backend/app/api/v1/tools.py`，编排 `backend/app/api/services/auto_search_trace.py`，测试 `backend/tests/test_auto_search_trace.py`；前端 `frontend/src/features/model-tools/`（`AutoSearchView.tsx`、`AutoSearchFields.tsx`、`autoTrace.ts` 的 `retune`）。


<a id="batch-search"></a>

## 6.7 多图搜索：一次请求多张查询图，自建库（2026-11-15 · 本地实现）

自动化验证命令及真实环境验收步骤见[本轮验收说明](image-search-batch-config-acceptance.md)，已执行结果见[验收记录](image-search-batch-config-verification-2026-11-15.md)。

一次请求带多张查询图，每张图各自在自建库里检索（服务端同时处理几张，见 §6.7.2），整批共用一个检测场景、`top_k` 和相似度阈值。不调用现网 Global。原有 `POST /api/search`（单张）不变；每张图的结果和单张接口一样。

代码：路由 `backend/app/api/v1/batch_search.py`，编排 `backend/app/api/services/batch_search.py`，wire `backend/app/schemas/batch_search.py`；检索用例 `SearchImageUseCase` 新增 `check`（先校验整批共用的参数），每张图仍走 `execute`。编排里并发检索的部分是 `search_images`（同一文件），供其他要一次检索多张图的流程复用，如对一张图做目标检测后检索各个裁剪图（内存里的图片用 `QueryImage.from_bytes` 包装）。

### 6.7.1 请求

| 接口 | 请求体 |
|---|---|
| `POST /api/search/batch/files` | `multipart/form-data`：字段名 `files` 重复 1–30 次（每张最大 15 MB），加下表其余字段（表单字段） |
| `POST /api/search/batch/urls` | `application/json`：`image_urls`（1–30 个 http(s) 地址）加下表其余字段；**未知字段返回 422** |

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `files` / `image_urls` | 文件（可重复）/ `string[]` | 必填 | 查询图片，1–30 张。数量超限：`files` 返回 `VALIDATION_ERROR` 422（由服务检查），`image_urls` 返回 422（请求体校验） |
| `scene` | `string` | `general` | 检测场景 code，整批共用；未知或停用返回 `SEARCH_UNKNOWN_SCENE` 422（整个请求失败，不读任何图片） |
| `top_k` | `integer` | `10` | 每张查询图最多返回多少条，1–50（同 `POST /api/search`） |
| `score_threshold` | `number` | 0.55 | 整批共用，规则同 `POST /api/search`（§3.2.1）：`0` 不设阈值，其余 0.30–1，超出返回 `SEARCH_BAD_SCORE_THRESHOLD` 422 |
| `trace_id` | `string` | 服务端生成 | 整批共用一个，规则同 §6.6.1 |

### 6.7.2 流程

1. 先校验整批共用的参数（`top_k`、场景、阈值）；不合法时整个请求按统一错误格式返回，不读任何图片。
2. 每张图：读取上传（或下载链接）→ 自建库检索。同时最多处理 5 张（`SEARCH_CONCURRENCY`），一张做完下一张接上；一张图轮到它时才读取，所以内存里最多同时放 5 张。`results` 仍按请求顺序，与完成先后无关。
3. 某一张图读不出、下载失败或无法解码，只影响它自己：`results[i].ok=false` 并给出 `error`、`detail`，其余照常，请求仍返回 200。
4. 整个请求失败的情况：检索服务未就绪（`NOT_READY` 503）、第 1 步的参数错误、图片数量超限，以及**所有图片都因为同一个服务故障而失败**（`SEARCH_QDRANT_FAILED` / `SEARCH_POSTGRES_FAILED` 502、`VECTOR_DIM_MISMATCH` / `EMBEDDING_MODEL_MISMATCH` 503 等）——这时直接返回该错误，而不是在每一项里重复一遍。

日志：整个请求写一行耗时（logger `svc.batch_search`，同时写平台日志），各步骤是整批图片的累计，按请求顺序合并；图片同时处理，所以各步骤相加可能超过总耗时。有图片失败时这一行按 WARNING 输出：

```text
批量搜图(上传文件) | embedding推理 0.212s | vector搜索 0.041s | 后处理 0.016s | 总耗时 0.083s | 参数=scene=general, top_k=10, score_threshold=0.55, images=5, succeeded=5, matched=4, failed=0 | trace_id=9d1f…
```

### 6.7.3 响应（`BatchSearchResponse`）

| 字段 | 类型 | 说明 |
|---|---|---|
| `ok` | `boolean` | 请求完成为 `true`（个别图片失败也是 `true`） |
| `trace_id` | `string` | 同响应头 `X-Trace-Id` |
| `scene` | `string` | 实际使用的场景 code |
| `outputs_heating` | `boolean` | 结果是否带加热信息，按场景配置 |
| `top_k` / `score_threshold` | `integer` / `number` | 实际使用的值；`score_threshold` 为 `0` 表示没有设阈值 |
| `total` / `succeeded` / `matched` / `failed` | `integer` | 查询图片数 / 检索完成的（`ok=true`，含没有结果的）/ 其中有结果的 / 没能检索的 |
| `results` | `array` | 每张查询图一项，顺序同请求 |

`results[]`（`BatchSearchResult`；只出现它那种情况的字段）：

| 字段 | 出现 | 说明 |
|---|---|---|
| `index` | 总是 | 这张图在请求里的序号，从 0 开始 |
| `input` | 总是 | 上传时是文件名，链接时是图片地址 |
| `ok` | 总是 | `true` 检索完成；`false` 这张图没能检索 |
| `elapsed_ms` | 总是 | 这张图读取（或下载）加检索的耗时，毫秒。从这张图开始处理算起（不含等空位）；几张图同时处理时会互相等 GPU，所以可能比单独搜这一张时长，整批仍更快 |
| `source` | `ok=true` | `self` 有结果；`empty` 没有达到阈值的结果 |
| `items` | `ok=true` | 结果卡，同 `POST /api/search` 的 `items`（§6.1.1），`empty` 时为 `[]` |
| `message` | `ok=true` 且没有结果 | 给人看的说明 |
| `error` / `detail` | `ok=false` | 错误码和说明，如 `SEARCH_BAD_IMAGE`、`EMPTY_FILE`、`FILE_TOO_LARGE`、`INVALID_URL`、`FORBIDDEN_HOST`、`DOWNLOAD_FAILED`、`DOWNLOAD_TIMEOUT` |

### 6.7.4 示例

```shell
curl -X POST "http://<host>:8320/api/search/batch/files" \
  -F "files=@a.jpg" -F "files=@b.jpg" -F "files=@not-an-image.txt" \
  -F "scene=oven" -F "top_k=5"
```

```json
{"ok": true, "trace_id": "9d1f…", "scene": "oven", "outputs_heating": true, "top_k": 5, "score_threshold": 0.55,
 "total": 3, "succeeded": 2, "matched": 1, "failed": 1,
 "results": [
   {"index": 0, "input": "a.jpg", "ok": true, "source": "self", "items": [{"tags": "带骨", "description": "煎牛排", "original_url": "https://…", "similarity": 0.83, "details": {"id": "0cf457e2-…", "category": "牛排", "…": "…"}}], "elapsed_ms": 182.4},
   {"index": 1, "input": "b.jpg", "ok": true, "source": "empty", "items": [], "message": "no local matches for scene=oven", "elapsed_ms": 95.1},
   {"index": 2, "input": "not-an-image.txt", "ok": false, "error": "SEARCH_BAD_IMAGE", "detail": "embed failed: …", "elapsed_ms": 3.2}
 ]}
```

```http
POST /api/search/batch/urls
Content-Type: application/json

{"image_urls": ["https://example.com/a.jpg", "https://example.com/b.jpg"], "scene": "general", "top_k": 10}
```

### 6.7.5 前端

「图搜图 → 批量搜索」对队列里的每张图使用所选的搜索目标：**自建库**走本接口（每次请求最多 5 张，队列最多 30 张，每组响应后更新逐图进度）；现网 Global、业务搜图仍然逐张请求原接口。「停止」立即取消前端对当前请求的等待，把进行中的图片标为已停止；服务端已开始的检索可能继续。继续或重试时会重新请求这些未完成的图片。改了目标、场景或阈值后，已有结果保留；「全部重新搜索」按当前设置把队列重跑一遍。

---

<a id="config-transfer"></a>

## 6.8 配置的下载与上传：类别树、场景配置（2026-11-15 · 本地实现）

自动化验证命令及真实环境验收步骤见[本轮验收说明](image-search-batch-config-acceptance.md)，已执行结果见[验收记录](image-search-batch-config-verification-2026-11-15.md)。

用文件修改配置、做备份：把类别树或场景配置下载成 JSON，编辑后再上传；或把备份导入另一套库。

代码：导入用例 `backend/app/services/retrieval/import_categories.py`、`import_scenes.py`（报告 `import_report.py`），HTTP 适配 `backend/app/api/services/categories.py`、`scenes.py`，wire `backend/app/schemas/config_import.py`。导入不走新的写库路径：逐项调用现有的类别 / 场景管理用例（`ManageCategoriesUseCase`、`ManageScenesUseCase`），所以校验、事务、目录写锁都和页面上逐条操作一样。

### 6.8.1 下载（文件格式）

下载由前端从 `GET /api/categories`、`GET /api/scenes` 的数据生成，没有新的下载接口；直接保存这两个 GET 的响应体也是合法的导入文件。

**类别树**（「食材管理 → 下载类别树」，`category-tree-<时间>.json`）：

```json
{"schema_version": 1, "kind": "category_tree", "exported_at": "2026-11-15T08:00:00.000Z", "category_count": 603,
 "root_codes": ["ingredient", "dish", "dessert", "beverage", "mixed", "other"],
 "heating_groups": [{"id": 2, "code": "grill", "name": "烤"}],
 "categories": [
   {"id": 1, "parent_id": null, "code": "ingredient", "path": "1", "name": "食材",
    "names": [{"lang": "zh", "name": "食材", "kind": "primary"}], "cuisines": [], "heating_group": null,
    "sort_order": 0, "is_active": true, "image_count": 0, "scene_rule_count": 0, "created_at": "…", "updated_at": "…",
    "children": [{"id": 12, "parent_id": 1, "code": "ingredient.meat", "…": "…", "children": []}]}
 ]}
```

同一个对话框还提供给人看的拓扑图（不能导入）：文字版 `category-topology-<时间>.txt`（树形线条，一行一个类别）、图像版 `.svg`（矢量）和 `.png`（位图；类别特别多、超出浏览器画布上限时只有 SVG），以及把四个文件加说明打成一个 ZIP。

**场景配置**（「场景管理 → 下载配置」，`scene-config-<时间>.json`）：

```json
{"schema_version": 1, "kind": "scene_config", "exported_at": "…", "default_scene": "general", "scene_count": 2,
 "scenes": [
   {"id": 2, "code": "oven", "name": "一体机", "description": null, "include_all": false, "outputs_heating": true, "is_active": true,
    "created_at": "…", "member_count": 1280,
    "labels": [{"id": 5, "code": "steak", "name": "牛排", "sort_order": 0, "is_active": true, "rule_count": 1}],
    "rules": [{"id": 9, "category": {"id": 137, "code": "ingredient.meat.beef", "name": "牛肉"}, "cuisine": null, "label": {"id": 5, "code": "steak", "name": "牛排"}},
              {"id": 10, "category": null, "cuisine": "chinese", "label": null}]}
 ]}
```

`schema_version` 和 `kind` 可以没有（GET 的响应体就没有）；有的话 `schema_version` 必须是 `1`，`kind` 必须和接口对应，否则返回 `VALIDATION_ERROR` 422。

### 6.8.2 上传接口

| 接口 | 查询参数 | 请求体 |
|---|---|---|
| `POST /api/categories/import` | `dry_run`（默认 `true`） | `application/json`：类别树文件的内容（JSON 对象） |
| `POST /api/scenes/import` | `dry_run`（默认 `true`）、`prune`（默认 `false`） | `application/json`：场景配置文件的内容（JSON 对象） |

- `dry_run=true`（默认）：什么都不写，返回将要发生的变更；`dry_run=false` 才写入。页面上是「先预览、确认后导入」两步。
- 逐项写入，每一项是它自己的一个事务：某一项失败只影响它自己（和依赖它的子项），其余照常；**不是整体原子**。重新导入同一份文件是幂等的，会从没做完的地方接着做。写入中途数据库出错时整个请求返回该错误（502），已经写入的保留。
- 不用文件里的 `id` 匹配数据库记录，一律按编码匹配，所以备份可以导入另一套库（两边 id 不同）。类别平铺文件的 `id` / `parent_id` 只用于还原文件内部的父子关系；`path`、计数、时间等导出信息不参与写入。
- 类别最多 5000 个节点，最大深度 32（根节点深度为 0）；超过数量或嵌套深度上限时整个请求返回 `VALIDATION_ERROR` 422。通过平铺父级引用形成的过深链或循环，作为相关节点的错误报告。
- 场景最多 200 个，超过时整个请求返回 `VALIDATION_ERROR` 422。每个场景的 `labels`、`rules` 各最多 5000 项；子列表类型错误或超限时，在报告中记该列表的错误，该列表不导入也不 prune，其余可处理的内容照常。
- 预览根据当时的目录状态计算，不预留编码或锁定后续写入；确认导入时重新校验，因此并发修改、引用或服务状态变化可能使实际报告和预览不同。

**类别树的规则**（按编码匹配，不分大小写）：

| 文件里的节点 | 行为 |
|---|---|
| 编码在库里没有 | 新建在它所嵌套的节点下；字段取文件里的，缺省同 `POST /api/categories`（只给了 `name` 时作为中文主名） |
| 编码在库里已有 | 只比较文件里**给了**的字段：`names`（整体替换）、`cuisines`、`heating_group`（按加热组的 `code`）、`sort_order`、`is_active`，不同才更新；没给的字段不动 |
| 库里有、文件没列出 | 不动，在 `not_in_file` 里列出 |
| 已有类别在文件里换了父节点 | 这一项报错、保持原位（移动会重写整棵子树的编码，请在页面上操作）；它下面的节点照常处理 |

父节点的认定顺序：嵌套在谁的 `children` 里 → 自己的 `parent_code`（`null` 为根）→ `parent_id` 指向本文件里某个节点的 `id`（`GET /api/categories` 的平铺列表就是这种）→ 都没有则为根。嵌套位置与非空字符串 `parent_code` 矛盾，或 `parent_id` 指向文件中不存在的节点时，该节点报错。只保留部分平铺节点时，应保留它们的上级节点，或改用 `parent_code`。不移动、不改编码、不删除类别。改了菜系时同 `PATCH`：其下已入库图片的场景归属在同一事务里重算，全部节点处理完后一次性把有变化的图片推到向量库，结果在 `scene_sync`。

**场景配置的规则**：

| 对象 | 匹配 | 行为 |
|---|---|---|
| 场景 | `code` | 没有则新建；已有则把文件里给了且不同的 `name`、`description`、`include_all`、`outputs_heating`、`is_active` 更新（默认场景的保护规则同 `PATCH`，违反时这一项报 `SCENE_PROTECTED`） |
| 场景类别 | 场景内的 `code` | 没有则新建；已有则更新 `name`、`sort_order`、`is_active` |
| 规则 | 场景内的目标：`category.code`（不分大小写）或 `cuisine` | 没有则新建；已有则只能改映射的场景类别（`label` 给 `null` 清空，不带 `label` 键则不动） |

规则里的类别必须已经在类别树里（先导入类别树），`label` 必须是本场景的场景类别（文件里的或库里已有的）；`category`、`label` 可以写成 `{"code": "…"}` 或直接写编码字符串。只有类别规则能映射 `label`，菜系规则携带非空 `label` 时该规则报错。文件里没带的 `labels` / `rules` 列表不动。`prune=true` 时，对文件列出的场景，删除文件里没列出的规则（该场景带 `rules` 列表时）和场景类别（带 `labels` 列表时；仍被规则引用的报 `SCENE_IN_USE`）。**场景本身从不删除**，文件没列出的场景在 `not_in_file` 里列出。一个场景内的顺序：场景 → 场景类别 → 规则 →（prune）删规则 → 删场景类别。

### 6.8.3 响应（两个接口同形）

| 字段 | 类型 | 说明 |
|---|---|---|
| `ok` | `boolean` | 请求完成为 `true`（有的条目没导入也是 `true`，看 `summary.error` 和 `rows`） |
| `dry_run` | `boolean` | `true`：只是预览 |
| `summary` | `object` | `total`（本次遍历到的文件条目数：类别节点；或场景 + 场景类别 + 规则）、`create`、`update`、`delete`、`unchanged`（和库里一致，不出现在 `rows` 里）、`error`、`not_in_file` |
| `rows` | `array` | 有变更或有问题的条目，最多 1000 行（有问题的优先保留）；超出时 `rows_truncated=true`，`summary` 仍是完整计数 |
| `rows_truncated` | `boolean` | `rows` 是否因 1000 行上限截断，默认 `false` |
| `not_in_file` | `array` | 库里有、文件没列出的类别（或场景）`{id, code, name}`，最多 200 个 |
| `scene_sync` | `object \| null` | 仅类别：写入时改了菜系才有，字段同 `PATCH /api/categories/{id}` 的 `scene_sync` |
| `prune` / `sync_required` | `boolean` | 仅场景：本次的 `prune`；`sync_required=true` 表示要 `POST /api/scenes/sync` 后才作用到已入库图片（预览时是写入后会得到的值） |

`summary.total` 不含 prune 删除的库内对象；场景本身校验失败时，其下未遍历的 `labels` / `rules` 也不计入。无效子列表可独立产生错误行，因此不要用各 action 的计数之和推算 `total`。

`rows[]`：`kind`（`category` / `scene` / `label` / `rule`）、`key`（类别编码；场景编码；`场景/场景类别编码`；`场景/category:类别编码` 或 `场景/cuisine:菜系`）、`action`（`create` / `update` / `delete` / `error`）、`name`、`scene`、`where`（在文件里的位置，如 `categories[0].children[2]`）、`changes`（`[{field, before, after}]`，值是给人看的字符串）、`error` + `detail`（`action=error` 时的错误码和说明，如 `VALIDATION_ERROR`、`CATEGORY_CODE_EXISTS`、`SCENE_PROTECTED`、`SCENE_IN_USE`）。

### 6.8.4 示例

```shell
# 备份
curl "http://<host>:8320/api/categories" -o categories.json
curl "http://<host>:8320/api/scenes" -o scenes.json
# 预览（默认 dry_run=true），确认后写入
curl -X POST "http://<host>:8320/api/categories/import" -H "Content-Type: application/json" --data-binary @categories.json
curl -X POST "http://<host>:8320/api/categories/import?dry_run=false" -H "Content-Type: application/json" --data-binary @categories.json
curl -X POST "http://<host>:8320/api/scenes/import?dry_run=false&prune=false" -H "Content-Type: application/json" --data-binary @scenes.json
```

只改几个节点时，文件可以只留它们（已有节点的上级只需要 `code`）：

```json
{"categories": [{"code": "ingredient", "children": [{"code": "ingredient.meat", "children": [
  {"code": "ingredient.meat.beef", "sort_order": 5, "is_active": false},
  {"code": "ingredient.meat.venison", "name": "鹿肉"}]}]}]}
```

```json
{"ok": true, "dry_run": true,
 "summary": {"total": 4, "create": 1, "update": 1, "delete": 0, "unchanged": 2, "error": 0, "not_in_file": 599},
 "rows": [
   {"kind": "category", "key": "ingredient.meat.beef", "action": "update", "name": "牛肉", "scene": null, "where": "categories[0].children[0].children[0]",
    "changes": [{"field": "sort_order", "before": "0", "after": "5"}, {"field": "is_active", "before": "true", "after": "false"}], "error": null, "detail": null},
   {"kind": "category", "key": "ingredient.meat.venison", "action": "create", "name": "鹿肉", "scene": null, "where": "categories[0].children[0].children[1]",
    "changes": [{"field": "names", "before": null, "after": "鹿肉[zh]"}, {"field": "parent", "before": null, "after": "ingredient.meat"}], "error": null, "detail": null}],
 "rows_truncated": false, "not_in_file": [{"id": 3, "code": "dish", "name": "菜品"}], "scene_sync": null}
```


## 6.9 数据核对：PostgreSQL、Qdrant、对象存储与模型版本是否一致（2026-11-26 · 本地实现）

只读：只报告，不修复；报告里每一项都说明去哪里修（后台对账、「模型版本」生成向量、「场景管理」全量同步、重新上传）。核对在 API 进程的后台线程里跑，一个进程同一时间只跑一次，结果（最近一次）只在内存里，重启后清空。运行时 `app/bootstrap/consistency.py`，规则 `app/services/retrieval/consistency.py`，wire `app/schemas/consistency.py`，SQL `app/repositories/consistency.py`。

**连的是本进程实际在用的**：PostgreSQL 用目录的存储；Qdrant 用**启动时**的 `QDRANT_CONFIG`（和检索、入库、模型版本一样只在启动时读取；配置里——含 Nacos 热更新——的地址不同时报告 `restart_required`）；对象存储用检索服务的。两台服务器共用一个 PG 时，在两边各核对一次，对比 `connections.qdrant.url`。

| 接口 | 说明 |
|---|---|
| `GET /api/consistency` | `{ok, check}`：`check` 为 null（还没核对过）或 `{state: running\|stopping\|done\|stopped\|failed, started_at, finished_at, options, progress: {phase, done, total, label}, error, report}`；`report` 在结束（done / stopped）后才有 |
| `POST /api/consistency/check` `{vectors?, files?, orphans?, content?, encoders?}` | 默认 `vectors / files / orphans / encoders` 为 true、`content` 为 false。正在跑时 `CONSISTENCY_CHECK_RUNNING` 409；没有 PostgreSQL `NOT_READY` 503；`content` 不带 `files`、或三项（vectors / files / encoders）全关：`VALIDATION_ERROR` 422 |
| `POST /api/consistency/check/stop` | 当前这一批之后停下，已核对的部分照样出报告（`complete=false`）；没有在跑时原样返回 |

**核对什么**（每个在用版本：building / ready / current，各自的 collection）：

| 方向 | 结果 | 含义 |
|---|---|---|
| PG → Qdrant（按 id 每 500 张一段，每个 collection 读一次 payload） | `missing` | 没有点，也没有写入记录 |
| | `lost` | 有写入记录（`image_embeddings`），没有点 |
| | `unrecorded` | 有点，没有写入记录 |
| | `ledger_behind` | 写入记录的 `synced_version` < `payload_version`：对账 / 生成向量会补推 |
| | `stale_payload` | 写入记录说是最新的，点的 payload 却和 PG 算出的（`build_qdrant_payload`）不同：不会自动补推 |
| | `vs_current.only_current / only_this` | 和当前版本比，只有一边有点的图片 |
| Qdrant → PG（`orphans`：翻遍 collection 的点 id） | `orphan_points` | 点对应的图片不在 `images` 也不在 `image_deletions`（含非 uuid 的点） |
| | `pending_points` | 图片在删除队列里 |
| PG → 对象存储（`files`：原图、缩略图各一次 HEAD，16 个并发） | `missing_original / missing_thumb` | 对象不在（或 0 字节） |
| | `unreadable` | 说不清在不在（403、网络）；`first_error` 是第一个原因 |
| | `content_mismatch` | `content` 时下载原图，SHA-256 和 `images.sha256` 不同 |
| 对象存储 → PG（`orphans`：ListObjects `{key_prefix}/original/`、`thumb/`，每个目录最多 100 万个） | `orphan_files` | 没有图片行或删除队列引用的对象 |
| | `pending_files` | 只有删除队列引用 |
| 编码器（`encoders`） | `encoder.status` | 版本的编码器已在内存里（配置的或检索在用的）时，重算最近写入的 5 张已存原图，最低余弦 ≥ 0.9999 为 `ok`，否则 `mismatch`；没加载 `not_loaded`，原图读不到 `unchecked` |
| collection | `qdrant.exists / dim / distance / points / matches`、`stray_collections` | 和 `embedding_models` 登记的维度、距离对比；这个 Qdrant 上不属于在用版本的 collection（已下线版本留下的标出版本） |

每类结果给总数和前 20 个 id（文件给对象 key）。**并发**：入库先传文件，再在一个事务里写 PG 和 Qdrant 后提交，所以核对可能看到还没提交的点或文件；最后对 `orphan_points` / `orphan_files` 再查一次 PG（最多各 5 万个），期间提交了的不算。

**`report.issues`**（最严重的在前，前端按 `code` 给说明和去哪里修）：`error`——`postgres_unreachable`、`qdrant_unreachable`、`storage_unreachable`、`qdrant_restart_required`、`no_current_model`、`version_unreadable`、`collection_missing`、`collection_mismatch`、`encoder_mismatch`、`missing_original`、`files_unreadable`、`content_mismatch`；`warn`——`retrieval_not_ready`、`serving_not_current`、`deletion_queue`（最早一条超过 1 小时）、`missing_vectors`（building 为 info）、`lost_vectors`、`unrecorded_vectors`、`stale_payloads`、`orphan_points`、`versions_differ`（building 为 info）、`weights_unavailable`、`retired_collection_left`、`collections_unlisted`、`missing_thumb`、`file_list_failed`、`check_incomplete`；`info`——`ledger_behind`、`pending_points`、`stray_collections`、`files_unchecked`（mock 驱动没有 `mock_mirror_dir`）、`orphan_files`、`pending_files`、`file_list_truncated`。`report.status`：有 error 为 `error`，否则有 warn 为 `warn`，否则 `ok`。错误信息遮盖配置里的密码和 api_key、截到 300 字。新错误码 `CONSISTENCY_CHECK_RUNNING` 409。

**前端**：数据管理「数据核对」页（`?view=consistency`）：选核对项 → 开始（每 1.5 秒刷新进度，可停止）→ 总结、本进程连着的 PG / Qdrant / 对象存储 / 检索在用版本、要处理的事（可展开前 20 个 id 并复制，按钮跳到修复的页面）、各版本向量库对照表、文件计数、其他 collection。

**部署**：没有数据库迁移；需要重启包含新路由的后端。`files` 对每张图发两次 HEAD，一万张图约几十秒；`content` 会把每张原图下载一次，图多时很慢。对象存储的密钥需要 HeadObject、GetObject，列多余文件还要 ListBucket。

## 6.10 按图片地址入库：现网搜索结果直接入库（2026-11-27 · 本地实现）

现网 Global 的结果（含业务搜图的 Global 兜底）存进自建库：前端把同一张图的地址按顺序发给后端，后端取第一张能用的，存成 JPEG 后走普通入库（S3 + PG + 当前 collection）。代码：取哪个地址、存成什么格式 `app/services/retrieval/index_url.py`，转码 `storage_upload.to_jpeg`，HTTP `app/api/services/retrieval.py` `index_from_urls`，wire `app/schemas/retrieval.py` `IndexUrlRequest` / `IndexUrlResponse`；前端 `frontend/src/features/result-import`。

### 6.10.1 请求 `POST /api/index/url`（JSON）

| 字段 | 必填 | 说明 |
|---|---|---|
| `urls` | 是 | 同一张图的地址，1–10 个（每个最长 8192 字符），按顺序尝试：原图在前，缩略图按尺寸从大到小——前端 `getImageSources`：`original_url`，再 `details.images[]` 的 large → medium → small → 其他尺寸（如 tiny）；与后端 `app.utils.image.iter_image_urls` 同序 |
| `filename` | 否 | 入库记录（`index_tasks.filename`）显示的名字，最长 255；不传为第一个地址。前端传结果标题 |
| `image_format` | 否 | `jpg`（默认）：已是 JPEG 的字节原样存，其他格式转成 JPEG；`original`：JPEG / PNG / WebP / GIF 原样存，存储 key 没有扩展名的格式（BMP、AVIF 等）仍转成 JPEG。前端不传 |
| `category`、`label_status`、`tags`、`description`、`license`、六个食物字段、`scene` / `scenes` | 否 | 同 JSON 入库（§3.1；共用 `IndexAnnotationFields`）；食物数量是严格的整数 |
| `source_type` | 否 | 默认 **`external`**（外部图搜）。`external` 因此列入代码直接用到的取值（`app.core.enums.EDITABLE_ENUMS`），不能从 `enums.yaml` 删除 |

### 6.10.2 流程

1. 检索栈未就绪：`NOT_READY` 503，什么都不下载。
2. 逐个下载：和按 URL 搜图同一个下载器（`app.clients.public_image.fetch_image`：只允许公网地址、端口 80/443、最大 15 MB、内容校验为图片）。每个地址最多 15 秒（`DEFAULT_TIME_OUT`），一个请求所有地址合计最多 60 秒，用完后剩下的地址记为「没有尝试」。下载失败、超时、超过大小、不是图片、转码失败，都换下一个。
3. 转码（默认 `jpg`）：按 EXIF 方向转正，透明处铺白底（直接丢 alpha 会变黑），动图取第一帧，保留 ICC 配置，quality 95；同样的输入得到同样的字节。
4. 入库：同 `POST /api/index/file`（`execute_file`；下载在向量写入闸门之外，只有入库在闸门里）。图片 id 是存下来的字节（JPEG）的 SHA-256，同一张图再入库得到同一个 id（`created=false`，沿用首次的标注）。原图 key `original/{shard}/{id}.jpg`，上传带 `Content-Type: image/jpeg`；缩略图照旧（512px WebP）。成功、失败都记一行 `index_tasks`。
5. 每个地址都没取到：记一行失败的 `index_tasks`（`error_code=INDEX_SOURCE_UNAVAILABLE`），返回 502。

**顺带（所有入库）**：原图上传时按文件头设 `Content-Type`（JPEG / PNG / WebP / GIF；认不出的格式如 BMP 不设，和以前一样），浏览器打开 `original_url` 直接显示。

### 6.10.3 响应与错误

同 `IndexResponse`（`indexed` 一项，`failed` 总是空），另有：

- `source`：`{url, index, media_type, converted}`——用上的地址（规范化后）、它在 `urls` 里的位置（0 一般是原图）、下载到的格式、是否转成了 JPEG。
- `attempts`：`[{url, error, detail}]`——在它之前没取到图的地址，按请求顺序。

| 错误码 | HTTP | 说明 |
|---|---|---|
| `INDEX_SOURCE_UNAVAILABLE`（新） | 502 | 每个地址都没取到图。`detail` 逐个列出（`#1 DOWNLOAD_FAILED: …`），`errors` 是每个地址的 `{url, error, detail}`。错误结构的 `errors` 从这一版起也用于 `AppError` 自带的逐项原因；内部错误码（公开信息固定的那些）从不带 |
| `VALIDATION_ERROR` | 422 | `urls` 为空、超过 10 个、有空串，`image_format` 不认识，食物数量不是整数等（字段级 `errors`） |
| `NOT_READY` | 503 | 检索栈未就绪 |
| 入库本身的错误 | — | 同 `/api/index/file`（`INDEX_UNKNOWN_SCENE`、`INDEX_QDRANT_FAILED`、`INDEX_POSTGRES_FAILED` 等） |

### 6.10.4 示例

```json
POST /api/index/url
{"urls": ["https://p3-search.example/pumpkin", "https://p11.example/pumpkin~896x896.jpeg", "https://p11.example/pumpkin~448x448.jpeg"],
 "filename": "永佳 青贝贝南瓜 400g", "category": "ingredient.vegetable.pumpkin", "label_status": "verified", "tags": ["南瓜"]}

200
{"ok": true, "trace_id": "…", "failed": [],
 "indexed": [{"id": "…", "filename": "永佳 青贝贝南瓜 400g", "original_url": "https://…/original/3f/….jpg", "thumb_url": "https://…/thumb/3f/….webp",
              "category_id": 3, "scenes": ["general"], "label_status": "verified", "width": 896, "height": 896, "created": true, "…": "…"}],
 "source": {"url": "https://p11.example/pumpkin~896x896.jpeg", "index": 1, "media_type": "image/jpeg", "converted": false},
 "attempts": [{"url": "https://p3-search.example/pumpkin", "error": "DOWNLOAD_FAILED", "detail": "Image download failed (upstream HTTP 403)."}]}

502
{"ok": false, "error": "INDEX_SOURCE_UNAVAILABLE", "trace_id": "…",
 "detail": "none of the 2 image URLs gave a usable image; #1 DOWNLOAD_TIMEOUT: The image download timed out. | #2 UNSUPPORTED_MEDIA_TYPE: The remote file is not a valid supported image.",
 "errors": [{"url": "https://p3-search.example/pumpkin", "error": "DOWNLOAD_TIMEOUT", "detail": "The image download timed out."},
            {"url": "https://p11.example/pumpkin~896x896.jpeg", "error": "UNSUPPORTED_MEDIA_TYPE", "detail": "The remote file is not a valid supported image."}]}
```

### 6.10.5 前端

图搜图里，现网 Global 的结果和业务搜图的 Global 兜底结果（不是图库里的图片、有安全的图片地址）可以入库：卡片标题行的上传按钮、列表视图的「入库」、详情的「入库并标注」在详情弹窗里打开标注表单（与「上传与导入」同一个 `AnnotationForm`；来源默认 `external`，单张默认「已核验」），和规则不同的场景勾选在入库后写成人工纳入 / 排除（`PUT /api/images/{id}/scene-memberships/{scene_id}`，同 §6.2）。勾选多张后「入库所选」用同一份标注逐张请求（默认「自动标注」），可取消、可「仅重试失败」，跑完清空勾选。入库后卡片和表格行标「已入库」，详情显示用的是原图还是缩略图、是否转成 JPEG 和图片 ID，「编辑标注」打开图库的图片编辑（§6.3）。这些标记按搜索响应保存（批量搜索每张查询图各自一份），重新搜索后清空。

`external_candidates`（§2.12、§6.1.3）的暂存审核队列不在本刀：在详情里看过再入库，相当于人工 accept 后直接按 `source_type=external` 普通入库，不写候选表、不传 `staging/`。

**部署**：没有数据库迁移；需要重启后端（新路由）。`enums.yaml` 的 `source_type` 必须保留 `external`（仓库自带的文件一直有；单独挂载的文件要确认，否则枚举文件校验失败）。


## 7. 明确不作本刀范围（含 M0 OUT OF SCOPE）

| 项 | 归属 |
|---|---|
| MySQL→PG 数据迁移脚本 / 旧数导入 | **OUT OF SCOPE（M0）**；空库重建；附录 M 仅历史对照 |
| FlyB 空兜底工作流 / 接口编排 | **OUT OF SCOPE（M0）**；search 空即 empty |
| 真传 S3/OSS SDK 与桶策略 | 另刀 |
| FE 结果卡**像素级 UI** / 旧 §9 wire 复活 | 像素级仍另刀；§9 已作废；**字段级 wire 见 §6.1** |
| 业务代码、自测、git commit | **禁止**（本契约刀） |
| 抽油烟机 `range_hood` 规则明细 | 待配置 |

---

## 附录 M · 历史字段对照（**非迁移工单** · M0：不做脚本）

> 仅便于读旧 SSOT / 旧库时对照命名。**禁止**把本表当成 MySQL→PG 迁移范围；本轮空库重建，旧 MySQL 数据清零。

| MySQL / MVP | PG v0.1 | 备注 |
|---|---|---|
| `images.id` BIGINT | 新 `uuid` = hash(文件字节) | **不能**数值对翻 |
| `images.path` | S3 `original/{shard}/{id}.ext` + 完整 https | 无本地 path 列；`{shard}` 见 §5 |
| `images.url` | `original_url` / `thumb_url` | |
| `images.title` | **无对等列** | 产品是否另表 **TBD** |
| `images.tags` JSON | `images.tags text[]`（迁移 `0007`） | 2026-11-09 起有列；空数组表示未标注 |
| `images.category` 字符串 | `categories` + `category_id` | |
| `images.scenes` JSON | `image_scenes` + 规则；`normal`→`general`，`device`→`oven` | |
| `images.status=deleted` | `image_deletions` 流水线 | |
| `qdrant_point_id` | = `images.id` uuid | 旧点废弃，重嵌 |
| `embedding_collection_meta` | → `embedding_models` 一行一 collection | |
| FlyB 空兜底编排 | **本轮不做** | A4 / M0 |

---

## 附录 Q · 检索语义沿用摘要（v0.1 未改部分）

| 项 | 值 | 来源 |
|---|---|---|
| `score_threshold` 缺省（`POST /api/search`、`/api/search/batch/*`） | `0.55` | MVP §3.2.1 / A6 |
| 业务搜图（`POST /api/search/auto/file`、`/url`）的阈值 | 由配置决定：`AUTO_SEARCH_CONFIG.full_score_threshold`、`region_score_threshold`，缺省都是 `0.8`；请求里的 `score_threshold` 不起作用 | 2026-12-03 总裁拍板 0.8；2026-12-10 改为配置，整图、区域分开；合法域/显式 0 同左，写错时 `NOT_READY` |
| 关拒识 | 显式 `0` | MVP §3.2.1 |
| 合法域 | `{0}∪[0.30,1]` | 同上 |
| 越界 | 422 `SEARCH_BAD_SCORE_THRESHOLD` | 同上 |
| 顺序 | 先 top_k 再阈值过滤 | 算法口径 |
| FlyB | **OUT OF SCOPE**；空结果不调外搜 | A4 / M0 |

---

## 变更记录

| 日期 | 说明 |
|---|---|
| 2026-12-12 | **业务搜图兼容旧调用方的 `score_threshold`**（无表结构变化、无新迁移）：`POST /api/search/auto/file`、`/url` 又接收 `score_threshold`，`/url` 不再因它返回 422；但它不起作用：传不传、传多少都按 `AUTO_SEARCH_CONFIG` 的两个阈值，不校验取值，接口文档里标为 deprecated。传了的话入参那行日志写成 `score_threshold=0.55（已忽略）`。模型工具 · 业务搜图（`/api/tools/auto-search/*`）同样接收、不起作用。见 §6.6.1、§6.6.8、§6.6.9 |
| 2026-12-10 | **业务搜图的相似度阈值改为配置，整图和区域分开**（无表结构变化、无新迁移；**破坏性：请求参数变化**）：`POST /api/search/auto/file`、`/url` 去掉 `score_threshold`（`/url` 再传按未知字段返回 `VALIDATION_ERROR` 422，`/file` 的多余表单字段被忽略）；整图搜索和区域搜索各用新配置段 `AUTO_SEARCH_CONFIG` 的 `full_score_threshold`、`region_score_threshold`（缺省都是 0.8，合法域 `{0}∪[0.30,1]`，每次请求都读，Nacos 改了不用重启；写错时业务搜图返回 `NOT_READY` 503，Nacos 的这次更新整体不生效；启动和更新时写一行「业务搜图阈值」日志）。`full_score_threshold=0` 时不做目标检测、区域搜索和菜谱识别（原来是 `score_threshold=0`）。整图、区域那两行日志加 `阈值=`。自建库结果卡 `details` 新增 `match`（`full` / `region`，排在 `region` 之后、`outputs_heating` 之前），标明是哪一步搜到的；`details.scenes` 不变，仍是库图所属的场景。模型工具 · 业务搜图（`/api/tools/auto-search/*`）：去掉 `score_threshold`，可以只为这一次给 `full_score_threshold`、`region_score_threshold`（越界 `SEARCH_BAD_SCORE_THRESHOLD` 422）；响应 `search.score_threshold` 换成这两个阈值和它们的配置值。前端：业务搜图不再传阈值，搜索页改为说明阈值由服务端配置，并提供「调阈值看效果」；模型工具 · 业务搜图新增「阈值调节」，按这次的候选在浏览器里重算结果，也能按调好的阈值重新运行。见 §6.6.1、§6.6.3、§6.6.7–§6.6.9、附录 Q、A6 |
| 2026-12-03 | **业务搜图 auto-search `score_threshold` 缺省 0.55→0.8**（总裁拍板；无表结构变化、无新迁移）：`POST /api/search/auto/file`、`/url` 请求省略或传 `null` 时缺省改为 **0.8**；整图与区域搜索仍共用同一参数，不拆字段。合法域 `{0}∪[0.30,1]`、显式 `0` 关拒识、越界 `SEARCH_BAD_SCORE_THRESHOLD` 不变。`POST /api/search` 与 `/api/search/batch/*` 缺省仍为 **0.55**。前端搜索页控件本轮不改。见 §6.6.1、附录 Q、A6 |
| 2026-11-27 | **现网搜索结果直接入库 §6.10（本地实现）**（无表结构变化、无新迁移）：新增 `POST /api/index/url`：同一张图的地址按顺序尝试（原图在前，缩略图从大到小），第一张取到的默认存成 JPEG（`image_format=jpg`；已是 JPEG 的原样存）再走普通入库，`source_type` 默认 `external`（列入代码必需的取值）；响应另带 `source`、`attempts`；都取不到时新错误码 `INDEX_SOURCE_UNAVAILABLE` 502，错误结构的 `errors` 列出每个地址的原因（`AppError` 可带逐项原因，内部错误码不带），并记一行失败的入库记录。所有入库的原图上传时按文件头带 `Content-Type`。前端：现网结果卡片 / 列表 / 详情的「入库并标注」、「入库所选」，入库后标「已入库」并可编辑标注；「上传与导入」的场景调整写入抽到 `features/index-upload/sceneWrites.ts` 共用 |
| 2026-11-26 | **数据核对 §6.9（本地实现）**：新增 `GET /api/consistency`、`POST /api/consistency/check`、`/check/stop`：后台只读核对 PG ↔ 每个在用版本的 Qdrant collection（缺失、丢失、无记录、payload 不一致或待补推、多余的点、和当前版本的差别、编码器抽查、collection 结构）、PG ↔ 对象存储（原图 / 缩略图是否还在、可选 SHA-256、多余文件），报告本进程实际连着的 PG / Qdrant / 对象存储；新错误码 `CONSISTENCY_CHECK_RUNNING` 409；前端「数据核对」页 |
| 2026-11-15 | **多图搜索 §6.7、配置的下载与上传 §6.8（本地实现，已做自动化与真实环境联调）**：新增 `POST /api/search/batch/files`、`/urls`（一次请求 1–30 张查询图查自建库，逐张给结果或错误；`SearchImageUseCase.check` 先校验整批共用的场景 / `top_k` / 阈值）；新增 `POST /api/categories/import`、`POST /api/scenes/import`（按编码 upsert，`dry_run` 默认 `true`，逐项报告；类别不移动 / 不改编码 / 不删除，场景可 `prune` 规则和场景类别）。前端：批量搜索按所选目标搜索（自建库走多图搜索接口，默认目标为自建库）；「食材管理」下载类别树改为对话框（JSON 数据文件 + 文字 / SVG / PNG 拓扑图 + ZIP）并新增「上传类别树」；「场景管理」新增「下载配置」「上传配置」；类别树导出文件新增 `kind: "category_tree"`。同时调整搜索结果卡和图库卡片布局；严格校验显式文件元数据，修复同图分数浮点微超 1 的显示。测试对象已清理，URL fake-IP 配置条件与 Global 上游超时详见[验收记录](image-search-batch-config-verification-2026-11-15.md) |
| 2026-11-11 | **可选 OSS 对象键前缀 `key_prefix` 本地实现（America/Denver）**：按共享规格落地 `IMAGE_STORAGE_CONFIG.key_prefix`；空则键与现网一致，非空规范化后前缀于相对键。启动期非法值 `ValueError`。S3 与 mock 共用 `storage_keys`。已落盘 URL/对象不迁移；读删/reembed 走存库 URL。不改 FE、不加签名 URL、不改业务 DB、不迁移。`config.yaml` 仅补注释式示例，未把本地调试配置改为生产 OSS。实现核对单测不是验收；独立测试按共享规格 §8。未 commit。 |
| 2026-11-11 | **可选 OSS 对象键前缀 `key_prefix`（America/Denver）**：§5 / A8 增补实施规范（待开发）：`IMAGE_STORAGE_CONFIG` 顶层可选字符串；空则键不变，非空规范化后前缀于 original/thumb/staging（如 `ImageEmbedding/original/{id}.jpg`）。`public_base_url` 仍为桶/CDN URL 根，不与 `key_prefix` 重复书写。已落盘 URL 与对象不迁移；读写删走存库 URL。不改 FE、不加签名 URL、不改运行配置。细字见共享规格，本刀只改文档、未测试、未 commit。 |
| 2026-11-11 | **入库结果历史最小契约 §6.4（America/Denver）**：按本轮 HEAD 54547ad 及未提交任务链核现有 GET /api/index-tasks 的 wire/分页/全历史 counts/列表内明细；明确逐文件同步终态、best-effort 缺行、当前图片投影及本地上传队列边界。FE 只读历史/刷新/分页/明细待接线，无新增 BE API，不纳清记录/删除清理/异步 job/重试。0008 及并行源码存在不证明已合并/迁移/验收。本刀只改文档、未测试、未 commit。 |
| 2026-11-04 | **M1 草案**：按《图搜图数据结构设计 v0.1》落 12 表字典、Qdrant/S3/API 差量、作废旧 §9/双轨；ASSUMPTION A1–A8 |
| 2026-11-04 | **M0 总裁已拍**：空库重建（无迁移脚本）；FlyB 本轮 OUT OF SCOPE；`scene_labels` 纳入冻结；ASSUMPTION A2–A4 改写 |
| 2026-11-05 | **§6.1 Wire/结果卡草案（FE 对齐刀）**：Search/List 字段表、external_candidates 最小 wire、FE snake→camel 映射、破坏性清单与 P1–P12 待拍板；更新 §6/§7 交叉引用；未 commit |
| 2026-11-05 | **§6.1 P1–P12 冻结**：全按建议已拍；**一刀切**；禁 `image_url`/`thumbnail_url` 别名与 FlyB 壳（site/page_url/snippets/details 等）；envelope 权威 `items`；禁 title/description/qdrant_point_id；`external_candidates` 仅定最小 wire（落地 TBD）；未 commit |
| 2026-11-08 | **§6.1 更正（总裁拍：按后端实现）**：`description` 由禁改为允许（`string`，默认 `""`；Index 请求/Index 响应/Search/List 均有；不进 Qdrant payload）；`heating_group` 由展示名 string 改为对象 `{id, code, name}`（仅 `outputs_heating=true` 时出现）。以 `backend/app/schemas/retrieval.py` 为准。未改其它债。未 commit |
| 2026-11-05 | **表结构以 ORM 为准**：`app/models/` 按域拆分（category/image/scene/embedding/external）+ `app/core/enums.py`；迁移 `0002` 补齐约束（images 宽高非空且 >0、unlabeled⇔无类别、sha256 32 字节；scene_rules 每场景类别/菜系唯一、label 必须属于同场景（组合外键）；image_scenes 只有人工行可排除；embedding_models dim/input_size >0；external_candidates 审核时间/入库图一致性）、ON DELETE 行为、默认值、索引与注释；`include_all` 场景不再物化到 `image_scenes`。Wire（§6.1）不变 |
| 2026-11-09 | **枚举改为配置文件**：取值、中文名统一放 `backend/config/param/enums.yaml`（`app/core/config/enum_store.py` 读写，文件改了自动重读）。`source_type`/`license`/`food_state` 为可编辑枚举，新增接口 `/api/enums`（§6）可追加取值；迁移 `0004` 去掉这三列的 CHECK，取值改由应用层校验。系统枚举（`label_status` 等）取值仍以 `app/core/enums.py` 为准、保留 CHECK。Wire（§6.1）不变：`food_state` 仍是 string，可能出现初始三值以外的取值 |
| 2026-11-09 | **食物属性扩充**：`images` 在 `food_state`（生/熟/冷冻）之外新增 `food_processing`（加工状态，可编辑枚举，初始 切片/切块/整个/切丝）、`food_weight_g`（重量，克，CHECK > 0）、`food_count`（个数，CHECK > 0），均可为空（迁移 `0005`）。`POST /api/index`（JSON 与 multipart）可传这四个字段（此前 `food_state` 不能经接口写入）；`IndexedImage` 总带，Search hit / List item 与 `food_state` 同规则只在 `outputs_heating=true` 时出现（§6.1 P9 不变，纯新增字段）。新三项不进 Qdrant payload，修改不 bump `payload_version`。规则见 `backend/app/services/retrieval/food_fields.py` |
| 2026-11-09 | **食物标注改为单独一张表**（取代上一条的 `images` 列方案）：新表 `image_foods`（§2.4，与 `image_embeddings` 同样做法，每图最多一行，ON DELETE CASCADE），六个字段均非必填：`food_state`、`food_processing`、`food_count`、`total_mass_g`（总质量）、`water_mass_g`（含水质量，可为 0）、`main_ingredient_mass_g`（主食材质量）；质量单位克，整数。迁移 `0006` 把 `images` 上的 `food_*` 列连数据搬过去（`food_weight_g` → `total_mass_g`）后删列。Wire：六个字段平铺在 Index 请求/响应、Search hit、List item（后两者仍仅 `outputs_heating=true`）；`food_weight_g` 由三个质量字段取代。Qdrant payload 不变（`food_state` 改从 `image_foods` 取） |
| 2026-11-09 | **图片标签入库**：此前 `POST /api/index` 收 `tags` 但直接丢弃。新增 `images.tags text[] NOT NULL DEFAULT '{}'` + GIN 索引 `ix_images_tags_gin`（迁移 `0007`）；Index 写入（规范化规则见 §2.4），Index 响应 / Search hit / List item 都带 `tags`（默认 `[]`）；List 的 `q` 也匹配标签子串，新增 `tag` 精确筛选。不进 Qdrant payload，Search 不按标签过滤。规则见 `backend/app/services/retrieval/text_fields.py` |
| 2026-11-10 | **类别树管理接口 + 前端「类别配置」页**：新增 `GET`/`POST /api/categories`、`PATCH`/`DELETE /api/categories/{id}`（§6 类别行），读写 `categories` + `category_names`，无表结构变化、无新迁移。写操作各自一个事务并先取事务级咨询锁；`path` 仍由数据库触发器维护。前端新增 `?view=categories` 页面（`frontend/src/{pages/categories,features/category-config,entities/category}`）：树形展示，新建根/子类别、编辑、换上级、删除。未做：加热组与场景规则管理；类别变动后的 `image_scenes` 批量重算与 Qdrant 重推；入库接口仍只按 `code` 解析类别且不看 `is_active`；上传页的类别下拉仍是前端写死的中文名 |
| 2026-11-10 | **场景配置与人工标注链路优化**（无表结构变化、无新迁移）：① 人工成员 PUT/DELETE 在 PG 提交后立即推送该图 payload，响应由固定 `sync_required:true` 改为 `vector_sync` + `sync_required` 布尔（§6.2），标注后不必再跑全库同步；② 配置写接口成功体新增 `sync_required`，只有影响已入库图片归属的改动才为 `true`（§6 场景行），前端据此决定是否提示「待同步」；③ 规则 `PATCH` 可原地换目标（单事务、id 不变），前端去掉「删旧建新」两步和中途失败的半完成状态；④ `mark_payloads_pushed` 只记仍为当前版本的 payload 并对被抢先改动的图重推（§6.2）。前端：场景管理按 `sync_required` 显示「已生效 / 待同步」、规则编辑改为「按类别 / 按菜系」单选；图片标注面板「纳入 / 排除 / 恢复规则」一键生效，不再弹确认框，也不再每次写入后重拉场景目录 |
| 2026-11-11 | **图片单图管理接口（后端）**（无表结构变化、无新迁移）：新增 `GET`/`PATCH`/`DELETE /api/images/{image_id}` 和 `POST /api/images/{image_id}/vector-sync`（§6.3），新错误码 `IMAGE_NOT_FOUND` 404。详情带这张图在当前 collection 里的向量状态（点上的 payload 与 PG 应有值比较）；PATCH 单事务改类别 / 标注状态 / 描述 / 标签 / 食物标注，提交后推 payload（与 §6.2 同一套 `vector_sync`）；DELETE 走 `image_deletions`，检索栈可用时同请求清理点和文件。删除队列两处修正：入队时图片已在队列但又被重新入库会重新删除；清理时图片已被重新入库则保留点和文件。前端未接入 |
| 2026-11-11 | **上传与导入页标注改造**（无表结构变化、无新迁移）：后端 `POST /api/index` 透传 `label_status` / `source_type` / `license`（此前用例支持但接口丢弃），`IndexedImage` 新增 `created`。前端：类别改为从 `GET /api/categories` 搜索选择（只列启用类别，按编码提交；此前是写死的中文名，后端按编码解析不到，一律存成未标注）；「场景意向」改为按所选类别和场景规则预览，和规则不同的勾选在入库后写成人工纳入 / 排除（只写与服务端结果不同的场景），不再发送 `scenes` 提示；新增标签、描述、食物标注六字段、来源与许可、标注状态控件；每张图片可「单独标注」（复制批量设置后独立修改）；`created=false` 的图片提示沿用原有标注、不写场景调整。实现：`frontend/src/features/{index-upload,category-picker}` |
| 2026-11-11 | **图片数据页接入类别树与单图编辑**（无表结构变化、无新迁移）：后端 `GET /api/images` 新增 `category_id`（子树）与 `label_status` 筛选（§6 List 行）。前端：类别筛选改为从 `GET /api/categories` 搜索选择（含下级类别；此前是写死的中文名按名称模糊匹配），新增标注状态筛选；卡片显示描述、类别、标注状态、场景和标签，没有缩略图的图片也能打开；「图片标注」弹窗改用 §6.3 接口：显示全部字段和向量库状态（待同步时列出与数据库不同的字段，可重推 payload），可改类别 / 标注状态 / 标签 / 描述 / 六个食物字段（只提交改过的字段，保存后按 `vector_sync` 提示检索是否已生效），可删除（二次确认），场景成员面板保留；有未保存的修改时弹窗不能关闭，保存或撤销后可关。实现：`frontend/src/features/{image-edit,annotation-fields,category-picker}` |
| 2026-11-11 | **前端「食材管理」与「类别配置」合并**（纯前端，无接口、表结构变化）：导航只保留「食材管理」，它就是类别树（`?view=categories`，深链 `&category=<id>` 不变）；原「食材管理」本地草稿页删除——它的名称 / 类别 / 属性就是类别树节点的名称、上级和属性。页面改成与图片数据页一致的列表：搜索名称 / 别名 / 编码（匹配项连同上级一起显示）、按类别域和启停筛选；按层级缩进的表格列出其他名称、菜系、加热组（沿用上级的标「沿用」）、图片与场景规则引用数和状态，行内新建下级 / 编辑 / 删除。新建类别在弹窗里选上级，编码前缀随上级变化；删除仍被引用的类别时说明引用并可直接改为停用（`PATCH is_active=false`）。前后端核对：前端客户端、解析、校验和错误映射对真实接口逐项一致（字段集合、`X-Trace-Id`、`CATEGORY_*` 错误码、字段级 422 的 `loc` 映射，以及编码 / 名称 / 语言代码 / 菜系 / 排序的边界值两边取舍相同）。仍未做：`POST /api/index` 按编码解析类别时不检查 `is_active`（`PATCH /api/images/{id}` 会拒绝停用类别），编码不存在时只记日志、图片存为未标注 |
| 2026-11-11 | **向量库与数据库状态的展示和修改**（无表结构变化、无新迁移）：① `GET /api/images` 改由 catalog 提供（只读 PostgreSQL），编码器 / Qdrant / 对象存储未就绪时图库照常列出（此前整个接口 503）；每张图新增 `vector_status`（`synced` / `stale` / `missing` / `unavailable`，与详情 `vector.status` 同口径；一页只读一次向量库，读不到时为 `unavailable`，仍返回 200）。② `PATCH /api/images/{image_id}` 与 `POST /api/images/{image_id}/vector-sync` 的成功体新增 `vector`：推送之后重读这张图得到的向量状态（同 GET 详情的 `vector`），页面不必再读一次详情；旧字段不变。前端：图库卡片和列表行标出「待同步」「没有向量」，页脚统计本页数量，向量库读不到时状态栏提示；「图片标注」的向量库卡片用类别路径、场景名、枚举中文名列出向量库与数据库不一致的字段，「按数据库同步到向量库」一键修复并直接用响应里的状态刷新，「没有向量」给出去上传的入口（同一张图片重新上传会补上向量、沿用原标注），collection、版本和写入记录收进「技术信息」；场景管理「全量同步」改为面向使用者的说明、状态和进度（行为不变） |
| 2026-11-11 | **向量修复与筛选**（无表结构变化、无新迁移）：① 新增 `POST /api/images/{image_id}/reembed`：从对象存储读回这张图的原图，用当前模型重新算向量，按 PostgreSQL 现在的数据写 payload 并记账 `image_embeddings`，修复 `vector.status=missing` 而不用重新上传（标注不变）；成功体 `{ ok, image_id, payload_version, vector }`。新错误码 `IMAGE_FILE_UNAVAILABLE` 502（原图读不到：对象已不在、存储失败，或 mock 存储没有配置 `mock_mirror_dir`，重启后不保留字节）；编码器 / 向量库 / 对象存储未就绪 `NOT_READY` 503。为此 `ImageStoragePort` 新增 `read_by_url_or_key`（boto3 `get_object`；mock 先读内存再读 mirror 目录）。② `GET /api/images` 新增 `out_of_sync=true`：只列当前模型写入记录缺失或 `synced_version` 落后于 `payload_version` 的图片（待同步或没有向量）；按记账判断、只读 PostgreSQL，绕过记账删掉的点要靠列表项的 `vector_status` 或全量同步发现。前端：「图片标注」的「没有向量」给出「用存储里的原图重新生成向量」（原图读不到时说明原因、保留重新上传入口）；图片数据新增「待同步或没有向量」筛选；场景管理「全量同步」结束后可对没有向量的图片批量重新生成（逐张请求，可停止，已删除的图片自动略过，失败的列出原因）；场景管理在 800px 以下改为一次只显示列表或详情（此前两栏叠在一起，列表透到详情下面） |
| 2026-11-11 | **PostgreSQL 与 Qdrant 同步补齐 + 缩略图读回**（无表结构变化、无新迁移）：① 移动类别或改菜系时，同一事务里重算其子树图片的 `image_scenes`（有效场景变化的 `payload_version` +1），提交后推 payload；`PATCH /api/categories/{id}` 成功体新增 `scene_sync`（§6 类别行）。此前要靠手动全量同步，忘了就一直不一致、且记账也看不出来。② 后台对账（§2.11 同步规则下）：API 进程按 `RECONCILE_CONFIG` 定时补推记账落后的 payload、清理删除队列，多进程用 PG 咨询锁互斥；另有 `python -m app.workers.reconcile`。③ 前端「入库任务」新增「待清理图片」页签：列出 `GET /api/image-deletions`，「立即清理」连续调 `POST /api/image-deletions/process`（有进展才继续，失败的写明原因）。④ 新增 `GET /api/images/{image_id}/file`（§6.3）：mock 存储（`use_boto3: false`）的 URL 是占位域名，浏览器打不开，所以缩略图一直不显示；前端图库、编辑、批量、任务、检索结果的图片改为先用 URL、失败用这个接口读回，并记住失败的域名。根治仍需配置真实对象存储（`use_boto3: true`、`endpoint_url`、`public_base_url`）；已入库图片的 URL 不会因此改变（同字节重传沿用第一次的 URL），要换成真实地址需另做迁移 |
| 2026-11-12 | **前端图片加载顺序**（纯前端，无接口变化）：搜索结果的网格和列表只加载缩略图（自建库 `thumb_url`，即 512px WebP；现网结果按 large → medium → small，缩略图都失败才用原图），此前先加载原图、失败才退到缩略图，每页 12 张都是原图。点开详情才加载 `original_url`：先显示已缓存的缩略图，原图加载完原位替换，加载失败保留缩略图并提示；详情预览区加高以显示原图清晰度。图片数据的「图片标注」同样处理。下载仍是原图优先 |
| 2026-11-12 | **自建检索与 FlyB 结果卡统一**（无表结构变化、无新迁移；**破坏性 wire 变化**，BE 与 FE 同发）：`POST /api/search` 的 `items[]` 与 `POST /api/predict/searchImage_*` 的 `result[]` 改为同一张结果卡（`backend/app/schemas/search_hit.py`）：顶层只有 `tags` / `description` / `original_url` / `similarity`，其余放进 `details`。自建：`tags` 由 `string[]` 改为「、」连接的字符串；`id`、类别、场景、`scene_label`、标注状态、食物字段、`heating_group` 进 `details`（`exclude_unset` 对嵌套同样生效），原图 / 缩略图 / 宽高进 `details.images[0]`（键名与 FlyB 相同）。FlyB：`title` → `tags`，`details.text_snippets` 并入 `description`，`image_url` → `original_url`（总是 URL 字符串，没有原图时取最大缩略图），`similiar` → `similarity`（相似度过滤写回同一个键，过滤时下载比对的那张写回 `original_url`）；predict 响应改为带类型的 `PredictResponse`（顶层多余的键不再输出）。Index / List / 单图的 `tags` 仍是 `string[]`。FE 两个通道共用一套卡片字段读法，详情新增「标签」，「描述」两个通道都显示。另按日志里的真实 FlyB 返回修正两处读法：缩略图尺寸名实际是 `Large/Medium/Small/Tiny`，BE `iter_image_urls` 与 FE 排序此前只认小写，落到「其他尺寸」按字典顺序先取了 112px 的 Tiny（网格显示最小图、原图下载失败时也用它算相似度），改为不区分大小写；站点名读 `HostInfo.Hostname`（此前退回成网页域名）。见 §6.1.1 / §6.1.2 / §6.1.4 / §6.1.5 |
| 2026-11-12 | **入库记录与删图的平衡**（无表结构变化、无新迁移）：删图仍不删记录（追溯用），但记录不再显示为普通「成功」。BE：`GET /api/index-tasks` 每条加 `image_state`（`present`/`deleted`，LEFT JOIN 现算），`counts` 加 `image_deleted`，新增 `image_state` 筛选；`DELETE /api/index-tasks` 改为 `status` / `image_state` 至少一个（删的正是同筛选下列出的记录）；新增 `DELETE /api/index-tasks/{id}` 删单条（幂等）。均只删记录。FE「服务端入库记录」：指标改为 成功（图片在库）/ 图片已删除 / 失败，筛选 全部 / 成功 / 图片已删除 / 失败（带数量），行内「图片已删除」灰色标记；「清理图片已删除的记录」「清空失败记录」和详情「删除这条记录」都先确认；图库单张、批量删除的确认文案提示记录会保留、可到入库任务清理。自动过期未做（需记录删除时间），见 §6.4.2 |
| 2026-11-12 | **embedding 模型更新流程**（迁移 `0009`：`embedding_models.fingerprint`，可空列）：① 编码器指纹（预处理 + 固定测试图向量）记在每个版本上，启动时按指纹配对：配置的编码器不是当前版本的，就按记录加载当前版本自己的编码器继续检索，加载不了则检索不启动（`EMBEDDING_MODEL_MISMATCH`），不再只比维度、不再新旧向量混用；没有指纹的当前版本先抽查至多 3 张原图再记录。② 新接口 `/api/embedding-models`：列版本与覆盖率、登记配置的编码器为新版本（独立 collection）、后台生成向量（服务端线程、进度、停止 / 续做、失败列出原因、补推期间的 payload）、切换 / 回滚（先建新检索栈再改 PG，进程内替换，不用重启）、下线（删 collection 和写入记录）。③ 删图清理所有 `building` / `ready` 版本的 collection（API 与两个 worker）。④ 后台对账每轮核对 PG 当前版本，其他进程切换后跟随。⑤ Nacos 热更新日志改为中文提示去「模型版本」。FE：数据管理新增「模型版本」页（§6.5）。见 §2.10 / §4.4 / §6.5 |
| 2026-11-12 | **模型版本：评审修订**（无新迁移；指纹 jsonb 多了 `files` / `artifact`）：① 切换窗口：切换时关闭向量写入闸门（入库、重新生成请求排队，进行中的写完），用目标编码器补上生成之后新入库的图（≤200 张，`caught_up` / `remaining`），再改 PG、换检索栈，不再漏图；后台对账每轮为当前版本补上没有向量的图（`RECONCILE_CONFIG.max_embeddings`，默认 100），覆盖其他进程和意外漏掉的。② 只看账本：生成向量先按 collection 实际的点核对写入记录（`verified` / `repaired`），切换前同样核对；启动时 collection 新建则作废它的写入记录；后台对账每轮抽查一段（`max_verifications`，默认 2000），补推 payload 发现点不在也删记录；`GET` 每个版本多了 `points`。③ 同一个模型的判断加上权重文件 SHA-256（实测轻微微调的测试图余弦仍是 1.000000，只有 hash 分得开）；热更新只在权重文件未变时复用会话；`weights` 显示权重是否还在镜像里；同一份权重换路径自动更新记录。④ 生成向量可按指纹从镜像加载版本自己的权重（回滚前补齐旧版本）。⑤ 权重目录 `config/model/embedding/embeddingcls-<hash>/` 与打包脚本 `scripts/package_embedding_model.py`，镜像里同时带新旧两个版本（不挂载）。无法核对的旧库、观察期维护旧版本、效果评测按决定不做。见 §6.5 |
| 2026-11-13 | **重新生成向量与删图并发**（无表结构变化、无新迁移）：`POST /api/images/{image_id}/reembed` 读原图、算向量不加锁；写点和记账时锁住这张图片的行（`lock_image_for_vector`，同入库时的写法），在同一事务里按锁住后读到的 payload 写点、记账后提交。删图在此之前已提交的，不再写点，返回 `IMAGE_NOT_FOUND`；在此之后的删图等这次写完再删，它的清理会删掉刚写的点。此前删图若在算向量期间提交并清理完，点会被写回，而图片、删除队列、记账都已没有它，对账清不掉。顺带：写入的 payload 和记账的版本取锁住时的数据，算向量期间的编辑不再让这张图显示「待同步」；编辑要等这次写点完成（一次单点写入，通常是毫秒级）。 |
| 2026-11-13 | **业务搜图接口**（无表结构变化、无新迁移）：新增 `POST /api/search/auto/file`（multipart）、`POST /api/search/auto/url`（JSON），先查自建库，没有达到阈值的结果且 `global_fallback=true` 时用现网 Global 兜底。参数 `scene`、`top_k`（1–20，默认 10，对应 Global 的 `search_num`）、`score_threshold`、`global_fallback`（默认 false）、`trace_id`、`machine_info`；响应 `source`（self / global / empty）+ 同形结果卡 + `fallback.status`。Global 失败返回空结果和原因，不让请求失败；自建库出错照常报错。原 `/api/search`、`/api/search/global/*` 不变。本地实现，未测试。见 §6.6 |
| 2026-11-15 | **入库记录统计：新入库图片与重复上传分开**（无表结构变化、无新迁移）：现象是一次上传 47 张、失败的重传后全部成功，「成功」却显示 48。原因：记录按上传次数记，同一张图有两条成功记录——第一张的请求被浏览器放弃（开始后随即取消再继续），服务端仍把它入库并记了成功，重传那次 `new_image=false` 又记一条；页面把成功记录条数当成了图片数。BE：`GET /api/index-tasks` 的 `counts` 加 `repeated`（图片仍在图库、`new_image=false` 的成功记录，与 `image_deleted` 不重叠），新增 `new_image` 筛选并在响应里回显。FE「服务端入库记录」：指标改为 新入库图片 / 重复上传 / 图片已删除 / 失败，筛选 全部 / 新入库 / 重复上传 / 图片已删除 / 失败，重复上传的行和详情单独标注，有重复上传时说明原因；「上传与导入」开始入库后 600ms 内的「取消入库」点击忽略（两个按钮在同一位置，双击会先开始再取消）。本地实现，未测试。见 §6.4.1 |
| 2026-11-15 | **对象键加分片目录**（无表结构变化、无新迁移、无接口变化）：新写入的原图、缩略图键为 `original/{shard}/{image_id}.{ext}`、`thumb/{shard}/{image_id}.webp`，`{shard}` 为原图 SHA-256 前 2 位十六进制（小写，即 `image_id` 前 2 个字符），`key_prefix` 照旧加在最前，如 `ImageEmbedding/original/a3/{image_id}.jpg`；`staging` 不变。已有对象与 URL 不迁移，读、删、reembed 仍走存库 URL。键规则变化后同一张图新旧键不同：重复上传保留首次 URL，并删掉本次写入、不被引用的新键副本；删图清理时若图已重新入库，相对键不同的旧文件照删（之前一律保留）。FE 只用接口给的完整 URL，无运行时改动，e2e 模拟数据改成分片地址。见 §5 |
| 2026-11-15 | **入库与批量删除数量上限改为 500**（无表结构变化、无新迁移）：BE：`POST /api/index` multipart 一次最多 500 个文件（原 100），超出 422 `VALIDATION_ERROR`（`too many files (max 500)`），不入库任何一张；整批文件先全部读入内存再逐张入库，最坏约 500 × 15 MB，单个请求耗时随张数增长。FE：「上传与导入」待入库队列最多 500 张（原 100），仍逐张请求；队列缩略图改为懒加载。图库「批量删除」每批最多 500 张，选多了提示分批、不打开确认框（原来只受「选择全部」1000 张限制）；「选择全部」与「批量修改」仍为 1000。删除队列（`/api/image-deletions` 的 `limit` ≤ 200）不变 |
| 2026-11-16 | **业务搜图并行调用菜谱识别**（无表结构变化、无新迁移）：`POST /api/search/auto/file`、`/url` 在查自建库的同时并行调用菜谱识别接口（新配置段 `RECIPE_DETECT_CONFIG`：`enabled` 开关、`url` 接口地址、`timeout`，每次请求都读），识别出的菜名作为一条结果卡并入 `items`（`source=recipe`，`tags` 为菜名用「、」连接，`description` 为空字符串，其余字段为空），排在自建库结果之后、不占 `top_k`；合并后没有结果才按 `global_fallback` 走 Global，之后的逻辑不变。响应：`source` 增加 `recipe`（只有菜谱识别的结果）；每条结果卡增加自己的 `source`（`self` / `recipe` / `global`）。菜谱识别失败不让请求失败，耗时和结果写日志（耗时行多一步「菜谱识别」）。FE：结果卡标「菜谱识别」，没有图片，不能勾选和下载。见 §6.6.2、§6.6.6 |
| 2026-11-16 | **业务搜图响应格式调整（破坏性）**（无表结构变化、无新迁移）：`POST /api/search/auto/file`、`/url` 的响应顶层去掉 `source` 和 `outputs_heating`。来源只在每条结果卡上：`source`（`self` / `recipe` / `global`，必有）改为结果卡的第一个字段；是否带加热信息改到自建库结果卡的 `details.outputs_heating`（布尔，按场景配置，排在 `details` 最后；菜谱识别和 Global 的结果卡没有）。没有结果时 `items` 为 `[]`，原因看 `fallback.status`（`disabled` / `empty` / `failed`）和 `message`。其余字段、流程、错误不变；`POST /api/search`、`/api/search/batch/*`、`/api/search/global/*` 不变。调用方要把读顶层 `source` / `outputs_heating` 改成读结果卡。FE：按结果卡读取，页面显示不变（仍兼容旧格式的响应）。见 §6.6、§6.6.3 |
| 2026-11-18 | **多图搜索改为并发检索**（无表结构变化、无新迁移，请求和响应格式不变）：`POST /api/search/batch/files`、`/urls` 不再一张接一张处理，同时最多 5 张（`SEARCH_CONCURRENCY`）读取或下载并检索，一张做完下一张接上；内存里最多同时放 5 张图（原来 1 张）。`results` 仍按请求顺序；单张失败、整个请求失败的规则不变。耗时行各步骤仍是整批的累计、按请求顺序合并，因为图片同时处理，相加可能超过总耗时。并发检索抽成 `search_images`（`backend/app/api/services/batch_search.py`），供之后「目标检测 → 检索各个裁剪图」这类流程复用。FE 不用改：每次请求 5 张，正好一轮处理完。见 §6.7.2 |
| 2026-11-19 | **业务搜图：整图优先，区域搜索**（无表结构变化、无新迁移，请求参数不变）：`POST /api/search/auto/file`、`/url` 同时启动整图搜索、区域搜索和菜谱识别。**整图有结果就直接返回，不再附菜谱识别的结果卡**（行为变化：原来自建库命中时会排一条 `source=recipe` 的卡在后面）。整图没有结果时用区域搜索：GroundingDINO 按新配置段 `AUTO_SEARCH_REGION_CONFIG`（`enabled`、`caption`、`box_threshold`、`text_threshold`、`max_regions`，每次请求都读）检测目标，按框裁剪后逐个查自建库，同一张库图只留最高分，取前 `top_k` 条，结果卡 `details` 多一个 `region`（`label`、`score`、`box` 像素坐标）；菜谱识别的一条仍排在后面。都没有结果才按 `global_fallback` 走 Global。区域搜索失败不让请求失败，耗时行多「目标检测」「区域搜索」两步。`score_threshold=0` 时不做区域搜索。同时修了 GroundingDINO 客户端的三个问题，修之前它在启动时就加载失败：`ground_dino.py` 的语法错误、未定义的 `ORT_LOG_SEVERITY_LEVEL`、模型未加载时漏掉的 `raise`。FE 不用改。见 §6.6.2、§6.6.7 |
| 2026-11-19 | **业务搜图的耗时日志按步骤拆开**（无表结构变化、无新迁移，接口不变；**日志格式变化**，按旧格式解析日志的要改）：`POST /api/search/auto/file`、`/url` 原来只写一行耗时，同时进行的几步混在一行里，整图和 Global 的「后处理」会加在一起，被丢弃的步骤看不到。现在每一步写自己的一行：整图搜索（embedding推理 / vector搜索 / 后处理）；整图没有结果时再写区域搜索（排队 / 图像解码 / 目标检测 / 区域裁剪 / 区域检索，以及各区域检索步骤的累计）、菜谱识别（建立连接 / 发送请求 / 等待响应 / 接收响应，来自 httpcore 的连接事件，能看出慢在上传还是识别服务）和 Global兜底（global搜索 / 后处理）。最后请求那一行从请求到达服务算起（新增「接收请求」：`/file` 主要是接收上传的文件，原来不算在总耗时里），按顺序列出 接收请求 / 读取上传或图像下载 / 整图搜索 / 等待区域搜索 / 等待菜谱识别 / Global兜底，加起来约等于总耗时。整图有结果时，整图那一行用「已取消=」列出被取消的步骤。同时修了区域搜索的一个问题：请求已经结束（区域搜索被丢弃）之后，还在跑的检测如果失败，asyncio 会报一条 "Task exception was never retrieved" 的 ERROR 日志。见 §6.6.6–§6.6.8 |
| 2026-11-22 | **菜谱识别改用本地模型，用 GroundingDINO 的检测框**（无表结构变化、无新迁移，请求参数和响应格式不变；**配置和日志变化**）：`POST /api/search/auto/file`、`/url` 的菜谱识别不再调用外部接口（`RECIPE_DETECT_CONFIG.url`、`timeout` 不再使用），改用服务启动时加载的菜谱识别模型（`backend/config/model/recipe/`）。流程：和区域搜索共用同一次 GroundingDINO 检测（参数按 `AUTO_SEARCH_REGION_CONFIG`，一个请求只检测一次；区域搜索关着时照样检测），每个检测框的裁剪图交给模型，和底库菜品的余弦相似度高于新配置项 `RECIPE_DETECT_CONFIG.threshold`（默认 0.95，每次请求都读）的菜名，同名只留一个、按相似度从高到低，作为那一条 `source=recipe` 的结果卡；每个框最多一个菜名，所以菜名数不超过检测框数，可以更少；没有检测框时没有菜名。新配置项 `model_path`、`labels_path`、`use_gpu`（启动时加载并预热；Nacos 改了先加载新模型再替换）。菜谱识别那一行日志改为检测的几步加「菜谱推理」，带 `检测框=`、`阈值=` 和 `各框最相近=`（每个框最相近的菜和相似度），去掉 `输入=`；检测器或模型未就绪时写「菜谱识别已跳过」，`message` 写「菜谱识别没有运行」。删除 `backend/app/clients/recipe_detect.py` 和 `backend/scripts/check_recipe_connectivity.py`。FE 不用改。见 §6.6.2、§6.6.6、§6.6.7 |
| 2026-12-08 | **业务搜图记录调用时传入的参数**（无表结构变化、无新迁移，接口不变；**日志多一行**）：`POST /api/search/auto/file`、`/url` 和 `POST /api/tools/auto-search/file`、`/url` 进入接口时先写一行这次调用传入的参数，logger 和平台日志（`show_text`）同时写，如 `业务搜图(上传文件)开始 \| 参数=file=dish.jpg, file_size=183244, content_type=image/jpeg, top_k=10, global_fallback=False \| trace_id=…`。上传文件另有文件名、收到的字节数和声明的类型；没传的参数不输出；值里的换行写成 `\r`、`\n`，最后那一行的 `参数=` 也一样。请求失败也有这一行；参数校验不通过（422）的请求不进入接口，没有。按行数或第一行解析日志的要改。见 §6.6.8、§6.6.9 |

---

*文档结束 · §6.1 Wire **已拍 2026-11-05 · 一刀切**（P1–P12）；**2026-11-08 更正** `description` 允许、`heating_group` 对象；**2026-11-12 更正** 自建 hit 与 FlyB 结果同为一张结果卡；实现刀派后端/前端适配*
