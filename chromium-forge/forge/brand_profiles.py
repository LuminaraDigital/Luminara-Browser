"""Runtime brand profiles for LSI, Luminara Suite, and Luminara Browser.

These profiles change the name, start URL, and allowed hosted tools without
compiling Chromium. ForkProfile remains the build-time overlay. A brand file
can update fork.json fields, and the daemon can report the active brand from
LUMINARA_BRAND_PROFILE.
"""

from __future__ import annotations

import json
import os
from dataclasses import replace
from pathlib import Path
from typing import Any

from .models import ForkProfile

_REQUIRED = ("profile_id", "display_name", "slug", "product", "accent", "start_url", "allowed_tools")


def profiles_dir(forge_root: Path | None = None) -> Path:
    if forge_root is not None:
        candidate = forge_root / "profiles"
        if candidate.is_dir():
            return candidate
    return Path(__file__).resolve().parent.parent / "profiles"


def list_brand_profiles(forge_root: Path | None = None) -> list[str]:
    root = profiles_dir(forge_root)
    return sorted(path.stem for path in root.glob("*.json"))


def load_brand_profile(name: str, forge_root: Path | None = None) -> dict[str, Any]:
    clean = str(name or "").strip().lower()
    if not clean or any(char not in "abcdefghijklmnopqrstuvwxyz0123456789-" for char in clean):
        raise ValueError("brand profile id must be a lowercase slug")
    path = profiles_dir(forge_root) / f"{clean}.json"
    if not path.is_file():
        raise ValueError(f"Unknown brand profile {clean!r}")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("brand profile must be a JSON object")
    missing = [key for key in _REQUIRED if key not in data]
    if missing:
        raise ValueError(f"brand profile missing {missing}")
    if data["profile_id"] != clean:
        raise ValueError("profile_id must match the file name")
    if not isinstance(data["allowed_tools"], list) or not data["allowed_tools"]:
        raise ValueError("allowed_tools must be a non-empty list")
    if not str(data["start_url"]).startswith("https://"):
        raise ValueError("start_url must be https")
    return data


def apply_brand(profile: ForkProfile, brand: dict[str, Any]) -> ForkProfile:
    """Return a new ForkProfile with the brand name and slug. Chromium stays as-is."""
    updated = replace(
        profile,
        brand_name=str(brand["display_name"]),
        slug=str(brand["slug"]),
        channel_tag=f"{brand['slug']}-agentic",
    )
    updated.validate()
    return updated


def active_brand_summary(forge_root: Path | None = None) -> dict[str, Any]:
    selected = os.environ.get("LUMINARA_BRAND_PROFILE", "luminara").strip().lower() or "luminara"
    brand = load_brand_profile(selected, forge_root)
    return {
        "profile_id": brand["profile_id"],
        "display_name": brand["display_name"],
        "product": brand["product"],
        "start_url": brand["start_url"],
        "allowed_tools": list(brand["allowed_tools"]),
        "requires_chromium_rebuild": False,
    }


def run_brand_command(args: Any) -> int:
    forge_root = getattr(args, "forge_root", None)
    if getattr(args, "list", False) or not (getattr(args, "show", "") or getattr(args, "write_fork", "")):
        print(json.dumps({"profiles": list_brand_profiles(forge_root)}, indent=2))
        return 0
    if getattr(args, "show", ""):
        print(json.dumps(load_brand_profile(args.show, forge_root), indent=2))
        return 0
    brand = load_brand_profile(args.write_fork, forge_root)
    root = Path(forge_root) if forge_root else Path(__file__).resolve().parent.parent
    profile_path = root / "fork.json"
    current = ForkProfile.load(profile_path) if profile_path.is_file() else ForkProfile()
    updated = apply_brand(current, brand)
    updated.save(profile_path)
    print(json.dumps({"wrote": str(profile_path), "brand_name": updated.brand_name, "slug": updated.slug, "chromium_version": updated.chromium_version}, indent=2))
    return 0
