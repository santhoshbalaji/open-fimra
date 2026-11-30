import {
  AmbientLight, BackSide, BufferGeometry, Color, DirectionalLight, DoubleSide, Float32BufferAttribute,
  LineBasicMaterial, LineLoop, Mesh, MeshBasicMaterial, MeshStandardMaterial, PerspectiveCamera,
  PlaneGeometry, Scene, SphereGeometry, TextureLoader, Vector3,
} from "three";

const size = 4.6;
const footprintHalf = size * 0.135;
const segments = 128;

async function loadRaster(url) {
  const texture = await new TextureLoader().loadAsync(url);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 256;
  const context = canvas.getContext("2d");
  context.drawImage(texture.image, 0, 0);
  const { data } = context.getImageData(0, 0, 256, 256);
  texture.dispose();
  return (x, z) => {
    const pixel = coordinate => Math.max(0, Math.min(255, Math.round((coordinate / size + 0.5) * 255)));
    return data[4 * (pixel(z) * 256 + pixel(x))] / 255;
  };
}

function cutaway(height, material) {
  const rim = [];
  for (const [ax, az, bx, bz] of squareEdges(size / 2)) {
    for (let i = 0; i < segments; i++) {
      const x = ax + (bx - ax) * i / segments;
      const z = az + (bz - az) * i / segments;
      rim.push([x, height(x, z), z]);
    }
  }
  const sides = rim.flatMap((a, index) => {
    const b = rim[(index + 1) % rim.length];
    const base = ([x, , z]) => [x, -0.31, z];
    return [...a, ...base(a), ...b, ...b, ...base(a), ...base(b)];
  });
  const geometry = new BufferGeometry().setAttribute("position", new Float32BufferAttribute(sides, 3));
  geometry.computeVertexNormals();
  return new Mesh(geometry, material);
}

function squareEdges(half) {
  return [[-half, -half, half, -half], [half, -half, half, half],
    [half, half, -half, half], [-half, half, -half, -half]];
}

export async function terrain(step, aspect) {
  const [dem, trees] = await Promise.all([
    loadRaster("/cache/satpura-dem.png"), loadRaster("/cache/satpura-trees.png"),
  ]);
  const styles = getComputedStyle(document.documentElement);
  const token = name => styles.getPropertyValue(name).trim();
  const colour = name => new Color(token(name));
  const scene = new Scene();
  scene.background = colour("--site-canvas");
  const camera = new PerspectiveCamera(33, aspect, 0.1, 60);
  const cameraPositions = [[5.9, 4.4, 6.0], [3.3, 4.7, 3.9], [4.7, 3.9, 5.3]];
  camera.position.set(...cameraPositions[step - 1]);
  camera.lookAt(0, 0.38, 0);

  const sun = new DirectionalLight(0xfff4e7, 2.0);
  sun.position.set(-5.5, 8.5, 4.5);
  const fill = new DirectionalLight(token("--orbital-accent"), 0.8);
  fill.position.set(5.5, 4.5, -5);
  scene.add(sun, fill, new AmbientLight(0xe8ecf2, 0.62));

  const height = (x, z) => dem(x, z) * 0.92;
  const geometry = new PlaneGeometry(size, size, segments, segments);
  geometry.rotateX(-Math.PI / 2);
  const positions = geometry.attributes.position;
  const vertexColours = [];
  const stone = colour("--map-land");
  const tree = colour("--role-tree-cover");
  const highlight = colour("--site-canvas");
  for (let i = 0; i < positions.count; i++) {
    const x = positions.getX(i);
    const z = positions.getZ(i);
    const y = height(x, z);
    positions.setY(i, y);
    const green = step === 1 ? trees(x, z) * 0.35 : trees(x, z) * 0.92;
    const tone = stone.clone().lerp(tree, green).lerp(highlight, y * 0.24);
    vertexColours.push(tone.r, tone.g, tone.b);
  }
  geometry.setAttribute("color", new Float32BufferAttribute(vertexColours, 3));
  geometry.computeVertexNormals();
  scene.add(new Mesh(geometry, new MeshStandardMaterial({ vertexColors: true, roughness: 0.9 })));
  scene.add(cutaway(height, new MeshStandardMaterial({ color: token("--site-boundary"), side: DoubleSide })));

  const outline = squareEdges(footprintHalf).flatMap(([ax, az, bx, bz]) =>
    Array.from({ length: 32 }, (_, i) => {
      const x = ax + (bx - ax) * i / 32;
      const z = az + (bz - az) * i / 32;
      return new Vector3(x, height(x, z) + 0.045, z);
    }));
  scene.add(new LineLoop(new BufferGeometry().setFromPoints(outline),
    new LineBasicMaterial({ color: token("--orbital-accent") })));

  if (step === 1) {
    const beam = squareEdges(footprintHalf).flatMap(([x, z, nextX, nextZ]) =>
      [0, 2.8, 0, x, height(x, z) + 0.035, z, nextX, height(nextX, nextZ) + 0.035, nextZ]);
    const beamGeometry = new BufferGeometry().setAttribute("position", new Float32BufferAttribute(beam, 3));
    scene.add(new Mesh(beamGeometry, new MeshBasicMaterial({
      color: token("--orbital-accent"), side: DoubleSide, transparent: true, opacity: 0.21, depthWrite: false,
    })));
  }

  if (step === 2) {
    // Display a schematic 8 × 8 grid sampled from the underlying 10 m class raster.
    const cell = footprintHalf / 4;
    const grid = new PlaneGeometry(cell * 0.84, cell * 0.84);
    grid.rotateX(-Math.PI / 2);
    const classified = [token("--site-canvas"), token("--orbital-forest")].map(color => new MeshBasicMaterial({
      color, side: DoubleSide, transparent: true, opacity: 0.82, depthWrite: false,
    }));
    for (let col = 0; col < 8; col++) {
      for (let row = 0; row < 8; row++) {
        const x = (col - 3.5) * cell;
        const z = (row - 3.5) * cell;
        const tile = new Mesh(grid, classified[trees(x, z)]);
        tile.position.set(x, height(x, z) + 0.075, z);
        scene.add(tile);
      }
    }
  }

  if (step === 3) {
    const hotspot = new Mesh(new SphereGeometry(0.087, 20, 16),
      new MeshBasicMaterial({ color: token("--map-age-1") }));
    hotspot.position.set(0, height(0, 0) + 0.19, 0);
    scene.add(hotspot);
    const halo = new Mesh(new SphereGeometry(0.104, 20, 16),
      new MeshBasicMaterial({ color: token("--map-age-outline"), side: BackSide }));
    // The rear half shows as an outline around the visible marker.
    halo.position.copy(hotspot.position);
    scene.add(halo);
  }

  return { scene, camera };
}
