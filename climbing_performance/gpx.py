from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from functools import cached_property
import gzip
from pathlib import Path
import math
import xml.etree.ElementTree as ET


@dataclass(frozen=True)
class TrackPoint:
    latitude: float
    longitude: float
    elevation_m: float | None = None
    time: datetime | None = None
    segment_index: int = 0
    distance_m: float = 0.0
    cadence_rpm: float | None = None
    heart_rate_bpm: float | None = None
    power_w: float | None = None
    temperature_c: float | None = None


@dataclass(frozen=True)
class RouteSegment:
    start: TrackPoint
    end: TrackPoint
    distance_m: float
    elevation_delta_m: float | None
    grade_percent: float | None
    bearing_deg: float
    elapsed_s: float | None


@dataclass(frozen=True)
class Climb:
    start_point: TrackPoint
    end_point: TrackPoint
    distance_m: float
    ascent_m: float
    net_elevation_gain_m: float
    average_grade_percent: float
    start_time: datetime | None
    end_time: datetime | None


@dataclass(frozen=True)
class WeatherQueryWindow:
    latitude: float
    longitude: float
    start_time: datetime
    end_time: datetime

    @property
    def start_date(self) -> str:
        return self.start_time.date().isoformat()

    @property
    def end_date(self) -> str:
        return self.end_time.date().isoformat()


@dataclass
class GPXRoute:
    points: list[TrackPoint]
    segments: list[RouteSegment]
    name: str | None = None

    @property
    def start_time(self) -> datetime | None:
        times = [p.time for p in self.points if p.time is not None]
        return min(times) if times else None

    @property
    def end_time(self) -> datetime | None:
        times = [p.time for p in self.points if p.time is not None]
        return max(times) if times else None

    @cached_property
    def point_distances_m(self) -> tuple[float, ...]:
        return tuple(p.distance_m for p in self.points)

    @cached_property
    def distance_m(self) -> float:
        return sum(s.distance_m for s in self.segments)

    @property
    def ascent_m(self) -> float:
        return sum(
            max(0.0, s.elevation_delta_m)
            for s in self.segments
            if s.elevation_delta_m is not None
        )

    @property
    def descent_m(self) -> float:
        return sum(
            abs(min(0.0, s.elevation_delta_m))
            for s in self.segments
            if s.elevation_delta_m is not None
        )

    @property
    def min_elevation_m(self) -> float | None:
        elevations = [p.elevation_m for p in self.points if p.elevation_m is not None]
        return min(elevations) if elevations else None

    @property
    def max_elevation_m(self) -> float | None:
        elevations = [p.elevation_m for p in self.points if p.elevation_m is not None]
        return max(elevations) if elevations else None

    @property
    def centroid(self) -> tuple[float, float]:
        if not self.points:
            raise ValueError("Route has no points.")
        if fraction == 0.0:
            return self.points[0]

        lat = sum(p.latitude for p in self.points) / len(self.points)
        lon = sum(p.longitude for p in self.points) / len(self.points)
        return lat, lon

    def point_at_distance_fraction(self, fraction: float = 0.5) -> TrackPoint:
        if not 0.0 <= fraction <= 1.0:
            raise ValueError("fraction must be between 0 and 1.")

        if not self.points:
            raise ValueError("Route has no points.")
        if fraction == 0.0:
            return self.points[0]

        target_distance = self.distance_m * fraction
        cumulative = 0.0

        for segment in self.segments:
            cumulative += segment.distance_m
            if cumulative >= target_distance:
                return segment.end

        return self.points[-1]

    def weather_query_window(
        self,
        *,
        location: str = "midpoint",
        pad: timedelta = timedelta(hours=1),
    ) -> WeatherQueryWindow:

        if self.start_time is None or self.end_time is None:
            raise ValueError(
                "Route has no timestamps. Use assign_estimated_times() first "
                "or provide a GPX file with time data."
            )

        if location == "midpoint":
            p = self.point_at_distance_fraction(0.5)
            lat, lon = p.latitude, p.longitude
        elif location == "centroid":
            lat, lon = self.centroid
        else:
            raise ValueError("location must be 'midpoint' or 'centroid'.")

        return WeatherQueryWindow(
            latitude=lat,
            longitude=lon,
            start_time=self.start_time - pad,
            end_time=self.end_time + pad,
        )


