#!/usr/bin/env python3
"""Validate src/locales/*.json against en.json.

Fails (exit 1) when any locale file:
  - is not valid JSON,
  - is missing keys that exist in en.json, or has keys en.json does not,
  - uses a different set of {{interpolation}} tokens than en.json for the same key,
  - has a slash-command description (cmd.*.desc) longer than Discord's 100-char limit.

Warns (no failure) about values identical to English prose in non-English files,
which usually means an untranslated placeholder.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

LOCALES_DIR = Path(__file__).resolve().parents[2] / "src" / "locales"
TOKEN_RE = re.compile(r"{{\s*([\w.]+)")
PROSE_RE = re.compile(r"[A-Za-z]{4,}\s+[A-Za-z]{4,}")
DESC_LIMIT = 100


def load(path: Path) -> dict[str, str]:
    with path.open(encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError("top-level value must be an object")
    return data


def tokens(value: object) -> set[str]:
    return set(TOKEN_RE.findall(value)) if isinstance(value, str) else set()


def check_file(name: str, data: dict[str, str], en: dict[str, str]) -> tuple[list[str], int]:
    errors: list[str] = []
    missing = sorted(set(en) - set(data))
    extra = sorted(set(data) - set(en))
    if missing:
        errors.append(f"{name}: {len(missing)} missing key(s), e.g. {missing[:5]}")
    if extra:
        errors.append(f"{name}: {len(extra)} unknown key(s), e.g. {extra[:5]}")

    for key, value in data.items():
        if key in en and tokens(value) != tokens(en[key]):
            errors.append(f"{name}: interpolation mismatch in '{key}': {sorted(tokens(value))} != {sorted(tokens(en[key]))}")
        if key.startswith("cmd.") and key.endswith(".desc") and isinstance(value, str) and len(value) > DESC_LIMIT:
            errors.append(f"{name}: '{key}' is {len(value)} chars (Discord limit {DESC_LIMIT})")

    untranslated = 0
    if name != "en.json":
        untranslated = sum(
            1
            for key, value in data.items()
            if isinstance(value, str) and value == en.get(key) and PROSE_RE.search(value)
        )
    return errors, untranslated


def main() -> int:
    files = sorted(LOCALES_DIR.glob("*.json"))
    en_path = LOCALES_DIR / "en.json"
    if en_path not in files:
        print(f"::error::{en_path} not found")
        return 1

    try:
        en = load(en_path)
    except (ValueError, json.JSONDecodeError) as exc:
        print(f"::error::en.json is invalid: {exc}")
        return 1

    all_errors: list[str] = []
    for path in files:
        try:
            data = load(path)
        except (ValueError, json.JSONDecodeError) as exc:
            all_errors.append(f"{path.name}: invalid JSON: {exc}")
            continue
        errors, untranslated = check_file(path.name, data, en)
        all_errors.extend(errors)
        if untranslated:
            print(f"::warning::{path.name}: {untranslated} value(s) identical to English prose (untranslated?)")

    for err in all_errors:
        print(f"::error::{err}")
    print(f"Checked {len(files)} locale files, {len(en)} keys each: {'FAILED' if all_errors else 'OK'}")
    return 1 if all_errors else 0


if __name__ == "__main__":
    sys.exit(main())
