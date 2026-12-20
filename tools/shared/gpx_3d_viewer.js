/* Shared Three.js 3D GPX route visualization engine with camera-centered free-look & X/Y pan controls. */
(function (global) {
  "use strict";

  const EARTH_RADIUS_M = 6371008.8;
  const TILE_SIZE = 256;
  const RIBBON_DEPTH_M = 0.2;
  const MAX_PITCH = (89 * Math.PI) / 180;
  const LOOK_RAD_PER_PX = 0.0045;

  const BASEMAP_META = {
    osm: {
      maxZoom: 17,
      baseMaxTiles: 16,
      corridorMaxTiles: 48,
      corridorZoomBoost: 1,
      attributionHtml:
        'Map data &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a> ' +
        '(<a href="https://opendatacommons.org/licenses/odbl/" target="_blank" rel="noopener noreferrer">ODbL</a>)',
      disclaimer:
        "Local dev inspection only. Public OSM tiles are cached locally; do not use for bulk scraping or high-volume redistribution.",
    },
    topo: {
      maxZoom: 15,
      baseMaxTiles: 16,
      corridorMaxTiles: 48,
      corridorZoomBoost: 1,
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
      baseMaxTiles: 25,
      corridorMaxTiles: 64,
      corridorZoomBoost: 2,
      attributionHtml:
        'Powered by <a href="https://www.esri.com" target="_blank" rel="noopener noreferrer">Esri</a> &mdash; ' +
        "Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community",
      disclaimer:
        "For non-commercial/dev visual reference only. Imagery subject to Esri World Imagery terms of use; do not redistribute cached tiles.",
    },
    dem: {
      maxZoom: 14,
      attributionHtml:
        'Elevation tiles: <a href="https://registry.opendata.aws/terrain-tiles/" target="_blank" rel="noopener noreferrer">Mapzen / AWS Open Data Terrarium</a> (SRTM, EU-DEM, GMTED, NED)',
      disclaimer:
        "Local dev inspection only. Public Terrarium elevation tiles are cached locally.",
    },
  };

  const TERRAIN_SEGMENTS = 128;
  const TRAIL_TERRAIN_LIFT_M = 2.5;
  const UPWIND_SECTOR_OFFSETS_DEG = [-15, -7.5, 0, 7.5, 15];
  const UPWIND_SECTOR_WEIGHTS = [0.15, 0.2, 0.3, 0.2, 0.15];
  const UPWIND_DISTANCES_M = [30, 60, 100, 160, 250, 400, 650, 1000];
  const TERRAIN_WIND_MIN_EXPOSURE = 0.25;
  const TERRAIN_WIND_REF_HORIZON_DEG = 18.0;
  const TERRAIN_WIND_EXPONENT = 1.3;
  const WIND_STREAMLINE_COUNT = 120;
  const WIND_TRAIL_SEGMENTS = 5;

  function decodeTerrariumCanvas(canvas) {
    const w = canvas.width;
    const h = canvas.height;
    const ctx = canvas.getContext("2d");
    const rgba = ctx.getImageData(0, 0, w, h).data;
    const elevs = new Float32Array(w * h);
    for (let i = 0, p = 0; i < elevs.length; i++, p += 4) {
      elevs[i] = rgba[p] * 256 + rgba[p + 1] + rgba[p + 2] / 256 - 32768;
    }
    return { width: w, height: h, elevs };
  }

  function sampleDemBilinear(dem, lat, lon) {
    const fx = (lonToTileX(lon, dem.z) - dem.x0) * TILE_SIZE - 0.5;
    const fy = (latToTileY(lat, dem.z) - dem.y0) * TILE_SIZE - 0.5;
    const x0 = Math.max(0, Math.min(dem.width - 1, Math.floor(fx)));
    const y0 = Math.max(0, Math.min(dem.height - 1, Math.floor(fy)));
    const x1 = Math.max(0, Math.min(dem.width - 1, x0 + 1));
    const y1 = Math.max(0, Math.min(dem.height - 1, y0 + 1));
    const tx = Math.max(0, Math.min(1, fx - x0));
    const ty = Math.max(0, Math.min(1, fy - y0));

    const e00 = dem.elevs[y0 * dem.width + x0];
    const e10 = dem.elevs[y0 * dem.width + x1];
    const e01 = dem.elevs[y1 * dem.width + x0];
    const e11 = dem.elevs[y1 * dem.width + x1];
    const top = e00 + (e10 - e00) * tx;
    const bot = e01 + (e11 - e01) * tx;
    return top + (bot - top) * ty;
  }

  function sampleDemBilinearInBounds(dem, lat, lon) {
    if (!dem || !dem.elevs) return null;
    if (lat < dem.southLat || lat > dem.northLat || lon < dem.westLon || lon > dem.eastLon) {
      return null;
    }
    const v = sampleDemBilinear(dem, lat, lon);
    return Number.isFinite(v) ? v : null;
  }

  function horizonAngleToExposure(
    sxDeg,
    minExposure = TERRAIN_WIND_MIN_EXPOSURE,
    refAngleDeg = TERRAIN_WIND_REF_HORIZON_DEG,
    exponent = TERRAIN_WIND_EXPONENT
  ) {
    if (!Number.isFinite(sxDeg) || sxDeg <= 0) return 1.0;
    const decay = Math.exp(-Math.pow(sxDeg / refAngleDeg, exponent));
    return minExposure + (1.0 - minExposure) * decay;
  }

  function computeUpwindTerrainExposure(dem, lat, lon, windFromDeg) {
    const originEle = sampleDemBilinearInBounds(dem, lat, lon);
    if (originEle === null) {
      return { upwindHorizonDeg: 0, exposure: 1.0, validSamples: 0 };
    }
    const cosLat = Math.max(1e-6, Math.cos((lat * Math.PI) / 180));
    const radToDeg = 180 / Math.PI;
    let weightedSx = 0;
    let weightSum = 0;
    let validSamples = 0;

    for (let r = 0; r < UPWIND_SECTOR_OFFSETS_DEG.length; r++) {
      const azRad = (((windFromDeg + UPWIND_SECTOR_OFFSETS_DEG[r]) % 360) * Math.PI) / 180;
      const dNorth = Math.cos(azRad);
      const dEast = Math.sin(azRad);
      let rayMaxDeg = -90;
      let hasSample = false;

      for (let k = 0; k < UPWIND_DISTANCES_M.length; k++) {
        const distM = UPWIND_DISTANCES_M[k];
        const sLat = lat + (dNorth * distM / EARTH_RADIUS_M) * radToDeg;
        const sLon = lon + (dEast * distM / (EARTH_RADIUS_M * cosLat)) * radToDeg;
        const ele = sampleDemBilinearInBounds(dem, sLat, sLon);
        if (ele === null) continue;
        const angDeg = Math.atan2(ele - originEle, distM) * radToDeg;
        if (angDeg > rayMaxDeg) rayMaxDeg = angDeg;
        hasSample = true;
        validSamples++;
      }

      if (hasSample) {
        const w = UPWIND_SECTOR_WEIGHTS[r];
        weightedSx += w * rayMaxDeg;
        weightSum += w;
      }
    }

    if (weightSum <= 0) {
      return { upwindHorizonDeg: 0, exposure: 1.0, validSamples: 0 };
    }
    const sxDeg = weightedSx / weightSum;
    return {
      upwindHorizonDeg: sxDeg,
      exposure: horizonAngleToExposure(sxDeg),
      validSamples,
    };
  }

  async function fetchDemGridForPoints(points) {
    if (!points || points.length < 2) return null;
    let minLat = Infinity, maxLat = -Infinity;
    let minLon = Infinity, maxLon = -Infinity;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }
    if (!Number.isFinite(minLat) || !Number.isFinite(minLon)) return null;
    const pad = 0.25;
    const latSpan = Math.max(maxLat - minLat, 0.005);
    const lonSpan = Math.max(maxLon - minLon, 0.005);
    const qMinLat = minLat - latSpan * pad;
    const qMaxLat = maxLat + latSpan * pad;
    const qMinLon = minLon - lonSpan * pad;
    const qMaxLon = maxLon + lonSpan * pad;
    const { z, x0, x1, y0, y1 } = chooseZoom(qMinLat, qMaxLat, qMinLon, qMaxLon, BASEMAP_META.dem.maxZoom);
    const cols = x1 - x0 + 1;
    const rows = y1 - y0 + 1;
    const canvas = document.createElement("canvas");
    canvas.width = cols * TILE_SIZE;
    canvas.height = rows * TILE_SIZE;
    const ctx = canvas.getContext("2d");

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
            img.src = `/api/tiles/dem/${z}/${tx}/${ty}.png`;
          })
        );
      }
    }
    const results = await Promise.all(loads);
    if (results.filter(Boolean).length === 0) return null;
    const decoded = decodeTerrariumCanvas(canvas);
    return Object.assign(decoded, {
      z,
      x0,
      y0,
      westLon: tileXToLon(x0, z),
      eastLon: tileXToLon(x1 + 1, z),
      northLat: tileYToLat(y0, z),
      southLat: tileYToLat(y1 + 1, z),
    });
  }

  function buildShadedDemCanvas(dem, minEle, maxEle) {
    const outW = Math.min(dem.width, 512);
    const outH = Math.min(dem.height, 512);
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    const imgData = ctx.createImageData(outW, outH);
    const data = imgData.data;
    const span = Math.max(10, maxEle - minEle);

    // Subtle alpine hypsometric palette: deep slate -> muted olive -> stone -> light ridge
    const stops = [
      [0.0, [34, 48, 56]],
      [0.35, [58, 76, 66]],
      [0.7, [104, 102, 92]],
      [1.0, [182, 188, 194]],
    ];

    function sampleRamp(t) {
      const c = Math.max(0, Math.min(1, t));
      for (let i = 0; i < stops.length - 1; i++) {
        const [t0, rgb0] = stops[i];
        const [t1, rgb1] = stops[i + 1];
        if (c <= t1) {
          const k = (c - t0) / Math.max(1e-6, t1 - t0);
          return [
            rgb0[0] + (rgb1[0] - rgb0[0]) * k,
            rgb0[1] + (rgb1[1] - rgb0[1]) * k,
            rgb0[2] + (rgb1[2] - rgb0[2]) * k,
          ];
        }
      }
      return stops[stops.length - 1][1];
    }

    const scaleX = dem.width / outW;
    const scaleY = dem.height / outH;
    for (let y = 0; y < outH; y++) {
      const sy = Math.min(dem.height - 1, Math.floor(y * scaleY));
      const sy0 = Math.max(0, sy - 1);
      const sy1 = Math.min(dem.height - 1, sy + 1);
      for (let x = 0; x < outW; x++) {
        const sx = Math.min(dem.width - 1, Math.floor(x * scaleX));
        const sx0 = Math.max(0, sx - 1);
        const sx1 = Math.min(dem.width - 1, sx + 1);
        const ele = dem.elevs[sy * dem.width + sx];
        const dzdx = (dem.elevs[sy * dem.width + sx1] - dem.elevs[sy * dem.width + sx0]) * 0.04;
        const dzdy = (dem.elevs[sy1 * dem.width + sx] - dem.elevs[sy0 * dem.width + sx]) * 0.04;
        // NW directional hillshade
        const nx = -dzdx;
        const ny = dzdy;
        const nz = 1.0;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        const shade = Math.max(0.45, Math.min(1.0, 0.5 + 0.5 * ((-0.5 * nx + 0.5 * ny + 0.707 * nz) / nLen)));
        const [r, g, b] = sampleRamp((ele - minEle) / span);
        const idx = (y * outW + x) * 4;
        data[idx] = Math.min(255, Math.round(r * shade));
        data[idx + 1] = Math.min(255, Math.round(g * shade));
        data[idx + 2] = Math.min(255, Math.round(b * shade));
        data[idx + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    return canvas;
  }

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

  function computeBoundingCircleXZ(xs, zs) {
    const n = xs ? xs.length : 0;
    if (n === 0) return { cx: 0, cz: 0, radius: 50 };
    if (n === 1) return { cx: xs[0], cz: zs[0], radius: 50 };

    const pts = new Array(n);
    for (let i = 0; i < n; i++) pts[i] = [xs[i], zs[i]];

    function distSq(ax, az, bx, bz) {
      const dx = ax - bx;
      const dz = az - bz;
      return dx * dx + dz * dz;
    }

    function circle2(a, b) {
      return {
        cx: 0.5 * (a[0] + b[0]),
        cz: 0.5 * (a[1] + b[1]),
        r2: 0.25 * distSq(a[0], a[1], b[0], b[1]),
      };
    }

    function circle3(a, b, c) {
      const ax = a[0], az = a[1];
      const bx = b[0], bz = b[1];
      const cx = c[0], cz = c[1];
      const d = 2 * (ax * (bz - cz) + bx * (cz - az) + cx * (az - bz));
      if (Math.abs(d) < 1e-9) return null;
      const a2 = ax * ax + az * az;
      const b2 = bx * bx + bz * bz;
      const c2 = cx * cx + cz * cz;
      const ux = (a2 * (bz - cz) + b2 * (cz - az) + c2 * (az - bz)) / d;
      const uz = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
      return { cx: ux, cz: uz, r2: distSq(ux, uz, ax, az) };
    }

    let c = { cx: pts[0][0], cz: pts[0][1], r2: 0 };
    const eps = 1e-6;
    for (let i = 1; i < n; i++) {
      const p = pts[i];
      if (distSq(p[0], p[1], c.cx, c.cz) <= c.r2 + eps) continue;
      c = { cx: p[0], cz: p[1], r2: 0 };
      for (let j = 0; j < i; j++) {
        const q = pts[j];
        if (distSq(q[0], q[1], c.cx, c.cz) <= c.r2 + eps) continue;
        c = circle2(p, q);
        for (let k = 0; k < j; k++) {
          const r = pts[k];
          if (distSq(r[0], r[1], c.cx, c.cz) <= c.r2 + eps) continue;
          const c3 = circle3(p, q, r);
          if (c3) c = c3;
        }
      }
    }
    return { cx: c.cx, cz: c.cz, radius: Math.max(Math.sqrt(c.r2), 10) };
  }

  function makeRiderLabelSprite(text, color) {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");
    ctx.font = "600 26px Inter, system-ui, sans-serif";
    const metrics = ctx.measureText(text);
    const padX = 14;
    const boxW = Math.min(248, Math.max(64, metrics.width + padX * 2));
    const boxX = (256 - boxW) * 0.5;
    ctx.fillStyle = "rgba(15, 20, 25, 0.88)";
    ctx.strokeStyle = color || "#5f96ff";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.rect(boxX, 10, boxW, 44);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#edf2f7";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, 128, 33, boxW - 12);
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
      if (!window.THREE) {
        throw new Error("Three.js is required for 3D rendering.");
      }

      this.container = config.container;
      this.legendEl = config.legendEl || null;
      this.legendTitleEl = config.legendTitleEl || null;
      this.legendBarEl = config.legendBarEl || null;
      this.legendTicksEl = config.legendTicksEl || null;
      this.attributionEl = config.attributionEl || null;
      this.onStatus = typeof config.onStatus === "function" ? config.onStatus : () => {};
      this.onDemReady = typeof config.onDemReady === "function" ? config.onDemReady : null;
      this.shouldSuppressPan = typeof config.shouldSuppressPan === "function" ? config.shouldSuppressPan : null;

      this.options = Object.assign(
        {
          renderType: "combined",
          colorMode: "gradient",
          gradeStepM: 100,
          basemap: "osm",
          terrain3d: true,
          showWind: false,
          roadWidthM: 8,
          zScale: 1,
          showStartEndMarkers: true,
          colorResolver: null,
          overlayBuilder: null,
          cropRangeKm: null,
        },
        config.options || {}
      );

      this.windField = {
        speedMS: 0,
        directionDeg: 270,
        terrainCover: true,
      };
      this._windState = null;
      this._lastAnimMs = 0;

      // Smooth TV-helicopter rider follow camera with climb-aware zoom limits
      this.onFollowChange = typeof config.onFollowChange === "function" ? config.onFollowChange : null;
      this._follow = {
        enabled: false,
        mode: "fixed", // "fixed" (helicopter bearing) | "chase" (damped behind rider)
        distanceM: 320,
        pitch: -0.52,
        rawTarget: null,
        smoothedTarget: null,
        headingRad: null,
      };

      this.points = null;
      this.enu = null;
      this.gradients = null;
      this.basemapToken = 0;
      this._demCache = null;
      this._demCacheKey = null;
      this._demActiveOffsetM = 0;
      this._terrainMeshActive = false;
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

      // Surface-centric navigation: cursor-anchored pan, cursor-pivot orbit, cursor-targeted zoom.
      // Three.js is Y-up right-handed: +X = East, +Y = Up, -Z = North.
      // yaw = 0 looks North (-Z); yaw = +pi/2 looks East (+X); pitch < 0 looks down.
      this.camState = {
        pos: new THREE.Vector3(0, 1200, 1600),
        yaw: 0,
        pitch: -0.65,
        sceneSpan: 1000,
        focusY: 0,
      };
      this._dragMode = null; // "pan" | "orbit"
      this._lastX = 0;
      this._lastY = 0;
      this._raycaster = new THREE.Raycaster();
      this._orbitPivot = null;
      this._panAnchor = null;
      this._panPlane = null;
      this._lastSurfaceDist = 1000;
      this._bindCameraControls();

      // Normalized scene lighting (ambient + directional <= 1.0) so bright OSM/Topo
      // basemaps draped on 3D DEM terrain never clip to pure white on sun-facing slopes.
      this.scene.add(new THREE.AmbientLight(0xffffff, 0.58));
      const dirLight = new THREE.DirectionalLight(0xffffff, 0.42);
      dirLight.position.set(4000, 9000, 5000);
      this.scene.add(dirLight);

      this.basemapGroup = new THREE.Group();
      this.compassGroup = new THREE.Group();
      this.routeGroup = new THREE.Group();
      this.overlayGroup = new THREE.Group();
      this.riderMarkersGroup = new THREE.Group();
      this.windGroup = new THREE.Group();
      this.windGroup.visible = false;
      this._riderMarkerPool = new Map();

      this._pivotIndicator = new THREE.Mesh(
        new THREE.SphereGeometry(1, 14, 12),
        new THREE.MeshBasicMaterial({
          color: 0x7cc4ff,
          transparent: true,
          opacity: 0.85,
          depthTest: false,
        })
      );
      this._pivotIndicator.renderOrder = 999;
      this._pivotIndicator.visible = false;

      this.scene.add(
        this.basemapGroup,
        this.compassGroup,
        this.routeGroup,
        this.overlayGroup,
        this.riderMarkersGroup,
        this.windGroup,
        this._pivotIndicator
      );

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
      this._demCache = null;
      this._demCacheKey = null;
      this._demActiveOffsetM = 0;
      this._terrainMeshActive = false;
      this.enu = projectPointsToENU(this.points, zScale);
      this.gradients = computeBinnedGradients(this.enu.distsM, this.enu.elevs, stepM);

      this._rebuildCompass();
      this._rebuildRouteGeometry();
      this._rebuildOverlay();
      this._rebuildBasemap();
      this._rebuildWindSystem();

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
      const terrainChanged = Boolean(prev.terrain3d) !== Boolean(this.options.terrain3d);

      if (zChanged) {
        const zScale = Math.max(0.1, Number(this.options.zScale) || 1);
        this.enu = projectPointsToENU(this.points, zScale);
      }
      if (zChanged || stepChanged) {
        const stepM = Math.max(10, Number(this.options.gradeStepM) || 100);
        this.gradients = computeBinnedGradients(this.enu.distsM, this.enu.elevs, stepM);
      }
      const usesTerrain = this._usesTerrain3d();
      if (basemapChanged || terrainChanged || (zChanged && usesTerrain)) {
        this.basemapGroup.visible = true;
        this._rebuildBasemap();
      }

      if (prev.showWind !== this.options.showWind) {
        this._syncWindVisibility();
      }
      this._rebuildRouteGeometry();
      this._rebuildOverlay();
    }

    getDemGrid() {
      return this._demCache;
    }

    setWindField(field) {
      if (!field) return;
      if (Number.isFinite(Number(field.speedMS))) {
        this.windField.speedMS = Math.max(0, Number(field.speedMS));
      }
      if (Number.isFinite(Number(field.directionDeg))) {
        this.windField.directionDeg = ((Number(field.directionDeg) % 360) + 360) % 360;
      }
      if (field.terrainCover !== undefined) {
        this.windField.terrainCover = Boolean(field.terrainCover);
      }
      this._syncWindVisibility();
    }

    toggleWind() {
      this.options.showWind = !this.options.showWind;
      this._syncWindVisibility();
      this.onStatus(`Wind animation ${this.options.showWind ? "on" : "off"}`);
      return this.options.showWind;
    }

    _syncWindVisibility() {
      if (!this.windGroup) return;
      const active = Boolean(this.options.showWind) && Boolean(this.enu) && this.windField.speedMS > 0.05;
      this.windGroup.visible = active;
      if (active && !this._windState) {
        this._rebuildWindSystem();
      }
    }

    _rebuildWindSystem() {
      disposeGroup(this.windGroup);
      this._windState = null;
      if (!this.enu) return;

      const bc = computeBoundingCircleXZ(this.enu.xs, this.enu.zs);
      const radius = Math.max(bc.radius * 1.28, 280);
      const totalSegs = WIND_STREAMLINE_COUNT * WIND_TRAIL_SEGMENTS;
      const positions = new Float32Array(totalSegs * 2 * 3);
      const colors = new Float32Array(totalSegs * 2 * 3);
      const geom = new THREE.BufferGeometry();
      geom.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      const mat = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.44,
        depthWrite: false,
      });
      const lines = new THREE.LineSegments(geom, mat);
      lines.frustumCulled = false;
      this.windGroup.add(lines);

      const particles = [];
      for (let i = 0; i < WIND_STREAMLINE_COUNT; i++) {
        const angle = Math.random() * Math.PI * 2;
        const r = Math.sqrt(Math.random()) * radius;
        const life = 2.6 + Math.random() * 2.2;
        particles.push({
          x: bc.cx + Math.cos(angle) * r,
          z: bc.cz + Math.sin(angle) * r,
          heightOffset: 16 + Math.random() * 72,
          age: Math.random() * life,
          life,
          speedJitter: 0.8 + Math.random() * 0.4,
          exposure: 1.0,
          exposureTimer: Math.random() * 0.6,
        });
      }

      this._windState = {
        cx: bc.cx,
        cz: bc.cz,
        radius,
        positions,
        colors,
        geom,
        particles,
      };
      this._syncWindVisibility();
    }

    _updateWindAnimation(dtS) {
      if (!this.windGroup || !this.windGroup.visible || !this._windState || !this.enu) return;
      const ws = this._windState;
      const speedMS = this.windField.speedMS;
      if (speedMS <= 0.05) return;

      // Meteorological wind direction is "from"; particles blow toward (dir + 180) deg.
      const windToRad = (((this.windField.directionDeg + 180) % 360) * Math.PI) / 180;
      const dirX = Math.sin(windToRad);
      const dirZ = -Math.cos(windToRad);
      const perpX = -dirZ;
      const perpZ = dirX;

      const span = this.getSceneSpan();
      // Visual drift speed scales gently with wind speed & scene span so animation is readable at all climb sizes
      const visualSpeed = Math.max(span * 0.025, 18) * Math.min(2.6, 0.45 + speedMS * 0.16);
      const baseStreakLen = Math.max(span * 0.045, 32) * Math.min(1.8, 0.65 + speedMS * 0.08);
      const radToDeg = 180 / Math.PI;
      const hasDemShelter = Boolean(this.windField.terrainCover && this._demCache);
      const baseYFallback = this.enu.spanY * 0.35;

      const posArr = ws.positions;
      const colArr = ws.colors;
      let vIdx = 0;

      for (let i = 0; i < ws.particles.length; i++) {
        const p = ws.particles[i];
        p.age += dtS;
        p.exposureTimer -= dtS;

        if (hasDemShelter && p.exposureTimer <= 0) {
          p.exposureTimer = 0.45;
          const lon = this.enu.centerLon + (p.x * radToDeg) / (EARTH_RADIUS_M * this.enu.cosLat);
          const lat = this.enu.centerLat - (p.z * radToDeg) / EARTH_RADIUS_M;
          p.exposure = computeUpwindTerrainExposure(
            this._demCache,
            lat,
            lon,
            this.windField.directionDeg
          ).exposure;
        } else if (!hasDemShelter) {
          p.exposure = 1.0;
        }

        const localSpeed = visualSpeed * p.speedJitter * (0.45 + 0.55 * p.exposure);
        p.x += dirX * localSpeed * dtS;
        p.z += dirZ * localSpeed * dtS;

        const dxC = p.x - ws.cx;
        const dzC = p.z - ws.cz;
        const outOfBounds = dxC * dxC + dzC * dzC > ws.radius * ws.radius * 1.1;
        if (p.age >= p.life || outOfBounds) {
          if (outOfBounds && p.age < p.life) {
            // Wrap smoothly to the upwind edge along the same lateral lane
            const lateral = (Math.random() * 2 - 1) * ws.radius * 0.92;
            const along = -Math.sqrt(Math.max(0, ws.radius * ws.radius - lateral * lateral));
            p.x = ws.cx + dirX * along + perpX * lateral;
            p.z = ws.cz + dirZ * along + perpZ * lateral;
          } else {
            // Respawn uniformly across the entire route disk so full segment stays covered
            const angle = Math.random() * Math.PI * 2;
            const r = Math.sqrt(Math.random()) * ws.radius;
            p.x = ws.cx + Math.cos(angle) * r;
            p.z = ws.cz + Math.sin(angle) * r;
          }
          p.age = 0;
          p.life = 2.6 + Math.random() * 2.2;
          p.exposureTimer = 0;
        }

        const lifePhase = Math.sin(Math.PI * Math.max(0, Math.min(1, p.age / p.life)));
        const streakLen = baseStreakLen * (0.55 + 0.45 * p.exposure);
        const segLen = streakLen / WIND_TRAIL_SEGMENTS;
        const intensity = lifePhase * (0.35 + 0.65 * p.exposure);

        // Pale cyan-ice color (soft & non-intrusive on both light OSM and dark satellite/DEM)
        const baseR = 0.64 * intensity;
        const baseG = 0.84 * intensity;
        const baseB = 1.0 * intensity;

        for (let s = 0; s < WIND_TRAIL_SEGMENTS; s++) {
          const t0 = s / WIND_TRAIL_SEGMENTS;
          const t1 = (s + 1) / WIND_TRAIL_SEGMENTS;
          const x0 = p.x - dirX * (s * segLen);
          const z0 = p.z - dirZ * (s * segLen);
          const x1 = p.x - dirX * ((s + 1) * segLen);
          const z1 = p.z - dirZ * ((s + 1) * segLen);

          const g0 = this._terrainHeightAtWorldXZ(x0, z0);
          const g1 = this._terrainHeightAtWorldXZ(x1, z1);
          const y0 = (g0 !== null ? g0 : baseYFallback) + p.heightOffset;
          const y1 = (g1 !== null ? g1 : baseYFallback) + p.heightOffset;

          // Taper brightness: subtle tip -> bright near head -> smooth fade to 0 at tail
          const w0 = (1 - t0) * (s === 0 ? 0.75 : 1.0);
          const w1 = 1 - t1;

          posArr[vIdx] = x0;
          posArr[vIdx + 1] = y0;
          posArr[vIdx + 2] = z0;
          colArr[vIdx] = baseR * w0;
          colArr[vIdx + 1] = baseG * w0;
          colArr[vIdx + 2] = baseB * w0;
          vIdx += 3;

          posArr[vIdx] = x1;
          posArr[vIdx + 1] = y1;
          posArr[vIdx + 2] = z1;
          colArr[vIdx] = baseR * w1;
          colArr[vIdx + 1] = baseG * w1;
          colArr[vIdx + 2] = baseB * w1;
          vIdx += 3;
        }
      }

      ws.geom.attributes.position.needsUpdate = true;
      ws.geom.attributes.color.needsUpdate = true;
    }

    _usesTerrain3d() {
      return this.options.basemap === "dem" || (Boolean(this.options.terrain3d) && this.options.basemap !== "none");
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

    _displayYAtIndex(i) {
      if (this._terrainMeshActive && this._demCache && this.points && this.points[i]) {
        const zScale = Math.max(0.1, Number(this.options.zScale) || 1);
        const p = this.points[i];
        const demEle = sampleDemBilinear(this._demCache, p.lat, p.lon);
        if (Number.isFinite(demEle)) {
          return (demEle + this._demActiveOffsetM - this.enu.minEle) * zScale + TRAIL_TERRAIN_LIFT_M;
        }
      }
      return this.enu.ys[i];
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
      const yLo = this._displayYAtIndex(lo);
      const yHi = this._displayYAtIndex(hi);
      return new THREE.Vector3(
        this.enu.xs[lo] + t * (this.enu.xs[hi] - this.enu.xs[lo]),
        yLo + t * (yHi - yLo),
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
        projected.set(this.enu.xs[i], this._displayYAtIndex(i), this.enu.zs[i]).project(this.camera);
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

    pickOverlayObject(event, screenRadiusPx = 16) {
      if (!this.renderer || !this.camera || !this.overlayGroup || this.overlayGroup.children.length === 0) {
        return null;
      }
      const rect = this.renderer.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;

      const ndcX = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      const ndcY = -((event.clientY - rect.top) / rect.height) * 2 + 1;

      const raycaster = new THREE.Raycaster();
      raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
      const hits = raycaster.intersectObjects(this.overlayGroup.children, false);
      if (hits.length > 0) {
        return hits[0].object;
      }

      // Screen-space fallback so small orbs remain easy to grab when zoomed out
      const localX = event.clientX - rect.left;
      const localY = event.clientY - rect.top;
      const maxSq = screenRadiusPx * screenRadiusPx;
      const proj = new THREE.Vector3();
      let bestObj = null;
      let bestSq = maxSq;

      for (const obj of this.overlayGroup.children) {
        proj.copy(obj.position).project(this.camera);
        if (proj.z < -1 || proj.z > 1) continue;
        const sx = (proj.x * 0.5 + 0.5) * rect.width;
        const sy = (-proj.y * 0.5 + 0.5) * rect.height;
        const sq = (sx - localX) * (sx - localX) + (sy - localY) * (sy - localY);
        if (sq <= bestSq) {
          bestSq = sq;
          bestObj = obj;
        }
      }
      return bestObj;
    }

    _getForwardVec() {
      const cp = Math.cos(this.camState.pitch);
      return new THREE.Vector3(
        Math.sin(this.camState.yaw) * cp,
        Math.sin(this.camState.pitch),
        -Math.cos(this.camState.yaw) * cp
      );
    }

    _applyCameraState() {
      const fwd = this._getForwardVec();
      this.camera.position.copy(this.camState.pos);
      this.camera.up.set(0, 1, 0);
      this.camera.lookAt(
        this.camState.pos.x + fwd.x,
        this.camState.pos.y + fwd.y,
        this.camState.pos.z + fwd.z
      );
    }

    _setCameraLookAt(posVec, targetVec) {
      this.camState.pos.copy(posVec);
      const dir = targetVec.clone().sub(posVec);
      const len = dir.length();
      if (len > 1e-6) {
        dir.divideScalar(len);
        this.camState.pitch = Math.max(
          -MAX_PITCH,
          Math.min(MAX_PITCH, Math.asin(Math.max(-1, Math.min(1, dir.y))))
        );
        const horiz = Math.hypot(dir.x, dir.z);
        if (horiz > 1e-6) {
          this.camState.yaw = Math.atan2(dir.x, -dir.z);
        }
      }
      this._applyCameraState();
    }

    _pointerToNdc(clientX, clientY) {
      const rect = this.renderer.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return new THREE.Vector2(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1
      );
    }

    _terrainHeightAtWorldXZ(worldX, worldZ) {
      if (!this._terrainMeshActive || !this._demCache || !this.enu) return null;
      const radToDeg = 180 / Math.PI;
      const lon = this.enu.centerLon + (worldX * radToDeg) / (EARTH_RADIUS_M * this.enu.cosLat);
      const lat = this.enu.centerLat - (worldZ * radToDeg) / EARTH_RADIUS_M;
      const demEle = sampleDemBilinear(this._demCache, lat, lon);
      if (!Number.isFinite(demEle)) return null;
      const zScale = Math.max(0.1, Number(this.options.zScale) || 1);
      return (demEle + this._demActiveOffsetM - this.enu.minEle) * zScale;
    }

    _pickSurfacePoint(clientX, clientY) {
      const ndc = this._pointerToNdc(clientX, clientY);
      const fallbackDist = Math.max(this._lastSurfaceDist || this.camState.sceneSpan * 0.75, 20);
      if (!ndc) {
        const fwd = this._getForwardVec();
        return {
          point: this.camState.pos.clone().addScaledVector(fwd, fallbackDist),
          hitSurface: false,
        };
      }

      this._raycaster.setFromCamera(ndc, this.camera);
      const targets = [];
      if (this.basemapGroup && this.basemapGroup.visible && this.basemapGroup.children.length > 0) {
        targets.push(...this.basemapGroup.children);
      }
      if (this.routeGroup && this.routeGroup.children.length > 0) {
        targets.push(...this.routeGroup.children);
      }

      if (targets.length > 0) {
        const hits = this._raycaster.intersectObjects(targets, false);
        if (hits.length > 0) {
          this._lastSurfaceDist = Math.max(5, hits[0].distance);
          return { point: hits[0].point.clone(), hitSurface: true };
        }
      }

      const focusPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -this.camState.focusY);
      const planeHit = new THREE.Vector3();
      if (this._raycaster.ray.intersectPlane(focusPlane, planeHit)) {
        const dist = this.camState.pos.distanceTo(planeHit);
        const maxDist = Math.max(this.camState.sceneSpan * 15, 10000);
        if (dist > 1 && dist < maxDist) {
          this._lastSurfaceDist = dist;
          return { point: planeHit, hitSurface: false };
        }
      }

      const pt = new THREE.Vector3();
      this._raycaster.ray.at(fallbackDist, pt);
      return { point: pt, hitSurface: false };
    }

    getFollowDistanceBounds() {
      const span = this.getSceneSpan();
      // Min 90 m avoids blocky 30 m DEM triangles / z17 sat pixels; max scales to climb span (capped at 2.2 km)
      const minDist = 90;
      const maxDist = Math.round(Math.min(Math.max(span * 0.85, 650), 2200));
      const defaultDist = Math.round(Math.max(minDist + 40, Math.min(maxDist * 0.42, 340)));
      return { minDist, maxDist, defaultDist };
    }

    setFollowCamera(cfg) {
      if (!cfg) return;
      const bounds = this.getFollowDistanceBounds();
      const wasEnabled = this._follow.enabled;
      if (cfg.enabled !== undefined) {
        this._follow.enabled = Boolean(cfg.enabled);
      }
      if (cfg.mode === "fixed" || cfg.mode === "chase") {
        this._follow.mode = cfg.mode;
      }
      if (Number.isFinite(Number(cfg.distanceM))) {
        this._follow.distanceM = Math.max(bounds.minDist, Math.min(bounds.maxDist, Number(cfg.distanceM)));
      }
      if (Number.isFinite(Number(cfg.headingDeg))) {
        this._follow.headingRad = (Number(cfg.headingDeg) * Math.PI) / 180;
      }
      if (cfg.lat !== undefined && cfg.lon !== undefined && this.enu) {
        const pt = this.projectLatLonToWorld(cfg.lat, cfg.lon, cfg.ele);
        if (pt) {
          this._follow.rawTarget = pt;
          if (!this._follow.smoothedTarget || !wasEnabled) {
            this._follow.smoothedTarget = pt.clone();
          }
        }
      }
      if (this._follow.enabled && !wasEnabled && this._follow.smoothedTarget) {
        this.camState.pitch = Math.max(-1.25, Math.min(-0.22, this.camState.pitch));
        this._follow.pitch = this.camState.pitch;
        this._positionCameraOnFollowTarget();
      }
    }

    _positionCameraOnFollowTarget() {
      const target = this._follow.smoothedTarget;
      if (!target) return;
      const dist = this._follow.distanceM;
      const fwd = this._getForwardVec();
      const camPos = target.clone().addScaledVector(fwd, -dist);
      const groundY = this._terrainHeightAtWorldXZ(camPos.x, camPos.z);
      if (groundY !== null && camPos.y < groundY + 18.0) {
        camPos.y = groundY + 18.0;
      }
      this.camState.pos.copy(camPos);
      this._lastSurfaceDist = dist;
      this._applyCameraState();
    }

    _updateFollowCamera(dtS) {
      if (!this._follow.enabled || !this._follow.rawTarget || !this.enu) return;
      if (!this._follow.smoothedTarget) {
        this._follow.smoothedTarget = this._follow.rawTarget.clone();
      } else {
        const alpha = 1 - Math.exp(-dtS * 4.2);
        this._follow.smoothedTarget.lerp(this._follow.rawTarget, alpha);
      }

      if (this._follow.mode === "chase" && this._follow.headingRad !== null && this._dragMode !== "orbit") {
        const desiredYaw = this._follow.headingRad - 0.35;
        let diff = desiredYaw - this.camState.yaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        this.camState.yaw += diff * (1 - Math.exp(-dtS * 1.1));
      }

      if (this._dragMode === "orbit") {
        this._orbitPivot = this._follow.smoothedTarget.clone();
        return;
      }
      this._positionCameraOnFollowTarget();
    }

    _bindCameraControls() {
      const domEl = this.renderer.domElement;
      const worldUp = new THREE.Vector3(0, 1, 0);

      this._onContextMenu = (e) => e.preventDefault();
      this._onAuxClick = (e) => {
        if (e.button === 1) e.preventDefault();
      };
      this._onMouseDown = (e) => {
        if (e.button === 0) {
          if (this.shouldSuppressPan && this.shouldSuppressPan(e)) {
            return;
          }
          if (this._follow.enabled) {
            this._follow.enabled = false;
            if (this.onFollowChange) this.onFollowChange({ enabled: false, distanceM: this._follow.distanceM });
          }
          const picked = this._pickSurfacePoint(e.clientX, e.clientY);
          this._dragMode = "pan";
          this._panAnchor = picked.point.clone();
          this._panPlane = new THREE.Plane(worldUp, -picked.point.y);
          this._lastX = e.clientX;
          this._lastY = e.clientY;
          domEl.style.cursor = "grabbing";
        } else if (e.button === 1 || e.button === 2) {
          e.preventDefault();
          const pivotPt =
            this._follow.enabled && this._follow.smoothedTarget
              ? this._follow.smoothedTarget.clone()
              : this._pickSurfacePoint(e.clientX, e.clientY).point.clone();
          this._dragMode = "orbit";
          this._orbitPivot = pivotPt;
          if (this._pivotIndicator) {
            this._pivotIndicator.position.copy(this._orbitPivot);
            this._pivotIndicator.visible = true;
            this._updateScreenScaledMarkers();
          }
          this._lastX = e.clientX;
          this._lastY = e.clientY;
          domEl.style.cursor = "move";
        }
      };
      this._onMouseMove = (e) => {
        if (!this._dragMode) return;
        const dx = e.clientX - this._lastX;
        const dy = e.clientY - this._lastY;
        this._lastX = e.clientX;
        this._lastY = e.clientY;
        if (dx === 0 && dy === 0) return;

        if (this._dragMode === "pan") {
          let pannedOnPlane = false;
          if (this._panAnchor && this._panPlane) {
            const ndc = this._pointerToNdc(e.clientX, e.clientY);
            if (ndc) {
              this._raycaster.setFromCamera(ndc, this.camera);
              const hit = new THREE.Vector3();
              if (this._raycaster.ray.intersectPlane(this._panPlane, hit)) {
                const dist = this.camState.pos.distanceTo(hit);
                const maxDist = Math.max(this.camState.sceneSpan * 15, 10000);
                if (dist > 1 && dist < maxDist) {
                  const deltaX = this._panAnchor.x - hit.x;
                  const deltaZ = this._panAnchor.z - hit.z;
                  const maxStep = Math.max(this.camState.sceneSpan * 0.5, 500);
                  if (Math.hypot(deltaX, deltaZ) <= maxStep) {
                    this.camState.pos.x += deltaX;
                    this.camState.pos.z += deltaZ;
                    pannedOnPlane = true;
                  }
                }
              }
            }
          }
          if (!pannedOnPlane) {
            const h = Math.max(domEl.clientHeight || 460, 1);
            const refDist = Math.max(
              this._lastSurfaceDist || Math.abs(this.camState.pos.y - this.camState.focusY),
              this.camState.sceneSpan * 0.06,
              20
            );
            const metersPerPx =
              (2 * refDist * Math.tan(((this.camera.fov * Math.PI) / 180) * 0.5)) / h;
            const cosY = Math.cos(this.camState.yaw);
            const sinY = Math.sin(this.camState.yaw);
            const moveRight = -dx * metersPerPx;
            const moveFwd = dy * metersPerPx;
            this.camState.pos.x += cosY * moveRight + sinY * moveFwd;
            this.camState.pos.z += sinY * moveRight - cosY * moveFwd;
          }
          this._applyCameraState();
        } else if (this._dragMode === "orbit" && this._orbitPivot) {
          const pivot = this._orbitPivot;
          const offset = this.camState.pos.clone().sub(pivot);

          // 1. Horizontal orbit around world +Y passing through pivot
          const yawAngle = -dx * LOOK_RAD_PER_PX;
          offset.applyAxisAngle(worldUp, yawAngle);
          this.camState.yaw -= yawAngle;

          // 2. Vertical orbit around camera's horizontal right axis passing through pivot
          const dPitch = -dy * LOOK_RAD_PER_PX;
          const clampedPitch = Math.max(
            -MAX_PITCH,
            Math.min(MAX_PITCH, this.camState.pitch + dPitch)
          );
          const appliedPitch = clampedPitch - this.camState.pitch;
          if (Math.abs(appliedPitch) > 1e-7) {
            const rightAxis = new THREE.Vector3(
              Math.cos(this.camState.yaw),
              0,
              Math.sin(this.camState.yaw)
            );
            const candidateOffset = offset.clone().applyAxisAngle(rightAxis, appliedPitch);
            const candidatePos = pivot.clone().add(candidateOffset);
            const groundY = this._terrainHeightAtWorldXZ(candidatePos.x, candidatePos.z);
            const minCamY = groundY !== null ? groundY + 3.0 : -Infinity;
            if (candidatePos.y >= minCamY || appliedPitch < 0) {
              offset.copy(candidateOffset);
              this.camState.pitch = clampedPitch;
            }
          }

          this.camState.pos.copy(pivot).add(offset);
          this._applyCameraState();
        }
      };
      this._onMouseUp = () => {
        if (!this._dragMode) return;
        this._dragMode = null;
        this._orbitPivot = null;
        this._panAnchor = null;
        this._panPlane = null;
        if (this._pivotIndicator) {
          this._pivotIndicator.visible = false;
        }
        domEl.style.cursor = "";
      };
      this._onWheel = (e) => {
        if (!e.ctrlKey && !e.shiftKey) return;
        e.preventDefault();
        const rawDelta =
          e.shiftKey && Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        if (rawDelta === 0) return;
        const ticks = Math.max(-3, Math.min(3, rawDelta / 100));
        if (e.shiftKey && !e.ctrlKey) {
          const refDist = Math.max(
            this._lastSurfaceDist || Math.abs(this.camState.pos.y - this.camState.focusY),
            this.camState.sceneSpan * 0.03,
            10
          );
          this.camState.pos.y += -ticks * refDist * 0.14;
          this._applyCameraState();
          return;
        }

        if (this._follow.enabled) {
          this._zoomFollow(ticks);
          return;
        }

        const picked = this._pickSurfacePoint(e.clientX, e.clientY);
        this._zoomTowardPoint(picked.point, ticks);
      };

      domEl.addEventListener("contextmenu", this._onContextMenu);
      domEl.addEventListener("auxclick", this._onAuxClick);
      domEl.addEventListener("mousedown", this._onMouseDown);
      domEl.addEventListener("wheel", this._onWheel, { passive: false });
      window.addEventListener("mousemove", this._onMouseMove);
      window.addEventListener("mouseup", this._onMouseUp);
    }

    _zoomFollow(ticks) {
      const bounds = this.getFollowDistanceBounds();
      const factor = Math.pow(1.12, ticks);
      this._follow.distanceM = Math.max(
        bounds.minDist,
        Math.min(bounds.maxDist, this._follow.distanceM * factor)
      );
      this._positionCameraOnFollowTarget();
      if (this.onFollowChange) {
        this.onFollowChange({ enabled: true, distanceM: Math.round(this._follow.distanceM) });
      }
    }

    _zoomTowardPoint(targetPoint, ticks) {
      const toTarget = targetPoint.clone().sub(this.camState.pos);
      const dist = toTarget.length();
      if (dist > 1e-3) {
        const maxZoomOut = Math.max(this.camState.sceneSpan * 12, 12000);
        let move = -ticks * dist * 0.14;
        if (move > 0) {
          move = Math.min(move, Math.max(0, dist - 5));
        } else {
          move = Math.max(move, dist - maxZoomOut);
        }
        this.camState.pos.addScaledVector(toTarget.divideScalar(dist), move);
        const groundY = this._terrainHeightAtWorldXZ(this.camState.pos.x, this.camState.pos.z);
        if (groundY !== null && this.camState.pos.y < groundY + 3.0) {
          this.camState.pos.y = groundY + 3.0;
        }
        this._lastSurfaceDist = Math.max(5, dist - move);
      }
      this._applyCameraState();
    }

    zoomByStep(ticks) {
      if (this._follow.enabled) {
        this._zoomFollow(ticks);
        return;
      }
      const rect = this.renderer.domElement.getBoundingClientRect();
      const picked = this._pickSurfacePoint(rect.left + rect.width * 0.5, rect.top + rect.height * 0.5);
      this._zoomTowardPoint(picked.point, ticks);
    }

    setNorthUpOblique() {
      if (!this.enu) return;
      const span = this.getSceneSpan();
      const targetY = this.enu.spanY * 0.35;
      this.camState.sceneSpan = span;
      this.camState.focusY = targetY;
      this.camera.near = Math.max(span * 0.001, 1.0);
      this.camera.far = Math.max(span * 25, 50000);
      this.camera.updateProjectionMatrix();
      const d = span * 1.65;
      const target = new THREE.Vector3(0, targetY, 0);
      const pos = new THREE.Vector3(0, targetY + d * 0.65, d * 0.85);
      this._setCameraLookAt(pos, target);
    }

    setTopDownNorth() {
      if (!this.enu) return;
      const span = this.getSceneSpan();
      const targetY = this.enu.spanY * 0.35;
      this.camState.sceneSpan = span;
      this.camState.focusY = targetY;
      this.camState.pos.set(0, targetY + span * 1.65, 0);
      this.camState.yaw = 0;
      this.camState.pitch = -MAX_PITCH;
      this._applyCameraState();
    }

    flipView180() {
      this.camState.pos.x = -this.camState.pos.x;
      this.camState.pos.z = -this.camState.pos.z;
      this.camState.yaw += Math.PI;
      this._applyCameraState();
    }

    toggleBasemap() {
      this.basemapGroup.visible = !this.basemapGroup.visible;
      this._syncBoundingCircleVisibility();
      this._updateAttribution();
      this.onStatus(`Basemap ${this.basemapGroup.visible ? "shown" : "hidden"}`);
      return this.basemapGroup.visible;
    }

    _syncBoundingCircleVisibility() {
      const hasBasemap =
        this.options.basemap !== "none" &&
        this.basemapGroup.visible &&
        this.basemapGroup.children.length > 0;
      this.compassGroup.visible = !hasBasemap;
    }

    projectLatLonToWorld(lat, lon, fallbackEleM = null) {
      if (!this.enu) return null;
      const zScale = Math.max(0.1, Number(this.options.zScale) || 1);
      const x = (((lon - this.enu.centerLon) * Math.PI) / 180) * EARTH_RADIUS_M * this.enu.cosLat;
      const z = -(((lat - this.enu.centerLat) * Math.PI) / 180) * EARTH_RADIUS_M;
      let y = 0;
      if (this._terrainMeshActive && this._demCache) {
        const demEle = sampleDemBilinear(this._demCache, lat, lon);
        if (Number.isFinite(demEle)) {
          y = (demEle + this._demActiveOffsetM - this.enu.minEle) * zScale + TRAIL_TERRAIN_LIFT_M;
        }
      } else if (fallbackEleM !== null && Number.isFinite(fallbackEleM)) {
        y = (fallbackEleM - this.enu.minEle) * zScale;
      }
      return new THREE.Vector3(x, y, z);
    }

    setRiderMarkers(markers) {
      if (!this.enu || !Array.isArray(markers) || markers.length === 0) {
        this.riderMarkersGroup.visible = false;
        return;
      }
      this.riderMarkersGroup.visible = true;
      const seen = new Set();

      for (const m of markers) {
        const id = String(m.id);
        seen.add(id);
        let entry = this._riderMarkerPool.get(id);
        const pos =
          m.lat !== undefined && m.lon !== undefined
            ? this.projectLatLonToWorld(m.lat, m.lon, m.ele)
            : this.pointAtDistance(m.distanceM || 0);
        if (!pos) continue;

        if (!entry) {
          const sphere = new THREE.Mesh(
            new THREE.SphereGeometry(1, 18, 16),
            new THREE.MeshStandardMaterial({
              color: m.color || "#5f96ff",
              emissive: m.color || "#5f96ff",
              emissiveIntensity: 0.25,
            })
          );
          const label = makeRiderLabelSprite(m.label || id, m.color || "#5f96ff");
          this.riderMarkersGroup.add(sphere, label);
          entry = {
            sphere,
            label,
            basePos: pos.clone(),
            isReference: Boolean(m.isReference),
            lastLabel: m.label || id,
            lastColor: m.color || "#5f96ff",
          };
          this._riderMarkerPool.set(id, entry);
        } else if (entry.lastLabel !== (m.label || id) || entry.lastColor !== (m.color || "#5f96ff")) {
          entry.sphere.material.color.set(m.color || "#5f96ff");
          entry.sphere.material.emissive.set(m.color || "#5f96ff");
          this.riderMarkersGroup.remove(entry.label);
          if (entry.label.material.map) entry.label.material.map.dispose();
          entry.label.material.dispose();
          entry.label = makeRiderLabelSprite(m.label || id, m.color || "#5f96ff");
          this.riderMarkersGroup.add(entry.label);
          entry.lastLabel = m.label || id;
          entry.lastColor = m.color || "#5f96ff";
        }

        entry.basePos.copy(pos);
        entry.isReference = Boolean(m.isReference);
        entry.sphere.visible = m.visible !== false;
        entry.label.visible = m.visible !== false;
      }

      for (const [id, entry] of this._riderMarkerPool.entries()) {
        if (!seen.has(id)) {
          entry.sphere.visible = false;
          entry.label.visible = false;
        }
      }
      this._updateScreenScaledMarkers();
    }

    clearRiderMarkers() {
      disposeGroup(this.riderMarkersGroup);
      this._riderMarkerPool.clear();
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
      window.removeEventListener("mousemove", this._onMouseMove);
      window.removeEventListener("mouseup", this._onMouseUp);
      if (this.renderer && this.renderer.domElement) {
        const domEl = this.renderer.domElement;
        domEl.removeEventListener("contextmenu", this._onContextMenu);
        domEl.removeEventListener("auxclick", this._onAuxClick);
        domEl.removeEventListener("mousedown", this._onMouseDown);
        domEl.removeEventListener("wheel", this._onWheel);
      }
      disposeGroup(this.basemapGroup);
      disposeGroup(this.compassGroup);
      disposeGroup(this.routeGroup);
      disposeGroup(this.overlayGroup);
      disposeGroup(this.riderMarkersGroup);
      disposeGroup(this.windGroup);
      this._windState = null;
      this._riderMarkerPool.clear();
      if (this._pivotIndicator) {
        if (this._pivotIndicator.geometry) this._pivotIndicator.geometry.dispose();
        if (this._pivotIndicator.material) this._pivotIndicator.material.dispose();
        this.scene.remove(this._pivotIndicator);
        this._pivotIndicator = null;
      }
      if (this.renderer) {
        this.renderer.dispose();
        if (this.renderer.domElement && this.renderer.domElement.parentNode) {
          this.renderer.domElement.parentNode.removeChild(this.renderer.domElement);
        }
      }
    }

    _worldRadiusForPixels(worldPos, targetPx, maxRadiusOverride) {
      if (!this.camera || !worldPos) return 1;
      const h = Math.max(1, (this.container && this.container.clientHeight) || 460);
      const dist = this.camera.position.distanceTo(worldPos);
      const tanHalfFov = Math.tan(((this.camera.fov || 45) * Math.PI) / 360);
      const worldR = dist * tanHalfFov * ((2 * targetPx) / h);
      const maxR =
        typeof maxRadiusOverride === "number"
          ? maxRadiusOverride
          : Math.max(this.getSceneSpan() * 0.025, 40);
      return Math.max(0.35, Math.min(maxR, worldR));
    }

    _updateScreenScaledMarkers() {
      if (!this.camera) return;

      if (this.overlayGroup && this.overlayGroup.children.length > 0) {
        for (const obj of this.overlayGroup.children) {
          const px = obj.userData && obj.userData.screenRadiusPx;
          if (typeof px === "number" && px > 0) {
            obj.scale.setScalar(this._worldRadiusForPixels(obj.position, px));
          }
        }
      }

      if (this.routeGroup && this.routeGroup.children.length > 0) {
        for (const obj of this.routeGroup.children) {
          const px = obj.userData && obj.userData.screenRadiusPx;
          if (typeof px === "number" && px > 0) {
            obj.scale.setScalar(this._worldRadiusForPixels(obj.position, px));
          }
        }
      }

      if (this._pivotIndicator && this._pivotIndicator.visible) {
        this._pivotIndicator.scale.setScalar(
          this._worldRadiusForPixels(this._pivotIndicator.position, 5.5)
        );
      }

      if (this.riderMarkersGroup && this.riderMarkersGroup.visible && this._riderMarkerPool.size > 0) {
        const labelMaxHalfW = Math.max(this.getSceneSpan() * 0.22, 320);
        for (const entry of this._riderMarkerPool.values()) {
          if (!entry.sphere.visible || !entry.basePos) continue;
          const r = this._worldRadiusForPixels(entry.basePos, entry.isReference ? 9.5 : 8.0);
          const labelW = this._worldRadiusForPixels(entry.basePos, 84, labelMaxHalfW) * 2;
          const labelH = labelW * 0.25;
          entry.sphere.scale.setScalar(r);
          entry.sphere.position.set(entry.basePos.x, entry.basePos.y + r * 0.6, entry.basePos.z);
          entry.label.scale.set(labelW, labelH, 1);
          entry.label.position.set(
            entry.basePos.x,
            entry.basePos.y + r * 1.7 + labelH * 0.5,
            entry.basePos.z
          );
        }
      }
    }

    _animate() {
      if (this._disposed) return;
      this.animationFrame = requestAnimationFrame(() => this._animate());
      const now = performance.now();
      const dtS = this._lastAnimMs > 0 ? Math.min(0.08, (now - this._lastAnimMs) / 1000) : 0.016;
      this._lastAnimMs = now;
      this._updateFollowCamera(dtS);
      this._updateWindAnimation(dtS);
      this._updateScreenScaledMarkers();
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
      const demNote =
        this._usesTerrain3d() && this.options.basemap !== "dem"
          ? ` | ${BASEMAP_META.dem.attributionHtml}`
          : "";
      this.attributionEl.innerHTML =
        `${meta.attributionHtml}${demNote}<span class="disclaimer">${meta.disclaimer}</span>`;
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
      const { cx, cz, radius } = computeBoundingCircleXZ(this.enu.xs, this.enu.zs);
      const ringRadius = radius * 1.02;
      const ringPts = [];
      const segs = 128;
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        ringPts.push(new THREE.Vector3(cx + Math.cos(a) * ringRadius, 0.2, cz + Math.sin(a) * ringRadius));
      }
      const ringGeom = new THREE.BufferGeometry().setFromPoints(ringPts);
      const ringMat = new THREE.LineBasicMaterial({ color: 0x6e7681, transparent: true, opacity: 0.32 });
      this.compassGroup.add(new THREE.Line(ringGeom, ringMat));
      this._syncBoundingCircleVisibility();
    }

    _collectCorridorTiles(z, minX, maxX, minY, maxY) {
      if (!this.points || this.points.length === 0) return [];
      const seen = new Set();
      const tiles = [];
      const addTile = (tx, ty) => {
        if (tx < minX || tx > maxX || ty < minY || ty > maxY) return;
        const key = `${tx},${ty}`;
        if (!seen.has(key)) {
          seen.add(key);
          tiles.push({ tx, ty });
        }
      };

      let prevFx = null;
      let prevFy = null;
      for (let i = 0; i < this.points.length; i++) {
        const p = this.points[i];
        const fx = lonToTileX(p.lon, z);
        const fy = latToTileY(p.lat, z);
        addTile(Math.floor(fx), Math.floor(fy));
        if (prevFx !== null) {
          const steps = Math.ceil(Math.max(Math.abs(fx - prevFx), Math.abs(fy - prevFy)) * 2);
          if (steps > 1) {
            for (let s = 1; s < steps; s++) {
              const t = s / steps;
              addTile(Math.floor(prevFx + (fx - prevFx) * t), Math.floor(prevFy + (fy - prevFy) * t));
            }
          }
        }
        prevFx = fx;
        prevFy = fy;
      }
      return tiles;
    }

    _loadTileImage(provider, z, tx, ty) {
      return new Promise((resolve) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => resolve({ img, tx, ty });
        img.onerror = () => resolve(null);
        img.src = `/api/tiles/${provider}/${z}/${tx}/${ty}.png`;
      });
    }

    async _fetchCorridorStitchedTiles(provider, minLat, maxLat, minLon, maxLon, meta) {
      const base = chooseZoom(minLat, maxLat, minLon, maxLon, meta.maxZoom, meta.baseMaxTiles || 16);
      const baseCols = base.x1 - base.x0 + 1;
      const baseRows = base.y1 - base.y0 + 1;
      const maxTex = Math.min(
        (this.renderer && this.renderer.capabilities && this.renderer.capabilities.maxTextureSize) || 4096,
        8192
      );

      let zHi = base.z;
      let corridorTiles = [];
      const maxBoost = Math.min(meta.corridorZoomBoost || 1, meta.maxZoom - base.z);
      const corridorBudget = meta.corridorMaxTiles || 48;

      for (let boost = maxBoost; boost >= 1; boost--) {
        const scale = 1 << boost;
        if (baseCols * TILE_SIZE * scale > maxTex || baseRows * TILE_SIZE * scale > maxTex) {
          continue;
        }
        const zCand = base.z + boost;
        const candTiles = this._collectCorridorTiles(
          zCand,
          base.x0 * scale,
          (base.x1 + 1) * scale - 1,
          base.y0 * scale,
          (base.y1 + 1) * scale - 1
        );
        if (candTiles.length > 0 && candTiles.length <= corridorBudget) {
          zHi = zCand;
          corridorTiles = candTiles;
          break;
        }
      }

      const scale = 1 << (zHi - base.z);
      const canvas = document.createElement("canvas");
      canvas.width = baseCols * TILE_SIZE * scale;
      canvas.height = baseRows * TILE_SIZE * scale;
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingEnabled = true;
      ctx.fillStyle = "#181e26";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const baseLoads = [];
      for (let tx = base.x0; tx <= base.x1; tx++) {
        for (let ty = base.y0; ty <= base.y1; ty++) {
          baseLoads.push(this._loadTileImage(provider, base.z, tx, ty));
        }
      }
      const corridorLoads = corridorTiles.map(({ tx, ty }) =>
        this._loadTileImage(provider, zHi, tx, ty)
      );

      const [baseResults, corridorResults] = await Promise.all([
        Promise.all(baseLoads),
        Promise.all(corridorLoads),
      ]);

      let okCount = 0;
      const baseDrawSize = TILE_SIZE * scale;
      for (const item of baseResults) {
        if (!item) continue;
        okCount++;
        ctx.drawImage(
          item.img,
          (item.tx - base.x0) * baseDrawSize,
          (item.ty - base.y0) * baseDrawSize,
          baseDrawSize,
          baseDrawSize
        );
      }

      const originHiX = base.x0 * scale;
      const originHiY = base.y0 * scale;
      for (const item of corridorResults) {
        if (!item) continue;
        okCount++;
        ctx.drawImage(
          item.img,
          (item.tx - originHiX) * TILE_SIZE,
          (item.ty - originHiY) * TILE_SIZE,
          TILE_SIZE,
          TILE_SIZE
        );
      }

      return {
        canvas,
        z: zHi,
        x0: base.x0,
        x1: base.x1,
        y0: base.y0,
        y1: base.y1,
        okCount,
        westLon: tileXToLon(base.x0, base.z),
        eastLon: tileXToLon(base.x1 + 1, base.z),
        northLat: tileYToLat(base.y0, base.z),
        southLat: tileYToLat(base.y1 + 1, base.z),
      };
    }

    async _fetchStitchedTiles(provider, minLat, maxLat, minLon, maxLon, maxZoom, maxTiles) {
      const { z, x0, x1, y0, y1 } = chooseZoom(minLat, maxLat, minLon, maxLon, maxZoom, maxTiles);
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
      const okCount = results.filter(Boolean).length;
      return {
        canvas,
        z,
        x0,
        x1,
        y0,
        y1,
        okCount,
        westLon: tileXToLon(x0, z),
        eastLon: tileXToLon(x1 + 1, z),
        northLat: tileYToLat(y0, z),
        southLat: tileYToLat(y1 + 1, z),
      };
    }

    async _ensureDem(minLat, maxLat, minLon, maxLon) {
      const key = `${minLat.toFixed(4)}|${maxLat.toFixed(4)}|${minLon.toFixed(4)}|${maxLon.toFixed(4)}`;
      if (this._demCache && this._demCacheKey === key) {
        return this._demCache;
      }
      const stitched = await this._fetchStitchedTiles("dem", minLat, maxLat, minLon, maxLon, BASEMAP_META.dem.maxZoom);
      if (stitched.okCount === 0) {
        return null;
      }
      const decoded = decodeTerrariumCanvas(stitched.canvas);
      const dem = Object.assign(decoded, {
        z: stitched.z,
        x0: stitched.x0,
        y0: stitched.y0,
        westLon: stitched.westLon,
        eastLon: stitched.eastLon,
        northLat: stitched.northLat,
        southLat: stitched.southLat,
      });
      this._demCache = dem;
      this._demCacheKey = key;
      if (this.onDemReady) {
        this.onDemReady(dem);
      }
      return dem;
    }

    _computeDemVerticalOffset(dem) {
      if (!this.points || this.points.length === 0) return 0;
      const diffs = [];
      const step = Math.max(1, Math.floor(this.points.length / 40));
      for (let i = 0; i < this.points.length; i += step) {
        const p = this.points[i];
        const gpxEle = p.ele !== null && p.ele !== undefined && Number.isFinite(p.ele) ? p.ele : null;
        if (gpxEle === null) continue;
        const demEle = sampleDemBilinear(dem, p.lat, p.lon);
        if (Number.isFinite(demEle)) {
          diffs.push(gpxEle - demEle);
        }
      }
      if (diffs.length === 0) return 0;
      diffs.sort((a, b) => a - b);
      return diffs[Math.floor(diffs.length / 2)];
    }

    async _rebuildBasemap() {
      const token = ++this.basemapToken;
      disposeGroup(this.basemapGroup);
      this._terrainMeshActive = false;
      this._updateAttribution();
      if (!this.enu) return;

      const provider = this.options.basemap;
      const meta = BASEMAP_META[provider];
      if (!meta) {
        this._syncBoundingCircleVisibility();
        this._rebuildRouteGeometry();
        this._rebuildOverlay();
        return;
      }

      const pad = 0.25;
      const latSpan = Math.max(this.enu.maxLat - this.enu.minLat, 0.005);
      const lonSpan = Math.max(this.enu.maxLon - this.enu.minLon, 0.005);
      const minLat = this.enu.minLat - latSpan * pad;
      const maxLat = this.enu.maxLat + latSpan * pad;
      const minLon = this.enu.minLon - lonSpan * pad;
      const maxLon = this.enu.maxLon + lonSpan * pad;

      const wantsTerrain = this._usesTerrain3d();
      let dem = null;
      let imgStitched = null;

      if (provider === "dem") {
        dem = await this._ensureDem(minLat, maxLat, minLon, maxLon);
        if (token !== this.basemapToken || this._disposed) return;
        if (!dem) {
          this.onStatus("DEM elevation tiles unavailable (offline or tile proxy unreachable)");
          return;
        }
      } else {
        const [imgRes, demRes] = await Promise.all([
          this._fetchCorridorStitchedTiles(provider, minLat, maxLat, minLon, maxLon, meta),
          wantsTerrain ? this._ensureDem(minLat, maxLat, minLon, maxLon) : Promise.resolve(null),
        ]);
        if (token !== this.basemapToken || this._disposed) return;
        if (imgRes.okCount === 0) {
          this.onStatus("Basemap tiles unavailable (offline or tile proxy unreachable)");
          return;
        }
        imgStitched = imgRes;
        dem = demRes;
        if (wantsTerrain && !dem) {
          this.onStatus("DEM tiles unavailable; falling back to flat basemap");
        }
      }

      const bounds = imgStitched || dem;
      const xMinM = (((bounds.westLon - this.enu.centerLon) * Math.PI) / 180) * EARTH_RADIUS_M * this.enu.cosLat;
      const xMaxM = (((bounds.eastLon - this.enu.centerLon) * Math.PI) / 180) * EARTH_RADIUS_M * this.enu.cosLat;
      const zMinM = -(((bounds.northLat - this.enu.centerLat) * Math.PI) / 180) * EARTH_RADIUS_M;
      const zMaxM = -(((bounds.southLat - this.enu.centerLat) * Math.PI) / 180) * EARTH_RADIUS_M;

      const texCanvas =
        provider === "dem"
          ? buildShadedDemCanvas(dem, this.enu.minEle, this.enu.maxEle)
          : imgStitched.canvas;
      const tex = new THREE.CanvasTexture(texCanvas);
      tex.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());

      const widthM = xMaxM - xMinM;
      const depthM = zMaxM - zMinM;
      const cx = 0.5 * (xMinM + xMaxM);
      const cz = 0.5 * (zMinM + zMaxM);

      if (dem && wantsTerrain) {
        const zScale = Math.max(0.1, Number(this.options.zScale) || 1);
        const offsetM = this._computeDemVerticalOffset(dem);
        this._demActiveOffsetM = offsetM;
        this._terrainMeshActive = true;
        const planeGeom = new THREE.PlaneGeometry(widthM, depthM, TERRAIN_SEGMENTS, TERRAIN_SEGMENTS);
        planeGeom.rotateX(-Math.PI / 2);

        const posAttr = planeGeom.attributes.position;
        const radToDeg = 180 / Math.PI;
        const lonScale = radToDeg / (EARTH_RADIUS_M * this.enu.cosLat);
        const latScale = radToDeg / EARTH_RADIUS_M;

        for (let i = 0; i < posAttr.count; i++) {
          const worldX = posAttr.getX(i) + cx;
          const worldZ = posAttr.getZ(i) + cz;
          const lon = this.enu.centerLon + worldX * lonScale;
          const lat = this.enu.centerLat - worldZ * latScale;
          const eleM = sampleDemBilinear(dem, lat, lon);
          const up = (eleM + offsetM - this.enu.minEle) * zScale;
          posAttr.setY(i, up);
        }
        posAttr.needsUpdate = true;
        planeGeom.computeVertexNormals();

        // DEM already bakes directional hillshading into its canvas texture; use unlit
        // MeshBasicMaterial to avoid double-shading. For bright cartographic maps (osm, topo),
        // apply a subtle tint so white/cream backgrounds stay crisp under Lambertian lighting.
        const terrainMat =
          provider === "dem"
            ? new THREE.MeshBasicMaterial({
                map: tex,
                side: THREE.DoubleSide,
                polygonOffset: true,
                polygonOffsetFactor: 2,
                polygonOffsetUnits: 2,
              })
            : new THREE.MeshLambertMaterial({
                map: tex,
                color: provider === "sat" ? 0xffffff : 0xe6e6e6,
                side: THREE.DoubleSide,
                polygonOffset: true,
                polygonOffsetFactor: 2,
                polygonOffsetUnits: 2,
              });
        const mesh = new THREE.Mesh(planeGeom, terrainMat);
        mesh.position.set(cx, 0, cz);
        this.basemapGroup.add(mesh);
      } else {
        this._terrainMeshActive = false;
        const planeGeom = new THREE.PlaneGeometry(widthM, depthM);
        planeGeom.rotateX(-Math.PI / 2);
        const planeMat = new THREE.MeshBasicMaterial({
          map: tex,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: 2,
          polygonOffsetUnits: 2,
        });
        const mesh = new THREE.Mesh(planeGeom, planeMat);
        mesh.position.set(cx, -0.6, cz);
        this.basemapGroup.add(mesh);
      }

      // Re-project trail and overlays onto DEM surface (or back to GPX heights when flat)
      this._syncBoundingCircleVisibility();
      this._rebuildRouteGeometry();
      this._rebuildOverlay();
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
        const v = new THREE.Vector3(this.enu.xs[i], this._displayYAtIndex(i), this.enu.zs[i]);
        if (pts.length > 0 && v.distanceTo(pts[pts.length - 1]) < 1e-4) continue;
        pts.push(v);
        elevs.push(this.enu.elevs[i]);
        distsM.push(this.enu.distsM[i]);
        pointGrades.push(this.gradients.pointGrades[i]);
      }
      if (pts.length < 2) return;

      const renderType = this.options.renderType || "combined";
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

      const showRibbon = renderType === "ribbon" || renderType === "combined" || renderType === "both";
      const showCurtain = renderType === "curtain" || renderType === "combined" || renderType === "both";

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
          opacity: showRibbon ? 1.0 : 1.0,
        });
        this.routeGroup.add(new THREE.Mesh(geom, mat));
      }

      // Ground trace on y = 0 (only needed when flat basemap is active)
      if (!this._terrainMeshActive) {
        const groundPts = pts.map((p) => new THREE.Vector3(p.x, 0.3, p.z));
        const groundGeom = new THREE.BufferGeometry().setFromPoints(groundPts);
        const groundMat = new THREE.LineBasicMaterial({
          color: this.options.basemap === "none" ? 0x7d8590 : 0x11161d,
          transparent: true,
          opacity: 0.75,
        });
        this.routeGroup.add(new THREE.Line(groundGeom, groundMat));
      }

      if (this.options.showStartEndMarkers) {
        const markerGeom = new THREE.SphereGeometry(1, 16, 12);
        const startMesh = new THREE.Mesh(
          markerGeom,
          new THREE.MeshLambertMaterial({ color: 0x2ea043 })
        );
        startMesh.position.copy(pts[0]);
        startMesh.userData.screenRadiusPx = 7.0;
        const endMesh = new THREE.Mesh(
          markerGeom,
          new THREE.MeshLambertMaterial({ color: 0xf85149 })
        );
        endMesh.position.copy(pts[pts.length - 1]);
        endMesh.userData.screenRadiusPx = 7.0;
        this.routeGroup.add(startMesh, endMesh);
        this._updateScreenScaledMarkers();
      }
    }

    _rebuildOverlay() {
      disposeGroup(this.overlayGroup);
      if (!this.enu || typeof this.options.overlayBuilder !== "function") return;
      this.options.overlayBuilder(this.overlayGroup, this);
      this._updateScreenScaledMarkers();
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
    sampleDemBilinear,
    horizonAngleToExposure,
    computeUpwindTerrainExposure,
    fetchDemGridForPoints,
    Route3DViewport,
  };
})(window);
