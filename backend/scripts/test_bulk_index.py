"""离线验证数据集批量入库：本机假 HTTP 后端，不连接真实后端或数据库。"""

from __future__ import annotations

import contextlib
import csv
import hashlib
import io
import json
import re
import tempfile
import threading
import unittest
import uuid
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import bulk_index as bulk


def category(id_: int, code: str, parent: int | None, name: str, aliases: tuple[str, ...] = (), active: bool = True) -> dict:
    names = [{"lang": "zh", "name": name, "kind": "primary"}] + [{"lang": "zh", "name": alias, "kind": "alias"} for alias in aliases]
    return {"id": id_, "code": code, "parent_id": parent, "name": name, "names": names, "is_active": active}


CATEGORIES = [
    category(1, "dish", None, "菜品"),
    category(2, "dish.HongShaoRou", 1, "红烧肉", ("东坡肉",)),
    category(3, "dish.TangCuPaiGu", 1, "糖醋排骨"),
    category(4, "dish.YuXiangRouSi", 1, "鱼香肉丝"),
    category(5, "ingredient", None, "食材"),
    category(6, "ingredient.TuDou", 5, "土豆"),
    category(7, "dish.TuDou", 1, "土豆"),  # 和食材里的土豆同名
    category(8, "dish.LaoCaiPin", 1, "老菜品", active=False),
]


