# nabu-plugin-projects

Projects plugin of Nabu (FTR.NAB.PRJ-0001). It is a separate service with its own PostgreSQL database, MCP tools, a daily statistics snapshot job and a Module Federation UI.

## Implemented scope

- plugin manifest, health, metrics, JWT authentication against core JWKS;
- migrations for projects, facts with Russian full-text search, mounts, settings and daily statistics;
- project API: list, create with limit and case-insensitive unique name, read, rename, instructions, delete;
- project facts: search, add with exact-duplicate detection and 500-fact limit, update with version check, delete, pin/unpin with 20 facts / 4000 characters limit;
- project topics: list, create with active-topic limit, delete through the core boundary;
- mounting: start with mode and full-access confirmation, conflict check through core, single-client lease, stop, mode switch, admin pause;
- core integration: audit events with only project ids, purge hook, storage usage, user emails, file state for `project_info`;
- internal endpoints for agent context, project binding, workspace state, project names and sync lease;
- MCP tools `project_info`, `project_memory_search`, `project_memory_add`, `project_memory_update`;
- admin settings and daily statistics with charts data and per-user table;
- UI remote: project list and page with Files / Instructions / Memory tabs, themes and archive, edit mode, deletion confirmations, memory CRUD and search, file tree/upload/download/delete, mount and browser sync, admin Settings and Statistics tabs, chat navigation slot;
- lifecycle purge, release workflow with `nabu-plugin-projects` component.

## Local checks

```sh
go test ./...
go build ./...
cd web && npm ci && npm run lint && npm test && npm run build
```

Integration tests run migrations and the HTTP API against Postgres when `TEST_DATABASE_URL` is set; otherwise they are skipped and unit tests still run.

## Release

A tag `vX.Y.Z` builds and scans the image, rolls it out through `nabu/.github/workflows/deploy-component.yml` with component `nabu-plugin-projects`, and opens a version PR in `installer` with the plugin version.
