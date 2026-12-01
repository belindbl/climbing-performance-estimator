from __future__ import annotations

import gzip
import io
import os
from pathlib import Path
import sys
import time

from climbing_performance.gpx import parse_gpx

TOOLS_DIR = Path(__file__).resolve().parents[1] / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from _gui_common import TILE_ROUTE_RE, prune_tile_cache, try_serve_tile_request


SAMPLE_GPX = """<?xml version="1.0" encoding="utf-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>Sample Climb</name>
    <trkseg>
      <trkpt lat="45.0650" lon="6.0400"><ele>725.0</ele><time>2025-07-01T10:00:00Z</time></trkpt>
      <trkpt lat="45.0660" lon="6.0410"><ele>740.0</ele><time>2025-07-01T10:00:30Z</time></trkpt>
      <trkpt lat="45.0670" lon="6.0420"><ele>755.0</ele><time>2025-07-01T10:01:00Z</time></trkpt>
    </trkseg>
  </trk>
</gpx>
"""


def test_parse_gpx_supports_gzip(tmp_path: Path) -> None:
    plain_path = tmp_path / "sample.gpx"
    gz_path = tmp_path / "sample.gpx.gz"
    plain_path.write_text(SAMPLE_GPX, encoding="utf-8")
    with gzip.open(gz_path, "wb") as handle:
        handle.write(SAMPLE_GPX.encode("utf-8"))

    plain_route = parse_gpx(plain_path)
    gz_route = parse_gpx(gz_path)

    assert gz_route.name == plain_route.name == "Sample Climb"
    assert len(gz_route.points) == len(plain_route.points) == 3
    assert gz_route.distance_m == plain_route.distance_m
    assert gz_route.point_distances_m == plain_route.point_distances_m


def test_gpx_route_caches_point_distances(tmp_path: Path) -> None:
    gpx_path = tmp_path / "cached.gpx"
    gpx_path.write_text(SAMPLE_GPX, encoding="utf-8")
    route = parse_gpx(gpx_path)

    first = route.point_distances_m
    second = route.point_distances_m
    assert first is second
    assert len(first) == 3
    assert first[0] == 0.0
    assert first[-1] == route.distance_m


def test_prune_tile_cache_evicts_expired_and_over_budget(tmp_path: Path) -> None:
    tile_dir = tmp_path / "osm" / "14" / "100"
    tile_dir.mkdir(parents=True)

    expired = tile_dir / "1.png"
    oldest = tile_dir / "2.png"
    newest = tile_dir / "3.png"

    expired.write_bytes(b"a" * 50)
    oldest.write_bytes(b"b" * 100)
    newest.write_bytes(b"c" * 100)

    now = time.time()
    os.utime(expired, (now - 40 * 86400, now - 40 * 86400))
    os.utime(oldest, (now - 60, now - 60))
    os.utime(newest, (now, now))

    removed = prune_tile_cache(tmp_path, max_bytes=120, max_age_days=30.0)
    assert removed == 2
    assert not expired.exists()
    assert not oldest.exists()
    assert newest.exists()


class _FakeHandler:
    def __init__(self) -> None:
        self.status: int | None = None
        self.headers: dict[str, str] = {}
        self.errors: list[tuple[int, str]] = []
        self.wfile = io.BytesIO()

    def send_response(self, status: int) -> None:
        self.status = status

    def send_header(self, key: str, value: str) -> None:
        self.headers[key] = value

    def end_headers(self) -> None:
        pass

    def send_error(self, code: int, message: str = "") -> None:
        self.errors.append((code, message))


def test_tile_route_regex_and_try_serve_tile_request(tmp_path: Path) -> None:
    assert TILE_ROUTE_RE.match("/api/tiles/osm/14/8420/5875.png")
    assert TILE_ROUTE_RE.match("/api/tiles/topo/12/100/200.png")
    assert TILE_ROUTE_RE.match("/api/tiles/sat/15/1/2.png")
    assert TILE_ROUTE_RE.match("/api/tiles/dem/13/4240/2940.png")
    assert not TILE_ROUTE_RE.match("/api/tiles/invalid/14/1/2.png")
    assert not TILE_ROUTE_RE.match("/api/routes/hydrate")

    tile_path = tmp_path / "osm" / "14" / "8420" / "5875.png"
    tile_path.parent.mkdir(parents=True)
    png_stub = b"\x89PNG\r\n\x1a\nstub"
    tile_path.write_bytes(png_stub)

    handler = _FakeHandler()
    handled = try_serve_tile_request(
        handler,  # type: ignore[arg-type]
        "/api/tiles/osm/14/8420/5875.png?v=1",
        cache_dir=tmp_path,
    )
    assert handled is True
    assert handler.status == 200
    assert handler.headers["Content-Type"] == "image/png"
    assert handler.headers["Content-Length"] == str(len(png_stub))
    assert handler.wfile.getvalue() == png_stub

    other_handler = _FakeHandler()
    assert try_serve_tile_request(other_handler, "/api/scenarios/active", cache_dir=tmp_path) is False  # type: ignore[arg-type]
    assert other_handler.status is None


def test_decode_terrarium_rgb() -> None:
    import numpy as np
    import pytest
    from _gui_common import TILE_PROVIDERS, decode_terrarium_rgb

    assert "dem" in TILE_PROVIDERS
    # Sea level: (128 * 256 + 0 + 0) - 32768 == 0.0 m
    assert decode_terrarium_rgb((128, 0, 0)) == pytest.approx(0.0)
    # 1960.5 m: 32768 + 1960.5 = 34728.5 -> R=135, G=168, B=128
    assert decode_terrarium_rgb((135, 168, 128)) == pytest.approx(1960.5)
    # Below sea level (-100 m): 32668 -> R=127, G=156, B=0
    assert decode_terrarium_rgb((127, 156, 0)) == pytest.approx(-100.0)

    arr = np.array([[[128, 0, 0], [135, 168, 128]]], dtype=np.uint8)
    decoded = decode_terrarium_rgb(arr)
    assert decoded.shape == (1, 2)
    assert np.allclose(decoded, [[0.0, 1960.5]])
