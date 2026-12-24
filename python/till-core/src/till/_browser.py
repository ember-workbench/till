"""The browser config (SPEC section 10)."""

import json
import math
import re
from collections.abc import Mapping
from decimal import Decimal
from typing import Any, Final

from ._coerce import MAX_SAFE_INTEGER
from ._env import NO_VALUE, TillEnv, keys_of
from ._types import Kind

PUBLIC_CONFIG_ID: Final = "till-public"

_HTML_ESCAPES: Final = {
    "<": "\\u003c",
    ">": "\\u003e",
    "&": "\\u0026",
    "\N{LINE SEPARATOR}": "\\u2028",
    "\N{PARAGRAPH SEPARATOR}": "\\u2029",
}
_HTML_UNSAFE: Final = re.compile("[<>&\N{LINE SEPARATOR}\N{PARAGRAPH SEPARATOR}]")
_SURROGATE: Final = re.compile("[\ud800-\udfff]")
_ARRAY_INDEX: Final = re.compile("0|[1-9][0-9]*")


def public_config(env: TillEnv) -> dict[str, Any]:
    """The typed value of each public key, in class order, by env var name.

    An optional key with no value is not in the dict. A missing or invalid public key raises
    `MissingKeys` or `InvalidKeys`, as the attribute does.
    """
    config: dict[str, Any] = {}
    for key in keys_of(env):
        if key.kind is not Kind.PUBLIC:
            continue
        value = env._till_read(key)
        if value is not NO_VALUE:
            config[key.name] = value
    return config


def public_config_json(config: TillEnv | Mapping[str, Any]) -> str:
    """The browser config as JSON with no white space, safe in a `<script>` element.

    `config` is an env, or the dict that `public_config` gives. Numbers and the order of object
    keys are as `JSON.stringify` writes them, so the text is the same as the TypeScript CLI.
    """
    values = public_config(config) if isinstance(config, TillEnv) else config
    text = _encode(values)
    text = _SURROGATE.sub(lambda match: f"\\u{ord(match.group()):04x}", text)
    return _HTML_UNSAFE.sub(lambda match: _HTML_ESCAPES[match.group()], text)


def public_config_tag(config: TillEnv | Mapping[str, Any]) -> str:
    """The `<script type="application/json" id="till-public">` element of the browser config."""
    return (
        f'<script type="application/json" id="{PUBLIC_CONFIG_ID}">'
        f"{public_config_json(config)}</script>"
    )


def _encode(value: object) -> str:
    # One frame for each level of nesting: this function is the only recursive one. The scalar
    # types come before the `Mapping` test, as in the first version.
    if value is None or isinstance(value, str | int | float):
        return _encode_scalar(value)
    if isinstance(value, Mapping):
        pairs = [f"{_encode(key)}:{_encode(item)}" for key, item in _object_items(value)]
        return "{" + ",".join(pairs) + "}"
    if isinstance(value, list | tuple):
        return "[" + ",".join(_encode(item) for item in value) + "]"
    return _encode_scalar(value)


def _encode_scalar(value: object) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, int):
        return _integer(value)
    if isinstance(value, float):
        return _number(value)
    raise TypeError(f"Till: a value of type {type(value).__name__} is not a JSON value")


def _integer(value: int) -> str:
    """The integer as JavaScript writes it: it reads an integer that is not safe as a float."""
    if abs(value) <= MAX_SAFE_INTEGER:
        return str(value)
    try:
        return _number(float(value))
    except OverflowError:
        # JavaScript reads Infinity, and `JSON.stringify` writes it as null.
        return "null"


def _object_items(value: Mapping[Any, Any]) -> list[tuple[str, Any]]:
    """The pairs of an object in the order of `JSON.stringify`, read with `items()`."""
    items = [(key, item) for key, item in value.items() if _is_key(key)]
    if len(items) != len(value):
        raise TypeError("Till: a JSON object key must be a string")
    indexes = sorted((item for item in items if _is_index(item[0])), key=lambda i: int(i[0]))
    others = [item for item in items if not _is_index(item[0])]
    return indexes + others


def _is_key(key: object) -> bool:
    return isinstance(key, str)


def _is_index(key: str) -> bool:
    # JavaScript puts the keys that are array indexes first, in ascending order.
    return _ARRAY_INDEX.fullmatch(key) is not None and int(key) < 2**32 - 1


def _number(value: float) -> str:
    """The float as JavaScript's `Number.prototype.toString` writes it."""
    if not math.isfinite(value):
        raise ValueError("Till: NaN and Infinity are not JSON values")
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    # repr() gives the shortest digits that read back as the same float, as JavaScript does.
    parts = Decimal(repr(abs(value))).as_tuple()
    exponent = parts.exponent
    assert isinstance(exponent, int)
    all_digits = "".join(str(digit) for digit in parts.digits)
    # The value is 0.<digits> * 10**n.
    return sign + _layout(all_digits.rstrip("0"), len(all_digits) + exponent)


def _layout(digits: str, n: int) -> str:
    """The digits of a number with the point at n, in the form of `Number.prototype.toString`."""
    k = len(digits)
    if k <= n <= 21:
        return digits + "0" * (n - k)
    if 0 < n <= 21:
        return f"{digits[:n]}.{digits[n:]}"
    if -6 < n <= 0:
        return "0." + "0" * -n + digits
    mantissa = digits if k == 1 else f"{digits[0]}.{digits[1:]}"
    return f"{mantissa}e{'+' if n - 1 >= 0 else '-'}{abs(n - 1)}"
