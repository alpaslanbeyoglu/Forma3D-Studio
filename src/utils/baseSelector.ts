import * as THREE from 'three';
import { TransformSettings } from '../types/studio';

const WORLD_DOWN = new THREE.Vector3(0, -1, 0);
const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();
const _vC = new THREE.Vector3();
const _e1 = new THREE.Vector3();
const _e2 = new THREE.Vector3();
const _triNormal = new THREE.Vector3();
const _hitLocalNormal = new THREE.Vector3();
const _hitLocalPoint = new THREE.Vector3();
const _normalMatrix = new THREE.Matrix3();
const _euler = new THREE.Euler();
const _eulerQuat = new THREE.Quaternion();
const _baseQuat = new THREE.Quaternion();

/**
 * Computes the holder quaternion from TransformSettings.
 * Applies the selected base leveling quaternion first, then world-space Euler rotations
 * so rotating around Y spins the model flat on the floor like a turntable.
 */
export function computeHolderQuaternion(
  transform: TransformSettings,
  target: THREE.Quaternion = new THREE.Quaternion()
): THREE.Quaternion {
  _euler.set(
    THREE.MathUtils.degToRad(transform.rotationX),
    THREE.MathUtils.degToRad(transform.rotationY),
    THREE.MathUtils.degToRad(transform.rotationZ),
    'XYZ'
  );
  _eulerQuat.setFromEuler(_euler);

  if (transform.baseQuaternion) {
    _baseQuat.set(
      transform.baseQuaternion[0],
      transform.baseQuaternion[1],
      transform.baseQuaternion[2],
      transform.baseQuaternion[3]
    );
    return target.copy(_eulerQuat).multiply(_baseQuat).normalize();
  }

  return target.copy(_eulerQuat).normalize();
}

/**
 * Computes the exact rotation quaternion that aligns a given world-space normal
 * straight down to (0, -1, 0), composed on top of the current holder quaternion.
 */
export function computeBaseAlignQuaternion(
  hitWorldNormal: THREE.Vector3,
  currentHolderQuat: THREE.Quaternion
): THREE.Quaternion {
  const n = hitWorldNormal.clone().normalize();
  const alignQuat = new THREE.Quaternion();

  // Handle exact antiparallel case (face normal pointing straight UP +Y)
  if (n.dot(WORLD_DOWN) < -0.9999) {
    alignQuat.setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI);
  } else {
    alignQuat.setFromUnitVectors(n, WORLD_DOWN);
  }

  return alignQuat.multiply(currentHolderQuat).normalize();
}

/**
 * Flips the current orientation 180 degrees around the world X axis.
 */
export function computeFlippedBaseQuaternion(
  transform: TransformSettings
): [number, number, number, number] {
  const current = computeHolderQuaternion(transform, new THREE.Quaternion());
  const flipQuat = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(1, 0, 0),
    Math.PI
  );
  flipQuat.multiply(current).normalize();
  return [flipQuat.x, flipQuat.y, flipQuat.z, flipQuat.w];
}

/**
 * Computes the flat geometric triangle normal in world space for a raycast intersection.
 * Prefers true triangle face normal computed from vertex positions so smooth-shaded meshes
 * still align dead-flat onto the build plate.
 */
export function computeHitWorldNormal(
  intersect: THREE.Intersection,
  rayDirection: THREE.Vector3,
  target: THREE.Vector3 = new THREE.Vector3()
): THREE.Vector3 {
  const mesh = intersect.object as THREE.Mesh;
  const geom = mesh.geometry as THREE.BufferGeometry | undefined;
  const posAttr = geom?.getAttribute('position');

  let foundGeometric = false;
  if (posAttr && typeof intersect.faceIndex === 'number') {
    const idxAttr = geom?.getIndex();
    const base = intersect.faceIndex * 3;
    const i0 = idxAttr ? idxAttr.getX(base) : base;
    const i1 = idxAttr ? idxAttr.getX(base + 1) : base + 1;
    const i2 = idxAttr ? idxAttr.getX(base + 2) : base + 2;

    if (i2 < posAttr.count) {
      _vA.fromBufferAttribute(posAttr, i0);
      _vB.fromBufferAttribute(posAttr, i1);
      _vC.fromBufferAttribute(posAttr, i2);
      _e1.subVectors(_vB, _vA);
      _e2.subVectors(_vC, _vA);
      _triNormal.crossVectors(_e1, _e2);
      if (_triNormal.lengthSq() > 1e-12) {
        _triNormal.normalize();
        foundGeometric = true;
      }
    }
  }

  if (!foundGeometric && intersect.face?.normal) {
    _triNormal.copy(intersect.face.normal).normalize();
  } else if (!foundGeometric) {
    _triNormal.set(0, -1, 0);
  }

  _normalMatrix.getNormalMatrix(mesh.matrixWorld);
  target.copy(_triNormal).applyMatrix3(_normalMatrix).normalize();

  // If hitting the backside (e.g. double-sided materials or inverted winding), flip toward the ray
  if (target.dot(rayDirection) > 0) {
    target.negate();
  }

  return target;
}

