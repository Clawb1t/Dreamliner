import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { countries as countryInfo } from "countries-list";
import isoCountries from "i18n-iso-countries";
import { geoArea, geoAzimuthalEqualArea, geoCentroid, geoDistance, geoPath } from "d3-geo";
import { feature, merge, neighbors } from "topojson-client";
import type { Feature, MultiPolygon, Polygon, Position } from "geojson";
import type { GeometryCollection, Topology } from "topojson-specification";
import { editDistance, typoAllowance } from "../altitude/data.js";

/*
 * Geodaily's countries: the 193 UN members plus Kosovo, Palestine, Taiwan and Vatican City. Built
 * once, on first use, from packages rather than a hand-kept list:
 *   - outlines, neighbours and centres from Natural Earth (world-atlas, 1:50m), drawn with an
 *     equal-area projection centred on each country, leaving out small far-off islands;
 *   - flags from flag-icons (the SVG is cleaned of anything naming the country before it's sent);
 *   - names, aliases, capitals, dialling codes and native names from countries-list.
 * Nothing here names the answer to the page until a prompt is over.
 */

const require = createRequire(import.meta.url);

/** ISO 3166 alpha-2 codes of every country Geodaily uses. */
export const COUNTRY_CODES = (
  // Africa
  "DZ AO BJ BW BF BI CV CM CF TD KM CG CD CI DJ EG GQ ER SZ ET GA GM GH GN GW KE LS LR LY MG MW ML MR MU MA MZ NA NE NG RW ST SN SC SL SO ZA SS SD TZ TG TN UG ZM ZW " +
  // Asia
  "AF AM AZ BH BD BT BN KH CN CY GE IN ID IR IQ IL JP JO KZ KW KG LA LB MY MV MN MM NP KP OM PK PH QA SA SG KR LK SY TJ TH TL TR TM AE UZ VN YE " +
  // Europe
  "AL AD AT BY BE BA BG HR CZ DK EE FI FR DE GR HU IS IE IT LV LI LT LU MT MD MC ME NL MK NO PL PT RO RU SM RS SK SI ES SE CH UA GB " +
  // The Americas
  "AG AR BS BB BZ BO BR CA CL CO CR CU DM DO EC SV GD GT GY HT HN JM MX NI PA PY PE KN LC VC SR TT US UY VE " +
  // Oceania
  "AU FJ KI MH FM NR NZ PW PG WS SB TO TV VU " +
  // Observers and partly recognised
  "VA PS TW XK"
).split(" ");

/** Display names where countries-list's differs from the usual British English one. */
const NAME_OVERRIDES: Record<string, string> = {
  CD: "DR Congo",
  CG: "Republic of the Congo",
  CI: "Ivory Coast",
  FM: "Micronesia",
  KP: "North Korea",
  KR: "South Korea",
  MK: "North Macedonia",
  PS: "Palestine",
  VA: "Vatican City",
  US: "United States",
  GB: "United Kingdom",
  CZ: "Czechia",
  TL: "East Timor",
  CV: "Cape Verde",
  SZ: "Eswatini",
  BA: "Bosnia and Herzegovina",
  KN: "Saint Kitts and Nevis",
  LC: "Saint Lucia",
  VC: "Saint Vincent and the Grenadines",
  ST: "São Tomé and Príncipe",
  LA: "Laos",
  SY: "Syria",
  RU: "Russia",
  IR: "Iran",
  VN: "Vietnam",
  BO: "Bolivia",
  VE: "Venezuela",
  TZ: "Tanzania",
  MD: "Moldova",
  BN: "Brunei",
  TW: "Taiwan",
  XK: "Kosovo",
  TR: "Turkey",
};

