"""Clearing per-state OSM rows for a snapshot rebuild."""

from __future__ import annotations

import src.osm_clear as osm_clear
from src.osm_clear import clear_osm_states, state_fips_for_version
from src.tables import ensure_schema, table_fqn


def test_clear_osm_states_deletes_only_requested_state(dual_conn) -> None:
    conn = dual_conn
    conn.execute("CREATE SCHEMA IF NOT EXISTS ducklake_geo.osm")
    for table in ("buildings_polygons", "addresses", "landuse_residential", "addresses_keyed"):
        conn.execute(f"""
            CREATE TABLE ducklake_geo.osm.{table} AS
            SELECT * FROM (VALUES ('13'), ('36')) t(state_fips)
        """)

    cleared = clear_osm_states(conn, ["13"])
    assert cleared == [{"stateFips": "13", "state": "GA", "rowsRemoved": 4}]
    for table in ("buildings_polygons", "addresses", "landuse_residential", "addresses_keyed"):
        rows = conn.execute(f"SELECT state_fips FROM ducklake_geo.osm.{table} ORDER BY 1").fetchall()
        assert rows == [("36",)]


def test_state_fips_for_version_reads_geocoded_people(dual_conn, monkeypatch) -> None:
    conn = dual_conn
    ensure_schema(conn, "ds_v1")
    conn.execute(f"""
        CREATE TABLE {table_fqn("ds_v1", "persons_geocoded")} AS
        SELECT * FROM (VALUES ('GA'), ('ga'), ('NY')) t(state)
    """)
    monkeypatch.setattr(
        osm_clear,
        "resolve_version_by_id",
        lambda _conn, _id: type("V", (), {"schema": "ds_v1"})(),
    )
    assert state_fips_for_version(conn, "00000000-0000-0000-0000-000000000001") == ["13", "36"]
