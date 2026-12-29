import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import {
  CameraPresetView,
  LightingSettings,
  MaterialSettings,
  MoldSettings,
  TransformSettings,
} from '../types/studio';
import { getProceduralSurfaceTexture } from '../utils/proceduralTextures';
import { createMoldGroup } from '../utils/moldGenerator';
import {
  buildCoplanarOverlayGeometry,
  computeBaseAlignQuaternion,
  computeHitWorldNormal,
  computeHolderQuaternion,
  findLargestFlatBaseNormal,
} from '../utils/baseSelector';
import { Language, t } from '../utils/i18n';
import {
  ArrowDownToLine,
  Box,
  Compass,
  Crosshair,
  Eye,
  Grid,
  Maximize2,
  RotateCcw,
  Sparkles,
  Sun,
  Upload,
  Wand2,
  X,
} from 'lucide-react';

interface Viewport3DProps {
  language: Language;
  modelGroup: THREE.Group | null;
  materialSettings: MaterialSettings;
  lightingSettings: LightingSettings;
  moldSettings: MoldSettings;
  transformSettings: TransformSettings;
  onUpdateLighting: (partial: Partial<LightingSettings>) => void;
  onUpdateMaterial: (partial: Partial<MaterialSettings>) => void;
  onMoldGroupCreated?: (groups: {
    moldGroup: THREE.Group;
    partAGroup: THREE.Group;
    partBGroup: THREE.Group;
  }) => void;
  isSelectingBase: boolean;
  onToggleSelectingBase: (active: boolean) => void;
  onSelectBaseQuaternion: (quat: [number, number, number, number]) => void;
  onFileDrop: (file: File) => void;
  isLoading: boolean;
  loadingMessage: string;
  captureScreenshotRef: React.MutableRefObject<(() => void) | null>;
  captureThumbnailRef?: React.MutableRefObject<(() => string | null) | null>;
  autoSelectBaseRef?: React.MutableRefObject<(() => boolean) | null>;
  onSnapshotCaptured?: (snapshot: { blob: Blob; url: string; fileName: string }) => void;
}

function disposeObjectResources(root: THREE.Object3D, skipMaterials?: Set<THREE.Material>): void {
  const seenGeos = new Set<THREE.BufferGeometry>();
  const seenMats = new Set<THREE.Material>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh | THREE.Line;
    if (mesh.geometry && !seenGeos.has(mesh.geometry)) {
      seenGeos.add(mesh.geometry);
      mesh.geometry.dispose();
    }
    const mat = (mesh as THREE.Mesh).material;
    if (!mat) return;
    const list = Array.isArray(mat) ? mat : [mat];
    for (const m of list) {
      if (m && !seenMats.has(m) && !skipMaterials?.has(m)) {
        seenMats.add(m);
        m.dispose();
      }
    }
  });
}

function isSoftwareGlContext(gl: WebGLRenderingContext | WebGL2RenderingContext): boolean {
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return false;
  }
}

const _raycaster = new THREE.Raycaster();
const _pointerNdc = new THREE.Vector2();
const _hitNormal = new THREE.Vector3();
const _zAxis = new THREE.Vector3(0, 0, 1);
const _previewQuat = new THREE.Quaternion();
const _scratchBox = new THREE.Box3();
const _tempNormal = new THREE.Vector3();

function sphericalToCartesian(
  azimuthDeg: number,
  elevationDeg: number,
  distance: number
): THREE.Vector3 {
  const az = THREE.MathUtils.degToRad(azimuthDeg);
  const el = THREE.MathUtils.degToRad(elevationDeg);
  const x = distance * Math.cos(el) * Math.sin(az);
  const y = distance * Math.sin(el);
  const z = distance * Math.cos(el) * Math.cos(az);
  return new THREE.Vector3(x, y, z);
}

