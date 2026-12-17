from typing import Any

import pytest

from till import CoercionError, TillError, coerce

from .vectors import assert_same, read

CASES = read("vectors/coercion.json")["cases"]


def case_id(case: dict[str, Any]) -> str:
    outcome = "error" if "error" in case else "ok"
    return f"{case['type']} {case['input']!r} {outcome}"


@pytest.mark.parametrize("case", CASES, ids=case_id)
def test_coercion_vector(case: dict[str, Any]) -> None:
    if "error" in case:
        with pytest.raises(CoercionError) as info:
            coerce(case["type"], case["input"], case.get("values"))
        assert str(info.value) == case["error"]
        return
    value = coerce(case["type"], case["input"], case.get("values"))
    assert_same(value, case["value"])
    if case["type"] == "number":
        assert isinstance(value, float)
    if case["type"] == "int":
        assert type(value) is int


def test_a_coercion_error_is_a_till_error() -> None:
    assert issubclass(CoercionError, TillError)


@pytest.mark.parametrize(
    ("type_name", "raw"),
    [
        # Python's int() and float() accept other digits and other words. The spec does not.
        ("int", "\N{ARABIC-INDIC DIGIT ONE}\N{ARABIC-INDIC DIGIT TWO}"),
        ("int", "1_000"),
        ("number", "1_000.5"),
        ("number", "inf"),
        ("number", "-Infinity"),
        ("number", "\N{ARABIC-INDIC DIGIT ONE}.\N{ARABIC-INDIC DIGIT FIVE}"),
        # A trailing newline must not get past the `$` of a pattern.
        ("int", "8\n9"),
        ("url", "https://example.com\nx"),
        # RFC 8259 has no NaN and no Infinity. Python's json module accepts them by default.
        ("json", "NaN"),
        ("json", "[Infinity]"),
        ("json", '{"a": -Infinity}'),
        ("json", "[" * 100_000),
    ],
)
def test_values_that_python_accepts_and_the_spec_does_not(type_name: str, raw: str) -> None:
    with pytest.raises(CoercionError):
        coerce(type_name, raw)


@pytest.mark.parametrize(
    ("type_name", "raw", "value"),
    [
        # The white space of the spec is the JavaScript trim set, as in the TypeScript core.
        ("int", "\N{NO-BREAK SPACE}\N{IDEOGRAPHIC SPACE} 7\N{ZERO WIDTH NO-BREAK SPACE}", 7),
        ("bool", "\N{LINE SEPARATOR}on\N{PARAGRAPH SEPARATOR}", True),
        ("number", "-0", -0.0),
    ],
)
def test_white_space_and_signs(type_name: str, raw: str, value: object) -> None:
    assert coerce(type_name, raw) == value


def test_an_enum_needs_its_values() -> None:
    with pytest.raises(ValueError, match="values"):
        coerce("enum", "hosted")


def test_an_unknown_type_is_an_error() -> None:
    with pytest.raises(ValueError, match="date"):
        coerce("date", "2026-12-04")


def test_the_message_never_contains_the_value() -> None:
    with pytest.raises(CoercionError) as info:
        coerce("int", "sk_live_secret")
    assert "sk_live_secret" not in str(info.value)
    assert "sk_live_secret" not in repr(info.value)


@pytest.mark.parametrize(
    ("raw", "error"), [(None, AttributeError), (5, AttributeError), (b"1", TypeError)]
)
def test_unknown_type_with_a_raw_that_is_not_text_fails_on_the_strip(
    raw: Any, error: type[Exception]
) -> None:
    with pytest.raises(error):
        coerce("nope", raw)


@pytest.mark.parametrize("type_name", [["a"], {"a": 1}])
def test_unknown_type_name_that_is_a_list_or_dict_is_a_value_error(type_name: Any) -> None:
    with pytest.raises(ValueError, match="Till: unknown type"):
        coerce(type_name, "x")
