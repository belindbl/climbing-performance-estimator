# Modeling Pipeline TODOs and Roadmap

This document tracks modeling issues and feature decisions identified in a review of the current pipeline. Items are recommendations, not claims that the modeling assumptions have already been validated.

## Issues to address

- [ ] **Clarify the meaning and limits of modeled power.** Estimates depend on GPX timing, elevation, and assumed rider/bike parameters; they are not power-meter readings. Keep this qualification next to outputs and explain which assumptions apply to each mode.
- [x] **Apply reference wind to the headwind calculation.** The segment GUI now projects manually supplied wind speed and direction onto each route segment when an API sample is unavailable.

## Planned modeling work

- [ ] **Review weather as a default dependency.** Weather is fetched externally and route context currently uses a midpoint sample nearest the route start time. Make weather opt-in unless the sampling method and its impact are validated; handle fetch failures without obscuring the base estimate.
- [ ] **Validate weather sampling before expanding it.** If weather adjustment remains a first-class feature, evaluate route- and time-varying samples against representative rides. Avoid presenting midpoint-derived adjustments as precise route-wide conditions.
- [x] **Accept manually supplied weather for historical performances.** GPX estimates accept reference temperature, surface pressure, and humidity when API weather is unavailable; comparison estimates accept per-track API samples or an explicitly entered shared reference sample. Wind remains a separate adjustment.
- [ ] **Define a defensible wind exposure model.** `wind_exposure_factor` is a user-set proxy, and crosswind is reported but not used by the power calculation. Either document and validate these semantics or simplify to a direct headwind scenario input.
- [x] **Fit and bound the distance-to-drag curve.** The pipeline uses separate wind-tunnel and CFD-RANS fits, reports their modeled-power span, and documents fit residuals and the RANS far-wake limitation. The range is a model comparison, not a confidence interval.
- [ ] **Validate segmented estimation against reference data.** Segment-level speeds and environmental adjustments provide more detail than the average-speed estimate, but are not necessarily more accurate. Compare both methods with representative power-meter data before treating segmented results as superior.
- [ ] **Model road surface type and condition for rolling resistance ($C_{rr}$).** Distinguish smooth race tarmac (e.g., MSR), rough/worn mountain passes (e.g., older Italian climbs), packed gravel/sterrato (e.g., Strade Bianche, Colle delle Finestre), and cobbles (e.g., RVV). Auto-tag GPX segments from OpenStreetMap (`surface`, `smoothness`, `tracktype` via Valhalla `/trace_attributes`, OpenRouteService `extra_info`, Overpass API, or BRouter GeoJSON), combine with historical precipitation for wet/dry $C_{rr}$ modifiers, and support manual per-segment overrides informed by official race roadbooks, street-level imagery (Mapillary/KartaView/Google Street View), or race-week repaving/recon notes.

## Features to simplify, defer, or remove

- [x] **Align the root README with current GUI and model behavior.** Documented wheel-position factors, continuous motorcycle-gap inputs, estimated aSLP ranges, and the assumptions behind the GPX workflow.
- [x] **Remove numeric input steppers from the GUIs.** Keep number fields keyboard-editable and navigable with Tab and Shift+Tab.
- [ ] **Keep altitude-adjusted sea-level power (aSLP) secondary.** It is another inferred quantity layered on modeled power. Label it exploratory and avoid making it a headline result without validation.
- [ ] **Reduce detailed segment controls to validated scenarios.** Consider a small set of understandable presets instead of arbitrary per-segment aero multipliers and rolling-resistance overrides, unless users have a validated need for those controls.
- [ ] **Reassess GUI scope against the CLI-first workflow.** If 3D rendering, synchronized views, and live advanced metrics are primarily demonstration features, prioritize route viewing and basic segment selection and defer the rest.

## Cleanup

