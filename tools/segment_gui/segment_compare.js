/* Multi-GPX comparison (standardised 60 kg), spatial/temporal sync, and 1x-16x 2D/3D playback. */
(() => {
  "use strict";

  const TRACK_COLORS = ["#5f96ff", "#57b883", "#d8a84a", "#d06f61", "#b383ff", "#52c7d8", "#f778ba", "#e3b341"];
  const STANDARD_MASS_KG = 60.0;

  const cmp = {
    tracks: [],
    referenceIndex: 0,
    syncMode: "spatial", // "spatial" | "temporal"
    syncOrigin: "common", // "common" | segment index string ("0", "1", ...)
    scrubMode: "time", // "time" | "location"
    playing: false,
    speed: 4,
    currentTimeS: 0,
    currentDistanceM: 0,
    maxTimeS: 0,
    commonStartDistOnRef: 0,
    commonEndDistOnRef: 0,
    rafId: null,
    lastFrameMs: 0,
    nextId: 1,
  };

  const dom = {
    addGpxFile: document.getElementById("addGpxFile"),
    tracksSection: document.getElementById("tracksSection"),
    trackList: document.getElementById("trackList"),
    comparisonSection: document.getElementById("comparisonSection"),
    comparisonTitle: document.getElementById("comparisonTitle"),
    comparisonNote: document.getElementById("comparisonNote"),
    comparisonTableBody: document.getElementById("comparisonTableBody"),
    playbackBar: document.getElementById("playbackBar"),
    btnPlayPause: document.getElementById("btnPlayPause"),
    playbackSpeed: document.getElementById("playbackSpeed"),
    syncMode: document.getElementById("syncMode"),
    syncOrigin: document.getElementById("syncOrigin"),
    syncOriginWrap: document.getElementById("syncOriginWrap"),
    scrubMode: document.getElementById("scrubMode"),
    playbackScrubber: document.getElementById("playbackScrubber"),
    playbackReadout: document.getElementById("playbackReadout"),
    playbackGaps: document.getElementById("playbackGaps"),
  };

  function buildTrackRecord(hydratedPayload, explicitName, colorIndex) {
    const route = routeFromHydratedPayload(hydratedPayload);
    const pts = route.points;
    let firstValidMs = null;
    const utcMs = new Float64Array(pts.length);
    const relTimeS = new Float64Array(pts.length);
    for (let i = 0; i < pts.length; i++) {
      const t = pts[i].time ? pts[i].time.getTime() : NaN;
      utcMs[i] = t;
      if (Number.isFinite(t) && firstValidMs === null) firstValidMs = t;
    }
    const hasTimestamps = firstValidMs !== null && route.durationS !== null && route.durationS > 0;
    for (let i = 0; i < pts.length; i++) {
      relTimeS[i] = hasTimestamps && Number.isFinite(utcMs[i]) ? (utcMs[i] - firstValidMs) / 1000 : NaN;
    }
    return {
      id: cmp.nextId++,
      name: explicitName || route.name || `Rider ${cmp.nextId}`,
      color: TRACK_COLORS[colorIndex % TRACK_COLORS.length],
      visible: true,
      hydrated: hydratedPayload,
      route,
      utcMs,
      relTimeS,
      firstValidMs,
      lastValidMs: hasTimestamps ? firstValidMs + route.durationS * 1000 : null,
      hasTimestamps,
      spatialStartDistM: 0,
      spatialEndDistM: route.distanceM,
      spatialStartTimeS: 0,
      startMatchDeltaM: 0,
      cropRange: null,
      drafting: {
        motoGapFallback: "",
        segments: [{ start: 0, end: route.distanceM, type: "solo", draftDistanceM: null }],
      },
    };
  }

  function updateSegmentsHeading() {
    if (!els.segmentsHeading) return;
    const ref = cmp.tracks[cmp.referenceIndex];
    els.segmentsHeading.textContent =
      cmp.tracks.length > 1 && ref ? `Segments — ${ref.name}` : "Segments";
  }

  function saveActiveTrackDrafting() {
    const ref = cmp.tracks[cmp.referenceIndex];
    if (!ref || !state.segments) return;
    ref.drafting = {
      motoGapFallback: els.motoGapFallback ? els.motoGapFallback.value.trim() : "",
      segments: state.segments.map(seg => ({ ...seg })),
    };
    ref.cropRange = state.cropRange ? { ...state.cropRange } : null;
  }

  function restoreTrackState(track) {
    loadRoute(track.hydrated);
    if (track.cropRange) {
      try {
        state.route = sliceRoute(state.fullRoute, track.cropRange.startDistM, track.cropRange.endDistM);
        state.cropRange = { ...track.cropRange };
        track.route = state.route;
        updateCropBanner();
        if (state.route3d.viewport) {
          state.route3d.viewport.setRoute(state.route.points, { resetCamera: true });
        }
      } catch (_) {
        track.cropRange = null;
      }
    }
    if (track.drafting && track.drafting.segments && track.drafting.segments.length) {
      state.segments = track.drafting.segments.map(seg => ({ ...seg }));
    }
    if (els.motoGapFallback) {
      els.motoGapFallback.value = track.drafting ? (track.drafting.motoGapFallback || "") : "";
    }
    updateSegmentsHeading();
  }

  const DEG_TO_M = 111319.49079327358;

  function projectPointOntoRoute(route, targetLat, targetLon, minDistM = 0) {
    const pts = route.points;
    const n = pts.length;
    if (n === 0) return { distanceM: 0, matchDeltaM: Infinity };
    if (n === 1) {
      return {
        distanceM: pts[0].distance,
        matchDeltaM: haversine(targetLat, targetLon, pts[0].lat, pts[0].lon),
      };
    }

    const cosLat = Math.cos((targetLat * Math.PI) / 180);
    let bestDist = pts[0].distance;
    let bestDelta = Infinity;

    for (let i = 0; i < n - 1; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      if (p1.distance < minDistM) continue;

      const x0 = (p0.lon - targetLon) * DEG_TO_M * cosLat;
      const y0 = (p0.lat - targetLat) * DEG_TO_M;
      const x1 = (p1.lon - targetLon) * DEG_TO_M * cosLat;
      const y1 = (p1.lat - targetLat) * DEG_TO_M;
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len2 = dx * dx + dy * dy;

      let u = len2 > 1e-9 ? -(x0 * dx + y0 * dy) / len2 : 0;
      if (u < 0) u = 0;
      else if (u > 1) u = 1;

      const segDist = p1.distance - p0.distance;
      let distM = p0.distance + u * segDist;
      if (distM < minDistM && segDist > 1e-6) {
        u = Math.max(0, Math.min(1, (minDistM - p0.distance) / segDist));
        distM = p0.distance + u * segDist;
      }

      const cx = x0 + u * dx;
      const cy = y0 + u * dy;
      const delta = Math.hypot(cx, cy);
      if (delta < bestDelta) {
        bestDelta = delta;
        bestDist = distM;
      }
    }

    return { distanceM: bestDist, matchDeltaM: bestDelta };
  }

  function nearestPointDistance(route, targetLat, targetLon, minDistM = 0) {
    return projectPointOntoRoute(route, targetLat, targetLon, minDistM);
  }

  function interpolateTrackAtDistance(track, distM) {
    const pts = track.route.points;
    const n = pts.length;
    if (n === 0) return null;
    const d = Math.max(0, Math.min(track.route.distanceM, distM));
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].distance <= d) lo = mid;
      else hi = mid;
    }
    const span = pts[hi].distance - pts[lo].distance;
    const t = span > 1e-6 ? (d - pts[lo].distance) / span : 0;
    const p0 = pts[lo];
    const p1 = pts[hi];
    const ele = p0.ele !== null && p1.ele !== null ? p0.ele + t * (p1.ele - p0.ele) : p0.ele;
    const relT =
      Number.isFinite(track.relTimeS[lo]) && Number.isFinite(track.relTimeS[hi])
        ? track.relTimeS[lo] + t * (track.relTimeS[hi] - track.relTimeS[lo])
        : null;
    const utc =
      Number.isFinite(track.utcMs[lo]) && Number.isFinite(track.utcMs[hi])
        ? track.utcMs[lo] + t * (track.utcMs[hi] - track.utcMs[lo])
        : null;
    return {
      distanceM: d,
      lat: p0.lat + t * (p1.lat - p0.lat),
      lon: p0.lon + t * (p1.lon - p0.lon),
      ele,
      relTimeS: relT,
      utcMs: utc,
    };
  }

  function interpolateTrackAtRelTime(track, targetRelS) {
    if (!track.hasTimestamps) return null;
    const pts = track.route.points;
    const rel = track.relTimeS;
    const n = pts.length;
    if (n === 0) return null;
    const clamped = Math.max(rel[0], Math.min(rel[n - 1], targetRelS));
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (rel[mid] <= clamped) lo = mid;
      else hi = mid;
    }
    const span = rel[hi] - rel[lo];
    const t = span > 1e-6 ? (clamped - rel[lo]) / span : 0;
    const p0 = pts[lo];
    const p1 = pts[hi];
    return {
      distanceM: p0.distance + t * (p1.distance - p0.distance),
      lat: p0.lat + t * (p1.lat - p0.lat),
      lon: p0.lon + t * (p1.lon - p0.lon),
      ele: p0.ele !== null && p1.ele !== null ? p0.ele + t * (p1.ele - p0.ele) : p0.ele,
      relTimeS: clamped,
      status: targetRelS < rel[0] ? "waiting" : targetRelS > rel[n - 1] ? "finished" : "active",
    };
  }

  function syncOriginOptions() {
    if (!dom.syncOrigin) return;
    const prev = cmp.syncOrigin;
    dom.syncOrigin.innerHTML = "";
    const optCommon = document.createElement("option");
    optCommon.value = "common";
    optCommon.textContent = "Common Start";
    dom.syncOrigin.appendChild(optCommon);

    if (state.segments && state.segments.length > 1) {
      state.segments.forEach((seg, i) => {
        const opt = document.createElement("option");
        opt.value = String(i);
        opt.textContent = `Seg ${i + 1} (${(seg.start / 1000).toFixed(2)} km)`;
        dom.syncOrigin.appendChild(opt);
      });
    }

    const validValues = new Set([...dom.syncOrigin.options].map(o => o.value));
    cmp.syncOrigin = validValues.has(prev) ? prev : "common";
    dom.syncOrigin.value = cmp.syncOrigin;
    const isMulti = cmp.tracks.length > 1;
    if (dom.syncMode && dom.syncMode.parentElement) {
      dom.syncMode.parentElement.style.display = isMulti ? "" : "none";
    }
    if (dom.syncOriginWrap) {
      dom.syncOriginWrap.style.display = isMulti && cmp.syncMode === "spatial" ? "" : "none";
    }
    if (dom.btnPlayPause) {
      const anyTimed = cmp.tracks.some(t => t.hasTimestamps);
      dom.btnPlayPause.disabled = !anyTimed;
      dom.btnPlayPause.title = anyTimed ? "Play / Pause (Space)" : "Playback requires GPX timestamps";
    }
  }

  function computeAlignments() {
    const ref = cmp.tracks[cmp.referenceIndex];
    if (!ref || !ref.route.points.length) return;
    syncOriginOptions();

    const refStartPt = ref.route.points[0];
    const refEndPt = ref.route.points[ref.route.points.length - 1];
    let commonStartOnRef = 0;
    let commonEndOnRef = ref.route.distanceM;

    // Find true overlapping spatial start/end on the reference track so no rider starts ahead/behind
    for (let i = 0; i < cmp.tracks.length; i++) {
      if (i === cmp.referenceIndex) continue;
      const tr = cmp.tracks[i];
      if (!tr.route.points.length) continue;

      const trStartPt = tr.route.points[0];
      const trStartOnRef = projectPointOntoRoute(ref.route, trStartPt.lat, trStartPt.lon, 0);
      const refStartOnTr = projectPointOntoRoute(tr.route, refStartPt.lat, refStartPt.lon, 0);
      if (
        trStartOnRef.matchDeltaM <= 50 &&
        trStartOnRef.distanceM > commonStartOnRef &&
        refStartOnTr.matchDeltaM > trStartOnRef.matchDeltaM + 2
      ) {
        commonStartOnRef = trStartOnRef.distanceM;
      }

      const trEndPt = tr.route.points[tr.route.points.length - 1];
      const trEndOnRef = projectPointOntoRoute(ref.route, trEndPt.lat, trEndPt.lon, commonStartOnRef);
      const refEndOnTr = projectPointOntoRoute(tr.route, refEndPt.lat, refEndPt.lon, 0);
      if (
        trEndOnRef.matchDeltaM <= 50 &&
        trEndOnRef.distanceM < commonEndOnRef &&
        refEndOnTr.matchDeltaM > trEndOnRef.matchDeltaM + 2
      ) {
        commonEndOnRef = trEndOnRef.distanceM;
      }
    }

    if (commonEndOnRef <= commonStartOnRef + 1) {
      commonStartOnRef = 0;
      commonEndOnRef = ref.route.distanceM;
    }
    cmp.commonStartDistOnRef = commonStartOnRef;
    cmp.commonEndDistOnRef = commonEndOnRef;

    // Allow syncing playback origin to a user-selected segment start
    let originDistOnRef = commonStartOnRef;
    if (cmp.syncOrigin !== "common" && state.segments && state.segments.length > 1) {
      const segIdx = Number(cmp.syncOrigin);
      if (Number.isInteger(segIdx) && state.segments[segIdx]) {
        originDistOnRef = Math.max(commonStartOnRef, state.segments[segIdx].start);
      }
    }

    const originPt = interpolateTrackAtDistance(ref, originDistOnRef) || refStartPt;
    const endPt = interpolateTrackAtDistance(ref, commonEndOnRef) || refEndPt;

    let maxDur = 0;
    for (let i = 0; i < cmp.tracks.length; i++) {
      const tr = cmp.tracks[i];
      if (i === cmp.referenceIndex) {
        tr.spatialStartDistM = originDistOnRef;
        tr.spatialEndDistM = commonEndOnRef;
        tr.startMatchDeltaM = 0;
      } else {
        const matchStart = projectPointOntoRoute(tr.route, originPt.lat, originPt.lon, 0);
        const matchEnd = projectPointOntoRoute(tr.route, endPt.lat, endPt.lon, matchStart.distanceM);
        tr.spatialStartDistM = matchStart.distanceM;
        tr.spatialEndDistM = Math.max(matchStart.distanceM, matchEnd.distanceM);
        tr.startMatchDeltaM = matchStart.matchDeltaM;
      }
      const startSample = interpolateTrackAtDistance(tr, tr.spatialStartDistM);
      const endSample = interpolateTrackAtDistance(tr, tr.spatialEndDistM);
      tr.spatialStartTimeS = startSample && startSample.relTimeS !== null ? startSample.relTimeS : 0;
      if (tr.hasTimestamps) {
        const endRelS = endSample && endSample.relTimeS !== null ? endSample.relTimeS : tr.route.durationS;
        const remaining = Math.max(0, endRelS - tr.spatialStartTimeS);
        if (remaining > maxDur) maxDur = remaining;
      }
    }
    cmp.maxTimeS = Math.max(maxDur, 0);
    cmp.currentTimeS = Math.min(cmp.currentTimeS, cmp.maxTimeS);
    const refSpanM = Math.max(0, ref.spatialEndDistM - ref.spatialStartDistM);
    cmp.currentDistanceM = Math.min(cmp.currentDistanceM, refSpanM);
  }

  function timestampsOverlap() {
    const timed = cmp.tracks.filter(t => t.hasTimestamps);
    if (timed.length < 2) return true;
    const latestStart = Math.max(...timed.map(t => t.firstValidMs));
    const earliestEnd = Math.min(...timed.map(t => t.lastValidMs));
    return latestStart <= earliestEnd;
  }

  function trackAirDensity(track) {
    const samples = track.route.weather && track.route.weather.samples;
    if (samples && samples.length > 0) {
      const s = samples[Math.floor(samples.length / 2)];
      if (s && s.surface_pressure_hpa && s.temperature_c !== undefined && s.relative_humidity_pct !== undefined) {
        return moistAirDensity(Number(s.surface_pressure_hpa), Number(s.temperature_c), Number(s.relative_humidity_pct));
      }
    }
    const p = readNumber(els.pressure);
    const t = readNumber(els.temperature);
    const h = readNumber(els.humidity);
    if (Number.isFinite(p) && Number.isFinite(t) && Number.isFinite(h)) {
      return moistAirDensity(p, t, h);
    }
    return 1.225;
  }

  function computeTrackSliceMetrics(track, startDistM, endDistM) {
    const distM = endDistM - startDistM;
    if (distM <= 1) return null;
    const s0 = interpolateTrackAtDistance(track, startDistM);
    const s1 = interpolateTrackAtDistance(track, endDistM);
    if (!s0 || !s1) return null;
    const elapsedS =
      s0.relTimeS !== null && s1.relTimeS !== null && s1.relTimeS > s0.relTimeS
        ? s1.relTimeS - s0.relTimeS
        : null;

    let ascentM = 0;
    let eleSum = 0;
    let eleCount = 0;
    const pts = track.route.points;
    let prevEle = s0.ele;
    if (prevEle !== null) {
      eleSum += prevEle;
      eleCount += 1;
    }
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.distance <= startDistM || p.distance >= endDistM || p.ele === null) continue;
      if (prevEle !== null && p.ele > prevEle) ascentM += p.ele - prevEle;
      prevEle = p.ele;
      eleSum += p.ele;
      eleCount += 1;
    }
    if (s1.ele !== null) {
      if (prevEle !== null && s1.ele > prevEle) ascentM += s1.ele - prevEle;
      eleSum += s1.ele;
      eleCount += 1;
    }

    const avgAltM = eleCount > 0 ? eleSum / eleCount : track.route.avgAltitudeM || 0;
    const speedKmh = elapsedS ? (distM / elapsedS) * 3.6 : null;
    const vam = elapsedS ? ascentM / (elapsedS / 3600) : null;

    let wkg60 = null;
    let aslpWkg60 = null;
    if (elapsedS && elapsedS > 0) {
      const segList = track.drafting && track.drafting.segments ? track.drafting.segments : null;
      const motoFallback = track.drafting ? track.drafting.motoGapFallback : null;
      const evalRes = evaluateTrackSliceStandard60(track.route, segList, motoFallback, startDistM, endDistM);
      if (evalRes) {
        wkg60 = evalRes.wkg60;
        aslpWkg60 = evalRes.aslpWkg60;
      }
    }

    return { distM, elapsedS, ascentM, avgAltM, speedKmh, vam, wkg60, aslpWkg60 };
  }

  function renderTrackList() {
    if (!dom.tracksSection || !dom.trackList) return;
    const multi = cmp.tracks.length > 1;
    dom.tracksSection.classList.toggle("hidden", !multi);
    if (!multi) return;

    dom.trackList.innerHTML = "";
    cmp.tracks.forEach((tr, idx) => {
      const row = document.createElement("div");
      row.className = `track-row${idx === cmp.referenceIndex ? " is-ref" : ""}`;

      const swatch = document.createElement("div");
      swatch.className = "track-swatch";
      swatch.style.background = tr.color;

      const vis = document.createElement("input");
      vis.type = "checkbox";
      vis.checked = tr.visible;
      vis.title = "Show/hide rider marker";
      vis.addEventListener("change", () => {
        tr.visible = vis.checked;
        updatePlaybackVisuals();
      });

      const nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.className = "track-name-input";
      nameInput.value = tr.name;
      nameInput.addEventListener("change", () => {
        tr.name = nameInput.value.trim() || tr.name;
        if (idx === cmp.referenceIndex) updateSegmentsHeading();
        renderComparisonTable();
        updatePlaybackVisuals();
      });

      const refLabel = document.createElement("label");
      refLabel.className = "track-ref-label";
      const refRadio = document.createElement("input");
      refRadio.type = "radio";
      refRadio.name = "referenceTrack";
      refRadio.checked = idx === cmp.referenceIndex;
      refRadio.addEventListener("change", () => setReferenceIndex(idx));
      refLabel.append(refRadio, document.createTextNode("Ref"));

      const removeBtn = document.createElement("button");
      removeBtn.textContent = "×";
      removeBtn.title = "Remove track";
      removeBtn.addEventListener("click", () => removeTrack(idx));

      row.append(swatch, vis, nameInput, refLabel, removeBtn);
      dom.trackList.appendChild(row);
    });
  }

  function renderComparisonTable() {
    if (!dom.comparisonSection || !dom.comparisonTableBody) return;
    const multi = cmp.tracks.length > 1;
    dom.comparisonSection.classList.toggle("hidden", !multi);
    if (!multi) return;

    const ref = cmp.tracks[cmp.referenceIndex];
    dom.comparisonTitle.textContent = `Comparison vs ${ref.name} (60 kg Standardised)`;
    const notes = [];
    if (cmp.syncMode === "temporal" && !timestampsOverlap()) {
      notes.push("Tracks have non-overlapping dates — switch Sync to Spatial for side-by-side playback.");
    }
    const maxDelta = Math.max(...cmp.tracks.map(t => t.startMatchDeltaM || 0));
    if (maxDelta > 50) {
      notes.push(`Start location match offset up to ${maxDelta.toFixed(0)} m.`);
    }
    const untimedCount = cmp.tracks.filter(t => !t.hasTimestamps).length;
    if (untimedCount > 0) {
      notes.push(`${untimedCount} untimed GPX (no speed/playback).`);
    }
    dom.comparisonNote.textContent = notes.join(" ");

    const hasTrimmedCommon =
      cmp.commonStartDistOnRef > 5 || cmp.commonEndDistOnRef < ref.route.distanceM - 5;
    const sections = [
      {
        label: hasTrimmedCommon ? "Common Overlap" : "Full Route",
        startM: cmp.commonStartDistOnRef,
        endM: cmp.commonEndDistOnRef,
      },
      ...(state.segments.length > 1
        ? state.segments.map((s, i) => ({ label: `Seg ${i + 1}`, startM: s.start, endM: s.end }))
        : []),
    ];

    dom.comparisonTableBody.innerHTML = "";
    for (const sec of sections) {
      const refStartPt = interpolateTrackAtDistance(ref, sec.startM);
      const refEndPt = interpolateTrackAtDistance(ref, sec.endM);
      if (!refStartPt || !refEndPt) continue;

      const refMetrics = computeTrackSliceMetrics(ref, sec.startM, sec.endM);
      cmp.tracks.forEach((tr, idx) => {
        let m;
        if (idx === cmp.referenceIndex) {
          m = refMetrics;
        } else {
          const mStart = nearestPointDistance(tr.route, refStartPt.lat, refStartPt.lon, 0);
          const mEnd = nearestPointDistance(tr.route, refEndPt.lat, refEndPt.lon, mStart.distanceM);
          m = mEnd.distanceM > mStart.distanceM ? computeTrackSliceMetrics(tr, mStart.distanceM, mEnd.distanceM) : null;
        }

        const row = document.createElement("tr");
        if (idx === cmp.referenceIndex) row.classList.add("is-ref");
        if (idx === 0) row.classList.add("section-start");

        const gapText =
          idx === cmp.referenceIndex
            ? "Ref"
            : m && m.elapsedS !== null && refMetrics && refMetrics.elapsedS !== null
              ? `${m.elapsedS - refMetrics.elapsedS >= 0 ? "+" : ""}${(m.elapsedS - refMetrics.elapsedS).toFixed(1)} s`
              : "--";

        const cells = [
          idx === 0 ? `${sec.label} (${((sec.endM - sec.startM) / 1000).toFixed(2)} km)` : "",
          `<span class="gap-dot" style="display:inline-block;background:${tr.color};margin-right:6px;"></span>${escapeHtml(tr.name)}`,
          m && m.elapsedS !== null ? formatTime(m.elapsedS) : "--",
          gapText,
          m && m.wkg60 !== null ? m.wkg60.toFixed(2) : "--",
          m && m.aslpWkg60 !== null ? m.aslpWkg60.toFixed(2) : "--",
          m && m.vam !== null ? `${m.vam.toFixed(0)} m/h` : "--",
          m && m.speedKmh !== null ? `${m.speedKmh.toFixed(1)} km/h` : "--",
        ];
        cells.forEach((html, ci) => {
          const td = document.createElement("td");
          if (ci === 1) td.innerHTML = html;
          else td.textContent = html;
          row.appendChild(td);
        });
        dom.comparisonTableBody.appendChild(row);
      });
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function riderSampleAtPlayback(track, ref) {
    if (cmp.scrubMode === "location" && (!ref.hasTimestamps || !track.hasTimestamps)) {
      const targetDist = track.spatialStartDistM + cmp.currentDistanceM;
      const s = interpolateTrackAtDistance(track, targetDist);
      return s ? { ...s, status: targetDist > track.route.distanceM ? "finished" : "active" } : null;
    }
    if (!track.hasTimestamps) {
      const s = interpolateTrackAtDistance(track, track.spatialStartDistM);
      return s ? { ...s, status: "untimed" } : null;
    }
    if (cmp.syncMode === "temporal" && ref.hasTimestamps) {
      const targetUtc = ref.firstValidMs + cmp.currentTimeS * 1000;
      const relS = (targetUtc - track.firstValidMs) / 1000;
      return interpolateTrackAtRelTime(track, relS);
    }
    // Spatial sync: all riders start at t = 0 at the reference start location
    return interpolateTrackAtRelTime(track, track.spatialStartTimeS + cmp.currentTimeS);
  }

  function updatePlaybackVisuals() {
    const ref = cmp.tracks[cmp.referenceIndex];
    if (!ref) return;

    const samples = cmp.tracks.map(tr => ({
      track: tr,
      sample: riderSampleAtPlayback(tr, ref),
    }));
    const refSample = samples[cmp.referenceIndex]?.sample;
    const refSpanM = Math.max(0, ref.spatialEndDistM - ref.spatialStartDistM);
    const refProgressM = refSample
      ? Math.max(0, refSample.distanceM - ref.spatialStartDistM)
      : cmp.currentDistanceM;
    const refDistM = refSample ? refSample.distanceM : ref.spatialStartDistM + cmp.currentDistanceM;

    // Update scrubber & readout
    if (cmp.scrubMode === "time") {
      const frac = cmp.maxTimeS > 0 ? cmp.currentTimeS / cmp.maxTimeS : 0;
      dom.playbackScrubber.value = String(Math.round(Math.max(0, Math.min(1, frac)) * 1000));
    } else {
      const frac = refSpanM > 0 ? refProgressM / refSpanM : 0;
      dom.playbackScrubber.value = String(Math.round(Math.max(0, Math.min(1, frac)) * 1000));
    }
    dom.playbackReadout.textContent = `${formatTime(cmp.currentTimeS)} / ${(refProgressM / 1000).toFixed(2)} km`;
    if (window.SegmentTelemetry && typeof window.SegmentTelemetry.onPlaybackUpdate === "function") {
      window.SegmentTelemetry.onPlaybackUpdate(refDistM);
    }

    // Live gap pills
    dom.playbackGaps.innerHTML = "";
    if (cmp.tracks.length > 1) {
      samples.forEach(({ track, sample }, idx) => {
        if (!track.visible || !sample) return;
        const pill = document.createElement("span");
        pill.className = `gap-pill${idx === cmp.referenceIndex ? " ref" : ""}`;
        let deltaStr = "Ref";
        if (idx !== cmp.referenceIndex) {
          const trackProgressM = sample.distanceM - track.spatialStartDistM;
          const distGapM = trackProgressM - refProgressM;
          if (sample.status === "waiting") deltaStr = "Not started";
          else if (sample.status === "finished") deltaStr = "Finished";
          else if (sample.status === "untimed") deltaStr = "Untimed";
          else deltaStr = `${distGapM >= 0 ? "+" : ""}${distGapM.toFixed(0)} m`;
        }
        pill.innerHTML = `<span class="gap-dot" style="background:${track.color}"></span>${escapeHtml(track.name)}: ${deltaStr}`;
        dom.playbackGaps.appendChild(pill);
      });
    }

    // 2D SVG fast marker layer (zero full SVG rebuild!)
    const layer = document.getElementById("playbackLayer");
    const meta = state.chartMeta;
    if (layer && meta && meta.distanceM > 0) {
      const ns = "http://www.w3.org/2000/svg";
      layer.innerHTML = "";
      const xOf = d => meta.pad.left + (Math.max(0, Math.min(meta.distanceM, d)) / meta.distanceM) * meta.plotW;
      const eleSpan = Math.max(1, meta.maxEle - meta.minEle);
      const yOf = e => meta.pad.top + meta.plotH - ((e - meta.minEle) / eleSpan) * meta.plotH;

      const guide = document.createElementNS(ns, "line");
      guide.setAttribute("x1", xOf(refDistM));
      guide.setAttribute("x2", xOf(refDistM));
      guide.setAttribute("y1", meta.pad.top);
      guide.setAttribute("y2", meta.height - meta.pad.bottom);
      guide.setAttribute("stroke", "rgba(237, 242, 247, 0.35)");
      guide.setAttribute("stroke-dasharray", "4 4");
      layer.appendChild(guide);

      samples.forEach(({ track, sample }, idx) => {
        if (!track.visible || !sample || sample.ele === null) return;
        const projDist =
          idx === cmp.referenceIndex
            ? sample.distanceM
            : ref.spatialStartDistM + (sample.distanceM - track.spatialStartDistM);
        const circle = document.createElementNS(ns, "circle");
        circle.setAttribute("cx", xOf(projDist));
        circle.setAttribute("cy", yOf(sample.ele));
        circle.setAttribute("r", idx === cmp.referenceIndex ? "6.5" : "5.5");
        circle.setAttribute("fill", track.color);
        circle.setAttribute("stroke", "#0f1419");
        circle.setAttribute("stroke-width", "1.8");
        layer.appendChild(circle);
      });
    }

    // 3D fast marker layer
    if (state.route3d.viewport && typeof state.route3d.viewport.setRiderMarkers === "function") {
      const markers = samples
        .filter(({ track, sample }) => track.visible && sample)
        .map(({ track, sample }, idx) => ({
          id: track.id,
          label: track.name,
          color: track.color,
          lat: sample.lat,
          lon: sample.lon,
          ele: sample.ele,
          isReference: idx === cmp.referenceIndex,
          visible: track.visible,
        }));
      state.route3d.viewport.setRiderMarkers(markers);
    }
  }

  function stopPlayback() {
    cmp.playing = false;
    if (cmp.rafId !== null) {
      cancelAnimationFrame(cmp.rafId);
      cmp.rafId = null;
    }
    if (dom.btnPlayPause) dom.btnPlayPause.textContent = "Play";
  }

  function startPlayback() {
    const ref = cmp.tracks[cmp.referenceIndex];
    if (!ref || cmp.maxTimeS <= 0) {
      showError("Playback requires GPX timestamps.");
      return;
    }
    if (cmp.currentTimeS >= cmp.maxTimeS) {
      cmp.currentTimeS = 0;
    }
    cmp.playing = true;
    cmp.lastFrameMs = performance.now();
    if (dom.btnPlayPause) dom.btnPlayPause.textContent = "Pause";

    function tick(now) {
      if (!cmp.playing) return;
      const dtS = Math.min(0.1, (now - cmp.lastFrameMs) / 1000);
      cmp.lastFrameMs = now;
      cmp.currentTimeS = Math.min(cmp.maxTimeS, cmp.currentTimeS + dtS * cmp.speed);
      const refTrack = cmp.tracks[cmp.referenceIndex];
      const refSample = riderSampleAtPlayback(refTrack, refTrack);
      if (refSample) cmp.currentDistanceM = Math.max(0, refSample.distanceM - refTrack.spatialStartDistM);
      updatePlaybackVisuals();
      if (cmp.currentTimeS >= cmp.maxTimeS) {
        stopPlayback();
        return;
      }
      cmp.rafId = requestAnimationFrame(tick);
    }
    cmp.rafId = requestAnimationFrame(tick);
  }

  function setReferenceIndex(idx) {
    if (idx < 0 || idx >= cmp.tracks.length || idx === cmp.referenceIndex) return;
    stopPlayback();
    saveActiveTrackDrafting();
    cmp.referenceIndex = idx;
    restoreTrackState(cmp.tracks[idx]);
    computeAlignments();
    if (window.SegmentTelemetry) {
      window.SegmentTelemetry.onRouteLoaded();
    }
    render();
  }

  function removeTrack(idx) {
    if (cmp.tracks.length <= 1) return;
    stopPlayback();
    saveActiveTrackDrafting();
    const removingRef = idx === cmp.referenceIndex;
    cmp.tracks.splice(idx, 1);
    if (cmp.referenceIndex >= cmp.tracks.length) {
      cmp.referenceIndex = 0;
    } else if (idx < cmp.referenceIndex) {
      cmp.referenceIndex -= 1;
    }
    if (removingRef) {
      restoreTrackState(cmp.tracks[cmp.referenceIndex]);
      if (window.SegmentTelemetry) {
        window.SegmentTelemetry.onRouteLoaded();
      }
    } else {
      updateSegmentsHeading();
    }
    computeAlignments();
    render();
  }

  async function loadFiles(files, { append = false } = {}) {
    stopPlayback();
    if (append) {
      saveActiveTrackDrafting();
    }
    const hydratedList = [];
    for (const file of files) {
      const text = await file.text();
      const hydrated = await hydrateRoute({ gpx_text: text, file_name: file.name });
      hydratedList.push({ hydrated, name: file.name.replace(/\.gpx(\.gz)?$/i, "") });
    }
    if (!append) {
      cmp.tracks = [];
      cmp.referenceIndex = 0;
    }
    hydratedList.forEach(({ hydrated, name }) => {
      cmp.tracks.push(buildTrackRecord(hydrated, name, cmp.tracks.length));
    });
    if (!append || !state.route) {
      restoreTrackState(cmp.tracks[cmp.referenceIndex]);
      if (window.SegmentTelemetry) {
        window.SegmentTelemetry.onRouteLoaded();
      }
    } else {
      updateSegmentsHeading();
    }
    computeAlignments();
    cmp.currentTimeS = 0;
    cmp.currentDistanceM = 0;
    render();
  }

  function setInitialTrack(hydrated) {
    stopPlayback();
    cmp.tracks = [buildTrackRecord(hydrated, hydrated.route?.name || "La Redoute", 0)];
    cmp.referenceIndex = 0;
    updateSegmentsHeading();
    computeAlignments();
    cmp.currentTimeS = 0;
    cmp.currentDistanceM = 0;
  }

  // Wire UI events
  if (dom.addGpxFile) {
    dom.addGpxFile.addEventListener("change", async () => {
      const files = [...dom.addGpxFile.files];
      if (!files.length) return;
      try {
        await loadFiles(files, { append: true });
      } catch (err) {
        showError(err.message);
      } finally {
        dom.addGpxFile.value = "";
      }
    });
  }

  if (dom.btnPlayPause) {
    dom.btnPlayPause.addEventListener("click", () => {
      if (cmp.playing) stopPlayback();
      else startPlayback();
    });
  }

  if (dom.playbackSpeed) {
    dom.playbackSpeed.addEventListener("change", () => {
      cmp.speed = Number(dom.playbackSpeed.value) || 4;
    });
  }

  if (dom.syncMode) {
    dom.syncMode.addEventListener("change", () => {
      cmp.syncMode = dom.syncMode.value;
      syncOriginOptions();
      renderComparisonTable();
      updatePlaybackVisuals();
    });
  }

  if (dom.syncOrigin) {
    dom.syncOrigin.addEventListener("change", () => {
      stopPlayback();
      cmp.syncOrigin = dom.syncOrigin.value;
      computeAlignments();
      cmp.currentTimeS = 0;
      cmp.currentDistanceM = 0;
      renderComparisonTable();
      updatePlaybackVisuals();
    });
  }

  if (dom.scrubMode) {
    dom.scrubMode.addEventListener("change", () => {
      cmp.scrubMode = dom.scrubMode.value;
      updatePlaybackVisuals();
    });
  }

  if (dom.playbackScrubber) {
    dom.playbackScrubber.addEventListener("input", () => {
      const ref = cmp.tracks[cmp.referenceIndex];
      if (!ref) return;
      const frac = Number(dom.playbackScrubber.value) / 1000;
      const refSpanM = Math.max(0, ref.spatialEndDistM - ref.spatialStartDistM);
      if (cmp.scrubMode === "time") {
        cmp.currentTimeS = frac * cmp.maxTimeS;
        const s = riderSampleAtPlayback(ref, ref);
        if (s) cmp.currentDistanceM = Math.max(0, s.distanceM - ref.spatialStartDistM);
      } else {
        cmp.currentDistanceM = frac * refSpanM;
        const s = interpolateTrackAtDistance(ref, ref.spatialStartDistM + cmp.currentDistanceM);
        if (s && s.relTimeS !== null) {
          cmp.currentTimeS = Math.max(0, s.relTimeS - ref.spatialStartTimeS);
        }
      }
      updatePlaybackVisuals();
    });
  }

  window.addEventListener("keydown", e => {
    if (e.code !== "Space") return;
    if (e.target && ["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(e.target.tagName)) return;
    if (!cmp.tracks.length) return;
    e.preventDefault();
    if (cmp.playing) stopPlayback();
    else startPlayback();
  });

  window.SegmentCompare = {
    setInitialTrack,
    loadFiles,
    updateReferenceRoute(newRoute) {
      const ref = cmp.tracks[cmp.referenceIndex];
      if (!ref || !newRoute) return;
      stopPlayback();
      const pts = newRoute.points;
      let firstValidMs = null;
      const utcMs = new Float64Array(pts.length);
      const relTimeS = new Float64Array(pts.length);
      for (let i = 0; i < pts.length; i++) {
        const t = pts[i].time ? pts[i].time.getTime() : NaN;
        utcMs[i] = t;
        if (Number.isFinite(t) && firstValidMs === null) firstValidMs = t;
      }
      const hasTimestamps = firstValidMs !== null && newRoute.durationS !== null && newRoute.durationS > 0;
      for (let i = 0; i < pts.length; i++) {
        relTimeS[i] = hasTimestamps && Number.isFinite(utcMs[i]) ? (utcMs[i] - firstValidMs) / 1000 : NaN;
      }
      ref.route = newRoute;
      ref.utcMs = utcMs;
      ref.relTimeS = relTimeS;
      ref.firstValidMs = firstValidMs;
      ref.lastValidMs = hasTimestamps ? firstValidMs + newRoute.durationS * 1000 : null;
      ref.hasTimestamps = hasTimestamps;
      ref.spatialStartDistM = 0;
      ref.spatialEndDistM = newRoute.distanceM;
      ref.spatialStartTimeS = 0;
      saveActiveTrackDrafting();
      cmp.currentTimeS = 0;
      cmp.currentDistanceM = 0;
      computeAlignments();
      renderTrackList();
      renderComparisonTable();
      updatePlaybackVisuals();
    },
    onAfterRender() {
      saveActiveTrackDrafting();
      updateSegmentsHeading();
      computeAlignments();
      renderTrackList();
      renderComparisonTable();
      updatePlaybackVisuals();
    },
    seekToDistance(distanceM) {
      const ref = cmp.tracks[cmp.referenceIndex];
      if (!ref) return;
      const refSpanM = Math.max(1, ref.spatialEndDistM - ref.spatialStartDistM);
      cmp.currentDistanceM = Math.max(0, Math.min(refSpanM, distanceM - ref.spatialStartDistM));
      if (ref.hasTimestamps) {
        const pt = sampleRouteAtDistance(ref.route, distanceM);
        const startPt = sampleRouteAtDistance(ref.route, ref.spatialStartDistM);
        if (pt && pt.time && startPt && startPt.time) {
          cmp.currentTimeS = Math.max(0, (pt.time - startPt.time) / 1000);
        }
      }
      updatePlaybackVisuals();
    },
  };
})();
