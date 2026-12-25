# AGENTS.md — nabu-plugin-projects

`nabu-plugin-projects` is the projects plugin of Nabu (FTR.NAB.PRJ-0001). It sits next to `nabu-core`, `nabu-web`, `nabu`, `installer`, `ui-kit` and `hammurapi-specs`.

- Read `hammurapi-specs/specs/NAB/PLG/FTR.NAB.PLG-0001/` and `hammurapi-specs/specs/NAB/PRJ/FTR.NAB.PRJ-0001/` before changing behaviour.
- The plugin must not import `internal` packages of `nabu-core`; its contract is the plugin API (signed tokens, MCP, jobs, lifecycle events).
- The plugin owns its PostgreSQL database and never accesses core tables.
- The UI uses `@green-on-grey/ui-kit`; its Module Federation remote is `nabu_plugin_projects` and it exposes `./routes`, `./chat-nav` and `./chat-context`; shared dependencies are the singletons in `nabu/docs/plugin-development.md`.
- English for code, comments, docs, CI, logs and messages. Russian stays in the specifications and in the Russian UI locale.

## Stack and layout

Go 1.27, Postgres, goose, chi; React 19, TypeScript, Vite, Module Federation, `@green-on-grey/ui-kit`.

```text
cmd/nabu-plugin-projects/  serve | migrate | version
internal/plugin/           HTTP server, manifest, MCP and job endpoints, project and memory API
migrations/                goose migrations of the plugin database
web/                       React UI remote
plugin.yaml                reference manifest
deploy/versions.env        DEPLOY_WORKFLOW_REF, CHART_VERSION
```

## Checks and rules

```sh
go test ./...
go build ./...
cd web && npm ci && npm run lint && npm test && npm run build
```

- Live operations must be visible in the core unified audit; the core records plugin requests, tools and jobs.
- Migrations are expand-only with a `Down`.
- Do not commit, tag or push unless asked.

## Releases

A tag `vX.Y.Z` builds the image, rolls it out through `nabu/.github/workflows/deploy-component.yml` with component `nabu-plugin-projects`, and opens a version PR in `installer` that explicitly shows the plugin version.
