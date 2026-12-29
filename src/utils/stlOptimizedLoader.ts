import * as THREE from 'three';

export interface OptimizedStlResult {
  geometry: THREE.BufferGeometry;
  originalTriangles: number;
  outputTriangles: number;
  wasOptimized: boolean;
  hasVertexColors: boolean;
}

const HEADER_BYTES = 84;
const TRI_BYTE_STRIDE = 50;
const IO_CHUNK_TRIS = 32768; // ~1.6 MB per slice — tiny constant RAM footprint

export function isLikelyMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPad|iPhone|iPod|Android/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

/**
 * Checks whether an STL file is strictly valid binary STL by comparing
 * file.size against 84 + triangleCount * 50.
 */
async function probeBinaryStlHeader(
  file: File
): Promise<{ isBinary: boolean; triCount: number; hasColorHeader: boolean }> {
  if (file.size < HEADER_BYTES) {
    return { isBinary: false, triCount: 0, hasColorHeader: false };
  }
  const headBuf = await file.slice(0, HEADER_BYTES).arrayBuffer();
  const view = new DataView(headBuf);
  const triCount = view.getUint32(80, true);
  const expectedSize = HEADER_BYTES + triCount * TRI_BYTE_STRIDE;

  // Check if file starts with "COLOR=" in 80-byte header
  const headerBytes = new Uint8Array(headBuf, 0, 80);
  let hasColorHeader = false;
  for (let i = 0; i <= 74; i++) {
    if (
      headerBytes[i] === 0x43 && // C
      headerBytes[i + 1] === 0x4f && // O
      headerBytes[i + 2] === 0x4c && // L
      headerBytes[i + 3] === 0x4f && // O
      headerBytes[i + 4] === 0x52 && // R
      headerBytes[i + 5] === 0x3d // =
    ) {
      hasColorHeader = true;
      break;
    }
  }

  // Exact match (or tolerance for trailing padding bytes) confirms binary STL
  const isBinary =
    triCount > 0 &&
    triCount <= 25_000_000 &&
    (expectedSize === file.size || (file.size > expectedSize && file.size - expectedSize <= 4));

  return { isBinary, triCount, hasColorHeader };
}

/**
 * Streams a moderate-size binary STL directly into Float32Arrays in 1.6 MB slices,
 * never allocating the full raw STL ArrayBuffer in RAM.
 */
