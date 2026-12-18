"""OAuth 2.1 for The Cauldron's MCP server (#89).

django-oauth-toolkit does the protocol work (authorization code + S256 PKCE,
token rotation, Dynamic Client Registration, Client ID Metadata Documents,
RFC 8414 metadata); these views add what's ours:

- ``CauldronAuthorizationView`` — the consent screen in Cauldron styling,
  behind the Cauldron login and the legal gate. It names the place the code
  goes back to (the redirect host) and warns when that's only this computer,
  as the MCP authorization spec asks. Approving records an ``McpConnection``.
- The name "Claude" is reserved for Anthropic's own clients
  (``client_identity``): DCR refuses it (``GuardedRegistrationView`` /
  ``GuardedRegistrationManagementView``) and the consent screen blocks any
  other client using it (e.g. a look-alike CIMD document).
- ``CauldronResourceMetadataView`` — RFC 9728 protected resource metadata whose
  ``resource`` is exactly the MCP endpoint URL users paste into their assistant.
- ``McpConnectionsView`` / ``McpConnectionDetailView`` — the profile's list of
  connected assistants and "Disconnect", which revokes that client's tokens for
  the user at once (their next call gets a 401).
"""

import json
from urllib.parse import urlsplit

import posthog
from django.db import transaction
from django.http import JsonResponse
from django.middleware.csrf import get_token
from django.shortcuts import render
from django.shortcuts import get_object_or_404
from django.urls import reverse
from django.utils import timezone
from django.utils.decorators import method_decorator
from django.utils.translation import get_language
from oauth2_provider.models import (
    get_access_token_model,
    get_application_model,
    get_grant_model,
    get_refresh_token_model,
)
from oauth2_provider.views import AuthorizationView, TokenView
from oauth2_provider.views.dynamic_client_registration import (
    DynamicClientRegistrationManagementView,
    DynamicClientRegistrationView,
)
from oauth2_provider.views.metadata import OAuthProtectedResourceMetadataView
from rest_framework import serializers, status
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from the_cauldron import security, throttles
from the_cauldron.client_identity import name_allowed
from the_cauldron.models import McpConnection
from the_cauldron.views import cauldron_page
from the_cauldron.throttles import CauldronThrottled

LOOPBACK_HOSTS = ("localhost", "127.0.0.1", "::1")


def mcp_resource_url(request):
    """The MCP endpoint as users paste it — the token audience (RFC 8707)."""
    return request.build_absolute_uri(reverse("the_cauldron:mcp"))


@method_decorator(cauldron_page, name="dispatch")
class CauldronAuthorizationView(AuthorizationView):
    template_name = "the_cauldron/oauth_authorize.html"

    def _refused(self):
        return render(self.request, self.template_name, {"impersonation": True}, status=403)

    def _impersonator(self, client_id):
        app = get_application_model().objects.filter(client_id=client_id).first()
        return app is not None and not name_allowed(app.client_id, app.name)

    def get(self, request, *args, **kwargs):
        # An app already known is judged before DOT may auto-approve it; a CIMD
        # app fetched for the first time is judged in render_to_response.
        if self._impersonator(request.GET.get("client_id")):
            return self._refused()
        return super().get(request, *args, **kwargs)

    def post(self, request, *args, **kwargs):
        if self._impersonator(request.POST.get("client_id")):
            return self._refused()
        return super().post(request, *args, **kwargs)

    def render_to_response(self, context, **kwargs):
        app = context.get("application")
        if app is not None and not name_allowed(app.client_id, app.name):
            return self._refused()
        return super().render_to_response(context, **kwargs)

    def get_context_data(self, **kwargs):
        ctx = super().get_context_data(**kwargs)
        redirect_uri = ctx.get("redirect_uri") or (self.oauth2_data or {}).get("redirect_uri") or ""
        host = urlsplit(redirect_uri).hostname or ""
        ctx["redirect_host"] = host
        ctx["redirect_is_loopback"] = host in LOOPBACK_HOSTS
        ctx["can_write"] = "cauldron:write" in (ctx.get("scopes") or [])
        return ctx

    def form_valid(self, form):
        response = super().form_valid(form)
        if form.cleaned_data.get("allow") and response.status_code in (301, 302):
            self._remember(form.cleaned_data["client_id"])
        return response

    def _remember(self, client_id):
        app = get_application_model().objects.filter(client_id=client_id).first()
        if app is None:
            return
        client = McpConnection.client_for(app)
        conn, created = McpConnection.objects.update_or_create(
            user=self.request.user, application=app,
            defaults={"client": client, "language": (get_language() or "es")[:8]},
        )
        if created:
            posthog.capture("mcp_connected", properties={"client": client})


def _reserved_name_error(request):
    """``invalid_client_metadata`` when a registration body claims to be Claude."""
    try:
        data = json.loads(request.body or b"{}")
    except (ValueError, UnicodeDecodeError):
        return None  # DOT answers malformed JSON itself
    name = data.get("client_name", "") if isinstance(data, dict) else ""
    if isinstance(name, str) and not name_allowed("", name):
        return JsonResponse({
            "error": "invalid_client_metadata",
            "error_description": (
                "This client name is reserved: only Anthropic's own clients may present "
                "themselves as Claude or Anthropic. Choose another name."
            ),
        }, status=400)
    return None


