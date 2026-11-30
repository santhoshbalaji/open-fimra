import {
  AdditiveBlending, AmbientLight, BoxGeometry, BufferGeometry, CanvasTexture, Color, CylinderGeometry,
  DirectionalLight, DoubleSide, Float32BufferAttribute, Group, Line, LineBasicMaterial, Mesh,
  MeshStandardMaterial, PerspectiveCamera, Points, Scene, ShaderMaterial, SphereGeometry,
  SRGBColorSpace, TextureLoader, Vector3, WebGLRenderer,
} from "three";

const radians = Math.PI / 180;
const earthRadius = 6371;
const scanRows = 96;
const scanColumns = 48;
const crossTrack = 1520 / earthRadius;

// SGP4 samples at 60 s intervals from data/noaa20.tle, beginning 2026-11-27 20:07:20 UTC.
// Near Satpura the heading is 193°. Each entry is geodetic latitude, longitude and altitude in km.
const descendingPass = [
  [34.5676, 87.3799, 830.5], [31.0654, 86.3676, 829.9], [27.5570, 85.4093, 829.4],
  [24.0436, 84.4945, 829.0], [20.5259, 83.6149, 828.6], [17.0047, 82.7635, 828.4],
  [13.4809, 81.9341, 828.4], [9.9551, 81.1215, 828.4], [6.4279, 80.3209, 828.6],
  [2.9001, 79.5278, 829.0],
];

// Illustrative March–April locations, grouped by forest landscape.
const hotspots = [
  // Central Highlands and eastern hills
  [22.479, 78.4305], [22.14, 77.43], [22.78, 79.65], [22.34, 80.78], [23.16, 80.53],
  [21.88, 80.22], [23.72, 81.15], [22.30, 81.64], [20.54, 80.38], [19.35, 81.48],
  [19.79, 81.67], [18.99, 81.10], [20.33, 82.42], [19.50, 82.89], [19.85, 83.95],
  [18.71, 83.07], [17.70, 82.30], [20.79, 84.41], [21.65, 86.25], [21.29, 86.11],
  [22.88, 85.22], [22.14, 85.45], [23.34, 84.37], [21.44, 83.18],
  // Western Ghats and adjoining uplands
  [11.55, 76.62], [11.17, 76.47], [10.28, 77.09], [12.09, 75.99], [13.11, 75.45],
  [14.62, 74.79], [15.18, 74.52], [15.90, 74.14], [17.37, 73.75], [15.88, 78.92],
  // North-east hills
  [23.48, 92.72], [22.88, 92.82], [24.29, 93.58], [24.98, 93.36], [26.25, 94.55],
  [25.63, 94.40], [25.52, 90.85], [25.31, 91.73], [27.26, 95.36], [26.94, 94.85],
  // Himalayan foothills
  [29.68, 79.22], [29.22, 79.74], [30.21, 78.46], [30.66, 77.91], [28.92, 80.20],
  [27.07, 88.42], [26.64, 88.75], [27.02, 92.82],
];

function surface(lat, lon, radius = 1) {
  return new Vector3(
    radius * Math.cos(lat * radians) * Math.cos(lon * radians),
    radius * Math.sin(lat * radians),
    -radius * Math.cos(lat * radians) * Math.sin(lon * radians),
  );
}

function track(fraction) {
  const index = fraction * (descendingPass.length - 1);
  const i = Math.max(0, Math.min(descendingPass.length - 2, Math.floor(index)));
  const current = descendingPass[i];
  const next = descendingPass[i + 1];
  const [lat, lon, altitude] = current.map((value, axis) => value + (next[axis] - value) * (index - i));
  const centre = surface(lat, lon);
  const along = surface(...next.slice(0, 2)).sub(surface(...current.slice(0, 2))).normalize();
  const across = along.clone().cross(centre).normalize();
  return { centre, along, across, altitude };
}