/**
 * Builds a BufferGeometry in the hit mesh's local space containing all coplanar triangles
 * matching the clicked/hovered triangle's plane and normal (capped for instant performance).
 */
export function buildCoplanarOverlayGeometry(
  intersect: THREE.Intersection,
  maxScanTriangles = 15000,
  maxOutputTriangles = 4500
): THREE.BufferGeometry | null {
  const mesh = intersect.object as THREE.Mesh;
  const geom = mesh.geometry as THREE.BufferGeometry | undefined;
  const posAttr = geom?.getAttribute('position');
  if (!posAttr || typeof intersect.faceIndex !== 'number') return null;

  const idxAttr = geom?.getIndex();
  const triCount = idxAttr
    ? Math.floor(idxAttr.count / 3)
    : Math.floor(posAttr.count / 3);
  if (triCount <= 0) return null;

  const readTriIndices = (tIdx: number): [number, number, number] => {
    const base = tIdx * 3;
    if (idxAttr) {
      return [idxAttr.getX(base), idxAttr.getX(base + 1), idxAttr.getX(base + 2)];
    }
    return [base, base + 1, base + 2];
  };

  const [hi0, hi1, hi2] = readTriIndices(intersect.faceIndex);
  if (hi2 >= posAttr.count) return null;

  _vA.fromBufferAttribute(posAttr, hi0);
  _vB.fromBufferAttribute(posAttr, hi1);
  _vC.fromBufferAttribute(posAttr, hi2);

  _hitLocalPoint.copy(_vA);
  _e1.subVectors(_vB, _vA);
  _e2.subVectors(_vC, _vA);
  _hitLocalNormal.crossVectors(_e1, _e2);
  if (_hitLocalNormal.lengthSq() < 1e-12) return null;
  _hitLocalNormal.normalize();

  const hitPlaneDist = _hitLocalNormal.dot(_hitLocalPoint);

  // Compute tolerance relative to mesh bounding sphere radius
  if (!geom!.boundingSphere) geom!.computeBoundingSphere();
  const radius = Math.max(geom!.boundingSphere?.radius ?? 1, 0.001);
  const planeTol = radius * 0.004;
  const normalDotTol = 0.997; // ~4.4 degrees

  const positions: number[] = [];
  let emitted = 0;

  // Always include the hovered triangle first
  positions.push(
    _vA.x, _vA.y, _vA.z,
    _vB.x, _vB.y, _vB.z,
    _vC.x, _vC.y, _vC.z
  );
  emitted++;

  // If mesh is reasonably sized, scan for coplanar triangles on the same flat face
  if (triCount <= maxScanTriangles) {
    for (let t = 0; t < triCount && emitted < maxOutputTriangles; t++) {
      if (t === intersect.faceIndex) continue;
      const [i0, i1, i2] = readTriIndices(t);
      if (i2 >= posAttr.count) continue;

      _vA.fromBufferAttribute(posAttr, i0);
      _vB.fromBufferAttribute(posAttr, i1);
      _vC.fromBufferAttribute(posAttr, i2);

      // Quick plane-distance rejection using vertices
      const dA = Math.abs(_hitLocalNormal.dot(_vA) - hitPlaneDist);
      if (dA > planeTol) continue;
      const dB = Math.abs(_hitLocalNormal.dot(_vB) - hitPlaneDist);
      if (dB > planeTol) continue;
      const dC = Math.abs(_hitLocalNormal.dot(_vC) - hitPlaneDist);
      if (dC > planeTol) continue;

      _e1.subVectors(_vB, _vA);
      _e2.subVectors(_vC, _vA);
      _triNormal.crossVectors(_e1, _e2);
      if (_triNormal.lengthSq() < 1e-12) continue;
      _triNormal.normalize();

      if (_triNormal.dot(_hitLocalNormal) >= normalDotTol) {
        positions.push(
          _vA.x, _vA.y, _vA.z,
          _vB.x, _vB.y, _vB.z,
          _vC.x, _vC.y, _vC.z
        );
        emitted++;
      }
    }
  }

  const outGeom = new THREE.BufferGeometry();
  outGeom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  outGeom.computeVertexNormals();
  return outGeom;
}

