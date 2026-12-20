"""Fit the Bayesian hierarchical climbing model on GoldenCheetah OpenData climbs,
run Leave-One-Athlete-Out (LOAO) cross-validation, and validate the 60 kg etalon
posterior against Pogacar's 2026 La Redoute GPX.
"""

from __future__ import annotations

import csv
import io
import json
import math
from pathlib import Path
import sys

import numpy as np
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))

from climbing_performance.bayesian_model import (
    ClimbObservation,
    fit_bayesian_climb_model,
    predict_climb_posterior,
    predict_route_etalon_posterior,
)
from climbing_performance.gpx import parse_gpx
from climbing_performance.terrain_wind import DemGrid, compute_route_terrain_exposures
from climbing_performance.weather import WeatherSample
from climbing_performance.workflow import RouteSegmentAdjustment
from tools._gui_common import TILE_SIZE, decode_terrarium_rgb, fetch_cached_tile


def _lon_to_tile_x(lon: float, z: int) -> float:
    return ((lon + 180.0) / 360.0) * (1 << z)


def _lat_to_tile_y(lat: float, z: int) -> float:
    rad = math.radians(max(-85.0511, min(85.0511, lat)))
    return ((1.0 - math.asinh(math.tan(rad)) / math.pi) * 0.5) * (1 << z)


def _tile_x_to_lon(x: int, z: int) -> float:
    return (x / (1 << z)) * 360.0 - 180.0


def _tile_y_to_lat(y: int, z: int) -> float:
    n = math.pi - (2.0 * math.pi * y) / (1 << z)
    return math.degrees(math.atan(math.sinh(n)))


def load_dem_grid_for_route(route) -> DemGrid | None:
    lats = [p.latitude for p in route.points]
    lons = [p.longitude for p in route.points]
    pad = 0.35
    lat_span = max(max(lats) - min(lats), 0.01)
    lon_span = max(max(lons) - min(lons), 0.01)
    min_lat, max_lat = min(lats) - lat_span * pad, max(lats) + lat_span * pad
    min_lon, max_lon = min(lons) - lon_span * pad, max(lons) + lon_span * pad

    # Choose highest DEM zoom (<= 14) with <= 16 tiles
    best = None
    for z in range(8, 15):
        n = 1 << z
        x0 = max(0, min(n - 1, int(math.floor(_lon_to_tile_x(min_lon, z)))))
        x1 = max(0, min(n - 1, int(math.floor(_lon_to_tile_x(max_lon, z)))))
        y0 = max(0, min(n - 1, int(math.floor(_lat_to_tile_y(max_lat, z)))))
        y1 = max(0, min(n - 1, int(math.floor(_lat_to_tile_y(min_lat, z)))))
        if (x1 - x0 + 1) * (y1 - y0 + 1) <= 16:
            best = (z, x0, x1, y0, y1)
        else:
            break
    if best is None:
        return None

    z, x0, x1, y0, y1 = best
    cols = x1 - x0 + 1
    rows = y1 - y0 + 1
    grid = np.zeros((rows * TILE_SIZE, cols * TILE_SIZE), dtype=np.float64)

    for tx in range(x0, x1 + 1):
        for ty in range(y0, y1 + 1):
            try:
                raw = fetch_cached_tile("dem", z, tx, ty)
            except Exception:
                return None
            img = Image.open(io.BytesIO(raw)).convert("RGB")
            arr = np.asarray(img, dtype=np.float64)
            elev = decode_terrarium_rgb(arr)
            r0 = (ty - y0) * TILE_SIZE
            c0 = (tx - x0) * TILE_SIZE
            grid[r0 : r0 + TILE_SIZE, c0 : c0 + TILE_SIZE] = elev

    return DemGrid(
        elevs=grid.ravel(),
        width=cols * TILE_SIZE,
        height=rows * TILE_SIZE,
        west_lon=_tile_x_to_lon(x0, z),
        east_lon=_tile_x_to_lon(x1 + 1, z),
        north_lat=_tile_y_to_lat(y0, z),
        south_lat=_tile_y_to_lat(y1 + 1, z),
    )


