"""日志和诊断接口共用的脱敏：URL 里的凭证、配置里的密码和密钥。"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping
from typing import Any

SECRET_MASK = "***"
_URL_AUTH = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)[^\s/]*@")
_URL_SECRET = re.compile(r"(?i)([?&](?:api[_-]?key|token|access_?token|password|secret)=)[^&\s\"'<>]*")
# 按键名里的词认密钥：password、secret、token、API_KEY / apiKey、access_key_id、secret_access_key……
# tokenizer_path、key_prefix、max_tokens 这类不算
_CAMEL = re.compile(r"(?<=[a-z0-9])(?=[A-Z])")
_SECRET_KEY = re.compile(
    r"(?:^|_)(?:passwords?|passwd|pwd|passphrase|secrets?|token|credentials?|authorization|bearer|cookie|ak|sk)"
    r"(?:_|$)"
    r"|(?:^|_)(?:api|access|secret|private|app|auth|client|sign|signing|master|encryption|hmac|ssh|license)"
    r"_?keys?(?:_|$)"
)


def redact_url_credentials(text: str) -> str:
    """遮盖 URL 里的账号密码（scheme://user:pass@）和 token、api_key 这类查询参数。"""
    text = _URL_AUTH.sub(r"\1***@", text)
    return _URL_SECRET.sub(r"\1***", text)


def _is_secret_key(key: Any) -> bool:
    words = re.sub(r"[^a-z0-9]+", "_", _CAMEL.sub("_", str(key)).lower())
    return _SECRET_KEY.search(words) is not None


def _redacted(value: Any, secret: bool) -> Any:
    if isinstance(value, Mapping):
        return {str(key): _redacted(item, secret or _is_secret_key(key)) for key, item in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [_redacted(item, secret) for item in value]
    if value is None or isinstance(value, bool) or (isinstance(value, str) and not value):
        return value  # 没填的密钥照常显示为空，方便看出漏配
    if secret:
        return SECRET_MASK
    if isinstance(value, str):
        return redact_url_credentials(value)
    if isinstance(value, int) or (isinstance(value, float) and math.isfinite(value)):
        return value
    return redact_url_credentials(str(value))  # YAML 的日期、.inf / .nan 转成文本，JSON 才写得出来


def redacted_config(config: Mapping[str, Any]) -> dict[str, Any]:
    """配置的展示版：结构和取值照原样，密钥类的键（见 _SECRET_KEY，键下面整个子树都算）的值
    换成 ***，其余字符串里 URL 带的账号密码和 token 查询参数也遮盖。

    只按键名认：密钥拼在别的字符串里（例如写成一整条 DSN）认不出来，要单独成一个键。
    """
    return _redacted(config, False)
