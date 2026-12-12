# Image-Search MVP · 数据契约（SSOT）

> **状态**：契约终稿（文档 only；含 scenes / embedding_space_id / 图库 list；不改业务代码、不 commit）  
> **仓**：`D:\python\Image-Embedding`  
> **权重（权威）**：`backend/config/model/embedding/embeddingcls-7c11052d2dc4/multitask_cls.onnx`（`EMBEDDING_CONFIG.output_name=cls_emb`，L2 归一化）  
> **不改语义**：自建 embed → Qdrant → MySQL 为主路径；**仅当 scene=normal（或缺省）且自建 top-k 为空**才兜底 FlyB。  
> **编码**：UTF-8（无 BOM）  
> **范围**：本地 Docker Compose（Qdrant + MySQL）；不 push；实现方不自测验收、不 commit（PM 测 PASS 后统一 commit）


> **作废交叉引用（2026-11-04）**：旧 **§9 / ALIGNMENT-ASK（path+OSS 双轨入库优化）已被 `docs/image-search-pg-v01-data-contract.md`（PG v0.1 · M1 草案）取代**；元数据目标态改 PostgreSQL，勿再按 §9 实现。
>
> **接口命名更新（2026-11-13）**：现网 Global 的规范入口现为 `POST /api/search/global/file`（上传文件）和 `POST /api/search/global/url`（图片链接），两者检索逻辑、参数及响应不变，前端使用新入口。下文历史记录中的 `/api/predict/searchImage_file`、`/api/predict/searchImage_url` 仍保留为兼容别名，但不在 Swagger 中展示；“旧 predict 保留不动”为当时约定，不代表当前前端继续使用旧名称。
---

## 0. 现网对照摘要（扫仓结论）

| 项 | 现状 | MVP 目标 |
|---|---|---|
| 搜图路径 | **FlyB 主路径**：`FoodService` → `GetGlobalData`/`FlyBSearch` →（可选）`GlobalFilter` 用 ONNX 重排 | **自建主路径**；FlyB 仅空结果兜底 |
| 向量库 / 元数据库 | **无** Qdrant、无 MySQL 元数据表；`backend/docker-compose.yml` 仅 API 容器 | Compose 增 Qdrant + MySQL |
| 入库 API | **无**；FE `ManagementViews`「提交入库 · 待接入」纯本地草稿 | `POST /api/index` |
| 搜图 API | `POST /api/predict/searchImage_file` / `searchImage_url` | 新增 `POST /api/search`（见 §3；旧 predict **保留不动**，见 PM 拍板） |
| 健康检查 | 已有 `GET /api/healthz` / `livez` / `readyz` / `ping` | 增补 `GET /api/health`（MVP 聚合自建依赖；见 §3.3） |
| FE 结果卡 | `SearchImage`（`frontend/src/types.ts`）+ `normalizeSearchResponse` | 响应字段对齐；缺口标 **需适配层** |

### ✅ PM 拍板（2026-10-27）

1. **MVP 编排 = 自建-first**：最终列表长度 == 0 才调 FlyB（按 §4 写死）；且 **仅 `scene=normal`（或缺省）** 允许 FlyB。**不走**现网 FlyB-first；实现须改编排，不得「先 FlyB 再过滤」。
2. **旧** POST /api/predict/searchImage_*：**保留不动**（前端「现网 Global」仍走它）；新能力只加 POST /api/search。本轮 **不** deprecate、**不**转发伪装。
3. **D4（2026-10-28）`images.path` 唯一索引**：InnoDB utf8mb4 下 `UNIQUE(path)` 落地为 `UNIQUE KEY uk_images_path (path(768))`；列仍 `VARCHAR(1024)`。详见 §2。
4. **场景标签（2026-10-28 · 总裁拍板）**：一张图可挂**多个**场景；库表用 `scenes`（JSON 字符串数组），默认 `['normal']`；可扩展 `normal` / `device` / 以后再加。接口用单值 `scene` 过滤（命中标签集），**缺省 = normal**；未知 scene → 422；**禁止**默认混搜全库。Qdrant **本轮单 collection**；FlyB **仅** `scene=normal`（或缺省）时空结果才兜底。详见 §2 / §3 / §4 / 附录 A。
5. **`embedding_space_id`（2026-10-28 · 总裁拍板）**：维数相同 ≠ 可混搜；配置/自动生成规则与启动门禁见 **§1.5**；不一致 → `VECTOR_SPACE_MISMATCH`；换模须重嵌，禁同 collection 混空间。
6. **图库 list（2026-10-28）**：`GET /api/images` 分页；`scene` 默认 `normal`；只返回 active；见 §3.5。

> 现网对照见上表；拍板后冲突关闭，实现以本条为准。


---

## 1. Qdrant collection

### 1.1 基本参数

| 项 | 值 | 说明 |
|---|---|---|
| collection name | `image_embeddings` | 仓内无既有 collection；新名。**本轮单 collection**（不分场景）；日后按 scope 分 collection 见附录 A（未实施） |
| distance | **Cosine** | 与现 `OnnxEmbedding.detect` 的 **L2 归一化**向量一致（点积 ≡ cosine） |
| vectors.size | **1024**（已锁定） | 算法实测 `cls_emb`；见 §1.2 |
| vectors.on_disk | false（MVP 默认可） | 样图约 109 张，内存足够 |
| 点 ID 类型 | **无符号整数**，与 MySQL `images.id` **数值相等** | 见 §1.3 |

