"""Shared local HTTP server and cached map-tile helpers for browser & 3D dev tools."""

from __future__ import annotations

from collections.abc import Callable, Sequence
import http.server
import json
from pathlib import Path
import re
import socket
import socketserver
import tempfile
import threading
import time
from typing import Any
import urllib.parse
import webbrowser

import requests

TILE_SIZE = 256
TILE_CACHE_DIR = Path(tempfile.gettempdir()) / "cl_perf_tile_cache"
TILE_CACHE_MAX_BYTES = 100 * 1024 * 1024  # 100 MiB
TILE_CACHE_TTL_DAYS = 30.0
USER_AGENT = "cl-perf-dev-visualizer/0.1 (local GPX 3D inspection)"
TILE_ROUTE_RE = re.compile(r"^/api/tiles/(osm|topo|sat|dem)/(\d+)/(\d+)/(\d+)\.png$")

TILE_PROVIDERS: dict[str, dict[str, str | int]] = {
    "osm": {
        "url": "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
        "max_zoom": 17,
        "attribution": "Map data (c) OpenStreetMap contributors",
    },
    "topo": {
        "url": "https://a.tile.opentopomap.org/{z}/{x}/{y}.png",
        "max_zoom": 15,
        "attribution": "Map data (c) OpenStreetMap / OpenTopoMap",
    },
    "sat": {
        "url": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        "max_zoom": 17,
        "attribution": "Imagery (c) Esri World Imagery",
    },
    "dem": {
        "url": "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png",
        "max_zoom": 14,
        "attribution": "Elevation: Mapzen / AWS Open Data Terrarium",
    },
}


def decode_terrarium_rgb(rgb):
    """Decode AWS/Mapzen Terrarium RGB values to elevation in meters.

    Formula: ``(R * 256 + G + B / 256) - 32768``.
    Works with either a 3-tuple of numbers or a NumPy array of shape ``(..., 3)``.
    """
    if isinstance(rgb, (tuple, list)):
        r, g, b = float(rgb[0]), float(rgb[1]), float(rgb[2])
        return (r * 256.0 + g + b / 256.0) - 32768.0
    r = rgb[..., 0].astype(float)
    g = rgb[..., 1].astype(float)
    b = rgb[..., 2].astype(float)
    return (r * 256.0 + g + b / 256.0) - 32768.0

_TILE_SESSION: requests.Session | None = None


def get_tile_session() -> requests.Session:
    """Return a shared keep-alive requests.Session for tile fetches."""
    global _TILE_SESSION
    if _TILE_SESSION is None:
        session = requests.Session()
        session.headers.update({"User-Agent": USER_AGENT})
        _TILE_SESSION = session
    return _TILE_SESSION


def first_available_port(host: str, preferred_port: int, *, search_range: int = 100) -> int:
    """Return the first bindable TCP port starting from ``preferred_port``."""
    for port in range(preferred_port, preferred_port + search_range):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind((host, port))
            except OSError:
                continue
            return port
    raise RuntimeError(
        f"No available port found from {preferred_port} to {preferred_port + search_range - 1}."
    )


def prune_tile_cache(
    cache_dir: Path | None = None,
    *,
    max_bytes: int = TILE_CACHE_MAX_BYTES,
    max_age_days: float = TILE_CACHE_TTL_DAYS,
) -> int:
    """Evict expired or oldest cached map tiles to stay within ``max_bytes``.

    Returns the number of deleted tile files.
    """
    root = cache_dir or TILE_CACHE_DIR
    if not root.exists():
        return 0

    now = time.time()
    max_age_s = max_age_days * 86400.0
    entries: list[tuple[float, int, Path]] = []
    removed = 0

    for path in root.rglob("*.png"):
        try:
            st = path.stat()
        except OSError:
            continue
        if max_age_s > 0 and (now - st.st_mtime) > max_age_s:
            try:
                path.unlink()
                removed += 1
            except OSError:
                pass
        else:
            entries.append((st.st_mtime, st.st_size, path))

    total_bytes = sum(size for _, size, _ in entries)
    if total_bytes > max_bytes:
        entries.sort(key=lambda item: item[0])  # oldest first
        for _, size, path in entries:
            if total_bytes <= max_bytes:
                break
            try:
                path.unlink()
                total_bytes -= size
                removed += 1
            except OSError:
                pass

    return removed


