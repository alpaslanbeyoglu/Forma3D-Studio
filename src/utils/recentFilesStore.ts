import * as THREE from 'three';
import {
  LightingSettings,
  MaterialSettings,
  ModelStats,
  MoldSettings,
  TransformSettings,
} from '../types/studio';

export const MAX_RECENT_FILES = 3;

const DB_NAME = 'forma3d_workspace_history_v1';
const DB_VERSION = 1;
const META_STORE = 'recent_meta';
const BLOB_STORE = 'recent_blobs';

export interface RecentWorkMeta {
  id: string;
  fileName: string;
  fileFormat: ModelStats['fileFormat'];
  fileSizeBytes: number;
  fileSizeLabel: string;
  triangleCount: number;
  vertexCount: number;
  updatedAt: number;
  sourceType: 'file' | 'sample';
  sampleId?: string | null;
  thumbnailDataUrl?: string | null;
  blobKind?: 'raw' | 'compact_mesh';
  originalTriangles?: number;
  wasOptimized?: boolean;
  materialSettings: MaterialSettings;
  lightingSettings: LightingSettings;
  transformSettings: TransformSettings;
  moldSettings: MoldSettings;
}

const COMPACT_MAGIC = 0x4d443346; // 'F3DM' little-endian
const MAX_RAW_BLOB_BYTES = 18 * 1024 * 1024; // Avoid copying 20-65MB raw STLs into iOS IndexedDB

/**
 * Serializes a THREE.Group's first/merged indexed geometry into a tiny binary Blob
 * ('F3DM' header + float32 positions + float32 normals + optional uint16/uint32 indices).
 * Used when the original uploaded file is too large (>18 MB) for safe mobile IndexedDB storage.
 */
export function serializeCompactMeshBlob(group: THREE.Group): Blob | null {
  let targetMesh: THREE.Mesh | null = null;
  let meshCount = 0;
  group.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      if (!targetMesh) targetMesh = obj as THREE.Mesh;
      meshCount++;
    }
  });
  if (!targetMesh || meshCount !== 1) return null;

  const geo = (targetMesh as THREE.Mesh).geometry as THREE.BufferGeometry;
  const posAttr = geo.getAttribute('position');
  if (!posAttr || posAttr.count === 0) return null;

  const normAttr = geo.getAttribute('normal');
  const idxAttr = geo.getIndex();
  const vertCount = posAttr.count;
  const indexCount = idxAttr ? idxAttr.count : 0;
  const indexWidth = vertCount <= 65535 ? 2 : 4;

  const posBytes = vertCount * 3 * 4;
  const normBytes = normAttr ? vertCount * 3 * 4 : 0;
  const idxBytes = indexCount * indexWidth;
  const totalBytes = 20 + posBytes + normBytes + idxBytes;

  if (totalBytes > 24 * 1024 * 1024) return null;

  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  view.setUint32(0, COMPACT_MAGIC, true);
  view.setUint32(4, vertCount, true);
  view.setUint32(8, normAttr ? 1 : 0, true);
  view.setUint32(12, indexCount, true);
  view.setUint32(16, indexWidth, true);

  let offset = 20;
  const posOut = new Float32Array(buf, offset, vertCount * 3);
  if (posAttr.array instanceof Float32Array && posAttr.array.length === vertCount * 3) {
    posOut.set(posAttr.array);
  } else {
    for (let i = 0; i < vertCount; i++) {
      posOut[i * 3] = posAttr.getX(i);
      posOut[i * 3 + 1] = posAttr.getY(i);
      posOut[i * 3 + 2] = posAttr.getZ(i);
    }
  }
  offset += posBytes;

  if (normAttr) {
    const normOut = new Float32Array(buf, offset, vertCount * 3);
    if (normAttr.array instanceof Float32Array && normAttr.array.length === vertCount * 3) {
      normOut.set(normAttr.array);
    } else {
      for (let i = 0; i < vertCount; i++) {
        normOut[i * 3] = normAttr.getX(i);
        normOut[i * 3 + 1] = normAttr.getY(i);
        normOut[i * 3 + 2] = normAttr.getZ(i);
      }
    }
    offset += normBytes;
  }

  if (idxAttr && indexCount > 0) {
    if (indexWidth === 2) {
      const idxOut = new Uint16Array(buf, offset, indexCount);
      for (let i = 0; i < indexCount; i++) idxOut[i] = idxAttr.getX(i);
    } else {
      const idxOut = new Uint32Array(buf, offset, indexCount);
      if (idxAttr.array instanceof Uint32Array && idxAttr.array.length === indexCount) {
        idxOut.set(idxAttr.array);
      } else {
        for (let i = 0; i < indexCount; i++) idxOut[i] = idxAttr.getX(i);
      }
    }
  }

  return new Blob([buf], { type: 'application/octet-stream' });
}

