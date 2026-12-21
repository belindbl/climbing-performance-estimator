"""Start the experimental Three.js 3D GPX viewer in a browser.

Usage:
    uv run python tools/open_gpx_3d_exp.py
    uv run python tools/open_gpx_3d_exp.py "data/gpx/Alpe d'Huez.gpx"
"""

from __future__ import annotations

import argparse
import functools
from pathlib import Path
import sys
import urllib.parse

TOOLS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TOOLS_DIR.parent
for _p in (str(REPO_ROOT), str(TOOLS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from _gui_common import (
    NoStoreGuiHandler,
    serve_local_gui,
    try_serve_tile_request,
)


class Gpx3dExpHandler(NoStoreGuiHandler):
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

        if try_serve_tile_request(self, self.path):
            return

        super().do_GET()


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
    handler = functools.partial(Gpx3dExpHandler, repo_root=REPO_ROOT, initial_gpx=initial_gpx)
    query = "?gpx=/api/initial-gpx" if initial_gpx is not None else ""
    serve_local_gui(
        handler,
        repo_root=REPO_ROOT,
        host=args.host,
        preferred_port=args.port,
        url_path=f"/tools/gpx_3d_exp/gpx_3d_exp.html{query}",
        open_browser=not args.no_browser,
    )


if __name__ == "__main__":
    main()
