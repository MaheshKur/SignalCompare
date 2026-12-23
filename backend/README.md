# PCM signal backend

The local Python backend stores project metadata, workbook signal rows, workflow statuses, and comparison snapshots in SQLite. Signal rows are indexed for column-based search and are returned in pages; workbook rows are fetched only when a comparison needs them.

## Run locally

From the workspace root, run:

```powershell
python backend\server.py
```

Open [http://localhost:8000/](http://localhost:8000/). The database is created at `backend\data\signals.db`. The server binds to `127.0.0.1` by default, so it is available only on this computer. Stop it with `Ctrl+C`.

Optional environment variables:

```powershell
$env:PCM_PORT = "8010"
$env:PCM_DATABASE_PATH = "C:\data\pcm-signals.db"
python backend\server.py
```

The app automatically migrates existing browser IndexedDB projects, workbook records, and comparison history the first time it connects. The original browser data is left intact.

## API

All routes use the `/api/v1` prefix and return JSON unless an export route is requested.

| Route | Purpose |
| --- | --- |
| `GET /api/v1/health` | Database counts and readiness |
| `GET, POST /api/v1/projects` | List or create projects |
| `PUT, DELETE /api/v1/projects/{id}` | Update or remove a project |
| `GET /api/v1/files?project_id={id}` | List workbook metadata (not signal rows) |
| `PUT, DELETE /api/v1/files/{id}` | Save metadata or remove a workbook |
| `GET /api/v1/files/{id}/records?limit=100&offset=0` | Page through a workbook's signal rows |
| `POST /api/v1/files/{id}/records` | Import a batch of signal rows |
| `POST /api/v1/signals/search` | Search a selected column across chosen projects/files |
| `GET /api/v1/signals?query=...&workflow_status=...` | Page through signal records |
| `POST /api/v1/signals/workflow-status` | Set a signal's workflow status and note |
| `POST /api/v1/signals/export` | Export selected signal keys as JSON or CSV |
| `GET /api/v1/comparisons` | List saved comparison snapshots |
| `GET /api/v1/comparisons/{id}/signals?status=Different` | Page through snapshot results |

Example search request:

```json
{
  "query": "pump",
  "column": "NetworkSignalName",
  "projectIds": [],
  "fileIds": ["workbook-id"],
  "limit": 100,
  "offset": 0
}
```

Example selected-signal export request:

```json
{
  "signalKeys": ["pump_speed", "pump_temp"],
  "format": "json"
}
```

CSV and JSON exports are available through the API. The web app also creates XLSX exports for selected signals. Workflow status labels are free-form; suggestions shown in the app are `Unreviewed`, `In Progress`, `Reviewed`, `Approved`, and `Rejected`.

This local backend has no authentication and is not intended to be exposed to a network. Keep it bound to loopback; add authentication and deployment-specific access controls before hosting it for a team.

## Tests

```powershell
python -m unittest discover -s backend -v
```
