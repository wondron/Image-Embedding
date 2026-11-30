"""数据集批量入库：图片所在文件夹对应类别（菜名 → 「食材管理」里的类别），多路并发上传，可断点续传。

几十万张图用它，不用「上传与导入」页面或 index_folder.py（逐张串行、一次一个类别、中断后已传的图要重新处理）。
每张图仍是一次 POST /api/index，和页面同一个接口。只依赖 requests，能访问后端的机器都能跑；
图片放在服务器上时就在服务器上跑（--base-url http://127.0.0.1:8320），不要隔着网络再传一遍。

1. 生成类别对照表（只读类别，不上传）：
     python scripts/bulk_index.py plan --root D:/dataset/菜谱 --map category_map.csv
   按图片所在文件夹的名字匹配启用的类别：中文主名、别名或编码一致（不区分大小写和全半角）。
   CSV 用 UTF-8 BOM，Excel 能直接打开，列为 folder, images, size_mb, category_code, category_name, match, candidates。
   match：name 主名一致 / alias 别名一致 / code 编码一致 / manual 你填的 / ambiguous 多个类别同名
   （candidates 里挑一个填进 category_code）/ none 没找到 / unknown 填的编码不存在或已停用。
   只改 category_code 一列；重跑 plan 保留已填的编码，刷新其余列。
2. 试跑：python scripts/bulk_index.py run --root D:/dataset/菜谱 --map category_map.csv --limit 1000
   看最后打印的速度，估全量要多久。
3. 全量：python scripts/bulk_index.py run --root D:/dataset/菜谱 --map category_map.csv --workers 4

run 的规则：
- category_code 为空的文件夹默认不上传（--unmapped unlabeled 则按未标注上传）；对照表里有不存在或已停用的
  编码时不开始。类别默认记为自动标注（--label-status verified 记为已核验）。
- 每张图处理完立即追加一行到进度文件（默认在对照表旁边：<对照表名>.journal.jsonl）。重跑时跳过已完成的
  （同路径、同大小、同修改时间），失败的再试一次。Ctrl+C 是安全的：正在传的几张没有记，下次再传，服务端按内容去重。
- 上传前本地算 SHA-256 得到图片 id（和服务端同一算法），先 GET /api/images/{id}：库里已有的不再上传。
  已有的图片沿用原来的标注：类别和对照表一致记「已存在」，不一致记「类别不同」、不改；
  加 --update-existing 时把它们改成对照表的类别（PATCH /api/images/{id}）。
- 数据集里字节完全相同的图片只传第一张，其余记「重复」。
- 连不上、超时、429、5xx 自动重试；连续 --max-server-failures 张重试完仍失败就停止。
  表单字段不合法（如 source_type 不是枚举里的值）时第一张就停止。
退出码：0 全部完成；1 有失败或中途停止；2 参数不对或后端未就绪，没有上传。
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import mimetypes
import os
import sys
import threading
import time
import unicodedata
import uuid
from collections import Counter
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, TypeVar
from urllib.parse import urlsplit

import requests

DEFAULT_EXTS = (".jpg", ".jpeg", ".png", ".webp")
# 认得出是图片、但默认不传的扩展名：plan 里单独列出数量
OTHER_IMAGE_EXTS = frozenset({".bmp", ".gif", ".tif", ".tiff", ".heic", ".avif", ".jfif"})
MAP_COLUMNS = ("folder", "images", "size_mb", "category_code", "category_name", "match", "candidates")
# 进度文件里算「完成」的结果：重跑时跳过（differs 只在 --update-existing 时再处理）
DONE = frozenset({"created", "existed", "updated", "duplicate"})
STATUS_TEXT = {
    "created": "新入库", "existed": "已存在", "differs": "类别不同", "updated": "已改类别",
    "duplicate": "重复", "failed": "失败",
}
# 200 响应里这张图在 failed 中时，这些错误码是服务端的问题，值得重试
SERVER_ERRORS = frozenset({"INTERNAL_ERROR", "NOT_READY", "INDEX_QDRANT_FAILED", "INDEX_POSTGRES_FAILED"})
# 表单字段的问题：每张图带的是同一组字段，后面的图片都会同样失败
FORM_ERRORS = frozenset({"VALIDATION_ERROR", "INDEX_UNKNOWN_SCENE"})
# 第 n 次重试前等 BACKOFF_SECONDS × 2^(n-1) 秒
BACKOFF_SECONDS = 2.0
# 多久打印一次进度（秒）
PROGRESS_SECONDS = 10.0

T = TypeVar("T")


# -- 类别 -------------------------------------------------------------------------------


def normalize(text: str) -> str:
    """匹配用：全半角统一、去首尾空白、不区分大小写。"""
    return unicodedata.normalize("NFKC", text).strip().casefold()


@dataclass(frozen=True)
class Category:
    id: int
    code: str
    name: str
    path: str  # 菜品 / 肉类 / 红烧肉
    active: bool


class Catalog:
    """GET /api/categories 的类别：按编码找，按文件夹名字匹配（只匹配启用的类别）。"""

    def __init__(self, items: Iterable[dict[str, Any]]) -> None:
        rows = [item for item in items if isinstance(item, dict) and isinstance(item.get("id"), int)]
        raw = {item["id"]: item for item in rows}
        self.by_id: dict[int, Category] = {}
        self._by_code: dict[str, Category] = {}
        self._index: dict[str, dict[str, list[Category]]] = {"name": {}, "alias": {}, "code": {}}
        for item in rows:
            name = str(item.get("name") or item.get("code") or "")
            category = Category(int(item["id"]), str(item.get("code") or ""), name, self._path(item, raw), item.get("is_active", True) is not False)
            self.by_id[category.id] = category
            self._by_code[category.code.lower()] = category
            if not category.active:
                continue
            names = [str(entry.get("name") or "") for entry in item.get("names") or [] if isinstance(entry, dict)]
            self._add("name", item.get("name"), category)
            for alias in names:
                if alias and normalize(alias) != normalize(name):
                    self._add("alias", alias, category)
            self._add("code", category.code, category)

    @staticmethod
    def _path(item: dict[str, Any], raw: dict[int, dict[str, Any]]) -> str:
        parts, seen, node = [], set(), item
        while isinstance(node, dict) and node.get("id") not in seen:
            seen.add(node.get("id"))
            parts.append(str(node.get("name") or node.get("code") or ""))
            node = raw.get(node.get("parent_id"))
        return " / ".join(reversed(parts))

    def _add(self, kind: str, text: Any, category: Category) -> None:
        if isinstance(text, str) and text.strip():
            bucket = self._index[kind].setdefault(normalize(text), [])
            if category not in bucket:
                bucket.append(category)

    def by_code(self, code: str) -> Category | None:
        return self._by_code.get(code.strip().lower())

    def match(self, folder_name: str) -> tuple[str, list[Category]]:
        """(name / alias / code / ambiguous / none, 候选类别)：主名优先，其次别名，再次编码。"""
        key = normalize(folder_name)
        for kind in ("name", "alias", "code"):
            hits = self._index[kind].get(key, [])
            if len(hits) == 1:
                return kind, hits
            if hits:
                return "ambiguous", hits
        return "none", []


# -- 数据集与对照表 ----------------------------------------------------------------------


@dataclass(frozen=True)
class ImageFile:
    rel: str  # 相对 --root 的路径（/ 分隔），也是「入库任务」里显示的文件名
    folder: str  # 所在文件夹（相对 --root；根目录本身是 "."）
    size: int
    mtime_ns: int


def scan(root: Path, exts: Iterable[str]) -> tuple[list[ImageFile], Counter[str]]:
    """root 下（含子文件夹）扩展名在 exts 里的图片，按路径排序；另返回其他图片格式的数量。"""
    wanted = {ext.lower() for ext in exts}
    files: list[ImageFile] = []
    others: Counter[str] = Counter()
    for current, dirs, names in os.walk(root):
        dirs.sort()
        folder = Path(current).relative_to(root).as_posix()
        for name in names:
            ext = os.path.splitext(name)[1].lower()
            if ext in wanted:
                stat = os.stat(os.path.join(current, name))
                rel = name if folder == "." else f"{folder}/{name}"
                files.append(ImageFile(rel, folder, stat.st_size, stat.st_mtime_ns))
            elif ext in OTHER_IMAGE_EXTS:
                others[ext] += 1
    files.sort(key=lambda item: item.rel)
    return files, others


def folder_name(root: Path, folder: str) -> str:
    """拿来匹配类别的名字：文件夹本身的名字（根目录用 --root 的名字）。"""
    return root.name if folder == "." else folder.rsplit("/", 1)[-1]


def read_map(path: Path) -> dict[str, str]:
    """对照表：文件夹 -> 类别编码（可能为空）。"""
    if not path.is_file():
        return {}
    with path.open(encoding="utf-8-sig", newline="") as handle:
        return {
            (row.get("folder") or "").strip(): (row.get("category_code") or "").strip()
            for row in csv.DictReader(handle)
            if (row.get("folder") or "").strip()
        }


def write_map(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=MAP_COLUMNS)
        writer.writeheader()
        writer.writerows(rows)
    os.replace(tmp, path)


def plan_rows(root: Path, files: list[ImageFile], catalog: Catalog, previous: dict[str, str]) -> list[dict[str, Any]]:
    """每个有图片的文件夹一行：自动匹配的类别，或保留对照表里已填的编码。"""
    counts: Counter[str] = Counter()
    sizes: Counter[str] = Counter()
    for item in files:
        counts[item.folder] += 1
        sizes[item.folder] += item.size
    rows = []
    for folder in sorted(counts):
        how, hits = catalog.match(folder_name(root, folder))
        suggested = hits[0].code if how in {"name", "alias", "code"} else ""
        code = previous.get(folder, "") or suggested
        if code and code != suggested:
            chosen = catalog.by_code(code)
            how = "manual" if chosen and chosen.active else "unknown"
        else:
            chosen = catalog.by_code(code) if code else None
        rows.append({
            "folder": folder,
            "images": counts[folder],
            "size_mb": f"{sizes[folder] / 2**20:.1f}",
            "category_code": code,
            "category_name": chosen.path if chosen else "",
            "match": how,
            "candidates": "；".join(f"{hit.code}（{hit.path}）" for hit in hits) if how in {"ambiguous", "none"} or len(hits) > 1 else "",
        })
    return rows


# -- 进度文件 ----------------------------------------------------------------------------


def load_journal(path: Path) -> dict[str, dict[str, Any]]:
    """每个文件最后一条记录；写到一半的行（中断时）跳过。"""
    records: dict[str, dict[str, Any]] = {}
    if not path.is_file():
        return records
    with path.open(encoding="utf-8") as handle:
        for line in handle:
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(record, dict) and isinstance(record.get("path"), str):
                records[record["path"]] = record
    return records


class Journal:
    def __init__(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self._lock = threading.Lock()
        self._handle = path.open("a", encoding="utf-8")

    def write(self, record: dict[str, Any]) -> None:
        line = json.dumps(record, ensure_ascii=False)
        with self._lock:
            self._handle.write(line + "\n")
            self._handle.flush()

    def close(self) -> None:
        self._handle.close()


# -- 后端 --------------------------------------------------------------------------------


class Failure(Exception):
    """一次请求没有成功；server_side：连不上、超时、429、5xx，值得重试。"""

    def __init__(self, error: str, detail: str, *, server_side: bool = False) -> None:
        super().__init__(f"{error}: {detail}")
        self.error = error
        self.detail = detail
        self.server_side = server_side


def body_of(resp: requests.Response) -> dict[str, Any]:
    try:
        body = resp.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


class Backend:
    """后端接口；每个线程一个 requests.Session。服务端的问题按 retries 重试。"""

    def __init__(self, base_url: str, *, timeout: float, retries: int) -> None:
        self.base_url = base_url.strip().rstrip("/")
        self.timeout = timeout
        self.retries = retries
        self._local = threading.local()

    @property
    def session(self) -> requests.Session:
        session = getattr(self._local, "session", None)
        if session is None:
            session = self._local.session = requests.Session()
        return session

    def _send(self, method: str, path: str, **kwargs: Any) -> requests.Response:
        try:
            return self.session.request(method, self.base_url + path, timeout=self.timeout, **kwargs)
        except requests.RequestException as exc:
            raise Failure(type(exc).__name__, str(exc), server_side=True) from exc

    @staticmethod
    def _fail(resp: requests.Response, body: dict[str, Any]) -> Failure:
        return Failure(
            str(body.get("error") or f"HTTP_{resp.status_code}"),
            str(body.get("detail") or resp.text[:200]),
            server_side=resp.status_code == 429 or resp.status_code >= 500,
        )

    def retrying(self, call: Callable[[], T]) -> T:
        for attempt in range(self.retries + 1):
            try:
                return call()
            except Failure as failure:
                if not failure.server_side or attempt == self.retries:
                    raise
                time.sleep(BACKOFF_SECONDS * 2**attempt)
        raise AssertionError("unreachable")

    def health(self) -> dict[str, Any]:
        """GET /api/health：embedding、Qdrant、PostgreSQL 都可用时 200。"""
        resp = self._send("GET", "/api/health")
        body = body_of(resp)
        if resp.status_code == 200 and body.get("ok"):
            return body
        down = [
            f"{name}: {comp.get('detail')}" for name, comp in (body.get("components") or {}).items()
            if isinstance(comp, dict) and not comp.get("ok") and not comp.get("optional")
        ]
        raise Failure(f"HTTP_{resp.status_code}", "；".join(down) or resp.text[:200])

    def categories(self) -> Catalog:
        resp = self._send("GET", "/api/categories")
        body = body_of(resp)
        if resp.status_code != 200:
            raise self._fail(resp, body)
        return Catalog(body.get("categories") or [])

    def image(self, image_id: str) -> dict[str, Any] | None:
        """GET /api/images/{id}：已存的图片，不在库里为 None。"""
        def call() -> dict[str, Any] | None:
            resp = self._send("GET", f"/api/images/{image_id}")
            body = body_of(resp)
            if resp.status_code == 404 and body.get("error") == "IMAGE_NOT_FOUND":
                return None
            if resp.status_code != 200 or not isinstance(body.get("image"), dict):
                raise self._fail(resp, body)
            return body["image"]
        return self.retrying(call)

    def index(self, name: str, data: bytes, form: dict[str, str]) -> dict[str, Any]:
        """POST /api/index 一张图：indexed[0]（带 created）。"""
        mime = mimetypes.guess_type(name)[0] or "application/octet-stream"

        def call() -> dict[str, Any]:
            # 文件名用相对路径：「入库任务」里看得出是哪个文件夹的哪张图
            resp = self._send("POST", "/api/index", files={"file": (name, data, mime)}, data=form)
            body = body_of(resp)
            if not resp.ok:
                raise self._fail(resp, body)
            indexed, failed = body.get("indexed"), body.get("failed")
            if isinstance(indexed, list) and len(indexed) == 1 and isinstance(indexed[0], dict) and indexed[0].get("id"):
                return indexed[0]
            if isinstance(failed, list) and failed and isinstance(failed[0], dict):
                error = str(failed[0].get("error") or "NO_RESULT")
                raise Failure(error, str(failed[0].get("detail") or ""), server_side=error in SERVER_ERRORS)
            raise Failure("INVALID_RESPONSE", f"入库接口返回格式不正确：{resp.text[:200]}")
        return self.retrying(call)

    def set_category(self, image_id: str, category_id: int, label_status: str) -> dict[str, Any]:
        def call() -> dict[str, Any]:
            resp = self._send("PATCH", f"/api/images/{image_id}", json={"category_id": category_id, "label_status": label_status})
            body = body_of(resp)
            if resp.status_code != 200 or not isinstance(body.get("image"), dict):
                raise self._fail(resp, body)
            return body["image"]
        return self.retrying(call)


def image_id_of(data: bytes) -> str:
    """和服务端同一算法（app.core.rules.image_ids.uuid_from_sha256）：SHA-256 的前 16 字节。"""
    return str(uuid.UUID(bytes=hashlib.sha256(data).digest()[:16]))


# -- run ---------------------------------------------------------------------------------


@dataclass(frozen=True)
class Job:
    file: ImageFile
    target: Category | None  # None：按未标注上传


@dataclass
class Result:
    status: str
    image_id: str | None = None
    error: str = ""
    detail: str = ""
    server_side: bool = False
    existing_category: int | None = None  # 库里原来的类别（differs / updated）
    duplicate_of: str = ""  # 数据集里先传的那张（duplicate）


class Runner:
    def __init__(self, root: Path, backend: Backend, journal: Journal, catalog: Catalog, *, label_status: str,
                 form: dict[str, str], check_existing: bool, update_existing: bool, claims: dict[str, str]) -> None:
        self.root = root
        self.backend = backend
        self.journal = journal
        self.catalog = catalog
        self.label_status = label_status
        self.form = form
        self.check_existing = check_existing
        self.update_existing = update_existing
        self.stop = threading.Event()
        self._claims = claims  # 图片 id -> 数据集里第一张这样的文件
        self._claims_lock = threading.Lock()

    def process(self, job: Job) -> Result | None:
        """一张图；已要求停止时不处理（None）。"""
        if self.stop.is_set():
            return None
        try:
            return self._process(job)
        except Failure as failure:
            return Result("failed", error=failure.error, detail=failure.detail, server_side=failure.server_side)
        except OSError as exc:
            return Result("failed", error="READ_FAILED", detail=str(exc))

    def _process(self, job: Job) -> Result:
        data = (self.root / job.file.rel).read_bytes()
        image_id = image_id_of(data)
        with self._claims_lock:
            first = self._claims.setdefault(image_id, job.file.rel)
        if first != job.file.rel:
            return Result("duplicate", image_id, duplicate_of=first)
        if self.check_existing:
            stored = self.backend.image(image_id)
            if stored is not None:
                return self._settle(image_id, stored.get("category_id"), job.target)
        form = dict(self.form)
        if job.target is not None:
            form["category"] = job.target.code
            form["label_status"] = self.label_status
        indexed = self.backend.index(job.file.rel, data, form)
        if indexed.get("created") is False:  # 刚好被别处传过：服务端保留了已存的标注
            return self._settle(str(indexed["id"]), indexed.get("category_id"), job.target)
        return Result("created", str(indexed["id"]))

    def _settle(self, image_id: str, stored_category: Any, target: Category | None) -> Result:
        """库里已有这张图：类别一致为 existed；不一致时改（--update-existing）或记下来。"""
        if target is None or stored_category == target.id:
            return Result("existed", image_id, existing_category=stored_category)
        if not self.update_existing:
            return Result("differs", image_id, existing_category=stored_category)
        self.backend.set_category(image_id, target.id, self.label_status)
        return Result("updated", image_id, existing_category=stored_category)


class Progress:
    def __init__(self, total: int) -> None:
        self.total = total
        self.counts: Counter[str] = Counter()
        self.started = time.perf_counter()
        self._printed = self.started

    @property
    def done(self) -> int:
        return sum(self.counts.values())

    def rate(self) -> float:
        elapsed = time.perf_counter() - self.started
        return self.done / elapsed if elapsed > 0 else 0.0

    def line(self) -> str:
        rate = self.rate()
        left = (self.total - self.done) / rate if rate > 0 else 0
        parts = " · ".join(f"{STATUS_TEXT[key]} {self.counts[key]}" for key in STATUS_TEXT if self.counts[key])
        return f"[{self.done}/{self.total}] {parts} · {rate:.2f} 张/秒 · 预计还要 {format_seconds(left)}"

    def tick(self, force: bool = False) -> None:
        now = time.perf_counter()
        if force or now - self._printed >= PROGRESS_SECONDS:
            self._printed = now
            print(self.line())


def format_seconds(seconds: float) -> str:
    seconds = int(seconds)
    return f"{seconds // 3600}:{seconds % 3600 // 60:02d}:{seconds % 60:02d}"


def record_of(job: Job, result: Result) -> dict[str, Any]:
    record: dict[str, Any] = {
        "path": job.file.rel, "size": job.file.size, "mtime_ns": job.file.mtime_ns, "status": result.status,
        "id": result.image_id, "category": job.target.code if job.target else None,
        "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    if result.error:
        record.update(error=result.error, detail=result.detail)
    if result.existing_category is not None:
        record["existing_category"] = result.existing_category
    if result.duplicate_of:
        record["duplicate_of"] = result.duplicate_of
    return record


def run_jobs(runner: Runner, jobs: list[Job], *, workers: int, max_server_failures: int) -> tuple[Progress, list[tuple[Job, Result]], str]:
    """并发处理 jobs；返回进度、值得列出的结果（失败、类别不同、重复）和停止原因。"""
    progress = Progress(len(jobs))
    notable: list[tuple[Job, Result]] = []
    stop_reason = ""
    server_failures = 0

    def handle(job: Job, result: Result | None) -> None:
        nonlocal server_failures, stop_reason
        if result is None:
            return
        runner.journal.write(record_of(job, result))
        progress.counts[result.status] += 1
        if result.status in {"failed", "differs", "duplicate"}:
            notable.append((job, result))
        if result.status == "failed":
            print(f"  失败 {job.file.rel}  {result.error}: {result.detail}")
        if result.error in FORM_ERRORS and not runner.stop.is_set():
            stop_reason = "表单字段不合法，后面的图片也会同样失败；改参数后重跑"
            runner.stop.set()
        server_failures = server_failures + 1 if result.server_side else 0
        if server_failures >= max_server_failures and not runner.stop.is_set():
            stop_reason = f"连续 {server_failures} 张重试后仍是服务端的问题，先检查后端"
            runner.stop.set()
        progress.tick()

    pending: dict[Future[Result | None], Job] = {}
    pool = ThreadPoolExecutor(max_workers=workers)
    try:
        for job in jobs:
            if runner.stop.is_set():
                break
            pending[pool.submit(runner.process, job)] = job
            # 不多排队：要停止时，最多只有正在处理的这几张
            if len(pending) >= workers:
                done, _ = wait(pending, return_when=FIRST_COMPLETED)
                for future in done:
                    handle(pending.pop(future), future.result())
        while pending:
            done, _ = wait(pending, return_when=FIRST_COMPLETED)
            for future in done:
                handle(pending.pop(future), future.result())
    except KeyboardInterrupt:
        stop_reason = "手动中断；正在处理的几张已记下或下次再传（服务端按内容去重）"
        runner.stop.set()
        for future in list(pending):
            if future.cancel():
                pending.pop(future)
        for future, job in list(pending.items()):
            handle(job, future.result())
    finally:
        pool.shutdown(wait=True, cancel_futures=True)
    progress.tick(force=True)
    return progress, notable, stop_reason


# -- 命令 --------------------------------------------------------------------------------


def validate_base_url(value: str) -> str:
    url = urlsplit(value.strip())
    if url.scheme not in {"http", "https"} or not url.hostname or url.query or url.fragment:
        raise ValueError("--base-url 应为后端 HTTP(S) 地址，例如 http://127.0.0.1:8320")
    return value.strip()


def resolve_root(value: str) -> Path:
    root = Path(value).expanduser().resolve()
    if not root.is_dir():
        raise ValueError(f"--root 不是文件夹：{root}")
    return root


def parse_exts(value: str) -> tuple[str, ...]:
    exts = tuple(f".{ext.strip().lower().lstrip('.')}" for ext in value.split(",") if ext.strip())
    if not exts:
        raise ValueError("--exts 至少要有一个扩展名，例如 jpg,png")
    return exts


def cmd_plan(args: argparse.Namespace) -> int:
    root, map_path = resolve_root(args.root), Path(args.map).expanduser().resolve()
    backend = Backend(validate_base_url(args.base_url), timeout=args.timeout, retries=args.retries)
    try:
        catalog = backend.categories()
    except Failure as failure:
        print(f"读不到类别（GET /api/categories）：{failure.error}: {failure.detail}")
        return 2
    files, others = scan(root, parse_exts(args.exts))
    if not files:
        print(f"{root} 下没有 {args.exts} 图片")
        return 2
    rows = plan_rows(root, files, catalog, read_map(map_path))
    write_map(map_path, rows)

    images = Counter()
    folders = Counter()
    for row in rows:
        kind = "matched" if row["match"] in {"name", "alias", "code", "manual"} else row["match"]
        images[kind] += int(row["images"])
        folders[kind] += 1
    total_size = sum(item.size for item in files)
    exts = Counter(Path(item.rel).suffix.lower() for item in files)
    print(f"数据集：{root}")
    print(f"  {len(files)} 张图片，{total_size / 2**30:.1f} GB，{len(rows)} 个文件夹；格式：" + "，".join(f"{ext} {n}" for ext, n in exts.most_common()))
    if others:
        print("  不在 --exts 里、不会上传的图片：" + "，".join(f"{ext} {n}" for ext, n in others.most_common()))
    labels = {"matched": "有类别", "ambiguous": "多个类别同名，要手选", "none": "没找到类别", "unknown": "填的编码不存在或已停用"}
    for kind, label in labels.items():
        if folders[kind]:
            print(f"  {label}：{folders[kind]} 个文件夹，{images[kind]} 张")
    for kind in ("unknown", "ambiguous", "none"):
        listed = [row for row in rows if row["match"] == kind]
        for row in sorted(listed, key=lambda row: -int(row["images"]))[:20]:
            hint = f"  候选：{row['candidates']}" if row["candidates"] else ""
            print(f"    [{labels[kind]}] {row['folder']}（{row['images']} 张）{hint}")
        if len(listed) > 20:
            print(f"    ……另有 {len(listed) - 20} 个，见对照表")
    print(f"对照表：{map_path}（改 category_code 一列；空着的文件夹 run 时默认不上传）")
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    root, map_path = resolve_root(args.root), Path(args.map).expanduser().resolve()
    journal_path = Path(args.journal).expanduser().resolve() if args.journal else map_path.with_suffix(".journal.jsonl")
    if not map_path.is_file():
        print(f"没有对照表 {map_path}：先运行 plan")
        return 2
    mapping = read_map(map_path)
    backend = Backend(validate_base_url(args.base_url), timeout=args.timeout, retries=args.retries)
    try:
        health = backend.health()
        catalog = backend.categories()
    except Failure as failure:
        print(f"后端还不能入库，没有上传：{failure.error}: {failure.detail}")
        return 2
    embedding = (health.get("components") or {}).get("embedding") or {}
    print(f"后端：{backend.base_url}，模型 {embedding.get('current_model')}，collection {embedding.get('current_collection')}")

    targets: dict[str, Category | None] = {}
    bad = []
    for folder, code in mapping.items():
        category = catalog.by_code(code) if code else None
        if code and (category is None or not category.active):
            bad.append(f"{folder} → {code}（{'已停用' if category else '不存在'}）")
        targets[folder] = category
    if bad:
        print("对照表里有不能用的类别编码，没有上传：")
        for line in bad[:30]:
            print(f"  {line}")
        return 2

    files, _ = scan(root, parse_exts(args.exts))
    records = load_journal(journal_path)
    claims = {str(rec["id"]): path for path, rec in records.items() if rec.get("id") and rec.get("status") in DONE | {"differs"}}
    jobs: list[Job] = []
    skipped: Counter[str] = Counter()
    for item in files:
        record = records.get(item.rel)
        same = record is not None and record.get("size") == item.size and record.get("mtime_ns") == item.mtime_ns
        if same and (record["status"] in DONE or (record["status"] == "differs" and not args.update_existing)):
            skipped["done" if record["status"] in DONE else "differs"] += 1
            continue
        if item.folder not in targets:
            skipped["not_in_map"] += 1
            continue
        target = targets[item.folder]
        if target is None and args.unmapped == "skip":
            skipped["unmapped"] += 1
            continue
        jobs.append(Job(item, target))
    if args.limit:
        jobs = jobs[: args.limit]
    notes = {
        "done": "进度文件里已完成", "differs": "库里已有、类别不同（加 --update-existing 改）",
        "unmapped": "文件夹没有类别", "not_in_map": "文件夹不在对照表里（重跑 plan 补上）",
    }
    print(f"数据集：{root}，{len(files)} 张；这次处理 {len(jobs)} 张" + "".join(f"；跳过 {notes[key]} {n} 张" for key, n in skipped.items()))
    print(f"进度文件：{journal_path}")
    if not jobs:
        return 0

    form = {key: value for key, value in (("source_type", args.source_type), ("license", args.license)) if value}
    journal = Journal(journal_path)
    runner = Runner(root, backend, journal, catalog, label_status=args.label_status, form=form,
                    check_existing=not args.no_check_existing, update_existing=args.update_existing, claims=claims)
    try:
        progress, notable, stop_reason = run_jobs(runner, jobs, workers=args.workers, max_server_failures=args.max_server_failures)
    finally:
        journal.close()

    elapsed = time.perf_counter() - progress.started
    print(f"\n处理 {progress.done}/{len(jobs)} 张，用时 {format_seconds(elapsed)}（{progress.rate():.2f} 张/秒）：" + "，".join(
        f"{STATUS_TEXT[key]} {progress.counts[key]}" for key in STATUS_TEXT if progress.counts[key]))
    differs = [(job, result) for job, result in notable if result.status == "differs"]
    if differs:
        print(f"库里已有、类别和对照表不同的 {len(differs)} 张没有改（要改加 --update-existing 重跑），例如：")
        for job, result in differs[:10]:
            current = runner.catalog.by_id.get(result.existing_category) if isinstance(result.existing_category, int) else None
            print(f"  {job.file.rel}：库里是 {current.path if current else '未标注'}，对照表是 {job.target.path if job.target else '未标注'}")
    duplicates = [(job, result) for job, result in notable if result.status == "duplicate"]
    if duplicates:
        print(f"数据集里字节相同的图片 {len(duplicates)} 张只传了第一张，例如：")
        for job, result in duplicates[:10]:
            print(f"  {job.file.rel} = {result.duplicate_of}")
    failures = [(job, result) for job, result in notable if result.status == "failed"]
    if failures:
        print(f"失败 {len(failures)} 张（进度文件里有全部记录，重跑会再试）")
    if stop_reason:
        print(f"已停止：{stop_reason}")
    return 1 if failures or stop_reason else 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="数据集批量入库：文件夹对应类别、并发上传、断点续传")
    sub = parser.add_subparsers(dest="command", required=True)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--root", required=True, help="数据集根目录")
    common.add_argument("--map", required=True, help="类别对照表 CSV（plan 写，run 读）")
    common.add_argument("--base-url", default="http://127.0.0.1:8320", help="后端地址，默认 http://127.0.0.1:8320")
    common.add_argument("--exts", default=",".join(ext.lstrip(".") for ext in DEFAULT_EXTS), help="上传哪些扩展名，默认 jpg,jpeg,png,webp")
    common.add_argument("--timeout", type=float, default=120.0, help="每次请求的超时（秒），默认 120")
    common.add_argument("--retries", type=int, default=2, help="服务端的问题每张图最多再试几次，默认 2")
    sub.add_parser("plan", parents=[common], help="扫描数据集，生成或刷新类别对照表，不上传")
    run = sub.add_parser("run", parents=[common], help="按对照表上传")
    run.add_argument("--journal", help="进度文件，默认 <对照表名>.journal.jsonl")
    run.add_argument("--workers", type=int, default=4, help="同时上传几张，默认 4")
    run.add_argument("--limit", type=int, help="这次最多处理几张（试跑用）")
    run.add_argument("--label-status", choices=("auto", "verified"), default="auto", help="有类别的图片记为自动标注（默认）还是已核验")
    run.add_argument("--source-type", help="来源，取值见 GET /api/enums/source_type；不填为服务端默认 user_upload")
    run.add_argument("--license", help="许可，取值见 GET /api/enums/license；不填为 unknown")
    run.add_argument("--unmapped", choices=("skip", "unlabeled"), default="skip", help="没有类别的文件夹：不上传（默认）或按未标注上传")
    run.add_argument("--update-existing", action="store_true", help="库里已有、类别不同的图片改成对照表的类别")
    run.add_argument("--no-check-existing", action="store_true", help="上传前不查库里有没有（重复的图由服务端去重，但会重新处理一遍）")
    run.add_argument("--max-server-failures", type=int, default=5, help="连续这么多张重试后仍是服务端的问题就停止，默认 5")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.retries < 0 or args.timeout <= 0:
            raise ValueError("--retries 不能为负，--timeout 要大于 0")
        if args.command == "run" and (args.workers < 1 or (args.limit is not None and args.limit < 1) or args.max_server_failures < 1):
            raise ValueError("--workers、--limit、--max-server-failures 要大于 0")
        return cmd_plan(args) if args.command == "plan" else cmd_run(args)
    except ValueError as exc:
        print(f"参数有误：{exc}")
        return 2


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", line_buffering=True)
    raise SystemExit(main())