class FakeBackend:
    """内存里的后端：images 按服务端同一算法用字节的 SHA-256 算 id。"""

    def __init__(self) -> None:
        self.images: dict[str, dict] = {}
        self.calls: list[tuple[str, str]] = []
        self.uploads: list[dict] = []
        self.patches: list[tuple[str, dict]] = []
        self.index_failures = 0  # 接下来几次 POST /api/index 返回 500
        self.lock = threading.Lock()
        backend = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args) -> None:
                pass

            def send_json(self, body: dict, status: int = 200) -> None:
                data = json.dumps(body, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self) -> None:
                with backend.lock:
                    backend.calls.append(("GET", self.path))
                if self.path == "/api/health":
                    return self.send_json({"ok": True, "components": {"embedding": {"ok": True, "current_model": "m1", "current_collection": "c1"}}})
                if self.path == "/api/categories":
                    return self.send_json({"ok": True, "categories": CATEGORIES})
                image_id = self.path.rsplit("/", 1)[-1]
                with backend.lock:
                    image = backend.images.get(image_id)
                if image is None:
                    return self.send_json({"ok": False, "error": "IMAGE_NOT_FOUND", "detail": "gone", "trace_id": "t"}, 404)
                return self.send_json({"ok": True, "image": image, "vector": {"status": "synced"}})

            def do_POST(self) -> None:
                raw = self.rfile.read(int(self.headers["Content-Length"]))
                message = BytesParser(policy=policy.default).parsebytes(
                    f"Content-Type: {self.headers['Content-Type']}\r\nMIME-Version: 1.0\r\n\r\n".encode() + raw
                )
                parts = {part.get_param("name", header="content-disposition"): part for part in message.iter_parts()}
                data = parts["file"].get_payload(decode=True)
                fields = {key: part.get_payload(decode=True).decode("utf-8") for key, part in parts.items() if key != "file"}
                with backend.lock:
                    backend.calls.append(("POST", self.path))
                    backend.uploads.append({"filename": parts["file"].get_filename(), "fields": fields})
                    if backend.index_failures:
                        backend.index_failures -= 1
                        return self.send_json({"ok": False, "error": "INDEX_QDRANT_FAILED", "detail": "vector store write failed", "trace_id": "t"}, 502)
                if fields.get("source_type") == "bad":
                    return self.send_json({"ok": False, "error": "VALIDATION_ERROR", "detail": "source_type: unknown value 'bad'", "trace_id": "t"}, 422)
                image_id = str(uuid.UUID(bytes=hashlib.sha256(data).digest()[:16]))
                code = fields.get("category")
                category_id = next((item["id"] for item in CATEGORIES if code and item["code"].lower() == code.lower()), None)
                with backend.lock:
                    created = image_id not in backend.images
                    if created:
                        backend.images[image_id] = {"id": image_id, "category_id": category_id, "label_status": fields.get("label_status", "unlabeled")}
                    stored = backend.images[image_id]
                self.send_json({"ok": True, "trace_id": "t", "failed": [], "indexed": [{**stored, "filename": parts["file"].get_filename(), "created": created}]})

            def do_PATCH(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                image_id = self.path.rsplit("/", 1)[-1]
                with backend.lock:
                    backend.calls.append(("PATCH", self.path))
                    backend.patches.append((image_id, body))
                    backend.images[image_id].update(body)
                    image = backend.images[image_id]
                self.send_json({"ok": True, "image": image, "vector_sync": "pushed", "sync_required": False})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    def store(self, data: bytes, category_id: int | None) -> str:
        """库里已有这张图（之前入过库）。"""
        image_id = str(uuid.UUID(bytes=hashlib.sha256(data).digest()[:16]))
        self.images[image_id] = {"id": image_id, "category_id": category_id, "label_status": "verified"}
        return image_id


class BulkIndexTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name).resolve()
        self.root = base / "菜谱"
        self.map = base / "category_map.csv"
        self.journal = base / "category_map.journal.jsonl"
        self.backend = FakeBackend()
        self.addCleanup(self.backend.close)
        self.output = io.StringIO()
        self.enterContext(contextlib.redirect_stdout(self.output))
        self.enterContext(patch.object(bulk, "BACKOFF_SECONDS", 0))

    def image(self, rel: str, content: str) -> bytes:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        data = f"fake-image:{content}".encode()
        path.write_bytes(data)
        return data

    def run_cli(self, command: str, *extra: str) -> int:
        return bulk.main([command, "--root", str(self.root), "--map", str(self.map), "--base-url", self.backend.url, *extra])

    def read_map(self) -> list[dict[str, str]]:
        with self.map.open(encoding="utf-8-sig", newline="") as handle:
            return list(csv.DictReader(handle))

    def journal_records(self) -> list[dict]:
        return [json.loads(line) for line in self.journal.read_text(encoding="utf-8").splitlines()]

    def set_code(self, folder: str, code: str) -> None:
        rows = self.read_map()
        for row in rows:
            if row["folder"] == folder:
                row["category_code"] = code
        bulk.write_map(self.map, rows)

    def test_plan_matches_folders_by_name_alias_and_code_and_keeps_what_was_filled_in(self) -> None:
        self.image("热菜/红烧肉/1.jpg", "a")
        self.image("热菜/红烧肉/2.JPG", "b")
        self.image("热菜/東坡肉/1.png", "c")  # 繁体不会自动转成简体：匹配不上，要手填
        self.image("热菜/dish.tangcupaigu/1.webp", "d")  # 编码，不区分大小写
        self.image("土豆/1.jpg", "e")  # 两个类别都叫土豆
        self.image("没有的菜/1.jpg", "f")
        self.image("老菜品/1.jpg", "g")  # 只有停用的类别叫这个名字
        (self.root / "热菜" / "红烧肉" / "3.bmp").write_bytes(b"bmp")
        (self.root / "说明.txt").write_text("not an image", encoding="utf-8")

        self.assertEqual(self.run_cli("plan"), 0)
        rows = {row["folder"]: row for row in self.read_map()}
        self.assertEqual(rows["热菜/红烧肉"]["images"], "2")
        self.assertEqual((rows["热菜/红烧肉"]["category_code"], rows["热菜/红烧肉"]["match"]), ("dish.HongShaoRou", "name"))
        self.assertEqual(rows["热菜/红烧肉"]["category_name"], "菜品 / 红烧肉")
        self.assertEqual((rows["热菜/東坡肉"]["category_code"], rows["热菜/東坡肉"]["match"]), ("", "none"))
        self.assertEqual((rows["热菜/dish.tangcupaigu"]["category_code"], rows["热菜/dish.tangcupaigu"]["match"]), ("dish.TangCuPaiGu", "code"))
        self.assertEqual((rows["土豆"]["category_code"], rows["土豆"]["match"]), ("", "ambiguous"))
        self.assertIn("dish.TuDou（菜品 / 土豆）", rows["土豆"]["candidates"])
        self.assertIn("ingredient.TuDou（食材 / 土豆）", rows["土豆"]["candidates"])
        self.assertEqual(rows["没有的菜"]["match"], "none")
        self.assertEqual(rows["老菜品"]["match"], "none")
        out = self.output.getvalue()
        self.assertIn("7 张图片", out)
        self.assertIn("不会上传的图片：.bmp 1", out)
        self.assertIn("[多个类别同名，要手选] 土豆（1 张）", out)

        # 手填的编码重跑 plan 后保留；填错的标出来
        self.set_code("土豆", "dish.TuDou")
        self.set_code("没有的菜", "dish.NoSuchDish")
        self.assertEqual(self.run_cli("plan"), 0)
        rows = {row["folder"]: row for row in self.read_map()}
        self.assertEqual((rows["土豆"]["category_code"], rows["土豆"]["match"], rows["土豆"]["category_name"]), ("dish.TuDou", "manual", "菜品 / 土豆"))
        self.assertEqual((rows["没有的菜"]["category_code"], rows["没有的菜"]["match"]), ("dish.NoSuchDish", "unknown"))

    def test_alias_matches(self) -> None:
        self.image("东坡肉/1.jpg", "a")
        self.assertEqual(self.run_cli("plan"), 0)
        self.assertEqual([(row["category_code"], row["match"]) for row in self.read_map()], [("dish.HongShaoRou", "alias")])

    def test_run_uploads_with_folder_categories_and_a_rerun_skips_what_is_done(self) -> None:
        self.image("红烧肉/1.jpg", "a")
        self.image("红烧肉/2.jpg", "b")
        self.image("糖醋排骨/1.jpg", "c")
        self.image("没有的菜/1.jpg", "d")
        self.run_cli("plan")

        self.assertEqual(self.run_cli("run", "--workers", "2", "--source-type", "device", "--license", "commercial"), 0)
        uploads = sorted(self.backend.uploads, key=lambda item: item["filename"])
        self.assertEqual([item["filename"] for item in uploads], ["糖醋排骨/1.jpg", "红烧肉/1.jpg", "红烧肉/2.jpg"])
        self.assertEqual(uploads[1]["fields"], {"category": "dish.HongShaoRou", "label_status": "auto", "source_type": "device", "license": "commercial"})
        self.assertEqual(sorted(record["status"] for record in self.journal_records()), ["created"] * 3)
        self.assertIn("跳过 文件夹没有类别 1 张", self.output.getvalue())

        # 第二次：进度文件里已完成的全部跳过，不再请求
        calls = len(self.backend.calls)
        self.assertEqual(self.run_cli("run"), 0)
        self.assertEqual(self.backend.calls[calls:], [("GET", "/api/health"), ("GET", "/api/categories")])
        self.assertIn("跳过 进度文件里已完成 3 张", self.output.getvalue())

        # 未分类的文件夹可以按未标注上传；改过的文件重新处理
        self.image("红烧肉/2.jpg", "b-edited")
        self.assertEqual(self.run_cli("run", "--unmapped", "unlabeled"), 0)
        new = self.backend.uploads[3:]
        self.assertEqual(sorted(item["filename"] for item in new), ["没有的菜/1.jpg", "红烧肉/2.jpg"])
        self.assertEqual(next(item for item in new if item["filename"] == "没有的菜/1.jpg")["fields"], {})

    def test_images_already_in_the_library_are_not_uploaded_again(self) -> None:
        same = self.backend.store(self.image("红烧肉/same.jpg", "s"), category_id=2)
        other = self.backend.store(self.image("红烧肉/other.jpg", "o"), category_id=3)  # 库里是糖醋排骨
        unlabeled = self.backend.store(self.image("红烧肉/none.jpg", "n"), category_id=None)
        self.run_cli("plan")

        self.assertEqual(self.run_cli("run"), 0)
        self.assertEqual(self.backend.uploads, [])
        status = {record["path"]: record["status"] for record in self.journal_records()}
        self.assertEqual(status, {"红烧肉/same.jpg": "existed", "红烧肉/other.jpg": "differs", "红烧肉/none.jpg": "differs"})
        self.assertEqual(self.backend.patches, [])
        self.assertIn("库里是 菜品 / 糖醋排骨，对照表是 菜品 / 红烧肉", self.output.getvalue())
        self.assertIn("库里是 未标注，对照表是 菜品 / 红烧肉", self.output.getvalue())

        # --update-existing：只处理类别不同的那些，改成对照表的类别
        self.assertEqual(self.run_cli("run", "--update-existing"), 0)
        self.assertEqual(sorted(self.backend.patches), sorted([
            (other, {"category_id": 2, "label_status": "auto"}), (unlabeled, {"category_id": 2, "label_status": "auto"}),
        ]))
        self.assertNotIn(same, [image_id for image_id, _ in self.backend.patches])
        last = {record["path"]: record["status"] for record in self.journal_records()}
        self.assertEqual(last["红烧肉/other.jpg"], "updated")

    def test_identical_bytes_in_the_dataset_are_uploaded_once(self) -> None:
        self.image("红烧肉/a.jpg", "same")
        self.image("糖醋排骨/b.jpg", "same")
        self.run_cli("plan")
        self.assertEqual(self.run_cli("run", "--workers", "1"), 0)
        self.assertEqual([item["filename"] for item in self.backend.uploads], ["糖醋排骨/b.jpg"])  # 路径排序在前的先传
        records = {record["path"]: record for record in self.journal_records()}
        self.assertEqual(records["红烧肉/a.jpg"]["status"], "duplicate")
        self.assertEqual(records["红烧肉/a.jpg"]["duplicate_of"], "糖醋排骨/b.jpg")
        self.assertIn("红烧肉/a.jpg = 糖醋排骨/b.jpg", self.output.getvalue())

    def test_server_failures_are_retried_and_stop_the_run_when_they_keep_coming(self) -> None:
        for n in range(4):
            self.image(f"红烧肉/{n}.jpg", str(n))
        self.run_cli("plan")
        self.backend.index_failures = 1  # 一次 502，重试成功
        self.assertEqual(self.run_cli("run", "--workers", "1", "--limit", "1"), 0)
        self.assertEqual([record["status"] for record in self.journal_records()], ["created"])

        self.backend.index_failures = 100
        self.assertEqual(self.run_cli("run", "--workers", "1", "--retries", "1", "--max-server-failures", "2"), 1)
        out = self.output.getvalue()
        self.assertIn("连续 2 张重试后仍是服务端的问题", out)
        failed = [record for record in self.journal_records() if record["status"] == "failed"]
        self.assertEqual(len(failed), 2)
        self.assertEqual(failed[0]["error"], "INDEX_QDRANT_FAILED")

        # 失败的下次再试
        self.backend.index_failures = 0
        self.assertEqual(self.run_cli("run"), 0)
        last = {record["path"]: record["status"] for record in self.journal_records()}
        self.assertEqual(set(last.values()), {"created"})

    def test_bad_form_fields_stop_at_the_first_image(self) -> None:
        for n in range(3):
            self.image(f"红烧肉/{n}.jpg", str(n))
        self.run_cli("plan")
        self.assertEqual(self.run_cli("run", "--workers", "1", "--source-type", "bad"), 1)
        self.assertEqual(len(self.backend.uploads), 1)
        self.assertIn("表单字段不合法", self.output.getvalue())

    def test_unusable_codes_in_the_map_stop_before_anything_is_uploaded(self) -> None:
        self.image("红烧肉/1.jpg", "a")
        self.image("老菜品/1.jpg", "b")
        self.run_cli("plan")
        self.set_code("老菜品", "dish.LaoCaiPin")
        self.set_code("红烧肉", "dish.NoSuch")
        self.assertEqual(self.run_cli("run"), 2)
        out = self.output.getvalue()
        self.assertIn("老菜品 → dish.LaoCaiPin（已停用）", out)
        self.assertIn("红烧肉 → dish.NoSuch（不存在）", out)
        self.assertEqual(self.backend.uploads, [])

    def test_run_needs_the_map_and_valid_arguments(self) -> None:
        self.image("红烧肉/1.jpg", "a")
        self.assertEqual(self.run_cli("run"), 2)
        self.assertIn("先运行 plan", self.output.getvalue())
        self.run_cli("plan")
        self.assertEqual(self.run_cli("run", "--workers", "0"), 2)
        self.assertEqual(bulk.main(["run", "--root", str(self.root / "nope"), "--map", str(self.map)]), 2)

    def test_the_image_id_is_the_servers(self) -> None:
        # app.core.rules.image_ids.uuid_from_sha256：SHA-256 的前 16 字节
        data = b"\xff\xd8\xffexample"
        self.assertEqual(bulk.image_id_of(data), str(uuid.UUID(bytes=hashlib.sha256(data).digest()[:16])))
        self.assertTrue(re.fullmatch(r"[0-9a-f-]{36}", bulk.image_id_of(b"x")))

    def test_a_journal_line_cut_off_by_a_crash_is_ignored(self) -> None:
        self.journal.write_text('{"path": "a.jpg", "size": 1, "mtime_ns": 1, "status": "created"}\n{"path": "b.jp', encoding="utf-8")
        self.assertEqual(list(bulk.load_journal(self.journal)), ["a.jpg"])


if __name__ == "__main__":
    unittest.main()
