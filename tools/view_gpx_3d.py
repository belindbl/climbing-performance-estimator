"""Standalone PyVista 3D GPX visualizer & cropper with OSM / Topo / Satellite basemap tiles.

Usage:
    uv run --group dev python tools/view_gpx_3d.py "data/gpx/Alpe d'Huez.gpx"
    uv run --group dev python tools/view_gpx_3d.py "data/gpx/Alpe d'Huez.gpx" --basemap sat
    uv run --group dev python tools/view_gpx_3d.py "data/gpx/Alpe d'Huez.gpx" --type curtain
    uv run --group dev python tools/view_gpx_3d.py "data/gpx/Alpe d'Huez.gpx" --basemap none

Controls:
    Left-drag          Pan horizontally in X/Y (ground plane)
    Middle/Right-drag  Look around (viewing angle centered on camera position)
    Scroll             Move forward/backward along viewing ray (camera-local Z)
    Shift+Scroll       Raise/lower camera altitude (world Z)
    Bottom slider      Drag green (start) and red (end) handles to crop
    M                  Toggle basemap visibility
    E                  Export the currently cropped segment as a .gpx file
    N / R              North-up oblique view (reset)
    T                  Top-down map view (North up)
    F                  Flip camera 180° around the route
    Q                  Close window
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import timezone
from io import BytesIO
import math
from pathlib import Path
import sys
import tempfile
import xml.etree.ElementTree as ET

import numpy as np
from PIL import Image
import requests

TOOLS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TOOLS_DIR.parent
for _p in (str(REPO_ROOT), str(TOOLS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from _gui_common import (
    TILE_PROVIDERS as BASEMAP_PROVIDERS,
    TILE_SIZE,
    USER_AGENT,
    decode_terrarium_rgb,
    fetch_cached_tile,
    get_tile_session,
    prune_tile_cache,
)
from climbing_performance.gpx import GPXRoute, TrackPoint, parse_gpx

EARTH_RADIUS_M = 6_371_008.8
GPX_NS = "http://www.topografix.com/GPX/1/1"

DEFAULT_Z_SCALE = 1.0
DEFAULT_ROAD_WIDTH_M = 8.0
DEFAULT_RIBBON_DEPTH_M = 0.2
DEFAULT_RENDER_TYPE = "combined"
RENDER_TYPES = ("combined", "ribbon", "curtain")
DEFAULT_COLOR_BY = "gradient"
COLOR_MODES = ("gradient", "elev")
DEFAULT_GRADE_STEP_M = 100.0
MAX_PITCH_RAD = math.radians(89.0)
LOOK_RAD_PER_PX = 0.0045


class FreeLookCameraController:
    """Camera-centered free-look + horizontal X/Y pan + Z scroll controller (ENU: +X East, +Y North, +Z Up)."""

    def __init__(self, *, scene_span: float, focus_z: float) -> None:
        self.pos = np.array([0.0, -scene_span, focus_z + scene_span], dtype=float)
        self.yaw = 0.0  # 0 = North (+Y), +pi/2 = East (+X)
        self.pitch = -0.65  # < 0 looks down toward terrain
        self.scene_span = max(float(scene_span), 100.0)
        self.focus_z = float(focus_z)

    def forward(self) -> np.ndarray:
        cp = math.cos(self.pitch)
        return np.array(
            [
                math.sin(self.yaw) * cp,
                math.cos(self.yaw) * cp,
                math.sin(self.pitch),
            ],
            dtype=float,
        )

    def set_look_at(self, pos: tuple[float, float, float], target: tuple[float, float, float]) -> None:
        self.pos = np.array(pos, dtype=float)
        diff = np.array(target, dtype=float) - self.pos
        dist = float(np.linalg.norm(diff))
        if dist > 1e-6:
            d = diff / dist
            self.pitch = max(-MAX_PITCH_RAD, min(MAX_PITCH_RAD, math.asin(max(-1.0, min(1.0, float(d[2]))))))
            horiz = math.hypot(float(d[0]), float(d[1]))
            if horiz > 1e-6:
                self.yaw = math.atan2(float(d[0]), float(d[1]))

    def pan_xy(self, dx_px: float, dy_vtk_px: float, viewport_height: float, fov_deg: float = 30.0) -> None:
        """Pan horizontally in X/Y (East/North), keeping world Z altitude unchanged."""
        h = max(float(viewport_height), 1.0)
        ref_dist = max(abs(float(self.pos[2]) - self.focus_z), self.scene_span * 0.06, 20.0)
        meters_per_px = (2.0 * ref_dist * math.tan(math.radians(fov_deg) * 0.5)) / h
        cos_y = math.cos(self.yaw)
        sin_y = math.sin(self.yaw)
        # VTK y increases upward: dragging down (dy_vtk < 0) pulls map toward user -> camera moves forward
        move_right = -dx_px * meters_per_px
        move_fwd = -dy_vtk_px * meters_per_px
        self.pos[0] += cos_y * move_right + sin_y * move_fwd
        self.pos[1] += -sin_y * move_right + cos_y * move_fwd

    def look(self, dx_px: float, dy_vtk_px: float) -> None:
        """Rotate viewing angle around the camera's own position (world-Up locked)."""
        self.yaw -= dx_px * LOOK_RAD_PER_PX
        self.pitch = max(-MAX_PITCH_RAD, min(MAX_PITCH_RAD, self.pitch - dy_vtk_px * LOOK_RAD_PER_PX))

    def scroll(self, direction: float, *, shift: bool = False) -> None:
        """Scroll wheel: camera-local Z (forward/back) or world Z altitude when Shift is held."""
        ref_dist = max(abs(float(self.pos[2]) - self.focus_z), self.scene_span * 0.03, 10.0)
        step = direction * ref_dist * 0.14
        if shift:
            self.pos[2] += step
        else:
            self.pos += self.forward() * step

    def apply_to_plotter(self, plotter) -> None:
        fwd = self.forward()
        focal_dist = max(self.scene_span * 0.5, 50.0)
        focal = self.pos + fwd * focal_dist
        plotter.camera.position = tuple(float(v) for v in self.pos)
        plotter.camera.focal_point = tuple(float(v) for v in focal)
        plotter.camera.up = (0.0, 0.0, 1.0)
        plotter.renderer.ResetCameraClippingRange()
        plotter.render()


@dataclass(frozen=True)
class ENUTrack:
    """GPX points projected into local East-North-Up meters."""

    east_m: np.ndarray
    north_m: np.ndarray
    up_m: np.ndarray
    elevation_m: np.ndarray
    distance_km: np.ndarray
    has_elevation: bool
    center_lat: float
    center_lon: float
    min_elevation_m: float
    max_elevation_m: float


