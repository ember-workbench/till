"""The errors of Till, and the report of missing and invalid keys (SPEC section 9.4)."""

from dataclasses import dataclass
from typing import Any

from ._types import Kind


class TillError(Exception):
    """The base class of each error of Till."""


@dataclass(frozen=True)
class MissingKey:
    """A key with no value and no default, that is not optional."""

    key: str
    """The key name, which is also the env var name."""
    kind: Kind
    type: str
    """The Python type, as in the module that `till gen` writes (for example `str`)."""


@dataclass(frozen=True)
class InvalidKey:
    """A key whose value does not coerce to its type."""

    key: str
    kind: Kind
    type: str
    error: str
    """The fixed message of SPEC section 6. It never contains the value."""


def _plural(count: int, word: str) -> str:
    return f"{count} {word}{'' if count == 1 else 's'}"


def _head(count: int, what: str) -> str:
    return f"{_plural(count, 'key')} {'is' if count == 1 else 'are'} {what}"


def _columns(rows: list[list[str]]) -> list[str]:
    widths = [max(len(row[i]) for row in rows) for i in range(len(rows[0]))]
    return ["  ".join(cell.ljust(widths[i]) for i, cell in enumerate(row)).rstrip() for row in rows]


@dataclass(frozen=True)
class Report:
    """The result of a check of each key. It names keys, never values."""

    environment: str | None
    """The value of `TILL_ENV`, or None if it is not set."""
    present: tuple[str, ...]
    """The keys that have a value (from the env var or the default), in class order."""
    missing: tuple[MissingKey, ...]
    invalid: tuple[InvalidKey, ...]

    @property
    def ok(self) -> bool:
        """True if no key is missing and no key is invalid."""
        return not self.missing and not self.invalid

    def message(self) -> str:
        """The text of the error: a head line, then one line for each key. Empty if `ok`."""
        if self.ok:
            return ""
        heads = [
            _head(len(keys), what)
            for keys, what in ((self.missing, "missing"), (self.invalid, "not valid"))
            if keys
        ]
        scope = f" for {self.environment}" if self.environment else ""
        lines = [f"Till: {', '.join(heads)}{scope}"]
        lines += [f"  {line}" for line in _columns(self._rows())]
        return "\n".join(lines)

    def _rows(self) -> list[list[str]]:
        rows = [[key.key, key.kind.value, key.type, ""] for key in self.missing]
        rows += [[key.key, key.kind.value, key.type, key.error] for key in self.invalid]
        return rows

    def boot_line(self) -> str:
        """The line to log at boot when the check passes, for example
        `Till: 7 keys present, types valid (production)`."""
        if not self.ok:
            raise ValueError("Till: the report is not valid, so it has no boot line")
        scope = f" ({self.environment})" if self.environment else ""
        return f"Till: {_plural(len(self.present), 'key')} present, types valid{scope}"


class _ReportError(TillError):
    def __init__(self, report: Report) -> None:
        super().__init__(report.message())
        self.report = report

    @property
    def missing(self) -> tuple[MissingKey, ...]:
        return self.report.missing

    @property
    def invalid(self) -> tuple[InvalidKey, ...]:
        return self.report.invalid

    @property
    def environment(self) -> str | None:
        return self.report.environment

    def __reduce__(self) -> tuple[Any, ...]:
        return (type(self), (self.report,))


class MissingKeys(_ReportError):
    """At least one key is missing. The message lists each missing key and each invalid key."""


class InvalidKeys(_ReportError):
    """No key is missing, and at least one key is invalid. The message lists each invalid key."""


def raise_for(report: Report) -> None:
    """Raises `MissingKeys` if a key is missing, else `InvalidKeys` if a key is invalid."""
    if report.missing:
        raise MissingKeys(report)
    if report.invalid:
        raise InvalidKeys(report)