### 1.2 向量维度：已锁定与校验规则

**已锁定**：`VECTOR_DIM = 1024`。

算法实测确认：`backend/config/model/embedding/embeddingcls-7c11052d2dc4/multitask_cls.onnx` → 输出 `cls_emb` → L2 归一化后形状 `(1024,)`；distance=**Cosine**（与 L2 归一化点积等价）。**禁止**换 dinov3_machine 预训练。后端配置建议键：`QDRANT_CONFIG.vector_dim: 1024`。

**运行时校验（后端必须实现）**：

| 时机 | 规则 | 失败行为 |
|---|---|---|
| 进程启动 / collection ensure | `collection.vectors.size == 1024` | 拒绝启动或 `503`，错误码 `VECTOR_DIM_MISMATCH` |
| 进程启动 / collection ensure | 配置 `embedding_space_id` 与 collection meta 一致 | `503` / `VECTOR_SPACE_MISMATCH`（见 §1.5）；**勿**用 dim 门禁代替 |
| `POST /api/index` 写点前 | `len(embedding) == 1024` 且有限、非零范数 | `422` / `INDEX_BAD_EMBEDDING`，该图不入库 |
| `POST /api/search` 查询前 | `len(query_embedding) == 1024` 且有限、非零范数 | `422` / `SEARCH_BAD_EMBEDDING` |
| 重建 collection | 若 dim 变更必须 **新建 collection 或显式 recreate**，禁止静默截断/填充 | — |

### 1.3 Point id ↔ MySQL 映射

- MySQL 表 `images.id`：`BIGINT UNSIGNED` 自增主键。
- Qdrant point id：`images.id` 的同一整数值（推荐 Qdrant 无符号整型 point id）。
- **禁止**用路径字符串当 point id；**禁止**两侧各生成互不关联的 UUID（若未来要 UUID，须双写同一值 —— MVP 不用）。
- 删除/更新：先更 MySQL 状态，再删/覆写 Qdrant 同 id（MVP 可只做 insert；更新策略后端自定但须保持 id 一致）。

### 1.4 Payload：Qdrant vs MySQL

| 数据 | Qdrant payload | MySQL |
|---|---|---|
| 向量 | ✅（唯一权威） | ❌ 不存 |
| `image_id`（= point id） | 可选冗余 | ✅ PK |
| `path` / 可访问 URL | ❌（避免双源） | ✅ |
| `title` / `category` / tags | ❌ MVP | ✅ |
| `scenes`（场景标签） | ❌ MVP（权威在 MySQL） | ✅ |
| `created_at` | ❌ | ✅ |
| 业务展示字段 | ❌ | ✅ |

**原则**：Qdrant 只负责「近邻 id + score」；卡片展示一律 join MySQL（及本地文件服务）。


### 1.5 `embedding_space_id`（向量空间门禁）

**含义**：标识「同一向量空间」。**维数相同 ≠ 可混搜**。换权重文件、输出头（`output_name`）、预处理（scale/mean/std/插值）或等价训练配置后，必须换 `embedding_space_id`；否则禁止对已有 collection 继续 index/search。

**配置键**：`EMBEDDING_CONFIG.embedding_space_id`（与现有 `EMBEDDING_CONFIG` 同级；后端可读此键）。允许两种来源（择一写入配置，启动时解析为最终字符串）：

1. **显式写死**：如 `dino-mt-cls-v1`（人工发版时改名）。
2. **训练/导出流水线自动生成**（推荐与权重一同产出）。

**自动生成规则（训练侧）**：

1. 拼规范化串（字段顺序固定，用 `|` 连接；路径用正斜杠、小写或按仓内既有规范化约定）：

   `model_path|output_name|vector_dim|preprocess|weights_fingerprint`

   其中：

   - `preprocess` = `scale|mean|std|img_interp`（与现 `EMBEDDING_CONFIG` 字段对齐；数组/元组序列化为稳定文本，如逗号分隔）。
   - `weights_fingerprint` = 权重/ONNX 文件内容 **sha256 的前 16 个 hex**（**强烈建议必选**，避免同 `model_path` 换文件却未改 id）。
   - 若某环境暂无法算文件哈希，可省略最后一段，但须在运维文档标明风险；正式环境应带指纹。

2. 对整串做 **sha256**，取 **前 12 个 hex**，前缀 `es_`：

   `embedding_space_id = "es_" + sha256(canonical)[:12]`

   示例形态：`es_a1b2c3d4e5f6`。显式写死时可不遵守此前缀，但禁止与已占用 id 冲突。

**权威落点（MVP 定案）**：MySQL 表（或等价）`embedding_collection_meta`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `collection_name` | `VARCHAR(128)` PK | 如 `image_embeddings` |
| `embedding_space_id` | `VARCHAR(64)` NOT NULL | 创建时写入的 space_id |
| `vector_dim` | `INT UNSIGNED` NOT NULL | 冗余 dim，便于对照 |
| `updated_at` | `DATETIME(3)` | |

备选（等价）：Qdrant collection 自定义 metadata —— 若采用，须保证与配置比对的**唯一权威源**仍只有一处，并在实现注释/本表脚注写明；**禁止**双写不一致。

**启动门禁（后端必须实现）**：

