from __future__ import annotations

from dataclasses import asdict, dataclass
import math
from statistics import median
from typing import Any

from climbing_performance.gpx import GPXRoute
from climbing_performance.metrics import (
    DEFAULT_DRIVETRAIN_EFFICIENCY,
    GRAVITY_M_S2,
)

DEFAULT_RIDER_MASS_KG = 66.0
DEFAULT_BIKE_MASS_KG = 7.2
DEFAULT_CDA_M2 = 0.30
DEFAULT_CRR = 0.004
DEFAULT_AIR_DENSITY_KG_M3 = 1.20


@dataclass(frozen=True)
class AttackThresholds:
    """Configurable thresholds for detecting sustained uphill attacks/accelerations."""

    min_power_surge_pct: float = 20.0
    min_power_delta_w: float = 90.0
    min_duration_s: float = 6.0
    min_grade_pct: float = 1.0
    smoothing_s: float = 5.0
    baseline_window_s: float = 25.0
    baseline_gap_s: float = 3.0
    merge_gap_s: float = 4.0
    backtrack_s: float = 8.0


@dataclass(frozen=True)
class SamplingDiagnostics:
    point_count: int
    timed_point_count: int
    median_dt_s: float | None
    max_gap_s: float | None
    is_sparse: bool


@dataclass(frozen=True)
class TelemetrySeries:
    total_distance_m: float
    duration_s: float
    smoothing_s: float
    distance_m: list[float]
    remaining_m: list[float]
    elapsed_s: list[float]
    time_iso: list[str | None]
    elevation_m: list[float | None]
    grade_pct: list[float | None]
    speed_kmh: list[float | None]
    speed_smooth_kmh: list[float | None]
    accel_m_s2: list[float | None]
    vam_m_h: list[float | None]
    steady_power_w: list[float | None]
    kinetic_power_w: list[float | None]
    total_power_w: list[float | None]
    cadence_rpm: list[float | None]
    heart_rate_bpm: list[float | None]
    power_w: list[float | None]
    temperature_c: list[float | None]
    available_channels: list[str]
    sampling: SamplingDiagnostics


@dataclass(frozen=True)
class AttackEvent:
    index: int
    start_distance_m: float
    start_remaining_m: float
    end_distance_m: float
    end_remaining_m: float
    start_elapsed_s: float
    end_elapsed_s: float
    duration_s: float
    start_time_iso: str | None
    baseline_power_w: float
    avg_power_w: float
    peak_power_w: float
    power_surge_pct: float
    power_delta_w: float
    speed_start_kmh: float | None
    speed_peak_kmh: float | None
    cadence_start_rpm: float | None
    cadence_peak_rpm: float | None
    avg_grade_pct: float | None
    signals: list[str]


def _rolling_window_indices(elapsed: list[float], idx: int, window_s: float) -> tuple[int, int]:
    """Return [lo, hi] inclusive indices centered or trailing within window_s."""
    t_now = elapsed[idx]
    lo = idx
    while lo > 0 and (t_now - elapsed[lo - 1]) <= window_s:
        lo -= 1
    return lo, idx


def _centered_average(
    values: list[float | None],
    elapsed: list[float],
    half_window_s: float,
) -> list[float | None]:
    n = len(values)
    out: list[float | None] = [None] * n
    for i in range(n):
        t_i = elapsed[i]
        acc = 0.0
        count = 0
        j = i
        while j >= 0 and (t_i - elapsed[j]) <= half_window_s:
            v = values[j]
            if v is not None and math.isfinite(v):
                acc += v
                count += 1
            j -= 1
        j = i + 1
        while j < n and (elapsed[j] - t_i) <= half_window_s:
            v = values[j]
            if v is not None and math.isfinite(v):
                acc += v
                count += 1
            j += 1
        if count > 0:
            out[i] = acc / count
    return out