/** Extra names people use, on top of countries-list's own aliases. */
const EXTRA_ALIASES: Record<string, string[]> = {
  US: ["america", "usa", "us", "united states of america", "the states"],
  GB: ["uk", "britain", "great britain", "united kingdom of great britain and northern ireland"],
  CD: ["drc", "dr congo", "democratic republic of the congo", "democratic republic of congo", "congo kinshasa", "zaire"],
  CG: ["congo", "congo brazzaville", "republic of congo"],
  KR: ["korea", "republic of korea", "s korea"],
  KP: ["dprk", "n korea", "democratic peoples republic of korea"],
  MM: ["burma"],
  CZ: ["czech republic"],
  SZ: ["swaziland"],
  MK: ["macedonia"],
  CI: ["cote divoire"],
  TL: ["timor leste"],
  CV: ["cabo verde"],
  VA: ["vatican", "holy see"],
  PS: ["state of palestine", "palestinian territories"],
  TW: ["republic of china"],
  NL: ["holland"],
  TR: ["turkiye"],
  AE: ["uae", "emirates"],
  SA: ["saudi"],
  KN: ["st kitts", "st kitts and nevis"],
  VC: ["st vincent"],
  LC: ["st lucia"],
  ST: ["sao tome"],
  BA: ["bosnia"],
  TT: ["trinidad"],
  AG: ["antigua"],
  PG: ["png"],
  CF: ["car"],
  GW: ["guinea bissau"],
  VN: ["viet nam"],
  BS: ["bahamas"],
  GM: ["gambia"],
  FM: ["federated states of micronesia"],
  RU: ["russian federation"],
  LA: ["lao"],
};

export type Country = {
  code: string;
  name: string;
  /** Normalised names and aliases a guess is matched against. */
  keys: string[];
  continent: string;
  capital: string | null;
  /** The first dialling code, only when no other country here shares it. */
  dialling: number | null;
  native: string | null;
  neighbours: string[];
  lat: number;
  lng: number;
  /** SVG path data on a 200 x 200 box, or null for countries too small to recognise by shape. */
  outline: string | null;
  areaKm2: number;
};

