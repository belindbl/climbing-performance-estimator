const HYDRATE_API = "/api/routes/hydrate";
const ACTIVE_SCENARIO_API = "/api/scenarios/active";
const G = 9.80665;
const DRIVETRAIN_EFFICIENCY = 0.975;
const WIND_HEIGHT_FACTOR = 0.72;
const MOTORCYCLE_DRAFT_WT_CURVE = [2.1745437926, 3.2660664407, 0.8507335111];
const MOTORCYCLE_DRAFT_CFD_RANS_CURVE = [0.8800914837, 1.2627075666, 0.4260714646];

const protectionTypes = {
  solo: { label: "Solo", aeroMultiplier: 1.0, color: "#b85d4d" },
  wheel1: { label: "1st wheel", aeroMultiplier: 0.96, color: "#d1a23b" },
  wheel2: { label: "2nd wheel", aeroMultiplier: 0.53, color: "#7a9152" },
  wheel3: { label: "3rd wheel", aeroMultiplier: 0.47, color: "#3d7fa3" },
  wheel4: { label: "4th wheel", aeroMultiplier: 0.44, color: "#566b8e" }
};

function supportsMotoDraft(type) {
  return type === "solo" || type === "wheel1";
}

const state = {
  route: null,
  segments: [
    { start: 0, end: 0, type: "solo" },
    { start: 0, end: 0, type: "solo" }
  ],
  draggingHandle: null,
  draggingSource: null,
  selectedBreakpointIndex: null,
  placingBreakpoint: false,
  viewMode: "profile",
  route3d: {
    viewport: null,
    pointerDown: null,
    toastTimer: null
  },
  demGrid: null,
  demLoading: false,
  demRequestToken: 0,
  terrainWindCacheKey: null,
  terrainWindCache: null
};

const PARAM_TOLERANCES = {
  riderMassKg: 1.0,
  bikeMassKg: 0.3,
  cdaM2: 0.03,
  crr: 0.0005
};

const els = {
  profileView: document.getElementById("profileView"),
  route3dView: document.getElementById("route3dView"),
  telemetryView: document.getElementById("telemetryView"),
  route3dCanvasHost: document.getElementById("route3dCanvasHost"),
  route3dControls: document.getElementById("route3dControls"),
  telemetryControls: document.getElementById("telemetryControls"),
  route3dStatus: document.getElementById("route3dStatus"),
  route3dToast: document.getElementById("route3dToast"),
  route3dLegend: document.getElementById("route3dLegend"),
  route3dLegendTitle: document.getElementById("route3dLegendTitle"),
  route3dLegendBar: document.getElementById("route3dLegendBar"),
  route3dLegendTicks: document.getElementById("route3dLegendTicks"),
  route3dAttribution: document.getElementById("route3dAttribution"),
  renderType3d: document.getElementById("renderType3d"),
  colorBy3d: document.getElementById("colorBy3d"),
  gradeStep3d: document.getElementById("gradeStep3d"),
  basemap3d: document.getElementById("basemap3d"),
  terrain3d: document.getElementById("terrain3d"),
  windAnim3d: document.getElementById("windAnim3d"),
  roadWidth3d: document.getElementById("roadWidth3d"),
  zScale3d: document.getElementById("zScale3d"),
  btnNorth3d: document.getElementById("btnNorth3d"),
  btnTop3d: document.getElementById("btnTop3d"),
  profileViewButton: document.getElementById("profileViewButton"),
  route3dViewButton: document.getElementById("route3dViewButton"),
  telemetryViewButton: document.getElementById("telemetryViewButton"),
  cursorReadout: document.getElementById("cursorReadout"),
  svg: document.getElementById("profile"),
  routeTitle: document.getElementById("routeTitle"),
  routeSummary: document.getElementById("routeSummary"),
  errorBox: document.getElementById("errorBox"),
  segmentList: document.getElementById("segmentList"),
  addBreakpoint: document.getElementById("addBreakpoint"),
  gpxFile: document.getElementById("gpxFile"),
  riderMass: document.getElementById("riderMass"),
  bikeMass: document.getElementById("bikeMass"),
  cda: document.getElementById("cda"),
  crr: document.getElementById("crr"),
  motoGapFallback: document.getElementById("motoGapFallback"),
  temperature: document.getElementById("temperature"),
  pressure: document.getElementById("pressure"),
  humidity: document.getElementById("humidity"),
  windSpeed: document.getElementById("windSpeed"),
  windDirection: document.getElementById("windDirection"),
  terrainWindCover: document.getElementById("terrainWindCover"),
  wkg: document.getElementById("wkg"),
  power: document.getElementById("power"),
  aero: document.getElementById("aero"),
  gradient: document.getElementById("gradient"),
  aslpPower: document.getElementById("aslpPower"),
  aslpWkg: document.getElementById("aslpWkg"),
  draftingPowerRange: document.getElementById("draftingPowerRange"),
  standardWkg: document.getElementById("standardWkg"),
  vam: document.getElementById("vam"),
  altitudeLoss: document.getElementById("altitudeLoss"),
  gravityPower: document.getElementById("gravityPower"),
  rollingPower: document.getElementById("rollingPower"),
  advancedAeroPower: document.getElementById("advancedAeroPower"),
  stillAirAeroPower: document.getElementById("stillAirAeroPower"),
  windDeltaPower: document.getElementById("windDeltaPower"),
  headwindReadout: document.getElementById("headwindReadout"),
  terrainWindExposure: document.getElementById("terrainWindExposure"),
  airDensity: document.getElementById("airDensity"),
  tempReadout: document.getElementById("tempReadout"),
  windDirectionReadout: document.getElementById("windDirectionReadout"),
  windSpeedReadout: document.getElementById("windSpeedReadout"),
  weatherSource: document.getElementById("weatherSource"),
  segmentBreakdown: document.getElementById("segmentBreakdown")
};

init();

async function init() {
  wireEvents();
  try {
    const hydrated = await hydrateRoute({ route_id: "la-redoute" });
    loadRoute(hydrated);
    if (window.SegmentCompare) {
      window.SegmentCompare.setInitialTrack(hydrated);
    }
    render();
  } catch (error) {
    showError(error.message);
  }
}

function wireEvents() {
  [
    els.riderMass,
    els.bikeMass,
    els.cda,
    els.crr,
    els.motoGapFallback,
    els.temperature,
    els.pressure,
    els.humidity,
    els.windSpeed,
    els.windDirection
  ]
    .forEach(input => input.addEventListener("input", render));

  if (els.terrainWindCover) {
    els.terrainWindCover.addEventListener("change", () => {
      state.terrainWindCacheKey = null;
      if (els.terrainWindCover.checked && !state.demGrid && state.route) {
        ensureDemForTerrainWind(state.route);
      }
      render();
    });
  }

  els.gpxFile.addEventListener("change", async () => {
    const files = [...els.gpxFile.files];
    if (!files.length) return;

    try {
      if (window.SegmentCompare) {
        await window.SegmentCompare.loadFiles(files, { append: false });
      } else {
        loadRoute(await hydrateRoute({ gpx_text: await files[0].text(), file_name: files[0].name }));
        render();
      }
    } catch (error) {
      showError(error.message);
    } finally {
      els.gpxFile.value = "";
    }
  });

  els.addBreakpoint.addEventListener("click", () => {
    if (!state.route) return;
    state.placingBreakpoint = !state.placingBreakpoint;
    updateInteractionState();
  });

  els.profileViewButton.addEventListener("click", () => setViewMode("profile"));
  els.route3dViewButton.addEventListener("click", () => setViewMode("route3d"));
  if (els.telemetryViewButton) {
    els.telemetryViewButton.addEventListener("click", () => setViewMode("telemetry"));
  }
  els.btnNorth3d.addEventListener("click", () => {
    if (state.route3d.viewport) state.route3d.viewport.setNorthUpOblique();
  });
  els.btnTop3d.addEventListener("click", () => {
    if (state.route3d.viewport) state.route3d.viewport.setTopDownNorth();
  });

  [
    els.renderType3d,
    els.colorBy3d,
    els.gradeStep3d,
    els.basemap3d,
    els.terrain3d,
    els.windAnim3d,
    els.roadWidth3d,
    els.zScale3d
  ].filter(Boolean).forEach(control => control.addEventListener("change", sync3dOptionsFromControls));

  window.addEventListener("keydown", event => {
    if (event.target && ["INPUT", "SELECT", "TEXTAREA"].includes(event.target.tagName)) return;
    if (event.key === "1") { setViewMode("profile"); return; }
    if (event.key === "2") { setViewMode("route3d"); return; }
    if (event.key === "3") { setViewMode("telemetry"); return; }
    if (event.key === "Escape" && state.placingBreakpoint) {
      state.placingBreakpoint = false;
      updateInteractionState();
      return;
    }
    if (state.viewMode !== "route3d" || !state.route3d.viewport) return;
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      state.route3d.viewport.zoomByStep(-1.2);
      return;
    }
    if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      state.route3d.viewport.zoomByStep(1.2);
      return;
    }
    const key = event.key.toLowerCase();
    if (key === "n" || key === "r") state.route3d.viewport.setNorthUpOblique();
    else if (key === "t") state.route3d.viewport.setTopDownNorth();
    else if (key === "m") state.route3d.viewport.toggleBasemap();
    else if (key === "w") {
      const active = state.route3d.viewport.toggleWind();
      if (els.windAnim3d) els.windAnim3d.checked = active;
    }
  });

  els.svg.addEventListener("pointerdown", event => {
    if (!state.route || event.target.classList.contains("handle-hit")) return;
    const distance = nearestRouteDistanceFrom2D(event.clientX);
    selectOrInsertBreakpoint(distance);
    event.preventDefault();
  });

  els.route3dCanvasHost.addEventListener("pointerdown", event => {
    if (event.button !== 0) {
      state.route3d.pointerDown = null;
      return;
    }
    if (state.route && state.viewMode === "route3d") {
      const hitIndex = pick3dBreakpointIndex(event);
      if (hitIndex !== null) {
        state.selectedBreakpointIndex = hitIndex;
        state.draggingHandle = hitIndex;
        state.draggingSource = "3d";
        state.route3d.pointerDown = null;
        if (state.route3d.viewport) {
          state.route3d.viewport.domElement.style.cursor = "grabbing";
        }
        render();
        event.preventDefault();
        return;
      }
    }
    state.route3d.pointerDown = { x: event.clientX, y: event.clientY };
  });

  els.route3dCanvasHost.addEventListener("pointerup", event => {
    if (!state.route || state.viewMode !== "route3d" || event.button !== 0) return;
    if (state.draggingSource === "3d") return;
    const start = state.route3d.pointerDown;
    state.route3d.pointerDown = null;
    if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return;
    const distance = nearestRouteDistanceFrom3D(event);
    if (distance !== null) {
      selectOrInsertBreakpoint(distance);
    }
  });

  els.route3dCanvasHost.addEventListener("pointermove", event => {
    if (!state.route || state.viewMode !== "route3d") return;
    const distance = nearestRouteDistanceFrom3D(event);
    updateCursorReadout(distance);
    if (state.draggingHandle === null && state.route3d.viewport) {
      const hoveringOrb = pick3dBreakpointIndex(event) !== null;
      const domEl = state.route3d.viewport.domElement;
      if (domEl.style.cursor !== "grabbing" && domEl.style.cursor !== "move") {
        domEl.style.cursor = hoveringOrb ? "grab" : "";
      }
    }
  });

  window.addEventListener("pointermove", event => {
    if (state.draggingHandle === null || !state.route) return;
    const distance =
      state.draggingSource === "3d"
        ? nearestRouteDistanceFrom3D(event)
        : nearestRouteDistanceFrom2D(event.clientX);
    if (distance === null) return;
    moveBreakpoint(state.draggingHandle, distance);
    updateCursorReadout(distance);
    render();
  });

  window.addEventListener("pointerup", () => {
    if (state.draggingSource === "3d" && state.route3d.viewport) {
      state.route3d.viewport.domElement.style.cursor = "";
    }
    state.draggingHandle = null;
    state.draggingSource = null;
  });
}