- [x] **Use weather inputs for air density.** Density is calculated from temperature, surface pressure, and relative humidity. Active estimate paths prefer API samples and require a reference sample when API weather is unavailable.
- [x] **Add standalone dev 3D GPX visualizer.** Added `pyvista` to the `dev` dependency group and created `tools/view_gpx_3d.py` for browser-free 3D route inspection (`--type {ribbon,curtain,both}`, `--color {gradient,elev}` defaulting to 100 m binned gradient via `--grade-step`, and cached OSM/OpenTopoMap/Esri Satellite basemap tiles via `--basemap` / `[M]`) with a subtle ground compass (`N/E/S/W`), unrestricted trackball turn/flip controls, a single dual-handle bottom range slider for cropping both ends, and cropped GPX export (`[E]`).
- [x] **Add experimental Three.js browser 3D GPX viewer.** Ported the 3D viewer (`ribbon`/`curtain`/`both`, 100 m binned gradient or elevation coloring, left-aligned legend, single dual-handle crop slider, cropped GPX export, subtle compass, TrackballControls turn/flip, and cached OSM/Topo/Satellite basemap tiles with required license attributions and local-use disclaimers) to a separate browser tool at `tools/gpx_3d_exp/` with launcher `tools/open_gpx_3d_exp.py`.

## Optimization and compression

### Dependencies and install footprint
- [x] **Trim core runtime dependencies in `pyproject.toml`.** Reduced core `[project.dependencies]` to `requests` and `tzdata`, moving `numpy`, `pandas`, `rasterio`, and `python-dotenv` into optional `dev` / `notebooks` dependency groups.

### Runtime and algorithmic optimization
- [x] **Cache cumulative distances on `GPXRoute` and optimize `gpx_compare.py` lookups.** Added `@cached_property` for `GPXRoute.point_distances_m` and `GPXRoute.distance_m`, updated `point_at_distance()` to reuse cached distances, and eliminated redundant start-time lookups inside `gap_samples()`.
- [x] **Reuse an HTTP `requests.Session()` in `tools/open_gpx_3d_exp.py` and `climbing_performance/weather.py`.** Both weather requests and tile proxy fetches now reuse keep-alive `requests.Session()` instances.
- [x] **Add eviction/size limits for the local tile cache.** Added `prune_tile_cache()` in `tools/_gui_common.py` (100 MiB cap + 30-day TTL) invoked by both 3D viewers.

### Code deduplication and consolidation
- [x] **Extract shared local server and tile-proxy helpers under `tools/`.** Consolidated `first_available_port()`, `TILE_PROVIDERS`, `fetch_cached_tile()`, `get_tile_session()`, and `prune_tile_cache()` into `tools/_gui_common.py` and updated `open_segment_gui.py`, `gpx_comp.py`, `open_gpx_3d_exp.py`, and `view_gpx_3d.py`.
- [ ] **Consolidate shared browser GUI styles and 3D viewer code.** Extracted shared dark-theme tokens/overlays into `tools/shared/theme.css`, shared tile-proxy helper (`try_serve_tile_request()`) into `tools/_gui_common.py`, and the reusable Three.js 3D engine (`Route3DViewport` with Google Earth/Maps-style `THREE.MapControls`, ribbon/curtain, binned gradient/elevation/segment coloring, compass, legend, and cached OSM/Topo/Satellite basemap) into `tools/shared/gpx_3d_viewer.js`. Integrated into `tools/segment_gui/` (`open_segment_gui.py` now uses `ThreadingTCPServer` + tile proxy). Remaining: migrate `tools/gpx_compare_gui/` and refactor or retire `tools/gpx_3d_exp/` / `tools/view_gpx_3d.py`.

### Data and repository compression
- [x] **Support `.gpx.gz` in `parse_gpx()`.** Added transparent gzip decompression in `climbing_performance/gpx.py` (existing `data/` `.gpx` files left intact so user rides can be compressed or moved selectively).
- [x] **Compress documentation screenshots in `docs/assets/`.** Losslessly re-compressed all 7 PNGs (`427.3 KB -> 388.5 KB`).
- [ ] **Strip embedded outputs from `notebooks/*.ipynb`.** `notebooks/model_validation.ipynb` (~83.5 KB) and other notebooks embed cell outputs; stripping outputs before commit (e.g. `nbstripout`) keeps diffs clean and repo size minimal.

## Suggested order

1. ~~Add direct manual weather sample input for historical performances.~~
2. ~~Fit and validate lower and upper bounds for the drafting curve; retain interval inputs and the mean-distance fallback.~~
3. Decide whether weather adjustment and aSLP have enough validation to remain prominent features; prune disconnected helpers and defer UI/model features without a validated use case.
