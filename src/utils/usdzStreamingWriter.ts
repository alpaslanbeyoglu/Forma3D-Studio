import * as THREE from 'three';
import { MaterialSettings, UsdzExportOptions } from '../types/studio';
import { getProceduralSurfaceTexture } from './proceduralTextures';

// Precomputed IEEE 802.3 CRC-32 lookup table for fast streaming ZIP checksums
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function updateCrc32(crc: number, chunk: Uint8Array): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < chunk.length; i++) {
    c = CRC32_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const textEncoder = new TextEncoder();

/**
 * Low-memory UTF-8 chunk writer. Flushes small string buffers to Uint8Array chunks
 * so exporting large meshes never builds a single giant JS string or spikes heap memory.
 */
class ChunkedUtf8Writer {
  private buffer = '';
  public readonly chunks: Uint8Array[] = [];
  public byteLength = 0;
  public crc = 0;
  private readonly flushThreshold: number;

  constructor(flushThreshold = 65536) {
    this.flushThreshold = flushThreshold;
  }

  write(text: string): void {
    this.buffer += text;
    if (this.buffer.length >= this.flushThreshold) {
      this.flush();
    }
  }

  flush(): void {
    if (this.buffer.length === 0) return;
    const encoded = textEncoder.encode(this.buffer);
    this.buffer = '';
    this.chunks.push(encoded);
    this.byteLength += encoded.byteLength;
    this.crc = updateCrc32(this.crc, encoded);
  }
}

interface ZipEntryRecord {
  nameBytes: Uint8Array;
  crc: number;
  size: number;
  localHeaderOffset: number;
}

function writeDosDateTime(view: DataView, offset: number): void {
  // Fixed DOS timestamp (2024-01-01 00:00:00) for deterministic archives
  view.setUint16(offset, 0x0000, true);
  view.setUint16(offset + 2, 0x5821, true);
}

/**
 * Builds a 64-byte-aligned STORED (uncompressed, level 0) USDZ ZIP Blob directly
 * from chunked Uint8Array parts without ever duplicating the whole archive in RAM.
 */
function buildUsdzZipBlob(
  entries: Array<{ name: string; chunks: Uint8Array[]; size: number; crc: number }>
): Blob {
  const blobParts: BlobPart[] = [];
  const records: ZipEntryRecord[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    const baseHeaderSize = 30 + nameBytes.byteLength;
    const rawDataStart = offset + baseHeaderSize;
    const rem = rawDataStart & 63;
    let padLen = rem === 0 ? 0 : 64 - rem;
    // ZIP extra field needs at least 4 bytes (2-byte header id + 2-byte data length)
    if (padLen > 0 && padLen < 4) {
      padLen += 64;
    }

    const headerBuf = new Uint8Array(baseHeaderSize + padLen);
    const view = new DataView(headerBuf.buffer);
    view.setUint32(0, 0x04034b50, true); // Local file header signature
    view.setUint16(4, 20, true); // Version needed
    view.setUint16(6, 0, true); // General purpose flag
    view.setUint16(8, 0, true); // Compression method = 0 (STORED, required by USDZ)
    writeDosDateTime(view, 10);
    view.setUint32(14, entry.crc >>> 0, true);
    view.setUint32(18, entry.size >>> 0, true);
    view.setUint32(22, entry.size >>> 0, true);
    view.setUint16(26, nameBytes.byteLength, true);
    view.setUint16(28, padLen, true);
    headerBuf.set(nameBytes, 30);

    if (padLen >= 4) {
      // Apple/USDZ alignment extra field ID (0x1986)
      view.setUint16(baseHeaderSize, 0x1986, true);
      view.setUint16(baseHeaderSize + 2, padLen - 4, true);
    }

    const localHeaderOffset = offset;
    blobParts.push(headerBuf);
    for (const chunk of entry.chunks) {
      blobParts.push(chunk as Uint8Array<ArrayBuffer>);
    }

    offset += headerBuf.byteLength + entry.size;
    records.push({
      nameBytes,
      crc: entry.crc,
      size: entry.size,
      localHeaderOffset,
    });
  }

  const cdStart = offset;
  let cdSize = 0;

  for (const rec of records) {
    const cdBuf = new Uint8Array(46 + rec.nameBytes.byteLength);
    const view = new DataView(cdBuf.buffer);
    view.setUint32(0, 0x02014b50, true); // Central directory signature
    view.setUint16(4, 20, true); // Version made by
    view.setUint16(6, 20, true); // Version needed
    view.setUint16(8, 0, true); // Flag
    view.setUint16(10, 0, true); // Method = 0 (STORED)
    writeDosDateTime(view, 12);
    view.setUint32(16, rec.crc >>> 0, true);
    view.setUint32(20, rec.size >>> 0, true);
    view.setUint32(24, rec.size >>> 0, true);
    view.setUint16(28, rec.nameBytes.byteLength, true);
    view.setUint16(30, 0, true); // Extra len
    view.setUint16(32, 0, true); // Comment len
    view.setUint16(34, 0, true); // Disk number
    view.setUint16(36, 0, true); // Internal attrs
    view.setUint32(38, 0, true); // External attrs
    view.setUint32(42, rec.localHeaderOffset >>> 0, true);
    cdBuf.set(rec.nameBytes, 46);

    blobParts.push(cdBuf);
    cdSize += cdBuf.byteLength;
  }

  const eocd = new Uint8Array(22);
  const eView = new DataView(eocd.buffer);
  eView.setUint32(0, 0x06054b50, true); // End of central directory signature
  eView.setUint16(4, 0, true);
  eView.setUint16(6, 0, true);
  eView.setUint16(8, records.length, true);
  eView.setUint16(10, records.length, true);
  eView.setUint32(12, cdSize >>> 0, true);
  eView.setUint32(16, cdStart >>> 0, true);
  eView.setUint16(20, 0, true);
  blobParts.push(eocd);

  return new Blob(blobParts, { type: 'model/vnd.usdz+zip' });
}

function fmtFloat(n: number, decimals = 4): string {
  if (!Number.isFinite(n)) return '0';
  const rounded = Number(n.toFixed(decimals));
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function fmtColor(color: THREE.Color): string {
  return `(${fmtFloat(color.r, 4)}, ${fmtFloat(color.g, 4)}, ${fmtFloat(color.b, 4)})`;
}

function sanitizeUsdName(raw: string, used: Set<string>, fallback: string): string {
  let clean = (raw || fallback).replace(/[^A-Za-z0-9_]/g, '_');
  if (!clean) clean = fallback;
  if (/^[0-9]/.test(clean)) clean = '_' + clean;
  let candidate = clean;
  let suffix = 1;
  while (used.has(candidate)) {
    candidate = `${clean}_${suffix++}`;
  }
  used.add(candidate);
  return candidate;
}

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface ExportTextureEntry {
  id: number;
  texture: THREE.Texture;
  extension: 'jpg' | 'png';
  mimeType: 'image/jpeg' | 'image/png';
  fileName: string;
}

/**
 * Safely rasterizes a Three.js Texture image into a downscaled PNG/JPEG Uint8Array.
 * Returns null gracefully if the texture image is unsupported or canvas memory fails
 * (preventing mobile Safari crashes).
 */
async function encodeTextureBytes(
  texture: THREE.Texture,
  mimeType: 'image/jpeg' | 'image/png',
  maxTextureSize: number
): Promise<Uint8Array | null> {
  try {
    const img: any = texture?.image;
    if (!img) return null;

    const isDrawable =
      (typeof HTMLImageElement !== 'undefined' && img instanceof HTMLImageElement) ||
      (typeof HTMLCanvasElement !== 'undefined' && img instanceof HTMLCanvasElement) ||
      (typeof OffscreenCanvas !== 'undefined' && img instanceof OffscreenCanvas) ||
      (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap);

    if (!isDrawable) return null;

    const srcW = Number(
      img instanceof HTMLImageElement ? img.naturalWidth || img.width : img.width || 0
    );
    const srcH = Number(
      img instanceof HTMLImageElement ? img.naturalHeight || img.height : img.height || 0
    );
    if (srcW <= 0 || srcH <= 0) return null;

    const scale = Math.min(1, maxTextureSize / Math.max(srcW, srcH));
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = dstW;
    canvas.height = dstH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    if (texture.flipY) {
      ctx.translate(0, dstH);
      ctx.scale(1, -1);
    }
    ctx.drawImage(img, 0, 0, dstW, dstH);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, mimeType, mimeType === 'image/jpeg' ? 0.85 : undefined)
    );

    // Explicitly free canvas backing store immediately (crucial for iOS Safari)
    canvas.width = 0;
    canvas.height = 0;

    if (!blob) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return bytes.byteLength > 0 ? bytes : null;
  } catch {
    return null;
  }
}