async function hydrateRoute(payload) {
  const response = await fetch(HYDRATE_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.error || "Could not hydrate route");
  }
  return result;
}

function loadRoute(payload) {
  dispose3dRoute();
  state.route = routeFromHydratedPayload(payload);
  state.segments = [{ start: 0, end: state.route.distanceM, type: "solo" }];
  state.selectedBreakpointIndex = null;
  state.placingBreakpoint = false;
  state.demGrid = null;
  state.demLoading = false;
  state.terrainWindCacheKey = null;
  state.terrainWindCache = null;
  updateRouteTitle();
  els.errorBox.textContent = "";
  els.errorBox.style.display = "none";
  syncWeatherControls();
  init3dRoute();
  if (!els.terrainWindCover || els.terrainWindCover.checked) {
    ensureDemForTerrainWind(state.route);
  }
  if (state.route.weather.warning) {
    showError(state.route.weather.warning);
  }
}

async function ensureDemForTerrainWind(route) {
  if (!route || !route.points || route.points.length < 2) return;
  if (!window.Gpx3DViewer || typeof Gpx3DViewer.fetchDemGridForPoints !== "function") return;
  const token = ++state.demRequestToken;
  state.demLoading = true;
  try {
    const dem = await Gpx3DViewer.fetchDemGridForPoints(route.points);
    if (token !== state.demRequestToken || state.route !== route) return;
    state.demGrid = dem;
    state.demLoading = false;
    state.terrainWindCacheKey = null;
    if (dem) render();
  } catch (_) {
    if (token === state.demRequestToken) state.demLoading = false;
  }
}

function getActiveDemGrid() {
  if (state.route3d.viewport && typeof state.route3d.viewport.getDemGrid === "function") {
    const vpDem = state.route3d.viewport.getDemGrid();
    if (vpDem) {
      state.demGrid = vpDem;
      return vpDem;
    }
  }
  return state.demGrid;
}

function segmentMidpointLatLon(route, segment, segIndex) {
  if (Number.isFinite(segment.midLat) && Number.isFinite(segment.midLon)) {
    return { lat: segment.midLat, lon: segment.midLon };
  }
  const p0 = route.points[segIndex];
  const p1 = route.points[segIndex + 1];
  if (p0 && p1) {
    return { lat: 0.5 * (p0.lat + p1.lat), lon: 0.5 * (p0.lon + p1.lon) };
  }
  return p0 ? { lat: p0.lat, lon: p0.lon } : null;
}

function getSegmentTerrainExposures(route, windDirectionDeg) {
  const enabled = !els.terrainWindCover || Boolean(els.terrainWindCover.checked);
  if (!enabled) return { status: "off", exposures: null, sxDegs: null };
  const dem = getActiveDemGrid();
  if (!dem || !window.Gpx3DViewer || typeof Gpx3DViewer.computeUpwindTerrainExposure !== "function") {
    return { status: state.demLoading ? "loading" : "unavailable", exposures: null, sxDegs: null };
  }
  const dirKey = Math.round(normalizeDegrees(windDirectionDeg));
  const cacheKey = `${route.name}|${route.segments.length}|${dem.z}|${dem.x0}|${dem.y0}|${dirKey}`;
  if (state.terrainWindCacheKey === cacheKey && state.terrainWindCache) {
    return state.terrainWindCache;
  }
  const n = route.segments.length;
  const exposures = new Float32Array(n);
  const sxDegs = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const mid = segmentMidpointLatLon(route, route.segments[i], i);
    if (!mid) {
      exposures[i] = 1.0;
      sxDegs[i] = 0.0;
      continue;
    }
    const res = Gpx3DViewer.computeUpwindTerrainExposure(dem, mid.lat, mid.lon, windDirectionDeg);
    exposures[i] = res.exposure;
    sxDegs[i] = res.upwindHorizonDeg;
  }
  state.terrainWindCacheKey = cacheKey;
  state.terrainWindCache = { status: "active", exposures, sxDegs };
  return state.terrainWindCache;
}

function routeFromHydratedPayload(payload) {
  const routePayload = payload.route;
  const weather = payload.weather || { status: "unavailable", samples: [] };
  return {
    points: routePayload.points.map(point => ({
      lat: point.latitude,
      lon: point.longitude,
      ele: point.elevation_m,
      time: point.time ? new Date(point.time) : null,
      distance: point.distance_m,
      cadenceRpm: point.cadence_rpm ?? null,
      heartRateBpm: point.heart_rate_bpm ?? null,
      powerW: point.power_w ?? null,
      temperatureC: point.temperature_c ?? null
    })),
    segments: routePayload.segments.map(segment => ({
      startDistanceM: segment.start_distance_m,
      endDistanceM: segment.end_distance_m,
      distanceM: segment.distance_m,
      elevationDeltaM: segment.elevation_delta_m,
      elapsedS: segment.elapsed_s,
      bearingDeg: segment.bearing_deg,
      startTime: segment.start_time ? new Date(segment.start_time) : null,
      endTime: segment.end_time ? new Date(segment.end_time) : null,
      startElevationM: segment.start_elevation_m,
      endElevationM: segment.end_elevation_m,
      midLat: segment.mid_latitude,
      midLon: segment.mid_longitude
    })),
    name: routePayload.name || "Unnamed Route",
    distanceM: routePayload.distance_m,
    ascentM: routePayload.ascent_m,
    descentM: routePayload.descent_m,
    durationS: routePayload.duration_s,
    avgAltitudeM: routePayload.avg_altitude_m,
    minElevationM: routePayload.min_elevation_m,
    maxElevationM: routePayload.max_elevation_m,
    telemetry: routePayload.telemetry || null,
    weather: {
      ...weather,
      samples: (weather.samples || []).map(sample => ({
        ...sample,
        time: new Date(sample.time)
      }))
    }
  };
}

function updateRouteTitle() {
  const title = `${state.route.name} Segment Model`;
  els.routeTitle.textContent = title;
  document.title = title;
}

function syncWeatherControls() {
  const sample = nearestWeatherSampleForTime(null);
  if (!sample) return;
  els.temperature.value = Number(sample.temperature_c).toFixed(1);
  if (sample.surface_pressure_hpa != null) {
    els.pressure.value = Number(sample.surface_pressure_hpa).toFixed(1);
  }
  els.humidity.value = Number(sample.relative_humidity_pct).toFixed(0);
  els.windSpeed.value = Number(sample.wind_speed_m_s).toFixed(2);
  els.windDirection.value = normalizeDegrees(Number(sample.wind_direction_deg)).toFixed(0);
}

