// Voxel builders for the Japanese Washitsu study room & sunroom veranda
import * as THREE from './vendor/three.module.js';
import {
  createCalendarTexture,
  createFloorTexture,
  createScreenTexture,
  createShojiTexture,
  createTwinStarArtTexture,
} from './textures.js';

export const FURNITURE_CATALOG = [
  {
    id: 'main_desk',
    label: '日记书桌',
    sub: '「摊开的笔记本与钢笔，记录每天的心情与片段」',
    section: 'diary',
    defaults: { x: 1.12, z: -4.34, rotY: 0, visible: true },
  },
  {
    id: 'bookshelf',
    label: '玻璃书柜',
    sub: '「长期精华记忆、笔记词条与本地资料书架」',
    section: 'books',
    defaults: { x: 1.12, z: -4.69, rotY: 0, visible: true },
  },
  {
    id: 'calendar',
    label: '生活挂历',
    sub: '「今日日程安排、天气历法与重要纪念日」',
    section: 'calendar',
    defaults: { x: 4.10, z: -4.96, rotY: 0, visible: true },
  },
  {
    id: 'projector',
    label: '星空作息',
    sub: '「查看作息与睡眠状态，切换晴昼、傍晚与星空投影」',
    section: 'life',
    defaults: { x: -1.55, z: -4.56, rotY: 0, visible: true },
  },
  {
    id: 'gaming_desk',
    label: '守夜副桌',
    sub: '「守夜日志巡检状态与本地滚动备份清单」',
    section: 'keeper',
    defaults: { x: -4.46, z: -1.56, rotY: 90, visible: true },
  },
  {
    id: 'wardrobe',
    label: '白色衣柜',
    sub: '「收纳日常物件与小屋状态总览」',
    section: 'overview',
    defaults: { x: -4.56, z: -3.82, rotY: 90, visible: true },
  },
  {
    id: 'ergo_chair',
    label: '工学椅',
    sub: '「书桌前的座椅，点开翻阅日记与便签」',
    section: 'diary',
    defaults: { x: 1.12, z: -2.55, rotY: 180, visible: true },
  },
  {
    id: 'chabudai',
    label: '和风矮桌',
    sub: '「桌上的小棋盘与热茶，查看近期生活碎片」',
    section: 'life',
    defaults: { x: 2.35, z: 1.65, rotY: 0, visible: true },
  },
  {
    id: 'futon',
    label: '和室地铺',
    sub: '「柔软的休息角落与小夜灯，联动当前睡眠状态」',
    section: 'life',
    defaults: { x: -1.65, z: 2.85, rotY: 0, visible: true },
  },
  {
    id: 'easel',
    label: '表情相框',
    sub: '「收藏的表情包画廊，置顶常驻排在最前面」',
    section: 'stickers',
    defaults: { x: 3.95, z: 2.65, rotY: -45, visible: true },
  },
  {
    id: 'veranda_plants',
    label: '窗边绿植架',
    sub: '「外廊窗边的几盆绿植，查看小屋总览」',
    section: 'overview',
    defaults: { x: -3.85, z: 3.75, rotY: 0, visible: true },
  },
];

function stdMat(color, {
  roughness = 0.72,
  metalness = 0.05,
  emissive = 0x000000,
  emissiveIntensity = 0,
  transparent = false,
  opacity = 1,
  depthWrite = true,
  map = null,
} = {}) {
  return new THREE.MeshStandardMaterial({
    color,
    roughness,
    metalness,
    emissive,
    emissiveIntensity,
    transparent,
    opacity,
    depthWrite,
    map,
  });
}

function vox(parent, w, h, d, x, y, z, mat, { cast = true, receive = true, rx = 0, ry = 0, rz = 0 } = {}) {
  const geo = new THREE.BoxGeometry(w, h, d);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(x, y, z);
  if (rx) mesh.rotation.x = rx;
  if (ry) mesh.rotation.y = ry;
  if (rz) mesh.rotation.z = rz;
  mesh.castShadow = cast;
  mesh.receiveShadow = receive;
  parent.add(mesh);
  return mesh;
}

function addVoxelTree(parent, x, z, scale = 1, leafTone = 0x7ca776, phase = 0) {
  const g = new THREE.Group();
  g.position.set(x, -0.35, z);
  const trunkMat = stdMat(0x7c5b43, { roughness: 0.9 });
  const leafMain = stdMat(leafTone, { roughness: 0.85 });
  const leafLight = stdMat(0x9ac18a, { roughness: 0.85 });
  const leafDark = stdMat(0x5e885d, { roughness: 0.85 });

  vox(g, 0.36 * scale, 1.8 * scale, 0.36 * scale, 0, 0.9 * scale, 0, trunkMat);
  vox(g, 1.55 * scale, 0.95 * scale, 1.55 * scale, 0, 2.15 * scale, 0, leafDark);
  vox(g, 1.75 * scale, 0.85 * scale, 1.35 * scale, 0.08 * scale, 2.55 * scale, -0.06 * scale, leafMain);
  vox(g, 1.2 * scale, 0.72 * scale, 1.2 * scale, -0.1 * scale, 3.15 * scale, 0.08 * scale, leafLight);
  vox(g, 0.75 * scale, 0.48 * scale, 0.75 * scale, 0.05 * scale, 3.6 * scale, -0.04 * scale, leafMain);
  parent.add(g);
  return { group: g, baseX: x, baseZ: z, phase };
}

/**
 * 构建房间静态建筑外壳（零接缝重叠）、阳光外廊、温暖角落灯具、院外绿树与编辑网格
 */