def compute_telemetry_series(
    route: GPXRoute,
    *,
    rider_mass_kg: float = DEFAULT_RIDER_MASS_KG,
    bike_mass_kg: float = DEFAULT_BIKE_MASS_KG,
    cda_m2: float = DEFAULT_CDA_M2,
    crr: float = DEFAULT_CRR,
    air_density_kg_m3: float = DEFAULT_AIR_DENSITY_KG_M3,
    drivetrain_efficiency: float = DEFAULT_DRIVETRAIN_EFFICIENCY,
    smoothing_s: float = 5.0,
) -> TelemetrySeries:
    """Compute aligned 1-point telemetry series (raw GPX + derived kinematics + modeled power)."""
    points = route.points
    n = len(points)
    total_distance_m = route.distance_m
    total_mass_kg = rider_mass_kg + bike_mass_kg
    smooth_s = max(1.0, float(smoothing_s))

    timed_points = [p for p in points if p.time is not None]
    dts: list[float] = []
    for seg in route.segments:
        if seg.elapsed_s is not None and seg.elapsed_s > 0.0:
            dts.append(seg.elapsed_s)

    median_dt = float(median(dts)) if dts else None
    max_gap = float(max(dts)) if dts else None
    sampling = SamplingDiagnostics(
        point_count=n,
        timed_point_count=len(timed_points),
        median_dt_s=round(median_dt, 3) if median_dt is not None else None,
        max_gap_s=round(max_gap, 3) if max_gap is not None else None,
        is_sparse=(median_dt is None or median_dt > 2.5 or (max_gap is not None and max_gap > 10.0)),
    )

    t0 = route.start_time
    has_times = t0 is not None and route.end_time is not None and len(dts) > 0
    duration_s = (
        (route.end_time - t0).total_seconds()
        if (t0 is not None and route.end_time is not None)
        else 0.0
    )

    distance_m = [p.distance_m for p in points]
    remaining_m = [max(0.0, total_distance_m - p.distance_m) for p in points]
    elapsed_s = [
        (p.time - t0).total_seconds() if (has_times and p.time is not None and t0 is not None) else 0.0
        for p in points
    ]
    time_iso = [p.time.isoformat() if p.time is not None else None for p in points]
    elevation_m = [p.elevation_m for p in points]
    cadence_rpm = [p.cadence_rpm for p in points]
    heart_rate_bpm = [p.heart_rate_bpm for p in points]
    power_w = [p.power_w for p in points]
    temperature_c = [p.temperature_c for p in points]

    raw_speed_ms: list[float | None] = [None] * n
    raw_speed_kmh: list[float | None] = [None] * n

    if has_times:
        for i in range(1, n):
            dt = elapsed_s[i] - elapsed_s[i - 1]
            ds = distance_m[i] - distance_m[i - 1]
            if dt > 0.0 and ds >= 0.0:
                v = ds / dt
                raw_speed_ms[i] = v
                raw_speed_kmh[i] = v * 3.6
        if n > 1 and raw_speed_ms[1] is not None:
            raw_speed_ms[0] = raw_speed_ms[1]
            raw_speed_kmh[0] = raw_speed_kmh[1]

    # 3s centered speed smoothing for readable velocity & acceleration
    smooth_speed_ms = _centered_average(raw_speed_ms, elapsed_s, 1.5) if has_times else [None] * n
    speed_smooth_kmh = [v * 3.6 if v is not None else None for v in smooth_speed_ms]

    accel_m_s2: list[float | None] = [None] * n
    if has_times:
        for i in range(n):
            i0 = max(0, i - 1)
            i1 = min(n - 1, i + 1)
            dt = elapsed_s[i1] - elapsed_s[i0]
            v0 = smooth_speed_ms[i0]
            v1 = smooth_speed_ms[i1]
            if dt > 0.0 and v0 is not None and v1 is not None:
                accel_m_s2[i] = (v1 - v0) / dt

    grade_pct: list[float | None] = [None] * n
    vam_m_h: list[float | None] = [None] * n
    steady_power_w: list[float | None] = [None] * n
    kinetic_power_w: list[float | None] = [None] * n
    total_power_w: list[float | None] = [None] * n

    if has_times:
        for i in range(n):
            lo, hi = _rolling_window_indices(elapsed_s, i, smooth_s)
            dt = elapsed_s[hi] - elapsed_s[lo]
            ds = distance_m[hi] - distance_m[lo]
            if dt <= 0.0 or ds <= 0.0:
                continue

            v_horiz = ds / dt
            e0 = elevation_m[lo]
            e1 = elevation_m[hi]
            if e0 is not None and e1 is not None:
                de = e1 - e0
                gr = de / ds
                grade_pct[i] = gr * 100.0
                vam_m_h[i] = (de / dt) * 3600.0
                v_road = math.hypot(ds, de) / dt
                p_grav = total_mass_kg * GRAVITY_M_S2 * (de / dt)
                p_roll = total_mass_kg * GRAVITY_M_S2 * crr * v_horiz
            else:
                v_road = v_horiz
                p_grav = 0.0
                p_roll = total_mass_kg * GRAVITY_M_S2 * crr * v_horiz

            p_aero = 0.5 * air_density_kg_m3 * cda_m2 * (v_road ** 3)
            p_steady = (p_grav + p_roll + p_aero) / drivetrain_efficiency

            v_lo = smooth_speed_ms[lo]
            v_hi = smooth_speed_ms[hi]
            if v_lo is not None and v_hi is not None:
                p_kin = (0.5 * total_mass_kg * (v_hi * v_hi - v_lo * v_lo) / dt) / drivetrain_efficiency
            else:
                p_kin = 0.0

            steady_power_w[i] = p_steady
            kinetic_power_w[i] = p_kin
            total_power_w[i] = max(0.0, p_steady + p_kin)
    else:
        # Untimestamped route: still populate elevation & local grade over ~40 m
        for i in range(1, n):
            lo = i - 1
            while lo > 0 and (distance_m[i] - distance_m[lo]) < 40.0:
                lo -= 1
            ds = distance_m[i] - distance_m[lo]
            e0 = elevation_m[lo]
            e1 = elevation_m[i]
            if ds > 0.0 and e0 is not None and e1 is not None:
                grade_pct[i] = ((e1 - e0) / ds) * 100.0
        if n > 1:
            grade_pct[0] = grade_pct[1]

    available_channels: list[str] = []
    if any(v is not None for v in raw_speed_kmh):
        available_channels.append("speed_kmh")
    if any(v is not None for v in cadence_rpm):
        available_channels.append("cadence_rpm")
    if any(v is not None for v in total_power_w):
        available_channels.append("total_power_w")
    if any(v is not None for v in kinetic_power_w):
        available_channels.append("kinetic_power_w")
    if any(v is not None for v in accel_m_s2):
        available_channels.append("accel_m_s2")
    if any(v is not None for v in vam_m_h):
        available_channels.append("vam_m_h")
    if any(v is not None for v in grade_pct):
        available_channels.append("grade_pct")
    if any(v is not None for v in elevation_m):
        available_channels.append("elevation_m")
    if any(v is not None for v in heart_rate_bpm):
        available_channels.append("heart_rate_bpm")
    if any(v is not None for v in power_w):
        available_channels.append("power_w")
    if any(v is not None for v in temperature_c):
        available_channels.append("temperature_c")

    return TelemetrySeries(
        total_distance_m=total_distance_m,
        duration_s=duration_s,
        smoothing_s=smooth_s,
        distance_m=distance_m,
        remaining_m=remaining_m,
        elapsed_s=elapsed_s,
        time_iso=time_iso,
        elevation_m=elevation_m,
        grade_pct=grade_pct,
        speed_kmh=raw_speed_kmh,
        speed_smooth_kmh=speed_smooth_kmh,
        accel_m_s2=accel_m_s2,
        vam_m_h=vam_m_h,
        steady_power_w=steady_power_w,
        kinetic_power_w=kinetic_power_w,
        total_power_w=total_power_w,
        cadence_rpm=cadence_rpm,
        heart_rate_bpm=heart_rate_bpm,
        power_w=power_w,
        temperature_c=temperature_c,
        available_channels=available_channels,
        sampling=sampling,
    )