function scanPoint(fraction, edge, radius) {
  // Sweep on a great circle normal to the ground track. A slight along-track
  // displacement shows the bowed scan, and the shader widens samples at the edges.
  const { centre, across } = track(fraction + 0.013 * edge ** 2);
  const angle = edge * crossTrack;
  return centre.multiplyScalar(Math.cos(angle)).addScaledVector(across, Math.sin(angle)).multiplyScalar(radius);
}

function randomSequence(seed) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

function space(colours, compact) {
  const sky = document.createElement("canvas");
  sky.width = compact ? 1024 : 1440;
  sky.height = compact ? 1024 : 810;
  const ctx = sky.getContext("2d");
  const [x, y, falloff] = compact ? [512, 500, 505] : [990, 270, 750];
  const gradient = ctx.createRadialGradient(x, y, 10, x, y, falloff);
  gradient.addColorStop(0, colours.selected);
  gradient.addColorStop(1, colours.background);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, sky.width, sky.height);
  const random = randomSequence(108);
  ctx.fillStyle = colours.text;
  for (let i = 0; i < 280; i++) {
    ctx.globalAlpha = 0.1 + random() ** 3 * 0.5;
    const size = 0.55 + random() ** 3 * 0.95;
    ctx.fillRect(random() * sky.width, random() * sky.height, size, size);
  }
  const texture = new CanvasTexture(sky);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

