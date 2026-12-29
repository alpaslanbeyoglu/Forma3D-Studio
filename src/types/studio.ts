export type SurfacePatternType =
  | 'none'
  | 'brushed_metal'
  | 'micro_sand'
  | 'carbon_weave'
  | 'print_layers';

export interface MaterialSettings {
  useOriginalMaterials: boolean;
  presetId: string;
  color: string;
  roughness: number;
  metalness: number;
  clearcoat: number;
  clearcoatRoughness: number;
  ior: number;
  transmission: number;
  opacity: number;
  emissiveColor: string;
  emissiveIntensity: number;
  wireframe: boolean;
  flatShading: boolean;
  doubleSided: boolean;
  surfacePattern: SurfacePatternType;
  patternScale: number;
  bumpScale: number;
}

export interface SingleLightConfig {
  enabled: boolean;
  color: string;
  intensity: number;
  azimuth: number; // -180 to 180 degrees
  elevation: number; // 5 to 90 degrees
  distance: number;
  castShadow?: boolean;
}

export interface LightingSettings {
  presetId: string;
  keyLight: SingleLightConfig;
  fillLight: SingleLightConfig;
  rimLight: SingleLightConfig;
  ambientIntensity: number;
  ambientColor: string;
  envIntensity: number;
  exposure: number;
  shadowsEnabled: boolean;
  shadowSoftness: number;
  showLightHelpers: boolean;
  backgroundColor: string;
  showGrid: boolean;
  showAxes: boolean;
  autoRotate: boolean;
  autoRotateSpeed: number;
}

export interface SubMeshInfo {
  id: string;
  name: string;
  vertices: number;
  triangles: number;
  visible: boolean;
}

export interface ModelStats {
  fileName: string;
  fileFormat: 'BLEND' | 'STL' | 'OBJ' | 'GLB' | 'PLY' | 'FBX' | '3DS' | 'DAE' | 'PRESET';
  fileSize: string;
  blenderVersion?: string;
  meshCount: number;
  vertexCount: number;
  triangleCount: number;
  dimensions: { x: number; y: number; z: number };
  subMeshes: SubMeshInfo[];
  parseNotes?: string;
}

export interface TransformSettings {
  scale: number;
  rotationX: number;
  rotationY: number;
  rotationZ: number;
  alignToFloor: boolean;
  baseQuaternion: [number, number, number, number] | null;
}

export interface UsdzExportOptions {
  fileName: string;
  scaleUnit: 'm' | 'cm' | 'mm';
  placeOnFloor: boolean;
  bakeProceduralTextures: boolean;
}

export type CameraPresetView = 'perspective' | 'front' | 'right' | 'top' | 'iso';

export interface MaterialPreset {
  id: string;
  name: string;
  category: string;
  swatchGradient: string;
  settings: Omit<MaterialSettings, 'useOriginalMaterials' | 'presetId' | 'wireframe'>;
}

export interface LightingPreset {
  id: string;
  name: string;
  description: string;
  settings: Partial<LightingSettings>;
}

export interface MoldSettings {
  enabled: boolean;
  moldType: 'two-part' | 'one-part';
  splitAxis: 'x' | 'y' | 'z';
  splitOffset: number; // percentage offset -50 to +50
  wallThickness: number; // mm (default 15)
  bottomThickness: number; // mm (default 10)
  pinRadius: number; // mm (default 4)
  pinHeight: number; // mm (default 6)
  addSprue: boolean; // Pouring funnel / sprue
  sprueRadius: number; // mm (default 8)
  addAirVents: boolean; // Air escape channels
  addLugs: boolean; // Clamping ears with holes
  siliconeDensity: number; // g/cm³ (default 1.1)
  explodedDistance: number; // mm (0 to 100)
  previewMode: 'assembly' | 'partA' | 'partB' | 'modelOnly';
  transparentMold: boolean;
  moldColor: string;
}

export const DEFAULT_MOLD_SETTINGS: MoldSettings = {
  enabled: false,
  moldType: 'two-part',
  splitAxis: 'y',
  splitOffset: 0,
  wallThickness: 15,
  bottomThickness: 10,
  pinRadius: 4,
  pinHeight: 6,
  addSprue: true,
  sprueRadius: 8,
  addAirVents: true,
  addLugs: true,
  siliconeDensity: 1.1,
  explodedDistance: 0,
  previewMode: 'assembly',
  transparentMold: true,
  moldColor: '#38BDF8',
};

