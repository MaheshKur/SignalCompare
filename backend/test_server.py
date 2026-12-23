import json
import tempfile
import threading
import unittest
from unittest.mock import patch
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import jwt

import server


class SignalAPIIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.original_database = server.DATABASE
        server.DATABASE = Path(self.temporary_directory.name) / "test-signals.db"
        server.initialize_database()
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.PCMRequestHandler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = "http://127.0.0.1:%s" % self.httpd.server_address[1]

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=3)
        server.DATABASE = self.original_database
        self.temporary_directory.cleanup()

    def request_json(self, path, payload=None, method=None, headers=None):
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        request_headers = dict(headers or {})
        if data is not None:
            request_headers["Content-Type"] = "application/json"
        request = Request(
            self.base_url + path,
            data=data,
            method=method or ("POST" if data is not None else "GET"),
            headers=request_headers,
        )
        with urlopen(request) as response:
            return response.status, json.loads(response.read().decode("utf-8"))

    def create_import(self):
        project_id = "project-1"
        file_id = "file-1"
        self.request_json(
            "/api/v1/projects/" + project_id,
            {"id": project_id, "name": "Alpha", "createdAt": "2026-01-01"},
            "PUT",
        )
        self.request_json(
            "/api/v1/files/" + file_id,
            {
                "id": file_id,
                "projectId": project_id,
                "name": "mapping.xlsx",
                "size": 500,
                "lastModified": 1,
                "importedAt": "2026-01-01",
                "ncrVersion": "NCR-1",
                "headers": ["NetworkSignalName", "Parameter", "OFFSET1", "ClusterName"],
                "signalHeader": "NetworkSignalName",
                "rowCount": 2,
                "sheetName": "PCM",
            },
            "PUT",
        )
        self.request_json(
            "/api/v1/files/" + file_id + "/records",
            {
                "offset": 0,
                "replace": True,
                "records": [
                    {
                        "signal": "SIG-A",
                        "values": {
                            "NetworkSignalName": "SIG-A",
                            "Parameter": "pressure sensor",
                            "OFFSET1": "12",
                            "ClusterName": "C1",
                        },
                    },
                    {
                        "signal": "SIG-B",
                        "values": {
                            "NetworkSignalName": "SIG-B",
                            "Parameter": "pressure valve",
                            "OFFSET1": "14",
                            "ClusterName": "C2",
                        },
                    },
                ],
            },
        )
        return project_id, file_id

    def test_import_search_workflow_export_and_pagination(self):
        project_id, file_id = self.create_import()
        _, files = self.request_json("/api/v1/files?project_id=" + project_id)
        self.assertEqual(files[0]["rowCount"], 2)
        self.assertNotIn("records", files[0])

        _, result = self.request_json(
            "/api/v1/signals/search",
            {
                "query": "pressure",
                "column": "Parameter",
                "projectIds": [project_id],
                "fileIds": [file_id],
                "limit": 1,
                "offset": 0,
            },
        )
        self.assertEqual(result["total"], 2)
        self.assertEqual(len(result["rows"]), 1)
        self.assertEqual(result["rows"][0]["records"][0]["signalKey"], "sig-a")

        self.request_json(
            "/api/v1/signals/workflow-status",
            {"signal": "SIG-A", "status": "Reviewed", "note": "Validated"},
        )
        _, signal_page = self.request_json(
            "/api/v1/signals?workflow_status=Reviewed&query=SIG-A"
        )
        self.assertEqual(signal_page["total"], 1)
        self.assertEqual(signal_page["items"][0]["workflowStatus"], "Reviewed")

        _, exported = self.request_json(
            "/api/v1/signals/export",
            {"signalKeys": ["sig-a"], "format": "json"},
        )
        self.assertEqual(exported["signals"][0]["workflowStatus"], "Reviewed")

        comparison_id = "compare-1"
        self.request_json(
            "/api/v1/comparisons",
            {
                "id": comparison_id,
                "sources": [],
                "fields": ["NetworkSignalName"],
                "summary": {"rowCount": 1},
            },
        )
        self.request_json(
            "/api/v1/comparisons/" + comparison_id,
            {
                "rows": [
                    {
                        "signal": "SIG-A",
                        "statuses": ["Different"],
                        "differentFields": ["OFFSET1"],
                    }
                ]
            },
        )
        _, comparison_page = self.request_json(
            "/api/v1/comparisons/" + comparison_id + "/signals?status=Different"
        )
        self.assertEqual(comparison_page["total"], 1)

    def test_duplicate_names_are_rejected(self):
        self.request_json(
            "/api/v1/projects/project-1",
            {"id": "project-1", "name": "Alpha"},
            "PUT",
        )
        with self.assertRaises(HTTPError) as error:
            self.request_json(
                "/api/v1/projects/project-2",
                {"id": "project-2", "name": "alpha"},
                "PUT",
            )
        self.assertEqual(error.exception.code, 409)

    def test_authentication_and_role_guards(self):
        auth_environment = {
            "PCM_AUTH_ENABLED": "true",
            "PCM_TENANT_ID": "tenant-1",
            "PCM_API_CLIENT_ID": "api-1",
            "PCM_SPA_CLIENT_ID": "spa-1",
        }
        with patch.dict("os.environ", auth_environment, clear=False):
            with self.assertRaises(HTTPError) as missing_token:
                self.request_json("/api/v1/projects")
            self.assertEqual(missing_token.exception.code, 401)

            with patch.object(
                server,
                "verify_bearer_token",
                side_effect=jwt.PyJWKClientConnectionError("JWKS unavailable"),
            ):
                with self.assertRaises(HTTPError) as identity_provider_unavailable:
                    self.request_json(
                        "/api/v1/projects",
                        headers={"Authorization": "Bearer valid"},
                    )
                self.assertEqual(identity_provider_unavailable.exception.code, 503)

            with patch.object(server, "verify_bearer_token", return_value={"roles": ["Viewer"]}):
                _, projects = self.request_json(
                    "/api/v1/projects", headers={"Authorization": "Bearer valid"}
                )
                self.assertEqual(projects, [])
                with self.assertRaises(HTTPError) as viewer_write:
                    self.request_json(
                        "/api/v1/signals/workflow-status",
                        {"signal": "SIG-A", "status": "Reviewed"},
                        headers={"Authorization": "Bearer valid"},
                    )
                self.assertEqual(viewer_write.exception.code, 403)
                with self.assertRaises(HTTPError) as viewer_export:
                    self.request_json(
                        "/api/v1/signals/export",
                        {"signalKeys": ["SIG-A"], "format": "json"},
                        headers={"Authorization": "Bearer valid"},
                    )
                self.assertEqual(viewer_export.exception.code, 403)

            with patch.object(server, "verify_bearer_token", return_value={"roles": ["Editor"]}):
                _, result = self.request_json(
                    "/api/v1/signals/workflow-status",
                    {"signal": "SIG-A", "status": "Reviewed"},
                    headers={"Authorization": "Bearer valid"},
                )
                self.assertEqual(result["status"], "Reviewed")

    def test_health_is_public_and_does_not_expose_counts(self):
        _, health = self.request_json("/api/v1/health")
        self.assertEqual(health, {"status": "ok"})


if __name__ == "__main__":
    unittest.main()