export function buildRoomShell(scene, initialPalette = 'washitsu') {
  const shellGroup = new THREE.Group();
  scene.add(shellGroup);

  const groundMat = stdMat(0xb8ceb0, { roughness: 0.96, metalness: 0 });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(52, 52), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.36;
  ground.receiveShadow = true;
  shellGroup.add(ground);

  const plinthMat = stdMat(0xcbb08c, { roughness: 0.8 });
  const trimMat = stdMat(0xd4b690, { roughness: 0.7 });
  const wallMat = stdMat(0xf4f1ea, { roughness: 0.88 });
  const darkTrimMat = stdMat(0x2d3545, { roughness: 0.6 });
  const glassMat = stdMat(0xdff0ff, {
    roughness: 0.12,
    metalness: 0.08,
    transparent: true,
    opacity: 0.3,
    depthWrite: false,
  });

  // Main wooden base & veranda base (disjoint along x = -5.30)
  vox(shellGroup, 10.6, 0.35, 10.6, 0, -0.18, 0, plinthMat, { cast: true, receive: true });
  vox(shellGroup, 2.35, 0.35, 5.34, -6.475, -0.18, 2.36, plinthMat, { cast: true, receive: true });

  // Garden stepping stones leading from veranda
  const stoneMat = stdMat(0xdde2e6, { roughness: 0.9 });
  vox(shellGroup, 1.35, 0.12, 0.65, -8.45, -0.29, 2.4, stoneMat);
  vox(shellGroup, 1.15, 0.08, 0.55, -9.9, -0.31, 2.55, stoneMat);
  vox(shellGroup, 1.05, 0.07, 0.55, -11.3, -0.315, 2.3, stoneMat);

  // Main tatami / wood floor
  let floorTex = createFloorTexture(initialPalette);
  const floorMat = stdMat(0xffffff, { roughness: 0.82, metalness: 0.02, map: floorTex });
  const floorMesh = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), floorMat);
  floorMesh.rotation.x = -Math.PI / 2;
  floorMesh.position.y = 0.005;
  floorMesh.receiveShadow = true;
  shellGroup.add(floorMesh);

  // Veranda tatami floor
  const verandaFloorMat = stdMat(0xffffff, { roughness: 0.82, map: createFloorTexture('washitsu') });
  const verandaFloor = new THREE.Mesh(new THREE.PlaneGeometry(2.26, 4.92), verandaFloorMat);
  verandaFloor.rotation.x = -Math.PI / 2;
  verandaFloor.position.set(-6.34, 0.005, 2.36);
  verandaFloor.receiveShadow = true;
  shellGroup.add(verandaFloor);

  // Soft woven living-corner rug beneath the chabudai (cleanly above y=0.005 floor)
  vox(shellGroup, 3.1, 0.012, 2.55, 2.25, 0.012, 1.85, stdMat(0xdce3ec, { roughness: 0.92 }));
  vox(shellGroup, 2.86, 0.008, 2.31, 2.25, 0.022, 1.85, stdMat(0xf3eee4, { roughness: 0.94 }));

  // Cozy indoor slippers near the shoji doorway
  const slipperMat = stdMat(0xd6c3b0, { roughness: 0.85 });
  const slipperSole = stdMat(0x524943, { roughness: 0.9 });
  vox(shellGroup, 0.24, 0.025, 0.12, -4.44, 0.018, 1.68, slipperSole);
  vox(shellGroup, 0.14, 0.035, 0.12, -4.49, 0.048, 1.68, slipperMat);
  vox(shellGroup, 0.24, 0.025, 0.12, -4.38, 0.018, 1.86, slipperSole, { ry: 0.12 });
  vox(shellGroup, 0.14, 0.035, 0.12, -4.43, 0.048, 1.86, slipperMat, { ry: 0.12 });

  // Back-north wall: x in [-5.22, +5.16], z in [-5.22, -5.00]
  vox(shellGroup, 10.38, 4.2, 0.22, -0.03, 2.1, -5.11, wallMat);
  vox(shellGroup, 10.42, 0.14, 0.26, -0.03, 4.27, -5.11, trimMat);
  // North baseboard (starts at x = -4.96 so corner never overlaps west baseboard)
  vox(shellGroup, 9.96, 0.14, 0.04, 0.02, 0.075, -4.98, trimMat);
  vox(shellGroup, 0.04, 0.14, 0.04, -4.98, 0.075, -4.98, trimMat);

  // Left-west wall north segment: x in [-5.22, -5.00], z in [-5.00, -0.26] (zero corner overlap)
  vox(shellGroup, 0.22, 4.2, 4.74, -5.11, 2.1, -2.63, wallMat);
  vox(shellGroup, 0.26, 0.14, 4.72, -5.11, 4.27, -2.62, trimMat);
  vox(shellGroup, 0.04, 0.14, 4.62, -4.98, 0.075, -2.65, trimMat);

  // Air conditioner on west wall (raised & shifted slightly south so it clears wardrobe & top boxes)
  const acMat = stdMat(0xf8f9fb, { roughness: 0.4 });
  vox(shellGroup, 0.34, 0.56, 1.95, -4.83, 3.56, -1.72, acMat);
  vox(shellGroup, 0.02, 0.07, 1.66, -4.65, 3.33, -1.72, darkTrimMat);
  const acLed = stdMat(0x88b4ff, { emissive: 0x6299ff, emissiveIntensity: 0.9 });
  vox(shellGroup, 0.015, 0.06, 0.16, -4.65, 3.53, -1.08, acLed, { cast: false });

  // Floating warm oak wall shelf above west side desk (x = -5.00 flush)
  vox(shellGroup, 0.32, 0.05, 1.48, -4.84, 2.26, -1.56, trimMat);
  vox(shellGroup, 0.24, 0.09, 0.04, -4.88, 2.19, -2.06, darkTrimMat);
  vox(shellGroup, 0.24, 0.09, 0.04, -4.88, 2.19, -1.06, darkTrimMat);
  // Shelf trinkets: pocket books, tiny frame & potted succulent
  vox(shellGroup, 0.18, 0.24, 0.06, -4.84, 2.405, -2.14, stdMat(0x557592));
  vox(shellGroup, 0.18, 0.21, 0.05, -4.84, 2.39, -2.07, stdMat(0xc86b54));
  vox(shellGroup, 0.18, 0.23, 0.055, -4.84, 2.40, -2.01, stdMat(0xe8e2d5));
  vox(shellGroup, 0.05, 0.24, 0.2, -4.92, 2.405, -1.56, trimMat);
  vox(shellGroup, 0.02, 0.18, 0.14, -4.89, 2.405, -1.56, stdMat(0xfbf9f4));
  vox(shellGroup, 0.14, 0.12, 0.14, -4.82, 2.345, -1.16, stdMat(0xe5a283));
  vox(shellGroup, 0.16, 0.12, 0.16, -4.82, 2.445, -1.16, stdMat(0x76a874));

  // Shoji doorway frame between main room and veranda (z in [-0.26, +5.00])
  vox(shellGroup, 0.22, 0.48, 5.26, -5.11, 3.96, 2.37, wallMat);
  vox(shellGroup, 0.26, 0.14, 5.28, -5.11, 4.27, 2.38, trimMat);
  vox(shellGroup, 0.2, 3.52, 0.14, -5.09, 1.85, -0.19, trimMat);
  vox(shellGroup, 0.2, 3.52, 0.14, -5.09, 1.85, 4.93, trimMat);
  vox(shellGroup, 0.2, 0.11, 5.26, -5.09, 3.665, 2.37, trimMat);
  vox(shellGroup, 0.2, 0.09, 5.26, -5.09, 0.045, 2.37, trimMat);

  // Two shoji sliding doors (one closed at z=0.82, one slid open to reveal the sunlit veranda)
  const shojiTex = createShojiTexture(false);
  const shojiMat = stdMat(0xffffff, {
    roughness: 0.65,
    map: shojiTex,
    emissive: 0xffdfad,
    emissiveIntensity: 0.05,
    transparent: true,
    opacity: 0.94,
  });
  vox(shellGroup, 0.06, 3.5, 1.86, -5.13, 1.85, 0.82, shojiMat);
  vox(shellGroup, 0.06, 3.5, 1.86, -5.05, 1.85, 1.54, shojiMat);

  // Veranda low outer ledge + pillars + disjoint glass panes
  vox(shellGroup, 0.18, 0.65, 5.18, -7.46, 0.325, 2.37, wallMat);
  vox(shellGroup, 2.26, 0.65, 0.18, -6.24, 0.325, 4.87, wallMat);
  vox(shellGroup, 2.26, 0.65, 0.18, -6.24, 0.325, -0.19, wallMat);

  // Veranda window pillars (strictly between y=0.65 ledge and y=3.56 header)
  const verandaZPillars = [-0.19, 1.44, 3.12, 4.87];
  for (const zPos of verandaZPillars) {
    vox(shellGroup, 0.14, 2.91, 0.14, -7.46, 2.105, zPos, trimMat);
  }
  vox(shellGroup, 0.14, 2.91, 0.14, -6.24, 2.105, 4.87, trimMat);
  vox(shellGroup, 0.18, 0.18, 5.2, -7.46, 3.65, 2.34, trimMat);
  vox(shellGroup, 2.38, 0.18, 0.18, -6.24, 3.65, 4.87, trimMat);
  vox(shellGroup, 2.38, 0.18, 0.18, -6.24, 3.65, -0.19, trimMat);

  // Soft linen top valance inside veranda bay window
  vox(shellGroup, 0.06, 0.24, 4.84, -7.33, 3.44, 2.34, stdMat(0xf4efe6, { roughness: 0.9 }));

  // Disjoint glass bay panes (strictly inset between pillars, zero overlap)
  for (let i = 0; i < verandaZPillars.length - 1; i++) {
    const zA = verandaZPillars[i] + 0.08;
    const zB = verandaZPillars[i + 1] - 0.08;
    vox(shellGroup, 0.03, 2.88, zB - zA, -7.46, 2.1, (zA + zB) / 2, glassMat, { cast: false, receive: false });
  }
  vox(shellGroup, 1.06, 2.88, 0.03, -6.85, 2.1, 4.87, glassMat, { cast: false, receive: false });
  vox(shellGroup, 1.06, 2.88, 0.03, -5.63, 2.1, 4.87, glassMat, { cast: false, receive: false });

  // Veranda low sliding storage cabinet + watering can + woven basket
  const cabMat = stdMat(0xf1f3f5, { roughness: 0.55 });
  vox(shellGroup, 1.52, 0.72, 0.68, -6.48, 0.36, 4.35, cabMat);
  vox(shellGroup, 1.56, 0.06, 0.72, -6.48, 0.75, 4.35, trimMat);
  vox(shellGroup, 0.08, 0.08, 0.03, -6.82, 0.38, 3.99, darkTrimMat);
  vox(shellGroup, 0.08, 0.08, 0.03, -6.14, 0.38, 3.99, darkTrimMat);
  // Small green watering can on veranda cabinet
  vox(shellGroup, 0.18, 0.2, 0.18, -6.88, 0.88, 4.32, stdMat(0x7ca68c, { roughness: 0.55 }));
  vox(shellGroup, 0.16, 0.04, 0.04, -6.73, 0.91, 4.32, stdMat(0x7ca68c), { rz: 0.45 });
  // Woven storage basket beside cabinet
  vox(shellGroup, 0.38, 0.3, 0.38, -7.08, 0.15, 3.45, stdMat(0xd2b38a, { roughness: 0.9 }));

  // Japanese wooden floor lantern (和风小地灯) on veranda corner
  const lanternGroup = new THREE.Group();
  lanternGroup.position.set(-5.58, 0, 4.24);
  const lanternPaperMat = stdMat(0xfff1cf, {
    roughness: 0.6,
    emissive: 0xffc66b,
    emissiveIntensity: 0.75,
  });
  vox(lanternGroup, 0.42, 0.06, 0.42, 0, 0.03, 0, trimMat);
  vox(lanternGroup, 0.34, 0.52, 0.34, 0, 0.32, 0, lanternPaperMat);
  vox(lanternGroup, 0.4, 0.05, 0.4, 0, 0.605, 0, trimMat);
  for (const [cx, cz] of [[-0.17, -0.17], [0.17, -0.17], [-0.17, 0.17], [0.17, 0.17]]) {
    vox(lanternGroup, 0.04, 0.52, 0.04, cx, 0.32, cz, trimMat);
  }
  shellGroup.add(lanternGroup);

  // Warm standing floor lamp in east corner (adds cozy home atmosphere)
  const floorLampShadeMat = stdMat(0xfdf2dc, {
    roughness: 0.7,
    emissive: 0xffce84,
    emissiveIntensity: 0.45,
  });
  vox(shellGroup, 0.44, 0.05, 0.44, 4.42, 0.03, -0.35, darkTrimMat);
  vox(shellGroup, 0.06, 2.05, 0.06, 4.42, 1.08, -0.35, trimMat);
  vox(shellGroup, 0.46, 0.48, 0.46, 4.42, 2.16, -0.35, floorLampShadeMat);
  vox(shellGroup, 0.48, 0.04, 0.48, 4.42, 2.42, -0.35, trimMat);

  // Cute garden voxel trees & shrubs outside veranda and behind north wall
  const trees = [
    addVoxelTree(shellGroup, -10.5, -2.5, 1.15, 0x7da976, 0.2),
    addVoxelTree(shellGroup, -9.8, 5.9, 0.95, 0x8cb884, 1.4),
    addVoxelTree(shellGroup, -7.8, -7.9, 1.25, 0x739c6d, 2.5),
    addVoxelTree(shellGroup, 7.6, -7.2, 1.05, 0x86b27d, 3.6),
    addVoxelTree(shellGroup, 8.2, 4.6, 0.9, 0x90ba87, 4.8),
  ];

  const shrubMat = stdMat(0x88b07b, { roughness: 0.9 });
  vox(shellGroup, 0.8, 0.42, 0.7, -8.5, -0.14, 0.4, shrubMat);
  vox(shellGroup, 0.65, 0.36, 0.65, -8.3, -0.18, 4.1, shrubMat);
  vox(shellGroup, 0.9, 0.44, 0.75, 6.2, -0.14, -3.5, shrubMat);

  // Editing grid overlay (only visible in layout mode)
  const gridHelper = new THREE.GridHelper(10, 20, 0x627cd6, 0x8ea3cf);
  gridHelper.position.set(0, 0.025, 0);
  gridHelper.visible = false;
  gridHelper.material.transparent = true;
  gridHelper.material.opacity = 0.45;
  shellGroup.add(gridHelper);

  return {
    shellGroup,
    groundMat,
    wallMat,
    shojiMat,
    lanternPaperMat,
    floorLampShadeMat,
    trees,
    gridHelper,
    setPalette(palette) {
      const nextTex = createFloorTexture(palette);
      floorMat.map = nextTex;
      floorMat.needsUpdate = true;
      if (floorTex) floorTex.dispose();
      floorTex = nextTex;

      if (palette === 'glimmer') {
        wallMat.color.setHex(0xe8edf6);
      } else if (palette === 'warmwood') {
        wallMat.color.setHex(0xf7efe4);
      } else {
        wallMat.color.setHex(0xf4f1ea);
      }
    },
  };
}

