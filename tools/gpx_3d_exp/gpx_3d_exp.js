(() => {
  const EARTH_RADIUS_M = 6371008.8;
  const TILE_SIZE = 256;
  const RIBBON_DEPTH_M = 0.2;

  const BASEMAP_META = {
    osm: {
      maxZoom: 17,
      attributionHtml:
        'Map data &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a> ' +
        '(<a href="https://opendatacommons.org/licenses/odbl/" target="_blank" rel="noopener noreferrer">ODbL</a>)',
      disclaimer:
        "Local dev inspection only. Public OSM tiles are cached locally; do not use for bulk scraping or high-volume redistribution.",
    },
    topo: {
      maxZoom: 15,
      attributionHtml:
        'Map data: &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>, ' +
        '<a href="https://viewfinderpanoramas.org" target="_blank" rel="noopener noreferrer">SRTM</a> | ' +
        'Map style: &copy; <a href="https://opentopomap.org" target="_blank" rel="noopener noreferrer">OpenTopoMap</a> ' +
        '(<a href="https://creativecommons.org/licenses/by-sa/3.0/" target="_blank" rel="noopener noreferrer">CC-BY-SA</a>)',
      disclaimer:
        "Local dev inspection only. Public OpenTopoMap tiles are cached locally; respect fair-use limits and CC-BY-SA attribution.",
    },
    sat: {
      maxZoom: 17,
      attributionHtml:
        'Powered by <a href="https://www.esri.com" target="_blank" rel="noopener noreferrer">Esri</a> &mdash; ' +
        "Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community",
      disclaimer:
        "For non-commercial/dev visual reference only. Imagery subject to Esri World Imagery terms of use; do not redistribute cached tiles.",
    },
  };

  // Turbo colormap polynomial approximation (Anton Mikhailov, Google AI)
  function turboRGB(t) {
    const x = Math.max(0, Math.min(1, t));
    const r = Math.max(0, Math.min(1, 0.13572138 + x * (4.6153926 + x * (-42.66032258 + x * (132.13108234 + x * (-152.94239396 + x * 59.28637943))))));
    const g = Math.max(0, Math.min(1, 0.09140261 + x * (2.19418839 + x * (4.84296658 + x * (-14.18503333 + x * (4.27729857 + x * 2.82956604))))));
    const b = Math.max(0, Math.min(1, 0.1066733 + x * (12.64194608 + x * (-60.58204836 + x * (110.36276771 + x * (-89.90310912 + x * 27.34824973))))));
    return [r, g, b];
  }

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

  function projectToENU(route, zScale) {
    let minLat = Infinity, maxLat = -Infinity;
    let minLon = Infinity, maxLon = -Infinity;
    let minEle = Infinity, maxEle = -Infinity;
    for (const p of route.points) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
      if (p.ele !== null) {
        if (p.ele < minEle) minEle = p.ele;
        if (p.ele > maxEle) maxEle = p.ele;
      }
    }
    const hasEle = Number.isFinite(minEle);
    if (!hasEle) {
      minEle = 0;
      maxEle = 0;
    }
    const centerLat = 0.5 * (minLat + maxLat);
    const centerLon = 0.5 * (minLon + maxLon);
    const cosLat = Math.cos((centerLat * Math.PI) / 180);

    // Three.js is Y-up right-handed: +X = East, +Y = Up, -Z = North
    const n = route.points.length;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n);
    const zs = new Float64Array(n);
    const elevs = new Float64Array(n);
    const distsM = new Float64Array(n);

    let minX = Infinity, maxX = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;
    let maxY = 0;

    for (let i = 0; i < n; i++) {
      const p = route.points[i];
      const east = (((p.lon - centerLon) * Math.PI) / 180) * EARTH_RADIUS_M * cosLat;
      const north = (((p.lat - centerLat) * Math.PI) / 180) * EARTH_RADIUS_M;
      const ele = p.ele !== null ? p.ele : minEle;
      const up = (ele - minEle) * zScale;

      xs[i] = east;
      ys[i] = up;
      zs[i] = -north;
      elevs[i] = ele;
      distsM[i] = p.distM;

      if (east < minX) minX = east;
      if (east > maxX) maxX = east;
      if (-north < minZ) minZ = -north;
      if (-north > maxZ) maxZ = -north;
      if (up > maxY) maxY = up;
    }

    return {
      xs, ys, zs, elevs, distsM,
      minLat, maxLat, minLon, maxLon,
      centerLat, centerLon, cosLat,
      minEle, maxEle,
      spanX: maxX - minX,
      spanZ: maxZ - minZ,
      spanY: maxY,
    };
  }

  function interp1d(x, xs, ys) {
    if (x <= xs[0]) return ys[0];
    const last = xs.length - 1;
    if (x >= xs[last]) return ys[last];
    let lo = 0, hi = last;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] <= x) lo = mid;
      else hi = mid;
    }
    const span = xs[hi] - xs[lo];
    if (span <= 1e-9) return ys[lo];
    const t = (x - xs[lo]) / span;
    return ys[lo] + t * (ys[hi] - ys[lo]);
  }

  function computeBinnedGradients(distsM, elevs, stepM) {
    const n = distsM.length;
    const totalM = distsM[n - 1];
    if (n < 2 || totalM <= 1e-6) {
      return { binGrades: new Float64Array([0]), pointGrades: new Float64Array(n) };
    }
    const nFull = Math.floor(totalM / stepM);
    const edges = [];
    for (let k = 0; k <= nFull; k++) edges.push(k * stepM);
    if (totalM - edges[edges.length - 1] > 1.0 || edges.length < 2) {
      edges.push(totalM);
    }
    const binGrades = new Float64Array(edges.length - 1);
    for (let k = 0; k < binGrades.length; k++) {
      const d0 = edges[k], d1 = edges[k + 1];
      const e0 = interp1d(d0, distsM, elevs);
      const e1 = interp1d(d1, distsM, elevs);
      binGrades[k] = d1 - d0 > 1e-6 ? ((e1 - e0) / (d1 - d0)) * 100.0 : 0.0;
    }
    const pointGrades = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const idx = Math.max(0, Math.min(binGrades.length - 1, Math.floor(distsM[i] / stepM)));
      pointGrades[i] = binGrades[idx];
    }
    return { binGrades, pointGrades };
  }

  function lonToTileX(lon, z) {
    return ((lon + 180) / 360) * (1 << z);
  }
  function latToTileY(lat, z) {
    const rad = (Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180;
    return ((1 - Math.asinh(Math.tan(rad)) / Math.PI) * 0.5) * (1 << z);
  }
  function tileXToLon(x, z) {
    return (x / (1 << z)) * 360 - 180;
  }
  function tileYToLat(y, z) {
    const n = Math.PI - (2 * Math.PI * y) / (1 << z);
    return (Math.atan(Math.sinh(n)) * 180) / Math.PI;
  }

  function chooseZoom(minLat, maxLat, minLon, maxLon, maxZoom, maxTiles = 25) {
    let best = { z: 10, x0: 0, x1: 0, y0: 0, y1: 0 };
    for (let z = 4; z <= maxZoom; z++) {
      const n = 1 << z;
      const x0 = Math.max(0, Math.min(n - 1, Math.floor(lonToTileX(minLon, z))));
      const x1 = Math.max(0, Math.min(n - 1, Math.floor(lonToTileX(maxLon, z))));
      const y0 = Math.max(0, Math.min(n - 1, Math.floor(latToTileY(maxLat, z))));
      const y1 = Math.max(0, Math.min(n - 1, Math.floor(latToTileY(minLat, z))));
      if ((x1 - x0 + 1) * (y1 - y0 + 1) <= maxTiles) {
        best = { z, x0, x1, y0, y1 };
      } else {
        break;
      }
    }
    return best;
  }

  function makeTextSprite(text, color = "#8b949e", fontSize = 40) {
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext("2d");
    ctx.font = `600 ${fontSize}px Inter, system-ui, sans-serif`;
    ctx.fillStyle = color;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, 64, 64);
    const tex = new THREE.CanvasTexture(canvas);
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
    return new THREE.Sprite(mat);
  }

  // Build continuous extruded flat road ribbon (width in m, vertical depth in m)
  function buildRibbonGeometry(pts, scalars, halfWidth, depth, cMin, cMax) {
    const n = pts.length;
    const leftTop = [];
    const rightTop = [];
    const leftBot = [];
    const rightBot = [];
    const colors = [];

    for (let i = 0; i < n; i++) {
      const pPrev = pts[Math.max(0, i - 1)];
      const pNext = pts[Math.min(n - 1, i + 1)];
      let tx = pNext.x - pPrev.x;
      let tz = pNext.z - pPrev.z;
      const len = Math.hypot(tx, tz) || 1;
      tx /= len;
      tz /= len;
      // Horizontal perpendicular (right-hand side of travel in XZ plane)
      const rx = -tz * halfWidth;
      const rz = tx * halfWidth;

      const p = pts[i];
      leftTop.push([p.x - rx, p.y, p.z - rz]);
      rightTop.push([p.x + rx, p.y, p.z + rz]);
      leftBot.push([p.x - rx, p.y - depth, p.z - rz]);
      rightBot.push([p.x + rx, p.y - depth, p.z + rz]);
      colors.push(turboRGB((scalars[i] - cMin) / Math.max(1e-6, cMax - cMin)));
    }

    const pos = [];
    const col = [];
    function pushQuad(a, b, c, d, rgbA, rgbB) {
      pos.push(...a, ...b, ...c, ...a, ...c, ...d);
      col.push(...rgbA, ...rgbB, ...rgbB, ...rgbA, ...rgbB, ...rgbA);
    }

    for (let i = 0; i < n - 1; i++) {
      const c0 = colors[i], c1 = colors[i + 1];
      // Top surface
      pushQuad(leftTop[i], leftTop[i + 1], rightTop[i + 1], rightTop[i], c0, c1);
      // Bottom surface
      pushQuad(rightBot[i], rightBot[i + 1], leftBot[i + 1], leftBot[i], c0, c1);
      // Left wall
      pushQuad(leftBot[i], leftBot[i + 1], leftTop[i + 1], leftTop[i], c0, c1);
      // Right wall
      pushQuad(rightTop[i], rightTop[i + 1], rightBot[i + 1], rightBot[i], c0, c1);
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geom.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    geom.computeVertexNormals();
    return geom;
  }

  // Build vertical curtain quad-strip from 3D path down to y = 0 with crisp per-quad colors
  function buildCurtainGeometry(pts, elevs, distsM, binGrades, stepM, colorBy, minEle, cMin, cMax) {
    const n = pts.length;
    const pos = [];
    const col = [];
    const span = Math.max(1e-6, cMax - cMin);

    for (let i = 0; i < n - 1; i++) {
      const p0 = pts[i], p1 = pts[i + 1];
      let cTop0, cTop1, cBot0, cBot1;
      if (colorBy === "gradient") {
        const midDist = 0.5 * (distsM[i] + distsM[i + 1]);
        const bIdx = Math.max(0, Math.min(binGrades.length - 1, Math.floor(midDist / stepM)));
        const rgb = turboRGB((binGrades[bIdx] - cMin) / span);
        cTop0 = cTop1 = cBot0 = cBot1 = rgb;
      } else {
        cTop0 = turboRGB((elevs[i] - cMin) / span);
        cTop1 = turboRGB((elevs[i + 1] - cMin) / span);
        cBot0 = cBot1 = turboRGB((minEle - cMin) / span);
      }

      const a = [p0.x, p0.y, p0.z];
      const b = [p1.x, p1.y, p1.z];
      const c = [p1.x, 0, p1.z];
      const d = [p0.x, 0, p0.z];

      pos.push(...a, ...b, ...c, ...a, ...c, ...d);
      col.push(...cTop0, ...cTop1, ...cBot1, ...cTop0, ...cBot1, ...cBot0);
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geom.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    geom.computeVertexNormals();
    return geom;
  }

  // DOM elements
  const host = document.getElementById("canvasHost");
  const viewportWrap = document.getElementById("viewportWrap");
  const routeTitleEl = document.getElementById("routeTitle");
  const routeSummaryEl = document.getElementById("routeSummary");
  const statusToastEl = document.getElementById("statusToast");
  const mapAttributionEl = document.getElementById("mapAttribution");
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
  const roadWidthEl = document.getElementById("roadWidth");
  const zScaleEl = document.getElementById("zScale");

  // Three.js scene setup
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 1.0, 200000);
  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    alpha: true,
    logarithmicDepthBuffer: true,
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  host.appendChild(renderer.domElement);

  // Camera-centered free-look + horizontal X/Y pan + Z scroll controller
  // Three.js is Y-up right-handed: +X = East, +Y = Up, -Z = North.
  // yaw = 0 looks North (-Z); yaw = +pi/2 looks East (+X); pitch < 0 looks down.
  const MAX_PITCH = (89 * Math.PI) / 180;
  const LOOK_RAD_PER_PX = 0.0045;
  const camState = {
    pos: new THREE.Vector3(0, 1200, 1600),
    yaw: 0,
    pitch: -0.65,
    sceneSpan: 1000,
    focusY: 0,
  };

  function getForwardVec() {
    const cp = Math.cos(camState.pitch);
    return new THREE.Vector3(
      Math.sin(camState.yaw) * cp,
      Math.sin(camState.pitch),
      -Math.cos(camState.yaw) * cp
    );
  }

  function applyCameraState() {
    const fwd = getForwardVec();
    camera.position.copy(camState.pos);
    camera.up.set(0, 1, 0);
    camera.lookAt(
      camState.pos.x + fwd.x,
      camState.pos.y + fwd.y,
      camState.pos.z + fwd.z
    );
  }

  function setCameraLookAt(posVec, targetVec) {
    camState.pos.copy(posVec);
    const dir = targetVec.clone().sub(posVec);
    const len = dir.length();
    if (len > 1e-6) {
      dir.divideScalar(len);
      camState.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, Math.asin(Math.max(-1, Math.min(1, dir.y)))));
      const horiz = Math.hypot(dir.x, dir.z);
      if (horiz > 1e-6) {
        camState.yaw = Math.atan2(dir.x, -dir.z);
      }
    }
    applyCameraState();
  }

  const domEl = renderer.domElement;
  let dragMode = null; // "pan" | "look"
  let lastX = 0;
  let lastY = 0;

  domEl.addEventListener("contextmenu", (e) => e.preventDefault());
  domEl.addEventListener("auxclick", (e) => {
    if (e.button === 1) e.preventDefault();
  });

  domEl.addEventListener("mousedown", (e) => {
    if (e.button === 0) {
      dragMode = "pan";
      lastX = e.clientX;
      lastY = e.clientY;
      domEl.style.cursor = "grabbing";
    } else if (e.button === 1 || e.button === 2) {
      e.preventDefault();
      dragMode = "look";
      lastX = e.clientX;
      lastY = e.clientY;
      domEl.style.cursor = "move";
    }
  });

  window.addEventListener("mousemove", (e) => {
    if (!dragMode) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    if (dx === 0 && dy === 0) return;

    if (dragMode === "pan") {
      // Horizontal movement in ground plane (East/North), altitude (Y) unchanged
      const h = Math.max(domEl.clientHeight || 600, 1);
      const refDist = Math.max(Math.abs(camState.pos.y - camState.focusY), camState.sceneSpan * 0.06, 20);
      const metersPerPx = (2 * refDist * Math.tan(((camera.fov * Math.PI) / 180) * 0.5)) / h;
      const cosY = Math.cos(camState.yaw);
      const sinY = Math.sin(camState.yaw);
      // Right = (cosY, 0, sinY), Horizontal forward = (sinY, 0, -cosY)
      const moveRight = -dx * metersPerPx;
      const moveFwd = dy * metersPerPx;
      camState.pos.x += cosY * moveRight + sinY * moveFwd;
      camState.pos.z += sinY * moveRight - cosY * moveFwd;
      applyCameraState();
    } else if (dragMode === "look") {
      // Camera-centered viewing angle (yaw around World-Up, clamped pitch)
      camState.yaw -= dx * LOOK_RAD_PER_PX;
      camState.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, camState.pitch + dy * LOOK_RAD_PER_PX));
      applyCameraState();
    }
  });

  window.addEventListener("mouseup", () => {
    if (!dragMode) return;
    dragMode = null;
    domEl.style.cursor = "";
  });

  domEl.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      // Some browsers map Shift+Wheel to deltaX instead of deltaY
      const rawDelta =
        e.shiftKey && Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (rawDelta === 0) return;
      const ticks = Math.max(-3, Math.min(3, rawDelta / 100));
      const refDist = Math.max(Math.abs(camState.pos.y - camState.focusY), camState.sceneSpan * 0.03, 10);
      const step = -ticks * refDist * 0.14;

      if (e.shiftKey) {
        // World Z (vertical altitude up/down in Three.js Y-up)
        camState.pos.y += step;
      } else {
        // Camera-local Z (forward/backward along view ray)
        const fwd = getForwardVec();
        camState.pos.addScaledVector(fwd, step);
      }
      applyCameraState();
    },
    { passive: false }
  );

  scene.add(new THREE.AmbientLight(0xffffff, 0.72));
  const dirLight = new THREE.DirectionalLight(0xffffff, 0.65);
  dirLight.position.set(4000, 9000, 5000);
  scene.add(dirLight);

  const routeGroup = new THREE.Group();
  const compassGroup = new THREE.Group();
  const basemapGroup = new THREE.Group();
  scene.add(basemapGroup, compassGroup, routeGroup);

  let currentRoute = null;
  let currentFileName = "route.gpx";
  let currentENU = null;
  let currentGradients = null;
  let toastTimer = null;
  let basemapToken = 0;

  function showToast(msg) {
    statusToastEl.textContent = msg;
    statusToastEl.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => statusToastEl.classList.remove("visible"), 2800);
  }

  function updateAttribution() {
    const provider = basemapEl.value;
    const meta = BASEMAP_META[provider];
    if (!meta || !basemapGroup.visible) {
      mapAttributionEl.classList.add("hidden");
      mapAttributionEl.innerHTML = "";
      return;
    }
    mapAttributionEl.innerHTML =
      `${meta.attributionHtml}<span class="disclaimer">${meta.disclaimer}</span>`;
    mapAttributionEl.classList.remove("hidden");
  }

  function disposeGroup(group) {
    while (group.children.length > 0) {
      const obj = group.children.pop();
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (obj.material.map) obj.material.map.dispose();
        obj.material.dispose();
      }
    }
  }

  function updateLegend(title, cMin, cMax, decimals) {
    legendTitleEl.textContent = title;
    const ctx = legendBarEl.getContext("2d");
    const h = legendBarEl.height;
    const w = legendBarEl.width;
    for (let y = 0; y < h; y++) {
      const t = 1 - y / (h - 1);
      const [r, g, b] = turboRGB(t);
      ctx.fillStyle = `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
      ctx.fillRect(0, y, w, 1);
    }
    const ticks = 5;
    legendTicksEl.innerHTML = "";
    for (let i = 0; i < ticks; i++) {
      const val = cMax - (i / (ticks - 1)) * (cMax - cMin);
      const span = document.createElement("span");
      span.textContent = val.toFixed(decimals);
      legendTicksEl.appendChild(span);
    }
  }

  function rebuildCompass() {
    disposeGroup(compassGroup);
    if (!currentENU) return;
    const horizSpan = Math.max(currentENU.spanX, currentENU.spanZ, 100);
    const radius = horizSpan * 0.62;
    const ringPts = [];
    const segs = 96;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      ringPts.push(new THREE.Vector3(Math.cos(a) * radius, 0.2, Math.sin(a) * radius));
    }
    const ringGeom = new THREE.BufferGeometry().setFromPoints(ringPts);
    const ringMat = new THREE.LineBasicMaterial({ color: 0x6e7681, transparent: true, opacity: 0.28 });
    compassGroup.add(new THREE.Line(ringGeom, ringMat));

    const labelScale = Math.max(horizSpan * 0.045, 25);
    const cardinals = [
      { label: "N", x: 0, z: -radius * 1.06, color: "#d97373", size: 46 },
      { label: "E", x: radius * 1.06, z: 0, color: "#6e7681", size: 34 },
      { label: "S", x: 0, z: radius * 1.06, color: "#6e7681", size: 34 },
      { label: "W", x: -radius * 1.06, z: 0, color: "#6e7681", size: 34 },
    ];
    for (const c of cardinals) {
      const sprite = makeTextSprite(c.label, c.color, c.size);
      sprite.position.set(c.x, 1, c.z);
      sprite.scale.set(labelScale, labelScale, 1);
      compassGroup.add(sprite);
    }
  }

  async function rebuildBasemap() {
    const token = ++basemapToken;
    disposeGroup(basemapGroup);
    updateAttribution();
    if (!currentENU) return;
    const provider = basemapEl.value;
    if (provider === "none") return;

    const meta = BASEMAP_META[provider];
    const pad = 0.25;
    const latSpan = Math.max(currentENU.maxLat - currentENU.minLat, 0.005);
    const lonSpan = Math.max(currentENU.maxLon - currentENU.minLon, 0.005);
    const minLat = currentENU.minLat - latSpan * pad;
    const maxLat = currentENU.maxLat + latSpan * pad;
    const minLon = currentENU.minLon - lonSpan * pad;
    const maxLon = currentENU.maxLon + lonSpan * pad;

    const { z, x0, x1, y0, y1 } = chooseZoom(minLat, maxLat, minLon, maxLon, meta.maxZoom);
    const cols = x1 - x0 + 1;
    const rows = y1 - y0 + 1;
    const canvas = document.createElement("canvas");
    canvas.width = cols * TILE_SIZE;
    canvas.height = rows * TILE_SIZE;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#181e26";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const loads = [];
    for (let tx = x0; tx <= x1; tx++) {
      for (let ty = y0; ty <= y1; ty++) {
        loads.push(new Promise((resolve) => {
          const img = new Image();
          img.crossOrigin = "anonymous";
          img.onload = () => {
            ctx.drawImage(img, (tx - x0) * TILE_SIZE, (ty - y0) * TILE_SIZE);
            resolve(true);
          };
          img.onerror = () => resolve(false);
          img.src = `/api/tiles/${provider}/${z}/${tx}/${ty}.png`;
        }));
      }
    }

    const results = await Promise.all(loads);
    if (token !== basemapToken) return;
    const okCount = results.filter(Boolean).length;
    if (okCount === 0) {
      showToast("Basemap tiles unavailable (offline or no local tile proxy)");
      return;
    }

    const westLon = tileXToLon(x0, z);
    const eastLon = tileXToLon(x1 + 1, z);
    const northLat = tileYToLat(y0, z);
    const southLat = tileYToLat(y1 + 1, z);

    const xMinM = (((westLon - currentENU.centerLon) * Math.PI) / 180) * EARTH_RADIUS_M * currentENU.cosLat;
    const xMaxM = (((eastLon - currentENU.centerLon) * Math.PI) / 180) * EARTH_RADIUS_M * currentENU.cosLat;
    const zMinM = -(((northLat - currentENU.centerLat) * Math.PI) / 180) * EARTH_RADIUS_M;
    const zMaxM = -(((southLat - currentENU.centerLat) * Math.PI) / 180) * EARTH_RADIUS_M;

    const tex = new THREE.CanvasTexture(canvas);
    tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const planeGeom = new THREE.PlaneGeometry(xMaxM - xMinM, zMaxM - zMinM);
    planeGeom.rotateX(-Math.PI / 2);
    const planeMat = new THREE.MeshBasicMaterial({
      map: tex,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: 2,
      polygonOffsetUnits: 2,
    });
    const mesh = new THREE.Mesh(planeGeom, planeMat);
    mesh.position.set(0.5 * (xMinM + xMaxM), -0.6, 0.5 * (zMinM + zMaxM));
    basemapGroup.add(mesh);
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

  function getCroppedIndices(loKm, hiKm) {
    const dists = currentENU.distsM;
    const loM = loKm * 1000;
    const hiM = hiKm * 1000;
    const idx = [];
    for (let i = 0; i < dists.length; i++) {
      if (dists[i] >= loM && dists[i] <= hiM) idx.push(i);
    }
    if (idx.length < 2) {
      let nearest = 0;
      let bestD = Infinity;
      for (let i = 0; i < dists.length; i++) {
        const d = Math.abs(dists[i] - loM);
        if (d < bestD) { bestD = d; nearest = i; }
      }
      const i0 = Math.max(0, Math.min(nearest, dists.length - 2));
      return [i0, i0 + 1];
    }
    return idx;
  }

  function rebuildRouteGeometry() {
    disposeGroup(routeGroup);
    if (!currentENU || !currentGradients) return;

    const [loKm, hiKm] = getCropRangeKm();
    updateSliderFill();
    const rawIdx = getCroppedIndices(loKm, hiKm);

    // Deduplicate zero-length consecutive points
    const pts = [];
    const elevs = [];
    const distsM = [];
    const pointGrades = [];
    for (const i of rawIdx) {
      const v = new THREE.Vector3(currentENU.xs[i], currentENU.ys[i], currentENU.zs[i]);
      if (pts.length > 0 && v.distanceTo(pts[pts.length - 1]) < 1e-4) continue;
      pts.push(v);
      elevs.push(currentENU.elevs[i]);
      distsM.push(currentENU.distsM[i]);
      pointGrades.push(currentGradients.pointGrades[i]);
    }
    if (pts.length < 2) return;

    const renderType = renderTypeEl.value;
    const colorBy = colorByEl.value;
    const stepM = Math.max(10, parseFloat(gradeStepEl.value) || 100);
    const roadWidthM = Math.max(0.5, parseFloat(roadWidthEl.value) || 8);

    let cMin, cMax, legendTitle, decimals;
    if (colorBy === "gradient") {
      let minG = Infinity;
      for (const g of currentGradients.binGrades) if (g < minG) minG = g;
      cMin = minG < -1.0 ? -5.0 : 0.0;
      cMax = 15.0;
      legendTitle = `Gradient (%) (${stepM} m)`;
      decimals = 1;
    } else {
      cMin = currentENU.minEle;
      cMax = Math.max(currentENU.maxEle, currentENU.minEle + 1);
      legendTitle = "Elevation (m)";
      decimals = 0;
    }
    updateLegend(legendTitle, cMin, cMax, decimals);

    const showRibbon = renderType === "ribbon" || renderType === "both";
    const showCurtain = renderType === "curtain" || renderType === "both";

    if (showRibbon) {
      const scalars = colorBy === "gradient" ? pointGrades : elevs;
      const geom = buildRibbonGeometry(pts, scalars, roadWidthM * 0.5, RIBBON_DEPTH_M, cMin, cMax);
      const mat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
      routeGroup.add(new THREE.Mesh(geom, mat));
    }

    if (showCurtain) {
      const geom = buildCurtainGeometry(
        pts, elevs, distsM, currentGradients.binGrades, stepM, colorBy, currentENU.minEle, cMin, cMax
      );
      const mat = new THREE.MeshBasicMaterial({
        vertexColors: true,
        side: THREE.DoubleSide,
        transparent: showRibbon,
        opacity: showRibbon ? 0.72 : 1.0,
      });
      routeGroup.add(new THREE.Mesh(geom, mat));
    }

    // Ground trace on y = 0
    const groundPts = pts.map((p) => new THREE.Vector3(p.x, 0.3, p.z));
    const groundGeom = new THREE.BufferGeometry().setFromPoints(groundPts);
    const groundMat = new THREE.LineBasicMaterial({
      color: basemapEl.value === "none" ? 0x7d8590 : 0x11161d,
      transparent: true,
      opacity: 0.75,
    });
    routeGroup.add(new THREE.Line(groundGeom, groundMat));

    // Start (green) & End (red) markers
    const sceneSpan = Math.max(currentENU.spanX, currentENU.spanZ, currentENU.spanY, 100);
    const r = Math.max(sceneSpan * 0.009, 5);
    const startMesh = new THREE.Mesh(new THREE.SphereGeometry(r, 16, 12), new THREE.MeshLambertMaterial({ color: 0x2ea043 }));
    startMesh.position.copy(pts[0]);
    const endMesh = new THREE.Mesh(new THREE.SphereGeometry(r, 16, 12), new THREE.MeshLambertMaterial({ color: 0xf85149 }));
    endMesh.position.copy(pts[pts.length - 1]);
    routeGroup.add(startMesh, endMesh);
  }

  function setNorthUpOblique() {
    if (!currentENU) return;
    const span = Math.max(currentENU.spanX, currentENU.spanZ, currentENU.spanY, 100);
    camState.sceneSpan = span;
    camState.focusY = currentENU.spanY * 0.45;
    camera.near = Math.max(span * 0.001, 1.0);
    camera.far = Math.max(span * 25, 50000);
    camera.updateProjectionMatrix();
    const d = span * 1.65;
    const target = new THREE.Vector3(0, camState.focusY, 0);
    const pos = new THREE.Vector3(0, camState.focusY + d * 0.65, d * 0.85);
    setCameraLookAt(pos, target);
  }

  function setTopDownNorth() {
    if (!currentENU) return;
    const span = Math.max(currentENU.spanX, currentENU.spanZ, currentENU.spanY, 100);
    camState.sceneSpan = span;
    camState.focusY = currentENU.spanY * 0.45;
    camState.pos.set(0, camState.focusY + span * 1.65, 0);
    camState.yaw = 0;
    camState.pitch = -MAX_PITCH;
    applyCameraState();
  }

  function flipView180() {
    camState.pos.x = -camState.pos.x;
    camState.pos.z = -camState.pos.z;
    camState.yaw += Math.PI;
    applyCameraState();
  }

  function exportCroppedGpx() {
    if (!currentRoute || !currentENU) return;
    const [loKm, hiKm] = getCropRangeKm();
    const idx = getCroppedIndices(loKm, hiKm);
    const lines = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<gpx version="1.1" creator="cl-perf gpx_3d_exp" xmlns="http://www.topografix.com/GPX/1/1">',
      "  <trk>",
      `    <name>${escapeXml(`${currentRoute.name} (${loKm.toFixed(2)}-${hiKm.toFixed(2)} km)`)}</name>`,
      "    <trkseg>",
    ];
    for (const i of idx) {
      const p = currentRoute.points[i];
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
    showToast(`Exported ${outName} (${idx.length} pts)`);
  }

  function escapeXml(str) {
    return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function loadRoute(route, fileName) {
    currentRoute = route;
    currentFileName = fileName || "route.gpx";
    const zScale = Math.max(0.1, parseFloat(zScaleEl.value) || 1);
    const stepM = Math.max(10, parseFloat(gradeStepEl.value) || 100);

    currentENU = projectToENU(route, zScale);
    currentGradients = computeBinnedGradients(currentENU.distsM, currentENU.elevs, stepM);

    const totalKm = Math.max(route.totalDistM / 1000, 0.01);
    cropStartEl.min = "0";
    cropStartEl.max = totalKm.toFixed(3);
    cropStartEl.value = "0";
    cropEndEl.min = "0";
    cropEndEl.max = totalKm.toFixed(3);
    cropEndEl.value = totalKm.toFixed(3);

    const gain = currentENU.maxEle - currentENU.minEle;
    routeTitleEl.textContent = route.name;
    routeSummaryEl.textContent = `Distance: ${totalKm.toFixed(2)} km • Elev: ${currentENU.minEle.toFixed(0)}–${currentENU.maxEle.toFixed(0)} m (Δ ${gain.toFixed(0)} m) • ${route.points.length} pts`;

    rebuildCompass();
    rebuildRouteGeometry();
    rebuildBasemap();
    setNorthUpOblique();
  }

  function reprojectAndRender() {
    if (!currentRoute) return;
    const zScale = Math.max(0.1, parseFloat(zScaleEl.value) || 1);
    const stepM = Math.max(10, parseFloat(gradeStepEl.value) || 100);
    currentENU = projectToENU(currentRoute, zScale);
    currentGradients = computeBinnedGradients(currentENU.distsM, currentENU.elevs, stepM);
    rebuildRouteGeometry();
  }

  // Event bindings
  cropStartEl.addEventListener("input", () => {
    if (parseFloat(cropStartEl.value) > parseFloat(cropEndEl.value)) {
      cropStartEl.value = cropEndEl.value;
    }
    rebuildRouteGeometry();
  });
  cropEndEl.addEventListener("input", () => {
    if (parseFloat(cropEndEl.value) < parseFloat(cropStartEl.value)) {
      cropEndEl.value = cropStartEl.value;
    }
    rebuildRouteGeometry();
  });

  renderTypeEl.addEventListener("change", rebuildRouteGeometry);
  colorByEl.addEventListener("change", rebuildRouteGeometry);
  roadWidthEl.addEventListener("change", rebuildRouteGeometry);
  gradeStepEl.addEventListener("change", reprojectAndRender);
  zScaleEl.addEventListener("change", reprojectAndRender);
  basemapEl.addEventListener("change", () => {
    rebuildBasemap();
    rebuildRouteGeometry();
  });

  document.getElementById("btnNorth").addEventListener("click", setNorthUpOblique);
  document.getElementById("btnTop").addEventListener("click", setTopDownNorth);
  document.getElementById("btnFlip").addEventListener("click", flipView180);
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
    if (key === "n" || key === "r") setNorthUpOblique();
    else if (key === "t") setTopDownNorth();
    else if (key === "f") flipView180();
    else if (key === "e") exportCroppedGpx();
    else if (key === "m") {
      basemapGroup.visible = !basemapGroup.visible;
      updateAttribution();
      showToast(`Basemap ${basemapGroup.visible ? "shown" : "hidden"}`);
    }
  });

  function resize() {
    const w = host.clientWidth || 800;
    const h = host.clientHeight || 600;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  }
  window.addEventListener("resize", resize);
  resize();
  updateAttribution();

  function animate() {
    requestAnimationFrame(animate);
    renderer.render(scene, camera);
  }
  animate();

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