async function loadBinaryStlDirect(
  file: File,
  triCount: number,
  onProgress?: (pct: number) => void
): Promise<OptimizedStlResult> {
  const positions = new Float32Array(triCount * 9);
  const normals = new Float32Array(triCount * 9);

  let triOffset = 0;
  let lastPct = -1;

  while (triOffset < triCount) {
    const count = Math.min(IO_CHUNK_TRIS, triCount - triOffset);
    const startByte = HEADER_BYTES + triOffset * TRI_BYTE_STRIDE;
    const endByte = startByte + count * TRI_BYTE_STRIDE;
    const chunkBuf = await file.slice(startByte, endByte).arrayBuffer();
    const view = new DataView(chunkBuf);

    for (let i = 0; i < count; i++) {
      const b = i * TRI_BYTE_STRIDE;
      const nx = view.getFloat32(b, true);
      const ny = view.getFloat32(b + 4, true);
      const nz = view.getFloat32(b + 8, true);

      const v0x = view.getFloat32(b + 12, true);
      const v0y = view.getFloat32(b + 16, true);
      const v0z = view.getFloat32(b + 20, true);
      const v1x = view.getFloat32(b + 24, true);
      const v1y = view.getFloat32(b + 28, true);
      const v1z = view.getFloat32(b + 32, true);
      const v2x = view.getFloat32(b + 36, true);
      const v2y = view.getFloat32(b + 40, true);
      const v2z = view.getFloat32(b + 44, true);

      const out = (triOffset + i) * 9;
      positions[out] = v0x;
      positions[out + 1] = v0y;
      positions[out + 2] = v0z;
      positions[out + 3] = v1x;
      positions[out + 4] = v1y;
      positions[out + 5] = v1z;
      positions[out + 6] = v2x;
      positions[out + 7] = v2y;
      positions[out + 8] = v2z;

      // Compute geometric face normal if header normal is missing/zero
      let fnx = nx;
      let fny = ny;
      let fnz = nz;
      const nLenSq = fnx * fnx + fny * fny + fnz * fnz;
      if (!Number.isFinite(nLenSq) || nLenSq < 1e-10) {
        const e1x = v1x - v0x;
        const e1y = v1y - v0y;
        const e1z = v1z - v0z;
        const e2x = v2x - v0x;
        const e2y = v2y - v0y;
        const e2z = v2z - v0z;
        fnx = e1y * e2z - e1z * e2y;
        fny = e1z * e2x - e1x * e2z;
        fnz = e1x * e2y - e1y * e2x;
        const len = Math.sqrt(fnx * fnx + fny * fny + fnz * fnz);
        if (len > 1e-10) {
          fnx /= len;
          fny /= len;
          fnz /= len;
        } else {
          fnx = 0;
          fny = 1;
          fnz = 0;
        }
      }

      normals[out] = fnx;
      normals[out + 1] = fny;
      normals[out + 2] = fnz;
      normals[out + 3] = fnx;
      normals[out + 4] = fny;
      normals[out + 5] = fnz;
      normals[out + 6] = fnx;
      normals[out + 7] = fny;
      normals[out + 8] = fnz;
    }

    triOffset += count;
    const pct = Math.min(99, Math.round((triOffset / triCount) * 100));
    if (pct !== lastPct) {
      lastPct = pct;
      onProgress?.(pct);
    }
    await new Promise((r) => setTimeout(r, 0));
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  return {
    geometry,
    originalTriangles: triCount,
    outputTriangles: triCount,
    wasOptimized: false,
    hasVertexColors: false,
  };
}

/**
 * Open-addressed typed-array spatial hash table for zero-GC vertex clustering.
 * Maps a packed 30-bit integer cell key (x:10 | y:10 | z:10) -> vertex index.
 */
class CellHashTable {
  private keys: Int32Array;
  private vals: Int32Array;
  private mask: number;
  public count = 0;

  constructor(capacityPow2 = 262144) {
    this.keys = new Int32Array(capacityPow2);
    this.keys.fill(-1);
    this.vals = new Int32Array(capacityPow2);
    this.mask = capacityPow2 - 1;
  }

  getOrInsert(key: number, nextId: number): number {
    if (this.count * 2 >= this.keys.length) {
      this.grow();
    }
    let idx = (Math.imul(key, 0x9e3779b1) >>> 0) & this.mask;
    while (true) {
      const k = this.keys[idx];
      if (k === key) return this.vals[idx];
      if (k === -1) {
        this.keys[idx] = key;
        this.vals[idx] = nextId;
        this.count++;
        return nextId;
      }
      idx = (idx + 1) & this.mask;
    }
  }

  private grow(): void {
    const oldKeys = this.keys;
    const oldVals = this.vals;
    const newLen = oldKeys.length * 2;
    this.keys = new Int32Array(newLen);
    this.keys.fill(-1);
    this.vals = new Int32Array(newLen);
    this.mask = newLen - 1;
    for (let i = 0; i < oldKeys.length; i++) {
      const k = oldKeys[i];
      if (k === -1) continue;
      let idx = (Math.imul(k, 0x9e3779b1) >>> 0) & this.mask;
      while (this.keys[idx] !== -1) {
        idx = (idx + 1) & this.mask;
      }
      this.keys[idx] = k;
      this.vals[idx] = oldVals[i];
    }
  }
}

/**
 * Pass 1: compute tight bounding box in constant 1.6 MB RAM by streaming file slices.
 */
async function scanBinaryStlBounds(
  file: File,
  triCount: number
): Promise<{
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}> {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;

  let triOffset = 0;
  while (triOffset < triCount) {
    const count = Math.min(IO_CHUNK_TRIS, triCount - triOffset);
    const startByte = HEADER_BYTES + triOffset * TRI_BYTE_STRIDE;
    const endByte = startByte + count * TRI_BYTE_STRIDE;
    const chunkBuf = await file.slice(startByte, endByte).arrayBuffer();
    const view = new DataView(chunkBuf);

    for (let i = 0; i < count; i++) {
      const b = i * TRI_BYTE_STRIDE + 12;
      for (let v = 0; v < 3; v++) {
        const vb = b + v * 12;
        const x = view.getFloat32(vb, true);
        const y = view.getFloat32(vb + 4, true);
        const z = view.getFloat32(vb + 8, true);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z > maxZ) maxZ = z;
      }
    }
    triOffset += count;
    await new Promise((r) => setTimeout(r, 0));
  }

  return { minX, minY, minZ, maxX, maxY, maxZ };
}