function parseGpx(text) {
  const xml = new DOMParser().parseFromString(text, "application/xml");
  const trkpts = [...xml.getElementsByTagNameNS("*", "trkpt")];
  if (trkpts.length < 2) throw new Error("GPX needs at least two track points");

  const points = trkpts.map(point => {
    const eleNode = point.getElementsByTagNameNS("*", "ele")[0];
    const timeNode = point.getElementsByTagNameNS("*", "time")[0];
    return {
      lat: Number(point.getAttribute("lat")),
      lon: Number(point.getAttribute("lon")),
      ele: eleNode ? Number(eleNode.textContent) : null,
      time: timeNode ? new Date(timeNode.textContent) : null,
      distance: 0
    };
  });

  const segments = [];
  let cumulative = 0;
  let ascent = 0;
  let descent = 0;

  for (let i = 0; i < points.length - 1; i += 1) {
    const start = points[i];
    const end = points[i + 1];
    const distanceM = haversine(start.lat, start.lon, end.lat, end.lon);
    if (distanceM <= 0) continue;
    const elevationDeltaM = end.ele !== null && start.ele !== null ? end.ele - start.ele : 0;
    const elapsedS = start.time && end.time ? (end.time - start.time) / 1000 : null;
    end.distance = cumulative + distanceM;
    cumulative += distanceM;
    ascent += Math.max(0, elevationDeltaM);
    descent += Math.abs(Math.min(0, elevationDeltaM));
    segments.push({
      startDistanceM: cumulative - distanceM,
      endDistanceM: cumulative,
      distanceM,
      elevationDeltaM,
      elapsedS,
      bearingDeg: bearing(start.lat, start.lon, end.lat, end.lon),
      start,
      end
    });
  }

  const elevations = points.map(point => point.ele).filter(value => value !== null);
  const startTime = points.find(point => point.time)?.time;
  const endTime = [...points].reverse().find(point => point.time)?.time;
  const durationS = startTime && endTime ? (endTime - startTime) / 1000 : null;

  return {
    points,
    segments,
    distanceM: cumulative,
    ascentM: ascent,
    descentM: descent,
    durationS,
    avgAltitudeM: average(elevations),
    minElevationM: Math.min(...elevations),
    maxElevationM: Math.max(...elevations)
  };
}

function render() {
  if (!state.route) return;
  normalizeSegments();
  renderActiveView();
  renderSegmentList();
  renderResults();
  updateInteractionState();
  if (window.SegmentCompare) {
    window.SegmentCompare.onAfterRender();
  }
  if (window.SegmentTelemetry) {
    window.SegmentTelemetry.onAfterRender();
  }
}

function renderActiveView() {
  renderChart();
  if (state.viewMode === "route3d") {
    render3dRoute();
  }
}

function normalizeSegments() {
  state.segments.sort((a, b) => a.start - b.start);
  state.segments[0].start = 0;
  state.segments[state.segments.length - 1].end = state.route.distanceM;
  for (let i = 0; i < state.segments.length - 1; i += 1) {
    const boundary = clamp(state.segments[i].end, state.segments[i].start + 10, state.segments[i + 1].end - 10);
    state.segments[i].end = boundary;
    state.segments[i + 1].start = boundary;
  }
  if (
    state.selectedBreakpointIndex !== null
    && (state.selectedBreakpointIndex <= 0 || state.selectedBreakpointIndex >= state.segments.length)
  ) {
    state.selectedBreakpointIndex = state.segments.length > 1 ? 1 : null;
  }
}

