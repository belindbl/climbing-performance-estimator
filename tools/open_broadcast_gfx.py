"""Launch the cl-perf Broadcast Graphics Studio & OBS HTML5 Overlay server."""

from __future__ import annotations

import argparse
import functools
import json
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
from climbing_performance.gpx import parse_gpx
from climbing_performance.route_hydration import (
    hydrate_route_payload,
    hydrated_payload,
    weather_for_uploaded_route,
)

ACTIVE_SCENARIO_PATH = REPO_ROOT / "data" / "cache" / "active_segment_scenario.json"

PRESET_FILES: dict[str, tuple[str, str]] = {
    "la-redoute": ("data/gpx/la_redoute.gpx", "Côte de la Redoute"),
    "alpe-dhuez-2026": ("data/gpx/20260724_Alpe_d'Huez_TDF_19_Pogacar.gpx", "Alpe d'Huez"),
}


def load_preset_payload(preset_id: str, repo_root: Path) -> dict:
    if preset_id == "la-redoute":
        return hydrate_route_payload({"route_id": "la-redoute"}, repo_root)
    if preset_id not in PRESET_FILES:
        raise ValueError(f"Unknown broadcast preset: {preset_id!r}")
    rel_path, display_name = PRESET_FILES[preset_id]
    gpx_path = repo_root / rel_path
    if not gpx_path.exists():
        raise FileNotFoundError(f"Preset GPX not found: {gpx_path}")
    route = parse_gpx(gpx_path)
    weather = weather_for_uploaded_route(route, repo_root)
    return hydrated_payload(route, weather_payload=weather, fallback_name=display_name)


class BroadcastGfxHandler(NoStoreGuiHandler):
    def __init__(self, *args, repo_root: Path, **kwargs) -> None:
        self.repo_root = repo_root
        super().__init__(*args, directory=str(repo_root), **kwargs)

    def do_GET(self) -> None:
        if try_serve_tile_request(self, self.path):
            return

        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path == "/api/broadcast/presets":
            self.send_json({"presets": list(PRESET_FILES.keys())})
            return

        if path.startswith("/api/broadcast/presets/"):
            preset_id = urllib.parse.unquote(path.removeprefix("/api/broadcast/presets/"))
            try:
                payload = load_preset_payload(preset_id, self.repo_root)
            except (ValueError, FileNotFoundError) as exc:
                self.send_json({"error": str(exc)}, status=404)
                return
            except Exception as exc:
                self.send_json({"error": str(exc)}, status=502)
                return
            self.send_json(payload)
            return

        if path == "/api/scenarios/active":
            if not ACTIVE_SCENARIO_PATH.exists():
                self.send_json({"error": "No active Segment GUI scenario saved yet."}, status=404)
                return
            try:
                payload = json.loads(ACTIVE_SCENARIO_PATH.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                self.send_json({"error": str(exc)}, status=502)
                return
            self.send_json(payload)
            return

        super().do_GET()

    def do_POST(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/api/routes/hydrate":
            try:
                body = self.read_json_body()
                payload = hydrate_route_payload(body, self.repo_root)
            except (json.JSONDecodeError, TypeError, ValueError) as exc:
                self.send_json({"error": str(exc)}, status=400)
                return
            except Exception as exc:
                self.send_json({"error": str(exc)}, status=502)
                return
            self.send_json(payload)
            return
        self.send_json({"error": f"Unknown endpoint: {parsed.path}"}, status=404)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Start the Broadcast Graphics Studio & OBS HTML5 Overlay server."
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8767)
    parser.add_argument("--no-browser", action="store_true", help="Do not open a browser window automatically.")
    args = parser.parse_args()

    handler = functools.partial(BroadcastGfxHandler, repo_root=REPO_ROOT)
    serve_local_gui(
        handler,
        repo_root=REPO_ROOT,
        host=args.host,
        preferred_port=args.port,
        url_path="/tools/broadcast_gfx/broadcast_gfx.html",
        open_browser=not args.no_browser,
        banner_lines=(
            lambda url: f"OBS 1920x1080 Browser Source URL:    {url}?obs=1&bg=transparent&preset=la-redoute&autoplay=1",
        ),
    )


if __name__ == "__main__":
    main()
