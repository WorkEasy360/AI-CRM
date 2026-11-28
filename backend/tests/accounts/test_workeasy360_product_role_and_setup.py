"""Connector 0.4.0 and Workeasy360's default product role (platform ADR-074 and ADR-078).

- ``product_role`` in the ID token chooses the role of a person who JOINS an organization through Workeasy360.
  It never makes anyone owner, never changes an existing membership, and an absent or unusable claim means
  ``WORKEASY360_DEFAULT_ROLE`` as before.
- ``/.well-known/workeasy360-sso`` publishes what Super Admin's automatic sign-in setup checks: public facts
  and the public key only, plus a proof of key possession for a challenge.
"""

from __future__ import annotations

from urllib.parse import parse_qs, urlsplit

import jwt
import pytest
from rest_framework.test import APIClient

from apps.accounts.models import Membership, Organization, User
from apps.accounts.workeasy360 import provisioning
from apps.accounts.workeasy360.connector_settings import launch_url
from apps.audit.models import AuditEvent
from apps.core.tenancy.context import system_context, tenant_context
from tests.accounts import workeasy360_fake as fake

pytestmark = [pytest.mark.django_db, pytest.mark.security]

W360_ORG = "7d0c7a52-9f43-4f0e-8a3b-1d2e3f4a5b6c"
START = "/api/auth/workeasy360/start"
CALLBACK = "/api/auth/callback/workeasy360"
WELL_KNOWN = "/.well-known/workeasy360-sso"
CHALLENGE = "c" * 43


@pytest.fixture
def provider(settings):
    return fake.configure(settings, fake.FakeProvider())


def _sign_in(client, provider, **claims):
    resp = client.get(START)
    assert resp.status_code == 302, resp.content
    code, state = provider.authorize(resp["Location"], **claims)
    return client.get(CALLBACK, {"code": code, "state": state})


def _error_of(resp) -> str | None:
    assert resp.status_code == 302
    location = resp["Location"]
    if not location.startswith("/login?"):
        return None
    return parse_qs(urlsplit(location).query)["sso_error"][0]


def _org() -> Organization:
    with system_context("test.lookup"):
        return Organization.objects.get(workeasy360_organization_id=W360_ORG)


def _role_of(email: str) -> str:
    user = User.objects.get(email=email)
    with tenant_context(_org().pk, reason="test.lookup"):
        return Membership.objects.select_related("role").get(user=user).role.key


def _join(provider, product_role=None, *, sub="w360-user-2", email="grace@example.com"):
    """Ada creates the organization (owner); then another person joins with ``product_role``."""
    if not User.objects.filter(email="ada@example.com").exists():
        assert _error_of(_sign_in(APIClient(), provider)) is None
    resp = _sign_in(APIClient(), provider, sub=sub, email=email, name="Grace Hopper", product_role=product_role)
    assert _error_of(resp) is None
    return _role_of(email)


# ----------------------------------------------------------------------------- reading the claim


def _claims(**overrides):
    base = {
        "sub": "w360-user-9",
        "organization_id": W360_ORG,
        "product_code": "easy_crm",
        "email": "x@example.com",
        "email_verified": True,
    }
    base.update(overrides)
    return {k: v for k, v in base.items() if v is not None}


@pytest.mark.parametrize(
    ("claim", "expected"),
    [
        ("admin", ("admin", provisioning.ROLE_FROM_POLICY)),
        ("manager", ("sales_manager", provisioning.ROLE_FROM_POLICY)),
        ("member", ("sales_rep", provisioning.ROLE_FROM_POLICY)),
        ("viewer", ("viewer", provisioning.ROLE_FROM_POLICY)),
        # Super Admin may name Easy CRM's own roles in its policy.
        ("sales_rep", ("sales_rep", provisioning.ROLE_FROM_POLICY)),
        ("sales_manager", ("sales_manager", provisioning.ROLE_FROM_POLICY)),
        # Never owner, never something Easy CRM does not have, never a malformed value: the default.
        ("owner", ("sales_rep", provisioning.ROLE_FROM_DEFAULT)),
        ("super_admin", ("sales_rep", provisioning.ROLE_FROM_DEFAULT)),
        ("billing", ("sales_rep", provisioning.ROLE_FROM_DEFAULT)),
        ("Admin", ("sales_rep", provisioning.ROLE_FROM_DEFAULT)),
        ("a" * 40, ("sales_rep", provisioning.ROLE_FROM_DEFAULT)),
        (["admin"], ("sales_rep", provisioning.ROLE_FROM_DEFAULT)),
        (None, ("sales_rep", provisioning.ROLE_FROM_DEFAULT)),
    ],
)
def test_the_product_role_claim_maps_to_an_assignable_keel_role_or_the_default(settings, claim, expected):
    settings.WORKEASY360_PRODUCT_CODE = "easy_crm"
    assert provisioning.role_for_sign_in(provisioning.read_claims(_claims(product_role=claim))) == expected


def test_an_unusable_claim_follows_the_configured_default_role(settings):
    settings.WORKEASY360_DEFAULT_ROLE = "viewer"
    signin = provisioning.read_claims(_claims(product_role="owner"))
    assert provisioning.role_for_sign_in(signin) == ("viewer", provisioning.ROLE_FROM_DEFAULT)


def test_an_odd_claim_never_refuses_the_sign_in(settings):
    assert provisioning.read_claims(_claims(product_role={"role": "admin"})).product_role == ""


# ----------------------------------------------------------------------------- the sign-in


