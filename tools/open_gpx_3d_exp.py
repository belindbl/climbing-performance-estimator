"""Start the experimental Three.js 3D GPX viewer in a browser.

Usage:
    uv run python tools/open_gpx_3d_exp.py
    uv run python tools/open_gpx_3d_exp.py "data/gpx/Alpe d'Huez.gpx"
"""

from __future__ import annotations

import argparse
import functools
import http.server
from pathlib import Path
import re
import socket
import socketserver
import tempfile
import threading
import urllib.parse
import webbrowser

import requests

REPO_ROOT = Path(__file__).resolve().parents[1]
TILE_CACHE_DIR = Path(tempfile.gettempdir()) / "cl_perf_tile_cache"
USER_AGENT = "cl-perf-dev-visualizer/0.1 (local GPX 3D inspection)"

TILE_PROVIDERS: dict[str, str] = {
    "osm": "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    "topo": "https://a.tile.opentopomap.org/{z}/{x}/{y}.png",
    "sat": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
}

TILE_ROUTE_RE = re.compile(r"^/api/tiles/(osm|topo|sat)/(\d+)/(\d+)/(\d+)\.png$")


def first_available_port(host: str, preferred_port: int) -> int:
    for port in range(preferred_port, preferred_port + 100):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind((host, port))
            except OSError:
                continue
            return port
    raise RuntimeError(f"No available port found from {preferred_port} to {preferred_port + 99}.")


class Gpx3dExpHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, repo_root: Path, initial_gpx: Path | None = None, **kwargs) -> None:
        self.repo_root = repo_root
        self.initial_gpx = initial_gpx
        super().__init__(*args, directory=str(repo_root), **kwargs)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/api/initial-gpx" and self.initial_gpx is not None:
            try:
                data = self.initial_gpx.read_bytes()
            except OSError as exc:
                self.send_error(404, str(exc))
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/gpx+xml; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        match = TILE_ROUTE_RE.match(parsed.path)
        if match:
            provider, z_str, x_str, y_str = match.groups()
            self._serve_tile(provider, int(z_str), int(x_str), int(y_str))
            return

        super().do_GET()

    def _serve_tile(self, provider: str, z: int, x: int, y: int) -> None:
        cache_file = TILE_CACHE_DIR / provider / str(z) / str(x) / f"{y}.png"
        try:
            if cache_file.exists():
                tile_bytes = cache_file.read_bytes()
            else:
                url = TILE_PROVIDERS[provider].format(z=z, x=x, y=y)
                resp = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=15)
                resp.raise_for_status()
                tile_bytes = resp.content
                cache_file.parent.mkdir(parents=True, exist_ok=True)
                cache_file.write_bytes(tile_bytes)
        except Exception as exc:
            self.send_error(502, f"Tile fetch failed: {exc}")
            return

        self.send_response(200)
        self.send_header("Content-Type", "image/png")
        self.send_header("Cache-Control", "public, max-age=86400")
        self.send_header("Content-Length", str(len(tile_bytes)))
        self.end_headers()
        self.wfile.write(tile_bytes)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Start the experimental Three.js 3D GPX viewer and open it in a browser."
    )
    parser.add_argument("gpx", nargs="?", type=Path, default=None, help="Optional initial .gpx file to load")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8770)
    parser.add_argument("--no-browser", action="store_true", help="Do not automatically open a browser tab")
    args = parser.parse_args()

    initial_gpx = args.gpx.resolve() if args.gpx is not None else None
    port = first_available_port(args.host, args.port)
    handler = functools.partial(Gpx3dExpHandler, repo_root=REPO_ROOT, initial_gpx=initial_gpx)

    with socketserver.ThreadingTCPServer((args.host, port), handler) as server:
        server.allow_reuse_address = True
        query = "?gpx=/api/initial-gpx" if initial_gpx is not None else ""
        url = f"http://{args.host}:{port}/tools/gpx_3d_exp/gpx_3d_exp.html{query}"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        print(f"Serving {REPO_ROOT}")
        print(f"Opening {url}")
        print("Press Ctrl+C to stop the server.")
        if not args.no_browser:
            webbrowser.open(url)

        try:
            thread.join()
        except KeyboardInterrupt:
            print("\nStopping server.")
            server.shutdown()


if __name__ == "__main__":
    main()
