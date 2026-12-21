(() => {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const GRAVITY = 9.80665;

  const CHANNELS = [
    { key: "speed_kmh", label: "Speed", unit: "km/h", color: "#58a6ff", group: "GPS", decimals: 1, defaultOn: true },
    { key: "cadence_rpm", label: "Cadence", unit: "rpm", color: "#f0b429", group: "GPX", decimals: 0, defaultOn: true },
    { key: "total_power_w", label: "Power", unit: "W", color: "#f85149", group: "Modeled", decimals: 0, defaultOn: false },
    { key: "kinetic_power_w", label: "Kinetic Power", unit: "W", color: "#ff7b72", group: "Modeled", decimals: 0, defaultOn: false },
    { key: "accel_m_s2", label: "Accel", unit: "m/s²", color: "#d2a8ff", group: "GPS", decimals: 2, defaultOn: false },
    { key: "vam_m_h", label: "VAM", unit: "m/h", color: "#3fb950", group: "GPS", decimals: 0, defaultOn: false },
    { key: "grade_pct", label: "Grade", unit: "%", color: "#79c0ff", group: "GPS", decimals: 1, defaultOn: false },
    { key: "elevation_m", label: "Elevation", unit: "m", color: "#9aa4b2", group: "GPS", decimals: 0, defaultOn: false },
    { key: "heart_rate_bpm", label: "Heart Rate", unit: "bpm", color: "#ff6b81", group: "GPX", decimals: 0, defaultOn: false },
    { key: "power_w", label: "GPX Power", unit: "W", color: "#ffa657", group: "GPX", decimals: 0, defaultOn: false },
    { key: "temperature_c", label: "Temp", unit: "°C", color: "#56d4dd", group: "GPX", decimals: 1, defaultOn: false }
  ];

  const DEFAULT_THRESHOLDS = {
    minPowerSurgePct: 20,
    minPowerDeltaW: 90,
    minDurationS: 6,
    minGradePct: 1,
    smoothingS: 5
  };

  const dom = {
    controls: document.getElementById("telemetryControls"),
    view: document.getElementById("telemetryView"),
    channelBar: document.getElementById("telemetryChannels"),
    chartWrap: document.getElementById("telemetryChartWrap"),
    svg: document.getElementById("telemetryChart"),
    tooltip: document.getElementById("telemetryTooltip"),
    samplingNote: document.getElementById("telemetrySamplingNote"),
    attackCount: document.getElementById("telemetryAttackCount"),
    attackList: document.getElementById("telemetryAttackList"),
    xAxisSelect: document.getElementById("telemetryXAxis"),
    surgePctInput: document.getElementById("attackSurgePct"),
    surgeWInput: document.getElementById("attackSurgeW"),
    minDurInput: document.getElementById("attackMinDur"),
    minGradeInput: document.getElementById("attackMinGrade"),
    smoothInput: document.getElementById("attackSmoothS"),
    resetBtn: document.getElementById("attackResetThresholds")
  };

  if (!dom.view || !dom.svg) return;

  const tState = {
    activeChannels: new Set(["speed_kmh", "cadence_rpm"]),
    xAxis: "remaining", // "remaining" | "distance" | "elapsed"
    thresholds: { ...DEFAULT_THRESHOLDS },
    series: null,
    attacks: [],
    peaks: [],
    hoverIndex: null,
    playheadDistanceM: null,
    highlightedAttackIndex: null
  };

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    return el;
  }

  function median(arr) {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 === 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
  }

  function buildTelemetryFromRoute(route, appAssumptions) {
    if (!route || !route.points || route.points.length < 2) return null;
    const pts = route.points;
    const n = pts.length;
    const totalDist = route.distanceM || pts[n - 1].distance || 0;
    const smoothS = Math.max(1, Number(tState.thresholds.smoothingS) || 5);
    const riderMass = appAssumptions && Number.isFinite(appAssumptions.riderMassKg) ? appAssumptions.riderMassKg : 66;
    const bikeMass = appAssumptions && Number.isFinite(appAssumptions.bikeMassKg) ? appAssumptions.bikeMassKg : 7.2;
    const cda = appAssumptions && Number.isFinite(appAssumptions.cdaM2) ? appAssumptions.cdaM2 : 0.30;
    const crr = appAssumptions && Number.isFinite(appAssumptions.crr) ? appAssumptions.crr : 0.004;
    const rho = appAssumptions && Number.isFinite(appAssumptions.airDensity) ? appAssumptions.airDensity : 1.20;
    const totalMass = riderMass + bikeMass;

    const times = pts.map(p => (p.time instanceof Date && !Number.isNaN(p.time.getTime()) ? p.time.getTime() / 1000 : null));
    const t0 = times.find(t => t !== null);
    const dts = [];
    for (let i = 1; i < n; i++) {
      if (times[i] !== null && times[i - 1] !== null && times[i] > times[i - 1]) {
        dts.push(times[i] - times[i - 1]);
      }
    }
    const hasTimes = t0 !== undefined && dts.length > 0;
    const medDt = dts.length ? median(dts) : null;
    const maxGap = dts.length ? Math.max(...dts) : null;
    const elapsedS = times.map(t => (hasTimes && t !== null ? t - t0 : 0));
    const durationS = hasTimes ? elapsedS[n - 1] : 0;

    const distanceM = pts.map(p => p.distance || 0);
    const remainingM = distanceM.map(d => Math.max(0, totalDist - d));
    const elevationM = pts.map(p => (Number.isFinite(p.ele) ? p.ele : null));
    const cadenceRpm = pts.map(p => (Number.isFinite(p.cadenceRpm) ? p.cadenceRpm : null));
    const heartRateBpm = pts.map(p => (Number.isFinite(p.heartRateBpm) ? p.heartRateBpm : null));
    const powerW = pts.map(p => (Number.isFinite(p.powerW) ? p.powerW : null));
    const temperatureC = pts.map(p => (Number.isFinite(p.temperatureC) ? p.temperatureC : null));

    const rawSpeedMs = new Array(n).fill(null);
    const speedKmh = new Array(n).fill(null);
    if (hasTimes) {
      for (let i = 1; i < n; i++) {
        const dt = elapsedS[i] - elapsedS[i - 1];
        const ds = distanceM[i] - distanceM[i - 1];
        if (dt > 0 && ds >= 0) {
          rawSpeedMs[i] = ds / dt;
          speedKmh[i] = (ds / dt) * 3.6;
        }
      }
      if (rawSpeedMs[1] !== null) {
        rawSpeedMs[0] = rawSpeedMs[1];
        speedKmh[0] = speedKmh[1];
      }
    }

    // 3s centered speed smoothing
    const smoothSpeedMs = new Array(n).fill(null);
    if (hasTimes) {
      for (let i = 0; i < n; i++) {
        let sum = 0, cnt = 0;
        for (let j = i; j >= 0 && elapsedS[i] - elapsedS[j] <= 1.5; j--) {
          if (rawSpeedMs[j] !== null) { sum += rawSpeedMs[j]; cnt++; }
        }
        for (let j = i + 1; j < n && elapsedS[j] - elapsedS[i] <= 1.5; j++) {
          if (rawSpeedMs[j] !== null) { sum += rawSpeedMs[j]; cnt++; }
        }
        if (cnt > 0) smoothSpeedMs[i] = sum / cnt;
      }
    }

    const accelMs2 = new Array(n).fill(null);
    if (hasTimes) {
      for (let i = 0; i < n; i++) {
        const i0 = Math.max(0, i - 1);
        const i1 = Math.min(n - 1, i + 1);
        const dt = elapsedS[i1] - elapsedS[i0];
        if (dt > 0 && smoothSpeedMs[i0] !== null && smoothSpeedMs[i1] !== null) {
          accelMs2[i] = (smoothSpeedMs[i1] - smoothSpeedMs[i0]) / dt;
        }
      }
    }

    const gradePct = new Array(n).fill(null);
    const vamMH = new Array(n).fill(null);
    const steadyPowerW = new Array(n).fill(null);
    const kineticPowerW = new Array(n).fill(null);
    const totalPowerW = new Array(n).fill(null);

    if (hasTimes) {
      for (let i = 0; i < n; i++) {
        let lo = i;
        while (lo > 0 && elapsedS[i] - elapsedS[lo - 1] <= smoothS) lo--;
        const dt = elapsedS[i] - elapsedS[lo];
        const ds = distanceM[i] - distanceM[lo];
        if (dt <= 0 || ds <= 0) continue;
        const vHoriz = ds / dt;
        let vRoad = vHoriz;
        let pGrav = 0, pRoll = totalMass * GRAVITY * crr * vHoriz;
        if (elevationM[lo] !== null && elevationM[i] !== null) {
          const de = elevationM[i] - elevationM[lo];
          const gr = de / ds;
          gradePct[i] = gr * 100;
          vamMH[i] = (de / dt) * 3600;
          vRoad = Math.hypot(ds, de) / dt;
          pGrav = totalMass * GRAVITY * (de / dt);
          pRoll = totalMass * GRAVITY * crr * vHoriz;
        }
        const pAero = 0.5 * rho * cda * vRoad * vRoad * vRoad;
        const pSteady = (pGrav + pRoll + pAero) / 0.975;
        const pKin = (smoothSpeedMs[lo] !== null && smoothSpeedMs[i] !== null)
          ? (0.5 * totalMass * (smoothSpeedMs[i] * smoothSpeedMs[i] - smoothSpeedMs[lo] * smoothSpeedMs[lo]) / dt) / 0.975
          : 0;
        steadyPowerW[i] = pSteady;
        kineticPowerW[i] = pKin;
        totalPowerW[i] = Math.max(0, pSteady + pKin);
      }
    } else {
      for (let i = 1; i < n; i++) {
        let lo = i - 1;
        while (lo > 0 && distanceM[i] - distanceM[lo] < 40) lo--;
        const ds = distanceM[i] - distanceM[lo];
        if (ds > 0 && elevationM[lo] !== null && elevationM[i] !== null) {
          gradePct[i] = ((elevationM[i] - elevationM[lo]) / ds) * 100;
        }
      }
      if (n > 1) gradePct[0] = gradePct[1];
    }

    const data = {
      distance_m: distanceM,
      remaining_m: remainingM,
      elapsed_s: elapsedS,
      elevation_m: elevationM,
      grade_pct: gradePct,
      speed_kmh: speedKmh,
      accel_m_s2: accelMs2,
      vam_m_h: vamMH,
      steady_power_w: steadyPowerW,
      kinetic_power_w: kineticPowerW,
      total_power_w: totalPowerW,
      cadence_rpm: cadenceRpm,
      heart_rate_bpm: heartRateBpm,
      power_w: powerW,
      temperature_c: temperatureC
    };

    const available = new Set();
    for (const ch of CHANNELS) {
      if (data[ch.key] && data[ch.key].some(v => v !== null && Number.isFinite(v))) {
        available.add(ch.key);
      }
    }

    return {
      totalDistanceM: totalDist,
      durationS,
      hasTimes,
      data,
      available,
      sampling: {
        pointCount: n,
        medianDtS: medDt,
        maxGapS: maxGap,
        isSparse: medDt === null || medDt > 2.5 || (maxGap !== null && maxGap > 10)
      }
    };
  }

  function detectAttacksJS(series, cfg) {
    if (!series || !series.hasTimes) return [];
    const n = series.data.elapsed_s.length;
    if (n < 6 || series.durationS <= cfg.minDurationS) return [];

    const useGpxPower = series.available.has("power_w");
    const power = useGpxPower ? series.data.power_w : series.data.total_power_w;
    const elapsed = series.data.elapsed_s;
    const grade = series.data.grade_pct;
    const speed = series.data.speed_kmh;
    const cad = series.data.cadence_rpm;

    const baselineWindowS = 25;
    const baselineGapS = 3;
    const mergeGapS = 4;
    const backtrackS = 8;

    const baselines = new Array(n).fill(null);
    const surge = new Array(n).fill(false);

    for (let i = 0; i < n; i++) {
      const pNow = power[i];
      if (pNow === null || (grade[i] !== null && grade[i] < cfg.minGradePct)) continue;
      const tHi = elapsed[i] - baselineGapS;
      const tLo = tHi - baselineWindowS;
      if (tHi <= 10) continue;
      const prior = [];
      for (let j = i - 1; j >= 0 && elapsed[j] >= tLo; j--) {
        if (elapsed[j] <= tHi && power[j] !== null && power[j] > 50) {
          prior.push(power[j]);
        }
      }
      if (prior.length < 5) continue;
      const baseP = median(prior);
      baselines[i] = baseP;
      const deltaW = pNow - baseP;
      const surgePct = baseP > 0 ? (deltaW / baseP) * 100 : 0;
      if (deltaW >= cfg.minPowerDeltaW && surgePct >= cfg.minPowerSurgePct) {
        surge[i] = true;
      }
    }

    const spans = [];
    let i = 0;
    while (i < n) {
      if (!surge[i]) { i++; continue; }
      const start = i;
      while (i + 1 < n && surge[i + 1]) i++;
      const end = i;
      if (spans.length && elapsed[start] - elapsed[spans[spans.length - 1][1]] <= mergeGapS) {
        spans[spans.length - 1][1] = end;
      } else {
        spans.push([start, end]);
      }
      i++;
    }

    const events = [];
    for (const [rawStart, rawEnd] of spans) {
      if (elapsed[rawEnd] - elapsed[rawStart] < cfg.minDurationS) continue;
      let launchIdx = rawStart;
      const tMinBack = elapsed[rawStart] - backtrackS;
      let bestSpeed = speed[rawStart];
      for (let k = rawStart - 1; k >= 0 && elapsed[k] >= tMinBack; k--) {
        if (speed[k] !== null && (bestSpeed === null || speed[k] < bestSpeed)) {
          bestSpeed = speed[k];
          launchIdx = Math.min(k + 1, rawStart);
        }
      }

      const spanP = [], spanV = [], spanC = [], spanG = [];
      for (let k = launchIdx; k <= rawEnd; k++) {
        if (power[k] !== null) spanP.push(power[k]);
        if (speed[k] !== null) spanV.push(speed[k]);
        if (cad[k] !== null) spanC.push(cad[k]);
        if (grade[k] !== null) spanG.push(grade[k]);
      }
      if (!spanP.length) continue;

      const baseCands = [];
      for (let k = rawStart; k < Math.min(rawStart + 5, rawEnd + 1); k++) {
        if (baselines[k] !== null) baseCands.push(baselines[k]);
      }
      const baseP = baseCands.length ? median(baseCands) : Math.min(...spanP);
      const avgP = spanP.reduce((a, b) => a + b, 0) / spanP.length;
      const peakP = Math.max(...spanP);
      const deltaW = peakP - baseP;
      const surgePct = baseP > 0 ? (deltaW / baseP) * 100 : 0;

      const vStart = speed[Math.max(0, launchIdx - 1)] ?? spanV[0] ?? null;
      const vPeak = spanV.length ? Math.max(...spanV) : null;
      const cStart = cad[Math.max(0, launchIdx - 1)] ?? spanC[0] ?? null;
      const cPeak = spanC.length ? Math.max(...spanC) : null;
      const avgG = spanG.length ? spanG.reduce((a, b) => a + b, 0) / spanG.length : null;

      events.push({
        index: events.length + 1,
        launchIdx,
        endIdx: rawEnd,
        startDistanceM: series.data.distance_m[launchIdx],
        startRemainingM: series.data.remaining_m[launchIdx],
        endDistanceM: series.data.distance_m[rawEnd],
        endRemainingM: series.data.remaining_m[rawEnd],
        startElapsedS: elapsed[launchIdx],
        endElapsedS: elapsed[rawEnd],
        durationS: elapsed[rawEnd] - elapsed[launchIdx],
        baselinePowerW: baseP,
        avgPowerW: avgP,
        peakPowerW: peakP,
        powerDeltaW: deltaW,
        powerSurgePct: surgePct,
        speedStartKmh: vStart,
        speedPeakKmh: vPeak,
        cadenceStartRpm: cStart,
        cadencePeakRpm: cPeak,
        avgGradePct: avgG
      });
    }
    return events;
  }

  function renderChannelPills() {
    if (!dom.channelBar || !tState.series) return;
    dom.channelBar.innerHTML = "";
    const available = tState.series.available;

    // Ensure at least one available channel is active
    for (const key of [...tState.activeChannels]) {
      if (!available.has(key)) tState.activeChannels.delete(key);
    }
    if (tState.activeChannels.size === 0) {
      if (available.has("speed_kmh")) tState.activeChannels.add("speed_kmh");
      if (available.has("cadence_rpm")) tState.activeChannels.add("cadence_rpm");
      else if (available.has("total_power_w")) tState.activeChannels.add("total_power_w");
      else if (available.has("elevation_m")) tState.activeChannels.add("elevation_m");
    }

    for (const ch of CHANNELS) {
      const hasData = available.has(ch.key);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "telemetry-pill";
      if (!hasData) {
        btn.classList.add("unavailable");
        btn.disabled = true;
        btn.title = `${ch.label} (${ch.group}) — not present in this GPX`;
      } else {
        const isActive = tState.activeChannels.has(ch.key);
        btn.classList.toggle("active", isActive);
        btn.style.setProperty("--pill-color", ch.color);
        btn.title = `${ch.label} (${ch.unit}) — ${ch.group}`;
        btn.addEventListener("click", () => {
          if (tState.activeChannels.has(ch.key)) {
            if (tState.activeChannels.size > 1) tState.activeChannels.delete(ch.key);
          } else {
            tState.activeChannels.add(ch.key);
          }
          renderChannelPills();
          renderChart();
        });
      }
      btn.innerHTML = `<span class="pill-dot" style="background:${hasData ? ch.color : "#485260"}"></span>${ch.label}<span class="pill-tag">${ch.group}</span>`;
      dom.channelBar.appendChild(btn);
    }
  }

  function getXValues(series) {
    if (tState.xAxis === "distance") return series.data.distance_m;
    if (tState.xAxis === "elapsed" && series.hasTimes) return series.data.elapsed_s;
    return series.data.remaining_m;
  }

  function formatXLabel(val) {
    if (tState.xAxis === "elapsed") {
      const m = Math.floor(val / 60);
      const s = Math.round(val % 60);
      return `${m}:${String(s).padStart(2, "0")}`;
    }
    if (tState.xAxis === "remaining") return `${Math.round(val)} m to go`;
    return `${Math.round(val)} m`;
  }

  function renderChart() {
    const svg = dom.svg;
    svg.innerHTML = "";
    const series = tState.series;
    if (!series) {
      svg.appendChild(svgEl("text", { x: 490, y: 200, "text-anchor": "middle", fill: "#9aa4b2", "font-size": 14 })).textContent = "Load a GPX file to inspect telemetry.";
      return;
    }

    const W = 980, H = 400;
    const padL = 62, padR = 62, padT = 26, padB = 42;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const xs = getXValues(series);
    const n = xs.length;
    const xStart = xs[0];
    const xEnd = xs[n - 1];
    const xSpan = xEnd - xStart || 1;
    const mapX = val => padL + ((val - xStart) / xSpan) * plotW;

    // Grid lines
    const xTicks = 6;
    for (let i = 0; i <= xTicks; i++) {
      const frac = i / xTicks;
      const x = padL + frac * plotW;
      const val = xStart + frac * xSpan;
      svg.appendChild(svgEl("line", { x1: x, y1: padT, x2: x, y2: padT + plotH, stroke: "#26303c", "stroke-width": 1 }));
      const lbl = svgEl("text", { x, y: H - 14, "text-anchor": "middle", fill: "#8b98a9", "font-size": 11 });
      lbl.textContent = formatXLabel(val);
      svg.appendChild(lbl);
    }

    // Subtle elevation silhouette background
    const elevs = series.data.elevation_m;
    const validE = elevs.filter(v => v !== null);
    if (validE.length > 1) {
      const eMin = Math.min(...validE);
      const eMax = Math.max(...validE);
      const eSpan = Math.max(1, eMax - eMin);
      const pts = [];
      for (let i = 0; i < n; i++) {
        if (elevs[i] === null) continue;
        const x = mapX(xs[i]);
        const y = padT + plotH - ((elevs[i] - eMin) / eSpan) * (plotH * 0.72);
        pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
      }
      if (pts.length > 1) {
        const firstX = mapX(xs[0]).toFixed(1);
        const lastX = mapX(xs[n - 1]).toFixed(1);
        const baseY = (padT + plotH).toFixed(1);
        svg.appendChild(svgEl("polygon", {
          points: `${firstX},${baseY} ${pts.join(" ")} ${lastX},${baseY}`,
          fill: "rgba(190, 210, 232, 0.08)"
        }));
      }
    }

    // Shaded attack bands
    for (const ev of tState.attacks) {
      const x0 = mapX(xs[ev.launchIdx]);
      const x1 = mapX(xs[ev.endIdx]);
      const left = Math.min(x0, x1);
      const width = Math.max(4, Math.abs(x1 - x0));
      const isHi = tState.highlightedAttackIndex === ev.index;
      svg.appendChild(svgEl("rect", {
        x: left,
        y: padT,
        width,
        height: plotH,
        fill: isHi ? "rgba(248, 81, 73, 0.28)" : "rgba(248, 81, 73, 0.14)",
        stroke: isHi ? "#f85149" : "rgba(248, 81, 73, 0.45)",
        "stroke-width": isHi ? 1.5 : 1
      }));
      svg.appendChild(svgEl("line", {
        x1: x0, y1: padT, x2: x0, y2: padT + plotH,
        stroke: "#f85149", "stroke-width": 1.5, "stroke-dasharray": "4 3"
      }));
      const badge = svgEl("text", {
        x: Math.min(W - padR - 4, Math.max(padL + 4, x0 + 4)),
        y: padT + 13,
        fill: "#ff9b96",
        "font-size": 10.5,
        "font-weight": 600
      });
      badge.textContent = `#${ev.index} (${Math.round(ev.startRemainingM)} m to go)`;
      svg.appendChild(badge);
    }

    // Active channels
    const activeDefs = CHANNELS.filter(ch => tState.activeChannels.has(ch.key) && series.available.has(ch.key));
    const channelRanges = new Map();

    activeDefs.forEach((ch, chIdx) => {
      const arr = series.data[ch.key];
      const vals = arr.filter(v => v !== null && Number.isFinite(v));
      if (!vals.length) return;
      let vMin = Math.min(...vals);
      let vMax = Math.max(...vals);
      if (vMax - vMin < 1e-3) { vMin -= 1; vMax += 1; }
      const pad = (vMax - vMin) * 0.08;
      vMin -= pad;
      vMax += pad;
      channelRanges.set(ch.key, { vMin, vMax });

      const mapY = v => padT + plotH - ((v - vMin) / (vMax - vMin)) * plotH;
      const dParts = [];
      let penDown = false;
      for (let i = 0; i < n; i++) {
        const v = arr[i];
        if (v === null || !Number.isFinite(v)) { penDown = false; continue; }
        const x = mapX(xs[i]).toFixed(1);
        const y = mapY(v).toFixed(1);
        dParts.push(`${penDown ? "L" : "M"}${x},${y}`);
        penDown = true;
      }
      svg.appendChild(svgEl("path", {
        d: dParts.join(" "),
        fill: "none",
        stroke: ch.color,
        "stroke-width": chIdx < 2 ? 1.35 : 1.05,
        "stroke-linejoin": "round",
        opacity: chIdx < 2 ? 0.96 : 0.78
      }));

      // Draw left Y-axis for channel 0 and right Y-axis for channel 1
      if (chIdx === 0 || chIdx === 1) {
        const isLeft = chIdx === 0;
        const axisX = isLeft ? padL : W - padR;
        const ticks = 4;
        for (let t = 0; t <= ticks; t++) {
          const f = t / ticks;
          const y = padT + plotH - f * plotH;
          const val = vMin + f * (vMax - vMin);
          if (isLeft && t > 0 && t < ticks) {
            svg.appendChild(svgEl("line", { x1: padL, y1: y, x2: W - padR, y2: y, stroke: "#222b36", "stroke-width": 1 }));
          }
          const lbl = svgEl("text", {
            x: isLeft ? axisX - 8 : axisX + 8,
            y: y + 3.5,
            "text-anchor": isLeft ? "end" : "start",
            fill: ch.color,
            "font-size": 10.5
          });
          lbl.textContent = val.toFixed(ch.decimals);
          svg.appendChild(lbl);
        }
        const title = svgEl("text", {
          x: isLeft ? padL : W - padR,
          y: 14,
          "text-anchor": isLeft ? "start" : "end",
          fill: ch.color,
          "font-size": 11,
          "font-weight": 600
        });
        title.textContent = `${ch.label} (${ch.unit})`;
        svg.appendChild(title);
      }
    });

    // Segment breakpoint markers from SegmentApp
    const appState = window.SegmentApp && window.SegmentApp.getState ? window.SegmentApp.getState() : null;
    if (appState && Array.isArray(appState.segments) && appState.segments.length > 1) {
      for (let bi = 1; bi < appState.segments.length; bi++) {
        const bpDist = appState.segments[bi].start;
        const bpIdx = nearestIndexByDistance(series.data.distance_m, bpDist);
        const bx = mapX(xs[bpIdx]);
        const isSel = appState.selectedBreakpointIndex === bi;
        svg.appendChild(svgEl("line", {
          x1: bx, y1: padT, x2: bx, y2: padT + plotH,
          stroke: isSel ? "#5f96ff" : "#cbd5e1",
          "stroke-width": isSel ? 1.8 : 1.2,
          "stroke-dasharray": "5 3",
          opacity: isSel ? 0.95 : 0.72
        }));
        const bpLabel = svgEl("text", {
          x: Math.min(W - padR - 4, Math.max(padL + 4, bx + 4)),
          y: padT + plotH - 6,
          fill: isSel ? "#9bc4ff" : "#cbd5e1",
          "font-size": 10,
          "font-weight": 600
        });
        bpLabel.textContent = `Seg ${bi + 1}`;
        svg.appendChild(bpLabel);
      }
    }

    // Playback playhead marker
    if (tState.playheadDistanceM !== null && Number.isFinite(tState.playheadDistanceM)) {
      const pIdx = nearestIndexByDistance(series.data.distance_m, tState.playheadDistanceM);
      const px = mapX(xs[pIdx]);
      svg.appendChild(svgEl("line", {
        x1: px, y1: padT, x2: px, y2: padT + plotH,
        stroke: "#ffffff", "stroke-width": 1.6, opacity: 0.75
      }));
    }

    // Hover crosshair + curve dots overlay
    const crosshair = svgEl("line", {
      x1: padL, y1: padT, x2: padL, y2: padT + plotH,
      stroke: "#cbd5e1", "stroke-width": 1, "stroke-dasharray": "3 3", visibility: "hidden"
    });
    svg.appendChild(crosshair);

    const hoverDots = new Map();
    for (const ch of activeDefs) {
      if (!channelRanges.has(ch.key)) continue;
      const dot = svgEl("circle", {
        r: 2.8,
        fill: ch.color,
        stroke: "#0f1419",
        "stroke-width": 1.2,
        visibility: "hidden"
      });
      svg.appendChild(dot);
      hoverDots.set(ch.key, dot);
    }

    // Horizontal drag-to-zoom brush overlay (Strava-style)
    const brushRect = svgEl("rect", {
      x: padL, y: padT, width: 0, height: plotH,
      fill: "rgba(88, 166, 255, 0.22)",
      stroke: "#58a6ff",
      "stroke-width": 1.2,
      visibility: "hidden"
    });
    const brushStartLine = svgEl("line", {
      x1: padL, y1: padT, x2: padL, y2: padT + plotH,
      stroke: "#58a6ff", "stroke-width": 1.6, visibility: "hidden"
    });
    const brushEndLine = svgEl("line", {
      x1: padL, y1: padT, x2: padL, y2: padT + plotH,
      stroke: "#58a6ff", "stroke-width": 1.6, visibility: "hidden"
    });
    svg.appendChild(brushRect);
    svg.appendChild(brushStartLine);
    svg.appendChild(brushEndLine);

    const isPlacingBp = Boolean(appState && appState.placingBreakpoint);
    const hitRect = svgEl("rect", {
      x: padL, y: padT, width: plotW, height: plotH,
      fill: "transparent", style: `cursor: ${isPlacingBp ? "copy" : "crosshair"};`
    });

    let dragActive = false;
    let dragStartIdx = null;
    let dragStartClientX = 0;
    let dragMoved = false;

    const clientXToIndex = clientX => {
      const rect = svg.getBoundingClientRect();
      const svgX = ((clientX - rect.left) / rect.width) * W;
      const frac = Math.max(0, Math.min(1, (svgX - padL) / plotW));
      const targetX = xStart + frac * xSpan;
      return nearestIndexByValue(xs, targetX);
    };

    const hideBrush = () => {
      brushRect.setAttribute("visibility", "hidden");
      brushStartLine.setAttribute("visibility", "hidden");
      brushEndLine.setAttribute("visibility", "hidden");
    };

    hitRect.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      dragActive = true;
      dragStartIdx = clientXToIndex(event.clientX);
      dragStartClientX = event.clientX;
      dragMoved = false;
      try { hitRect.setPointerCapture(event.pointerId); } catch (_) {}
      event.preventDefault();
    });

    hitRect.addEventListener("pointermove", event => {
      const idx = clientXToIndex(event.clientX);
      tState.hoverIndex = idx;

      if (dragActive) {
        if (!dragMoved && Math.abs(event.clientX - dragStartClientX) >= 6) {
          dragMoved = true;
        }
        if (dragMoved) {
          crosshair.setAttribute("visibility", "hidden");
          for (const dot of hoverDots.values()) dot.setAttribute("visibility", "hidden");
          const x0 = mapX(xs[dragStartIdx]);
          const x1 = mapX(xs[idx]);
          const left = Math.min(x0, x1);
          const width = Math.max(2, Math.abs(x1 - x0));
          brushRect.setAttribute("x", left);
          brushRect.setAttribute("width", width);
          brushRect.setAttribute("visibility", "visible");
          brushStartLine.setAttribute("x1", x0);
          brushStartLine.setAttribute("x2", x0);
          brushStartLine.setAttribute("visibility", "visible");
          brushEndLine.setAttribute("x1", x1);
          brushEndLine.setAttribute("x2", x1);
          brushEndLine.setAttribute("visibility", "visible");
          updateBrushTooltip(dragStartIdx, idx, event);
          return;
        }
      }

      const cx = mapX(xs[idx]);
      crosshair.setAttribute("x1", cx);
      crosshair.setAttribute("x2", cx);
      crosshair.setAttribute("visibility", "visible");

      for (const ch of activeDefs) {
        const dot = hoverDots.get(ch.key);
        const range = channelRanges.get(ch.key);
        const val = series.data[ch.key][idx];
        if (!dot || !range || val === null || !Number.isFinite(val)) {
          if (dot) dot.setAttribute("visibility", "hidden");
          continue;
        }
        const cy = padT + plotH - ((val - range.vMin) / (range.vMax - range.vMin)) * plotH;
        dot.setAttribute("cx", cx);
        dot.setAttribute("cy", cy);
        dot.setAttribute("visibility", "visible");
      }

      updateHoverTooltip(idx, activeDefs, event);
    });

    hitRect.addEventListener("pointerup", event => {
      if (!dragActive) return;
      const endIdx = clientXToIndex(event.clientX);
      const wasMoved = dragMoved;
      const startIdx = dragStartIdx;
      dragActive = false;
      dragMoved = false;
      dragStartIdx = null;
      hideBrush();
      try { hitRect.releasePointerCapture(event.pointerId); } catch (_) {}

      if (wasMoved && startIdx !== null) {
        if (dom.tooltip) dom.tooltip.hidden = true;
        const d0 = series.data.distance_m[startIdx];
        const d1 = series.data.distance_m[endIdx];
        if (window.SegmentApp && typeof window.SegmentApp.cropRoute === "function") {
          window.SegmentApp.cropRoute(Math.min(d0, d1), Math.max(d0, d1));
        }
      } else {
        const dist = series.data.distance_m[endIdx];
        const handled = window.SegmentApp && typeof window.SegmentApp.handleTelemetryClick === "function"
          ? window.SegmentApp.handleTelemetryClick(dist)
          : false;
        if (!handled && window.SegmentApp && typeof window.SegmentApp.seekToDistance === "function") {
          window.SegmentApp.seekToDistance(dist);
        }
      }
    });

    hitRect.addEventListener("pointercancel", () => {
      dragActive = false;
      dragMoved = false;
      dragStartIdx = null;
      hideBrush();
      if (dom.tooltip) dom.tooltip.hidden = true;
    });

    hitRect.addEventListener("pointerleave", () => {
      if (dragActive) return;
      tState.hoverIndex = null;
      crosshair.setAttribute("visibility", "hidden");
      for (const dot of hoverDots.values()) dot.setAttribute("visibility", "hidden");
      if (dom.tooltip) dom.tooltip.hidden = true;
    });
    svg.appendChild(hitRect);
  }

  function nearestIndexByDistance(arr, target) {
    let best = 0, bestD = Infinity;
    for (let i = 0; i < arr.length; i++) {
      const d = Math.abs(arr[i] - target);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  function nearestIndexByValue(arr, target) {
    let best = 0, bestD = Infinity;
    for (let i = 0; i < arr.length; i++) {
      const d = Math.abs(arr[i] - target);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  function updateBrushTooltip(idxA, idxB, event) {
    const tip = dom.tooltip;
    const wrap = dom.chartWrap;
    if (!tip || !wrap || !tState.series) return;
    const d = tState.series.data;
    const i0 = Math.min(idxA, idxB);
    const i1 = Math.max(idxA, idxB);
    const distSpan = Math.max(0, d.distance_m[i1] - d.distance_m[i0]);
    const distLabel = distSpan >= 1000 ? `${(distSpan / 1000).toFixed(2)} km` : `${Math.round(distSpan)} m`;
    const parts = [distLabel];
    if (tState.series.hasTimes) {
      const dt = Math.max(0, d.elapsed_s[i1] - d.elapsed_s[i0]);
      parts.push(`${Math.floor(dt / 60)}:${String(Math.round(dt % 60)).padStart(2, "0")}`);
    }
    const e0 = d.elevation_m[i0];
    const e1 = d.elevation_m[i1];
    if (e0 !== null && e1 !== null && distSpan > 0) {
      const de = e1 - e0;
      const grade = (de / distSpan) * 100;
      parts.push(`${de >= 0 ? "+" : ""}${Math.round(de)} m (${grade.toFixed(1)}%)`);
    }
    const hint = distSpan >= 50 ? "Release to zoom & analyse (Esc to revert)" : "Drag at least 50 m";
    tip.innerHTML =
      `<div class="telemetry-tooltip-head">Zoom Section</div>` +
      `<div class="telemetry-tooltip-row"><span class="telemetry-tooltip-val">${parts.join(" &middot; ")}</span></div>` +
      `<div class="telemetry-tooltip-row"><span class="telemetry-tooltip-label">${hint}</span></div>`;
    tip.hidden = false;

    const wrapRect = wrap.getBoundingClientRect();
    const tipW = tip.offsetWidth || 190;
    const tipH = tip.offsetHeight || 60;
    const cursorX = event.clientX - wrapRect.left;
    const cursorY = event.clientY - wrapRect.top;
    let left = cursorX + 14;
    if (left + tipW > wrapRect.width - 8) {
      left = Math.max(8, cursorX - tipW - 14);
    }
    const top = Math.max(8, Math.min(wrapRect.height - tipH - 8, cursorY - 14));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  function updateHoverTooltip(idx, activeDefs, event) {
    const tip = dom.tooltip;
    const wrap = dom.chartWrap;
    if (!tip || !wrap || !tState.series) return;
    const d = tState.series.data;
    const headParts = [`${Math.round(d.remaining_m[idx])} m to go`, `${Math.round(d.distance_m[idx])} m`];
    if (tState.series.hasTimes) {
      const t = d.elapsed_s[idx];
      headParts.push(`${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, "0")}`);
    }

    const rows = [];
    for (const ch of activeDefs) {
      const v = d[ch.key][idx];
      if (v === null || !Number.isFinite(v)) continue;
      rows.push(
        `<div class="telemetry-tooltip-row">` +
          `<span class="telemetry-tooltip-label"><span class="pill-dot" style="background:${ch.color}"></span>${ch.label}</span>` +
          `<span class="telemetry-tooltip-val">${v.toFixed(ch.decimals)} ${ch.unit}</span>` +
        `</div>`
      );
    }

    tip.innerHTML = `<div class="telemetry-tooltip-head">${headParts.join(" &middot; ")}</div>${rows.join("")}`;
    tip.hidden = false;

    const wrapRect = wrap.getBoundingClientRect();
    const tipW = tip.offsetWidth || 160;
    const tipH = tip.offsetHeight || 60;
    const cursorX = event.clientX - wrapRect.left;
    const cursorY = event.clientY - wrapRect.top;

    let left = cursorX + 14;
    if (left + tipW > wrapRect.width - 8) {
      left = Math.max(8, cursorX - tipW - 14);
    }
    const top = Math.max(8, Math.min(wrapRect.height - tipH - 8, cursorY - 14));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  function renderAttackList() {
    if (!dom.attackList) return;
    const attacks = tState.attacks;
    if (dom.attackCount) {
      dom.attackCount.textContent = `${attacks.length} attack${attacks.length === 1 ? "" : "s"} detected`;
    }

    if (dom.samplingNote && tState.series) {
      const s = tState.series.sampling;
      if (!tState.series.hasTimes) {
        dom.samplingNote.textContent = "Untimestamped GPX: speed, acceleration, and attack detection require timestamps.";
        dom.samplingNote.classList.add("warning");
      } else if (s.isSparse) {
        dom.samplingNote.textContent = `Sparse GPS sampling (median Δt ${s.medianDtS?.toFixed(1) ?? "?"} s, max gap ${s.maxGapS?.toFixed(1) ?? "?"} s): kinetic power and attack estimates have higher noise.`;
        dom.samplingNote.classList.add("warning");
      } else {
        dom.samplingNote.textContent = `Sampling: ${s.pointCount} pts (median Δt ${s.medianDtS?.toFixed(1) ?? "?"} s). Drag horizontally on chart to zoom & analyse a section (Esc to revert).`;
        dom.samplingNote.classList.remove("warning");
      }
    }

    dom.attackList.innerHTML = "";
    if (!attacks.length) {
      const empty = document.createElement("div");
      empty.className = "subtle";
      empty.textContent = tState.series && tState.series.hasTimes
        ? "No attacks exceed the current thresholds. Try lowering Surge % or Surge W above."
        : "No timed telemetry available for attack detection.";
      dom.attackList.appendChild(empty);
      return;
    }

    for (const ev of attacks) {
      const card = document.createElement("div");
      card.className = "attack-card";
      card.classList.toggle("active", tState.highlightedAttackIndex === ev.index);

      const speedStr = ev.speedStartKmh !== null && ev.speedPeakKmh !== null
        ? `${ev.speedStartKmh.toFixed(1)} → ${ev.speedPeakKmh.toFixed(1)} km/h`
        : "--";
      const cadStr = ev.cadenceStartRpm !== null && ev.cadencePeakRpm !== null
        ? `${ev.cadenceStartRpm.toFixed(0)} → ${ev.cadencePeakRpm.toFixed(0)} rpm`
        : "n/a";
      const gradeStr = ev.avgGradePct !== null ? `${ev.avgGradePct.toFixed(1)}%` : "--";

      card.innerHTML = `
        <div class="attack-card-head">
          <strong>Attack #${ev.index} &middot; ${Math.round(ev.startRemainingM)} m to go</strong>
          <span class="attack-meta">${Math.round(ev.startDistanceM)}–${Math.round(ev.endDistanceM)} m &middot; ${Math.round(ev.durationS)} s &middot; ${gradeStr} avg</span>
        </div>
        <div class="attack-card-metrics">
          <span>Power: <strong>${Math.round(ev.baselinePowerW)} &rarr; ${Math.round(ev.peakPowerW)} W</strong> (+${Math.round(ev.powerSurgePct)}%)</span>
          <span>Speed: <strong>${speedStr}</strong></span>
          <span>Cadence: <strong>${cadStr}</strong></span>
        </div>
        <div class="attack-card-actions">
          <button type="button" class="btn-jump">Jump</button>
          <button type="button" class="btn-split">Split at Attack</button>
        </div>
      `;

      card.addEventListener("mouseenter", () => {
        tState.highlightedAttackIndex = ev.index;
        renderChart();
      });
      card.addEventListener("mouseleave", () => {
        tState.highlightedAttackIndex = null;
        renderChart();
      });
      card.querySelector(".btn-jump").addEventListener("click", () => {
        if (window.SegmentApp && typeof window.SegmentApp.seekToDistance === "function") {
          window.SegmentApp.seekToDistance(ev.startDistanceM);
        }
      });
      card.querySelector(".btn-split").addEventListener("click", () => {
        if (window.SegmentApp && typeof window.SegmentApp.insertBreakpointAt === "function") {
          window.SegmentApp.insertBreakpointAt(ev.startDistanceM);
        }
      });

      dom.attackList.appendChild(card);
    }
  }

  function syncThresholdInputs() {
    if (dom.surgePctInput) dom.surgePctInput.value = String(tState.thresholds.minPowerSurgePct);
    if (dom.surgeWInput) dom.surgeWInput.value = String(tState.thresholds.minPowerDeltaW);
    if (dom.minDurInput) dom.minDurInput.value = String(tState.thresholds.minDurationS);
    if (dom.minGradeInput) dom.minGradeInput.value = String(tState.thresholds.minGradePct);
    if (dom.smoothInput) dom.smoothInput.value = String(tState.thresholds.smoothingS);
  }

  function readThresholdsFromInputs() {
    tState.thresholds = {
      minPowerSurgePct: Math.max(1, Number(dom.surgePctInput?.value) || DEFAULT_THRESHOLDS.minPowerSurgePct),
      minPowerDeltaW: Math.max(10, Number(dom.surgeWInput?.value) || DEFAULT_THRESHOLDS.minPowerDeltaW),
      minDurationS: Math.max(2, Number(dom.minDurInput?.value) || DEFAULT_THRESHOLDS.minDurationS),
      minGradePct: Number.isFinite(Number(dom.minGradeInput?.value)) ? Number(dom.minGradeInput.value) : DEFAULT_THRESHOLDS.minGradePct,
      smoothingS: Math.max(1, Number(dom.smoothInput?.value) || DEFAULT_THRESHOLDS.smoothingS)
    };
  }

  function recomputeAndRender() {
    if (!window.SegmentApp) return;
    const appState = window.SegmentApp.getState();
    if (!appState || !appState.route) return;
    const assumptions = window.SegmentApp.getAssumptions ? window.SegmentApp.getAssumptions() : null;
    tState.series = buildTelemetryFromRoute(appState.route, assumptions);
    tState.attacks = detectAttacksJS(tState.series, tState.thresholds);
    renderChannelPills();
    renderChart();
    renderAttackList();
  }

  // Bind control inputs
  [dom.surgePctInput, dom.surgeWInput, dom.minDurInput, dom.minGradeInput, dom.smoothInput]
    .filter(Boolean)
    .forEach(inp => inp.addEventListener("change", () => {
      readThresholdsFromInputs();
      recomputeAndRender();
    }));

  if (dom.resetBtn) {
    dom.resetBtn.addEventListener("click", () => {
      tState.thresholds = { ...DEFAULT_THRESHOLDS };
      syncThresholdInputs();
      recomputeAndRender();
    });
  }

  if (dom.xAxisSelect) {
    dom.xAxisSelect.addEventListener("change", () => {
      tState.xAxis = dom.xAxisSelect.value;
      renderChart();
    });
  }

  syncThresholdInputs();

  window.SegmentTelemetry = {
    onRouteLoaded() {
      tState.highlightedAttackIndex = null;
      if (window.SegmentApp && window.SegmentApp.getState().viewMode === "telemetry") {
        recomputeAndRender();
      } else {
        tState.series = null;
      }
    },
    onAfterRender() {
      if (window.SegmentApp && window.SegmentApp.getState().viewMode === "telemetry") {
        recomputeAndRender();
      }
    },
    onViewChange(viewMode) {
      if (viewMode === "telemetry") {
        recomputeAndRender();
      }
    },
    onPlaybackUpdate(distanceM) {
      tState.playheadDistanceM = distanceM;
      if (window.SegmentApp && window.SegmentApp.getState().viewMode === "telemetry" && tState.series) {
        renderChart();
      }
    }
  };
})();