/**
 * Pass 2: Streams binary STL in 1.6 MB chunks and clusters vertices on a uniform 3D grid,
 * producing a compact indexed BufferGeometry with area-weighted smooth normals.
 */
async function clusterBinaryStlPass(
  file: File,
  triCount: number,
  bounds: {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
  },
  gridRes: number,
  maxOutputTris: number,
  onProgress?: (pct: number) => void
): Promise<{
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array | Uint16Array;
  outVertCount: number;
  outTriCount: number;
  hitCap: boolean;
}> {
  const sx = Math.max(bounds.maxX - bounds.minX, 1e-6);
  const sy = Math.max(bounds.maxY - bounds.minY, 1e-6);
  const sz = Math.max(bounds.maxZ - bounds.minZ, 1e-6);
  const maxSpan = Math.max(sx, sy, sz);
  // Uniform cubic cell size keeps curves/circles isotropic (crucial for eyeglasses frames)
  const invCell = (gridRes - 1) / maxSpan;
  const maxCell = Math.min(1023, gridRes);

  const table = new CellHashTable(262144);
  let vertCap = 131072;
  let posSum = new Float32Array(vertCap * 3);
  let vertCounts = new Uint32Array(vertCap);
  let normSum = new Float32Array(vertCap * 3);

  let triCap = Math.min(maxOutputTris + 1024, 262144);
  let outIndices = new Uint32Array(triCap * 3);
  let outVertCount = 0;
  let outTriCount = 0;
  let hitCap = false;

  const ensureVertCap = (needed: number) => {
    if (needed <= vertCap) return;
    const nextCap = Math.max(vertCap * 2, needed);
    const nextPos = new Float32Array(nextCap * 3);
    nextPos.set(posSum);
    posSum = nextPos;
    const nextCnt = new Uint32Array(nextCap);
    nextCnt.set(vertCounts);
    vertCounts = nextCnt;
    const nextNorm = new Float32Array(nextCap * 3);
    nextNorm.set(normSum);
    normSum = nextNorm;
    vertCap = nextCap;
  };

  const ensureTriCap = (needed: number) => {
    if (needed <= triCap) return;
    const nextCap = Math.max(triCap * 2, needed);
    const nextIdx = new Uint32Array(nextCap * 3);
    nextIdx.set(outIndices);
    outIndices = nextIdx;
    triCap = nextCap;
  };

  let triOffset = 0;
  let lastPct = -1;

  while (triOffset < triCount) {
    const count = Math.min(IO_CHUNK_TRIS, triCount - triOffset);
    const startByte = HEADER_BYTES + triOffset * TRI_BYTE_STRIDE;
    const endByte = startByte + count * TRI_BYTE_STRIDE;
    const chunkBuf = await file.slice(startByte, endByte).arrayBuffer();
    const view = new DataView(chunkBuf);

    for (let i = 0; i < count; i++) {
      const b = i * TRI_BYTE_STRIDE;
      const v0x = view.getFloat32(b + 12, true);
      const v0y = view.getFloat32(b + 16, true);
      const v0z = view.getFloat32(b + 20, true);
      const v1x = view.getFloat32(b + 24, true);
      const v1y = view.getFloat32(b + 28, true);
      const v1z = view.getFloat32(b + 32, true);
      const v2x = view.getFloat32(b + 36, true);
      const v2y = view.getFloat32(b + 40, true);
      const v2z = view.getFloat32(b + 44, true);

      if (
        !Number.isFinite(v0x) ||
        !Number.isFinite(v0y) ||
        !Number.isFinite(v0z) ||
        !Number.isFinite(v1x) ||
        !Number.isFinite(v1y) ||
        !Number.isFinite(v1z) ||
        !Number.isFinite(v2x) ||
        !Number.isFinite(v2y) ||
        !Number.isFinite(v2z)
      ) {
        continue;
      }

      // Compute quantized integer cell keys (10 bits per axis, safe in signed 32-bit int)
      const x0 = Math.max(0, Math.min(maxCell, ((v0x - bounds.minX) * invCell) | 0));
      const y0 = Math.max(0, Math.min(maxCell, ((v0y - bounds.minY) * invCell) | 0));
      const z0 = Math.max(0, Math.min(maxCell, ((v0z - bounds.minZ) * invCell) | 0));
      const k0 = (x0 << 20) | (y0 << 10) | z0;

      const x1 = Math.max(0, Math.min(maxCell, ((v1x - bounds.minX) * invCell) | 0));
      const y1 = Math.max(0, Math.min(maxCell, ((v1y - bounds.minY) * invCell) | 0));
      const z1 = Math.max(0, Math.min(maxCell, ((v1z - bounds.minZ) * invCell) | 0));
      const k1 = (x1 << 20) | (y1 << 10) | z1;

      if (k0 === k1) continue;

      const x2 = Math.max(0, Math.min(maxCell, ((v2x - bounds.minX) * invCell) | 0));
      const y2 = Math.max(0, Math.min(maxCell, ((v2y - bounds.minY) * invCell) | 0));
      const z2 = Math.max(0, Math.min(maxCell, ((v2z - bounds.minZ) * invCell) | 0));
      const k2 = (x2 << 20) | (y2 << 10) | z2;

      if (k0 === k2 || k1 === k2) continue;

      const id0 = table.getOrInsert(k0, outVertCount);
      if (id0 === outVertCount) {
        outVertCount++;
        ensureVertCap(outVertCount);
      }
      const id1 = table.getOrInsert(k1, outVertCount);
      if (id1 === outVertCount) {
        outVertCount++;
        ensureVertCap(outVertCount);
      }
      const id2 = table.getOrInsert(k2, outVertCount);
      if (id2 === outVertCount) {
        outVertCount++;
        ensureVertCap(outVertCount);
      }

      // Accumulate position average per cell
      const p0 = id0 * 3;
      posSum[p0] += v0x;
      posSum[p0 + 1] += v0y;
      posSum[p0 + 2] += v0z;
      vertCounts[id0]++;

      const p1 = id1 * 3;
      posSum[p1] += v1x;
      posSum[p1 + 1] += v1y;
      posSum[p1 + 2] += v1z;
      vertCounts[id1]++;

      const p2 = id2 * 3;
      posSum[p2] += v2x;
      posSum[p2 + 1] += v2y;
      posSum[p2 + 2] += v2z;
      vertCounts[id2]++;

      // Area-weighted face normal (cross product magnitude is proportional to triangle area)
      const e1x = v1x - v0x;
      const e1y = v1y - v0y;
      const e1z = v1z - v0z;
      const e2x = v2x - v0x;
      const e2y = v2y - v0y;
      const e2z = v2z - v0z;
      const fnx = e1y * e2z - e1z * e2y;
      const fny = e1z * e2x - e1x * e2z;
      const fnz = e1x * e2y - e1y * e2x;

      normSum[p0] += fnx;
      normSum[p0 + 1] += fny;
      normSum[p0 + 2] += fnz;
      normSum[p1] += fnx;
      normSum[p1 + 1] += fny;
      normSum[p1 + 2] += fnz;
      normSum[p2] += fnx;
      normSum[p2 + 1] += fny;
      normSum[p2 + 2] += fnz;

      if (outTriCount < maxOutputTris) {
        ensureTriCap(outTriCount + 1);
        const ti = outTriCount * 3;
        outIndices[ti] = id0;
        outIndices[ti + 1] = id1;
        outIndices[ti + 2] = id2;
        outTriCount++;
      } else {
        hitCap = true;
      }
    }

    triOffset += count;
    const pct = Math.min(99, Math.round((triOffset / triCount) * 100));
    if (pct !== lastPct) {
      lastPct = pct;
      onProgress?.(pct);
    }
    await new Promise((r) => setTimeout(r, 0));
  }

  // Finalize compact Float32Arrays
  const positions = new Float32Array(outVertCount * 3);
  const normals = new Float32Array(outVertCount * 3);
  for (let v = 0; v < outVertCount; v++) {
    const c = vertCounts[v] || 1;
    const base = v * 3;
    positions[base] = posSum[base] / c;
    positions[base + 1] = posSum[base + 1] / c;
    positions[base + 2] = posSum[base + 2] / c;

    const nx = normSum[base];
    const ny = normSum[base + 1];
    const nz = normSum[base + 2];
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (len > 1e-12) {
      normals[base] = nx / len;
      normals[base + 1] = ny / len;
      normals[base + 2] = nz / len;
    } else {
      normals[base] = 0;
      normals[base + 1] = 1;
      normals[base + 2] = 0;
    }
  }

  const indices =
    outVertCount <= 65535
      ? Uint16Array.from(outIndices.subarray(0, outTriCount * 3))
      : outIndices.slice(0, outTriCount * 3);

  return { positions, normals, indices, outVertCount, outTriCount, hitCap };
}

