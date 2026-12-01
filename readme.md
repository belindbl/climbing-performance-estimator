# Climbing Performance Estimator

A local tool for estimating cycling performance from GPX rides, comparing efforts on the same climb, and inspecting the assumptions behind each estimate. The command-line workflow is the primary entry point; browser and desktop 3D tools are available for route inspection and segmentation.

The project was developed as a technical exploration of applied physics modelling, geospatial processing, browser-based visualisation, and analytical workflow design. Rather than functioning as a consumer training application, the repository exists primarily as a demonstration of software engineering, data processing, modelling, and interface development skills.

It combines GPX parsing, environmental context modelling, interactive route segmentation, numerical analysis, and visual tooling into a cohesive local workflow.

## Setup and Usage

The project uses [uv](https://docs.astral.sh/uv/) to manage Python and dependencies. It targets Python 3.12, as recorded in `.python-version` and `pyproject.toml`.

Install uv using its [official installation instructions](https://docs.astral.sh/uv/getting-started/installation/), then run:

```powershell
uv python install
uv sync
```

Estimate the detected climbs in a ride. Set the rider's mass to calculate rider-specific power and watts per kilogram:

```powershell
uv run cl-perf estimate data/gpx/la_redoute.gpx --rider "Rider name" --rider-mass-kg 66
```

Compare a climb to another GPX on the same route. The comparison is matched by GPS location; each ride only needs timestamps across the selected climb, even if the rest of its route is untimed:

```powershell
uv run cl-perf estimate data/ride.gpx --rider "Rider A" --rider-mass-kg 66 `
  --compare data/other-ride.gpx --comparison-rider "Rider B" --comparison-rider-mass-kg 71
```

Use `--climb 2` to select one detected climb, `--start-km 4.2 --end-km 9.6` to choose an exact section, `--full-route` to analyze the whole file, or `--format json` for structured output. `uv run cl-perf estimate --help` lists all options.

Use `uv add <package>` for runtime dependencies and `uv add --dev <package>` for development dependencies. These commands update `pyproject.toml` and `uv.lock` together.

### Route Inspection and Visualisation Tools

```powershell
uv run python tools/open_segment_gui.py
uv run python tools/gpx_comp.py data/ride.gpx
uv run python tools/open_gpx_3d_exp.py "data/gpx/Alpe d'Huez.gpx"
uv run --group dev python tools/view_gpx_3d.py "data/gpx/Alpe d'Huez.gpx"
```

## Modeling Path and Assumptions

Power values are estimated from GPX timing and elevation with the listed rider and bike assumptions; they are not power-meter readings. The CLI comparison estimator fetches temperature, surface pressure, and humidity for air density when timestamped route data permits. If API weather is unavailable, pass all three reference options: `--reference-temperature-c`, `--reference-pressure-hpa`, and `--reference-humidity-pct`. Wind effects are not included in the CLI comparison estimate.

The GPX workflow uses one segment-work estimator for both ordinary routes and routes with user-defined adjustments. It calculates gravity, rolling-resistance, and aerodynamic work across timed route segments, then divides by total elapsed time. Without adjustments, each route segment uses the rider's base bike assumptions.

Air density in the GPX workflow is calculated from weather sample temperature, surface pressure, and relative humidity. API weather is preferred; if unavailable, provide a complete `WeatherSample` through the workflow's `reference_weather` argument. The workflow API accepts `headwind_m_s` as a constant wind component applied to every route segment; positive values are headwinds, negative values are tailwinds, and `0` adds no direct wind effect. API-derived wind is calculated per segment heading and scaled by `wind_exposure_factor` (default `0`). The CLI is a separate comparison estimator and does not apply wind adjustments.

The browser GUI estimates segment power and displays altitude-adjusted sea-level power (aSLP) as an estimated value with an approximate low–high range. That range is based on published confidence intervals for group-mean critical-power decline with altitude; it is not an individual-rider prediction interval.

### Drafting Assumptions

The GUI offers solo riding, first through fourth wheel in a cyclist paceline, and motorcycle drafting as separate segment choices. The wheel-position drag factors (0.96, 0.53, 0.47, 0.44) come from wind-tunnel measurements for a four-rider uphill formation. They are approximate outside the study's conditions, including its 7.5% gradient and 6 m/s speed.

Motorcycle drafting accepts estimated gaps per interval, with a mean-gap fallback when only one distance is known. The wind-tunnel curve supplies the point estimate; a more draft-favorable CFD-RANS fit supplies a lower aero-coefficient scenario. The GUI shows the resulting modeled-power span. This is a comparison of study data series, not a statistical confidence interval; the paper reports that RANS overpredicts the far-wake effect beyond about 4.8 m. See [the curve-fit notes](docs/motorcycle-drafting-fit.md) for data, fit diagnostics, and limits.

## Technical Focus

- geospatial route parsing and processing (including `.gpx.gz`)
- physics-informed performance estimation
- structured analytical workflows
- environmental and weather-context integration
- reproducible scenario modelling

## Core Features

### GPX Route Processing

The project parses GPX tracks into structured route representations including:

- route geometry and cumulative distances
- elevation profiles and gradients
- timestamps and elapsed durations
- heading information
- segment-level statistics

### Interactive Route Segmentation and 3D Visualisation

The browser-based GUI allows routes to be segmented interactively through breakpoint placement in both 2D and 3D views:

- draggable breakpoints in both the 2D elevation profile and the 3D route view
- editable segment boundaries
- cyclist paceline position by wheel number
- optional motorcycle drafting intervals with an estimated gap in metres
- synchronised 2D and 3D visualisation with live analytical updates
- 3D Terrarium DEM terrain meshes with draped OSM, OpenTopoMap, or Esri Satellite imagery (or standalone shaded-relief DEM)
- camera-centered free-look, ground-plane panning, and gradient/elevation/segment coloring

The shared 3D rendering layer is implemented with Three.js (`tools/shared/gpx_3d_viewer.js`) backed by a local Python HTTP and cached tile proxy (`tools/_gui_common.py`), alongside a standalone PyVista desktop viewer (`tools/view_gpx_3d.py`).

### Environmental Context Integration

Weather samples can adjust wind by segment heading in the GUI and workflow API. The workflow also accepts a constant headwind or tailwind directly. Weather-derived adjustments depend on sample availability, segment timestamps, heading, and wind exposure assumptions:

- wind direction and speed integration
- route heading interaction and per-segment wind components
- environmental scenario adjustments and manual reference weather overrides

### Scenario-Based Modelling and Validation

The analytical workflow is intentionally scenario-driven. Instead of producing a single opaque result, the project exposes how outputs change when route context, rider configuration, environmental conditions, or segmentation assumptions are modified. Scenarios generated through the GUI are serialised into structured JSON payloads to support parameter sensitivity analysis, deterministic reproduction, and separation of UI and analytical execution.

## Architecture

The repository follows a modular package-oriented structure:

```text
climbing_performance/
  aslp.py               altitude-adjusted performance helpers
  cli.py                standalone ride and climb estimates
  gpx.py                GPX parsing and route processing
  gpx_compare.py        location-matched multi-ride comparison
  metrics.py            core analytical calculations
  models.py             structured rider, bike, and climb models
  route_hydration.py    GUI-ready route enrichment workflows
  weather.py            environmental context utilities
  workflow.py           scenario orchestration workflows

tools/
  _gui_common.py        shared local server and cached map/DEM tile proxy
  open_segment_gui.py   local server launcher for the segment GUI
  open_gpx_3d_exp.py    local server launcher for the standalone 3D GPX cropper
  gpx_comp.py           local server launcher for the GPX comparison GUI
  view_gpx_3d.py        standalone PyVista 3D GPX viewer and cropper
  shared/               shared Three.js 3D viewer engine and dark theme CSS
  segment_gui/          interactive 2D/3D route segmentation interface
  gpx_3d_exp/           standalone Three.js 3D GPX viewer and cropper
  gpx_compare_gui/      browser GPX comparison interface

data/
  gpx/                  bundled and reference GPX routes
  weather/              static reference weather data
  cache/                local weather and active scenario cache

docs/
  roadmap.md            modeling TODOs and roadmap
  motorcycle-drafting-fit.md  drafting curve-fit diagnostics and limits

tests/
  package and workflow validation tests
```

### Engineering Considerations

Several implementation decisions were made specifically to demonstrate broader software engineering principles:

- modular analytical architecture
- separation of UI and calculation layers
- reusable data models and shared 3D/tile infrastructure
- structured workflow orchestration
- reproducible state persistence
- browser-to-Python integration
- interactive visual tooling
- extensible validation workflows

The project intentionally prioritises inspectability and workflow clarity over minimalism.

## Current Status

This is an active independent technical project intended for experimentation, modelling exploration, and analytical system design. See [the roadmap](docs/roadmap.md) for current modeling TODOs, terrain/wind sheltering plans, and road-surface rolling-resistance work.

## Licence