def project_route_to_enu(route: GPXRoute, *, z_scale: float = 1.0) -> ENUTrack:
    """Project a parsed GPXRoute into local tangent-plane ENU coordinates."""
    if not route.points:
        raise ValueError("GPX route contains no track points.")

    lats = np.array([p.latitude for p in route.points], dtype=float)
    lons = np.array([p.longitude for p in route.points], dtype=float)

    raw_elevations = [p.elevation_m for p in route.points]
    valid_elevations = [e for e in raw_elevations if e is not None]
    has_elevation = len(valid_elevations) > 0
    if has_elevation:
        min_ele = min(valid_elevations)
        max_ele = max(valid_elevations)
        elevations = np.array(
            [e if e is not None else min_ele for e in raw_elevations],
            dtype=float,
        )
    else:
        min_ele = 0.0
        max_ele = 0.0
        elevations = np.zeros(len(route.points), dtype=float)

    center_lat = 0.5 * (float(lats.min()) + float(lats.max()))
    center_lon = 0.5 * (float(lons.min()) + float(lons.max()))
    cos_lat = math.cos(math.radians(center_lat))

    east_m = np.radians(lons - center_lon) * EARTH_RADIUS_M * cos_lat
    north_m = np.radians(lats - center_lat) * EARTH_RADIUS_M
    up_m = (elevations - min_ele) * z_scale
    distance_km = np.array([p.distance_m / 1000.0 for p in route.points], dtype=float)

    return ENUTrack(
        east_m=east_m,
        north_m=north_m,
        up_m=up_m,
        elevation_m=elevations,
        distance_km=distance_km,
        has_elevation=has_elevation,
        center_lat=center_lat,
        center_lon=center_lon,
        min_elevation_m=min_ele,
        max_elevation_m=max_ele,
    )


def select_cropped_indices(
    distance_km: np.ndarray,
    start_km: float,
    end_km: float,
) -> np.ndarray:
    """Return sorted point indices within [start_km, end_km] (at least 2 points)."""
    if len(distance_km) < 2:
        return np.arange(len(distance_km), dtype=int)

    lo = max(0.0, min(start_km, end_km))
    hi = min(float(distance_km[-1]), max(start_km, end_km))
    idx = np.flatnonzero((distance_km >= lo) & (distance_km <= hi))
    if len(idx) < 2:
        nearest = int(np.argmin(np.abs(distance_km - lo)))
        i0 = max(0, min(nearest, len(distance_km) - 2))
        idx = np.array([i0, i0 + 1], dtype=int)
    return idx


