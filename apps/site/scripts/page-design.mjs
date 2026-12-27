import { fileURLToPath } from "node:url";

// Each page has a current and a new design. The build bundles only the one in use.
const designs = {
  "@page/places": ["components/portal/PlacePage.astro", "look/Places.astro"],
  "@page/fires": ["components/fires/FiresPage.astro", "look/Fires.astro"],
  "@page/home": ["components/portal/HomePage.astro", "look/Map.astro"],
  "@page/layout": ["layouts/AtlasPage.astro", "look/Page.astro"],
  "@page/large-fires": ["look/LargeFiresLegacy.astro", "look/LargeFires.astro"],
  "@page/map": ["components/map/MapPage.astro", "look/MapMoved.astro"],
  "@page/methods": ["components/portal/MethodsPage.astro", "look/About.astro"],
  "@page/season": ["components/portal/SeasonPage.astro", "look/Season.astro"],
};

export const pageDesign = (newLook = process.env.PUBLIC_NEW_LOOK === "1") => Object.fromEntries(
  Object.entries(designs).map(([name, files]) => [name, fileURLToPath(new URL("../src/" + files[Number(newLook)], import.meta.url))]));
