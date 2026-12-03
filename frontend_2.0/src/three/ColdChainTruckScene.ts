import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  createAsphaltTexture,
  createBillboardTexture,
  createBuildingFacadeTexture,
  createCabLogisticsBadgeTexture,
  createContactShadowTexture,
  createContainerWallTexture,
  createDynamicGantryTexture,
  createFlyoverParapetTexture,
  createGatewayScreenTexture,
  createJunctionSignTexture,
  createMetroStopSignTexture,
  createPharmaCrateTexture,
  createSkyGradientTexture,
  createStreetViewReticleTexture,
  createWoodCrateTexture,
} from './proceduralTextures';
import {
  normalizeCameraAzimuthDeg,
  normalizeHeadingDeg,
  type StreetViewSyncContext,
} from '../utils/mapHelpers';
import {
  computeFlyoverVehiclePose,
  HERO_DEFAULT_LANE_Z,
  resolveInitialTrafficSpacing,
  stepTrafficVehicles,
  type TrafficAgentState,
} from '../utils/trafficPhysics';
export type DoorState = 'open' | 'closed' | 'open_authorized' | 'closed_sealed';
export type TemperatureBand = 'optimal' | 'warning' | 'above_critical' | 'below_critical';
export type TrafficDensity = 'low' | 'moderate' | 'heavy';

export type CameraPresetId = 'overview' | 'node' | 'cabin' | 'doors' | 'street360';

export interface SceneVisualState {
  callsign: string;
  accentHex: number;
  temperatureC: number;
  tempBand: TemperatureBand;
  doorState: DoorState;
  compressorActive: boolean;
  cutawayEnabled: boolean;
  isAlertActive: boolean;
  isDoorTampered: boolean;
  cameraPreset: CameraPresetId;
  vehicleMoving: boolean;
  speedKmh: number;
  trafficDensity: TrafficDensity;
  streetViewContext?: StreetViewSyncContext | null;
}

export interface SceneCallbacks {
  onDoorClick: () => void;
  onSelectFocus: (preset: CameraPresetId) => void;
  onAzimuthChange?: (headingDeg: number) => void;
  onWebGLReady?: (info: { isSoftwareGl: boolean }) => void;
  onWebGLError?: () => void;
}

interface CameraPreset {
  position: THREE.Vector3;
  target: THREE.Vector3;
}

// 3x larger than the prior 5x rig (= 15x unit rig) for bold presence in panoramic view
const TRUCK_SCALE = 15;
const HERO_WHEEL_WORLD_RADIUS = 0.48 * TRUCK_SCALE; // 7.2 units
// Unified panoramic corridor loop containing flyover, metro stop, and 4/3/2-way signal junctions
const ROAD_LOOP_SPAN = 2700;
const ROAD_HALF_SPAN = ROAD_LOOP_SPAN / 2;
const FLYOVER_INIT_X = -40;
const JUNCTION_4WAY_X = -620;
const JUNCTION_3WAY_X = -1040;
const JUNCTION_2WAY_X = 560;
const METRO_STOP_X = -340;

const CAMERA_PRESETS: Record<CameraPresetId, CameraPreset> = {
  overview: {
    position: new THREE.Vector3(212, 96, 224),
    target: new THREE.Vector3(-58, 30, 52),
  },
  node: {
    position: new THREE.Vector3(27, 36, 162),
    target: new THREE.Vector3(13.5, 30, 90.75),
  },
  cabin: {
    position: new THREE.Vector3(-88, 37, 142),
    target: new THREE.Vector3(-42, 31, 94),
  },
  doors: {
    position: new THREE.Vector3(132, 39, 156),
    target: new THREE.Vector3(61.5, 24, 96),
  },
  street360: {
    position: new THREE.Vector3(-130, 28, 172),
    target: new THREE.Vector3(-8, 26, 96),
  },
};

interface TrafficVehicleRuntime {
  group: THREE.Group;
  wheels: THREE.Group[];
  brakeLightMat: THREE.MeshStandardMaterial;
  wheelRadius: number;
  agent: TrafficAgentState;
}

interface JunctionSignalRuntime {
  group: THREE.Group;
  kind: '4way' | '3way' | '2way';
  phaseOffset: number;
  mainRedMats: THREE.MeshStandardMaterial[];
  mainAmberMats: THREE.MeshStandardMaterial[];
  mainGreenMats: THREE.MeshStandardMaterial[];
  crossRedMats: THREE.MeshStandardMaterial[];
  crossAmberMats: THREE.MeshStandardMaterial[];
  crossGreenMats: THREE.MeshStandardMaterial[];
  crossCars: Array<{
    group: THREE.Group;
    z: number;
    dir: -1 | 1;
    speed: number;
    minZ: number;
    maxZ: number;
  }>;
}

// Reusable scratch math objects (zero GC in render loop)
const _scratchVec = new THREE.Vector3();
const _scratchColor = new THREE.Color();
const _normalLinkColor = new THREE.Color(0x0ea5e9);
const _warnLinkColor = new THREE.Color(0xf59e0b);
const _alertLinkColor = new THREE.Color(0xef4444);
const _emeraldLed = new THREE.Color(0x10b981);
const _iceBlueGlow = new THREE.Color(0xbae6fd);
const _freezeBlueGlow = new THREE.Color(0x38bdf8);
const _heatRedGlow = new THREE.Color(0xf87171);