| 时机 | 规则 | 失败行为 |
|---|---|---|
| 进程启动 / collection ensure | 配置 `embedding_space_id` == meta 中该 collection 记录的 id；若 collection 尚不存在则创建并**写入**当前 space_id | 不一致 → **拒绝服务** HTTP `503`，错误码 **`VECTOR_SPACE_MISMATCH`**；**禁止**静默混搜、**禁止**自动 recreate |
| 同上 | `vectors.size` / 配置 dim 仍按 §1.2 | `VECTOR_DIM_MISMATCH`（与 space 门禁独立，两者都要检） |
| `POST /api/index` / `POST /api/search` | 依赖进程已通过 ensure；若运行中检测到 meta 被外部篡改可再检 | 同 `VECTOR_SPACE_MISMATCH` / `503` |

**健康检查**：`GET /api/health` 的 `embedding` 与 `qdrant` 组件须带回 `embedding_space_id`；mismatch 时该组件 `ok=false`，`detail` 含 `configured` 与 `stored`（见 §3.3）。

**换模语义（本轮只定契约；实现另刀）**：

- MySQL `images` **元数据保留**（id/path/scenes 等）。
- 向量必须按 `path`（或文件字节）用**新**模型全量重嵌。
- 推荐：**蓝绿**新 collection（新 `collection_name` + 新 meta 行）或 **显式** recreate + reindex。
- **禁止**在同一 collection 内静默混写新旧 `embedding_space_id` 的点。

---

## 2. MySQL 元数据表 · 字段字典

**表名**：`images`  
**引擎**：InnoDB，`utf8mb4` / `utf8mb4_unicode_ci`  
**Wire 权威**：英文字段名（与 Kumori 字典风格一致）；中文仅出现在文档说明。

| 字段 | 类型 | Null | 默认 | 索引 | 说明 |
|---|---|---|---|---|---|
| `id` | `BIGINT UNSIGNED` | NO | AI | PK | 与 Qdrant point id 相同 |
| `path` | `VARCHAR(1024)` | NO | — | UNIQUE(`path`(768)) | 本地相对/绝对路径；入库时写入。验收样图根：`E:\dataset\红薯叶`（只读引用，不改数据集）。**索引前缀见约束 D4** |
| `url` | `VARCHAR(2048)` | YES | NULL | — | 若已通过静态/文件接口暴露的 HTTP(S) URL；无则 null，由适配层用 path 拼 |
| `title` | `VARCHAR(255)` | YES | NULL | — | 展示标题；缺省可用文件名 |
| `category` | `VARCHAR(64)` | YES | NULL | IDX(`category`) | 对应 FE 入库壳「食材类别」 |
| `tags` | `JSON` | YES | NULL | — | 可选标签数组，如 `["红薯叶"]`；**禁止**用 tags/category 冒充场景 |
| `scenes` | `JSON` | NO | — | IDX 见约束 | **场景标签集**：JSON 字符串数组，wire 英文短串。默认入库 `["normal"]`；已登记值：`normal`（普通）、`device`（一体机）；可扩展。一张图可挂多个；某类 gallery「每张只需 1 个」由该 scope 的**产品规则**约束，**非**库表全局强制单值 |
| `width` | `INT UNSIGNED` | YES | NULL | — | 像素宽 |
| `height` | `INT UNSIGNED` | YES | NULL | — | 像素高 |
| `qdrant_point_id` | `BIGINT UNSIGNED` | NO | — | UNIQUE | **MVP = `id`**；显式列便于日后迁移；写入时必须 `qdrant_point_id = id` |
| `status` | `ENUM('active','deleted')` | NO | `'active'` | IDX(`status`) | 软删；搜图只查 `active` |
| `created_at` | `DATETIME(3)` | NO | CURRENT_TIMESTAMP(3) | IDX(`created_at`) | |
| `updated_at` | `DATETIME(3)` | NO | CURRENT_TIMESTAMP(3) ON UPDATE | — | |

**约束**：

- **`path` 唯一（D4 · MySQL 1071）**：`utf8mb4` 下对 `VARCHAR(1024)` 建 `UNIQUE(path)` 会触 **MySQL 1071**（InnoDB 索引键上限 3072 字节 ≈ 768 个 utf8mb4 字符）。
  - **定案（DDL · 已落地）**：列仍 `VARCHAR(1024)`。**InnoDB + utf8mb4 下契约写的 `UNIQUE(path)` 落地为 `UNIQUE KEY uk_images_path (path(768))`**（前缀唯一，避 MySQL 1071）。冲突仍返回 `INDEX_DUPLICATE_PATH`。
  - **语义**：应用层以**完整** `path` 判等入库；前缀唯一在「前 768 字符相同、其后不同」时理论上会误冲突——MVP 路径（样图根下）应远短于 768；入库前建议规范化并 **拒绝 `len(path) > 768`**（`422` / `INDEX_PATH_TOO_LONG`），使前缀唯一 ≡ 全路径唯一。
  - **备选（本轮不采用，仅备案）**：① 缩短列为 `VARCHAR(768)` + 全列 `UNIQUE(path)`；② 另加 `path_hash CHAR(64)`（规范化 path 的 SHA-256 hex）全列 `UNIQUE`，`path` 仅普通索引。
- **`scenes`（场景）**：
  - 必须为非空 JSON **字符串数组**；元素均为已登记英文短串（MVP 登记表：`normal`、`device`；扩展须先改本契约）。
  - 入库缺省：`["normal"]`。禁止空数组。禁止用 `tags` / `category` 冒充场景。
  - 查询语义（接口字段名 `scene`，单值）：命中标签集 ⟺ MySQL `status='active' AND JSON_CONTAINS(scenes, JSON_QUOTE(:scene), '$')`（或等价）。
  - **多标签 vs 单标签**：库表允许多值；若某 gallery/scope 规定「每张只需 1 个」，由该 scope 写入/校验规则约束，不在此加全局 CHECK。
  - 索引：可对生成列或应用层约定；MVP 允许无函数索引，量级靠回表过滤。
