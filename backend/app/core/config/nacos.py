"""应用配置：本地 YAML 作为底层，Nacos 的各个 dataId 叠加在上面。

从哪里读由 NacosSettings（app.core.config.settings）决定：NACOS_* 环境变量，
以及 constant.NACOS_DATA_ID_LIST 里的 dataId。

启动时（NacosConfigProvider.load）：
  - 先读本地 YAML，作为底层；
  - 开启 NACOS_ENABLED 时，从配置的 namespace / group 拉取各个 dataId，
    按顺序深度合并到上面：按键以 Nacos 为准，Nacos 没有定义的键保留
    YAML 里的值；
  - Nacos 关闭 / 连不上 / 内容无效 -> 只用 YAML；两个来源都用不了 ->
    抛出 YAML 的错误。

轮询（start_polling）：定期 GET 各个 dataId（不用长轮询监听）。
一次完整拉取的指纹和当前生效的不同时，交给 ``on_update``。
失败时保留当前配置，过 ``retry_interval_seconds`` 后重试。退回 YAML 之后
也会轮询，所以 Nacos 一能连上服务就会切换过去。被 ``on_update`` 拒绝的配置
在它变化之前不会再提交。

日志：加载结果写明连的是哪个 Nacos（server_addr、namespace、group、dataId），接着列出读到的
主要参数（constant.CONFIG_LOG_KEYS）；轮询到的新配置生效后再列一遍。都不带密码、密钥和令牌。
"""
from __future__ import annotations

import hashlib
import logging
import re
import threading
from collections.abc import Mapping
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Callable

import requests

from app.core.config.constant import CONFIG_LOG_KEYS
from app.core.config.loader import load_yaml, parse_config_text, prepare_config
from app.core.config.settings import NacosSettings
from app.core.observability.log_helper import params_text, show_text
from app.core.observability.redaction import redact_url_credentials, redacted_config

logger = logging.getLogger("nacos")
_MARKDOWN_URL = re.compile(r"\[(https?://[^\]]+)\]\([^)]+\)")


def _log(level: int, message: str, **fields: Any) -> None:
    """同一条信息写到应用日志和平台日志。"""
    logger.log(level, message)
    show_text(message, logger_level=level, **fields)


def _joined(fields: Mapping[str, Any]) -> str:
    return " | ".join(f"{key}={value}" for key, value in fields.items())


def _error_text(exc: Exception) -> str:
    """写进日志的异常说明，不带凭证：requests 的异常里有请求 URL（带着 accessToken）；YAML 的语法错误
    会附上出错那一行的原文，可能正好是密码，所以只写行号和列号。
    """
    mark = getattr(exc, "problem_mark", None)
    if mark is not None:
        return f"{type(exc).__name__}: YAML 第 {mark.line + 1} 行第 {mark.column + 1} 列有错"
    return redact_url_credentials(f"{type(exc).__name__}: {exc}")


def _section_text(section: Any, keys: tuple[str, ...]) -> str:
    """一个配置段里 keys 这几项的「key=value, key=value」；一项都没写时为「未配置」。"""
    if section is not None and not isinstance(section, Mapping):
        return f"格式不对，应为映射，实际是 {type(section).__name__}"
    picked = {key: section[key] for key in keys if key in section} if section else {}
    return params_text(redacted_config(picked)) or "未配置"


def _log_parameters(config: Mapping[str, Any]) -> None:
    """列出读到的主要参数（CONFIG_LOG_KEYS）：应用日志一个配置段一行，平台日志合成一条。"""
    sections = [f"{name}: {_section_text(config.get(name), keys)}" for name, keys in CONFIG_LOG_KEYS.items()]
    for section in sections:
        logger.info("配置参数 | %s", section)
    show_text(" | ".join(["配置参数", *sections]))


class NacosConfigError(RuntimeError):
    """Nacos 操作无法得到可用配置时抛出。"""


def _server_address(value: str) -> str:
    """返回第一个地址，并容忍误粘贴进来的 Markdown 链接。"""
    value = value.strip()
    match = _MARKDOWN_URL.fullmatch(value)
    if match:
        value = match.group(1)

    value = re.split(r"[,;]", value, maxsplit=1)[0].strip()
    if not value:
        raise NacosConfigError("Nacos server address is empty")

    return value.rstrip("/")


