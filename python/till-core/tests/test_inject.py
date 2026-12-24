import sys
from collections.abc import Iterator, Mapping
from typing import Any, Literal

import pytest

from till import (
    Json,
    MissingKeys,
    Public,
    Secret,
    Server,
    TillEnv,
    Url,
    public_config,
    public_config_json,
    public_config_tag,
)

from .vectors import read

CASES = read("vectors/inject.json")["cases"]


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_inject_vector_json(case: dict[str, Any]) -> None:
    assert public_config_json(case["values"]) == case["json"]


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_inject_vector_html(case: dict[str, Any]) -> None:
    assert public_config_tag(case["values"]) == case["html"]


@pytest.mark.parametrize(
    ("value", "text"),
    [
        # JSON.stringify writes numbers as JavaScript does. The TypeScript CLI writes the same
        # config, so the bytes agree.
        (3.0, "3"),
        (-0.0, "0"),
        (0.1, "0.1"),
        (1.5, "1.5"),
        (12345.678, "12345.678"),
        (-2.5, "-2.5"),
        (1e21, "1e+21"),
        (1e20, "100000000000000000000"),
        (123456789012345680000.0, "123456789012345680000"),
        (1e-6, "0.000001"),
        (1e-7, "1e-7"),
        (1.5e-10, "1.5e-10"),
        (6.02e23, "6.02e+23"),
        (2.5e300, "2.5e+300"),
        (9007199254740991, "9007199254740991"),
        (-9007199254740991, "-9007199254740991"),
        # A json key can hold a larger integer. JavaScript reads it as a float.
        (12345678901234567890, "12345678901234567000"),
        (-9007199254740993, "-9007199254740992"),
        (10**21, "1e+21"),
        (10**400, "null"),
    ],
)
def test_numbers_as_javascript_writes_them(value: float, text: str) -> None:
    assert public_config_json({"N": value}) == '{"N":' + text + "}"


def test_nested_values_use_the_same_rules() -> None:
    config = {"FLAGS": {"b": [1.0, True, None], "2": "x", "a": {"10": 0.5, "1": 1}}}
    # JavaScript puts the integer keys of an object first, in ascending order.
    expected = '{"FLAGS":{"2":"x","b":[1,true,null],"a":{"1":1,"10":0.5}}}'
    assert public_config_json(config) == expected


def test_control_characters_and_lone_surrogates_are_escaped() -> None:
    assert public_config_json({"T": 'a"b\\c\n\t\x01\x7f'}) == '{"T":"a\\"b\\\\c\\n\\t\\u0001\x7f"}'
    assert public_config_json({"T": "x\udc80y"}) == '{"T":"x\\udc80y"}'


def test_false_and_a_key_that_is_not_a_string() -> None:
    assert public_config_json({"B": False}) == '{"B":false}'
    bad: dict[Any, Any] = {1: "x"}
    with pytest.raises(TypeError, match="object key must be a string"):
        public_config_json(bad)


def test_a_value_that_is_not_json_is_an_error() -> None:
    with pytest.raises(TypeError):
        public_config_json({"T": object()})
    with pytest.raises(ValueError):
        public_config_json({"T": float("nan")})


class Env(TillEnv):
    stripe_secret_key: Secret[str]
    stripe_publishable_key: Public[str]
    checkout_mode: Public[Literal["hosted", "embedded"]] = "hosted"
    web_concurrency: Server[int] = 2
    sample_rate: Public[float] = 0.25
    flags: Public[Json] = None
    sentry_dsn: Public[Url | None] = None