- 搜图 join：Qdrant 返回的 id 集合 → `WHERE id IN (...) AND status='active' AND JSON_CONTAINS(scenes, JSON_QUOTE(:scene), '$')`。
- **path 仍全局唯一**：`uk_images_path (path(768))`；同 path **不因**多场景双挂（一图一行，多场景靠 `scenes` 数组）。

**FE 入库壳已有、表已覆盖**：类别 `category`、本地文件队列。  
**FE 图库壳**：管理页「图库」接真数据见 **§3.5 `GET /api/images`**；`scene` 与 search **同字段、默认 `normal`**；筛选 `q`/`category`；只列 `status=active`。

---

## 3. API 契约

**前缀强制**：全部挂在 `/api/...`。禁止裸 `/index`、`/search`、`/health`。

### 3.1 `POST /api/index`

**用途**：单张或小批量入库（embed → MySQL 行 → Qdrant upsert）。

**Content-Type**：

- `multipart/form-data`：字段 `file`（单文件）或 `files`（多文件，MVP 建议单请求 ≤ 100，与 FE 队列上限对齐）；可选 `category`（string）、`tags`（JSON 字符串数组）；可选 `scene`（单个英文短串）或 `scenes`（JSON 字符串数组）。
- 或 `application/json`：`{ "path": "...", "category": "...", "tags": [], "scene": "normal", "scenes": ["normal"] }` —— 仅当文件已在服务可达路径上（批处理样图用）；与 multipart **二选一**。

**场景写入规则**：
- 若提供 `scenes`（数组）→ 存该数组（须非空、元素均已登记）。
- 否则若提供 `scene`（单值）→ 存 `[scene]`。
- 否则 → 存 `["normal"]`。
- `scene` / `scenes` 中任一未知短串 → `422` `INDEX_UNKNOWN_SCENE`（或 `VALIDATION_ERROR`）。
- 同时提供且不一致时 → `422`（以明确错误拒绝，不静默合并）。

**成功响应** `200`：

```json
{
  "ok": true,
  "trace_id": "uuid-or-null",
  "indexed": [
    {
      "id": 1,
      "qdrant_point_id": 1,
      "path": "relative/or/abs/path.jpg",
      "url": null,
      "title": "path.jpg",
      "category": "蔬菜",
      "tags": ["红薯叶"],
      "scenes": ["normal"],
      "width": 1024,
      "height": 768,
      "status": "active",
      "created_at": "2026-10-27T10:00:00.000"
    }
  ],
  "failed": [
    {
      "filename_or_path": "bad.jpg",
      "error": "INDEX_BAD_IMAGE",
      "message": "cannot decode image"
    }
  ]
}
```

**部分成功**：HTTP 200 + `failed` 非空（与「整单失败」区分）；若请求无任何可解码图 → `400` `INDEX_EMPTY_REQUEST`。

### 3.2 `POST /api/search`

**用途**：自建向量检索；**仅当 `scene=normal`（或缺省）且自建 top-k 为空**时触发 FlyB 兜底（§4）。其他 scene 自建空则直接空，不调 FlyB。

**请求**（与现 FE 能力对齐，两种互斥）：

A. `multipart/form-data`：`file` = 查询图  
B. `application/json`：`{ "img_url": "https://..." }`

可选 query/body 字段：

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `scene` | string | `normal` | **单值过滤**：只返回 `scenes` 标签集**包含**该值的图。缺省 = `normal`。**禁止**缺省混搜全库。未知短串 → `422` `SEARCH_UNKNOWN_SCENE`。不提供「全场景」默认值；若产品要跨场景须显式另议（本轮不做） |
| `top_k` | int | 10 | 自建召回条数，范围 1～50 |
| `score_threshold` | float \| null | **0.55** | 拒识阈值；语义见 §3.2.1。**省略 / null = 0.55**（开启拒识）；显式 **`0`** = 关闭拒识；可调 **0.30–1**（含 1；step 0.01） |
| `trace_id` | string \| null | 服务端生成 | |

#### 3.2.1 `score_threshold`（拒识 · FE 可调）

> **沿革（2026-12-03）**：业务搜图 `POST /api/search/auto/file`、`/url` 的 `score_threshold` 缺省已在现行 SSOT `docs/image-search-pg-v01-data-contract.md` §6.6.1 **另定为 0.8**（整图+区域同参）；**2026-12-10 起**业务搜图的阈值由配置决定，整图、区域各用 `AUTO_SEARCH_CONFIG` 里的一个（缺省都是 0.8，合法域同本节）；请求里的 `score_threshold` 只为兼容接收，不起作用（2026-12-12）。本节数字仍描述 `POST /api/search`（及后来的 batch）缺省 **0.55**，不必按本节覆盖 auto-search。

**目的**：挡住「不像」的自建命中；低于阈值的点**不入** `result`。算法烟测（食物微调 ONNX + Cosine L2 dim=1024）：近图 ≈0.99，噪声约 0.55 可拒 → **默认 0.55**。