def load_gc_observations(csv_path: Path) -> list[ClimbObservation]:
    obs: list[ClimbObservation] = []
    with csv_path.open("r", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            obs.append(
                ClimbObservation(
                    athlete_id=row["athlete_id"],
                    rider_mass_kg=float(row["athlete_weight_kg"]),
                    distance_m=float(row["distance_m"]),
                    elevation_gain_m=float(row["elevation_gain_m"]),
                    duration_s=float(row["duration_s"]),
                    avg_altitude_m=float(row["avg_altitude_m"]),
                    measured_power_w=float(row["measured_power_w"]),
                    temperature_c=float(row["avg_temp_c"]) if row.get("avg_temp_c") else None,
                )
            )
    return obs


def run_loao_cv(observations: list[ClimbObservation]) -> dict:
    """Leave-One-Athlete-Out cross-validation (zero athlete leakage)."""
    athletes = sorted({o.athlete_id for o in observations})
    y_true = []
    y_pred_med = []
    in_68 = []
    in_90 = []
    rel_errs = []

    rng = np.random.default_rng(777)
    for fold_idx, held_out in enumerate(athletes):
        train = [o for o in observations if o.athlete_id != held_out]
        test = [o for o in observations if o.athlete_id == held_out]
        fit = fit_bayesian_climb_model(
            train,
            n_chains=2,
            n_warmup=1200,
            n_draws=1200,
            thin=2,
            seed=100 + fold_idx * 17,
        )
        for o in test:
            draws = predict_climb_posterior(
                fit, o, include_athlete_effect=True, include_obs_noise=True, rng=rng
            )
            med = float(np.median(draws))
            q05, q16, q84, q95 = np.percentile(draws, [5, 16, 84, 95])
            y_true.append(o.measured_power_w)
            y_pred_med.append(med)
            in_68.append(q16 <= o.measured_power_w <= q84)
            in_90.append(q05 <= o.measured_power_w <= q95)
            rel_errs.append((med - o.measured_power_w) / o.measured_power_w * 100.0)

    yt = np.asarray(y_true)
    yp = np.asarray(y_pred_med)
    re = np.asarray(rel_errs)
    return {
        "n_folds_athletes": len(athletes),
        "n_observations": len(observations),
        "mae_w": round(float(np.mean(np.abs(yp - yt))), 2),
        "rmse_w": round(float(np.sqrt(np.mean((yp - yt) ** 2))), 2),
        "bias_pct": round(float(np.mean(re)), 2),
        "mae_pct": round(float(np.mean(np.abs(re))), 2),
        "coverage_68_pct": round(float(np.mean(in_68) * 100.0), 1),
        "coverage_90_pct": round(float(np.mean(in_90) * 100.0), 1),
    }


def main() -> None:
    gc_dir = REPO_ROOT / "data" / "goldencheetah"
    obs = load_gc_observations(gc_dir / "pro_vam_climbs.csv")
    print(f"Loaded {len(obs)} GoldenCheetah climbs across {len({o.athlete_id for o in obs})} athletes.")

    # 1. Full posterior fit
    fit = fit_bayesian_climb_model(obs, n_chains=4, n_warmup=3000, n_draws=3000, thin=2, seed=42)
    print("\n=== Full Bayesian Hierarchical Posterior (80 GoldenCheetah climbs) ===")
    print(json.dumps(fit.summary(), indent=2))
    (gc_dir / "bayesian_climb_model_fit.json").write_text(
        json.dumps(fit.to_json_dict(max_draws=500), indent=2),
        encoding="utf-8",
    )

    # 2. Leave-One-Athlete-Out CV
    print("\nRunning Leave-One-Athlete-Out CV (29 folds)...")
    loao = run_loao_cv(obs)
    print("=== Leave-One-Athlete-Out CV ===")
    print(json.dumps(loao, indent=2))

    # 3. Validate on La Redoute 2026 (Pogacar: 3rd wheel before last 1000 m, 1st wheel last 1000 m)
    route = parse_gpx(REPO_ROOT / "data" / "gpx" / "la_redoute.gpx")
    weather_raw = json.loads((REPO_ROOT / "data" / "weather" / "la_redoute_weather.json").read_text(encoding="utf-8"))
    s0 = weather_raw["samples"][0]
    from datetime import datetime
    weather = WeatherSample(
        time=datetime.fromisoformat(s0["time"]),
        temperature_c=float(s0["temperature_c"]),
        relative_humidity_pct=float(s0["relative_humidity_pct"]),
        wind_speed_m_s=float(s0["wind_speed_m_s"]),
        wind_direction_deg=float(s0["wind_direction_deg"]),
        wind_gusts_m_s=float(s0["wind_gusts_m_s"]),
        surface_pressure_hpa=None,
    )

    dem = load_dem_grid_for_route(route)
    dem_exposures = None
    dem_summary = None
    if dem is not None:
        dem_exposures, dem_summary = compute_route_terrain_exposures(route, dem, weather.wind_direction_deg)
        print("\n=== La Redoute Upwind DEM Terrain Wind Cover ===")
        print(json.dumps({k: round(v, 3) for k, v in dem_summary.items()}, indent=2))
    else:
        print("\n[note] Terrarium DEM tiles unavailable offline; running unsheltered wind fallback.")

    split_m = max(0.0, route.distance_m - 1000.0)
    adj_primary = [
        RouteSegmentAdjustment(name="3rd_wheel", start_distance_m=0.0, end_distance_m=split_m, aero_multiplier=0.47),
        RouteSegmentAdjustment(name="1st_wheel", start_distance_m=split_m, end_distance_m=route.distance_m, aero_multiplier=0.96),
    ]
    adj_moto25 = [
        RouteSegmentAdjustment(name="3rd_wheel", start_distance_m=0.0, end_distance_m=split_m, aero_multiplier=0.47),
        RouteSegmentAdjustment(
            name="1st_wheel_moto25m",
            start_distance_m=split_m,
            end_distance_m=route.distance_m,
            aero_multiplier=0.96,
            motorcycle_draft_distance_m=25.0,
        ),
    ]
    adj_moto15 = [
        RouteSegmentAdjustment(name="3rd_wheel", start_distance_m=0.0, end_distance_m=split_m, aero_multiplier=0.47),
        RouteSegmentAdjustment(
            name="1st_wheel_moto15m",
            start_distance_m=split_m,
            end_distance_m=route.distance_m,
            aero_multiplier=0.96,
            motorcycle_draft_distance_m=15.0,
        ),
    ]
    still_weather = WeatherSample(
        time=weather.time,
        temperature_c=weather.temperature_c,
        relative_humidity_pct=weather.relative_humidity_pct,
        wind_speed_m_s=0.0,
        wind_direction_deg=weather.wind_direction_deg,
        surface_pressure_hpa=None,
    )

    scenarios = {
        "primary_3rd_then_1st_dem_shelter_bike7.5kg": predict_route_etalon_posterior(
            fit, route, weather=weather, segment_adjustments=adj_primary,
            segment_wind_exposures=dem_exposures, canonical_bike_mass_kg=7.5,
        ),
        "primary_3rd_then_1st_dem_shelter_bike8.0kg": predict_route_etalon_posterior(
            fit, route, weather=weather, segment_adjustments=adj_primary,
            segment_wind_exposures=dem_exposures, canonical_bike_mass_kg=8.0,
        ),
        "unsheltered_raw_wind_bike7.5kg": predict_route_etalon_posterior(
            fit, route, weather=weather, segment_adjustments=adj_primary,
            segment_wind_exposures=None, canonical_bike_mass_kg=7.5,
        ),
        "still_air_bike7.5kg": predict_route_etalon_posterior(
            fit, route, weather=still_weather, segment_adjustments=adj_primary,
            segment_wind_exposures=None, canonical_bike_mass_kg=7.5,
            wind_speed_uncertainty_m_s=0.0,
        ),
        "with_25m_moto_last1km_bike7.5kg": predict_route_etalon_posterior(
            fit, route, weather=weather, segment_adjustments=adj_moto25,
            segment_wind_exposures=dem_exposures, canonical_bike_mass_kg=7.5,
        ),
        "with_15m_moto_last1km_bike7.5kg": predict_route_etalon_posterior(
            fit, route, weather=weather, segment_adjustments=adj_moto15,
            segment_wind_exposures=dem_exposures, canonical_bike_mass_kg=7.5,
        ),
    }

    report = {
        "benchmark_target_wkg60": [8.7, 9.3],
        "posterior_summary": fit.summary(),
        "loao_cv": loao,
        "la_redoute_dem_shelter": dem_summary,
        "la_redoute_scenarios": scenarios,
    }
    (gc_dir / "la_redoute_validation.json").write_text(json.dumps(report, indent=2), encoding="utf-8")

    print("\n=== La Redoute 2026 Validation (Target: 8.7 - 9.3 W/kg 60 kg etalon) ===")
    for name, sc in scenarios.items():
        p = sc["wkg60_param_posterior"]
        f = sc["wkg60_full_predictive"]
        c = sc["components_mean_w"]
        print(
            f"{name:44s} | med={p['q50']:.2f} W/kg "
            f"| param 90% CI=[{p['q05']:.2f}, {p['q95']:.2f}] "
            f"| full 90% PI=[{f['q05']:.2f}, {f['q95']:.2f}] "
            f"| hw={sc['mean_effective_headwind_m_s']:+.2f} m/s "
            f"| grav={c['gravity_wheel_w']:.0f}W roll={c['rolling_wheel_w']:.0f}W aero={c['aero_wheel_w']:.0f}W"
        )


if __name__ == "__main__":
    main()
