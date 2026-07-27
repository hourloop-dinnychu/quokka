"""First Available cache — permanent per-ASIN store behind the admin userscript.

tampermonkey/first-available.user.js calls these tools via slash-command
dispatch (zero LLM tokens). "First Available" never changes for an ASIN,
so entries have no TTL: each ASIN is scraped from its Seller Central
Opportunity Explorer page at most once org-wide, then served from
Firestore forever.

Requires the agent's Firestore persistence to be provisioned (Runtime tab
sets DB_PROJECT + DB_NAME). Until then the tools return
{ok: false, error: "db_not_provisioned"}.
"""

from __future__ import annotations

import os
import re
from datetime import datetime
from typing import Any

from harness.tools import tool

_COLLECTION = "first_available"
_ASIN_RE = re.compile(r"^[A-Z0-9]{10}$")
_MAX_BATCH = 200
_MAX_VALUE_LEN = 60

_db = None


def _get_db():
    global _db
    if _db is None:
        project = os.environ.get("DB_PROJECT")
        database = os.environ.get("DB_NAME")
        if not project or not database:
            return None
        from google.cloud import firestore

        _db = firestore.AsyncClient(project=project, database=database)
    return _db


def _clean_asins(asins: list[str]) -> list[str]:
    seen: list[str] = []
    for a in asins or []:
        a = str(a).strip().upper()
        if _ASIN_RE.match(a) and a not in seen:
            seen.append(a)
        if len(seen) >= _MAX_BATCH:
            break
    return seen


def _parse_iso(raw: str) -> str | None:
    """Best-effort ISO date from Amazon's display formats; None if unparseable."""
    raw = raw.strip()
    for fmt in ("%B %d, %Y", "%d %B %Y", "%b %d, %Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(raw, fmt).date().isoformat()
        except ValueError:
            continue
    for fmt in ("%B %Y", "%b %Y"):
        try:
            return datetime.strptime(raw, fmt).date().replace(day=1).isoformat()
        except ValueError:
            continue
    return None


@tool(
    description=(
        "Batch-read cached 'Date First Available' for up to 200 ASINs. "
        "Returns {ok, hits: {asin: {first_available, first_available_iso, "
        "absent}}, misses: [asin, ...]}. Zero-LLM slash-command surface for "
        "the first-available admin userscript."
    )
)
async def fa_cache_get(asins: list[str]) -> dict[str, Any]:
    db = _get_db()
    if db is None:
        return {"ok": False, "error": "db_not_provisioned"}
    clean = _clean_asins(asins)
    if not clean:
        return {"ok": False, "error": "no_valid_asins"}

    refs = [db.collection(_COLLECTION).document(a) for a in clean]
    hits: dict[str, Any] = {}
    async for snap in db.get_all(refs):
        if not snap.exists:
            continue
        d = snap.to_dict() or {}
        hits[snap.id] = {
            "first_available": d.get("first_available"),
            "first_available_iso": d.get("first_available_iso"),
            "absent": bool(d.get("absent", False)),
        }
    return {
        "ok": True,
        "hits": hits,
        "misses": [a for a in clean if a not in hits],
    }


@tool(
    description=(
        "Store 'Date First Available' for one ASIN (permanent, first write "
        "wins). Pass absent=true when the listing shows no such row so we "
        "never rescrape it. Returns {ok, asin, existed}."
    )
)
async def fa_cache_set(
    asin: str,
    first_available: str = "",
    absent: bool = False,
    source: str = "pdp_scrape",
) -> dict[str, Any]:
    db = _get_db()
    if db is None:
        return {"ok": False, "error": "db_not_provisioned"}

    asin = str(asin).strip().upper()
    if not _ASIN_RE.match(asin):
        return {"ok": False, "error": "invalid_asin"}

    value = str(first_available).strip()[:_MAX_VALUE_LEN]
    if not absent and (not value or not any(c.isdigit() for c in value)):
        return {"ok": False, "error": "invalid_value"}

    from google.cloud import firestore

    ref = db.collection(_COLLECTION).document(asin)
    snap = await ref.get()
    if snap.exists:
        return {"ok": True, "asin": asin, "existed": True}

    await ref.set(
        {
            "asin": asin,
            "first_available": None if absent else value,
            "first_available_iso": None if absent else _parse_iso(value),
            "absent": absent,
            "source": str(source)[:40],
            "created_at": firestore.SERVER_TIMESTAMP,
        }
    )
    return {"ok": True, "asin": asin, "existed": False}
