const configured = import.meta.env.PUBLIC_FIRE_MAP_DATA_URL;
const legacy = import.meta.env.PUBLIC_FIMRA_PUBLISH_URL;

export const publication = configured ?? legacy ?? (import.meta.env.BASE_URL === "/" ? "/published/" : "");
export const dossierEnabled = import.meta.env.PUBLIC_FIRE_DOSSIER === "1";
export const dossierPublication = configured?.trim() || legacy?.trim() || "https://data.fimra.cloud/published/";
export const mapHost = import.meta.env.PUBLIC_FIRE_MAP_HOST_URL;
export const outlookEnabled = import.meta.env.PUBLIC_FIRE_WEATHER_OUTLOOK === "1";
export const satelliteEnabled = import.meta.env.PUBLIC_SATELLITE_PICTURES === "1";
export const recurrenceEnabled = import.meta.env.PUBLIC_RECURRENCE === "1";
export const briefsEnabled = import.meta.env.PUBLIC_FIRE_BRIEFS === "1";
export const groundReportsEnabled = import.meta.env.PUBLIC_FIRE_GROUND_REPORTS === "1";
/** The new design puts the map on the home page. */
export const newLook = import.meta.env.PUBLIC_NEW_LOOK === "1";