def _route_from_xml_root(root: ET.Element) -> GPXRoute:
    points = _with_cumulative_distances(_extract_track_points(root))

    if len(points) < 2:
        raise ValueError("GPX file must contain at least two track points.")

    points = _interpolate_internal_missing_times(points)
    segments = build_route_segments(points)

    return GPXRoute(points=points, segments=segments, name=_extract_route_name(root))


def parse_gpx_text(gpx_text: str) -> GPXRoute:
    if not gpx_text or not gpx_text.strip():
        raise ValueError("GPX text is empty.")
    root = ET.fromstring(gpx_text)
    return _route_from_xml_root(root)


def parse_gpx(path: str | Path) -> GPXRoute:
    path = Path(path)
    with path.open("rb") as raw:
        magic = raw.read(2)
    if path.suffix.lower() == ".gz" or magic == b"\x1f\x8b":
        with gzip.open(path, "rb") as gz_file:
            root = ET.parse(gz_file).getroot()
    else:
        root = ET.parse(path).getroot()

    return _route_from_xml_root(root)


def _interpolate_internal_missing_times(points: list[TrackPoint]) -> list[TrackPoint]:
    """Fill timestamp gaps between timed points in the same GPX track segment.

    Missing point times are distributed by distance at the mean speed measured
    between the nearest timed points on either side. Leading and trailing gaps,
    and gaps without positive elapsed time or distance, remain unset.
    """
    updated = list(points)
    index = 0

    while index < len(points):
        if points[index].time is not None:
            index += 1
            continue

        gap_start = index
        segment_index = points[index].segment_index
        while (
            index < len(points)
            and points[index].time is None
            and points[index].segment_index == segment_index
        ):
            index += 1
        gap_end = index

        left_index = gap_start - 1
        right_index = gap_end
        if (
            left_index < 0
            or right_index >= len(points)
            or points[left_index].segment_index != segment_index
            or points[right_index].segment_index != segment_index
        ):
            continue

        left = points[left_index]
        right = points[right_index]
        if left.time is None or right.time is None:
            continue

        elapsed_s = (right.time - left.time).total_seconds()
        distance_m = right.distance_m - left.distance_m
        if elapsed_s <= 0.0 or distance_m <= 0.0:
            continue

        mean_speed_m_s = distance_m / elapsed_s
        for missing_index in range(gap_start, gap_end):
            partial_distance_m = points[missing_index].distance_m - left.distance_m
            estimated_time = left.time + timedelta(
                seconds=partial_distance_m / mean_speed_m_s
            )
            point = points[missing_index]
            updated[missing_index] = replace(point, time=estimated_time)

    return updated


def build_route_segments(points: list[TrackPoint]) -> list[RouteSegment]:
    segments: list[RouteSegment] = []

    for start, end in zip(points, points[1:]):
        # Do not connect separate GPX track segments with artificial jumps.
        if start.segment_index != end.segment_index:
            continue

        distance_m = haversine_distance_m(
            start.latitude,
            start.longitude,
            end.latitude,
            end.longitude,
        )

        if distance_m <= 0:
            continue

        elevation_delta_m: float | None = None
        grade_percent: float | None = None

        if start.elevation_m is not None and end.elevation_m is not None:
            elevation_delta_m = end.elevation_m - start.elevation_m
            grade_percent = 100.0 * elevation_delta_m / distance_m

        elapsed_s: float | None = None
        if start.time is not None and end.time is not None:
            elapsed_s = (end.time - start.time).total_seconds()

        segments.append(
            RouteSegment(
                start=start,
                end=end,
                distance_m=distance_m,
                elevation_delta_m=elevation_delta_m,
                grade_percent=grade_percent,
                bearing_deg=bearing_deg(
                    start.latitude,
                    start.longitude,
                    end.latitude,
                    end.longitude,
                ),
                elapsed_s=elapsed_s,
            )
        )

    return segments


