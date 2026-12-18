"""Rate limits and security events (#10): REST API, MCP tools, OAuth
registration and token endpoints."""

import base64
import json
from unittest import mock

import pytest
from django.core.cache import cache
from django.test import Client
from django.urls import URLPattern, URLResolver, get_resolver
from rest_framework.test import APIClient

from the_cauldron import security, throttles
from the_cauldron.tests.test_mcp_server import _call, _err, _ok, _register, _token, _user

PII = ("alice@example.com", "alice", "127.0.0.1", "Pocket Assistant", "localhost/callback")


@pytest.fixture
def alice(db):
    return _user("alice")


@pytest.fixture
def api(alice):
    client = APIClient()
    client.force_authenticate(alice)
    return client


@pytest.fixture
def rates(settings):
    """Lower a scope's rate for one test: ``rates(cauldron_user="3/min")``."""

    def set_rates(**overrides):
        rest = dict(settings.REST_FRAMEWORK)
        rest["DEFAULT_THROTTLE_RATES"] = {**rest.get("DEFAULT_THROTTLE_RATES", {}), **overrides}
        settings.REST_FRAMEWORK = rest

    return set_rates


@pytest.fixture
def events(monkeypatch):
    """Every PostHog and Sentry payload the security module sends."""
    sent = []
    monkeypatch.setattr(security.posthog, "capture",
                        lambda event, **kw: sent.append(("posthog", event, kw)))
    monkeypatch.setattr(security, "_sentry", lambda message, tags: sent.append(("sentry", message, tags)))
    return sent


def _assert_no_pii(events):
    blob = json.dumps(events, default=str)
    for value in PII:
        assert value not in blob, value


def _api_views():
    """Every view class routed under /cauldron/api/."""

    def walk(patterns, prefix=""):
        for p in patterns:
            route = prefix + str(p.pattern)
            if isinstance(p, URLResolver):
                yield from walk(p.url_patterns, route)
            elif isinstance(p, URLPattern) and route.lstrip("^").startswith("cauldron/api/"):
                cls = getattr(p.callback, "cls", None) or getattr(p.callback, "view_class", None)
                if cls is not None and not cls.__module__.startswith("rest_framework"):
                    yield route, cls  # DRF's own router root view is left out

    return list(walk(get_resolver().url_patterns))


class TestRates:
    def test_defaults_match_the_ticket(self):
        assert throttles.RATES == {
            "cauldron_user": "120/min", "cauldron_write": "30/min", "cauldron_mcp": "60/min",
            "cauldron_oauth_register": "10/hour", "cauldron_oauth_token": "30/min",
        }

    def test_settings_override_a_rate(self, rates):
        rates(cauldron_user="7/min")
        assert throttles.CauldronUserThrottle().get_rate() == "7/min"
        assert throttles.CauldronWriteThrottle().get_rate() == "30/min"

    def test_every_api_view_is_throttled(self):
        views = _api_views()
        assert len(views) > 30
        missing = [route for route, cls in views if throttles.CauldronUserThrottle not in cls.throttle_classes]
        assert missing == []


class TestApi:
    def test_user_rate_gives_429_with_retry_after(self, api, rates, events, alice):
        rates(cauldron_user="3/min")
        for _ in range(3):
            assert api.get("/cauldron/api/grimoire/tags/").status_code == 200
        r = api.get("/cauldron/api/grimoire/tags/")
        assert r.status_code == 429 and int(r["Retry-After"]) > 0
        assert ("posthog", "rate_limited", {"properties": {"surface": "api", "scope": "cauldron_user"},
                                             "distinct_id": str(alice.pk)}) in events
        assert any(e[0] == "sentry" and e[1] == "cauldron.rate_limited" for e in events)
        _assert_no_pii(events)

    def test_write_scope_counts_only_the_heavy_writes(self, api, rates):
        rates(cauldron_write="2/min")
        # Reads never count against cauldron_write.
        for _ in range(4):
            assert api.get("/cauldron/api/assessment/history/").status_code == 200
        codes = [api.post("/cauldron/api/assessment/retake/", {}, format="json").status_code for _ in range(3)]
        assert 429 not in codes[:2] and codes[2] == 429
        # Another write that isn't in the scope still goes through.
        assert api.post("/cauldron/api/assessment/reminder/dismiss/", {}, format="json").status_code != 429

    def test_counters_are_per_user(self, api, rates, db):
        rates(cauldron_user="1/min")
        assert api.get("/cauldron/api/grimoire/tags/").status_code == 200
        assert api.get("/cauldron/api/grimoire/tags/").status_code == 429
        other = APIClient()
        other.force_authenticate(_user("bob"))
        assert other.get("/cauldron/api/grimoire/tags/").status_code == 200


