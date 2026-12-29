import React, { useState, useEffect, useRef, useCallback } from 'react';
import * as THREE from 'three';
import {
  Camera,
  Download,
  FileUp,
  AlertCircle,
  X,
  Palette,
  Sun,
  Layers,
  Globe,
  ChevronUp,
  ChevronDown,
  Box,
} from 'lucide-react';
import {
  DEFAULT_MOLD_SETTINGS,
  LightingSettings,
  MaterialSettings,
  ModelStats,
  MoldSettings,
  TransformSettings,
} from './types/studio';
import {
  DEFAULT_LIGHTING_SETTINGS,
  DEFAULT_MATERIAL_SETTINGS,
  LIGHTING_PRESETS,
  MATERIAL_PRESETS,
} from './utils/studioPresets';
import { SAMPLE_MODELS } from './utils/sampleModels';
import { computeGroupStats, load3DFile } from './utils/fileLoader';
import { createSampleBlendFileBuffer, parseBlendFile } from './utils/blendParser';
import { Language, t } from './utils/i18n';
import { Viewport3D } from './components/Viewport3D';
import { FileAndScenePanel } from './components/FileAndScenePanel';
import { MaterialAndLightingInspector } from './components/MaterialAndLightingInspector';
import { UsdzExportModal } from './components/UsdzExportModal';

import { computeFlippedBaseQuaternion } from './utils/baseSelector';
import {
  RecentWorkMeta,
  buildRecentEntryId,
  deleteRecentFile,
  listRecentFiles,
  loadRecentFileBlob,
  parseCompactMeshBlob,
  saveRecentFileEntry,
  serializeCompactMeshBlob,
  shouldUseCompactBlob,
  updateRecentEntrySettings,
} from './utils/recentFilesStore';

const DEFAULT_TRANSFORM: TransformSettings = {
  scale: 1.0,
  rotationX: 0,
  rotationY: 0,
  rotationZ: 0,
  alignToFloor: true,
  baseQuaternion: null,
};

type MobileSheetType = 'none' | 'file' | 'material' | 'lighting' | 'mold';