| 项 | 约定 |
|---|---|
| 缺省 / 省略 / `null` | **一律视为 `0.55`**（拒识**开启**）。**禁止**把 null/省略解释成「不过滤」——否则噪声 top_k 会直接吐给 FE |
| 关闭拒识 | 须**显式**传 **`score_threshold=0`**（约定哨兵：只按 `top_k` + scene/active，不做分过滤）。`>0` 才过滤 |
| 比较 | 生效阈值 `T` 下保留 **`score >= T`**；**严格低于**丢弃。相等保留 |
| FE/产品可调 | **`0.30`～`1`**（含 1），步进 **`0.01`**（滑条/输入建议对齐）。另允许哨兵 **`0`** |
| 硬校验 | 有限 float；合法集合 = **`{0} ∪ [0.30, 1]`**（含 1）。NaN/Inf、负数、`(0, 0.30)`、`>1` → **`422` `SEARCH_BAD_SCORE_THRESHOLD`**（必选，不再与 VALIDATION_ERROR 二选一） |
| 作用面 | **仅自建路径**（Qdrant → 阈值 → MySQL）。**不**作用于 FlyB 行 |
| 与 `scene` | **正交**：任意合法 scene 都先按阈值滤自建。`scene` 只决定空列表后是否 FlyB（§4.1） |
| 与 `top_k` | **先** Qdrant `limit=top_k` 取近邻（可用原生 score_threshold 等价），**再**丢掉 `score < T` 的点。不先无界扫库再截 k；也**不**在滤后回补低分凑满 k |
| 空列表 → FlyB | 拒识后（及 MySQL active+scene）长度 == 0：**仅 `scene=normal`（含缺省）**可调 FlyB；其他 scene → `source=empty`。本地拒识空 **≠** 短路外搜 |
| 有 ≥1 条自建 | 阈值后仍 ≥1 —— **禁止**再调 FlyB 混排/替换 |
| 本轮范围 | 先锁 **normal** 默认档 0.55；`device` 更严建议见附录 B（占位，本轮不强制） |

**FE**：搜索页可调控件绑定本字段；不传控件时走默认 **0.55**；提供「关闭拒识」须显式提交 `0`。

**成功响应** `200`（有文档时优先返回数组；空时可用 envelope）：

```json
{
  "ok": true,
  "trace_id": "...",
  "source": "self",
  "result": [
    {
      "id": "1",
      "title": "红薯叶_001.jpg",
      "image_url": "http://127.0.0.1:8320/api/images/file?id=1",
      "thumbnail_url": null,
      "similarity": 0.91,
      "category": "蔬菜",
      "scenes": ["normal"],
      "page_url": null,
      "site_name": "local",
      "text_snippets": [],
      "width": 1024,
      "height": 768,
      "details": {
        "page_url": null,
        "site": "local",
        "text_snippets": [],
        "images": [
          {
            "image_url": "http://127.0.0.1:8320/api/images/file?id=1",
            "thumbnail_url": null,
            "alt": "红薯叶_001.jpg",
            "width": 1024,
            "height": 768
          }
        ]
      }
    }
  ]
}
```

`source` 取值：

- `self`：自建 Qdrant 命中（非空）
- `flyb`：自建为空后走 FlyB 的结果
- `empty`：自建空且 FlyB 也空 / 上游 empty envelope

双侧皆空示例：

```json
{
  "ok": true,
  "trace_id": "...",
  "source": "empty",
  "result": {
    "results": [],
    "status": "upstream_empty_response",
    "message": "no local matches; flyb also empty",
    "upstream_error": null
  }
}
```

> FE `normalizeSearchResponse` 已支持「数组」或 `{ results, status }` envelope。后端优先返回 **数组**（自建/FlyB 有文档时）；仅空 envelope 时用对象。

#### 与 FE `SearchImage` 对齐 / **需适配层**

| FE 字段（normalize 后） | 自建 API 建议 wire | 缺口 |
|---|---|---|
| `id` | string 化的 MySQL id | 现 FE 用 `image-${index}`；**需适配层**改为稳定业务 id（或暂时兼容 index id） |
| `title` | `title` | OK |
| `imageUrl` | `image_url`（须 http(s)，`safeHttpUrl` 校验） | 本地 path **不能**直接当 URL → **需适配层/文件网关**（建议 `GET /api/images/file?id=`）；否则卡片无图 |
| `thumbnailUrl` | `thumbnail_url` | 可 null |
| `similarity` | `similarity` ∈ [-1,1] | 自建用 cosine score；FlyB 现多为 null |
| `category` | `category` | OK |
| `pageUrl` | `details.page_url` | 自建可 null |
| `siteName` | `details.site` / site.name | 自建建议 `"local"` |
| `snippets` | `details.text_snippets` | 自建 `[]` |
| `width`/`height` | `details.images[0]` | OK |
| `raw` | 整行 | OK |

| 调用面 | 说明 |
|---|---|
| 现 `search.ts` → `/api/predict/searchImage_*` | **需适配层**改为 `/api/search`，或后端把 predict 转发到同一编排（PM 定） |
| 入库按钮「待接入」 | **需适配层**对接 `POST /api/index` |
| 旧 FlyB-only 文案 `upstream_empty_response` | 自建空但 FlyB 有结果时不应再显示「上游暂未返回」；**需适配层**认 `source` |

### 3.3 健康检查 `GET /api/health`

MVP 聚合检查（**不**替代现有 `healthz`/`readyz`；二者可继续给容器探针）。

**响应** `200`（全依赖可用）或 `503`：