export const Viewport3D: React.FC<Viewport3DProps> = ({
  language,
  modelGroup,
  materialSettings,
  lightingSettings,
  moldSettings,
  transformSettings,
  onUpdateLighting,
  onUpdateMaterial,
  onMoldGroupCreated,
  isSelectingBase,
  onToggleSelectingBase,
  onSelectBaseQuaternion,
  onFileDrop,
  isLoading,
  loadingMessage,
  captureScreenshotRef,
  captureThumbnailRef,
  autoSelectBaseRef,
  onSnapshotCaptured,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onSnapshotCapturedRef = useRef(onSnapshotCaptured);
  const isCapturingSnapshotRef = useRef(false);
  const mountedModelRef = useRef<THREE.Group | null>(null);
  const clonedOrigMaterialsRef = useRef<THREE.Material[]>([]);
  const isSoftwareGlRef = useRef(false);

  useEffect(() => {
    onSnapshotCapturedRef.current = onSnapshotCaptured;
  }, [onSnapshotCaptured]);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const modelHolderRef = useRef<THREE.Group | null>(null);
  const moldHolderRef = useRef<THREE.Group | null>(null);

  // Base face selection preview refs
  const basePreviewGroupRef = useRef<THREE.Group | null>(null);
  const coplanarOverlayMeshRef = useRef<THREE.Mesh | null>(null);
  const discIndicatorGroupRef = useRef<THREE.Group | null>(null);
  const isSelectingBaseRef = useRef(isSelectingBase);
  const onToggleSelectingBaseRef = useRef(onToggleSelectingBase);
  const onSelectBaseQuaternionRef = useRef(onSelectBaseQuaternion);
  const transformSettingsRef = useRef(transformSettings);
  const modelGroupRef = useRef(modelGroup);
  const moldSettingsRef = useRef(moldSettings);
  const prevModelGroupRef = useRef<THREE.Group | null>(null);

  // Smooth quaternion transition refs
  const targetHolderQuatRef = useRef<THREE.Quaternion | null>(null);
  const rebuildMoldRef = useRef<(() => void) | null>(null);
  const alignHolderToFloorRef = useRef<(() => void) | null>(null);

  const keyLightRef = useRef<THREE.DirectionalLight | null>(null);
  const fillLightRef = useRef<THREE.DirectionalLight | null>(null);
  const rimLightRef = useRef<THREE.DirectionalLight | null>(null);
  const ambientLightRef = useRef<THREE.AmbientLight | null>(null);

  const lightHelpersGroupRef = useRef<THREE.Group | null>(null);
  const gridHelperRef = useRef<THREE.GridHelper | null>(null);
  const axesHelperRef = useRef<THREE.AxesHelper | null>(null);
  const shadowPlaneRef = useRef<THREE.Mesh | null>(null);
  const sharedMaterialRef = useRef<THREE.MeshPhysicalMaterial | null>(null);

  // Camera smooth lerp target
  const targetCamPosRef = useRef<THREE.Vector3 | null>(null);
  const targetLookAtRef = useRef<THREE.Vector3 | null>(null);

  const [webglLost, setWebglLost] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [hasHoverFace, setHasHoverFace] = useState(false);
  const [activeCameraPreset, setActiveCameraPreset] = useState<CameraPresetView>('perspective');

  useEffect(() => {
    isSelectingBaseRef.current = isSelectingBase;
  }, [isSelectingBase]);
  useEffect(() => {
    onToggleSelectingBaseRef.current = onToggleSelectingBase;
  }, [onToggleSelectingBase]);
  useEffect(() => {
    onSelectBaseQuaternionRef.current = onSelectBaseQuaternion;
  }, [onSelectBaseQuaternion]);
  useEffect(() => {
    transformSettingsRef.current = transformSettings;
  }, [transformSettings]);
  useEffect(() => {
    modelGroupRef.current = modelGroup;
  }, [modelGroup]);
  useEffect(() => {
    moldSettingsRef.current = moldSettings;
  }, [moldSettings]);

  const getPortraitDistanceFactor = useCallback(() => {
    const container = containerRef.current;
    if (!container) return 1;
    const w = container.clientWidth || window.innerWidth || 430;
    const h = container.clientHeight || window.innerHeight || 740;
    const aspect = w / Math.max(h, 1);
    return aspect < 1 ? Math.min(1.55, 1 / Math.pow(Math.max(aspect, 0.35), 0.48)) : 1;
  }, []);

  // Initialize Three.js WebGL scene
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const width = container.clientWidth || 960;
    const height = container.clientHeight || 640;
    const initAspect = width / Math.max(height, 1);
    const initDf =
      initAspect < 1 ? Math.min(1.55, 1 / Math.pow(Math.max(initAspect, 0.35), 0.48)) : 1;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(lightingSettings.backgroundColor);
    scene.fog = new THREE.FogExp2(lightingSettings.backgroundColor, 0.028);
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(42, initAspect, 0.05, 250);
    camera.position.set(3.8 * initDf, 2.6 * initDf, 4.4 * initDf);
    cameraRef.current = camera;

    const isMobileTouch =
      window.matchMedia?.('(pointer: coarse)').matches ||
      /iPad|iPhone|iPod|Android/i.test(navigator.userAgent);

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: !isMobileTouch,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
      });
    } catch {
      try {
        renderer = new THREE.WebGLRenderer({
          antialias: false,
          preserveDrawingBuffer: false,
        });
      } catch {
        setWebglLost(true);
        return;
      }
    }

    const isSoftwareGl = isSoftwareGlContext(renderer.getContext());
    isSoftwareGlRef.current = isSoftwareGl;

    renderer.setSize(width, height);
    // Cap DPR strictly on mobile touch devices and software WebGL to prevent VRAM reloads
    const maxDpr = isSoftwareGl ? 1 : isMobileTouch ? 1.25 : 2;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = lightingSettings.exposure;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    rendererRef.current = renderer;

    const canvasEl = renderer.domElement;
    canvasEl.style.touchAction = 'none';
    canvasEl.style.display = 'block';
    canvasEl.style.width = '100%';
    canvasEl.style.height = '100%';

    container.innerHTML = '';
    container.style.touchAction = 'none';
    container.appendChild(canvasEl);
    const handleContextLost = (e: Event) => {
      e.preventDefault();
      setWebglLost(true);
    };
    const handleContextRestored = () => {
      setWebglLost(false);
    };
    canvasEl.addEventListener('webglcontextlost', handleContextLost, false);
    canvasEl.addEventListener('webglcontextrestored', handleContextRestored, false);

    // Studio HDRI reflection environment via PMREMGenerator + RoomEnvironment
    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    pmremGenerator.compileEquirectangularShader();
    const roomEnv = new RoomEnvironment();
    const envTarget = pmremGenerator.fromScene(roomEnv, 0.04);
    scene.environment = envTarget.texture;
    roomEnv.dispose();
    pmremGenerator.dispose();

    // OrbitControls
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.065;
    controls.maxDistance = 30;
    controls.minDistance = 0.6;
    controls.target.set(0, 0, 0);
    controlsRef.current = controls;

    // Studio Grid & Axes
    const gridHelper = new THREE.GridHelper(16, 32, 0x334155, 0x1e293b);
    gridHelper.position.y = -1.6;
    scene.add(gridHelper);
    gridHelperRef.current = gridHelper;

    const axesHelper = new THREE.AxesHelper(2.2);
    axesHelper.position.y = -1.59;
    axesHelper.visible = false;
    scene.add(axesHelper);
    axesHelperRef.current = axesHelper;

    // Shadow-Catcher Floor Plane
    const shadowPlaneGeo = new THREE.PlaneGeometry(30, 30);
    const shadowPlaneMat = new THREE.ShadowMaterial({ opacity: 0.38 });
    const shadowPlane = new THREE.Mesh(shadowPlaneGeo, shadowPlaneMat);
    shadowPlane.rotation.x = -Math.PI / 2;
    shadowPlane.position.y = -1.601;
    shadowPlane.receiveShadow = true;
    scene.add(shadowPlane);
    shadowPlaneRef.current = shadowPlane;

    // Three-Point Studio Lights + Ambient
    const ambientLight = new THREE.AmbientLight(0xe2e8f0, 0.45);
    scene.add(ambientLight);
    ambientLightRef.current = ambientLight;

    const keyLight = new THREE.DirectionalLight(0xfff7ed, 2.8);
    keyLight.castShadow = !isSoftwareGl;
    const shadowSize = isMobileTouch ? 1024 : 2048;
    keyLight.shadow.mapSize.width = shadowSize;
    keyLight.shadow.mapSize.height = shadowSize;
    keyLight.shadow.camera.near = 0.5;
    keyLight.shadow.camera.far = 25;
    const d = 4.5;
    keyLight.shadow.camera.left = -d;
    keyLight.shadow.camera.right = d;
    keyLight.shadow.camera.top = d;
    keyLight.shadow.camera.bottom = -d;
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.radius = 3;
    scene.add(keyLight);
    keyLightRef.current = keyLight;

    const fillLight = new THREE.DirectionalLight(0x93c5fd, 1.35);
    scene.add(fillLight);
    fillLightRef.current = fillLight;

    const rimLight = new THREE.DirectionalLight(0xfde68a, 2.4);
    scene.add(rimLight);
    rimLightRef.current = rimLight;

    // Light Visual Helpers Group (Key, Fill, Rim indicators)
    const helpersGroup = new THREE.Group();
    helpersGroup.visible = false;
    scene.add(helpersGroup);
    lightHelpersGroupRef.current = helpersGroup;

    // Model Holder Group
    const modelHolder = new THREE.Group();
    scene.add(modelHolder);
    modelHolderRef.current = modelHolder;

    // Mold Holder Group
    const moldHolder = new THREE.Group();
    scene.add(moldHolder);
    moldHolderRef.current = moldHolder;

    // Base Selection Preview Group (coplanar face patch + normal arrow disc)
    const basePreviewGroup = new THREE.Group();
    basePreviewGroup.visible = false;
    scene.add(basePreviewGroup);
    basePreviewGroupRef.current = basePreviewGroup;

    const coplanarMat = new THREE.MeshBasicMaterial({
      color: 0x10b981,
      transparent: true,
      opacity: 0.36,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const coplanarMesh = new THREE.Mesh(new THREE.BufferGeometry(), coplanarMat);
    coplanarMesh.matrixAutoUpdate = false;
    coplanarMesh.renderOrder = 20;
    basePreviewGroup.add(coplanarMesh);
    coplanarOverlayMeshRef.current = coplanarMesh;

    const discGroup = new THREE.Group();
    const discMat = new THREE.MeshBasicMaterial({
      color: 0x10b981,
      transparent: true,
      opacity: 0.25,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });
    const discMesh = new THREE.Mesh(new THREE.CircleGeometry(0.32, 32), discMat);
    discMesh.renderOrder = 21;
    discGroup.add(discMesh);

    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x34d399,
      transparent: true,
      opacity: 0.95,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    const ringMesh = new THREE.Mesh(new THREE.RingGeometry(0.28, 0.33, 32), ringMat);
    ringMesh.renderOrder = 22;
    discGroup.add(ringMesh);

    // Normal arrow shaft + cone pointing along local +Z (will align to hit world normal)
    const arrowMat = new THREE.MeshBasicMaterial({
      color: 0x34d399,
      depthTest: true,
    });
    const shaftMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.55, 12), arrowMat);
    shaftMesh.rotation.x = Math.PI / 2;
    shaftMesh.position.z = 0.275;
    shaftMesh.renderOrder = 23;
    discGroup.add(shaftMesh);

    const coneMesh = new THREE.Mesh(new THREE.ConeGeometry(0.075, 0.2, 16), arrowMat);
    coneMesh.rotation.x = Math.PI / 2;
    coneMesh.position.z = 0.62;
    coneMesh.renderOrder = 23;
    discGroup.add(coneMesh);

    basePreviewGroup.add(discGroup);
    discIndicatorGroupRef.current = discGroup;

    // Shared PBR Material
    const sharedMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(materialSettings.color),
      roughness: materialSettings.roughness,
      metalness: materialSettings.metalness,
      clearcoat: materialSettings.clearcoat,
      clearcoatRoughness: materialSettings.clearcoatRoughness,
      ior: materialSettings.ior,
      transmission: materialSettings.transmission,
      opacity: materialSettings.opacity,
      transparent: materialSettings.opacity < 0.99 || materialSettings.transmission > 0.01,
      side: THREE.DoubleSide,
    });
    sharedMaterialRef.current = sharedMat;

    // Animation loop
    let animFrameId = 0;
    let lastTime = performance.now();
    const animate = () => {
      animFrameId = requestAnimationFrame(animate);
      const now = performance.now();
      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;

      if (targetCamPosRef.current && targetLookAtRef.current) {
        const camAlpha = 1 - Math.exp(-8 * dt);
        camera.position.lerp(targetCamPosRef.current, camAlpha);
        controls.target.lerp(targetLookAtRef.current, camAlpha);
        if (
          camera.position.distanceTo(targetCamPosRef.current) < 0.02 &&
          controls.target.distanceTo(targetLookAtRef.current) < 0.02
        ) {
          targetCamPosRef.current = null;
          targetLookAtRef.current = null;
        }
      }

      if (targetHolderQuatRef.current && modelHolderRef.current) {
        const holder = modelHolderRef.current;
        const slerpAlpha = 1 - Math.exp(-11 * dt);
        holder.quaternion.slerp(targetHolderQuatRef.current, slerpAlpha);
        alignHolderToFloorRef.current?.();

        if (holder.quaternion.angleTo(targetHolderQuatRef.current) < 0.0025) {
          holder.quaternion.copy(targetHolderQuatRef.current);
          targetHolderQuatRef.current = null;
          alignHolderToFloorRef.current?.();
          if (moldSettingsRef.current.enabled) {
            rebuildMoldRef.current?.();
          }
        }
      }

      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    // ResizeObserver
    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width: w, height: h } = entry.contentRect;
        if (w > 0 && h > 0 && rendererRef.current && cameraRef.current) {
          cameraRef.current.aspect = w / h;
          cameraRef.current.updateProjectionMatrix();
          rendererRef.current.setSize(w, h);
        }
      }
    });
    resizeObserver.observe(container);

    return () => {
      cancelAnimationFrame(animFrameId);
      resizeObserver.disconnect();
      canvasEl.removeEventListener('webglcontextlost', handleContextLost);
      canvasEl.removeEventListener('webglcontextrestored', handleContextRestored);
      coplanarMesh.geometry.dispose();
      coplanarMat.dispose();
      discMesh.geometry.dispose();
      discMat.dispose();
      ringMesh.geometry.dispose();
      ringMat.dispose();
      shaftMesh.geometry.dispose();
      coneMesh.geometry.dispose();
      arrowMat.dispose();
      controls.dispose();
      if (modelHolderRef.current) {
        disposeObjectResources(modelHolderRef.current);
      }
      if (moldHolderRef.current) {
        disposeObjectResources(moldHolderRef.current);
      }
      try {
        renderer.forceContextLoss();
      } catch {
        // ignore
      }
      renderer.dispose();
      envTarget.dispose();
    };
  }, []);

  // Expose safe async screenshot capture (toBlob + Blob URL, never giant base64 data: URI click)
  useEffect(() => {
    captureScreenshotRef.current = () => {
      if (isCapturingSnapshotRef.current) return;
      const renderer = rendererRef.current;
      const scene = sceneRef.current;
      const camera = cameraRef.current;
      if (!renderer || !scene || !camera) return;

      const gl = renderer.getContext();
      if (!gl || gl.isContextLost()) {
        setWebglLost(true);
        return;
      }

      isCapturingSnapshotRef.current = true;
      const fileName = `forma3d_render_${Date.now()}.png`;
      const canvas = renderer.domElement;

      const finalizeBlob = (blob: Blob | null, ext = 'png') => {
        isCapturingSnapshotRef.current = false;
        if (!blob) return;
        const safeName = ext === 'jpg' ? fileName.replace(/\.png$/, '.jpg') : fileName;
        const url = URL.createObjectURL(blob);

        if (onSnapshotCapturedRef.current) {
          onSnapshotCapturedRef.current({ blob, url, fileName: safeName });
        } else {
          const a = document.createElement('a');
          a.href = url;
          a.download = safeName;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(url), 5000);
        }
      };

      const fallbackDownscaledJpeg = () => {
        try {
          const maxDim = 1280;
          const scale = Math.min(1, maxDim / Math.max(canvas.width || 1, canvas.height || 1));
          const off = document.createElement('canvas');
          off.width = Math.max(1, Math.round((canvas.width || 1) * scale));
          off.height = Math.max(1, Math.round((canvas.height || 1) * scale));
          const ctx = off.getContext('2d');
          if (!ctx) {
            finalizeBlob(null);
            return;
          }
          ctx.drawImage(canvas, 0, 0, off.width, off.height);
          off.toBlob(
            (b) => {
              off.width = 0;
              off.height = 0;
              finalizeBlob(b, 'jpg');
            },
            'image/jpeg',
            0.9
          );
        } catch {
          finalizeBlob(null);
        }
      };

      try {
        // Render right before capture (safe with preserveDrawingBuffer: false)
        renderer.render(scene, camera);

        const isMobileTouch =
          /iPad|iPhone|iPod|Android/i.test(navigator.userAgent) ||
          (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

        // On mobile Safari (especially with large STLs), skip full Retina PNG allocation
        // and directly capture a safe max-1280px JPEG to prevent WebContent Jetsam resets.
        if (isMobileTouch && (canvas.width * canvas.height > 900_000)) {
          fallbackDownscaledJpeg();
          return;
        }

        canvas.toBlob((blob) => {
          if (blob) {
            finalizeBlob(blob, 'png');
          } else {
            fallbackDownscaledJpeg();
          }
        }, 'image/png');
      } catch {
        fallbackDownscaledJpeg();
      }
    };
  }, [captureScreenshotRef]);

  // Expose ultra-lightweight 180px thumbnail capture for Recent Files history cards
  useEffect(() => {
    if (!captureThumbnailRef) return;
    captureThumbnailRef.current = () => {
      try {
        const renderer = rendererRef.current;
        const scene = sceneRef.current;
        const camera = cameraRef.current;
        if (!renderer || !scene || !camera) return null;
        const gl = renderer.getContext();
        if (!gl || gl.isContextLost()) return null;

        renderer.render(scene, camera);
        const src = renderer.domElement;
        const maxSide = 180;
        const scale = Math.min(1, maxSide / Math.max(src.width || 1, src.height || 1));
        const off = document.createElement('canvas');
        off.width = Math.max(1, Math.round((src.width || 1) * scale));
        off.height = Math.max(1, Math.round((src.height || 1) * scale));
        const ctx = off.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(src, 0, 0, off.width, off.height);
        const dataUrl = off.toDataURL('image/jpeg', 0.65);
        off.width = 0;
        off.height = 0;
        return dataUrl;
      } catch {
        return null;
      }
    };
  }, [captureThumbnailRef]);

  // Mount / normalize modelGroup when changed (and properly dispose previous model resources)
  useEffect(() => {
    const holder = modelHolderRef.current;
    const mat = sharedMaterialRef.current;
    if (!holder || !mat) return;

    const prevModel = mountedModelRef.current;
    if (prevModel && prevModel !== modelGroup) {
      const skip = new Set<THREE.Material>([mat]);
      disposeObjectResources(prevModel, skip);
    }

    // Dispose any cloned original materials from the previous model
    for (const cloned of clonedOrigMaterialsRef.current) {
      cloned.dispose();
    }
    clonedOrigMaterialsRef.current = [];

    holder.clear();
    mountedModelRef.current = modelGroup;
    if (!modelGroup) return;

    // Normalize model bounding box to fit comfortably in a 3.2-unit sphere centered at origin
    modelGroup.position.set(0, 0, 0);
    modelGroup.rotation.set(0, 0, 0);
    modelGroup.scale.set(1, 1, 1);
    modelGroup.updateMatrixWorld(true);

    const bbox = new THREE.Box3().setFromObject(modelGroup);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    bbox.getSize(size);
    bbox.getCenter(center);

    const maxDim = Math.max(size.x, size.y, size.z, 0.001);
    const normScale = 3.0 / maxDim;

    modelGroup.position.set(-center.x * normScale, -center.y * normScale, -center.z * normScale);
    modelGroup.scale.setScalar(normScale);

    const isMobileTouch =
      /iPad|iPhone|iPod|Android/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

    let totalTris = 0;
    modelGroup.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        const g = (child as THREE.Mesh).geometry;
        if (g?.attributes?.position) {
          totalTris += g.index
            ? Math.floor(g.index.count / 3)
            : Math.floor(g.attributes.position.count / 3);
        }
      }
    });
    const allowMeshCastShadow = isMobileTouch ? totalTris <= 80_000 : totalTris <= 300_000;

    modelGroup.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        const mesh = child as THREE.Mesh;
        if (!mesh.userData.originalMaterial && mesh.material) {
          mesh.userData.originalMaterial = Array.isArray(mesh.material)
            ? mesh.material.map((m) => m.clone())
            : mesh.material.clone();
        }
        mesh.castShadow = allowMeshCastShadow;
        mesh.receiveShadow = allowMeshCastShadow;
      }
    });

    holder.add(modelGroup);
  }, [modelGroup]);

  // Keep latest callback ref to prevent infinite re-render loop
  const onMoldGroupCreatedRef = useRef(onMoldGroupCreated);
  useEffect(() => {
    onMoldGroupCreatedRef.current = onMoldGroupCreated;
  }, [onMoldGroupCreated]);

  // Floor alignment helper (used on transform changes and smooth base transitions)
  const alignHolderToFloor = useCallback(() => {
    const holder = modelHolderRef.current;
    const grid = gridHelperRef.current;
    const shadowPlane = shadowPlaneRef.current;
    const axes = axesHelperRef.current;
    if (!holder) return;

    holder.position.y = 0;
    holder.updateMatrixWorld(true);

    if (holder.children.length > 0) {
      _scratchBox.setFromObject(holder);
      const minY = isFinite(_scratchBox.min.y) ? _scratchBox.min.y : -1.6;
      if (transformSettingsRef.current.alignToFloor) {
        const floorY = -1.55;
        holder.position.y = floorY - minY;
        if (grid) grid.position.y = floorY;
        if (shadowPlane) shadowPlane.position.y = floorY - 0.002;
        if (axes) axes.position.y = floorY + 0.01;
      } else {
        if (grid) grid.position.y = Math.min(-1.6, minY - 0.05);
        if (shadowPlane) shadowPlane.position.y = Math.min(-1.6, minY - 0.052);
        if (axes) axes.position.y = Math.min(-1.59, minY - 0.04);
      }
      holder.updateMatrixWorld(true);
    }
  }, []);

  useEffect(() => {
    alignHolderToFloorRef.current = alignHolderToFloor;
  }, [alignHolderToFloor]);

  // Mold regeneration helper
  const rebuildMold = useCallback(() => {
    const moldHolder = moldHolderRef.current;
    const holder = modelHolderRef.current;
    const currentModel = modelGroupRef.current;
    const currentMoldSettings = moldSettingsRef.current;
    if (!moldHolder) return;

    // Dispose previous mold geometries & materials before clearing
    while (moldHolder.children.length > 0) {
      const oldChild = moldHolder.children[0];
      moldHolder.remove(oldChild);
      disposeObjectResources(oldChild);
    }

    if (!currentModel || !currentMoldSettings.enabled) {
      if (onMoldGroupCreatedRef.current) {
        onMoldGroupCreatedRef.current({
          moldGroup: new THREE.Group(),
          partAGroup: new THREE.Group(),
          partBGroup: new THREE.Group(),
        });
      }
      return;
    }

    if (holder) {
      holder.updateMatrixWorld(true);
    }

    const { moldGroup, partAGroup, partBGroup } = createMoldGroup(
      currentModel,
      currentMoldSettings
    );

    moldHolder.add(moldGroup);

    if (onMoldGroupCreatedRef.current) {
      onMoldGroupCreatedRef.current({ moldGroup, partAGroup, partBGroup });
    }
  }, []);

  useEffect(() => {
    rebuildMoldRef.current = rebuildMold;
  }, [rebuildMold]);

  // Re-generate silicone mold geometry when modelGroup or moldSettings change
  useEffect(() => {
    rebuildMold();
  }, [modelGroup, moldSettings, rebuildMold]);

  // Apply transform settings (scale, base quaternion, rotation, floor alignment)
  useEffect(() => {
    const holder = modelHolderRef.current;
    if (!holder) return;

    const isNewModel = prevModelGroupRef.current !== modelGroup;
    prevModelGroupRef.current = modelGroup;

    holder.scale.setScalar(transformSettings.scale);
    const desiredQuat = computeHolderQuaternion(transformSettings, new THREE.Quaternion());

    if (isNewModel || holder.quaternion.angleTo(desiredQuat) < 0.004) {
      targetHolderQuatRef.current = null;
      holder.quaternion.copy(desiredQuat);
      alignHolderToFloor();
      if (moldSettingsRef.current.enabled) {
        rebuildMold();
      }
    } else {
      targetHolderQuatRef.current = desiredQuat;
      alignHolderToFloor();
    }
  }, [transformSettings, modelGroup, alignHolderToFloor, rebuildMold]);

  // Auto-select largest flat base helper exposed via ref
  useEffect(() => {
    if (!autoSelectBaseRef) return;
    autoSelectBaseRef.current = () => {
      const holder = modelHolderRef.current;
      if (!holder || holder.children.length === 0) return false;

      // Ensure we read from the settled target quaternion if animating
      if (targetHolderQuatRef.current) {
        holder.quaternion.copy(targetHolderQuatRef.current);
        targetHolderQuatRef.current = null;
        alignHolderToFloorRef.current?.();
      }

      const bestNormal = findLargestFlatBaseNormal(holder);
      if (!bestNormal) return false;

      const currentQuat = computeHolderQuaternion(
        transformSettingsRef.current,
        new THREE.Quaternion()
      );
      const nextQuat = computeBaseAlignQuaternion(bestNormal, currentQuat);
      onSelectBaseQuaternionRef.current([
        nextQuat.x,
        nextQuat.y,
        nextQuat.z,
        nextQuat.w,
      ]);
      return true;
    };
  }, [autoSelectBaseRef]);

  // Interactive 3D Face Picking for Base Selection (hover preview + click/tap + Esc cancel)
  useEffect(() => {
    const renderer = rendererRef.current;
    const camera = cameraRef.current;
    const holder = modelHolderRef.current;
    const previewGroup = basePreviewGroupRef.current;
    const coplanarMesh = coplanarOverlayMeshRef.current;
    const discGroup = discIndicatorGroupRef.current;

    if (!renderer || !camera || !holder || !previewGroup || !coplanarMesh || !discGroup) {
      return;
    }

    const canvas = renderer.domElement;

    const clearPreview = () => {
      previewGroup.visible = false;
      setHasHoverFace(false);
    };

    if (!isSelectingBase) {
      clearPreview();
      canvas.style.cursor = 'grab';
      return;
    }

    canvas.style.cursor = 'crosshair';

    // Snap any ongoing rotation so raycast matches displayed geometry
    if (targetHolderQuatRef.current) {
      holder.quaternion.copy(targetHolderQuatRef.current);
      targetHolderQuatRef.current = null;
      alignHolderToFloorRef.current?.();
    }

    let lastHoverTime = 0;
    let pointerDownPos: { x: number; y: number } | null = null;
    let lastCoplanarFaceKey = '';

    const updateNdc = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect();
      _pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      _pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    };

    const getModelIntersect = (): THREE.Intersection | null => {
      const pickables: THREE.Object3D[] = [];
      holder.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh && obj.visible) {
          pickables.push(obj);
        }
      });
      if (pickables.length === 0) return null;

      _raycaster.setFromCamera(_pointerNdc, camera);
      const hits = _raycaster.intersectObjects(pickables, false);
      return hits.length > 0 ? hits[0] : null;
    };

    const showPreviewAtHit = (hit: THREE.Intersection) => {
      computeHitWorldNormal(hit, _raycaster.ray.direction, _hitNormal);

      // Position disc & arrow slightly off the surface to avoid Z-fighting
      discGroup.position.copy(hit.point).addScaledVector(_hitNormal, 0.015);
      _previewQuat.setFromUnitVectors(_zAxis, _hitNormal);
      discGroup.quaternion.copy(_previewQuat);

      // Rebuild coplanar face highlight only when moving to a different mesh/face
      const faceKey = `${hit.object.uuid}:${hit.faceIndex ?? -1}`;
      if (faceKey !== lastCoplanarFaceKey) {
        lastCoplanarFaceKey = faceKey;
        const overlayGeo = buildCoplanarOverlayGeometry(hit);
        coplanarMesh.geometry.dispose();
        if (overlayGeo) {
          coplanarMesh.geometry = overlayGeo;
          coplanarMesh.matrix.copy(hit.object.matrixWorld);
          coplanarMesh.visible = true;
        } else {
          coplanarMesh.geometry = new THREE.BufferGeometry();
          coplanarMesh.visible = false;
        }
      } else {
        coplanarMesh.matrix.copy(hit.object.matrixWorld);
      }

      previewGroup.visible = true;
      setHasHoverFace(true);
    };

    const handlePointerMove = (e: PointerEvent) => {
      const now = performance.now();
      if (now - lastHoverTime < 35) return;
      lastHoverTime = now;

      if (pointerDownPos) {
        const moveDist = Math.hypot(
          e.clientX - pointerDownPos.x,
          e.clientY - pointerDownPos.y
        );
        if (moveDist > 6) {
          clearPreview();
          return;
        }
      }

      updateNdc(e.clientX, e.clientY);
      const hit = getModelIntersect();
      if (hit) {
        showPreviewAtHit(hit);
      } else {
        clearPreview();
      }
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      pointerDownPos = { x: e.clientX, y: e.clientY };
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (!pointerDownPos) return;
      const moveDist = Math.hypot(
        e.clientX - pointerDownPos.x,
        e.clientY - pointerDownPos.y
      );
      pointerDownPos = null;

      // Ignore orbit/pan drags
      if (moveDist > 6) return;

      updateNdc(e.clientX, e.clientY);
      const hit = getModelIntersect();
      if (!hit) return;

      computeHitWorldNormal(hit, _raycaster.ray.direction, _tempNormal);
      const currentQuat = computeHolderQuaternion(
        transformSettingsRef.current,
        new THREE.Quaternion()
      );
      const nextBaseQuat = computeBaseAlignQuaternion(_tempNormal, currentQuat);

      clearPreview();
      onSelectBaseQuaternionRef.current([
        nextBaseQuat.x,
        nextBaseQuat.y,
        nextBaseQuat.z,
        nextBaseQuat.w,
      ]);
    };

    const handlePointerLeave = () => {
      clearPreview();
      pointerDownPos = null;
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        clearPreview();
        onToggleSelectingBaseRef.current(false);
      }
    };

    canvas.addEventListener('pointermove', handlePointerMove);
    canvas.addEventListener('pointerdown', handlePointerDown);
    canvas.addEventListener('pointerup', handlePointerUp);
    canvas.addEventListener('pointerleave', handlePointerLeave);
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      canvas.removeEventListener('pointermove', handlePointerMove);
      canvas.removeEventListener('pointerdown', handlePointerDown);
      canvas.removeEventListener('pointerup', handlePointerUp);
      canvas.removeEventListener('pointerleave', handlePointerLeave);
      window.removeEventListener('keydown', handleKeyDown);
      clearPreview();
      canvas.style.cursor = 'grab';
    };
  }, [isSelectingBase, modelGroup]);

  // Sync MaterialSettings to Three.js Meshes (Original File Materials vs Custom Studio PBR)
  useEffect(() => {
    const mat = sharedMaterialRef.current;
    const holder = modelHolderRef.current;
    if (!mat || !holder) return;

    // Dispose previous cloned original materials before creating new ones
    for (const oldMat of clonedOrigMaterialsRef.current) {
      oldMat.dispose();
    }
    clonedOrigMaterialsRef.current = [];

    if (materialSettings.useOriginalMaterials) {
      holder.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const mesh = obj as THREE.Mesh;
          const orig = mesh.userData.originalMaterial;
          if (orig) {
            const applyOrigProps = (m: THREE.Material) => {
              const cloned = m.clone() as THREE.MeshStandardMaterial;
              if ('wireframe' in cloned) cloned.wireframe = materialSettings.wireframe;
              if ('flatShading' in cloned) cloned.flatShading = materialSettings.flatShading;
              if ('envMapIntensity' in cloned) {
                cloned.envMapIntensity = lightingSettings.envIntensity;
              }
              cloned.side = materialSettings.doubleSided
                ? THREE.DoubleSide
                : THREE.FrontSide;
              cloned.needsUpdate = true;
              clonedOrigMaterialsRef.current.push(cloned);
              return cloned;
            };

            mesh.material = Array.isArray(orig)
              ? orig.map(applyOrigProps)
              : applyOrigProps(orig);
          }
          if (!mesh.geometry.attributes.normal) {
            mesh.geometry.computeVertexNormals();
          }
        }
      });
      return;
    }

    mat.color.set(materialSettings.color);
    mat.roughness = materialSettings.roughness;
    mat.metalness = materialSettings.metalness;
    mat.clearcoat = materialSettings.clearcoat;
    mat.clearcoatRoughness = materialSettings.clearcoatRoughness;
    mat.ior = materialSettings.ior;
    // Skip transmission render-target pass on software WebGL / mobile to prevent VRAM crashes
    const isLowVram =
      isSoftwareGlRef.current ||
      window.matchMedia?.('(pointer: coarse)').matches;
    mat.transmission = isLowVram ? 0 : materialSettings.transmission;
    mat.thickness = mat.transmission > 0 ? 1.2 : 0;
    mat.opacity =
      isLowVram && materialSettings.transmission > 0.05
        ? Math.min(materialSettings.opacity, 0.38)
        : materialSettings.opacity;
    mat.transparent =
      mat.opacity < 0.99 || materialSettings.transmission > 0.01;
    mat.emissive.set(materialSettings.emissiveColor);
    mat.emissiveIntensity = materialSettings.emissiveIntensity;
    mat.wireframe = materialSettings.wireframe;
    mat.flatShading = materialSettings.flatShading;
    mat.side = materialSettings.doubleSided ? THREE.DoubleSide : THREE.FrontSide;
    mat.envMapIntensity = lightingSettings.envIntensity;

    const procTex = getProceduralSurfaceTexture(
      materialSettings.surfacePattern,
      materialSettings.patternScale
    );
    mat.bumpMap = procTex;
    mat.bumpScale = procTex ? materialSettings.bumpScale : 0;
    mat.roughnessMap = procTex;
    mat.needsUpdate = true;

    // Assign custom studio material (only compute normals if missing)
    holder.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        mesh.material = mat;
        if (!mesh.geometry.attributes.normal) {
          mesh.geometry.computeVertexNormals();
        }
      }
    });
  }, [modelGroup, materialSettings, lightingSettings.envIntensity]);

  // Sync LightingSettings to Three.js lights, helpers, and environment
  useEffect(() => {
    const scene = sceneRef.current;
    const renderer = rendererRef.current;
    const controls = controlsRef.current;
    const keyLight = keyLightRef.current;
    const fillLight = fillLightRef.current;
    const rimLight = rimLightRef.current;
    const ambientLight = ambientLightRef.current;
    const helpersGroup = lightHelpersGroupRef.current;
    const grid = gridHelperRef.current;
    const axes = axesHelperRef.current;
    const shadowPlane = shadowPlaneRef.current;

    if (!scene || !renderer) return;

    scene.background = new THREE.Color(lightingSettings.backgroundColor);
    scene.fog = new THREE.FogExp2(lightingSettings.backgroundColor, 0.025);
    renderer.toneMappingExposure = lightingSettings.exposure;
    renderer.shadowMap.enabled = lightingSettings.shadowsEnabled;

    if (controls) {
      controls.autoRotate = lightingSettings.autoRotate && !isSelectingBase;
      controls.autoRotateSpeed = lightingSettings.autoRotateSpeed;
    }

    if (grid) grid.visible = lightingSettings.showGrid;
    if (axes) axes.visible = lightingSettings.showAxes;
    if (shadowPlane) shadowPlane.visible = lightingSettings.shadowsEnabled;

    if (ambientLight) {
      ambientLight.color.set(lightingSettings.ambientColor);
      ambientLight.intensity = lightingSettings.ambientIntensity;
    }

    if (keyLight) {
      keyLight.visible = lightingSettings.keyLight.enabled;
      keyLight.color.set(lightingSettings.keyLight.color);
      keyLight.intensity = lightingSettings.keyLight.enabled
        ? lightingSettings.keyLight.intensity
        : 0;
      const pos = sphericalToCartesian(
        lightingSettings.keyLight.azimuth,
        lightingSettings.keyLight.elevation,
        lightingSettings.keyLight.distance
      );
      keyLight.position.copy(pos);
      keyLight.castShadow = lightingSettings.shadowsEnabled;
      keyLight.shadow.radius = lightingSettings.shadowSoftness;
    }

    if (fillLight) {
      fillLight.visible = lightingSettings.fillLight.enabled;
      fillLight.color.set(lightingSettings.fillLight.color);
      fillLight.intensity = lightingSettings.fillLight.enabled
        ? lightingSettings.fillLight.intensity
        : 0;
      const pos = sphericalToCartesian(
        lightingSettings.fillLight.azimuth,
        lightingSettings.fillLight.elevation,
        lightingSettings.fillLight.distance
      );
      fillLight.position.copy(pos);
    }

    if (rimLight) {
      rimLight.visible = lightingSettings.rimLight.enabled;
      rimLight.color.set(lightingSettings.rimLight.color);
      rimLight.intensity = lightingSettings.rimLight.enabled
        ? lightingSettings.rimLight.intensity
        : 0;
      const pos = sphericalToCartesian(
        lightingSettings.rimLight.azimuth,
        lightingSettings.rimLight.elevation,
        lightingSettings.rimLight.distance
      );
      rimLight.position.copy(pos);
    }

    // Rebuild visual light direction helpers (disposing old geometries/materials)
    if (helpersGroup) {
      while (helpersGroup.children.length > 0) {
        const c = helpersGroup.children[0];
        helpersGroup.remove(c);
        disposeObjectResources(c);
      }
      helpersGroup.visible = lightingSettings.showLightHelpers;

      if (lightingSettings.showLightHelpers) {
        const configs = [
          { cfg: lightingSettings.keyLight, label: 'Key' },
          { cfg: lightingSettings.fillLight, label: 'Fill' },
          { cfg: lightingSettings.rimLight, label: 'Rim' },
        ];
        for (const item of configs) {
          if (!item.cfg.enabled) continue;
          const p = sphericalToCartesian(item.cfg.azimuth, item.cfg.elevation, 3.6);
          const bulbGeo = new THREE.SphereGeometry(0.12, 16, 16);
          const bulbMat = new THREE.MeshBasicMaterial({ color: item.cfg.color });
          const bulb = new THREE.Mesh(bulbGeo, bulbMat);
          bulb.position.copy(p);
          helpersGroup.add(bulb);

          const lineGeo = new THREE.BufferGeometry().setFromPoints([
            p,
            new THREE.Vector3(0, 0, 0),
          ]);
          const lineMat = new THREE.LineDashedMaterial({
            color: item.cfg.color,
            dashSize: 0.15,
            gapSize: 0.1,
          });
          const line = new THREE.Line(lineGeo, lineMat);
          line.computeLineDistances();
          helpersGroup.add(line);
        }
      }
    }
  }, [lightingSettings, isSelectingBase]);

  const setCameraPreset = useCallback(
    (preset: CameraPresetView) => {
      setActiveCameraPreset(preset);
      const df = getPortraitDistanceFactor();
      targetLookAtRef.current = new THREE.Vector3(0, 0, 0);
      if (preset === 'perspective') {
        targetCamPosRef.current = new THREE.Vector3(3.8 * df, 2.6 * df, 4.4 * df);
      } else if (preset === 'front') {
        targetCamPosRef.current = new THREE.Vector3(0, 0.2, 5.6 * df);
      } else if (preset === 'right') {
        targetCamPosRef.current = new THREE.Vector3(5.6 * df, 0.2, 0);
      } else if (preset === 'top') {
        targetCamPosRef.current = new THREE.Vector3(0, 6.2 * df, 0.01);
      } else if (preset === 'iso') {
        targetCamPosRef.current = new THREE.Vector3(4.0 * df, 4.0 * df, 4.0 * df);
      }
    },
    [getPortraitDistanceFactor]
  );

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDraggingOver) setIsDraggingOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      onFileDrop(file);
    }
  };

  return (
    <div
      className="relative w-full h-full overflow-hidden select-none bg-[#0B0D11]"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* 3D WebGL Canvas Mount */}
      <div ref={containerRef} className="w-full h-full cursor-grab active:cursor-grabbing" />

      {/* Top-Left Camera Angle Switcher HUD */}
      <div className="absolute top-2.5 left-2.5 md:top-4 md:left-4 z-10 flex items-center gap-0.5 sm:gap-1 p-1 rounded-xl bg-[#0B0D11]/90 border border-white/10 max-w-[calc(100vw-76px)] overflow-x-auto no-scrollbar">
        {(
          [
            {
              id: 'perspective',
              label: t(language, 'Perspektif', 'Perspective'),
              shortLabel: t(language, 'Persp', 'Persp'),
            },
            {
              id: 'front',
              label: t(language, 'Ön', 'Front'),
              shortLabel: t(language, 'Ön', 'Front'),
            },
            {
              id: 'right',
              label: t(language, 'Sağ', 'Right'),
              shortLabel: t(language, 'Sağ', 'Right'),
            },
            {
              id: 'top',
              label: t(language, 'Üst', 'Top'),
              shortLabel: t(language, 'Üst', 'Top'),
            },
            {
              id: 'iso',
              label: t(language, 'İzometrik', 'Isometric'),
              shortLabel: t(language, 'İzo', 'Iso'),
            },
          ] as { id: CameraPresetView; label: string; shortLabel: string }[]
        ).map((cam) => (
          <button
            key={cam.id}
            type="button"
            onClick={() => setCameraPreset(cam.id)}
            className={`min-h-[34px] px-2 sm:px-2.5 py-1 text-[11px] sm:text-xs font-medium rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
              activeCameraPreset === cam.id
                ? 'bg-amber-500 text-slate-950 font-semibold'
                : 'text-slate-300 hover:text-white hover:bg-white/5'
            }`}
          >
            <span className="sm:hidden">{cam.shortLabel}</span>
            <span className="hidden sm:inline">{cam.label}</span>
          </button>
        ))}
      </div>

      {/* Active Base Selection Mode Instruction Bar (Solid dark surface for WebGL perf) */}
      {isSelectingBase && (
        <div className="absolute top-14 sm:top-16 left-1/2 -translate-x-1/2 z-20 px-3 w-full max-w-xl pointer-events-none">
          <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 px-3.5 py-2 rounded-xl bg-[#0E1017]/95 border border-emerald-500/50 shadow-2xl text-xs">
            <div className="flex items-center gap-2 text-emerald-300 font-medium">
              <Crosshair className="w-4 h-4 shrink-0 text-emerald-400" />
              <span>
                {hasHoverFace
                  ? t(
                      language,
                      'Bu yüzeyi taban yapmak için tıklayın',
                      'Click to place this face on the floor'
                    )
                  : t(
                      language,
                      'Taban olacak yüzeye tıklayın (Döndürmek için sürükleyin)',
                      'Click a face to set as base (Drag to orbit)'
                    )}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => autoSelectBaseRef?.current?.()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-200 font-medium transition-colors cursor-pointer whitespace-nowrap"
              >
                <Wand2 className="w-3.5 h-3.5 shrink-0" />
                <span>{t(language, 'En Geniş Yüzey', 'Auto Flat')}</span>
              </button>
              <button
                type="button"
                onClick={() => onToggleSelectingBase(false)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 text-slate-200 font-medium transition-colors cursor-pointer whitespace-nowrap"
              >
                <X className="w-3.5 h-3.5 shrink-0" />
                <span>{t(language, 'İptal', 'Cancel')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mobile Right-Edge Vertical Quick-Toggle Dock (Prevents bottom bar stacking on iPhone) */}
      <div className="lg:hidden absolute top-2.5 right-2.5 z-10 flex flex-col items-center gap-1 p-1 rounded-xl bg-[#0B0D11]/90 border border-white/10 shadow-xl">
        <button
          type="button"
          onClick={() => onToggleSelectingBase(!isSelectingBase)}
          className={`w-11 h-10 flex flex-col items-center justify-center gap-0.5 rounded-lg text-[10px] font-medium transition-colors cursor-pointer ${
            isSelectingBase
              ? 'bg-emerald-500/25 text-emerald-300 border border-emerald-400/50'
              : 'text-slate-300 hover:text-white'
          }`}
          title={t(language, 'Taban Yüzeyi Seç', 'Select Base Face')}
        >
          <ArrowDownToLine className="w-3.5 h-3.5 shrink-0" />
          <span>{t(language, 'Taban', 'Base')}</span>
        </button>

        <button
          type="button"
          onClick={() => onUpdateLighting({ autoRotate: !lightingSettings.autoRotate })}
          className={`w-11 h-10 flex flex-col items-center justify-center gap-0.5 rounded-lg text-[10px] font-medium transition-colors cursor-pointer ${
            lightingSettings.autoRotate
              ? 'bg-amber-500/25 text-amber-300 border border-amber-400/40'
              : 'text-slate-300 hover:text-white'
          }`}
        >
          <RotateCcw className="w-3.5 h-3.5 shrink-0" />
          <span>360°</span>
        </button>

        <button
          type="button"
          onClick={() => onUpdateMaterial({ wireframe: !materialSettings.wireframe })}
          className={`w-11 h-10 flex flex-col items-center justify-center gap-0.5 rounded-lg text-[10px] font-medium transition-colors cursor-pointer ${
            materialSettings.wireframe
              ? 'bg-amber-500/25 text-amber-300 border border-amber-400/40'
              : 'text-slate-300 hover:text-white'
          }`}
        >
          <Box className="w-3.5 h-3.5 shrink-0" />
          <span>{t(language, 'Tel', 'Wire')}</span>
        </button>

        <button
          type="button"
          onClick={() => onUpdateLighting({ showGrid: !lightingSettings.showGrid })}
          className={`w-11 h-10 flex flex-col items-center justify-center gap-0.5 rounded-lg text-[10px] font-medium transition-colors cursor-pointer ${
            lightingSettings.showGrid
              ? 'bg-white/15 text-white'
              : 'text-slate-400 hover:text-white'
          }`}
        >
          <Grid className="w-3.5 h-3.5 shrink-0" />
          <span>{t(language, 'Izgara', 'Grid')}</span>
        </button>

        <button
          type="button"
          onClick={() => setCameraPreset('perspective')}
          className="w-11 h-10 flex flex-col items-center justify-center gap-0.5 rounded-lg text-[10px] font-medium text-slate-300 hover:text-white transition-colors cursor-pointer"
        >
          <Maximize2 className="w-3.5 h-3.5 shrink-0" />
          <span>{t(language, 'Odak', 'Focus')}</span>
        </button>
      </div>

      {/* Desktop Bottom Floating Viewport Quick Toolbar */}
      <div className="hidden lg:flex absolute bottom-4 left-1/2 -translate-x-1/2 z-10 items-center gap-1.5 px-2 py-1.5 rounded-xl bg-[#0B0D11]/92 border border-white/10 shadow-xl">
        <button
          type="button"
          onClick={() => onToggleSelectingBase(!isSelectingBase)}
          className={`min-h-[36px] flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            isSelectingBase
              ? 'bg-emerald-500/25 text-emerald-300 border border-emerald-400/50'
              : 'text-slate-300 hover:text-white hover:bg-white/5'
          }`}
          title={t(
            language,
            'Modelin taban olarak yere oturacak yüzeyini seç',
            'Pick the face that should sit flat on the floor'
          )}
        >
          <ArrowDownToLine className="w-3.5 h-3.5 shrink-0" />
          <span>{t(language, 'Taban Seç', 'Set Base')}</span>
        </button>

        <div className="w-px h-4 bg-white/10 mx-0.5 shrink-0" />

        <button
          type="button"
          onClick={() => onUpdateMaterial({ wireframe: !materialSettings.wireframe })}
          className={`min-h-[36px] flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            materialSettings.wireframe
              ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
              : 'text-slate-300 hover:text-white hover:bg-white/5'
          }`}
          title={t(language, 'Tel Kafes (Wireframe) Görünümü', 'Wireframe View')}
        >
          <Box className="w-3.5 h-3.5" />
          <span>{t(language, 'Tel Kafes', 'Wireframe')}</span>
        </button>

        <button
          type="button"
          onClick={() => onUpdateMaterial({ flatShading: !materialSettings.flatShading })}
          className={`min-h-[36px] flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            materialSettings.flatShading
              ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
              : 'text-slate-300 hover:text-white hover:bg-white/5'
          }`}
          title={t(
            language,
            'Fasetli (Flat) / Pürüzsüz (Smooth) Gölgelendirme',
            'Flat / Smooth Shading'
          )}
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>
            {materialSettings.flatShading
              ? t(language, 'Fasetli', 'Flat')
              : t(language, 'Pürüzsüz', 'Smooth')}
          </span>
        </button>

        <div className="w-px h-4 bg-white/10 mx-0.5 shrink-0" />

        <button
          type="button"
          onClick={() => onUpdateLighting({ showGrid: !lightingSettings.showGrid })}
          className={`min-h-[36px] flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            lightingSettings.showGrid
              ? 'bg-white/10 text-white'
              : 'text-slate-400 hover:text-white hover:bg-white/5'
          }`}
          title={t(language, 'Stüdyo Zemin Izgarası', 'Studio Floor Grid')}
        >
          <Grid className="w-3.5 h-3.5" />
          <span>{t(language, 'Izgara', 'Grid')}</span>
        </button>

        <button
          type="button"
          onClick={() => onUpdateLighting({ showAxes: !lightingSettings.showAxes })}
          className={`min-h-[36px] flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            lightingSettings.showAxes
              ? 'bg-white/10 text-white'
              : 'text-slate-400 hover:text-white hover:bg-white/5'
          }`}
          title={t(language, 'X/Y/Z Eksen Çizgileri', 'X/Y/Z Axis Lines')}
        >
          <Compass className="w-3.5 h-3.5" />
          <span>{t(language, 'Eksen', 'Axes')}</span>
        </button>

        <button
          type="button"
          onClick={() =>
            onUpdateLighting({ showLightHelpers: !lightingSettings.showLightHelpers })
          }
          className={`min-h-[36px] flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            lightingSettings.showLightHelpers
              ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
              : 'text-slate-400 hover:text-white hover:bg-white/5'
          }`}
          title={t(language, 'Işık Kaynaklarını Sahnede Göster', 'Show Light Helpers')}
        >
          <Sun className="w-3.5 h-3.5" />
          <span>{t(language, 'Işıklar', 'Lights')}</span>
        </button>

        <button
          type="button"
          onClick={() => onUpdateLighting({ autoRotate: !lightingSettings.autoRotate })}
          className={`min-h-[36px] flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
            lightingSettings.autoRotate
              ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
              : 'text-slate-400 hover:text-white hover:bg-white/5'
          }`}
          title={t(language, 'Otomatik 360° Stüdyo Dönüşü', 'Auto 360° Turntable')}
        >
          <RotateCcw className="w-3.5 h-3.5" />
          <span>360°</span>
        </button>

        <div className="w-px h-4 bg-white/10 mx-0.5 shrink-0" />

        <button
          type="button"
          onClick={() => setCameraPreset('perspective')}
          className="min-h-[36px] flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium text-slate-300 hover:text-white hover:bg-white/5 transition-colors whitespace-nowrap cursor-pointer"
          title={t(language, 'Kamerayı Merkeze Sıfırla', 'Reset Camera Focus')}
        >
          <Maximize2 className="w-3.5 h-3.5" />
          <span>{t(language, 'Odakla', 'Focus')}</span>
        </button>
      </div>

      {/* Subtle Bottom-Left Controls Hint for Desktop / Mobile */}
      <div className="hidden lg:flex absolute bottom-4 left-4 z-10 items-center gap-2 px-3 py-1.5 rounded-lg bg-[#0B0D11]/85 border border-white/10 text-[11px] text-slate-300">
        <Eye className="w-3.5 h-3.5 text-amber-400 shrink-0" />
        <span>{t(language, 'Sol Tık: Döndür', 'Left Click: Orbit')}</span>
        <span aria-hidden="true" className="text-white/30">·</span>
        <span>{t(language, 'Sağ Tık: Kaydır', 'Right Click: Pan')}</span>
        <span aria-hidden="true" className="text-white/30">·</span>
        <span>
          {t(language, 'Tekerlek / Çimdik: Yakınlaştır', 'Scroll / Pinch: Zoom')}
        </span>
      </div>

      {/* Drag & Drop File Overlay */}
      {isDraggingOver && (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-slate-950/90 border-2 border-dashed border-amber-400 m-4 rounded-2xl pointer-events-none">
          <Upload className="w-12 h-12 text-amber-400 mb-3 animate-bounce" />
          <p className="text-lg font-display font-semibold text-white">
            {t(
              language,
              '3B Model Dosyasını Sahneye Bırakın',
              'Drop 3D Model File Into Viewport'
            )}
          </p>
          <p className="text-xs text-slate-300 mt-1">
            {t(
              language,
              '.blend, .stl, .obj, .glb, .ply, .fbx, .3ds ve .dae formatları desteklenir',
              'Supports .blend, .stl, .obj, .glb, .ply, .fbx, .3ds, and .dae formats'
            )}
          </p>
        </div>
      )}

      {/* Loading Overlay */}
      {isLoading && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-slate-950/88">
          <div className="w-10 h-10 rounded-full border-2 border-amber-500 border-t-transparent animate-spin mb-3" />
          <p className="text-sm font-medium text-white">{loadingMessage}</p>
        </div>
      )}

      {/* WebGL Fallback Safety */}
      {webglLost && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#0B0D11] p-6 text-center">
          <p className="text-base font-semibold text-white mb-2">
            {t(
              language,
              'WebGL Grafik Bağlamı Askıya Alındı',
              'WebGL Graphics Context Suspended'
            )}
          </p>
          <p className="text-xs text-slate-400 max-w-md mb-4">
            {t(
              language,
              'Tarayıcınız 3B donanım hızlandırmasını geçici olarak sıfırladı. Sahneyi yeniden başlatmak için aşağıdaki düğmeyle sayfayı yenileyin — son 3 dosyanız Çalışma Geçmişi bölümünde saklanıyor.',
              'Your browser temporarily reset 3D hardware acceleration. Reload below to restart the scene — your last 3 files remain saved in Recent Work.'
            )}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-semibold transition-colors cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>{t(language, 'Sahneyi Yenile', 'Reload Scene')}</span>
          </button>
        </div>
      )}
    </div>
  );
};
