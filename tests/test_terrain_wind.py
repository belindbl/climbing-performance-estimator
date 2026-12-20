from datetime import datetime, timezone
import math

import pytest

from climbing_performance.gpx import GPXRoute, RouteSegment, TrackPoint
from climbing_performance.models import Bike, Rider
from climbing_performance.terrain_wind import (
    DEFAULT_MIN_EXPOSURE,
    DemGrid,
    compute_route_terrain_exposures,
    compute_upwind_terrain_cover,
    horizon_angle_to_exposure,
    sample_dem_bilinear,
)
from climbing_performance.weather import WeatherSample
from climbing_performance.workflow import (
    RouteWeatherContext,
    summarise_segmented_route_performance,
)


def _make_grid(fn, *, width=41, height=41, west=6.0, east=6.06, south=45.0, north=45.04):
    elevs = []
    for row in range(height):
        lat = north - (row / (height - 1)) * (north - south)
        for col in range(width):
            lon = west + (col / (width - 1)) * (east - west)
            elevs.append(float(fn(lat, lon)))
    return DemGrid(
        elevs=elevs,
        width=width,
        height=height,
        west_lon=west,
        east_lon=east,
        north_lat=north,
        south_lat=south,
    )


def test_flat_dem_gives_full_exposure():
    dem = _make_grid(lambda lat, lon: 500.0)
    sample = compute_upwind_terrain_cover(dem, 45.02, 6.03, wind_from_deg=270.0)
    assert sample.valid_samples > 0
    assert sample.upwind_horizon_deg == pytest.approx(0.0, abs=1e-6)
    assert sample.exposure_factor == pytest.approx(1.0, abs=1e-6)


def test_upwind_ridge_shelters_leeward_point_but_not_reverse_wind():
    # Steep ridge rising to the West (lon < 6.03)
    def ridge_west(lat, lon):
        if lon < 6.03:
            # ~1 degree lon at 45N is ~78.8 km -> 0.005 deg is ~394 m
            return 500.0 + (6.03 - lon) * 78800.0 * 0.45  # ~24 deg slope rising west
        return 500.0

    dem = _make_grid(ridge_west)
    # Wind blowing FROM West (270 deg) is blocked by the western ridge
    sheltered = compute_upwind_terrain_cover(dem, 45.02, 6.03, wind_from_deg=270.0)
    # Wind blowing FROM East (90 deg) comes over flat terrain -> unblocked
    exposed = compute_upwind_terrain_cover(dem, 45.02, 6.03, wind_from_deg=90.0)

    assert sheltered.upwind_horizon_deg > 18.0
    assert DEFAULT_MIN_EXPOSURE <= sheltered.exposure_factor < 0.55
    assert exposed.upwind_horizon_deg == pytest.approx(0.0, abs=1e-6)
    assert exposed.exposure_factor == pytest.approx(1.0, abs=1e-6)


def test_horizon_angle_to_exposure_is_monotonic_and_bounded():
    assert horizon_angle_to_exposure(-10.0) == 1.0
    assert horizon_angle_to_exposure(0.0) == 1.0
    vals = [horizon_angle_to_exposure(a) for a in (0.0, 5.0, 10.0, 20.0, 35.0, 60.0)]
    assert all(vals[i] > vals[i + 1] for i in range(len(vals) - 1))
    assert vals[-1] >= DEFAULT_MIN_EXPOSURE


def test_sample_dem_bilinear_out_of_bounds_returns_none():
    dem = _make_grid(lambda lat, lon: 100.0)
    assert sample_dem_bilinear(dem, 46.0, 6.03) is None
    assert sample_dem_bilinear(dem, 45.02, 7.0) is None
    assert sample_dem_bilinear(dem, 45.02, 6.03) == pytest.approx(100.0)


def test_route_terrain_exposure_reduces_headwind_aero_power():
    # Route heading West (270 deg) directly into a West wind (270 deg) behind a western ridge
    t0 = datetime(2026, 7, 1, 12, 0, 0, tzinfo=timezone.utc)
    t1 = datetime(2026, 7, 1, 12, 2, 0, tzinfo=timezone.utc)
    t2 = datetime(2026, 7, 1, 12, 4, 0, tzinfo=timezone.utc)
    p0 = TrackPoint(latitude=45.02, longitude=6.035, elevation_m=500.0, time=t0, distance_m=0.0)
    p1 = TrackPoint(latitude=45.02, longitude=6.032, elevation_m=520.0, time=t1, distance_m=236.0)
    p2 = TrackPoint(latitude=45.02, longitude=6.029, elevation_m=540.0, time=t2, distance_m=472.0)
    route = GPXRoute(
        points=[p0, p1, p2],
        segments=[
            RouteSegment(start=p0, end=p1, distance_m=236.0, elevation_delta_m=20.0, grade_percent=8.47, bearing_deg=270.0, elapsed_s=120.0),
            RouteSegment(start=p1, end=p2, distance_m=236.0, elevation_delta_m=20.0, grade_percent=8.47, bearing_deg=270.0, elapsed_s=120.0),
        ],
        name="Westward Climb",
    )

    # Tall ridge rising west of lon 6.035
    dem = _make_grid(
        lambda lat, lon: 500.0 + max(0.0, (6.035 - lon) * 78800.0 * 0.5)
    )
    exposures, summary = compute_route_terrain_exposures(route, dem, wind_from_deg=270.0)
    assert len(exposures) == len(route.segments)
    assert summary["mean_exposure"] < 0.6

    weather = WeatherSample(
        time=t0,
        temperature_c=20.0,
        relative_humidity_pct=50.0,
        wind_speed_m_s=8.0,
        wind_direction_deg=270.0,
        surface_pressure_hpa=1013.25,
    )
    ctx = RouteWeatherContext(
        sample=weather,
        rider_heading_deg=270.0,
        headwind_m_s=8.0,
        crosswind_m_s=0.0,
    )
    rider = Rider(mass_kg=60.0)
    bike = Bike(mass_kg=8.0, drag_coefficient=0.825, frontal_area_m2=0.4)

    unsheltered = summarise_segmented_route_performance(
        route, rider, bike, weather_context=ctx, wind_exposure_factor=1.0
    )
    sheltered = summarise_segmented_route_performance(
        route,
        rider,
        bike,
        weather_context=ctx,
        wind_exposure_factor=1.0,
        segment_wind_exposures=exposures,
    )
    assert sheltered["power_aero_w"] < unsheltered["power_aero_w"]
    assert sheltered["total_power_w"] < unsheltered["total_power_w"]
