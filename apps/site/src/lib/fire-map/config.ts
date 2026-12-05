const configured = import.meta.env.PUBLIC_FIRE_MAP_DATA_URL;
const legacy = import.meta.env.PUBLIC_FIMRA_PUBLISH_URL;

export const publication = configured ?? legacy ?? (import.meta.env.BASE_URL === "/" ? "/published/" : "");
export const mapHost = import.meta.env.PUBLIC_FIRE_MAP_HOST_URL;
export const recurrenceEnabled = import.meta.env.PUBLIC_RECURRENCE === "1";
