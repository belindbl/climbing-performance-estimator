# Broadcast Graphics Implementation & Production Integration Spec

This document outlines the architecture of the `cl-perf` **Broadcast Graphics Studio & HTML5 Overlay** (`tools/broadcast_gfx/` + `tools/open_broadcast_gfx.py`) and how it scales from YouTube/media post-stage breakdowns to live TV broadcast graphics (OBS Studio, vMix, CasparCG, Vizrt HTML5).

---

## 1. Current Prototype Capabilities

Launch locally with:

```powershell
python tools/open_broadcast_gfx.py
```

- **16:9 Broadcast Stage (`1920×1080`):** Respects TV action-safe (`3.5%`) and title-safe (`5%`) margins (toggleable guide overlay in Studio mode; hidden in `?obs=1` on-air mode).
- **Four Independent On-Air Graphics Bugs** (individually toggleable with smooth CSS transitions):
  1. **Top-Left Climb Header Bug:** Event subtitle, climb name, `KM TO SUMMIT`, color-coded live gradient (`%`), average grade, elevation, and elapsed time.
  2. **Top-Right Wind & Terrain Shelter Bug:** Rotating wind-flow compass arrow, ambient wind speed/direction, effective headwind/tailwind (including `1.2 m` rider-height log-law shear), and upwind DEM terrain exposure (`% DEM exp`).
  3. **Bottom-Left Lower-Third Telemetry & Rider Comparison Deck:** Tabular-numeral rider cards displaying live **60 kg Étalon W/kg ± 90% CI**, **VAM (m/h)**, **Speed (km/h)**, **Gap vs. Ref (m)**, and active **Drafting / Moto badge** (`3RD WHEEL`, `1ST WHEEL · MOTO 8m`).
  4. **Bottom-Right Corner Elevation Profile Bug:** Compact SVG climb profile with live animated rider dots and vertical progress cursor.
- **Backdrop Modes:**
  - `3D Satellite` / `3D OSM` / `3D Shaded DEM` (reuses `tools/shared/gpx_3d_viewer.js` with 2-tier high-res route corridor tiles and toggleable 3D wind streamlines).
  - `Transparent (OBS)` — alpha-channel HTML5 Browser Source for direct compositing over live race video.
  - `Chroma Green (#00b140)` — hardware keyer / NLE (DaVinci Resolve, Premiere Pro) workflow.
  - `Studio Dark` — standalone dark slate for podcasts and tactical explainers.
- **Workflow Integration:**
  - **OBS / vMix URL generator (`?obs=1&bg=transparent&preset=la-redoute&autoplay=1`):** Strips all producer controls for direct 1920×1080 Browser Source ingestion.
  - **Segment GUI Sync:** Pulls the active route, breakpoints, and drafting intervals directly from `/api/scenarios/active`.
  - **Media Export:** One-click PNG snapshot and 30 fps WebM clip recording (`MediaRecorder`) of the 3D stage.

---

## 2. Scaling to Live Race Broadcast & Commercial Media Production

```mermaid
flowchart LR
    A["Telemetry Feed\n(Live GPS/Transponder WebSocket\nor Post-Stage GPX/FIT)"] --> B["cl-perf Physics & Bayesian Engine\n(60 kg Etalon + 90% CI\n+ DEM Upwind Wind Cover)"]
    B --> C["State / Graphics API\n(JSON / WebSocket Push\n1-5 Hz)"]
    C --> D["HTML5 Render Layer\n(1920x1080 Alpha / Key+Fill)"]
    D --> E["OBS / vMix / CasparCG\n(Creator & Web Stream)"]
    D --> F["SDI Key+Fill Playout\n(Vizrt / Chyron / Broadcast Truck)"]
```

### Key Production Upgrades for Commercial B2B Deployment
1. **Live Telemetry Ingestion (WebSocket / SSE):** Replace the local GPX playback timer with a `1–5 Hz` WebSocket stream ingesting transponder GPS coordinates (e.g., Velon / NTT / official timing feed) and computing rolling 20–30 s Bayesian 60 kg étalon W/kg + gaps on the fly.
2. **Remote Producer Control Plane:** Separate the Producer Deck from the Renderer URL via WebSocket commands (`{ "cmd": "toggleLayer", "layer": "lowerThird", "visible": true }`) so an operator on a laptop can trigger bugs in and out live on an OBS/CasparCG playout machine without touching the Browser Source.
3. **Composite Video Export (3D + HTML5 Bugs Baked Together):** Current browser `MediaRecorder` captures the WebGL `<canvas>` cleanly; for one-click MP4/ProRes exports with HTML5 bugs baked over the 3D scene, add a headless Playwright/Chromium frame-capture or FFmpeg muxing CLI (`tools/render_broadcast_clip.py`).
4. **White-Label Broadcast Theme Packs:** Drive typography, accent colors, team jersey swatches, and logo watermarks from a JSON theme config per broadcaster or race organizer (Tour, Giro, Vuelta, Classics, or creator channel branding).
5. **Commercial Tile & Weather Licensing:** Swap dev tile proxy URLs for commercial MapTiler/Protomaps/Esri enterprise keys and commercial Open-Meteo / ERA5 feeds prior to public broadcast use (see [commercial-market-assessment.md](file:///C:/Users/Benjamin%20Lindblom/cl-perf/docs/commercial-market-assessment.md)).
