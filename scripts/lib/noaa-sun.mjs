// Sunset times from the NOAA Global Monitoring Laboratory's "General Solar
// Position Calculations" (the equations behind the NOAA Solar Calculator,
// https://gml.noaa.gov/grad/solcalc/solareqns.PDF): fractional year, equation
// of time and solar declination, then the hour angle at the official zenith of
// 90.833 degrees (refraction and the sun's radius included). NOAA states the
// method is accurate to about a minute at these latitudes.
//
// Used only by scripts/test-long-job-windows.mjs to check the daylight table in
// assets/js/booking-source-of-truth.js (outdoorLatestFinish). Nothing at run
// time calls it.

const RAD = Math.PI / 180;

function dayOfYear(year, month, day) {
  return Math.round((Date.UTC(year, month - 1, day) - Date.UTC(year, 0, 1)) / 86400000) + 1;
}

function isLeap(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Sunset in minutes after midnight UTC on a calendar date at lat/lng (degrees, east positive). */
export function sunsetUtcMinutes({ year, month, day, lat, lng }) {
  const days = isLeap(year) ? 366 : 365;
  // Evaluated at local afternoon (about 23:00 UTC for Texas), close to sunset.
  const gamma = (2 * Math.PI / days) * (dayOfYear(year, month, day) - 1 + (23 - 12) / 24);
  const eqtime = 229.18 * (0.000075 + 0.001868 * Math.cos(gamma) - 0.032077 * Math.sin(gamma)
    - 0.014615 * Math.cos(2 * gamma) - 0.040849 * Math.sin(2 * gamma));
  const decl = 0.006918 - 0.399912 * Math.cos(gamma) + 0.070257 * Math.sin(gamma)
    - 0.006758 * Math.cos(2 * gamma) + 0.000907 * Math.sin(2 * gamma)
    - 0.002697 * Math.cos(3 * gamma) + 0.00148 * Math.sin(3 * gamma);
  const latR = lat * RAD;
  const cosHa = Math.cos(90.833 * RAD) / (Math.cos(latR) * Math.cos(decl)) - Math.tan(latR) * Math.tan(decl);
  const ha = Math.acos(Math.max(-1, Math.min(1, cosHa))) / RAD;
  // NOAA: sunrise = 720 - 4 (longitude + ha) - eqtime; sunset uses -ha.
  return 720 - 4 * (lng - ha) - eqtime;
}

/** Sunset on that date as minutes after midnight on the America/Chicago clock. */
export function sunsetChicagoMinutes({ year, month, day, lat, lng }) {
  const utc = sunsetUtcMinutes({ year, month, day, lat, lng });
  const at = new Date(Date.UTC(year, month - 1, day) + utc * 60000);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', hour12: false, hour: '2-digit', minute: '2-digit', day: '2-digit',
  }).formatToParts(at);
  const part = (type) => Number(parts.find((p) => p.type === type).value);
  let minutes = (part('hour') % 24) * 60 + part('minute');
  if (part('day') !== day) minutes += 24 * 60; // sunset after local midnight never happens in Texas
  return minutes;
}

/** Earliest sunset in a month across places, on the Central clock. */
export function earliestSunsetInMonth({ year, month, places }) {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  let best = Infinity;
  for (let day = 1; day <= last; day++) {
    for (const place of places) best = Math.min(best, sunsetChicagoMinutes({ year, month, day, ...place }));
  }
  return best;
}

/**
 * Places in Texas on Central time, chosen for the earliest sunsets: the east
 * edge (Orange, Beaumont), the north-east corner (Texarkana) and the cities the
 * site has hub pages for. El Paso keeps Mountain time; its sunset on the Central
 * clock is an hour later than any place here, so it never sets the minimum.
 */
export const TEXAS_CENTRAL_TIME_PLACES = Object.freeze([
  { name: 'Texarkana', lat: 33.4251, lng: -94.0477 },
  { name: 'Orange', lat: 30.093, lng: -93.7366 },
  { name: 'Beaumont', lat: 30.0802, lng: -94.1266 },
  { name: 'Tyler', lat: 32.3513, lng: -95.3011 },
  { name: 'Dallas', lat: 32.7767, lng: -96.797 },
  { name: 'Houston', lat: 29.7604, lng: -95.3698 },
  { name: 'Austin', lat: 30.2672, lng: -97.7431 },
  { name: 'San Antonio', lat: 29.4241, lng: -98.4936 },
  { name: 'Brownsville', lat: 25.9017, lng: -97.4975 },
  { name: 'Amarillo', lat: 35.222, lng: -101.8313 },
]);
