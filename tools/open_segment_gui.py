from __future__ import annotations

import argparse
import functools
import json
from pathlib import Path
import socketserver
import sys
import threading
import webbrowser

TOOLS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TOOLS_DIR.parent
for _p in (str(REPO_ROOT), str(TOOLS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from _gui_common import (
    NoStoreGuiHandler,
    first_available_port,
    prune_tile_cache,
    try_serve_tile_request,
)
from climbing_performance.gpx_compare import (
    compare_segment_payload,
    comparison_load_payload,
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

    repo_root = REPO_ROOT
    prune_tile_cache()
    port = first_available_port(args.host, args.port)
    handler = functools.partial(SegmentGuiHandler, repo_root=repo_root)

    with socketserver.ThreadingTCPServer((args.host, port), handler) as server:
        server.allow_reuse_address = True
        url = f"http://{args.host}:{port}/tools/segment_gui/segment_gui.html"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        print(f"Serving {repo_root}")
        print(f"Opening {url}")
        print("Press Ctrl+C to stop the server.")
        webbrowser.open(url)

        try:
            thread.join()
        except KeyboardInterrupt:
            print("\nStopping server.")
            server.shutdown()


class SegmentGuiHandler(NoStoreGuiHandler):
    def __init__(self, *args, repo_root: Path, **kwargs) -> None:
        self.repo_root = repo_root
        super().__init__(*args, directory=str(repo_root), **kwargs)

    def do_GET(self) -> None:
        if try_serve_tile_request(self, self.path):
            return

        if self.path == "/api/scenarios/active":
            if not ACTIVE_SCENARIO_PATH.exists():
                self._send_json({"error": "No active scenario saved yet."}, status=404)
                return

            try:
                payload = json.loads(ACTIVE_SCENARIO_PATH.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                self._send_json({"error": str(exc)}, status=502)
                return

            self._send_json(payload)
            return

        super().do_GET()

    def do_POST(self) -> None:
        if self.path == "/api/routes/hydrate":
            try:
                request_payload = self._read_json_body()
                response_payload = hydrate_route_payload(request_payload, self.repo_root)
            except (json.JSONDecodeError, TypeError, ValueError) as exc:
                self._send_json({"error": str(exc)}, status=400)
                return
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=502)
                return

            self._send_json(response_payload)
            return

        if self.path == "/api/compare/load":
            try:
                request_payload = self._read_json_body()
                response_payload = comparison_load_payload(request_payload)
            except (json.JSONDecodeError, TypeError, ValueError, OSError) as exc:
                self._send_json({"error": str(exc)}, status=400)
                return
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=502)
                return

            self._send_json(response_payload)
            return

        if self.path == "/api/compare/segment":
            try:
                request_payload = self._read_json_body()
                response_payload = compare_segment_payload(request_payload)
            except (json.JSONDecodeError, TypeError, ValueError, OSError) as exc:
                self._send_json({"error": str(exc)}, status=400)
                return
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=502)
                return

            self._send_json(response_payload)
            return

        if self.path == "/api/scenarios/active":
            try:
                request_payload = self._read_json_body()
                ACTIVE_SCENARIO_PATH.parent.mkdir(parents=True, exist_ok=True)
                ACTIVE_SCENARIO_PATH.write_text(
                    json.dumps(request_payload, indent=2, sort_keys=True),
                    encoding="utf-8",
                )
            except (json.JSONDecodeError, TypeError, ValueError, OSError) as exc:
                self._send_json({"error": str(exc)}, status=400)
                return

            self._send_json({"status": "saved", "path": str(ACTIVE_SCENARIO_PATH)})
            return

        self.send_error(404, "Not Found")

    def _read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        raw_body = self.rfile.read(length).decode("utf-8")
        return json.loads(raw_body or "{}")

    def _send_json(self, payload: dict, *, status: int = 200) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    main()
