(() => {
  "use strict";

  const EARTH_RADIUS_M = 6371008.8;

  function haversineM(lat1, lon1, lat2, lon2) {
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const r1 = (lat1 * Math.PI) / 180;
    const r2 = (lat2 * Math.PI) / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(r1) * Math.cos(r2) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function parseGpxXml(xmlText, fallbackName = "GPX Route") {
    const doc = new DOMParser().parseFromString(xmlText, "application/xml");
    if (doc.querySelector("parsererror")) {
      throw new Error("Invalid GPX XML.");
    }
    const nameEl = doc.querySelector("trk > name, rte > name, metadata > name");
    const name = (nameEl && nameEl.textContent.trim()) || fallbackName;
    let ptNodes = Array.from(doc.querySelectorAll("trkpt"));
    if (ptNodes.length === 0) {
      ptNodes = Array.from(doc.querySelectorAll("rtept"));
    }
    if (ptNodes.length < 2) {
      throw new Error("GPX contains fewer than 2 points.");
    }

    const points = [];
    let cumDist = 0;
    for (let i = 0; i < ptNodes.length; i++) {
      const node = ptNodes[i];
      const lat = parseFloat(node.getAttribute("lat"));
      const lon = parseFloat(node.getAttribute("lon"));
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const eleNode = node.querySelector("ele");
      const timeNode = node.querySelector("time");
      const ele = eleNode ? parseFloat(eleNode.textContent) : null;
      const time = timeNode ? timeNode.textContent.trim() : null;
      if (points.length > 0) {
        const prev = points[points.length - 1];
        cumDist += haversineM(prev.lat, prev.lon, lat, lon);
      }
      points.push({
        lat,
        lon,
        ele: Number.isFinite(ele) ? ele : null,
        time,
        distM: cumDist,
      });
    }
    if (points.length < 2) {
      throw new Error("GPX contains fewer than 2 valid track points.");
    }
    return { name, points, totalDistM: cumDist };
  }

  function escapeXml(str) {
    return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  // DOM elements
  const host = document.getElementById("canvasHost");
  const viewportWrap = document.getElementById("viewportWrap");
  const routeTitleEl = document.getElementById("routeTitle");
  const routeSummaryEl = document.getElementById("routeSummary");
  const statusToastEl = document.getElementById("statusToast");
  const mapAttributionEl = document.getElementById("mapAttribution");
  const legendEl = document.getElementById("legend");
  const legendTitleEl = document.getElementById("legendTitle");
  const legendBarEl = document.getElementById("legendBar");
  const legendTicksEl = document.getElementById("legendTicks");
  const cropStartEl = document.getElementById("cropStart");
  const cropEndEl = document.getElementById("cropEnd");
  const rangeFillEl = document.getElementById("rangeFill");
  const cropReadoutEl = document.getElementById("cropReadout");

  const renderTypeEl = document.getElementById("renderType");
  const colorByEl = document.getElementById("colorBy");
  const gradeStepEl = document.getElementById("gradeStep");
  const basemapEl = document.getElementById("basemap");
  const terrain3dEl = document.getElementById("terrain3d");
  const windAnim3dEl = document.getElementById("windAnim3d");
  const roadWidthEl = document.getElementById("roadWidth");
  const zScaleEl = document.getElementById("zScale");

  let currentRoute = null;
  let currentFileName = "route.gpx";
  let toastTimer = null;

  function showToast(msg) {
    statusToastEl.textContent = msg;
    statusToastEl.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => statusToastEl.classList.remove("visible"), 2800);
  }

  function getCropRangeKm() {
    const a = parseFloat(cropStartEl.value) || 0;
    const b = parseFloat(cropEndEl.value) || 0;
    return [Math.min(a, b), Math.max(a, b)];
  }

  function updateSliderFill() {
    const max = parseFloat(cropStartEl.max) || 1;
    const [lo, hi] = getCropRangeKm();
    rangeFillEl.style.left = `${(lo / max) * 100}%`;
    rangeFillEl.style.width = `${((hi - lo) / max) * 100}%`;
    cropReadoutEl.textContent = `Crop: ${lo.toFixed(2)}–${hi.toFixed(2)} km (${(hi - lo).toFixed(2)} km selected)`;
  }

  function readOptions() {
    return {
      renderType: renderTypeEl.value,
      colorMode: colorByEl.value,
      gradeStepM: Math.max(10, parseFloat(gradeStepEl.value) || 100),
      basemap: basemapEl.value,
      terrain3d: terrain3dEl ? Boolean(terrain3dEl.checked) : true,
      showWind: windAnim3dEl ? Boolean(windAnim3dEl.checked) : false,
      roadWidthM: Math.max(0.5, parseFloat(roadWidthEl.value) || 8),
      zScale: Math.max(0.1, parseFloat(zScaleEl.value) || 1),
      cropRangeKm: currentRoute ? getCropRangeKm() : null,
    };
  }

  const viewport = new Gpx3DViewer.Route3DViewport({
    container: host,
    legendEl,
    legendTitleEl,
    legendBarEl,
    legendTicksEl,
    attributionEl: mapAttributionEl,
    onStatus: showToast,
    options: readOptions(),
  });
  viewport.setWindField({ speedMS: 5.5, directionDeg: 270, terrainCover: true });

  function syncOptions() {
    updateSliderFill();
    viewport.setOptions(readOptions());
  }

  function loadRoute(route, fileName) {
    currentRoute = route;
    currentFileName = fileName || "route.gpx";

    const totalKm = Math.max(route.totalDistM / 1000, 0.01);
    cropStartEl.min = "0";
    cropStartEl.max = totalKm.toFixed(3);
    cropStartEl.value = "0";
    cropEndEl.min = "0";
    cropEndEl.max = totalKm.toFixed(3);
    cropEndEl.value = totalKm.toFixed(3);
    updateSliderFill();

    viewport.setOptions(readOptions());
    viewport.setRoute(route.points, { resetCamera: true });

    const enu = viewport.enu;
    const gain = enu ? enu.maxEle - enu.minEle : 0;
    const minEle = enu ? enu.minEle : 0;
    const maxEle = enu ? enu.maxEle : 0;
    routeTitleEl.textContent = route.name;
    routeSummaryEl.textContent =
      `Distance: ${totalKm.toFixed(2)} km • Elev: ${minEle.toFixed(0)}–${maxEle.toFixed(0)} m (Δ ${gain.toFixed(0)} m) • ${route.points.length} pts`;
  }

  function exportCroppedGpx() {
    if (!currentRoute) return;
    const [loKm, hiKm] = getCropRangeKm();
    const loM = loKm * 1000;
    const hiM = hiKm * 1000;
    const pts = currentRoute.points.filter((p) => p.distM >= loM && p.distM <= hiM);
    const chosen = pts.length >= 2 ? pts : currentRoute.points.slice(0, 2);

    const lines = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<gpx version="1.1" creator="cl-perf gpx_3d_exp" xmlns="http://www.topografix.com/GPX/1/1">',
      "  <trk>",
      `    <name>${escapeXml(`${currentRoute.name} (${loKm.toFixed(2)}-${hiKm.toFixed(2)} km)`)}</name>`,
      "    <trkseg>",
    ];
    for (const p of chosen) {
      lines.push(`      <trkpt lat="${p.lat.toFixed(7)}" lon="${p.lon.toFixed(7)}">`);
      if (p.ele !== null) lines.push(`        <ele>${p.ele.toFixed(2)}</ele>`);
      if (p.time) lines.push(`        <time>${escapeXml(p.time)}</time>`);
      lines.push("      </trkpt>");
    }
    lines.push("    </trkseg>", "  </trk>", "</gpx>");

    const stem = currentFileName.replace(/\.gpx$/i, "");
    const outName = `${stem}_crop_${loKm.toFixed(2)}-${hiKm.toFixed(2)}km.gpx`;
    const blob = new Blob([lines.join("\n")], { type: "application/gpx+xml" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = outName;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Exported ${outName} (${chosen.length} pts)`);
  }

  // Event bindings
  cropStartEl.addEventListener("input", () => {
    if (parseFloat(cropStartEl.value) > parseFloat(cropEndEl.value)) {
      cropStartEl.value = cropEndEl.value;
    }
    syncOptions();
  });
  cropEndEl.addEventListener("input", () => {
    if (parseFloat(cropEndEl.value) < parseFloat(cropStartEl.value)) {
      cropEndEl.value = cropStartEl.value;
    }
    syncOptions();
  });

  [renderTypeEl, colorByEl, gradeStepEl, basemapEl, terrain3dEl, windAnim3dEl, roadWidthEl, zScaleEl]
    .filter(Boolean)
    .forEach((el) => el.addEventListener("change", syncOptions));

  document.getElementById("btnNorth").addEventListener("click", () => viewport.setNorthUpOblique());
  document.getElementById("btnTop").addEventListener("click", () => viewport.setTopDownNorth());
  document.getElementById("btnFlip").addEventListener("click", () => viewport.flipView180());
  document.getElementById("btnExport").addEventListener("click", exportCroppedGpx);

  document.getElementById("gpxFile").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      loadRoute(parseGpxXml(text, file.name), file.name);
    } catch (err) {
      showToast(err.message);
    }
  });

  viewportWrap.addEventListener("dragover", (e) => {
    e.preventDefault();
    viewportWrap.classList.add("drag-over");
  });
  viewportWrap.addEventListener("dragleave", () => viewportWrap.classList.remove("drag-over"));
  viewportWrap.addEventListener("drop", async (e) => {
    e.preventDefault();
    viewportWrap.classList.remove("drag-over");
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      loadRoute(parseGpxXml(text, file.name), file.name);
    } catch (err) {
      showToast(err.message);
    }
  });

  window.addEventListener("keydown", (e) => {
    if (e.target && ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
    const key = e.key.toLowerCase();
    if (key === "n" || key === "r") viewport.setNorthUpOblique();
    else if (key === "t") viewport.setTopDownNorth();
    else if (key === "f") viewport.flipView180();
    else if (key === "e") exportCroppedGpx();
    else if (key === "m") viewport.toggleBasemap();
    else if (key === "w") {
      const active = viewport.toggleWind();
      if (windAnim3dEl) windAnim3dEl.checked = active;
    }
  });

  // Auto-load ?gpx=... if provided by launcher
  const params = new URLSearchParams(window.location.search);
  const initialGpx = params.get("gpx");
  if (initialGpx) {
    fetch(initialGpx)
      .then((r) => {
        if (!r.ok) throw new Error(`Failed to fetch ${initialGpx}`);
        return r.text();
      })
      .then((text) => {
        const name = initialGpx.split("/").pop() || "route.gpx";
        loadRoute(parseGpxXml(text, name), name);
      })
      .catch((err) => showToast(err.message));
  }
})();