function renderChart() {
  const width = 980;
  const height = 440;
  const pad = { left: 54, right: 20, top: 28, bottom: 46 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const route = state.route;

  els.svg.innerHTML = "";
  const ns = "http://www.w3.org/2000/svg";
  const x = distance => pad.left + (distance / route.distanceM) * plotW;
  const y = ele => pad.top + (1 - (ele - route.minElevationM) / (route.maxElevationM - route.minElevationM)) * plotH;

  for (let i = 0; i <= 4; i += 1) {
    const yy = pad.top + (plotH / 4) * i;
    addLine(ns, yy, yy, pad.left, width - pad.right, "grid");
  }

  for (const segment of state.segments) {
    const info = protectionTypes[segment.type];
    const rect = document.createElementNS(ns, "rect");
    rect.setAttribute("class", "segment-band");
    rect.setAttribute("x", x(segment.start));
    rect.setAttribute("y", pad.top);
    rect.setAttribute("width", Math.max(1, x(segment.end) - x(segment.start)));
    rect.setAttribute("height", plotH);
    rect.setAttribute("fill", info.color);
    els.svg.appendChild(rect);

    const label = document.createElementNS(ns, "text");
    label.setAttribute("class", "segment-label");
    label.setAttribute("x", x(segment.start) + 8);
    label.setAttribute("y", pad.top + 20);
    label.textContent = info.label;
    els.svg.appendChild(label);
  }

  const points = route.points.filter(point => point.ele !== null);
  const path = points.map((point, index) => `${index === 0 ? "M" : "L"} ${x(point.distance).toFixed(2)} ${y(point.ele).toFixed(2)}`).join(" ");
  const area = `${path} L ${x(route.distanceM).toFixed(2)} ${height - pad.bottom} L ${pad.left} ${height - pad.bottom} Z`;
  const profile = document.createElementNS(ns, "path");
  profile.setAttribute("class", "profile");
  profile.setAttribute("d", area);
  els.svg.appendChild(profile);

  addLine(ns, height - pad.bottom, height - pad.bottom, pad.left, width - pad.right, "axis");
  addLine(ns, pad.top, height - pad.bottom, pad.left, pad.left, "axis");

  for (let i = 1; i < state.segments.length; i += 1) {
    const handleX = x(state.segments[i].start);
    const hit = document.createElementNS(ns, "rect");
    hit.setAttribute("class", "handle-hit");
    hit.setAttribute("x", handleX - 24);
    hit.setAttribute("y", pad.top);
    hit.setAttribute("width", 48);
    hit.setAttribute("height", plotH);
    hit.addEventListener("pointerdown", event => {
      state.draggingHandle = i;
      state.draggingSource = "2d";
      state.selectedBreakpointIndex = i;
      state.placingBreakpoint = false;
      updateInteractionState();
      event.preventDefault();
      event.stopPropagation();
    });
    els.svg.appendChild(hit);

    const line = document.createElementNS(ns, "line");
    line.setAttribute("class", i === state.selectedBreakpointIndex ? "handle selected" : "handle");
    line.setAttribute("x1", handleX);
    line.setAttribute("x2", handleX);
    line.setAttribute("y1", pad.top);
    line.setAttribute("y2", height - pad.bottom);
    line.setAttribute("stroke", protectionTypes[state.segments[i].type].color);
    els.svg.appendChild(line);
  }

  addText(ns, pad.left, height - 16, "0 km");
  addText(ns, width - pad.right - 52, height - 16, `${(route.distanceM / 1000).toFixed(2)} km`);
  addText(ns, 10, pad.top + 4, `${route.maxElevationM.toFixed(0)} m`);
  addText(ns, 10, height - pad.bottom, `${route.minElevationM.toFixed(0)} m`);

  state.chartMeta = {
    pad,
    plotW,
    plotH,
    minEle: route.minElevationM,
    maxEle: route.maxElevationM,
    distanceM: route.distanceM,
    width,
    height,
  };
  const playbackLayer = document.createElementNS(ns, "g");
  playbackLayer.setAttribute("id", "playbackLayer");
  els.svg.appendChild(playbackLayer);

  els.svg.onpointermove = event => updateCursorReadout(nearestRouteDistanceFrom2D(event.clientX));

  function addText(ns, tx, ty, text) {
    const node = document.createElementNS(ns, "text");
    node.setAttribute("x", tx);
    node.setAttribute("y", ty);
    node.setAttribute("font-size", "12");
    node.setAttribute("fill", "#9aa4b2");
    node.textContent = text;
    els.svg.appendChild(node);
  }

  function addLine(ns, y1, y2, x1, x2, className) {
    const line = document.createElementNS(ns, "line");
    line.setAttribute("class", className);
    line.setAttribute("x1", x1);
    line.setAttribute("x2", x2);
    line.setAttribute("y1", y1);
    line.setAttribute("y2", y2);
    els.svg.appendChild(line);
  }
}

function renderSegmentList() {
  els.segmentList.innerHTML = "";
  state.segments.forEach((segment, index) => {
    const info = protectionTypes[segment.type];
    const row = document.createElement("div");
    row.className = index === state.selectedBreakpointIndex ? "segment-row selected" : "segment-row";
    row.addEventListener("click", () => {
      state.selectedBreakpointIndex = index;
      state.placingBreakpoint = false;
      render();
    });

    const swatch = document.createElement("div");
    swatch.className = "swatch";
    swatch.style.background = info.color;
    row.appendChild(swatch);

    const meta = document.createElement("div");
    meta.className = "segment-meta";
    const remainingStart = state.route.distanceM - segment.start;
    const remainingEnd = state.route.distanceM - segment.end;
    meta.innerHTML = `<strong>${meters(segment.end - segment.start)}</strong><span>${meters(remainingStart)} to ${meters(remainingEnd)} remaining</span>`;
    row.appendChild(meta);

    const select = document.createElement("select");
    for (const [type, typeInfo] of Object.entries(protectionTypes)) {
      const option = document.createElement("option");
      option.value = type;
      option.textContent = typeInfo.label;
      option.selected = type === segment.type;
      select.appendChild(option);
    }
    select.addEventListener("change", () => {
      segment.type = select.value;
      if (!supportsMotoDraft(segment.type)) {
        segment.draftDistanceM = null;
      }
      render();
    });
    select.addEventListener("click", event => event.stopPropagation());
    row.appendChild(select);

    const remove = document.createElement("button");
    remove.textContent = "Del";
    remove.disabled = state.segments.length <= 1;
    remove.addEventListener("click", () => {
      removeSegment(index);
      render();
    });
    remove.addEventListener("click", event => event.stopPropagation());
    row.appendChild(remove);

    const controls = document.createElement("div");
    controls.className = "segment-controls";

    const startLabel = document.createElement("label");
    startLabel.textContent = "Start m";
    const startInput = document.createElement("input");
    startInput.type = "number";
    startInput.min = "0";
    startInput.step = "1";
    startInput.value = segment.start.toFixed(0);
    startInput.disabled = index === 0;
    startInput.addEventListener("change", () => {
      moveBreakpoint(index, Number(startInput.value));
      state.selectedBreakpointIndex = index;
      render();
    });
    startInput.addEventListener("click", event => event.stopPropagation());
    startLabel.appendChild(startInput);

    const remainingLabel = document.createElement("label");
    remainingLabel.textContent = "Remaining m";
    const remainingInput = document.createElement("input");
    remainingInput.type = "number";
    remainingInput.min = "0";
    remainingInput.step = "1";
    remainingInput.value = (state.route.distanceM - segment.start).toFixed(0);
    remainingInput.disabled = index === 0;
    remainingInput.addEventListener("change", () => {
      moveBreakpoint(index, state.route.distanceM - Number(remainingInput.value));
      state.selectedBreakpointIndex = index;
      render();
    });
    remainingInput.addEventListener("click", event => event.stopPropagation());
    remainingLabel.appendChild(remainingInput);

    if (supportsMotoDraft(segment.type)) {
      const draftLabel = document.createElement("label");
      draftLabel.textContent = "Moto gap (m)";
      const draftInput = document.createElement("input");
      draftInput.type = "number";
      draftInput.min = "0.1";
      draftInput.step = "0.1";
      draftInput.placeholder = "none";
      draftInput.title = "Optional motorcycle ahead distance in metres (leave blank for no moto)";
      draftInput.value = Number.isFinite(segment.draftDistanceM)
        ? segment.draftDistanceM.toFixed(1)
        : "";
      draftInput.addEventListener("change", () => {
        if (draftInput.value.trim() === "") {
          segment.draftDistanceM = null;
          render();
          return;
        }
        const distanceM = Number(draftInput.value);
        if (Number.isFinite(distanceM) && distanceM > 0) {
          segment.draftDistanceM = distanceM;
          render();
        }
      });
      draftInput.addEventListener("click", event => event.stopPropagation());
      draftLabel.appendChild(draftInput);
      controls.appendChild(draftLabel);
    }

    controls.appendChild(startLabel);
    controls.appendChild(remainingLabel);
    row.appendChild(controls);

    els.segmentList.appendChild(row);
  });
}

function renderResults() {
  if (!state.route.durationS || state.route.durationS <= 0) {
    els.routeSummary.textContent = `${(state.route.distanceM / 1000).toFixed(2)} km, ${state.route.ascentM.toFixed(0)} m ascent, no timing data`;
    [
      els.wkg,
      els.power,
      els.aero,
      els.gradient,
      els.aslpPower,
      els.aslpWkg,
      els.draftingPowerRange,
      els.standardWkg,
      els.vam,
      els.altitudeLoss,
      els.gravityPower,
      els.rollingPower,
      els.advancedAeroPower,
      els.stillAirAeroPower,
      els.windDeltaPower,
      els.headwindReadout,
      els.terrainWindExposure,
      els.airDensity,
      els.tempReadout,
      els.windDirectionReadout,
      els.windSpeedReadout
    ].filter(Boolean).forEach(element => {
      element.textContent = "--";
    });
    if (state.route3d.viewport && typeof state.route3d.viewport.setWindField === "function") {
      const manualSpeed = readNumber(els.windSpeed);
      const manualDir = readNumber(els.windDirection);
      state.route3d.viewport.setWindField({
        speedMS: Number.isFinite(manualSpeed) && manualSpeed > 0 ? manualSpeed : 4.0,
        directionDeg: Number.isFinite(manualDir) ? normalizeDegrees(manualDir) : 270,
        terrainCover: !els.terrainWindCover || Boolean(els.terrainWindCover.checked)
      });
    }
    els.weatherSource.textContent = weatherLabel();
    els.segmentBreakdown.innerHTML = "";
    return;
  }
  let result;
  try {
    result = calculatePower();
    clearError();
  } catch (error) {
    showError(error.message);
    return;
  }
  const formatRange = (value, low, high, decimals, unit = "") => {
    const suffix = unit ? ` ${unit}` : "";
    const main = `${value.toFixed(decimals)}${suffix}`;
    if (Math.abs(high - low) < 1e-4) {
      return main;
    }
    return `${main} (${low.toFixed(decimals)}–${high.toFixed(decimals)})`;
  };
  els.routeSummary.textContent = `${(state.route.distanceM / 1000).toFixed(2)} km, ${state.route.ascentM.toFixed(0)} m ascent, ${formatTime(state.route.durationS)}`;
  els.wkg.textContent = formatRange(result.wkg, result.wkgLow, result.wkgHigh, 2);
  els.power.textContent = formatRange(result.totalPowerW, result.totalPowerLowW, result.totalPowerHighW, 0, "W");
  els.aero.textContent = formatRange(result.aeroPowerW, result.aeroPowerLowW, result.aeroPowerHighW, 0, "W");
  els.gradient.textContent = `${result.gradientPercent.toFixed(1)} %`;
  els.aslpPower.textContent = `${result.aslpPowerW.toFixed(0)} W (${result.aslpPowerLowW.toFixed(0)}–${result.aslpPowerHighW.toFixed(0)})`;
  els.aslpWkg.textContent = `${result.aslpWkg.toFixed(2)} (${result.aslpWkgLow.toFixed(2)}–${result.aslpWkgHigh.toFixed(2)})`;
  els.draftingPowerRange.textContent = result.hasMotoDraft
    ? `${result.motoPowerLowW.toFixed(0)}–${result.motoPowerHighW.toFixed(0)} W`
    : "--";
  els.standardWkg.textContent = result.standard60Wkg.toFixed(2);
  els.vam.textContent = `${result.vam.toFixed(0)} m/h`;
  els.altitudeLoss.textContent = `${result.altitudeLossPercent.toFixed(1)} %`;
  els.gravityPower.textContent = `${result.gravityPowerW.toFixed(0)} W`;
  els.rollingPower.textContent = `${result.rollingPowerW.toFixed(0)} W`;
  els.advancedAeroPower.textContent = formatRange(result.aeroPowerW, result.aeroPowerLowW, result.aeroPowerHighW, 0, "W");
  els.stillAirAeroPower.textContent = `${result.stillAirAeroPowerW.toFixed(0)} W`;
  els.windDeltaPower.textContent = `${formatSigned(result.windDeltaPowerW.toFixed(0))} W`;
  els.headwindReadout.textContent = `${formatSigned(result.headwindMS.toFixed(2))} m/s`;
  if (els.terrainWindExposure) {
    if (result.terrainWindCoverStatus === "active") {
      els.terrainWindExposure.textContent = `${(result.meanWindExposure * 100).toFixed(0)}% (Sx ${result.meanUpwindHorizonDeg.toFixed(1)}°)`;
    } else if (result.terrainWindCoverStatus === "off") {
      els.terrainWindExposure.textContent = "100% (off)";
    } else if (result.terrainWindCoverStatus === "loading") {
      els.terrainWindExposure.textContent = "100% (loading DEM...)";
    } else {
      els.terrainWindExposure.textContent = "100% (no DEM)";
    }
  }
  els.airDensity.textContent = `${result.airDensityKgM3.toFixed(3)} kg/m3`;
  els.tempReadout.textContent = `${result.temperatureC.toFixed(1)} C`;
  els.windDirectionReadout.textContent = `${result.windDirectionDeg.toFixed(0)} deg`;
  els.windSpeedReadout.textContent = `${result.windSpeedMS.toFixed(2)} m/s`;
  els.weatherSource.textContent = result.weatherLabel;
  if (state.route3d.viewport && typeof state.route3d.viewport.setWindField === "function") {
    state.route3d.viewport.setWindField({
      speedMS: result.windSpeedMS,
      directionDeg: result.windDirectionDeg,
      terrainCover: !els.terrainWindCover || Boolean(els.terrainWindCover.checked)
    });
  }
  syncWeatherControlsFromResult(result);
  renderSegmentBreakdown(result.segmentStats);
  persistActiveScenario(result);
}

const persistActiveScenario = debounce(result => {
  if (!state.route) return;
  fetch(ACTIVE_SCENARIO_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(activeScenarioPayload(result))
  }).catch(() => {});
}, 300);

function activeScenarioPayload(result) {
  return {
    saved_at: new Date().toISOString(),
    route: {
      name: state.route.name,
      distance_m: state.route.distanceM,
      ascent_m: state.route.ascentM,
      duration_s: state.route.durationS,
      avg_altitude_m: state.route.avgAltitudeM
    },
    route_segments: state.route.segments.map(segment => ({
      start_distance_m: segment.startDistanceM,
      end_distance_m: segment.endDistanceM,
      distance_m: segment.distanceM,
      elevation_delta_m: segment.elevationDeltaM,
      elapsed_s: segment.elapsedS,
      bearing_deg: segment.bearingDeg,
      start_time: segment.startTime ? segment.startTime.toISOString() : null,
      end_time: segment.endTime ? segment.endTime.toISOString() : null,
      start_elevation_m: segment.startElevationM,
      end_elevation_m: segment.endElevationM
    })),
    weather: {
      status: state.route.weather.status,
      source: state.route.weather.source,
      samples: (state.route.weather.samples || []).map(sample => ({
        ...sample,
        time: sample.time instanceof Date ? sample.time.toISOString() : sample.time
      }))
    },
    assumptions: {
      rider_mass_kg: readNumber(els.riderMass),
      bike_mass_kg: readNumber(els.bikeMass),
      cda_m2: readNumber(els.cda),
      crr: readNumber(els.crr),
      mean_motorcycle_gap_fallback_m: optionalPositiveNumber(els.motoGapFallback),
      temperature_c: readNumber(els.temperature),
      surface_pressure_hpa: readNumber(els.pressure),
      relative_humidity_pct: readNumber(els.humidity),
      wind_speed_m_s: readNumber(els.windSpeed),
      wind_direction_deg: readNumber(els.windDirection),
      terrain_wind_cover_enabled: !els.terrainWindCover || Boolean(els.terrainWindCover.checked)
    },
    protection_types: protectionTypes,
    segments: state.segments.map(segment => {
      const typeInfo = protectionTypes[segment.type] || protectionTypes.solo;
      return {
        type: segment.type,
        label: typeInfo.label,
        start_distance_m: segment.start,
        end_distance_m: segment.end,
        aero_multiplier: aeroMultiplierForType(segment.type, segment.draftDistanceM),
        motorcycle_draft_distance_m: resolvedMotorcycleGap(segment.type, segment.draftDistanceM)
      };
    }),
    result: result ? {
      total_power_w: result.totalPowerW,
      total_power_low_w: result.totalPowerLowW,
      total_power_high_w: result.totalPowerHighW,
      watts_per_kg: result.wkg,
      estimated_power_w: result.totalPowerW,
      sea_level_equivalent_power_w: result.aslpPowerW,
      sea_level_equivalent_power_low_w: result.aslpPowerLowW,
      sea_level_equivalent_power_high_w: result.aslpPowerHighW,
      aslp_w_per_kg: result.aslpWkg,
      aslp_w_per_kg_low: result.aslpWkgLow,
      aslp_w_per_kg_high: result.aslpWkgHigh,
      gravity_power_w: result.gravityPowerW,
      rolling_power_w: result.rollingPowerW,
      aero_power_w: result.aeroPowerW,
      headwind_m_s: result.headwindMS,
      air_density_kg_m3: result.airDensityKgM3
    } : null
  };
}

