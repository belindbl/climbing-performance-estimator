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
- [ ] **Trim core runtime dependencies in `pyproject.toml`.** `climbing_performance/` only imports the standard library, `requests`, and `tzdata`. Moving `numpy`, `pandas`, `rasterio` (GDAL), and `python-dotenv` into optional `notebooks` or `dev` dependency groups will significantly reduce base install size and resolution time.

### Runtime and algorithmic optimization
- [ ] **Cache cumulative distances on `GPXRoute` and optimize `gpx_compare.py` lookups.** `point_at_distance()` currently rebuilds `[point.distance_m for point in route.points]` and recomputes `route.distance_m` on every call, and `gap_samples()` invokes `elapsed_at_distance()` and full-route GPS matching per grid step (`O(G * N)`). Caching the distance array once per route and using a windowed/monotonic search for GPS alignment will speed up multi-ride comparisons.
- [ ] **Reuse an HTTP `requests.Session()` in `tools/open_gpx_3d_exp.py` and `climbing_performance/weather.py`.** Avoids repeated TLS handshakes when fetching multiple map tiles or weather requests.
- [ ] **Add eviction/size limits for the local tile cache.** `%TEMP%/cl_perf_tile_cache` grows without bound across routes and zoom levels; add a max-size or TTL cleanup pass.

### Code deduplication and consolidation
- [ ] **Extract shared local server and tile-proxy helpers under `tools/`.** `first_available_port()` and `SimpleHTTPRequestHandler` boilerplate are duplicated across `tools/open_segment_gui.py`, `tools/gpx_comp.py`, and `tools/open_gpx_3d_exp.py`, and `TILE_PROVIDERS` / tile-caching logic is duplicated between `tools/view_gpx_3d.py` and `tools/open_gpx_3d_exp.py`.
- [ ] **Consolidate shared browser GUI styles and 3D viewer code.** `tools/segment_gui/`, `tools/gpx_compare_gui/`, and `tools/gpx_3d_exp/` duplicate dark-theme CSS tokens and Three.js/GPX-parsing utilities (~120 KB of JS combined). Once `gpx_3d_exp` is validated, decide whether to merge it into `segment_gui` or retire the overlapping PyVista/Three.js viewer.

### Data and repository compression
- [ ] **Support `.gpx.gz` or prune large sample GPX files from `data/`.** Four ~600 KB TDF Stage 6 GPX tracks and `Ollon - Villars.gpx` account for ~2.7 MB of the repo (~3.0 MB total in `data/`). Adding transparent `gzip.open` support in `parse_gpx()` shrinks XML GPX files by ~75–85%, or move non-test ride files into a gitignored folder under `data/gpx/`.
- [ ] **Compress documentation screenshots in `docs/assets/`.** Seven PNGs total ~427 KB; converting to WebP or running lossless PNG compression (`oxipng`/`pngquant`) can cut asset size by 50–70%.
- [ ] **Strip embedded outputs from `notebooks/*.ipynb`.** `notebooks/model_validation.ipynb` (~83.5 KB) and other notebooks embed cell outputs; stripping outputs before commit (e.g. `nbstripout`) keeps diffs clean and repo size minimal.

## Suggested order

1. ~~Add direct manual weather sample input for historical performances.~~
2. ~~Fit and validate lower and upper bounds for the drafting curve; retain interval inputs and the mean-distance fallback.~~
3. Decide whether weather adjustment and aSLP have enough validation to remain prominent features; prune disconnected helpers and defer UI/model features without a validated use case.