def _deep_merge(target: dict, incoming: dict) -> dict:
    """把 incoming 原地合并进 target：嵌套的 dict 递归合并，其他值直接替换。"""
    for key, value in incoming.items():
        if isinstance(value, dict) and isinstance(target.get(key), dict):
            _deep_merge(target[key], value)
        else:
            target[key] = value
    return target


@dataclass(frozen=True, slots=True)
class NacosConfigSnapshot:
    config: dict  # 生效配置：本地 YAML 为底，叠加 Nacos 文档
    data_ids: tuple[str, ...]  # 合并顺序
    raw_configs: dict[str, str]

    @property
    def fingerprint(self) -> str:
        """按合并顺序对每个 dataId 内容计算的稳定指纹。"""
        digest = hashlib.sha256()
        for data_id in self.data_ids:
            digest.update(b"\0")
            digest.update(data_id.encode("utf-8"))
            digest.update(b"\0")
            digest.update(self.raw_configs[data_id].encode("utf-8"))
        return digest.hexdigest()


class NacosConfigClient:
    """只用 Nacos 鉴权接口和配置 GET 接口的简易客户端。"""

    def __init__(self, settings: NacosSettings, session: requests.Session | None = None) -> None:
        self.settings = settings
        self.session = session or requests.Session()
        self.base_url = _server_address(settings.server_addr)
        self._access_token: str | None = None

    def _url(self, endpoint: str) -> str:
        prefix = "" if self.base_url.endswith("/nacos") else "/nacos"
        return f"{self.base_url}{prefix}/v1/{endpoint.lstrip('/')}"

    @property
    def _timeout(self) -> tuple[float, float]:
        return (
            float(self.settings.connect_timeout_seconds),
            float(self.settings.request_timeout_seconds),
        )

    @property
    def _has_credentials(self) -> bool:
        return bool(self.settings.username or self.settings.password)

    def _authenticate(self) -> None:
        response = self.session.post(
            self._url("auth/login"),
            data={"username": self.settings.username, "password": self.settings.password},
            timeout=self._timeout,
        )
        try:
            response.raise_for_status()
            payload = response.json()
        except (requests.RequestException, ValueError) as exc:
            body = response.text.strip()
            raise NacosConfigError(
                f"Nacos authentication failed with HTTP {response.status_code}"
                + (f" | response={body[:500]}" if body else "")
            ) from exc

        token = payload.get("accessToken") or payload.get("access_token")
        if not token:
            raise NacosConfigError("Nacos authentication response has no access token")
        self._access_token = str(token)

    def _auth_params(self) -> dict[str, str]:
        if not self._has_credentials:
            return {}
        if self._access_token is None:
            self._authenticate()
        return {"accessToken": self._access_token or ""}

    def _request(self, method: str, url: str, **kwargs: Any) -> requests.Response:
        """发送带鉴权的请求，遇到 401/403 时重新鉴权一次。"""
        base_params = dict(kwargs.pop("params", {}))
        response: requests.Response | None = None
        for attempt in range(2):
            auth_params = self._auth_params()
            request_kwargs = dict(kwargs)
            headers = dict(request_kwargs.pop("headers", {}))
            if auth_params.get("accessToken"):
                headers["Authorization"] = f"Bearer {auth_params['accessToken']}"
            if headers:
                request_kwargs["headers"] = headers
            response = self.session.request(method, url, params={**base_params, **auth_params}, **request_kwargs)
            if response.status_code in {401, 403} and self._has_credentials and attempt == 0:
                self._access_token = None
                continue
            return response
        return response  # type: ignore[return-value]

    def get_config(self, data_id: str) -> str | None:
        """拉取一个 dataId；不存在或为空时返回 None。"""
        response = self._request(
            "GET",
            self._url("cs/configs"),
            params={
                "dataId": data_id,
                "group": self.settings.group,
                "tenant": self.settings.namespace,
            },
            timeout=self._timeout,
        )
        if response.status_code == 404:
            return None
        try:
            response.raise_for_status()
        except requests.RequestException as exc:
            body = response.text.strip()
            raise NacosConfigError(
                f"Nacos config request failed with HTTP {response.status_code}"
                + (f" | response={body[:500]}" if body else "")
            ) from exc
        text = response.text
        return text if text.strip() else None

    def fetch_documents(self) -> dict[str, str]:
        """所有已配置 dataId 的原始文本（要么全部拿到，要么抛 NacosConfigError）。"""
        documents: dict[str, str] = {}
        for data_id in self.settings.data_ids:
            text = self.get_config(data_id)
            if text is None:
                raise NacosConfigError(f"Nacos dataId {data_id!r} is empty or missing")
            documents[data_id] = text
        return documents

    def close(self) -> None:
        self.session.close()


