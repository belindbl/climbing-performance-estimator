from __future__ import annotations

import argparse
import functools
import json
from pathlib import Path
import sys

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
from climbing_performance.route_hydration import hydrate_route_payload


ACTIVE_SCENARIO_PATH = REPO_ROOT / "data" / "cache" / "active_segment_scenario.json"


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Start the segment GUI server and open it in a browser."
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()

    handler = functools.partial(SegmentGuiHandler, repo_root=REPO_ROOT)
    serve_local_gui(
        handler,
        repo_root=REPO_ROOT,
        host=args.host,
        preferred_port=args.port,
        url_path="/tools/segment_gui/segment_gui.html",
    )


class SegmentGuiHandler(NoStoreGuiHandler):
    def __init__(self, *args, repo_root: Path, **kwargs) -> None:
        self.repo_root = repo_root
        super().__init__(*args, directory=str(repo_root), **kwargs)

    def do_GET(self) -> None:
        if try_serve_tile_request(self, self.path):
            return

        if self.path == "/api/scenarios/active":
            if not ACTIVE_SCENARIO_PATH.exists():
                self.send_json({"error": "No active scenario saved yet."}, status=404)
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
        if self.path == "/api/routes/hydrate":
            try:
                request_payload = self.read_json_body()
                response_payload = hydrate_route_payload(request_payload, self.repo_root)
            except (json.JSONDecodeError, TypeError, ValueError) as exc:
                self.send_json({"error": str(exc)}, status=400)
                return
            except Exception as exc:
                self.send_json({"error": str(exc)}, status=502)
                return

            self.send_json(response_payload)
            return

        if self.path == "/api/scenarios/active":
            try:
                request_payload = self.read_json_body()
                ACTIVE_SCENARIO_PATH.parent.mkdir(parents=True, exist_ok=True)
                ACTIVE_SCENARIO_PATH.write_text(
                    json.dumps(request_payload, indent=2, sort_keys=True),
                    encoding="utf-8",
                )
            except (json.JSONDecodeError, TypeError, ValueError, OSError) as exc:
                self.send_json({"error": str(exc)}, status=400)
                return

            self.send_json({"status": "saved", "path": str(ACTIVE_SCENARIO_PATH)})
            return

        self.send_error(404, "Not Found")


if __name__ == "__main__":
    main()