def compute_binned_gradients(
    distance_m: np.ndarray,
    elevation_m: np.ndarray,
    *,
    step_m: float = DEFAULT_GRADE_STEP_M,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute route gradient (%) in fixed distance bins (default 100 m)."""
    if len(distance_m) < 2:
        zeros = np.zeros(len(distance_m), dtype=float)
        return np.zeros(1, dtype=float), zeros

    total_m = float(distance_m[-1])
    if total_m <= 1e-6:
        return np.zeros(1, dtype=float), np.zeros(len(distance_m), dtype=float)

    n_full = int(total_m // step_m)
    edges = [k * step_m for k in range(n_full + 1)]
    if total_m - edges[-1] > 1.0 or len(edges) < 2:
        edges.append(total_m)
    edges_arr = np.asarray(edges, dtype=float)
    edge_elevs = np.interp(edges_arr, distance_m, elevation_m)
    d_dist = np.diff(edges_arr)
    d_elev = np.diff(edge_elevs)
    bin_grades = np.where(d_dist > 1e-6, (d_elev / d_dist) * 100.0, 0.0)

    bin_idx = np.clip(
        np.floor(distance_m / step_m).astype(int),
        0,
        len(bin_grades) - 1,
    )
    return bin_grades, bin_grades[bin_idx]


def export_cropped_gpx(
    route: GPXRoute,
    output_path: str | Path,
    *,
    start_km: float,
    end_km: float,
    name: str | None = None,
) -> tuple[Path, int]:
    """Write the cropped portion of ``route`` (between start_km and end_km) to a GPX 1.1 file."""
    distance_km = np.array([p.distance_m / 1000.0 for p in route.points], dtype=float)
    idx = select_cropped_indices(distance_km, start_km, end_km)
    cropped_points: list[TrackPoint] = [route.points[int(i)] for i in idx]

    lo = max(0.0, min(start_km, end_km))
    hi = min(float(distance_km[-1]), max(start_km, end_km))
    track_name = name or f"{route.name or 'Route'} ({lo:.2f}-{hi:.2f} km)"

    ET.register_namespace("", GPX_NS)
    gpx_el = ET.Element(
        f"{{{GPX_NS}}}gpx",
        attrib={"version": "1.1", "creator": "cl-perf view_gpx_3d"},
    )
    trk_el = ET.SubElement(gpx_el, f"{{{GPX_NS}}}trk")
    name_el = ET.SubElement(trk_el, f"{{{GPX_NS}}}name")
    name_el.text = track_name
    trkseg_el = ET.SubElement(trk_el, f"{{{GPX_NS}}}trkseg")

    for pt in cropped_points:
        trkpt_el = ET.SubElement(
            trkseg_el,
            f"{{{GPX_NS}}}trkpt",
            attrib={"lat": f"{pt.latitude:.7f}", "lon": f"{pt.longitude:.7f}"},
        )
        if pt.elevation_m is not None:
            ele_el = ET.SubElement(trkpt_el, f"{{{GPX_NS}}}ele")
            ele_el.text = f"{pt.elevation_m:.2f}"
        if pt.time is not None:
            time_el = ET.SubElement(trkpt_el, f"{{{GPX_NS}}}time")
            ts = pt.time
            if ts.tzinfo is not None:
                ts = ts.astimezone(timezone.utc)
                time_el.text = ts.strftime("%Y-%m-%dT%H:%M:%SZ")
            else:
                time_el.text = ts.strftime("%Y-%m-%dT%H:%M:%S")

    tree = ET.ElementTree(gpx_el)
    ET.indent(tree, space="  ")

    dest = Path(output_path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tree.write(dest, encoding="utf-8", xml_declaration=True)
    return dest, len(cropped_points)


def default_export_path(source_gpx: Path, start_km: float, end_km: float) -> Path:
    lo = min(start_km, end_km)
    hi = max(start_km, end_km)
    return source_gpx.with_name(f"{source_gpx.stem}_crop_{lo:.2f}-{hi:.2f}km.gpx")


def _dedupe_points(
    points_xyz: np.ndarray,
    *arrays: np.ndarray | None,
) -> tuple[np.ndarray, ...]:
    if len(points_xyz) > 2:
        step_dist = np.linalg.norm(np.diff(points_xyz, axis=0), axis=1)
        keep = np.concatenate(([True], step_dist > 1e-6))
        if int(keep.sum()) >= 2:
            points_xyz = points_xyz[keep]
            arrays = tuple(a[keep] if a is not None else None for a in arrays)
    return (points_xyz, *arrays)


def _build_polyline(
    points_xyz: np.ndarray,
    scalars: np.ndarray | None = None,
    *,
    scalar_name: str = "Elevation (m)",
):
    import pyvista as pv

    points_xyz, scalars = _dedupe_points(points_xyz, scalars)
    n_pts = len(points_xyz)
    cells = np.empty(n_pts + 1, dtype=np.int64)
    cells[0] = n_pts
    cells[1:] = np.arange(n_pts, dtype=np.int64)
    mesh = pv.PolyData(points_xyz, lines=cells)
    if scalars is not None:
        mesh[scalar_name] = scalars
    return mesh


def _build_curtain_mesh(
    points_xyz: np.ndarray,
    elevations_m: np.ndarray,
    *,
    base_elevation_m: float,
    color_by: str = DEFAULT_COLOR_BY,
    distance_m: np.ndarray | None = None,
    bin_grades_pct: np.ndarray | None = None,
    grade_step_m: float = DEFAULT_GRADE_STEP_M,
    scalar_name: str = "Elevation (m)",
):
    """Build a solid vertical quad-strip curtain connecting the 3D track to z = 0."""
    import pyvista as pv

    points_xyz, elevs, dists = _dedupe_points(points_xyz, elevations_m, distance_m)
    assert elevs is not None
    n_pts = len(points_xyz)
    ground_pts = points_xyz.copy()
    ground_pts[:, 2] = 0.0

    verts = np.vstack((points_xyz, ground_pts))
    idx = np.arange(n_pts - 1, dtype=np.int64)
    quads = np.column_stack(
        (
            np.full(n_pts - 1, 4, dtype=np.int64),
            idx,
            idx + 1,
            n_pts + idx + 1,
            n_pts + idx,
        )
    )
    mesh = pv.PolyData(verts, faces=quads.ravel())
    if color_by == "gradient" and dists is not None and bin_grades_pct is not None:
        mid_dist = 0.5 * (dists[:-1] + dists[1:])
        bin_idx = np.clip(
            np.floor(mid_dist / grade_step_m).astype(int),
            0,
            len(bin_grades_pct) - 1,
        )
        mesh.cell_data[scalar_name] = bin_grades_pct[bin_idx]
    else:
        mesh.point_data[scalar_name] = np.concatenate(
            (elevs, np.full(n_pts, base_elevation_m, dtype=float))
        )
    return mesh


def _compute_bounding_circle_xy(xs: np.ndarray, ys: np.ndarray) -> tuple[tuple[float, float], float]:
    """Compute the exact 2D minimum enclosing circle around (xs, ys)."""
    n = len(xs)
    if n == 0:
        return (0.0, 0.0), 50.0
    if n == 1:
        return (float(xs[0]), float(ys[0])), 50.0

    pts = [(float(xs[i]), float(ys[i])) for i in range(n)]

    def dist_sq(ax: float, ay: float, bx: float, by: float) -> float:
        return (ax - bx) ** 2 + (ay - by) ** 2

    def circle2(a: tuple[float, float], b: tuple[float, float]) -> tuple[float, float, float]:
        return 0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1]), 0.25 * dist_sq(a[0], a[1], b[0], b[1])

    def circle3(
        a: tuple[float, float], b: tuple[float, float], c: tuple[float, float]
    ) -> tuple[float, float, float] | None:
        ax, ay = a
        bx, by = b
        cx, cy = c
        d = 2.0 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by))
        if abs(d) < 1e-9:
            return None
        a2 = ax * ax + ay * ay
        b2 = bx * bx + by * by
        c2 = cx * cx + cy * cy
        ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d
        uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d
        return ux, uy, dist_sq(ux, uy, ax, ay)

    cx, cy, r2 = pts[0][0], pts[0][1], 0.0
    eps = 1e-6
    for i in range(1, n):
        p = pts[i]
        if dist_sq(p[0], p[1], cx, cy) <= r2 + eps:
            continue
        cx, cy, r2 = p[0], p[1], 0.0
        for j in range(i):
            q = pts[j]
            if dist_sq(q[0], q[1], cx, cy) <= r2 + eps:
                continue
            cx, cy, r2 = circle2(p, q)
            for k in range(j):
                r = pts[k]
                if dist_sq(r[0], r[1], cx, cy) <= r2 + eps:
                    continue
                c3 = circle3(p, q, r)
                if c3 is not None:
                    cx, cy, r2 = c3
    return (cx, cy), max(math.sqrt(r2), 10.0)


def _build_compass_ring(center_xy: tuple[float, float], radius: float, segments: int = 128):
    import pyvista as pv

    angles = np.linspace(0.0, 2.0 * math.pi, segments, endpoint=False)
    xs = center_xy[0] + radius * np.cos(angles)
    ys = center_xy[1] + radius * np.sin(angles)
    zs = np.zeros_like(xs)
    ring_pts = np.column_stack((xs, ys, zs))
    return pv.lines_from_points(ring_pts, close=True)


@dataclass(frozen=True)
class BasemapTileMesh:
    image_rgb: np.ndarray
    x_min_m: float
    x_max_m: float
    y_min_m: float
    y_max_m: float
    zoom: int
    x0: int
    y0: int
    tile_count: int
    attribution: str


TERRAIN_GRID_RES = 128
TRAIL_TERRAIN_LIFT_M = 2.5


def _sample_dem_bilinear(
    dem_elevs: np.ndarray,
    z: int,
    x0: int,
    y0: int,
    lats: np.ndarray,
    lons: np.ndarray,
) -> np.ndarray:
    """Vectorized bilinear sample of stitched Terrarium DEM elevations at (lats, lons)."""
    h, w = dem_elevs.shape
    n_tiles = float(2**z)
    lat_rad = np.radians(np.clip(lats, -85.0511, 85.0511))
    tx = (lons + 180.0) / 360.0 * n_tiles
    ty = (1.0 - np.arcsinh(np.tan(lat_rad)) / math.pi) * 0.5 * n_tiles

    fx = (tx - x0) * TILE_SIZE - 0.5
    fy = (ty - y0) * TILE_SIZE - 0.5

    ix0 = np.clip(np.floor(fx).astype(int), 0, w - 1)
    iy0 = np.clip(np.floor(fy).astype(int), 0, h - 1)
    ix1 = np.clip(ix0 + 1, 0, w - 1)
    iy1 = np.clip(iy0 + 1, 0, h - 1)
    dx = np.clip(fx - ix0, 0.0, 1.0)
    dy = np.clip(fy - iy0, 0.0, 1.0)

    e00 = dem_elevs[iy0, ix0]
    e10 = dem_elevs[iy0, ix1]
    e01 = dem_elevs[iy1, ix0]
    e11 = dem_elevs[iy1, ix1]
    top = e00 + (e10 - e00) * dx
    bot = e01 + (e11 - e01) * dx
    return top + (bot - top) * dy


def _build_shaded_dem_rgb(dem_elevs: np.ndarray, min_ele: float, max_ele: float) -> np.ndarray:
    """Generate a shaded hypsometric RGB texture directly from a Terrarium DEM grid."""
    h, w = dem_elevs.shape
    step_y = max(1, h // 512)
    step_x = max(1, w // 512)
    grid = dem_elevs[::step_y, ::step_x]

    dy, dx = np.gradient(grid)
    nx = -dx * 0.04
    ny = dy * 0.04
    nz = np.ones_like(grid)
    n_len = np.sqrt(nx * nx + ny * ny + nz * nz)
    shade = np.clip(0.55 + 0.65 * ((-0.5 * nx + 0.5 * ny + 0.707 * nz) / np.maximum(n_len, 1e-6)), 0.45, 1.25)

    span = max(10.0, float(max_ele - min_ele))
    t = np.clip((grid - min_ele) / span, 0.0, 1.0)
    stops_t = np.array([0.0, 0.35, 0.70, 1.0])
    stops_r = np.array([34.0, 58.0, 104.0, 182.0])
    stops_g = np.array([48.0, 76.0, 102.0, 188.0])
    stops_b = np.array([56.0, 66.0, 92.0, 194.0])

    r = np.clip(np.interp(t, stops_t, stops_r) * shade, 0, 255).astype(np.uint8)
    g = np.clip(np.interp(t, stops_t, stops_g) * shade, 0, 255).astype(np.uint8)
    b = np.clip(np.interp(t, stops_t, stops_b) * shade, 0, 255).astype(np.uint8)
    return np.stack((r, g, b), axis=-1)


def _lon_to_tile_x(lon_deg: float, zoom: int) -> float:
    return (lon_deg + 180.0) / 360.0 * (2**zoom)


def _lat_to_tile_y(lat_deg: float, zoom: int) -> float:
    lat_rad = math.radians(max(-85.0511, min(85.0511, lat_deg)))
    return (1.0 - math.asinh(math.tan(lat_rad)) / math.pi) * 0.5 * (2**zoom)


def _tile_x_to_lon(x: float, zoom: int) -> float:
    return x / (2**zoom) * 360.0 - 180.0


def _tile_y_to_lat(y: float, zoom: int) -> float:
    n = math.pi - 2.0 * math.pi * y / (2**zoom)
    return math.degrees(math.atan(math.sinh(n)))


def _choose_zoom(
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    *,
    max_zoom: int,
    max_tiles: int = 25,
) -> tuple[int, int, int, int, int]:
    """Pick the highest zoom level whose covering tile grid stays within ``max_tiles``."""
    chosen = (10, 0, 0, 0, 0)
    for z in range(4, max_zoom + 1):
        n_tiles = 2**z
        x0 = max(0, min(n_tiles - 1, math.floor(_lon_to_tile_x(lon_min, z))))
        x1 = max(0, min(n_tiles - 1, math.floor(_lon_to_tile_x(lon_max, z))))
        y0 = max(0, min(n_tiles - 1, math.floor(_lat_to_tile_y(lat_max, z))))
        y1 = max(0, min(n_tiles - 1, math.floor(_lat_to_tile_y(lat_min, z))))
        count = (x1 - x0 + 1) * (y1 - y0 + 1)
        if count <= max_tiles:
            chosen = (z, x0, x1, y0, y1)
        else:
            break
    return chosen


def fetch_basemap_for_route(
    route: GPXRoute,
    enu: ENUTrack,
    *,
    provider: str = "osm",
    zoom: int | None = None,
    padding_fraction: float = 0.25,
    cache_dir: Path | None = None,
) -> BasemapTileMesh:
    """Fetch, cache, and stitch Web Mercator map tiles covering ``route``."""
    if provider not in BASEMAP_PROVIDERS:
        raise ValueError(f"Unknown basemap provider: {provider!r}")

    spec = BASEMAP_PROVIDERS[provider]
    url_template = str(spec["url"])
    max_zoom = int(spec["max_zoom"])
    attribution = str(spec["attribution"])

    lats = [p.latitude for p in route.points]
    lons = [p.longitude for p in route.points]
    lat_span = max(max(lats) - min(lats), 0.005)
    lon_span = max(max(lons) - min(lons), 0.005)
    lat_min = min(lats) - lat_span * padding_fraction
    lat_max = max(lats) + lat_span * padding_fraction
    lon_min = min(lons) - lon_span * padding_fraction
    lon_max = max(lons) + lon_span * padding_fraction

    if zoom is None:
        z, x0, x1, y0, y1 = _choose_zoom(
            lat_min, lat_max, lon_min, lon_max, max_zoom=max_zoom
        )
    else:
        z = max(1, min(max_zoom, zoom))
        n_tiles = 2**z
        x0 = max(0, min(n_tiles - 1, math.floor(_lon_to_tile_x(lon_min, z))))
        x1 = max(0, min(n_tiles - 1, math.floor(_lon_to_tile_x(lon_max, z))))
        y0 = max(0, min(n_tiles - 1, math.floor(_lat_to_tile_y(lat_max, z))))
        y1 = max(0, min(n_tiles - 1, math.floor(_lat_to_tile_y(lat_min, z))))

    cols = x1 - x0 + 1
    rows = y1 - y0 + 1
    stitched = Image.new("RGB", (cols * TILE_SIZE, rows * TILE_SIZE), (24, 30, 38))

    prune_tile_cache(cache_dir)
    session = get_tile_session()

    for tx in range(x0, x1 + 1):
        for ty in range(y0, y1 + 1):
            tile_bytes = fetch_cached_tile(
                provider,
                z,
                tx,
                ty,
                cache_dir=cache_dir,
                session=session,
            )

            with Image.open(BytesIO(tile_bytes)) as img:
                tile_rgb = img.convert("RGB")
                stitched.paste(tile_rgb, ((tx - x0) * TILE_SIZE, (ty - y0) * TILE_SIZE))

    # Project exact stitched tile corners into the route's local ENU frame
    west_lon = _tile_x_to_lon(x0, z)
    east_lon = _tile_x_to_lon(x1 + 1, z)
    north_lat = _tile_y_to_lat(y0, z)
    south_lat = _tile_y_to_lat(y1 + 1, z)

    cos_lat = math.cos(math.radians(enu.center_lat))
    x_min_m = math.radians(west_lon - enu.center_lon) * EARTH_RADIUS_M * cos_lat
    x_max_m = math.radians(east_lon - enu.center_lon) * EARTH_RADIUS_M * cos_lat
    y_min_m = math.radians(south_lat - enu.center_lat) * EARTH_RADIUS_M
    y_max_m = math.radians(north_lat - enu.center_lat) * EARTH_RADIUS_M

    return BasemapTileMesh(
        image_rgb=np.asarray(stitched, dtype=np.uint8),
        x_min_m=x_min_m,
        x_max_m=x_max_m,
        y_min_m=y_min_m,
        y_max_m=y_max_m,
        zoom=z,
        x0=x0,
        y0=y0,
        tile_count=cols * rows,
        attribution=attribution,
    )


def build_plotter(
    route: GPXRoute,
    *,
    source_gpx: Path | None = None,
    export_path: Path | None = None,
    z_scale: float = DEFAULT_Z_SCALE,
    road_width_m: float = DEFAULT_ROAD_WIDTH_M,
    ribbon_depth_m: float = DEFAULT_RIBBON_DEPTH_M,
    render_type: str = DEFAULT_RENDER_TYPE,
    color_by: str = DEFAULT_COLOR_BY,
    grade_step_m: float = DEFAULT_GRADE_STEP_M,
    basemap: str = "osm",
    terrain_3d: bool = True,
    basemap_zoom: int | None = None,
    basemap_opacity: float = 1.0,
    initial_start_km: float | None = None,
    initial_end_km: float | None = None,
    off_screen: bool = False,
):
    """Create a PyVista Plotter with an optional flat or 3D DEM-draped basemap."""
    import pyvista as pv

    enu = project_route_to_enu(route, z_scale=z_scale)
    pts_3d = np.column_stack((enu.east_m, enu.north_m, enu.up_m))
    pts_ground = np.column_stack((enu.east_m, enu.north_m, np.zeros_like(enu.up_m)))

    span_x = float(enu.east_m.max() - enu.east_m.min())
    span_y = float(enu.north_m.max() - enu.north_m.min())
    span_z = float(enu.up_m.max() - enu.up_m.min())
    horiz_span = max(span_x, span_y, 100.0)
    scene_span = max(horiz_span, span_z, 100.0)

    plotter = pv.Plotter(
        off_screen=off_screen,
        window_size=(1280, 820),
        title=f"GPX 3D Viewer — {route.name or 'Route'}",
    )
    plotter.set_background("#11161d", top="#1b2430")
    plotter.enable_depth_peeling()

    ribbon_half_width_m = road_width_m * 0.5
    marker_radius = max(scene_span * 0.010, 5.0)
    distance_m = enu.distance_km * 1000.0
    bin_grades_pct, point_grades_pct = compute_binned_gradients(
        distance_m,
        enu.elevation_m,
        step_m=grade_step_m,
    )
    if color_by == "gradient":
        scalar_name = f"Gradient (%) ({grade_step_m:g} m)"
        min_grade = float(bin_grades_pct.min())
        scalar_clim = (-5.0, 15.0) if min_grade < -1.0 else (0.0, 15.0)
        scalar_fmt = "%.1f"
    else:
        scalar_name = "Elevation (m)"
        scalar_clim = (
            (enu.min_elevation_m, enu.max_elevation_m)
            if enu.max_elevation_m > enu.min_elevation_m
            else (enu.min_elevation_m, enu.min_elevation_m + 1.0)
        )
        scalar_fmt = "%.0f"
    total_km = max(float(enu.distance_km[-1]), route.distance_m / 1000.0, 0.01)
    start_init = 0.0 if initial_start_km is None else max(0.0, min(initial_start_km, total_km))
    end_init = total_km if initial_end_km is None else max(0.0, min(initial_end_km, total_km))
    segment_state = {"start_km": min(start_init, end_init), "end_km": max(start_init, end_init)}

    # Optional basemap: either 3D DEM terrain mesh (with draped imagery or shaded relief) or flat z = 0 plane
    basemap_actor = None
    basemap_note = "Basemap: off"
    if basemap != "none":
        try:
            wants_terrain = terrain_3d or basemap == "dem"
            dem_bm: BasemapTileMesh | None = None
            dem_elevs: np.ndarray | None = None

            if basemap == "dem":
                dem_bm = fetch_basemap_for_route(
                    route,
                    enu,
                    provider="dem",
                    zoom=basemap_zoom,
                )
                dem_elevs = decode_terrarium_rgb(dem_bm.image_rgb)
                bm = BasemapTileMesh(
                    image_rgb=_build_shaded_dem_rgb(dem_elevs, enu.min_elevation_m, enu.max_elevation_m),
                    x_min_m=dem_bm.x_min_m,
                    x_max_m=dem_bm.x_max_m,
                    y_min_m=dem_bm.y_min_m,
                    y_max_m=dem_bm.y_max_m,
                    zoom=dem_bm.zoom,
                    x0=dem_bm.x0,
                    y0=dem_bm.y0,
                    tile_count=dem_bm.tile_count,
                    attribution=dem_bm.attribution,
                )
            else:
                bm = fetch_basemap_for_route(
                    route,
                    enu,
                    provider=basemap,
                    zoom=basemap_zoom,
                )
                if wants_terrain:
                    try:
                        dem_bm = fetch_basemap_for_route(route, enu, provider="dem")
                        dem_elevs = decode_terrarium_rgb(dem_bm.image_rgb)
                    except Exception as dem_exc:
                        print(f"Warning: DEM tiles unavailable ({dem_exc}); falling back to flat basemap.", file=sys.stderr)

            z_plane = -max(scene_span * 0.001, 0.5)
            plane_center = (
                0.5 * (bm.x_min_m + bm.x_max_m),
                0.5 * (bm.y_min_m + bm.y_max_m),
                z_plane,
            )
            use_3d_mesh = wants_terrain and dem_bm is not None and dem_elevs is not None
            grid_res = TERRAIN_GRID_RES if use_3d_mesh else 1
            map_plane = pv.Plane(
                center=plane_center,
                direction=(0.0, 0.0, 1.0),
                i_size=bm.x_max_m - bm.x_min_m,
                j_size=bm.y_max_m - bm.y_min_m,
                i_resolution=grid_res,
                j_resolution=grid_res,
            )
            map_plane.texture_map_to_plane(
                origin=(bm.x_min_m, bm.y_min_m, z_plane),
                point_u=(bm.x_max_m, bm.y_min_m, z_plane),
                point_v=(bm.x_min_m, bm.y_max_m, z_plane),
                inplace=True,
            )

            if use_3d_mesh and dem_bm is not None and dem_elevs is not None:
                # Align DEM baseline to GPX median elevation, and project the visual 3D trail onto top of DEM
                route_lats = np.array([p.latitude for p in route.points], dtype=float)
                route_lons = np.array([p.longitude for p in route.points], dtype=float)
                route_dem = _sample_dem_bilinear(dem_elevs, dem_bm.zoom, dem_bm.x0, dem_bm.y0, route_lats, route_lons)
                if enu.has_elevation:
                    offset_m = float(np.median(enu.elevation_m - route_dem))
                else:
                    offset_m = 0.0

                cos_lat = math.cos(math.radians(enu.center_lat))
                pts_mesh = map_plane.points
                mesh_lons = enu.center_lon + np.degrees(pts_mesh[:, 0] / (EARTH_RADIUS_M * cos_lat))
                mesh_lats = enu.center_lat + np.degrees(pts_mesh[:, 1] / EARTH_RADIUS_M)
                mesh_elevs = _sample_dem_bilinear(dem_elevs, dem_bm.zoom, dem_bm.x0, dem_bm.y0, mesh_lats, mesh_lons)
                pts_mesh[:, 2] = (mesh_elevs + offset_m - enu.min_elevation_m) * z_scale
                map_plane.points = pts_mesh
                map_plane.compute_normals(inplace=True)

                # Project visual trail onto top of the DEM mesh (keeps gradient/elev colors from original GPX)
                pts_3d[:, 2] = (route_dem + offset_m - enu.min_elevation_m) * z_scale + TRAIL_TERRAIN_LIFT_M

            texture = pv.Texture(bm.image_rgb)
            basemap_actor = plotter.add_mesh(
                map_plane,
                name="basemap_plane",
                texture=texture,
                opacity=basemap_opacity,
                lighting=use_3d_mesh,
            )
            basemap_actor.mapper.SetResolveCoincidentTopologyToPolygonOffset()
            basemap_actor.mapper.SetRelativeCoincidentTopologyPolygonOffsetParameters(2.0, 2.0)
            terrain_tag = " + 3D DEM" if (use_3d_mesh and basemap != "dem") else ""
            basemap_note = f"Basemap: {basemap}{terrain_tag} (z={bm.zoom}, {bm.tile_count} tiles)  •  {bm.attribution}"
        except Exception as exc:
            basemap_note = f"Basemap unavailable ({exc})"
            print(f"Warning: could not load {basemap} basemap: {exc}", file=sys.stderr)

    def update_crop_status(extra_msg: str | None = None) -> None:
        lo = min(segment_state["start_km"], segment_state["end_km"])
        hi = max(segment_state["start_km"], segment_state["end_km"])
        span = max(0.0, hi - lo)
        text = f"Crop: {lo:.2f}–{hi:.2f} km ({span:.2f} km)   •   [E] Export cropped GPX   •   [M] Toggle map"
        if extra_msg:
            text = f"{text}   •   {extra_msg}"
        plotter.add_text(
            text,
            name="crop_status",
            position="lower_edge",
            font_size=9,
            color="#c9d1d9",
        )

    def render_segment(start_km: float, end_km: float, *, first_draw: bool = False) -> None:
        idx = select_cropped_indices(enu.distance_km, start_km, end_km)
        seg_pts = pts_3d[idx]
        seg_ground = pts_ground[idx]
        seg_elev = enu.elevation_m[idx]
        seg_dist_m = distance_m[idx]
        seg_scalars = point_grades_pct[idx] if color_by == "gradient" else seg_elev

        scalar_bar_args = {
            "title": "",
            "color": "#e6edf3",
            "vertical": True,
            "position_x": 0.02,
            "position_y": 0.25,
            "height": 0.48,
            "width": 0.045,
            "label_font_size": 12,
            "unconstrained_font_size": True,
            "fmt": scalar_fmt,
        }
        show_ribbon = render_type in ("ribbon", "combined", "both")
        show_curtain = render_type in ("curtain", "combined", "both")

        if show_ribbon:
            route_line = _build_polyline(seg_pts, seg_scalars, scalar_name=scalar_name)
            route_ribbon = route_line.ribbon(
                width=ribbon_half_width_m,
                normal=(0.0, 0.0, 1.0),
            )
            if ribbon_depth_m > 0.0:
                route_ribbon = route_ribbon.extrude((0.0, 0.0, -ribbon_depth_m), capping=True)
            plotter.add_mesh(
                route_ribbon,
                name="route_ribbon",
                scalars=scalar_name,
                cmap="turbo",
                clim=scalar_clim,
                smooth_shading=color_by != "gradient",
                show_scalar_bar=first_draw,
                reset_camera=False,
                scalar_bar_args=scalar_bar_args,
            )

        if show_curtain:
            curtain_mesh = _build_curtain_mesh(
                seg_pts,
                seg_elev,
                base_elevation_m=enu.min_elevation_m,
                color_by=color_by,
                distance_m=seg_dist_m,
                bin_grades_pct=bin_grades_pct,
                grade_step_m=grade_step_m,
                scalar_name=scalar_name,
            )
            plotter.add_mesh(
                curtain_mesh,
                name="route_curtain",
                scalars=scalar_name,
                cmap="turbo",
                clim=scalar_clim,
                opacity=0.90,
                smooth_shading=False,
                show_scalar_bar=first_draw and not show_ribbon,
                reset_camera=False,
                scalar_bar_args=scalar_bar_args,
            )

        if first_draw:
            for sb in plotter.scalar_bars.values():
                sb.GetLabelTextProperty().SetJustificationToLeft()
            plotter.add_text(
                scalar_name,
                name="scalar_bar_title",
                position=(0.02, 0.745),
                viewport=True,
                font_size=9,
                color="#e6edf3",
            )

        ground_line = _build_polyline(seg_ground)
        plotter.add_mesh(
            ground_line,
            name="ground_trace",
            color="#11161d" if basemap_actor is not None else "#7d8590",
            line_width=4.0,
            opacity=0.75,
            reset_camera=False,
        )

        plotter.add_mesh(
            pv.Sphere(radius=marker_radius, center=seg_pts[0]),
            name="start_marker",
            color="#2ea043",
            smooth_shading=True,
            reset_camera=False,
        )
        plotter.add_mesh(
            pv.Sphere(radius=marker_radius, center=seg_pts[-1]),
            name="end_marker",
            color="#f85149",
            smooth_shading=True,
            reset_camera=False,
        )
        update_crop_status()

    render_segment(segment_state["start_km"], segment_state["end_km"], first_draw=True)

    # Exact bounding circle around the GPX route (hidden whenever any basemap/terrain is visible)
    circle_center, circle_radius = _compute_bounding_circle_xy(enu.east_m, enu.north_m)
    compass_ring = _build_compass_ring(circle_center, circle_radius * 1.02)
    ring_actor = plotter.add_mesh(compass_ring, color="#6e7681", line_width=1.0, opacity=0.30)
    if basemap_actor is not None:
        ring_actor.SetVisibility(False)

    # Info & controls HUD at the top
    dist_km = route.distance_m / 1000.0
    elev_gain = enu.max_elevation_m - enu.min_elevation_m
    title_line = route.name or "GPX Route"
    summary_text = (
        f"{title_line}\n"
        f"Distance: {dist_km:.2f} km   •   Elev: {enu.min_elevation_m:.0f}–{enu.max_elevation_m:.0f} m "
        f"(Δ {elev_gain:.0f} m)   •   Z-scale: {z_scale:g}x   •   {basemap_note}\n"
        "L-Drag: Pan X/Y   •   Mid/R-Drag: Look (camera-centered)   •   Scroll: Forward/Back   •   Shift+Scroll: Altitude   •   "
        "Keys: [M] Map  [N/R] North  [T] Top  [F] Flip  [E] Export  [Q] Quit"
    )
    plotter.add_text(
        summary_text,
        position="upper_left",
        font_size=9,
        color="#c9d1d9",
    )

    # Single unified dual-handle range slider at the bottom
    bar_start = (0.18, 0.075)
    bar_end = (0.82, 0.075)
    slider_widgets: dict[str, object] = {}

    def on_start_slide(value: float) -> None:
        clamped = min(float(value), segment_state["end_km"])
        segment_state["start_km"] = clamped
        widget = slider_widgets.get("start")
        if widget is not None:
            widget.GetRepresentation().SetValue(clamped)
        render_segment(segment_state["start_km"], segment_state["end_km"])

    def on_end_slide(value: float) -> None:
        clamped = max(float(value), segment_state["start_km"])
        segment_state["end_km"] = clamped
        widget = slider_widgets.get("end")
        if widget is not None:
            widget.GetRepresentation().SetValue(clamped)
        render_segment(segment_state["start_km"], segment_state["end_km"])

    start_widget = plotter.add_slider_widget(
        on_start_slide,
        rng=[0.0, total_km],
        value=segment_state["start_km"],
        title="",
        pointa=bar_start,
        pointb=bar_end,
        tube_width=0.005,
        slider_width=0.022,
        interaction_event="always",
    )
    slider_widgets["start"] = start_widget
    start_rep = start_widget.GetRepresentation()
    start_rep.SetEndCapWidth(0.0)
    start_rep.ShowSliderLabelOff()
    start_rep.GetTubeProperty().SetColor(0.30, 0.34, 0.40)
    start_rep.GetSliderProperty().SetColor(0.18, 0.63, 0.26)
    start_rep.GetSelectedProperty().SetColor(0.25, 0.78, 0.35)

    end_widget = plotter.add_slider_widget(
        on_end_slide,
        rng=[0.0, total_km],
        value=segment_state["end_km"],
        title="",
        pointa=bar_start,
        pointb=bar_end,
        tube_width=0.0,
        slider_width=0.022,
        interaction_event="always",
    )
    slider_widgets["end"] = end_widget
    end_rep = end_widget.GetRepresentation()
    end_rep.SetEndCapWidth(0.0)
    end_rep.ShowSliderLabelOff()
    end_rep.GetTubeProperty().SetOpacity(0.0)
    end_rep.GetSliderProperty().SetColor(0.97, 0.32, 0.29)
    end_rep.GetSelectedProperty().SetColor(1.0, 0.48, 0.45)

    # Camera, map toggle & export helpers
    focus = (0.0, 0.0, 0.5 * span_z)
    cam_dist = scene_span * 2.15
    cam_ctrl = FreeLookCameraController(scene_span=scene_span, focus_z=focus[2])

    def set_north_up_oblique() -> None:
        cam_ctrl.set_look_at(
            (0.0, -cam_dist * 0.85, focus[2] + cam_dist * 0.65),
            focus,
        )
        cam_ctrl.apply_to_plotter(plotter)

    def set_top_down_north() -> None:
        cam_ctrl.pos = np.array([0.0, 0.0, focus[2] + cam_dist * 1.35], dtype=float)
        cam_ctrl.yaw = 0.0
        cam_ctrl.pitch = -MAX_PITCH_RAD
        cam_ctrl.apply_to_plotter(plotter)

    def flip_view_180() -> None:
        cam_ctrl.pos[0] = -cam_ctrl.pos[0]
        cam_ctrl.pos[1] = -cam_ctrl.pos[1]
        cam_ctrl.yaw += math.pi
        cam_ctrl.apply_to_plotter(plotter)

    def toggle_basemap() -> None:
        if basemap_actor is None:
            return
        new_vis = not basemap_actor.GetVisibility()
        basemap_actor.SetVisibility(new_vis)
        ring_actor.SetVisibility(not new_vis)
        plotter.render()

    def handle_export() -> None:
        lo = min(segment_state["start_km"], segment_state["end_km"])
        hi = max(segment_state["start_km"], segment_state["end_km"])
        if export_path is not None:
            dest = export_path
        elif source_gpx is not None:
            dest = default_export_path(source_gpx, lo, hi)
        else:
            dest = Path(f"cropped_{lo:.2f}-{hi:.2f}km.gpx")

        saved_path, n_pts = export_cropped_gpx(route, dest, start_km=lo, end_km=hi)
        print(f"Exported cropped GPX ({n_pts} points): {saved_path}")
        update_crop_status(f"Saved {saved_path.name} ({n_pts} pts)")
        plotter.render()

    set_north_up_oblique()

    if not off_screen:
        import vtk

        style = vtk.vtkInteractorStyleUser()
        drag_state: dict[str, object] = {"mode": None, "last": (0, 0)}

        def on_left_press(obj, _evt) -> None:
            iren = plotter.iren.interactor
            drag_state["mode"] = "pan"
            drag_state["last"] = iren.GetEventPosition()

        def on_look_press(obj, _evt) -> None:
            iren = plotter.iren.interactor
            drag_state["mode"] = "look"
            drag_state["last"] = iren.GetEventPosition()

        def on_release(obj, _evt) -> None:
            drag_state["mode"] = None

        def on_mouse_move(obj, _evt) -> None:
            mode = drag_state["mode"]
            if mode is None:
                return
            iren = plotter.iren.interactor
            x, y = iren.GetEventPosition()
            lx, ly = drag_state["last"]
            drag_state["last"] = (x, y)
            dx = float(x - lx)
            dy = float(y - ly)
            if dx == 0.0 and dy == 0.0:
                return
            if mode == "pan":
                _, win_h = plotter.window_size
                fov = float(plotter.camera.view_angle)
                cam_ctrl.pan_xy(dx, dy, win_h, fov_deg=fov)
            elif mode == "look":
                cam_ctrl.look(dx, dy)
            cam_ctrl.apply_to_plotter(plotter)

        def on_wheel_forward(obj, _evt) -> None:
            shift = bool(plotter.iren.interactor.GetShiftKey())
            cam_ctrl.scroll(1.0, shift=shift)
            cam_ctrl.apply_to_plotter(plotter)

        def on_wheel_backward(obj, _evt) -> None:
            shift = bool(plotter.iren.interactor.GetShiftKey())
            cam_ctrl.scroll(-1.0, shift=shift)
            cam_ctrl.apply_to_plotter(plotter)

        style.AddObserver("LeftButtonPressEvent", on_left_press)
        style.AddObserver("LeftButtonReleaseEvent", on_release)
        style.AddObserver("MiddleButtonPressEvent", on_look_press)
        style.AddObserver("MiddleButtonReleaseEvent", on_release)
        style.AddObserver("RightButtonPressEvent", on_look_press)
        style.AddObserver("RightButtonReleaseEvent", on_release)
        style.AddObserver("MouseMoveEvent", on_mouse_move)
        style.AddObserver("MouseWheelForwardEvent", on_wheel_forward)
        style.AddObserver("MouseWheelBackwardEvent", on_wheel_backward)
        plotter.iren.interactor.SetInteractorStyle(style)

        plotter.add_key_event("n", set_north_up_oblique)
        plotter.add_key_event("r", set_north_up_oblique)
        plotter.add_key_event("t", set_top_down_north)
        plotter.add_key_event("f", flip_view_180)
        plotter.add_key_event("m", toggle_basemap)
        plotter.add_key_event("e", handle_export)

    return plotter


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="view_gpx_3d",
        description="Standalone dev 3D GPX visualizer & cropper with OSM/Topo/Satellite basemap tiles.",
    )
    parser.add_argument("gpx", type=Path, help="Path to a .gpx file")
    parser.add_argument(
        "--type",
        dest="render_type",
        choices=RENDER_TYPES,
        default=DEFAULT_RENDER_TYPE,
        help=f"Path type: flat road ribbon, vertical curtain to map plane, or combined (default: {DEFAULT_RENDER_TYPE})",
    )
    parser.add_argument(
        "--color",
        dest="color_by",
        choices=COLOR_MODES,
        default=DEFAULT_COLOR_BY,
        help=f"Color scale for ribbon and curtain: binned gradient (%%) or elevation (default: {DEFAULT_COLOR_BY})",
    )
    parser.add_argument(
        "--grade-step",
        type=float,
        default=DEFAULT_GRADE_STEP_M,
        help=f"Distance increment in meters for gradient binning (default: {DEFAULT_GRADE_STEP_M:g})",
    )
    parser.add_argument(
        "--basemap",
        choices=("osm", "topo", "sat", "dem", "none"),
        default="osm",
        help="Basemap tile layer draped onto 3D DEM terrain or flat plane (default: osm)",
    )
    parser.add_argument(
        "--flat-basemap",
        action="store_true",
        help="Render basemap on a flat z=0 plane instead of 3D Terrarium DEM terrain",
    )
    parser.add_argument(
        "--basemap-zoom",
        type=int,
        default=None,
        help="Override auto-selected Web Mercator tile zoom level",
    )
    parser.add_argument(
        "--basemap-opacity",
        type=float,
        default=1.0,
        help="Basemap opacity from 0.0 to 1.0 (default: 1.0)",
    )
    parser.add_argument(
        "--z-scale",
        type=float,
        default=DEFAULT_Z_SCALE,
        help=f"Vertical exaggeration multiplier (default: {DEFAULT_Z_SCALE:g})",
    )
    parser.add_argument(
        "--road-width",
        type=float,
        default=DEFAULT_ROAD_WIDTH_M,
        help=f"Flat road ribbon width in meters (default: {DEFAULT_ROAD_WIDTH_M:g})",
    )
    parser.add_argument(
        "--ribbon-depth",
        type=float,
        default=DEFAULT_RIBBON_DEPTH_M,
        help=f"Ribbon extrusion depth in meters (default: {DEFAULT_RIBBON_DEPTH_M:g})",
    )
    parser.add_argument(
        "--start-km",
        type=float,
        default=None,
        help="Initial start crop distance in km (default: 0.0)",
    )
    parser.add_argument(
        "--end-km",
        type=float,
        default=None,
        help="Initial end crop distance in km (default: full route)",
    )
    parser.add_argument(
        "--export-gpx",
        type=Path,
        default=None,
        help="Output path for cropped GPX when pressing E",
    )
    parser.add_argument(
        "--screenshot",
        type=Path,
        default=None,
        help="Render offscreen to a PNG file instead of opening an interactive window",
    )
    return parser


def main(argv: list[str] | None = None) -> None:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.z_scale <= 0 or not math.isfinite(args.z_scale):
        parser.error("--z-scale must be a finite positive number.")
    if args.road_width <= 0 or not math.isfinite(args.road_width):
        parser.error("--road-width must be a finite positive number.")
    if args.ribbon_depth < 0 or not math.isfinite(args.ribbon_depth):
        parser.error("--ribbon-depth must be a finite non-negative number.")
    if args.grade_step <= 0 or not math.isfinite(args.grade_step):
        parser.error("--grade-step must be a finite positive number.")
    if not (0.0 <= args.basemap_opacity <= 1.0):
        parser.error("--basemap-opacity must be between 0.0 and 1.0.")

    route = parse_gpx(args.gpx)
    off_screen = args.screenshot is not None
    plotter = build_plotter(
        route,
        source_gpx=args.gpx,
        export_path=args.export_gpx,
        z_scale=args.z_scale,
        road_width_m=args.road_width,
        ribbon_depth_m=args.ribbon_depth,
        render_type=args.render_type,
        color_by=args.color_by,
        grade_step_m=args.grade_step,
        basemap=args.basemap,
        terrain_3d=not args.flat_basemap,
        basemap_zoom=args.basemap_zoom,
        basemap_opacity=args.basemap_opacity,
        initial_start_km=args.start_km,
        initial_end_km=args.end_km,
        off_screen=off_screen,
    )

    if args.screenshot is not None:
        args.screenshot.parent.mkdir(parents=True, exist_ok=True)
        plotter.show(screenshot=str(args.screenshot))
    else:
        plotter.show()


if __name__ == "__main__":
    main()