export function shouldUseCompactBlob(fileSizeBytes: number): boolean {
  return fileSizeBytes > MAX_RAW_BLOB_BYTES;
}

export async function parseCompactMeshBlob(blob: Blob, fileName: string): Promise<THREE.Group | null> {
  const buf = await blob.arrayBuffer();
  if (buf.byteLength < 20) return null;
  const view = new DataView(buf);
  if (view.getUint32(0, true) !== COMPACT_MAGIC) return null;

  const vertCount = view.getUint32(4, true);
  const hasNormals = view.getUint32(8, true) === 1;
  const indexCount = view.getUint32(12, true);
  const indexWidth = view.getUint32(16, true);

  let offset = 20;
  const posArr = new Float32Array(buf, offset, vertCount * 3).slice();
  offset += vertCount * 3 * 4;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));

  if (hasNormals) {
    const normArr = new Float32Array(buf, offset, vertCount * 3).slice();
    geo.setAttribute('normal', new THREE.BufferAttribute(normArr, 3));
    offset += vertCount * 3 * 4;
  } else {
    geo.computeVertexNormals();
  }

  if (indexCount > 0) {
    if (indexWidth === 2) {
      const idxArr = new Uint16Array(buf, offset, indexCount).slice();
      geo.setIndex(new THREE.BufferAttribute(idxArr, 1));
    } else {
      const idxArr = new Uint32Array(buf, offset, indexCount).slice();
      geo.setIndex(new THREE.BufferAttribute(idxArr, 1));
    }
  }

  geo.computeBoundingBox();
  geo.computeBoundingSphere();

  const stlMat = new THREE.MeshPhysicalMaterial({
    name: 'STL_Orijinal_Yuzey',
    color: 0xb8c2cc,
    roughness: 0.32,
    metalness: 0.78,
    clearcoat: 0.15,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geo, stlMat);
  mesh.userData.originalMaterial = stlMat.clone();
  mesh.name = fileName.replace(/\.\w+$/i, '') || 'STL_Katmani';
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}

function openHistoryDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(BLOB_STORE)) {
        db.createObjectStore(BLOB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

export function buildRecentEntryId(fileName: string, fileSizeBytes: number, sampleId?: string | null): string {
  if (sampleId) return `sample__${sampleId}`;
  return `file__${fileName}__${fileSizeBytes}`;
}

export async function listRecentFiles(): Promise<RecentWorkMeta[]> {
  try {
    const db = await openHistoryDb();
    return await new Promise<RecentWorkMeta[]>((resolve, reject) => {
      const tx = db.transaction(META_STORE, 'readonly');
      const store = tx.objectStore(META_STORE);
      const req = store.getAll();
      req.onsuccess = () => {
        const items = (req.result as RecentWorkMeta[]) || [];
        items.sort((a, b) => b.updatedAt - a.updatedAt);
        resolve(items.slice(0, MAX_RECENT_FILES));
      };
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
  } catch {
    return [];
  }
}

export async function saveRecentFileEntry(
  meta: RecentWorkMeta,
  fileBlob?: Blob | null
): Promise<RecentWorkMeta[]> {
  try {
    const db = await openHistoryDb();
    const existingAll = await new Promise<RecentWorkMeta[]>((resolve) => {
      const tx = db.transaction(META_STORE, 'readonly');
      const req = tx.objectStore(META_STORE).getAll();
      req.onsuccess = () => resolve((req.result as RecentWorkMeta[]) || []);
      req.onerror = () => resolve([]);
    });

    // Keep target entry + most recent others up to MAX_RECENT_FILES
    const sortedOthers = existingAll
      .filter((item) => item.id !== meta.id)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    const toKeep = [meta, ...sortedOthers].slice(0, MAX_RECENT_FILES);
    const keepIds = new Set(toKeep.map((x) => x.id));
    const toDelete = existingAll.filter((x) => !keepIds.has(x.id)).map((x) => x.id);

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([META_STORE, BLOB_STORE], 'readwrite');
      const metaStore = tx.objectStore(META_STORE);
      const blobStore = tx.objectStore(BLOB_STORE);

      metaStore.put(meta);
      if (fileBlob && meta.sourceType === 'file') {
        blobStore.put({ id: meta.id, blob: fileBlob, fileName: meta.fileName });
      }

      for (const oldId of toDelete) {
        metaStore.delete(oldId);
        blobStore.delete(oldId);
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });

    db.close();
    return toKeep;
  } catch {
    // Graceful fallback if storage quota is exceeded (try saving metadata only without blob)
    try {
      const db = await openHistoryDb();
      await new Promise<void>((resolve) => {
        const tx = db.transaction(META_STORE, 'readwrite');
        tx.objectStore(META_STORE).put({ ...meta, thumbnailDataUrl: null });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      db.close();
    } catch {
      // ignore
    }
    return listRecentFiles();
  }
}

export async function updateRecentEntrySettings(
  id: string,
  partial: Partial<
    Pick<
      RecentWorkMeta,
      | 'materialSettings'
      | 'lightingSettings'
      | 'transformSettings'
      | 'moldSettings'
      | 'thumbnailDataUrl'
      | 'updatedAt'
    >
  >
): Promise<RecentWorkMeta | null> {
  try {
    const db = await openHistoryDb();
    const updated = await new Promise<RecentWorkMeta | null>((resolve) => {
      const tx = db.transaction(META_STORE, 'readwrite');
      const store = tx.objectStore(META_STORE);
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const existing = getReq.result as RecentWorkMeta | undefined;
        if (!existing) {
          resolve(null);
          return;
        }
        const next: RecentWorkMeta = {
          ...existing,
          ...partial,
          updatedAt: partial.updatedAt ?? existing.updatedAt,
        };
        store.put(next);
        resolve(next);
      };
      getReq.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
    });
    return updated;
  } catch {
    return null;
  }
}

export async function loadRecentFileBlob(id: string): Promise<File | null> {
  try {
    const db = await openHistoryDb();
    const record = await new Promise<{ blob?: Blob; fileName?: string } | null>((resolve) => {
      const tx = db.transaction(BLOB_STORE, 'readonly');
      const req = tx.objectStore(BLOB_STORE).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
    });
    if (!record?.blob) return null;
    if (record.blob instanceof File) return record.blob;
    return new File([record.blob], record.fileName || 'model.stl', {
      type: record.blob.type || 'application/octet-stream',
    });
  } catch {
    return null;
  }
}

export async function deleteRecentFile(id: string): Promise<RecentWorkMeta[]> {
  try {
    const db = await openHistoryDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction([META_STORE, BLOB_STORE], 'readwrite');
      tx.objectStore(META_STORE).delete(id);
      tx.objectStore(BLOB_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {
    // ignore
  }
  return listRecentFiles();
}
