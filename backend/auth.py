import os
from functools import lru_cache

import jwt


ROLE_ORDER = {"Viewer": 0, "Editor": 1, "Admin": 2}


def auth_configuration():
    production = (
        os.environ.get("PCM_ENVIRONMENT", "").casefold() == "production"
        or bool(os.environ.get("WEBSITE_SITE_NAME"))
    )
    enabled = os.environ.get("PCM_AUTH_ENABLED", "true" if production else "false").casefold() in (
        "true",
        "1",
        "yes",
    )
    if production and not enabled:
        raise RuntimeError("Authentication must be enabled in production.")
    tenant_id = os.environ.get("PCM_TENANT_ID", "").strip()
    api_client_id = os.environ.get("PCM_API_CLIENT_ID", "").strip()
    spa_client_id = os.environ.get("PCM_SPA_CLIENT_ID", "").strip()
    if enabled and not all((tenant_id, api_client_id, spa_client_id)):
        raise RuntimeError(
            "Authentication requires PCM_TENANT_ID, PCM_API_CLIENT_ID, and PCM_SPA_CLIENT_ID."
        )
    return {
        "enabled": enabled,
        "production": production,
        "tenant_id": tenant_id,
        "api_client_id": api_client_id,
        "spa_client_id": spa_client_id,
        "audience": os.environ.get("PCM_API_AUDIENCE", api_client_id).strip(),
        "issuer": "https://login.microsoftonline.com/%s/v2.0" % tenant_id,
        "scope": os.environ.get(
            "PCM_API_SCOPE", "api://%s/access_as_user" % api_client_id
        ).strip(),
    }


@lru_cache(maxsize=8)
def jwks_client(tenant_id):
    return jwt.PyJWKClient(
        "https://login.microsoftonline.com/%s/discovery/v2.0/keys" % tenant_id,
        cache_keys=True,
        timeout=5,
    )


def verify_bearer_token(authorization, configuration):
    if not authorization or not authorization.startswith("Bearer "):
        raise ValueError("A bearer access token is required.")
    token = authorization[7:].strip()
    if not token:
        raise ValueError("A bearer access token is required.")
    signing_key = jwks_client(configuration["tenant_id"]).get_signing_key_from_jwt(token)
    claims = jwt.decode(
        token,
        signing_key.key,
        algorithms=["RS256"],
        audience=configuration["audience"],
        issuer=configuration["issuer"],
        options={"require": ["exp", "iat", "iss", "aud", "tid"]},
    )
    if claims.get("tid") != configuration["tenant_id"]:
        raise ValueError("Token tenant does not match the configured tenant.")
    return claims


def required_role(method, path):
    if method == "GET" and path == "/api/v1/health":
        return None
    if method == "GET":
        return "Viewer"
    return "Editor"


def authorize_claims(claims, required):
    if required is None:
        return
    roles = claims.get("roles", [])
    if isinstance(roles, str):
        roles = [roles]
    if not isinstance(roles, list):
        roles = []
    assigned = [role for role in roles if role in ROLE_ORDER]
    if not assigned:
        raise PermissionError("An assigned Signal Compare app role is required.")
    if max(ROLE_ORDER[role] for role in assigned) < ROLE_ORDER[required]:
        raise PermissionError("Your Signal Compare role does not allow this action.")
