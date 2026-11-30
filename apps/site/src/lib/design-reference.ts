import tokens from "../../../../docs/design-system/tokens.json";

type Theme = "light" | "dark";
type Role = keyof typeof tokens.semantic.color;

const cssName = (key: string) => key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);
const palette = tokens.primitives.palette;
function value(theme: Theme, role: Role) {
  const key = tokens.semantic.color[role].split(".").at(-1) as keyof typeof palette.light;
  return palette[theme][key];
}

function luminance(hex: string) {
  const channels = [1, 3, 5].map(start => Number.parseInt(hex.slice(start, start + 2), 16) / 255);
  const [red, green, blue] = channels.map(channel =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}
const contrast = (a: string, b: string) => {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  const ratio = (high + 0.05) / (low + 0.05);
  // Truncate rather than rounding a near miss up to a WCAG threshold.
  return `${(Math.floor(ratio * 100) / 100).toFixed(2)}:1`;
};

const contrasts: Partial<Record<Role, readonly Role[]>> = {
  text: ["canvas", "surface", "surfaceSubtle"],
  textSecondary: ["canvas", "surface", "surfaceSubtle"],
  textMuted: ["canvas", "surface", "surfaceSubtle"],
  controlBoundary: ["canvas", "surface"],
  action: ["canvas", "surface", "selected"],
  actionText: ["action", "actionHover"],
  focus: ["canvas", "surface", "selected"],
  danger: ["canvas", "surface", "surfaceSubtle"],
  successText: ["canvas", "surface"],
  warningText: ["canvas", "surface", "surfaceSubtle"],
  treeCover: ["canvas", "surface"],
};

export const colourRows = (Object.keys(tokens.semantic.color) as Role[]).map(role => ({
  token: `--role-${cssName(role)}`,
  light: value("light", role),
  dark: value("dark", role),
  backgrounds: contrasts[role]?.map(bg => ({
    label: cssName(bg),
    light: contrast(value("light", role), value("light", bg)),
    dark: contrast(value("dark", role), value("dark", bg)),
  })),
}));

const editorialRoles = new Set(["display", "heading", "subhead"]);
function fontFamily(role: string): "Newsreader" | "IBM Plex Mono" | "Inter" {
  if (editorialRoles.has(role)) return "Newsreader";
  return role === "telemetry" ? "IBM Plex Mono" : "Inter";
}
export const typeRows = Object.entries(tokens.primitives.font.siteSteps).map(([role, spec]) => ({
  role: cssName(role),
  family: fontFamily(role),
  ...spec,
}));

export const { grid, spacePx, motionMs, motionEasing } = tokens.primitives;