function syncWeatherControlsFromResult(result) {
  els.temperature.value = result.temperatureC.toFixed(1);
  els.windDirection.value = normalizeDegrees(result.windDirectionDeg).toFixed(0);
}

function calculatePower() {
  const route = state.route;
  const riderMass = readNumber(els.riderMass);
  const bikeMass = readNumber(els.bikeMass);
  const totalMass = riderMass + bikeMass;
  const standardRiderMass = 60;
  const standardTotalMass = standardRiderMass + bikeMass;
  const cda = readNumber(els.cda);
  const baseCrr = readNumber(els.crr);

  let gravityWork = 0;
  let rollingWork = 0;
  let aeroWork = 0;
  let aeroWorkLow = 0;
  let aeroWorkHigh = 0;
  let stillAirAeroWork = 0;
  let propulsiveWork = 0;
  let propulsiveWorkLow = 0;
  let propulsiveWorkHigh = 0;
  let standardPropulsiveWork = 0;
  let brakingWork = 0;
  let weatherWeightedTimeS = 0;
  let temperatureTimeSum = 0;
  let windSpeedTimeSum = 0;
  let windDirectionSinTimeSum = 0;
  let windDirectionCosTimeSum = 0;
  let headwindTimeSum = 0;
  let windExposureTimeSum = 0;
  let upwindHorizonTimeSum = 0;
  let terrainWindCoverStatus = "off";
  let airDensityTimeSum = 0;
  const segmentStats = state.segments.map((segment, index) => ({
    index,
    type: segment.type,
    draftDistanceM: segment.draftDistanceM,
    distanceM: segment.end - segment.start,
    ascentM: 0,
    descentM: 0,
    elevationChangeM: 0,
    timeS: 0,
    gravityWorkJ: 0,
    rollingWorkJ: 0,
    aeroWorkJ: 0,
    propulsiveWorkJ: 0,
    brakingWorkJ: 0,
    aeroMultiplierLow: null,
    aeroMultiplierHigh: null
  }));

  for (let segIdx = 0; segIdx < route.segments.length; segIdx += 1) {
    const segment = route.segments[segIdx];
    if (!segment.elapsedS || segment.elapsedS <= 0) continue;
    const roadSpeed = Math.hypot(segment.distanceM, segment.elevationDeltaM || 0) / segment.elapsedS;
    const sample = nearestWeatherSampleForSegment(segment);
    const temperatureC = sample && Number.isFinite(Number(sample.temperature_c))
      ? Number(sample.temperature_c)
      : requiredReferenceNumber(els.temperature, "temperature");
    const pressureHpa = sample && Number.isFinite(Number(sample.surface_pressure_hpa))
      ? Number(sample.surface_pressure_hpa)
      : requiredReferenceNumber(els.pressure, "surface pressure");
    const humidityPct = sample && Number.isFinite(Number(sample.relative_humidity_pct))
      ? Number(sample.relative_humidity_pct)
      : requiredReferenceNumber(els.humidity, "relative humidity");
    const windSpeedMS = sample && Number.isFinite(Number(sample.wind_speed_m_s))
      ? Number(sample.wind_speed_m_s)
      : requiredReferenceNumber(els.windSpeed, "wind speed");
    const windDirectionDeg = sample
      ? normalizeDegrees(Number(sample.wind_direction_deg))
      : normalizeDegrees(requiredReferenceNumber(els.windDirection, "wind direction"));
    const terrainCover = getSegmentTerrainExposures(route, windDirectionDeg);
    terrainWindCoverStatus = terrainCover.status;
    const segExposure =
      terrainCover.status === "active" && terrainCover.exposures
        ? terrainCover.exposures[segIdx]
        : 1.0;
    const segSxDeg =
      terrainCover.status === "active" && terrainCover.sxDegs
        ? terrainCover.sxDegs[segIdx]
        : 0.0;
    const rawHeadwindMS = windToComponents(
      windSpeedMS,
      windDirectionDeg,
      segment.bearingDeg
    ).headwind;
    const headwindMS = rawHeadwindMS * WIND_HEIGHT_FACTOR * segExposure;
    const airSpeed = roadSpeed + headwindMS;
    const rho = moistAirDensity(pressureHpa, temperatureC, humidityPct);
    weatherWeightedTimeS += segment.elapsedS;
    temperatureTimeSum += temperatureC * segment.elapsedS;
    windSpeedTimeSum += windSpeedMS * segment.elapsedS;
    windDirectionSinTimeSum += Math.sin(radians(windDirectionDeg)) * segment.elapsedS;
    windDirectionCosTimeSum += Math.cos(radians(windDirectionDeg)) * segment.elapsedS;
    headwindTimeSum += headwindMS * segment.elapsedS;
    windExposureTimeSum += segExposure * segment.elapsedS;
    upwindHorizonTimeSum += segSxDeg * segment.elapsedS;
    airDensityTimeSum += rho * segment.elapsedS;
    const slices = segmentSlices(segment);
    for (const slice of slices) {
      const fraction = slice.distanceM / segment.distanceM;
      const timeS = segment.elapsedS * fraction;
      const elevationChangeM = segment.elevationDeltaM * fraction;
      const ascentM = Math.max(0, elevationChangeM);
      const descentM = Math.abs(Math.min(0, elevationChangeM));
      const gravitySlice = totalMass * G * elevationChangeM;
      const rollingSlice = baseCrr * totalMass * G * slice.distanceM;
      const [aeroMultiplierLow, aeroMultiplierHigh] = aeroMultiplierBoundsForType(
        slice.type,
        slice.draftDistanceM
      );
      const aeroMultiplier = aeroMultiplierForType(slice.type, slice.draftDistanceM);
      const stat = segmentStats[slice.overlayIndex];
      const activeMotoGap = resolvedMotorcycleGap(slice.type, slice.draftDistanceM);
      if (activeMotoGap !== null) {
        stat.draftDistanceM = activeMotoGap;
        stat.aeroMultiplierLow = aeroMultiplierLow;
        stat.aeroMultiplierHigh = aeroMultiplierHigh;
      } else {
        stat.draftDistanceM = null;
      }
      const aeroFactor = 0.5 * rho * cda * airSpeed * Math.abs(airSpeed) * roadSpeed * timeS;
      const aeroSlice = aeroMultiplier * aeroFactor;
      const aeroSliceLow = aeroMultiplierLow * aeroFactor;
      const aeroSliceHigh = aeroMultiplierHigh * aeroFactor;
      const stillAirAeroSlice = 0.5 * rho * cda * aeroMultiplier * Math.pow(roadSpeed, 3) * timeS;
      const netSliceWork = gravitySlice + rollingSlice + aeroSlice;
      const netSliceWorkLow = gravitySlice + rollingSlice + aeroSliceLow;
      const netSliceWorkHigh = gravitySlice + rollingSlice + aeroSliceHigh;
      const propulsiveSlice = Math.max(0, netSliceWork);
      const propulsiveSliceLow = Math.max(0, netSliceWorkLow);
      const propulsiveSliceHigh = Math.max(0, netSliceWorkHigh);
      const brakingSlice = Math.max(0, -netSliceWork);
      const standardGravitySlice = standardTotalMass * G * elevationChangeM;
      const standardRollingSlice = baseCrr * standardTotalMass * G * slice.distanceM;
      const standardNetSliceWork = standardGravitySlice + standardRollingSlice + aeroSlice;
      const standardPropulsiveSlice = Math.max(0, standardNetSliceWork);

      gravityWork += gravitySlice;
      rollingWork += rollingSlice;
      aeroWork += aeroSlice;
      aeroWorkLow += aeroSliceLow;
      aeroWorkHigh += aeroSliceHigh;
      stillAirAeroWork += stillAirAeroSlice;
      propulsiveWork += propulsiveSlice;
      propulsiveWorkLow += propulsiveSliceLow;
      propulsiveWorkHigh += propulsiveSliceHigh;
      standardPropulsiveWork += standardPropulsiveSlice;
      brakingWork += brakingSlice;

      stat.ascentM += ascentM;
      stat.descentM += descentM;
      stat.elevationChangeM += elevationChangeM;
      stat.timeS += timeS;
      stat.gravityWorkJ += gravitySlice;
      stat.rollingWorkJ += rollingSlice;
      stat.aeroWorkJ += aeroSlice;
      stat.propulsiveWorkJ += propulsiveSlice;
      stat.brakingWorkJ += brakingSlice;
    }
  }

  const denomTimeS = weatherWeightedTimeS > 0 ? weatherWeightedTimeS : route.durationS;
  const totalPowerW = (propulsiveWork / denomTimeS) / DRIVETRAIN_EFFICIENCY;
  const motoPowerLowW = (propulsiveWorkLow / denomTimeS) / DRIVETRAIN_EFFICIENCY;
  const motoPowerHighW = (propulsiveWorkHigh / denomTimeS) / DRIVETRAIN_EFFICIENCY;
  const gravityPowerW = gravityWork / denomTimeS;
  const rollingPowerW = rollingWork / denomTimeS;
  const aeroPowerW = aeroWork / denomTimeS;
  const aeroMotoLowW = aeroWorkLow / denomTimeS;
  const aeroMotoHighW = aeroWorkHigh / denomTimeS;

  // First-order RSS sensitivity from fixed typical parameter tolerances
  const massLinkedPowerW = Math.max(0, gravityPowerW + rollingPowerW);
  const dP_riderMass = totalMass > 0 ? (PARAM_TOLERANCES.riderMassKg / totalMass) * massLinkedPowerW : 0;
  const dP_bikeMass = totalMass > 0 ? (PARAM_TOLERANCES.bikeMassKg / totalMass) * massLinkedPowerW : 0;
  const dP_crr = baseCrr > 0 ? (PARAM_TOLERANCES.crr / baseCrr) * Math.max(0, rollingPowerW) : 0;
  const dP_cda = cda > 0 ? (PARAM_TOLERANCES.cdaM2 / cda) * Math.max(0, aeroPowerW) : 0;
  const rssPowerW = Math.hypot(dP_riderMass, dP_bikeMass, dP_crr, dP_cda);
  const rssAeroPowerW = dP_cda;

  // Exact partial derivative of W/kg = P / m_r w.r.t. rider mass (cancels most gravity/rolling mass scaling)
  const dWkg_riderMass =
    riderMass > 0 && totalMass > 0
      ? (Math.abs((bikeMass / totalMass) * massLinkedPowerW + Math.max(0, aeroPowerW)) / (riderMass * riderMass)) *
        PARAM_TOLERANCES.riderMassKg
      : 0;
  const rssWkg =
    riderMass > 0
      ? Math.hypot(dWkg_riderMass, dP_bikeMass / riderMass, dP_crr / riderMass, dP_cda / riderMass)
      : 0;

  const totalPowerLowW = Math.max(0, motoPowerLowW - rssPowerW);
  const totalPowerHighW = motoPowerHighW + rssPowerW;
  const aeroPowerLowW = Math.max(0, aeroMotoLowW - rssAeroPowerW);
  const aeroPowerHighW = aeroMotoHighW + rssAeroPowerW;
  const wkg = totalPowerW / riderMass;
  const wkgLow = Math.max(0, motoPowerLowW / riderMass - rssWkg);
  const wkgHigh = motoPowerHighW / riderMass + rssWkg;

  const standard60PowerW = (standardPropulsiveWork / denomTimeS) / DRIVETRAIN_EFFICIENCY;
  const cpFraction = cpRemainingFractionAtAltitude(route.avgAltitudeM);
  const [cpFractionLow, cpFractionHigh] = cpRemainingFractionRangeAtAltitude(route.avgAltitudeM);
  const aslpPowerW = totalPowerW / cpFraction;
  const aslpPowerLowW = motoPowerLowW / cpFractionHigh;
  const aslpPowerHighW = motoPowerHighW / cpFractionLow;
  const averageTemperatureC = weatherWeightedTimeS > 0
    ? temperatureTimeSum / weatherWeightedTimeS
    : readNumber(els.temperature);
  const averageWindSpeedMS = weatherWeightedTimeS > 0
    ? windSpeedTimeSum / weatherWeightedTimeS
    : 0;
  const averageWindDirectionDeg = weatherWeightedTimeS > 0
    ? weightedDirectionDegrees(windDirectionSinTimeSum, windDirectionCosTimeSum)
    : normalizeDegrees(readNumber(els.windDirection));
  const averageHeadwindMS = weatherWeightedTimeS > 0
    ? headwindTimeSum / weatherWeightedTimeS
    : 0;
  const meanWindExposure = weatherWeightedTimeS > 0
    ? windExposureTimeSum / weatherWeightedTimeS
    : 1.0;
  const meanUpwindHorizonDeg = weatherWeightedTimeS > 0
    ? upwindHorizonTimeSum / weatherWeightedTimeS
    : 0.0;
  const averageAirDensity = weatherWeightedTimeS > 0
    ? airDensityTimeSum / weatherWeightedTimeS
    : moistAirDensity(
      requiredReferenceNumber(els.pressure, "surface pressure"),
      requiredReferenceNumber(els.temperature, "temperature"),
      requiredReferenceNumber(els.humidity, "relative humidity")
    );
  return {
    totalPowerW,
    totalPowerLowW,
    totalPowerHighW,
    motoPowerLowW,
    motoPowerHighW,
    hasMotoDraft: segmentStats.some(stat => Number.isFinite(stat.draftDistanceM) && stat.draftDistanceM > 0),
    gravityPowerW,
    rollingPowerW,
    aeroPowerW,
    aeroPowerLowW,
    aeroPowerHighW,
    stillAirAeroPowerW: stillAirAeroWork / route.durationS,
    windDeltaPowerW: (aeroWork - stillAirAeroWork) / route.durationS,
    brakingPowerW: brakingWork / route.durationS,
    wkg,
    wkgLow,
    wkgHigh,
    standard60Wkg: standard60PowerW / standardRiderMass,
    gradientPercent: route.ascentM / route.distanceM * 100,
    vam: route.ascentM / (route.durationS / 3600),
    aslpPowerW,
    aslpPowerLowW,
    aslpPowerHighW,
    aslpWkg: aslpPowerW / riderMass,
    aslpWkgLow: aslpPowerLowW / riderMass,
    aslpWkgHigh: aslpPowerHighW / riderMass,
    altitudeLossPercent: (1 - cpFraction) * 100,
    airDensityKgM3: averageAirDensity,
    temperatureC: averageTemperatureC,
    windDirectionDeg: averageWindDirectionDeg,
    windSpeedMS: averageWindSpeedMS,
    headwindMS: averageHeadwindMS,
    meanWindExposure,
    meanUpwindHorizonDeg,
    terrainWindCoverStatus,
    weatherLabel: weatherLabel(),
    segmentStats: segmentStats.map(stat => ({
      ...stat,
      vam: stat.timeS > 0 ? stat.ascentM / (stat.timeS / 3600) : 0,
      gradientPercent: stat.distanceM > 0 ? stat.elevationChangeM / stat.distanceM * 100 : 0,
      totalPowerW: stat.timeS > 0 ? stat.propulsiveWorkJ / stat.timeS : 0,
      aeroPowerW: stat.timeS > 0 ? stat.aeroWorkJ / stat.timeS : 0
    }))
  };
}

