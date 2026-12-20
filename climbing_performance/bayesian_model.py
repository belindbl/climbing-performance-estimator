"""Physics-informed Bayesian hierarchical model for cycling climbing power estimation.

Fits a hierarchical log-normal physics model to measured climb power data via
multi-chain Metropolis-within-Gibbs MCMC (exact conjugate Gibbs updates for
per-athlete nuisance offsets and global log-bias; adaptive Metropolis-Hastings
for physical parameters and variance components), then projects posterior draws
onto a canonical 60 kg etalon reference rider for any segmented GPX climb.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import math
from pathlib import Path
from typing import Sequence

import numpy as np

from climbing_performance.gpx import GPXRoute
from climbing_performance.metrics import (
    DEFAULT_DRIVETRAIN_EFFICIENCY,
    DEFAULT_WIND_HEIGHT_FACTOR,
    GRAVITY_M_S2,
    air_density_at_altitude,
    air_density_from_weather,
)
from climbing_performance.weather import WeatherSample, wind_to_components
from climbing_performance.workflow import (
    RouteSegmentAdjustment,
    _validated_adjustments,
    motorcycle_draft_aero_multiplier,
)

G = GRAVITY_M_S2
DEFAULT_DRIVETRAIN_EFF = DEFAULT_DRIVETRAIN_EFFICIENCY
STANDARD_ETALON_MASS_KG = 60.0


@dataclass(frozen=True)
class ClimbObservation:
    """Single climb training observation with measured power."""

    athlete_id: str
    rider_mass_kg: float
    distance_m: float
    elevation_gain_m: float
    duration_s: float
    avg_altitude_m: float
    measured_power_w: float
    headwind_m_s: float = 0.0
    aero_multiplier: float = 1.0
    temperature_c: float | None = None


@dataclass(frozen=True)
class BayesianClimbModelFit:
    """Posterior draws and convergence diagnostics from multi-chain MCMC."""

    cda_draws: np.ndarray
    crr_draws: np.ndarray
    bike_mass_draws: np.ndarray
    beta0_draws: np.ndarray
    tau_u_draws: np.ndarray
    sigma_obs_draws: np.ndarray
    athlete_ids: tuple[str, ...]
    athlete_u_mean: dict[str, float]
    athlete_u_std: dict[str, float]
    rhat: dict[str, float]
    ess: dict[str, float]
    n_chains: int
    n_draws_per_chain: int
    drivetrain_eff: float = DEFAULT_DRIVETRAIN_EFF

    def summary(self) -> dict[str, dict[str, float]]:
        params = {
            "cda_m2": self.cda_draws,
            "crr": self.crr_draws,
            "bike_mass_kg": self.bike_mass_draws,
            "beta0_log": self.beta0_draws,
            "tau_athlete_log": self.tau_u_draws,
            "sigma_obs_log": self.sigma_obs_draws,
        }
        out: dict[str, dict[str, float]] = {}
        for name, arr in params.items():
            out[name] = {
                "mean": round(float(np.mean(arr)), 5),
                "sd": round(float(np.std(arr)), 5),
                "q05": round(float(np.percentile(arr, 5)), 5),
                "q50": round(float(np.percentile(arr, 50)), 5),
                "q95": round(float(np.percentile(arr, 95)), 5),
                "rhat": round(float(self.rhat.get(name, float("nan"))), 4),
                "ess": round(float(self.ess.get(name, float("nan"))), 1),
            }
        return out

    def to_json_dict(self, *, max_draws: int = 500) -> dict:
        n = len(self.cda_draws)
        idx = np.linspace(0, n - 1, min(n, max_draws), dtype=int)
        return {
            "drivetrain_eff": self.drivetrain_eff,
            "summary": self.summary(),
            "draws": {
                "cda_m2": [round(float(x), 5) for x in self.cda_draws[idx]],
                "crr": [round(float(x), 6) for x in self.crr_draws[idx]],
                "bike_mass_kg": [round(float(x), 4) for x in self.bike_mass_draws[idx]],
                "beta0_log": [round(float(x), 5) for x in self.beta0_draws[idx]],
                "tau_athlete_log": [round(float(x), 5) for x in self.tau_u_draws[idx]],
                "sigma_obs_log": [round(float(x), 5) for x in self.sigma_obs_draws[idx]],
            },
        }


def _observation_air_density(obs: ClimbObservation) -> float:
    alt = max(0.0, obs.avg_altitude_m)
    if obs.temperature_c is not None and math.isfinite(obs.temperature_c):
        p_hpa = 1013.25 * math.pow(1.0 - (0.0065 * alt) / 288.15, 5.25588)
        return air_density_from_weather(
            temperature_c=obs.temperature_c,
            pressure_hpa=p_hpa,
            relative_humidity_pct=50.0,
        )
    return air_density_at_altitude(alt)


def _physics_power_vec(
    rider_mass: np.ndarray,
    v_horiz: np.ndarray,
    v_vert: np.ndarray,
    rho: np.ndarray,
    headwind: np.ndarray,
    aero_mult: np.ndarray,
    *,
    cda: float,
    crr: float,
    bike_mass: float,
    drivetrain_eff: float,
) -> np.ndarray:
    total_mass = rider_mass + bike_mass
    v_road = np.hypot(v_horiz, v_vert)
    v_air = v_road + headwind
    p_grav = total_mass * G * v_vert
    p_roll = crr * total_mass * G * v_horiz
    p_aero = 0.5 * rho * cda * aero_mult * v_air * np.abs(v_air) * v_road
    return np.maximum(1.0, (p_grav + p_roll + p_aero) / drivetrain_eff)


def _split_rhat(chains_2d: np.ndarray) -> float:
    """Compute split-Rhat for array of shape (n_chains, n_draws)."""
    m_orig, n_orig = chains_2d.shape
    half = n_orig // 2
    if half < 4:
        return float("nan")
    split = np.vstack([chains_2d[:, :half], chains_2d[:, half : 2 * half]])
    m, n = split.shape
    chain_means = np.mean(split, axis=1)
    chain_vars = np.var(split, axis=1, ddof=1)
    w = float(np.mean(chain_vars))
    b = float(n * np.var(chain_means, ddof=1))
    if w <= 1e-18:
        return 1.0
    var_hat = ((n - 1.0) / n) * w + (1.0 / n) * b
    return math.sqrt(max(1.0, var_hat / w))


def _bulk_ess(chains_2d: np.ndarray) -> float:
    """Estimate effective sample size via initial positive autocorrelation sequence."""
    m, n = chains_2d.shape
    if n < 10:
        return float(m * n)
    grand_var = float(np.var(chains_2d, ddof=1))
    if grand_var <= 1e-18:
        return float(m * n)
    max_lag = min(n // 2, 200)
    ac_sum = 0.0
    for lag in range(1, max_lag):
        covs = []
        for c in range(m):
            x = chains_2d[c] - np.mean(chains_2d[c])
            covs.append(float(np.dot(x[:-lag], x[lag:]) / n))
        rho_lag = float(np.mean(covs)) / grand_var
        if rho_lag <= 0.0:
            break
        ac_sum += rho_lag
    return float((m * n) / max(1.0, 1.0 + 2.0 * ac_sum))


def fit_bayesian_climb_model(
    observations: Sequence[ClimbObservation],
    *,
    n_chains: int = 4,
    n_warmup: int = 2500,
    n_draws: int = 2500,
    thin: int = 2,
    drivetrain_eff: float = DEFAULT_DRIVETRAIN_EFF,
    seed: int = 42,
) -> BayesianClimbModelFit:
    """Fit the physics-informed Bayesian hierarchical climbing model via MCMC.

    Priors (weakly informative, physically grounded):
    - ``cda ~ TruncNormal(0.33, 0.04^2, [0.20, 0.50])``
    - ``crr ~ TruncNormal(0.0045, 0.0012^2, [0.0020, 0.0100])``
    - ``bike_mass ~ TruncNormal(8.0, 0.7^2, [6.5, 11.0])``
    - ``beta0 ~ Normal(0.0, 0.025^2)``
    - ``tau_u ~ HalfNormal(0.08)`` (between-athlete log-SD)
    - ``sigma_obs ~ HalfNormal(0.08)`` (within-athlete log-SD)
    - ``u_j | tau_u ~ Normal(0, tau_u^2)`` for each athlete ``j``
    """
    if len(observations) < 5:
        raise ValueError("At least 5 climb observations are required to fit the model.")

    athlete_ids = tuple(sorted({obs.athlete_id for obs in observations}))
    ath_to_idx = {aid: i for i, aid in enumerate(athlete_ids)}
    n_obs = len(observations)
    n_ath = len(athlete_ids)

    ath_idx = np.array([ath_to_idx[obs.athlete_id] for obs in observations], dtype=int)
    rider_mass = np.array([obs.rider_mass_kg for obs in observations], dtype=float)
    v_road = np.array([obs.distance_m / obs.duration_s for obs in observations], dtype=float)
    v_vert = np.array([obs.elevation_gain_m / obs.duration_s for obs in observations], dtype=float)
    rho = np.array(
        [_observation_air_density(obs) for obs in observations],
        dtype=float,
    )
    headwind = np.array([obs.headwind_m_s for obs in observations], dtype=float)
    aero_mult = np.array([obs.aero_multiplier for obs in observations], dtype=float)
    log_y = np.log(np.array([obs.measured_power_w for obs in observations], dtype=float))

    ath_counts = np.bincount(ath_idx, minlength=n_ath).astype(float)

    # Prior hyperparameters
    cda_mu, cda_sd, cda_lo, cda_hi = 0.33, 0.04, 0.20, 0.50
    crr_mu, crr_sd, crr_lo, crr_hi = 0.0045, 0.0012, 0.0020, 0.0100
    bm_mu, bm_sd, bm_lo, bm_hi = 8.0, 0.7, 6.5, 11.0
    beta0_sd = 0.025
    tau_prior_sd = 0.08
    sigma_prior_sd = 0.08

    n_kept = n_draws // thin
    cda_chains = np.zeros((n_chains, n_kept), dtype=float)
    crr_chains = np.zeros((n_chains, n_kept), dtype=float)
    bm_chains = np.zeros((n_chains, n_kept), dtype=float)
    b0_chains = np.zeros((n_chains, n_kept), dtype=float)
    tau_chains = np.zeros((n_chains, n_kept), dtype=float)
    sig_chains = np.zeros((n_chains, n_kept), dtype=float)
    u_accum = np.zeros((n_chains * n_kept, n_ath), dtype=float)

    def log_prior_phys(cda: float, crr: float, bm: float) -> float:
        if not (cda_lo <= cda <= cda_hi and crr_lo <= crr <= crr_hi and bm_lo <= bm <= bm_hi):
            return -np.inf
        return (
            -0.5 * ((cda - cda_mu) / cda_sd) ** 2
            - 0.5 * ((crr - crr_mu) / crr_sd) ** 2
            - 0.5 * ((bm - bm_mu) / bm_sd) ** 2
        )

    for c_idx in range(n_chains):
        rng = np.random.default_rng(seed + 1009 * c_idx)
        # Dispersed initial values per chain
        cda = float(np.clip(cda_mu + rng.normal(0.0, 0.02), cda_lo + 0.01, cda_hi - 0.01))
        crr = float(np.clip(crr_mu + rng.normal(0.0, 0.0006), crr_lo + 0.0002, crr_hi - 0.0002))
        bm = float(np.clip(bm_mu + rng.normal(0.0, 0.4), bm_lo + 0.2, bm_hi - 0.2))
        beta0 = float(rng.normal(0.0, 0.01))
        tau_u = float(max(0.02, 0.06 + rng.normal(0.0, 0.015)))
        sigma_obs = float(max(0.02, 0.05 + rng.normal(0.0, 0.015)))
        u = rng.normal(0.0, 0.02, size=n_ath)

        log_p = np.log(
            _physics_power_vec(
                rider_mass, v_road, v_vert, rho, headwind, aero_mult,
                cda=cda, crr=crr, bike_mass=bm, drivetrain_eff=drivetrain_eff,
            )
        )

        # Proposal scales (adapted during warmup only for valid MCMC detailed balance)
        step_phys = np.array([0.022, 0.0007, 0.45], dtype=float)
        step_log_sig = 0.14
        step_log_tau = 0.22
        acc_phys = 0

        total_iters = n_warmup + n_draws
        for it in range(total_iters):
            inv_sig2 = 1.0 / (sigma_obs * sigma_obs)
            inv_tau2 = 1.0 / (tau_u * tau_u)

            # 1. Exact conjugate Gibbs update for athlete random effects u_j
            resid_no_u = log_y - log_p - beta0
            sum_by_ath = np.bincount(ath_idx, weights=resid_no_u, minlength=n_ath)
            prec_u = ath_counts * inv_sig2 + inv_tau2
            mean_u = (sum_by_ath * inv_sig2) / prec_u
            u = mean_u + rng.normal(size=n_ath) / np.sqrt(prec_u)
            u_obs = u[ath_idx]

            # 2. Exact conjugate Gibbs update for global log-bias beta0
            resid_no_b0 = log_y - log_p - u_obs
            prec_b0 = n_obs * inv_sig2 + 1.0 / (beta0_sd * beta0_sd)
            mean_b0 = (float(np.sum(resid_no_b0)) * inv_sig2) / prec_b0
            beta0 = float(mean_b0 + rng.normal() / math.sqrt(prec_b0))

            # 3. Metropolis-Hastings update for physical parameters (cda, crr, bike_mass)
            prop = np.array([cda, crr, bm]) + rng.normal(size=3) * step_phys
            lp_prop = log_prior_phys(prop[0], prop[1], prop[2])
            if math.isfinite(lp_prop):
                log_p_prop = np.log(
                    _physics_power_vec(
                        rider_mass, v_road, v_vert, rho, headwind, aero_mult,
                        cda=prop[0], crr=prop[1], bike_mass=prop[2], drivetrain_eff=drivetrain_eff,
                    )
                )
                r_curr = log_y - log_p - beta0 - u_obs
                r_prop = log_y - log_p_prop - beta0 - u_obs
                lp_curr = log_prior_phys(cda, crr, bm)
                ll_diff = -0.5 * inv_sig2 * (float(np.dot(r_prop, r_prop)) - float(np.dot(r_curr, r_curr)))
                if math.log(rng.random()) < (lp_prop - lp_curr + ll_diff):
                    cda, crr, bm = float(prop[0]), float(prop[1]), float(prop[2])
                    log_p = log_p_prop
                    acc_phys += 1

            # 4. Log-scale MH update for sigma_obs (with HalfNormal prior + Jacobian)
            r_full = log_y - log_p - beta0 - u_obs
            rss = float(np.dot(r_full, r_full))
            log_sig_curr = math.log(sigma_obs)
            log_sig_prop = log_sig_curr + rng.normal(0.0, step_log_sig)
            sig_prop = math.exp(log_sig_prop)
            if 1e-4 < sig_prop < 1.0:
                ll_curr = -n_obs * log_sig_curr - 0.5 * rss / (sigma_obs * sigma_obs)
                ll_prop = -n_obs * log_sig_prop - 0.5 * rss / (sig_prop * sig_prop)
                pr_curr = -0.5 * (sigma_obs / sigma_prior_sd) ** 2 + log_sig_curr
                pr_prop = -0.5 * (sig_prop / sigma_prior_sd) ** 2 + log_sig_prop
                if math.log(rng.random()) < (ll_prop + pr_prop - ll_curr - pr_curr):
                    sigma_obs = sig_prop

            # 5. Log-scale MH update for tau_u (between-athlete SD, HalfNormal prior + Jacobian)
            uss = float(np.dot(u, u))
            log_tau_curr = math.log(tau_u)
            log_tau_prop = log_tau_curr + rng.normal(0.0, step_log_tau)
            tau_prop = math.exp(log_tau_prop)
            if 1e-4 < tau_prop < 1.0:
                ll_curr = -n_ath * log_tau_curr - 0.5 * uss / (tau_u * tau_u)
                ll_prop = -n_ath * log_tau_prop - 0.5 * uss / (tau_prop * tau_prop)
                pr_curr = -0.5 * (tau_u / tau_prior_sd) ** 2 + log_tau_curr
                pr_prop = -0.5 * (tau_prop / tau_prior_sd) ** 2 + log_tau_prop
                if math.log(rng.random()) < (ll_prop + pr_prop - ll_curr - pr_curr):
                    tau_u = tau_prop

            # Gentle Robbins-Monro step-size tuning during first 80% of warmup
            if it < int(n_warmup * 0.8) and (it + 1) % 100 == 0:
                rate = acc_phys / 100.0
                if rate < 0.22:
                    step_phys *= 0.85
                elif rate > 0.42:
                    step_phys *= 1.18
                acc_phys = 0
            elif it == n_warmup - 1:
                acc_phys = 0

            if it >= n_warmup and ((it - n_warmup) % thin == 0):
                k = (it - n_warmup) // thin
                if k < n_kept:
                    cda_chains[c_idx, k] = cda
                    crr_chains[c_idx, k] = crr
                    bm_chains[c_idx, k] = bm
                    b0_chains[c_idx, k] = beta0
                    tau_chains[c_idx, k] = tau_u
                    sig_chains[c_idx, k] = sigma_obs
                    u_accum[c_idx * n_kept + k] = u

    param_chains = {
        "cda_m2": cda_chains,
        "crr": crr_chains,
        "bike_mass_kg": bm_chains,
        "beta0_log": b0_chains,
        "tau_athlete_log": tau_chains,
        "sigma_obs_log": sig_chains,
    }
    rhat = {k: _split_rhat(v) for k, v in param_chains.items()}
    ess = {k: _bulk_ess(v) for k, v in param_chains.items()}

    u_mean_arr = np.mean(u_accum, axis=0)
    u_std_arr = np.std(u_accum, axis=0)
    return BayesianClimbModelFit(
        cda_draws=cda_chains.ravel(),
        crr_draws=crr_chains.ravel(),
        bike_mass_draws=bm_chains.ravel(),
        beta0_draws=b0_chains.ravel(),
        tau_u_draws=tau_chains.ravel(),
        sigma_obs_draws=sig_chains.ravel(),
        athlete_ids=athlete_ids,
        athlete_u_mean={aid: float(u_mean_arr[i]) for i, aid in enumerate(athlete_ids)},
        athlete_u_std={aid: float(u_std_arr[i]) for i, aid in enumerate(athlete_ids)},
        rhat=rhat,
        ess=ess,
        n_chains=n_chains,
        n_draws_per_chain=n_kept,
        drivetrain_eff=drivetrain_eff,
    )


def predict_climb_posterior(
    fit: BayesianClimbModelFit,
    obs: ClimbObservation,
    *,
    include_athlete_effect: bool = True,
    include_obs_noise: bool = True,
    rng: np.random.Generator | None = None,
) -> np.ndarray:
    """Return posterior predictive power draws (W) for a single ``ClimbObservation``."""
    gen = rng or np.random.default_rng(12345)
    n_draws = len(fit.cda_draws)
    v_horiz = obs.distance_m / obs.duration_s
    v_vert = obs.elevation_gain_m / obs.duration_s
    v_road = math.hypot(v_horiz, v_vert)
    v_air = v_road + obs.headwind_m_s
    rho = _observation_air_density(obs)

    total_mass = obs.rider_mass_kg + fit.bike_mass_draws
    p_grav = total_mass * G * v_vert
    p_roll = fit.crr_draws * total_mass * G * v_horiz
    p_aero = 0.5 * rho * fit.cda_draws * obs.aero_multiplier * v_air * abs(v_air) * v_road
    log_mu = np.log(np.maximum(1.0, (p_grav + p_roll + p_aero) / fit.drivetrain_eff)) + fit.beta0_draws

    if include_athlete_effect:
        if obs.athlete_id in fit.athlete_u_mean:
            log_mu = log_mu + gen.normal(
                fit.athlete_u_mean[obs.athlete_id],
                fit.athlete_u_std[obs.athlete_id],
                size=n_draws,
            )
        else:
            log_mu = log_mu + gen.normal(0.0, fit.tau_u_draws)
    if include_obs_noise:
        log_mu = log_mu + gen.normal(0.0, fit.sigma_obs_draws)
    return np.exp(log_mu)


def predict_route_etalon_posterior(
    fit: BayesianClimbModelFit,
    route: GPXRoute,
    *,
    weather: WeatherSample,
    segment_adjustments: Sequence[RouteSegmentAdjustment] = (),
    segment_wind_exposures: Sequence[float] | None = None,
    etalon_mass_kg: float = STANDARD_ETALON_MASS_KG,
    canonical_bike_mass_kg: float = 7.5,
    wind_speed_uncertainty_m_s: float = 1.0,
    wind_height_factor: float = DEFAULT_WIND_HEIGHT_FACTOR,
    cda_etalon_scale: float = 1.0,
    seed: int = 2026,
) -> dict:
    """Forward-simulate the canonical 60 kg etalon posterior across a segmented GPX route.

    Returns both:
    - ``param_only``: posterior uncertainty from ``(CdA, Crr, beta0)`` + wind uncertainty
      (standardised rider mass & bike mass fixed by definition of the 60 kg etalon).
    - ``full_predictive``: adds the empirical within-athlete observation/environment SD
      ``sigma_obs`` learned from GoldenCheetah climbs.
    """
    if route.start_time is None or route.end_time is None:
        raise ValueError("Route must contain timestamps.")
    if segment_wind_exposures is not None and len(segment_wind_exposures) != len(route.segments):
        raise ValueError("segment_wind_exposures length must match len(route.segments).")

    # Air density from weather (using barometric altitude pressure fallback if surface_pressure_hpa is None)
    elevs = [p.elevation_m for p in route.points if p.elevation_m is not None]
    avg_alt = (sum(elevs) / len(elevs)) if elevs else 0.0
    if weather.surface_pressure_hpa is not None:
        rho = air_density_from_weather(
            temperature_c=weather.temperature_c,
            pressure_hpa=weather.surface_pressure_hpa,
            relative_humidity_pct=weather.relative_humidity_pct,
        )
    else:
        # Standard hypsometric surface pressure at climb elevation + moist-air density
        p_hpa = 1013.25 * math.pow(1.0 - (0.0065 * max(0.0, avg_alt)) / 288.15, 5.25588)
        rho = air_density_from_weather(
            temperature_c=weather.temperature_c,
            pressure_hpa=p_hpa,
            relative_humidity_pct=weather.relative_humidity_pct,
        )

    validated_adjustments = _validated_adjustments(
        list(segment_adjustments), route.distance_m
    )

    # Pre-slice GPX segments against drafting adjustments once for fast vectorized evaluation
    seg_elapsed: list[float] = []
    seg_dist: list[float] = []
    seg_elev: list[float] = []
    seg_v_road: list[float] = []
    seg_hw_unit: list[float] = []  # headwind per 1 m/s of ambient wind, including height & terrain exposure
    seg_aero_mult: list[float] = []

    cum_dist = 0.0
    for idx, seg in enumerate(route.segments):
        s0 = cum_dist
        s1 = cum_dist + seg.distance_m
        cum_dist = s1
        if seg.elapsed_s is None or seg.elapsed_s <= 0 or seg.distance_m <= 0:
            continue

        raw_hw_unit, _ = wind_to_components(
            wind_speed_m_s=1.0,
            wind_direction_deg=weather.wind_direction_deg,
            rider_heading_deg=seg.bearing_deg,
        )
        exposure = segment_wind_exposures[idx] if segment_wind_exposures is not None else 1.0
        hw_unit = raw_hw_unit * wind_height_factor * exposure
        elev_d = seg.elevation_delta_m or 0.0
        v_r = math.hypot(seg.distance_m, elev_d) / seg.elapsed_s

        # Resolve non-overlapping adjustments (default solo = 1.0)
        slices: list[tuple[float, float]] = []
        covered = 0.0
        for adj in validated_adjustments:
            ov0 = max(s0, adj.start_distance_m)
            ov1 = min(s1, adj.end_distance_m)
            if ov1 > ov0:
                if adj.motorcycle_draft_distance_m is not None:
                    mult = adj.aero_multiplier * motorcycle_draft_aero_multiplier(adj.motorcycle_draft_distance_m)
                else:
                    mult = adj.aero_multiplier
                slices.append((ov1 - ov0, mult))
                covered += ov1 - ov0
        if seg.distance_m - covered > 1e-6:
            slices.append((seg.distance_m - covered, 1.0))

        for dist_part, mult in slices:
            frac = dist_part / seg.distance_m
            seg_elapsed.append(seg.elapsed_s * frac)
            seg_dist.append(dist_part)
            seg_elev.append(elev_d * frac)
            seg_v_road.append(v_r)
            seg_hw_unit.append(hw_unit)
            seg_aero_mult.append(mult)

    dt_arr = np.asarray(seg_elapsed, dtype=float)
    d_arr = np.asarray(seg_dist, dtype=float)
    dz_arr = np.asarray(seg_elev, dtype=float)
    vr_arr = np.asarray(seg_v_road, dtype=float)
    hw_u_arr = np.asarray(seg_hw_unit, dtype=float)
    am_arr = np.asarray(seg_aero_mult, dtype=float)
    total_time_s = float(np.sum(dt_arr))

    rng = np.random.default_rng(seed)
    n_draws = len(fit.cda_draws)
    total_mass = etalon_mass_kg + canonical_bike_mass_kg

    # Constant gravity work across draws for fixed etalon + canonical bike mass
    grav_work_seg = total_mass * G * dz_arr  # shape (S,)

    # Sample ambient wind speed perturbation around reported weather wind speed
    wind_draws = np.maximum(
        0.0,
        weather.wind_speed_m_s + rng.normal(0.0, wind_speed_uncertainty_m_s, size=n_draws),
    )

    p_draws = np.zeros(n_draws, dtype=float)
    p_grav_mean = float(np.sum(np.maximum(0.0, grav_work_seg))) / total_time_s
    p_roll_draws = np.zeros(n_draws, dtype=float)
    p_aero_draws = np.zeros(n_draws, dtype=float)

    for k in range(n_draws):
        cda_k = fit.cda_draws[k] * cda_etalon_scale
        crr_k = fit.crr_draws[k]
        v_air = vr_arr + wind_draws[k] * hw_u_arr
        roll_w = crr_k * total_mass * G * d_arr
        aero_w = 0.5 * rho * cda_k * am_arr * v_air * np.abs(v_air) * vr_arr * dt_arr
        net_w = np.maximum(0.0, grav_work_seg + roll_w + aero_w)
        mech_p = float(np.sum(net_w)) / total_time_s
        p_roll_draws[k] = float(np.sum(roll_w)) / total_time_s
        p_aero_draws[k] = float(np.sum(aero_w)) / total_time_s
        p_draws[k] = (mech_p / fit.drivetrain_eff) * math.exp(fit.beta0_draws[k])

    # Full predictive adds within-climb environmental residual sigma_obs
    p_full_draws = p_draws * np.exp(rng.normal(0.0, fit.sigma_obs_draws))

    wkg_param = p_draws / etalon_mass_kg
    wkg_full = p_full_draws / etalon_mass_kg

    def _quantiles(arr: np.ndarray) -> dict[str, float]:
        return {
            "mean": round(float(np.mean(arr)), 3),
            "sd": round(float(np.std(arr)), 3),
            "q05": round(float(np.percentile(arr, 5)), 3),
            "q16": round(float(np.percentile(arr, 16)), 3),
            "q50": round(float(np.percentile(arr, 50)), 3),
            "q84": round(float(np.percentile(arr, 84)), 3),
            "q95": round(float(np.percentile(arr, 95)), 3),
        }

    mean_hw = float(np.sum(weather.wind_speed_m_s * hw_u_arr * dt_arr) / total_time_s)
    return {
        "route_name": route.name,
        "distance_m": round(float(np.sum(d_arr)), 1),
        "ascent_m": round(float(np.sum(np.maximum(0.0, dz_arr))), 1),
        "duration_s": round(total_time_s, 1),
        "vam_m_h": round(float(np.sum(np.maximum(0.0, dz_arr)) / (total_time_s / 3600.0)), 1),
        "air_density_kg_m3": round(rho, 4),
        "mean_effective_headwind_m_s": round(mean_hw, 3),
        "etalon_mass_kg": etalon_mass_kg,
        "canonical_bike_mass_kg": canonical_bike_mass_kg,
        "drivetrain_eff": fit.drivetrain_eff,
        "components_mean_w": {
            "gravity_wheel_w": round(p_grav_mean, 1),
            "rolling_wheel_w": round(float(np.mean(p_roll_draws)), 1),
            "aero_wheel_w": round(float(np.mean(p_aero_draws)), 1),
            "total_crank_w": round(float(np.mean(p_draws)), 1),
        },
        "power_w_param_posterior": _quantiles(p_draws),
        "wkg60_param_posterior": _quantiles(wkg_param),
        "wkg60_full_predictive": _quantiles(wkg_full),
    }