const surfaceVertex = `
  varying vec3 radial;
  varying vec2 texCoord;
  void main() {
    radial = position;
    texCoord = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

function earth(texture, dark, colours, sun) {
  return new Mesh(new SphereGeometry(1, 160, 112), new ShaderMaterial({
    uniforms: {
      marble: { value: texture },
      sun: { value: sun },
      tint: { value: new Color(colours.accent) },
      night: { value: dark },
    },
    vertexShader: surfaceVertex,
    fragmentShader: `
      uniform sampler2D marble;
      uniform vec3 sun, tint;
      uniform bool night;
      varying vec3 radial;
      varying vec2 texCoord;
      void main() {
        vec3 n = normalize(radial);
        float incident = dot(n, sun);
        vec3 texel = texture2D(marble, texCoord).rgb;
        vec3 ground = night
          ? texel * (0.70 + 0.37 * max(incident, 0.0)) + tint * 0.009
          : texel * (0.10 + 0.86 * smoothstep(-0.22, 0.85, incident));
        gl_FragColor = vec4(ground, 1.0);
        #include <colorspace_fragment>
      }`,
  }));
}

function atmosphere(colour, sun) {
  return new Mesh(
    new SphereGeometry(1.026, 128, 88),
    new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      uniforms: { rim: { value: new Color(colour) }, sun: { value: sun } },
      vertexShader: surfaceVertex,
      fragmentShader: `
        uniform vec3 rim, sun;
        varying vec3 radial;
        void main() {
          vec3 n = normalize(radial);
          float facing = max(dot(n, normalize(cameraPosition - radial)), 0.0);
          float light = 0.14 + 0.66 * smoothstep(-0.6, 0.85, dot(n, sun));
          gl_FragColor = vec4(rim, light * pow(1.0 - facing, 5.0));
          #include <colorspace_fragment>
        }`,
    }),
  );
}

function swath(colours, progress) {
  const positions = [];
  const coords = [];
  const triangles = [];
  for (let row = 0; row <= scanRows; row++) {
    for (let column = 0; column <= scanColumns; column++) {
      const fraction = row / scanRows;
      const edge = column / scanColumns * 2 - 1;
      positions.push(...scanPoint(fraction, edge, 1.0012));
      coords.push(edge, fraction);
      if (row < scanRows && column < scanColumns) {
        const a = row * (scanColumns + 1) + column;
        const b = a + scanColumns + 1;
        triangles.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }
  }
  const geometry = new BufferGeometry()
    .setAttribute("position", new Float32BufferAttribute(positions, 3))
    .setAttribute("uv", new Float32BufferAttribute(coords, 2))
    .setIndex(triangles);
  return new Mesh(geometry, new ShaderMaterial({
    side: DoubleSide,
    transparent: true,
    depthWrite: false,
    uniforms: { accent: { value: new Color(colours.accent) }, progress, rows: { value: 47 } },
    vertexShader: surfaceVertex,
    fragmentShader: `
      uniform vec3 accent;
      uniform float progress, rows;
      varying vec3 radial;
      varying vec2 texCoord;
      void main() {
        float edge = abs(texCoord.x);
        float t = texCoord.y;
        float row = t * rows;
        float d = abs(fract(row + 0.5) - 0.5);
        float aa = fwidth(row) * 0.55;
        // The along-track width grows towards either scan edge.
        float line = 1.0 - smoothstep(0.04, 0.04 + aa + 0.04 * edge * edge, d);
        float nadir = 1.0 - smoothstep(0.001, 0.001 + fwidth(edge), edge);
        float window = smoothstep(0.0, 0.18, t) * (1.0 - smoothstep(0.77, 1.0, t));
        float covered = 1.0 - smoothstep(progress - 0.018, progress, t);
        float visible = smoothstep(0.0, 0.08, dot(normalize(radial), normalize(cameraPosition - radial)));
        float alpha = (0.041 + 0.15 * line + 0.42 * nadir) * (1.0 - smoothstep(0.93, 1.0, edge));
        gl_FragColor = vec4(accent, alpha * window * covered * visible);
        #include <colorspace_fragment>
      }`,
  }));
}

function foilRelief() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 96;
  const ctx = canvas.getContext("2d");
  const image = ctx.createImageData(canvas.width, canvas.height);
  const random = randomSequence(43013);
  for (let y = 0; y < canvas.height; y++) {
    for (let x = 0; x < canvas.width; x++) {
      const wrinkle = Math.sin(x * 0.39 + Math.sin(y * 0.16) * 2.2) *
        Math.cos(y * 0.23 + Math.sin(x * 0.14));
      const value = 129 + 32 * wrinkle + 12 * random();
      image.data.set([value, value, value, 255], (y * canvas.width + x) * 4);
    }
  }
  ctx.putImageData(image, 0, 0);
  return new CanvasTexture(canvas);
}

function spacecraft(colours) {
  const model = new Group();
  const metal = (color, metalness, roughness) => new MeshStandardMaterial({ color, metalness, roughness });
  const foil = new MeshStandardMaterial({
    color: colours.gold, metalness: 0.56, roughness: 0.36, bumpMap: foilRelief(), bumpScale: 0.003,
  });
  const foilSeams = metal(colours.gold, 0.68, 0.62);
  const aluminium = metal(colours.text, 0.56, 0.26);
  const graphite = metal(colours.frame, 0.40, 0.64);
  const aperture = metal(colours.background, 0.1, 0.38);
  const cells = [0.22, 0.30, 0.37].map(light => metal(
    new Color(colours.frame).lerp(new Color(colours.accent), light), 0.45, 0.22,
  ));

  function box(material, dimensions, position, parent = model) {
    const mesh = new Mesh(new BoxGeometry(...dimensions), material);
    mesh.position.set(...position);
    parent.add(mesh);
    return mesh;
  }

  function cylinder(material, top, bottom, length, position) {
    const mesh = new Mesh(new CylinderGeometry(top, bottom, length, 12), material);
    mesh.rotation.x = Math.PI / 2;
    mesh.position.set(...position);
    model.add(mesh);
    return mesh;
  }

  // +Z is nadir. The bus has cladding seams and a separate instrument deck.
  box(foil, [0.91, 0.70, 1.15], [0, 0, -0.05]);
  for (const z of [-0.54, -0.16, 0.21, 0.49]) {
    box(foilSeams, [0.93, 0.72, 0.037], [0, 0, z]);
  }
  box(aluminium, [1.06, 0.81, 0.10], [0, 0, 0.52]);
  box(graphite, [0.49, 0.49, 0.34], [0.14, 0.05, 0.71]);
  cylinder(aluminium, 0.166, 0.14, 0.09, [0.14, 0.05, 0.89]);
  cylinder(aperture, 0.117, 0.12, 0.012, [0.14, 0.05, 0.941]);
  box(aluminium, [0.27, 0.45, 0.19], [-0.30, -0.08, 0.65]);
  box(graphite, [0.17, 0.31, 0.014], [-0.30, -0.08, 0.75]);
  for (const x of [-0.34, 0.36]) {
    cylinder(aluminium, 0.014, 0.028, 0.42, [x, 0.24, -0.73]).rotateX(x);
  }
  cylinder(aluminium, 0.158, 0.029, 0.09, [-0.23, -0.22, -0.68]);

  // One articulated boom and a three-panel wing, with individual photovoltaic cells.
  box(aluminium, [0.79, 0.08, 0.09], [-0.77, 0.01, -0.16]);
  const wing = new Group();
  wing.position.set(-1.17, 0.01, -0.16);
  wing.rotation.x = -0.31;
  model.add(wing);
  for (let panel = 0; panel < 3; panel++) {
    const x = -0.39 - panel * 0.80;
    box(graphite, [0.77, 0.60, 0.044], [x, 0, 0], wing);
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 5; col++) {
        const material = cells[(row + 2 * col + panel) % cells.length];
        const position = [x + (col - 2) * 0.146, (row - 1.5) * 0.14];
        box(material, [0.132, 0.128, 0.012], [...position, 0.026], wing);
        box(material, [0.132, 0.128, 0.012], [...position, -0.026], wing);
      }
    }
  }
  model.scale.setScalar(0.058);
  return { model, foilMap: foil.bumpMap };
}

function heatPoints(colours, progress, size, hero) {
  const positions = [];
  const rgb = [];
  const reveal = [];
  const spread = [];
  const random = randomSequence(602);
  hotspots.forEach(([lat, lon], index) => {
    const point = surface(lat, lon);
    let best = -1;
    let time = 0;
    for (let sample = 0; sample <= scanRows; sample++) {
      const fraction = sample / scanRows;
      const proximity = point.dot(track(fraction).centre);
      if (proximity > best) {
        best = proximity;
        time = fraction;
      }
    }
    if (!hero && best < Math.cos(crossTrack)) return;
    positions.push(...point.multiplyScalar(1.002));
    const age = index % 7;
    const colour = new Color(colours.ages[age < 3 ? 0 : age < 5 ? 1 : age === 5 ? 2 : 3]);
    rgb.push(colour.r, colour.g, colour.b);
    reveal.push(hero ? -1 : time);
    spread.push(0.83 + random() * 0.29);
  });
  const geometry = new BufferGeometry()
    .setAttribute("position", new Float32BufferAttribute(positions, 3))
    .setAttribute("rgb", new Float32BufferAttribute(rgb, 3))
    .setAttribute("reveal", new Float32BufferAttribute(reveal, 1))
    .setAttribute("spread", new Float32BufferAttribute(spread, 1));
  const material = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { progress, size, light: { value: new Color(colours.text) } },
    vertexShader: `
      attribute vec3 rgb;
      attribute float reveal, spread;
      uniform float progress, size;
      varying vec3 tone;
      varying float visible;
      void main() {
        tone = rgb;
        visible = smoothstep(reveal, reveal + 0.025, progress);
        gl_PointSize = size * spread;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform vec3 light;
      varying vec3 tone;
      varying float visible;
      void main() {
        float r = 2.0 * length(gl_PointCoord - vec2(0.5));
        float core = 1.0 - smoothstep(0.29, 0.45, r);
        float halo = exp(-4.7 * r * r) * (1.0 - smoothstep(0.82, 1.0, r));
        gl_FragColor = vec4(mix(tone, light, 0.30 * (1.0 - smoothstep(0.0, 0.28, r))), visible * max(core, halo * 0.64));
        #include <colorspace_fragment>
      }`,
  });
  const points = new Points(geometry, material);
  points.renderOrder = 3;
  return points;
}

export function globeColours(element) {
  const styles = getComputedStyle(element);
  const token = name => styles.getPropertyValue(name).trim();
  return {
    background: token("--orbital-background"),
    selected: token("--orbital-selected"),
    text: token("--orbital-text"),
    accent: token("--orbital-accent"),
    gold: token("--orbital-density-4"),
    frame: token("--orbital-on-accent"),
    ages: [1, 2, 3, 4].map(age => token(`--map-age-${age}`)),
  };
}

export async function createGlobe({ textureUrl, dark, colours, hero = false, compact = false, signal }) {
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

  const scene = new Scene();
  const sky = space(colours, compact);
  scene.background = sky;
  const camera = new PerspectiveCamera(hero ? 28 : 30, 1, 0.1, 50);
  camera.position.copy(surface(hero ? 24 : 22, hero ? 76 : 77, hero && !compact ? 3.65 : 4.42));
  camera.lookAt(0, 0, 0);
  const sunDirection = surface(26, 40);
  const sun = new DirectionalLight(colours.text, dark ? 2.5 : 3.5);
  sun.position.copy(surface(30, 41, 8));
  const rim = new DirectionalLight(colours.accent, 2.3);
  rim.position.copy(surface(-18, 149, 8));
  const fill = new DirectionalLight(colours.text, 0.8);
  fill.position.copy(surface(18, 88, 8));
  scene.add(sun, rim, fill, new AmbientLight(colours.text, 0.68));
  scene.add(earth(texture, dark, colours, sunDirection));
  const limb = atmosphere(colours.accent, sunDirection);
  limb.renderOrder = 1;
  scene.add(limb);
  const progress = { value: 0 };
  const pointSize = { value: 1 };
  const band = swath(colours, progress);
  band.renderOrder = 2;
  scene.add(band, heatPoints(colours, progress, pointSize, hero));

  const { model: satellite, foilMap } = spacecraft(colours);
  scene.add(satellite);
  const beamGeometry = new BufferGeometry().setAttribute("position", new Float32BufferAttribute(new Float32Array(6), 3));
  const beam = new Line(beamGeometry, new LineBasicMaterial({ color: colours.accent, transparent: true, opacity: 0.33 }));
  beam.frustumCulled = false;
  scene.add(beam);

  function resize(width, height) {
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    if (hero && !compact) camera.setViewOffset(width, height, -width * 0.265, -height * 0.062, width, height);
    else camera.updateProjectionMatrix();
    pointSize.value = Math.max(7, height * 0.017) * renderer.getPixelRatio();
  }

  function draw(fraction) {
    // Frame the hero near the end of the descending pass, with the completed
    // swath trailing north of the spacecraft as it does during playback.
    const positionAlongPass = hero ? 0.9 : fraction;
    progress.value = positionAlongPass;
    const position = track(positionAlongPass);
    satellite.position.copy(position.centre).multiplyScalar(1 + position.altitude / earthRadius);
    satellite.up.copy(position.along).negate();
    satellite.lookAt(0, 0, 0);
    satellite.rotateZ(0.45);
    const beamPath = [position.centre.multiplyScalar(1.002), satellite.position];
    beamPath.forEach(({ x, y, z }, index) => beamGeometry.attributes.position.setXYZ(index, x, y, z));
    beamGeometry.attributes.position.needsUpdate = true;
    renderer.render(scene, camera);
  }

  function dispose() {
    const materials = new Set();
    scene.traverse(object => {
      object.geometry?.dispose();
      if (object.material) materials.add(object.material);
    });
    materials.forEach(material => material.dispose());
    texture.dispose();
    sky.dispose();
    foilMap.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    renderer.domElement.remove();
  }

  return { canvas: renderer.domElement, resize, draw, dispose };
}