/** The form names are compared in: lower case, no accents or punctuation, "saint" as "st", no "the". */
export function normaliseName(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`.]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\bsaint\b/g, "st")
    .replace(/^the /, "")
    .replace(/\s+/g, " ");
}

const EARTH_KM = 6371;

/** Where countries are missing from the 1:50m map (Tuvalu): its centre, for distance hints. */
const MANUAL_CENTRES: Record<string, [number, number]> = { TV: [-8.52, 179.2] };

let built: { list: Country[]; byCode: Map<string, Country>; byKey: Map<string, string> } | null = null;

type CountryInfo = { name: string; native: string; alias?: string[]; phone: number[]; continent: string; capital: string };

type Atlas = Topology<{ countries: GeometryCollection<{ name: string }> }>;

/** Which country each map shape belongs to, by index into the atlas's shapes. */
function codesFor(topo: Atlas, included: Set<string>): (string | null)[] {
  return topo.objects.countries.geometries.map((g) => {
    // Breakaway areas the map draws separately count as part of the country they're in.
    const name = (g.properties as { name?: string } | undefined)?.name;
    if (name === "Kosovo") return "XK";
    if (name === "Somaliland") return "SO";
    if (name === "N. Cyprus") return "CY";
    const code = g.id ? isoCountries.numericToAlpha2(String(g.id)) : undefined;
    return code && included.has(code) ? code : null;
  });
}

/** One country's shape from an atlas: its pieces merged, then the part worth drawing. */
function shapeOf(topo: Atlas, indexes: number[]): Feature<MultiPolygon> {
  const geometries = topo.objects.countries.geometries;
  const shape =
    indexes.length > 1
      ? (merge(topo, indexes.map((i) => geometries[i]) as Parameters<typeof merge>[1]) as MultiPolygon)
      : (feature(topo, geometries[indexes[0]] as Parameters<typeof feature>[1]) as Feature<Polygon | MultiPolygon>).geometry;
  return mainland(shape);
}

function draw(shape: Feature<MultiPolygon>, centre: [number, number]): string | null {
  const projection = geoAzimuthalEqualArea()
    .rotate([-centre[0], -centre[1]])
    .fitExtent(
      [
        [8, 8],
        [192, 192],
      ],
      shape,
    );
  return geoPath(projection).digits(1)(shape);
}

/** Countries smaller than this are drawn from the 1:10m map, so they're not just a blob. */
const FINE_BELOW_KM2 = 120_000;

function build() {
  const topo = require("world-atlas/countries-50m.json") as Atlas;
  const geometries = topo.objects.countries.geometries;
  const included = new Set(COUNTRY_CODES);
  const codeOf = codesFor(topo, included);
  const touching = neighbors(geometries as Parameters<typeof neighbors>[0]);
  let fine: { topo: Atlas; codeOf: (string | null)[] } | null = null;
  const fineAtlas = () => {
    if (!fine) {
      const t = require("world-atlas/countries-10m.json") as Atlas;
      fine = { topo: t, codeOf: codesFor(t, included) };
    }
    return fine;
  };

  const list: Country[] = [];
  for (const code of COUNTRY_CODES) {
    const info = (countryInfo as Record<string, CountryInfo>)[code];
    const name = NAME_OVERRIDES[code] ?? info?.name ?? code;
    const indexes = codeOf.flatMap((c, i) => (c === code ? [i] : []));
    let outline: string | null = null;
    let areaKm2 = 0;
    let [lat, lng] = MANUAL_CENTRES[code] ?? [0, 0];
    const neighbours = new Set<string>();

    if (indexes.length) {
      let drawn = shapeOf(topo, indexes);
      let centre = geoCentroid(drawn);
      areaKm2 = Math.round(geoArea(drawn) * EARTH_KM * EARTH_KM);
      if (areaKm2 < FINE_BELOW_KM2) {
        const f = fineAtlas();
        const fineIndexes = f.codeOf.flatMap((c, i) => (c === code ? [i] : []));
        if (fineIndexes.length) {
          drawn = shapeOf(f.topo, fineIndexes);
          centre = geoCentroid(drawn);
        }
      }
      [lng, lat] = centre;
      outline = draw(drawn, centre);
      for (const i of indexes) for (const j of touching[i] ?? []) if (codeOf[j] && codeOf[j] !== code) neighbours.add(codeOf[j]!);
    }

    const keys = new Set<string>([name, info?.name ?? "", ...(info?.alias ?? []), ...(EXTRA_ALIASES[code] ?? [])].map(normaliseName).filter(Boolean));
    const nativeText = info?.native?.replace(/[\u200e\u200f\u202a-\u202e]/g, "").trim() ?? "";
    const nativeKey = nativeText ? normaliseName(nativeText) : "";
    // A native name only makes a clue if it's not just the English name again.
    // (A name in another script, like 日本, normalises to nothing and always makes a good clue.)
    const native =
      nativeText && ![...keys].some((k) => nativeKey && (k === nativeKey || k.includes(nativeKey) || nativeKey.includes(k) || editDistance(k, nativeKey, 2) <= 2)) ? nativeText : null;
    if (nativeKey) keys.add(nativeKey);

    list.push({
      code,
      name,
      keys: [...keys],
      continent: info?.continent ?? "",
      capital: info?.capital || null,
      dialling: info?.phone?.[0] ?? null,
      native,
      neighbours: [...neighbours].sort(),
      lat,
      lng,
      outline,
      areaKm2,
    });
  }

  // Dialling codes shared by several countries (+1, +7) don't point at one answer.
  const diallingCount = new Map<number, number>();
  for (const c of list) if (c.dialling !== null) diallingCount.set(c.dialling, (diallingCount.get(c.dialling) ?? 0) + 1);
  for (const c of list) if (c.dialling !== null && diallingCount.get(c.dialling)! > 1) c.dialling = null;

  const byKey = new Map<string, string>();
  for (const c of list) for (const k of c.keys) if (!byKey.has(k)) byKey.set(k, c.code);
  return { list, byCode: new Map(list.map((c) => [c.code, c])), byKey };
}

/**
 * The part of a country worth drawing: its largest landmass plus anything near it, and other big
 * areas within reach (Alaska, the islands of Indonesia). Small far-off islands are left out so the
 * outline doesn't shrink to a dot.
 */
function mainland(shape: Polygon | MultiPolygon): Feature<MultiPolygon> {
  const polygons: Position[][][] = shape.type === "Polygon" ? [shape.coordinates] : shape.coordinates;
  const parts = polygons.map((coordinates) => {
    const f: Feature<Polygon> = { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates } };
    return { coordinates, area: geoArea(f), centre: geoCentroid(f) };
  });
  const main = parts.reduce((a, b) => (b.area > a.area ? b : a));
  const kept = parts.filter((p) => {
    const away = geoDistance(p.centre, main.centre);
    return p === main || away < 0.15 || (p.area >= main.area * 0.1 && away < 1);
  });
  return { type: "Feature", properties: {}, geometry: { type: "MultiPolygon", coordinates: kept.map((p) => p.coordinates) } };
}

function data() {
  built ??= build();
  return built;
}

export function allCountries(): Country[] {
  return data().list;
}

export function countryByCode(code: string): Country | null {
  return data().byCode.get(code) ?? null;
}

/**
 * The country a guess names: an exact name or alias first, then the closest one within a typo or
 * two (none if two countries are equally close).
 */
export function resolveCountry(raw: string): Country | null {
  const key = normaliseName(raw.slice(0, 80));
  if (!key) return null;
  const { byKey, byCode } = data();
  const exact = byKey.get(key);
  if (exact) return byCode.get(exact) ?? null;
  const allowance = typoAllowance(key.length);
  if (!allowance) return null;
  let best: { code: string; d: number } | null = null;
  let tie = false;
  for (const [k, code] of byKey) {
    const d = editDistance(key, k, allowance);
    if (d > allowance) continue;
    if (!best || d < best.d) {
      best = { code, d };
      tie = false;
    } else if (d === best.d && code !== best.code) tie = true;
  }
  return best && !tie ? (byCode.get(best.code) ?? null) : null;
}

/** Kilometres between two countries' centres. */
export function distanceKm(a: Country, b: Country): number {
  return Math.round(geoDistance([a.lng, a.lat], [b.lng, b.lat]) * EARTH_KM);
}

const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
export type Compass = (typeof COMPASS)[number];

/** Which way to head from `from` to reach `to`, to the nearest of eight points. */
export function directionTo(from: Country, to: Country): Compass {
  const rad = Math.PI / 180;
  const φ1 = from.lat * rad;
  const φ2 = to.lat * rad;
  const Δλ = (to.lng - from.lng) * rad;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  const bearing = (Math.atan2(y, x) / rad + 360) % 360;
  return COMPASS[Math.round(bearing / 45) % 8];
}

const flags = new Map<string, string>();

/**
 * A country's flag as an image data URI. Its id ("flag-icons-fr"), titles and comments are removed
 * first, since they'd name the answer to anyone looking at the page. Ids the flag points at itself
 * (gradients, clip paths) are kept under neutral names so it still draws.
 */
export function flagImage(code: string): string | null {
  const hit = flags.get(code);
  if (hit) return hit;
  try {
    const original = readFileSync(require.resolve(`flag-icons/flags/4x3/${code.toLowerCase()}.svg`), "utf8");
    const uri = `data:image/svg+xml;base64,${Buffer.from(cleanFlag(original)).toString("base64")}`;
    flags.set(code, uri);
    return uri;
  } catch {
    return null;
  }
}

export function cleanFlag(original: string): string {
  const referenced = new Set<string>();
  for (const m of original.matchAll(/url\(#([^)]+)\)|href="#([^"]+)"/g)) referenced.add(m[1] ?? m[2]);
  const names = new Map([...referenced].map((id, i) => [id, `g${i}`]));
  return original
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(title|desc|metadata)[\s\S]*?<\/\1>/gi, "")
    .replace(/\sid="([^"]*)"/g, (_, id: string) => (names.has(id) ? ` id="${names.get(id)}"` : ""))
    .replace(/url\(#([^)]+)\)/g, (_, id: string) => `url(#${names.get(id) ?? id})`)
    .replace(/href="#([^"]+)"/g, (_, id: string) => `href="#${names.get(id) ?? id}"`)
    .replace(/\s(inkscape:[a-z-]+|sodipodi:[a-z-]+|data-name)="[^"]*"/gi, "")
    .replace(/\s+/g, " ");
}