def detect_attacks(
    series: TelemetrySeries,
    *,
    thresholds: AttackThresholds | None = None,
) -> list[AttackEvent]:
    """Detect sustained uphill attack/acceleration surges relative to a trailing baseline."""
    cfg = thresholds or AttackThresholds()
    n = len(series.elapsed_s)
    if n < 6 or series.duration_s <= cfg.min_duration_s:
        return []

    # Use GPX power meter if present, otherwise modeled kinetic-corrected power
    use_gpx_power = "power_w" in series.available_channels
    power_series = series.power_w if use_gpx_power else series.total_power_w
    if not any(p is not None for p in power_series):
        return []

    elapsed = series.elapsed_s
    # Compute trailing baseline (median power over [t - baseline_window - gap, t - gap])
    baselines: list[float | None] = [None] * n
    surge_flags: list[bool] = [False] * n

    for i in range(n):
        p_now = power_series[i]
        gr_now = series.grade_pct[i]
        if p_now is None or (gr_now is not None and gr_now < cfg.min_grade_pct):
            continue

        t_hi = elapsed[i] - cfg.baseline_gap_s
        t_lo = t_hi - cfg.baseline_window_s
        if t_hi <= 10.0:
            # Skip initial lead-in where no prior baseline exists
            continue

        prior: list[float] = []
        j = i - 1
        while j >= 0 and elapsed[j] >= t_lo:
            if elapsed[j] <= t_hi:
                pj = power_series[j]
                if pj is not None and pj > 50.0:
                    prior.append(pj)
            j -= 1

        if len(prior) < 5:
            continue

        base_p = float(median(prior))
        baselines[i] = base_p
        delta_w = p_now - base_p
        surge_pct = (delta_w / base_p) * 100.0 if base_p > 0.0 else 0.0
        if delta_w >= cfg.min_power_delta_w and surge_pct >= cfg.min_power_surge_pct:
            surge_flags[i] = True

    # Group contiguous surge indices and merge short gaps <= merge_gap_s
    raw_spans: list[list[int]] = []
    i = 0
    while i < n:
        if not surge_flags[i]:
            i += 1
            continue
        start = i
        while i + 1 < n and surge_flags[i + 1]:
            i += 1
        end = i
        if raw_spans and (elapsed[start] - elapsed[raw_spans[-1][1]]) <= cfg.merge_gap_s:
            raw_spans[-1][1] = end
        else:
            raw_spans.append([start, end])
        i += 1

    events: list[AttackEvent] = []
    for raw_start, raw_end in raw_spans:
        dur = elapsed[raw_end] - elapsed[raw_start]
        if dur < cfg.min_duration_s:
            continue

        # Backtrack up to cfg.backtrack_s to find the true launch inflection point
        # (local speed minimum or start of monotonic cadence/power ramp)
        launch_idx = raw_start
        t_min_back = elapsed[raw_start] - cfg.backtrack_s
        best_speed = series.speed_kmh[raw_start]
        k = raw_start - 1
        while k >= 0 and elapsed[k] >= t_min_back:
            vk = series.speed_kmh[k]
            if vk is not None and (best_speed is None or vk < best_speed):
                best_speed = vk
                launch_idx = min(k + 1, raw_start)
            k -= 1

        # Compute event summary metrics
        span_indices = range(launch_idx, raw_end + 1)
        span_powers = [power_series[idx] for idx in span_indices if power_series[idx] is not None]
        if not span_powers:
            continue

        base_candidates = [baselines[idx] for idx in range(raw_start, min(raw_start + 5, raw_end + 1)) if baselines[idx] is not None]
        base_p = float(median(base_candidates)) if base_candidates else float(min(span_powers))
        avg_p = sum(span_powers) / len(span_powers)
        peak_p = max(span_powers)
        delta_w = peak_p - base_p
        surge_pct = (delta_w / base_p) * 100.0 if base_p > 0.0 else 0.0

        span_speeds = [series.speed_kmh[idx] for idx in span_indices if series.speed_kmh[idx] is not None]
        speed_start = series.speed_kmh[max(0, launch_idx - 1)] or (span_speeds[0] if span_speeds else None)
        speed_peak = max(span_speeds) if span_speeds else None

        span_cads = [series.cadence_rpm[idx] for idx in span_indices if series.cadence_rpm[idx] is not None]
        cad_start = series.cadence_rpm[max(0, launch_idx - 1)] or (span_cads[0] if span_cads else None)
        cad_peak = max(span_cads) if span_cads else None

        span_grades = [series.grade_pct[idx] for idx in span_indices if series.grade_pct[idx] is not None]
        avg_grade = (sum(span_grades) / len(span_grades)) if span_grades else None

        signals = ["power_surge"]
        if speed_start is not None and speed_peak is not None and (speed_peak - speed_start) >= 1.5:
            signals.append("speed_accel")
        if cad_start is not None and cad_peak is not None and (cad_peak - cad_start) >= 5.0:
            signals.append("cadence_ramp")

        events.append(
            AttackEvent(
                index=len(events) + 1,
                start_distance_m=round(series.distance_m[launch_idx], 1),
                start_remaining_m=round(series.remaining_m[launch_idx], 1),
                end_distance_m=round(series.distance_m[raw_end], 1),
                end_remaining_m=round(series.remaining_m[raw_end], 1),
                start_elapsed_s=round(elapsed[launch_idx], 1),
                end_elapsed_s=round(elapsed[raw_end], 1),
                duration_s=round(elapsed[raw_end] - elapsed[launch_idx], 1),
                start_time_iso=series.time_iso[launch_idx],
                baseline_power_w=round(base_p, 1),
                avg_power_w=round(avg_p, 1),
                peak_power_w=round(peak_p, 1),
                power_surge_pct=round(surge_pct, 1),
                power_delta_w=round(delta_w, 1),
                speed_start_kmh=round(speed_start, 1) if speed_start is not None else None,
                speed_peak_kmh=round(speed_peak, 1) if speed_peak is not None else None,
                cadence_start_rpm=round(cad_start, 1) if cad_start is not None else None,
                cadence_peak_rpm=round(cad_peak, 1) if cad_peak is not None else None,
                avg_grade_pct=round(avg_grade, 1) if avg_grade is not None else None,
                signals=signals,
            )
        )

    return events


