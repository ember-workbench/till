"""`TillEnv`: typed attributes that read env vars (SPEC sections 9.3 and 9.4)."""

import copy
import json
import os
import re
import types
from collections.abc import Mapping
from dataclasses import dataclass
from typing import (
    Annotated,
    Any,
    ClassVar,
    Final,
    Literal,
    Union,
    get_args,
    get_origin,
    get_type_hints,
    overload,
)

from ._coerce import CoercionError, coerce
from ._errors import InvalidKey, MissingKey, Report, raise_for
from ._types import JSON, URL, Kind, TypeMarker

_ATTRIBUTE: Final = re.compile(r"[a-z][a-z0-9_]*")

# The Python type of each Till type that has one.
_PLAIN_TYPES: Final[dict[object, tuple[str, str]]] = {
    str: ("string", "str"),
    int: ("int", "int"),
    float: ("number", "float"),
    bool: ("bool", "bool"),
}


class _Sentinel:
    def __init__(self, name: str) -> None:
        self.name = name

    def __repr__(self) -> str:
        return self.name


MISSING: Final = _Sentinel("MISSING")
"""The read of a key that has no value, no default and is not optional."""

NO_VALUE: Final = _Sentinel("NO_VALUE")
"""The read of an optional key that has no value. The attribute gives None."""


@dataclass(frozen=True)
class Key:
    """A key of a `TillEnv` class, as its annotation and its default declare it."""

    attribute: str
    """The attribute name, for example `web_concurrency`."""
    name: str
    """The key name and env var name, for example `WEB_CONCURRENCY`."""
    kind: Kind
    type: str
    """The type of the manifest: `string`, `int`, `number`, `bool`, `url`, `json` or `enum`."""
    python_type: str
    """The Python type, as in the module that `till gen` writes, for example `int`."""
    values: tuple[str, ...] | None
    """The values of an `enum`, in order. None for the other types."""
    optional: bool
    has_default: bool
    default: object

    def read(self, environ: Mapping[str, str]) -> object:
        """The typed value, `MISSING` or `NO_VALUE`. Raises `CoercionError`."""
        raw = environ.get(self.name)
        if raw is not None:
            return coerce(self.type, raw, self.values)
        if self.has_default:
            return copy.deepcopy(self.default) if self.type == "json" else self.default
        return NO_VALUE if self.optional else MISSING


class _KeyAttribute:
    """The class attribute of a key. Each read of the attribute reads the env var."""

    def __init__(self, key: Key) -> None:
        self.key = key

    @overload
    def __get__(self, instance: None, owner: type[Any] | None = None) -> Key: ...

    @overload
    def __get__(self, instance: "TillEnv", owner: type[Any] | None = None) -> object: ...

    def __get__(self, instance: "TillEnv | None", owner: type[Any] | None = None) -> object:
        if instance is None:
            return self.key
        value = instance._till_read(self.key)
        return None if value is NO_VALUE else value

    def __set__(self, instance: "TillEnv", value: object) -> None:
        raise AttributeError(
            f"Till: the env is read-only. To change {self.key.attribute}, "
            f"set the env var {self.key.name}."
        )

    def __delete__(self, instance: "TillEnv") -> None:
        self.__set__(instance, None)


def _till_error(owner: str, attribute: str, text: str) -> TypeError:
    return TypeError(f"Till: the attribute {attribute} of {owner} {text}")


def _unwrap(
    owner: str, attribute: str, hint: object
) -> tuple[Any, list[Kind], list[TypeMarker], bool]:
    """The bare type, the kinds, the markers and the optional flag of a hint."""
    kinds: list[Kind] = []
    markers: list[TypeMarker] = []
    optional = False
    inner: Any = hint
    while True:
        origin = get_origin(inner)
        if origin is Annotated:
            inner, *metadata = get_args(inner)
            kinds += [item for item in metadata if isinstance(item, Kind)]
            markers += [item for item in metadata if isinstance(item, TypeMarker)]
        elif origin is Union or origin is types.UnionType:
            inner = _without_none(owner, attribute, inner, optional)
            optional = True
        else:
            return inner, kinds, markers, optional


def _without_none(owner: str, attribute: str, union: Any, optional: bool) -> Any:
    """The type of a `T | None` union. Raises for each other union."""
    args = get_args(union)
    rest = [arg for arg in args if arg is not type(None)]
    if optional or len(rest) != 1 or len(args) != 2:
        raise _till_error(owner, attribute, "has a union type. Use `T | None` only.")
    return rest[0]


def _enum_type(owner: str, attribute: str, inner: Any) -> tuple[str, str, Any]:
    values = get_args(inner)
    if not values or not all(isinstance(value, str) for value in values):
        raise _till_error(owner, attribute, "is an enum, and its values must be strings.")
    python_type = f"Literal[{', '.join(json.dumps(value) for value in values)}]"
    return "enum", python_type, tuple(values)