class TestMcp:
    def test_over_the_rate_is_a_readable_tool_error_then_usable_again(self, alice, rates, events):
        rates(cauldron_mcp="2/min")
        token = _token(alice)
        _ok(token, "get_goals")
        _ok(token, "get_goals")
        err = _err(token, "get_goals")
        assert err["code"] == "rate_limited" and err["retry_after"] > 0 and "seconds" in err["message"]
        assert ("posthog", "rate_limited", {"properties": {"surface": "mcp", "scope": "cauldron_mcp"},
                                             "distinct_id": str(alice.pk)}) in events
        _assert_no_pii(events)
        cache.clear()  # the window frees up
        _ok(token, "get_goals")

    def test_default_rate_is_sixty_per_minute(self, alice):
        token = _token(alice)
        with mock.patch.object(throttles.SimpleRateThrottle, "timer", return_value=1_000_000.0):
            for _ in range(60):
                assert _call(token, "get_goals")["isError"] is False
            assert _err(token, "get_goals")["code"] == "rate_limited"


class TestOAuth:
    def test_eleventh_registration_in_an_hour_is_refused(self, db, events):
        for _ in range(10):
            _register()
        r = Client().post("/cauldron/oauth/register/", data=json.dumps({
            "client_name": "Pocket Assistant", "redirect_uris": ["http://localhost/callback"],
            "token_endpoint_auth_method": "none",
        }), content_type="application/json")
        assert r.status_code == 429 and int(r["Retry-After"]) > 0
        assert r.json()["error"] == "rate_limited" and r.json()["error_description"]
        registered = [e for e in events if e[0] == "posthog" and e[1] == "oauth_client_registered"]
        assert len(registered) == 10 and set(registered[0][2]["properties"]) == {"client"}
        assert ("posthog", "rate_limited", {"properties": {"surface": "oauth_register",
                                                           "scope": "cauldron_oauth_register"}}) in events
        _assert_no_pii(events)

    def test_thirty_first_token_request_in_a_minute_is_refused(self, db, events):
        # Each refused grant is slow (client checks), so freeze the throttle clock:
        # all 31 requests land inside the same minute.
        with mock.patch.object(throttles.SimpleRateThrottle, "timer", return_value=1_000_000.0):
            codes = [Client().post("/cauldron/oauth/token/", {"grant_type": "authorization_code", "code": "nope",
                                                              "client_id": "nope"}).status_code for _ in range(31)]
        assert 429 not in codes[:30] and codes[30] == 429
        failed = [e for e in events if e[0] == "posthog" and e[1] == "oauth_token_failed"]
        assert len(failed) == 30
        assert failed[0][2]["properties"]["grant_type"] == "authorization_code"
        assert failed[0][2]["properties"]["error"] in security.TOKEN_ERRORS
        _assert_no_pii(events)

    def test_token_limit_is_per_client(self, db):
        with mock.patch.object(throttles.SimpleRateThrottle, "timer", return_value=1_000_000.0):
            for _ in range(30):
                Client().post("/cauldron/oauth/token/", {"grant_type": "refresh_token", "client_id": "app-a"})
            assert Client().post("/cauldron/oauth/token/", {"grant_type": "refresh_token",
                                                            "client_id": "app-a"}).status_code == 429
            # Another client from the same IP (claude.ai's shared egress) still gets through.
            assert Client().post("/cauldron/oauth/token/", {"grant_type": "refresh_token",
                                                            "client_id": "app-b"}).status_code != 429

    def test_basic_auth_client_id_is_the_key(self, rf):
        creds = base64.b64encode(b"app-a:secret").decode()
        basic = rf.post("/cauldron/oauth/token/", {}, HTTP_AUTHORIZATION=f"Basic {creds}")
        form = rf.post("/cauldron/oauth/token/", {"client_id": "app-a"})
        assert throttles.client_and_ip(basic) == throttles.client_and_ip(form)
        assert throttles.client_and_ip(rf.post("/x/", {"client_id": "app-b"})) != throttles.client_and_ip(form)

    def test_token_failure_folds_unknown_values(self, events):
        security.oauth_token_failed("alice@example.com", "<script>")
        assert events[-1] == ("posthog", "oauth_token_failed",
                              {"properties": {"grant_type": "other", "error": "other"}})


class TestSecurityLog:
    def test_logged_at_warning_on_the_security_logger(self, caplog, events):
        with caplog.at_level("WARNING", logger="the_cauldron.security"):
            security.rate_limited("api", "cauldron_user")
        assert [r.levelname for r in caplog.records if r.name == "the_cauldron.security"] == ["WARNING"]

    def test_sentry_event_carries_no_request_data(self):
        event = {"message": "cauldron.oauth_token_failed", "tags": {"error": "invalid_grant"},
                 "request": {"data": {"refresh_token": "secret", "client_secret": "s"}},
                 "user": {"ip_address": "127.0.0.1"}, "extra": {"x": 1}, "breadcrumbs": {"values": []}}
        out = security._without_request(event, {})
        assert set(out) == {"message", "tags"}