```json
{
  "ok": true,
  "ts": "2026-10-27T10:00:00",
  "components": {
    "api": { "ok": true },
    "embedding": { "ok": true, "model_path": "config/model/embedding/embeddingcls-7c11052d2dc4/multitask_cls.onnx", "vector_dim": 1024, "embedding_space_id": "es_a1b2c3d4e5f6" },
    "qdrant": { "ok": true, "collection": "image_embeddings", "points_count": 0, "embedding_space_id": "es_a1b2c3d4e5f6" },
    "postgres": { "ok": true },
    "flyb": { "ok": true, "optional": true }
  }
}
```

规则：`embedding` / `qdrant` / `postgres` 任一不可用 → 整体 `ok=false` 且 HTTP 503。`flyb` 失败 **不**导致 503（兜底可选；但应在 JSON 里标 `ok=false` 便于排障）。
`embedding` / `qdrant` 均应暴露 `embedding_space_id`；若配置与 meta 不一致，对应组件 `ok=false`，并在 `detail`（或同级字段）给出 `configured` / `stored`；整体 503，错误语义同 `VECTOR_SPACE_MISMATCH`。

现网对照：`GET /api/healthz` 轻量存活可保留；`GET /api/readyz` 当前检查 segmentor/clip，与 MVP embedding/qdrant **不一致** —— 后端架构改 ready 语义或让 `/api/health` 专管 MVP，**需实现时对齐，勿静默删旧探针**。

### 3.4 本地文件读取（支撑结果卡，非 PM 原文但为缺口所逼）

建议（后端可微调路径，但须 `/api` 前缀）：

`GET /api/images/file?id={images.id}` → `image/*` 字节流（仅 `status=active`）。

标为 **需适配层**：无此接口则自建结果的 `image_url` 无法过 FE `safeHttpUrl`。


### 3.5 `GET /api/images`（图库 list）

**用途**：管理页图库列表真数据（对齐 FE `ManagementViews` library：名称搜索、类别筛选、每页 24、网格/列表展示由 FE 负责）。

**本刀范围**：只读 list；**不做**软删/硬删 API；响应**永不**包含 `status=deleted` 行。

**Query 参数**：

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `scene` | string | `normal` | 与 `POST /api/search` **同字段**：只返回 `scenes` **包含**该值的行。**禁止**缺省混列全场景。未知短串 → `422` `LIST_UNKNOWN_SCENE` |
| `page` | int | `1` | 1-based；`<1` → 422 |
| `page_size` | int | `24` | 与 FE「每页 24 张」对齐；范围 1～100 |
| `q` | string \| omit | — | 可选；trim 后空视为未传。匹配 **`title` 子串**（建议大小写不敏感）或 **`tags` 数组任一元素子串**（满足 FE「搜索图片名称或食材」）；不匹配 path |
| `category` | string \| omit | — | 可选；精确匹配 `images.category`。FE「全部类别」= **不传**本参数（勿传空串当过滤） |
| `trace_id` | string \| omit | 服务端生成 | |

**固定过滤（服务端写死）**：`status = 'active'` **且** `JSON_CONTAINS(scenes, JSON_QUOTE(:scene), '$')`。

**排序**：`created_at DESC`，同分（同时间）再按 `id DESC`。

**成功响应** `200`：

```json
{
  "ok": true,
  "trace_id": "...",
  "scene": "normal",
  "page": 1,
  "page_size": 24,
  "total": 109,
  "items": [
    {
      "id": 1,
      "qdrant_point_id": 1,
      "path": "relative/or/abs/path.jpg",
      "url": null,
      "image_url": "http://127.0.0.1:8320/api/images/file?id=1",
      "title": "红薯叶_001.jpg",
      "category": "蔬菜",
      "tags": ["红薯叶"],
      "scenes": ["normal"],
      "width": 1024,
      "height": 768,
      "status": "active",
      "created_at": "2026-10-27T10:00:00.000",
      "updated_at": "2026-10-27T10:00:00.000"
    }
  ]
}
```

**字段说明（对齐 §2 + FE）**：

| 响应字段 | 来源 / 规则 |
|---|---|
| `id` / `qdrant_point_id` | MySQL；与入库响应同形 |
| `path` | 库内路径；**不能**当浏览器 URL |
| `url` | 库内 http(s) 或 null |
| `image_url` | **推荐**始终填可过 FE `safeHttpUrl` 的地址：优先 `url`，否则 `GET /api/images/file?id=`（§3.4）；二者皆无时可为 null（卡片无图，标 **需适配层**） |
| `title` / `category` / `tags` / `scenes` / `width` / `height` | 同 §2；`scenes` 为完整标签数组（请求已按单值 `scene` 过滤） |
| `status` | 恒为 `active`（本接口不返回 deleted） |
| `created_at` / `updated_at` | ISO-8601 或 MySQL datetime 字符串；FE 列表「入库时间」用 `created_at` |
| `total` | 满足过滤条件的总行数（非仅本页） |

**空页**：`200` + `items: []` + `total: 0`（或 total>0 但 page 超出时 `items: []` 且 `total` 仍为全集计数）。

**错误**：未知 `scene` → `LIST_UNKNOWN_SCENE`；非法 `page`/`page_size` → `VALIDATION_ERROR`；元数据库（PostgreSQL）失败 → `LIST_POSTGRES_FAILED`（502）。

---

## 4. 错误码 / 空结果 → FlyB 语义

### 4.1 「自建 top-k 为空」判定（写死）

在调用 FlyB **之前**，完成：