function nearestWeatherSampleForSegment(segment) {
  if (!segment.startTime || !segment.endTime) return nearestWeatherSampleForTime(null);
  const midpointTime = new Date((segment.startTime.getTime() + segment.endTime.getTime()) / 2);
  return nearestWeatherSampleForTime(midpointTime);
}

function nearestWeatherSampleForTime(targetTime) {
  if (!state.route || state.route.weather.status !== "available") return null;
  const samples = state.route && state.route.weather ? state.route.weather.samples : [];
  if (!samples || samples.length === 0) return null;
  if (!targetTime) return samples[0];

  return samples.reduce((nearest, sample) => {
    const nearestDelta = Math.abs(nearest.time.getTime() - targetTime.getTime());
    const sampleDelta = Math.abs(sample.time.getTime() - targetTime.getTime());
    return sampleDelta < nearestDelta ? sample : nearest;
  }, samples[0]);
}

function windToComponents(windSpeedMS, windDirectionDeg, riderHeadingDeg) {
  const windToDeg = (windDirectionDeg + 180) % 360;
  const relDeg = (windToDeg - riderHeadingDeg + 360) % 360;
  const relRad = radians(relDeg);
  const along = windSpeedMS * Math.cos(relRad);
  const across = windSpeedMS * Math.sin(relRad);
  return {
    headwind: -along,
    crosswind: Math.abs(across)
  };
}

function moistAirDensity(pressureHpa, temperatureC, relativeHumidityPct) {
  if (!(pressureHpa > 0)) throw new Error("Enter a positive surface pressure in hPa.");
  if (temperatureC <= -273.15) throw new Error("Temperature must be above absolute zero.");
  if (relativeHumidityPct < 0 || relativeHumidityPct > 100) {
    throw new Error("Relative humidity must be between 0 and 100%.");
  }
  const temperatureK = temperatureC + 273.15;
  const saturationPressureHpa = 6.1121 * Math.exp(
    (18.678 - temperatureC / 234.5) * (temperatureC / (257.14 + temperatureC))
  );
  const vaporPressurePa = saturationPressureHpa * relativeHumidityPct / 100 * 100;
  const dryAirPressurePa = pressureHpa * 100 - vaporPressurePa;
  if (dryAirPressurePa <= 0) throw new Error("Pressure is too low for the supplied temperature and humidity.");
  return dryAirPressurePa / (287.05 * temperatureK)
    + vaporPressurePa / (461.495 * temperatureK);
}

function requiredReferenceNumber(input, name) {
  const value = Number(input.value);
  if (input.value.trim() === "" || !Number.isFinite(value)) {
    throw new Error(`Enter reference ${name}; API weather is unavailable.`);
  }
  return value;
}

function weatherLabel() {
  const weather = state.route && state.route.weather ? state.route.weather : null;
  if (!weather) return "unavailable";
  if (weather.source) return `${weather.status} / ${weather.source}`;
  return weather.status || "unavailable";
}

