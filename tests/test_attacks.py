from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

from climbing_performance.attacks import (
    AttackThresholds,
    compute_telemetry_series,
    detect_attacks,
    peak_effort_windows,
    telemetry_payload,
)
from climbing_performance.gpx import GPXRoute, TrackPoint, build_route_segments, parse_gpx
from climbing_performance.route_hydration import route_payload


REPO_ROOT = Path(__file__).resolve().parents[1]
LA_REDOUTE_GPX = REPO_ROOT / "data" / "gpx" / "la_redoute.gpx"


def _synthetic_climb(
    speeds_ms: list[float],
    grade: float = 0.08,
    cadences: list[float] | None = None,
) -> GPXRoute:
    """Build a synthetic 1 Hz uphill GPXRoute with exact target speeds."""
    t0 = datetime(2026, 4, 26, 15, 0, 0, tzinfo=timezone.utc)
    lat0 = 50.0
    lon0 = 5.0
    meters_per_deg_lat = 111_195.0

    points: list[TrackPoint] = []
    dist = 0.0
    ele = 100.0
    for i in range(len(speeds_ms) + 1):
        if i > 0:
            ds = speeds_ms[i - 1]
            dist += ds
            ele += ds * grade
        cad = cadences[i] if (cadences is not None and i < len(cadences)) else None
        points.append(
            TrackPoint(
                latitude=lat0 + dist / meters_per_deg_lat,
                longitude=lon0,
                elevation_m=ele,
                time=t0 + timedelta(seconds=i),
                segment_index=0,
                distance_m=dist,
                cadence_rpm=cad,
            )
        )
    return GPXRoute(points=points, segments=build_route_segments(points), name="Synthetic")


def test_parse_gpx_extracts_extensions_from_synthetic_xml(tmp_path: Path) -> None:
    gpx_xml = """<?xml version="1.0" encoding="utf-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"
     xmlns:tpx1="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
  <trk>
    <name>Sensor Test</name>
    <trkseg>
      <trkpt lat="50.4837" lon="5.7034">
        <ele>135.7</ele>
        <time>2026-04-26T15:02:28Z</time>
        <extensions>
          <power>410</power>
          <tpx1:TrackPointExtension>
            <tpx1:atemp>18.5</tpx1:atemp>
            <tpx1:hr>162</tpx1:hr>
            <tpx1:cad>96</tpx1:cad>
          </tpx1:TrackPointExtension>
        </extensions>
      </trkpt>
      <trkpt lat="50.4838" lon="5.7034">
        <ele>136.8</ele>
        <time>2026-04-26T15:02:29Z</time>
        <extensions>
          <power>435</power>
          <tpx1:TrackPointExtension>
            <tpx1:atemp>18.5</tpx1:atemp>
            <tpx1:hr>165</tpx1:hr>
            <tpx1:cad>101</tpx1:cad>
          </tpx1:TrackPointExtension>
        </extensions>
      </trkpt>
    </trkseg>
  </trk>
</gpx>
"""
    path = tmp_path / "sensors.gpx"
    path.write_text(gpx_xml, encoding="utf-8")
    route = parse_gpx(path)

    assert route.points[0].cadence_rpm == 96.0
    assert route.points[0].heart_rate_bpm == 162.0
    assert route.points[0].power_w == 410.0
    assert route.points[0].temperature_c == 18.5
    assert route.points[1].cadence_rpm == 101.0
    assert route.points[1].power_w == 435.0


def test_la_redoute_telemetry_and_attack_detection() -> None:
    route = parse_gpx(LA_REDOUTE_GPX)
    series = compute_telemetry_series(route)

    assert series.sampling.point_count == 227
    assert series.sampling.median_dt_s == 1.0
    assert not series.sampling.is_sparse
    assert "speed_kmh" in series.available_channels
    assert "cadence_rpm" in series.available_channels
    assert "temperature_c" in series.available_channels
    assert "heart_rate_bpm" not in series.available_channels
    assert "power_w" not in series.available_channels

    attacks = detect_attacks(series)
    assert len(attacks) >= 1
    first = attacks[0]
    # Main attack launch on La Redoute (~932-870 m to go)
    assert 850.0 <= first.start_remaining_m <= 950.0
    assert first.peak_power_w > first.baseline_power_w + 150.0
    # Ensure the 498 m downshift is not falsely flagged as an attack
    assert all(not (460.0 <= ev.start_remaining_m <= 530.0) for ev in attacks)

    peaks = peak_effort_windows(series, durations_s=(30, 60))
    assert len(peaks) == 2
    assert peaks[1]["duration_s"] == 60
    assert 840.0 <= peaks[1]["start_remaining_m"] <= 920.0


def test_detect_attacks_zero_false_positives_on_steady_climb() -> None:
    route = _synthetic_climb([5.0] * 120, grade=0.08)
    series = compute_telemetry_series(route)
    assert detect_attacks(series) == []


def test_detect_attacks_respects_editable_thresholds() -> None:
    # 60s steady at 5.0 m/s, then 20s surge at 7.0 m/s (+40% speed -> >+40% power), then 40s steady
    speeds = [5.0] * 60 + [7.0] * 20 + [5.0] * 40
    route = _synthetic_climb(speeds, grade=0.08)
    series = compute_telemetry_series(route)

    default_events = detect_attacks(series)
    assert len(default_events) == 1
    assert 54.0 <= default_events[0].start_elapsed_s <= 64.0

    # Raising surge threshold above the injected surge should filter it out
    strict = AttackThresholds(min_power_surge_pct=150.0, min_power_delta_w=500.0)
    assert detect_attacks(series, thresholds=strict) == []


def test_route_payload_includes_telemetry_when_opted_in_and_extensions() -> None:
    route = parse_gpx(LA_REDOUTE_GPX)
    default_payload = route_payload(route)
    assert "telemetry" not in default_payload
    assert default_payload["points"][0]["cadence_rpm"] is not None

    payload = route_payload(route, include_telemetry=True)
    assert "telemetry" in payload
    assert payload["telemetry"]["available_channels"]
    assert len(payload["telemetry"]["attacks"]) >= 1
    assert telemetry_payload(route)["sampling"]["point_count"] == len(route.points)
