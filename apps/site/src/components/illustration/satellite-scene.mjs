import {
  AdditiveBlending, AmbientLight, BufferGeometry, CanvasTexture, Color, DirectionalLight, DoubleSide,
  Float32BufferAttribute, Group, Line, LineBasicMaterial, LineSegments, Mesh, MeshBasicMaterial,
  MeshPhongMaterial, PerspectiveCamera, ShaderMaterial, SphereGeometry, SRGBColorSpace,
  BoxGeometry, Scene, TextureLoader, Vector3, WebGLRenderer,
} from "three";

const radians = Math.PI / 180;
const passSegments = 72;
const satpura = [22.46, 78.38];
const latAt = fraction => 57 - fraction * 76;
const lonAt = fraction => 83 - fraction * 10;
const hotspotFraction = (57 - satpura[0]) / 76;

function surface(lat, lon, radius = 1) {
  return new Vector3(
    radius * Math.cos(lat * radians) * Math.cos(lon * radians),
    radius * Math.sin(lat * radians),
    -radius * Math.cos(lat * radians) * Math.sin(lon * radians),
  );
}

function scanPoint(fraction, edge, radius) {
  const lat = latAt(fraction);
  const halfWidth = 1500 / (111.2 * Math.cos(lat * radians));
  return surface(lat, lonAt(fraction) + edge * halfWidth, radius);
}

function space(colours, dark) {
  const sky = document.createElement("canvas");
  sky.width = 1024;
  sky.height = 640;
  const ctx = sky.getContext("2d");
  const gradient = ctx.createRadialGradient(530, 330, 30, 530, 330, 520);
  gradient.addColorStop(0, dark ? colours.selected : colours.subtle);
  gradient.addColorStop(1, colours.background);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 1024, 640);
  let seed = 108;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  ctx.fillStyle = colours.text;
  for (let i = 0; i < 240; i++) {
    ctx.globalAlpha = 0.12 + random() * 0.4;
    ctx.fillRect(random() * 1024, random() * 640, 1.2, 1.2);
  }
  const texture = new CanvasTexture(sky);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

function atmosphere(colour, radius, side) {
  return new Mesh(
    new SphereGeometry(radius, 64, 48),
    new ShaderMaterial({
      ...(side === undefined ? {} : { side }),
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      uniforms: { rim: { value: new Color(colour) } },
      vertexShader: `
        varying vec3 normalView;
        varying vec3 toCamera;
        void main() {
          vec4 view = modelViewMatrix * vec4(position, 1.0);
          normalView = normalMatrix * normal;
          toCamera = -view.xyz;
          gl_Position = projectionMatrix * view;
        }`,
      fragmentShader: `
        uniform vec3 rim;
        varying vec3 normalView;
        varying vec3 toCamera;
        void main() {
          float alignment = abs(dot(normalize(normalView), normalize(toCamera)));
          gl_FragColor = vec4(rim, 0.82 * pow(1.0 - alignment, 3.3));
        }`,
    }),
  );
}

function scanGeometry() {
  const strips = [];
  const lines = [];
  for (let row = 0; row < passSegments; row++) {
    const start = row / passSegments;
    const end = (row + 1) / passSegments;
    for (let column = 0; column < 24; column++) {
      const west = column / 12 - 1;
      const east = (column + 1) / 12 - 1;
      const a = scanPoint(start, west, 1.004);
      const b = scanPoint(start, east, 1.004);
      const c = scanPoint(end, west, 1.004);
      const d = scanPoint(end, east, 1.004);
      strips.push(...a, ...c, ...b, ...b, ...c, ...d);
      lines.push(...c, ...d);
    }
  }
  return [strips, lines].map(positions => new BufferGeometry().setAttribute("position", new Float32BufferAttribute(positions, 3)));
}

export function globeColours(element) {
  const styles = getComputedStyle(element);
  const names = {
    background: "--orbital-background", selected: "--orbital-selected", subtle: "--orbital-subtle",
    text: "--orbital-text", accent: "--orbital-accent", metal: "--map-age-3", hotspot: "--map-age-1",
    coast: "--orbital-boundary",
  };
  return Object.fromEntries(Object.entries(names).map(([key, token]) => [key, styles.getPropertyValue(token).trim()]));
}