function segmentSlices(routeSegment) {
  const slices = [];
  state.segments.forEach((overlay, overlayIndex) => {
    const start = Math.max(routeSegment.startDistanceM, overlay.start);
    const end = Math.min(routeSegment.endDistanceM, overlay.end);
    if (end > start) {
      slices.push({
        distanceM: end - start,
        type: overlay.type,
        draftDistanceM: overlay.draftDistanceM,
        overlayIndex
      });
    }
  });
  return slices;
}

function renderSegmentBreakdown(segmentStats) {
  els.segmentBreakdown.innerHTML = "";
  segmentStats.forEach(stat => {
    const info = protectionTypes[stat.type] || protectionTypes.solo;
    const hasMoto = Number.isFinite(stat.draftDistanceM) && stat.draftDistanceM > 0;
    const row = document.createElement("div");
    row.className = "breakdown-row";
    row.innerHTML = `
      <strong>${info.label}${hasMoto ? ` + Moto (${Number(stat.draftDistanceM).toFixed(1)} m)` : ""} · ${meters(stat.distanceM)}</strong>
      <div class="breakdown-metrics">
        <span>Grade ${stat.gradientPercent.toFixed(1)}%</span>
        <span>VAM ${stat.vam.toFixed(0)}</span>
        <span>Power ${stat.totalPowerW.toFixed(0)} W</span>
        ${hasMoto ? `<span>Aero factor ${stat.aeroMultiplierLow.toFixed(2)}–${stat.aeroMultiplierHigh.toFixed(2)}</span>` : ""}
        <span>Aero ${stat.aeroPowerW.toFixed(0)} W</span>
        <span>Elev ${stat.elevationChangeM.toFixed(0)} m</span>
        <span>Ascent ${stat.ascentM.toFixed(0)} m</span>
        <span>Descent ${stat.descentM.toFixed(0)} m</span>
        <span>Time ${formatTime(stat.timeS)}</span>
      </div>
    `;
    els.segmentBreakdown.appendChild(row);
  });
}

function moveBreakpoint(index, distance) {
  if (index <= 0 || index >= state.segments.length) return;
  const minLength = minimumSegmentLength();
  const min = state.segments[index - 1].start + minLength;
  const max = state.segments[index].end - minLength;
  const value = clamp(distance, min, max);
  state.segments[index - 1].end = value;
  state.segments[index].start = value;
  state.selectedBreakpointIndex = index;
}

function removeSegment(index) {
  if (state.segments.length <= 1) return;
  if (index === 0) {
    state.segments[1].start = 0;
  } else {
    state.segments[index - 1].end = state.segments[index].end;
  }
  state.segments.splice(index, 1);
  state.selectedBreakpointIndex = state.segments.length > 1
    ? clamp(index, 1, state.segments.length - 1)
    : null;
}

function minimumSegmentLength() {
  return Math.min(10, Math.max(0.1, state.route.distanceM / 4));
}

function nearestRouteDistanceFrom2D(clientX) {
  const rect = els.svg.getBoundingClientRect();
  const x = ((clientX - rect.left) / rect.width) * 980;
  const padLeft = 54;
  const padRight = 20;
  const plotW = 980 - padLeft - padRight;
  return clamp(((x - padLeft) / plotW) * state.route.distanceM, 0, state.route.distanceM);
}

function selectOrInsertBreakpoint(distance) {
  if (state.placingBreakpoint) {
    insertBreakpointAtDistance(distance, nearestSegmentType(distance));
    state.placingBreakpoint = false;
    render();
    return;
  }

  const nearest = nearestBreakpointIndex(distance);
  if (nearest !== null) {
    state.selectedBreakpointIndex = nearest;
    updateCursorReadout(state.segments[nearest].start);
  } else {
    state.selectedBreakpointIndex = null;
    updateCursorReadout(distance);
  }
  render();
}

function insertBreakpointAtDistance(distance, defaultType) {
  const minLength = minimumSegmentLength();
  const segmentIndex = state.segments.findIndex(segment => (
    distance > segment.start + minLength && distance < segment.end - minLength
  ));
  if (segmentIndex < 0) return false;

  const segment = state.segments[segmentIndex];
  const split = clamp(distance, segment.start + minLength, segment.end - minLength);
  state.segments.splice(
    segmentIndex,
    1,
    { start: segment.start, end: split, type: segment.type, draftDistanceM: segment.draftDistanceM },
    { start: split, end: segment.end, type: defaultType || segment.type, draftDistanceM: segment.draftDistanceM }
  );
  state.selectedBreakpointIndex = segmentIndex + 1;
  return true;
}

function nearestSegmentType(distance) {
  const segment = state.segments.find(item => distance >= item.start && distance <= item.end);
  return segment ? segment.type : "solo";
}

function nearestBreakpointIndex(distance) {
  if (state.segments.length <= 1) return null;
  const threshold = Math.max(12, state.route.distanceM * 0.015);
  let best = null;
  let bestDelta = Infinity;
  for (let i = 1; i < state.segments.length; i += 1) {
    const delta = Math.abs(state.segments[i].start - distance);
    if (delta < bestDelta) {
      best = i;
      bestDelta = delta;
    }
  }
  return bestDelta <= threshold ? best : null;
}

function distanceToRoutePoint(distanceM) {
  if (!state.route || !state.route.points.length) return null;
  const distance = clamp(distanceM, 0, state.route.distanceM);
  for (let i = 1; i < state.route.points.length; i += 1) {
    const previous = state.route.points[i - 1];
    const current = state.route.points[i];
    if (current.distance >= distance) {
      const span = current.distance - previous.distance;
      const fraction = span > 0 ? (distance - previous.distance) / span : 0;
      return {
        lat: linearInterpolate(fraction, 0, previous.lat, 1, current.lat),
        lon: linearInterpolate(fraction, 0, previous.lon, 1, current.lon),
        ele: linearInterpolate(
          fraction,
          0,
          previous.ele ?? state.route.avgAltitudeM,
          1,
          current.ele ?? state.route.avgAltitudeM
        ),
        distance
      };
    }
  }
  return state.route.points[state.route.points.length - 1];
}

function updateInteractionState() {
  els.addBreakpoint.classList.toggle("active", state.placingBreakpoint);
  els.addBreakpoint.textContent = state.placingBreakpoint ? "Click Route" : "Add Breakpoint";
  const viewTabs = [
    [els.profileViewButton, els.profileView, "profile"],
    [els.route3dViewButton, els.route3dView, "route3d"],
    [els.telemetryViewButton, els.telemetryView, "telemetry"]
  ];
  for (const [btn, pane, mode] of viewTabs) {
    const active = state.viewMode === mode;
    if (btn) {
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    }
    if (pane) pane.classList.toggle("active", active);
  }
  if (els.route3dControls) els.route3dControls.classList.toggle("active", state.viewMode === "route3d");
  if (els.telemetryControls) els.telemetryControls.classList.toggle("active", state.viewMode === "telemetry");
  if (state.placingBreakpoint) {
    els.cursorReadout.textContent = "Click the route to place a breakpoint.";
  }
}

function updateCursorReadout(distance) {
  if (distance === null || !Number.isFinite(distance) || !state.route) return;
  const point = distanceToRoutePoint(distance);
  const elevation = point && Number.isFinite(point.ele) ? `, ${point.ele.toFixed(0)} m` : "";
  els.cursorReadout.textContent = `${meters(distance)} from start, ${meters(state.route.distanceM - distance)} remaining${elevation}`;
}

function setViewMode(viewMode) {
  state.viewMode = viewMode;
  updateInteractionState();
  if (viewMode === "route3d") {
    init3dRoute();
    render3dRoute();
    resize3dRenderer();
  }
  if (window.SegmentTelemetry) {
    window.SegmentTelemetry.onViewChange(viewMode);
  }
}

window.SegmentApp = {
  getState: () => state,
  getAssumptions: () => ({
    riderMassKg: Number(els.riderMass.value) || 60,
    bikeMassKg: Number(els.bikeMass.value) || 8,
    cdaM2: Number(els.cda.value) || 0.3,
    crr: Number(els.crr.value) || 0.004,
    airDensity: 1.2
  }),
  insertBreakpointAt(distanceM) {
    if (!state.route || !Number.isFinite(distanceM)) return;
    insertBreakpoint(distanceM);
    render();
  },
  seekToDistance(distanceM) {
    if (window.SegmentCompare && typeof window.SegmentCompare.seekToDistance === "function") {
      window.SegmentCompare.seekToDistance(distanceM);
    }
  }
};

function show3dToast(message) {
  if (!els.route3dToast) return;
  els.route3dToast.textContent = message;
  els.route3dToast.classList.add("visible");
  window.clearTimeout(state.route3d.toastTimer);
  state.route3d.toastTimer = window.setTimeout(() => {
    els.route3dToast.classList.remove("visible");
  }, 2800);
}

function segmentColorAtDistance(distanceM) {
  const segType = nearestSegmentType(distanceM);
  const info = protectionTypes[segType] || protectionTypes.solo;
  return Gpx3DViewer.hexToRgb01(info.color);
}

function build3dBreakpointOverlay(overlayGroup, viewport) {
  const markerGeometry = new THREE.SphereGeometry(1, 18, 18);
  for (let i = 1; i < state.segments.length; i += 1) {
    const point = viewport.pointAtDistance(state.segments[i].start);
    if (!point) continue;
    const isSelected = i === state.selectedBreakpointIndex;
    const material = new THREE.MeshStandardMaterial({
      color: isSelected ? 0x5f96ff : 0xf2f7ff,
      emissive: isSelected ? 0x1b315e : 0x000000
    });
    const sphere = new THREE.Mesh(markerGeometry, material);
    sphere.position.copy(point);
    sphere.userData.breakpointIndex = i;
    sphere.userData.screenRadiusPx = isSelected ? 10 : 8.5;
    overlayGroup.add(sphere);
  }
}

