// Just enough of three old file formats to read the map's outline files without a library:
// a ZIP archive, an ESRI shapefile (.shp polygons) and its dBase table (.dbf). The Census Bureau's
// cartographic boundary files and Natural Earth's downloads are zips of shapefiles.
//
// Nothing here fetches anything. `readZip` takes bytes and gives back files; `readShapefile` takes the
// bytes of a .shp and a .dbf and gives back GeoJSON features.
import { inflateRawSync } from "node:zlib";

/** The files of a ZIP archive, as a Map from name to bytes. Handles stored and deflated entries. */
export function readZip(buf) {
  // The end-of-central-directory record is the last 22 bytes plus a comment of up to 65,535.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--)
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw new Error("not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad zip directory");
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const nameLength = buf.readUInt16LE(p + 28);
    const extraLength = buf.readUInt16LE(p + 30);
    const commentLength = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLength);
    p += 46 + nameLength + extraLength + commentLength;
    const lNameLength = buf.readUInt16LE(local + 26);
    const lExtraLength = buf.readUInt16LE(local + 28);
    const start = local + 30 + lNameLength + lExtraLength;
    const data = buf.subarray(start, start + compressed);
    if (method === 0) files.set(name, Buffer.from(data));
    else if (method === 8) files.set(name, inflateRawSync(data));
    else throw new Error(`zip entry ${name} uses method ${method}`);
  }
  return files;
}

/** The rows of a dBase table as plain objects (text fields trimmed, numbers as numbers). */
export function readDbf(buf, encoding = "latin1") {
  const records = buf.readUInt32LE(4);
  const headerLength = buf.readUInt16LE(8);
  const recordLength = buf.readUInt16LE(10);
  const fields = [];
  for (let p = 32; buf[p] !== 0x0d && p < headerLength; p += 32) {
    fields.push({
      name: buf.toString("latin1", p, p + 11).replace(/\0.*$/, ""),
      type: String.fromCharCode(buf[p + 11]),
      length: buf[p + 16],
    });
  }
  const rows = [];
  for (let i = 0; i < records; i++) {
    const at = headerLength + i * recordLength;
    if (buf[at] === 0x2a) continue; // deleted
    let o = at + 1;
    const row = {};
    for (const f of fields) {
      const text = buf
        .toString(encoding, o, o + f.length)
        .replace(/\0/g, "")
        .trim();
      o += f.length;
      row[f.name] = f.type === "N" || f.type === "F" ? (text === "" ? null : Number(text)) : text;
    }
    rows.push(row);
  }
  return rows;
}

/** Twice the signed area of a ring: negative for clockwise in x right, y up, which is how a shapefile marks an outer ring. */
function signedArea(ring) {
  let a = 0;
  for (let i = 0, n = ring.length - 1; i < n; i++)
    a += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  return a;
}

function pointInRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The shapes of a polygon shapefile, as GeoJSON geometries (Polygon or MultiPolygon, outer rings counter-clockwise as GeoJSON wants). */
export function readShp(buf) {
  if (buf.readInt32BE(0) !== 9994) throw new Error("not a shapefile");
  const shapes = [];
  let p = 100;
  while (p + 8 <= buf.length) {
    const words = buf.readInt32BE(p + 4);
    const body = p + 8;
    p = body + words * 2;
    const type = buf.readInt32LE(body);
    if (type === 0) {
      shapes.push(null);
      continue;
    }
    if (type !== 5) throw new Error(`shape type ${type} is not a polygon`);
    const numParts = buf.readInt32LE(body + 36);
    const numPoints = buf.readInt32LE(body + 40);
    const partsAt = body + 44;
    const pointsAt = partsAt + numParts * 4;
    const starts = [];
    for (let i = 0; i < numParts; i++) starts.push(buf.readInt32LE(partsAt + i * 4));
    starts.push(numPoints);
    const rings = [];
    for (let i = 0; i < numParts; i++) {
      const ring = [];
      for (let k = starts[i]; k < starts[i + 1]; k++)
        ring.push([buf.readDoubleLE(pointsAt + k * 16), buf.readDoubleLE(pointsAt + k * 16 + 8)]);
      rings.push(ring);
    }
    // Outer rings run clockwise in a shapefile; holes counter-clockwise. GeoJSON is the other way round.
    const outers = [];
    const holes = [];
    for (const r of rings) (signedArea(r) < 0 ? outers : holes).push(r);
    const polygons = outers.map((o) => ({ outer: o.slice().reverse(), holes: [] }));
    for (const h of holes) {
      const host =
        polygons.find((poly) => pointInRing(h[0], poly.outer)) ?? polygons[polygons.length - 1];
      if (host) host.holes.push(h.slice().reverse());
    }
    const coordinates = polygons.map((poly) => [poly.outer, ...poly.holes]);
    shapes.push(
      coordinates.length === 1
        ? { type: "Polygon", coordinates: coordinates[0] }
        : { type: "MultiPolygon", coordinates },
    );
  }
  return shapes;
}

/** GeoJSON features of a zipped shapefile: each is { type, properties (the .dbf row), geometry }. */
export function readZippedShapefile(zipBytes) {
  const files = readZip(zipBytes);
  const find = (ext) => [...files.keys()].find((n) => n.toLowerCase().endsWith(ext));
  const shp = find(".shp");
  const dbf = find(".dbf");
  if (!shp || !dbf) throw new Error("the zip holds no .shp and .dbf");
  const geometries = readShp(files.get(shp));
  const rows = readDbf(files.get(dbf));
  if (geometries.length !== rows.length)
    throw new Error("the shapefile and its table have different numbers of rows");
  return rows.map((properties, i) => ({ type: "Feature", properties, geometry: geometries[i] }));
}
