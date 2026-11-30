"""Zone helpers: definition keys and boundary geometry."""

from __future__ import annotations

import duckdb
from src.cache import singleflight_lru
from src.dags import boundaries as boundaries_dag
from src.dags import tiger
from src.dags.tiger import GEO_CATALOG, TIGER_SCHEMA
from src.dsl.compile import boundary_key_expr_for
from src.dsl.criteria import CustomFieldDef, FieldCatalog
from src.duckdb import get_connection
from src.models import TableRef
from src.settings import get_settings
from src.tables import PERSON_CATALOG, table_fqn

# Boundary polygons are simplified per feature at load time, so adjacent
# shapes disagree along shared edges by up to the simplification
# tolerance (0.0001°) — a plain union inherits that as slivers and
# hairline cracks, which the renderer's per-zoom re-simplification shows
# as flickering triangles and trapped inner lines. Closing the union
# (dilate+erode at that tolerance) seals them; the trailing simplify
# strips the buffer's corner-rounding micro-vertices.
PERIMETER_CLOSE_TOLERANCE = 0.0001
PERIMETER_SIMPLIFY_TOLERANCE = 0.00001


def flatten_zone_keys(zones: list[tuple[str, list[str]]]) -> tuple[list[str], list[str]]:
    """(zone_id, keys) pairs → parallel arrays for a zone-key unnest join."""
    zone_ids: list[str] = []
    keys: list[str] = []
    for zone_id, zone_keys in zones:
        zone_ids.extend([zone_id] * len(zone_keys))
        keys.extend(zone_keys)
    return zone_ids, keys


def zone_target_counts_sql(persons_fqn: str, key_expr: str, where: str) -> str:
    """Per-zone people and door counts for the conditioned population.
    Binds [zone_ids, keys, *where_params]."""
    return f"""
        WITH zk AS (SELECT unnest(?) AS zone_id, unnest(?) AS key)
        SELECT zk.zone_id, count(*), count(DISTINCT door_i)
        FROM {persons_fqn} JOIN zk ON {key_expr} = zk.key
        {where}
        GROUP BY zk.zone_id
    """


PERIMETER_CACHE_BYTES = 32 * 2**20

# Segment perimeters skip the union past this many keys: a segment that
# wide has no meaningful outline, and the GEOS cost grows to seconds
# (~15s city-wide) with a multi-MB result.
MAX_PERIMETER_KEYS = 1000


def boundary_key_counts(conn: duckdb.DuckDBPyConnection, fqns: dict[str, str]) -> dict[str, int]:
    """Rows per boundary table, by key group; unseeded tables are dropped.
    Key count orders key groups by granularity — finer partitions have
    more keys."""
    counts: dict[str, int] = {}
    for key_group, fqn in fqns.items():
        try:
            row = conn.execute(f"SELECT count(*) FROM {fqn}").fetchone()
        except duckdb.Error:
            continue
        if row is not None:
            counts[key_group] = int(row[0])
    return counts


def ensure_boundary_table(
    conn: duckdb.DuckDBPyConnection,
    *,
    schema: str,
    key_group: str,
    catalog: FieldCatalog,
) -> str:
    """Return the FQN of `{schema}.{key_group}`, building it on demand when
    missing (custom Codes, or manifest Codes on a version imported before
    that field was zoneable). Create-if-missing only — later Appends don't
    rebuild; a new dataset version refreshes them.

    HTTP handlers use a READ_ONLY lake connection, so the build opens a
    short-lived writable connection. Geo reference tables (`zcta_counties`,
    `tabblock`) are only read — they must already exist from a prior import.
    """
    fqn = table_fqn(schema, key_group)
    try:
        conn.execute(f"SELECT 1 FROM {fqn} LIMIT 0")
        return fqn
    except duckdb.Error:
        pass

    if key_group not in catalog.key_groups:
        raise LookupError(f"No boundary table for key_group={key_group!r} in schema={schema!r}.")
    field_key = catalog.key_groups[key_group]
    def_ = catalog.fields.get(field_key)
    # Custom non-Code fields can't be zone keys; refuse before the slow build.
    if isinstance(def_, CustomFieldDef) and def_.kind != "text_multi":
        raise LookupError(f"Key group {key_group!r} is not a Code field.")

    settings = get_settings()
    # Person-catalog CREATE needs a writer; the caller's conn is often READ_ONLY.
    wconn = get_connection(settings, read_only=False)
    try:
        try:
            wconn.execute(f"SELECT 1 FROM {fqn} LIMIT 0")
            return fqn
        except duckdb.Error:
            pass
        _build_code_boundary(wconn, schema=schema, key_group=key_group, catalog=catalog)
    finally:
        wconn.close()
    return fqn


