import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp, createMetricsServer } from "../src/app.js";
import { identityFromRequest, resetAuthzMetrics } from "../src/identity.js";

// What Traefik's passTLSClientCert middleware sends for a personal certificate.
const cert = (role, user) => encodeURIComponent(`Subject="OU=${role},CN=${user}"`);
const as = (user, role = "member") => ({ "X-Forwarded-Tls-Client-Cert-Info": cert(role, user) });
const alice = as("alice", "admin");
const bob = as("bob");
const carol = as("carol");

function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => closeServer(server));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startApp(t, env = { IDENTITY_REQUIRED: "true", PEOPLE: "alice,bob" }) {
  const directory = await mkdtemp(join(tmpdir(), "homelab-resolutions-test-"));
  const server = createApp({ dbPath: join(directory, "resolutions.sqlite"), env, clock: () => new Date("2027-03-01T12:00:00Z") });
  // One hook: Windows cannot delete an open database, so close the server first.
  t.after(async () => {
    await closeServer(server);
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function call(baseUrl, path, identity = {}, { method = "GET", body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...identity },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = response.headers.get("content-type")?.includes("application/json") ? await response.json() : await response.text();
  return { status: response.status, body: data };
}

const add = (baseUrl, who, objective) => call(baseUrl, "/api/objectives", who, { method: "POST", body: { year: 2027, ...objective } });

test("identity: parses Traefik's header, rejects devices and look-alikes", () => {
  const env = { IDENTITY_REQUIRED: "true" };
  const req = (value) => ({ headers: value === undefined ? {} : { "x-forwarded-tls-client-cert-info": value } });
  assert.deepEqual(identityFromRequest(req(cert("admin", "alice")), env), { role: "admin", user: "alice" });
  assert.equal(identityFromRequest(req(encodeURIComponent('Subject="CN=device1"')), env), null);
  assert.equal(identityFromRequest(req(cert("root", "alice")), env), null);
});

test("serves the page to anyone but the API only to personal certificates", async (t) => {
  resetAuthzMetrics();
  const { baseUrl } = await startApp(t);
  const page = await call(baseUrl, "/");
  const api = await call(baseUrl, "/api/objectives");
  const device = await call(baseUrl, "/api/me", { "X-Forwarded-Tls-Client-Cert-Info": encodeURIComponent('Subject="CN=device1"') });
  const metrics = await call(baseUrl, "/metrics");

  assert.equal(page.status, 200);
  assert.match(page.body, /Resolutions/);
  assert.equal(api.status, 401);
  assert.equal(device.status, 401);
  assert.match(metrics.body, /homelab_authz_denied_total\{reason="unauthenticated",action="resolutions.api",user="",role=""\} 2/);
});

test("each person writes their own resolutions and reads the other's", async (t) => {
  resetAuthzMetrics();
  const { baseUrl } = await startApp(t);
  const me = await call(baseUrl, "/api/me", bob);
  assert.equal(me.body.user.person, "user2");
  assert.deepEqual(me.body.people, [{ id: "user1", name: "User 1" }, { id: "user2", name: "User 2" }]);

  const pingPong = await add(baseUrl, alice, { title: "  Play more   ping pong ", target: 20, unit: "games", notes: "With friends\nat the club" });
  const read = await add(baseUrl, bob, { title: "Read a poem a week" });
  assert.equal(pingPong.status, 201);
  assert.equal(pingPong.body.objective.person, "user1");
  assert.equal(pingPong.body.objective.title, "Play more ping pong");
  assert.equal(pingPong.body.objective.notes, "With friends\nat the club");
  assert.equal(read.body.objective.target, null);

  // Both read both.
  const seenByBob = await call(baseUrl, "/api/objectives?year=2027", bob);
  assert.deepEqual(seenByBob.body.objectives.map(({ person, title }) => [person, title]),
    [["user1", "Play more ping pong"], ["user2", "Read a poem a week"]]);
  assert.deepEqual(seenByBob.body.years, [2027]);

  // Nobody changes, tracks or deletes the other's, not even the admin.
  const id = pingPong.body.objective.id;
  const bobEdits = await call(baseUrl, `/api/objectives/${id}`, bob, { method: "PUT", body: { title: "Mine now" } });
  const bobTracks = await call(baseUrl, `/api/objectives/${id}/progress`, bob, { method: "POST", body: { doneOn: "2027-02-01" } });
  const adminDeletes = await call(baseUrl, `/api/objectives/${read.body.objective.id}`, alice, { method: "DELETE" });
  assert.equal(bobEdits.status, 403);
  assert.equal(bobTracks.status, 403);
  assert.equal(adminDeletes.status, 403);

  // A certificate that is not one of the two people only reads.
  const carolReads = await call(baseUrl, "/api/objectives?year=2027", carol);
  const carolAdds = await add(baseUrl, carol, { title: "Sneak in" });
  assert.equal(carolReads.body.objectives.length, 2);
  assert.equal(carolAdds.status, 403);

  const metrics = await call(baseUrl, "/metrics");
  assert.match(metrics.body, /reason="forbidden",action="objective.write",user="bob",role="member"\} 1/);
  assert.match(metrics.body, /reason="forbidden",action="progress.write",user="bob",role="member"\} 1/);
  assert.match(metrics.body, /homelab_resolutions_objectives\{kind="counted"\} 1/);
  assert.doesNotMatch(metrics.body, /ping pong/);
});

test("counts progress towards a target, and removes it again", async (t) => {
  const { baseUrl } = await startApp(t);
  const { id } = (await add(baseUrl, alice, { title: "Ping pong", target: 3 })).body.objective;
  const track = (body) => call(baseUrl, `/api/objectives/${id}/progress`, alice, { method: "POST", body });

  const first = await track({ doneOn: "2027-01-10" });
  const second = await track({ doneOn: "2027-02-14", amount: 2, note: "Two  games" });
  assert.equal(first.status, 201);
  assert.equal(second.body.objective.done, 3);
  assert.equal(second.body.objective.achieved, true);
  assert.deepEqual(second.body.objective.progress.map(({ doneOn, amount, note }) => [doneOn, amount, note]),
    [["2027-02-14", 2, "Two games"], ["2027-01-10", 1, ""]]);

  assert.equal((await track({ doneOn: "2026-12-31" })).status, 400, "a day in another year");
  assert.equal((await track({ doneOn: "2027-02-30" })).status, 400, "not a date");
  assert.equal((await track({ doneOn: "2027-03-01", amount: 0 })).status, 400);

  const removed = await call(baseUrl, `/api/progress/${second.body.objective.progress[0].id}`, alice, { method: "DELETE" });
  const bobRemoves = await call(baseUrl, `/api/progress/${second.body.objective.progress[1].id}`, bob, { method: "DELETE" });
  assert.equal(removed.body.objective.done, 1);
  assert.equal(removed.body.objective.achieved, false);
  assert.equal(bobRemoves.status, 403);
});

test("a resolution without a target is achieved by hand; edits and deletes", async (t) => {
  const { baseUrl } = await startApp(t);
  const { id } = (await add(baseUrl, bob, { title: "Learn to swim" })).body.objective;
  const untracked = await call(baseUrl, `/api/objectives/${id}/progress`, bob, { method: "POST", body: { doneOn: "2027-02-01" } });
  const achieved = await call(baseUrl, `/api/objectives/${id}`, bob, { method: "PUT", body: { achieved: true } });
  const counted = await call(baseUrl, `/api/objectives/${id}`, bob, { method: "PUT", body: { target: 10, unit: "lessons" } });
  const empty = await call(baseUrl, `/api/objectives/${id}`, bob, { method: "PUT", body: { title: "   " } });
  const deleted = await call(baseUrl, `/api/objectives/${id}`, bob, { method: "DELETE" });
  const after = await call(baseUrl, "/api/objectives?year=2027", bob);

  assert.equal(untracked.status, 400);
  assert.equal(achieved.body.objective.achieved, true);
  assert.equal(counted.body.objective.target, 10);
  assert.equal(counted.body.objective.achieved, false, "counted now: 0 of 10");
  assert.equal(empty.status, 400);
  assert.equal(deleted.status, 200);
  assert.deepEqual(after.body.objectives, []);
});

test("validates years and targets, and keeps each year apart", async (t) => {
  const { baseUrl } = await startApp(t);
  assert.equal((await add(baseUrl, alice, { title: "Too far", year: 1999 })).status, 400);
  assert.equal((await add(baseUrl, alice, { title: "Bad target", target: 2.5 })).status, 400);
  assert.equal((await add(baseUrl, alice, { title: "", target: 2 })).status, 400);
  await add(baseUrl, alice, { title: "Next year", year: 2028 });
  const thisYear = await call(baseUrl, "/api/objectives", alice);
  const nextYear = await call(baseUrl, "/api/objectives?year=2028", alice);
  assert.equal(thisYear.body.year, 2027, "the server's year by default");
  assert.deepEqual(thisYear.body.objectives, []);
  assert.equal(nextYear.body.objectives[0].title, "Next year");
  assert.equal((await call(baseUrl, "/api/objectives?year=abc", alice)).status, 400);
});

test("names: each person changes only their own", async (t) => {
  const { baseUrl } = await startApp(t);
  const rename = (who, person, name) => call(baseUrl, `/api/people/${person}`, who, { method: "PUT", body: { name } });
  assert.equal((await rename(bob, "user1", "Nope")).status, 403);
  assert.equal((await rename(alice, "user2", "Nope")).status, 403);
  assert.equal((await rename(alice, "user1", "<i>")).status, 400);
  const renamed = await rename(bob, "user2", "  Robin  ");
  assert.deepEqual(renamed.body.people, [{ id: "user1", name: "User 1" }, { id: "user2", name: "Robin" }]);
});

test("exposes health, and with METRICS_PORT /metrics only on the metrics server", async (t) => {
  const { server, baseUrl } = await startApp(t, { IDENTITY_REQUIRED: "true", METRICS_PORT: "9464" });
  const metricsUrl = await listen(createMetricsServer(server), t);
  assert.deepEqual((await call(baseUrl, "/healthz")).body, { status: "ok" });
  assert.equal((await call(baseUrl, "/metrics")).status, 404);
  const metrics = await call(metricsUrl, "/metrics");
  assert.match(metrics.body, /homelab_resolutions_db_up 1/);
  assert.match(metrics.body, /homelab_resolutions_db_size_bytes [1-9]\d*/);
  assert.match(metrics.body, /homelab_resolutions_db_wal_size_bytes \d+/);
});

test("the page can be installed: its icon, manifest and images resolve", async (t) => {
  const { baseUrl } = await startApp(t);
  const page = await (await fetch(`${baseUrl}/`)).text();
  const linked = [...page.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)" href="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(linked.length, 3);
  const manifest = await (await fetch(`${baseUrl}/manifest.webmanifest`)).json();
  for (const path of [...linked, ...manifest.icons.map((icon) => icon.src)]) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), /^(image\/|application\/manifest\+json)/, path);
    await response.arrayBuffer();
  }
});
