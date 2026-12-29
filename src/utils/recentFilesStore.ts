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
  materialSettings: MaterialSettings;
  lightingSettings: LightingSettings;
  transformSettings: TransformSettings;
  moldSettings: MoldSettings;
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
