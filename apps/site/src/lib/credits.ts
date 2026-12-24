export const source = "https://github.com/santhoshbalaji/open-fimra";
export const firms = "https://www.earthdata.nasa.gov/data/tools/firms";
export const wc = "https://esa-worldcover.org/en/data-access";
export const surveyOfIndia = "https://onlinemaps.surveyofindia.gov.in/addtocart.aspx";
export const lgd = "https://lgdirectory.gov.in/copyRightPolicy.do";
export const lgdCredit = "Local Government Directory, Ministry of Panchayati Raj, Government of India";
export const adminFieldLimits = "Fields can be empty in disputed inter-state areas, outside the mapped polygons, or where there is no current LGD district. Where the former district is mapped, hotspots in districts created after the boundary release are reported under their former district.";
export const blackMarble = "https://science.nasa.gov/earth/earth-observatory/earth-at-night/maps/";
export const independence = "Open FIMRA is an independent open-source project. It is not an official system of the Government of India or of any state government, and it is not affiliated with or endorsed by any government department, the Forest Survey of India, the National Remote Sensing Centre, NASA, NOAA, ESA, the European Union or EUMETSAT.";
export const officialGuidance = "For official guidance, consult the responsible authorities.";
export const shortIndependence = "Independent satellite monitor. Not an official government service.";
export const fireMapNotice = "In an emergency in India, call 112. To report a fire, contact the local forest department. Do not use this map for emergencies. These are independent satellite observations. Hotspots show possible fires. Satellites can miss fires or pick up other heat. Data can arrive late.";
export const blankMapNotice = "A blank area doesn't mean there's no fire. Check the observation time and source coverage.";
export const firmsAcknowledgement = "We acknowledge the use of data and/or imagery from NASA's Fire Information for Resource Management System (FIRMS) (https://earthdata.nasa.gov/firms), part of NASA's Land, Atmosphere Near real-time Capability for Earth observations (LANCE) (https://earthdata.nasa.gov/lance) and NASA's Earth Science Data and Information System (ESDIS).";
export const gibs = "https://nasa-gibs.github.io/gibs-api-docs/";
export const gibsAcknowledgement = "We acknowledge the use of imagery provided by services from NASA's Global Imagery Browse Services (GIBS), part of NASA's Earth Science Data and Information System (ESDIS).";
export const planetaryComputer = "https://planetarycomputer.microsoft.com/";
export const sharpPictureCredit = "Copernicus Sentinel-2 data, shown through the Microsoft Planetary Computer.";
export const sharpPictureSource = (date: string) => `Copernicus Sentinel data ${date.slice(0, 4)} (10 m), through Microsoft`;

export const esri = "https://www.esri.com/";
/** The short line fits under a map. The full list is on the pages about the data. */
export const detailedPictureSource = "Powered by Esri · Picture: Esri, Vantor, Earthstar Geographics and the GIS User Community";
export const detailedPictureCredit = "Esri World Imagery, powered by Esri. Sources: Esri, Vantor, GeoEye, Earthstar Geographics, CNES/Airbus DS, USDA, USGS, AeroGRID, IGN and the GIS User Community.";
export const noaaProcessing = "Source: NOAA/NESDIS. Open FIMRA filters and processes these observations.";
export const ccBy = "https://creativecommons.org/licenses/by/4.0/";
export const noaa = "https://registry.opendata.aws/noaa-jpss/";
export const sentinel = "https://dataspace.copernicus.eu/terms-and-conditions";
export const sentinelCreditFallback = "Copernicus Sentinel data.";

export function sentinelObservationCredit(credit?: string) {
  const absent = "No Copernicus Sentinel-3 observations in this snapshot.";
  if (credit === absent || credit?.match(/^Contains modified Copernicus Sentinel data \d{4}(?:–\d{4})?\.$/)) return credit;
  return sentinelCreditFallback;
}

export const lsaSaf = "https://lsa-saf.eumetsat.int/en/data/products/fire-products/";
export const terrainLicence = "https://dataspace.copernicus.eu/sites/default/files/media/files/2025-06/copernicus_contributing_mission_data_access_v2_cop_dem_licenses.pdf#page=19";
export const terrainCredit = "produced using Copernicus WorldDEM™-90 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved";
export const terrainNotice = "The organisations in charge of the Copernicus programme by law or by delegation do not incur any liability for any use of the Copernicus WorldDEM™-90";