export default function App() {
  const [language, setLanguage] = useState<Language>(() => {
    try {
      const saved = window.localStorage.getItem('forma3d_lang');
      if (saved === 'en' || saved === 'tr') return saved;
    } catch {
      // ignore storage errors
    }
    return 'tr';
  });

  const [modelGroup, setModelGroup] = useState<THREE.Group | null>(null);
  const [activeSampleId, setActiveSampleId] = useState<string | null>('turbine_stl');
  const [inspectorTab, setInspectorTab] = useState<'material' | 'lighting' | 'mold'>('material');
  const [mobileSheet, setMobileSheet] = useState<MobileSheetType>('none');
  const [isMobileSheetExpanded, setIsMobileSheetExpanded] = useState(false);
  const [materialSettings, setMaterialSettings] = useState<MaterialSettings>(
    DEFAULT_MATERIAL_SETTINGS
  );
  const [lightingSettings, setLightingSettings] = useState<LightingSettings>(
    DEFAULT_LIGHTING_SETTINGS
  );
  const [moldSettings, setMoldSettings] = useState<MoldSettings>(
    DEFAULT_MOLD_SETTINGS
  );
  const [moldGroups, setMoldGroups] = useState<{
    moldGroup: THREE.Group | null;
    partAGroup: THREE.Group | null;
    partBGroup: THREE.Group | null;
  }>({ moldGroup: null, partAGroup: null, partBGroup: null });
  const [transformSettings, setTransformSettings] =
    useState<TransformSettings>(DEFAULT_TRANSFORM);

  const [modelStats, setModelStats] = useState<ModelStats>({
    fileName: 'aero_turbin_carki.stl',
    fileFormat: 'STL',
    fileSize: '428.4 KB',
    meshCount: 1,
    vertexCount: 0,
    triangleCount: 0,
    dimensions: { x: 3.8, y: 1.4, z: 3.8 },
    subMeshes: [],
  });

  const [isLoading, setIsLoading] = useState(false);
  const [loadingMessage, setLoadingMessage] = useState('Model hazırlanıyor...');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [infoBanner, setInfoBanner] = useState<string | null>(null);
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const [isSelectingBase, setIsSelectingBase] = useState(false);
  const [snapshotPreview, setSnapshotPreview] = useState<{
    blob: Blob;
    url: string;
    fileName: string;
  } | null>(null);

  const [recentFiles, setRecentFiles] = useState<RecentWorkMeta[]>([]);
  const [activeRecentId, setActiveRecentId] = useState<string | null>(null);

  const captureScreenshotRef = useRef<(() => void) | null>(null);
  const captureThumbnailRef = useRef<(() => string | null) | null>(null);
  const autoSelectBaseRef = useRef<(() => boolean) | null>(null);
  const headerFileInputRef = useRef<HTMLInputElement | null>(null);
  const isRestoringRecentRef = useRef(false);
  const thumbTimerRef = useRef<number | null>(null);

  const toggleLanguage = () => {
    setLanguage((prev) => {
      const next: Language = prev === 'tr' ? 'en' : 'tr';
      try {
        window.localStorage.setItem('forma3d_lang', next);
      } catch {
        // ignore storage errors
      }
      document.documentElement.lang = next;
      return next;
    });
  };

  const handleSelectSample = useCallback((sampleId: string) => {
    const sample = SAMPLE_MODELS.find((s) => s.id === sampleId);
    if (!sample) return;

    setErrorBanner(null);
    setInfoBanner(null);
    setActiveSampleId(sampleId);
    setActiveRecentId(null);
    const group = sample.buildGroup();
    const ext = sample.formatBadge.toLowerCase();
    const stats = computeGroupStats(
      group,
      `${sample.id}.${ext}`,
      sample.formatBadge,
      sample.formatBadge === 'BLEND' ? '612.0 KB' : '428.4 KB',
      sample.formatBadge === 'BLEND' ? '4.0' : undefined
    );
    setModelGroup(group);
    setModelStats(stats);
    setTransformSettings(DEFAULT_TRANSFORM);
    setIsSelectingBase(false);
    setMaterialSettings((prev) => ({
      ...prev,
      useOriginalMaterials: true,
      presetId: 'original',
    }));
  }, []);

  // Load initial sample model & recent file history metadata on mount (never auto-load binary to prevent crash loops)
  useEffect(() => {
    handleSelectSample('turbine_stl');
    listRecentFiles().then((items) => setRecentFiles(items));

    const updateAppHeight = () => {
      const vv = window.visualViewport;
      const vh = vv ? vv.height : window.innerHeight;
      const offsetTop = vv ? vv.offsetTop : 0;
      document.documentElement.style.setProperty('--app-height', `${vh}px`);
      document.documentElement.style.setProperty('--app-offset-top', `${offsetTop}px`);
    };

    updateAppHeight();
    window.addEventListener('resize', updateAppHeight);
    window.addEventListener('orientationchange', updateAppHeight);
    window.visualViewport?.addEventListener('resize', updateAppHeight);
    window.visualViewport?.addEventListener('scroll', updateAppHeight);

    return () => {
      if (thumbTimerRef.current !== null) {
        window.clearTimeout(thumbTimerRef.current);
      }
      window.removeEventListener('resize', updateAppHeight);
      window.removeEventListener('orientationchange', updateAppHeight);
      window.visualViewport?.removeEventListener('resize', updateAppHeight);
      window.visualViewport?.removeEventListener('scroll', updateAppHeight);
    };
  }, [handleSelectSample]);

  // Debounced persistence of workspace settings for the active recent file
  useEffect(() => {
    if (!activeRecentId || isRestoringRecentRef.current) return;
    const targetId = activeRecentId;
    const timer = window.setTimeout(() => {
      const updatedAt = Date.now();
      updateRecentEntrySettings(targetId, {
        materialSettings,
        lightingSettings,
        transformSettings,
        moldSettings,
        updatedAt,
      }).then((updated) => {
        if (!updated) return;
        setRecentFiles((prev) => {
          const exists = prev.some((item) => item.id === updated.id);
          if (!exists) return prev;
          return prev
            .map((item) => (item.id === updated.id ? updated : item))
            .sort((a, b) => b.updatedAt - a.updatedAt);
        });
      });
    }, 650);

    return () => window.clearTimeout(timer);
  }, [activeRecentId, materialSettings, lightingSettings, transformSettings, moldSettings]);

  const scheduleThumbnailCapture = useCallback((entryId: string) => {
    if (thumbTimerRef.current !== null) {
      window.clearTimeout(thumbTimerRef.current);
    }
    thumbTimerRef.current = window.setTimeout(() => {
      thumbTimerRef.current = null;
      const thumb = captureThumbnailRef.current?.();
      if (!thumb) return;
      updateRecentEntrySettings(entryId, { thumbnailDataUrl: thumb }).then((updated) => {
        if (!updated) return;
        setRecentFiles((prev) =>
          prev.map((item) =>
            item.id === updated.id ? { ...item, thumbnailDataUrl: thumb } : item
          )
        );
      });
    }, 800);
  }, []);

  // Handle user uploading a 3D file (.blend, .blend1, .stl, .obj, .glb, .ply, .fbx, .3ds, .dae)
  const handleFileLoad = useCallback(
    async (file: File) => {
      setIsLoading(true);
      setErrorBanner(null);
      setInfoBanner(null);
      const ext = file.name.split('.').pop()?.toUpperCase() || '';
      setLoadingMessage(
        ext.startsWith('BLEND')
          ? t(
              language,
              `${file.name} SDNA ikili blokları ve materyalleri çözümleniyor...`,
              `Parsing ${file.name} SDNA binary blocks & materials...`
            )
          : t(
              language,
              `${file.name} 3B geometri ve materyaller sahneye aktarılıyor...`,
              `Importing ${file.name} 3D geometry & materials into scene...`
            )
      );

      try {
        const { group, stats, wasOptimized, originalTriangles } = await load3DFile(
          file,
          (pct, stage) => {
            if (stage === 'scan') {
              setLoadingMessage(
                t(
                  language,
                  `${file.name} taranıyor... (%${pct})`,
                  `Scanning ${file.name}... (${pct}%)`
                )
              );
            } else if (stage === 'optimize') {
              setLoadingMessage(
                t(
                  language,
                  `${file.name} mobil bellek için optimize ediliyor... (%${pct})`,
                  `Optimizing ${file.name} for mobile memory... (${pct}%)`
                )
              );
            } else {
              setLoadingMessage(
                t(
                  language,
                  `${file.name} yükleniyor... (%${pct})`,
                  `Loading ${file.name}... (${pct}%)`
                )
              );
            }
          }
        );

        const nextMaterial: MaterialSettings = {
          ...materialSettings,
          useOriginalMaterials: true,
          presetId: 'original',
        };
        const entryId = buildRecentEntryId(file.name, file.size);

        isRestoringRecentRef.current = true;
        setActiveSampleId(null);
        setActiveRecentId(entryId);
        setModelGroup(group);
        setModelStats(stats);
        setTransformSettings(DEFAULT_TRANSFORM);
        setIsSelectingBase(false);
        setMaterialSettings(nextMaterial);

        if (wasOptimized && originalTriangles) {
          const numLocale = language === 'en' ? 'en-US' : 'tr-TR';
          setInfoBanner(
            t(
              language,
              `Bellek koruması aktif: ${file.name} (${originalTriangles.toLocaleString(numLocale)} üçgen → ${stats.triangleCount.toLocaleString(numLocale)} üçgen) Safari sıfırlamasını önlemek için kayıpsıza yakın optimize edildi.`,
              `Memory guard active: ${file.name} (${originalTriangles.toLocaleString(numLocale)} tris → ${stats.triangleCount.toLocaleString(numLocale)} tris) was optimized to prevent Safari resets.`
            )
          );
        }

        // For large files (>18 MB), cache compact indexed geometry (~2-4 MB) instead of copying 62 MB raw STL into iOS IndexedDB
        const useCompact = shouldUseCompactBlob(file.size);
        const blobToSave: Blob | null = useCompact ? serializeCompactMeshBlob(group) : file;
        const blobKind: RecentWorkMeta['blobKind'] = useCompact && blobToSave ? 'compact_mesh' : 'raw';

        const meta: RecentWorkMeta = {
          id: entryId,
          fileName: file.name,
          fileFormat: stats.fileFormat,
          fileSizeBytes: file.size,
          fileSizeLabel: stats.fileSize,
          triangleCount: stats.triangleCount,
          vertexCount: stats.vertexCount,
          updatedAt: Date.now(),
          sourceType: 'file',
          sampleId: null,
          thumbnailDataUrl: null,
          blobKind,
          originalTriangles: originalTriangles ?? stats.triangleCount,
          wasOptimized: Boolean(wasOptimized),
          materialSettings: nextMaterial,
          lightingSettings,
          transformSettings: DEFAULT_TRANSFORM,
          moldSettings,
        };

        saveRecentFileEntry(meta, blobToSave).then((nextList) => {
          setRecentFiles(nextList);
          scheduleThumbnailCapture(entryId);
        });

        window.setTimeout(() => {
          isRestoringRecentRef.current = false;
        }, 120);
      } catch (err) {
        setErrorBanner(
          err instanceof Error
            ? err.message
            : t(
                language,
                'Dosya okunurken bir hata oluştu. Lütfen desteklenen bir 3B model dosyası seçin.',
                'Failed to read file. Please select a supported 3D model file.'
              )
        );
      } finally {
        setIsLoading(false);
      }
    },
    [language, materialSettings, lightingSettings, moldSettings, scheduleThumbnailCapture]
  );

  // Restore one of the last 3 saved files and its workspace settings from IndexedDB
  const handleRestoreRecent = useCallback(
    async (entry: RecentWorkMeta) => {
      if (entry.sourceType === 'sample' && entry.sampleId) {
        handleSelectSample(entry.sampleId);
        setMaterialSettings(entry.materialSettings);
        setLightingSettings(entry.lightingSettings);
        setTransformSettings(entry.transformSettings);
        setMoldSettings(entry.moldSettings);
        return;
      }

      setIsLoading(true);
      setErrorBanner(null);
      setLoadingMessage(
        t(
          language,
          `${entry.fileName} ve kayıtlı ayarları geri yükleniyor...`,
          `Restoring ${entry.fileName} and saved settings...`
        )
      );

      try {
        const storedFile = await loadRecentFileBlob(entry.id);
        if (!storedFile) {
          setErrorBanner(
            t(
              language,
              'Bu dosyanın cihaz önbelleğindeki verisi bulunamadı. Dosyayı yeniden yükleyebilirsiniz.',
              'Cached file data could not be found on this device. Please re-import the file.'
            )
          );
          return;
        }

        let group: THREE.Group;
        let stats: ModelStats;

        if (entry.blobKind === 'compact_mesh') {
          const parsedGroup = await parseCompactMeshBlob(storedFile, entry.fileName);
          if (!parsedGroup) {
            throw new Error(
              t(
                language,
                'Kayıtlı optimize model verisi okunamadı. Dosyayı yeniden yükleyin.',
                'Could not read cached optimized model data. Please re-import the file.'
              )
            );
          }
          group = parsedGroup;
          stats = computeGroupStats(group, entry.fileName, entry.fileFormat, entry.fileSizeLabel);
        } else {
          const res = await load3DFile(storedFile);
          group = res.group;
          stats = res.stats;
        }

        isRestoringRecentRef.current = true;
        setActiveSampleId(null);
        setActiveRecentId(entry.id);
        setModelGroup(group);
        setModelStats(stats);
        setMaterialSettings(entry.materialSettings);
        setLightingSettings(entry.lightingSettings);
        setTransformSettings(entry.transformSettings);
        setMoldSettings(entry.moldSettings);
        setIsSelectingBase(false);

        const now = Date.now();
        updateRecentEntrySettings(entry.id, { updatedAt: now }).then((updated) => {
          if (!updated) return;
          setRecentFiles((prev) =>
            prev
              .map((item) => (item.id === updated.id ? updated : item))
              .sort((a, b) => b.updatedAt - a.updatedAt)
          );
        });

        if (!entry.thumbnailDataUrl) {
          scheduleThumbnailCapture(entry.id);
        }

        window.setTimeout(() => {
          isRestoringRecentRef.current = false;
        }, 120);
      } catch (err) {
        setErrorBanner(
          err instanceof Error
            ? err.message
            : t(
                language,
                'Kayıtlı çalışma geri yüklenirken bir hata oluştu.',
                'Failed to restore saved workspace.'
              )
        );
      } finally {
        setIsLoading(false);
      }
    },
    [language, handleSelectSample, scheduleThumbnailCapture]
  );

  const handleDeleteRecent = useCallback(async (id: string) => {
    const nextList = await deleteRecentFile(id);
    setRecentFiles(nextList);
    setActiveRecentId((prev) => (prev === id ? null : prev));
  }, []);

  // Live binary .blend parser verification test triggered from Top Bar
  const handleRunLiveBlendBinaryTest = async () => {
    setIsLoading(true);
    setErrorBanner(null);
    setLoadingMessage(
      t(
        language,
        'Gerçek ikili .blend (Blender 4.0 SDNA) dosyası oluşturulup ayrıştırılıyor...',
        'Generating and parsing live binary .blend (Blender 4.0 SDNA) file...'
      )
    );
    try {
      const geo = new THREE.TorusKnotGeometry(1.15, 0.34, 180, 32, 3, 4);
      const blendBuffer = createSampleBlendFileBuffer(geo, 'Canli_Blender4_SDNA_Mesh');
      const parsed = await parseBlendFile(blendBuffer);
      const stats = computeGroupStats(
        parsed.group,
        language === 'en' ? 'live_test_model.blend' : 'canli_test_modeli.blend',
        'BLEND',
        `${(blendBuffer.byteLength / 1024).toFixed(1)} KB`,
        parsed.blenderVersion
      );
      setActiveSampleId(null);
      setActiveRecentId(null);
      setModelGroup(parsed.group);
      setModelStats(stats);
      setTransformSettings(DEFAULT_TRANSFORM);
      setIsSelectingBase(false);
      setMaterialSettings((prev) => ({
        ...prev,
        useOriginalMaterials: true,
        presetId: 'original',
      }));
    } catch (err) {
      setErrorBanner(
        err instanceof Error
          ? err.message
          : t(language, '.blend testi sırasında hata oluştu.', 'Error during .blend test.')
      );
    } finally {
      setIsLoading(false);
    }
  };

  const handleToggleSubMeshVisibility = (subMeshId: string) => {
    if (!modelGroup) return;
    modelGroup.traverse((child) => {
      if ((child as THREE.Mesh).isMesh && child.uuid === subMeshId) {
        child.visible = !child.visible;
      }
    });
    setModelStats((prev) => ({
      ...prev,
      subMeshes: prev.subMeshes.map((sm) =>
        sm.id === subMeshId ? { ...sm, visible: !sm.visible } : sm
      ),
    }));
  };

  const handleUpdateMaterial = (partial: Partial<MaterialSettings>) => {
    setMaterialSettings((prev) => {
      const keys = Object.keys(partial);
      const isViewportFlagOnly = keys.every((k) =>
        ['wireframe', 'flatShading', 'doubleSided'].includes(k)
      );
      const nextUseOriginal =
        partial.useOriginalMaterials !== undefined
          ? partial.useOriginalMaterials
          : isViewportFlagOnly
            ? prev.useOriginalMaterials
            : false;

      return {
        ...prev,
        ...partial,
        useOriginalMaterials: nextUseOriginal,
      };
    });
  };

  const handleApplyMaterialPreset = (presetId: string) => {
    const found = MATERIAL_PRESETS.find((p) => p.id === presetId);
    if (!found) return;
    setMaterialSettings((prev) => ({
      ...prev,
      useOriginalMaterials: false,
      presetId: found.id,
      ...found.settings,
    }));
  };

  const handleUpdateLighting = (partial: Partial<LightingSettings>) => {
    setLightingSettings((prev) => ({ ...prev, ...partial }));
  };

  const handleApplyLightingPreset = (presetId: string) => {
    const found = LIGHTING_PRESETS.find((p) => p.id === presetId);
    if (!found) return;
    setLightingSettings((prev) => ({
      ...prev,
      presetId: found.id,
      ...found.settings,
    }));
  };

  const handleUpdateTransform = (partial: Partial<TransformSettings>) => {
    setTransformSettings((prev) => ({ ...prev, ...partial }));
  };

  const handleUpdateMoldSettings = (partial: Partial<MoldSettings>) => {
    setMoldSettings((prev) => ({ ...prev, ...partial }));
  };

  const openMobileTab = (tab: MobileSheetType) => {
    if (tab === 'material' || tab === 'lighting' || tab === 'mold') {
      setInspectorTab(tab);
    }
    setMobileSheet((current) => {
      if (current === tab) {
        setIsMobileSheetExpanded(false);
        return 'none';
      }
      return tab;
    });
  };

  const handleMoldGroupCreated = useCallback(
    (groups: {
      moldGroup: THREE.Group;
      partAGroup: THREE.Group;
      partBGroup: THREE.Group;
    }) => {
      setMoldGroups(groups);
    },
    []
  );

  const handleSelectBaseQuaternion = useCallback(
    (quat: [number, number, number, number]) => {
      setTransformSettings((prev) => ({
        ...prev,
        baseQuaternion: quat,
        rotationX: 0,
        rotationY: 0,
        rotationZ: 0,
        alignToFloor: true,
      }));
      setIsSelectingBase(false);
    },
    []
  );

  const handleAutoSelectBase = useCallback(() => {
    autoSelectBaseRef.current?.();
  }, []);

  const handleFlipBase = useCallback(() => {
    setTransformSettings((prev) => ({
      ...prev,
      baseQuaternion: computeFlippedBaseQuaternion(prev),
      rotationX: 0,
      rotationY: 0,
      rotationZ: 0,
      alignToFloor: true,
    }));
  }, []);

  const handleClearBase = useCallback(() => {
    setTransformSettings((prev) => ({
      ...prev,
      baseQuaternion: null,
      rotationX: 0,
      rotationY: 0,
      rotationZ: 0,
    }));
    setIsSelectingBase(false);
  }, []);

  const handleCloseSnapshot = useCallback(() => {
    setSnapshotPreview((prev) => {
      if (prev?.url) {
        setTimeout(() => URL.revokeObjectURL(prev.url), 1000);
      }
      return null;
    });
  }, []);

  const handleSnapshotCaptured = useCallback(
    (snapshot: { blob: Blob; url: string; fileName: string }) => {
      const isIosOrMobile =
        /iPad|iPhone|iPod|Android/i.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

      if (isIosOrMobile) {
        setSnapshotPreview((prev) => {
          if (prev?.url) URL.revokeObjectURL(prev.url);
          return snapshot;
        });
        return;
      }

      // Safe Blob URL download on desktop (no giant data: URI)
      const a = document.createElement('a');
      a.href = snapshot.url;
      a.download = snapshot.fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(snapshot.url), 5000);
    },
    []
  );

  return (
    <div className="app-viewport-shell flex flex-col overflow-hidden bg-[#0B0D11] text-[#F1F5F9]">
      {/* Top Bar: Responsive header with Wordmark, Desktop Nav, and Action Buttons */}
      <header className="ios-safe-top min-h-[50px] sm:min-h-[56px] pb-1.5 sm:pb-0 shrink-0 flex items-center justify-between gap-2 px-3 sm:px-6 bg-[#12151C] border-b border-white/[0.07] z-30">
        {/* Zone 1: Single text element wordmark */}
        <a
          href="#studio"
          onClick={(e) => {
            e.preventDefault();
            handleSelectSample('turbine_stl');
          }}
          className="text-base sm:text-lg font-display font-bold tracking-tight text-white whitespace-nowrap shrink-0"
        >
          Forma3D
        </a>

        {/* Zone 2: Desktop clean text navigation links */}
        <nav className="hidden md:flex items-center gap-6 text-xs font-medium text-slate-300">
          <button
            type="button"
            onClick={() => handleSelectSample('turbine_stl')}
            className="hover:text-white hover:underline underline-offset-4 transition-colors cursor-pointer whitespace-nowrap"
          >
            {t(language, 'CAD .STL Örneği', 'CAD .STL Sample')}
          </button>
          <button
            type="button"
            onClick={handleRunLiveBlendBinaryTest}
            className="hover:text-white hover:underline underline-offset-4 transition-colors cursor-pointer whitespace-nowrap"
          >
            {t(language, 'Canlı .BLEND Ayrıştırıcı', 'Live .BLEND Parser')}
          </button>
          <button
            type="button"
            onClick={() => setInspectorTab('material')}
            className={`hover:text-white hover:underline underline-offset-4 transition-colors cursor-pointer whitespace-nowrap ${
              inspectorTab === 'material' ? 'text-amber-400 font-semibold' : ''
            }`}
          >
            {t(language, 'Malzeme & Renk', 'Material & Color')}
          </button>
          <button
            type="button"
            onClick={() => setInspectorTab('lighting')}
            className={`hover:text-white hover:underline underline-offset-4 transition-colors cursor-pointer whitespace-nowrap ${
              inspectorTab === 'lighting' ? 'text-amber-400 font-semibold' : ''
            }`}
          >
            {t(language, 'Işık Stüdyosu', 'Lighting Studio')}
          </button>
          <button
            type="button"
            onClick={() => {
              setMoldSettings((prev) => ({ ...prev, enabled: true }));
              setInspectorTab('mold');
            }}
            className={`hover:text-white hover:underline underline-offset-4 transition-colors cursor-pointer whitespace-nowrap flex items-center gap-1 ${
              inspectorTab === 'mold' ? 'text-cyan-400 font-semibold' : ''
            }`}
          >
            <Box className="w-3.5 h-3.5 text-cyan-400" />
            <span>{t(language, '3D Kalıp Studio', '3D Mold Studio')}</span>
          </button>
        </nav>

        {/* Zone 3: Language Switcher & Primary Actions */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={toggleLanguage}
            className="min-h-[38px] inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-[11px] font-semibold text-slate-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            title={t(language, 'Switch to English', 'Türkçe diline geç')}
          >
            <Globe className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span>{language === 'tr' ? 'TR · EN' : 'EN · TR'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setMoldSettings((prev) => ({ ...prev, enabled: true }));
              setInspectorTab('mold');
            }}
            className="hidden sm:inline-flex min-h-[38px] items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/50 text-xs font-semibold text-cyan-300 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            title={t(language, '3D Silikon Kalıp Üretim Modülünü Aç', 'Open 3D Mold Studio')}
          >
            <Box className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
            <span>{t(language, 'Kalıp Üret', '3D Mold')}</span>
          </button>

          <input
            ref={headerFileInputRef}
            type="file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) {
                handleFileLoad(f);
                e.target.value = '';
              }
            }}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => headerFileInputRef.current?.click()}
            className="hidden sm:inline-flex min-h-[38px] items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/50 text-xs font-semibold text-amber-300 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            title={t(
              language,
              '.blend, .stl, .obj, .glb, .ply, .fbx, .3ds veya .dae Yükle',
              'Import .blend, .stl, .obj, .glb, .ply, .fbx, .3ds, or .dae'
            )}
          >
            <FileUp className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span>{t(language, 'Model Yükle', 'Import')}</span>
          </button>

          <button
            type="button"
            onClick={() => captureScreenshotRef.current?.()}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-xs font-medium text-slate-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            title={t(
              language,
              'Sahnenin PNG Render Görüntüsünü İndir',
              'Capture PNG Render Snapshot'
            )}
          >
            <Camera className="w-3.5 h-3.5 text-slate-300 shrink-0" />
            <span className="hidden sm:inline">
              {t(language, 'Render Al', 'Snapshot')}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setIsExportModalOpen(true)}
            className="min-h-[38px] inline-flex items-center gap-1 sm:gap-1.5 px-3 sm:px-3.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 shadow-sm"
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span>.USDZ</span>
          </button>
        </div>
      </header>

      {/* Main Studio Workspace: 3 Columns on Desktop, Split-Screen Live 3D + Studio Dock on Mobile */}
      <div className="flex-1 flex flex-col lg:flex-row min-h-0 relative overflow-hidden">
        {/* Left Desktop Sidebar: File Upload, Sample Models, Telemetry & Sub-meshes */}
        <div className="hidden lg:flex shrink-0 h-full">
          <FileAndScenePanel
            language={language}
            modelStats={modelStats}
            activeSampleId={activeSampleId}
            recentFiles={recentFiles}
            activeRecentId={activeRecentId}
            transformSettings={transformSettings}
            isSelectingBase={isSelectingBase}
            onToggleSelectingBase={setIsSelectingBase}
            onAutoSelectBase={handleAutoSelectBase}
            onFlipBase={handleFlipBase}
            onClearBase={handleClearBase}
            onSelectFile={handleFileLoad}
            onSelectSample={handleSelectSample}
            onRestoreRecent={handleRestoreRecent}
            onDeleteRecent={handleDeleteRecent}
            onToggleSubMeshVisibility={handleToggleSubMeshVisibility}
            onUpdateTransform={handleUpdateTransform}
            onResetTransform={() => {
              setTransformSettings(DEFAULT_TRANSFORM);
              setIsSelectingBase(false);
            }}
          />
        </div>

        {/* Center Full 3D WebGL Viewport (Stays live and visible in top half when mobile panel is open!) */}
        <main className="flex-1 relative min-w-0 min-h-0 h-full">
          {errorBanner && (
            <div className="absolute top-14 sm:top-16 left-1/2 -translate-x-1/2 z-30 max-w-lg w-full px-4">
              <div className="flex items-start justify-between gap-3 p-3.5 rounded-xl bg-red-950/95 border border-red-500/40 text-red-200 text-xs shadow-xl">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  <span>{errorBanner}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setErrorBanner(null)}
                  className="text-red-300 hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

          {infoBanner && !errorBanner && (
            <div className="absolute top-14 sm:top-16 left-1/2 -translate-x-1/2 z-20 max-w-lg w-full px-4">
              <div className="flex items-start justify-between gap-3 p-3 rounded-xl bg-amber-950/92 border border-amber-500/40 text-amber-100 text-[11px] shadow-xl">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span>{infoBanner}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setInfoBanner(null)}
                  className="text-amber-300 hover:text-white cursor-pointer shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}

          <Viewport3D
            language={language}
            modelGroup={modelGroup}
            materialSettings={materialSettings}
            lightingSettings={lightingSettings}
            moldSettings={moldSettings}
            transformSettings={transformSettings}
            onUpdateLighting={handleUpdateLighting}
            onUpdateMaterial={handleUpdateMaterial}
            onMoldGroupCreated={handleMoldGroupCreated}
            isSelectingBase={isSelectingBase}
            onToggleSelectingBase={setIsSelectingBase}
            onSelectBaseQuaternion={handleSelectBaseQuaternion}
            onFileDrop={handleFileLoad}
            isLoading={isLoading}
            loadingMessage={loadingMessage}
            captureScreenshotRef={captureScreenshotRef}
            captureThumbnailRef={captureThumbnailRef}
            autoSelectBaseRef={autoSelectBaseRef}
            onSnapshotCaptured={handleSnapshotCaptured}
          />
        </main>

        {/* Right Desktop Sidebar: Simplified Material Studio, Lighting Inspector & 3D Mold Studio */}
        <div className="hidden lg:flex shrink-0 h-full">
          <MaterialAndLightingInspector
            language={language}
            activeTab={inspectorTab}
            onTabChange={setInspectorTab}
            materialSettings={materialSettings}
            lightingSettings={lightingSettings}
            moldSettings={moldSettings}
            modelStats={modelStats}
            modelGroup={modelGroup}
            partAGroup={moldGroups.partAGroup}
            partBGroup={moldGroups.partBGroup}
            moldGroup={moldGroups.moldGroup}
            onUpdateMaterial={handleUpdateMaterial}
            onApplyMaterialPreset={handleApplyMaterialPreset}
            onResetMaterial={() => setMaterialSettings(DEFAULT_MATERIAL_SETTINGS)}
            onUpdateLighting={handleUpdateLighting}
            onApplyLightingPreset={handleApplyLightingPreset}
            onResetLighting={() => setLightingSettings(DEFAULT_LIGHTING_SETTINGS)}
            onUpdateMoldSettings={handleUpdateMoldSettings}
            onResetMoldSettings={() => setMoldSettings(DEFAULT_MOLD_SETTINGS)}
          />
        </div>

        {/* Mobile Split-Screen Bottom Studio Panel (Leaves 3D Model visible in top half!) */}
        {mobileSheet !== 'none' && (
          <div
            className={`lg:hidden w-full shrink-0 bg-[#12151C] rounded-t-2xl border-t border-white/15 shadow-2xl flex flex-col overflow-hidden z-20 transition-all duration-200 ${
              isMobileSheetExpanded ? 'h-[62%] max-h-[62%]' : 'h-[44%] max-h-[44%]'
            }`}
          >
            {/* Interactive Expand / Collapse Handle Bar */}
            <button
              type="button"
              onClick={() => setIsMobileSheetExpanded((prev) => !prev)}
              className="w-full flex items-center justify-center gap-1.5 py-1.5 bg-[#0E1017] border-b border-white/[0.05] text-[10px] font-medium text-slate-400 hover:text-white cursor-pointer shrink-0"
            >
              <div className="w-9 h-1 rounded-full bg-white/25" />
              {isMobileSheetExpanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-amber-400" />
              ) : (
                <ChevronUp className="w-3.5 h-3.5 text-amber-400" />
              )}
            </button>

            {/* Sheet Content */}
            <div className="flex-1 min-h-0 overflow-hidden">
              {mobileSheet === 'file' ? (
                <FileAndScenePanel
                  language={language}
                  modelStats={modelStats}
                  activeSampleId={activeSampleId}
                  recentFiles={recentFiles}
                  activeRecentId={activeRecentId}
                  transformSettings={transformSettings}
                  isSelectingBase={isSelectingBase}
                  onToggleSelectingBase={(active) => {
                    setIsSelectingBase(active);
                    if (active) setMobileSheet('none');
                  }}
                  onAutoSelectBase={() => {
                    handleAutoSelectBase();
                    setMobileSheet('none');
                  }}
                  onFlipBase={handleFlipBase}
                  onClearBase={handleClearBase}
                  onSelectFile={(file) => {
                    handleFileLoad(file);
                    setMobileSheet('none');
                  }}
                  onSelectSample={(sampleId) => {
                    handleSelectSample(sampleId);
                    setMobileSheet('none');
                  }}
                  onRestoreRecent={(entry) => {
                    handleRestoreRecent(entry);
                    setMobileSheet('none');
                  }}
                  onDeleteRecent={handleDeleteRecent}
                  onToggleSubMeshVisibility={handleToggleSubMeshVisibility}
                  onUpdateTransform={handleUpdateTransform}
                  onResetTransform={() => {
                    setTransformSettings(DEFAULT_TRANSFORM);
                    setIsSelectingBase(false);
                  }}
                  onClose={() => setMobileSheet('none')}
                />
              ) : (
                <MaterialAndLightingInspector
                  language={language}
                  activeTab={inspectorTab}
                  onTabChange={(nextTab) => {
                    setInspectorTab(nextTab);
                    setMobileSheet(nextTab);
                  }}
                  materialSettings={materialSettings}
                  lightingSettings={lightingSettings}
                  moldSettings={moldSettings}
                  modelStats={modelStats}
                  modelGroup={modelGroup}
                  partAGroup={moldGroups.partAGroup}
                  partBGroup={moldGroups.partBGroup}
                  moldGroup={moldGroups.moldGroup}
                  onUpdateMaterial={handleUpdateMaterial}
                  onApplyMaterialPreset={handleApplyMaterialPreset}
                  onResetMaterial={() => setMaterialSettings(DEFAULT_MATERIAL_SETTINGS)}
                  onUpdateLighting={handleUpdateLighting}
                  onApplyLightingPreset={handleApplyLightingPreset}
                  onResetLighting={() => setLightingSettings(DEFAULT_LIGHTING_SETTINGS)}
                  onUpdateMoldSettings={handleUpdateMoldSettings}
                  onResetMoldSettings={() => setMoldSettings(DEFAULT_MOLD_SETTINGS)}
                  onClose={() => setMobileSheet('none')}
                />
              )}
            </div>
          </div>
        )}
      </div>

      {/* Mobile Studio Bottom Navigation Bar — iOS Safari & iPhone 14 Pro Max Home Indicator safe */}
      <nav className="lg:hidden shrink-0 bg-[#12151C] border-t border-white/[0.08] grid grid-cols-5 items-center px-1.5 pt-1.5 ios-safe-bottom-nav z-30">
        <button
          type="button"
          onClick={() => headerFileInputRef.current?.click()}
          className="min-h-[46px] flex flex-col items-center justify-center gap-1 py-1 rounded-xl text-[11px] font-semibold text-amber-400 active:bg-white/5 transition-colors cursor-pointer whitespace-nowrap"
        >
          <FileUp className="w-4 h-4 shrink-0" />
          <span>{t(language, 'Yükle', 'Import')}</span>
        </button>

        <button
          type="button"
          onClick={() => openMobileTab('file')}
          className={`min-h-[46px] flex flex-col items-center justify-center gap-1 py-1 rounded-xl text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
            mobileSheet === 'file'
              ? 'bg-amber-500/15 text-amber-400 font-semibold'
              : 'text-slate-300 hover:text-white active:bg-white/5'
          }`}
        >
          <Layers className="w-4 h-4 shrink-0" />
          <span>{t(language, 'Sahne', 'Scene')}</span>
        </button>

        <button
          type="button"
          onClick={() => openMobileTab('material')}
          className={`min-h-[46px] flex flex-col items-center justify-center gap-1 py-1 rounded-xl text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
            mobileSheet === 'material' ||
            (mobileSheet !== 'none' && mobileSheet !== 'file' && inspectorTab === 'material')
              ? 'bg-amber-500/15 text-amber-400 font-semibold'
              : 'text-slate-300 hover:text-white active:bg-white/5'
          }`}
        >
          <Palette className="w-4 h-4 shrink-0" />
          <span>{t(language, 'Malzeme', 'Material')}</span>
        </button>

        <button
          type="button"
          onClick={() => openMobileTab('mold')}
          className={`min-h-[46px] flex flex-col items-center justify-center gap-1 py-1 rounded-xl text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
            mobileSheet === 'mold' ||
            (mobileSheet !== 'none' && mobileSheet !== 'file' && inspectorTab === 'mold')
              ? 'bg-cyan-500/15 text-cyan-400 font-semibold'
              : 'text-slate-300 hover:text-white active:bg-white/5'
          }`}
        >
          <Box className="w-4 h-4 shrink-0 text-cyan-400" />
          <span>{t(language, 'Kalıp', 'Mold')}</span>
        </button>

        <button
          type="button"
          onClick={() => openMobileTab('lighting')}
          className={`min-h-[46px] flex flex-col items-center justify-center gap-1 py-1 rounded-xl text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
            mobileSheet === 'lighting' ||
            (mobileSheet !== 'none' && mobileSheet !== 'file' && inspectorTab === 'lighting')
              ? 'bg-amber-500/15 text-amber-400 font-semibold'
              : 'text-slate-300 hover:text-white active:bg-white/5'
          }`}
        >
          <Sun className="w-4 h-4 shrink-0" />
          <span>{t(language, 'Işık', 'Lighting')}</span>
        </button>

        <button
          type="button"
          onClick={() => setIsExportModalOpen(true)}
          className="min-h-[46px] flex flex-col items-center justify-center gap-1 py-1 rounded-xl text-[11px] font-semibold text-amber-400 active:bg-white/5 transition-colors cursor-pointer whitespace-nowrap"
        >
          <Download className="w-4 h-4 shrink-0" />
          <span>.USDZ</span>
        </button>
      </nav>

      {/* USDZ Export Configuration Modal */}
      <UsdzExportModal
        language={language}
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        modelGroup={modelGroup}
        materialSettings={materialSettings}
        modelStats={modelStats}
      />

      {/* Safe Mobile/iOS Snapshot Preview & Share Modal */}
      {snapshotPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4">
          <div className="w-full max-w-md rounded-2xl bg-[#12151C] border border-white/10 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="flex items-center justify-between px-4 py-3 border-b border-white/[0.08]">
              <h2 className="text-sm font-display font-bold text-white">
                {t(language, 'Render Görüntüsü Hazır', 'Snapshot Ready')}
              </h2>
              <button
                type="button"
                onClick={handleCloseSnapshot}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 flex-1 overflow-auto flex flex-col items-center gap-3">
              <img
                src={snapshotPreview.url}
                alt={snapshotPreview.fileName}
                className="w-full max-h-[55vh] object-contain rounded-xl bg-[#0B0D11] border border-white/[0.06]"
              />
              <p className="text-[11px] text-slate-400 text-center">
                {t(
                  language,
                  'Görsele basılı tutup Fotoğraflara kaydedebilir veya aşağıdaki düğmeleri kullanabilirsiniz.',
                  'Press and hold the image to save to Photos, or use the buttons below.'
                )}
              </p>
              <div className="w-full flex items-center gap-2">
                {typeof navigator !== 'undefined' &&
                  typeof navigator.share === 'function' && (
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          const file = new File(
                            [snapshotPreview.blob],
                            snapshotPreview.fileName,
                            { type: snapshotPreview.blob.type || 'image/png' }
                          );
                          await navigator.share({ files: [file] });
                        } catch {
                          // user cancelled share
                        }
                      }}
                      className="flex-1 py-2.5 px-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-semibold transition-colors cursor-pointer"
                    >
                      {t(language, 'Paylaş / Kaydet', 'Share / Save')}
                    </button>
                  )}
                <a
                  href={snapshotPreview.url}
                  download={snapshotPreview.fileName}
                  className="flex-1 py-2.5 px-3 rounded-xl bg-white/[0.08] hover:bg-white/[0.15] border border-white/10 text-white text-xs font-semibold text-center transition-colors"
                >
                  {t(language, 'Dosya İndir', 'Download')}
                </a>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

