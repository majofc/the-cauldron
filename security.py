"""Security events of The Cauldron (#10): one log line, one Sentry event and
one PostHog event each, never with personal data.

- ``rate_limited`` — ``surface`` (api / mcp / oauth_register / oauth_token)
  and ``scope`` (the throttle's rate name).
- ``oauth_client_registered`` — only our internal id of the new client: no
  client name or redirect URIs (they are self-declared text).
- ``oauth_token_failed`` — ``grant_type`` and ``error``, both folded to a
  known enum.

Never emails, usernames, IPs, client names or tool arguments. The logger is
``the_cauldron.security`` at WARNING; Sentry's logging integration only turns
ERROR into events, so the event is sent with ``capture_message`` (a no-op
without ``SENTRY_DSN``).
"""

import logging

import posthog

logger = logging.getLogger("the_cauldron.security")

SURFACES = {"api", "mcp", "oauth_register", "oauth_token"}
GRANT_TYPES = {"authorization_code", "refresh_token", "client_credentials", "password"}
# RFC 6749 §5.2 error codes; anything else is reported as "other".
TOKEN_ERRORS = {"invalid_request", "invalid_client", "invalid_grant", "unauthorized_client",
                "unsupported_grant_type", "invalid_scope"}


def _sentry(message, tags):
    try:
        import sentry_sdk
    except ImportError:  # pragma: no cover - sentry_sdk ships with arcano
        return
    with sentry_sdk.new_scope() as scope:
        for key, value in tags.items():
            scope.set_tag(key, value)
        # Django's integration attaches the request (body included) to every
        # event; on the token endpoint that holds secrets, elsewhere tool
        # arguments and health data. These events carry only their tags.
        scope.add_event_processor(_without_request)
        sentry_sdk.capture_message(message, level="warning")


def _without_request(event, hint):
    for key in ("request", "user", "extra", "breadcrumbs"):
        event.pop(key, None)
    return event


def _emit(event, properties, distinct_id=None):
    logger.warning("%s %s", event, " ".join(f"{k}={v}" for k, v in properties.items()))
    _sentry(f"cauldron.{event}", properties)
    kwargs = {"properties": properties}
    if distinct_id is not None:
        kwargs["distinct_id"] = str(distinct_id)
    posthog.capture(event, **kwargs)


def rate_limited(surface, scope, user=None):
    """A request was refused by a throttle. ``user`` only supplies the internal
    id PostHog groups events by."""
    surface = surface if surface in SURFACES else "api"
    user_id = user.pk if user is not None and getattr(user, "is_authenticated", False) else None
    _emit("rate_limited", {"surface": surface, "scope": str(scope)}, distinct_id=user_id)


def oauth_client_registered(application_id):
    _emit("oauth_client_registered", {"client": int(application_id)})


def oauth_token_failed(grant_type, error):
    _emit("oauth_token_failed", {
        "grant_type": grant_type if grant_type in GRANT_TYPES else "other",
        "error": error if error in TOKEN_ERRORS else "other",
    })
