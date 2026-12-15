// Three.js scene controller: free orbit (pan/zoom/focus), free roam (WASD/QE), hover highlight, layout drag, starlight Milky Way & outdoor weather VFX
import * as THREE from './vendor/three.module.js';
import { createStarSpriteTexture } from './textures.js';
import { buildFurnitureSet, buildRoomShell, FURNITURE_CATALOG } from './room-furniture.js';

const ORBIT_FOV = 28;
const ROAM_FOV = 52;

const DEFAULT_CAM = {
  theta: 0.72,
  phi: 0.95,
  radius: 21.4,
  target: new THREE.Vector3(-0.7, 1.05, 0.15),
};

const ROAM_DEFAULT_POS = new THREE.Vector3(2.8, 1.85, 3.8);
const ROAM_DEFAULT_LOOK = new THREE.Vector3(-1.2, 1.35, -1.2);

const LIGHTING_PRESETS = {
  day: {
    sky: 0xd4e2dc,
    ground: 0xb8ceb0,
    hemiSky: 0xf4f9ff,
    hemiGround: 0xaab89f,
    hemiInt: 0.95,
    sunColor: 0xfff5e4,
    sunInt: 1.55,
    sunPos: [-11, 14, 10],
    lanternInt: 0.35,
    floorLampInt: 0.45,
    deskInt: 0.25,
    starAlpha: 0,
    screenBoost: 0.35,
    cone: false,
    fogDensity: 0.011,
  },
  dusk: {
    sky: 0xd9c3b6,
    ground: 0x9aa392,
    hemiSky: 0xffe4cf,
    hemiGround: 0x6f687a,
    hemiInt: 0.76,
    sunColor: 0xffb37d,
    sunInt: 1.35,
    sunPos: [-13, 8, 9],
    lanternInt: 1.65,
    floorLampInt: 1.35,
    deskInt: 0.85,
    starAlpha: 0.22,
    screenBoost: 0.62,
    cone: false,
    fogDensity: 0.012,
  },
  starlight: {
    sky: 0x111728,
    ground: 0x1b2538,
    hemiSky: 0x3b4d7d,
    hemiGround: 0x192030,
    hemiInt: 0.56,
    sunColor: 0x6888d4,
    sunInt: 0.42,
    sunPos: [-8, 12, 7],
    lanternInt: 1.75,
    floorLampInt: 1.45,
    deskInt: 1.15,
    starAlpha: 1.0,
    screenBoost: 0.95,
    cone: true,
    fogDensity: 0.012,
  },
};

const VALID_WEATHERS = new Set(['sunny', 'cloudy', 'rain', 'heavy_rain', 'snow', 'fog', 'wind']);

function isInsideRoomFootprint(x, z) {
  if (x > -5.18 && x < 5.18 && z > -5.18 && z < 5.18) return true;
  if (x > -7.56 && x <= -5.0 && z > -0.35 && z < 4.98) return true;
  return false;
}

function minFloorYAt(x, z) {
  return isInsideRoomFootprint(x, z) ? 0.22 : -0.12;
}

function clampOrbitTarget(v) {
  v.x = THREE.MathUtils.clamp(v.x, -13.5, 11.5);
  v.y = THREE.MathUtils.clamp(v.y, 0.15, 5.2);
  v.z = THREE.MathUtils.clamp(v.z, -11.5, 11.5);
  return v;
}

function clampRoamPos(v) {
  v.x = THREE.MathUtils.clamp(v.x, -15.0, 13.0);
  v.z = THREE.MathUtils.clamp(v.z, -13.0, 13.0);
  v.y = THREE.MathUtils.clamp(v.y, minFloorYAt(v.x, v.z), 7.5);
  return v;
}

function roamForward(yaw, pitch, out) {
  const cosP = Math.cos(pitch);
  return out.set(-Math.sin(yaw) * cosP, Math.sin(pitch), -Math.cos(yaw) * cosP).normalize();
}

function dirToYawPitch(dir) {
  const pitch = Math.asin(THREE.MathUtils.clamp(dir.y, -0.98, 0.98));
  const yaw = Math.atan2(-dir.x, -dir.z);
  return { yaw, pitch };
}

function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
}

function randomOutdoorPoint(xMin = -14.5, xMax = 10.5, zMin = -12.5, zMax = 9.5) {
  // 优先分布在西侧阳光外廊外、北侧墙后树林与东侧边沿，避免高空粒子挡在默认正前方镜头与室内地板之间
  for (let i = 0; i < 30; i++) {
    const zone = Math.random();
    let x;
    let z;
    if (zone < 0.52) {
      // 西侧外廊窗外庭院（透过玻璃与障子门最直观）
      x = xMin + Math.random() * (-7.7 - xMin);
      z = -10.5 + Math.random() * 19.5;
    } else if (zone < 0.85) {
      // 北侧后方绿树带
      x = xMin + Math.random() * (xMax - xMin);
      z = zMin + Math.random() * (-5.4 - zMin);
    } else {
      // 东南低矮外围草地（只取贴近地面边缘，不遮挡室内视角）
      x = 5.4 + Math.random() * (xMax - 5.4);
      z = -4.5 + Math.random() * 10.5;
    }
    if (!isInsideRoomFootprint(x, z)) return { x, z, maxY: x > 5.2 && z > -2 ? 2.4 : 8.8 };
  }
  return { x: -10.2 - Math.random() * 3.5, z: -2 + Math.random() * 7.5, maxY: 8.8 };
}