def extract_climbs(
    route: GPXRoute,
    *,
    min_distance_m: float = 500.0,
    min_ascent_m: float = 50.0,
    min_average_grade_percent: float = 3.0,
    max_descent_gap_m: float = 10.0,
) -> list[Climb]:
    """
    Extract likely climbs from the route.

    This is deliberately simple:
    - positive elevation segments are accumulated;
    - small descents are tolerated;
    - only sustained climbs above thresholds are returned.
    """
    climbs: list[Climb] = []
    current: list[RouteSegment] = []
    tolerated_descent = 0.0

    def flush_current() -> None:
        nonlocal current, tolerated_descent

        if not current:
            return

        distance_m = sum(s.distance_m for s in current)
        ascent_m = sum(
            max(0.0, s.elevation_delta_m or 0.0)
            for s in current
        )

        start_point = current[0].start
        end_point = current[-1].end

        if (
            start_point.elevation_m is not None
            and end_point.elevation_m is not None
        ):
            net_gain = end_point.elevation_m - start_point.elevation_m
        else:
            net_gain = ascent_m

        average_grade = 100.0 * net_gain / distance_m if distance_m > 0 else 0.0

        if (
            distance_m >= min_distance_m
            and ascent_m >= min_ascent_m
            and average_grade >= min_average_grade_percent
        ):
            climbs.append(
                Climb(
                    start_point=start_point,
                    end_point=end_point,
                    distance_m=distance_m,
                    ascent_m=ascent_m,
                    net_elevation_gain_m=net_gain,
                    average_grade_percent=average_grade,
                    start_time=start_point.time,
                    end_time=end_point.time,
                )
            )

        current = []
        tolerated_descent = 0.0

    for segment in route.segments:
        elevation_delta = segment.elevation_delta_m

        if elevation_delta is None:
            continue

        if elevation_delta > 0:
            current.append(segment)
            tolerated_descent = 0.0
        elif current and abs(elevation_delta) <= max_descent_gap_m:
            current.append(segment)
            tolerated_descent += abs(elevation_delta)

            if tolerated_descent > max_descent_gap_m:
                flush_current()
        else:
            flush_current()

    flush_current()
    return climbs


def assign_estimated_times(
    route: GPXRoute,
    *,
    start_time: datetime,
    duration: timedelta,
) -> GPXRoute:
    if not route.points:
        raise ValueError("Route has no points.")

    total_distance = route.distance_m
    if total_distance <= 0:
        raise ValueError("Route distance must be positive.")

    new_points: list[TrackPoint] = []

    for point in route.points:
        point_distance = point.distance_m
        fraction = point_distance / total_distance
        estimated_time = start_time + duration * fraction

        new_points.append(replace(point, time=estimated_time))

    return GPXRoute(
        points=new_points,
        segments=build_route_segments(new_points),
        name=route.name,
    )


def haversine_distance_m(
    lat1: float,
    lon1: float,
    lat2: float,
    lon2: float,
) -> float:
    earth_radius_m = 6_371_000.0

    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lambda = math.radians(lon2 - lon1)

    a = (
        math.sin(d_phi / 2.0) ** 2
        + math.cos(phi1)
        * math.cos(phi2)
        * math.sin(d_lambda / 2.0) ** 2
    )

    return 2.0 * earth_radius_m * math.atan2(
        math.sqrt(max(0.0, a)),
        math.sqrt(max(0.0, 1.0 - a)),
    )


