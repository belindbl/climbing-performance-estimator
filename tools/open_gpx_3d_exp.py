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
import socketserver
import sys
import threading
import urllib.parse
import webbrowser

TOOLS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TOOLS_DIR.parent
for _p in (str(REPO_ROOT), str(TOOLS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from _gui_common import (
    fetch_cached_tile,
    first_available_port,
    prune_tile_cache,
)

TILE_ROUTE_RE = re.compile(r"^/api/tiles/(osm|topo|sat)/(\d+)/(\d+)/(\d+)\.png$")


class Gpx3dExpHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, repo_root: Path, initial_gpx: Path | None = None, **kwargs) -> None:
        self.repo_root = repo_root
        self.initial_gpx = initial_gpx
        super().__init__(*args, directory=str(repo_root), **kwargs)

    def end_headers(self) -> None:
        if not self.path.startswith("/api/tiles/"):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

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
        try:
            tile_bytes = fetch_cached_tile(provider, z, x, y)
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

    prune_tile_cache()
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