/**
 * Automatically finds the largest flat outward-facing plane normal across all visible meshes
 * in the modelHolder (weighted by triangle surface area).
 */
export function findLargestFlatBaseNormal(
  modelHolder: THREE.Group
): THREE.Vector3 | null {
  modelHolder.updateMatrixWorld(true);

  const bins = new Map<
    string,
    { area: number; normalSum: THREE.Vector3 }
  >();

  const bbox = new THREE.Box3().setFromObject(modelHolder);
  if (bbox.isEmpty()) return null;
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();
  bbox.getCenter(center);
  bbox.getSize(size);
  const maxDim = Math.max(size.x, size.y, size.z, 0.001);
  const distBinSize = maxDim * 0.03;

  const wA = new THREE.Vector3();
  const wB = new THREE.Vector3();
  const wC = new THREE.Vector3();
  const triCenter = new THREE.Vector3();
  const toCenter = new THREE.Vector3();

  modelHolder.traverse((child) => {
    if (!(child as THREE.Mesh).isMesh || !child.visible) return;
    const mesh = child as THREE.Mesh;
    const geom = mesh.geometry as THREE.BufferGeometry | undefined;
    const posAttr = geom?.getAttribute('position');
    if (!posAttr) return;

    const idxAttr = geom?.getIndex();
    const triCount = idxAttr
      ? Math.floor(idxAttr.count / 3)
      : Math.floor(posAttr.count / 3);
    if (triCount <= 0) return;

    // Sample evenly if mesh has very high triangle count
    const step = triCount > 12000 ? Math.ceil(triCount / 12000) : 1;

    for (let t = 0; t < triCount; t += step) {
      const base = t * 3;
      const i0 = idxAttr ? idxAttr.getX(base) : base;
      const i1 = idxAttr ? idxAttr.getX(base + 1) : base + 1;
      const i2 = idxAttr ? idxAttr.getX(base + 2) : base + 2;
      if (i2 >= posAttr.count) continue;

      wA.fromBufferAttribute(posAttr, i0).applyMatrix4(mesh.matrixWorld);
      wB.fromBufferAttribute(posAttr, i1).applyMatrix4(mesh.matrixWorld);
      wC.fromBufferAttribute(posAttr, i2).applyMatrix4(mesh.matrixWorld);

      _e1.subVectors(wB, wA);
      _e2.subVectors(wC, wA);
      _triNormal.crossVectors(_e1, _e2);
      const twiceArea = _triNormal.length();
      if (twiceArea < 1e-10) continue;

      const area = twiceArea * 0.5 * step;
      _triNormal.divideScalar(twiceArea);

      // Prefer outward-facing direction relative to bounding center for open shells
      triCenter.copy(wA).add(wB).add(wC).divideScalar(3);
      const planeDist = _triNormal.dot(triCenter);
      toCenter.copy(triCenter).sub(center);

      // Quantize normal and plane offset to cluster coplanar flat faces
      const nx = Math.round(_triNormal.x * 16);
      const ny = Math.round(_triNormal.y * 16);
      const nz = Math.round(_triNormal.z * 16);
      const db = Math.round(planeDist / Math.max(distBinSize, 0.001));
      const key = `${nx},${ny},${nz}:${db}`;

      // Slight preference bonus for exterior faces closer to bounding hull
      const hullBonus = toCenter.dot(_triNormal) > 0 ? 1.0 : 0.35;
      const weight = area * hullBonus;

      const existing = bins.get(key);
      if (existing) {
        existing.area += weight;
        existing.normalSum.addScaledVector(_triNormal, area);
      } else {
        bins.set(key, {
          area: weight,
          normalSum: _triNormal.clone().multiplyScalar(area),
        });
      }
    }
  });

  let bestArea = 0;
  let bestNormal: THREE.Vector3 | null = null;
  bins.forEach((entry) => {
    if (entry.area > bestArea && entry.normalSum.lengthSq() > 1e-10) {
      bestArea = entry.area;
      bestNormal = entry.normalSum.clone().normalize();
    }
  });

  return bestNormal;
}
