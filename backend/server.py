import csv
import io
import json
import mimetypes
import os
import re
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

import jwt

from auth import auth_configuration, authorize_claims, required_role, verify_bearer_token


ROOT = Path(__file__).resolve().parent.parent
FRONTEND = ROOT / "frontend"
DATABASE = Path(os.environ.get("PCM_DATABASE_PATH", Path(__file__).parent / "data" / "signals.db"))
HOST = os.environ.get("PCM_HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", os.environ.get("PCM_PORT", "8000")))
MAX_REQUEST_BYTES = 100 * 1024 * 1024
DEFAULT_PAGE_SIZE = 100
MAX_PAGE_SIZE = 500
IMPORT_BATCH_SIZE = 500
WORKFLOW_SUGGESTIONS = ("Unreviewed", "In Progress", "Reviewed", "Approved", "Rejected")


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def normalize(value):
    return str(value or "").strip().casefold()


def normalize_header(value):
    return re.sub(r"[^a-z0-9]", "", str(value or "").casefold())


@contextmanager
def database_connection():
    DATABASE.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DATABASE, timeout=30)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    connection.execute("PRAGMA busy_timeout = 30000")
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def initialize_database():
    with database_connection() as connection:
        connection.execute("PRAGMA journal_mode = WAL")
        connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS projects_name_unique
                ON projects(name COLLATE NOCASE);

            CREATE TABLE IF NOT EXISTS files (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                size INTEGER NOT NULL DEFAULT 0,
                last_modified REAL NOT NULL DEFAULT 0,
                imported_at TEXT NOT NULL,
                ncr_version TEXT NOT NULL DEFAULT '',
                headers_json TEXT NOT NULL,
                signal_header TEXT NOT NULL,
                row_count INTEGER NOT NULL DEFAULT 0,
                sheet_name TEXT NOT NULL DEFAULT 'PCM'
            );
            CREATE UNIQUE INDEX IF NOT EXISTS files_project_name_unique
                ON files(project_id, name COLLATE NOCASE);
            CREATE INDEX IF NOT EXISTS files_project_id_idx ON files(project_id);

            CREATE TABLE IF NOT EXISTS signal_records (
                id INTEGER PRIMARY KEY,
                file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
                row_number INTEGER NOT NULL,
                signal TEXT NOT NULL,
                signal_key TEXT NOT NULL,
                values_json TEXT NOT NULL,
                UNIQUE(file_id, row_number)
            );
            CREATE INDEX IF NOT EXISTS signal_records_file_idx
                ON signal_records(file_id, row_number);
            CREATE INDEX IF NOT EXISTS signal_records_key_idx
                ON signal_records(signal_key, file_id);

            CREATE TABLE IF NOT EXISTS signal_values (
                id INTEGER PRIMARY KEY,
                record_id INTEGER NOT NULL REFERENCES signal_records(id) ON DELETE CASCADE,
                file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
                column_key TEXT NOT NULL,
                column_name TEXT NOT NULL,
                value TEXT NOT NULL,
                normalized_value TEXT NOT NULL,
                UNIQUE(record_id, column_key)
            );
            CREATE INDEX IF NOT EXISTS signal_values_column_value_idx
                ON signal_values(column_key, normalized_value, file_id);
            CREATE INDEX IF NOT EXISTS signal_values_file_idx
                ON signal_values(file_id, column_key);

            CREATE VIRTUAL TABLE IF NOT EXISTS signal_values_search
                USING fts5(normalized_value, tokenize='trigram');

            CREATE TABLE IF NOT EXISTS workflow_status (
                signal_key TEXT PRIMARY KEY,
                signal TEXT NOT NULL,
                status TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS comparisons (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL,
                source_ids_json TEXT NOT NULL,
                sources_json TEXT NOT NULL,
                fields_json TEXT NOT NULL,
                summary_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS comparison_results (
                comparison_id TEXT NOT NULL REFERENCES comparisons(id) ON DELETE CASCADE,
                signal_key TEXT NOT NULL,
                signal TEXT NOT NULL,
                status TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                PRIMARY KEY(comparison_id, signal_key)
            );
            CREATE INDEX IF NOT EXISTS comparison_results_filter_idx
                ON comparison_results(comparison_id, status, signal);

            CREATE TABLE IF NOT EXISTS history (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL,
                data_json TEXT NOT NULL
            );
            """
        )


def page_parameters(query):
    try:
        limit = int(query.get("limit", [DEFAULT_PAGE_SIZE])[0])
        offset = int(query.get("offset", ["0"])[0])
    except ValueError as error:
        raise ValueError("limit and offset must be integers") from error
    if limit < 1 or offset < 0:
        raise ValueError("limit must be positive and offset cannot be negative")
    return min(limit, MAX_PAGE_SIZE), offset


def json_dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)


def file_metadata(row):
    return {
        "id": row["id"],
        "projectId": row["project_id"],
        "name": row["name"],
        "size": row["size"],
        "lastModified": row["last_modified"],
        "importedAt": row["imported_at"],
        "ncrVersion": row["ncr_version"],
        "headers": json.loads(row["headers_json"]),
        "signalHeader": row["signal_header"],
        "rowCount": row["row_count"],
        "sheetName": row["sheet_name"],
    }


def project_record(row):
    return {"id": row["id"], "name": row["name"], "createdAt": row["created_at"]}


def history_record(row):
    return json.loads(row["data_json"])


def file_sources(connection, project_ids=(), file_ids=()):
    filters = []
    params = []
    if project_ids:
        filters.append("f.project_id IN (%s)" % ",".join("?" for _ in project_ids))
        params.extend(project_ids)
    if file_ids:
        filters.append("f.id IN (%s)" % ",".join("?" for _ in file_ids))
        params.extend(file_ids)
    where = " WHERE " + " AND ".join(filters) if filters else ""
    rows = connection.execute(
        "SELECT f.*, p.name AS project_name FROM files f "
        "JOIN projects p ON p.id = f.project_id%s "
        "ORDER BY p.name COLLATE NOCASE, f.name COLLATE NOCASE" % where,
        params,
    )
    return [
        dict(file_metadata(row), projectName=row["project_name"])
        for row in rows
    ]


def insert_record_batch(connection, file_id, records, offset, replace):
    if replace:
        connection.execute("DELETE FROM signal_values WHERE file_id = ?", (file_id,))
        connection.execute("DELETE FROM signal_records WHERE file_id = ?", (file_id,))
    headers_row = connection.execute(
        "SELECT headers_json, signal_header FROM files WHERE id = ?", (file_id,)
    ).fetchone()
    if not headers_row:
        raise LookupError("Mapping sheet not found")
    signal_header = headers_row["signal_header"]
    record_rows = []
    for index, record in enumerate(records):
        if not isinstance(record, dict):
            raise ValueError("Each signal row must be an object")
        values = record.get("values")
        if not isinstance(values, dict):
            raise ValueError("Each signal row must contain a values object")
        signal = str(record.get("signal") or values.get(signal_header) or "").strip()
        if not signal:
            raise ValueError("Signal names cannot be empty")
        row_number = int(record.get("rowNumber", offset + index))
        record_rows.append(
            (file_id, row_number, signal, normalize(signal), json_dump(values))
        )
    connection.executemany(
        """
        INSERT INTO signal_records(file_id, row_number, signal, signal_key, values_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(file_id, row_number) DO UPDATE SET
            signal = excluded.signal,
            signal_key = excluded.signal_key,
            values_json = excluded.values_json
        """,
        record_rows,
    )
    for record_id, record in zip(
        (
            row["id"]
            for row in connection.execute(
                "SELECT id FROM signal_records WHERE file_id = ? AND row_number >= ? AND row_number < ? ORDER BY row_number",
                (file_id, offset, offset + len(records)),
            )
        ),
        records,
    ):
        values = record["values"]
        connection.execute("DELETE FROM signal_values WHERE record_id = ?", (record_id,))
        value_rows = []
        for column_name, value in values.items():
            if column_name is None:
                continue
            value_text = str(value if value is not None else "").strip()
            column_key = normalize_header(column_name)
            value_rows.append(
                (
                    record_id,
                    file_id,
                    column_key,
                    str(column_name),
                    value_text,
                    normalize(value_text),
                )
            )
        connection.executemany(
            """
            INSERT INTO signal_values(
                record_id, file_id, column_key, column_name, value, normalized_value
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            value_rows,
        )
        for value_id, normalized_value in connection.execute(
            "SELECT id, normalized_value FROM signal_values WHERE record_id = ?",
            (record_id,),
        ):
            connection.execute(
                "DELETE FROM signal_values_search WHERE rowid = ?", (value_id,)
            )
            connection.execute(
                "INSERT INTO signal_values_search(rowid, normalized_value) VALUES (?, ?)",
                (value_id, normalized_value),
            )


class APIError(Exception):
    def __init__(self, status, message):
        self.status = status
        self.message = message


class PCMRequestHandler(BaseHTTPRequestHandler):
    server_version = "PCM-Signals/1.0"

    def log_message(self, format_string, *args):
        print("%s - %s" % (self.address_string(), format_string % args))

    def send_json(self, status, payload):
        body = json_dump(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_auth_config(self):
        try:
            config = auth_configuration()
        except RuntimeError as error:
            self.send_json(503, {"error": str(error)})
            return
        self.send_json(
            200,
            {
                "enabled": config["enabled"],
                "tenantId": config["tenant_id"],
                "spaClientId": config["spa_client_id"],
                "apiScope": config["scope"],
            },
        )

    def send_bytes(self, status, body, content_type, filename=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if filename:
            self.send_header("Content-Disposition", 'attachment; filename="%s"' % filename)
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length > MAX_REQUEST_BYTES:
            raise APIError(413, "Request body is too large.")
        if length <= 0:
            return {}
        try:
            value = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise APIError(400, "Request body must be valid JSON.") from error
        if not isinstance(value, dict):
            raise APIError(400, "Request body must be a JSON object.")
        return value

    def do_GET(self):
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        if path == "/auth-config.json":
            self.send_auth_config()
            return
        if path.startswith("/api/v1/"):
            self.handle_api("GET", path, parse_qs(parsed.query))
            return
        self.serve_frontend(path)

    def do_POST(self):
        self.handle_api("POST", unquote(urlparse(self.path).path), parse_qs(urlparse(self.path).query))

    def do_PUT(self):
        self.handle_api("PUT", unquote(urlparse(self.path).path), parse_qs(urlparse(self.path).query))

    def do_PATCH(self):
        self.handle_api("PATCH", unquote(urlparse(self.path).path), parse_qs(urlparse(self.path).query))

    def do_DELETE(self):
        self.handle_api("DELETE", unquote(urlparse(self.path).path), parse_qs(urlparse(self.path).query))

    def serve_frontend(self, path):
        if path in ("/", "/public", "/public/"):
            target = FRONTEND / "public" / "index.html"
        elif path.startswith("/src/"):
            target = FRONTEND / path.lstrip("/")
        elif path.startswith("/public/"):
            target = FRONTEND / path.lstrip("/")
        else:
            self.send_error(404)
            return
        try:
            resolved = target.resolve(strict=True)
            if os.path.commonpath((str(FRONTEND.resolve()), str(resolved))) != str(FRONTEND.resolve()):
                self.send_error(404)
                return
            if not resolved.is_file():
                self.send_error(404)
                return
            body = resolved.read_bytes()
        except (OSError, ValueError):
            self.send_error(404)
            return
        content_type = mimetypes.guess_type(str(resolved))[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "application/json"):
            content_type += "; charset=utf-8"
        self.send_bytes(200, body, content_type)

    def handle_api(self, method, path, query):
        try:
            is_health_check = path == "/api/v1/health" and method == "GET"
            if not is_health_check:
                try:
                    config = auth_configuration()
                except RuntimeError as error:
                    raise APIError(503, "Authentication is not configured.") from error
                if config["enabled"]:
                    try:
                        claims = verify_bearer_token(
                            self.headers.get("Authorization"), config
                        )
                    except jwt.PyJWKClientConnectionError as error:
                        print("Authentication unavailable:", type(error).__name__)
                        raise APIError(503, "Organization identity service is unavailable.") from error
                    except (jwt.PyJWTError, ValueError) as error:
                        print("Authentication rejected:", type(error).__name__)
                        raise APIError(401, "A valid organization access token is required.") from error
                    try:
                        authorize_claims(claims, required_role(method, path))
                    except PermissionError as error:
                        raise APIError(403, str(error)) from error
                elif config["production"]:
                    raise APIError(503, "Authentication is not configured.")
            result = self.route_api(method, path, query)
            if isinstance(result, tuple) and len(result) == 3:
                self.send_bytes(result[0], result[1], result[2])
            else:
                self.send_json(200, result)
        except APIError as error:
            self.send_json(error.status, {"error": error.message})
        except sqlite3.IntegrityError as error:
            message = str(error)
            if "projects.name" in message:
                self.send_json(409, {"error": "A project with that name already exists."})
            elif "files.project_id, files.name" in message:
                self.send_json(409, {"error": "A mapping sheet with that name already exists in this project."})
            else:
                self.send_json(409, {"error": "This record conflicts with existing data."})
        except (ValueError, LookupError) as error:
            status = 404 if isinstance(error, LookupError) else 400
            self.send_json(status, {"error": str(error)})
        except Exception as error:
            print("API error:", repr(error))
            self.send_json(500, {"error": "The server could not complete the request."})

    def route_api(self, method, path, query):
        if path == "/api/v1/health" and method == "GET":
            try:
                with database_connection() as connection:
                    connection.execute("SELECT 1")
                return {"status": "ok"}
            except sqlite3.Error:
                raise APIError(503, "Service is not ready.")

        if path == "/api/v1/projects":
            if method == "GET":
                with database_connection() as connection:
                    return [
                        project_record(row)
                        for row in connection.execute("SELECT * FROM projects ORDER BY name COLLATE NOCASE")
                    ]
            if method == "POST":
                body = self.read_json()
                return self.save_project(body)

        if path == "/api/v1/files":
            if method == "GET":
                project_id = query.get("project_id", [None])[0]
                with database_connection() as connection:
                    if project_id:
                        rows = connection.execute(
                            "SELECT * FROM files WHERE project_id = ? ORDER BY name COLLATE NOCASE",
                            (project_id,),
                        )
                    else:
                        rows = connection.execute("SELECT * FROM files ORDER BY name COLLATE NOCASE")
                    return [file_metadata(row) for row in rows]

        if path == "/api/v1/history":
            if method == "GET":
                with database_connection() as connection:
                    return [
                        history_record(row)
                        for row in connection.execute("SELECT * FROM history ORDER BY created_at DESC")
                    ]

        if path == "/api/v1/signals/search" and method == "POST":
            return self.search_signals(self.read_json())

        if path == "/api/v1/signals/export" and method == "POST":
            return self.export_signals(self.read_json())

        if path == "/api/v1/signals/workflow-status":
            if method == "GET":
                limit, offset = page_parameters(query)
                with database_connection() as connection:
                    rows = connection.execute(
                        "SELECT * FROM workflow_status ORDER BY signal COLLATE NOCASE LIMIT ? OFFSET ?",
                        (limit, offset),
                    )
                    return [dict(row) for row in rows]
            if method == "POST":
                return self.update_workflow_status(self.read_json())

        if path == "/api/v1/signals":
            if method == "GET":
                return self.list_signals(query)

        parts = path.strip("/").split("/")
        if len(parts) == 4 and parts[:3] == ["api", "v1", "projects"]:
            project_id = parts[3]
            if method in ("PUT", "PATCH"):
                return self.save_project(self.read_json(), project_id=project_id)
            if method == "DELETE":
                with database_connection() as connection:
                    cursor = connection.execute("DELETE FROM projects WHERE id = ?", (project_id,))
                    if not cursor.rowcount:
                        raise LookupError("Project not found")
                return {"deleted": True}

        if len(parts) == 4 and parts[:3] == ["api", "v1", "files"]:
            file_id = parts[3]
            if method in ("PUT", "PATCH"):
                return self.save_file(self.read_json(), file_id=file_id)
            if method == "DELETE":
                with database_connection() as connection:
                    cursor = connection.execute("DELETE FROM files WHERE id = ?", (file_id,))
                    if not cursor.rowcount:
                        raise LookupError("Mapping sheet not found")
                return {"deleted": True}
            if method == "GET":
                with database_connection() as connection:
                    row = connection.execute("SELECT * FROM files WHERE id = ?", (file_id,)).fetchone()
                    if not row:
                        raise LookupError("Mapping sheet not found")
                    return file_metadata(row)

        if len(parts) == 5 and parts[:3] == ["api", "v1", "files"] and parts[4] == "records":
            file_id = parts[3]
            if method == "GET":
                limit, offset = page_parameters(query)
                with database_connection() as connection:
                    if not connection.execute("SELECT 1 FROM files WHERE id = ?", (file_id,)).fetchone():
                        raise LookupError("Mapping sheet not found")
                    total = connection.execute(
                        "SELECT COUNT(*) FROM signal_records WHERE file_id = ?", (file_id,)
                    ).fetchone()[0]
                    rows = connection.execute(
                        "SELECT signal, signal_key, values_json, row_number FROM signal_records "
                        "WHERE file_id = ? ORDER BY row_number LIMIT ? OFFSET ?",
                        (file_id, limit, offset),
                    )
                    return {
                        "items": [
                            {
                                "signal": row["signal"],
                                "signalKey": row["signal_key"],
                                "values": json.loads(row["values_json"]),
                                "rowNumber": row["row_number"],
                            }
                            for row in rows
                        ],
                        "total": total,
                        "limit": limit,
                        "offset": offset,
                    }
            if method == "POST":
                body = self.read_json()
                records = body.get("records")
                offset = body.get("offset", 0)
                if not isinstance(records, list):
                    raise ValueError("records must be an array")
                if not isinstance(offset, int) or offset < 0:
                    raise ValueError("offset must be a non-negative integer")
                with database_connection() as connection:
                    insert_record_batch(connection, file_id, records, offset, bool(body.get("replace")))
                return {"inserted": len(records), "offset": offset}

        if len(parts) == 4 and parts[:3] == ["api", "v1", "comparisons"]:
            comparison_id = parts[3]
            if method == "GET":
                return self.get_comparison(comparison_id)
            if method == "POST":
                return self.save_comparison_results(comparison_id, self.read_json())
        if len(parts) == 5 and parts[:3] == ["api", "v1", "comparisons"] and parts[4] == "signals":
            if method == "GET":
                return self.list_comparison_signals(parts[3], query)
        if path == "/api/v1/comparisons":
            if method == "GET":
                with database_connection() as connection:
                    return [
                        {
                            "id": row["id"],
                            "name": row["name"],
                            "createdAt": row["created_at"],
                            "summary": json.loads(row["summary_json"]),
                            "sources": json.loads(row["sources_json"]),
                        }
                        for row in connection.execute(
                            "SELECT * FROM comparisons ORDER BY created_at DESC"
                        )
                    ]
            if method == "POST":
                return self.create_comparison(self.read_json())

        if len(parts) == 4 and parts[:3] == ["api", "v1", "history"]:
            history_id = parts[3]
            if method in ("PUT", "PATCH"):
                return self.save_history(self.read_json(), history_id)
            if method == "DELETE":
                with database_connection() as connection:
                    cursor = connection.execute("DELETE FROM history WHERE id = ?", (history_id,))
                    if not cursor.rowcount:
                        raise LookupError("Saved comparison not found")
                return {"deleted": True}

        raise APIError(404, "API route not found.")

    def save_project(self, body, project_id=None):
        project_id = project_id or str(body.get("id") or uuid.uuid4())
        name = str(body.get("name") or "").strip()
        if not name or len(name) > 60:
            raise ValueError("Project name must contain 1 to 60 characters.")
        created_at = str(body.get("createdAt") or now_iso())
        with database_connection() as connection:
            connection.execute(
                """
                INSERT INTO projects(id, name, created_at) VALUES (?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET name = excluded.name
                """,
                (project_id, name, created_at),
            )
            row = connection.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
            return project_record(row)

    def save_file(self, body, file_id=None):
        file_id = file_id or str(body.get("id") or uuid.uuid4())
        project_id = str(body.get("projectId") or "").strip()
        name = str(body.get("name") or "").strip()
        if not project_id or not name:
            raise ValueError("projectId and name are required.")
        if len(name) > 255:
            raise ValueError("Mapping sheet name is too long.")
        headers = body.get("headers")
        if not isinstance(headers, list):
            raise ValueError("headers must be an array.")
        signal_header = str(body.get("signalHeader") or "")
        imported_at = str(body.get("importedAt") or now_iso())
        with database_connection() as connection:
            connection.execute(
                """
                INSERT INTO files(
                    id, project_id, name, size, last_modified, imported_at,
                    ncr_version, headers_json, signal_header, row_count, sheet_name
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    project_id = excluded.project_id,
                    name = excluded.name,
                    size = excluded.size,
                    last_modified = excluded.last_modified,
                    imported_at = excluded.imported_at,
                    ncr_version = excluded.ncr_version,
                    headers_json = excluded.headers_json,
                    signal_header = excluded.signal_header,
                    row_count = excluded.row_count,
                    sheet_name = excluded.sheet_name
                """,
                (
                    file_id,
                    project_id,
                    name,
                    int(body.get("size") or 0),
                    float(body.get("lastModified") or 0),
                    imported_at,
                    str(body.get("ncrVersion") or ""),
                    json_dump(headers),
                    signal_header,
                    int(body.get("rowCount") or 0),
                    str(body.get("sheetName") or "PCM"),
                ),
            )
            row = connection.execute("SELECT * FROM files WHERE id = ?", (file_id,)).fetchone()
            return file_metadata(row)

    def save_history(self, body, history_id=None):
        history_id = history_id or str(body.get("id") or uuid.uuid4())
        name = str(body.get("name") or "").strip()
        if not name:
            raise ValueError("Saved comparison name is required.")
        created_at = str(body.get("createdAt") or now_iso())
        record = dict(body, id=history_id, name=name, createdAt=created_at)
        with database_connection() as connection:
            connection.execute(
                """
                INSERT INTO history(id, name, created_at, data_json) VALUES (?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    created_at = excluded.created_at,
                    data_json = excluded.data_json
                """,
                (history_id, name, created_at, json_dump(record)),
            )
        return record

    def search_signals(self, body):
        query_text = normalize(body.get("query"))
        column_name = str(body.get("column") or "").strip()
        column_key = normalize_header(column_name)
        if not query_text or not column_key:
            raise ValueError("query and column are required.")
        project_ids = body.get("projectIds") or []
        file_ids = body.get("fileIds") or []
        if not isinstance(project_ids, list) or not isinstance(file_ids, list):
            raise ValueError("projectIds and fileIds must be arrays.")
        try:
            limit = min(max(int(body.get("limit", DEFAULT_PAGE_SIZE)), 1), MAX_PAGE_SIZE)
            offset = max(int(body.get("offset", 0)), 0)
        except (TypeError, ValueError) as error:
            raise ValueError("limit and offset must be integers.") from error
        where_parts = ["sv.column_key = ?"]
        params = [column_key]
        if project_ids:
            where_parts.append("f.project_id IN (%s)" % ",".join("?" for _ in project_ids))
            params.extend(project_ids)
        if file_ids:
            where_parts.append("f.id IN (%s)" % ",".join("?" for _ in file_ids))
            params.extend(file_ids)
        if len(query_text) >= 3:
            match_query = '"' + query_text.replace('"', '""') + '"'
            where_parts.append(
                "sv.id IN (SELECT rowid FROM signal_values_search WHERE signal_values_search MATCH ?)"
            )
            params.append(match_query)
        else:
            where_parts.append("instr(sv.normalized_value, ?) > 0")
            params.append(query_text)
        where_clause = " AND ".join(where_parts)
        with database_connection() as connection:
            count = connection.execute(
                "SELECT COUNT(*) FROM (SELECT DISTINCT sv.normalized_value FROM signal_values sv "
                "JOIN files f ON f.id = sv.file_id WHERE %s)" % where_clause,
                params,
            ).fetchone()[0]
            values = connection.execute(
                """
                SELECT sv.normalized_value, MIN(sv.value) AS display_value
                FROM signal_values sv JOIN files f ON f.id = sv.file_id
                WHERE %s
                GROUP BY sv.normalized_value
                ORDER BY display_value COLLATE NOCASE
                LIMIT ? OFFSET ?
                """ % where_clause,
                params + [limit, offset],
            ).fetchall()
            sources = file_sources(connection, project_ids, file_ids)
            fields = []
            for source in sources:
                headers = source.get("headers", [])
                start = next(
                    (index for index, header in enumerate(headers) if normalize_header(header) == "networksignalname"),
                    -1,
                )
                end = next(
                    (index for index, header in enumerate(headers) if index >= start and normalize_header(header).startswith("offset")),
                    -1,
                )
                if start >= 0 and end >= start:
                    fields.extend(headers[start : end + 1])
            fields = [
                field for field in dict.fromkeys(fields)
                if normalize_header(field) != "clustername"
            ]
            rows = []
            for value_row in values:
                key = value_row["normalized_value"]
                matched_records = []
                signal_keys = []
                for source in sources:
                    record_row = connection.execute(
                        """
                        SELECT r.signal, r.signal_key, r.values_json, ws.status AS workflow_status
                        FROM signal_values sv
                        JOIN signal_records r ON r.id = sv.record_id
                        LEFT JOIN workflow_status ws ON ws.signal_key = r.signal_key
                        WHERE sv.file_id = ? AND sv.column_key = ? AND sv.normalized_value = ?
                        ORDER BY r.row_number DESC LIMIT 1
                        """,
                        (source["id"], column_key, key),
                    ).fetchone()
                    if not record_row:
                        matched_records.append(None)
                        continue
                    values_json = json.loads(record_row["values_json"])
                    signal_field = next(
                        (header for header in values_json if normalize_header(header) == "networksignalname"),
                        source["signalHeader"],
                    )
                    signal_value = str(values_json.get(signal_field) or record_row["signal"]).strip()
                    signal_key = normalize(signal_value)
                    signal_keys.append(signal_key)
                    matched_records.append(
                        {
                            "signal": record_row["signal"],
                            "signalKey": signal_key,
                            "workflowStatus": record_row["workflow_status"] or "",
                            "values": values_json,
                        }
                    )
                different_fields = []
                for field in fields:
                    field_values = [
                        normalize(record["values"].get(field))
                        for record in matched_records
                        if record is not None
                    ]
                    if len(set(field_values)) > 1:
                        different_fields.append(field)
                statuses = [
                    "Missing" if record is None
                    else "Different" if different_fields
                    else "Found" if sum(item is not None for item in matched_records) == 1
                    else "Match"
                    for record in matched_records
                ]
                rows.append(
                    {
                        "key": key,
                        "signal": value_row["display_value"],
                        "records": matched_records,
                        "differentFields": different_fields,
                        "statuses": statuses,
                        "signalKeys": list(dict.fromkeys(signal_keys)),
                    }
                )
            return {
                "query": str(body.get("query") or "").strip(),
                "column": column_name,
                "sources": sources,
                "fields": fields,
                "rows": rows,
                "total": count,
                "limit": limit,
                "offset": offset,
                "workflowSuggestions": list(WORKFLOW_SUGGESTIONS),
            }

    def update_workflow_status(self, body):
        signal = str(body.get("signal") or "").strip()
        signal_key = normalize(signal)
        status = str(body.get("status") or "").strip()
        note = str(body.get("note") or "").strip()
        if not signal_key:
            raise ValueError("A signal name is required.")
        if len(status) > 80 or len(note) > 1000:
            raise ValueError("Status must be at most 80 characters and note at most 1000 characters.")
        with database_connection() as connection:
            if status:
                connection.execute(
                    """
                    INSERT INTO workflow_status(signal_key, signal, status, note, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(signal_key) DO UPDATE SET
                        signal = excluded.signal,
                        status = excluded.status,
                        note = excluded.note,
                        updated_at = excluded.updated_at
                    """,
                    (signal_key, signal, status, note, now_iso()),
                )
            else:
                connection.execute("DELETE FROM workflow_status WHERE signal_key = ?", (signal_key,))
        return {
            "signalKey": signal_key,
            "signal": signal,
            "status": status,
            "note": note,
        }

    def list_signals(self, query):
        limit, offset = page_parameters(query)
        column = query.get("column", ["NetworkSignalName"])[0]
        column_key = normalize_header(column)
        term = normalize(query.get("query", [""])[0])
        workflow = query.get("workflow_status", [""])[0].strip()
        project_id = query.get("project_id", [""])[0]
        file_id = query.get("file_id", [""])[0]
        clauses = ["sv.column_key = ?"]
        params = [column_key]
        if term:
            clauses.append("instr(sv.normalized_value, ?) > 0")
            params.append(term)
        if workflow:
            clauses.append("ws.status = ?")
            params.append(workflow)
        if project_id:
            clauses.append("f.project_id = ?")
            params.append(project_id)
        if file_id:
            clauses.append("f.id = ?")
            params.append(file_id)
        where = " AND ".join(clauses)
        with database_connection() as connection:
            total = connection.execute(
                "SELECT COUNT(*) FROM signal_values sv "
                "JOIN signal_records r ON r.id = sv.record_id "
                "JOIN files f ON f.id = sv.file_id "
                "LEFT JOIN workflow_status ws ON ws.signal_key = r.signal_key "
                "WHERE %s" % where,
                params,
            ).fetchone()[0]
            rows = connection.execute(
                """
                SELECT r.signal, r.signal_key, r.values_json, f.id AS file_id,
                    f.name AS file_name, f.project_id, f.ncr_version,
                    p.name AS project_name, ws.status AS workflow_status,
                    ws.note AS workflow_note, ws.updated_at AS workflow_updated_at
                FROM signal_values sv
                JOIN signal_records r ON r.id = sv.record_id
                JOIN files f ON f.id = sv.file_id
                JOIN projects p ON p.id = f.project_id
                LEFT JOIN workflow_status ws ON ws.signal_key = r.signal_key
                WHERE %s
                ORDER BY r.signal COLLATE NOCASE, p.name COLLATE NOCASE, f.name COLLATE NOCASE
                LIMIT ? OFFSET ?
                """ % where,
                params + [limit, offset],
            ).fetchall()
            return {
                "items": [
                    {
                        "signal": row["signal"],
                        "signalKey": row["signal_key"],
                        "values": json.loads(row["values_json"]),
                        "workflowStatus": row["workflow_status"] or "",
                        "workflowNote": row["workflow_note"] or "",
                        "workflowUpdatedAt": row["workflow_updated_at"],
                        "project": {"id": row["project_id"], "name": row["project_name"]},
                        "file": {
                            "id": row["file_id"],
                            "name": row["file_name"],
                            "ncrVersion": row["ncr_version"],
                        },
                    }
                    for row in rows
                ],
                "total": total,
                "limit": limit,
                "offset": offset,
            }

    def export_signals(self, body):
        keys = body.get("signalKeys")
        export_format = str(body.get("format") or "json").lower()
        if not isinstance(keys, list) or not keys:
            raise ValueError("signalKeys must be a non-empty array.")
        if len(keys) > 10000:
            raise ValueError("Export at most 10,000 selected signals at a time.")
        normalized_keys = list(dict.fromkeys(normalize(key) for key in keys if normalize(key)))
        if not normalized_keys:
            raise ValueError("signalKeys must contain signal names.")
        placeholders = ",".join("?" for _ in normalized_keys)
        with database_connection() as connection:
            rows = connection.execute(
                """
                SELECT r.signal, r.signal_key, r.values_json, f.id AS file_id, f.name AS file_name,
                    f.ncr_version, p.id AS project_id, p.name AS project_name,
                    ws.status AS workflow_status, ws.note AS workflow_note, ws.updated_at AS workflow_updated_at
                FROM signal_records r
                JOIN files f ON f.id = r.file_id
                JOIN projects p ON p.id = f.project_id
                LEFT JOIN workflow_status ws ON ws.signal_key = r.signal_key
                WHERE r.signal_key IN (%s)
                ORDER BY r.signal COLLATE NOCASE, p.name COLLATE NOCASE, f.name COLLATE NOCASE
                """ % placeholders,
                normalized_keys,
            ).fetchall()
            records = [
                {
                    "signal": row["signal"],
                    "signalKey": row["signal_key"],
                    "workflowStatus": row["workflow_status"] or "",
                    "workflowNote": row["workflow_note"] or "",
                    "workflowUpdatedAt": row["workflow_updated_at"],
                    "project": {"id": row["project_id"], "name": row["project_name"]},
                    "file": {
                        "id": row["file_id"],
                        "name": row["file_name"],
                        "ncrVersion": row["ncr_version"],
                    },
                    "values": json.loads(row["values_json"]),
                }
                for row in rows
            ]
        if export_format == "json":
            body = json_dump({"signals": records}).encode("utf-8")
            return (200, body, "application/json; charset=utf-8")
        if export_format == "csv":
            fields = list(
                dict.fromkeys(
                    key
                    for record in records
                    for key in record["values"]
                )
            )
            output = io.StringIO(newline="")
            headers = [
                "Signal", "Signal Key", "Workflow Status", "Workflow Note",
                "Project", "Project ID", "Mapping Sheet", "File ID", "NCR Version",
                *fields,
            ]
            writer = csv.DictWriter(output, fieldnames=headers, extrasaction="ignore")
            writer.writeheader()
            for record in records:
                row = {
                    "Signal": record["signal"],
                    "Signal Key": record["signalKey"],
                    "Workflow Status": record["workflowStatus"],
                    "Workflow Note": record["workflowNote"],
                    "Project": record["project"]["name"],
                    "Project ID": record["project"]["id"],
                    "Mapping Sheet": record["file"]["name"],
                    "File ID": record["file"]["id"],
                    "NCR Version": record["file"]["ncrVersion"],
                    **record["values"],
                }
                writer.writerow(row)
            return (
                200,
                output.getvalue().encode("utf-8-sig"),
                "text/csv; charset=utf-8",
            )
        raise ValueError("format must be json or csv.")

    def create_comparison(self, body):
        comparison_id = str(body.get("id") or uuid.uuid4())
        name = str(body.get("name") or "Signal comparison").strip()
        created_at = str(body.get("createdAt") or now_iso())
        sources = body.get("sources") or []
        fields = body.get("fields") or []
        summary = body.get("summary") or {}
        source_ids = [str(source.get("id") or "") for source in sources if isinstance(source, dict)]
        if not isinstance(sources, list) or not isinstance(fields, list):
            raise ValueError("sources and fields must be arrays.")
        with database_connection() as connection:
            connection.execute(
                """
                INSERT INTO comparisons(
                    id, name, created_at, source_ids_json, sources_json, fields_json, summary_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    created_at = excluded.created_at,
                    source_ids_json = excluded.source_ids_json,
                    sources_json = excluded.sources_json,
                    fields_json = excluded.fields_json,
                    summary_json = excluded.summary_json
                """,
                (
                    comparison_id,
                    name,
                    created_at,
                    json_dump(source_ids),
                    json_dump(sources),
                    json_dump(fields),
                    json_dump(summary),
                ),
            )
        return {"id": comparison_id, "createdAt": created_at}

    def save_comparison_results(self, comparison_id, body):
        rows = body.get("rows")
        if not isinstance(rows, list):
            raise ValueError("rows must be an array.")
        values = []
        for row in rows:
            if not isinstance(row, dict) or not row.get("signal"):
                raise ValueError("Each comparison row must have a signal name.")
            signal = str(row["signal"])
            statuses = row.get("statuses") or []
            if row.get("differentFields"):
                status = "Different"
            elif "Missing" in statuses:
                status = "Missing"
            else:
                status = "Match"
            values.append(
                (comparison_id, normalize(signal), signal, status, json_dump(row))
            )
        with database_connection() as connection:
            if not connection.execute(
                "SELECT 1 FROM comparisons WHERE id = ?", (comparison_id,)
            ).fetchone():
                raise LookupError("Comparison not found")
            connection.executemany(
                """
                INSERT INTO comparison_results(
                    comparison_id, signal_key, signal, status, payload_json
                ) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(comparison_id, signal_key) DO UPDATE SET
                    signal = excluded.signal,
                    status = excluded.status,
                    payload_json = excluded.payload_json
                """,
                values,
            )
        return {"saved": len(values)}

    def get_comparison(self, comparison_id):
        with database_connection() as connection:
            comparison = connection.execute(
                "SELECT * FROM comparisons WHERE id = ?", (comparison_id,)
            ).fetchone()
            if not comparison:
                raise LookupError("Comparison not found")
            return {
                "id": comparison["id"],
                "name": comparison["name"],
                "createdAt": comparison["created_at"],
                "sources": json.loads(comparison["sources_json"]),
                "fields": json.loads(comparison["fields_json"]),
                "summary": json.loads(comparison["summary_json"]),
                "signalCount": connection.execute(
                    "SELECT COUNT(*) FROM comparison_results WHERE comparison_id = ?",
                    (comparison_id,),
                ).fetchone()[0],
            }

    def list_comparison_signals(self, comparison_id, query):
        limit, offset = page_parameters(query)
        status = query.get("status", [""])[0].strip()
        term = normalize(query.get("query", [""])[0])
        clauses = ["comparison_id = ?"]
        params = [comparison_id]
        if status:
            if status not in ("Match", "Different", "Missing"):
                raise ValueError("status must be Match, Different, or Missing.")
            clauses.append("status = ?")
            params.append(status)
        if term:
            clauses.append("instr(lower(signal), ?) > 0")
            params.append(term)
        where = " AND ".join(clauses)
        with database_connection() as connection:
            if not connection.execute(
                "SELECT 1 FROM comparisons WHERE id = ?", (comparison_id,)
            ).fetchone():
                raise LookupError("Comparison not found")
            total = connection.execute(
                "SELECT COUNT(*) FROM comparison_results WHERE %s" % where, params
            ).fetchone()[0]
            rows = connection.execute(
                "SELECT signal, signal_key, status, payload_json FROM comparison_results "
                "WHERE %s ORDER BY signal COLLATE NOCASE LIMIT ? OFFSET ?" % where,
                params + [limit, offset],
            ).fetchall()
        return {
            "items": [
                {
                    "signal": row["signal"],
                    "signalKey": row["signal_key"],
                    "comparisonStatus": row["status"],
                    "result": json.loads(row["payload_json"]),
                }
                for row in rows
            ],
            "total": total,
            "limit": limit,
            "offset": offset,
        }


def main():
    auth_configuration()
    initialize_database()
    server = ThreadingHTTPServer((HOST, PORT), PCMRequestHandler)
    print("PCM signal backend listening at http://%s:%s/" % (HOST, PORT))
    print("SQLite database: %s" % DATABASE.resolve())
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping PCM signal backend.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