ClientFactory = Callable[[NacosSettings], NacosConfigClient]
UpdateCallback = Callable[[NacosConfigSnapshot], bool]


class NacosConfigProvider:
    """启动时把 Nacos 叠加到本地 YAML 上；之后轮询 Nacos 的变化。"""

    def __init__(self, settings: NacosSettings, client_factory: ClientFactory = NacosConfigClient) -> None:
        self.settings = settings
        self._client_factory = client_factory
        self._nacos_client: NacosConfigClient | None = None
        self._base: dict | None = None  # 原始的本地 YAML（prepare_config 之前）
        self._active: NacosConfigSnapshot | None = None
        self._rejected_fingerprint: str | None = None
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._lock = threading.RLock()

    # -- 设置 ----------------------------------------------------------------------

    @property
    def poll_enabled(self) -> bool:
        return bool(self.settings.poll_enabled)

    @property
    def poll_interval_seconds(self) -> float:
        return float(self.settings.poll_interval_seconds)  # NacosSettings 保证大于 0

    @property
    def retry_interval_seconds(self) -> float:
        return max(float(self.settings.retry_interval_seconds), 0.1)

    def _polling_possible(self) -> bool:
        return bool(self.settings.enabled and self.poll_enabled)

    def _location(self) -> dict[str, Any]:
        """连的是哪个 Nacos、读的是哪里：日志的文字和平台日志的字段都用它。"""
        return {
            "server_addr": redact_url_credentials(self.settings.server_addr),
            "namespace": self.settings.namespace,
            "group": self.settings.group,
            "data_ids": list(self.settings.data_ids),
        }

    # -- 拉取 ----------------------------------------------------------------------

    def _client(self) -> NacosConfigClient:
        with self._lock:
            if self._nacos_client is None:
                self._nacos_client = self._client_factory(self.settings)
            return self._nacos_client

    def _fetch(self) -> NacosConfigSnapshot:
        """拉取每个 dataId 并叠加到本地 YAML 底层上（失败时抛出）。"""
        data_ids = self.settings.data_ids
        documents = self._client().fetch_documents()
        merged = deepcopy(self._base) if self._base is not None else {}
        for data_id in data_ids:
            _deep_merge(merged, parse_config_text(documents[data_id], f"Nacos dataId {data_id!r}"))
        return NacosConfigSnapshot(config=prepare_config(merged), data_ids=data_ids, raw_configs=documents)

    # -- 启动 ----------------------------------------------------------------------

    def source_info(self, snapshot: NacosConfigSnapshot) -> dict:
        return {
            "source": "nacos",
            "yaml_base": self._base is not None,
            "nacos_enabled": True,
            "nacos_polling": self.poll_enabled,
            "nacos_poll_interval_seconds": self.poll_interval_seconds,
            "nacos_namespace": self.settings.namespace,
            "nacos_group": self.settings.group,
            "nacos_data_ids": list(snapshot.data_ids),
            "loaded_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        }

    def load(self, yaml_path: str) -> tuple[dict, dict]:
        local_error: Exception | None = None
        try:
            self._base = load_yaml(yaml_path)
        except Exception as exc:
            self._base, local_error = None, exc
            _log(logging.WARNING, f"yaml不可用 path={yaml_path} | error={_error_text(exc)}",
                 yaml_path=yaml_path)

        if self.settings.enabled:
            location = self._location()
            try:
                snapshot = self._fetch()
            except Exception as exc:
                _log(logging.WARNING,
                     f"Nacos 不可用，使用 YAML | {_joined(location)} | error={_error_text(exc)}",
                     **location)
            else:
                with self._lock:
                    self._active = snapshot
                _log(logging.INFO,
                     f"Nacos 配置加载成功 | {_joined(location)} | yaml_base={self._base is not None}",
                     **location)
                _log_parameters(snapshot.config)
                return snapshot.config, self.source_info(snapshot)

        if self._base is None:
            raise local_error  # type: ignore[misc]  # neither source is usable
        config = prepare_config(self._base)
        status = "fallback" if self.settings.enabled else "disabled"
        _log(logging.INFO,
             f"YAML 配置加载成功 | path={yaml_path} | nacos_status={status}",
             yaml_path=yaml_path)
        _log_parameters(config)
        return config, {
            "source": "yaml",
            "nacos_enabled": self.settings.enabled,
            "nacos_namespace": self.settings.namespace,
            "nacos_polling": self._polling_possible(),
            "nacos_poll_interval_seconds": self.poll_interval_seconds,
            "nacos_status": status,
        }

    # -- 轮询 ----------------------------------------------------------------------

    def start_polling(self, on_update: UpdateCallback) -> None:
        """开始定期 GET 轮询（退回 YAML 之后也轮询，以便之后切换到 Nacos）。"""
        if not self._polling_possible():
            _log(logging.INFO, f"Nacos 配置轮询未启动  配置开关={self.settings.enabled}  轮询开关={self.poll_enabled}")
            return
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._poll_loop, args=(on_update,), name="nacos-config-poller", daemon=True)
        self._thread.start()
        # _log(logging.INFO, f"Nacos 配置轮询启动  间隔={self.poll_interval_seconds:.3f}s")

    def _poll_loop(self, on_update: UpdateCallback) -> None:
        wait = self.poll_interval_seconds
        try:
            while not self._stop_event.wait(wait):
                wait = self.poll_interval_seconds
                try:
                    candidate = self._fetch()
                except Exception as exc:
                    # _log(logging.WARNING, f"Nacos 配置轮询失败，保留当前配置，{self.retry_interval_seconds:.1f}s 后重试 | error={type(exc).__name__}: {exc}")
                    wait = self.retry_interval_seconds
                    continue
                self._offer(candidate, on_update)
        finally:
            self._close_client()

    def _offer(self, candidate: NacosConfigSnapshot, on_update: UpdateCallback) -> None:
        fingerprint = candidate.fingerprint
        with self._lock:
            active, rejected = self._active, self._rejected_fingerprint
        where = _joined(self._location())
        if active is not None and fingerprint == active.fingerprint:
            logger.debug("Nacos 配置未变更 | %s", where)
            return
        if fingerprint == rejected:
            return  # on_update 已经拒绝过同样的配置；等新的配置
        _log(logging.INFO, f"Nacos 已可用，切换到远端配置 | {where}" if active is None
             else f"Nacos 配置变更被检测到 | {where}")
        if on_update(candidate):
            with self._lock:
                self._active, self._rejected_fingerprint = candidate, None
            _log(logging.INFO, f"Nacos 配置更新已应用 | {where}")
            _log_parameters(candidate.config)
        else:
            with self._lock:
                self._rejected_fingerprint = fingerprint
            _log(logging.WARNING, f"Nacos 配置更新被拒绝，保留当前配置 | {where}")

    # -- 生命周期 ------------------------------------------------------------------

    def _close_client(self) -> None:
        with self._lock:
            client, self._nacos_client = self._nacos_client, None
        if client is None:
            return
        try:
            client.close()
        except Exception:
            logger.exception("关闭 Nacos 失败")

    def close(self) -> None:
        self._stop_event.set()
        thread = self._thread
        if thread is not None and thread.is_alive():
            join_timeout = max(
                2.0,
                float(self.settings.connect_timeout_seconds) + float(self.settings.request_timeout_seconds) + 1.0,
            )
            thread.join(timeout=join_timeout)
        if thread is None or not thread.is_alive():
            self._close_client()
        logger.info("Nacos 配置轮询已停止")


def load_config_once(settings: NacosSettings, yaml_path: str) -> dict:
    """一次性进程（后台任务、Alembic）：本地 YAML 为底叠加 Nacos，只加载一次，不轮询。

    规则和应用启动时相同；两个来源都用不了时抛出。
    """
    provider = NacosConfigProvider(settings)
    try:
        config, _source = provider.load(yaml_path)
        return config
    finally:
        provider.close()