1. 解析 `scene`（缺省 `normal`）；未知 → `422`，不检索、不调 FlyB；
2. 查询图 embed 成功；
3. Qdrant `search`（collection=`image_embeddings`，`limit=top_k`；不要无界扫库再截；可用原生 score_threshold 与下一步等价）；
4. 解析拒识阈值 `T`（§3.2.1：省略/`null`→`0.55`；显式 `0`→关闭；否则须在可调范围内）：若 `T>0`，丢掉 `score < T` 的点，保留 `score >= T`；`T=0` 跳过本步；
5. 用保留 id 查 MySQL：`status='active' AND JSON_CONTAINS(scenes, JSON_QUOTE(:scene), '$')`，去掉不存在/已删/场景不匹配的 id；
6. **若最终列表长度 == 0**：
   - 且 **`scene` 为 `normal`（含请求缺省）** ⇒ 判定 **自建 top-k 为空** ⇒ **允许**触发 FlyB；
   - 且 **`scene` 为其他值**（如 `device`）⇒ **不**调 FlyB，直接 `source=empty`。

**禁止 FlyB 的情况**：

- 自建已有 ≥1 条（阈值过滤后仍 ≥1，即使分刚过线）—— **不得**再调 FlyB 混排或替换；
- 仅因 `score_threshold` 把本来有的低分点滤光而变空 —— **仍算**自建空，按上条 scene 规则决定是否 FlyB（**不是**错误、**不是**「有命中」）；
- 请求 `scene ≠ normal`（且非缺省等价）—— 空结果保持 empty；
- embed / Qdrant / MySQL 基础设施错误 —— 返回对应 5xx/错误码，**不得**用 FlyB 冒充自建成功；
- 查询图非法 / 未知 scene —— `4xx`，不调 FlyB。

FlyB 返回形态沿用现 `FlyBSearch.parse_results`（数组或 `upstream_empty_response` envelope）。契约 **不**发明 FlyB-first 路径。FlyB 结果**不保证**带本地 `scenes` 语义（仅 normal 路径兜底）。

### 4.2 错误码表

统一 JSON：`{ "ok": false, "error": "<CODE>", "detail": "...", "trace_id": "..." }`（与现 validation handler 的 `error` 字段风格接近）。

| CODE | HTTP | 场景 |
|---|---|---|
| `VALIDATION_ERROR` | 422 | 参数/类型错误 |
| `SEARCH_BAD_SCORE_THRESHOLD` | 422 | `score_threshold` 非有限，或不在 `{0} ∪ [0.30, 1]`（含 1） |
| `INDEX_EMPTY_REQUEST` | 400 | 无文件且无 path |
| `INDEX_BAD_IMAGE` | 422 | 解码失败/非图 |
| `INDEX_BAD_EMBEDDING` | 422 | 维数/NaN/零向量 |
| `INDEX_DUPLICATE_PATH` | 409 | path 唯一冲突 |
| `INDEX_PATH_TOO_LONG` | 422 | `path` 规范化后长度 > 768（与 `UNIQUE(path(768))` 语义对齐） |
| `INDEX_UNKNOWN_SCENE` | 422 | `scene`/`scenes` 含未登记短串 |
| `INDEX_QDRANT_FAILED` | 502 | 写向量失败（元数据应回滚或标失败） |
| `INDEX_POSTGRES_FAILED` | 502 | 写元数据失败；也用于元数据库连接 / 启动时表结构检查失败 |
| `SEARCH_BAD_IMAGE` | 422 | 查询图无效 |
| `SEARCH_UNKNOWN_SCENE` | 422 | 请求 `scene` 未登记 |
| `SEARCH_BAD_EMBEDDING` | 422 | 查询向量非法 |
| `SEARCH_QDRANT_FAILED` | 502 | 检索基础设施失败（**不**降级 FlyB） |
| `SEARCH_POSTGRES_FAILED` | 502 | 元数据 join 失败 |
| `SEARCH_FLYB_FAILED` | 502 | 已判定自建空，但 FlyB 超时/HTTP/解析失败 |
| `VECTOR_DIM_MISMATCH` | 503 | 配置 dim ≠ collection / 模型输出 |
| `NOT_READY` | 503 | embedding/qdrant/postgres 未就绪 |
| `INTERNAL_ERROR` | 500 | 未分类 |

健康：`GET /api/health` 用组件级 `ok`，不必再拆业务 CODE。

---

## 5. Docker Compose（契约层要求）

本机需可起：

- **Qdrant**（默认端口 6333/6334，collection 由应用 ensure）
- **MySQL 8**（库名建议 `image_embedding`，账号走 env，**勿把密码写入本 SSOT**）
- 现有 **api** 服务继续；通过 env 注入 `QDRANT_URL`、`MYSQL_DSN`、`VECTOR_DIM=1024`

具体 service 名与是否并入 `backend/docker-compose.yml` 由后端架构定；本契约只要求 **本地可一键起 Qdrant+MySQL**。

---

## 6. 开工点（谁可以动）