/**
 * 构建 11 件可点击/可移动的体素家具（贴墙、零闪烁、富生活细节）
 */
export function buildFurnitureSet(scene, dayKey = '') {
  const groups = new Map();
  const pickMeshes = [];
  const dynamicRefs = {
    imacScreenMat: null,
    laptopScreenMat: null,
    gamingScreenMat: null,
    tabletScreenMat: null,
    projectorCone: null,
    projectorLensMat: null,
    lampGlowMat: null,
    deskLampMat: null,
    calendarMat: null,
    easelArtMat: null,
    nightlightMat: null,
  };

  function makeItemRoot(def) {
    const g = new THREE.Group();
    g.name = def.id;
    g.userData.itemId = def.id;
    g.position.set(def.defaults.x, 0, def.defaults.z);
    g.rotation.y = THREE.MathUtils.degToRad(def.defaults.rotY);
    scene.add(g);
    groups.set(def.id, g);
    return g;
  }

  function registerPickables(itemId, root) {
    root.traverse((obj) => {
      if (obj.isMesh && !obj.userData.noPick) {
        obj.userData.itemId = itemId;
        pickMeshes.push(obj);
      }
    });
  }

  // 1. main_desk: 蓝银桌面一体机 + 双笔记本 + 平板 + 日记本 + 钢笔/水杯/小绿植/台灯
  {
    const g = makeItemRoot(FURNITURE_CATALOG[0]);
    const creamDesk = stdMat(0xf5efe6, { roughness: 0.6 });
    const whiteMetal = stdMat(0xeef2f7, { roughness: 0.45, metalness: 0.15 });
    const silverMat = stdMat(0xcfd8e3, { roughness: 0.35, metalness: 0.4 });
    const darkMat = stdMat(0x272e3c, { roughness: 0.55 });
    const blueAluminum = stdMat(0xa4bcd4, { roughness: 0.38, metalness: 0.35 });

    // Desk pedestals & tabletop (back edge z_local = -0.60 -> z_world = -4.94 flush to baseboard)
    vox(g, 0.85, 0.96, 1.1, -1.35, 0.48, 0, creamDesk);
    vox(g, 0.85, 0.96, 1.1, 1.35, 0.48, 0, creamDesk);
    vox(g, 3.7, 0.08, 1.2, 0, 1.0, 0, creamDesk);
    // Cleanly offset drawer fronts + metallic pulls (zero overlap)
    vox(g, 0.74, 0.24, 0.03, -1.35, 0.78, 0.568, whiteMetal);
    vox(g, 0.74, 0.44, 0.03, -1.35, 0.38, 0.568, whiteMetal);
    vox(g, 0.74, 0.24, 0.03, 1.35, 0.78, 0.568, whiteMetal);
    vox(g, 0.74, 0.44, 0.03, 1.35, 0.38, 0.568, whiteMetal);
    for (const dx of [-1.35, 1.35]) {
      vox(g, 0.18, 0.025, 0.02, dx, 0.78, 0.595, silverMat);
      vox(g, 0.18, 0.025, 0.02, dx, 0.38, 0.595, silverMat);
    }

    // Soft neutral desk mat cleanly resting above y = 1.04
    vox(g, 1.72, 0.008, 0.64, -0.05, 1.045, 0.14, stdMat(0xdfe6ee, { roughness: 0.9 }));

    // Wall power track flush against north wall (z_local = -0.62 -> z_world = -4.96)
    vox(g, 1.5, 0.16, 0.05, 0.85, 1.55, -0.62, darkMat);
    vox(g, 0.14, 0.14, 0.04, 0.55, 1.55, -0.57, whiteMetal);
    vox(g, 0.14, 0.14, 0.04, 1.05, 1.55, -0.57, whiteMetal);

    // Blue-silver iMac (separated upper body & chin, screen cleanly proud at z = -0.188)
    vox(g, 0.32, 0.03, 0.24, -0.15, 1.056, -0.22, silverMat);
    vox(g, 0.1, 0.22, 0.04, -0.15, 1.18, -0.28, silverMat);
    vox(g, 1.08, 0.60, 0.045, -0.15, 1.585, -0.22, blueAluminum);
    vox(g, 1.08, 0.11, 0.045, -0.15, 1.225, -0.22, stdMat(0xb8cee3, { roughness: 0.38, metalness: 0.32 }));
    dynamicRefs.imacScreenMat = stdMat(0xffffff, {
      roughness: 0.25,
      map: createScreenTexture('imac'),
      emissive: 0x7b9ce8,
      emissiveIntensity: 0.45,
    });
    vox(g, 0.98, 0.54, 0.012, -0.15, 1.585, -0.19, dynamicRefs.imacScreenMat, { cast: false });

    // Keyboard, trackpad, mouse
    vox(g, 0.54, 0.025, 0.2, -0.22, 1.062, 0.16, whiteMetal);
    vox(g, 0.22, 0.022, 0.16, 0.22, 1.06, 0.18, whiteMetal);
    vox(g, 0.1, 0.035, 0.15, 0.44, 1.068, 0.22, whiteMetal);

    // Matte-black laptop on right
    vox(g, 0.64, 0.03, 0.44, 0.92, 1.056, 0.06, darkMat, { ry: -0.22 });
    vox(g, 0.64, 0.42, 0.03, 0.88, 1.24, -0.14, darkMat, { ry: -0.22, rx: -0.22 });
    dynamicRefs.laptopScreenMat = stdMat(0xffffff, {
      roughness: 0.25,
      map: createScreenTexture('macbook'),
      emissive: 0x998cff,
      emissiveIntensity: 0.42,
    });
    vox(g, 0.58, 0.36, 0.014, 0.88, 1.24, -0.122, dynamicRefs.laptopScreenMat, { ry: -0.22, rx: -0.22, cast: false });

    // Warm glowing upright tablet
    vox(g, 0.38, 0.03, 0.28, 1.48, 1.056, 0.26, darkMat, { ry: -0.28 });
    dynamicRefs.tabletScreenMat = stdMat(0xffffff, {
      roughness: 0.3,
      map: createScreenTexture('tablet'),
      emissive: 0xffdf9e,
      emissiveIntensity: 0.55,
    });
    vox(g, 0.34, 0.015, 0.24, 1.48, 1.08, 0.26, dynamicRefs.tabletScreenMat, { ry: -0.28, cast: false });

    // Open white diary notebook + 2 silver fountain pens + blue-black ink bottle + sticky notes
    const paperMat = stdMat(0xfefcf6, { roughness: 0.85 });
    vox(g, 0.46, 0.03, 0.34, -0.95, 1.056, 0.2, paperMat, { ry: 0.08 });
    vox(g, 0.02, 0.036, 0.34, -0.95, 1.06, 0.2, stdMat(0xd0c6b5), { ry: 0.08 });
    vox(g, 0.024, 0.024, 0.24, -0.78, 1.084, 0.2, silverMat, { ry: 0.2 });
    vox(g, 0.024, 0.024, 0.24, -0.73, 1.084, 0.21, silverMat, { ry: 0.16 });
    vox(g, 0.11, 0.11, 0.11, -1.25, 1.095, 0.02, stdMat(0x233866, { roughness: 0.25 }));
    vox(g, 0.07, 0.04, 0.07, -1.25, 1.17, 0.02, darkMat);
    vox(g, 0.14, 0.022, 0.14, -0.62, 1.058, 0.38, stdMat(0xf8e5a8, { roughness: 0.85 }), { ry: -0.14 });

    // Red hardcover book, water bottle, ceramic mug on cork coaster, pen cup & mini succulent
    vox(g, 0.32, 0.06, 0.42, -1.46, 1.072, 0.26, stdMat(0xa83b3b));
    vox(g, 0.14, 0.34, 0.14, -1.16, 1.21, -0.28, stdMat(0x8ec3ee, { transparent: true, opacity: 0.72, roughness: 0.2 }));
    vox(g, 0.08, 0.06, 0.08, -1.16, 1.41, -0.28, stdMat(0x2a65b8));
    // Cork coaster + warm mug
    vox(g, 0.16, 0.015, 0.16, 0.48, 1.048, -0.05, stdMat(0xc79f72));
    vox(g, 0.12, 0.14, 0.12, 0.48, 1.125, -0.05, stdMat(0xf8f3eb, { roughness: 0.35 }));
    // Ceramic pen holder + tiny potted plant + compact desk lamp on far left
    vox(g, 0.12, 0.16, 0.12, -1.56, 1.12, -0.22, stdMat(0xe5eaef));
    vox(g, 0.025, 0.12, 0.025, -1.58, 1.24, -0.22, stdMat(0x527499), { rz: 0.15 });
    vox(g, 0.025, 0.13, 0.025, -1.54, 1.24, -0.20, stdMat(0xc86552), { rz: -0.12 });
    vox(g, 0.13, 0.12, 0.13, 1.56, 1.1, -0.34, stdMat(0xf3ece2));
    vox(g, 0.15, 0.12, 0.15, 1.56, 1.22, -0.34, stdMat(0x76aa74));
    vox(g, 0.22, 0.03, 0.22, -1.68, 1.056, -0.42, whiteMetal);
    vox(g, 0.04, 0.46, 0.04, -1.72, 1.29, -0.44, silverMat, { rz: -0.14 });
    dynamicRefs.deskLampMat = stdMat(0xfff4d8, { emissive: 0xffd78c, emissiveIntensity: 0.55 });
    vox(g, 0.24, 0.07, 0.16, -1.58, 1.52, -0.4, dynamicRefs.deskLampMat, { rz: 0.2 });

    registerPickables('main_desk', g);
  }

  // 2. bookshelf: 零闪烁套嵌式黑框玻璃大书柜 + 下格打印机/收纳盒 + 错落书脊
  {
    const g = makeItemRoot(FURNITURE_CATALOG[1]);
    const creamFrame = stdMat(0xf2ece2, { roughness: 0.65 });
    const blackFrame = stdMat(0x252b34, { roughness: 0.45, metalness: 0.25 });
    const shelfGlass = stdMat(0xddebf7, {
      roughness: 0.1,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
    });
    const backBoardMat = stdMat(0xe5dfd6, { roughness: 0.85 });

    // Lower open cubby shelf (backboard strictly inset from outer sides & top/bottom)
    vox(g, 3.7, 0.06, 0.58, 0, 1.93, 0, creamFrame);
    vox(g, 3.7, 0.06, 0.58, 0, 2.55, 0, creamFrame);
    vox(g, 0.06, 0.56, 0.58, -1.82, 2.24, 0, creamFrame);
    vox(g, 0.06, 0.56, 0.58, 1.82, 2.24, 0, creamFrame);
    vox(g, 3.56, 0.55, 0.03, 0, 2.24, -0.265, backBoardMat);
    // Printer + paper ream + 2 woven storage boxes + tiny wood ornament
    vox(g, 0.64, 0.24, 0.42, -1.35, 2.08, 0.04, stdMat(0xf5f6f8, { roughness: 0.45 }));
    vox(g, 0.42, 0.08, 0.3, -0.58, 2.00, 0.05, stdMat(0xfefcf6));
    vox(g, 0.48, 0.3, 0.42, 0.56, 2.11, 0.03, stdMat(0xd5c4a9, { roughness: 0.88 }));
    vox(g, 0.48, 0.3, 0.42, 1.18, 2.11, 0.03, stdMat(0xd5c4a9, { roughness: 0.88 }));
    vox(g, 0.14, 0.18, 0.14, 1.62, 2.05, 0.08, stdMat(0x88b47f));

    // Upper 4-bay black-framed bookcase (strict non-overlapping inset joints)
    vox(g, 3.76, 0.06, 0.60, 0, 2.61, 0, blackFrame); // bottom [2.58..2.64]
    vox(g, 3.76, 0.06, 0.60, 0, 3.93, 0, blackFrame); // top [3.90..3.96]
    vox(g, 0.06, 1.26, 0.60, -1.85, 3.27, 0, blackFrame); // left wall [2.64..3.90]
    vox(g, 0.06, 1.26, 0.60, 1.85, 3.27, 0, blackFrame);  // right wall [2.64..3.90]
    vox(g, 3.63, 1.25, 0.03, 0, 3.27, -0.275, backBoardMat); // strictly inset back panel

    // Middle shelf + split vertical bay dividers (zero intersection overlap)
    vox(g, 3.63, 0.045, 0.50, 0, 3.27, -0.01, stdMat(0xf4f0e8));
    for (const bx of [-0.91, 0, 0.91]) {
      vox(g, 0.05, 0.595, 0.52, bx, 2.945, -0.01, blackFrame);
      vox(g, 0.05, 0.595, 0.52, bx, 3.595, -0.01, blackFrame);
    }

    // 46 colorful voxel books + 2 leaning books + small ceramic vase behind recessed glass
    const spinePalette = [
      0x79939e, 0x8ea3ad, 0x4b6b88, 0xeae5db, 0x3b4958,
      0xa33f3f, 0xd47c55, 0x4f7c66, 0x2f3542, 0xcab99b,
    ];
    let bIdx = 0;
    for (const tierY of [2.89, 3.54]) {
      for (let bay = 0; bay < 4; bay++) {
        const startX = -1.68 + bay * 0.91;
        for (let k = 0; k < 6; k++) {
          if (tierY > 3.4 && bay === 3 && k >= 4) continue; // leave space for vase + leaning book
          const bh = 0.40 + ((bIdx * 7) % 5) * 0.036;
          const bw = 0.092 + ((bIdx * 3) % 2) * 0.02;
          const color = spinePalette[bIdx % spinePalette.length];
          vox(g, bw, bh, 0.34, startX + k * 0.124, tierY - (0.48 - bh) / 2, 0.02, stdMat(color, { roughness: 0.68 }));
          bIdx++;
        }
      }
    }
    vox(g, 0.09, 0.42, 0.32, 1.50, 3.52, 0.02, stdMat(0xd47c55), { rz: 0.24 });
    vox(g, 0.13, 0.22, 0.13, 1.66, 3.41, 0.04, stdMat(0xeae6dc));

    // Recessed glass panes per bay (strictly inside dividers at z=0.27) + slim metallic door pulls
    for (const cx of [-1.365, -0.455, 0.455, 1.365]) {
      vox(g, 0.84, 1.24, 0.012, cx, 3.27, 0.27, shelfGlass, { cast: false, receive: false });
      vox(g, 0.022, 0.22, 0.016, cx + (cx < 0 ? 0.36 : -0.36), 3.18, 0.292, blackFrame, { cast: false });
    }

    registerPickables('bookshelf', g);
  }

  // 3. calendar: 生活挂历 + 双子星纪念挂画 (flush on north wall, cleanly separated from bookshelf)
  {
    const g = makeItemRoot(FURNITURE_CATALOG[2]);
    const frameMat = stdMat(0xcfa97e, { roughness: 0.65 });
    dynamicRefs.calendarMat = stdMat(0xffffff, { roughness: 0.7, map: createCalendarTexture(dayKey) });
    vox(g, 0.84, 1.04, 0.05, -0.42, 2.46, 0, frameMat);
    vox(g, 0.72, 0.92, 0.012, -0.42, 2.46, 0.032, dynamicRefs.calendarMat, { cast: false });

    const artMat = stdMat(0xffffff, { roughness: 0.55, map: createTwinStarArtTexture(), emissive: 0x354b8c, emissiveIntensity: 0.18 });
    vox(g, 0.70, 0.70, 0.05, 0.46, 2.56, 0, frameMat);
    vox(g, 0.58, 0.58, 0.012, 0.46, 2.56, 0.032, artMat, { cast: false });

    registerPickables('calendar', g);
  }

  // 4. projector: 星空投影仪 + 边柜收纳
  {
    const g = makeItemRoot(FURNITURE_CATALOG[3]);
    const whiteCab = stdMat(0xf3f5f8, { roughness: 0.5 });
    const darkBody = stdMat(0x232938, { roughness: 0.35, metalness: 0.3 });

    vox(g, 0.88, 0.86, 0.72, 0, 0.43, 0, whiteCab);
    vox(g, 0.78, 0.34, 0.025, 0, 0.64, 0.375, stdMat(0xe3e7ee));
    vox(g, 0.78, 0.36, 0.025, 0, 0.24, 0.375, stdMat(0xe3e7ee));
    vox(g, 0.92, 0.06, 0.76, 0, 0.89, 0, stdMat(0xd6ba95));

    vox(g, 0.36, 0.1, 0.36, -0.08, 0.97, 0, darkBody);
    vox(g, 0.28, 0.22, 0.28, -0.08, 1.11, 0, darkBody, { rx: -0.18 });
    // Small coaster & clock beside projector
    vox(g, 0.16, 0.12, 0.1, 0.28, 0.98, 0.12, darkBody);
    vox(g, 0.12, 0.07, 0.015, 0.28, 0.98, 0.175, stdMat(0x88b4ff, { emissive: 0x6b9cff, emissiveIntensity: 0.65 }), { cast: false });

    dynamicRefs.projectorLensMat = stdMat(0x88b4ff, {
      roughness: 0.1,
      emissive: 0x7e9cff,
      emissiveIntensity: 1.1,
    });
    vox(g, 0.16, 0.06, 0.16, -0.08, 1.23, 0.03, dynamicRefs.projectorLensMat, { cast: false });

    const coneGeo = new THREE.ConeGeometry(2.8, 3.6, 24, 1, true);
    const coneMat = new THREE.MeshBasicMaterial({
      color: 0x8eaaff,
      transparent: true,
      opacity: 0.08,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const cone = new THREE.Mesh(coneGeo, coneMat);
    cone.position.set(-0.08, 3.0, 0.25);
    cone.rotation.x = Math.PI;
    cone.userData.noPick = true;
    cone.visible = false;
    g.add(cone);
    dynamicRefs.projectorCone = cone;

    registerPickables('projector', g);
  }

  // 5. gaming_desk: 守夜副桌（粉垫 + 游戏本 + 小银本 + 台灯 + 耳机架 + 废纸篓）
  {
    const g = makeItemRoot(FURNITURE_CATALOG[4]);
    const whiteTop = stdMat(0xf5f6f8, { roughness: 0.55 });
    const legMat = stdMat(0xdce1e8, { roughness: 0.4, metalness: 0.2 });
    const pinkPad = stdMat(0xf4c2cf, { roughness: 0.85 });
    const darkLaptop = stdMat(0x1f2532, { roughness: 0.4 });
    const silverLaptop = stdMat(0xdbe1ea, { roughness: 0.35, metalness: 0.35 });

    vox(g, 0.1, 0.94, 0.72, -0.92, 0.47, 0, legMat);
    vox(g, 0.1, 0.94, 0.72, 0.92, 0.47, 0, legMat);
    vox(g, 2.25, 0.07, 0.98, 0, 0.97, 0, whiteTop);
    vox(g, 1.68, 0.012, 0.66, -0.08, 1.012, 0.04, pinkPad);

    // Gaming laptop with glowing cyan keyboard & screen
    vox(g, 0.66, 0.03, 0.46, -0.45, 1.036, 0.06, darkLaptop);
    vox(g, 0.56, 0.01, 0.24, -0.45, 1.057, 0.12, stdMat(0x52c7ff, { emissive: 0x3eb6ff, emissiveIntensity: 0.75 }), { cast: false });
    vox(g, 0.66, 0.44, 0.03, -0.45, 1.24, -0.17, darkLaptop, { rx: -0.2 });
    dynamicRefs.gamingScreenMat = stdMat(0xffffff, {
      roughness: 0.25,
      map: createScreenTexture('gaming'),
      emissive: 0x5aaeff,
      emissiveIntensity: 0.5,
    });
    vox(g, 0.6, 0.38, 0.014, -0.45, 1.24, -0.15, dynamicRefs.gamingScreenMat, { rx: -0.2, cast: false });

    // Compact silver laptop + mouse + mug + headphones stand
    vox(g, 0.5, 0.025, 0.36, 0.34, 1.034, 0.08, silverLaptop, { ry: -0.16 });
    vox(g, 0.5, 0.34, 0.025, 0.31, 1.19, -0.09, silverLaptop, { ry: -0.16, rx: -0.22 });
    vox(g, 0.44, 0.28, 0.012, 0.31, 1.19, -0.072, stdMat(0x283652, { emissive: 0x5c7bd6, emissiveIntensity: 0.4 }), { ry: -0.16, rx: -0.22, cast: false });
    vox(g, 0.09, 0.03, 0.13, 0.66, 1.034, 0.18, silverLaptop);
    vox(g, 0.12, 0.14, 0.12, -0.92, 1.08, 0.28, stdMat(0xfaf5ee));
    vox(g, 0.14, 0.025, 0.14, 0.92, 1.02, 0.24, darkLaptop);
    vox(g, 0.03, 0.32, 0.03, 0.92, 1.18, 0.24, silverLaptop);
    vox(g, 0.16, 0.08, 0.14, 0.92, 1.32, 0.24, pinkPad);

    // Compact wastebasket tucked cleanly under desk beside south leg (clears wardrobe)
    vox(g, 0.28, 0.36, 0.28, -0.68, 0.185, 0.12, stdMat(0xdce1e8));

    // White angled LED desk lamp
    vox(g, 0.18, 0.03, 0.18, 0.78, 1.02, -0.26, whiteTop);
    vox(g, 0.04, 0.44, 0.04, 0.8, 1.24, -0.28, whiteTop, { rz: 0.18 });
    dynamicRefs.lampGlowMat = stdMat(0xfff8e6, { emissive: 0xffe4a8, emissiveIntensity: 0.9 });
    vox(g, 0.34, 0.04, 0.08, 0.66, 1.44, -0.22, dynamicRefs.lampGlowMat, { rz: -0.22 });

    registerPickables('gaming_desk', g);
  }

  // 6. wardrobe: 白色双门衣柜 + 顶层收纳箱 + 矮柜小冰箱与茶水托盘 (贴西墙零重叠)
  {
    const g = makeItemRoot(FURNITURE_CATALOG[5]);
    const whiteCab = stdMat(0xf1f3f5, { roughness: 0.55 });
    const recessMat = stdMat(0xe2e6ec, { roughness: 0.65 });
    const brassMat = stdMat(0xc5a879, { roughness: 0.35, metalness: 0.4 });
    vox(g, 1.32, 2.8, 0.78, -0.38, 1.4, 0, whiteCab);
    // Shaker door panels cleanly proud at z = 0.405 + brass handles at z = 0.425
    vox(g, 0.54, 1.15, 0.02, -0.7, 2.02, 0.405, recessMat);
    vox(g, 0.54, 1.15, 0.02, -0.06, 2.02, 0.405, recessMat);
    vox(g, 0.54, 1.15, 0.02, -0.7, 0.72, 0.405, recessMat);
    vox(g, 0.54, 1.15, 0.02, -0.06, 0.72, 0.405, recessMat);
    vox(g, 0.025, 0.14, 0.02, -0.48, 1.56, 0.425, brassMat);
    vox(g, 0.025, 0.14, 0.02, -0.28, 1.56, 0.425, brassMat);

    // Two linen storage boxes on top of wardrobe
    vox(g, 0.54, 0.32, 0.56, -0.68, 2.96, 0, stdMat(0xe7dfd1));
    vox(g, 0.52, 0.28, 0.54, -0.06, 2.94, 0, stdMat(0xcbd5e2));

    // Mini-fridge / drawer unit beside wardrobe + kettle & tea tray on top
    vox(g, 0.78, 1.36, 0.72, 0.72, 0.68, 0, whiteCab);
    vox(g, 0.68, 0.48, 0.02, 0.72, 1.02, 0.375, recessMat);
    vox(g, 0.68, 0.62, 0.02, 0.72, 0.38, 0.375, recessMat);
    vox(g, 0.14, 0.025, 0.02, 0.72, 1.02, 0.395, brassMat);
    vox(g, 0.56, 0.03, 0.44, 0.72, 1.375, 0, stdMat(0xd3b189));
    vox(g, 0.22, 0.26, 0.22, 0.62, 1.52, -0.04, stdMat(0xeef1f5, { roughness: 0.35 }));
    vox(g, 0.12, 0.18, 0.12, 0.88, 1.48, 0.06, stdMat(0x6d8e77));

    registerPickables('wardrobe', g);
  }

  // 7. ergo_chair: 粉白人体工学椅
  {
    const g = makeItemRoot(FURNITURE_CATALOG[6]);
    const whiteFrame = stdMat(0xf1f3f6, { roughness: 0.45 });
    const pinkMesh = stdMat(0xefc0ca, { roughness: 0.75 });
    const casterMat = stdMat(0x3a414f, { roughness: 0.5 });

    vox(g, 0.74, 0.06, 0.1, 0, 0.09, 0, whiteFrame);
    vox(g, 0.1, 0.06, 0.74, 0, 0.09, 0, whiteFrame);
    for (const [cx, cz] of [[-0.32, 0], [0.32, 0], [0, -0.32], [0, 0.32]]) {
      vox(g, 0.08, 0.07, 0.08, cx, 0.035, cz, casterMat);
    }
    vox(g, 0.1, 0.36, 0.1, 0, 0.28, 0, stdMat(0xcfd5de, { metalness: 0.4 }));
    vox(g, 0.68, 0.11, 0.62, 0, 0.5, 0, whiteFrame);
    vox(g, 0.6, 0.06, 0.54, 0, 0.585, 0.02, pinkMesh);
    vox(g, 0.1, 0.52, 0.08, -0.36, 0.76, 0, whiteFrame);
    vox(g, 0.1, 0.52, 0.08, 0.36, 0.76, 0, whiteFrame);
    vox(g, 0.18, 0.06, 0.36, -0.36, 1.04, 0.04, pinkMesh);
    vox(g, 0.18, 0.06, 0.36, 0.36, 1.04, 0.04, pinkMesh);
    vox(g, 0.62, 0.72, 0.09, 0, 0.96, -0.26, whiteFrame);
    vox(g, 0.52, 0.6, 0.04, 0, 0.96, -0.195, pinkMesh);
    vox(g, 0.36, 0.22, 0.08, 0, 1.44, -0.24, pinkMesh);

    registerPickables('ergo_chair', g);
  }

  // 8. chabudai: 和风矮桌 + 迷你棋盘 + 茶壶点心盘 + 双坐垫
  {
    const g = makeItemRoot(FURNITURE_CATALOG[7]);
    const oakMat = stdMat(0xd5b186, { roughness: 0.65 });
    const darkOak = stdMat(0xb68f64, { roughness: 0.7 });
    const greenFelt = stdMat(0x3f7a5f, { roughness: 0.88 });
    const tileMat = stdMat(0xf8f6ef, { roughness: 0.5 });

    vox(g, 1.56, 0.07, 1.12, 0, 0.38, 0, oakMat);
    for (const [lx, lz] of [[-0.64, -0.44], [0.64, -0.44], [-0.64, 0.44], [0.64, 0.44]]) {
      vox(g, 0.09, 0.34, 0.09, lx, 0.175, lz, darkOak);
    }
    // Mini tabletop board + pieces
    vox(g, 0.68, 0.04, 0.68, -0.34, 0.435, 0, darkOak);
    vox(g, 0.60, 0.015, 0.60, -0.34, 0.464, 0, greenFelt);
    vox(g, 0.36, 0.03, 0.05, -0.34, 0.488, -0.2, tileMat);
    vox(g, 0.36, 0.03, 0.05, -0.34, 0.488, 0.2, tileMat);
    vox(g, 0.05, 0.03, 0.32, -0.54, 0.488, 0, tileMat);
    vox(g, 0.05, 0.03, 0.32, -0.14, 0.488, 0, tileMat);

    // Ceramic tea tray + teapot + 2 teacups + small snack plate
    vox(g, 0.52, 0.025, 0.44, 0.36, 0.428, -0.14, darkOak);
    vox(g, 0.18, 0.16, 0.18, 0.30, 0.52, -0.20, stdMat(0xf7f2e7, { roughness: 0.35 }));
    vox(g, 0.09, 0.04, 0.09, 0.30, 0.62, -0.20, stdMat(0xc9a276));
    vox(g, 0.09, 0.09, 0.09, 0.50, 0.485, -0.22, stdMat(0xdfece8));
    vox(g, 0.09, 0.09, 0.09, 0.50, 0.485, -0.06, stdMat(0xdfece8));
    vox(g, 0.22, 0.025, 0.22, 0.36, 0.428, 0.28, stdMat(0xfbf9f4));
    vox(g, 0.08, 0.05, 0.08, 0.32, 0.465, 0.26, stdMat(0xe5a59b));
    vox(g, 0.08, 0.05, 0.08, 0.41, 0.465, 0.31, stdMat(0xa5c39c));

    // Lavender & sage floor cushions cleanly above rug surface
    vox(g, 0.68, 0.09, 0.68, 0.05, 0.072, 0.98, stdMat(0xc5c4eb, { roughness: 0.9 }));
    vox(g, 0.66, 0.09, 0.66, -0.05, 0.072, -0.94, stdMat(0xbfd4bf, { roughness: 0.9 }));

    registerPickables('chabudai', g);
  }

  // 9. futon: 和室地铺 + 针织盖毯 + 靠枕 + 床边矮托盘（夜灯/纸巾盒/小闹钟）
  {
    const g = makeItemRoot(FURNITURE_CATALOG[8]);
    const mattressMat = stdMat(0xf3efe8, { roughness: 0.88 });
    const quiltMat = stdMat(0xa5b9d9, { roughness: 0.88 });
    const throwMat = stdMat(0xdce6f2, { roughness: 0.9 });
    const pillowMat = stdMat(0xf9e8ef, { roughness: 0.82 });

    vox(g, 1.56, 0.14, 2.25, 0, 0.075, 0, mattressMat);
    vox(g, 1.52, 0.11, 1.48, 0, 0.20, 0.34, quiltMat);
    vox(g, 1.54, 0.07, 0.56, 0, 0.29, 0.72, throwMat);
    // Bolster & ear pillow
    vox(g, 0.64, 0.14, 0.36, 0, 0.215, -0.78, pillowMat);
    vox(g, 0.14, 0.14, 0.12, -0.22, 0.33, -0.82, pillowMat, { rz: 0.25 });
    vox(g, 0.14, 0.14, 0.12, 0.22, 0.33, -0.82, pillowMat, { rz: -0.25 });

    // Bedside low wooden tray with moon nightlight, mini tissue box & alarm clock
    vox(g, 0.52, 0.05, 0.82, -1.08, 0.03, -0.66, stdMat(0xd5b186));
    dynamicRefs.nightlightMat = stdMat(0xfff2cf, { emissive: 0xffd280, emissiveIntensity: 0.75 });
    vox(g, 0.18, 0.18, 0.18, -1.06, 0.145, -0.88, dynamicRefs.nightlightMat);
    vox(g, 0.22, 0.12, 0.14, -1.08, 0.115, -0.58, stdMat(0xf5f2eb));
    vox(g, 0.06, 0.04, 0.08, -1.08, 0.195, -0.58, stdMat(0xffffff));
    vox(g, 0.12, 0.12, 0.08, -1.04, 0.115, -0.36, stdMat(0x88a4c9));

    registerPickables('futon', g);
  }

  // 10. easel: 表情相框画架
  {
    const g = makeItemRoot(FURNITURE_CATALOG[9]);
    const woodMat = stdMat(0xc9a276, { roughness: 0.7 });
    const canvasFrame = stdMat(0xf4efe6, { roughness: 0.6 });
    vox(g, 0.07, 1.42, 0.07, -0.32, 0.715, 0.08, woodMat, { rx: -0.18, rz: -0.12 });
    vox(g, 0.07, 1.42, 0.07, 0.32, 0.715, 0.08, woodMat, { rx: -0.18, rz: 0.12 });
    vox(g, 0.07, 1.38, 0.07, 0, 0.70, -0.28, woodMat, { rx: 0.26 });
    vox(g, 0.88, 0.07, 0.14, 0, 0.68, 0.12, woodMat);

    dynamicRefs.easelArtMat = stdMat(0xffffff, { roughness: 0.55, map: createTwinStarArtTexture() });
    vox(g, 0.78, 0.78, 0.05, 0, 1.12, 0.07, canvasFrame, { rx: -0.18 });
    vox(g, 0.66, 0.66, 0.014, 0, 1.12, 0.105, dynamicRefs.easelArtMat, { rx: -0.18, cast: false });

    registerPickables('easel', g);
  }

  // 11. veranda_plants: 双层窗边绿植架 + 垂蔓 + 小水壶
  {
    const g = makeItemRoot(FURNITURE_CATALOG[10]);
    const standWood = stdMat(0xd1b086, { roughness: 0.72 });
    const potMat = stdMat(0xe59c7b, { roughness: 0.8 });
    const creamPot = stdMat(0xf0ece3, { roughness: 0.75 });
    const leafA = stdMat(0x74a370, { roughness: 0.85 });
    const leafB = stdMat(0x8ec087, { roughness: 0.85 });
    const leafC = stdMat(0x5c8b5e, { roughness: 0.85 });

    vox(g, 1.38, 0.06, 0.48, 0, 0.44, 0, standWood);
    vox(g, 1.24, 0.04, 0.40, 0, 0.16, 0, standWood);
    vox(g, 0.07, 0.44, 0.42, -0.60, 0.22, 0, standWood);
    vox(g, 0.07, 0.44, 0.42, 0.60, 0.22, 0, standWood);

    for (const [px, hOff, pMat] of [[-0.44, 0, potMat], [0, 0.1, creamPot], [0.44, -0.02, potMat]]) {
      vox(g, 0.24, 0.22, 0.24, px, 0.58, 0, pMat);
      vox(g, 0.30, 0.26, 0.30, px, 0.82 + hOff, 0, leafA);
      vox(g, 0.22, 0.22, 0.22, px + 0.04, 1.03 + hOff, -0.03, leafB);
      vox(g, 0.14, 0.14, 0.14, px - 0.08, 0.96 + hOff, 0.08, leafC);
    }
    // Trailing ivy vine hanging off the left shelf corner & ceramic pot on lower tier
    vox(g, 0.12, 0.26, 0.12, -0.56, 0.50, 0.24, leafB);
    vox(g, 0.18, 0.18, 0.18, -0.34, 0.27, 0, creamPot);
    vox(g, 0.22, 0.16, 0.22, 0.32, 0.26, 0, potMat);

    registerPickables('veranda_plants', g);
  }

  return {
    groups,
    pickMeshes,
    dynamicRefs,
    setCalendarDay(nextDayKey, certSinceDate = '') {
      if (!dynamicRefs.calendarMat) return;
      const old = dynamicRefs.calendarMat.map;
      dynamicRefs.calendarMat.map = createCalendarTexture(nextDayKey, certSinceDate);
      dynamicRefs.calendarMat.needsUpdate = true;
      if (old) old.dispose();
    },
    setEaselImage(dataUrl) {
      if (!dynamicRefs.easelArtMat || !dataUrl) return;
      const img = new Image();
      img.onload = () => {
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.needsUpdate = true;
        const old = dynamicRefs.easelArtMat.map;
        dynamicRefs.easelArtMat.map = tex;
        dynamicRefs.easelArtMat.needsUpdate = true;
        if (old) old.dispose();
      };
      img.src = dataUrl;
    },
  };
}