def test_public_config_has_the_public_keys_in_class_order() -> None:
    env = Env(
        {"STRIPE_SECRET_KEY": "sk_live_1", "STRIPE_PUBLISHABLE_KEY": "pk_1", "SAMPLE_RATE": "3"}
    )
    config = public_config(env)
    assert config == {
        "STRIPE_PUBLISHABLE_KEY": "pk_1",
        "CHECKOUT_MODE": "hosted",
        "SAMPLE_RATE": 3.0,
        "FLAGS": None,
    }
    assert list(config) == ["STRIPE_PUBLISHABLE_KEY", "CHECKOUT_MODE", "SAMPLE_RATE", "FLAGS"]
    # An optional key with no value is not in the object. A JSON null is a value.
    assert public_config_json(env) == (
        '{"STRIPE_PUBLISHABLE_KEY":"pk_1","CHECKOUT_MODE":"hosted","SAMPLE_RATE":3,"FLAGS":null}'
    )
    assert public_config_tag(env) == (
        '<script type="application/json" id="till-public">'
        '{"STRIPE_PUBLISHABLE_KEY":"pk_1","CHECKOUT_MODE":"hosted","SAMPLE_RATE":3,"FLAGS":null}'
        "</script>"
    )


def test_public_config_never_has_a_secret_or_server_value() -> None:
    env = Env({"STRIPE_SECRET_KEY": "sk_live_1", "STRIPE_PUBLISHABLE_KEY": "pk_1"})
    text = public_config_tag(env)
    assert "sk_live_1" not in text
    assert "WEB_CONCURRENCY" not in text


def test_public_config_has_an_optional_key_that_has_a_value() -> None:
    env = Env({"STRIPE_PUBLISHABLE_KEY": "pk_1", "SENTRY_DSN": "https://k@o1.ingest.sentry.io/2"})
    assert public_config(env)["SENTRY_DSN"] == "https://k@o1.ingest.sentry.io/2"


def test_public_config_of_an_env_with_a_missing_public_key_is_an_error() -> None:
    with pytest.raises(MissingKeys) as info:
        public_config(Env({}))
    assert str(info.value).splitlines()[0] == "Till: 2 keys are missing"


def test_public_config_json_nests_as_deep_as_the_first_version() -> None:
    # Python 3.12 and later run a comprehension in the frame of its function. Python 3.11 uses one
    # more frame for each level, in the first version too, so its limit is about 497.
    depth = 900 if sys.version_info >= (3, 12) else 400
    value: Any = 1
    for _ in range(depth):
        value = {"a": value}
    assert public_config_json({"N": value}) == '{"N":' + '{"a":' * depth + "1" + "}" * (depth + 1)


class _Multidict:
    """A mapping with a repeated key, as a multidict has: `items()` has two pairs for `a`."""

    def __getitem__(self, key: str) -> int:
        return 1

    def __iter__(self) -> Iterator[str]:
        return iter(["a", "a"])

    def __len__(self) -> int:
        return 2

    def items(self) -> list[tuple[str, int]]:
        return [("a", 1), ("a", 2)]


class _MappingText(str):
    """A text that is also a mapping."""


Mapping.register(_Multidict)
Mapping.register(_MappingText)


def test_public_config_json_reads_a_mapping_with_items() -> None:
    assert public_config_json({"N": _Multidict()}) == '{"N":{"a":1,"a":2}}'


def test_public_config_json_writes_a_text_that_is_also_a_mapping_as_text() -> None:
    assert public_config_json({"N": _MappingText("s")}) == '{"N":"s"}'


def test_object_keys_that_are_array_indexes_come_first_in_number_order() -> None:
    config = {"a": 1, "10": 1, "9": 1, "01": 1, "": 1, "4294967295": 1, "4294967294": 1}
    assert public_config_json(config) == (
        '{"9":1,"10":1,"4294967294":1,"a":1,"01":1,"":1,"4294967295":1}'
    )


def test_a_tuple_is_a_list_and_a_type_that_is_not_json_is_an_error() -> None:
    assert public_config_json({"N": (1, "a")}) == '{"N":[1,"a"]}'
    with pytest.raises(TypeError, match="Till: a value of type bytes is not a JSON value"):
        public_config_json({"N": b"x"})