export async function createGlobe({ textureUrl, dark, colours, coastlines = [], hero = false, signal }) {
  const texture = await new TextureLoader().loadAsync(textureUrl);
  if (signal?.aborted) {
    texture.dispose();
    signal.throwIfAborted();
  }
  let renderer;
  try {
    renderer = new WebGLRenderer({ antialias: true });
  } catch (error) {
    texture.dispose();
    throw error;
  }
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());

  const scene = new Group();
  const sky = space(colours, dark);
  const camera = new PerspectiveCamera(hero ? 28 : 30, 1, 0.1, 50);
  camera.position.copy(surface(20, hero ? 79 : 70, hero ? 4.03 : 4.5));
  camera.lookAt(0, 0, 0);
  renderer.setClearColor(colours.background);
  const world = new Scene();
  world.background = sky;
  world.add(scene);
  const sunlight = new DirectionalLight(colours.text, dark ? 0.75 : 2);
  sunlight.position.copy(surface(27, dark ? 124 : 48, 8));
  const rim = new DirectionalLight(colours.accent, dark ? 1.3 : 0.75);
  rim.position.copy(surface(-15, 160, 8));
  scene.add(sunlight, rim, new AmbientLight(colours.accent, dark ? 0.32 : 0.65));
  scene.add(new Mesh(new SphereGeometry(1, 96, 72), new MeshPhongMaterial({
    map: texture, shininess: 20,
    ...(dark ? { emissiveMap: texture, emissive: 0xffffff, emissiveIntensity: 0.88 } : {}),
  })));
  scene.add(atmosphere(colours.accent, 1.021));

  const coastMaterial = new LineBasicMaterial({ color: colours.coast, transparent: true, opacity: 0.38 });
  for (const segment of coastlines) {
    const points = segment.map(([lon, lat]) => surface(lat, lon, 1.001));
    scene.add(new Line(new BufferGeometry().setFromPoints(points), coastMaterial));
  }

  const orbit = Array.from({ length: 91 }, (_, index) => {
    const fraction = (index - 9) / 72;
    return surface(latAt(fraction), lonAt(fraction), 1.13);
  });
  scene.add(new Line(new BufferGeometry().setFromPoints(orbit),
    new LineBasicMaterial({ color: colours.accent, transparent: true, opacity: 0.56 })));

  const [strips, lines] = scanGeometry();
  scene.add(
    new Mesh(strips, new MeshBasicMaterial({
      color: colours.accent, side: DoubleSide, transparent: true, opacity: 0.18, depthWrite: false,
    })),
    new LineSegments(lines, new LineBasicMaterial({ color: colours.accent, transparent: true, opacity: 0.48 })),
  );

  const satellite = new Group();
  satellite.add(new Mesh(new BoxGeometry(0.064, 0.06, 0.082), new MeshPhongMaterial({ color: colours.metal })));
  const wingMaterial = new MeshPhongMaterial({ color: colours.accent, shininess: 35 });
  for (const x of [-0.09, 0.09]) {
    const panel = new Mesh(new BoxGeometry(0.11, 0.045, 0.007), wingMaterial);
    panel.position.x = x;
    satellite.add(panel);
  }
  scene.add(satellite);
  const beamGeometry = new BufferGeometry().setAttribute("position",
    new Float32BufferAttribute(new Float32Array(9), 3));
  const beam = new Line(beamGeometry, new LineBasicMaterial({ color: colours.accent, transparent: true, opacity: 0.75 }));
  beam.frustumCulled = false;
  scene.add(beam);

  const hotspotGroup = new Group();
  const heat = new MeshBasicMaterial({ color: colours.hotspot });
  const glow = new MeshBasicMaterial({ color: colours.hotspot, transparent: true, opacity: 0.32, depthWrite: false });
  const coordinates = hero ? [
    satpura, [22.51, 78.49], [22.39, 78.22],
    [11.55, 76.62], [11.43, 76.59], [11.64, 76.83],
    [23.48, 92.72], [23.37, 92.68], [23.28, 92.82],
  ] : [satpura];
  for (const [lat, lon] of coordinates) {
    for (const [material, radius] of [[heat, hero ? 0.009 : 0.014], [glow, 0.024]]) {
      const marker = new Mesh(new SphereGeometry(radius, 14, 12), material);
      marker.position.copy(surface(lat, lon, 1.01));
      hotspotGroup.add(marker);
    }
  }
  scene.add(hotspotGroup);

  function resize(width, height) {
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }

  function draw(progress) {
    const scan = hero ? 0.72 : progress;
    const rows = Math.floor(scan * passSegments);
    strips.setDrawRange(0, rows * 24 * 6);
    lines.setDrawRange(0, rows * 24 * 2);
    satellite.position.copy(surface(latAt(scan), lonAt(scan), 1.18));
    satellite.lookAt(0, 0, 0);
    const edge = beamGeometry.attributes.position;
    const beamPath = [scanPoint(scan, -1, 1.004), satellite.position, scanPoint(scan, 1, 1.004)];
    beamPath.forEach(({ x, y, z }, index) => edge.setXYZ(index, x, y, z));
    edge.needsUpdate = true;
    hotspotGroup.visible = hero || scan >= hotspotFraction;
    renderer.render(world, camera);
  }

  function dispose() {
    const geometries = new Set();
    const materials = new Set([coastMaterial]);
    scene.traverse(object => {
      if (object.geometry) geometries.add(object.geometry);
      if (object.material) materials.add(object.material);
    });
    geometries.forEach(geometry => geometry.dispose());
    materials.forEach(material => material.dispose());
    texture.dispose();
    sky.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    renderer.domElement.remove();
  }

  return { canvas: renderer.domElement, resize, draw, dispose };
}
