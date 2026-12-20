/* Broadcast Graphics Studio & OBS HTML5 Overlay powered by cl-perf physics + 3D DEM viewer. */
(() => {
  "use strict";

  const G = 9.81;
  const ETALON_MASS_KG = 60.0;
  const CANONICAL_BIKE_KG = 7.5;
  const CANONICAL_CDA = 0.302; // Bayesian posterior mean from GoldenCheetah calibration
  const CANONICAL_CRR = 0.0049;
  const DRIVETRAIN_EFF = 0.975;
  const MOTORCYCLE_WT_CURVE = [2.1745437926, 3.2660664407, 0.8507335111];
  const RIDER_COLORS = ["#facc15", "#38bdf8", "#4ade80", "#f472b6", "#fb923c", "#a78bfa"];

  const dom = {
    stageFrame: document.getElementById("stageFrame"),
    stage3dHost: document.getElementById("stage3dHost"),
    safeGuides: document.getElementById("safeGuides"),
    studioStatus: document.getElementById("studioStatus"),
    bugHeader: document.getElementById("bugHeader"),
    bugWind: document.getElementById("bugWind"),
    bugLowerThird: document.getElementById("bugLowerThird"),
    bugProfile: document.getElementById("bugProfile"),
    gfxEventTitle: document.getElementById("gfxEventTitle"),
    gfxClimbName: document.getElementById("gfxClimbName"),
    gfxKmToGo: document.getElementById("gfxKmToGo"),
    gfxLiveGrade: document.getElementById("gfxLiveGrade"),
    gfxAvgGrade: document.getElementById("gfxAvgGrade"),
    gfxLiveEle: document.getElementById("gfxLiveEle"),
    gfxElapsed: document.getElementById("gfxElapsed"),
    gfxWindArrow: document.getElementById("gfxWindArrow"),
    gfxWindMain: document.getElementById("gfxWindMain"),
    gfxWindSub: document.getElementById("gfxWindSub"),
    gfxLtTitle: document.getElementById("gfxLtTitle"),
    gfxLtRows: document.getElementById("gfxLtRows"),
    gfxProfileMeta: document.getElementById("gfxProfileMeta"),
    gfxProfileSvg: document.getElementById("gfxProfileSvg"),
    presetSelect: document.getElementById("presetSelect"),
    btnLoadActiveScenario: document.getElementById("btnLoadActiveScenario"),
    addGpxInput: document.getElementById("addGpxInput"),
    trackChipList: document.getElementById("trackChipList"),
    btnPlayPause: document.getElementById("btnPlayPause"),
    speedSelect: document.getElementById("speedSelect"),
    btnResetCam: document.getElementById("btnResetCam"),
    timeScrubber: document.getElementById("timeScrubber"),
    scrubberReadout: document.getElementById("scrubberReadout"),
    chkFollowRider: document.getElementById("chkFollowRider"),
    followModeSelect: document.getElementById("followModeSelect"),
    btnZoomTight: document.getElementById("btnZoomTight"),
    btnZoomMed: document.getElementById("btnZoomMed"),
    btnZoomWide: document.getElementById("btnZoomWide"),
    followZoomSlider: document.getElementById("followZoomSlider"),
    followZoomReadout: document.getElementById("followZoomReadout"),
    chkHeader: document.getElementById("chkHeader"),
    chkWind: document.getElementById("chkWind"),
    chkLowerThird: document.getElementById("chkLowerThird"),
    chkProfile: document.getElementById("chkProfile"),
    chkWind3d: document.getElementById("chkWind3d"),
    chkSafeGuides: document.getElementById("chkSafeGuides"),
    backdropSelect: document.getElementById("backdropSelect"),
    accentSelect: document.getElementById("accentSelect"),
    eventTitleInput: document.getElementById("eventTitleInput"),
    motoGapInput: document.getElementById("motoGapInput"),
    btnCopyObsUrl: document.getElementById("btnCopyObsUrl"),
    btnSnapshot: document.getElementById("btnSnapshot"),
    btnRecord: document.getElementById("btnRecord"),
  };

  const PRESET_META = {
    "la-redoute": {
      event: "LIÈGE–BASTOGNE–LIÈGE 2026",
      climb: "CÔTE DE LA REDOUTE",
      riderName: "T. Pogačar (2026)",
      motoGapM: 8,
      drafting: [
        { fromRemainingM: 1500, toRemainingM: 1000, label: "3RD WHEEL", mult: 0.47, usesMoto: false },
        { fromRemainingM: 1000, toRemainingM: 0, label: "1ST WHEEL", mult: 0.96, usesMoto: true },
      ],
    },
    "alpe-dhuez-2026": {
      event: "TOUR DE FRANCE 2026 · STAGE 19",
      climb: "ALPE D'HUEZ",
      riderName: "T. Pogačar (2026)",
      motoGapM: 5,
      drafting: [
        { fromRemainingM: 14000, toRemainingM: 11000, label: "3RD WHEEL", mult: 0.47, usesMoto: false },
        { fromRemainingM: 11000, toRemainingM: 0, label: "SOLO", mult: 1.0, usesMoto: true },
      ],
    },
  };

  const state = {
    tracks: [],
    referenceIndex: 0,
    viewport: null,
    demGrid: null,
    playing: false,
    speed: 4,
    currentTimeS: 0,
    maxTimeS: 0,
    rafId: null,
    lastFrameMs: 0,
    profileMeta: null,
    activePresetId: "la-redoute",
    draftingRules: PRESET_META["la-redoute"].drafting,
    recorder: null,
    recordedChunks: [],
  };

  function setStatus(msg) {
    if (dom.studioStatus) dom.studioStatus.textContent = msg;
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${String(rem).padStart(2, "0")}`;
  }

  function compassDir(deg) {
    const dirs = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
    return dirs[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
  }

  function motoMultiplier(gapM) {
    if (!Number.isFinite(gapM) || gapM <= 0) return 1.0;
    const [a, b, p] = MOTORCYCLE_WT_CURVE;
    return Math.max(0.2, 1.0 - a / Math.pow(gapM + b, p));
  }

  function airDensity(tempC, pressureHpa, rhPct, altM) {
    const tK = (Number.isFinite(tempC) ? tempC : 15) + 273.15;
    const pHpa = Number.isFinite(pressureHpa)
      ? pressureHpa
      : 1013.25 * Math.pow(1 - (0.0065 * Math.max(0, altM || 0)) / 288.15, 5.25588);
    const rh = Number.isFinite(rhPct) ? rhPct : 50;
    const es = 6.1121 * Math.exp((18.678 - (tK - 273.15) / 234.5) * ((tK - 273.15) / (257.14 + (tK - 273.15))));
    const pv = (es * rh) / 100 * 100;
    const pd = pHpa * 100 - pv;
    return pd / (287.05 * tK) + pv / (461.495 * tK);
  }

  function headwindComponent(windSpeed, windFromDeg, bearingDeg) {
    const windToRad = (((windFromDeg + 180) % 360) * Math.PI) / 180;
    const rel = windToRad - (bearingDeg * Math.PI) / 180;
    return -windSpeed * Math.cos(rel);
  }

  function buildTrack(hydrated, explicitName, colorIndex) {
    const r = hydrated.route;
    const pts = (r.points || []).map(p => ({
      lat: p.latitude,
      lon: p.longitude,
      ele: p.elevation_m,
      time: p.time ? new Date(p.time) : null,
      distance: p.distance_m,
    }));
    let t0 = null;
    const relTimeS = new Float64Array(pts.length);
    for (let i = 0; i < pts.length; i++) {
      const ms = pts[i].time ? pts[i].time.getTime() : NaN;
      if (Number.isFinite(ms) && t0 === null) t0 = ms;
      relTimeS[i] = t0 !== null && Number.isFinite(ms) ? (ms - t0) / 1000 : NaN;
    }
    const durS = Number.isFinite(r.duration_s) && r.duration_s > 0 ? r.duration_s : 0;
    const weatherSample = (hydrated.weather && hydrated.weather.samples && hydrated.weather.samples[0]) || null;

    return {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: explicitName || r.name || "Rider",
      color: RIDER_COLORS[colorIndex % RIDER_COLORS.length],
      distanceM: r.distance_m || 0,
      ascentM: r.ascent_m || 0,
      avgAltitudeM: r.avg_altitude_m || 0,
      durationS: durS,
      points: pts,
      segments: r.segments || [],
      relTimeS,
      hasTimestamps: durS > 0 && t0 !== null,
      weather: weatherSample,
    };
  }

  function sampleTrackAtTime(track, timeS) {
    const pts = track.points;
    const n = pts.length;
    if (n === 0) return null;
    if (!track.hasTimestamps) {
      const frac = state.maxTimeS > 0 ? Math.max(0, Math.min(1, timeS / state.maxTimeS)) : 0;
      const idx = Math.min(n - 1, Math.floor(frac * (n - 1)));
      const p = pts[idx];
      return { lat: p.lat, lon: p.lon, ele: p.ele || 0, distanceM: p.distance, index: idx, status: "active" };
    }
    const rel = track.relTimeS;
    const clamped = Math.max(rel[0], Math.min(rel[n - 1], timeS));
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (rel[mid] <= clamped) lo = mid;
      else hi = mid;
    }
    const span = rel[hi] - rel[lo];
    const f = span > 1e-6 ? (clamped - rel[lo]) / span : 0;
    const p0 = pts[lo];
    const p1 = pts[hi];
    return {
      lat: p0.lat + f * (p1.lat - p0.lat),
      lon: p0.lon + f * (p1.lon - p0.lon),
      ele: (p0.ele || 0) + f * ((p1.ele || 0) - (p0.ele || 0)),
      distanceM: p0.distance + f * (p1.distance - p0.distance),
      index: lo,
      status: timeS >= rel[n - 1] ? "finished" : "active",
    };
  }

  function resolveDraftingAtDistance(track, distM) {
    const remM = Math.max(0, track.distanceM - distM);
    const motoGap = dom.motoGapInput && dom.motoGapInput.value.trim() !== ""
      ? Number(dom.motoGapInput.value)
      : null;
    for (const rule of state.draftingRules) {
      if (remM <= rule.fromRemainingM && remM >= rule.toRemainingM) {
        const useMoto = rule.usesMoto && Number.isFinite(motoGap) && motoGap > 0;
        const mult = useMoto ? rule.mult * motoMultiplier(motoGap) : rule.mult;
        const tag = useMoto ? `${rule.label} · MOTO ${motoGap}m` : rule.label;
        return { mult, tag };
      }
    }
    return { mult: 1.0, tag: "SOLO" };
  }

  function computeRollingTelemetry(track, timeS) {
    const sample = sampleTrackAtTime(track, timeS);
    if (!sample) return null;

    // 25-second centered rolling window for smooth broadcast display
    const winHalf = 12.5;
    const tA = Math.max(0, timeS - winHalf);
    const tB = Math.min(track.durationS || state.maxTimeS || 1, Math.max(tA + 5, timeS + winHalf));
    const sA = sampleTrackAtTime(track, tA);
    const sB = sampleTrackAtTime(track, tB);
    const dt = Math.max(1, tB - tA);
    const dM = Math.max(0.1, sB.distanceM - sA.distanceM);
    const dEle = sB.ele - sA.ele;
    const vRoad = dM / dt;
    const gradePct = (dEle / dM) * 100;
    const vam = Math.max(0, dEle / (dt / 3600));

    const w = track.weather;
    const windSpeed = w && Number.isFinite(Number(w.wind_speed_m_s)) ? Number(w.wind_speed_m_s) : 0;
    const windDir = w && Number.isFinite(Number(w.wind_direction_deg)) ? Number(w.wind_direction_deg) : 270;
    const seg = track.segments[Math.min(track.segments.length - 1, sample.index)] || null;
    const bearing = seg && Number.isFinite(seg.bearing_deg) ? seg.bearing_deg : 0;

    let exposure = 1.0;
    let sxDeg = 0;
    if (state.demGrid && window.Gpx3DViewer && typeof Gpx3DViewer.computeUpwindTerrainExposure === "function") {
      const cov = Gpx3DViewer.computeUpwindTerrainExposure(state.demGrid, sample.lat, sample.lon, windDir);
      exposure = cov.exposure;
      sxDeg = cov.upwindHorizonDeg;
    }

    // Apply 1.2 m rider-height log-law shear (0.60x) * DEM terrain exposure
    const rawHw = headwindComponent(windSpeed, windDir, bearing);
    const effHw = rawHw * exposure * 0.6;
    const vAir = Math.max(0, vRoad + effHw);

    const rho = airDensity(
      w ? Number(w.temperature_c) : 15,
      w && w.surface_pressure_hpa != null ? Number(w.surface_pressure_hpa) : NaN,
      w ? Number(w.relative_humidity_pct) : 50,
      sample.ele
    );
    const draft = resolveDraftingAtDistance(track, sample.distanceM);
    const totalMass = ETALON_MASS_KG + CANONICAL_BIKE_KG;
    const pGrav = totalMass * G * (dEle / dt);
    const pRoll = CANONICAL_CRR * totalMass * G * vRoad;
    const pAero = 0.5 * rho * CANONICAL_CDA * draft.mult * Math.pow(vAir, 3);
    const pCrank = Math.max(0, (pGrav + pRoll + pAero) / DRIVETRAIN_EFF);
    const wkg60 = pCrank / ETALON_MASS_KG;
    // Approximate 90% param CI half-width (~3.2% steep -> ~6% aero-heavy)
    const aeroShare = pCrank > 1 ? Math.min(1, pAero / pCrank) : 0;
    const ciHalf = wkg60 * (0.028 + 0.09 * aeroShare);

    return {
      sample,
      speedKmh: vRoad * 3.6,
      gradePct,
      vam,
      wkg60,
      ciHalf,
      draftTag: draft.tag,
      windSpeed,
      windDir,
      effHw,
      exposure,
      sxDeg,
    };
  }

  function renderProfileSvgBase() {
    const ref = state.tracks[state.referenceIndex];
    const svg = dom.gfxProfileSvg;
    if (!ref || !svg || ref.points.length < 2) return;

    const w = 300;
    const h = 92;
    const pad = { left: 4, right: 4, top: 8, bottom: 10 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;

    let minE = Infinity;
    let maxE = -Infinity;
    for (const p of ref.points) {
      const e = p.ele || 0;
      if (e < minE) minE = e;
      if (e > maxE) maxE = e;
    }
    const spanE = Math.max(10, maxE - minE);
    const totalD = Math.max(1, ref.distanceM);
    const xOf = d => pad.left + (Math.max(0, Math.min(totalD, d)) / totalD) * plotW;
    const yOf = e => pad.top + plotH - ((e - minE) / spanE) * plotH;

    const step = Math.max(1, Math.floor(ref.points.length / 80));
    const polyPts = [];
    for (let i = 0; i < ref.points.length; i += step) {
      polyPts.push(`${xOf(ref.points[i].distance).toFixed(1)},${yOf(ref.points[i].ele || 0).toFixed(1)}`);
    }
    const last = ref.points[ref.points.length - 1];
    polyPts.push(`${xOf(last.distance).toFixed(1)},${yOf(last.ele || 0).toFixed(1)}`);

    const areaD = `M ${pad.left} ${h - pad.bottom} L ${polyPts.join(" L ")} L ${w - pad.right} ${h - pad.bottom} Z`;
    const lineD = `M ${polyPts.join(" L ")}`;

    svg.innerHTML = `
      <defs>
        <linearGradient id="profFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.45"/>
          <stop offset="100%" stop-color="var(--accent)" stop-opacity="0.04"/>
        </linearGradient>
      </defs>
      <path d="${areaD}" fill="url(#profFill)"/>
      <path d="${lineD}" fill="none" stroke="var(--accent)" stroke-width="2"/>
      <g id="gfxProfileMarkers"></g>
    `;
    state.profileMeta = { w, h, pad, plotW, plotH, minE, spanE, totalD };
    dom.gfxProfileMeta.textContent = `${(ref.distanceM / 1000).toFixed(2)} km · ${ref.ascentM.toFixed(0)} m`;
  }

  function updateFrame() {
    const ref = state.tracks[state.referenceIndex];
    if (!ref) return;

    const telems = state.tracks.map(tr => ({
      track: tr,
      t: computeRollingTelemetry(tr, state.currentTimeS),
    }));
    const refT = telems[state.referenceIndex]?.t;
    if (!refT) return;

    // 1. Header bug
    const kmToGo = Math.max(0, (ref.distanceM - refT.sample.distanceM) / 1000);
    dom.gfxKmToGo.textContent = `${kmToGo.toFixed(2)} km`;
    dom.gfxLiveGrade.textContent = `${refT.gradePct.toFixed(1)}%`;
    dom.gfxLiveGrade.className = `grade-pill${refT.gradePct >= 11 ? " extreme" : refT.gradePct >= 8 ? " steep" : ""}`;
    dom.gfxAvgGrade.textContent = `${((ref.ascentM / Math.max(1, ref.distanceM)) * 100).toFixed(1)}%`;
    dom.gfxLiveEle.textContent = `${refT.sample.ele.toFixed(0)} m`;
    dom.gfxElapsed.textContent = formatTime(state.currentTimeS);

    // 2. Wind & Terrain Cover bug
    const windToDeg = (refT.windDir + 180) % 360;
    dom.gfxWindArrow.style.transform = `rotate(${windToDeg.toFixed(0)}deg)`;
    dom.gfxWindMain.textContent = `${refT.windSpeed.toFixed(1)} m/s ${compassDir(refT.windDir)}`;
    const hwLabel = refT.effHw >= 0 ? "head" : "tail";
    dom.gfxWindSub.textContent = `${refT.effHw >= 0 ? "+" : ""}${refT.effHw.toFixed(1)} m/s ${hwLabel} · ${(refT.exposure * 100).toFixed(0)}% DEM exp`;

    // 3. Lower-third rider comparison deck
    dom.gfxLtTitle.textContent = state.tracks.length > 1
      ? "LIVE MULTI-RIDER 60 KG ÉTALON COMPARISON"
      : "LIVE 60 KG ÉTALON TELEMETRY";
    dom.gfxLtRows.innerHTML = telems.map(({ track, t }, idx) => {
      if (!t) return "";
      let gapHtml = `<strong>REF</strong><span>BASE</span>`;
      let gapCls = "";
      if (idx !== state.referenceIndex) {
        const dGap = t.sample.distanceM - refT.sample.distanceM;
        gapCls = dGap >= 0 ? " ahead" : " behind";
        gapHtml = `<strong>${dGap >= 0 ? "+" : ""}${dGap.toFixed(0)} m</strong><span>VS REF</span>`;
      }
      return `
        <div class="lt-row">
          <div class="lt-swatch" style="background:${track.color}"></div>
          <div class="lt-rider">
            <div class="lt-rider-name">${escapeHtml(track.name)}</div>
            <span class="lt-rider-tag">${escapeHtml(t.draftTag)}</span>
          </div>
          <div class="lt-cell lt-wkg">
            <strong>${t.wkg60.toFixed(1)} &plusmn;${t.ciHalf.toFixed(1)}</strong>
            <span>W/KG 60</span>
          </div>
          <div class="lt-cell">
            <strong>${t.vam.toFixed(0)}</strong>
            <span>VAM M/H</span>
          </div>
          <div class="lt-cell">
            <strong>${t.speedKmh.toFixed(1)}</strong>
            <span>KM/H</span>
          </div>
          <div class="lt-cell lt-gap${gapCls}">${gapHtml}</div>
        </div>
      `;
    }).join("");

    // 4. Corner elevation profile markers
    const meta = state.profileMeta;
    const markersG = document.getElementById("gfxProfileMarkers");
    if (meta && markersG) {
      const ns = "http://www.w3.org/2000/svg";
      markersG.innerHTML = "";
      const xOf = d => meta.pad.left + (Math.max(0, Math.min(meta.totalD, d)) / meta.totalD) * meta.plotW;
      const yOf = e => meta.pad.top + meta.plotH - ((e - meta.minE) / meta.spanE) * meta.plotH;

      const rx = xOf(refT.sample.distanceM);
      const line = document.createElementNS(ns, "line");
      line.setAttribute("x1", rx);
      line.setAttribute("x2", rx);
      line.setAttribute("y1", meta.pad.top);
      line.setAttribute("y2", meta.h - meta.pad.bottom);
      line.setAttribute("stroke", "rgba(255,255,255,0.45)");
      line.setAttribute("stroke-dasharray", "3 3");
      markersG.appendChild(line);

      telems.forEach(({ track, t }, idx) => {
        if (!t) return;
        const c = document.createElementNS(ns, "circle");
        c.setAttribute("cx", xOf(t.sample.distanceM));
        c.setAttribute("cy", yOf(t.sample.ele));
        c.setAttribute("r", idx === state.referenceIndex ? "4.5" : "3.8");
        c.setAttribute("fill", track.color);
        c.setAttribute("stroke", "#0b0f14");
        c.setAttribute("stroke-width", "1.5");
        markersG.appendChild(c);
      });
    }

    // 5. 3D rider markers + live wind field + rider follow camera
    if (state.viewport) {
      state.viewport.setRiderMarkers(
        telems
          .filter(({ t }) => t)
          .map(({ track, t }, idx) => ({
            id: track.id,
            label: track.name,
            color: track.color,
            lat: t.sample.lat,
            lon: t.sample.lon,
            ele: t.sample.ele,
            isReference: idx === state.referenceIndex,
            visible: true,
          }))
      );
      state.viewport.setWindField({
        speedMS: refT.windSpeed,
        directionDeg: refT.windDir,
        terrainCover: true,
      });
      const refSeg = ref.segments[Math.min(ref.segments.length - 1, refT.sample.index)] || null;
      state.viewport.setFollowCamera({
        enabled: dom.chkFollowRider ? Boolean(dom.chkFollowRider.checked) : false,
        mode: dom.followModeSelect ? dom.followModeSelect.value : "fixed",
        distanceM: dom.followZoomSlider ? Number(dom.followZoomSlider.value) : 320,
        lat: refT.sample.lat,
        lon: refT.sample.lon,
        ele: refT.sample.ele,
        headingDeg: refSeg && Number.isFinite(refSeg.bearing_deg) ? refSeg.bearing_deg : undefined,
      });
    }

    // 6. Scrubber sync
    const frac = state.maxTimeS > 0 ? state.currentTimeS / state.maxTimeS : 0;
    dom.timeScrubber.value = String(Math.round(Math.max(0, Math.min(1, frac)) * 1000));
    dom.scrubberReadout.textContent = `${formatTime(state.currentTimeS)} / ${formatTime(state.maxTimeS)}`;
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function renderTrackChips() {
    dom.trackChipList.innerHTML = "";
    state.tracks.forEach((tr, idx) => {
      const chip = document.createElement("div");
      chip.className = "track-chip";
      chip.innerHTML = `
        <div class="track-chip-left">
          <span class="track-chip-dot" style="background:${tr.color}"></span>
          <span class="track-chip-name">${escapeHtml(tr.name)}${idx === state.referenceIndex ? " (Ref)" : ""}</span>
        </div>
      `;
      if (state.tracks.length > 1) {
        const rm = document.createElement("button");
        rm.textContent = "×";
        rm.addEventListener("click", () => {
          state.tracks.splice(idx, 1);
          if (state.referenceIndex >= state.tracks.length) state.referenceIndex = 0;
          syncViewportToReference();
          renderTrackChips();
          updateFrame();
        });
        chip.appendChild(rm);
      }
      dom.trackChipList.appendChild(chip);
    });
  }

  function syncViewportToReference() {
    const ref = state.tracks[state.referenceIndex];
    if (!ref) return;
    state.maxTimeS = Math.max(...state.tracks.map(t => t.durationS || 0), 1);
    state.currentTimeS = Math.min(state.currentTimeS, state.maxTimeS);
    renderProfileSvgBase();
    if (state.viewport) {
      state.viewport.setRoute(ref.points, { resetCamera: true });
      syncFollowZoomBounds(true);
    }
  }

  function syncFollowZoomBounds(resetToDefault = false) {
    if (!state.viewport || !dom.followZoomSlider) return;
    const { minDist, maxDist, defaultDist } = state.viewport.getFollowDistanceBounds();
    dom.followZoomSlider.min = String(minDist);
    dom.followZoomSlider.max = String(maxDist);
    const current = resetToDefault
      ? defaultDist
      : Math.max(minDist, Math.min(maxDist, Number(dom.followZoomSlider.value) || defaultDist));
    dom.followZoomSlider.value = String(current);
    updateFollowZoomReadout(current, minDist, maxDist);
  }

  function updateFollowZoomReadout(dist, minDist, maxDist) {
    if (!dom.followZoomReadout) return;
    const min = minDist ?? Number(dom.followZoomSlider.min);
    const max = maxDist ?? Number(dom.followZoomSlider.max);
    dom.followZoomReadout.textContent = `Distance: ${Math.round(dist)} m (limits: ${min}–${max} m)`;
  }

  function init3dViewport() {
    if (!window.THREE || !window.Gpx3DViewer) {
      setStatus("3D unavailable (Three.js CDN blocked); 2D overlays active");
      return;
    }
    state.viewport = new Gpx3DViewer.Route3DViewport({
      container: dom.stage3dHost,
      onStatus: setStatus,
      onDemReady: dem => {
        state.demGrid = dem;
        updateFrame();
      },
      onFollowChange: info => {
        if (dom.chkFollowRider && info.enabled !== undefined) {
          dom.chkFollowRider.checked = Boolean(info.enabled);
        }
        if (dom.followZoomSlider && Number.isFinite(info.distanceM)) {
          dom.followZoomSlider.value = String(Math.round(info.distanceM));
          updateFollowZoomReadout(info.distanceM);
        }
      },
      options: {
        renderType: "combined",
        colorMode: "gradient",
        gradeStepM: 100,
        basemap: "sat",
        terrain3d: true,
        showWind: dom.chkWind3d ? Boolean(dom.chkWind3d.checked) : true,
        roadWidthM: 10,
        zScale: 1.15,
      },
    });
  }

  function applyBackdrop(mode) {
    dom.stageFrame.classList.remove("bg-transparent", "bg-chroma", "bg-dark");
    const is3d = mode.startsWith("3d-");
    dom.stage3dHost.classList.toggle("hidden", !is3d);
    if (is3d) {
      const bm = mode.replace("3d-", "");
      if (state.viewport) {
        state.viewport.setOptions({ basemap: bm, terrain3d: true });
        state.viewport.resize();
      }
    } else {
      dom.stageFrame.classList.add(`bg-${mode}`);
    }
  }

  function applyLayerVisibility() {
    dom.bugHeader.classList.toggle("hidden-bug", !dom.chkHeader.checked);
    dom.bugWind.classList.toggle("hidden-bug", !dom.chkWind.checked);
    dom.bugLowerThird.classList.toggle("hidden-bug", !dom.chkLowerThird.checked);
    dom.bugProfile.classList.toggle("hidden-bug", !dom.chkProfile.checked);
    dom.safeGuides.classList.toggle("hidden", !dom.chkSafeGuides.checked);
    if (state.viewport) {
      state.viewport.setOptions({ showWind: Boolean(dom.chkWind3d.checked) });
    }
  }

  function stopPlayback() {
    state.playing = false;
    if (state.rafId !== null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    if (dom.btnPlayPause) dom.btnPlayPause.textContent = "Play";
  }

  function startPlayback() {
    if (!state.tracks.length || state.maxTimeS <= 0) return;
    if (state.currentTimeS >= state.maxTimeS) state.currentTimeS = 0;
    state.playing = true;
    state.lastFrameMs = performance.now();
    if (dom.btnPlayPause) dom.btnPlayPause.textContent = "Pause";

    function tick(now) {
      if (!state.playing) return;
      const dtS = Math.min(0.1, (now - state.lastFrameMs) / 1000);
      state.lastFrameMs = now;
      state.currentTimeS = Math.min(state.maxTimeS, state.currentTimeS + dtS * state.speed);
      updateFrame();
      if (state.currentTimeS >= state.maxTimeS) {
        stopPlayback();
        return;
      }
      state.rafId = requestAnimationFrame(tick);
    }
    state.rafId = requestAnimationFrame(tick);
  }

  async function loadPreset(presetId) {
    stopPlayback();
    setStatus(`Loading ${presetId}...`);
    const resp = await fetch(`/api/broadcast/presets/${encodeURIComponent(presetId)}`);
    const payload = await resp.json();
    if (!resp.ok) throw new Error(payload.error || "Could not load preset");

    state.activePresetId = presetId;
    const meta = PRESET_META[presetId] || {
      event: "PRO CYCLING BROADCAST",
      climb: payload.route?.name || "CLIMB",
      riderName: payload.route?.name || "Rider",
      motoGapM: "",
      drafting: [],
    };
    state.draftingRules = meta.drafting;
    dom.eventTitleInput.value = meta.event;
    dom.gfxEventTitle.textContent = meta.event;
    dom.gfxClimbName.textContent = meta.climb;
    dom.motoGapInput.value = meta.motoGapM !== "" ? String(meta.motoGapM) : "";

    state.tracks = [buildTrack(payload, meta.riderName, 0)];
    state.referenceIndex = 0;
    state.currentTimeS = 0;
    state.demGrid = null;
    syncViewportToReference();
    renderTrackChips();
    updateFrame();
    setStatus(`Loaded ${meta.climb}`);
  }

  async function loadFromActiveSegmentGui() {
    stopPlayback();
    setStatus("Syncing from Segment GUI...");
    const resp = await fetch("/api/scenarios/active");
    const sc = await resp.json();
    if (!resp.ok) throw new Error(sc.error || "No active Segment GUI scenario found");

    const pts = [];
    let cum = 0;
    for (const s of sc.route_segments || []) {
      pts.push({
        latitude: s.mid_latitude || 50.488,
        longitude: s.mid_longitude || 5.707,
        elevation_m: s.start_elevation_m,
        time: s.start_time,
        distance_m: s.start_distance_m,
      });
      cum = s.end_distance_m;
    }
    const hydrated = {
      route: {
        name: sc.route?.name || "Active Scenario",
        distance_m: sc.route?.distance_m || cum,
        ascent_m: sc.route?.ascent_m || 0,
        duration_s: sc.route?.duration_s || 0,
        avg_altitude_m: sc.route?.avg_altitude_m || 0,
        points: pts,
        segments: sc.route_segments || [],
      },
      weather: sc.weather || { samples: [] },
    };
    state.draftingRules = (sc.segments || []).map(seg => ({
      fromRemainingM: Math.max(0, (sc.route?.distance_m || 0) - seg.start_distance_m),
      toRemainingM: Math.max(0, (sc.route?.distance_m || 0) - seg.end_distance_m),
      label: String(seg.label || seg.type || "SOLO").toUpperCase(),
      mult: Number(seg.aero_multiplier) || 1.0,
      usesMoto: Boolean(seg.motorcycle_draft_distance_m),
    }));
    dom.gfxClimbName.textContent = (sc.route?.name || "ACTIVE SCENARIO").toUpperCase();
    state.tracks = [buildTrack(hydrated, sc.route?.name || "Active Rider", 0)];
    state.referenceIndex = 0;
    state.currentTimeS = 0;
    syncViewportToReference();
    renderTrackChips();
    updateFrame();
    setStatus("Synced active Segment GUI scenario");
  }

  async function addUploadedGpxFiles(files) {
    stopPlayback();
    for (const file of files) {
      setStatus(`Hydrating ${file.name}...`);
      const text = await file.text();
      const resp = await fetch("/api/routes/hydrate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gpx_text: text, file_name: file.name }),
      });
      const payload = await resp.json();
      if (!resp.ok) throw new Error(payload.error || `Failed to load ${file.name}`);
      const label = file.name.replace(/\.gpx(\.gz)?$/i, "");
      state.tracks.push(buildTrack(payload, label, state.tracks.length));
    }
    syncViewportToReference();
    renderTrackChips();
    updateFrame();
    setStatus(`Loaded ${state.tracks.length} rider(s)`);
  }

  function buildObsUrl() {
    const url = new URL(window.location.href);
    url.searchParams.set("obs", "1");
    url.searchParams.set("bg", dom.backdropSelect.value === "3d-sat" ? "transparent" : dom.backdropSelect.value);
    url.searchParams.set("preset", state.activePresetId);
    url.searchParams.set("speed", String(state.speed));
    url.searchParams.set("accent", dom.accentSelect.value);
    url.searchParams.set("autoplay", "1");
    if (dom.chkFollowRider && dom.chkFollowRider.checked) {
      url.searchParams.set("follow", "1");
      url.searchParams.set("zoom", dom.followZoomSlider.value);
      url.searchParams.set("fmode", dom.followModeSelect.value);
    }
    if (dom.motoGapInput.value.trim() !== "") {
      url.searchParams.set("moto", dom.motoGapInput.value.trim());
    } else {
      url.searchParams.delete("moto");
    }
    return url.toString();
  }

  function toggleRecording() {
    if (state.recorder && state.recorder.state === "recording") {
      state.recorder.stop();
      dom.btnRecord.textContent = "Record Clip";
      setStatus("Encoding WebM clip...");
      return;
    }
    const canvas = dom.stage3dHost.querySelector("canvas");
    if (!canvas || typeof canvas.captureStream !== "function" || typeof MediaRecorder === "undefined") {
      setStatus("WebM recording requires a 3D backdrop and MediaRecorder support");
      return;
    }
    state.recordedChunks = [];
    const stream = canvas.captureStream(30);
    const mime = MediaRecorder.isTypeSupported("video/webm;codecs=vp9") ? "video/webm;codecs=vp9" : "video/webm";
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6_000_000 });
    rec.ondataavailable = e => {
      if (e.data && e.data.size > 0) state.recordedChunks.push(e.data);
    };
    rec.onstop = () => {
      const blob = new Blob(state.recordedChunks, { type: mime });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `cl_perf_broadcast_${state.activePresetId}.webm`;
      a.click();
      URL.revokeObjectURL(a.href);
      setStatus("Saved WebM clip");
    };
    rec.start();
    state.recorder = rec;
    dom.btnRecord.textContent = "Stop Rec";
    setStatus("Recording 3D stage (30 fps)...");
    if (!state.playing) startPlayback();
  }

  function wireControls() {
    dom.presetSelect.addEventListener("change", () => {
      loadPreset(dom.presetSelect.value).catch(err => setStatus(err.message));
    });
    dom.btnLoadActiveScenario.addEventListener("click", () => {
      loadFromActiveSegmentGui().catch(err => setStatus(err.message));
    });
    dom.addGpxInput.addEventListener("change", async () => {
      const files = [...dom.addGpxInput.files];
      if (!files.length) return;
      try {
        await addUploadedGpxFiles(files);
      } catch (err) {
        setStatus(err.message);
      } finally {
        dom.addGpxInput.value = "";
      }
    });
    dom.btnPlayPause.addEventListener("click", () => {
      if (state.playing) stopPlayback();
      else startPlayback();
    });
    dom.speedSelect.addEventListener("change", () => {
      state.speed = Number(dom.speedSelect.value) || 4;
    });
    dom.btnResetCam.addEventListener("click", () => {
      if (dom.chkFollowRider) dom.chkFollowRider.checked = false;
      if (state.viewport) {
        state.viewport.setFollowCamera({ enabled: false });
        state.viewport.setNorthUpOblique();
      }
    });
    if (dom.chkFollowRider) {
      dom.chkFollowRider.addEventListener("change", updateFrame);
    }
    if (dom.followModeSelect) {
      dom.followModeSelect.addEventListener("change", updateFrame);
    }
    if (dom.followZoomSlider) {
      dom.followZoomSlider.addEventListener("input", () => {
        updateFollowZoomReadout(Number(dom.followZoomSlider.value));
        updateFrame();
      });
    }
    const setFollowPreset = frac => {
      if (!state.viewport || !dom.followZoomSlider) return;
      const { minDist, maxDist } = state.viewport.getFollowDistanceBounds();
      const target = Math.round(minDist + (maxDist - minDist) * frac);
      dom.followZoomSlider.value = String(target);
      if (dom.chkFollowRider) dom.chkFollowRider.checked = true;
      updateFollowZoomReadout(target, minDist, maxDist);
      updateFrame();
    };
    if (dom.btnZoomTight) dom.btnZoomTight.addEventListener("click", () => setFollowPreset(0.08));
    if (dom.btnZoomMed) dom.btnZoomMed.addEventListener("click", () => setFollowPreset(0.32));
    if (dom.btnZoomWide) dom.btnZoomWide.addEventListener("click", () => setFollowPreset(0.72));
    dom.timeScrubber.addEventListener("input", () => {
      const frac = Number(dom.timeScrubber.value) / 1000;
      state.currentTimeS = frac * state.maxTimeS;
      updateFrame();
    });
    [dom.chkHeader, dom.chkWind, dom.chkLowerThird, dom.chkProfile, dom.chkWind3d, dom.chkSafeGuides]
      .forEach(el => el.addEventListener("change", applyLayerVisibility));

    dom.backdropSelect.addEventListener("change", () => applyBackdrop(dom.backdropSelect.value));
    dom.accentSelect.addEventListener("change", () => {
      document.documentElement.style.setProperty("--accent", dom.accentSelect.value);
    });
    dom.eventTitleInput.addEventListener("input", () => {
      dom.gfxEventTitle.textContent = dom.eventTitleInput.value;
    });
    dom.motoGapInput.addEventListener("input", updateFrame);

    dom.btnCopyObsUrl.addEventListener("click", async () => {
      const url = buildObsUrl();
      try {
        await navigator.clipboard.writeText(url);
        setStatus("Copied OBS Browser Source URL");
      } catch (_) {
        window.prompt("OBS Browser Source URL (1920x1080):", url);
      }
    });
    dom.btnSnapshot.addEventListener("click", () => {
      const canvas = dom.stage3dHost.querySelector("canvas");
      if (!canvas) {
        setStatus("Switch to a 3D backdrop to export a PNG snapshot");
        return;
      }
      const a = document.createElement("a");
      a.href = canvas.toDataURL("image/png");
      a.download = `cl_perf_stage_${state.activePresetId}.png`;
      a.click();
      setStatus("Saved PNG snapshot");
    });
    dom.btnRecord.addEventListener("click", toggleRecording);

    window.addEventListener("keydown", e => {
      if (e.target && ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
      if (e.code === "Space") {
        e.preventDefault();
        if (state.playing) stopPlayback();
        else startPlayback();
      } else if (e.key.toLowerCase() === "w" && state.viewport) {
        const active = state.viewport.toggleWind();
        dom.chkWind3d.checked = active;
      } else if (e.key.toLowerCase() === "f" && dom.chkFollowRider) {
        dom.chkFollowRider.checked = !dom.chkFollowRider.checked;
        updateFrame();
      } else if (e.key.toLowerCase() === "n" && state.viewport) {
        if (dom.chkFollowRider) dom.chkFollowRider.checked = false;
        state.viewport.setFollowCamera({ enabled: false });
        state.viewport.setNorthUpOblique();
      }
    });
  }

  async function init() {
    const params = new URLSearchParams(window.location.search);
    if (params.get("obs") === "1") {
      document.body.classList.add("obs-mode");
    }
    if (params.get("accent")) {
      document.documentElement.style.setProperty("--accent", params.get("accent"));
      dom.accentSelect.value = params.get("accent");
    }
    if (params.get("speed")) {
      state.speed = Number(params.get("speed")) || 4;
      dom.speedSelect.value = String(state.speed);
    }

    init3dViewport();
    wireControls();

    const bgParam = params.get("bg") || (params.get("obs") === "1" ? "transparent" : "3d-sat");
    dom.backdropSelect.value = bgParam;
    applyBackdrop(bgParam);
    applyLayerVisibility();

    const preset = params.get("preset") || "la-redoute";
    dom.presetSelect.value = preset;
    try {
      await loadPreset(preset);
      if (params.get("moto") !== null) {
        dom.motoGapInput.value = params.get("moto");
      }
      if (params.get("follow") !== null && dom.chkFollowRider) {
        dom.chkFollowRider.checked = params.get("follow") === "1";
      }
      if (params.get("fmode") && dom.followModeSelect) {
        dom.followModeSelect.value = params.get("fmode");
      }
      if (params.get("zoom") && dom.followZoomSlider) {
        dom.followZoomSlider.value = params.get("zoom");
        updateFollowZoomReadout(Number(params.get("zoom")));
      }
      updateFrame();
      if (params.get("autoplay") === "1") {
        startPlayback();
      }
    } catch (err) {
      setStatus(err.message);
    }
  }

  init();
})();