def test_a_person_who_joins_gets_the_role_workeasy360_names(provider):
    assert _join(provider, "admin") == "admin"
    with system_context("test.audit"):
        joined = AuditEvent.objects.filter(action="members.joined", metadata__source="workeasy360").get()
    assert joined.metadata["role"] == "admin"
    assert joined.metadata["role_source"] == provisioning.ROLE_FROM_POLICY
    assert joined.metadata["product_role"] == "admin"


def test_a_person_who_joins_without_the_claim_gets_the_default_role_as_before(provider):
    assert _join(provider, None) == "sales_rep"
    with system_context("test.audit"):
        joined = AuditEvent.objects.filter(action="members.joined", metadata__source="workeasy360").get()
    assert joined.metadata["role_source"] == provisioning.ROLE_FROM_DEFAULT


def test_the_claim_never_makes_a_joining_person_owner(provider):
    assert _join(provider, "owner") == "sales_rep"


def test_the_person_who_creates_the_organization_stays_owner_whatever_the_claim(provider):
    assert _error_of(_sign_in(APIClient(), provider, product_role="viewer")) is None
    assert _role_of("ada@example.com") == "owner"


def test_a_later_sign_in_never_changes_an_existing_role(provider):
    assert _join(provider, "viewer") == "viewer"
    resp = _sign_in(APIClient(), provider, sub="w360-user-2", email="grace@example.com", product_role="admin")
    assert _error_of(resp) is None
    assert _role_of("grace@example.com") == "viewer"


def test_a_role_a_keel_admin_changed_survives_the_next_sign_in(provider):
    assert _join(provider, "member") == "sales_rep"
    from apps.authz.models import Role

    grace = User.objects.get(email="grace@example.com")
    with tenant_context(_org().pk, reason="test.promote"):
        Membership.objects.filter(user=grace).update(
            role=Role.objects.get(key="sales_manager", is_system=True, organization__isnull=True)
        )
    resp = _sign_in(APIClient(), provider, sub="w360-user-2", email="grace@example.com", product_role="viewer")
    assert _error_of(resp) is None
    assert _role_of("grace@example.com") == "sales_manager"


def test_the_claim_never_makes_anyone_staff(provider):
    _join(provider, "admin")
    grace = User.objects.get(email="grace@example.com")
    assert not grace.is_staff and not grace.is_superuser


# ----------------------------------------------------------------------------- the launch URL


def test_the_launch_url_defaults_to_the_redirect_uris_origin():
    assert launch_url("", "https://crm.workeasy360.com/api/auth/callback/workeasy360") == "https://crm.workeasy360.com/"
    assert launch_url("https://crm.workeasy360.com/open", "https://crm.workeasy360.com/x") == (
        "https://crm.workeasy360.com/open"
    )
    assert launch_url("", "") == ""


# ----------------------------------------------------------------------------- /.well-known/workeasy360-sso


def _document(client=None, **query):
    resp = (client or APIClient()).get(WELL_KNOWN, query)
    return resp, (resp.json() if resp.headers.get("Content-Type", "").startswith("application/json") else None)


def test_the_compatibility_document_names_this_product_and_its_addresses(provider):
    resp, body = _document()
    assert resp.status_code == 200
    assert "no-store" in resp["Cache-Control"]
    assert body["schema"] == "workeasy360-sso/1"
    assert body["product_code"] == "easy_crm"
    assert body["client_id"] == fake.CLIENT_ID
    assert body["issuer"] == fake.ISSUER
    assert body["connector"]["name"] == "workeasy360-sso"
    assert body["connector"]["version"] == "0.4.0"
    assert body["token_endpoint_auth_method"] == "private_key_jwt"
    assert body["redirect_uris"] == [fake.REDIRECT_URI]
    assert body["launch_url"] == "https://testserver/"
    assert body["backchannel_logout_uri"] == "https://testserver/api/auth/workeasy360/backchannel-logout"
    assert "proof" not in body


def test_the_compatibility_document_publishes_only_the_public_key(provider):
    _resp, body = _document()
    (key,) = body["jwks"]["keys"]
    assert key["kid"] == fake.CLIENT_KID and key["use"] == "sig" and key["alg"] == "RS256"
    assert not {"d", "p", "q", "dp", "dq", "qi"} & set(key)
    assert "PRIVATE" not in str(body)


def test_a_challenge_gets_a_proof_signed_by_the_published_key(provider):
    _resp, body = _document(challenge=CHALLENGE)
    public = jwt.PyJWK(body["jwks"]["keys"][0]).key
    header = jwt.get_unverified_header(body["proof"])
    assert header["typ"] == "w360-sso-setup+jwt"
    claims = jwt.decode(body["proof"], public, algorithms=["RS256"], audience=f"{fake.ISSUER}/sso-setup")
    assert claims["nonce"] == CHALLENGE
    assert claims["iss"] == claims["sub"] == fake.CLIENT_ID
    assert claims["product_code"] == "easy_crm"


def test_a_malformed_challenge_is_refused_and_nothing_is_signed(provider):
    resp, body = _document(challenge="short")
    assert resp.status_code == 400
    assert "proof" not in (body or {})


def test_the_document_needs_no_session_even_when_workeasy360_is_the_only_way_in(provider, settings):
    settings.WORKEASY360_SSO_ONLY = True
    resp, body = _document()
    assert resp.status_code == 200 and body["product_code"] == "easy_crm"


def test_the_document_can_be_switched_off(provider, settings):
    settings.WORKEASY360_COMPATIBILITY_DOCUMENT = False
    resp, _body = _document()
    assert resp.status_code == 404


def test_an_explicit_launch_url_is_published(provider, settings):
    settings.WORKEASY360_LAUNCH_URL = "https://testserver/start-here"
    _resp, body = _document()
    assert body["launch_url"] == "https://testserver/start-here"