def fetch_cached_tile(
    provider: str,
    z: int,
    x: int,
    y: int,
    *,
    cache_dir: Path | None = None,
    session: requests.Session | None = None,
    timeout_s: float = 15.0,
) -> bytes:
    """Fetch a map tile from disk cache or upstream provider."""
    if provider not in TILE_PROVIDERS:
        raise ValueError(f"Unknown tile provider: {provider!r}")

    root = cache_dir or TILE_CACHE_DIR
    cache_file = root / provider / str(z) / str(x) / f"{y}.png"
    if cache_file.exists():
        return cache_file.read_bytes()

    url = str(TILE_PROVIDERS[provider]["url"]).format(z=z, x=x, y=y)
    http = session or get_tile_session()
    resp = http.get(url, timeout=timeout_s)
    resp.raise_for_status()
    tile_bytes = resp.content
    cache_file.parent.mkdir(parents=True, exist_ok=True)
    cache_file.write_bytes(tile_bytes)
    return tile_bytes


def try_serve_tile_request(
    handler: http.server.BaseHTTPRequestHandler,
    path: str,
    *,
    cache_dir: Path | None = None,
) -> bool:
    """Serve ``/api/tiles/{provider}/{z}/{x}/{y}.png`` if ``path`` matches.

    Returns ``True`` when the request was handled (including error responses),
    or ``False`` if ``path`` is not a tile route.
    """
    parsed_path = urllib.parse.urlsplit(path).path
    match = TILE_ROUTE_RE.match(parsed_path)
    if not match:
        return False

    provider, z_str, x_str, y_str = match.groups()
    try:
        tile_bytes = fetch_cached_tile(
            provider,
            int(z_str),
            int(x_str),
            int(y_str),
            cache_dir=cache_dir,
        )
    except Exception as exc:
        handler.send_error(502, f"Tile fetch failed: {exc}")
        return True

    handler.send_response(200)
    handler.send_header("Content-Type", "image/png")
    handler.send_header("Cache-Control", "public, max-age=86400")
    handler.send_header("Content-Length", str(len(tile_bytes)))
    handler.end_headers()
    handler.wfile.write(tile_bytes)
    return True


class NoStoreGuiHandler(http.server.SimpleHTTPRequestHandler):
    """Base static handler that disables browser caching for local dev assets (excluding tiles)."""

    def end_headers(self) -> None:
        if not self.path.startswith("/api/tiles/"):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8") or "{}")

    def send_json(self, payload: dict[str, Any], *, status: int = 200) -> None:
        encoded = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)


def serve_local_gui(
    handler_factory: Callable[..., http.server.BaseHTTPRequestHandler],
    *,
    repo_root: Path,
    host: str,
    preferred_port: int,
    url_path: str,
    open_browser: bool = True,
    banner_lines: Sequence[Callable[[str], str]] = (),
) -> None:
    """Prune tile cache, bind a local ThreadingTCPServer, open browser, and serve until Ctrl+C."""
    prune_tile_cache()
    port = first_available_port(host, preferred_port)
    url = f"http://{host}:{port}{url_path}"

    with socketserver.ThreadingTCPServer((host, port), handler_factory) as server:
        server.allow_reuse_address = True
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        print(f"Serving {repo_root}")
        print(f"Opening {url}")
        for line_fn in banner_lines:
            print(line_fn(url))
        print("Press Ctrl+C to stop the server.")
        if open_browser:
            webbrowser.open(url)

        try:
            thread.join()
        except KeyboardInterrupt:
            print("\nStopping server.")
            server.shutdown()
