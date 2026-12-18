"""Rate limits of The Cauldron (#10).

Counters live in the shared cache (arcano's ``DatabaseCache``, arcano#200), so
both gunicorn workers count together. Client IPs follow DRF's ``NUM_PROXIES``
(= ``TRUSTED_PROXY_COUNT``), the same rule as arcano's login lockout.

Rates are in ``RATES`` below; a key in arcano's
``REST_FRAMEWORK["DEFAULT_THROTTLE_RATES"]`` overrides it. The defaults live
here so a deploy of this app never depends on a settings change landing first
(DRF raises on a scope with no rate).

- ``cauldron_user`` — every Cauldron API call, per user (per IP when signed
  out): ``CauldronThrottled`` on each API view.
- ``cauldron_write`` — the heavy writes, per user: Trial submit, retake,
  session create/log/sets, exercise block/unblock. A view opts in with
  ``write_throttled = True`` (any unsafe method) or ``write_throttled_actions``
  (viewset action names).
- ``cauldron_mcp`` — MCP tool calls per user (``mcp_allow``).
- ``cauldron_oauth_register`` — per IP on Dynamic Client Registration;
  ``cauldron_oauth_token`` — per OAuth client + IP on the token endpoint
  (``oauth_limited``, ``client_and_ip``).

Every refusal is a ``rate_limited`` security event (``security.py``).
"""

import base64
import hashlib
import math
from functools import wraps
from urllib.parse import unquote

from django.conf import settings
from django.http import JsonResponse
from django.utils.translation import gettext as _
from rest_framework.permissions import SAFE_METHODS
from rest_framework.throttling import BaseThrottle, SimpleRateThrottle, UserRateThrottle

from the_cauldron import security

RATES = {
    "cauldron_user": "120/min",
    "cauldron_write": "30/min",
    "cauldron_mcp": "60/min",
    "cauldron_oauth_register": "10/hour",
    "cauldron_oauth_token": "30/min",
}


class _CauldronRate:
    """Rate from settings when set there, else ``RATES``; a refusal is logged."""

    surface = "api"

    def get_rate(self):
        configured = getattr(settings, "REST_FRAMEWORK", {}).get("DEFAULT_THROTTLE_RATES", {})
        return configured.get(self.scope) or RATES[self.scope]

    def allow_request(self, request, view):
        allowed = super().allow_request(request, view)
        if not allowed:
            security.rate_limited(self.surface, self.scope, getattr(request, "user", None))
        return allowed


class CauldronUserThrottle(_CauldronRate, UserRateThrottle):
    scope = "cauldron_user"


class CauldronWriteThrottle(_CauldronRate, SimpleRateThrottle):
    scope = "cauldron_write"

    def get_cache_key(self, request, view):
        if request.method in SAFE_METHODS or not request.user.is_authenticated:
            return None
        if not (getattr(view, "write_throttled", False)
                or getattr(view, "action", None) in getattr(view, "write_throttled_actions", ())):
            return None
        return self.cache_format % {"scope": self.scope, "ident": request.user.pk}


class CauldronThrottled:
    """Mixin for every Cauldron API view (``tests/test_throttling.py`` checks
    each one under ``/cauldron/api/`` has it)."""

    throttle_classes = [CauldronUserThrottle, CauldronWriteThrottle]


def retry_after(throttle):
    wait = throttle.wait()
    return max(1, math.ceil(wait)) if wait is not None else 1


class _KeyedThrottle(_CauldronRate, SimpleRateThrottle):
    """A throttle outside a DRF view: the key is given, not read off a view."""

    def __init__(self, scope, surface, ident):
        self.scope = scope
        self.surface = surface
        self.ident = ident
        super().__init__()

    def get_cache_key(self, request, view):
        return self.cache_format % {"scope": self.scope, "ident": self.ident}


def mcp_allow(user):
    """``None`` when ``user`` may call another MCP tool, else the seconds to
    wait. Counted per user across every token and assistant."""

    class _Request:  # what allow_request / the security event read
        pass

    request = _Request()
    request.user = user
    throttle = _KeyedThrottle("cauldron_mcp", "mcp", user.pk)
    if throttle.allow_request(request, None):
        return None
    return retry_after(throttle)


def client_and_ip(request):
    """Token-endpoint key: the OAuth client plus the IP, so each app gets its own
    bucket — claude.ai fetches every user's tokens from a few shared server IPs,
    and one client's traffic must not lock out another's. The client id comes
    from the form or HTTP Basic auth and is hashed (it is caller-supplied)."""
    client_id = request.POST.get("client_id", "")
    auth = request.META.get("HTTP_AUTHORIZATION", "")
    if not client_id and auth.lower().startswith("basic "):
        try:
            client_id = unquote(base64.b64decode(auth[6:].strip()).decode("utf-8").split(":", 1)[0])
        except (ValueError, UnicodeDecodeError):
            client_id = ""
    digest = hashlib.sha256(client_id.encode("utf-8")).hexdigest()[:16]
    return f"{digest}:{BaseThrottle().get_ident(request)}"


def client_ip(request):
    return BaseThrottle().get_ident(request)


def oauth_limited(scope, surface, key=client_ip):
    """Decorator for a Django view method (``self, request, …``): per ``key``
    (default the client IP; DRF's ``get_ident`` only reads ``request.META``, so
    a plain Django request works), over the limit → 429 with ``Retry-After`` and an RFC 6749-style JSON
    body."""

    def decorate(method):
        @wraps(method)
        def wrapper(self, request, *args, **kwargs):
            throttle = _KeyedThrottle(scope, surface, key(request))
            if not throttle.allow_request(request, None):
                wait = retry_after(throttle)
                response = JsonResponse({
                    "error": "rate_limited",
                    "error_description": _("Too many requests. Try again in %(seconds)s seconds.")
                    % {"seconds": wait},
                }, status=429)
                response["Retry-After"] = str(wait)
                response["Cache-Control"] = "no-store"
                return response
            return method(self, request, *args, **kwargs)

        return wrapper

    return decorate