/**
 * Loads an STL File with minimal peak RAM.
 * - For normal binary STLs: streams directly in 1.6 MB slices (no full ArrayBuffer copy).
 * - For very heavy binary STLs (e.g. 62 MB / 1.25M tris like gozluk.stl on iPhone Safari):
 *   runs 2-pass streaming spatial vertex clustering to produce a crisp, compact indexed mesh
 *   that uses ~20–30x less RAM/VRAM and exports cleanly to USDZ without browser resets.
 * - Returns null if the file is ASCII STL so the caller can fall back to STLLoader.
 */
export async function loadOptimizedBinaryStl(
  file: File,
  onProgress?: (pct: number, stage: string) => void
): Promise<OptimizedStlResult | null> {
  const probe = await probeBinaryStlHeader(file);
  if (!probe.isBinary) return null;

  const isMobile = isLikelyMobileDevice();
  const maxTris = isMobile ? 140_000 : 320_000;
  const targetTris = isMobile ? 110_000 : 240_000;

  if (probe.triCount <= maxTris) {
    onProgress?.(5, 'stream');
    return loadBinaryStlDirect(file, probe.triCount, (p) => onProgress?.(p, 'stream'));
  }

  // Heavy binary STL: 2-pass streaming vertex clustering
  onProgress?.(5, 'scan');
  const bounds = await scanBinaryStlBounds(file, probe.triCount);

  // Estimate initial isotropic grid resolution for target triangle count
  let gridRes = isMobile ? 210 : 300;
  if (probe.triCount > 2_000_000) {
    gridRes = isMobile ? 175 : 250;
  }

  let pass = await clusterBinaryStlPass(
    file,
    probe.triCount,
    bounds,
    gridRes,
    maxTris * 2,
    (p) => onProgress?.(10 + Math.round(p * 0.55), 'optimize')
  );

  // If still above our mobile/desktop RAM budget, refine grid resolution once (surface scales ~ gridRes^2)
  if (pass.outTriCount > maxTris && gridRes > 64) {
    const ratio = Math.sqrt(targetTris / Math.max(pass.outTriCount, 1));
    const refinedGrid = Math.max(48, Math.min(gridRes - 16, Math.floor(gridRes * ratio)));
    pass = await clusterBinaryStlPass(
      file,
      probe.triCount,
      bounds,
      refinedGrid,
      maxTris * 2,
      (p) => onProgress?.(68 + Math.round(p * 0.3), 'optimize')
    );
  }

  // Final strict safety trim if an ultra-dense fractal mesh still exceeded maxTris
  const finalTriCount = Math.min(pass.outTriCount, maxTris);
  const finalIndices =
    finalTriCount < pass.outTriCount
      ? pass.indices.slice(0, finalTriCount * 3)
      : pass.indices;

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(pass.positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(pass.normals, 3));
  geometry.setIndex(new THREE.BufferAttribute(finalIndices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  return {
    geometry,
    originalTriangles: probe.triCount,
    outputTriangles: finalTriCount,
    wasOptimized: true,
    hasVertexColors: probe.hasColorHeader,
  };
}