def _response_json(response):
    try:
        data = json.loads(response.content or b"{}")
    except (ValueError, UnicodeDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


class GuardedRegistrationView(DynamicClientRegistrationView):
    """RFC 7591 registration, refusing names reserved for Anthropic's clients.
    Rate limited per IP (``cauldron_oauth_register``, #10); a registration is a
    security event carrying only our internal id of the client."""

    @throttles.oauth_limited("cauldron_oauth_register", "oauth_register")
    def post(self, request, *args, **kwargs):
        response = _reserved_name_error(request) or super().post(request, *args, **kwargs)
        if response.status_code == 201:
            client_id = _response_json(response).get("client_id")
            app = get_application_model().objects.filter(client_id=client_id).only("pk").first()
            if app is not None:
                security.oauth_client_registered(app.pk)
        return response


class CauldronTokenView(TokenView):
    """DOT's token endpoint, rate limited per OAuth client + IP
    (``cauldron_oauth_token``, #10).
    A refused grant is a security event with only its grant type and error code."""

    @throttles.oauth_limited("cauldron_oauth_token", "oauth_token", key=throttles.client_and_ip)
    def post(self, request, *args, **kwargs):
        response = super().post(request, *args, **kwargs)
        if response.status_code >= 400:
            security.oauth_token_failed(request.POST.get("grant_type", ""),
                                        _response_json(response).get("error", ""))
        return response


class GuardedRegistrationManagementView(DynamicClientRegistrationManagementView):
    """RFC 7592: a registered client can't rename itself to Claude either."""

    def put(self, request, *args, **kwargs):
        return _reserved_name_error(request) or super().put(request, *args, **kwargs)


class CauldronResourceMetadataView(OAuthProtectedResourceMetadataView):
    def get_resource(self, request):
        return mcp_resource_url(request)


class McpConnectionSerializer(serializers.ModelSerializer):
    name = serializers.CharField(source="application.name", read_only=True)

    class Meta:
        model = McpConnection
        fields = ["uuid", "name", "client", "created_at", "last_used_at"]
        read_only_fields = fields


class McpConnectionsView(CauldronThrottled, APIView):
    """``GET /cauldron/api/mcp/connections/`` — the user's connected assistants."""

    permission_classes = [IsAuthenticated]

    def get(self, request):
        rows = McpConnection.objects.filter(user=request.user).select_related("application")
        return Response({"connections": McpConnectionSerializer(rows, many=True).data})


def revoke_connection(conn):
    """Delete the connection and every token/grant its client holds for the user."""
    with transaction.atomic():
        for model in (get_refresh_token_model(), get_access_token_model(), get_grant_model()):
            model.objects.filter(user=conn.user, application=conn.application).delete()
        conn.delete()


class McpConnectionDetailView(CauldronThrottled, APIView):
    """``DELETE /cauldron/api/mcp/connections/{uuid}/`` — disconnect: the
    client's tokens for this user stop working immediately."""

    permission_classes = [IsAuthenticated]

    def delete(self, request, uuid):
        conn = get_object_or_404(McpConnection, uuid=uuid, user=request.user)
        client = conn.client
        revoke_connection(conn)
        posthog.capture("mcp_disconnected", properties={"client": client})
        return Response(status=status.HTTP_204_NO_CONTENT)


def touch_connection(user, application, *, every_seconds=300):
    """Record "last used" — at most every few minutes, not on every call."""
    now = timezone.now()
    conn = McpConnection.objects.filter(user=user, application=application).first()
    if conn is None:
        # Approved before this table existed, or a client authorized elsewhere:
        # still a connection the user should see and be able to disconnect.
        conn = McpConnection.objects.create(
            user=user, application=application, client=McpConnection.client_for(application),
            language=(get_language() or "es")[:8], last_used_at=now,
        )
    elif conn.last_used_at is None or (now - conn.last_used_at).total_seconds() > every_seconds:
        McpConnection.objects.filter(pk=conn.pk).update(last_used_at=now)
    return conn


# ─────────────────────────────────────────────────────────────────────────────
# The info page (#89): a browser opening /cauldron/mcp/ lands here
# (McpView.get), MCP clients never do.
# ─────────────────────────────────────────────────────────────────────────────

CONNECT_TARGETS = ("claude_ai", "desktop", "code", "gemini")


def mcp_info_view(request):
    """What the MCP server is, how to connect each client, privacy and
    troubleshooting. Public; a signed-in user also sees their connections."""
    get_token(request)  # mcp-info.js posts connect clicks
    mcp_url = mcp_resource_url(request)
    signed_in = request.user.is_authenticated
    posthog.capture("mcp_page_viewed", properties={"signed_in": signed_in})
    return render(request, "the_cauldron/mcp_info.html", {
        "mcp_url": mcp_url,
        "claude_code_command": f"claude mcp add --transport http cauldron {mcp_url}",
        "connection_count": McpConnection.objects.filter(user=request.user).count() if signed_in else None,
    })


class McpConnectClickView(CauldronThrottled, APIView):
    """``POST /cauldron/api/mcp/connect-clicked/`` ``{"target": claude_ai|desktop|code|gemini}``
    — the info page's copy/connect buttons. Only the enum reaches PostHog."""

    permission_classes = [AllowAny]

    def post(self, request):
        target = request.data.get("target")
        if target not in CONNECT_TARGETS:
            return Response({"detail": "Unknown target."}, status=status.HTTP_400_BAD_REQUEST)
        posthog.capture("mcp_connect_clicked", properties={"target": target})
        return Response(status=status.HTTP_204_NO_CONTENT)