def _build_code_boundary(
    conn: duckdb.DuckDBPyConnection,
    *,
    schema: str,
    key_group: str,
    catalog: FieldCatalog,
) -> None:
    """Union census blocks for a Code key group into `{schema}.{key_group}`.

    Reads geo reference tables already loaded by import; does not create or
    download into `ducklake_geo` (which HTTP paths attach READ_ONLY).
    """
    person_version = conn.sql(f"FROM {PERSON_CATALOG}.current_snapshot()").fetchone()[0]
    geo_version = conn.sql(f"FROM {GEO_CATALOG}.current_snapshot()").fetchone()[0]
    persons = TableRef(catalog=PERSON_CATALOG, schema=schema, table="persons_geocoded", version=person_version)
    zcta = TableRef(catalog=GEO_CATALOG, schema=TIGER_SCHEMA, table="zcta_counties", version=geo_version)
    tabblock = TableRef(catalog=GEO_CATALOG, schema=TIGER_SCHEMA, table="tabblock", version=geo_version)
    try:
        conn.execute(f"SELECT 1 FROM {zcta.fqn} LIMIT 0")
        conn.execute(f"SELECT 1 FROM {tabblock.fqn} LIMIT 0")
    except duckdb.Error as exc:
        raise LookupError("Geo reference data is not loaded; re-import the dataset to seed census blocks.") from exc
    extent = tiger.geo_extent(persons, zcta, conn)
    key_expr = boundary_key_expr_for(catalog, key_group)
    boundaries_dag.boundary_from_blocks(
        persons_geocoded=persons,
        tiger_tabblock_raw=tabblock,
        geo_extent=extent,
        key_group=key_group,
        key_expression=key_expr,
        schema=schema,
        conn=conn,
    )


def boundary_feature_collection(conn: duckdb.DuckDBPyConnection, fqn: str) -> str:
    """GeoJSON FeatureCollection for every polygon in a boundary table.

    After a just-built table, a READ_ONLY shared connection may still be on an
    older DuckLake snapshot — fall back to a fresh writable connection to read.
    """
    try:
        return _feature_collection_json(conn, fqn)
    except duckdb.Error:
        wconn = get_connection(get_settings(), read_only=False)
        try:
            return _feature_collection_json(wconn, fqn)
        finally:
            wconn.close()


def _feature_collection_json(conn: duckdb.DuckDBPyConnection, fqn: str) -> str:
    rows = conn.execute(f"""
        SELECT json_object(
            'type', 'FeatureCollection',
            'features', json_group_array(json_object(
                'type', 'Feature',
                'properties', json_object('key', key, 'name', name),
                'geometry', ST_AsGeoJSON(geom)::JSON
            ))
        )
        FROM {fqn}
    """).fetchone()
    return rows[0] if rows else '{"type":"FeatureCollection","features":[]}'


@singleflight_lru(
    PERIMETER_CACHE_BYTES,
    sizeof=lambda v: len(v) if v else 1,
    key=lambda conn, boundary_fqn, keys: (boundary_fqn, keys),
)
def zone_perimeter_geojson(conn: duckdb.DuckDBPyConnection, boundary_fqn: str, keys: tuple[str, ...]) -> str | None:
    """One zone's sealed perimeter as a GeoJSON string, memoized. The
    result is pure in (boundary table, key set) — the FQN's schema
    carries the dataset version — so entries never go stale. Callers
    pass keys sorted so equal sets share an entry."""
    row = conn.execute(perimeter_union_sql(boundary_fqn), [list(keys)]).fetchone()
    return row[0] if row is not None else None


def perimeter_union_sql(boundary_fqn: str) -> str:
    """One sealed perimeter over a zone's boundary keys, as GeoJSON.
    Binds [keys]."""
    return f"""
        SELECT ST_AsGeoJSON(
            ST_SimplifyPreserveTopology(
                ST_Buffer(
                    ST_Buffer(ST_Union_Agg(ST_MakeValid(geom)), {PERIMETER_CLOSE_TOLERANCE}),
                    -{PERIMETER_CLOSE_TOLERANCE}
                ),
                {PERIMETER_SIMPLIFY_TOLERANCE}
            )
        )
        FROM {boundary_fqn} WHERE key IN (SELECT unnest(?))
    """