| 角色 | 可开工项 | 阻塞 |
|---|---|---|
| **算法逻辑** | dim 已锁定 1024；可开工：索引/查询伪代码、阈值建议、样图 embedding 质量抽检 | 无 |
| **后端架构** | Compose Qdrant+MySQL；表 images（含 `scenes`）；collection ensure（单库 + embedding_space_id 门禁）；POST /api/index、POST /api/search（`scene` 默认 normal + MySQL JSON 过滤）；GET /api/health；**仅 normal** 空结果 FlyB；可选 GET /api/images/file；编排自建-first | 无（旧 predict 保留不动；scenes 以本契约为准） |
| **前端架构** | 图库接 `GET /api/images`（page_size=24、`scene`/`q`/`category`）；入库仍 `/api/index`；search 适配层；认 `image_url`/`scenes`/`source` | 等 §3.5 形状经 PM 审 |

---

## 7. 已锁定 / 仍可选

- [x] `VECTOR_DIM` = **1024**（`multitask_cls.onnx` / `cls_emb`，L2 后 `(1024,)`）
- [x] `embedding_space_id` 生成规则 + 启动门禁（§1.5）；错误码 `VECTOR_SPACE_MISMATCH`
- [x] 场景：`scenes` JSON 数组；接口 `scene` 默认 `normal`；单 collection；FlyB 仅 normal
- [x] 图库 list：`GET /api/images`（§3.5）；软删 API 本刀不做
- [x] `score_threshold`（§3.2.1）：**缺省 0.55**；显式 `0` 关拒识；可调 0.30–1（含 1）step 0.01；越界 `SEARCH_BAD_SCORE_THRESHOLD`；与 scene/`top_k`/FlyB 交互锁定
- [ ] （附录 B 占位）`device` 更严默认档（建议 0.65）—— 本轮不强制
- [ ] （未实施）按 scope 分 Qdrant collection —— 见附录 A

---

## 8. 变更记录

| 日期 | 说明 |
|---|---|
| 2026-10-27 | 初稿：Qdrant / MySQL / `/api/index` `/api/search` `/api/health` / 空→FlyB；标现网 FlyB-first 冲突与 FE 适配缺口 |
| 2026-10-27 | **dim 锁定 1024**（算法实测 cls_emb）；去掉待回填占位；校验仍拒绝 ≠1024 |
| 2026-10-27 | **PM 拍板**：自建-first（空才 FlyB）；旧 predict/searchImage_* 保留不动，新能力只加 /api/search |
| 2026-10-28 | **D4**：`uk_images_path (path(768))`；`INDEX_PATH_TOO_LONG` |
| 2026-10-28 | **场景拍板**：`scenes` 多标签 JSON；接口 `scene` 默认 normal；单 collection；FlyB 仅 normal；list 延后但同字段；附录 A 分 collection 扩展位 |
| 2026-10-28 | **§1.5 embedding_space_id**：生成规则（含 weights_fingerprint）、meta 落点、启动门禁 `VECTOR_SPACE_MISMATCH`、health 带回、换模语义 |
| 2026-10-28 | **§3.5 图库 list**：`GET /api/images`；scene 默认 normal；q/category/分页；仅 active；对齐 FE ManagementViews |
| 2026-10-28 | **拒识 §3.2.1（初稿）**：字段语义；缺省曾写 null（已废） |
| 2026-10-28 | **拒识锁数字**：缺省/**null**=**0.55**；显式 `0`=关；可调 0.30–0.95 step 0.01（后改上限 1）；`SEARCH_BAD_SCORE_THRESHOLD`；附录 B device 占位 |
| 2026-10-28 | **拒识上限**：总裁裁定合法上限 **0.95→1**（含 1）；合法 `{0}∪[0.30,1]`；其余不变 |
| 2026-11-07 | **去 MySQL 命名（破坏性）**：元数据库已是 PostgreSQL。错误码 `INDEX_MYSQL_FAILED` / `SEARCH_MYSQL_FAILED` / `LIST_MYSQL_FAILED` → `INDEX_POSTGRES_FAILED` / `SEARCH_POSTGRES_FAILED` / `LIST_POSTGRES_FAILED`；`/api/health` 的 `components.mysql` → `components.postgres`；HTTP 状态码不变 |

---

## 附录 A · 按 scope 分 Qdrant collection（**未实施**）

> 算法侧主张：按场景/scope 分 collection 可降低串库风险。本轮总裁/PM 定案：**YAGNI**，保持单一 `image_embeddings`；权威场景过滤在 MySQL。

**扩展位（日后若实施，须先改本契约再改代码）**：

| scope / scene | collection（示例名） | 说明 |
|---|---|---|
| `normal` | `image_embeddings` | 现网单库；迁移期可保持此名 |
| `device` | `image_embeddings_device` | 示例；维数/模型须仍与契约一致或单独立项 |
| （未来） | （映射表扩行） | 禁止静默把请求 scene 打进未映射 collection |

实施时建议：配置项 `SCENE_COLLECTION_MAP`（scene → collection name）；ensure 各 collection；search 只查映射目标；**禁止**跨 collection 混搜除非显式产品需求。
未实施前：忽略本表，一律 `image_embeddings`。


---

## 附录 B · 按 scene 的拒识默认档（**占位 · 本轮不强制**）

> 算法/产品可日后按场景收紧。本轮 **仅强制 normal 默认 0.55**；实现可先忽略本表，一律走 §3.2.1。

| scene | 建议默认 `score_threshold` | 说明 |
|---|---|---|
| `normal` | **0.55** | 已锁定（§3.2.1） |
| `device` | **0.65**（建议） | 更严；未产品拍板前 **不得**静默启用 |
| （未来） | （填表） | 须先改本契约再改代码 |

若启用分 scene 默认：省略字段时按请求 `scene` 查本表；显式传入仍覆盖；显式 `0` 仍表示关闭拒识。