interface ResolvedMaterialData {
  usdName: string;
  color: THREE.Color;
  roughness: number;
  metalness: number;
  opacity: number;
  emissive: THREE.Color;
  emissiveIntensity: number;
  doubleSided: boolean;
  map?: ExportTextureEntry;
  roughnessMap?: ExportTextureEntry;
  normalMap?: ExportTextureEntry;
}

/**
 * Generates a memory-safe, AR QuickLook compatible .USDZ Blob using chunked UTF-8 streaming,
 * incremental CRC-32, exact 64-byte alignment, and cooperative event-loop yielding.
 */
export async function generateStreamingUsdz(
  sourceGroup: THREE.Group,
  materialSettings: MaterialSettings,
  options: UsdzExportOptions,
  onProgress?: (percent: number, stage: string) => void
): Promise<{ blobUrl: string; fileName: string; byteSize: number }> {
  onProgress?.(5, 'preparing');
  sourceGroup.updateMatrixWorld(true);

  const unitMultiplier =
    options.scaleUnit === 'cm' ? 0.01 : options.scaleUnit === 'mm' ? 0.001 : 1.0;

  // Collect visible valid meshes and total triangle count
  const meshes: THREE.Mesh[] = [];
  let totalTriangles = 0;
  sourceGroup.traverse((child) => {
    if ((child as THREE.Mesh).isMesh && child.visible) {
      const m = child as THREE.Mesh;
      const pos = m.geometry?.attributes?.position;
      if (!pos || pos.count < 3) return;
      const triCount = m.geometry.index
        ? Math.floor(m.geometry.index.count / 3)
        : Math.floor(pos.count / 3);
      if (triCount <= 0) return;
      meshes.push(m);
      totalTriangles += triCount;
    }
  });

  if (meshes.length === 0 || totalTriangles === 0) {
    throw new Error('Dışa aktarılacak görünür bir 3B yüzey bulunamadı.');
  }

  // Adaptive precision & texture cap for large models to keep RAM/file size safe on mobile Safari
  const isHeavyModel = totalTriangles > 90_000;
  const isUltraHeavy = totalTriangles > 220_000;
  const coordDecimals = isUltraHeavy ? 3 : isHeavyModel ? 3 : 5;
  const maxTextureSize = isHeavyModel ? 512 : 1024;

  // Compute global floor offset (minY) in final exported space
  let floorOffsetY = 0;
  if (options.placeOnFloor) {
    const tempBox = new THREE.Box3();
    const globalBox = new THREE.Box3();
    for (const m of meshes) {
      if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
      if (m.geometry.boundingBox) {
        tempBox.copy(m.geometry.boundingBox).applyMatrix4(m.matrixWorld);
        if (Number.isFinite(tempBox.min.y)) {
          globalBox.union(tempBox);
        }
      }
    }
    if (!globalBox.isEmpty() && Number.isFinite(globalBox.min.y)) {
      floorOffsetY = -globalBox.min.y * unitMultiplier;
    }
  }

  const surfaceTex = options.bakeProceduralTextures
    ? getProceduralSurfaceTexture(materialSettings.surfacePattern, materialSettings.patternScale)
    : null;

  // Deduplicate textures and materials
  const textureMap = new Map<string, ExportTextureEntry>();
  const textureList: ExportTextureEntry[] = [];
  const registerTexture = (
    tex: THREE.Texture | null | undefined,
    preferJpeg: boolean
  ): ExportTextureEntry | undefined => {
    if (!tex || !tex.image) return undefined;
    const key = `${tex.uuid}_${preferJpeg ? 'jpg' : 'png'}`;
    const existing = textureMap.get(key);
    if (existing) return existing;
    const id = textureList.length;
    const extension: 'jpg' | 'png' = preferJpeg ? 'jpg' : 'png';
    const entry: ExportTextureEntry = {
      id,
      texture: tex,
      extension,
      mimeType: preferJpeg ? 'image/jpeg' : 'image/png',
      fileName: `textures/Texture_${id}.${extension}`,
    };
    textureMap.set(key, entry);
    textureList.push(entry);
    return entry;
  };

  const usedMaterialNames = new Set<string>();
  const usedMeshNames = new Set<string>();
  const materialsByKey = new Map<string, ResolvedMaterialData>();
  const materialsList: ResolvedMaterialData[] = [];

  const resolveSingleMaterial = (rawMat: any): ResolvedMaterialData => {
    if (materialSettings.useOriginalMaterials && rawMat) {
      const key = `orig_${rawMat.uuid}`;
      const existing = materialsByKey.get(key);
      if (existing) return existing;

      const isTransparent = Boolean(
        rawMat.transparent || (typeof rawMat.opacity === 'number' && rawMat.opacity < 0.99)
      );
      const data: ResolvedMaterialData = {
        usdName: sanitizeUsdName(rawMat.name || 'Mat', usedMaterialNames, 'Mat'),
        color: rawMat.color?.isColor ? rawMat.color.clone() : new THREE.Color(0xd4d8de),
        roughness: typeof rawMat.roughness === 'number' ? rawMat.roughness : 0.4,
        metalness: typeof rawMat.metalness === 'number' ? rawMat.metalness : 0.1,
        opacity: typeof rawMat.opacity === 'number' ? rawMat.opacity : 1.0,
        emissive: rawMat.emissive?.isColor ? rawMat.emissive.clone() : new THREE.Color(0x000000),
        emissiveIntensity:
          typeof rawMat.emissiveIntensity === 'number' ? rawMat.emissiveIntensity : 0,
        doubleSided: rawMat.side === THREE.DoubleSide || materialSettings.doubleSided,
        map: registerTexture(rawMat.map, !isTransparent),
        roughnessMap: registerTexture(rawMat.roughnessMap, false),
        normalMap: registerTexture(rawMat.normalMap, false),
      };
      materialsByKey.set(key, data);
      materialsList.push(data);
      return data;
    }

    const customKey = 'studio_custom_pbr';
    const existing = materialsByKey.get(customKey);
    if (existing) return existing;

    const data: ResolvedMaterialData = {
      usdName: sanitizeUsdName('StudioMaterial', usedMaterialNames, 'StudioMaterial'),
      color: new THREE.Color(materialSettings.color),
      roughness: materialSettings.roughness,
      metalness: materialSettings.metalness,
      opacity:
        materialSettings.transmission > 0.05
          ? Math.min(materialSettings.opacity, 0.35)
          : materialSettings.opacity,
      emissive: new THREE.Color(materialSettings.emissiveColor),
      emissiveIntensity: materialSettings.emissiveIntensity,
      doubleSided: materialSettings.doubleSided,
      roughnessMap: registerTexture(surfaceTex, false),
    };
    materialsByKey.set(customKey, data);
    materialsList.push(data);
    return data;
  };

  // Pre-encode textures BEFORE streaming geometry so we only link textures that succeeded
  const encodedTextures = new Map<string, Uint8Array>();
  const meshMaterialRefs: ResolvedMaterialData[] = meshes.map((m) => {
    const srcMat =
      materialSettings.useOriginalMaterials && m.userData.originalMaterial
        ? Array.isArray(m.userData.originalMaterial)
          ? m.userData.originalMaterial[0]
          : m.userData.originalMaterial
        : null;
    return resolveSingleMaterial(srcMat);
  });

  if (textureList.length > 0) {
    onProgress?.(10, 'textures');
    for (let i = 0; i < textureList.length; i++) {
      const entry = textureList[i];
      const bytes = await encodeTextureBytes(entry.texture, entry.mimeType, maxTextureSize);
      if (bytes) {
        encodedTextures.set(entry.fileName, bytes);
      }
      await yieldToMain();
    }
  }

  // Begin streaming model.usda
  const writer = new ChunkedUtf8Writer(65536);
  const rootName = sanitizeUsdName(
    options.fileName.replace(/\.(blend|blend1|stl|obj|glb|gltf|usdz)$/i, ''),
    new Set(),
    'Forma3D_Model'
  );

  writer.write(
    `#usda 1.0\n(\n\tcustomLayerData = {\n\t\tstring creator = "Forma3D Studio"\n\t}\n\tdefaultPrim = "Root"\n\tmetersPerUnit = 1\n\tupAxis = "Y"\n)\n\n`
  );
  writer.write(`def Xform "Root"\n{\n`);
  writer.write(`\tdef Scope "Scenes" (\n\t\tkind = "sceneLibrary"\n\t)\n\t{\n`);
  writer.write(
    `\t\tdef Xform "${rootName}" (\n\t\t\tcustomData = {\n\t\t\t\tbool preliminary_collidesWithEnvironment = 0\n\t\t\t\tstring sceneName = "${rootName}"\n\t\t\t}\n\t\t\tsceneName = "${rootName}"\n\t\t)\n\t\t{\n`
  );
  writer.write(`\t\t\ttoken preliminary:anchoring:type = "plane"\n`);
  writer.write(`\t\t\ttoken preliminary:planeAnchoring:alignment = "horizontal"\n\n`);

  // Scratch math objects for zero-GC transformation
  const vPos = new THREE.Vector3();
  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const vNorm = new THREE.Vector3();
  const normalMatrix = new THREE.Matrix3();
  const YIELD_INTERVAL = 12000;
  let processedTriangles = 0;

  for (let mIdx = 0; mIdx < meshes.length; mIdx++) {
    const mesh = meshes[mIdx];
    const geo = mesh.geometry as THREE.BufferGeometry;
    const posAttr = geo.attributes.position;
    const normAttr = geo.attributes.normal;
    const uvAttr = geo.attributes.uv;
    const idxAttr = geo.index;

    const meshUsdName = sanitizeUsdName(
      mesh.name || `Parca_${mIdx + 1}`,
      usedMeshNames,
      `Parca_${mIdx + 1}`
    );
    const matData = meshMaterialRefs[mIdx];
    const matNeedsUv = Boolean(
      (matData.map && encodedTextures.has(matData.map.fileName)) ||
        (matData.roughnessMap && encodedTextures.has(matData.roughnessMap.fileName)) ||
        (matData.normalMap && encodedTextures.has(matData.normalMap.fileName))
    );

    const triCount = idxAttr
      ? Math.floor(idxAttr.count / 3)
      : Math.floor(posAttr.count / 3);
    const isNegativeScale = mesh.matrixWorld.determinant() < 0;
    const useFlatNormals = Boolean(materialSettings.flatShading);

    normalMatrix.getNormalMatrix(mesh.matrixWorld);

    writer.write(`\t\t\tdef Mesh "${meshUsdName}" (\n\t\t\t\tprepend apiSchemas = ["MaterialBindingAPI"]\n\t\t\t)\n\t\t\t{\n`);
    writer.write(`\t\t\t\tuniform token subdivisionScheme = "none"\n`);
    writer.write(`\t\t\t\trel material:binding = </Materials/${matData.usdName}>\n`);
    if (matData.doubleSided) {
      writer.write(`\t\t\t\tbool doubleSided = 1\n`);
    }

    // 1. faceVertexCounts (batched chunks for speed & low GC)
    writer.write(`\t\t\t\tint[] faceVertexCounts = [`);
    if (triCount > 0) {
      writer.write('3');
      let remaining = triCount - 1;
      const chunk256 = ',3'.repeat(256);
      let written = 1;
      while (remaining >= 256) {
        writer.write(chunk256);
        remaining -= 256;
        written += 256;
        if ((written & 32767) === 0) await yieldToMain();
      }
      if (remaining > 0) {
        writer.write(',3'.repeat(remaining));
      }
    }
    writer.write(`]\n`);

    // 2. faceVertexIndices
    writer.write(`\t\t\t\tint[] faceVertexIndices = [`);
    if (useFlatNormals) {
      for (let i = 0; i < triCount * 3; i++) {
        writer.write(i === 0 ? String(i) : `,${i}`);
        if ((i & 32767) === 32767) await yieldToMain();
      }
    } else if (idxAttr) {
      for (let t = 0; t < triCount; t++) {
        const b = t * 3;
        const i0 = idxAttr.getX(b);
        const i1 = idxAttr.getX(isNegativeScale ? b + 2 : b + 1);
        const i2 = idxAttr.getX(isNegativeScale ? b + 1 : b + 2);
        writer.write(t === 0 ? `${i0},${i1},${i2}` : `,${i0},${i1},${i2}`);
        if ((t & 16383) === 16383) await yieldToMain();
      }
    } else {
      for (let t = 0; t < triCount; t++) {
        const b = t * 3;
        const i0 = b;
        const i1 = isNegativeScale ? b + 2 : b + 1;
        const i2 = isNegativeScale ? b + 1 : b + 2;
        writer.write(t === 0 ? `${i0},${i1},${i2}` : `,${i0},${i1},${i2}`);
        if ((t & 16383) === 16383) await yieldToMain();
      }
    }
    writer.write(`]\n`);

    // 3. points (world-transformed, scaled, and floor-aligned)
    writer.write(`\t\t\t\tpoint3f[] points = [`);
    if (useFlatNormals) {
      for (let t = 0; t < triCount; t++) {
        const b = t * 3;
        const i0 = idxAttr ? idxAttr.getX(b) : b;
        const i1 = idxAttr
          ? idxAttr.getX(isNegativeScale ? b + 2 : b + 1)
          : isNegativeScale
            ? b + 2
            : b + 1;
        const i2 = idxAttr
          ? idxAttr.getX(isNegativeScale ? b + 1 : b + 2)
          : isNegativeScale
            ? b + 1
            : b + 2;
        const verts = [i0, i1, i2];
        for (let k = 0; k < 3; k++) {
          vPos.fromBufferAttribute(posAttr, verts[k]).applyMatrix4(mesh.matrixWorld);
          const x = vPos.x * unitMultiplier;
          const y = vPos.y * unitMultiplier + floorOffsetY;
          const z = vPos.z * unitMultiplier;
          const prefix = t === 0 && k === 0 ? '' : ',';
          writer.write(
            `${prefix}(${fmtFloat(x, coordDecimals)},${fmtFloat(y, coordDecimals)},${fmtFloat(z, coordDecimals)})`
          );
        }
        if ((t % YIELD_INTERVAL) === YIELD_INTERVAL - 1) {
          processedTriangles += YIELD_INTERVAL;
          onProgress?.(
            Math.min(82, Math.round(15 + (processedTriangles / Math.max(totalTriangles * 2, 1)) * 67)),
            'geometry'
          );
          await yieldToMain();
        }
      }
    } else {
      const vertCount = posAttr.count;
      for (let i = 0; i < vertCount; i++) {
        vPos.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
        const x = vPos.x * unitMultiplier;
        const y = vPos.y * unitMultiplier + floorOffsetY;
        const z = vPos.z * unitMultiplier;
        writer.write(
          i === 0
            ? `(${fmtFloat(x, coordDecimals)},${fmtFloat(y, coordDecimals)},${fmtFloat(z, coordDecimals)})`
            : `,(${fmtFloat(x, coordDecimals)},${fmtFloat(y, coordDecimals)},${fmtFloat(z, coordDecimals)})`
        );
        if ((i & 16383) === 16383) {
          onProgress?.(
            Math.min(60, Math.round(15 + ((mIdx + i / vertCount) / meshes.length) * 45)),
            'geometry'
          );
          await yieldToMain();
        }
      }
    }
    writer.write(`]\n`);

    // 4. normals
    writer.write(`\t\t\t\tnormal3f[] normals = [`);
    if (useFlatNormals || !normAttr) {
      for (let t = 0; t < triCount; t++) {
        const b = t * 3;
        const i0 = idxAttr ? idxAttr.getX(b) : b;
        const i1 = idxAttr
          ? idxAttr.getX(isNegativeScale ? b + 2 : b + 1)
          : isNegativeScale
            ? b + 2
            : b + 1;
        const i2 = idxAttr
          ? idxAttr.getX(isNegativeScale ? b + 1 : b + 2)
          : isNegativeScale
            ? b + 1
            : b + 2;
        vA.fromBufferAttribute(posAttr, i0).applyMatrix4(mesh.matrixWorld);
        vB.fromBufferAttribute(posAttr, i1).applyMatrix4(mesh.matrixWorld);
        vC.fromBufferAttribute(posAttr, i2).applyMatrix4(mesh.matrixWorld);
        e1.subVectors(vB, vA);
        e2.subVectors(vC, vA);
        vNorm.crossVectors(e1, e2);
        if (vNorm.lengthSq() > 1e-12) vNorm.normalize();
        else vNorm.set(0, 1, 0);
        const nStr = `(${fmtFloat(vNorm.x, 3)},${fmtFloat(vNorm.y, 3)},${fmtFloat(vNorm.z, 3)})`;
        writer.write(t === 0 ? `${nStr},${nStr},${nStr}` : `,${nStr},${nStr},${nStr}`);
        if ((t % YIELD_INTERVAL) === YIELD_INTERVAL - 1) await yieldToMain();
      }
      writer.write(`] (\n\t\t\t\t\tinterpolation = "${useFlatNormals ? 'vertex' : 'faceVarying'}"\n\t\t\t\t)\n`);
    } else {
      const vertCount = normAttr.count;
      for (let i = 0; i < vertCount; i++) {
        vNorm.fromBufferAttribute(normAttr, i).applyMatrix3(normalMatrix);
        if (vNorm.lengthSq() > 1e-12) vNorm.normalize();
        else vNorm.set(0, 1, 0);
        writer.write(
          i === 0
            ? `(${fmtFloat(vNorm.x, 3)},${fmtFloat(vNorm.y, 3)},${fmtFloat(vNorm.z, 3)})`
            : `,(${fmtFloat(vNorm.x, 3)},${fmtFloat(vNorm.y, 3)},${fmtFloat(vNorm.z, 3)})`
        );
        if ((i & 16383) === 16383) await yieldToMain();
      }
      writer.write(`] (\n\t\t\t\t\tinterpolation = "vertex"\n\t\t\t\t)\n`);
    }

    // 5. UVs — only emit when a texture actually uses them (huge RAM/size savings for STL models!)
    if (matNeedsUv) {
      let minX = 0, minY = 0, minZ = 0, sx = 1, sy = 1, sz = 1;
      if (!uvAttr) {
        if (!geo.boundingBox) geo.computeBoundingBox();
        const bb = geo.boundingBox;
        if (bb) {
          minX = bb.min.x; minY = bb.min.y; minZ = bb.min.z;
          sx = bb.max.x - bb.min.x || 1;
          sy = bb.max.y - bb.min.y || 1;
          sz = bb.max.z - bb.min.z || 1;
        }
      }

      const emitUvForIndex = (idx: number, isFirst: boolean) => {
        let u = 0;
        let v = 0;
        if (uvAttr && idx < uvAttr.count) {
          u = uvAttr.getX(idx);
          v = 1 - uvAttr.getY(idx);
        } else {
          const px = (posAttr.getX(idx) - minX) / sx;
          const py = (posAttr.getY(idx) - minY) / sy;
          const pz = (posAttr.getZ(idx) - minZ) / sz;
          const nx = normAttr ? Math.abs(normAttr.getX(idx)) : 0;
          const ny = normAttr ? Math.abs(normAttr.getY(idx)) : 1;
          const nz = normAttr ? Math.abs(normAttr.getZ(idx)) : 0;
          if (nx >= ny && nx >= nz) { u = pz; v = py; }
          else if (ny >= nx && ny >= nz) { u = px; v = pz; }
          else { u = px; v = py; }
        }
        writer.write(
          isFirst
            ? `(${fmtFloat(u, 4)},${fmtFloat(v, 4)})`
            : `,(${fmtFloat(u, 4)},${fmtFloat(v, 4)})`
        );
      };

      writer.write(`\t\t\t\ttexCoord2f[] primvars:st = [`);
      if (useFlatNormals) {
        for (let t = 0; t < triCount; t++) {
          const b = t * 3;
          const i0 = idxAttr ? idxAttr.getX(b) : b;
          const i1 = idxAttr
            ? idxAttr.getX(isNegativeScale ? b + 2 : b + 1)
            : isNegativeScale
              ? b + 2
              : b + 1;
          const i2 = idxAttr
            ? idxAttr.getX(isNegativeScale ? b + 1 : b + 2)
            : isNegativeScale
              ? b + 1
              : b + 2;
          emitUvForIndex(i0, t === 0);
          emitUvForIndex(i1, false);
          emitUvForIndex(i2, false);
          if ((t & 16383) === 16383) await yieldToMain();
        }
      } else {
        const vertCount = posAttr.count;
        for (let i = 0; i < vertCount; i++) {
          emitUvForIndex(i, i === 0);
          if ((i & 16383) === 16383) await yieldToMain();
        }
      }
      writer.write(`] (\n\t\t\t\t\tinterpolation = "vertex"\n\t\t\t\t)\n`);
    }

    writer.write(`\t\t\t}\n\n`);
    onProgress?.(
      Math.min(88, Math.round(60 + ((mIdx + 1) / meshes.length) * 28)),
      'geometry'
    );
    await yieldToMain();
  }

  writer.write(`\t\t}\n\t}\n}\n\n`);

  // Write Materials Scope
  writer.write(`def "Materials"\n{\n`);
  for (const mat of materialsList) {
    const validMap = mat.map && encodedTextures.has(mat.map.fileName) ? mat.map : undefined;
    const validRoughMap =
      mat.roughnessMap && encodedTextures.has(mat.roughnessMap.fileName)
        ? mat.roughnessMap
        : undefined;
    const validNormalMap =
      mat.normalMap && encodedTextures.has(mat.normalMap.fileName)
        ? mat.normalMap
        : undefined;

    writer.write(`\tdef Material "${mat.usdName}"\n\t{\n`);
    writer.write(`\t\ttoken outputs:surface.connect = </Materials/${mat.usdName}/PreviewSurface.outputs:surface>\n\n`);
    writer.write(`\t\tdef Shader "PreviewSurface"\n\t\t{\n`);
    writer.write(`\t\t\tuniform token info:id = "UsdPreviewSurface"\n`);

    if (validMap) {
      writer.write(`\t\t\tcolor3f inputs:diffuseColor.connect = </Materials/${mat.usdName}/DiffuseTex.outputs:rgb>\n`);
    } else {
      writer.write(`\t\t\tcolor3f inputs:diffuseColor = ${fmtColor(mat.color)}\n`);
    }

    if (validRoughMap) {
      writer.write(`\t\t\tfloat inputs:roughness.connect = </Materials/${mat.usdName}/RoughnessTex.outputs:r>\n`);
    } else {
      writer.write(`\t\t\tfloat inputs:roughness = ${fmtFloat(mat.roughness, 4)}\n`);
    }

    if (validNormalMap) {
      writer.write(`\t\t\tnormal3f inputs:normal.connect = </Materials/${mat.usdName}/NormalTex.outputs:rgb>\n`);
    }

    writer.write(`\t\t\tfloat inputs:metallic = ${fmtFloat(mat.metalness, 4)}\n`);
    if (mat.opacity < 0.99) {
      writer.write(`\t\t\tfloat inputs:opacity = ${fmtFloat(mat.opacity, 4)}\n`);
    }
    if (mat.emissiveIntensity > 0.001) {
      const em = mat.emissive.clone().multiplyScalar(mat.emissiveIntensity);
      writer.write(`\t\t\tcolor3f inputs:emissiveColor = ${fmtColor(em)}\n`);
    }
    writer.write(`\t\t\ttoken outputs:surface\n\t\t}\n`);

    const writeUvReader = (id: string, mapEntry: ExportTextureEntry, shaderName: string, isSrgb: boolean, isNormal = false) => {
      writer.write(`\n\t\tdef Shader "UVReader_${id}"\n\t\t{\n`);
      writer.write(`\t\t\tuniform token info:id = "UsdPrimvarReader_float2"\n`);
      writer.write(`\t\t\ttoken inputs:varname = "st"\n`);
      writer.write(`\t\t\tfloat2 outputs:result\n\t\t}\n`);

      writer.write(`\n\t\tdef Shader "${shaderName}"\n\t\t{\n`);
      writer.write(`\t\t\tuniform token info:id = "UsdUVTexture"\n`);
      writer.write(`\t\t\tasset inputs:file = @./${mapEntry.fileName}@\n`);
      writer.write(`\t\t\tfloat2 inputs:st.connect = </Materials/${mat.usdName}/UVReader_${id}.outputs:result>\n`);
      writer.write(`\t\t\ttoken inputs:wrapS = "repeat"\n`);
      writer.write(`\t\t\ttoken inputs:wrapT = "repeat"\n`);
      writer.write(`\t\t\ttoken inputs:sourceColorSpace = "${isSrgb ? 'sRGB' : 'raw'}"\n`);
      if (isNormal) {
        writer.write(`\t\t\tfloat4 inputs:scale = (2, 2, 2, 1)\n`);
        writer.write(`\t\t\tfloat4 inputs:bias = (-1, -1, -1, 0)\n`);
      }
      writer.write(`\t\t\tfloat3 outputs:rgb\n`);
      writer.write(`\t\t\tfloat outputs:r\n\t\t}\n`);
    };

    if (validMap) writeUvReader('diff', validMap, 'DiffuseTex', true);
    if (validRoughMap) writeUvReader('rough', validRoughMap, 'RoughnessTex', false);
    if (validNormalMap) writeUvReader('norm', validNormalMap, 'NormalTex', false, true);

    writer.write(`\t}\n\n`);
  }
  writer.write(`}\n`);
  writer.flush();

  onProgress?.(94, 'packaging');
  await yieldToMain();

  // Assemble 64-byte-aligned STORED USDZ archive directly as a Blob (model.usda MUST be first)
  const zipEntries: Array<{ name: string; chunks: Uint8Array[]; size: number; crc: number }> = [
    {
      name: 'model.usda',
      chunks: writer.chunks,
      size: writer.byteLength,
      crc: writer.crc,
    },
  ];

  encodedTextures.forEach((bytes, fileName) => {
    zipEntries.push({
      name: fileName,
      chunks: [bytes],
      size: bytes.byteLength,
      crc: updateCrc32(0, bytes),
    });
  });

  const blob = buildUsdzZipBlob(zipEntries);
  const blobUrl = URL.createObjectURL(blob);

  const sanitizedBase = options.fileName
    .replace(/\.(blend|blend1|stl|obj|glb|gltf|usdz)$/i, '')
    .trim();
  const finalName = `${sanitizedBase || 'model'}.usdz`;

  onProgress?.(100, 'done');

  return {
    blobUrl,
    fileName: finalName,
    byteSize: blob.size,
  };
}
