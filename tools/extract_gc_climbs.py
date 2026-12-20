"""Stream GoldenCheetah OpenData athlete archives from OSF and extract clean
high-VAM climbing efforts approaching pro WorldTour climbing performance.

Outputs:
- ``data/goldencheetah/pro_vam_climbs.csv`` (summary table + baseline physics comparison)
- ``data/goldencheetah/pro_vam_climbs_summary.json`` (dataset & residual diagnostics)
- ``data/goldencheetah/efforts/<effort_id>.csv`` (1 Hz climb telemetry slices)
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
from datetime import datetime
import io
import json
import math
from pathlib import Path
import sys
import threading
import time
import zipfile

import numpy as np
import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from climbing_performance.metrics import air_density_at_altitude

OSF_API_URL = "https://api.osf.io/v2/nodes/6hfpz/files/osfstorage/"
G = 9.81
DEFAULT_BIKE_MASS_KG = 8.0
DEFAULT_CDA = 0.33
DEFAULT_CRR = 0.004
DEFAULT_DRIVETRAIN_EFF = 0.975


def _metric_float(metrics: dict, key: str) -> float | None:
    val = metrics.get(key)
    if val is None:
        return None
    if isinstance(val, list):
        val = val[0] if val else None
    try:
        out = float(val)
        return out if math.isfinite(out) else None
    except (TypeError, ValueError):
        return None


def _parse_utc_date(date_str: str) -> datetime | None:
    s = date_str.strip().replace(" UTC", "")
    for fmt in ("%Y/%m/%d %H:%M:%S", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            continue
    return None


def _build_csv_time_index(namelist: set[str]) -> dict[str, list[tuple[datetime, str]]]:
    """Index CSV files by 'MM:SS' so UTC ride dates match local-time filenames within +/-15h."""
    by_mmss: dict[str, list[tuple[datetime, str]]] = {}
    for name in namelist:
        if not name.endswith(".csv"):
            continue
        stem = name[:-4]
        try:
            dt = datetime.strptime(stem, "%Y_%m_%d_%H_%M_%S")
        except ValueError:
            continue
        key = f"{dt.minute:02d}:{dt.second:02d}"
        by_mmss.setdefault(key, []).append((dt, name))
    return by_mmss


def _match_csv_for_ride(
    date_str: str,
    csv_by_mmss: dict[str, list[tuple[datetime, str]]],
) -> str | None:
    utc_dt = _parse_utc_date(date_str)
    if utc_dt is None:
        return None
    key = f"{utc_dt.minute:02d}:{utc_dt.second:02d}"
    candidates = csv_by_mmss.get(key)
    if not candidates:
        return None
    best_name = None
    best_diff = 15.5 * 3600.0
    for local_dt, fname in candidates:
        diff = abs((local_dt - utc_dt).total_seconds())
        # Local timezone offsets are whole hours or half-hours within +/-15h
        if diff < best_diff and (diff % 1800.0 < 5.0 or (1800.0 - (diff % 1800.0)) < 5.0):
            best_diff = diff
            best_name = fname
    return best_name


def _parse_ride_csv(raw_bytes: bytes) -> dict[str, np.ndarray] | None:
    text = raw_bytes.decode("utf-8", errors="ignore")
    lines = text.splitlines()
    if len(lines) < 310:
        return None
    header = [h.strip().lower() for h in lines[0].split(",")]
    required = ("secs", "km", "power", "cad", "alt")
    if not all(col in header for col in required):
        return None

    idx = {col: header.index(col) for col in required}
    hr_idx = header.index("hr") if "hr" in header else None
    n_cols = len(header)

    secs_l: list[float] = []
    km_l: list[float] = []
    pwr_l: list[float] = []
    cad_l: list[float] = []
    alt_l: list[float] = []
    hr_l: list[float] = []

    for line in lines[1:]:
        parts = line.split(",")
        if len(parts) < n_cols:
            continue
        try:
            s = float(parts[idx["secs"]])
            km = float(parts[idx["km"]])
            p = float(parts[idx["power"]])
            c = float(parts[idx["cad"]])
            a = float(parts[idx["alt"]])
            h = float(parts[hr_idx]) if hr_idx is not None else 0.0
        except ValueError:
            continue
        secs_l.append(s)
        km_l.append(km)
        pwr_l.append(p)
        cad_l.append(c)
        alt_l.append(a)
        hr_l.append(h)

    if len(secs_l) < 310:
        return None
    return {
        "secs": np.asarray(secs_l, dtype=np.float64),
        "km": np.asarray(km_l, dtype=np.float64),
        "power": np.asarray(pwr_l, dtype=np.float64),
        "cad": np.asarray(cad_l, dtype=np.float64),
        "alt": np.asarray(alt_l, dtype=np.float64),
        "hr": np.asarray(hr_l, dtype=np.float64),
    }


def _baseline_physics_power(
    *,
    rider_mass_kg: float,
    distance_m: float,
    elevation_gain_m: float,
    duration_s: float,
    avg_alt_m: float,
    bike_mass_kg: float = DEFAULT_BIKE_MASS_KG,
    cda: float = DEFAULT_CDA,
    crr: float = DEFAULT_CRR,
    drivetrain_eff: float = DEFAULT_DRIVETRAIN_EFF,
) -> tuple[float, float, float, float]:
    total_mass = rider_mass_kg + bike_mass_kg
    v_road = distance_m / duration_s
    v_vert = elevation_gain_m / duration_s
    rho = air_density_at_altitude(max(0.0, avg_alt_m))
    p_grav = total_mass * G * v_vert
    p_roll = crr * total_mass * G * v_road
    p_aero = 0.5 * rho * cda * (v_road ** 3)
    p_total = (p_grav + p_roll + p_aero) / drivetrain_eff
    return p_total, p_grav, p_roll, p_aero


def detect_pro_vam_climbs(
    streams: dict[str, np.ndarray],
    *,
    athlete_weight_kg: float,
    min_vam: float = 1300.0,
    max_vam: float = 2200.0,
    min_duration_s: float = 300.0,
    max_duration_s: float = 3600.0,
    min_gain_m: float = 120.0,
    min_grade_pct: float = 5.0,
    max_grade_pct: float = 18.0,
) -> list[dict]:
    """Find clean, sustained, non-overlapping high-VAM climbs inside a 1 Hz ride."""
    secs = streams["secs"]
    dist_m = streams["km"] * 1000.0
    power = streams["power"]
    cad = streams["cad"]
    alt = streams["alt"]
    hr = streams["hr"]
    n = len(secs)

    dt = np.diff(secs)
    if len(dt) < 300 or np.median(dt) <= 0 or np.median(dt) > 2.5:
        return []

    kernel = np.ones(7, dtype=np.float64) / 7.0
    alt_smooth = np.convolve(np.pad(alt, (3, 3), mode="edge"), kernel, mode="valid")

    win = 30
    if n <= min_duration_s + win:
        return []

    d_dist_win = dist_m[win:] - dist_m[:-win]
    d_alt_win = alt_smooth[win:] - alt_smooth[:-win]
    d_sec_win = secs[win:] - secs[:-win]
    with np.errstate(divide="ignore", invalid="ignore"):
        grade_win = np.where(d_dist_win > 30.0, (d_alt_win / d_dist_win) * 100.0, 0.0)
        vam_win = np.where(d_sec_win > 10.0, (d_alt_win / d_sec_win) * 3600.0, 0.0)

    is_climb = (grade_win >= 4.0) & (vam_win >= 900.0) & (d_sec_win <= 45.0)
    climb_mask = np.zeros(n, dtype=bool)
    climb_mask[win // 2 : n - (win - win // 2)] = is_climb

    idx_true = np.flatnonzero(climb_mask)
    if len(idx_true) < int(min_duration_s * 0.65):
        return []
    gap_starts = np.where(np.diff(idx_true) > 1)[0]
    for g in gap_starts:
        a_i = idx_true[g]
        b_i = idx_true[g + 1]
        if b_i - a_i <= 25:
            climb_mask[a_i:b_i] = True

    padded = np.concatenate(([False], climb_mask, [False]))
    starts = np.flatnonzero(padded[1:] & ~padded[:-1])
    ends = np.flatnonzero(~padded[1:] & padded[:-1])

    candidates: list[dict] = []
    for s0, e0 in zip(starts, ends):
        if e0 - s0 < 240:
            continue
        sub_windows = [(int(s0), int(e0))]
        run_dur = secs[e0 - 1] - secs[s0]
        if run_dur > 380:
            if e0 - s0 > 340:
                sub_windows.append((int(s0 + 15), int(e0 - 15)))
            for target_w in (300, 480, 600, 900, 1200):
                if e0 - s0 > target_w + 20:
                    best_i = None
                    best_gain = -1e9
                    for i in range(int(s0), int(e0) - target_w, 15):
                        g = alt_smooth[i + target_w] - alt_smooth[i]
                        if g > best_gain:
                            best_gain = g
                            best_i = i
                    if best_i is not None:
                        sub_windows.append((best_i, best_i + target_w))

        best_effort = None
        for a, b in sub_windows:
            if b <= a + 200:
                continue
            dur_s = float(secs[b - 1] - secs[a])
            if not (min_duration_s <= dur_s <= max_duration_s):
                continue

            sl_dt = np.diff(secs[a:b])
            if np.any(sl_dt <= 0) or np.max(sl_dt) > 10.0:
                continue

            sl_dist = float(dist_m[b - 1] - dist_m[a])
            if sl_dist < 800.0:
                continue
            sl_ddist = np.diff(dist_m[a:b])
            if np.any(sl_ddist < -2.0):
                continue
            with np.errstate(divide="ignore", invalid="ignore"):
                inst_speed_kmh = (sl_ddist / sl_dt) * 3.6
            if np.percentile(inst_speed_kmh, 99) > 48.0:
                continue

            sl_alt = alt_smooth[a:b]
            sl_dalt = np.diff(sl_alt)
            with np.errstate(divide="ignore", invalid="ignore"):
                inst_v_vert = np.abs(sl_dalt / sl_dt)
            if np.max(inst_v_vert) > 3.5:
                continue

            net_gain_m = float(sl_alt[-1] - sl_alt[0])
            pos_ascent_m = float(np.sum(np.maximum(0.0, sl_dalt)))
            if net_gain_m < min_gain_m or pos_ascent_m <= 0:
                continue
            if net_gain_m / pos_ascent_m < 0.85:
                continue

            grade_pct = (net_gain_m / sl_dist) * 100.0
            if not (min_grade_pct <= grade_pct <= max_grade_pct):
                continue

            vam = net_gain_m / (dur_s / 3600.0)
            if not (min_vam <= vam <= max_vam):
                continue

            sl_pwr = power[a:b]
            sl_cad = cad[a:b]
            if np.mean(sl_pwr > 20.0) < 0.90:
                continue
            mean_cad = float(np.mean(sl_cad[sl_cad > 0])) if np.any(sl_cad > 0) else 0.0
            if not (50.0 <= mean_cad <= 115.0):
                continue
            if np.mean(sl_cad > 20.0) < 0.88:
                continue

            mean_pwr = float(np.mean(sl_pwr))
            if not (180.0 <= mean_pwr <= 580.0):
                continue
            meas_wkg = mean_pwr / athlete_weight_kg
            if not (4.0 <= meas_wkg <= 7.8):
                continue

            avg_alt = float(np.mean(sl_alt))
            phys_w, p_grav, p_roll, p_aero = _baseline_physics_power(
                rider_mass_kg=athlete_weight_kg,
                distance_m=sl_dist,
                elevation_gain_m=net_gain_m,
                duration_s=dur_s,
                avg_alt_m=avg_alt,
            )
            rel_err = (phys_w - mean_pwr) / mean_pwr
            if abs(rel_err) > 0.35:
                continue

            score = dur_s * (vam / 1500.0)
            if best_effort is None or score > best_effort["_score"]:
                best_effort = {
                    "_score": score,
                    "_start_idx": a,
                    "_end_idx": b,
                    "duration_s": round(dur_s, 1),
                    "distance_m": round(sl_dist, 1),
                    "elevation_gain_m": round(net_gain_m, 1),
                    "avg_grade_pct": round(grade_pct, 2),
                    "avg_altitude_m": round(avg_alt, 1),
                    "vam_m_h": round(vam, 1),
                    "road_speed_kmh": round((sl_dist / dur_s) * 3.6, 2),
                    "mean_cadence_rpm": round(mean_cad, 1),
                    "mean_hr_bpm": round(float(np.mean(hr[a:b])), 1) if np.any(hr[a:b] > 0) else None,
                    "measured_power_w": round(mean_pwr, 1),
                    "measured_wkg": round(meas_wkg, 3),
                    "physics_power_w": round(phys_w, 1),
                    "physics_wkg": round(phys_w / athlete_weight_kg, 3),
                    "residual_w": round(phys_w - mean_pwr, 1),
                    "residual_pct": round(rel_err * 100.0, 2),
                    "p_gravity_w": round(p_grav, 1),
                    "p_rolling_w": round(p_roll, 1),
                    "p_aero_w": round(p_aero, 1),
                }

        if best_effort is not None:
            candidates.append(best_effort)

    return candidates


def _process_athlete_zip(
    item: dict,
    *,
    min_vam: float,
    max_per_athlete: int,
) -> tuple[str, int, list[tuple[dict, list[list[str]]]]]:
    """Download and scan one OSF athlete ZIP, returning extracted climb records + 1Hz rows."""
    name = item["attributes"]["name"]
    dl_url = item["links"]["download"]
    resp = requests.get(dl_url, timeout=90, headers={"User-Agent": "cl-perf-research-extractor/0.1"})
    resp.raise_for_status()
    zbytes = resp.content

    hits: list[tuple[dict, list[list[str]]]] = []
    rides_parsed = 0
    with zipfile.ZipFile(io.BytesIO(zbytes)) as zf:
        namelist = set(zf.namelist())
        json_names = [n for n in namelist if n.endswith(".json")]
        if not json_names:
            return name, 0, []
        meta = json.loads(zf.read(json_names[0]).decode("utf-8", errors="ignore"))
        ath = meta.get("ATHLETE", {})
        ath_id = str(ath.get("id", name)).strip("{}")
        gender = str(ath.get("gender", ""))
        yob = str(ath.get("yob", ""))
        rides = meta.get("RIDES", [])
        csv_by_mmss = _build_csv_time_index(namelist)

        candidate_rides = []
        for r in rides:
            sport = str(r.get("sport", "")).lower()
            if any(bad in sport for bad in ("run", "swim", "row", "turbo", "virtual", "zwift", "trainer", "indoor", "strength", "walk", "ski")):
                continue
            flags = str(r.get("data", ""))
            if not all(ch in flags for ch in ("P", "A", "G", "C")):
                continue
            m = r.get("METRICS", {})
            wt = _metric_float(m, "athlete_weight")
            if wt is None or not (45.0 <= wt <= 105.0):
                continue
            elev = _metric_float(m, "elevation_gain") or 0.0
            if elev < 180.0:
                continue
            p5 = _metric_float(m, "5m_peak_wpk") or 0.0
            p10 = _metric_float(m, "10m_peak_wpk") or 0.0
            p20 = _metric_float(m, "20m_peak_wpk") or 0.0
            if max(p5, p10 * 1.08, p20 * 1.15) < 4.3:
                continue
            csv_name = _match_csv_for_ride(str(r.get("date", "")), csv_by_mmss)
            if not csv_name:
                continue
            temp_c = _metric_float(m, "average_temp")
            if temp_c is not None and (temp_c < -20.0 or temp_c > 50.0):
                temp_c = None
            lr_bal = _metric_float(m, "left_right_balance")
            dual_sided = lr_bal is not None and 35.0 <= lr_bal <= 65.0 and abs(lr_bal - 50.0) > 1e-4
            candidate_rides.append((max(p5, p10, p20), r, csv_name, wt, temp_c, dual_sided))

        candidate_rides.sort(key=lambda x: x[0], reverse=True)
        for _, r, csv_name, wt, temp_c, dual_sided in candidate_rides[:25]:
            if len(hits) >= max_per_athlete:
                break
            streams = _parse_ride_csv(zf.read(csv_name))
            rides_parsed += 1
            if streams is None:
                continue
            efforts = detect_pro_vam_climbs(
                streams,
                athlete_weight_kg=wt,
                min_vam=min_vam,
            )
            for ef in efforts:
                if len(hits) >= max_per_athlete:
                    break
                a_i = ef.pop("_start_idx")
                b_i = ef.pop("_end_idx")
                ef.pop("_score", None)
                t0 = streams["secs"][a_i]
                d0 = streams["km"][a_i]
                rows_1hz = [
                    [
                        f"{streams['secs'][k] - t0:.1f}",
                        f"{streams['km'][k] - d0:.5f}",
                        f"{streams['power'][k]:.1f}",
                        f"{streams['cad'][k]:.1f}",
                        f"{streams['alt'][k]:.2f}",
                        f"{streams['hr'][k]:.1f}",
                    ]
                    for k in range(a_i, b_i)
                ]
                record = {
                    "effort_id": "",
                    "athlete_id": ath_id,
                    "gender": gender,
                    "yob": yob,
                    "ride_date": str(r.get("date", "")),
                    "csv_file": csv_name,
                    "athlete_weight_kg": round(wt, 2),
                    "dual_sided_meter": dual_sided,
                    "avg_temp_c": round(temp_c, 1) if temp_c is not None else None,
                    **ef,
                }
                hits.append((record, rows_1hz))

    return name, rides_parsed, hits


def _write_outputs(
    out_dir: Path,
    extracted: list[dict],
    athletes_scanned: int,
    rides_parsed: int,
) -> dict:
    csv_path = out_dir / "pro_vam_climbs.csv"
    if extracted:
        fieldnames = list(extracted[0].keys())
        with csv_path.open("w", newline="", encoding="utf-8") as f:
            writer = csv.DictWriter(f, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(extracted)

    vams = np.array([e["vam_m_h"] for e in extracted], dtype=float) if extracted else np.array([])
    res_w = np.array([e["residual_w"] for e in extracted], dtype=float) if extracted else np.array([])
    res_pct = np.array([e["residual_pct"] for e in extracted], dtype=float) if extracted else np.array([])
    wkg_meas = np.array([e["measured_wkg"] for e in extracted], dtype=float) if extracted else np.array([])
    grades = np.array([e["avg_grade_pct"] for e in extracted], dtype=float) if extracted else np.array([])
    durs = np.array([e["duration_s"] for e in extracted], dtype=float) if extracted else np.array([])
    dual_mask = np.array([bool(e["dual_sided_meter"]) for e in extracted], dtype=bool) if extracted else np.array([], dtype=bool)

    summary = {
        "efforts_count": len(extracted),
        "unique_athletes": len({e["athlete_id"] for e in extracted}),
        "athletes_scanned": athletes_scanned,
        "rides_parsed": rides_parsed,
        "dual_sided_count": int(np.sum(dual_mask)) if len(extracted) else 0,
        "vam_tiers": {
            "ge_1300": int(np.sum(vams >= 1300)) if len(vams) else 0,
            "ge_1400": int(np.sum(vams >= 1400)) if len(vams) else 0,
            "ge_1500": int(np.sum(vams >= 1500)) if len(vams) else 0,
            "ge_1600": int(np.sum(vams >= 1600)) if len(vams) else 0,
        },
        "vam_m_h": {
            "min": round(float(np.min(vams)), 1) if len(vams) else None,
            "median": round(float(np.median(vams)), 1) if len(vams) else None,
            "mean": round(float(np.mean(vams)), 1) if len(vams) else None,
            "p90": round(float(np.percentile(vams, 90)), 1) if len(vams) else None,
            "max": round(float(np.max(vams)), 1) if len(vams) else None,
        },
        "measured_wkg": {
            "median": round(float(np.median(wkg_meas)), 3) if len(wkg_meas) else None,
            "p90": round(float(np.percentile(wkg_meas, 90)), 3) if len(wkg_meas) else None,
            "max": round(float(np.max(wkg_meas)), 3) if len(wkg_meas) else None,
        },
        "avg_grade_pct_median": round(float(np.median(grades)), 2) if len(grades) else None,
        "duration_s_median": round(float(np.median(durs)), 1) if len(durs) else None,
        "physics_baseline_assumptions": {
            "bike_mass_kg": DEFAULT_BIKE_MASS_KG,
            "cda_m2": DEFAULT_CDA,
            "crr": DEFAULT_CRR,
            "drivetrain_eff": DEFAULT_DRIVETRAIN_EFF,
            "wind_m_s": 0.0,
        },
        "baseline_residuals": {
            "bias_w": round(float(np.mean(res_w)), 2) if len(res_w) else None,
            "mae_w": round(float(np.mean(np.abs(res_w))), 2) if len(res_w) else None,
            "rmse_w": round(float(np.sqrt(np.mean(res_w ** 2))), 2) if len(res_w) else None,
            "bias_pct": round(float(np.mean(res_pct)), 2) if len(res_pct) else None,
            "mae_pct": round(float(np.mean(np.abs(res_pct))), 2) if len(res_pct) else None,
            "std_pct": round(float(np.std(res_pct)), 2) if len(res_pct) else None,
            "dual_sided_mae_pct": round(float(np.mean(np.abs(res_pct[dual_mask]))), 2) if np.any(dual_mask) else None,
            "single_or_unknown_mae_pct": round(float(np.mean(np.abs(res_pct[~dual_mask]))), 2) if np.any(~dual_mask) else None,
        },
    }
    (out_dir / "pro_vam_climbs_summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description="Extract pro-VAM climbs from GoldenCheetah OpenData on OSF.")
    parser.add_argument("--target", type=int, default=80, help="Target number of climbing efforts (default: 80)")
    parser.add_argument("--min-vam", type=float, default=1300.0, help="Minimum VAM in m/h (default: 1300)")
    parser.add_argument("--max-per-athlete", type=int, default=4, help="Max efforts per athlete for diversity (default: 4)")
    parser.add_argument("--max-athletes", type=int, default=200, help="Max athlete ZIPs to scan (default: 200)")
    parser.add_argument("--max-zip-mb", type=float, default=45.0, help="Skip ZIPs larger than this (MB) for speed")
    parser.add_argument("--workers", type=int, default=6, help="Parallel download workers (default: 6)")
    parser.add_argument("--start-page", type=int, default=1, help="OSF pagination start page")
    args = parser.parse_args()

    out_dir = Path(__file__).resolve().parents[1] / "data" / "goldencheetah"
    efforts_dir = out_dir / "efforts"
    efforts_dir.mkdir(parents=True, exist_ok=True)

    session = requests.Session()
    session.headers.update({"User-Agent": "cl-perf-research-extractor/0.1"})

    extracted: list[dict] = []
    athletes_scanned = 0
    rides_parsed = 0
    page = args.start_page
    t_start = time.time()
    lock = threading.Lock()

    print(
        f"Starting OSF extraction: target={args.target}, min_vam={args.min_vam}, "
        f"max_athletes={args.max_athletes}, workers={args.workers}",
        flush=True,
    )

    while len(extracted) < args.target and athletes_scanned < args.max_athletes:
        # Fetch 3 OSF pages per batch (~30 candidate athlete ZIPs)
        batch_items = []
        for _ in range(3):
            if athletes_scanned + len(batch_items) >= args.max_athletes:
                break
            resp = session.get(OSF_API_URL, params={"page": page}, timeout=25)
            resp.raise_for_status()
            items = resp.json().get("data", [])
            page += 1
            if not items:
                break
            for item in items:
                attrs = item.get("attributes", {})
                name = attrs.get("name", "")
                sz = attrs.get("size") or 0
                if name.endswith(".zip") and 500_000 <= sz <= args.max_zip_mb * 1024 * 1024:
                    batch_items.append(item)
                    if athletes_scanned + len(batch_items) >= args.max_athletes:
                        break

        if not batch_items:
            break

        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            futs = [
                pool.submit(
                    _process_athlete_zip,
                    item,
                    min_vam=args.min_vam,
                    max_per_athlete=args.max_per_athlete,
                )
                for item in batch_items
            ]
            for fut in as_completed(futs):
                athletes_scanned += 1
                try:
                    name, r_parsed, hits = fut.result()
                except Exception as exc:
                    print(f"[warn] worker error: {exc}", flush=True)
                    continue
                rides_parsed += r_parsed
                if hits:
                    with lock:
                        added = 0
                        for record, rows_1hz in hits:
                            if len(extracted) >= args.target:
                                break
                            effort_id = f"gc_{len(extracted) + 1:03d}_{record['athlete_id'][:8]}_{record['csv_file'][:-4]}"
                            record["effort_id"] = effort_id
                            slice_path = efforts_dir / f"{effort_id}.csv"
                            with slice_path.open("w", newline="", encoding="utf-8") as f_out:
                                w = csv.writer(f_out)
                                w.writerow(["secs", "km", "power", "cad", "alt", "hr"])
                                w.writerows(rows_1hz)
                            extracted.append(record)
                            added += 1
                        if added:
                            _write_outputs(out_dir, extracted, athletes_scanned, rides_parsed)
                            print(
                                f"[{len(extracted):3d}/{args.target}] +{added} from {name[:8]} "
                                f"(scanned={athletes_scanned}, rides={rides_parsed}, {time.time() - t_start:.0f}s)",
                                flush=True,
                            )
                elif athletes_scanned % 10 == 0:
                    print(
                        f"[{len(extracted):3d}/{args.target}] progress: scanned={athletes_scanned} athletes, "
                        f"rides={rides_parsed}, elapsed={time.time() - t_start:.0f}s",
                        flush=True,
                    )

    summary = _write_outputs(out_dir, extracted, athletes_scanned, rides_parsed)
    print("\n=== Extraction Complete ===", flush=True)
    print(json.dumps(summary, indent=2), flush=True)


if __name__ == "__main__":
    main()
