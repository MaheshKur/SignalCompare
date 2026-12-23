# Signal Compare backend and Azure deployment

The Python backend stores one organization-wide workspace in SQLite: projects, workbook metadata and signal rows, workflow statuses, and comparison snapshots. Every API data route except `GET /api/v1/health` requires a Microsoft Entra ID access token when deployed. The browser obtains tokens using MSAL and sends them as bearer tokens; the backend independently validates the RS256 signature against Entra's tenant JWKS, issuer, audience, expiry, and tenant ID. Client headers and decoded-only token claims are never trusted.

## Local development

From the repository root, install the runtime dependency and start the server:

```sh
python -m pip install -r requirements.txt
python backend/server.py
```

Open `http://localhost:8000/`. With no auth settings, local development intentionally uses the existing unauthenticated workflow. The default database is `backend/data/signals.db`; configure `PCM_PORT` or `PCM_DATABASE_PATH` to change it. Do not expose this development mode to a network. Setting `PCM_AUTH_ENABLED=true` turns on token and role enforcement locally too.

When authentication is enabled, legacy browser IndexedDB content is not automatically copied into the shared workspace. This avoids silently uploading a user's personal browser data to the organization.

## Entra application registrations and roles

Use the same Entra tenant for both registrations:

1. Register a **Signal Compare API** app. Under **Expose an API**, set its Application ID URI (recommended: `api://<API_CLIENT_ID>`) and add a delegated scope named `access_as_user`.
2. Under **App roles**, create roles with these exact values and allowed member types **Users/Groups**: `Admin`, `Editor`, and `Viewer`. Assign users/groups explicitly in the API's Enterprise Application. Unassigned users receive no `roles` claim and are denied. Do not grant a default role to everyone.
3. Register a **Signal Compare SPA** app. Add a **Single-page application** redirect URI for the deployed site origin (and `http://localhost:8000` only if you need authenticated local testing). Add delegated permission to the API's `access_as_user` scope and grant tenant admin consent.
4. Configure the API app's access token version as v2.0. Assign app roles to the API Enterprise Application; the API access token must carry the resulting `roles` claim. No built-in App Service Authentication header is treated as proof of identity.

`Viewer` can use all GET data routes. `Editor` and `Admin` can also create, update, delete, import records, change workflow status, and export. The current application has no separate administration endpoints: `Admin` and `Editor` have the same data permissions. Every write is denied to viewers, including exports. Health is public and returns only `{"status":"ok"}` when SQLite is ready; it exposes no workspace counts or records. `/auth-config.json` returns only public client configuration for the SPA.

## Azure App Service

Deploy the repository as a Linux Python App Service application. Set the startup command to:

```sh
python backend/server.py
```

Add these App Service application settings (use **Configuration → Application settings**; no secrets are stored in the repository):

| Setting | Value |
| --- | --- |
| `PCM_ENVIRONMENT` | `production` |
| `PCM_AUTH_ENABLED` | `true` |
| `PCM_TENANT_ID` | Entra Directory (tenant) ID |
| `PCM_API_CLIENT_ID` | API app registration's Application (client) ID |
| `PCM_SPA_CLIENT_ID` | SPA app registration's Application (client) ID |
| `PCM_API_AUDIENCE` | API app's Application (client) ID (or the exact `aud` value issued for the API) |
| `PCM_API_SCOPE` | `api://<API_CLIENT_ID>/access_as_user` |
| `PCM_HOST` | `0.0.0.0` |
| `PCM_DATABASE_PATH` | `/home/data/signals.db` |
| `PYTHON_VERSION` | `3.12` |
| `SCM_DO_BUILD_DURING_DEPLOYMENT` | `true` |
| `WEBSITES_ENABLE_APP_SERVICE_STORAGE` | `true` |

The app refuses to start in production if authentication is disabled or required tenant/client configuration is missing. Keep App Service **HTTPS Only** enabled and require TLS 1.2 or newer. App Service terminates TLS and forwards requests to the app; the application does not trust forwarded identity headers. Add the exact HTTPS site origin as the SPA redirect URI. `/api/v1/health` is the readiness probe.

SQLite must be stored under App Service's persistent `/home` storage, not the deployment directory or ephemeral `/tmp`. The process creates the database directory. Keep a single App Service instance for this SQLite deployment; SQLite is not a multi-instance shared database. Back up `/home/data/signals.db` and its SQLite WAL files consistently, or move to a managed database before scaling out. Restrict workspace access through Entra group role assignments and your organization's network policy.

The API uses the API client ID as its default audience. If your tenant issues a different exact `aud` claim, explicitly set `PCM_API_AUDIENCE` to that value. Treat an invalid/missing bearer token as `401` and a missing/insufficient app role as `403`.

## API

All data routes use `/api/v1`; see the route handlers in `server.py`. `GET /api/v1/health` is the only public API route. The API returns JSON unless an export route is requested.

## Tests

```sh
python -m pip install -r requirements.txt
python -m unittest discover -s backend -v
```