def peak_effort_windows(
    series: TelemetrySeries,
    *,
    durations_s: tuple[int, ...] = (30, 60),
) -> list[dict[str, Any]]:
    """Find peak sustained modeled (or GPX) power windows for each duration."""
    n = len(series.elapsed_s)
    use_gpx_power = "power_w" in series.available_channels
    power_series = series.power_w if use_gpx_power else series.total_power_w
    if n < 3 or not any(p is not None for p in power_series):
        return []

    results: list[dict[str, Any]] = []
    elapsed = series.elapsed_s
    for target_s in durations_s:
        if series.duration_s < target_s:
            continue
        best: tuple[float, int, int] | None = None
        lo = 0
        for hi in range(n):
            while lo < hi and (elapsed[hi] - elapsed[lo]) > target_s:
                lo += 1
            if (elapsed[hi] - elapsed[lo]) < target_s * 0.9:
                continue
            vals = [power_series[k] for k in range(lo, hi + 1) if power_series[k] is not None]
            if not vals:
                continue
            mean_p = sum(vals) / len(vals)
            if best is None or mean_p > best[0]:
                best = (mean_p, lo, hi)
        if best is not None:
            mean_p, lo, hi = best
            results.append(
                {
                    "duration_s": target_s,
                    "avg_power_w": round(mean_p, 1),
                    "start_distance_m": round(series.distance_m[lo], 1),
                    "start_remaining_m": round(series.remaining_m[lo], 1),
                    "end_distance_m": round(series.distance_m[hi], 1),
                    "end_remaining_m": round(series.remaining_m[hi], 1),
                    "start_elapsed_s": round(elapsed[lo], 1),
                    "end_elapsed_s": round(elapsed[hi], 1),
                }
            )
    return results


