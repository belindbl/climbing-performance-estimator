/* Shared Three.js 3D GPX route visualization engine with Google Earth/Maps-style MapControls. */
(function (global) {
  "use strict";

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

  function hexToRgb01(hex) {
    const c = new THREE.Color(hex);
    return [c.r, c.g, c.b];
  }

  function interp1d(x, xs, ys) {
    if (x <= xs[0]) return ys[0];
    const last = xs.length - 1;
    if (x >= xs[last]) return ys[last];
    let lo = 0;
    let hi = last;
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

  function projectPointsToENU(points, zScale) {
    let minLat = Infinity, maxLat = -Infinity;
    let minLon = Infinity, maxLon = -Infinity;
    let minEle = Infinity, maxEle = -Infinity;

    for (const p of points) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
      if (p.ele !== null && p.ele !== undefined && Number.isFinite(p.ele)) {
        if (p.ele < minEle) minEle = p.ele;
        if (p.ele > maxEle) maxEle = p.ele;
      }
    }

    if (!Number.isFinite(minEle)) {
      minEle = 0;
      maxEle = 0;
    }

    const centerLat = 0.5 * (minLat + maxLat);
    const centerLon = 0.5 * (minLon + maxLon);
    const cosLat = Math.cos((centerLat * Math.PI) / 180);

    // Three.js is Y-up right-handed: +X = East, +Y = Up, -Z = North
    const n = points.length;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n);
    const zs = new Float64Array(n);
    const elevs = new Float64Array(n);
    const distsM = new Float64Array(n);

    let minX = Infinity, maxX = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;
    let maxY = 0;

    for (let i = 0; i < n; i++) {
      const p = points[i];
      const east = (((p.lon - centerLon) * Math.PI) / 180) * EARTH_RADIUS_M * cosLat;
      const north = (((p.lat - centerLat) * Math.PI) / 180) * EARTH_RADIUS_M;
      const ele = p.ele !== null && p.ele !== undefined && Number.isFinite(p.ele) ? p.ele : minEle;
      const up = (ele - minEle) * zScale;
      const dist = Number.isFinite(p.distM) ? p.distM : (Number.isFinite(p.distance) ? p.distance : 0);

      xs[i] = east;
      ys[i] = up;
      zs[i] = -north;
      elevs[i] = ele;
      distsM[i] = dist;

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

  function computeBinnedGradients(distsM, elevs, stepM) {
    const n = distsM.length;
    const totalM = n > 0 ? distsM[n - 1] : 0;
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
      const d0 = edges[k];
      const d1 = edges[k + 1];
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

  function chooseZoom(minLat, maxLat, minLon, maxLon, maxZoom, maxTiles) {
    const limit = maxTiles || 25;
    let best = { z: 10, x0: 0, x1: 0, y0: 0, y1: 0 };
    for (let z = 4; z <= maxZoom; z++) {
      const n = 1 << z;
      const x0 = Math.max(0, Math.min(n - 1, Math.floor(lonToTileX(minLon, z))));
      const x1 = Math.max(0, Math.min(n - 1, Math.floor(lonToTileX(maxLon, z))));
      const y0 = Math.max(0, Math.min(n - 1, Math.floor(latToTileY(maxLat, z))));
      const y1 = Math.max(0, Math.min(n - 1, Math.floor(latToTileY(minLat, z))));
      if ((x1 - x0 + 1) * (y1 - y0 + 1) <= limit) {
        best = { z, x0, x1, y0, y1 };
      } else {
        break;
      }
    }
    return best;
  }

  function makeTextSprite(text, color, fontSize) {
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext("2d");
    ctx.font = `600 ${fontSize || 40}px Inter, system-ui, sans-serif`;
    ctx.fillStyle = color || "#8b949e";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, 64, 64);
    const tex = new THREE.CanvasTexture(canvas);
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
    return new THREE.Sprite(mat);
  }

  function buildRibbonGeometry(pts, colorsRGB, halfWidth, depth) {
    const n = pts.length;
    const leftTop = [];
    const rightTop = [];
    const leftBot = [];
    const rightBot = [];

    for (let i = 0; i < n; i++) {
      const pPrev = pts[Math.max(0, i - 1)];
      const pNext = pts[Math.min(n - 1, i + 1)];
      let tx = pNext.x - pPrev.x;
      let tz = pNext.z - pPrev.z;
      const len = Math.hypot(tx, tz) || 1;
      tx /= len;
      tz /= len;
      const rx = -tz * halfWidth;
      const rz = tx * halfWidth;

      const p = pts[i];
      leftTop.push([p.x - rx, p.y, p.z - rz]);
      rightTop.push([p.x + rx, p.y, p.z + rz]);
      leftBot.push([p.x - rx, p.y - depth, p.z - rz]);
      rightBot.push([p.x + rx, p.y - depth, p.z + rz]);
    }

    const pos = [];
    const col = [];
    function pushQuad(a, b, c, d, rgbA, rgbB) {
      pos.push(...a, ...b, ...c, ...a, ...c, ...d);
      col.push(...rgbA, ...rgbB, ...rgbB, ...rgbA, ...rgbB, ...rgbA);
    }

    for (let i = 0; i < n - 1; i++) {
      const c0 = colorsRGB[i];
      const c1 = colorsRGB[i + 1];
      pushQuad(leftTop[i], leftTop[i + 1], rightTop[i + 1], rightTop[i], c0, c1);
      pushQuad(rightBot[i], rightBot[i + 1], leftBot[i + 1], leftBot[i], c0, c1);
      pushQuad(leftBot[i], leftBot[i + 1], leftTop[i + 1], leftTop[i], c0, c1);
      pushQuad(rightTop[i], rightTop[i + 1], rightBot[i + 1], rightBot[i], c0, c1);
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geom.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    geom.computeVertexNormals();
    return geom;
  }

  function buildCurtainGeometry(pts, topColorsRGB, botColorsRGB) {
    const n = pts.length;
    const pos = [];
    const col = [];

    for (let i = 0; i < n - 1; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const cTop0 = topColorsRGB[i];
      const cTop1 = topColorsRGB[i + 1];
      const cBot0 = botColorsRGB[i];
      const cBot1 = botColorsRGB[i + 1];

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

  class Route3DViewport {
    constructor(config) {
      if (!window.THREE || (!THREE.MapControls && !THREE.OrbitControls)) {
        throw new Error("Three.js and MapControls/OrbitControls are required for 3D rendering.");
      }

      this.container = config.container;
      this.legendEl = config.legendEl || null;
      this.legendTitleEl = config.legendTitleEl || null;
      this.legendBarEl = config.legendBarEl || null;
      this.legendTicksEl = config.legendTicksEl || null;
      this.attributionEl = config.attributionEl || null;
      this.onStatus = typeof config.onStatus === "function" ? config.onStatus : () => {};

      this.options = Object.assign(
        {
          renderType: "ribbon",
          colorMode: "gradient",
          gradeStepM: 100,
          basemap: "osm",
          roadWidthM: 8,
          zScale: 1,
          showStartEndMarkers: true,
          colorResolver: null,
          overlayBuilder: null,
          cropRangeKm: null,
        },
        config.options || {}
      );

      this.points = null;
      this.enu = null;
      this.gradients = null;
      this.basemapToken = 0;
      this.animationFrame = null;
      this._disposed = false;

      this.scene = new THREE.Scene();
      this.camera = new THREE.PerspectiveCamera(45, 1, 1.0, 200000);
      this.renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        logarithmicDepthBuffer: true,
      });
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      this.container.appendChild(this.renderer.domElement);

      // Google Earth / Maps-style controls: left-drag pans ground plane,
      // right-drag (or Ctrl/Shift + left-drag) orbits/tilts with horizon lock, scroll zooms.
      const ControlsCtor = THREE.MapControls || THREE.OrbitControls;
      this.controls = new ControlsCtor(this.camera, this.renderer.domElement);
      this.controls.enableDamping = true;
      this.controls.dampingFactor = 0.08;
      this.controls.screenSpacePanning = false;
      this.controls.maxPolarAngle = Math.PI * 0.495;
      this.controls.minDistance = 15;
      this.controls.maxDistance = 150000;

      this.scene.add(new THREE.AmbientLight(0xffffff, 0.72));
      const dirLight = new THREE.DirectionalLight(0xffffff, 0.65);
      dirLight.position.set(4000, 9000, 5000);
      this.scene.add(dirLight);

      this.basemapGroup = new THREE.Group();
      this.compassGroup = new THREE.Group();
      this.routeGroup = new THREE.Group();
      this.overlayGroup = new THREE.Group();
      this.scene.add(this.basemapGroup, this.compassGroup, this.routeGroup, this.overlayGroup);

      this._onResize = () => this.resize();
      window.addEventListener("resize", this._onResize);
      this.resize();
      this._updateAttribution();
      this._animate();
    }

    get domElement() {
      return this.renderer.domElement;
    }

    setRoute(points, opts) {
      const settings = opts || {};
      this.points = points || [];
      if (this.points.length < 2) {
        this.enu = null;
        this.gradients = null;
        disposeGroup(this.routeGroup);
        disposeGroup(this.overlayGroup);
        disposeGroup(this.compassGroup);
        disposeGroup(this.basemapGroup);
        this._updateAttribution();
        return;
      }

      const zScale = Math.max(0.1, Number(this.options.zScale) || 1);
      const stepM = Math.max(10, Number(this.options.gradeStepM) || 100);
      this.enu = projectPointsToENU(this.points, zScale);
      this.gradients = computeBinnedGradients(this.enu.distsM, this.enu.elevs, stepM);

      this._rebuildCompass();
      this._rebuildRouteGeometry();
      this._rebuildOverlay();
      this._rebuildBasemap();

      if (settings.resetCamera !== false) {
        this.setNorthUpOblique();
      }
    }

    setOptions(partial) {
      const prev = Object.assign({}, this.options);
      Object.assign(this.options, partial || {});

      if (!this.points || this.points.length < 2) {
        this._updateAttribution();
        return;
      }

      const zChanged = prev.zScale !== this.options.zScale;
      const stepChanged = prev.gradeStepM !== this.options.gradeStepM;
      const basemapChanged = prev.basemap !== this.options.basemap;

      if (zChanged) {
        const zScale = Math.max(0.1, Number(this.options.zScale) || 1);
        this.enu = projectPointsToENU(this.points, zScale);
      }
      if (zChanged || stepChanged) {
        const stepM = Math.max(10, Number(this.options.gradeStepM) || 100);
        this.gradients = computeBinnedGradients(this.enu.distsM, this.enu.elevs, stepM);
      }
      if (basemapChanged) {
        this.basemapGroup.visible = true;
        this._rebuildBasemap();
      }

      this._rebuildRouteGeometry();
      this._rebuildOverlay();
    }

    refreshRoute() {
      if (!this.enu) return;
      this._rebuildRouteGeometry();
      this._rebuildOverlay();
    }

    refreshOverlay() {
      if (!this.enu) return;
      this._rebuildOverlay();
    }

    getSceneSpan() {
      if (!this.enu) return 100;
      return Math.max(this.enu.spanX, this.enu.spanZ, this.enu.spanY, 100);
    }

    pointAtDistance(distanceM) {
      if (!this.enu) return null;
      const dists = this.enu.distsM;
      const n = dists.length;
      if (n === 0) return null;
      const clamped = Math.max(dists[0], Math.min(dists[n - 1], distanceM));
      let lo = 0;
      let hi = n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (dists[mid] <= clamped) lo = mid;
        else hi = mid;
      }
      const span = dists[hi] - dists[lo];
      const t = span > 1e-9 ? (clamped - dists[lo]) / span : 0;
      return new THREE.Vector3(
        this.enu.xs[lo] + t * (this.enu.xs[hi] - this.enu.xs[lo]),
        this.enu.ys[lo] + t * (this.enu.ys[hi] - this.enu.ys[lo]),
        this.enu.zs[lo] + t * (this.enu.zs[hi] - this.enu.zs[lo])
      );
    }

    nearestDistanceFromPointerEvent(event) {
      if (!this.enu || !this.renderer) return null;
      const rect = this.renderer.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const mouseX = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      const mouseY = -((event.clientY - rect.top) / rect.height) * 2 + 1;

      const projected = new THREE.Vector3();
      const n = this.enu.distsM.length;
      let bestDistM = null;
      let bestSq = Infinity;

      for (let i = 0; i < n; i++) {
        projected.set(this.enu.xs[i], this.enu.ys[i], this.enu.zs[i]).project(this.camera);
        if (projected.z < -1 || projected.z > 1) continue;
        const dx = projected.x - mouseX;
        const dy = projected.y - mouseY;
        const sq = dx * dx + dy * dy;
        if (sq < bestSq) {
          bestSq = sq;
          bestDistM = this.enu.distsM[i];
        }
      }

      return bestDistM;
    }

    setNorthUpOblique() {
      if (!this.enu) return;
      const span = this.getSceneSpan();
      this.camera.near = Math.max(span * 0.001, 1.0);
      this.camera.far = Math.max(span * 25, 50000);
      this.camera.updateProjectionMatrix();
      const d = span * 1.65;
      const targetY = this.enu.spanY * 0.35;
      this.controls.target.set(0, targetY, 0);
      this.camera.up.set(0, 1, 0);
      this.camera.position.set(0, targetY + d * 0.65, d * 0.85);
      this.controls.update();
    }

    setTopDownNorth() {
      if (!this.enu) return;
      const span = this.getSceneSpan();
      const targetY = this.enu.spanY * 0.35;
      this.controls.target.set(0, targetY, 0);
      this.camera.up.set(0, 1, 0);
      // Slight +Z offset keeps North (-Z) pointing straight up with horizon-locked MapControls
      this.camera.position.set(0, targetY + span * 1.65, Math.max(span * 0.002, 0.5));
      this.controls.update();
    }

    toggleBasemap() {
      this.basemapGroup.visible = !this.basemapGroup.visible;
      this._updateAttribution();
      this.onStatus(`Basemap ${this.basemapGroup.visible ? "shown" : "hidden"}`);
      return this.basemapGroup.visible;
    }

    resize() {
      if (this._disposed || !this.container) return;
      const w = Math.max(1, this.container.clientWidth || 800);
      const h = Math.max(1, this.container.clientHeight || 460);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
    }

    dispose() {
      if (this._disposed) return;
      this._disposed = true;
      if (this.animationFrame) {
        cancelAnimationFrame(this.animationFrame);
        this.animationFrame = null;
      }
      window.removeEventListener("resize", this._onResize);
      disposeGroup(this.basemapGroup);
      disposeGroup(this.compassGroup);
      disposeGroup(this.routeGroup);
      disposeGroup(this.overlayGroup);
      if (this.controls) this.controls.dispose();
      if (this.renderer) {
        this.renderer.dispose();
        if (this.renderer.domElement && this.renderer.domElement.parentNode) {
          this.renderer.domElement.parentNode.removeChild(this.renderer.domElement);
        }
      }
    }

    _animate() {
      if (this._disposed) return;
      this.animationFrame = requestAnimationFrame(() => this._animate());
      if (this.controls) this.controls.update();
      this.renderer.render(this.scene, this.camera);
    }

    _updateAttribution() {
      if (!this.attributionEl) return;
      const meta = BASEMAP_META[this.options.basemap];
      if (!meta || !this.basemapGroup.visible) {
        this.attributionEl.classList.add("hidden");
        this.attributionEl.innerHTML = "";
        return;
      }
      this.attributionEl.innerHTML =
        `${meta.attributionHtml}<span class="disclaimer">${meta.disclaimer}</span>`;
      this.attributionEl.classList.remove("hidden");
    }

    _updateLegend(visible, title, cMin, cMax, decimals) {
      if (!this.legendEl) return;
      if (!visible) {
        this.legendEl.classList.add("hidden");
        return;
      }
      this.legendEl.classList.remove("hidden");
      if (this.legendTitleEl) this.legendTitleEl.textContent = title;
      if (this.legendBarEl) {
        const ctx = this.legendBarEl.getContext("2d");
        const h = this.legendBarEl.height;
        const w = this.legendBarEl.width;
        for (let y = 0; y < h; y++) {
          const t = 1 - y / (h - 1);
          const [r, g, b] = turboRGB(t);
          ctx.fillStyle = `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
          ctx.fillRect(0, y, w, 1);
        }
      }
      if (this.legendTicksEl) {
        const ticks = 5;
        this.legendTicksEl.innerHTML = "";
        for (let i = 0; i < ticks; i++) {
          const val = cMax - (i / (ticks - 1)) * (cMax - cMin);
          const span = document.createElement("span");
          span.textContent = val.toFixed(decimals);
          this.legendTicksEl.appendChild(span);
        }
      }
    }

    _rebuildCompass() {
      disposeGroup(this.compassGroup);
      if (!this.enu) return;
      const horizSpan = Math.max(this.enu.spanX, this.enu.spanZ, 100);
      const radius = horizSpan * 0.62;
      const ringPts = [];
      const segs = 96;
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        ringPts.push(new THREE.Vector3(Math.cos(a) * radius, 0.2, Math.sin(a) * radius));
      }
      const ringGeom = new THREE.BufferGeometry().setFromPoints(ringPts);
      const ringMat = new THREE.LineBasicMaterial({ color: 0x6e7681, transparent: true, opacity: 0.28 });
      this.compassGroup.add(new THREE.Line(ringGeom, ringMat));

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
        this.compassGroup.add(sprite);
      }
    }

    async _rebuildBasemap() {
      const token = ++this.basemapToken;
      disposeGroup(this.basemapGroup);
      this._updateAttribution();
      if (!this.enu) return;

      const provider = this.options.basemap;
      const meta = BASEMAP_META[provider];
      if (!meta) return;

      const pad = 0.25;
      const latSpan = Math.max(this.enu.maxLat - this.enu.minLat, 0.005);
      const lonSpan = Math.max(this.enu.maxLon - this.enu.minLon, 0.005);
      const minLat = this.enu.minLat - latSpan * pad;
      const maxLat = this.enu.maxLat + latSpan * pad;
      const minLon = this.enu.minLon - lonSpan * pad;
      const maxLon = this.enu.maxLon + lonSpan * pad;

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
          loads.push(
            new Promise((resolve) => {
              const img = new Image();
              img.crossOrigin = "anonymous";
              img.onload = () => {
                ctx.drawImage(img, (tx - x0) * TILE_SIZE, (ty - y0) * TILE_SIZE);
                resolve(true);
              };
              img.onerror = () => resolve(false);
              img.src = `/api/tiles/${provider}/${z}/${tx}/${ty}.png`;
            })
          );
        }
      }

      const results = await Promise.all(loads);
      if (token !== this.basemapToken || this._disposed) return;

      const okCount = results.filter(Boolean).length;
      if (okCount === 0) {
        this.onStatus("Basemap tiles unavailable (offline or tile proxy unreachable)");
        return;
      }

      const westLon = tileXToLon(x0, z);
      const eastLon = tileXToLon(x1 + 1, z);
      const northLat = tileYToLat(y0, z);
      const southLat = tileYToLat(y1 + 1, z);

      const xMinM = (((westLon - this.enu.centerLon) * Math.PI) / 180) * EARTH_RADIUS_M * this.enu.cosLat;
      const xMaxM = (((eastLon - this.enu.centerLon) * Math.PI) / 180) * EARTH_RADIUS_M * this.enu.cosLat;
      const zMinM = -(((northLat - this.enu.centerLat) * Math.PI) / 180) * EARTH_RADIUS_M;
      const zMaxM = -(((southLat - this.enu.centerLat) * Math.PI) / 180) * EARTH_RADIUS_M;

      const tex = new THREE.CanvasTexture(canvas);
      tex.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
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
      this.basemapGroup.add(mesh);
    }

    _getActiveIndices() {
      const dists = this.enu.distsM;
      const n = dists.length;
      if (!this.options.cropRangeKm) {
        const all = new Array(n);
        for (let i = 0; i < n; i++) all[i] = i;
        return all;
      }
      const loM = this.options.cropRangeKm[0] * 1000;
      const hiM = this.options.cropRangeKm[1] * 1000;
      const idx = [];
      for (let i = 0; i < n; i++) {
        if (dists[i] >= loM && dists[i] <= hiM) idx.push(i);
      }
      if (idx.length < 2) {
        let nearest = 0;
        let bestD = Infinity;
        for (let i = 0; i < n; i++) {
          const d = Math.abs(dists[i] - loM);
          if (d < bestD) { bestD = d; nearest = i; }
        }
        const i0 = Math.max(0, Math.min(nearest, n - 2));
        return [i0, i0 + 1];
      }
      return idx;
    }

    _rebuildRouteGeometry() {
      disposeGroup(this.routeGroup);
      if (!this.enu || !this.gradients) return;

      const rawIdx = this._getActiveIndices();
      const pts = [];
      const elevs = [];
      const distsM = [];
      const pointGrades = [];

      for (const i of rawIdx) {
        const v = new THREE.Vector3(this.enu.xs[i], this.enu.ys[i], this.enu.zs[i]);
        if (pts.length > 0 && v.distanceTo(pts[pts.length - 1]) < 1e-4) continue;
        pts.push(v);
        elevs.push(this.enu.elevs[i]);
        distsM.push(this.enu.distsM[i]);
        pointGrades.push(this.gradients.pointGrades[i]);
      }
      if (pts.length < 2) return;

      const renderType = this.options.renderType || "ribbon";
      const colorMode = this.options.colorMode || "gradient";
      const stepM = Math.max(10, Number(this.options.gradeStepM) || 100);
      const roadWidthM = Math.max(0.5, Number(this.options.roadWidthM) || 8);

      let ribbonColors;
      let curtainTopColors;
      let curtainBotColors;

      if (colorMode === "custom" && typeof this.options.colorResolver === "function") {
        ribbonColors = distsM.map((d, idx) => this.options.colorResolver(d, elevs[idx], pointGrades[idx]));
        curtainTopColors = ribbonColors;
        curtainBotColors = ribbonColors;
        this._updateLegend(false);
      } else if (colorMode === "elev") {
        const cMin = this.enu.minEle;
        const cMax = Math.max(this.enu.maxEle, this.enu.minEle + 1);
        const span = Math.max(1e-6, cMax - cMin);
        const botColor = turboRGB(0);
        ribbonColors = elevs.map((e) => turboRGB((e - cMin) / span));
        curtainTopColors = ribbonColors;
        curtainBotColors = elevs.map(() => botColor);
        this._updateLegend(true, "Elevation (m)", cMin, cMax, 0);
      } else {
        // Default: binned gradient
        let minG = Infinity;
        for (const g of this.gradients.binGrades) if (g < minG) minG = g;
        const cMin = minG < -1.0 ? -5.0 : 0.0;
        const cMax = 15.0;
        const span = Math.max(1e-6, cMax - cMin);
        ribbonColors = pointGrades.map((g) => turboRGB((g - cMin) / span));
        curtainTopColors = ribbonColors;
        curtainBotColors = ribbonColors;
        this._updateLegend(true, `Gradient (%) (${stepM} m)`, cMin, cMax, 1);
      }

      const showRibbon = renderType === "ribbon" || renderType === "both";
      const showCurtain = renderType === "curtain" || renderType === "both";

      if (showRibbon) {
        const geom = buildRibbonGeometry(pts, ribbonColors, roadWidthM * 0.5, RIBBON_DEPTH_M);
        const mat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
        this.routeGroup.add(new THREE.Mesh(geom, mat));
      }

      if (showCurtain) {
        const geom = buildCurtainGeometry(pts, curtainTopColors, curtainBotColors);
        const mat = new THREE.MeshBasicMaterial({
          vertexColors: true,
          side: THREE.DoubleSide,
          transparent: showRibbon,
          opacity: showRibbon ? 0.72 : 1.0,
        });
        this.routeGroup.add(new THREE.Mesh(geom, mat));
      }

      // Ground trace on y = 0
      const groundPts = pts.map((p) => new THREE.Vector3(p.x, 0.3, p.z));
      const groundGeom = new THREE.BufferGeometry().setFromPoints(groundPts);
      const groundMat = new THREE.LineBasicMaterial({
        color: this.options.basemap === "none" ? 0x7d8590 : 0x11161d,
        transparent: true,
        opacity: 0.75,
      });
      this.routeGroup.add(new THREE.Line(groundGeom, groundMat));

      if (this.options.showStartEndMarkers) {
        const r = Math.max(this.getSceneSpan() * 0.0085, 4.5);
        const startMesh = new THREE.Mesh(
          new THREE.SphereGeometry(r, 16, 12),
          new THREE.MeshLambertMaterial({ color: 0x2ea043 })
        );
        startMesh.position.copy(pts[0]);
        const endMesh = new THREE.Mesh(
          new THREE.SphereGeometry(r, 16, 12),
          new THREE.MeshLambertMaterial({ color: 0xf85149 })
        );
        endMesh.position.copy(pts[pts.length - 1]);
        this.routeGroup.add(startMesh, endMesh);
      }
    }

    _rebuildOverlay() {
      disposeGroup(this.overlayGroup);
      if (!this.enu || typeof this.options.overlayBuilder !== "function") return;
      this.options.overlayBuilder(this.overlayGroup, this);
    }
  }

  global.Gpx3DViewer = {
    BASEMAP_META,
    turboRGB,
    hexToRgb01,
    projectPointsToENU,
    computeBinnedGradients,
    buildRibbonGeometry,
    buildCurtainGeometry,
    disposeGroup,
    Route3DViewport,
  };
})(window);