def _type_of(
    owner: str, attribute: str, inner: Any, markers: list[TypeMarker]
) -> tuple[str, str, Any]:
    """The type, the Python type and the enum values of a bare type and its markers."""
    if markers == [JSON]:
        return "json", "Json", None
    if markers == [URL] and inner is str:
        return "url", "Url", None
    if get_origin(inner) is Literal:
        return _enum_type(owner, attribute, inner)
    if not markers and inner in _PLAIN_TYPES:
        type_name, python_type = _PLAIN_TYPES[inner]
        return type_name, python_type, None
    raise _till_error(
        owner,
        attribute,
        "does not have a Till type. The types are str, int, float, bool, Url, Json and "
        "Literal[...] of strings.",
    )


def _describe(owner: str, attribute: str, hint: object) -> tuple[Kind, str, str, Any, bool]:
    """The kind, the type, the Python type, the enum values and the optional flag of a hint."""
    inner, kinds, markers, optional = _unwrap(owner, attribute, hint)
    if len(kinds) != 1:
        raise _till_error(owner, attribute, "needs one kind: Secret, Server or Public.")
    if len(markers) > 1:
        raise _till_error(owner, attribute, "has more than one Till type.")
    type_name, python_type, values = _type_of(owner, attribute, inner, markers)
    return kinds[0], type_name, python_type, values, optional


def _default(cls: type, attribute: str) -> tuple[bool, object]:
    for klass in cls.__mro__:
        if attribute in vars(klass):
            value = vars(klass)[attribute]
            if isinstance(value, _KeyAttribute):
                return value.key.has_default, value.key.default
            return True, value
    return False, None


class TillEnv:
    """The base class of the `Env` class that `till gen` writes.

    Each annotated attribute is a key. Its env var is its name in capitals. Each read of the
    attribute reads the env var, and gives the typed value or the default. A missing or invalid
    key raises `MissingKeys` or `InvalidKeys`, with the report of all keys.
    """

    _till_keys: ClassVar[tuple[Key, ...]] = ()

    def __init__(self, environ: Mapping[str, str] | None = None) -> None:
        """`environ` replaces `os.environ`, for example in a test."""
        self._till_environ = environ

    def __init_subclass__(cls, **kwargs: Any) -> None:
        super().__init_subclass__(**kwargs)
        keys = []
        for attribute, hint in get_type_hints(cls, include_extras=True).items():
            if attribute.startswith("_") or get_origin(hint) is ClassVar:
                continue
            if not _ATTRIBUTE.fullmatch(attribute):
                raise _till_error(
                    cls.__name__, attribute, "must be the key name in lower case, as in `api_url`."
                )
            if attribute in _RESERVED:
                raise _till_error(cls.__name__, attribute, "hides a method of TillEnv.")
            kind, type_name, python_type, values, optional = _describe(
                cls.__name__, attribute, hint
            )
            has_default, default = _default(cls, attribute)
            if optional and default is None:
                # `T | None = None`: the key has no value, not the value None.
                has_default = False
            key = Key(
                attribute=attribute,
                name=attribute.upper(),
                kind=kind,
                type=type_name,
                python_type=python_type,
                values=values,
                optional=optional,
                has_default=has_default,
                default=default,
            )
            keys.append(key)
            setattr(cls, attribute, _KeyAttribute(key))
        cls._till_keys = tuple(keys)

    def _till_source(self) -> Mapping[str, str]:
        return os.environ if self._till_environ is None else self._till_environ

    def _till_read(self, key: Key) -> object:
        """The typed value or `NO_VALUE`. Raises with the full report if the key has a problem."""
        try:
            value = key.read(self._till_source())
        except CoercionError:
            value = MISSING
        if value is MISSING:
            raise_for(self.report())
            # The env changed after the first read, and the key is good now.
            return self._till_read(key)
        return value

    def report(self) -> Report:
        """The present, missing and invalid keys, now. It never raises for a key."""
        environ = self._till_source()
        present: list[str] = []
        missing: list[MissingKey] = []
        invalid: list[InvalidKey] = []
        for key in self._till_keys:
            try:
                value = key.read(environ)
            except CoercionError as error:
                invalid.append(InvalidKey(key.name, key.kind, key.python_type, str(error)))
                continue
            if value is MISSING:
                missing.append(MissingKey(key.name, key.kind, key.python_type))
            elif value is not NO_VALUE:
                present.append(key.name)
        return Report(
            environment=environ.get("TILL_ENV") or None,
            present=tuple(present),
            missing=tuple(missing),
            invalid=tuple(invalid),
        )

    def check(self) -> Report:
        """The report if each key is good. Else raises `MissingKeys` or `InvalidKeys`, with all
        the missing and invalid keys in the message."""
        report = self.report()
        raise_for(report)
        return report


_RESERVED: Final = frozenset(name for name in vars(TillEnv) if not name.startswith("_"))


def keys_of(env: TillEnv | type[TillEnv]) -> tuple[Key, ...]:
    """The keys of an env or an env class, in class order (the manifest order)."""
    return env._till_keys
