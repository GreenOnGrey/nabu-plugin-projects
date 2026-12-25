# nabu-plugin-projects

Projects plugin of Nabu (FTR.NAB.PRJ-0001). It is a separate service with its own PostgreSQL database, MCP tools, a daily statistics snapshot job and a Module Federation UI.

The initial slice provides the plugin skeleton: manifest, health and metrics, migrations, project CRUD with limits, project facts with full-text search, settings and statistics endpoints, lifecycle purge, and a minimal UI remote.

## Local checks

```sh
go test ./...
go build ./...
cd web && npm ci && npm run lint && npm test && npm run build
```

## Release

A tag `vX.Y.Z` builds and scans the image, rolls it out through `nabu/.github/workflows/deploy-component.yml` with component `nabu-plugin-projects`, and opens a version PR in `installer` with the plugin version.