function read3dOptions() {
  const rawColor = els.colorBy3d ? els.colorBy3d.value : "segment";
  return {
    renderType: els.renderType3d ? els.renderType3d.value : "combined",
    colorMode: rawColor === "segment" ? "custom" : rawColor,
    gradeStepM: Math.max(10, Number(els.gradeStep3d && els.gradeStep3d.value) || 100),
    basemap: els.basemap3d ? els.basemap3d.value : "osm",
    terrain3d: els.terrain3d ? Boolean(els.terrain3d.checked) : true,
    showWind: els.windAnim3d ? Boolean(els.windAnim3d.checked) : true,
    roadWidthM: Math.max(0.5, Number(els.roadWidth3d && els.roadWidth3d.value) || 8),
    zScale: Math.max(0.1, Number(els.zScale3d && els.zScale3d.value) || 1),
    colorResolver: segmentColorAtDistance,
    overlayBuilder: build3dBreakpointOverlay
  };
}

function sync3dOptionsFromControls() {
  if (!state.route3d.viewport) return;
  state.route3d.viewport.setOptions(read3dOptions());
}

function init3dRoute() {
  if (!state.route || state.route3d.viewport) return;
  if (!window.THREE || !window.Gpx3DViewer) {
    els.route3dStatus.textContent = "3D unavailable. Three.js CDN could not be loaded; 2D profile still works.";
    return;
  }

  state.route3d.viewport = new Gpx3DViewer.Route3DViewport({
    container: els.route3dCanvasHost,
    legendEl: els.route3dLegend,
    legendTitleEl: els.route3dLegendTitle,
    legendBarEl: els.route3dLegendBar,
    legendTicksEl: els.route3dLegendTicks,
    attributionEl: els.route3dAttribution,
    onStatus: show3dToast,
    onDemReady: dem => {
      state.demGrid = dem;
      state.demLoading = false;
      state.terrainWindCacheKey = null;
      render();
    },
    shouldSuppressPan: event => pick3dBreakpointIndex(event) !== null,
    options: read3dOptions()
  });

  state.route3d.viewport.setRoute(state.route.points, { resetCamera: true });
  els.route3dStatus.textContent = "";
}

function dispose3dRoute() {
  if (state.route3d.viewport) {
    state.route3d.viewport.dispose();
  }
  window.clearTimeout(state.route3d.toastTimer);
  state.route3d = {
    viewport: null,
    pointerDown: null,
    toastTimer: null
  };
  els.route3dStatus.textContent = "3D route loading";
}

function render3dRoute() {
  if (!state.route || !state.route3d.viewport) return;
  state.route3d.viewport.refreshRoute();
  resize3dRenderer();
}

function pick3dBreakpointIndex(event) {
  if (!state.route3d.viewport) return null;
  const hit = state.route3d.viewport.pickOverlayObject(event);
  if (!hit || !hit.userData || typeof hit.userData.breakpointIndex !== "number") return null;
  return hit.userData.breakpointIndex;
}

function nearestRouteDistanceFrom3D(event) {
  if (!state.route3d.viewport) return null;
  return state.route3d.viewport.nearestDistanceFromPointerEvent(event);
}

function reset3dCamera() {
  if (state.route3d.viewport) {
    state.route3d.viewport.setNorthUpOblique();
  }
}

function resize3dRenderer() {
  if (state.route3d.viewport) {
    state.route3d.viewport.resize();
  }
}

function haversine(lat1, lon1, lat2, lon2) {
  const earthRadiusM = 6371000;
  const phi1 = radians(lat1);
  const phi2 = radians(lat2);
  const dPhi = radians(lat2 - lat1);
  const dLambda = radians(lon2 - lon1);
  const a = Math.sin(dPhi / 2) ** 2 + Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
  return 2 * earthRadiusM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bearing(lat1, lon1, lat2, lon2) {
  const phi1 = radians(lat1);
  const phi2 = radians(lat2);
  const dLambda = radians(lon2 - lon1);
  const x = Math.sin(dLambda) * Math.cos(phi2);
  const y = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return (degrees(Math.atan2(x, y)) + 360) % 360;
}

function cpRemainingFractionAtAltitude(avgAltitudeM) {
  const points = [
    [0.25, 1.0000],
    [1.25, 0.9518],
    [2.25, 0.8707],
    [3.25, 0.8062],
    [4.25, 0.7258]
  ];
  const x = Math.max(0, avgAltitudeM) / 1000;
  if (x <= points[0][0]) return 1.0;

  for (let i = 0; i < points.length - 1; i += 1) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[i + 1];
    if (x >= x0 && x <= x1) {
      return linearInterpolate(x, x0, y0, x1, y1);
    }
  }

  const [x0, y0] = points[points.length - 2];
  const [x1, y1] = points[points.length - 1];
  return Math.max(0.5, linearInterpolate(x, x0, y0, x1, y1));
}

function cpRemainingFractionRangeAtAltitude(avgAltitudeM) {
  const points = [
    [0.25, 1.0, 1.0],
    [1.25, 1 - 20.3 / 269.9, 1 - 5.6 / 269.9],
    [2.25, 1 - 44.9 / 269.9, 1 - 24.8 / 269.9],
    [3.25, 1 - 64.8 / 269.9, 1 - 39.9 / 269.9],
    [4.25, 1 - 90.1 / 269.9, 1 - 59.7 / 269.9]
  ];
  const x = Math.max(0, avgAltitudeM) / 1000;
  if (x <= points[0][0]) return [1, 1];
  for (let i = 0; i < points.length - 1; i += 1) {
    const [x0, low0, high0] = points[i];
    const [x1, low1, high1] = points[i + 1];
    if (x >= x0 && x <= x1) {
      return [
        Math.max(0.5, linearInterpolate(x, x0, low0, x1, low1)),
        Math.min(1, linearInterpolate(x, x0, high0, x1, high1))
      ];
    }
  }
  const [x0, low0, high0] = points[points.length - 2];
  const [x1, low1, high1] = points[points.length - 1];
  const low = Math.max(0.5, linearInterpolate(x, x0, low0, x1, low1));
  const high = Math.max(low, Math.min(1, linearInterpolate(x, x0, high0, x1, high1)));
  return [low, high];
}

function motorcycleDraftAeroMultiplier(distanceM) {
  return fittedMotorcycleCurve(distanceM, MOTORCYCLE_DRAFT_WT_CURVE);
}

function motorcycleDraftAeroMultiplierBounds(distanceM) {
  const windTunnel = fittedMotorcycleCurve(distanceM, MOTORCYCLE_DRAFT_WT_CURVE);
  const cfdRans = fittedMotorcycleCurve(distanceM, MOTORCYCLE_DRAFT_CFD_RANS_CURVE);
  return [Math.min(windTunnel, cfdRans), Math.max(windTunnel, cfdRans)];
}

function fittedMotorcycleCurve(distanceM, [amplitude, offsetM, exponent]) {
  if (!Number.isFinite(distanceM) || distanceM <= 0) {
    throw new Error("Enter a positive motorcycle gap for each moto interval, or set a mean-gap fallback.");
  }
  return 1 - amplitude / Math.pow(distanceM + offsetM, exponent);
}

function resolvedMotorcycleGap(type, intervalDistanceM) {
  if (!supportsMotoDraft(type)) return null;
  if (Number.isFinite(intervalDistanceM) && intervalDistanceM > 0) return intervalDistanceM;
  return optionalPositiveNumber(els.motoGapFallback);
}

function optionalPositiveNumber(input) {
  if (!input || input.value.trim() === "") return null;
  const value = Number(input.value);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Mean motorcycle gap fallback must be a positive distance in metres.");
  }
  return value;
}

function aeroMultiplierBoundsForType(type, draftDistanceM) {
  const base = (protectionTypes[type] || protectionTypes.solo).aeroMultiplier;
  const gap = resolvedMotorcycleGap(type, draftDistanceM);
  if (gap !== null) {
    const [low, high] = motorcycleDraftAeroMultiplierBounds(gap);
    return [base * low, base * high];
  }
  return [base, base];
}

function aeroMultiplierForType(type, draftDistanceM) {
  const base = (protectionTypes[type] || protectionTypes.solo).aeroMultiplier;
  const gap = resolvedMotorcycleGap(type, draftDistanceM);
  if (gap !== null) return base * motorcycleDraftAeroMultiplier(gap);
  return base;
}

function linearInterpolate(x, x0, y0, x1, y1) {
  if (x1 === x0) return y0;
  return y0 + (y1 - y0) * ((x - x0) / (x1 - x0));
}

function normalizeDegrees(value) {
  return ((value % 360) + 360) % 360;
}

function weightedDirectionDegrees(sinSum, cosSum) {
  if (sinSum === 0 && cosSum === 0) return 0;
  return normalizeDegrees(degrees(Math.atan2(sinSum, cosSum)));
}

function readNumber(input) {
  return Number(input.value || 0);
}

function debounce(callback, delayMs) {
  let timeoutId = null;
  return (...args) => {
    window.clearTimeout(timeoutId);
    timeoutId = window.setTimeout(() => callback(...args), delayMs);
  };
}

function formatSigned(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return value;
  return number > 0 ? `+${value}` : `${value}`;
}

function average(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function radians(value) {
  return value * Math.PI / 180;
}

function degrees(value) {
  return value * 180 / Math.PI;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function meters(value) {
  if (value >= 1000) return `${(value / 1000).toFixed(2)} km`;
  return `${value.toFixed(0)} m`;
}

function formatTime(seconds) {
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60).toString().padStart(2, "0");
  return `${minutes}:${rest}`;
}

function showError(message) {
  els.errorBox.textContent = message;
  els.errorBox.style.display = "block";
}

function clearError() {
  els.errorBox.textContent = "";
  els.errorBox.style.display = "none";
}