export function createRoomScene(container, {
  initialPalette = 'washitsu',
  dayKey = '',
  onSelectItem,
  onHoverItem,
  onMoveItem,
  onCameraModeChange,
  onFocusPoint,
  isKeyboardBlocked,
} = {}) {
  const width = Math.max(320, container.clientWidth || 800);
  const height = Math.max(240, container.clientHeight || 600);

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  } catch (err) {
    throw new Error(`WebGL 初始化失败：${err?.message || err}`);
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  container.append(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(LIGHTING_PRESETS.day.sky);
  scene.fog = new THREE.FogExp2(LIGHTING_PRESETS.day.sky, 0.011);

  const camera = new THREE.PerspectiveCamera(ORBIT_FOV, width / height, 0.08, 140);

  // Lighting rig
  const hemiLight = new THREE.HemisphereLight(0xf4f9ff, 0xaab89f, 0.95);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xfff5e4, 1.55);
  sunLight.position.set(-11, 14, 10);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.near = 2;
  sunLight.shadow.camera.far = 42;
  sunLight.shadow.camera.left = -12;
  sunLight.shadow.camera.right = 12;
  sunLight.shadow.camera.top = 12;
  sunLight.shadow.camera.bottom = -12;
  sunLight.shadow.bias = -0.0004;
  sunLight.shadow.normalBias = 0.025;
  scene.add(sunLight);

  const lanternLight = new THREE.PointLight(0xffb868, 0.4, 7.5, 1.6);
  lanternLight.position.set(-5.58, 0.9, 4.24);
  scene.add(lanternLight);

  const floorLampLight = new THREE.PointLight(0xffcf88, 0.45, 7.2, 1.6);
  floorLampLight.position.set(4.42, 2.1, -0.35);
  scene.add(floorLampLight);

  const deskGlowLight = new THREE.PointLight(0x8cb8ff, 0.3, 6.5, 1.6);
  deskGlowLight.position.set(1.12, 2.0, -3.5);
  scene.add(deskGlowLight);

  const gamingGlowLight = new THREE.PointLight(0x7acbff, 0.25, 5.5, 1.7);
  gamingGlowLight.position.set(-3.4, 1.7, -1.56);
  scene.add(gamingGlowLight);

  const shell = buildRoomShell(scene, initialPalette);
  const furniture = buildFurnitureSet(scene, dayKey);
  const shellPickMeshes = [];
  shell.shellGroup.traverse((obj) => {
    if (!obj.isMesh || obj === shell.gridHelper) return;
    if (obj.material?.transparent && obj.material.opacity < 0.5) return;
    shellPickMeshes.push(obj);
  });

  // Starlight Projector 3D Milky Way particle canopy
  const starCount = 650;
  const starPositions = new Float32Array(starCount * 3);
  const starColors = new Float32Array(starCount * 3);
  const starPalette = [
    new THREE.Color(0xeef5ff),
    new THREE.Color(0xa6c8ff),
    new THREE.Color(0xcab6ff),
    new THREE.Color(0xffe7b3),
  ];
  for (let i = 0; i < starCount; i++) {
    const band = i < 420;
    const t = (Math.random() - 0.5) * 10.6;
    const spread = band ? (Math.random() - 0.5) * 3.1 : (Math.random() - 0.5) * 10.2;
    const sx = t;
    const sz = band ? t * 0.52 + spread : spread;
    const sy = 3.55 + Math.random() * 1.45;
    starPositions[i * 3] = Math.max(-5.6, Math.min(5.2, sx));
    starPositions[i * 3 + 1] = sy;
    starPositions[i * 3 + 2] = Math.max(-5.0, Math.min(5.0, sz));
    const c = starPalette[i % starPalette.length];
    starColors[i * 3] = c.r;
    starColors[i * 3 + 1] = c.g;
    starColors[i * 3 + 2] = c.b;
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute('position', new THREE.BufferAttribute(starPositions, 3));
  starGeo.setAttribute('color', new THREE.BufferAttribute(starColors, 3));
  const starSprite = createStarSpriteTexture();
  const starMat = new THREE.PointsMaterial({
    size: 0.28,
    map: starSprite,
    vertexColors: true,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const starPoints = new THREE.Points(starGeo, starMat);
  scene.add(starPoints);

  // ── Outdoor Weather VFX Rig ─────────────────────────────────────────────
  const weatherGroup = new THREE.Group();
  scene.add(weatherGroup);

  // 1) Rain streaks (strictly outside room + veranda footprint)
  const MAX_RAIN = 460;
  const rainPositions = new Float32Array(MAX_RAIN * 6);
  const rainMeta = [];
  for (let i = 0; i < MAX_RAIN; i++) {
    const pt = randomOutdoorPoint();
    const y = -0.2 + Math.random() * pt.maxY;
    const speed = 10.5 + Math.random() * 4.5;
    const len = 0.42 + Math.random() * 0.28;
    rainMeta.push({ x: pt.x, y, z: pt.z, maxY: pt.maxY, speed, len });
    rainPositions[i * 6] = pt.x;
    rainPositions[i * 6 + 1] = y;
    rainPositions[i * 6 + 2] = pt.z;
    rainPositions[i * 6 + 3] = pt.x + 0.08;
    rainPositions[i * 6 + 4] = y + len;
    rainPositions[i * 6 + 5] = pt.z - 0.04;
  }
  const rainGeo = new THREE.BufferGeometry();
  rainGeo.setAttribute('position', new THREE.BufferAttribute(rainPositions, 3));
  const rainMat = new THREE.LineBasicMaterial({
    color: 0xc2dcf8,
    transparent: true,
    opacity: 0.56,
    depthWrite: false,
  });
  const rainLines = new THREE.LineSegments(rainGeo, rainMat);
  rainLines.visible = false;
  weatherGroup.add(rainLines);

  // Rain ground puddle ripples outside veranda & garden
  const rippleGeo = new THREE.RingGeometry(0.11, 0.16, 18);
  const ripples = [];
  for (let i = 0; i < 18; i++) {
    const pt = randomOutdoorPoint(-12.8, 10.5, -10.5, 10.5);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xd4ebff,
      transparent: true,
      opacity: 0.35,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(rippleGeo, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(pt.x, -0.345, pt.z);
    mesh.visible = false;
    weatherGroup.add(mesh);
    ripples.push({ mesh, mat, phase: Math.random(), speed: 0.75 + Math.random() * 0.65 });
  }

  // 2) Snowflakes (strictly outside room + veranda footprint)
  const MAX_SNOW = 280;
  const snowPositions = new Float32Array(MAX_SNOW * 3);
  const snowMeta = [];
  for (let i = 0; i < MAX_SNOW; i++) {
    const pt = randomOutdoorPoint();
    const y = -0.1 + Math.random() * pt.maxY;
    snowMeta.push({
      x: pt.x,
      y,
      z: pt.z,
      maxY: pt.maxY,
      speed: 1.15 + Math.random() * 1.1,
      driftPhase: Math.random() * Math.PI * 2,
      driftAmp: 0.3 + Math.random() * 0.4,
    });
    snowPositions[i * 3] = pt.x;
    snowPositions[i * 3 + 1] = y;
    snowPositions[i * 3 + 2] = pt.z;
  }
  const snowGeo = new THREE.BufferGeometry();
  snowGeo.setAttribute('position', new THREE.BufferAttribute(snowPositions, 3));
  const snowMat = new THREE.PointsMaterial({
    size: 0.24,
    map: starSprite,
    color: 0xf4f8ff,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
  });
  const snowPoints = new THREE.Points(snowGeo, snowMat);
  snowPoints.visible = false;
  weatherGroup.add(snowPoints);

  // 3) Voxel outdoor clouds (visible in cloudy / rain / heavy_rain)
  const cloudMat = new THREE.MeshStandardMaterial({
    color: 0xf6f8fb,
    roughness: 0.95,
    transparent: true,
    opacity: 0.88,
  });
  const clouds = [];
  const cloudSpecs = [
    { x: -10.2, y: 6.8, z: -7.5, s: 1.05, v: 0.14 },
    { x: -2.5, y: 7.4, z: -9.8, s: 1.25, v: 0.11 },
    { x: 6.5, y: 6.5, z: -8.2, s: 0.95, v: 0.16 },
    { x: -11.4, y: 6.2, z: 4.5, s: 0.9, v: 0.13 },
  ];
  for (const sp of cloudSpecs) {
    const cg = new THREE.Group();
    const parts = [
      [2.2, 0.55, 1.35, 0, 0, 0],
      [1.4, 0.48, 1.05, -0.5, 0.36, 0.08],
      [1.25, 0.52, 1.05, 0.45, 0.4, -0.06],
    ];
    for (const [w, h, d, cx, cy, cz] of parts) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w * sp.s, h * sp.s, d * sp.s), cloudMat);
      m.position.set(cx * sp.s, cy * sp.s, cz * sp.s);
      cg.add(m);
    }
    cg.position.set(sp.x, sp.y, sp.z);
    cg.visible = false;
    weatherGroup.add(cg);
    clouds.push({ group: cg, x: sp.x, speed: sp.v });
  }

  // 4) Sunlit garden motes (visible in sunny day/dusk)
  const MOTE_COUNT = 45;
  const motePositions = new Float32Array(MOTE_COUNT * 3);
  const moteMeta = [];
  for (let i = 0; i < MOTE_COUNT; i++) {
    const pt = randomOutdoorPoint(-11.5, 8.5, -8.5, 8.5);
    const y = 0.6 + Math.random() * 4.2;
    moteMeta.push({ baseX: pt.x, baseY: y, baseZ: pt.z, phase: Math.random() * Math.PI * 2 });
    motePositions[i * 3] = pt.x;
    motePositions[i * 3 + 1] = y;
    motePositions[i * 3 + 2] = pt.z;
  }
  const moteGeo = new THREE.BufferGeometry();
  moteGeo.setAttribute('position', new THREE.BufferAttribute(motePositions, 3));
  const moteMat = new THREE.PointsMaterial({
    size: 0.22,
    map: starSprite,
    color: 0xffe8a6,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const motePoints = new THREE.Points(moteGeo, moteMat);
  motePoints.visible = false;
  weatherGroup.add(motePoints);

  // Selection outline footprint box for layout mode
  const selectBoxGeo = new THREE.BoxGeometry(1, 1, 1);
  const selectEdges = new THREE.EdgesGeometry(selectBoxGeo);
  const selectFrame = new THREE.LineSegments(
    selectEdges,
    new THREE.LineBasicMaterial({ color: 0x5273d6, transparent: true, opacity: 0.92 })
  );
  selectFrame.visible = false;
  scene.add(selectFrame);

  // Camera state (orbit + free-roam)
  let cameraMode = 'orbit';
  let curFov = ORBIT_FOV;
  let goalFov = ORBIT_FOV;

  let curTheta = DEFAULT_CAM.theta;
  let curPhi = DEFAULT_CAM.phi;
  let curRadius = DEFAULT_CAM.radius;
  const curTarget = DEFAULT_CAM.target.clone();

  let goalTheta = curTheta;
  let goalPhi = curPhi;
  let goalRadius = curRadius;
  const goalTarget = curTarget.clone();

  const roamPos = ROAM_DEFAULT_POS.clone();
  const goalRoamPos = ROAM_DEFAULT_POS.clone();
  const initialRoamDir = ROAM_DEFAULT_LOOK.clone().sub(ROAM_DEFAULT_POS).normalize();
  const initialRoamAng = dirToYawPitch(initialRoamDir);
  let roamYaw = initialRoamAng.yaw;
  let goalRoamYaw = initialRoamAng.yaw;
  let roamPitch = initialRoamAng.pitch;
  let goalRoamPitch = initialRoamAng.pitch;

  const tmpFwd = new THREE.Vector3();
  const tmpLook = new THREE.Vector3();
  const tmpRight = new THREE.Vector3();
  const tmpUp = new THREE.Vector3();
  const tmpMove = new THREE.Vector3();

  function syncCamera() {
    if (Math.abs(camera.fov - curFov) > 0.01) {
      camera.fov = curFov;
      camera.updateProjectionMatrix();
    }
    if (cameraMode === 'roam') {
      camera.position.copy(roamPos);
      roamForward(roamYaw, roamPitch, tmpFwd);
      tmpLook.copy(roamPos).add(tmpFwd);
      camera.lookAt(tmpLook);
      return;
    }
    const sinPhi = Math.sin(curPhi);
    const cx = curTarget.x + curRadius * sinPhi * Math.sin(curTheta);
    const cy = curTarget.y + curRadius * Math.cos(curPhi);
    const cz = curTarget.z + curRadius * sinPhi * Math.cos(curTheta);
    camera.position.set(cx, Math.max(minFloorYAt(cx, cz), cy), cz);
    camera.lookAt(curTarget);
  }
  syncCamera();

  // Mode & interaction state
  let editMode = false;
  let selectedId = null;
  let hoveredId = null;
  let currentLightMode = 'day';
  let currentWeather = 'sunny';
  let hasThunder = false;
  let lightningTimer = 6.5;
  let lightningPulse = 0;
  let currentPalette = initialPalette;
  let asleepState = false;
  let disposed = false;

  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();
  const dragFloorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const dragHitPoint = new THREE.Vector3();
  const pressedKeys = new Set();

  let pointerDown = false;
  let draggingItem = false;
  let panning = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let lastX = 0;
  let lastY = 0;
  let movedDist = 0;
  let dragOffsetX = 0;
  let dragOffsetZ = 0;

  function updateSelectFrame() {
    if (!editMode || !selectedId) {
      selectFrame.visible = false;
      return;
    }
    const grp = furniture.groups.get(selectedId);
    if (!grp || !grp.visible) {
      selectFrame.visible = false;
      return;
    }
    const box = new THREE.Box3().setFromObject(grp);
    if (box.isEmpty()) {
      selectFrame.visible = false;
      return;
    }
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);
    selectFrame.scale.set(size.x + 0.14, size.y + 0.1, size.z + 0.14);
    selectFrame.position.copy(center);
    selectFrame.visible = true;
  }

  function applyHighlight(nextHover) {
    if (hoveredId === nextHover) return;
    if (hoveredId) {
      const prevGrp = furniture.groups.get(hoveredId);
      prevGrp?.traverse((m) => {
        if (m.isMesh && m.userData._savedEmissive !== undefined) {
          m.material.emissiveIntensity = m.userData._savedEmissive;
          delete m.userData._savedEmissive;
        }
      });
    }
    hoveredId = nextHover;
    if (hoveredId) {
      const grp = furniture.groups.get(hoveredId);
      grp?.traverse((m) => {
        if (m.isMesh && m.material && 'emissiveIntensity' in m.material) {
          m.userData._savedEmissive = m.material.emissiveIntensity;
          m.material.emissiveIntensity = Math.min(1.3, (m.material.emissiveIntensity || 0) + 0.22);
        }
      });
    }
    container.classList.toggle('is-pointer', Boolean(hoveredId) && !draggingItem && !panning);
    onHoverItem?.(hoveredId);
  }

  function setRayFromClient(clientX, clientY) {
    const rect = renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointerNdc, camera);
    return true;
  }

  function firstVisibleHit(hits) {
    for (const hit of hits) {
      let cur = hit.object;
      let visible = true;
      while (cur) {
        if (cur.visible === false) { visible = false; break; }
        cur = cur.parent;
      }
      if (visible) return hit;
    }
    return null;
  }

  function pickAt(clientX, clientY) {
    if (!setRayFromClient(clientX, clientY)) return null;
    const hit = firstVisibleHit(raycaster.intersectObjects(furniture.pickMeshes, false));
    return hit?.object.userData.itemId || null;
  }

  function floorPointAt(clientX, clientY) {
    if (!setRayFromClient(clientX, clientY)) return null;
    return raycaster.ray.intersectPlane(dragFloorPlane, dragHitPoint) ? dragHitPoint.clone() : null;
  }

  function setCameraMode(mode) {
    const next = mode === 'roam' ? 'roam' : 'orbit';
    if (next === cameraMode) return;

    pointerDown = false;
    draggingItem = false;
    panning = false;
    container.classList.remove('is-dragging', 'is-panning', 'is-pointer');

    if (next === 'roam') {
      applyHighlight(null);
      camera.getWorldDirection(tmpFwd);
      const curAng = dirToYawPitch(tmpFwd);
      roamPos.copy(camera.position);
      roamYaw = curAng.yaw;
      roamPitch = curAng.pitch;

      const isNearCabin = camera.position.x >= -11 && camera.position.x <= 9
        && camera.position.z >= -9 && camera.position.z <= 9
        && camera.position.y >= 0.25 && camera.position.y <= 5.2;

      if (isNearCabin) {
        goalRoamPos.copy(roamPos);
        clampRoamPos(goalRoamPos);
        goalRoamYaw = roamYaw;
        goalRoamPitch = roamPitch;
      } else {
        goalRoamPos.copy(ROAM_DEFAULT_POS);
        tmpLook.copy(ROAM_DEFAULT_LOOK).sub(ROAM_DEFAULT_POS).normalize();
        const targetAng = dirToYawPitch(tmpLook);
        goalRoamYaw = roamYaw + Math.atan2(Math.sin(targetAng.yaw - roamYaw), Math.cos(targetAng.yaw - roamYaw));
        goalRoamPitch = targetAng.pitch;
      }

      cameraMode = 'roam';
      goalFov = ROAM_FOV;
      onCameraModeChange?.('roam');
      return;
    }

    pressedKeys.clear();
    roamForward(roamYaw, roamPitch, tmpFwd);
    const nextTarget = clampOrbitTarget(roamPos.clone().addScaledVector(tmpFwd, 5.0));
    const offset = roamPos.clone().sub(nextTarget);
    const len = Math.max(0.001, offset.length());
    const radius = THREE.MathUtils.clamp(len, 2.0, 26);
    const phi = THREE.MathUtils.clamp(Math.acos(THREE.MathUtils.clamp(offset.y / len, -1, 1)), 0.18, 1.92);
    const theta = Math.atan2(offset.x, offset.z);

    curTarget.copy(nextTarget);
    goalTarget.copy(nextTarget);
    curRadius = radius;
    goalRadius = radius;
    curPhi = phi;
    goalPhi = phi;
    curTheta = theta;
    goalTheta = theta;

    cameraMode = 'orbit';
    goalFov = ORBIT_FOV;
    onCameraModeChange?.('orbit');
  }

  const dom = renderer.domElement;

  const handlePointerDown = (e) => {
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    pointerDown = true;
    movedDist = 0;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    lastX = e.clientX;
    lastY = e.clientY;

    const wantPan = e.button === 1 || e.button === 2 || e.shiftKey;
    draggingItem = false;
    panning = wantPan;

    if (cameraMode === 'orbit' && e.button === 0 && !wantPan && editMode) {
      const hitId = pickAt(e.clientX, e.clientY);
      if (hitId && hitId === selectedId) {
        const fp = floorPointAt(e.clientX, e.clientY);
        const grp = furniture.groups.get(hitId);
        if (fp && grp) {
          draggingItem = true;
          dragOffsetX = grp.position.x - fp.x;
          dragOffsetZ = grp.position.z - fp.z;
        }
      }
    }

    container.classList.toggle('is-panning', panning);
    container.classList.toggle('is-dragging', !panning);
    dom.setPointerCapture?.(e.pointerId);
  };

  const handlePointerMove = (e) => {
    if (!pointerDown) {
      if (cameraMode === 'roam') {
        applyHighlight(null);
        return;
      }
      const hitId = pickAt(e.clientX, e.clientY);
      applyHighlight(hitId);
      return;
    }
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    movedDist = Math.hypot(e.clientX - dragStartX, e.clientY - dragStartY);
    lastX = e.clientX;
    lastY = e.clientY;

    if (draggingItem && selectedId) {
      const fp = floorPointAt(e.clientX, e.clientY);
      const grp = furniture.groups.get(selectedId);
      if (fp && grp) {
        const nx = Math.max(-4.95, Math.min(4.8, Math.round((fp.x + dragOffsetX) * 10) / 10));
        const nz = Math.max(-4.96, Math.min(4.8, Math.round((fp.z + dragOffsetZ) * 10) / 10));
        grp.position.x = nx;
        grp.position.z = nz;
        updateSelectFrame();
        onMoveItem?.(selectedId, nx, nz);
      }
      return;
    }

    if (panning) {
      camera.updateMatrixWorld();
      tmpRight.setFromMatrixColumn(camera.matrixWorld, 0);
      tmpUp.setFromMatrixColumn(camera.matrixWorld, 1);
      if (cameraMode === 'roam') {
        const scale = 0.012;
        goalRoamPos.addScaledVector(tmpRight, -dx * scale);
        goalRoamPos.addScaledVector(tmpUp, dy * scale);
        clampRoamPos(goalRoamPos);
      } else {
        const scale = (2 * curRadius * Math.tan(THREE.MathUtils.degToRad(curFov) * 0.5)) / Math.max(1, dom.clientHeight);
        goalTarget.addScaledVector(tmpRight, -dx * scale);
        goalTarget.addScaledVector(tmpUp, dy * scale);
        clampOrbitTarget(goalTarget);
      }
      return;
    }

    if (cameraMode === 'roam') {
      goalRoamYaw -= dx * 0.0048;
      goalRoamPitch = THREE.MathUtils.clamp(goalRoamPitch - dy * 0.0042, -1.35, 1.35);
      return;
    }

    goalTheta -= dx * 0.0075;
    goalPhi = THREE.MathUtils.clamp(goalPhi - dy * 0.0065, 0.18, 1.92);
    const nextCx = goalTarget.x + goalRadius * Math.sin(goalPhi) * Math.sin(goalTheta);
    const nextCz = goalTarget.z + goalRadius * Math.sin(goalPhi) * Math.cos(goalTheta);
    const minY = minFloorYAt(nextCx, nextCz);
    if (goalTarget.y + goalRadius * Math.cos(goalPhi) < minY) {
      const maxCos = THREE.MathUtils.clamp((minY - goalTarget.y) / Math.max(0.5, goalRadius), -1, 1);
      goalPhi = Math.min(goalPhi, Math.acos(maxCos));
    }
  };

  const handlePointerUp = (e) => {
    if (!pointerDown) return;
    const wasDraggingItem = draggingItem;
    const wasPanning = panning;
    pointerDown = false;
    draggingItem = false;
    panning = false;
    container.classList.remove('is-dragging', 'is-panning');
    dom.releasePointerCapture?.(e.pointerId);

    if (cameraMode === 'orbit' && e.button === 0 && !wasDraggingItem && !wasPanning && movedDist < 6) {
      const hitId = pickAt(e.clientX, e.clientY);
      if (hitId) {
        selectedId = hitId;
        updateSelectFrame();
        onSelectItem?.(hitId);
      }
    }
  };

  const handleDblClick = (e) => {
    if (editMode || cameraMode === 'roam') return;
    if (!setRayFromClient(e.clientX, e.clientY)) return;
    let hit = firstVisibleHit(raycaster.intersectObjects(furniture.pickMeshes, false));
    let itemId = hit?.object.userData.itemId || null;
    if (!hit) {
      hit = firstVisibleHit(raycaster.intersectObjects(shellPickMeshes, false));
      itemId = null;
    }
    if (!hit) return;
    const pt = hit.point.clone();
    if (pt.y < 0.15) pt.y += 0.15;
    goalTarget.copy(pt);
    clampOrbitTarget(goalTarget);
    goalRadius = Math.max(2.6, Math.min(goalRadius, 4.4));
    onFocusPoint?.({ itemId, point: hit.point.clone() });
  };

  const handleWheel = (e) => {
    e.preventDefault();
    if (cameraMode === 'roam') {
      roamForward(goalRoamYaw, goalRoamPitch, tmpFwd);
      goalRoamPos.addScaledVector(tmpFwd, -THREE.MathUtils.clamp(e.deltaY, -180, 180) * 0.0045);
      clampRoamPos(goalRoamPos);
      return;
    }
    const factor = Math.exp(THREE.MathUtils.clamp(e.deltaY, -240, 240) * 0.0011);
    goalRadius = THREE.MathUtils.clamp(goalRadius * factor, 1.8, 30);
  };

  const handleContextMenu = (e) => {
    e.preventDefault();
  };

  const handleKeyDown = (e) => {
    if (disposed) return;
    if (isTypingTarget(document.activeElement) || isKeyboardBlocked?.()) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;

    if (e.code === 'Escape' && cameraMode === 'roam') {
      e.preventDefault();
      setCameraMode('orbit');
      return;
    }

    if (e.code === 'KeyR') {
      e.preventDefault();
      if (cameraMode === 'roam') {
        goalRoamPos.copy(ROAM_DEFAULT_POS);
        tmpLook.copy(ROAM_DEFAULT_LOOK).sub(ROAM_DEFAULT_POS).normalize();
        const targetAng = dirToYawPitch(tmpLook);
        goalRoamYaw = roamYaw + Math.atan2(Math.sin(targetAng.yaw - roamYaw), Math.cos(targetAng.yaw - roamYaw));
        goalRoamPitch = targetAng.pitch;
      } else {
        goalTheta = DEFAULT_CAM.theta;
        goalPhi = DEFAULT_CAM.phi;
        goalRadius = DEFAULT_CAM.radius;
        goalTarget.copy(DEFAULT_CAM.target);
      }
      return;
    }

    if (cameraMode !== 'roam') return;
    if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
      e.preventDefault();
    }
    pressedKeys.add(e.code);
  };

  const handleKeyUp = (e) => {
    pressedKeys.delete(e.code);
  };

  const clearKeys = () => {
    pressedKeys.clear();
  };

  const handleVisibilityChange = () => {
    if (document.hidden) pressedKeys.clear();
  };

  dom.addEventListener('pointerdown', handlePointerDown);
  dom.addEventListener('pointermove', handlePointerMove);
  dom.addEventListener('pointerup', handlePointerUp);
  dom.addEventListener('pointercancel', handlePointerUp);
  dom.addEventListener('dblclick', handleDblClick);
  dom.addEventListener('wheel', handleWheel, { passive: false });
  dom.addEventListener('contextmenu', handleContextMenu);
  window.addEventListener('keydown', handleKeyDown);
  window.addEventListener('keyup', handleKeyUp);
  window.addEventListener('blur', clearKeys);
  document.addEventListener('visibilitychange', handleVisibilityChange);

  const ro = new ResizeObserver(() => {
    if (disposed) return;
    const w = Math.max(240, container.clientWidth || 1);
    const h = Math.max(200, container.clientHeight || 1);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  });
  ro.observe(container);

  const tmpSky = new THREE.Color();
  const tmpGround = new THREE.Color();
  const tmpHemiSky = new THREE.Color();
  const tmpSun = new THREE.Color();

  function applyAtmosphere() {
    const p = LIGHTING_PRESETS[currentLightMode] || LIGHTING_PRESETS.day;
    const w = currentWeather;
    const isRain = w === 'rain' || w === 'heavy_rain';
    const isHeavy = w === 'heavy_rain';
    const isSnow = w === 'snow';
    const isCloudy = w === 'cloudy' || w === 'fog';

    tmpSky.setHex(p.sky);
    tmpGround.setHex(p.ground);
    tmpHemiSky.setHex(p.hemiSky);
    tmpSun.setHex(p.sunColor);

    let sunScale = 1;
    let hemiScale = 1;
    let indoorWarmBoost = 1;
    let fogDensity = p.fogDensity;

    if (isRain) {
      const targetSky = currentLightMode === 'starlight' ? 0x0d1524 : (isHeavy ? 0x9eb0be : 0xb2c3cf);
      tmpSky.lerp(new THREE.Color(targetSky), isHeavy ? 0.65 : 0.48);
      tmpGround.lerp(new THREE.Color(currentLightMode === 'starlight' ? 0x162133 : 0x8ea692), 0.38);
      tmpSun.lerp(new THREE.Color(0xcfdceb), 0.45);
      sunScale = isHeavy ? 0.48 : 0.65;
      hemiScale = 0.88;
      indoorWarmBoost = currentLightMode === 'day' ? 1.85 : 1.15;
      fogDensity = isHeavy ? 0.017 : 0.014;
    } else if (isSnow) {
      const targetSky = currentLightMode === 'starlight' ? 0x142038 : 0xdde7f1;
      tmpSky.lerp(new THREE.Color(targetSky), 0.55);
      tmpGround.lerp(new THREE.Color(currentLightMode === 'starlight' ? 0x293954 : 0xdce6ed), 0.52);
      sunScale = 0.82;
      indoorWarmBoost = currentLightMode === 'day' ? 1.55 : 1.1;
      fogDensity = 0.014;
    } else if (isCloudy) {
      tmpSky.lerp(new THREE.Color(currentLightMode === 'starlight' ? 0x10182b : 0xc4d0d8), 0.35);
      sunScale = 0.78;
      indoorWarmBoost = currentLightMode === 'day' ? 1.25 : 1.05;
      fogDensity = w === 'fog' ? 0.019 : 0.013;
    }

    scene.background.copy(tmpSky);
    scene.fog.color.copy(tmpSky);
    scene.fog.density = fogDensity;
    shell.groundMat.color.copy(tmpGround);
    hemiLight.color.copy(tmpHemiSky);
    hemiLight.groundColor.setHex(p.hemiGround);
    hemiLight.intensity = p.hemiInt * hemiScale;
    sunLight.color.copy(tmpSun);
    sunLight.intensity = p.sunInt * sunScale;
    sunLight.position.set(...p.sunPos);

    lanternLight.intensity = p.lanternInt * indoorWarmBoost;
    floorLampLight.intensity = p.floorLampInt * indoorWarmBoost;
    deskGlowLight.intensity = p.deskInt * indoorWarmBoost;
    gamingGlowLight.intensity = p.deskInt * 0.8 * indoorWarmBoost;

    // Starlight dome shows in starlight or dusk when clear/windy; dimmed during heavy overcast
    starMat.opacity = isRain || isCloudy ? p.starAlpha * 0.45 : p.starAlpha;

    shell.lanternPaperMat.emissiveIntensity = currentLightMode === 'day' ? (isRain || isSnow ? 0.72 : 0.3) : 0.95;
    shell.floorLampShadeMat.emissiveIntensity = currentLightMode === 'day' ? (isRain || isSnow ? 0.65 : 0.32) : 0.85;
    shell.shojiMat.emissiveIntensity = currentLightMode === 'starlight' ? 0.14 : 0.04;

    if (furniture.dynamicRefs.deskLampMat) {
      furniture.dynamicRefs.deskLampMat.emissiveIntensity = currentLightMode === 'day' ? (isRain || isSnow ? 0.85 : 0.45) : 0.95;
    }
    if (furniture.dynamicRefs.imacScreenMat) furniture.dynamicRefs.imacScreenMat.emissiveIntensity = p.screenBoost;
    if (furniture.dynamicRefs.laptopScreenMat) furniture.dynamicRefs.laptopScreenMat.emissiveIntensity = p.screenBoost;
    if (furniture.dynamicRefs.gamingScreenMat) furniture.dynamicRefs.gamingScreenMat.emissiveIntensity = p.screenBoost + 0.1;
    if (furniture.dynamicRefs.tabletScreenMat) furniture.dynamicRefs.tabletScreenMat.emissiveIntensity = p.screenBoost + 0.12;
    if (furniture.dynamicRefs.projectorCone) furniture.dynamicRefs.projectorCone.visible = p.cone;
    if (furniture.dynamicRefs.projectorLensMat) furniture.dynamicRefs.projectorLensMat.emissiveIntensity = p.cone ? 1.55 : 0.65;
    if (furniture.dynamicRefs.nightlightMat) {
      furniture.dynamicRefs.nightlightMat.emissiveIntensity = (currentLightMode === 'starlight' || asleepState) ? 1.25 : 0.35;
    }

    // Weather particles visibility & colors
    rainLines.visible = isRain;
    if (isRain) {
      rainGeo.setDrawRange(0, (isHeavy ? MAX_RAIN : 240) * 2);
      rainMat.opacity = currentLightMode === 'starlight' ? 0.42 : (isHeavy ? 0.66 : 0.5);
    }
    for (const rp of ripples) rp.mesh.visible = isRain;

    snowPoints.visible = isSnow;
    if (isSnow) {
      snowMat.opacity = currentLightMode === 'starlight' ? 0.72 : 0.88;
    }

    const showClouds = isCloudy || isRain || isSnow;
    cloudMat.color.setHex(currentLightMode === 'starlight' ? 0x42506d : (isRain ? 0xcbd5df : 0xf6f8fb));
    cloudMat.opacity = isHeavy ? 0.92 : (currentLightMode === 'starlight' ? 0.55 : 0.85);
    for (const c of clouds) c.group.visible = showClouds;

    const showMotes = w === 'sunny' && currentLightMode !== 'starlight';
    motePoints.visible = showMotes;
    if (showMotes) {
      moteMat.opacity = currentLightMode === 'dusk' ? 0.52 : 0.38;
    }
  }

  function setLighting(mode) {
    currentLightMode = LIGHTING_PRESETS[mode] ? mode : 'day';
    applyAtmosphere();
  }

  function setWeather(condition, { thunder = false } = {}) {
    currentWeather = VALID_WEATHERS.has(condition) ? condition : 'sunny';
    hasThunder = Boolean(thunder);
    applyAtmosphere();
  }

  applyAtmosphere();

  // Animation loop
  let rafId = 0;
  let t0 = performance.now();
  function tick(now) {
    if (disposed) return;
    rafId = requestAnimationFrame(tick);
    const dt = Math.min(0.05, (now - t0) / 1000);
    t0 = now;

    const k = 1 - Math.exp(-8.5 * dt);
    curFov += (goalFov - curFov) * k;
    if (cameraMode === 'roam') {
      tmpMove.set(0, 0, 0);
      const fwdX = -Math.sin(roamYaw);
      const fwdZ = -Math.cos(roamYaw);
      const rightX = Math.cos(roamYaw);
      const rightZ = -Math.sin(roamYaw);
      if (pressedKeys.has('KeyW') || pressedKeys.has('ArrowUp')) {
        tmpMove.x += fwdX;
        tmpMove.z += fwdZ;
      }
      if (pressedKeys.has('KeyS') || pressedKeys.has('ArrowDown')) {
        tmpMove.x -= fwdX;
        tmpMove.z -= fwdZ;
      }
      if (pressedKeys.has('KeyD') || pressedKeys.has('ArrowRight')) {
        tmpMove.x += rightX;
        tmpMove.z += rightZ;
      }
      if (pressedKeys.has('KeyA') || pressedKeys.has('ArrowLeft')) {
        tmpMove.x -= rightX;
        tmpMove.z -= rightZ;
      }
      if (pressedKeys.has('KeyE') || pressedKeys.has('Space')) tmpMove.y += 1;
      if (pressedKeys.has('KeyQ') || pressedKeys.has('KeyC')) tmpMove.y -= 1;

      if (tmpMove.lengthSq() > 0) {
        tmpMove.normalize();
        const slow = pressedKeys.has('ShiftLeft') || pressedKeys.has('ShiftRight');
        const speed = slow ? 1.1 : 3.6;
        goalRoamPos.addScaledVector(tmpMove, speed * dt);
        clampRoamPos(goalRoamPos);
      }

      roamPos.lerp(goalRoamPos, k);
      roamYaw += (goalRoamYaw - roamYaw) * k;
      roamPitch += (goalRoamPitch - roamPitch) * k;
    } else {
      curTheta += (goalTheta - curTheta) * k;
      curPhi += (goalPhi - curPhi) * k;
      curRadius += (goalRadius - curRadius) * k;
      curTarget.lerp(goalTarget, k);
    }
    syncCamera();

    if (starMat.opacity > 0.02) {
      starPoints.rotation.y = Math.sin(now * 0.00018) * 0.06;
    }

    // Gentle tree wind sway (stronger in rain / wind)
    const windAmp = (currentWeather === 'heavy_rain' || currentWeather === 'wind') ? 0.036
      : (currentWeather === 'rain' ? 0.022 : 0.008);
    const windFreq = (currentWeather === 'heavy_rain' || currentWeather === 'wind') ? 0.0022 : 0.0011;
    for (const tr of shell.trees) {
      tr.group.rotation.z = Math.sin(now * windFreq + tr.phase) * windAmp;
      tr.group.rotation.x = Math.cos(now * windFreq * 0.8 + tr.phase) * (windAmp * 0.6);
    }

    // Rain animation + ground puddle ripples + optional distant thunder
    if (rainLines.visible) {
      const drawPairs = currentWeather === 'heavy_rain' ? MAX_RAIN : 240;
      const arr = rainGeo.attributes.position.array;
      const speedMul = currentWeather === 'heavy_rain' ? 1.35 : 1.0;
      for (let i = 0; i < drawPairs; i++) {
        const m = rainMeta[i];
        m.y -= m.speed * speedMul * dt;
        m.x -= 0.7 * speedMul * dt;
        if (m.y < -0.35) {
          const pt = randomOutdoorPoint();
          m.x = pt.x;
          m.z = pt.z;
          m.maxY = pt.maxY;
          m.y = pt.maxY - Math.random() * 1.2;
        }
        arr[i * 6] = m.x;
        arr[i * 6 + 1] = m.y;
        arr[i * 6 + 2] = m.z;
        arr[i * 6 + 3] = m.x + 0.08 * speedMul;
        arr[i * 6 + 4] = m.y + m.len;
        arr[i * 6 + 5] = m.z - 0.04;
      }
      rainGeo.attributes.position.needsUpdate = true;

      for (const rp of ripples) {
        rp.phase += rp.speed * dt;
        if (rp.phase >= 1) {
          rp.phase -= 1;
          const pt = randomOutdoorPoint(-12.8, 10.5, -10.5, 10.5);
          rp.mesh.position.set(pt.x, -0.345, pt.z);
        }
        const s = 0.5 + rp.phase * 2.2;
        rp.mesh.scale.set(s, s, 1);
        rp.mat.opacity = (1 - rp.phase) * 0.34;
      }

      if (hasThunder) {
        lightningTimer -= dt;
        if (lightningTimer <= 0) {
          lightningTimer = 6 + Math.random() * 6;
          lightningPulse = 0.25;
        }
        if (lightningPulse > 0) {
          lightningPulse = Math.max(0, lightningPulse - dt);
          hemiLight.intensity = (LIGHTING_PRESETS[currentLightMode]?.hemiInt || 0.9) + lightningPulse * 3.5;
        }
      }
    }

    // Snowfall animation
    if (snowPoints.visible) {
      const arr = snowGeo.attributes.position.array;
      const tSec = now * 0.001;
      for (let i = 0; i < MAX_SNOW; i++) {
        const m = snowMeta[i];
        m.y -= m.speed * dt;
        if (m.y < -0.32) {
          const pt = randomOutdoorPoint();
          m.x = pt.x;
          m.z = pt.z;
          m.maxY = pt.maxY;
          m.y = pt.maxY - Math.random() * 1.2;
        }
        arr[i * 3] = m.x + Math.sin(tSec * 1.1 + m.driftPhase) * m.driftAmp;
        arr[i * 3 + 1] = m.y;
        arr[i * 3 + 2] = m.z + Math.cos(tSec * 0.9 + m.driftPhase) * (m.driftAmp * 0.65);
      }
      snowGeo.attributes.position.needsUpdate = true;
    }

    // Voxel cloud drift
    if (clouds[0]?.group.visible) {
      for (const c of clouds) {
        c.x += c.speed * dt;
        if (c.x > 13.5) c.x = -13.5;
        c.group.position.x = c.x;
      }
    }

    // Sunny garden floating motes
    if (motePoints.visible) {
      const arr = moteGeo.attributes.position.array;
      const tSec = now * 0.001;
      for (let i = 0; i < MOTE_COUNT; i++) {
        const m = moteMeta[i];
        arr[i * 3] = m.baseX + Math.sin(tSec * 0.65 + m.phase) * 0.35;
        arr[i * 3 + 1] = m.baseY + Math.cos(tSec * 0.8 + m.phase) * 0.25;
        arr[i * 3 + 2] = m.baseZ + Math.sin(tSec * 0.55 + m.phase * 1.3) * 0.35;
      }
      moteGeo.attributes.position.needsUpdate = true;
    }

    renderer.render(scene, camera);
  }
  rafId = requestAnimationFrame(tick);

  return {
    setLighting,
    setWeather,
    setPalette(palette) {
      if (palette === currentPalette) return;
      currentPalette = palette;
      shell.setPalette(palette);
    },
    setAsleep(asleep) {
      asleepState = Boolean(asleep);
      if (furniture.dynamicRefs.nightlightMat) {
        furniture.dynamicRefs.nightlightMat.emissiveIntensity = (currentLightMode === 'starlight' || asleepState) ? 1.25 : 0.35;
      }
    },
    setCalendarDay(d, certSinceDate = '') {
      furniture.setCalendarDay(d, certSinceDate);
    },
    setEaselImage(dataUrl) {
      furniture.setEaselImage(dataUrl);
    },
    setEditMode(on) {
      editMode = Boolean(on);
      shell.gridHelper.visible = editMode;
      updateSelectFrame();
    },
    selectItem(itemId) {
      selectedId = itemId || null;
      updateSelectFrame();
    },
    focusItem(itemId) {
      const grp = furniture.groups.get(itemId);
      if (!grp) return;
      selectedId = itemId;
      goalTarget.set(grp.position.x * 0.45, 1.15, grp.position.z * 0.45);
      goalRadius = Math.min(goalRadius, 15.2);
      updateSelectFrame();
    },
    setCameraMode,
    getCameraMode() {
      return cameraMode;
    },
    setCameraView({ theta, phi, radius, target, immediate = false } = {}) {
      if (cameraMode !== 'orbit') setCameraMode('orbit');
      if (Number.isFinite(theta)) goalTheta = theta;
      if (Number.isFinite(phi)) goalPhi = phi;
      if (Number.isFinite(radius)) goalRadius = radius;
      if (target && Number.isFinite(target.x) && Number.isFinite(target.y) && Number.isFinite(target.z)) {
        goalTarget.set(target.x, target.y, target.z);
        clampOrbitTarget(goalTarget);
      }
      if (immediate) {
        curTheta = goalTheta;
        curPhi = goalPhi;
        curRadius = goalRadius;
        curTarget.copy(goalTarget);
        curFov = ORBIT_FOV;
        goalFov = ORBIT_FOV;
        syncCamera();
      }
    },
    resetView() {
      if (cameraMode !== 'orbit') setCameraMode('orbit');
      goalTheta = DEFAULT_CAM.theta;
      goalPhi = DEFAULT_CAM.phi;
      goalRadius = DEFAULT_CAM.radius;
      goalTarget.copy(DEFAULT_CAM.target);
      goalFov = ORBIT_FOV;
    },
    applyLayout(layoutItems = {}) {
      for (const def of FURNITURE_CATALOG) {
        const grp = furniture.groups.get(def.id);
        if (!grp) continue;
        const spec = layoutItems?.[def.id] || {};
        const x = Number.isFinite(spec.x) ? spec.x : def.defaults.x;
        const z = Number.isFinite(spec.z) ? spec.z : def.defaults.z;
        const rotY = Number.isFinite(spec.rotY) ? spec.rotY : def.defaults.rotY;
        const visible = typeof spec.visible === 'boolean' ? spec.visible : def.defaults.visible;
        grp.position.set(x, 0, z);
        grp.rotation.y = THREE.MathUtils.degToRad(rotY);
        grp.visible = visible;
      }
      updateSelectFrame();
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      dom.removeEventListener('pointerdown', handlePointerDown);
      dom.removeEventListener('pointermove', handlePointerMove);
      dom.removeEventListener('pointerup', handlePointerUp);
      dom.removeEventListener('pointercancel', handlePointerUp);
      dom.removeEventListener('dblclick', handleDblClick);
      dom.removeEventListener('wheel', handleWheel);
      dom.removeEventListener('contextmenu', handleContextMenu);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', clearKeys);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      rainGeo.dispose();
      rainMat.dispose();
      rippleGeo.dispose();
      for (const rp of ripples) rp.mat.dispose();
      snowGeo.dispose();
      snowMat.dispose();
      moteGeo.dispose();
      moteMat.dispose();
      cloudMat.dispose();
      starGeo.dispose();
      starMat.dispose();
      renderer.dispose();
      dom.remove();
    },
  };
}