function detectSoftwareGl(): boolean {
  try {
    const probeCanvas = document.createElement('canvas');
    const gl = probeCanvas.getContext('webgl2');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) || '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

export class ColdChainTruckScene {
  private container: HTMLElement;
  private callbacks: SceneCallbacks;
  private renderer!: THREE.WebGLRenderer;
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private controls!: OrbitControls;
  private isSoftwareGl = false;

  private frameId = 0;
  private disposed = false;
  private isPaused = false;
  private lastTickMs = 0;
  private elapsedSec = 0;
  private frameCount = 0;
  private fpsTimer = 0;
  private isQualitySteppedDown = false;

  private visualState: SceneVisualState;
  private cameraTransitionActive = false;
  private targetCamPos = new THREE.Vector3().copy(CAMERA_PRESETS.overview.position);
  private targetLookAt = new THREE.Vector3().copy(CAMERA_PRESETS.overview.target);

  // Hero 3x/15x Truck references
  private truckGroup!: THREE.Group;
  private cabAccentMat!: THREE.MeshStandardMaterial;
  private heroWheels: THREE.Group[] = [];
  private leftDoorPivot!: THREE.Group;
  private rightDoorPivot!: THREE.Group;
  private currentDoorAngle = 0;

  private cutawayWallMesh!: THREE.Mesh;
  private cutawayGlassMesh!: THREE.Mesh;
  private coolingFanGroup!: THREE.Group;
  private cargoInteriorLight!: THREE.PointLight;
  private cargoThermalOverlayMat!: THREE.MeshBasicMaterial;

  private nodeLedMat!: THREE.MeshStandardMaterial;
  private nodeHaloMat!: THREE.MeshBasicMaterial;
  private gatewayBeaconMat!: THREE.MeshStandardMaterial;
  private doorSensorLedMat!: THREE.MeshStandardMaterial;
  private gatewayScreen!: ReturnType<typeof createGatewayScreenTexture>;
  private lastDrawnTemp = NaN;
  private lastDrawnCritical = false;
  private lastDrawnTampered = false;
  private lastDrawnCallsign = '';

  private rfCurve!: THREE.CatmullRomCurve3;
  private rfTubeMat!: THREE.MeshStandardMaterial;
  private rfPulseMeshes: THREE.Mesh[] = [];
  private rfPulseMat!: THREE.MeshBasicMaterial;

  // Moving Hyderabad expressway, buildings, flyovers, tunnel, metro, accidents, police & traffic
  private asphaltTex!: THREE.CanvasTexture;
  private dynamicGantry: ReturnType<typeof createDynamicGantryTexture> | null = null;
  private lastGantryStreet = '';
  private streetViewReticleGroup: THREE.Group | null = null;
  private streetViewChevronMats: THREE.MeshBasicMaterial[] = [];
  private lastEmittedAzimuth = -1;
  private lastSyncedSvHeading: number | null = null;
  private scrollingProps: THREE.Object3D[] = [];
  private flyoverGroupRef: THREE.Group | null = null;
  private clouds: Array<{ group: THREE.Group; speed: number }> = [];
  private metroTrainGroup: THREE.Group | null = null;
  private metroTrainX = -210;
  private flyoverVehicles: Array<{
    group: THREE.Group;
    wheels: THREE.Group[];
    wheelRadius: number;
    x: number;
    direction: -1 | 1;
    speedKmh: number;
  }> = [];
  private junctionSignals: JunctionSignalRuntime[] = [];
  private trafficVehicles: TrafficVehicleRuntime[] = [];
  private trafficAgents: TrafficAgentState[] = [];
  private lastDensityTier = -1;
  private policeRedMats: THREE.MeshStandardMaterial[] = [];
  private policeBlueMats: THREE.MeshStandardMaterial[] = [];
  private hazardLightMats: THREE.MeshStandardMaterial[] = [];

  // Shared traffic vehicle materials
  private sharedTireMat!: THREE.MeshStandardMaterial;
  private sharedRimMat!: THREE.MeshStandardMaterial;
  private sharedCabinGlassMat!: THREE.MeshStandardMaterial;
  private sharedHeadLightMat!: THREE.MeshStandardMaterial;

  // Raycasting
  private raycaster = new THREE.Raycaster();
  private pointerVec = new THREE.Vector2();
  private interactables: THREE.Object3D[] = [];
  private pointerDownPos = { x: 0, y: 0 };

  // Disposable asset tracking
  private geometries: THREE.BufferGeometry[] = [];
  private materials: THREE.Material[] = [];
  private textures: THREE.Texture[] = [];
  private resizeObserver: ResizeObserver | null = null;

  constructor(
    container: HTMLElement,
    initialState: SceneVisualState,
    callbacks: SceneCallbacks
  ) {
    this.container = container;
    this.visualState = { ...initialState };
    this.callbacks = callbacks;
    this.init();
  }

  private trackGeo<T extends THREE.BufferGeometry>(geo: T): T {
    this.geometries.push(geo);
    return geo;
  }

  private trackMat<T extends THREE.Material>(mat: T): T {
    this.materials.push(mat);
    return mat;
  }

  private trackTex<T extends THREE.Texture>(tex: T): T {
    this.textures.push(tex);
    return tex;
  }

  private init(): void {
    this.isSoftwareGl = detectSoftwareGl();

    try {
      this.renderer = new THREE.WebGLRenderer({
        antialias: !this.isSoftwareGl,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: true,
      });
    } catch {
      this.callbacks.onWebGLError?.();
      return;
    }

    const width = Math.max(this.container.clientWidth, 260);
    const height = Math.max(this.container.clientHeight, 240);

    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.setPixelRatio(
      this.isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, (typeof navigator !== "undefined" && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)) ? 1.5 : 2.0)
    );
    this.renderer.setSize(width, height);
    this.renderer.shadowMap.enabled = !this.isSoftwareGl;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.renderer.domElement.setAttribute('data-testid', 'coldchain-canvas');
    this.renderer.domElement.setAttribute('role', 'img');
    this.renderer.domElement.setAttribute('aria-label', `TracX 3D Digital Twin - ${this.visualState.callsign}`);
    this.renderer.domElement.style.touchAction = 'none';

    this.container.appendChild(this.renderer.domElement);


    this.scene = new THREE.Scene();
    const skyColor = 0xbae6fd;
    this.scene.background = new THREE.Color(skyColor);
    this.scene.fog = new THREE.Fog(skyColor, 680, 2150);

    const pmremGenerator = new THREE.PMREMGenerator(this.renderer);
    const roomEnv = new RoomEnvironment();
    this.scene.environment = pmremGenerator.fromScene(roomEnv, 0.04).texture;
    roomEnv.dispose();
    pmremGenerator.dispose();

    this.camera = new THREE.PerspectiveCamera(48, width / height, 1.5, 3200);
    this.camera.position.copy(CAMERA_PRESETS.overview.position);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = !this.isSoftwareGl;
    this.controls.dampingFactor = 0.07;
    this.controls.target.copy(CAMERA_PRESETS.overview.target);
    this.controls.minDistance = 40;
    this.controls.maxDistance = 680;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.04;
    this.controls.minPolarAngle = 0.12;
    this.controls.autoRotate = this.visualState.cameraPreset === 'street360';
    this.controls.autoRotateSpeed = 0.9;
    this.controls.update();

    this.controls.addEventListener('start', () => {
      this.cameraTransitionActive = false;
      this.controls.autoRotate = false;
    });

    this.initSharedTrafficMaterials();
    this.setupLighting();
    this.buildSkyAndHorizon();
    this.buildHyderabadEnvironment();
    this.buildRoadJunctions();
    this.buildMetroCorridor();
    this.buildFlyoversAndTunnel();
    this.buildTruck();
    this.buildStreetViewNavigationReticle();
    this.buildTrafficFleet();
    this.buildAccidentsAndPoliceCheckposts();
    this.applyVisualStateToScene(0);

    if (!this.isSoftwareGl) {
      this.renderer.compile(this.scene, this.camera);
    }

    this.bindEvents();
    this.callbacks.onWebGLReady?.({ isSoftwareGl: this.isSoftwareGl });
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.lastTickMs = performance.now();
    this.tick();
  }

  private initSharedTrafficMaterials(): void {
    this.sharedTireMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x1e293b,
        roughness: 0.88,
        metalness: 0.05,
      })
    );
    this.sharedRimMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xcbd5e1,
        roughness: 0.25,
        metalness: 0.85,
      })
    );
    this.sharedCabinGlassMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x1e293b,
        roughness: 0.14,
        metalness: 0.4,
      })
    );
    this.sharedHeadLightMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfef9c3,
        emissive: 0xfef08a,
        emissiveIntensity: 0.9,
      })
    );
  }

  private setupLighting(): void {
    const hemiLight = new THREE.HemisphereLight(0xe0f2fe, 0x4d7c0f, 1.05);
    hemiLight.position.set(0, 320, 0);
    this.scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xfffbeb, 2.35);
    keyLight.position.set(160, 270, 190);
    keyLight.castShadow = !this.isSoftwareGl;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.camera.near = 20;
    keyLight.shadow.camera.far = 780;
    keyLight.shadow.camera.left = -240;
    keyLight.shadow.camera.right = 240;
    keyLight.shadow.camera.top = 200;
    keyLight.shadow.camera.bottom = -200;
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.02;
    this.scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x7dd3fc, 0.95);
    rimLight.position.set(-180, 130, -160);
    this.scene.add(rimLight);
  }

  private buildSkyAndHorizon(): void {
    // Rich azure sky dome + golden sunlit horizon glow
    const skyTex = this.trackTex(createSkyGradientTexture());
    const skyDomeGeo = this.trackGeo(new THREE.SphereGeometry(2300, 28, 18));
    const skyDomeMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        map: skyTex,
        side: THREE.BackSide,
        fog: false,
        depthWrite: false,
      })
    );
    const skyDome = new THREE.Mesh(skyDomeGeo, skyDomeMat);
    this.scene.add(skyDome);

    // Radiant Sun + outer corona halo
    const sunGeo = this.trackGeo(new THREE.SphereGeometry(62, 18, 14));
    const sunMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: 0xfef9c3, fog: false })
    );
    const sun = new THREE.Mesh(sunGeo, sunMat);
    sun.position.set(-880, 420, -680);
    this.scene.add(sun);

    const haloGeo = this.trackGeo(new THREE.SphereGeometry(110, 16, 12));
    const haloMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xfde68a,
        transparent: true,
        opacity: 0.25,
        fog: false,
      })
    );
    const halo = new THREE.Mesh(haloGeo, haloMat);
    halo.position.copy(sun.position);
    this.scene.add(halo);

    // Drifting multi-puff clouds across sky
    const cloudMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        emissive: 0xe0f2fe,
        emissiveIntensity: 0.35,
        roughness: 0.9,
      })
    );
    const puffGeo = this.trackGeo(new THREE.SphereGeometry(28, 12, 10));
    const cloudCoords: Array<[number, number, number, number]> = [
      [-650, 310, -480, 1.3],
      [-280, 355, -560, 1.1],
      [140, 290, -460, 1.25],
      [560, 330, -520, 1.0],
      [-520, 325, 460, 1.15],
      [40, 345, 510, 1.3],
      [480, 300, 440, 1.1],
      [-860, 285, 160, 1.2],
    ];
    for (let i = 0; i < cloudCoords.length; i++) {
      const [cx, cy, cz, scale] = cloudCoords[i];
      const cg = new THREE.Group();
      cg.position.set(cx, cy, cz);
      cg.scale.setScalar(scale);

      const p1 = new THREE.Mesh(puffGeo, cloudMat);
      const p2 = new THREE.Mesh(puffGeo, cloudMat);
      p2.position.set(24, -4, 4);
      p2.scale.setScalar(0.8);
      const p3 = new THREE.Mesh(puffGeo, cloudMat);
      p3.position.set(-22, -5, -4);
      p3.scale.setScalar(0.75);
      cg.add(p1, p2, p3);
      this.scene.add(cg);
      this.clouds.push({ group: cg, speed: 6 + (i % 3) * 3 });
    }

    // Distant Deccan plateau hills flanking far skyline
    const hillMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x3f6212,
        roughness: 0.92,
        metalness: 0.02,
      })
    );
    const hillGeo = this.trackGeo(new THREE.ConeGeometry(210, 165, 8));
    for (let i = 0; i < 14; i++) {
      const hx = -1100 + i * 170;
      const zSide = i % 2 === 0 ? -740 : 740;
      const hill = new THREE.Mesh(hillGeo, hillMat);
      hill.position.set(hx, 65, zSide + (i % 3) * 45);
      hill.scale.set(1.4 + (i % 3) * 0.25, 0.85 + (i % 4) * 0.22, 1.1);
      this.scene.add(hill);
    }
  }

  private buildHyderabadEnvironment(): void {
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    this.asphaltTex = this.trackTex(createAsphaltTexture(maxAniso));
    this.asphaltTex.repeat.set(58, 8);

    // Lush landscaped Hyderabad valley ground
    const landscapeGeo = this.trackGeo(new THREE.PlaneGeometry(4200, 4200));
    const landscapeMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x65a30d,
        roughness: 0.94,
        metalness: 0.02,
      })
    );
    const landscape = new THREE.Mesh(landscapeGeo, landscapeMat);
    landscape.rotation.x = -Math.PI / 2;
    landscape.position.y = -0.18;
    landscape.receiveShadow = true;
    this.scene.add(landscape);

    // Sidewalk & concrete boulevard aprons on BOTH sides (y=-0.06 so cross-streets at y=0.02 sit cleanly above)
    const sidewalkGeo = this.trackGeo(new THREE.PlaneGeometry(3800, 224));
    const sidewalkMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x94a3b8,
        roughness: 0.88,
        metalness: 0.04,
      })
    );
    for (const zSide of [-300, 300]) {
      const sw = new THREE.Mesh(sidewalkGeo, sidewalkMat);
      sw.rotation.x = -Math.PI / 2;
      sw.position.set(0, -0.06, zSide);
      sw.receiveShadow = true;
      this.scene.add(sw);
    }

    // Two-Way 6-Lane PVNR / ORR Hyderabad Expressway tarmac deck (376 units wide: z = -188..+188)
    const roadGeo = this.trackGeo(new THREE.PlaneGeometry(3800, 376));
    const roadMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map: this.asphaltTex,
        roughness: 0.86,
        metalness: 0.05,
      })
    );
    const road = new THREE.Mesh(roadGeo, roadMat);
    road.rotation.x = -Math.PI / 2;
    road.position.y = 0;
    road.receiveShadow = true;
    this.scene.add(road);

    const shoulderYellowMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfacc15,
        roughness: 0.65,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      })
    );
    const laneWhiteMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xf8fafc,
        roughness: 0.65,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      })
    );

    const edgeGeo = this.trackGeo(new THREE.PlaneGeometry(3800, 2.2));
    for (const zPos of [-164, 164]) {
      const edge = new THREE.Mesh(edgeGeo, laneWhiteMat);
      edge.rotation.x = -Math.PI / 2;
      edge.position.set(0, 0.05, zPos);
      this.scene.add(edge);
    }
    for (const zPos of [-22, 22]) {
      const medEdge = new THREE.Mesh(edgeGeo, shoulderYellowMat);
      medEdge.rotation.x = -Math.PI / 2;
      medEdge.position.set(0, 0.05, zPos);
      this.scene.add(medEdge);
    }

    // Segmented Central Concrete Median Divider (open at flyover ramp mouths [-480..-320 & +240..+400] and all 3 junctions)
    const barrierMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x94a3b8,
        roughness: 0.85,
        metalness: 0.06,
      })
    );
    const medianIntervals: Array<[number, number]> = [
      [-1350, -1096],
      [-984, -676],
      [-564, -482],
      [-190, 110],
      [402, 515],
      [605, 1350],
    ];
    for (const [x0, x1] of medianIntervals) {
      const len = x1 - x0;
      const seg = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(len, 3.0, 14)), barrierMat);
      seg.position.set((x0 + x1) / 2, 1.45, 0);
      seg.receiveShadow = true;
      this.scene.add(seg);
      this.scrollingProps.push(seg);
    }

    // Segmented Outer Concrete Jersey Barriers (broken cleanly where cross-streets meet at 4-Way -620 & 3-Way -1040)
    const negBarrierIntervals: Array<[number, number]> = [
      [-1350, -1096],
      [-984, -676],
      [-564, 1350],
    ];
    for (const [x0, x1] of negBarrierIntervals) {
      const len = x1 - x0;
      const bar = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(len, 7.5, 4.5)), barrierMat);
      bar.position.set((x0 + x1) / 2, 3.6, -186);
      bar.receiveShadow = true;
      this.scene.add(bar);
      this.scrollingProps.push(bar);
    }

    const posBarrierIntervals: Array<[number, number]> = [
      [-1350, -676],
      [-564, 1350],
    ];
    for (const [x0, x1] of posBarrierIntervals) {
      const len = x1 - x0;
      const bar = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(len, 7.5, 4.5)), barrierMat);
      bar.position.set((x0 + x1) / 2, 3.6, 186);
      bar.receiveShadow = true;
      this.scene.add(bar);
      this.scrollingProps.push(bar);
    }

    // Scrolling dashed lane dividers separating 6 lanes:
    // Oncoming (-144, -96, -48) and Forward (+48, +96 Hero, +144)
    const dashGeo = this.trackGeo(new THREE.PlaneGeometry(24, 1.8));
    const dashCountPerLane = 32;
    const dashStep = ROAD_LOOP_SPAN / dashCountPerLane;
    const dividerZs = [-120, -72, 72, 120];
    const isNearJunction = (x: number, pad: number) =>
      Math.abs(x - JUNCTION_4WAY_X) < pad ||
      Math.abs(x - JUNCTION_3WAY_X) < pad ||
      Math.abs(x - JUNCTION_2WAY_X) < pad;

    for (let i = 0; i < dashCountPerLane; i++) {
      const xPos = -ROAD_HALF_SPAN + i * dashStep;
      if (isNearJunction(xPos, 58)) continue;
      for (const laneZ of dividerZs) {
        const dash = new THREE.Mesh(dashGeo, laneWhiteMat);
        dash.rotation.x = -Math.PI / 2;
        dash.position.set(xPos, 0.08, laneZ);
        this.scene.add(dash);
        this.scrollingProps.push(dash);
      }
    }

    // Scrolling Highway Streetlamps + Overhead PVNR Expressway Gantry Signs
    const poleMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x64748b,
        roughness: 0.35,
        metalness: 0.8,
      })
    );
    const lampGlowMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfef9c3,
        emissive: 0xfef08a,
        emissiveIntensity: 0.85,
      })
    );
    this.dynamicGantry = createDynamicGantryTexture(maxAniso);
    this.trackTex(this.dynamicGantry.texture);
    const gantrySignMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: this.dynamicGantry.texture,
        roughness: 0.45,
        metalness: 0.1,
      })
    );

    const poleGeo = this.trackGeo(new THREE.CylinderGeometry(0.9, 1.3, 44, 8));
    const armGeo = this.trackGeo(new THREE.BoxGeometry(1.2, 1.2, 14));
    const headGeo = this.trackGeo(new THREE.BoxGeometry(2.6, 0.9, 4.5));

    const gantryPostGeo = this.trackGeo(new THREE.CylinderGeometry(2.0, 2.5, 92, 10));
    const gantryBeamGeo = this.trackGeo(new THREE.BoxGeometry(4.0, 4.0, 152));
    const gantryBoardGeo = this.trackGeo(new THREE.BoxGeometry(2.0, 18, 78));

    const lampCount = 18;
    const lampSpacing = ROAD_LOOP_SPAN / lampCount;

    for (let i = 0; i < lampCount; i++) {
      const xPos = -ROAD_HALF_SPAN + i * lampSpacing;
      if (isNearJunction(xPos, 74)) continue;

      for (const sideSign of [-1, 1] as const) {
        const lampGroup = new THREE.Group();
        lampGroup.position.set(xPos, 0, sideSign * 192);
        const pole = new THREE.Mesh(poleGeo, poleMat);
        pole.position.y = 22;
        lampGroup.add(pole);
        const arm = new THREE.Mesh(armGeo, poleMat);
        arm.position.set(0, 43.5, -sideSign * 6);
        lampGroup.add(arm);
        const head = new THREE.Mesh(headGeo, lampGlowMat);
        head.position.set(0, 42.5, -sideSign * 11.5);
        lampGroup.add(head);
        this.scene.add(lampGroup);
        this.scrollingProps.push(lampGroup);
      }

      if (i % 6 === 2 && !isNearJunction(xPos + 60, 80)) {
        const gantryGroup = new THREE.Group();
        gantryGroup.position.set(xPos + 60, 0, 0);

        const post = new THREE.Mesh(gantryPostGeo, poleMat);
        post.position.set(0, 46, 190);
        gantryGroup.add(post);

        const beam = new THREE.Mesh(gantryBeamGeo, poleMat);
        beam.position.set(0, 90, 114);
        gantryGroup.add(beam);

        const sign = new THREE.Mesh(gantryBoardGeo, gantrySignMat);
        sign.position.set(1.5, 88, 104);
        gantryGroup.add(sign);

        this.scene.add(gantryGroup);
        this.scrollingProps.push(gantryGroup);
      }
    }

    // Roadside Advertisement Billboards along BOTH sides (z = ±196), strictly clear of junctions
    const billboardTexs = [
      this.trackTex(createBillboardTexture(maxAniso, 0)),
      this.trackTex(createBillboardTexture(maxAniso, 1)),
      this.trackTex(createBillboardTexture(maxAniso, 2)),
    ];
    const billboardMats = billboardTexs.map((tex) =>
      this.trackMat(
        new THREE.MeshStandardMaterial({
          map: tex,
          roughness: 0.35,
          metalness: 0.08,
          emissive: 0x0f172a,
          emissiveIntensity: 0.12,
        })
      )
    );
    const boardFrameMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.5, metalness: 0.65 })
    );
    const footingMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.85 })
    );

    const bbFootingGeo = this.trackGeo(new THREE.BoxGeometry(9, 3.2, 9));
    const bbPylonGeo = this.trackGeo(new THREE.CylinderGeometry(1.9, 2.5, 36, 10));
    const bbBackingGeo = this.trackGeo(new THREE.BoxGeometry(2.2, 26, 56));
    const bbFaceGeo = this.trackGeo(new THREE.PlaneGeometry(52, 23.5));
    const bbLightArmGeo = this.trackGeo(new THREE.BoxGeometry(5.0, 0.9, 0.9));
    const bbLightTubeGeo = this.trackGeo(new THREE.BoxGeometry(1.4, 0.8, 44));

    const billboardConfigs: Array<{ x: number; sideSign: -1 | 1; variant: 0 | 1 | 2 }> = [
      { x: -830, sideSign: -1, variant: 1 },
      { x: -460, sideSign: -1, variant: 2 },
      { x: -110, sideSign: -1, variant: 0 },
      { x: 250, sideSign: -1, variant: 1 },
      { x: 820, sideSign: -1, variant: 0 },
      { x: -830, sideSign: 1, variant: 0 },
      { x: -240, sideSign: 1, variant: 2 },
      { x: 240, sideSign: 1, variant: 1 },
    ];

    for (const bb of billboardConfigs) {
      const bbGroup = new THREE.Group();
      bbGroup.position.set(bb.x, 0, bb.sideSign * 196);
      bbGroup.rotation.y = bb.sideSign > 0 ? -Math.PI / 2 + 0.34 : Math.PI / 2 - 0.34;

      const footing = new THREE.Mesh(bbFootingGeo, footingMat);
      footing.position.y = 1.6;
      bbGroup.add(footing);

      const pylon = new THREE.Mesh(bbPylonGeo, poleMat);
      pylon.position.y = 19;
      pylon.castShadow = true;
      bbGroup.add(pylon);

      const backing = new THREE.Mesh(bbBackingGeo, boardFrameMat);
      backing.position.y = 43;
      backing.castShadow = true;
      bbGroup.add(backing);

      const frontFace = new THREE.Mesh(bbFaceGeo, billboardMats[bb.variant]);
      frontFace.position.set(1.25, 43, 0);
      frontFace.rotation.y = Math.PI / 2;
      bbGroup.add(frontFace);

      const backFace = new THREE.Mesh(bbFaceGeo, billboardMats[bb.variant]);
      backFace.position.set(-1.25, 43, 0);
      backFace.rotation.y = -Math.PI / 2;
      bbGroup.add(backFace);

      for (const lz of [-15, 15]) {
        const arm = new THREE.Mesh(bbLightArmGeo, poleMat);
        arm.position.set(3.0, 56.6, lz);
        bbGroup.add(arm);
      }
      const lightBar = new THREE.Mesh(bbLightTubeGeo, lampGlowMat);
      lightBar.position.set(5.0, 56.4, 0);
      bbGroup.add(lightBar);

      this.scene.add(bbGroup);
      this.scrollingProps.push(bbGroup);
    }

    // Hyderabad Urban Skyline on BOTH SIDES (-Z and +Z), positioned strictly clear of junctions, billboards & metro stop
    const glassTex = this.trackTex(createBuildingFacadeTexture(maxAniso, 'glass'));
    const commTex = this.trackTex(createBuildingFacadeTexture(maxAniso, 'commercial'));
    const hospTex = this.trackTex(createBuildingFacadeTexture(maxAniso, 'hospital'));

    const glassTowerMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: glassTex,
        roughness: 0.22,
        metalness: 0.6,
      })
    );
    const commTowerMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: commTex,
        roughness: 0.5,
        metalness: 0.18,
      })
    );
    const hospTowerMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: hospTex,
        roughness: 0.45,
        metalness: 0.12,
      })
    );
    const roofTrimMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x334155,
        roughness: 0.48,
        metalness: 0.55,
      })
    );
    const podiumMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xe2e8f0,
        roughness: 0.72,
        metalness: 0.08,
      })
    );

    const trunkMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x78350f, roughness: 0.9 })
    );
    const foliageMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.82 })
    );
    const trunkGeo = this.trackGeo(new THREE.CylinderGeometry(1.4, 2.0, 14, 7));
    const crownGeo = this.trackGeo(new THREE.ConeGeometry(8.8, 20, 7));

    const buildingCount = 24;
    const bStep = ROAD_LOOP_SPAN / buildingCount;

    for (let i = 0; i < buildingCount; i++) {
      for (const sideSign of [-1, 1] as const) {
        const bx =
          -ROAD_HALF_SPAN +
          i * bStep +
          (sideSign < 0 ? (i % 2) * 16 : ((i + 1) % 2) * 20 + 22);
        // Keep cross-streets completely open around 4-Way (-620), 3-Way (-1040 on -Z), and 2-Way (+560)
        if (isNearJunction(bx, 118)) continue;

        const bZ =
          sideSign < 0
            ? -326 - (i % 3) * 58
            : 278 + ((i + 1) % 3) * 58;
        const w = 52 + ((i + (sideSign > 0 ? 1 : 0)) % 4) * 14;
        const d = 46 + ((i + 1) % 3) * 14;
        const h =
          sideSign < 0
            ? 80 + ((i * 29) % 92)
            : 68 + ((i * 37) % 80);

        const bGroup = new THREE.Group();
        bGroup.position.set(bx, 0, bZ);

        const podiumGeo = this.trackGeo(new THREE.BoxGeometry(w + 14, 22, d + 14));
        const podium = new THREE.Mesh(podiumGeo, podiumMat);
        podium.position.y = 11;
        podium.receiveShadow = true;
        bGroup.add(podium);

        const isRotunda = (i + (sideSign > 0 ? 2 : 0)) % 5 === 2;
        const towerMat =
          (i + (sideSign > 0 ? 1 : 0)) % 4 === 0
            ? hospTowerMat
            : i % 2 === 0
              ? glassTowerMat
              : commTowerMat;

        if (isRotunda) {
          const cylGeo = this.trackGeo(new THREE.CylinderGeometry(w * 0.46, w * 0.48, h, 20));
          const cyl = new THREE.Mesh(cylGeo, glassTowerMat);
          cyl.position.y = 22 + h / 2;
          cyl.castShadow = true;
          bGroup.add(cyl);

          const capGeo = this.trackGeo(new THREE.CylinderGeometry(w * 0.5, w * 0.5, 8, 20));
          const cap = new THREE.Mesh(capGeo, roofTrimMat);
          cap.position.y = 22 + h + 4;
          bGroup.add(cap);
        } else {
          const towerGeo = this.trackGeo(new THREE.BoxGeometry(w, h, d));
          const tower = new THREE.Mesh(towerGeo, towerMat);
          tower.position.y = 22 + h / 2;
          tower.castShadow = true;
          tower.receiveShadow = true;
          bGroup.add(tower);

          const crownGeoBox = this.trackGeo(new THREE.BoxGeometry(w * 0.72, 10, d * 0.72));
          const crownBox = new THREE.Mesh(crownGeoBox, roofTrimMat);
          crownBox.position.y = 22 + h + 5;
          bGroup.add(crownBox);
        }

        this.scene.add(bGroup);
        this.scrollingProps.push(bGroup);

        if (!isNearJunction(bx + 26, 75)) {
          const treeGroup = new THREE.Group();
          treeGroup.position.set(bx + 26, 0, sideSign * (198 + (i % 2) * 8));
          const trunk = new THREE.Mesh(trunkGeo, trunkMat);
          trunk.position.y = 7;
          treeGroup.add(trunk);
          const crown = new THREE.Mesh(crownGeo, foliageMat);
          crown.position.y = 22;
          treeGroup.add(crown);
          this.scene.add(treeGroup);
          this.scrollingProps.push(treeGroup);
        }
      }
    }
  }

  private buildRoadJunctions(): void {
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    const roadSurfaceMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x334155,
        roughness: 0.88,
        metalness: 0.04,
      })
    );
    const whitePaintMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xf8fafc,
        roughness: 0.65,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      })
    );
    const yellowPaintMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfacc15,
        roughness: 0.65,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      })
    );
    const poleMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x334155,
        roughness: 0.4,
        metalness: 0.75,
      })
    );
    const housingMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x0f172a,
        roughness: 0.5,
        metalness: 0.3,
      })
    );

    const poleGeo = this.trackGeo(new THREE.CylinderGeometry(1.1, 1.5, 42, 10));
    const armGeo = this.trackGeo(new THREE.BoxGeometry(1.8, 1.8, 34));
    const headBoxGeo = this.trackGeo(new THREE.BoxGeometry(4.2, 13.5, 4.4));
    const lensGeo = this.trackGeo(new THREE.CylinderGeometry(1.35, 1.35, 1.0, 12));
    lensGeo.rotateZ(Math.PI / 2);

    const makeLightAspectMat = (hex: number) =>
      this.trackMat(
        new THREE.MeshStandardMaterial({
          color: hex,
          emissive: hex,
          emissiveIntensity: 0.15,
          roughness: 0.25,
        })
      );

    const attachSignalHead = (
      parent: THREE.Group,
      x: number,
      y: number,
      z: number,
      rotY: number,
      redMat: THREE.MeshStandardMaterial,
      amberMat: THREE.MeshStandardMaterial,
      greenMat: THREE.MeshStandardMaterial
    ) => {
      const hg = new THREE.Group();
      hg.position.set(x, y, z);
      hg.rotation.y = rotY;
      hg.add(new THREE.Mesh(headBoxGeo, housingMat));

      const r = new THREE.Mesh(lensGeo, redMat);
      r.position.set(2.0, 4.1, 0);
      const a = new THREE.Mesh(lensGeo, amberMat);
      a.position.set(2.0, 0, 0);
      const g = new THREE.Mesh(lensGeo, greenMat);
      g.position.set(2.0, -4.1, 0);
      hg.add(r, a, g);

      // Backside lenses so opposing cameras also read the glowing light
      const rBack = new THREE.Mesh(lensGeo, redMat);
      rBack.position.set(-2.0, 4.1, 0);
      const aBack = new THREE.Mesh(lensGeo, amberMat);
      aBack.position.set(-2.0, 0, 0);
      const gBack = new THREE.Mesh(lensGeo, greenMat);
      gBack.position.set(-2.0, -4.1, 0);
      hg.add(rBack, aBack, gBack);

      parent.add(hg);
    };

    const addZebraStripes = (
      parent: THREE.Group,
      cx: number,
      zStart: number,
      zEnd: number,
      alongZ: boolean
    ) => {
      if (alongZ) {
        const stripeGeo = this.trackGeo(new THREE.PlaneGeometry(16, 4.8));
        const count = Math.floor((zEnd - zStart) / 11);
        for (let s = 0; s <= count; s++) {
          const st = new THREE.Mesh(stripeGeo, whitePaintMat);
          st.rotation.x = -Math.PI / 2;
          st.position.set(cx, 0.11, zStart + s * 11 + 4);
          parent.add(st);
        }
      } else {
        const stripeGeo = this.trackGeo(new THREE.PlaneGeometry(4.8, 16));
        const count = Math.floor((zEnd - zStart) / 11);
        for (let s = 0; s <= count; s++) {
          const st = new THREE.Mesh(stripeGeo, whitePaintMat);
          st.rotation.x = -Math.PI / 2;
          st.position.set(zStart + s * 11 + 4, 0.11, cx);
          parent.add(st);
        }
      }
    };

    const createCrossCar = (color: number, z: number, dir: -1 | 1) => {
      const cg = new THREE.Group();
      cg.position.set(dir > 0 ? -18 : 18, 0, z);
      cg.rotation.y = dir > 0 ? -Math.PI / 2 : Math.PI / 2;
      const bodyMat = this.trackMat(
        new THREE.MeshPhysicalMaterial({ color, roughness: 0.28, clearcoat: 0.65 })
      );
      const body = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(44, 9.5, 19)), bodyMat);
      body.position.y = 8.0;
      body.castShadow = true;
      cg.add(body);
      const cab = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(24, 7.2, 16)),
        this.sharedCabinGlassMat
      );
      cab.position.set(2, 16.0, 0);
      cg.add(cab);
      const wheelGeo = this.trackGeo(new THREE.CylinderGeometry(4.0, 4.0, 2.8, 12));
      wheelGeo.rotateX(Math.PI / 2);
      for (const wx of [-14, 14]) {
        for (const wz of [-9.5, 9.5]) {
          const wh = new THREE.Mesh(wheelGeo, this.sharedTireMat);
          wh.position.set(wx, 4.0, wz);
          cg.add(wh);
        }
      }
      return cg;
    };

    const defs: Array<{
      x: number;
      kind: '4way' | '3way' | '2way';
      title: string;
      subtitle: string;
      phaseOffset: number;
    }> = [
      {
        x: JUNCTION_4WAY_X,
        kind: '4way',
        title: '4-WAY SIGNAL JUNCTION',
        subtitle: 'CROSS AVENUE · 4-ARM SIGNAL',
        phaseOffset: 0,
      },
      {
        x: JUNCTION_3WAY_X,
        kind: '3way',
        title: '3-WAY T-JUNCTION',
        subtitle: 'CYBERABAD LINK RD · 3-ARM SIGNAL',
        phaseOffset: 7.5,
      },
      {
        x: JUNCTION_2WAY_X,
        kind: '2way',
        title: '2-WAY SIGNAL JUNCTION',
        subtitle: 'DUAL CARRIAGEWAY CROSSING',
        phaseOffset: 13.0,
      },
    ];

    for (const def of defs) {
      const jGroup = new THREE.Group();
      jGroup.position.set(def.x, 0, 0);

      const mainRedMats: THREE.MeshStandardMaterial[] = [makeLightAspectMat(0xef4444)];
      const mainAmberMats: THREE.MeshStandardMaterial[] = [makeLightAspectMat(0xf59e0b)];
      const mainGreenMats: THREE.MeshStandardMaterial[] = [makeLightAspectMat(0x22c55e)];
      const crossRedMats: THREE.MeshStandardMaterial[] = [makeLightAspectMat(0xef4444)];
      const crossAmberMats: THREE.MeshStandardMaterial[] = [makeLightAspectMat(0xf59e0b)];
      const crossGreenMats: THREE.MeshStandardMaterial[] = [makeLightAspectMat(0x22c55e)];

      if (def.kind === '4way' || def.kind === '3way') {
        const crossSpan = def.kind === '4way' ? 1120 : 560;
        const crossCenterZ = def.kind === '4way' ? 0 : -280;
        const crossWidth = def.kind === '4way' ? 92 : 84;

        const crossRoad = new THREE.Mesh(
          this.trackGeo(new THREE.PlaneGeometry(crossWidth, crossSpan)),
          roadSurfaceMat
        );
        crossRoad.rotation.x = -Math.PI / 2;
        crossRoad.position.set(0, 0.03, crossCenterZ);
        crossRoad.receiveShadow = true;
        jGroup.add(crossRoad);

        // Cross-street yellow center divider line (north/south approaches outside the intersection box)
        const cLineLen = 360;
        const cLineGeo = this.trackGeo(new THREE.PlaneGeometry(1.8, cLineLen));
        const northLine = new THREE.Mesh(cLineGeo, yellowPaintMat);
        northLine.rotation.x = -Math.PI / 2;
        northLine.position.set(0, 0.09, -198 - cLineLen / 2);
        jGroup.add(northLine);

        if (def.kind === '4way') {
          const southLine = new THREE.Mesh(cLineGeo, yellowPaintMat);
          southLine.rotation.x = -Math.PI / 2;
          southLine.position.set(0, 0.09, 198 + cLineLen / 2);
          jGroup.add(southLine);
        }

        // Yellow intersection box frame
        const boxLineH = this.trackGeo(new THREE.PlaneGeometry(crossWidth - 6, 1.8));
        const boxLineV = this.trackGeo(new THREE.PlaneGeometry(1.8, 320));
        for (const bz of [-160, 160]) {
          const bl = new THREE.Mesh(boxLineH, yellowPaintMat);
          bl.rotation.x = -Math.PI / 2;
          bl.position.set(0, 0.1, bz);
          jGroup.add(bl);
        }
        for (const bx of [-(crossWidth / 2 - 3), crossWidth / 2 - 3]) {
          const bl = new THREE.Mesh(boxLineV, yellowPaintMat);
          bl.rotation.x = -Math.PI / 2;
          bl.position.set(bx, 0.1, 0);
          jGroup.add(bl);
        }

        // Zebra crosswalks on highway approaches + cross-avenue approaches
        addZebraStripes(jGroup, -(crossWidth / 2 + 12), -160, -28, true);
        addZebraStripes(jGroup, -(crossWidth / 2 + 12), 28, 160, true);
        addZebraStripes(jGroup, crossWidth / 2 + 12, -160, -28, true);
        addZebraStripes(jGroup, crossWidth / 2 + 12, 28, 160, true);
        addZebraStripes(jGroup, -198, -(crossWidth / 2 - 6), crossWidth / 2 - 6, false);
        if (def.kind === '4way') {
          addZebraStripes(jGroup, 198, -(crossWidth / 2 - 6), crossWidth / 2 - 6, false);
        }

        // Signal Masts (4 corners for 4-way, 3 arms for 3-way)
        const corners: Array<{ x: number; z: number; armZSign: number; hasCrossHead: boolean }> =
          def.kind === '4way'
            ? [
                { x: -54, z: 194, armZSign: -1, hasCrossHead: true },
                { x: 54, z: -194, armZSign: 1, hasCrossHead: true },
                { x: 54, z: 194, armZSign: -1, hasCrossHead: true },
                { x: -54, z: -194, armZSign: 1, hasCrossHead: true },
              ]
            : [
                { x: -50, z: -194, armZSign: 1, hasCrossHead: true },
                { x: 50, z: -194, armZSign: 1, hasCrossHead: true },
                { x: 50, z: 194, armZSign: -1, hasCrossHead: false },
              ];

        for (const c of corners) {
          const mast = new THREE.Group();
          mast.position.set(c.x, 0, c.z);

          const pole = new THREE.Mesh(poleGeo, poleMat);
          pole.position.y = 21;
          pole.castShadow = true;
          mast.add(pole);

          const arm = new THREE.Mesh(armGeo, poleMat);
          arm.position.set(0, 41, c.armZSign * 16);
          mast.add(arm);

          // Main Expressway Signal Head
          attachSignalHead(
            mast,
            0,
            37,
            c.armZSign * 26,
            0,
            mainRedMats[0],
            mainAmberMats[0],
            mainGreenMats[0]
          );

          if (c.hasCrossHead) {
            attachSignalHead(
              mast,
              0,
              32,
              0,
              Math.PI / 2,
              crossRedMats[0],
              crossAmberMats[0],
              crossGreenMats[0]
            );
          }

          jGroup.add(mast);
        }
      } else {
        // 2-Way Signalized Carriageway Crossing & Median Refuge
        addZebraStripes(jGroup, -14, -160, -28, true);
        addZebraStripes(jGroup, 14, 28, 160, true);

        const stopGeo = this.trackGeo(new THREE.PlaneGeometry(3.5, 134));
        const stopFwd = new THREE.Mesh(stopGeo, whitePaintMat);
        stopFwd.rotation.x = -Math.PI / 2;
        stopFwd.position.set(34, 0.11, 94);
        jGroup.add(stopFwd);
        const stopOnc = new THREE.Mesh(stopGeo, whitePaintMat);
        stopOnc.rotation.x = -Math.PI / 2;
        stopOnc.position.set(-34, 0.11, -94);
        jGroup.add(stopOnc);

        for (const zSide of [-194, 194]) {
          const mast = new THREE.Group();
          mast.position.set(0, 0, zSide);
          const pole = new THREE.Mesh(poleGeo, poleMat);
          pole.position.y = 21;
          pole.castShadow = true;
          mast.add(pole);
          const arm = new THREE.Mesh(armGeo, poleMat);
          arm.position.set(0, 41, zSide > 0 ? -16 : 16);
          mast.add(arm);
          attachSignalHead(
            mast,
            0,
            37,
            zSide > 0 ? -26 : 26,
            0,
            mainRedMats[0],
            mainAmberMats[0],
            mainGreenMats[0]
          );
          jGroup.add(mast);
        }
      }

      // Junction Type Signboard mounted neatly on the +Z mast corner
      const signTex = this.trackTex(createJunctionSignTexture(maxAniso, def.title, def.subtitle));
      const signMat = this.trackMat(
        new THREE.MeshStandardMaterial({ map: signTex, roughness: 0.42, metalness: 0.1 })
      );
      const signBoard = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(2.0, 12, 46)), signMat);
      signBoard.position.set(def.kind === '2way' ? 2 : 54, 46, 168);
      jGroup.add(signBoard);

      // Cross-street vehicles for 4-way and 3-way junctions
      const crossCars: JunctionSignalRuntime['crossCars'] = [];
      if (def.kind === '4way') {
        const car1 = createCrossCar(0x2563eb, -255, 1);
        const car2 = createCrossCar(0xe11d48, 255, -1);
        jGroup.add(car1, car2);
        crossCars.push(
          { group: car1, z: -255, dir: 1, speed: 95, minZ: -380, maxZ: 380 },
          { group: car2, z: 255, dir: -1, speed: 95, minZ: -380, maxZ: 380 }
        );
      } else if (def.kind === '3way') {
        const carT = createCrossCar(0xd97706, -255, 1);
        jGroup.add(carT);
        crossCars.push({ group: carT, z: -255, dir: 1, speed: 88, minZ: -380, maxZ: -198 });
      }

      this.scene.add(jGroup);
      this.scrollingProps.push(jGroup);
      this.junctionSignals.push({
        group: jGroup,
        kind: def.kind,
        phaseOffset: def.phaseOffset,
        mainRedMats,
        mainAmberMats,
        mainGreenMats,
        crossRedMats,
        crossAmberMats,
        crossGreenMats,
        crossCars,
      });
    }
  }

  private buildMetroCorridor(): void {
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    const metroZ = -232;
    const deckY = 72;

    const concreteMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xcbd5e1,
        roughness: 0.78,
        metalness: 0.08,
      })
    );
    const girderSideMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x0284c7,
        roughness: 0.4,
        metalness: 0.3,
      })
    );
    const railMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x334155,
        roughness: 0.35,
        metalness: 0.85,
      })
    );

    // Continuous Elevated Hyderabad Metro Viaduct Deck along -Z
    const viaductDeckGeo = this.trackGeo(new THREE.BoxGeometry(3800, 6.5, 24));
    const viaductDeck = new THREE.Mesh(viaductDeckGeo, concreteMat);
    viaductDeck.position.set(0, deckY, metroZ);
    viaductDeck.castShadow = true;
    viaductDeck.receiveShadow = true;
    this.scene.add(viaductDeck);

    // Cyan Metro Livery Trim Rails along viaduct edges
    const trimGeo = this.trackGeo(new THREE.BoxGeometry(3800, 2.2, 1.2));
    for (const zOff of [-12.2, 12.2]) {
      const trim = new THREE.Mesh(trimGeo, girderSideMat);
      trim.position.set(0, deckY + 2.8, metroZ + zOff);
      this.scene.add(trim);
    }

    // Steel Dual Tracks on top of viaduct
    const trackGeo = this.trackGeo(new THREE.BoxGeometry(3800, 1.2, 1.4));
    for (const rOff of [-4.2, 4.2]) {
      const rail = new THREE.Mesh(trackGeo, railMat);
      rail.position.set(0, deckY + 3.8, metroZ + rOff);
      this.scene.add(rail);
    }

    // Scrolling Viaduct T-Piers & Overhead Catenary Masts (skipping cross-street corridors at -620 and -1040)
    const pierColGeo = this.trackGeo(new THREE.BoxGeometry(10, deckY - 4, 10));
    const pierCapGeo = this.trackGeo(new THREE.BoxGeometry(12, 5.5, 28));
    const mastGeo = this.trackGeo(new THREE.CylinderGeometry(0.7, 0.9, 22, 8));
    const mastArmGeo = this.trackGeo(new THREE.BoxGeometry(1.0, 1.0, 14));

    const pierCount = 18;
    const pierStep = ROAD_LOOP_SPAN / pierCount;
    for (let i = 0; i < pierCount; i++) {
      const px = -ROAD_HALF_SPAN + i * pierStep;
      if (Math.abs(px - JUNCTION_4WAY_X) < 62 || Math.abs(px - JUNCTION_3WAY_X) < 62) {
        continue;
      }
      const pierGroup = new THREE.Group();
      pierGroup.position.set(px, 0, metroZ);

      const col = new THREE.Mesh(pierColGeo, concreteMat);
      col.position.y = (deckY - 4) / 2;
      col.castShadow = true;
      pierGroup.add(col);

      const cap = new THREE.Mesh(pierCapGeo, concreteMat);
      cap.position.y = deckY - 3;
      pierGroup.add(cap);

      const mast = new THREE.Mesh(mastGeo, railMat);
      mast.position.set(0, deckY + 13, -10);
      pierGroup.add(mast);

      const arm = new THREE.Mesh(mastArmGeo, railMat);
      arm.position.set(0, deckY + 22, -4);
      pierGroup.add(arm);

      this.scene.add(pierGroup);
      this.scrollingProps.push(pierGroup);
    }

    // Elevated Hyderabad Metro Stop ("HITEC CITY METRO STOP") at x = METRO_STOP_X
    const stationGroup = new THREE.Group();
    stationGroup.position.set(METRO_STOP_X, 0, metroZ);

    const platformMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.72, metalness: 0.1 })
    );
    const canopyMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({
        color: 0x0284c7,
        roughness: 0.25,
        metalness: 0.45,
        clearcoat: 0.65,
      })
    );
    const screenGlassMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({
        color: 0xbae6fd,
        roughness: 0.12,
        transparent: true,
        opacity: 0.42,
        depthWrite: false,
      })
    );
    const metroSignTex = this.trackTex(createMetroStopSignTexture(maxAniso));
    const metroSignMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: metroSignTex,
        roughness: 0.35,
        emissive: 0x0369a1,
        emissiveIntensity: 0.2,
      })
    );

    const stationLen = 176;
    const platGeo = this.trackGeo(new THREE.BoxGeometry(stationLen, 4.2, 11.5));
    const safetyStripGeo = this.trackGeo(new THREE.BoxGeometry(stationLen, 0.3, 1.4));
    const screenGeo = this.trackGeo(new THREE.BoxGeometry(stationLen - 16, 7.5, 0.5));
    const canopyPillarGeo = this.trackGeo(new THREE.CylinderGeometry(0.9, 1.1, 24, 10));
    const benchGeo = this.trackGeo(new THREE.BoxGeometry(10, 2.2, 3.0));
    const benchMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x0369a1, roughness: 0.4 })
    );
    const yellowMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xfacc15, roughness: 0.5 })
    );

    // Twin side platforms flanking the central metro tracks (center track bay remains open for train!)
    for (const zSign of [-1, 1] as const) {
      const platZ = zSign * 17.5;
      const plat = new THREE.Mesh(platGeo, platformMat);
      plat.position.set(0, deckY + 2.2, platZ);
      plat.castShadow = true;
      plat.receiveShadow = true;
      stationGroup.add(plat);

      const strip = new THREE.Mesh(safetyStripGeo, yellowMat);
      strip.position.set(0, deckY + 4.4, zSign * 12.6);
      stationGroup.add(strip);

      const screen = new THREE.Mesh(screenGeo, screenGlassMat);
      screen.position.set(0, deckY + 8.0, zSign * 12.0);
      stationGroup.add(screen);

      for (const bx of [-48, 0, 48]) {
        const bench = new THREE.Mesh(benchGeo, benchMat);
        bench.position.set(bx, deckY + 5.4, zSign * 19.5);
        stationGroup.add(bench);
      }

      for (const cx of [-74, -25, 25, 74]) {
        const cp = new THREE.Mesh(canopyPillarGeo, railMat);
        cp.position.set(cx, deckY + 16, zSign * 21.5);
        stationGroup.add(cp);
      }
    }

    // Main Elevated Metro Stop Canopy Roof (high enough at deckY+28 so 19-unit tall train clears cleanly)
    const roofSlab = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(stationLen + 10, 2.8, 48)),
      canopyMat
    );
    roofSlab.position.set(0, deckY + 28, 0);
    roofSlab.castShadow = true;
    stationGroup.add(roofSlab);

    // Illuminated "HITEC CITY METRO" Station Frieze Sign facing expressway (+Z)
    const friezeBoard = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(118, 12.5, 1.8)),
      metroSignMat
    );
    friezeBoard.position.set(0, deckY + 26.5, 24.8);
    stationGroup.add(friezeBoard);

    // Covered Pedestrian Stair / Escalator Access Tower on -Z boulevard side (clear of road)
    const stairTower = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(22, deckY + 4, 14)),
      concreteMat
    );
    stairTower.position.set(0, (deckY + 4) / 2, -28);
    stairTower.castShadow = true;
    stationGroup.add(stairTower);

    const stairBridge = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(22, 6, 12)),
      canopyMat
    );
    stairBridge.position.set(0, deckY + 5, -24);
    stationGroup.add(stairBridge);

    this.scene.add(stationGroup);
    this.scrollingProps.push(stationGroup);

    // Animated 3-Car Hyderabad Metro Train gliding cleanly along viaduct & through Metro Stop
    const trainGroup = new THREE.Group();
    trainGroup.position.set(this.metroTrainX, deckY + 5, metroZ);

    const trainBodyMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({
        color: 0xf8fafc,
        roughness: 0.2,
        metalness: 0.25,
        clearcoat: 0.85,
      })
    );
    const trainCyanMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x0284c7,
        roughness: 0.25,
        metalness: 0.4,
      })
    );
    const trainWinMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x0f172a,
        emissive: 0x38bdf8,
        emissiveIntensity: 0.55,
        roughness: 0.12,
      })
    );

    const carGeo = this.trackGeo(new THREE.BoxGeometry(74, 14.5, 15.5));
    const carStripeGeo = this.trackGeo(new THREE.BoxGeometry(74.4, 3.2, 15.8));
    const carWinGeo = this.trackGeo(new THREE.BoxGeometry(66, 5.2, 15.9));

    for (const carX of [-80, 0, 80]) {
      const car = new THREE.Mesh(carGeo, trainBodyMat);
      car.position.set(carX, 7.2, 0);
      car.castShadow = true;
      trainGroup.add(car);

      const stripe = new THREE.Mesh(carStripeGeo, trainCyanMat);
      stripe.position.set(carX, 3.2, 0);
      trainGroup.add(stripe);

      const win = new THREE.Mesh(carWinGeo, trainWinMat);
      win.position.set(carX, 9.5, 0);
      trainGroup.add(win);
    }

    const trainLampGeo = this.trackGeo(new THREE.BoxGeometry(1.2, 2.2, 4.2));
    for (const endX of [-117.5, 117.5]) {
      const lamp = new THREE.Mesh(trainLampGeo, this.sharedHeadLightMat);
      lamp.position.set(endX, 4.5, 0);
      trainGroup.add(lamp);
    }

    this.metroTrainGroup = trainGroup;
    this.scene.add(trainGroup);
  }

  private buildFlyoversAndTunnel(): void {
    // Longitudinal ("vertical" along X-axis) Center-Median Raised 2-Lane Concrete Flyover
    // Vehicles enter smoothly from ground lanes (±48), merge onto ramps (±11), climb, cross,
    // descend the exit ramp, and rejoin the below road (±48) with zero popping.
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    const concreteMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xcbd5e1,
        roughness: 0.82,
        metalness: 0.06,
      })
    );
    const parapetTex = this.trackTex(createFlyoverParapetTexture(maxAniso));
    const parapetMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map: parapetTex,
        roughness: 0.65,
        metalness: 0.08,
      })
    );
    const darkDeckMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x334155,
        roughness: 0.88,
        metalness: 0.05,
      })
    );
    const yellowStripeMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfacc15,
        roughness: 0.6,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      })
    );
    const whiteStripeMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xf8fafc,
        roughness: 0.65,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      })
    );
    const railMetalMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x64748b,
        roughness: 0.35,
        metalness: 0.78,
      })
    );
    const flyLampGlowMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfef9c3,
        emissive: 0xfef08a,
        emissiveIntensity: 0.9,
      })
    );

    const flyoverGroup = new THREE.Group();
    flyoverGroup.position.set(FLYOVER_INIT_X, 0, 0);
    this.flyoverGroupRef = flyoverGroup;

    const deckY = 74;
    const flatSpan = 300; // local x = -150..+150 -> world -190..+110
    const flatHalf = flatSpan / 2;
    const rampHoriz = 170; // local ±150..±320 -> world -360..-190 & +110..+280
    const mergeSpan = 120; // local ±320..±440 -> world -480..-360 & +280..+400
    const flyWidth = 46; // z = -23..+23 (cleanly inside inner ±48 approach/exit lanes)

    // 1. Flat Elevated Center Box-Girder Viaduct Deck (top asphalt flush at y = deckY)
    const flyDeckGeo = this.trackGeo(new THREE.BoxGeometry(flatSpan, 7.2, flyWidth));
    const flyDeck = new THREE.Mesh(flyDeckGeo, concreteMat);
    flyDeck.position.set(0, deckY - 3.6, 0);
    flyDeck.castShadow = true;
    flyDeck.receiveShadow = true;
    flyoverGroup.add(flyDeck);

    const flyRoadGeo = this.trackGeo(new THREE.PlaneGeometry(flatSpan, flyWidth - 5));
    const flyRoad = new THREE.Mesh(flyRoadGeo, darkDeckMat);
    flyRoad.rotation.x = -Math.PI / 2;
    flyRoad.position.set(0, deckY + 0.05, 0);
    flyoverGroup.add(flyRoad);

    const flyCenterLineGeo = this.trackGeo(new THREE.PlaneGeometry(flatSpan, 1.5));
    const flyCenterLine = new THREE.Mesh(flyCenterLineGeo, yellowStripeMat);
    flyCenterLine.rotation.x = -Math.PI / 2;
    flyCenterLine.position.set(0, deckY + 0.14, 0);
    flyoverGroup.add(flyCenterLine);

    // Jersey Parapets + Tubular Steel Guardrail Pipes on Flat Section
    const flatParapetGeo = this.trackGeo(new THREE.BoxGeometry(flatSpan, 6.0, 2.6));
    const flatGuardPipeGeo = this.trackGeo(new THREE.BoxGeometry(flatSpan, 0.9, 0.9));
    for (const zSign of [-1, 1] as const) {
      const parapet = new THREE.Mesh(flatParapetGeo, parapetMat);
      parapet.position.set(0, deckY + 3.0, zSign * (flyWidth / 2 - 1.3));
      parapet.castShadow = true;
      flyoverGroup.add(parapet);

      const rail = new THREE.Mesh(flatGuardPipeGeo, railMetalMat);
      rail.position.set(0, deckY + 6.9, zSign * (flyWidth / 2 - 1.3));
      flyoverGroup.add(rail);
    }

    // 2. Heavy Cylindrical Concrete Columns & Flared Hammerhead T-Piers strictly along Median z = 0
    const plinthGeo = this.trackGeo(new THREE.CylinderGeometry(6.6, 7.4, 5, 16));
    const cylPierGeo = this.trackGeo(new THREE.CylinderGeometry(5.0, 5.6, deckY - 9, 16));
    const pierCapGeo = this.trackGeo(new THREE.BoxGeometry(14, 7.2, flyWidth - 4));
    const flyPoleGeo = this.trackGeo(new THREE.CylinderGeometry(0.65, 0.95, 30, 8));
    const flyArmGeo = this.trackGeo(new THREE.BoxGeometry(1.0, 1.0, 18));
    const flyHeadGeo = this.trackGeo(new THREE.BoxGeometry(2.4, 0.9, 4.0));

    for (const px of [-120, 0, 120]) {
      const plinth = new THREE.Mesh(plinthGeo, concreteMat);
      plinth.position.set(px, 2.5, 0);
      flyoverGroup.add(plinth);

      const pier = new THREE.Mesh(cylPierGeo, concreteMat);
      pier.position.set(px, (deckY - 9) / 2 + 2, 0);
      pier.castShadow = true;
      pier.receiveShadow = true;
      flyoverGroup.add(pier);

      const cap = new THREE.Mesh(pierCapGeo, concreteMat);
      cap.position.set(px, deckY - 8.5, 0);
      cap.castShadow = true;
      flyoverGroup.add(cap);

      // Twin-arm flyover highway light poles along center barrier
      const pole = new THREE.Mesh(flyPoleGeo, railMetalMat);
      pole.position.set(px, deckY + 15.0, 0);
      flyoverGroup.add(pole);
      const arm = new THREE.Mesh(flyArmGeo, railMetalMat);
      arm.position.set(px, deckY + 29.8, 0);
      flyoverGroup.add(arm);
      for (const lz of [-8.5, 8.5]) {
        const head = new THREE.Mesh(flyHeadGeo, flyLampGlowMat);
        head.position.set(px, deckY + 29.0, lz);
        flyoverGroup.add(head);
      }
    }

    // 3. Sloped Concrete Approach (-X) and Exit (+X) Ramps flush at ground y = 0 & deck y = deckY
    const rampLen = Math.hypot(rampHoriz, deckY);
    const rampAngle = Math.atan2(deckY, rampHoriz);
    const rampDeckGeo = this.trackGeo(new THREE.BoxGeometry(rampLen, 7.0, flyWidth));
    const rampRoadGeo = this.trackGeo(new THREE.PlaneGeometry(rampLen, flyWidth - 5));
    const rampLineGeo = this.trackGeo(new THREE.PlaneGeometry(rampLen, 1.5));
    const rampParapetGeo = this.trackGeo(new THREE.BoxGeometry(rampLen, 6.0, 2.6));
    const rampGuardGeo = this.trackGeo(new THREE.BoxGeometry(rampLen, 0.9, 0.9));

    // Ground merge throat chevrons connecting below road (±48) smoothly into ramp foot (±11)
    const throatPadGeo = this.trackGeo(new THREE.PlaneGeometry(mergeSpan, 114));
    const guideDotGeo = this.trackGeo(new THREE.PlaneGeometry(14, 1.8));

    for (const endSign of [-1, 1] as const) {
      const rampSubGroup = new THREE.Group();
      const centerX = endSign * (flatHalf + rampHoriz / 2);
      rampSubGroup.position.set(centerX, deckY / 2, 0);
      rampSubGroup.rotation.z = endSign < 0 ? rampAngle : -rampAngle;

      // Shift ramp structure down by 3.55 so top road surface sits right on y = 0..deckY
      const rDeck = new THREE.Mesh(rampDeckGeo, concreteMat);
      rDeck.position.y = -3.55;
      rDeck.castShadow = true;
      rDeck.receiveShadow = true;
      rampSubGroup.add(rDeck);

      const rRoad = new THREE.Mesh(rampRoadGeo, darkDeckMat);
      rRoad.rotation.x = -Math.PI / 2;
      rRoad.position.y = 0.04;
      rampSubGroup.add(rRoad);

      const rLine = new THREE.Mesh(rampLineGeo, yellowStripeMat);
      rLine.rotation.x = -Math.PI / 2;
      rLine.position.y = 0.14;
      rampSubGroup.add(rLine);

      for (const zSign of [-1, 1] as const) {
        const rp = new THREE.Mesh(rampParapetGeo, parapetMat);
        rp.position.set(0, 3.0, zSign * (flyWidth / 2 - 1.3));
        rampSubGroup.add(rp);

        const rg = new THREE.Mesh(rampGuardGeo, railMetalMat);
        rg.position.set(0, 6.8, zSign * (flyWidth / 2 - 1.3));
        rampSubGroup.add(rg);
      }

      flyoverGroup.add(rampSubGroup);

      // Ground S-curve merge apron & painted lane guide chevrons connecting ±48 road to ramp mouth
      const rampFootX = endSign * (flatHalf + rampHoriz);
      const apron = new THREE.Mesh(throatPadGeo, darkDeckMat);
      apron.rotation.x = -Math.PI / 2;
      apron.position.set(rampFootX + endSign * (mergeSpan / 2), 0.03, 0);
      flyoverGroup.add(apron);

      for (const sideSign of [-1, 1] as const) {
        for (let step = 0; step < 5; step++) {
          const u = (step + 0.5) / 5;
          const s = 0.5 - 0.5 * Math.cos(Math.PI * u);
          const lx = rampFootX + endSign * (1 - u) * mergeSpan;
          const lz = sideSign * (48 + (11 - 48) * s);
          const guide = new THREE.Mesh(guideDotGeo, whiteStripeMat);
          guide.rotation.x = -Math.PI / 2;
          guide.position.set(lx, 0.09, lz);
          flyoverGroup.add(guide);
        }
      }

      // Tapered median support piers under each sloped ramp (zero collision with surface lanes)
      for (const rxOffset of [52, 110]) {
        const px = endSign * (flatHalf + rxOffset);
        const targetY = deckY * (1 - rxOffset / rampHoriz);
        const colH = Math.max(8, targetY - 6);
        const rPier = new THREE.Mesh(
          this.trackGeo(new THREE.CylinderGeometry(4.2, 4.8, colH, 14)),
          concreteMat
        );
        rPier.position.set(px, colH / 2, 0);
        rPier.castShadow = true;
        flyoverGroup.add(rPier);

        const rCap = new THREE.Mesh(
          this.trackGeo(new THREE.BoxGeometry(11, 5.2, flyWidth - 6)),
          concreteMat
        );
        rCap.position.set(px, Math.max(6, targetY - 6.5), 0);
        flyoverGroup.add(rCap);
      }
    }

    // 4. 10 Composite Vehicles driving continuously from below ±48 lanes -> ramps -> top deck -> ramps -> below ±48 lanes
    const flySpecs: Array<{
      color: number;
      direction: -1 | 1;
      localX: number;
      speedKmh: number;
      isSuv: boolean;
    }> = [
      // 5 Forward (-X) vehicles spaced cleanly 540 units apart (uses +48 below <-> +11 bridge)
      { color: 0x2563eb, direction: -1, localX: -830, speedKmh: 76, isSuv: false },
      { color: 0xe11d48, direction: -1, localX: -290, speedKmh: 76, isSuv: true },
      { color: 0x0d9488, direction: -1, localX: 250, speedKmh: 76, isSuv: false },
      { color: 0xf59e0b, direction: -1, localX: 790, speedKmh: 76, isSuv: true },
      { color: 0x0284c7, direction: -1, localX: 1330, speedKmh: 76, isSuv: false },
      // 5 Oncoming (+X) vehicles spaced cleanly 540 units apart (uses -48 below <-> -11 bridge)
      { color: 0x16a34a, direction: 1, localX: -1100, speedKmh: 80, isSuv: false },
      { color: 0x7c3aed, direction: 1, localX: -560, speedKmh: 80, isSuv: true },
      { color: 0xd97706, direction: 1, localX: -20, speedKmh: 80, isSuv: false },
      { color: 0x0f766e, direction: 1, localX: 520, speedKmh: 80, isSuv: true },
      { color: 0x475569, direction: 1, localX: 1060, speedKmh: 80, isSuv: false },
    ];

    const flyWheelRadius = 3.8;
    const flyWheelGeo = this.trackGeo(new THREE.CylinderGeometry(flyWheelRadius, flyWheelRadius, 2.5, 12));
    flyWheelGeo.rotateX(Math.PI / 2);
    const flyRimGeo = this.trackGeo(new THREE.CylinderGeometry(2.1, 2.1, 2.7, 8));
    flyRimGeo.rotateX(Math.PI / 2);
    const flyHlGeo = this.trackGeo(new THREE.BoxGeometry(0.9, 1.8, 3.2));

    for (const fs of flySpecs) {
      const vg = new THREE.Group();
      const wheels: THREE.Group[] = [];
      const vMat = this.trackMat(
        new THREE.MeshPhysicalMaterial({
          color: fs.color,
          roughness: 0.28,
          metalness: 0.12,
          clearcoat: 0.72,
        })
      );

      for (const wx of [-12, 12]) {
        for (const wz of [-8.8, 8.8]) {
          const wg = new THREE.Group();
          wg.position.set(wx, flyWheelRadius, wz);
          wg.add(new THREE.Mesh(flyWheelGeo, this.sharedTireMat));
          wg.add(new THREE.Mesh(flyRimGeo, this.sharedRimMat));
          vg.add(wg);
          wheels.push(wg);
        }
      }

      const body = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(38, fs.isSuv ? 10 : 8.2, 17)),
        vMat
      );
      body.position.y = fs.isSuv ? 8.6 : 7.5;
      body.castShadow = true;
      vg.add(body);

      const cab = new THREE.Mesh(
        this.trackGeo(new THREE.BoxGeometry(fs.isSuv ? 24 : 20, 6.4, 14.5)),
        this.sharedCabinGlassMat
      );
      cab.position.set(1.5, fs.isSuv ? 16.2 : 14.2, 0);
      vg.add(cab);

      for (const zSign of [-1, 1]) {
        const hl = new THREE.Mesh(flyHlGeo, this.sharedHeadLightMat);
        hl.position.set(-19.2, 7.6, zSign * 5.8);
        vg.add(hl);
      }

      const initWorldX = FLYOVER_INIT_X + fs.localX;
      const pose = computeFlyoverVehiclePose(fs.localX, fs.direction, {
        deckY,
        flatHalf,
        rampHoriz,
        mergeSpan,
        groundAbsZ: 48,
        deckAbsZ: 11,
      });
      vg.position.set(initWorldX, pose.y, pose.z);
      vg.rotation.y = (fs.direction === 1 ? Math.PI : 0) + pose.yawOffset;
      vg.rotation.z = pose.pitchZ;

      this.scene.add(vg);
      this.flyoverVehicles.push({
        group: vg,
        wheels,
        wheelRadius: flyWheelRadius,
        x: initWorldX,
        direction: fs.direction,
        speedKmh: fs.speedKmh,
      });
    }

    this.scene.add(flyoverGroup);
    this.scrollingProps.push(flyoverGroup);
  }

  private buildWheel(x: number, z: number, recordHeroWheel = true): THREE.Group {
    const wheelGroup = new THREE.Group();
    wheelGroup.position.set(x, 0.48, z);

    const tireMat = this.sharedTireMat;
    const rimMat = this.sharedRimMat;
    const hubMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x334155,
        roughness: 0.38,
        metalness: 0.75,
      })
    );

    const tireGeo = this.trackGeo(new THREE.CylinderGeometry(0.48, 0.48, 0.3, 24));
    tireGeo.rotateX(Math.PI / 2);
    const tire = new THREE.Mesh(tireGeo, tireMat);
    tire.castShadow = true;
    tire.receiveShadow = true;
    wheelGroup.add(tire);

    const rimGeo = this.trackGeo(new THREE.CylinderGeometry(0.28, 0.28, 0.315, 20));
    rimGeo.rotateX(Math.PI / 2);
    const rim = new THREE.Mesh(rimGeo, rimMat);
    wheelGroup.add(rim);

    const spokeGeo = this.trackGeo(new THREE.BoxGeometry(0.5, 0.055, 0.33));
    const spoke1 = new THREE.Mesh(spokeGeo, hubMat);
    const spoke2 = new THREE.Mesh(spokeGeo, hubMat);
    spoke2.rotation.z = Math.PI / 2;
    wheelGroup.add(spoke1, spoke2);

    const hubGeo = this.trackGeo(new THREE.CylinderGeometry(0.11, 0.11, 0.345, 12));
    hubGeo.rotateX(Math.PI / 2);
    const hub = new THREE.Mesh(hubGeo, hubMat);
    wheelGroup.add(hub);

    if (recordHeroWheel) {
      this.heroWheels.push(wheelGroup);
    }

    return wheelGroup;
  }

  private buildTruck(): void {
    this.truckGroup = new THREE.Group();
    this.truckGroup.position.set(0, 0, HERO_DEFAULT_LANE_Z);
    this.truckGroup.scale.setScalar(TRUCK_SCALE);
    this.scene.add(this.truckGroup);

    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();

    const shadowTex = this.trackTex(createContactShadowTexture());
    const contactGeo = this.trackGeo(new THREE.PlaneGeometry(10.8, 3.9));
    const contactMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        map: shadowTex,
        transparent: true,
        opacity: 0.68,
        depthWrite: false,
      })
    );
    const contactMesh = new THREE.Mesh(contactGeo, contactMat);
    contactMesh.rotation.x = -Math.PI / 2;
    contactMesh.position.set(-0.25, 0.015, 0);
    this.truckGroup.add(contactMesh);

    this.cargoInteriorLight = new THREE.PointLight(0xbae6fd, 2.0, 95, 1.4);
    this.cargoInteriorLight.position.set(1.2, 2.55, 0);
    this.truckGroup.add(this.cargoInteriorLight);

    const chassisSteelMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x1e293b,
        roughness: 0.52,
        metalness: 0.72,
      })
    );
    const brushedAlumMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xe2e8f0,
        roughness: 0.26,
        metalness: 0.85,
      })
    );
    const cabPaintMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({
        color: 0xf8fafc,
        roughness: 0.22,
        metalness: 0.15,
        clearcoat: 0.85,
        clearcoatRoughness: 0.12,
      })
    );
    this.cabAccentMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: this.visualState.accentHex ?? 0x0284c7,
        roughness: 0.3,
        metalness: 0.25,
      })
    );
    const glassMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({
        color: 0x93c5fd,
        roughness: 0.08,
        metalness: 0.05,
        transparent: true,
        opacity: 0.34,
        depthWrite: false,
      })
    );

    // 1. Chassis Frame
    const railGeo = this.trackGeo(new THREE.BoxGeometry(8.9, 0.22, 0.14));
    const leftRail = new THREE.Mesh(railGeo, chassisSteelMat);
    leftRail.position.set(-0.2, 0.78, -0.72);
    leftRail.castShadow = true;
    this.truckGroup.add(leftRail);

    const rightRail = new THREE.Mesh(railGeo, chassisSteelMat);
    rightRail.position.set(-0.2, 0.78, 0.72);
    rightRail.castShadow = true;
    this.truckGroup.add(rightRail);

    const tankGeo = this.trackGeo(new THREE.CylinderGeometry(0.24, 0.24, 1.1, 16));
    tankGeo.rotateZ(Math.PI / 2);
    const tank = new THREE.Mesh(tankGeo, brushedAlumMat);
    tank.position.set(-1.35, 0.66, 0.92);
    tank.castShadow = true;
    this.truckGroup.add(tank);

    const bumperGeo = this.trackGeo(new THREE.BoxGeometry(0.22, 0.2, 2.38));
    const rearBumper = new THREE.Mesh(bumperGeo, chassisSteelMat);
    rearBumper.position.set(4.26, 0.68, 0);
    rearBumper.castShadow = true;
    this.truckGroup.add(rearBumper);

    const wheelXs = [-3.45, 2.15, 3.25];
    for (const wx of wheelXs) {
      this.truckGroup.add(this.buildWheel(wx, -1.06, true));
      this.truckGroup.add(this.buildWheel(wx, 1.06, true));
    }

    const fenderGeo = this.trackGeo(new THREE.BoxGeometry(2.35, 0.08, 0.42));
    for (const zSign of [-1, 1]) {
      const rearFender = new THREE.Mesh(fenderGeo, chassisSteelMat);
      rearFender.position.set(2.7, 1.02, zSign * 1.04);
      this.truckGroup.add(rearFender);
    }

    // 2. Driver Cabin
    const cabGroup = new THREE.Group();
    this.truckGroup.add(cabGroup);

    const lowerCabGeo = this.trackGeo(new THREE.BoxGeometry(2.45, 0.95, 2.24));
    const lowerCab = new THREE.Mesh(lowerCabGeo, cabPaintMat);
    lowerCab.position.set(-3.32, 1.32, 0);
    lowerCab.castShadow = true;
    lowerCab.receiveShadow = true;
    cabGroup.add(lowerCab);

    const frontBumperGeo = this.trackGeo(new THREE.BoxGeometry(0.32, 0.34, 2.3));
    const frontBumper = new THREE.Mesh(frontBumperGeo, chassisSteelMat);
    frontBumper.position.set(-4.52, 0.86, 0);
    cabGroup.add(frontBumper);

    const grilleGeo = this.trackGeo(new THREE.BoxGeometry(0.08, 0.56, 1.48));
    const grille = new THREE.Mesh(grilleGeo, chassisSteelMat);
    grille.position.set(-4.55, 1.34, 0);
    cabGroup.add(grille);

    const cabStripeGeo = this.trackGeo(new THREE.BoxGeometry(2.48, 0.14, 2.26));
    const cabStripe = new THREE.Mesh(cabStripeGeo, this.cabAccentMat);
    cabStripe.position.set(-3.32, 1.72, 0);
    cabGroup.add(cabStripe);

    const hlGeo = this.trackGeo(new THREE.BoxGeometry(0.08, 0.18, 0.32));
    for (const zSign of [-1, 1]) {
      const hl = new THREE.Mesh(hlGeo, this.sharedHeadLightMat);
      hl.position.set(-4.55, 1.15, zSign * 0.82);
      cabGroup.add(hl);
    }

    const roofGeo = this.trackGeo(new THREE.BoxGeometry(1.7, 0.14, 2.2));
    const roof = new THREE.Mesh(roofGeo, cabPaintMat);
    roof.position.set(-2.95, 2.94, 0);
    roof.castShadow = true;
    cabGroup.add(roof);

    const backWallGeo = this.trackGeo(new THREE.BoxGeometry(0.16, 1.2, 2.2));
    const cabBackWall = new THREE.Mesh(backWallGeo, cabPaintMat);
    cabBackWall.position.set(-2.18, 2.34, 0);
    cabGroup.add(cabBackWall);

    const pillarGeo = this.trackGeo(new THREE.BoxGeometry(0.11, 1.28, 0.11));
    for (const zSign of [-1, 1]) {
      const aPillar = new THREE.Mesh(pillarGeo, chassisSteelMat);
      aPillar.position.set(-3.98, 2.34, zSign * 1.04);
      aPillar.rotation.z = -0.38;
      cabGroup.add(aPillar);
    }

    const mirrorGeo = this.trackGeo(new THREE.BoxGeometry(0.1, 0.36, 0.18));
    for (const zSign of [-1, 1]) {
      const mirror = new THREE.Mesh(mirrorGeo, chassisSteelMat);
      mirror.position.set(-3.75, 2.18, zSign * 1.28);
      cabGroup.add(mirror);
    }

    const windshieldGeo = this.trackGeo(new THREE.PlaneGeometry(1.96, 1.15));
    const windshield = new THREE.Mesh(windshieldGeo, glassMat);
    windshield.position.set(-3.98, 2.34, 0);
    windshield.rotation.y = -Math.PI / 2;
    windshield.rotation.x = 0.38;
    windshield.renderOrder = 5;
    cabGroup.add(windshield);

    const sideWinGeo = this.trackGeo(new THREE.PlaneGeometry(1.48, 0.96));
    const rightSideWin = new THREE.Mesh(sideWinGeo, glassMat);
    rightSideWin.position.set(-2.98, 2.34, 1.09);
    rightSideWin.renderOrder = 5;
    cabGroup.add(rightSideWin);

    const leftSideWin = new THREE.Mesh(sideWinGeo, glassMat);
    leftSideWin.position.set(-2.98, 2.34, -1.09);
    leftSideWin.rotation.y = Math.PI;
    leftSideWin.renderOrder = 5;
    cabGroup.add(leftSideWin);

    const interiorMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x334155,
        roughness: 0.75,
        metalness: 0.1,
      })
    );
    const dashGeo = this.trackGeo(new THREE.BoxGeometry(0.55, 0.38, 1.92));
    const dash = new THREE.Mesh(dashGeo, interiorMat);
    dash.position.set(-3.68, 1.88, 0);
    cabGroup.add(dash);

    const seatBackGeo = this.trackGeo(new THREE.BoxGeometry(0.16, 0.8, 0.5));
    const driverSeat = new THREE.Mesh(seatBackGeo, interiorMat);
    driverSeat.position.set(-2.55, 2.15, 0.45);
    driverSeat.rotation.z = 0.12;
    cabGroup.add(driverSeat);

    const wheelRingGeo = this.trackGeo(new THREE.TorusGeometry(0.2, 0.028, 10, 20));
    const steeringWheel = new THREE.Mesh(wheelRingGeo, chassisSteelMat);
    steeringWheel.position.set(-3.36, 2.14, 0.45);
    steeringWheel.rotation.y = Math.PI / 2;
    steeringWheel.rotation.x = 0.45;
    cabGroup.add(steeringWheel);

    // Stylized 3D Driver seated behind steering wheel (Right-Hand Drive z = +0.45, clearly visible from right side & windshield)
    const driverGroup = new THREE.Group();
    driverGroup.position.set(-2.72, 1.88, 0.45);
    cabGroup.add(driverGroup);

    const driverSuitMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x1e3a8a, roughness: 0.65, metalness: 0.1 })
    );
    const driverVestMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.5, metalness: 0.05 })
    );
    const driverSkinMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xd99b66, roughness: 0.6, metalness: 0.02 })
    );
    const driverCapMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.45, metalness: 0.15 })
    );

    const hips = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(0.42, 0.16, 0.42)), driverSuitMat);
    hips.position.set(-0.08, 0.08, 0);
    driverGroup.add(hips);

    const torso = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(0.30, 0.54, 0.44)), driverSuitMat);
    torso.position.set(0.02, 0.40, 0);
    torso.rotation.z = 0.1;
    driverGroup.add(torso);

    const vest = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(0.32, 0.36, 0.45)), driverVestMat);
    vest.position.set(0.02, 0.39, 0);
    vest.rotation.z = 0.1;
    driverGroup.add(vest);

    // Left & Right Arms reaching forward to grip steering wheel
    const armGeo = this.trackGeo(new THREE.BoxGeometry(0.42, 0.11, 0.11));
    const handGeo = this.trackGeo(new THREE.SphereGeometry(0.062, 10, 8));
    for (const zOff of [-0.21, 0.21]) {
      const arm = new THREE.Mesh(armGeo, driverSuitMat);
      arm.position.set(-0.24, 0.44, zOff);
      arm.rotation.z = 0.34;
      arm.rotation.y = zOff > 0 ? 0.16 : -0.16;
      driverGroup.add(arm);

      const hand = new THREE.Mesh(handGeo, driverSkinMat);
      hand.position.set(-0.46, 0.33, zOff * 0.78);
      driverGroup.add(hand);
    }

    const head = new THREE.Mesh(this.trackGeo(new THREE.SphereGeometry(0.16, 14, 12)), driverSkinMat);
    head.position.set(-0.02, 0.81, 0);
    driverGroup.add(head);

    const capCrown = new THREE.Mesh(
      this.trackGeo(new THREE.CylinderGeometry(0.165, 0.175, 0.12, 12)),
      driverCapMat
    );
    capCrown.position.set(-0.02, 0.93, 0);
    driverGroup.add(capCrown);

    const capBrim = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(0.18, 0.03, 0.26)), driverCapMat);
    capBrim.position.set(-0.18, 0.89, 0);
    driverGroup.add(capBrim);

    // R&C LOGISTICS Cab Door Badges & Roof Headboard Plaque
    const cabBadgeTex = this.trackTex(createCabLogisticsBadgeTexture(maxAniso));
    const cabBadgeMat = this.trackMat(
      new THREE.MeshStandardMaterial({ map: cabBadgeTex, roughness: 0.35, metalness: 0.12 })
    );
    const doorBadgeGeo = this.trackGeo(new THREE.PlaneGeometry(1.36, 0.34));
    const rightDoorBadge = new THREE.Mesh(doorBadgeGeo, cabBadgeMat);
    rightDoorBadge.position.set(-3.16, 1.36, 1.132);
    cabGroup.add(rightDoorBadge);

    const leftDoorBadge = new THREE.Mesh(doorBadgeGeo, cabBadgeMat);
    leftDoorBadge.position.set(-3.16, 1.36, -1.132);
    leftDoorBadge.rotation.y = Math.PI;
    cabGroup.add(leftDoorBadge);

    const roofPlaque = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(0.1, 0.26, 1.56)),
      cabBadgeMat
    );
    roofPlaque.position.set(-3.78, 3.04, 0);
    cabGroup.add(roofPlaque);

    // 3. Driver Cabin Gateway Unit (#GW-01) mounted cleanly left-of-center so Driver stays unobstructed
    const gatewayGroup = new THREE.Group();
    gatewayGroup.position.set(-3.45, 2.12, -0.34);
    cabGroup.add(gatewayGroup);

    const gwBoxGeo = this.trackGeo(new THREE.BoxGeometry(0.28, 0.24, 0.44));
    const gwBoxMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x0f172a,
        roughness: 0.35,
        metalness: 0.65,
      })
    );
    const gwBox = new THREE.Mesh(gwBoxGeo, gwBoxMat);
    gwBox.userData.focusTarget = 'cabin';
    gatewayGroup.add(gwBox);
    this.interactables.push(gwBox);

    this.gatewayScreen = createGatewayScreenTexture();
    this.trackTex(this.gatewayScreen.texture);
    const gwScreenGeo = this.trackGeo(new THREE.PlaneGeometry(0.38, 0.19));
    const gwScreenMat = this.trackMat(
      new THREE.MeshBasicMaterial({ map: this.gatewayScreen.texture })
    );
    const gwScreenMesh = new THREE.Mesh(gwScreenGeo, gwScreenMat);
    gwScreenMesh.position.set(0.02, 0.01, 0.225);
    gatewayGroup.add(gwScreenMesh);

    const gwAntGeo = this.trackGeo(new THREE.CylinderGeometry(0.014, 0.022, 0.42, 8));
    const gwAnt = new THREE.Mesh(gwAntGeo, chassisSteelMat);
    gwAnt.position.set(0.06, 0.31, -0.12);
    gatewayGroup.add(gwAnt);

    const gwBeaconGeo = this.trackGeo(new THREE.SphereGeometry(0.075, 16, 12));
    this.gatewayBeaconMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x10b981,
        emissive: 0x10b981,
        emissiveIntensity: 1.4,
        roughness: 0.2,
      })
    );
    const gwBeacon = new THREE.Mesh(gwBeaconGeo, this.gatewayBeaconMat);
    gwBeacon.position.set(0, 0.17, 0.1);
    gatewayGroup.add(gwBeacon);

    // 4. Cold-Storage Insulated Container
    const containerGroup = new THREE.Group();
    this.truckGroup.add(containerGroup);

    const wallTex = this.trackTex(createContainerWallTexture(maxAniso));
    const containerOuterMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map: wallTex,
        roughness: 0.42,
        metalness: 0.12,
      })
    );
    const containerInnerMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xe2e8f0,
        roughness: 0.55,
        metalness: 0.2,
      })
    );

    const floorGeo = this.trackGeo(new THREE.BoxGeometry(6.1, 0.18, 2.42));
    const cFloor = new THREE.Mesh(floorGeo, brushedAlumMat);
    cFloor.position.set(1.2, 0.98, 0);
    cFloor.castShadow = true;
    cFloor.receiveShadow = true;
    containerGroup.add(cFloor);

    const cRoofGeo = this.trackGeo(new THREE.BoxGeometry(6.1, 0.16, 2.42));
    const cRoof = new THREE.Mesh(cRoofGeo, containerInnerMat);
    cRoof.position.set(1.2, 3.22, 0);
    cRoof.castShadow = true;
    containerGroup.add(cRoof);

    // Roof livery stripe + Always-Visible R&C LOGISTICS Top Header Banner (even with Cutaway ON)
    const roofStripeGeo = this.trackGeo(new THREE.BoxGeometry(5.9, 0.04, 0.42));
    const roofStripe = new THREE.Mesh(roofStripeGeo, this.cabAccentMat);
    roofStripe.position.set(1.2, 3.31, 0);
    containerGroup.add(roofStripe);

    const topBannerGeo = this.trackGeo(new THREE.PlaneGeometry(3.4, 0.34));
    const rightTopBanner = new THREE.Mesh(topBannerGeo, cabBadgeMat);
    rightTopBanner.position.set(1.2, 3.24, 1.22);
    containerGroup.add(rightTopBanner);

    const leftTopBanner = new THREE.Mesh(topBannerGeo, cabBadgeMat);
    leftTopBanner.position.set(1.2, 3.24, -1.22);
    leftTopBanner.rotation.y = Math.PI;
    containerGroup.add(leftTopBanner);

    const frontWallGeo = this.trackGeo(new THREE.BoxGeometry(0.16, 2.16, 2.42));
    const cFrontWall = new THREE.Mesh(frontWallGeo, containerInnerMat);
    cFrontWall.position.set(-1.77, 2.1, 0);
    cFrontWall.castShadow = true;
    containerGroup.add(cFrontWall);

    const sideWallGeo = this.trackGeo(new THREE.BoxGeometry(6.1, 2.16, 0.12));
    const leftWall = new THREE.Mesh(sideWallGeo, containerOuterMat);
    leftWall.position.set(1.2, 2.1, -1.15);
    leftWall.castShadow = true;
    leftWall.receiveShadow = true;
    containerGroup.add(leftWall);

    this.cutawayWallMesh = new THREE.Mesh(sideWallGeo, containerOuterMat);
    this.cutawayWallMesh.position.set(1.2, 2.1, 1.15);
    this.cutawayWallMesh.castShadow = true;
    containerGroup.add(this.cutawayWallMesh);

    const cutawayGlassGeo = this.trackGeo(new THREE.PlaneGeometry(5.85, 1.98));
    const cutawayGlassMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({
        color: 0xe0f2fe,
        roughness: 0.1,
        metalness: 0.05,
        transparent: true,
        opacity: 0.14,
        depthWrite: false,
      })
    );
    this.cutawayGlassMesh = new THREE.Mesh(cutawayGlassGeo, cutawayGlassMat);
    this.cutawayGlassMesh.position.set(1.2, 2.1, 1.18);
    this.cutawayGlassMesh.renderOrder = 4;
    containerGroup.add(this.cutawayGlassMesh);

    const frameBarLong = this.trackGeo(new THREE.BoxGeometry(6.14, 0.1, 0.1));
    for (const yPos of [1.04, 3.18]) {
      for (const zPos of [-1.18, 1.18]) {
        const rail = new THREE.Mesh(frameBarLong, brushedAlumMat);
        rail.position.set(1.2, yPos, zPos);
        containerGroup.add(rail);
      }
    }
    const postGeo = this.trackGeo(new THREE.BoxGeometry(0.12, 2.24, 0.12));
    for (const xPos of [-1.81, 4.21]) {
      for (const zPos of [-1.18, 1.18]) {
        const post = new THREE.Mesh(postGeo, brushedAlumMat);
        post.position.set(xPos, 2.11, zPos);
        containerGroup.add(post);
      }
    }

    const cryoGroup = new THREE.Group();
    cryoGroup.position.set(-2.06, 2.66, 0);
    containerGroup.add(cryoGroup);

    const cryoHousingGeo = this.trackGeo(new THREE.BoxGeometry(0.5, 0.82, 1.62));
    const cryoHousing = new THREE.Mesh(cryoHousingGeo, cabPaintMat);
    cryoHousing.castShadow = true;
    cryoGroup.add(cryoHousing);

    const grilleRingGeo = this.trackGeo(new THREE.TorusGeometry(0.25, 0.03, 10, 24));
    const grilleRing = new THREE.Mesh(grilleRingGeo, chassisSteelMat);
    grilleRing.position.set(-0.26, 0, 0);
    grilleRing.rotation.y = Math.PI / 2;
    cryoGroup.add(grilleRing);

    this.coolingFanGroup = new THREE.Group();
    this.coolingFanGroup.position.set(-0.26, 0, 0);
    cryoGroup.add(this.coolingFanGroup);

    const bladeGeo = this.trackGeo(new THREE.BoxGeometry(0.02, 0.42, 0.08));
    for (let i = 0; i < 3; i++) {
      const blade = new THREE.Mesh(bladeGeo, this.cabAccentMat);
      blade.rotation.x = (i * Math.PI) / 3;
      this.coolingFanGroup.add(blade);
    }

    const thermalBoxGeo = this.trackGeo(new THREE.BoxGeometry(5.65, 1.95, 2.05));
    this.cargoThermalOverlayMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xbae6fd,
        transparent: true,
        opacity: 0.08,
        depthWrite: false,
      })
    );
    const thermalOverlay = new THREE.Mesh(thermalBoxGeo, this.cargoThermalOverlayMat);
    thermalOverlay.position.set(1.2, 2.06, 0);
    thermalOverlay.renderOrder = 3;
    containerGroup.add(thermalOverlay);

    // 5. Medical Cold-Storage Cargo Pallets, Vaccine Cryo-Boxes & LN2 Dewars
    const crateTex = this.trackTex(createPharmaCrateTexture(maxAniso));
    const crateMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map: crateTex,
        roughness: 0.45,
        metalness: 0.06,
      })
    );
    const blueCryoMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x0284c7,
        roughness: 0.35,
        metalness: 0.15,
      })
    );
    const strapMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfacc15,
        roughness: 0.5,
      })
    );
    const palletMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x64748b,
        roughness: 0.6,
        metalness: 0.55,
      })
    );

    const palletGeo = this.trackGeo(new THREE.BoxGeometry(1.15, 0.1, 0.85));
    const crateGeo = this.trackGeo(new THREE.BoxGeometry(0.52, 0.48, 0.72));
    const dewarGeo = this.trackGeo(new THREE.CylinderGeometry(0.18, 0.18, 0.62, 12));
    const strapGeo = this.trackGeo(new THREE.BoxGeometry(1.18, 0.04, 0.08));

    const palletPositions = [
      { x: -0.7, z: -0.5 },
      { x: -0.7, z: 0.5 },
      { x: 0.85, z: -0.5 },
      { x: 0.85, z: 0.5 },
      { x: 2.45, z: -0.5 },
      { x: 2.45, z: 0.5 },
    ];

    for (let idx = 0; idx < palletPositions.length; idx++) {
      const p = palletPositions[idx];
      const pallet = new THREE.Mesh(palletGeo, palletMat);
      pallet.position.set(p.x, 1.12, p.z);
      pallet.receiveShadow = true;
      containerGroup.add(pallet);

      const strap = new THREE.Mesh(strapGeo, strapMat);
      strap.position.set(p.x, 2.15, p.z);
      containerGroup.add(strap);

      for (const dx of [-0.28, 0.28]) {
        for (const dy of [0.29, 0.78]) {
          if (idx === 4 && dy > 0.5 && dx > 0) {
            const dewar = new THREE.Mesh(dewarGeo, brushedAlumMat);
            dewar.position.set(p.x + dx, 1.12 + dy, p.z);
            containerGroup.add(dewar);
          } else {
            const mat = (idx + (dx > 0 ? 1 : 0)) % 3 === 1 ? blueCryoMat : crateMat;
            const crate = new THREE.Mesh(crateGeo, mat);
            crate.position.set(p.x + dx, 1.12 + dy, p.z);
            crate.castShadow = true;
            crate.receiveShadow = true;
            containerGroup.add(crate);
          }
        }
      }
    }

    // 6. Container Wireless Sensor Node (#CN-04) inside Container
    const nodeGroup = new THREE.Group();
    nodeGroup.position.set(0.95, 2.74, -0.92);
    containerGroup.add(nodeGroup);

    const nodeBodyGeo = this.trackGeo(new THREE.BoxGeometry(0.38, 0.28, 0.14));
    const nodeBodyMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x0f172a,
        roughness: 0.3,
        metalness: 0.6,
      })
    );
    const nodeBody = new THREE.Mesh(nodeBodyGeo, nodeBodyMat);
    nodeBody.userData.focusTarget = 'node';
    nodeGroup.add(nodeBody);
    this.interactables.push(nodeBody);

    const probeGeo = this.trackGeo(new THREE.CylinderGeometry(0.018, 0.014, 0.3, 10));
    const probe = new THREE.Mesh(probeGeo, brushedAlumMat);
    probe.position.set(-0.1, -0.26, 0.02);
    nodeGroup.add(probe);

    const nodeAntGeo = this.trackGeo(new THREE.CylinderGeometry(0.012, 0.018, 0.26, 8));
    const nodeAnt = new THREE.Mesh(nodeAntGeo, chassisSteelMat);
    nodeAnt.position.set(0.12, 0.24, 0.02);
    nodeGroup.add(nodeAnt);

    const ledGeo = this.trackGeo(new THREE.SphereGeometry(0.065, 16, 12));
    this.nodeLedMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x10b981,
        emissive: 0x10b981,
        emissiveIntensity: 1.6,
        roughness: 0.2,
      })
    );
    const nodeLed = new THREE.Mesh(ledGeo, this.nodeLedMat);
    nodeLed.position.set(0, 0.02, 0.09);
    nodeGroup.add(nodeLed);

    const haloGeo = this.trackGeo(new THREE.RingGeometry(0.11, 0.15, 24));
    this.nodeHaloMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: 0x0ea5e9,
        transparent: true,
        opacity: 0.75,
        side: THREE.DoubleSide,
      })
    );
    const nodeHalo = new THREE.Mesh(haloGeo, this.nodeHaloMat);
    nodeHalo.position.set(0, 0.02, 0.095);
    nodeGroup.add(nodeHalo);

    // 7. Rear Double Insulated Doors + Reed Tamper Sensor (#DR-01)
    const doorPanelGeo = this.trackGeo(new THREE.BoxGeometry(0.11, 2.08, 1.12));
    const lockBarGeo = this.trackGeo(new THREE.CylinderGeometry(0.025, 0.025, 1.98, 10));
    const doorLabelMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xf1f5f9,
        roughness: 0.38,
        metalness: 0.15,
      })
    );

    this.leftDoorPivot = new THREE.Group();
    this.leftDoorPivot.position.set(4.21, 2.1, -1.14);
    containerGroup.add(this.leftDoorPivot);

    const leftDoorMesh = new THREE.Mesh(doorPanelGeo, doorLabelMat);
    leftDoorMesh.position.set(0, 0, 0.56);
    leftDoorMesh.castShadow = true;
    leftDoorMesh.userData.isDoor = true;
    this.leftDoorPivot.add(leftDoorMesh);
    this.interactables.push(leftDoorMesh);

    const leftLockBar = new THREE.Mesh(lockBarGeo, brushedAlumMat);
    leftLockBar.position.set(0.075, 0, 0.88);
    this.leftDoorPivot.add(leftLockBar);

    this.rightDoorPivot = new THREE.Group();
    this.rightDoorPivot.position.set(4.21, 2.1, 1.14);
    containerGroup.add(this.rightDoorPivot);

    const rightDoorMesh = new THREE.Mesh(doorPanelGeo, doorLabelMat);
    rightDoorMesh.position.set(0, 0, -0.56);
    rightDoorMesh.castShadow = true;
    rightDoorMesh.userData.isDoor = true;
    this.rightDoorPivot.add(rightDoorMesh);
    this.interactables.push(rightDoorMesh);

    const rightLockBar = new THREE.Mesh(lockBarGeo, brushedAlumMat);
    rightLockBar.position.set(0.075, 0, -0.88);
    this.rightDoorPivot.add(rightLockBar);

    const reedGroup = new THREE.Group();
    reedGroup.position.set(4.23, 3.12, 0);
    containerGroup.add(reedGroup);

    const reedBoxGeo = this.trackGeo(new THREE.BoxGeometry(0.14, 0.12, 0.28));
    const reedBox = new THREE.Mesh(reedBoxGeo, nodeBodyMat);
    reedGroup.add(reedBox);

    const reedLedGeo = this.trackGeo(new THREE.SphereGeometry(0.055, 14, 12));
    this.doorSensorLedMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x10b981,
        emissive: 0x10b981,
        emissiveIntensity: 1.5,
      })
    );
    const reedLed = new THREE.Mesh(reedLedGeo, this.doorSensorLedMat);
    reedLed.position.set(0.08, 0, 0);
    reedGroup.add(reedLed);

    // 8. Wireless RF Link inside truckGroup
    this.rfCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.95, 2.86, -0.82),
      new THREE.Vector3(-0.6, 2.94, -0.68),
      new THREE.Vector3(-2.05, 2.88, -0.56),
      new THREE.Vector3(-3.39, 2.46, -0.46),
    ]);
    const rfTubeGeo = this.trackGeo(new THREE.TubeGeometry(this.rfCurve, 36, 0.022, 8, false));
    this.rfTubeMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x0ea5e9,
        emissive: 0x0ea5e9,
        emissiveIntensity: 0.7,
        transparent: true,
        opacity: 0.55,
      })
    );
    const rfTube = new THREE.Mesh(rfTubeGeo, this.rfTubeMat);
    this.truckGroup.add(rfTube);

    const pulseGeo = this.trackGeo(new THREE.SphereGeometry(0.068, 12, 10));
    this.rfPulseMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: 0x38bdf8 })
    );
    for (let i = 0; i < 5; i++) {
      const pulse = new THREE.Mesh(pulseGeo, this.rfPulseMat);
      this.truckGroup.add(pulse);
      this.rfPulseMeshes.push(pulse);
    }
  }

  private buildTwoWheeler(spec: {
    bodyColor: number;
    helmetColor: number;
    laneZ: number;
    x: number;
    cruiseKmh: number;
    minTrafficTier: 0 | 1 | 2;
  }): TrafficVehicleRuntime {
    const dir: -1 | 1 = spec.laneZ < 0 ? 1 : -1;
    const group = new THREE.Group();
    group.position.set(spec.x, 0, spec.laneZ);
    group.rotation.y = dir === 1 ? Math.PI : 0;
    const wheels: THREE.Group[] = [];

    const bodyMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({
        color: spec.bodyColor,
        roughness: 0.3,
        metalness: 0.35,
      })
    );
    const riderMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.7 })
    );
    const helmetMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({
        color: spec.helmetColor,
        roughness: 0.2,
        clearcoat: 0.8,
      })
    );
    const brakeLightMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xef4444,
        emissive: 0xdc2626,
        emissiveIntensity: 0.75,
      })
    );

    const wheelRadius = 3.8;
    const wheelGeo = this.trackGeo(new THREE.CylinderGeometry(wheelRadius, wheelRadius, 1.8, 14));
    wheelGeo.rotateX(Math.PI / 2);
    const rimGeo = this.trackGeo(new THREE.CylinderGeometry(2.3, 2.3, 1.95, 10));
    rimGeo.rotateX(Math.PI / 2);
    const spokeGeo = this.trackGeo(new THREE.BoxGeometry(4.0, 0.5, 2.05));

    for (const wx of [-8.8, 8.8]) {
      const wg = new THREE.Group();
      wg.position.set(wx, wheelRadius, 0);
      wg.add(new THREE.Mesh(wheelGeo, this.sharedTireMat));
      wg.add(new THREE.Mesh(rimGeo, this.sharedRimMat));
      wg.add(new THREE.Mesh(spokeGeo, this.sharedTireMat));
      group.add(wg);
      wheels.push(wg);
    }

    // Scooter / Motorcycle chassis + front fork + seat + rider with helmet
    const chassisGeo = this.trackGeo(new THREE.BoxGeometry(16, 4.2, 4.4));
    const chassis = new THREE.Mesh(chassisGeo, bodyMat);
    chassis.position.set(0, 7.2, 0);
    chassis.castShadow = true;
    group.add(chassis);

    const forkGeo = this.trackGeo(new THREE.BoxGeometry(2.6, 8.5, 3.2));
    const fork = new THREE.Mesh(forkGeo, bodyMat);
    fork.position.set(-7.6, 10.0, 0);
    fork.rotation.z = 0.28;
    group.add(fork);

    const barGeo = this.trackGeo(new THREE.BoxGeometry(1.4, 1.0, 8.2));
    const handleBar = new THREE.Mesh(barGeo, this.sharedTireMat);
    handleBar.position.set(-8.6, 14.0, 0);
    group.add(handleBar);

    const hlGeo = this.trackGeo(new THREE.BoxGeometry(1.2, 1.8, 2.4));
    const hl = new THREE.Mesh(hlGeo, this.sharedHeadLightMat);
    hl.position.set(-9.4, 11.4, 0);
    group.add(hl);

    const bl = new THREE.Mesh(hlGeo, brakeLightMat);
    bl.position.set(8.4, 8.6, 0);
    group.add(bl);

    const torsoGeo = this.trackGeo(new THREE.BoxGeometry(4.4, 6.8, 4.8));
    const torso = new THREE.Mesh(torsoGeo, riderMat);
    torso.position.set(1.2, 13.0, 0);
    torso.rotation.z = 0.22;
    torso.castShadow = true;
    group.add(torso);

    const helmetGeo = this.trackGeo(new THREE.SphereGeometry(2.3, 12, 10));
    const helmet = new THREE.Mesh(helmetGeo, helmetMat);
    helmet.position.set(0.2, 18.2, 0);
    helmet.castShadow = true;
    group.add(helmet);

    this.scene.add(group);
    const agent: TrafficAgentState = {
      id: `bike-${this.trafficAgents.length}`,
      x: spec.x,
      laneZ: spec.laneZ,
      targetLaneZ: spec.laneZ,
      direction: dir,
      halfLength: 16,
      cruiseKmh: spec.cruiseKmh,
      currentKmh: spec.cruiseKmh,
      minTrafficTier: spec.minTrafficTier,
      visible: true,
      braking: false,
      laneChangeTimer: 0,
    };
    this.trafficAgents.push(agent);
    return {
      group,
      wheels,
      brakeLightMat,
      wheelRadius,
      agent,
    };
  }

  private buildThreeWheeler(spec: {
    laneZ: number;
    x: number;
    cruiseKmh: number;
    minTrafficTier: 0 | 1 | 2;
  }): TrafficVehicleRuntime {
    // Classic Indian Green & Yellow Auto-Rickshaw
    const dir: -1 | 1 = spec.laneZ < 0 ? 1 : -1;
    const group = new THREE.Group();
    group.position.set(spec.x, 0, spec.laneZ);
    group.rotation.y = dir === 1 ? Math.PI : 0;
    const wheels: THREE.Group[] = [];

    const greenMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({
        color: 0x15803d,
        roughness: 0.35,
        metalness: 0.2,
      })
    );
    const yellowCanopyMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xfacc15,
        roughness: 0.45,
        metalness: 0.08,
      })
    );
    const brakeLightMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xef4444,
        emissive: 0xdc2626,
        emissiveIntensity: 0.75,
      })
    );

    const wheelRadius = 3.6;
    const wheelGeo = this.trackGeo(new THREE.CylinderGeometry(wheelRadius, wheelRadius, 2.2, 14));
    wheelGeo.rotateX(Math.PI / 2);
    const rimGeo = this.trackGeo(new THREE.CylinderGeometry(2.0, 2.0, 2.3, 10));
    rimGeo.rotateX(Math.PI / 2);
    const spokeGeo = this.trackGeo(new THREE.BoxGeometry(3.8, 0.55, 2.4));

    // 1 front wheel + 2 rear wheels
    const wheelCoords: Array<[number, number]> = [
      [-11.5, 0],
      [9.5, -7.2],
      [9.5, 7.2],
    ];
    for (const [wx, wz] of wheelCoords) {
      const wg = new THREE.Group();
      wg.position.set(wx, wheelRadius, wz);
      wg.add(new THREE.Mesh(wheelGeo, this.sharedTireMat));
      wg.add(new THREE.Mesh(rimGeo, this.sharedRimMat));
      wg.add(new THREE.Mesh(spokeGeo, this.sharedTireMat));
      group.add(wg);
      wheels.push(wg);
    }

    // Green lower auto body + rear passenger cabin
    const bodyGeo = this.trackGeo(new THREE.BoxGeometry(26, 7.5, 14.2));
    const body = new THREE.Mesh(bodyGeo, greenMat);
    body.position.set(0, 7.4, 0);
    body.castShadow = true;
    body.receiveShadow = true;
    group.add(body);

    // Front apron / cowl
    const noseGeo = this.trackGeo(new THREE.BoxGeometry(6.5, 8.8, 9.6));
    const nose = new THREE.Mesh(noseGeo, greenMat);
    nose.position.set(-10.8, 8.5, 0);
    nose.castShadow = true;
    group.add(nose);

    // Windshield frame + yellow canopy roof
    const windGeo = this.trackGeo(new THREE.BoxGeometry(1.2, 6.6, 11.2));
    const wind = new THREE.Mesh(windGeo, this.sharedCabinGlassMat);
    wind.position.set(-8.6, 14.8, 0);
    wind.rotation.z = 0.16;
    group.add(wind);

    const canopyGeo = this.trackGeo(new THREE.BoxGeometry(24.5, 7.8, 13.8));
    const canopy = new THREE.Mesh(canopyGeo, yellowCanopyMat);
    canopy.position.set(1.2, 15.2, 0);
    canopy.castShadow = true;
    group.add(canopy);

    // Single center headlight + rear brake lights
    const hlGeo = this.trackGeo(new THREE.CylinderGeometry(1.4, 1.4, 1.0, 12));
    hlGeo.rotateZ(Math.PI / 2);
    const hl = new THREE.Mesh(hlGeo, this.sharedHeadLightMat);
    hl.position.set(-14.2, 8.6, 0);
    group.add(hl);

    const blGeo = this.trackGeo(new THREE.BoxGeometry(0.8, 1.6, 2.2));
    for (const zSign of [-1, 1]) {
      const bl = new THREE.Mesh(blGeo, brakeLightMat);
      bl.position.set(13.2, 7.8, zSign * 5.2);
      group.add(bl);
    }

    this.scene.add(group);
    const agent: TrafficAgentState = {
      id: `auto-${this.trafficAgents.length}`,
      x: spec.x,
      laneZ: spec.laneZ,
      targetLaneZ: spec.laneZ,
      direction: dir,
      halfLength: 18,
      cruiseKmh: spec.cruiseKmh,
      currentKmh: spec.cruiseKmh,
      minTrafficTier: spec.minTrafficTier,
      visible: true,
      braking: false,
      laneChangeTimer: 0,
    };
    this.trafficAgents.push(agent);
    return {
      group,
      wheels,
      brakeLightMat,
      wheelRadius,
      agent,
    };
  }

  private buildTrafficVehicle(spec: {
    type: 'sedan' | 'suv' | 'van' | 'bus' | 'police';
    bodyColor: number;
    laneZ: number;
    x: number;
    cruiseKmh: number;
    minTrafficTier: 0 | 1 | 2;
  }): TrafficVehicleRuntime {
    const dir: -1 | 1 = spec.laneZ < 0 ? 1 : -1;
    const group = new THREE.Group();
    group.position.set(spec.x, 0, spec.laneZ);
    group.rotation.y = dir === 1 ? Math.PI : 0;
    const wheels: THREE.Group[] = [];

    const isPolice = spec.type === 'police';
    const isBus = spec.type === 'bus';
    const isVan = spec.type === 'van';
    const isSuv = spec.type === 'suv' || isPolice;

    const bodyMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({
        color: isPolice ? 0xf8fafc : spec.bodyColor,
        roughness: 0.28,
        metalness: 0.22,
        clearcoat: 0.7,
      })
    );
    const brakeLightMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xef4444,
        emissive: 0xdc2626,
        emissiveIntensity: 0.75,
      })
    );

    const length = isBus ? 92 : isVan ? 64 : isSuv ? 54 : 48;
    const width = isBus ? 24 : 21;
    const bodyHeight = isBus ? 21 : isVan ? 17 : isSuv ? 10.5 : 8.0;
    const wheelRadius = isBus ? 5.2 : 4.1;

    const lowerGeo = this.trackGeo(new THREE.BoxGeometry(length, bodyHeight, width));
    const lowerMesh = new THREE.Mesh(lowerGeo, bodyMat);
    lowerMesh.position.y = wheelRadius + bodyHeight / 2 - 0.8;
    lowerMesh.castShadow = true;
    lowerMesh.receiveShadow = true;
    group.add(lowerMesh);

    if (isBus) {
      // RTC / Hyderabad Metro City Bus windows & roof stripe
      const winGeo = this.trackGeo(new THREE.BoxGeometry(length - 8, 7.2, width + 0.4));
      const winMesh = new THREE.Mesh(winGeo, this.sharedCabinGlassMat);
      winMesh.position.y = wheelRadius + bodyHeight - 4.5;
      group.add(winMesh);
    } else {
      const cabinLen = isVan ? length * 0.72 : length * 0.56;
      const cabinH = isVan ? 8.2 : isSuv ? 8.4 : 7.0;
      const cabinGeo = this.trackGeo(new THREE.BoxGeometry(cabinLen, cabinH, width - 2.4));
      const cabinMesh = new THREE.Mesh(cabinGeo, this.sharedCabinGlassMat);
      cabinMesh.position.set(
        isVan ? 4 : 2,
        wheelRadius + bodyHeight + cabinH / 2 - 1.2,
        0
      );
      cabinMesh.castShadow = true;
      group.add(cabinMesh);
    }

    if (isPolice) {
      // Hyderabad Traffic Police navy side band + flashing red/blue lightbar
      const stripeMat = this.trackMat(
        new THREE.MeshStandardMaterial({ color: 0x1e3a8a, roughness: 0.35 })
      );
      const stripeGeo = this.trackGeo(new THREE.BoxGeometry(length + 0.4, 3.0, width + 0.5));
      const stripe = new THREE.Mesh(stripeGeo, stripeMat);
      stripe.position.y = wheelRadius + 5.2;
      group.add(stripe);

      const barY = wheelRadius + bodyHeight + 7.6;
      const redMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: 0xef4444,
          emissive: 0xef4444,
          emissiveIntensity: 2.0,
        })
      );
      const blueMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: 0x3b82f6,
          emissive: 0x2563eb,
          emissiveIntensity: 2.0,
        })
      );
      this.policeRedMats.push(redMat);
      this.policeBlueMats.push(blueMat);

      const barGeo = this.trackGeo(new THREE.BoxGeometry(3.2, 2.2, 5.8));
      const redPod = new THREE.Mesh(barGeo, redMat);
      redPod.position.set(0, barY, -3.2);
      const bluePod = new THREE.Mesh(barGeo, blueMat);
      bluePod.position.set(0, barY, 3.2);
      group.add(redPod, bluePod);
    }

    const lightGeo = this.trackGeo(new THREE.BoxGeometry(0.9, 2.2, 3.8));
    for (const zSign of [-1, 1]) {
      const hl = new THREE.Mesh(lightGeo, this.sharedHeadLightMat);
      hl.position.set(-length / 2 - 0.1, wheelRadius + 3.8, zSign * (width * 0.34));
      group.add(hl);

      const bl = new THREE.Mesh(lightGeo, brakeLightMat);
      bl.position.set(length / 2 + 0.1, wheelRadius + 4.2, zSign * (width * 0.34));
      group.add(bl);
    }

    const wheelGeo = this.trackGeo(
      new THREE.CylinderGeometry(wheelRadius, wheelRadius, 3.0, 14)
    );
    wheelGeo.rotateX(Math.PI / 2);
    const rimGeo = this.trackGeo(
      new THREE.CylinderGeometry(wheelRadius * 0.56, wheelRadius * 0.56, 3.2, 10)
    );
    rimGeo.rotateX(Math.PI / 2);
    const spokeGeo = this.trackGeo(new THREE.BoxGeometry(wheelRadius * 1.0, 0.7, 3.3));

    const axleX = length * 0.32;
    const axleZ = width * 0.48;
    for (const wx of [-axleX, axleX]) {
      for (const wz of [-axleZ, axleZ]) {
        const wGroup = new THREE.Group();
        wGroup.position.set(wx, wheelRadius, wz);
        wGroup.add(new THREE.Mesh(wheelGeo, this.sharedTireMat));
        wGroup.add(new THREE.Mesh(rimGeo, this.sharedRimMat));
        wGroup.add(new THREE.Mesh(spokeGeo, this.sharedTireMat));
        group.add(wGroup);
        wheels.push(wGroup);
      }
    }

    this.scene.add(group);
    const halfLength = isBus ? 47 : isVan ? 33 : isSuv ? 28 : 25;
    const agent: TrafficAgentState = {
      id: `${spec.type}-${this.trafficAgents.length}`,
      x: spec.x,
      laneZ: spec.laneZ,
      targetLaneZ: spec.laneZ,
      direction: dir,
      halfLength,
      cruiseKmh: spec.cruiseKmh,
      currentKmh: spec.cruiseKmh,
      minTrafficTier: spec.minTrafficTier,
      visible: true,
      braking: false,
      laneChangeTimer: 0,
    };
    this.trafficAgents.push(agent);
    return {
      group,
      wheels,
      brakeLightMat,
      wheelRadius,
      agent,
    };
  }

  private buildGoodsTruck(spec: {
    cabColor: number;
    laneZ: number;
    x: number;
    cruiseKmh: number;
    minTrafficTier: 0 | 1 | 2;
    woodTex: THREE.CanvasTexture;
  }): TrafficVehicleRuntime {
    // Open-bed freight truck visibly carrying stacked cargo crates & strapped drums
    const dir: -1 | 1 = spec.laneZ < 0 ? 1 : -1;
    const group = new THREE.Group();
    group.position.set(spec.x, 0, spec.laneZ);
    group.rotation.y = dir === 1 ? Math.PI : 0;
    const wheels: THREE.Group[] = [];

    const cabMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({
        color: spec.cabColor,
        roughness: 0.3,
        metalness: 0.25,
        clearcoat: 0.65,
      })
    );
    const bedMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.75, metalness: 0.35 })
    );
    const crateMat = this.trackMat(
      new THREE.MeshStandardMaterial({ map: spec.woodTex, roughness: 0.65 })
    );
    const drumMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.38, metalness: 0.4 })
    );
    const brakeLightMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xef4444,
        emissive: 0xdc2626,
        emissiveIntensity: 0.75,
      })
    );

    const wheelRadius = 5.4;
    const wheelGeo = this.trackGeo(new THREE.CylinderGeometry(wheelRadius, wheelRadius, 3.4, 14));
    wheelGeo.rotateX(Math.PI / 2);
    const rimGeo = this.trackGeo(new THREE.CylinderGeometry(3.0, 3.0, 3.6, 10));
    rimGeo.rotateX(Math.PI / 2);

    for (const wx of [-26, 14, 29]) {
      for (const wz of [-11.5, 11.5]) {
        const wg = new THREE.Group();
        wg.position.set(wx, wheelRadius, wz);
        wg.add(new THREE.Mesh(wheelGeo, this.sharedTireMat));
        wg.add(new THREE.Mesh(rimGeo, this.sharedRimMat));
        group.add(wg);
        wheels.push(wg);
      }
    }

    // Truck cab
    const cab = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(20, 20, 23)), cabMat);
    cab.position.set(-24, 15.5, 0);
    cab.castShadow = true;
    group.add(cab);

    const wind = new THREE.Mesh(
      this.trackGeo(new THREE.BoxGeometry(1.5, 9, 19)),
      this.sharedCabinGlassMat
    );
    wind.position.set(-34.2, 19.5, 0);
    group.add(wind);

    // Open flatbed chassis + low side rails
    const bed = new THREE.Mesh(this.trackGeo(new THREE.BoxGeometry(54, 3.5, 24)), bedMat);
    bed.position.set(14, 9.8, 0);
    bed.castShadow = true;
    group.add(bed);

    const railGeo = this.trackGeo(new THREE.BoxGeometry(54, 3.6, 1.2));
    for (const rz of [-11.4, 11.4]) {
      const rail = new THREE.Mesh(railGeo, cabMat);
      rail.position.set(14, 13.2, rz);
      group.add(rail);
    }

    // Visible Cargo Goods in Flatbed: Wooden Crates + Steel Drums
    const woodGeo = this.trackGeo(new THREE.BoxGeometry(12, 11, 10));
    for (const [cx, cy, cz] of [
      [-2, 17, -5.5],
      [-2, 17, 5.5],
      [12, 17, -5.5],
      [12, 17, 5.5],
      [5, 28, 0],
    ]) {
      const box = new THREE.Mesh(woodGeo, crateMat);
      box.position.set(cx, cy, cz);
      box.castShadow = true;
      group.add(box);
    }

    const drumGeo = this.trackGeo(new THREE.CylinderGeometry(3.8, 3.8, 10.5, 12));
    for (const [dx, dz] of [
      [27, -5.5],
      [27, 5.5],
      [35, -5.5],
      [35, 5.5],
    ]) {
      const drum = new THREE.Mesh(drumGeo, drumMat);
      drum.position.set(dx, 16.8, dz);
      drum.castShadow = true;
      group.add(drum);
    }

    const hlGeo = this.trackGeo(new THREE.BoxGeometry(1.0, 2.5, 4.0));
    for (const zSign of [-1, 1]) {
      const hl = new THREE.Mesh(hlGeo, this.sharedHeadLightMat);
      hl.position.set(-34.5, 10.5, zSign * 8);
      group.add(hl);
      const bl = new THREE.Mesh(hlGeo, brakeLightMat);
      bl.position.set(41.2, 10.2, zSign * 8.5);
      group.add(bl);
    }

    this.scene.add(group);
    const agent: TrafficAgentState = {
      id: `goods-${this.trafficAgents.length}`,
      x: spec.x,
      laneZ: spec.laneZ,
      targetLaneZ: spec.laneZ,
      direction: dir,
      halfLength: 45,
      cruiseKmh: spec.cruiseKmh,
      currentKmh: spec.cruiseKmh,
      minTrafficTier: spec.minTrafficTier,
      visible: true,
      braking: false,
      laneChangeTimer: 0,
    };
    this.trafficAgents.push(agent);
    return {
      group,
      wheels,
      brakeLightMat,
      wheelRadius,
      agent,
    };
  }

  private buildTrafficFleet(): void {
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    const woodTex = this.trackTex(createWoodCrateTexture(maxAniso));

    // Strict Non-Overlapping Two-Way 6-Lane Allocation:
    // +48: Flyover continuous ground-to-deck-to-ground stream (forward -X)
    // +96: HERO R&C LOGISTICS TRUCK EXCLUSIVE LANE (ZERO other vehicles allowed)
    // +144: Forward (-X) ground traffic corridor (evenly spaced across 2700-unit loop)
    // -48: Flyover continuous ground-to-deck-to-ground stream (oncoming +X)
    // -96 & -144: Oncoming (+X) ground traffic lanes

    // 1. Two-Wheelers (Motorcycles & Scooters) - 8 units
    const bikeSpecs: Array<{
      bodyColor: number;
      helmetColor: number;
      laneZ: number;
      x: number;
      cruiseKmh: number;
      minTrafficTier: 0 | 1 | 2;
    }> = [
      { bodyColor: 0x0284c7, helmetColor: 0xf8fafc, laneZ: 144, x: 40, cruiseKmh: 38, minTrafficTier: 0 },
      { bodyColor: 0xdc2626, helmetColor: 0xfef08a, laneZ: 144, x: -340, cruiseKmh: 36, minTrafficTier: 0 },
      { bodyColor: 0x0f172a, helmetColor: 0x38bdf8, laneZ: -96, x: -160, cruiseKmh: 50, minTrafficTier: 0 },
      { bodyColor: 0xf59e0b, helmetColor: 0xffffff, laneZ: 144, x: 420, cruiseKmh: 37, minTrafficTier: 1 },
      { bodyColor: 0x7c3aed, helmetColor: 0xf8fafc, laneZ: -96, x: 340, cruiseKmh: 52, minTrafficTier: 1 },
      { bodyColor: 0xe11d48, helmetColor: 0x0f172a, laneZ: 144, x: -720, cruiseKmh: 35, minTrafficTier: 2 },
      { bodyColor: 0x334155, helmetColor: 0xfbbf24, laneZ: -144, x: 480, cruiseKmh: 40, minTrafficTier: 2 },
      { bodyColor: 0x2563eb, helmetColor: 0xe2e8f0, laneZ: -144, x: -840, cruiseKmh: 44, minTrafficTier: 2 },
    ];
    for (const bs of bikeSpecs) {
      this.trafficVehicles.push(this.buildTwoWheeler(bs));
    }

    // 2. Three-Wheelers (Indian Green & Yellow Auto-Rickshaws) - 6 units
    const autoSpecs: Array<{
      laneZ: number;
      x: number;
      cruiseKmh: number;
      minTrafficTier: 0 | 1 | 2;
    }> = [
      { laneZ: 144, x: -150, cruiseKmh: 32, minTrafficTier: 0 },
      { laneZ: -144, x: 110, cruiseKmh: 35, minTrafficTier: 0 },
      { laneZ: 144, x: 230, cruiseKmh: 31, minTrafficTier: 1 },
      { laneZ: -144, x: -460, cruiseKmh: 34, minTrafficTier: 1 },
      { laneZ: 144, x: 800, cruiseKmh: 30, minTrafficTier: 2 },
      { laneZ: 144, x: -910, cruiseKmh: 33, minTrafficTier: 2 },
    ];
    for (const as of autoSpecs) {
      this.trafficVehicles.push(this.buildThreeWheeler(as));
    }

    // 3. Open-Bed Cargo Freight Goods Trucks - 5 units carrying stacked crates & drums
    const goodsSpecs: Array<{
      cabColor: number;
      laneZ: number;
      x: number;
      cruiseKmh: number;
      minTrafficTier: 0 | 1 | 2;
    }> = [
      { cabColor: 0xd97706, laneZ: 144, x: -530, cruiseKmh: 44, minTrafficTier: 0 },
      { cabColor: 0x0284c7, laneZ: -144, x: -250, cruiseKmh: 48, minTrafficTier: 0 },
      { cabColor: 0x059669, laneZ: 144, x: 610, cruiseKmh: 42, minTrafficTier: 1 },
      { cabColor: 0xb91c1c, laneZ: -144, x: 760, cruiseKmh: 46, minTrafficTier: 1 },
      { cabColor: 0x475569, laneZ: -144, x: -1120, cruiseKmh: 45, minTrafficTier: 2 },
    ];
    for (const gs of goodsSpecs) {
      this.trafficVehicles.push(this.buildGoodsTruck({ ...gs, woodTex }));
    }

    // 4. Cars, SUVs, Vans, City Buses & Moving Hyderabad Police Patrols - 12 units
    const fourWheelerSpecs: Array<{
      type: 'sedan' | 'suv' | 'van' | 'bus' | 'police';
      bodyColor: number;
      laneZ: number;
      x: number;
      cruiseKmh: number;
      minTrafficTier: 0 | 1 | 2;
    }> = [
      { type: 'police', bodyColor: 0xf8fafc, laneZ: -96, x: -420, cruiseKmh: 84, minTrafficTier: 0 },
      { type: 'suv', bodyColor: 0x475569, laneZ: -96, x: 90, cruiseKmh: 76, minTrafficTier: 0 },
      { type: 'bus', bodyColor: 0x16a34a, laneZ: 144, x: -1100, cruiseKmh: 34, minTrafficTier: 0 },
      { type: 'sedan', bodyColor: 0xd97706, laneZ: -96, x: 640, cruiseKmh: 80, minTrafficTier: 1 },
      { type: 'van', bodyColor: 0xe2e8f0, laneZ: 144, x: 990, cruiseKmh: 40, minTrafficTier: 1 },
      { type: 'suv', bodyColor: 0xb91c1c, laneZ: -144, x: -640, cruiseKmh: 62, minTrafficTier: 1 },
      { type: 'bus', bodyColor: 0x0284c7, laneZ: -144, x: 1080, cruiseKmh: 38, minTrafficTier: 2 },
      { type: 'sedan', bodyColor: 0x64748b, laneZ: -96, x: -740, cruiseKmh: 78, minTrafficTier: 2 },
      { type: 'van', bodyColor: 0xf1f5f9, laneZ: 144, x: 1180, cruiseKmh: 40, minTrafficTier: 2 },
      { type: 'police', bodyColor: 0xf8fafc, laneZ: -96, x: 960, cruiseKmh: 86, minTrafficTier: 2 },
      { type: 'suv', bodyColor: 0x1e293b, laneZ: -96, x: -1060, cruiseKmh: 79, minTrafficTier: 2 },
      { type: 'sedan', bodyColor: 0xeab308, laneZ: 144, x: -1290, cruiseKmh: 42, minTrafficTier: 2 },
    ];
    for (const fw of fourWheelerSpecs) {
      this.trafficVehicles.push(this.buildTrafficVehicle(fw));
    }

    // Enforce guaranteed non-overlapping initial lane separation before first render
    resolveInitialTrafficSpacing(this.trafficAgents, 74, ROAD_LOOP_SPAN, 30, HERO_DEFAULT_LANE_Z);
    for (const tv of this.trafficVehicles) {
      tv.group.position.x = tv.agent.x;
      tv.group.position.z = tv.agent.laneZ;
    }
  }

  private buildStreetViewNavigationReticle(): void {
    const group = new THREE.Group();
    group.position.set(0, 0.25, HERO_DEFAULT_LANE_Z);
    group.visible = this.visualState.cameraPreset === 'street360';

    const reticleTex = this.trackTex(createStreetViewReticleTexture());
    const ringGeo = this.trackGeo(new THREE.PlaneGeometry(54, 54));
    const ringMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        map: reticleTex,
        transparent: true,
        opacity: 0.92,
        depthWrite: false,
      })
    );
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(16, 0, 0);
    group.add(ring);

    // Google Street View directional road navigation chevrons ahead & behind the rig
    const chevShape = new THREE.Shape();
    chevShape.moveTo(0, 9);
    chevShape.lineTo(7, -3);
    chevShape.lineTo(3.5, -3);
    chevShape.lineTo(0, 3);
    chevShape.lineTo(-3.5, -3);
    chevShape.lineTo(-7, -3);
    chevShape.closePath();

    const chevGeo = this.trackGeo(new THREE.ShapeGeometry(chevShape));
    const chevronXs = [-115, -142, 128, 155];
    for (let i = 0; i < chevronXs.length; i++) {
      const cx = chevronXs[i];
      const mat = this.trackMat(
        new THREE.MeshBasicMaterial({
          color: 0xffffff,
          transparent: true,
          opacity: 0.78,
          side: THREE.DoubleSide,
          depthWrite: false,
        })
      );
      this.streetViewChevronMats.push(mat);
      const mesh = new THREE.Mesh(chevGeo, mat);
      mesh.rotation.x = -Math.PI / 2;
      // Forward (-X) chevrons point -X; rear (+X) chevrons point +X
      mesh.rotation.z = cx < 0 ? Math.PI / 2 : -Math.PI / 2;
      mesh.position.set(cx, 0.15, 0);
      group.add(mesh);
    }

    this.streetViewReticleGroup = group;
    this.scene.add(group);
  }

  private buildAccidentsAndPoliceCheckposts(): void {
    // 2 Highway Breakdown Shoulder Accident + Police Response Scenes placed cleanly on paved shoulders (z = ±174)
    const coneMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xf97316, roughness: 0.55 })
    );
    const whiteMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.45 })
    );
    const crashedCarMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({ color: 0xdc2626, roughness: 0.35 })
    );
    const crashedAutoMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.45 })
    );
    const policeNavyMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x1e3a8a, roughness: 0.35 })
    );
    const coneGeo = this.trackGeo(new THREE.ConeGeometry(2.1, 5.2, 10));
    const barricadeGeo = this.trackGeo(new THREE.BoxGeometry(2.2, 5.5, 16));

    const incidentConfigs = [
      { x: -830, z: -173, facing: 1 },
      { x: 220, z: 173, facing: -1 },
    ];

    for (const cfg of incidentConfigs) {
      const sceneGroup = new THREE.Group();
      sceneGroup.position.set(cfg.x, 0, cfg.z);

      // 1. Crashed / Tilted Vehicle with flashing amber hazards
      const wreckedGroup = new THREE.Group();
      wreckedGroup.position.set(-28, 0, 0);
      wreckedGroup.rotation.y = cfg.facing * 0.42;
      wreckedGroup.rotation.z = 0.08;

      const wreckBodyGeo = this.trackGeo(new THREE.BoxGeometry(42, 9.5, 19));
      const wreckBody = new THREE.Mesh(
        wreckBodyGeo,
        cfg.facing > 0 ? crashedCarMat : crashedAutoMat
      );
      wreckBody.position.y = 7.2;
      wreckBody.castShadow = true;
      wreckedGroup.add(wreckBody);

      const wreckCabGeo = this.trackGeo(new THREE.BoxGeometry(22, 7.2, 16.5));
      const wreckCab = new THREE.Mesh(wreckCabGeo, this.sharedCabinGlassMat);
      wreckCab.position.set(2, 14.8, 0);
      wreckedGroup.add(wreckCab);

      const hazardMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: 0xf59e0b,
          emissive: 0xf59e0b,
          emissiveIntensity: 2.0,
        })
      );
      this.hazardLightMats.push(hazardMat);
      const hazGeo = this.trackGeo(new THREE.BoxGeometry(1.4, 2.2, 3.2));
      for (const zS of [-1, 1]) {
        const hl = new THREE.Mesh(hazGeo, hazardMat);
        hl.position.set(21.5, 8.2, zS * 6.5);
        wreckedGroup.add(hl);
      }
      sceneGroup.add(wreckedGroup);

      // 2. Traffic Cones & Police Barricade protecting the accident lane
      for (let c = 0; c < 4; c++) {
        const cone = new THREE.Mesh(coneGeo, coneMat);
        cone.position.set(-55 + c * 28, 2.6, cfg.facing * 12);
        sceneGroup.add(cone);
      }
      const barricade = new THREE.Mesh(barricadeGeo, whiteMat);
      barricade.position.set(-48, 2.75, 0);
      sceneGroup.add(barricade);

      // 3. Nearby Stationed Hyderabad Traffic Police Interceptor SUV with Red/Blue Lightbar
      const patrolGroup = new THREE.Group();
      patrolGroup.position.set(34, 0, 0);
      patrolGroup.rotation.y = -cfg.facing * 0.14;

      const suvBodyGeo = this.trackGeo(new THREE.BoxGeometry(52, 10.8, 21));
      const suvBody = new THREE.Mesh(suvBodyGeo, whiteMat);
      suvBody.position.y = 8.8;
      suvBody.castShadow = true;
      patrolGroup.add(suvBody);

      const stripeGeo = this.trackGeo(new THREE.BoxGeometry(52.4, 3.2, 21.4));
      const stripe = new THREE.Mesh(stripeGeo, policeNavyMat);
      stripe.position.y = 9.5;
      patrolGroup.add(stripe);

      const suvCabGeo = this.trackGeo(new THREE.BoxGeometry(28, 8.2, 18.4));
      const suvCab = new THREE.Mesh(suvCabGeo, this.sharedCabinGlassMat);
      suvCab.position.set(2, 17.5, 0);
      patrolGroup.add(suvCab);

      const pRedMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: 0xef4444,
          emissive: 0xef4444,
          emissiveIntensity: 2.2,
        })
      );
      const pBlueMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: 0x3b82f6,
          emissive: 0x2563eb,
          emissiveIntensity: 2.2,
        })
      );
      this.policeRedMats.push(pRedMat);
      this.policeBlueMats.push(pBlueMat);

      const podGeo = this.trackGeo(new THREE.BoxGeometry(3.8, 2.5, 6.2));
      const rPod = new THREE.Mesh(podGeo, pRedMat);
      rPod.position.set(0, 22.8, -3.4);
      const bPod = new THREE.Mesh(podGeo, pBlueMat);
      bPod.position.set(0, 22.8, 3.4);
      patrolGroup.add(rPod, bPod);

      sceneGroup.add(patrolGroup);
      this.scene.add(sceneGroup);
      this.scrollingProps.push(sceneGroup);
    }
  }

  public updateVisualState(nextState: SceneVisualState): void {
    const presetChanged = nextState.cameraPreset !== this.visualState.cameraPreset;
    const prevStreet = this.visualState.streetViewContext;
    this.visualState = { ...nextState };

    if (presetChanged) {
      const preset = CAMERA_PRESETS[nextState.cameraPreset];
      this.targetCamPos.copy(preset.position);
      this.targetLookAt.copy(preset.target);
      this.cameraTransitionActive = true;
      this.controls.autoRotate = nextState.cameraPreset === 'street360' && !nextState.streetViewContext;
    }

    // Sync Street View panorama heading into 3D camera orbit when in Street View mode
    const nextSv = nextState.streetViewContext;
    if (
      nextSv &&
      nextState.cameraPreset === 'street360' &&
      (this.lastSyncedSvHeading === null ||
        Math.abs(nextSv.headingDeg - this.lastSyncedSvHeading) > 2.5 ||
        presetChanged)
    ) {
      this.lastSyncedSvHeading = nextSv.headingDeg;
      if (!prevStreet || Math.abs(nextSv.headingDeg - prevStreet.headingDeg) > 1.5 || presetChanged) {
        this.controls.autoRotate = false;
        this.setCameraAzimuthDeg(nextSv.headingDeg, true);
      }
    }
  }

  public focusCameraPreset(presetId: CameraPresetId): void {
    const preset = CAMERA_PRESETS[presetId];
    this.visualState.cameraPreset = presetId;
    this.targetCamPos.copy(preset.position);
    this.targetLookAt.copy(preset.target);
    this.cameraTransitionActive = true;
    this.controls.autoRotate = presetId === 'street360' && !this.visualState.streetViewContext;
  }

  public setCameraAzimuthDeg(headingDeg: number, smooth = true): void {
    const rad = (normalizeHeadingDeg(headingDeg) * Math.PI) / 180;
    const target = smooth ? this.targetLookAt : this.controls.target;
    const dx = this.camera.position.x - target.x;
    const dz = this.camera.position.z - target.z;
    const horizDist = Math.max(60, Math.hypot(dx, dz));
    const camY = Math.max(22, this.camera.position.y);
    const nextX = target.x + Math.sin(rad) * horizDist;
    const nextZ = target.z + Math.cos(rad) * horizDist;

    if (smooth) {
      this.targetCamPos.set(nextX, camY, nextZ);
      this.cameraTransitionActive = true;
    } else {
      this.camera.position.set(nextX, camY, nextZ);
      this.controls.update();
    }
    this.controls.autoRotate = false;
  }

  public zoomCamera(scaleFactor: number): void {
    this.cameraTransitionActive = false;
    _scratchVec.subVectors(this.camera.position, this.controls.target);
    const nextLen = THREE.MathUtils.clamp(_scratchVec.length() * scaleFactor, 45, 520);
    _scratchVec.setLength(nextLen);
    this.camera.position.copy(this.controls.target).add(_scratchVec);
    this.controls.update();
  }

  private applyVisualStateToScene(elapsedSec: number): void {
    const s = this.visualState;

    if (this.streetViewReticleGroup) {
      this.streetViewReticleGroup.visible = s.cameraPreset === 'street360';
    }

    const activeStreet =
      s.streetViewContext?.streetName ||
      (s.cameraPreset === 'street360' ? 'Hyderabad Express Corridor' : 'PVNR EXPY · HITEC CITY · ORR');
    if (this.dynamicGantry && activeStreet !== this.lastGantryStreet) {
      this.lastGantryStreet = activeStreet;
      this.dynamicGantry.draw(
        activeStreet,
        s.streetViewContext
          ? `STREET VIEW SYNC · ${Math.round(s.streetViewContext.headingDeg)}°`
          : 'PVNR EXPY · HYDERABAD'
      );
    }

    this.cutawayWallMesh.visible = !s.cutawayEnabled;
    this.cutawayGlassMesh.visible = s.cutawayEnabled;

    if (this.cabAccentMat && typeof s.accentHex === 'number') {
      this.cabAccentMat.color.setHex(s.accentHex);
    }

    if (s.tempBand === 'below_critical') {
      this.cargoInteriorLight.color.copy(_freezeBlueGlow);
      this.cargoInteriorLight.intensity = 2.6;
      this.cargoThermalOverlayMat.color.copy(_freezeBlueGlow);
      this.cargoThermalOverlayMat.opacity = 0.22;
    } else if (s.tempBand === 'above_critical') {
      this.cargoInteriorLight.color.copy(_heatRedGlow);
      this.cargoInteriorLight.intensity = 2.4;
      this.cargoThermalOverlayMat.color.copy(_heatRedGlow);
      this.cargoThermalOverlayMat.opacity = 0.18;
    } else {
      this.cargoInteriorLight.color.copy(_iceBlueGlow);
      this.cargoInteriorLight.intensity = 1.65;
      this.cargoThermalOverlayMat.color.copy(_iceBlueGlow);
      this.cargoThermalOverlayMat.opacity = 0.08;
    }

    const blinkOn = Math.sin(elapsedSec * 7.5) > 0;

    if (s.tempBand === 'below_critical' || s.tempBand === 'above_critical') {
      const col = blinkOn ? _alertLinkColor : _warnLinkColor;
      this.nodeLedMat.color.copy(col);
      this.nodeLedMat.emissive.copy(col);
      this.nodeLedMat.emissiveIntensity = blinkOn ? 2.4 : 0.9;
      this.nodeHaloMat.color.copy(_alertLinkColor);
    } else {
      this.nodeLedMat.color.copy(_emeraldLed);
      this.nodeLedMat.emissive.copy(_emeraldLed);
      this.nodeLedMat.emissiveIntensity = 1.5;
      this.nodeHaloMat.color.copy(_normalLinkColor);
    }

    const isDoorOpen = s.doorState === 'open' || s.doorState === 'open_authorized';
    if (s.isDoorTampered) {
      const col = blinkOn ? _alertLinkColor : _warnLinkColor;
      this.doorSensorLedMat.color.copy(col);
      this.doorSensorLedMat.emissive.copy(col);
      this.doorSensorLedMat.emissiveIntensity = blinkOn ? 2.6 : 0.8;
    } else if (isDoorOpen) {
      this.doorSensorLedMat.color.copy(_warnLinkColor);
      this.doorSensorLedMat.emissive.copy(_warnLinkColor);
      this.doorSensorLedMat.emissiveIntensity = 1.6;
    } else {
      this.doorSensorLedMat.color.copy(_emeraldLed);
      this.doorSensorLedMat.emissive.copy(_emeraldLed);
      this.doorSensorLedMat.emissiveIntensity = 1.5;
    }

    if (this.renderer?.domElement) {
      const tStr = Number.isFinite(s.temperatureC) ? `${s.temperatureC.toFixed(1)}°C` : 'Standby';
      const movingStr = s.vehicleMoving ? `moving at ${Math.round(s.speedKmh)} km/h` : 'parked';
      const doorStr = isDoorOpen ? 'doors open' : 'doors sealed';
      const alertStr = s.isAlertActive ? 'EXCURSION ALERT' : 'Normal GDP';
      this.renderer.domElement.setAttribute(
        'aria-label',
        `${s.callsign} 3D Twin: ${movingStr}, chamber ${tStr}, ${doorStr}, ${alertStr}`
      );
    }

    if (s.isAlertActive) {
      const col = blinkOn ? _alertLinkColor : _warnLinkColor;
      this.gatewayBeaconMat.color.copy(col);
      this.gatewayBeaconMat.emissive.copy(col);
      this.gatewayBeaconMat.emissiveIntensity = blinkOn ? 2.8 : 0.8;
      this.rfTubeMat.color.copy(_alertLinkColor);
      this.rfTubeMat.emissive.copy(_alertLinkColor);
      this.rfPulseMat.color.copy(_alertLinkColor);
    } else {
      this.gatewayBeaconMat.color.copy(_emeraldLed);
      this.gatewayBeaconMat.emissive.copy(_emeraldLed);
      this.gatewayBeaconMat.emissiveIntensity = 1.4;
      _scratchColor.copy(_normalLinkColor);
      this.rfTubeMat.color.copy(_scratchColor);
      this.rfTubeMat.emissive.copy(_scratchColor);
      this.rfPulseMat.color.setHex(0x38bdf8);
    }

    const roundedTemp = Number(s.temperatureC.toFixed(1));
    if (
      roundedTemp !== this.lastDrawnTemp ||
      s.isAlertActive !== this.lastDrawnCritical ||
      s.isDoorTampered !== this.lastDrawnTampered ||
      s.callsign !== this.lastDrawnCallsign
    ) {
      this.lastDrawnTemp = roundedTemp;
      this.lastDrawnCritical = s.isAlertActive;
      this.lastDrawnTampered = s.isDoorTampered;
      this.lastDrawnCallsign = s.callsign;
      this.gatewayScreen.draw(
        roundedTemp,
        s.isAlertActive,
        s.isDoorTampered,
        s.callsign
      );
    }
  }

  public pause(): void {
    this.isPaused = true;
    if (this.frameId) {
      cancelAnimationFrame(this.frameId);
      clearTimeout(this.frameId);
      this.frameId = 0;
    }
  }

  public resume(): void {
    if (!this.isPaused || this.disposed) return;
    this.isPaused = false;
    this.lastTickMs = performance.now();
    this.tick();
  }

  private tick = (): void => {
    if (this.disposed || this.isPaused) return;

    const nowMs = performance.now();
    const delta = Math.min(Math.max((nowMs - this.lastTickMs) / 1000, 0), 0.1);
    this.lastTickMs = nowMs;
    this.elapsedSec += delta;
    const elapsed = this.elapsedSec;

    // Adaptive Quality measurement
    this.frameCount++;
    this.fpsTimer += delta;
    if (this.fpsTimer >= 2.0) {
      const measuredFps = this.frameCount / this.fpsTimer;
      if (measuredFps < 30 && !this.isQualitySteppedDown && this.renderer) {
        this.isQualitySteppedDown = true;
        this.renderer.shadowMap.enabled = false;
        this.renderer.setPixelRatio(1.0);
      }
      this.frameCount = 0;
      this.fpsTimer = 0;
    }

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

    // 1. Hero 3x larger truck forward road motion, wheel spin & subtle road bounce
    const heroSpeedKmh = this.visualState.vehicleMoving
      ? Math.max(this.visualState.speedKmh, 52) // Hero rig visibly surges past dense traffic while moving
      : 0;
    const heroWorldSpeed = prefersReducedMotion ? 0 : (heroSpeedKmh / 3.6) * 5.2;

    if (heroWorldSpeed > 0.05 && !prefersReducedMotion) {
      const wheelSpinDelta = (heroWorldSpeed / HERO_WHEEL_WORLD_RADIUS) * delta;
      for (let i = 0; i < this.heroWheels.length; i++) {
        this.heroWheels[i].rotation.z += wheelSpinDelta;
      }

      this.truckGroup.position.y = Math.sin(elapsed * 8.5) * 0.3;
      this.truckGroup.rotation.z = Math.sin(elapsed * 4.5) * 0.0025;

      this.asphaltTex.offset.x -= (heroWorldSpeed * delta) / 56;
      for (let i = 0; i < this.scrollingProps.length; i++) {
        const prop = this.scrollingProps[i];
        prop.position.x += heroWorldSpeed * delta;
        if (prop.position.x > ROAD_HALF_SPAN) {
          prop.position.x -= ROAD_LOOP_SPAN;
        }
      }
    } else {
      this.truckGroup.position.y = THREE.MathUtils.damp(
        this.truckGroup.position.y,
        0,
        8,
        delta
      );
      this.truckGroup.rotation.z = THREE.MathUtils.damp(
        this.truckGroup.rotation.z,
        0,
        8,
        delta
      );
    }

    // 2. Collision-Free Hyderabad Two-Way 6-Lane Traffic Fleet (Hero lane +96 remains strictly exclusive)
    const densityTier =
      this.visualState.trafficDensity === 'heavy'
        ? 2
        : this.visualState.trafficDensity === 'moderate'
        ? 1
        : 0;
    const trafficSlowdown =
      this.visualState.trafficDensity === 'heavy'
        ? 0.48
        : this.visualState.trafficDensity === 'moderate'
        ? 0.74
        : 1.0;

    for (let i = 0; i < this.trafficVehicles.length; i++) {
      const tv = this.trafficVehicles[i];
      const visible = tv.agent.minTrafficTier <= densityTier;
      tv.group.visible = visible;
      tv.agent.visible = visible;
    }

    if (densityTier > this.lastDensityTier) {
      resolveInitialTrafficSpacing(this.trafficAgents, 74, ROAD_LOOP_SPAN, 30, HERO_DEFAULT_LANE_Z);
    }
    this.lastDensityTier = densityTier;

    stepTrafficVehicles(
      this.trafficAgents,
      heroSpeedKmh,
      74,
      trafficSlowdown,
      ROAD_LOOP_SPAN,
      delta,
      prefersReducedMotion,
      HERO_DEFAULT_LANE_Z
    );

    for (let i = 0; i < this.trafficVehicles.length; i++) {
      const tv = this.trafficVehicles[i];
      if (!tv.agent.visible) continue;

      tv.group.position.x = tv.agent.x;
      tv.group.position.z = tv.agent.laneZ;
      const laneDiff = tv.agent.targetLaneZ - tv.agent.laneZ;
      const isOncoming = tv.agent.direction === 1;
      const baseYaw = isOncoming ? Math.PI : 0;
      const yawOffset = THREE.MathUtils.clamp(
        laneDiff * (isOncoming ? -0.008 : 0.008),
        -0.14,
        0.14
      );
      tv.group.rotation.y = baseYaw + yawOffset;

      const tvWorldSpeed = prefersReducedMotion ? 0 : (tv.agent.currentKmh / 3.6) * 5.2;
      const tvWheelSpin = (tvWorldSpeed / tv.wheelRadius) * delta;
      for (let w = 0; w < tv.wheels.length; w++) {
        tv.wheels[w].rotation.z += tvWheelSpin;
      }

      tv.brakeLightMat.emissiveIntensity = tv.agent.braking
        ? 2.4
        : this.visualState.trafficDensity === 'heavy'
        ? 1.15
        : 0.7;
    }

    // Pulse Google Street View road chevrons gently when in street360 mode
    if (this.streetViewReticleGroup?.visible && !prefersReducedMotion) {
      for (let i = 0; i < this.streetViewChevronMats.length; i++) {
        const wave = 0.55 + 0.35 * Math.sin(elapsed * 3.4 - i * 0.9);
        this.streetViewChevronMats[i].opacity = wave;
      }
    }

    // 2b. Animate Elevated Hyderabad Metro Train, Continuous Below-to-Flyover Traffic & 4/3/2-Way Signals
    if (!prefersReducedMotion) {
      if (this.metroTrainGroup) {
        this.metroTrainX += 115 * delta;
        if (this.metroTrainX > 1200) this.metroTrainX = -1200;
        this.metroTrainGroup.position.x = this.metroTrainX;
      }

      const bridgeWorldX = this.flyoverGroupRef?.position.x ?? FLYOVER_INIT_X;
      for (let i = 0; i < this.flyoverVehicles.length; i++) {
        const fv = this.flyoverVehicles[i];
        const fvWorldSpeed = (fv.speedKmh / 3.6) * 5.2;
        fv.x += (fv.direction * fvWorldSpeed + heroWorldSpeed) * delta;
        if (fv.x >= ROAD_HALF_SPAN) fv.x -= ROAD_LOOP_SPAN;
        if (fv.x < -ROAD_HALF_SPAN) fv.x += ROAD_LOOP_SPAN;

        let localToBridge = fv.x - bridgeWorldX;
        if (localToBridge >= ROAD_HALF_SPAN) localToBridge -= ROAD_LOOP_SPAN;
        if (localToBridge < -ROAD_HALF_SPAN) localToBridge += ROAD_LOOP_SPAN;

        const pose = computeFlyoverVehiclePose(localToBridge, fv.direction, {
          deckY: 74,
          flatHalf: 150,
          rampHoriz: 170,
          mergeSpan: 120,
          groundAbsZ: 48,
          deckAbsZ: 11,
        });

        fv.group.position.set(fv.x, pose.y, pose.z);
        fv.group.rotation.y = (fv.direction === 1 ? Math.PI : 0) + pose.yawOffset;
        fv.group.rotation.z = pose.pitchZ;

        const fvWheelSpin = (fvWorldSpeed / fv.wheelRadius) * delta;
        for (let w = 0; w < fv.wheels.length; w++) {
          fv.wheels[w].rotation.z += fvWheelSpin;
        }
      }

      for (let i = 0; i < this.clouds.length; i++) {
        const c = this.clouds[i];
        c.group.position.x += c.speed * delta;
        if (c.group.position.x > 1050) c.group.position.x = -1050;
      }
    }

    // 2c. Signalized 4-Way, 3-Way & 2-Way Junction Lights + Cross-Street Vehicles
    for (let i = 0; i < this.junctionSignals.length; i++) {
      const j = this.junctionSignals[i];
      const heroNearJunction = Math.abs(j.group.position.x) < 250;
      const cycle = (elapsed + j.phaseOffset) % 20;
      const mainPhase: 'green' | 'amber' | 'red' = heroNearJunction
        ? 'green'
        : cycle < 11.0
        ? 'green'
        : cycle < 13.5
        ? 'amber'
        : 'red';
      const crossPhase: 'green' | 'amber' | 'red' =
        mainPhase !== 'red' ? 'red' : cycle < 18.0 ? 'green' : 'amber';

      for (const m of j.mainRedMats) m.emissiveIntensity = mainPhase === 'red' ? 2.8 : 0.15;
      for (const m of j.mainAmberMats) m.emissiveIntensity = mainPhase === 'amber' ? 2.8 : 0.15;
      for (const m of j.mainGreenMats) m.emissiveIntensity = mainPhase === 'green' ? 2.8 : 0.15;

      for (const m of j.crossRedMats) m.emissiveIntensity = crossPhase === 'red' ? 2.8 : 0.15;
      for (const m of j.crossAmberMats) m.emissiveIntensity = crossPhase === 'amber' ? 2.8 : 0.15;
      for (const m of j.crossGreenMats) m.emissiveIntensity = crossPhase === 'green' ? 2.8 : 0.15;

      if (!prefersReducedMotion) {
        for (let c = 0; c < j.crossCars.length; c++) {
          const car = j.crossCars[c];
          const inIntersectionBox = Math.abs(car.z) < 204;
          const waitingAtStopLine =
            crossPhase !== 'green' &&
            ((car.dir === 1 && car.z <= -204 && car.z >= -245) ||
              (car.dir === -1 && car.z >= 204 && car.z <= 245));

          if (crossPhase === 'green' || inIntersectionBox || !waitingAtStopLine) {
            car.z += car.dir * car.speed * delta;
            if (car.z > car.maxZ) car.z = car.minZ;
            if (car.z < car.minZ) car.z = car.maxZ;
            car.group.position.z = car.z;
          }
        }
      }
    }

    // 3. Alternating Police Red/Blue Strobes & Accident Hazard Lights (<= 3 Hz)
    const policeRedOn = prefersReducedMotion ? true : Math.sin(elapsed * 5.0) > 0;
    for (let i = 0; i < this.policeRedMats.length; i++) {
      this.policeRedMats[i].emissiveIntensity = policeRedOn ? 2.5 : 0.4;
    }
    for (let i = 0; i < this.policeBlueMats.length; i++) {
      this.policeBlueMats[i].emissiveIntensity = policeRedOn ? 0.4 : 2.5;
    }
    const hazardOn = prefersReducedMotion ? true : Math.sin(elapsed * 4.0) > 0;
    for (let i = 0; i < this.hazardLightMats.length; i++) {
      this.hazardLightMats[i].emissiveIntensity = hazardOn ? 2.2 : 0.4;
    }

    // 4. Smooth rear door opening / closing
    const isDoorOpen =
      this.visualState.doorState === 'open' ||
      this.visualState.doorState === 'open_authorized';
    const targetDoorAngle = isDoorOpen ? 1.75 : 0;
    this.currentDoorAngle = THREE.MathUtils.damp(
      this.currentDoorAngle,
      targetDoorAngle,
      6.5,
      delta
    );
    this.leftDoorPivot.rotation.y = this.currentDoorAngle;
    this.rightDoorPivot.rotation.y = -this.currentDoorAngle;

    // 5. Refrigeration condenser fan
    if (this.visualState.compressorActive) {
      this.coolingFanGroup.rotation.x += delta * 9.5;
    }

    // 6. RF telemetry packets along Node -> Gateway curve
    const packetSpeed = this.visualState.isAlertActive ? 0.85 : 0.42;
    const count = this.rfPulseMeshes.length;
    for (let i = 0; i < count; i++) {
      const t = (elapsed * packetSpeed + i / count) % 1;
      this.rfCurve.getPointAt(t, _scratchVec);
      this.rfPulseMeshes[i].position.copy(_scratchVec);
    }

    // 7. Smooth camera preset damping
    if (this.cameraTransitionActive) {
      this.camera.position.x = THREE.MathUtils.damp(
        this.camera.position.x,
        this.targetCamPos.x,
        8.0,
        delta
      );
      this.camera.position.y = THREE.MathUtils.damp(
        this.camera.position.y,
        this.targetCamPos.y,
        8.0,
        delta
      );
      this.camera.position.z = THREE.MathUtils.damp(
        this.camera.position.z,
        this.targetCamPos.z,
        8.0,
        delta
      );

      this.controls.target.x = THREE.MathUtils.damp(
        this.controls.target.x,
        this.targetLookAt.x,
        8.5,
        delta
      );
      this.controls.target.y = THREE.MathUtils.damp(
        this.controls.target.y,
        this.targetLookAt.y,
        8.5,
        delta
      );
      this.controls.target.z = THREE.MathUtils.damp(
        this.controls.target.z,
        this.targetLookAt.z,
        8.5,
        delta
      );

      if (this.camera.position.distanceTo(this.targetCamPos) < 0.5) {
        this.cameraTransitionActive = false;
      }
    }

    this.applyVisualStateToScene(elapsed);
    this.controls.update();

    if (this.callbacks.onAzimuthChange) {
      const dx = this.camera.position.x - this.controls.target.x;
      const dz = this.camera.position.z - this.controls.target.z;
      const deg = normalizeCameraAzimuthDeg(Math.atan2(dx, dz));
      if (Math.abs(deg - this.lastEmittedAzimuth) >= 1.5) {
        this.lastEmittedAzimuth = deg;
        this.callbacks.onAzimuthChange(deg);
      }
    }

    this.renderer.render(this.scene, this.camera);

    if (this.isSoftwareGl) {
      this.afterDraw(this.tick);
    } else {
      this.frameId = requestAnimationFrame(this.tick);
    }
  };

  private afterDraw(cb: () => void): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    if (!gl || typeof gl.fenceSync !== 'function') {
      this.frameId = window.setTimeout(cb, 80);
      return;
    }
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const poll = () => {
      if (this.disposed) return;
      const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
      if (state === gl.UNSIGNALED) {
        this.frameId = window.setTimeout(poll, 5);
      } else {
        if (sync) gl.deleteSync(sync);
        this.frameId = window.setTimeout(cb, 80);
      }
    };
    this.frameId = window.setTimeout(poll, 5);
  }

  private handleResize = (): void => {
    if (this.disposed || !this.renderer) return;
    const width = Math.max(this.container.clientWidth, 240);
    const height = Math.max(this.container.clientHeight, 220);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.renderer.render(this.scene, this.camera);
  };

  private onPointerDown = (e: PointerEvent): void => {
    this.pointerDownPos = { x: e.clientX, y: e.clientY };
  };

  private onPointerUp = (e: PointerEvent): void => {
    const dist = Math.hypot(
      e.clientX - this.pointerDownPos.x,
      e.clientY - this.pointerDownPos.y
    );
    if (dist > 6) return;

    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointerVec.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerVec.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.pointerVec, this.camera);
    const hits = this.raycaster.intersectObjects(this.interactables, false);
    if (hits.length > 0) {
      const hitObj = hits[0].object;
      if (hitObj.userData.isDoor) {
        this.callbacks.onDoorClick();
      } else if (hitObj.userData.focusTarget) {
        this.callbacks.onSelectFocus(hitObj.userData.focusTarget as CameraPresetId);
      }
    }
  };

  private onContextLost = (e: Event): void => {
    e.preventDefault();
    cancelAnimationFrame(this.frameId);
    clearTimeout(this.frameId);
  };

  private onContextRestored = (): void => {
    if (!this.disposed) {
      this.tick();
    }
  };

  private bindEvents(): void {
    const canvas = this.renderer.domElement;
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointerup', this.onPointerUp);
    canvas.addEventListener('webglcontextlost', this.onContextLost);
    canvas.addEventListener('webglcontextrestored', this.onContextRestored);

    window.addEventListener('resize', this.handleResize);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.handleResize());
      this.resizeObserver.observe(this.container);
    }
  }

  public dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frameId);
    clearTimeout(this.frameId);

    window.removeEventListener('resize', this.handleResize);
    this.resizeObserver?.disconnect();

    if (this.renderer) {
      const canvas = this.renderer.domElement;
      canvas.removeEventListener('pointerdown', this.onPointerDown);
      canvas.removeEventListener('pointerup', this.onPointerUp);
      canvas.removeEventListener('webglcontextlost', this.onContextLost);
      canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    }

    this.controls?.dispose();

    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    for (const t of this.textures) t.dispose();

    this.renderer?.dispose();
    if (this.renderer?.domElement?.parentNode === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
