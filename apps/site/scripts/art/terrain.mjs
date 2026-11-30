import {
  BackSide, BufferGeometry, CanvasTexture, Color, DoubleSide, Float32BufferAttribute,
  Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Scene, SphereGeometry,
  SRGBColorSpace, TextureLoader,
} from "three";

const size = 4.6;
const segments = 144;

async function raster(url) {
  const texture = await new TextureLoader().loadAsync(url);
  const { width, height } = texture.image;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(texture.image, 0, 0);
  const { data } = ctx.getImageData(0, 0, width, height);
  texture.dispose();
  return { width, height, data };
}

function elevationSampler(dem, relief) {
  const sample = (x, y) => {
    const i = (Math.min(dem.width - 1, x) + Math.min(dem.height - 1, y) * dem.width) * 4;
    return (dem.data[i] * 256 + dem.data[i + 1]) / 65535 * relief;
  };
  return (u, v) => {
    const x = Math.max(0, u * dem.width - 0.5);
    const y = Math.max(0, v * dem.height - 0.5);
    const i = Math.floor(x);
    const j = Math.floor(y);
    const top = sample(i, j) + (sample(i + 1, j) - sample(i, j)) * (x - i);
    const bottom = sample(i, j + 1) + (sample(i + 1, j + 1) - sample(i, j + 1)) * (x - i);
    return top + (bottom - top) * (y - j);
  };
}

function drape(dem, trees, footprint, step, token, dark) {
  const base = document.createElement("canvas");
  base.width = trees.width;
  base.height = trees.height;
  const context = base.getContext("2d");
  const pixels = context.createImageData(base.width, base.height);
  const land = new Color(token("--map-land"));
  const forest = new Color(token("--role-tree-cover"));
  const ink = new Color(token("--site-ink"));
  const pale = new Color(token("--site-surface"));
  const colour = new Color();
  for (let y = 0; y < base.height; y++) {
    for (let x = 0; x < base.width; x++) {
      const index = (y * base.width + x) * 4;
      const tree = trees.data[index] > 0;
      const u = (x + 0.5) / base.width;
      const v = (y + 0.5) / base.height;
      const inside = u >= footprint[0] && u <= footprint[2] && v >= footprint[1] && v <= footprint[3];
      const canopy = step === 1 ? 0.29 : step === 2 && inside ? 0.92 : 0.55;
      const shade = dem.data[index + 2] / 255;
      colour.copy(land).lerp(forest, tree ? canopy : 0);
      if (dark) {
        colour.lerp(pale, 0.20).lerp(ink, Math.max(0.015, shade * 0.29 - 0.04));
      } else {
        colour.lerp(ink, (1 - shade) ** 1.5 * 0.62).lerp(pale, shade * 0.11);
      }
      colour.convertLinearToSRGB();
      pixels.data.set([colour.r * 255, colour.g * 255, colour.b * 255, 255], index);
    }
  }
  context.putImageData(pixels, 0, 0);

  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 2048;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(base, 0, 0, canvas.width, canvas.height);
  const [left, top, right, bottom] = footprint.map(value => value * canvas.width);
  ctx.strokeStyle = token("--orbital-background");
  ctx.lineWidth = 15;
  ctx.strokeRect(left, top, right - left, bottom - top);
  ctx.strokeStyle = token("--orbital-text");
  ctx.lineWidth = 6;
  ctx.strokeRect(left, top, right - left, bottom - top);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

function cutaway(toWorld, material) {
  const sides = [];
  const edges = [[0, 0, 1, 0], [1, 0, 1, 1], [1, 1, 0, 1], [0, 1, 0, 0]];
  const base = ([x, , z]) => [x, -0.26, z];
  for (const [ax, ay, bx, by] of edges) {
    const sample = i => toWorld(ax + (bx - ax) * i / segments, ay + (by - ay) * i / segments);
    for (let i = 0; i < segments; i++) {
      const a = sample(i);
      const b = sample(i + 1);
      sides.push(...a, ...base(a), ...b, ...b, ...base(a), ...base(b));
    }
  }
  const geometry = new BufferGeometry().setAttribute("position", new Float32BufferAttribute(sides, 3));
  return new Mesh(geometry, material);
}

export async function terrain(step, aspect) {
  const [dem, trees, metadata] = await Promise.all([
    raster("/cache/satpura-dem.png"), raster("/cache/satpura-trees.png"),
    fetch("/src/components/illustration/satpura.json").then(response => response.json()),
  ]);
  const styles = getComputedStyle(document.documentElement);
  const token = name => styles.getPropertyValue(name).trim();
  const dark = document.documentElement.dataset.theme === "dark";
  const scene = new Scene();
  scene.background = new Color(token("--site-canvas"));
  const camera = new PerspectiveCamera(33, aspect, 0.1, 60);
  const positions = [[4.2, 4.5, 6.3], [2.7, 5.9, 4.4], [3.7, 4.4, 5.4]];
  camera.position.set(...positions[step - 1]);
  camera.lookAt(0, step === 1 ? 0.63 : 0.35, 0);

  const depth = size * metadata.heightMetres / metadata.widthMetres;
  const elevation = elevationSampler(dem, size * metadata.reliefMetres / metadata.widthMetres * 1.45);
  const toWorld = (u, v) => [size * (u - 0.5), elevation(u, v), depth * (v - 0.5)];
  const geometry = new PlaneGeometry(size, depth, segments, segments);
  geometry.rotateX(-Math.PI / 2);
  const vertices = geometry.attributes.position;
  const uv = geometry.attributes.uv;
  for (let i = 0; i < vertices.count; i++) vertices.setY(i, elevation(uv.getX(i), 1 - uv.getY(i)));
  scene.add(new Mesh(geometry, new MeshBasicMaterial({
    map: drape(dem, trees, metadata.footprint, step, token, dark),
  })));
  scene.add(cutaway(toWorld, new MeshBasicMaterial({ color: token("--site-boundary"), side: DoubleSide })));

  const [left, top, right, bottom] = metadata.footprint;
  const centre = toWorld((left + right) / 2, (top + bottom) / 2);
  if (step === 1) {
    const corners = [[left, top], [right, top], [right, bottom], [left, bottom]];
    const beam = corners.flatMap(([u, v], index) => [
      centre[0], 2.35, centre[2], ...toWorld(u, v), ...toWorld(...corners[(index + 1) % 4]),
    ]);
    const beamGeometry = new BufferGeometry().setAttribute("position", new Float32BufferAttribute(beam, 3));
    scene.add(new Mesh(beamGeometry, new MeshBasicMaterial({
      color: token("--site-accent"), side: DoubleSide, transparent: true, opacity: 0.14, depthWrite: false,
    })));
  }

  if (step === 3) {
    const hotspot = new Mesh(new SphereGeometry(0.065, 24, 16),
      new MeshBasicMaterial({ color: token("--map-age-1") }));
    hotspot.position.set(centre[0], centre[1] + 0.15, centre[2]);
    scene.add(hotspot);
    const halo = new Mesh(new SphereGeometry(0.079, 24, 16),
      new MeshBasicMaterial({ color: token("--map-age-outline"), side: BackSide }));
    halo.position.copy(hotspot.position);
    scene.add(halo);
  }

  return { scene, camera };
}
