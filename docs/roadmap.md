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
- [ ] **Consolidate shared browser GUI styles and 3D viewer code.** Extracted shared dark-theme tokens/overlays into `tools/shared/theme.css`, shared tile-proxy helper (`try_serve_tile_request()`) into `tools/_gui_common.py`, and the reusable Three.js 3D engine (`Route3DViewport` with Google Earth/Maps-style `THREE.MapControls`, ribbon/curtain, binned gradient/elevation/segment coloring, compass, legend, and cached OSM/Topo/Satellite basemap) into `tools/shared/gpx_3d_viewer.js`. Integrated into `tools/segment_gui/` (`open_segment_gui.py` now uses `ThreadingTCPServer` + tile proxy). Remaining: migrate `tools/gpx_compare_gui/` and refactor or retire `tools/gpx_3d_exp/` / `tools/view_gpx_3d.py`.

### Data and repository compression
- [ ] **Strip embedded outputs from `notebooks/*.ipynb`.** `notebooks/model_validation.ipynb` (~83.5 KB) and other notebooks embed cell outputs; stripping outputs before commit (e.g. `nbstripout`) keeps diffs clean and repo size minimal.

## Suggested order

1. Decide whether weather adjustment and aSLP have enough validation to remain prominent features; prune disconnected helpers and defer UI/model features without a validated use case.
