# Modeling Pipeline TODOs and Roadmap

This document tracks modeling issues and feature decisions identified in a review of the current pipeline. Items are recommendations, not claims that the modeling assumptions have already been validated.

## Issues to address

- [ ] **Clarify the meaning and limits of modeled power.** Estimates depend on GPX timing, elevation, and assumed rider/bike parameters; they are not power-meter readings. Keep this qualification next to outputs and explain which assumptions apply to each mode.

## Planned modeling work

- [ ] **Review weather as a default dependency.** Weather is fetched externally and route context currently uses a midpoint sample nearest the route start time. Make weather opt-in unless the sampling method and its impact are validated; handle fetch failures without obscuring the base estimate.
- [ ] **Validate weather sampling before expanding it.** If weather adjustment remains a first-class feature, evaluate route- and time-varying samples against representative rides. Avoid presenting midpoint-derived adjustments as precise route-wide conditions.
- [ ] **Define a defensible wind exposure model.** `wind_exposure_factor` is a user-set proxy, and crosswind is reported but not used by the power calculation. Either document and validate these semantics or simplify to a direct headwind scenario input.
- [ ] **Validate segmented estimation against reference data.** Segment-level speeds and environmental adjustments provide more detail than the average-speed estimate, but are not necessarily more accurate. Compare both methods with representative power-meter data before treating segmented results as superior.
- [ ] **Model road surface type and condition for rolling resistance ($C_{rr}$).** Distinguish smooth race tarmac (e.g., MSR), rough/worn mountain passes (e.g., older Italian climbs), packed gravel/sterrato (e.g., Strade Bianche, Colle delle Finestre), and cobbles (e.g., RVV). Auto-tag GPX segments from OpenStreetMap (`surface`, `smoothness`, `tracktype` via Valhalla `/trace_attributes`, OpenRouteService `extra_info`, Overpass API, or BRouter GeoJSON), combine with historical precipitation for wet/dry $C_{rr}$ modifiers, and support manual per-segment overrides informed by official race roadbooks, street-level imagery (Mapillary/KartaView/Google Street View), or race-week repaving/recon notes.

## Features to simplify, defer, or remove

- [ ] **Keep altitude-adjusted sea-level power (aSLP) secondary.** It is another inferred quantity layered on modeled power. Label it exploratory and avoid making it a headline result without validation.
- [ ] **Reduce detailed segment controls to validated scenarios.** Consider a small set of understandable presets instead of arbitrary per-segment aero multipliers and rolling-resistance overrides, unless users have a validated need for those controls.
- [ ] **Reassess GUI scope against the CLI-first workflow.** If 3D rendering, synchronized views, and live advanced metrics are primarily demonstration features, prioritize route viewing and basic segment selection and defer the rest.

## Optimization and compression

### Code deduplication and consolidation
- [ ] **Consolidate shared browser GUI styles and 3D viewer code.** Extracted shared dark-theme tokens/overlays into `tools/shared/theme.css`, shared tile-proxy helper (`try_serve_tile_request()`) into `tools/_gui_common.py`, and the reusable Three.js 3D engine (`Route3DViewport` with Google Earth/Maps-style `THREE.MapControls`, ribbon/curtain, binned gradient/elevation/segment coloring, compass, legend, and cached OSM/Topo/Satellite basemap) into `tools/shared/gpx_3d_viewer.js`. Integrated into `tools/segment_gui/` (`open_segment_gui.py` now uses `ThreadingTCPServer` + tile proxy; `gpx_compare_gui` retired). Remaining: refactor or retire `tools/gpx_3d_exp/` / `tools/view_gpx_3d.py`.

### Data and repository compression
- [x] **Strip embedded outputs from `notebooks/model_validation.ipynb` and Batch 1 dead-code cleanup.** Stripped ~64 KB of embedded outputs from `notebooks/model_validation.ipynb`, deleted broken `notebooks/analysis.ipynb` and redundant `main.py`, removed unused `tzdata` dependency, dead Python helpers/imports (`dem_anchor_samples`, `_kmh_to_ms`, `SYNC_MODE_TEMPORAL`), dead JS helpers (`parseGpx`, `bearing`, `average`, `reset3dCamera`, `refreshOverlay`, `clearRiderMarkers`), retired `/api/compare/*` endpoints in `open_segment_gui.py`, updated `docs/process-diagram.md`, and cleaned stale `.pyc`/`.egg-info`/`docs/assets/`.

### Telemetry, attack detection, and GUI polish
- [x] **Fix cross-module physics equations, drivetrain efficiency, and pipeline bugs (3-agent validation).** Fixed aerodynamic power across `metrics.py`, `workflow.py`, `bayesian_model.py`, and `segment_gui.js` from `v_air^3` to exact `v_air * |v_air| * v_road`; standardized `GRAVITY_M_S2 = 9.80665`, crank `drivetrain_efficiency = 0.975`, 3D road speed `hypot(dx, dz) / dt`, and `wind_height_factor = 0.72` (10 m → ~1.2 m); unified motorcycle drafting (`base * moto`, eliminating double-application); fixed 2D trig in `attacks.py`; added `None` guards in `weather.py`, fixed `dem_anchor_samples` and `point_at_distance_fraction(0.0)` in `gpx.py`, fixed mixed weight units in `terrain_wind.py`, enabled `temperature_c` air density in `bayesian_model.py`, and deduplicated row 58 in `pro_vam_climbs.csv`. Re-validated La Redoute 2026: all 7.5 kg scenarios now land inside the `8.7–9.3 W/kg` benchmark (`8.97–9.29 W/kg`).
- [x] **Implement GPX extension parsing and attack/acceleration estimation pipeline.** Extended `TrackPoint` in `climbing_performance/gpx.py` to parse `<cad>`, `<hr>`, `<power>`/`<watts>`, and `<atemp>`/`<temp>`, created `climbing_performance/attacks.py` (`compute_telemetry_series`, `detect_attacks`, `peak_effort_windows`, `telemetry_payload`) with configurable `AttackThresholds` and sampling diagnostics, and wired `telemetry` into `route_hydration.py`.
- [x] **Add Telemetry & Attacks tab and 3-agent GUI quick wins in `tools/segment_gui/`.** Added standalone `segment_telemetry.js` graphing all available GPX channels (defaulting to instantaneous Speed + Cadence) with provenance badges, editable attack thresholds, shaded attack bands, playback sync, and one-click **Split at Attack** breakpoints. Converted view switching to a `role="tablist"` bar (`1`/`2`/`3` shortcuts), removed redundant `#reset3dView`, scoped global CSS selectors, defaulted `<details class="advanced">` to collapsed, hid multi-track `Sync`/`Origin` in single-track mode, and standardized `Std. 60 kg W/kg` / `Altitude CP penalty` labels.
- [ ] **Follow-up GUI refactors (from 3-agent review).** Reconcile single-ride vs multi-GPX comparison physics models in `segment_compare.js`; add an explicit manual weather override toggle; propagate RSS uncertainty into `aSLP` and wheel-drafting positions; merge `#segmentList` and `#segmentBreakdown` in the sidebar; extract `segment_physics.js`; preserve breakpoints when changing the comparison reference track.

## Suggested order

1. Decide whether weather adjustment and aSLP have enough validation to remain prominent features; prune disconnected helpers and defer UI/model features without a validated use case.
