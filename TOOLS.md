# Tools

Document the tools and APIs available to Quokka here.

## fa_cache_get

| Field | Value |
|-------|-------|
| **Name** | fa_cache_get |
| **Description** | Batch-read cached Amazon "Date First Available" for up to 200 ASINs. Zero-LLM slash-command surface for `tampermonkey/first-available.user.js`. |
| **Parameters** | `asins` (list of 10-char ASINs, required, max 200) |
| **Returns** | `{ok, hits: {asin: {first_available, first_available_iso, absent}}, misses: [asin, ...]}`; `{ok: false, error}` on failure |

## fa_cache_set

| Field | Value |
|-------|-------|
| **Name** | fa_cache_set |
| **Description** | Store "Date First Available" for one ASIN. Permanent (the date never changes); first write wins. `absent=true` records that the listing shows no such row so it is never rescraped. |
| **Parameters** | `asin` (string, required), `first_available` (string, e.g. "May 12, 2023"), `absent` (bool, optional), `source` (string, optional) |
| **Returns** | `{ok, asin, existed}`; `{ok: false, error}` on failure |

Both require Firestore persistence (Runtime tab → `DB_PROJECT`/`DB_NAME`); until provisioned they return `{ok: false, error: "db_not_provisioned"}`. Data lives in the `first_available` collection.

## Example Tool

| Field | Value |
|-------|-------|
| **Name** | example_tool |
| **Description** | Describe what this tool does |
| **Parameters** | `param1` (string, required), `param2` (int, optional) |
| **Returns** | Description of the return value |

## Adding Tools

When adding new tools, document:
1. What the tool does
2. Required and optional parameters with types
3. Expected return format
4. Any rate limits or constraints
