# homelab-resolutions

New Year resolutions for two people: each one writes their own resolutions for a year and reads
the other's. A resolution can be counted ("play ping pong 20 times in the year": a target, a unit,
and progress added day by day) or simply achieved or not.

## Features

- Signed in by the household client certificate (no passwords). `PEOPLE` names the certificates
  of user1 and user2, in that order. Both read everything; each one adds, changes, tracks and
  deletes only their own resolutions, and changes only their own name. The admin role changes
  nothing. A certificate not in `PEOPLE` can only read.
- Names: user1 and user2 are shown with names chosen in the app (no real names in the code).
- One page per year (in December it opens on next year). Counted resolutions show a progress bar,
  where they stand against an even pace through the year, and their history; "+1 today" adds one
  in a click, "Add…" adds several on another day with a note.
- SQLite with write-ahead logging.

## Run locally

Requires Node.js 24 or newer. No package install is needed.

```sh
DEV_IDENTITY=member:alice PEOPLE=alice,bob npm start
```

Open [http://localhost:8080](http://localhost:8080). The default database is
`./data/resolutions.sqlite`; set `PORT`, `HOST` or `DB_PATH` to change the port, address or
database file. With `METRICS_PORT` set, `/metrics` is served only on that port.

In the homelab, Traefik checks the household client certificate and passes its name (CN) and
role (OU) to the app; `src/identity.js` (the same file in every homelab app) reads them only when
`IDENTITY_REQUIRED=true`.

Run the tests with `npm test`.

## API

- `GET /api/me`: the signed-in person (`person`: user1, user2 or null) and both names.
- `PUT /api/people/:id` (`{ "name": ... }`): one's own name.
- `GET /api/objectives?year=2027`: both people's resolutions for the year, with progress, and
  the years that have any.
- `POST /api/objectives` (`{ year, title, notes?, target?, unit? }`), `PUT /api/objectives/:id`
  (any of those, and `achieved` for one without a target), `DELETE /api/objectives/:id`.
- `POST /api/objectives/:id/progress` (`{ doneOn: "YYYY-MM-DD", amount?, note? }`, a day in the
  resolution's year) and `DELETE /api/progress/:id`.

Refused requests are counted in `homelab_authz_denied_total` (alert AppAuthorizationDenied).

## Operations

- `GET /healthz` checks the database. `/metrics`: `homelab_resolutions_objectives{kind}`,
  `homelab_resolutions_progress_entries`, `homelab_resolutions_db_up`, database and WAL size,
  health query duration (no names or titles), and `homelab_authz_denied_total`.
- The container runs as UID/GID `1000:1000`, listens on port `8080` and keeps the database in
  `/data`; mount persistent storage there. Only Traefik may reach the app port: the identity
  header is trusted because of that network policy (`homelab-app` chart, `identity.enabled`).
- Logs are JSON and never contain resolutions or notes.

## Tracing

The image starts with `node --import ./tracing.mjs server.js`. `tracing.mjs` (the same file in
every homelab app) loads OpenTelemetry only when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set, as
the `homelab-app` chart does, and sends the spans to VictoriaTraces. Without it, it does nothing.
The OpenTelemetry packages are the only runtime dependencies; CI scans them and the image with
Trivy.
