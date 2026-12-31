const configured = import.meta.env.PUBLIC_FIRE_MAP_DATA_URL;
const legacy = import.meta.env.PUBLIC_FIMRA_PUBLISH_URL;

export const publication = configured ?? legacy ?? (import.meta.env.BASE_URL === "/" ? "/published/" : "");
export const dossierEnabled = import.meta.env.PUBLIC_FIRE_DOSSIER === "1";
export const dossierPublication = configured?.trim() || legacy?.trim() || "https://data.fimra.cloud/published/";
export const mapHost = import.meta.env.PUBLIC_FIRE_MAP_HOST_URL;
export const outlookEnabled = import.meta.env.PUBLIC_FIRE_WEATHER_OUTLOOK === "1";
export const satelliteEnabled = import.meta.env.PUBLIC_SATELLITE_PICTURES === "1";
/** Closer in, a sharper picture from Microsoft lies over the one from NASA. */
export const sharpEnabled = satelliteEnabled && import.meta.env.PUBLIC_SHARP_SATELLITE === "1";
/** With a key from Esri, the reader can also choose an older but far more detailed picture. */
export const detailedKey = satelliteEnabled ? import.meta.env.PUBLIC_DETAILED_SATELLITE_KEY?.trim() ?? "" : "";
export const detailedEnabled = Boolean(detailedKey);
export const recurrenceEnabled = import.meta.env.PUBLIC_RECURRENCE === "1";
/** The publisher counts heat mostly on mapped cropland under other land. Set it with the publisher's own switch. */
export const farmlandRule = import.meta.env.PUBLIC_FARMLAND_RULE === "1";
export const briefsEnabled = import.meta.env.PUBLIC_FIRE_BRIEFS === "1";
export const groundReportsEnabled = import.meta.env.PUBLIC_FIRE_GROUND_REPORTS === "1";
const counterUrl = import.meta.env.PUBLIC_VISIT_COUNTER_URL?.trim();
const counterWebsite = import.meta.env.PUBLIC_VISIT_COUNTER_WEBSITE?.trim();
/** Visits are counted only with both settings, and the privacy notice then says so. */
export const visitCounter = counterUrl && counterWebsite ? { url: counterUrl, website: counterWebsite } : undefined;
