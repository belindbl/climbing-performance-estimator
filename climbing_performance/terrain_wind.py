"""Upwind topographic wind-shelter model (Winstral Sx directional horizon angle).

Computes a directional wind exposure factor in [min_exposure, 1.0] for each
point or segment along a GPX route by sampling upwind elevation profiles from
a DEM grid along a sector centered on the meteorological wind-from direction.
"""

from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Sequence

from climbing_performance.gpx import GPXRoute

EARTH_RADIUS_M = 6371008.8
DEFAULT_SECTOR_OFFSETS_DEG: tuple[float, ...] = (-15.0, -7.5, 0.0, 7.5, 15.0)
DEFAULT_SECTOR_WEIGHTS: tuple[float, ...] = (0.15, 0.20, 0.30, 0.20, 0.15)
DEFAULT_UPWIND_DISTANCES_M: tuple[float, ...] = (
    30.0,
    60.0,
    100.0,
    160.0,
    250.0,
    400.0,
    650.0,
    1000.0,
)
DEFAULT_MIN_EXPOSURE = 0.25
DEFAULT_REF_HORIZON_DEG = 18.0
DEFAULT_EXPONENT = 1.3


@dataclass(frozen=True)
class DemGrid:
    """Regular lat/lon DEM elevation grid (row 0 = north_lat, col 0 = west_lon)."""

    elevs: Sequence[float]
    width: int
    height: int
    west_lon: float
    east_lon: float
    north_lat: float
    south_lat: float

    def __post_init__(self) -> None:
        if self.width < 2 or self.height < 2:
            raise ValueError("DemGrid width and height must be >= 2.")
        if len(self.elevs) != self.width * self.height:
            raise ValueError(
                f"DemGrid elevs length ({len(self.elevs)}) must equal width * height "
                f"({self.width * self.height})."
            )
        if self.east_lon <= self.west_lon or self.north_lat <= self.south_lat:
            raise ValueError("DemGrid bounds must satisfy east_lon > west_lon and north_lat > south_lat.")


@dataclass(frozen=True)
class TerrainWindCoverSample:
    """Upwind terrain wind-cover estimate at a single location."""

    upwind_horizon_deg: float
    exposure_factor: float
    valid_samples: int


def sample_dem_bilinear(dem: DemGrid, lat: float, lon: float) -> float | None:
    """Bilinearly sample elevation (m) from ``dem``; return ``None`` if outside bounds."""
    if not (dem.south_lat <= lat <= dem.north_lat and dem.west_lon <= lon <= dem.east_lon):
        return None
    u = (lon - dem.west_lon) / (dem.east_lon - dem.west_lon)
    v = (dem.north_lat - lat) / (dem.north_lat - dem.south_lat)
    fx = max(0.0, min(dem.width - 1.0001, u * (dem.width - 1)))
    fy = max(0.0, min(dem.height - 1.0001, v * (dem.height - 1)))
    x0 = int(math.floor(fx))
    y0 = int(math.floor(fy))
    x1 = min(dem.width - 1, x0 + 1)
    y1 = min(dem.height - 1, y0 + 1)
    dx = fx - x0
    dy = fy - y0
    w = dem.width
    e00 = float(dem.elevs[y0 * w + x0])
    e10 = float(dem.elevs[y0 * w + x1])
    e01 = float(dem.elevs[y1 * w + x0])
    e11 = float(dem.elevs[y1 * w + x1])
    top = e00 + (e10 - e00) * dx
    bot = e01 + (e11 - e01) * dx
    return top + (bot - top) * dy


def horizon_angle_to_exposure(
    sx_deg: float,
    *,
    min_exposure: float = DEFAULT_MIN_EXPOSURE,
    ref_angle_deg: float = DEFAULT_REF_HORIZON_DEG,
    exponent: float = DEFAULT_EXPONENT,
) -> float:
    """Convert upwind horizon angle ``sx_deg`` into a wind exposure factor in ``[min_exposure, 1.0]``.

    - ``sx_deg <= 0`` (flat terrain or ridge crest): ``1.0`` (fully exposed).
    - ``sx_deg > 0`` (rising upwind terrain): smoothly decays toward ``min_exposure``.
    """
    if not math.isfinite(sx_deg) or sx_deg <= 0.0:
        return 1.0
    if not 0.0 <= min_exposure <= 1.0:
        raise ValueError("min_exposure must be in [0, 1].")
    if ref_angle_deg <= 0.0:
        raise ValueError("ref_angle_deg must be > 0.")
    decay = math.exp(-((sx_deg / ref_angle_deg) ** exponent))
    return min_exposure + (1.0 - min_exposure) * decay


