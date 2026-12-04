"""Drop per-state OSM rows so the next import rebuilds them under the current
`OSM_SNAPSHOT`. Person / TIGER data is untouched — OSM lives in the shared
geo catalog and is incremental per `state_fips`.
"""

from __future__ import annotations

import duckdb
from src.dags.osm import _PBF_TABLES, _fqn
from src.dags.tiger import STATE_FIPS
from src.tables import reclaim_dropped_files, resolve_version_by_id, table_fqn

# PBF-derived tables plus the keyed lookup the geocoder reads. Dropping the
# PBF set is what `osm_states_built` checks; `addresses_keyed` would otherwise
# keep stale rows until the next replace.
_CLEAR_TABLES = (*_PBF_TABLES, "addresses_keyed")

_FIPS_TO_ABBR = {fips: abbr for abbr, fips in STATE_FIPS.items()}


def state_fips_for_version(conn: duckdb.DuckDBPyConnection, dataset_version_id: str) -> list[str]:
    """Distinct state FIPS codes present on a version's geocoded persons."""
    version = resolve_version_by_id(conn, dataset_version_id)
    persons = table_fqn(version.schema, "persons_geocoded")
    try:
        rows = conn.execute(
            f"""
            SELECT DISTINCT upper(trim(state)) AS abbr
            FROM {persons}
            WHERE state IS NOT NULL AND trim(state) != ''
            ORDER BY 1
            """
        ).fetchall()
    except duckdb.CatalogException as e:
        raise ValueError("This version has no geocoded people yet.") from e
    fips: list[str] = []
    unknown: list[str] = []
    for (abbr,) in rows:
        code = STATE_FIPS.get(abbr)
        if code is None:
            unknown.append(abbr)
        elif code not in fips:
            fips.append(code)
    if unknown:
        raise ValueError(f"Unrecognized state abbreviation(s): {', '.join(unknown)}.")
    if not fips:
        raise ValueError("No states found on this version's people.")
    return fips


def states_for_version(conn: duckdb.DuckDBPyConnection, dataset_version_id: str) -> list[dict[str, str]]:
    """`state` / `stateFips` pairs for the UI confirm dialog."""
    return [
        {"stateFips": fips, "state": _FIPS_TO_ABBR.get(fips, fips)}
        for fips in state_fips_for_version(conn, dataset_version_id)
    ]


def clear_osm_states(conn: duckdb.DuckDBPyConnection, state_fips: list[str]) -> list[dict[str, object]]:
    """Delete OSM rows for each `state_fips` and reclaim dropped files.

    Returns one record per state with the abbreviation and rows removed.
    Missing tables are treated as already empty.
    """
    if not state_fips:
        return []
    results: list[dict[str, object]] = []
    for state in state_fips:
        removed = 0
        for table in _CLEAR_TABLES:
            fqn = _fqn(table)
            try:
                (n,) = conn.execute(
                    f"SELECT count(*) FROM {fqn} WHERE state_fips = ?",
                    [state],
                ).fetchone()
                if n:
                    conn.execute(f"DELETE FROM {fqn} WHERE state_fips = ?", [state])
                    removed += int(n)
            except duckdb.CatalogException:
                continue
        results.append(
            {
                "stateFips": state,
                "state": _FIPS_TO_ABBR.get(state, state),
                "rowsRemoved": removed,
            }
        )
    reclaim_dropped_files(conn)
    return results


def clear_osm_for_version(conn: duckdb.DuckDBPyConnection, dataset_version_id: str) -> dict[str, object]:
    """Resolve a version's states and clear their OSM rows."""
    states = state_fips_for_version(conn, dataset_version_id)
    cleared = clear_osm_states(conn, states)
    return {"datasetVersionId": dataset_version_id, "states": cleared}
