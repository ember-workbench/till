from typing import Annotated, ClassVar, Literal

import pytest

from till import (
    InvalidKey,
    InvalidKeys,
    Json,
    Kind,
    MissingKey,
    MissingKeys,
    Public,
    Report,
    Secret,
    Server,
    TillEnv,
    TillError,
    Url,
    keys_of,
)
from till._types import JSON, URL


class Env(TillEnv):
    """The keys of the typed-access mock-up of the one-pager."""

    stripe_secret_key: Secret[str]
    mailgun_api_key: Secret[str]
    checkout_mode: Public[Literal["hosted", "embedded"]] = "hosted"
    web_concurrency: Server[int] = 2


@pytest.fixture(autouse=True)
def clean_environ(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ["STRIPE_SECRET_KEY", "MAILGUN_API_KEY", "CHECKOUT_MODE", "WEB_CONCURRENCY"]:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("TILL_ENV", raising=False)


def test_an_attribute_reads_its_env_var_at_each_access(monkeypatch: pytest.MonkeyPatch) -> None:
    env = Env()
    monkeypatch.setenv("WEB_CONCURRENCY", "8")
    assert env.web_concurrency == 8
    monkeypatch.setenv("WEB_CONCURRENCY", "16")
    assert env.web_concurrency == 16
    monkeypatch.delenv("WEB_CONCURRENCY")
    assert env.web_concurrency == 2


def test_the_value_is_typed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_test_1")
    monkeypatch.setenv("CHECKOUT_MODE", " embedded ")
    env = Env()
    assert env.stripe_secret_key == "sk_test_1"
    assert env.checkout_mode == "embedded"
    assert env.web_concurrency == 2


def test_a_mapping_can_replace_os_environ(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("WEB_CONCURRENCY", "8")
    env = Env({"WEB_CONCURRENCY": "4", "TILL_ENV": "staging"})
    assert env.web_concurrency == 4
    assert env.report().environment == "staging"


def test_a_missing_key_lists_every_missing_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TILL_ENV", "production")
    with pytest.raises(MissingKeys) as info:
        _ = Env().stripe_secret_key
    assert str(info.value) == (
        "Till: 2 keys are missing for production\n"
        "  STRIPE_SECRET_KEY  secret  str\n"
        "  MAILGUN_API_KEY    secret  str"
    )


def test_the_message_of_the_mock_up(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TILL_ENV", "production")
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_live_1")
    env = Env()
    assert env.stripe_secret_key == "sk_live_1"
    with pytest.raises(MissingKeys) as info:
        _ = env.mailgun_api_key
    assert str(info.value) == (
        "Till: 1 key is missing for production\n  MAILGUN_API_KEY  secret  str"
    )
    assert info.value.missing == (MissingKey("MAILGUN_API_KEY", Kind.SECRET, "str"),)
    assert info.value.invalid == ()
    assert info.value.environment == "production"


def test_with_no_till_env_the_message_names_no_environment() -> None:
    with pytest.raises(MissingKeys) as info:
        _ = Env({"STRIPE_SECRET_KEY": "sk"}).mailgun_api_key
    assert str(info.value).splitlines()[0] == "Till: 1 key is missing"


def test_an_invalid_key_lists_every_invalid_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TILL_ENV", "production")
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_live_1")
    monkeypatch.setenv("MAILGUN_API_KEY", "key-1")
    monkeypatch.setenv("CHECKOUT_MODE", "popup")
    monkeypatch.setenv("WEB_CONCURRENCY", "eight")
    env = Env()
    with pytest.raises(InvalidKeys) as info:
        _ = env.web_concurrency
    assert str(info.value) == (
        "Till: 2 keys are not valid for production\n"
        '  CHECKOUT_MODE    public  Literal["hosted", "embedded"]  '
        "the value is not one of: hosted, embedded\n"
        "  WEB_CONCURRENCY  server  int                            the value is not an integer"
    )
    assert info.value.invalid[1] == InvalidKey(
        "WEB_CONCURRENCY", Kind.SERVER, "int", "the value is not an integer"
    )
    # The other keys are good, so they give their values.
    assert env.mailgun_api_key == "key-1"


def test_missing_and_invalid_keys_are_in_one_report(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TILL_ENV", "production")
    monkeypatch.setenv("WEB_CONCURRENCY", "sk_live_looks_like_a_secret")
    env = Env()
    # The error is MissingKeys when a key is missing, also when you read the invalid key.
    with pytest.raises(MissingKeys) as info:
        _ = env.web_concurrency
    assert str(info.value) == (
        "Till: 2 keys are missing, 1 key is not valid for production\n"
        "  STRIPE_SECRET_KEY  secret  str\n"
        "  MAILGUN_API_KEY    secret  str\n"
        "  WEB_CONCURRENCY    server  int  the value is not an integer"
    )
    assert "sk_live_looks_like_a_secret" not in str(info.value)
    assert "sk_live_looks_like_a_secret" not in repr(info.value)
    assert len(info.value.invalid) == 1


def test_both_errors_are_till_errors() -> None:
    assert issubclass(MissingKeys, TillError)
    assert issubclass(InvalidKeys, TillError)
    assert not issubclass(MissingKeys, AttributeError)


def test_check_raises_with_the_full_report(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TILL_ENV", "production")
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_live_1")
    with pytest.raises(MissingKeys) as info:
        Env().check()
    assert str(info.value) == (
        "Till: 1 key is missing for production\n  MAILGUN_API_KEY  secret  str"
    )
    assert info.value.report.present == ("STRIPE_SECRET_KEY", "CHECKOUT_MODE", "WEB_CONCURRENCY")


def test_check_gives_the_report_when_all_keys_are_good(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TILL_ENV", "production")
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_live_1")
    monkeypatch.setenv("MAILGUN_API_KEY", "key-1")
    report = Env().check()
    assert report == Report(
        environment="production",
        present=("STRIPE_SECRET_KEY", "MAILGUN_API_KEY", "CHECKOUT_MODE", "WEB_CONCURRENCY"),
        missing=(),
        invalid=(),
    )
    assert report.ok
    assert report.boot_line() == "Till: 4 keys present, types valid (production)"


def test_the_boot_line_with_one_key_and_no_environment() -> None:
    class One(TillEnv):
        web_concurrency: Server[int] = 2

    assert One({}).report().boot_line() == "Till: 1 key present, types valid"


def test_report_does_not_raise() -> None:
    report = Env({}).report()
    assert not report.ok
    assert [key.key for key in report.missing] == ["STRIPE_SECRET_KEY", "MAILGUN_API_KEY"]
    assert report.message() == (
        "Till: 2 keys are missing\n"
        "  STRIPE_SECRET_KEY  secret  str\n"
        "  MAILGUN_API_KEY    secret  str"
    )
    with pytest.raises(ValueError, match="not valid"):
        report.boot_line()
    assert Env({"STRIPE_SECRET_KEY": "a", "MAILGUN_API_KEY": "b"}).report().message() == ""


def test_an_optional_key_with_no_value_is_none() -> None:
    class Optional(TillEnv):
        sentry_dsn: Public[Url | None] = None
        retries: Server[int | None] = None

    env = Optional({})
    assert env.sentry_dsn is None
    assert env.retries is None
    assert env.report().present == ()
    assert Optional({"RETRIES": "3"}).retries == 3


def test_an_optional_key_with_no_default_is_none() -> None:
    class Optional(TillEnv):
        sentry_dsn: Public[Url | None]

    assert Optional({}).sentry_dsn is None


def test_an_optional_key_can_be_invalid() -> None:
    class Optional(TillEnv):
        sentry_dsn: Public[Url | None] = None

    with pytest.raises(InvalidKeys) as info:
        _ = Optional({"SENTRY_DSN": ""}).sentry_dsn
    assert str(info.value) == (
        "Till: 1 key is not valid\n  SENTRY_DSN  public  Url  the value is not an absolute URL"
    )


def test_a_json_default_is_a_new_copy_at_each_access() -> None:
    class Limits(TillEnv):
        # `till gen` writes a JSON default as a literal, as here.
        feature_limits: Server[Json] = {"uploads": 10}  # noqa: RUF012

    env = Limits({})
    env.feature_limits["uploads"] = 99
    assert env.feature_limits == {"uploads": 10}


def test_the_env_is_read_only() -> None:
    env = Env({})
    with pytest.raises(AttributeError, match="WEB_CONCURRENCY"):
        env.web_concurrency = 3


def test_the_class_attribute_describes_the_key() -> None:
    key = keys_of(Env)[3]
    assert key.attribute == "web_concurrency"
    assert key.name == "WEB_CONCURRENCY"
    assert key.kind is Kind.SERVER
    assert key.type == "int"
    assert key.python_type == "int"
    assert key.default == 2
    assert key.has_default
    assert not key.optional
    assert keys_of(Env()) == keys_of(Env)


def test_each_type_of_the_spec() -> None:
    class All(TillEnv):
        a: Secret[str]
        b: Server[int]
        c: Server[float]
        d: Server[bool]
        e: Public[Url]
        f: Server[Json]
        g: Public[Literal["x", "y"]]
        h: Public[Url | None]

    assert [(key.type, key.python_type, key.values) for key in keys_of(All)] == [
        ("string", "str", None),
        ("int", "int", None),
        ("number", "float", None),
        ("bool", "bool", None),
        ("url", "Url", None),
        ("json", "Json", None),
        ("enum", 'Literal["x", "y"]', ("x", "y")),
        ("url", "Url", None),
    ]
    env = All({"A": "", "B": "-3", "C": "1e3", "D": "off", "E": "https://x", "F": "[]", "G": "y"})
    assert (env.a, env.b, env.c, env.d, env.e, env.f, env.g, env.h) == (
        "",
        -3,
        1000.0,
        False,
        "https://x",
        [],
        "y",
        None,
    )


def test_a_subclass_keeps_the_keys_of_its_base_in_order() -> None:
    class More(Env):
        sentry_dsn: Public[Url | None] = None

    assert [key.name for key in keys_of(More)] == [
        "STRIPE_SECRET_KEY",
        "MAILGUN_API_KEY",
        "CHECKOUT_MODE",
        "WEB_CONCURRENCY",
        "SENTRY_DSN",
    ]
    assert More({}).web_concurrency == 2


def test_private_names_and_class_variables_are_not_keys() -> None:
    class WithExtras(TillEnv):
        label: ClassVar[str] = "x"
        _cache: dict[str, str]
        web_concurrency: Server[int] = 2

    assert [key.name for key in keys_of(WithExtras)] == ["WEB_CONCURRENCY"]
    assert WithExtras.label == "x"


def test_string_annotations(monkeypatch: pytest.MonkeyPatch) -> None:
    class Later(TillEnv):
        web_concurrency: "Server[int]" = 2
        sentry_dsn: "Public[Url | None]" = None

    assert [key.type for key in keys_of(Later)] == ["int", "url"]
    assert Later({"WEB_CONCURRENCY": "5"}).web_concurrency == 5


def test_a_key_with_no_kind_is_an_error() -> None:
    with pytest.raises(TypeError, match=r"web_concurrency.*Secret, Server or Public"):

        class NoKind(TillEnv):
            web_concurrency: int = 2


def test_a_type_that_is_not_a_till_type_is_an_error() -> None:
    with pytest.raises(TypeError, match="started_at"):

        class BadType(TillEnv):
            started_at: Server[bytes]


def test_an_enum_of_numbers_is_an_error() -> None:
    with pytest.raises(TypeError, match="level"):

        class BadEnum(TillEnv):
            level: Server[Literal[1, 2]]


def test_a_union_that_is_not_optional_is_an_error() -> None:
    with pytest.raises(TypeError, match=r"mode.*union type"):

        class Union3(TillEnv):
            mode: Server[int | str]

    with pytest.raises(TypeError, match=r"mode.*union type"):

        class Union2(TillEnv):
            mode: Server[int | str | None]


def test_two_till_types_is_an_error() -> None:
    with pytest.raises(TypeError, match=r"home.*more than one Till type"):

        class TwoTypes(TillEnv):
            home: Server[Annotated[Url, JSON]]


def test_two_kinds_is_an_error() -> None:
    with pytest.raises(TypeError, match="token"):

        class TwoKinds(TillEnv):
            token: Secret[Public[str]]


def test_a_key_cannot_hide_a_method() -> None:
    with pytest.raises(TypeError, match="check"):

        class Hides(TillEnv):
            check: Server[bool] = False  # type: ignore[assignment]


def test_the_errors_survive_pickle() -> None:
    # A process pool or a test runner can send an error to another process.
    import pickle

    with pytest.raises(MissingKeys) as info:
        Env({"WEB_CONCURRENCY": "x"}).check()
    copy = pickle.loads(pickle.dumps(info.value))
    assert isinstance(copy, MissingKeys)
    assert str(copy) == str(info.value)
    assert copy.report == info.value.report


def test_a_key_name_that_is_not_in_lower_case_is_an_error() -> None:
    with pytest.raises(TypeError, match=r"apiUrl of BadName must be the key name in lower case"):

        class BadName(TillEnv):
            apiUrl: Server[str]


def test_an_optional_key_with_a_default_has_the_default() -> None:
    class Defaults(TillEnv):
        port: Server[int | None] = 80

    assert keys_of(Defaults)[0].has_default
    assert Defaults({}).port == 80


def test_the_class_arguments_go_to_the_next_class() -> None:
    seen: list[str] = []

    class Mixin:
        def __init_subclass__(cls, *, label: str, **kwargs: object) -> None:
            super().__init_subclass__(**kwargs)
            seen.append(label)

    class Labelled(TillEnv, Mixin, label="a"):
        port: Server[int] = 80

    assert seen == ["a"]
    assert [key.name for key in keys_of(Labelled)] == ["PORT"]


def test_two_optional_levels_are_an_error() -> None:
    with pytest.raises(TypeError, match=r"name.*union type"):

        class Twice(TillEnv):
            name: Secret[str | None] | None


def test_a_url_that_is_not_a_text_is_an_error() -> None:
    with pytest.raises(TypeError, match=r"home.*does not have a Till type"):

        class BadUrl(TillEnv):
            home: Server[Annotated[int, URL]]