def bearing_deg(
    lat1: float,
    lon1: float,
    lat2: float,
    lon2: float,
) -> float:
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    d_lambda = math.radians(lon2 - lon1)

    x = math.sin(d_lambda) * math.cos(phi2)
    y = (
        math.cos(phi1) * math.sin(phi2)
        - math.sin(phi1) * math.cos(phi2) * math.cos(d_lambda)
    )

    bearing = math.degrees(math.atan2(x, y))
    return (bearing + 360.0) % 360.0


def _extract_track_points(root: ET.Element) -> list[TrackPoint]:
    points: list[TrackPoint] = []
    segment_index = 0

    track_segments = [
        elem for elem in root.iter()
        if _local_name(elem.tag) == "trkseg"
    ]

    if track_segments:
        for trkseg in track_segments:
            for trkpt in trkseg:
                if _local_name(trkpt.tag) == "trkpt":
                    points.append(_parse_point(trkpt, segment_index))
            segment_index += 1
    else:
        # Fallback for route-style GPX files using <rtept>.
        route_points = [
            elem for elem in root.iter()
            if _local_name(elem.tag) == "rtept"
        ]

        for rtept in route_points:
            points.append(_parse_point(rtept, segment_index))

    return points


def _extract_route_name(root: ET.Element) -> str | None:
    for container_name in ("trk", "rte", "metadata"):
        for container in root:
            if _local_name(container.tag) != container_name:
                continue

            for child in container:
                if _local_name(child.tag) == "name" and child.text:
                    name = child.text.strip()
                    if name:
                        return name

    return None


def _with_cumulative_distances(points: list[TrackPoint]) -> list[TrackPoint]:
    if not points:
        return []

    distance_m = 0.0
    points_with_distance = [replace(points[0], distance_m=distance_m)]

    for start, end in zip(points, points[1:]):
        if start.segment_index == end.segment_index:
            distance_m += haversine_distance_m(
                start.latitude,
                start.longitude,
                end.latitude,
                end.longitude,
            )

        points_with_distance.append(replace(end, distance_m=distance_m))

    return points_with_distance


def _try_parse_float(value: str | None) -> float | None:
    if value is None:
        return None
    stripped = value.strip()
    if not stripped:
        return None
    try:
        parsed = float(stripped)
    except ValueError:
        return None
    return parsed if math.isfinite(parsed) else None


def _parse_point(elem: ET.Element, segment_index: int) -> TrackPoint:
    lat = float(elem.attrib["lat"])
    lon = float(elem.attrib["lon"])

    elevation_m: float | None = None
    time: datetime | None = None
    cadence_rpm: float | None = None
    heart_rate_bpm: float | None = None
    power_w: float | None = None
    temperature_c: float | None = None

    for child in elem:
        name = _local_name(child.tag)

        if name == "ele" and child.text is not None:
            elevation_m = _try_parse_float(child.text)

        elif name == "time" and child.text is not None:
            time = _parse_gpx_time(child.text)

        elif name == "extensions":
            for ext in child.iter():
                ext_name = _local_name(ext.tag).lower()
                if ext_name == "cad" and cadence_rpm is None:
                    cadence_rpm = _try_parse_float(ext.text)
                elif ext_name == "hr" and heart_rate_bpm is None:
                    heart_rate_bpm = _try_parse_float(ext.text)
                elif ext_name in ("power", "watts") and power_w is None:
                    power_w = _try_parse_float(ext.text)
                elif ext_name in ("atemp", "temp") and temperature_c is None:
                    temperature_c = _try_parse_float(ext.text)

    return TrackPoint(
        latitude=lat,
        longitude=lon,
        elevation_m=elevation_m,
        time=time,
        segment_index=segment_index,
        cadence_rpm=cadence_rpm,
        heart_rate_bpm=heart_rate_bpm,
        power_w=power_w,
        temperature_c=temperature_c,
    )


def _parse_gpx_time(value: str) -> datetime:
    value = value.strip()

    if value.endswith("Z"):
        value = value[:-1] + "+00:00"

    return datetime.fromisoformat(value)


def _local_name(tag: str) -> str:
    if "}" in tag:
        return tag.split("}", 1)[1]
    return tag