def compute_upwind_terrain_cover(
    dem: DemGrid,
    lat: float,
    lon: float,
    wind_from_deg: float,
    *,
    sector_offsets_deg: Sequence[float] = DEFAULT_SECTOR_OFFSETS_DEG,
    sector_weights: Sequence[float] = DEFAULT_SECTOR_WEIGHTS,
    upwind_distances_m: Sequence[float] = DEFAULT_UPWIND_DISTANCES_M,
    min_exposure: float = DEFAULT_MIN_EXPOSURE,
    ref_angle_deg: float = DEFAULT_REF_HORIZON_DEG,
) -> TerrainWindCoverSample:
    """Compute Winstral-style upwind horizon angle and wind exposure factor at ``(lat, lon)``.

    ``wind_from_deg`` follows the meteorological convention (azimuth clockwise
    from North that the wind is blowing *from*, i.e. the upwind look direction).
    """
    origin_ele = sample_dem_bilinear(dem, lat, lon)
    if origin_ele is None or not math.isfinite(origin_ele):
        return TerrainWindCoverSample(
            upwind_horizon_deg=0.0,
            exposure_factor=1.0,
            valid_samples=0,
        )

    cos_lat = max(1e-6, math.cos(math.radians(lat)))
    rad_to_deg = 180.0 / math.pi
    weighted_sx = 0.0
    weight_sum = 0.0
    valid_samples = 0

    for idx, offset_deg in enumerate(sector_offsets_deg):
        az_rad = math.radians((wind_from_deg + offset_deg) % 360.0)
        d_north = math.cos(az_rad)
        d_east = math.sin(az_rad)
        ray_max_angle_deg = -90.0
        ray_has_sample = False

        for dist_m in upwind_distances_m:
            if dist_m <= 0.0:
                continue
            sample_lat = lat + (d_north * dist_m / EARTH_RADIUS_M) * rad_to_deg
            sample_lon = lon + (d_east * dist_m / (EARTH_RADIUS_M * cos_lat)) * rad_to_deg
            ele = sample_dem_bilinear(dem, sample_lat, sample_lon)
            if ele is None or not math.isfinite(ele):
                continue
            angle_deg = math.degrees(math.atan2(ele - origin_ele, dist_m))
            if angle_deg > ray_max_angle_deg:
                ray_max_angle_deg = angle_deg
            ray_has_sample = True
            valid_samples += 1

        if ray_has_sample:
            w = float(sector_weights[idx]) if idx < len(sector_weights) else 1.0
            weighted_sx += w * ray_max_angle_deg
            weight_sum += w

    if weight_sum <= 0.0:
        return TerrainWindCoverSample(
            upwind_horizon_deg=0.0,
            exposure_factor=1.0,
            valid_samples=0,
        )

    sx_deg = weighted_sx / weight_sum
    exposure = horizon_angle_to_exposure(
        sx_deg,
        min_exposure=min_exposure,
        ref_angle_deg=ref_angle_deg,
    )
    return TerrainWindCoverSample(
        upwind_horizon_deg=sx_deg,
        exposure_factor=exposure,
        valid_samples=valid_samples,
    )


def compute_route_terrain_exposures(
    route: GPXRoute,
    dem: DemGrid,
    wind_from_deg: float,
    *,
    min_exposure: float = DEFAULT_MIN_EXPOSURE,
    ref_angle_deg: float = DEFAULT_REF_HORIZON_DEG,
) -> tuple[list[float], dict[str, float]]:
    """Return per-segment terrain wind exposure factors and route-level summary stats."""
    exposures: list[float] = []
    sx_values: list[float] = []
    weighted_exp = 0.0
    weighted_sx = 0.0
    total_weight = 0.0

    use_time_weights = bool(route.segments) and all(
        seg.elapsed_s is not None and seg.elapsed_s > 0.0 for seg in route.segments
    )
    for seg in route.segments:
        mid_lat = 0.5 * (seg.start.latitude + seg.end.latitude)
        mid_lon = 0.5 * (seg.start.longitude + seg.end.longitude)
        sample = compute_upwind_terrain_cover(
            dem,
            mid_lat,
            mid_lon,
            wind_from_deg,
            min_exposure=min_exposure,
            ref_angle_deg=ref_angle_deg,
        )
        exposures.append(sample.exposure_factor)
        sx_values.append(sample.upwind_horizon_deg)
        w = seg.elapsed_s if use_time_weights else seg.distance_m
        if w is not None and w > 0.0:
            weighted_exp += sample.exposure_factor * w
            weighted_sx += sample.upwind_horizon_deg * w
            total_weight += w

    if not exposures:
        return [], {
            "mean_exposure": 1.0,
            "mean_upwind_horizon_deg": 0.0,
            "min_exposure": 1.0,
            "max_exposure": 1.0,
        }

    mean_exp = weighted_exp / total_weight if total_weight > 0.0 else sum(exposures) / len(exposures)
    mean_sx = weighted_sx / total_weight if total_weight > 0.0 else sum(sx_values) / len(sx_values)
    return exposures, {
        "mean_exposure": mean_exp,
        "mean_upwind_horizon_deg": mean_sx,
        "min_exposure": min(exposures),
        "max_exposure": max(exposures),
    }