def _round_list(values: list[float | None], digits: int) -> list[float | None]:
    return [round(v, digits) if v is not None and math.isfinite(v) else None for v in values]


def telemetry_payload(
    route: GPXRoute,
    *,
    rider_mass_kg: float = DEFAULT_RIDER_MASS_KG,
    bike_mass_kg: float = DEFAULT_BIKE_MASS_KG,
    cda_m2: float = DEFAULT_CDA_M2,
    crr: float = DEFAULT_CRR,
    air_density_kg_m3: float = DEFAULT_AIR_DENSITY_KG_M3,
    thresholds: AttackThresholds | None = None,
) -> dict[str, Any]:
    """Serialize telemetry series, detected attacks, and peak windows for the GUI."""
    cfg = thresholds or AttackThresholds()
    series = compute_telemetry_series(
        route,
        rider_mass_kg=rider_mass_kg,
        bike_mass_kg=bike_mass_kg,
        cda_m2=cda_m2,
        crr=crr,
        air_density_kg_m3=air_density_kg_m3,
        smoothing_s=cfg.smoothing_s,
    )
    attacks = detect_attacks(series, thresholds=cfg)
    peaks = peak_effort_windows(series)

    return {
        "total_distance_m": round(series.total_distance_m, 2),
        "duration_s": round(series.duration_s, 1),
        "available_channels": series.available_channels,
        "sampling": asdict(series.sampling),
        "default_thresholds": asdict(cfg),
        "series": {
            "distance_m": [round(v, 2) for v in series.distance_m],
            "remaining_m": [round(v, 2) for v in series.remaining_m],
            "elapsed_s": [round(v, 2) for v in series.elapsed_s],
            "time_iso": series.time_iso,
            "elevation_m": _round_list(series.elevation_m, 2),
            "grade_pct": _round_list(series.grade_pct, 2),
            "speed_kmh": _round_list(series.speed_kmh, 2),
            "speed_smooth_kmh": _round_list(series.speed_smooth_kmh, 2),
            "accel_m_s2": _round_list(series.accel_m_s2, 3),
            "vam_m_h": _round_list(series.vam_m_h, 0),
            "steady_power_w": _round_list(series.steady_power_w, 1),
            "kinetic_power_w": _round_list(series.kinetic_power_w, 1),
            "total_power_w": _round_list(series.total_power_w, 1),
            "cadence_rpm": _round_list(series.cadence_rpm, 1),
            "heart_rate_bpm": _round_list(series.heart_rate_bpm, 1),
            "power_w": _round_list(series.power_w, 1),
            "temperature_c": _round_list(series.temperature_c, 1),
        },
        "attacks": [asdict(ev) for ev in attacks],
        "peak_windows": peaks,
    }
