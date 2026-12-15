import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createDatabase, defaultDatabasePath, listPeople, PEOPLE, renamePerson } from "./database.js";
import { authzMetrics, identityFromRequest, recordDenied, userList } from "./identity.js";

const MAX_BODY_BYTES = 16384;
const MAX_NAME_LENGTH = 40;
const MAX_OBJECTIVES = 50;
const MAX_PROGRESS = 5000;
const NOT_LINKED = "Your certificate is not linked to one of the two people: you can only read.";
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
  ["/icon-192.png", ["icon-192.png", "image/png"]],
  ["/icon-512.png", ["icon-512.png", "image/png"]],
  ["/icon-maskable.png", ["icon-maskable.png", "image/png"]],
  ["/apple-touch-icon.png", ["apple-touch-icon.png", "image/png"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json; charset=utf-8"]]
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function logError(event, error, request) {
  console.error(JSON.stringify({
    level: "error",
    event,
    method: request.method,
    path: new URL(request.url, "http://localhost").pathname,
    message: error.message
  }));
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(value));
}

// Static files are small and fixed per image: kept in memory with a gzip copy and a content ETag,
// so browsers revalidate with a 304. Outside production they are re-read on each request.
const staticCache = new Map();

function loadStatic(filename) {
  let entry = staticCache.get(filename);
  if (!entry || process.env.NODE_ENV !== "production") {
    const body = readFileSync(join(PUBLIC_DIR, filename));
    entry = {
      body,
      gzip: gzipSync(body),
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`
    };
    staticCache.set(filename, entry);
  }
  return entry;
}

function sendStatic(response, pathname, request) {
  const file = STATIC_FILES.get(pathname);
  if (!file) {
    return false;
  }
  const [filename, contentType] = file;
  const { body, gzip, etag } = loadStatic(filename);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "ETag": etag,
    "Vary": "Accept-Encoding"
  };
  if (request.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  const useGzip = /\bgzip\b/.test(request.headers["accept-encoding"] ?? "");
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Length"] = (useGzip ? gzip : body).length;
  response.writeHead(200, headers);
  response.end(useGzip ? gzip : body);
  return true;
}

function readJson(request) {
  return new Promise((resolveBody, rejectBody) => {
    const contentType = request.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      request.resume();
      rejectBody(new HttpError(415, "Content-Type must be application/json."));
      return;
    }
    const chunks = [];
    let length = 0;
    let oversized = false;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length > MAX_BODY_BYTES) {
        if (!oversized) {
          oversized = true;
          rejectBody(new HttpError(413, "Request body is too large."));
        }
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (oversized) {
        return;
      }
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("not an object");
        }
        resolveBody(value);
      } catch {
        rejectBody(new HttpError(400, "Request body must be a JSON object."));
      }
    });
    request.on("error", rejectBody);
  });
}

function routeId(pathname, pattern) {
  const match = pathname.match(pattern);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new HttpError(400, "Resource ID is not valid URL encoding.");
  }
}

function withTransaction(database, callback) {
  database.exec("BEGIN");
  try {
    const value = callback();
    database.exec("COMMIT");
    return value;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

// ---------------------------------------------------------------- input checks

// Text without control characters. singleLine: spaces and line breaks become one space.
function text(value, { field, max, required = false, singleLine = true }) {
  if (value === undefined || value === null) {
    value = "";
  }
  if (typeof value !== "string") {
    throw new HttpError(400, `${field} must be text.`);
  }
  let cleaned = value.normalize("NFC").replace(/\r\n?/g, "\n");
  cleaned = singleLine ? cleaned.replace(/\s+/g, " ") : cleaned.replace(/[^\S\n]+/g, " ");
  cleaned = cleaned.replace(/[\p{Cc}\p{Cf}]/gu, (character) => character === "\n" ? "\n" : "").trim();
  if ((required && cleaned.length === 0) || cleaned.length > max) {
    throw new HttpError(400, required
      ? `${field} must be between 1 and ${max} characters.`
      : `${field} can be at most ${max} characters.`);
  }
  return cleaned;
}

function nameInput(value) {
  const name = typeof value === "string" ? value.normalize("NFC").replace(/\s+/g, " ").trim() : "";
  if (name.length < 1 || name.length > MAX_NAME_LENGTH || /[\p{Cc}\p{Cf}<>]/u.test(name)) {
    throw new HttpError(400, `Choose a name of 1 to ${MAX_NAME_LENGTH} characters, without < or >.`);
  }
  return name;
}

function yearInput(value) {
  const year = typeof value === "string" && /^\d{4}$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new HttpError(400, "Choose a year between 2000 and 2100.");
  }
  return year;
}

function integer(value, { field, min, max }) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${field} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

// Target: null (no counting, simply achieved or not) or how many times during the year.
function targetInput(value) {
  return value === null || value === undefined || value === ""
    ? null
    : integer(value, { field: "The target", min: 1, max: 100000 });
}

function dayInput(value, year) {
  const match = typeof value === "string" ? value.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  const date = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  if (!date || date.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, "The day must be a valid date (YYYY-MM-DD).");
  }
  if (Number(match[1]) !== year) {
    throw new HttpError(400, `Choose a day in ${year}, the year of this resolution.`);
  }
  return value;
}

// ---------------------------------------------------------------- reading

function objectiveRow(database, id) {
  return database.prepare("SELECT * FROM objectives WHERE id = ?").get(id);
}

function readObjective(database, row) {
  const progress = database.prepare(`
    SELECT id, amount, done_on AS doneOn, note FROM progress
    WHERE objective_id = ? ORDER BY done_on DESC, created_at DESC
  `).all(row.id);
  const done = progress.reduce((total, { amount }) => total + amount, 0);
  return {
    id: row.id,
    person: row.person,
    year: row.year,
    title: row.title,
    notes: row.notes,
    target: row.target,
    unit: row.unit,
    done,
    achieved: row.target === null ? row.achieved_at !== null : done >= row.target,
    achievedAt: row.achieved_at,
    progress,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function listObjectives(database, year) {
  return database.prepare(`
    SELECT * FROM objectives WHERE year = ? ORDER BY person, position, created_at
  `).all(year).map((row) => readObjective(database, row));
}

function listYears(database) {
  return database.prepare("SELECT DISTINCT year FROM objectives ORDER BY year").all().map(({ year }) => year);
}

// ---------------------------------------------------------------- metrics

function fileSizeOrZero(path) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

function metricsText(database, dbPath) {
  const queryStart = performance.now();
  database.prepare("SELECT 1").get();
  const queryDuration = (performance.now() - queryStart) / 1000;
  const objectives = database.prepare(`
    SELECT
      SUM(CASE WHEN target IS NULL THEN 1 ELSE 0 END) AS simple,
      SUM(CASE WHEN target IS NULL THEN 0 ELSE 1 END) AS counted
    FROM objectives
  `).get();
  const progress = database.prepare("SELECT COUNT(*) AS count FROM progress").get().count;
  const dbSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(dbPath));
  const walSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(`${dbPath}-wal`));
  return [
    "# HELP homelab_resolutions_objectives Resolutions of every year, by kind (counted: with a target).",
    "# TYPE homelab_resolutions_objectives gauge",
    `homelab_resolutions_objectives{kind="counted"} ${objectives.counted ?? 0}`,
    `homelab_resolutions_objectives{kind="simple"} ${objectives.simple ?? 0}`,
    "# HELP homelab_resolutions_progress_entries Progress entries saved for counted resolutions.",
    "# TYPE homelab_resolutions_progress_entries gauge",
    `homelab_resolutions_progress_entries ${progress}`,
    "# HELP homelab_resolutions_db_up Whether the SQLite database can answer a query.",
    "# TYPE homelab_resolutions_db_up gauge",
    "homelab_resolutions_db_up 1",
    "# HELP homelab_resolutions_db_size_bytes Size of the SQLite database file.",
    "# TYPE homelab_resolutions_db_size_bytes gauge",
    `homelab_resolutions_db_size_bytes ${dbSize}`,
    "# HELP homelab_resolutions_db_wal_size_bytes Size of the SQLite write-ahead log.",
    "# TYPE homelab_resolutions_db_wal_size_bytes gauge",
    `homelab_resolutions_db_wal_size_bytes ${walSize}`,
    "# HELP homelab_resolutions_db_query_duration_seconds Duration of a simple SQLite health query.",
    "# TYPE homelab_resolutions_db_query_duration_seconds gauge",
    `homelab_resolutions_db_query_duration_seconds ${queryDuration}`,
    ""
  ].join("\n") + authzMetrics();
}

function sendMetrics(response, database, dbPath) {
  response.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(metricsText(database, dbPath));
}

// Only Prometheus metrics, on their own port (METRICS_PORT) so the app port can stay reachable
// from Traefik only.
export function createMetricsServer(app) {
  return createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    try {
      if (request.method === "GET" && pathname === "/metrics") {
        return sendMetrics(response, app.database, app.dbPath);
      }
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      logError("metrics_failed", error, request);
      return sendJson(response, 500, { error: "Internal server error." });
    }
  });
}

// ---------------------------------------------------------------- the app

export function createApp({
  dbPath = defaultDatabasePath(),
  env = process.env,
  clock = () => new Date()
} = {}) {
  const database = createDatabase(dbPath);
  const separateMetrics = Boolean(env.METRICS_PORT);
  // PEOPLE: the certificate names of user1 and user2, in that order ("alice,bob").
  const usernames = [...userList(env.PEOPLE)].slice(0, PEOPLE.length);
  const personOf = (identity) => PEOPLE[usernames.indexOf(identity.user)] ?? null;

  // The person is the name on their lab certificate (identity.js, homelab-docs app-identity.md).
  // Both people read every resolution; each one adds, changes and tracks only their own. The
  // admin role changes nothing here. A certificate not in PEOPLE can only read.
  function signedIn(request) {
    const identity = identityFromRequest(request, env);
    if (!identity) {
      recordDenied({
        reason: "unauthenticated",
        action: "resolutions.api",
        path: new URL(request.url, "http://localhost").pathname
      });
      throw new HttpError(401, "Open this page with your personal lab certificate.");
    }
    return { identity, person: personOf(identity) };
  }

  function forbid(identity, action, pathname, message) {
    recordDenied({ reason: "forbidden", action, identity, path: pathname });
    throw new HttpError(403, message);
  }

  function linked(me, action, pathname) {
    if (!me.person) {
      forbid(me.identity, action, pathname, NOT_LINKED);
    }
  }

  // An objective that exists and belongs to the signed-in person.
  function ownObjective(me, id, action, pathname) {
    linked(me, action, pathname);
    const row = objectiveRow(database, id);
    if (!row) {
      throw new HttpError(404, "Resolution not found.");
    }
    if (row.person !== me.person) {
      forbid(me.identity, action, pathname, "This is the other person's resolution: only they can change it.");
    }
    return row;
  }

  async function handleApi(request, response, url) {
    const { pathname } = url;
    const me = signedIn(request);

    if (request.method === "GET" && pathname === "/api/me") {
      return sendJson(response, 200, {
        user: { username: me.identity.user, role: me.identity.role, person: me.person },
        people: listPeople(database),
        today: clock().toISOString().slice(0, 10)
      });
    }

    const renamed = pathname.match(/^\/api\/people\/(user[12])$/);
    if (renamed && request.method === "PUT") {
      if (renamed[1] !== me.person) {
        forbid(me.identity, "person.rename", pathname, "You can only change your own name.");
      }
      renamePerson(database, renamed[1], nameInput((await readJson(request)).name));
      return sendJson(response, 200, { people: listPeople(database) });
    }

    if (request.method === "GET" && pathname === "/api/objectives") {
      const year = yearInput(url.searchParams.get("year") ?? String(clock().getUTCFullYear()));
      return sendJson(response, 200, { year, years: listYears(database), objectives: listObjectives(database, year) });
    }

    if (request.method === "POST" && pathname === "/api/objectives") {
      linked(me, "objective.write", pathname);
      const payload = await readJson(request);
      const year = yearInput(payload.year);
      const values = {
        title: text(payload.title, { field: "The resolution", max: 120, required: true }),
        notes: text(payload.notes, { field: "The notes", max: 1000, singleLine: false }),
        target: targetInput(payload.target),
        unit: text(payload.unit, { field: "The unit", max: 30 })
      };
      const id = randomUUID();
      const at = clock().toISOString();
      withTransaction(database, () => {
        const { count, last } = database.prepare(`
          SELECT COUNT(*) AS count, COALESCE(MAX(position), -1) AS last FROM objectives WHERE person = ? AND year = ?
        `).get(me.person, year);
        if (count >= MAX_OBJECTIVES) {
          throw new HttpError(400, `A year can have at most ${MAX_OBJECTIVES} resolutions per person.`);
        }
        database.prepare(`
          INSERT INTO objectives (id, person, year, title, notes, target, unit, position, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, me.person, year, values.title, values.notes, values.target, values.unit, last + 1, at, at);
      });
      return sendJson(response, 201, { objective: readObjective(database, objectiveRow(database, id)) });
    }

    const objectiveId = routeId(pathname, /^\/api\/objectives\/([^/]+)$/);
    if (objectiveId && request.method === "PUT") {
      const row = ownObjective(me, objectiveId, "objective.write", pathname);
      const payload = await readJson(request);
      const title = payload.title === undefined ? row.title : text(payload.title, { field: "The resolution", max: 120, required: true });
      const notes = payload.notes === undefined ? row.notes : text(payload.notes, { field: "The notes", max: 1000, singleLine: false });
      const target = payload.target === undefined ? row.target : targetInput(payload.target);
      const unit = payload.unit === undefined ? row.unit : text(payload.unit, { field: "The unit", max: 30 });
      if (payload.achieved !== undefined && typeof payload.achieved !== "boolean") {
        throw new HttpError(400, "Achieved must be true or false.");
      }
      const at = clock().toISOString();
      const achievedAt = payload.achieved === undefined ? row.achieved_at
        : payload.achieved ? (row.achieved_at ?? at) : null;
      database.prepare(`
        UPDATE objectives SET title = ?, notes = ?, target = ?, unit = ?, achieved_at = ?, updated_at = ? WHERE id = ?
      `).run(title, notes, target, unit, achievedAt, at, objectiveId);
      return sendJson(response, 200, { objective: readObjective(database, objectiveRow(database, objectiveId)) });
    }

    if (objectiveId && request.method === "DELETE") {
      ownObjective(me, objectiveId, "objective.write", pathname);
      database.prepare("DELETE FROM objectives WHERE id = ?").run(objectiveId);
      return sendJson(response, 200, { deleted: true });
    }

    const trackedId = routeId(pathname, /^\/api\/objectives\/([^/]+)\/progress$/);
    if (trackedId && request.method === "POST") {
      const row = ownObjective(me, trackedId, "progress.write", pathname);
      if (row.target === null) {
        throw new HttpError(400, "Give this resolution a target to count progress.");
      }
      const payload = await readJson(request);
      const amount = payload.amount === undefined ? 1 : integer(payload.amount, { field: "The amount", min: 1, max: 10000 });
      const doneOn = dayInput(payload.doneOn, row.year);
      const note = text(payload.note, { field: "The note", max: 200 });
      withTransaction(database, () => {
        const { count } = database.prepare("SELECT COUNT(*) AS count FROM progress WHERE objective_id = ?").get(trackedId);
        if (count >= MAX_PROGRESS) {
          throw new HttpError(400, `A resolution keeps at most ${MAX_PROGRESS} progress entries.`);
        }
        const at = clock().toISOString();
        database.prepare(`
          INSERT INTO progress (id, objective_id, amount, done_on, note, created_at) VALUES (?, ?, ?, ?, ?, ?)
        `).run(randomUUID(), trackedId, amount, doneOn, note, at);
        database.prepare("UPDATE objectives SET updated_at = ? WHERE id = ?").run(at, trackedId);
      });
      return sendJson(response, 201, { objective: readObjective(database, objectiveRow(database, trackedId)) });
    }

    const progressId = routeId(pathname, /^\/api\/progress\/([^/]+)$/);
    if (progressId && request.method === "DELETE") {
      const entry = database.prepare("SELECT objective_id AS objectiveId FROM progress WHERE id = ?").get(progressId);
      if (!entry) {
        throw new HttpError(404, "Progress entry not found.");
      }
      ownObjective(me, entry.objectiveId, "progress.write", pathname);
      database.prepare("DELETE FROM progress WHERE id = ?").run(progressId);
      return sendJson(response, 200, { objective: readObjective(database, objectiveRow(database, entry.objectiveId)) });
    }

    return sendJson(response, 404, { error: "Not found." });
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;
      if (request.method === "GET" && pathname === "/healthz") {
        database.prepare("SELECT 1").get();
        return sendJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && pathname === "/metrics" && !separateMetrics) {
        return sendMetrics(response, database, dbPath);
      }
      if (request.method === "GET" && sendStatic(response, pathname, request)) {
        return;
      }
      // Unknown paths answer 404 without asking for a certificate.
      if (!pathname.startsWith("/api/")) {
        return sendJson(response, 404, { error: "Not found." });
      }
      return await handleApi(request, response, url);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status >= 500) {
        logError("request_failed", error, request);
      }
      return sendJson(response, status, { error: status === 500 ? "Internal server error." : error.message });
    }
  });

  server.database = database;
  server.dbPath = dbPath;
  server.on("close", () => database.close());
  return server;
}
