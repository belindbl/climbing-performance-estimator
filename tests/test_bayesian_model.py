from datetime import datetime, timezone
import numpy as np
import pytest

from climbing_performance.bayesian_model import (
    ClimbObservation,
    fit_bayesian_climb_model,
    predict_climb_posterior,
    predict_route_etalon_posterior,
)
from climbing_performance.gpx import GPXRoute, RouteSegment, TrackPoint
from climbing_performance.weather import WeatherSample
from climbing_performance.workflow import RouteSegmentAdjustment


def _synthetic_observations() -> list[ClimbObservation]:
    rng = np.random.default_rng(123)
    obs: list[ClimbObservation] = []
    true_cda = 0.34
    true_crr = 0.0045
    true_bike = 8.0
    for ath_idx in range(8):
        u_i = float(rng.normal(0.0, 0.04))
        mass = float(62.0 + ath_idx * 2.5)
        for rep in range(4):
            grade = 0.055 + 0.02 * rep
            dist = 2000.0
            gain = dist * grade
            v = 6.5 - 0.6 * rep
            dur = dist / v
            rho = 1.18
            total_m = mass + true_bike
            p_phys = (total_m * 9.81 * (gain / dur) + true_crr * total_m * 9.81 * v + 0.5 * rho * true_cda * (v ** 3)) / 0.975
            p_meas = float(p_phys * np.exp(u_i + rng.normal(0.0, 0.025)))
            obs.append(
                ClimbObservation(
                    athlete_id=f"ath_{ath_idx}",
                    rider_mass_kg=mass,
                    distance_m=dist,
                    elevation_gain_m=gain,
                    duration_s=dur,
                    avg_altitude_m=400.0,
                    measured_power_w=p_meas,
                )
            )
    return obs


def test_bayesian_fit_converges_and_recovers_variance_hierarchy():
    obs = _synthetic_observations()
    fit = fit_bayesian_climb_model(obs, n_chains=2, n_warmup=800, n_draws=800, thin=2, seed=7)
    summary = fit.summary()
    assert summary["cda_m2"]["rhat"] < 1.08
    assert summary["sigma_obs_log"]["rhat"] < 1.08
    assert 0.25 < summary["cda_m2"]["mean"] < 0.45
    assert 0.01 < summary["sigma_obs_log"]["mean"] < 0.06
    assert 0.01 < summary["tau_athlete_log"]["mean"] < 0.10

    draws = predict_climb_posterior(fit, obs[0])
    assert len(draws) == len(fit.cda_draws)
    assert np.median(draws) == pytest.approx(obs[0].measured_power_w, rel=0.15)


def test_predict_route_etalon_posterior_respects_drafting_and_wind():
    obs = _synthetic_observations()
    fit = fit_bayesian_climb_model(obs, n_chains=2, n_warmup=500, n_draws=500, thin=2, seed=9)

    t0 = datetime(2026, 4, 26, 15, 0, 0, tzinfo=timezone.utc)
    t1 = datetime(2026, 4, 26, 15, 2, 0, tzinfo=timezone.utc)
    t2 = datetime(2026, 4, 26, 15, 4, 0, tzinfo=timezone.utc)
    p0 = TrackPoint(latitude=50.48, longitude=5.70, elevation_m=150.0, time=t0, distance_m=0.0)
    p1 = TrackPoint(latitude=50.487, longitude=5.70, elevation_m=225.0, time=t1, distance_m=750.0)
    p2 = TrackPoint(latitude=50.494, longitude=5.70, elevation_m=300.0, time=t2, distance_m=1500.0)
    route = GPXRoute(
        points=[p0, p1, p2],
        segments=[
            RouteSegment(start=p0, end=p1, distance_m=750.0, elevation_delta_m=75.0, grade_percent=10.0, bearing_deg=0.0, elapsed_s=120.0),
            RouteSegment(start=p1, end=p2, distance_m=750.0, elevation_delta_m=75.0, grade_percent=10.0, bearing_deg=0.0, elapsed_s=120.0),
        ],
        name="Synthetic Climb",
    )
    weather = WeatherSample(
        time=t0,
        temperature_c=15.0,
        relative_humidity_pct=50.0,
        wind_speed_m_s=5.0,
        wind_direction_deg=0.0,  # Pure headwind
        surface_pressure_hpa=1000.0,
    )
    solo_res = predict_route_etalon_posterior(fit, route, weather=weather)
    draft_res = predict_route_etalon_posterior(
        fit,
        route,
        weather=weather,
        segment_adjustments=[RouteSegmentAdjustment("3rd", 0.0, 1500.0, aero_multiplier=0.47)],
    )
    assert draft_res["wkg60_param_posterior"]["q50"] < solo_res["wkg60_param_posterior"]["q50"]
    assert solo_res["wkg60_full_predictive"]["q95"] > solo_res["wkg60_param_posterior"]["q95"]
