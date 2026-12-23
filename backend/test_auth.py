import time
import os
import unittest
from unittest.mock import patch

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

import auth


class TokenVerificationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.public_key = cls.private_key.public_key()
        cls.configuration = {
            "tenant_id": "tenant-1",
            "audience": "api-1",
            "issuer": "https://login.microsoftonline.com/tenant-1/v2.0",
        }

    def encode(self, **overrides):
        claims = {
            "iss": self.configuration["issuer"],
            "aud": self.configuration["audience"],
            "tid": self.configuration["tenant_id"],
            "iat": int(time.time()),
            "exp": int(time.time()) + 300,
            "roles": ["Viewer"],
        }
        claims.update(overrides)
        return jwt.encode(claims, self.private_key, algorithm="RS256")

    def verify_with_key(self, token):
        key = type("SigningKey", (), {"key": self.public_key})()
        with patch.object(auth, "jwks_client") as get_jwks:
            get_jwks.return_value.get_signing_key_from_jwt.return_value = key
            return auth.verify_bearer_token("Bearer " + token, self.configuration)

    def test_verifies_signature_issuer_audience_expiry_and_tenant(self):
        self.assertEqual(self.verify_with_key(self.encode())["tid"], "tenant-1")
        for invalid in (
            self.encode(aud="other-api"),
            self.encode(iss="https://attacker.invalid/"),
            self.encode(tid="other-tenant"),
            self.encode(exp=int(time.time()) - 1),
        ):
            with self.subTest(token=invalid[:12]), self.assertRaises(
                (jwt.InvalidTokenError, ValueError)
            ):
                self.verify_with_key(invalid)

    def test_rejects_modified_signature(self):
        token = self.encode()
        header, payload, _signature = token.split(".")
        tampered = jwt.utils.base64url_encode(b"invalid").decode("ascii").rstrip("=")
        with self.assertRaises(jwt.InvalidSignatureError):
            self.verify_with_key(".".join((header, payload, tampered)))

    def test_viewers_cannot_export_or_write_and_unassigned_roles_are_denied(self):
        with self.assertRaises(PermissionError):
            auth.authorize_claims({"roles": ["Viewer"]}, "Editor")
        with self.assertRaises(PermissionError):
            auth.authorize_claims({}, "Viewer")
        with self.assertRaises(PermissionError):
            auth.authorize_claims({"roles": None}, "Viewer")
        auth.authorize_claims({"roles": ["Admin"]}, "Editor")

    def test_production_cannot_disable_or_omit_auth_configuration(self):
        with patch.dict(
            os.environ,
            {"PCM_ENVIRONMENT": "production", "PCM_AUTH_ENABLED": "false"},
            clear=True,
        ):
            with self.assertRaises(RuntimeError):
                auth.auth_configuration()
        with patch.dict(
            os.environ,
            {"PCM_ENVIRONMENT": "production", "PCM_AUTH_ENABLED": "true"},
            clear=True,
        ):
            with self.assertRaises(RuntimeError):
                auth.auth_configuration()


if __name__ == "__main__":
    unittest.main()
