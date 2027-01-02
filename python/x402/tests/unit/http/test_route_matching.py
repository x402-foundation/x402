"""Route matching tests for the shared HTTP server base.

Regression coverage for wildcard (`*`) route patterns, path normalization
bypasses (CWE-436), and a payment-gate bypass via a line feed.
"""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from x402 import x402ResourceServer
from x402.http.types import HTTPRequestContext, PaymentOption, RouteConfig, RouteConfigurationError
from x402.http.x402_http_server_base import x402HTTPServerBase


def _context(path: str, method: str = "GET", decoded_path: str | None = None) -> HTTPRequestContext:
    """Build a request context that carries an explicit path and method.

    The adapter is only consulted when ``method`` is empty, so a bare
    MagicMock is sufficient for route-matching tests.
    """
    return HTTPRequestContext(
        adapter=MagicMock(), path=path, method=method, decoded_path=decoded_path
    )


class TestWildcardLineFeedBypass:
    """A wildcard segment must match a line feed like any other character.

    The compiled route regex expands ``*`` to ``.*?``. Without the ``re.DOTALL``
    flag, ``.`` does not match ``\\n``, so a request path whose wildcard tail
    contains a (decoded) line feed fails to match its own protected route. When
    the route misses, ``requires_payment`` returns ``False`` and the middleware
    serves the protected resource with no payment verification or settlement.
    """

    def _server(self) -> x402HTTPServerBase:
        return x402HTTPServerBase(
            MagicMock(),
            {"GET /api/premium/*": RouteConfig(accepts=[])},
        )

    def test_plain_wildcard_path_requires_payment(self) -> None:
        # Baseline: an ordinary sub-path of the wildcard route is protected.
        assert self._server().requires_payment(_context("/api/premium/report")) is True

    def test_unrelated_path_does_not_require_payment(self) -> None:
        # Guard against a fix that makes every path match.
        assert self._server().requires_payment(_context("/public/report")) is False

    @pytest.mark.parametrize(
        "path",
        [
            "/api/premium/re\nport",  # decoded LF mid-segment (what an ASGI server delivers)
            "/api/premium/re%0Aport",  # percent-encoded LF, decoded by _normalize_path
            "/api/premium/a\n/b",  # LF before a later segment boundary
        ],
        ids=["decoded-lf", "encoded-lf", "lf-before-segment"],
    )
    def test_line_feed_in_wildcard_tail_still_requires_payment(self, path: str) -> None:
        assert self._server().requires_payment(_context(path)) is True


class TestHeadRouteMatching:
    def test_head_falls_back_to_get(self) -> None:
        server = x402HTTPServerBase(
            MagicMock(),
            {"GET /api/premium": RouteConfig(accepts=[])},
        )

        assert server.requires_payment(_context("/api/premium", method="HEAD")) is True

    def test_explicit_head_route_takes_precedence(self) -> None:
        get_route = RouteConfig(accepts=[], description="GET route")
        head_route = RouteConfig(accepts=[], description="HEAD route")
        server = x402HTTPServerBase(
            MagicMock(),
            {
                "GET /api/premium": get_route,
                "HEAD /api/premium": head_route,
            },
        )

        match = server._get_route_config("/api/premium", "HEAD")
        assert match is not None
        assert match[0] is head_route

    def test_explicit_head_wildcard_beats_get_exact_literal_fallback(self) -> None:
        get_route = RouteConfig(accepts=[], description="GET route")
        head_route = RouteConfig(accepts=[], description="HEAD wildcard route")
        server = x402HTTPServerBase(
            MagicMock(),
            {
                "GET /api/premium": get_route,
                "HEAD /api/*": head_route,
            },
        )

        match = server._get_route_config("/api/premium", "HEAD")
        assert match is not None
        assert match[0] is head_route

    def test_head_does_not_fall_back_to_non_get_methods(self) -> None:
        server = x402HTTPServerBase(
            MagicMock(),
            {"POST /api/premium": RouteConfig(accepts=[])},
        )

        assert server.requires_payment(_context("/api/premium", method="HEAD")) is False


class TestExactMatchAndLiteralCollisionPrecedence:
    """Literal colons in resource paths compile to ``[^/]+`` wildcards, so a variant
    route like ``...:batch`` also matches every sibling path sharing its prefix.
    The exact registered route for the sibling must win regardless of
    registration order, because the route table is a config object and order
    is not a meaningful priority signal to sellers.
    """

    @staticmethod
    def _probe(routes: dict[str, RouteConfig]):
        server = x402HTTPServerBase(MagicMock(), routes)

        def match(path: str, method: str = "POST") -> RouteConfig | None:
            result = server._get_route_config(path, method)
            return result[0] if result else None

        return match

    def test_exact_sibling_route_beats_colon_compiled_wildcard_regardless_of_order(self) -> None:
        batch = RouteConfig(accepts=[], description="batch route")
        nano = RouteConfig(accepts=[], description="nano route")

        for routes in (
            {"POST /v1/m/openai~gpt-4.1:batch": batch, "POST /v1/m/openai~gpt-4.1-nano": nano},
            {"POST /v1/m/openai~gpt-4.1-nano": nano, "POST /v1/m/openai~gpt-4.1:batch": batch},
        ):
            match = self._probe(routes)
            assert match("/v1/m/openai~gpt-4.1-nano") is nano
            assert match("/v1/m/openai~gpt-4.1:batch") is batch

    def test_disambiguates_sibling_variant_suffixes_in_both_directions(self) -> None:
        tee = RouteConfig(accepts=[], description="tee route")
        batch = RouteConfig(accepts=[], description="batch route")
        match = self._probe(
            {
                "POST /v1/m/deepseek~deepseek-v4.1-flash-1214:tee": tee,
                "POST /v1/m/deepseek~deepseek-v4.1-flash-1214:batch": batch,
            }
        )

        assert match("/v1/m/deepseek~deepseek-v4.1-flash-1214:tee") is tee
        assert match("/v1/m/deepseek~deepseek-v4.1-flash-1214:batch") is batch

    def test_specific_exact_route_beats_catch_all_wildcard_and_catch_all_catches_the_rest(
        self,
    ) -> None:
        users = RouteConfig(accepts=[], description="users route")
        catch_all = RouteConfig(accepts=[], description="catch-all route")

        for routes in (
            {"GET /api/*": catch_all, "GET /api/users": users},
            {"GET /api/users": users, "GET /api/*": catch_all},
        ):
            match = self._probe(routes)
            assert match("/api/users", "GET") is users
            assert match("/api/other", "GET") is catch_all

    def test_intentional_param_routes_still_match_dynamic_segment_values(self) -> None:
        by_id = RouteConfig(accepts=[], description="user by id")
        match = self._probe({"GET /api/users/:id": by_id})

        assert match("/api/users/123", "GET") is by_id
        assert match("/api/users/abc", "GET") is by_id
        assert match("/api/users", "GET") is None

    def test_exact_route_beats_its_own_trailing_wildcard_extension(self) -> None:
        exact = RouteConfig(accepts=[], description="exact route")
        wild = RouteConfig(accepts=[], description="wildcard route")

        for routes in (
            {"GET /a/b": exact, "GET /a/b/*": wild},
            {"GET /a/b/*": wild, "GET /a/b": exact},
        ):
            match = self._probe(routes)
            assert match("/a/b", "GET") is exact
            assert match("/a/b/c", "GET") is wild

    def test_matches_an_exact_route_in_any_letter_case_like_the_wildcard_match(self) -> None:
        premium = RouteConfig(accepts=[], description="premium route")
        catch_all = RouteConfig(accepts=[], description="catch-all route")
        match = self._probe({"GET /api/*": catch_all, "GET /api/premium": premium})

        assert match("/api/Premium", "GET") is premium

    @pytest.mark.parametrize(
        ("first_path", "second_path"),
        [
            ("/reports/:id", "/reports/*"),
            ("/reports/*", "/reports/:id"),
            ("/reports/*", "/reports/[id]"),
        ],
    )
    def test_request_cannot_pick_a_pattern_route_by_sending_its_pattern_text(
        self, first_path: str, second_path: str
    ) -> None:
        first = RouteConfig(accepts=[], description="first route")
        second = RouteConfig(accepts=[], description="second route")
        match = self._probe({f"GET {first_path}": first, f"GET {second_path}": second})

        assert match(second_path, "GET") is first

    def test_does_not_match_paths_nobody_registered(self) -> None:
        match = self._probe(
            {"POST /v1/m/openai~gpt-4.1:batch": RouteConfig(accepts=[], description="batch")}
        )

        assert match("/v1/m/openai~gpt-4.2-nano") is None


class TestNormalizePath:
    @pytest.mark.parametrize(
        ("input_path", "expected"),
        [
            ("/api", "/api"),
            ("/api/", "/api"),
            ("/api//users", "/api/users"),
            ("/api?query=1", "/api"),
            ("/api#fragment", "/api"),
            ("/api%20space", "/api space"),
            ("", "/"),
            ("/api/users/x%2Fy", "/api/users/x%2Fy"),
            ("/api/users/x%2fy", "/api/users/x%2Fy"),
            ("/api/users/x%5Cy", "/api/users/x%5Cy"),
            ("/api/users/x%252Fy", "/api/users/x%2Fy"),
            ("/api/users/x%zzy", "/api/users/x%zzy"),
        ],
    )
    def test_normalize_path(self, input_path: str, expected: str) -> None:
        assert x402HTTPServerBase._normalize_path(input_path) == expected


class TestNormalizeDecodedPath:
    """``_normalize_decoded_path`` normalizes structure only, and must not
    re-decode percent-escapes since the input is already framework-decoded.
    """

    @pytest.mark.parametrize(
        ("input_path", "expected"),
        [
            ("/api", "/api"),
            ("/api/", "/api"),
            ("/api//users", "/api/users"),
            ("/api?query=1", "/api"),
            ("/api#fragment", "/api"),
            ("", "/"),
            # Already-decoded input is passed through, not re-decoded.
            ("/api/x%41", "/api/x%41"),
            ("/api/premium", "/api/premium"),
        ],
    )
    def test_normalize_decoded_path(self, input_path: str, expected: str) -> None:
        assert x402HTTPServerBase._normalize_decoded_path(input_path) == expected


class TestRouteMatchingPathNormalizationBypass:
    @pytest.mark.parametrize(
        ("pattern", "escaped_path", "should_match"),
        [
            ("GET /api/users/:id", "/api/users/1", True),
            ("GET /api/users/:id", "/api/users/x%2Fy", True),
            ("GET /api/users/:id", "/api/users/x%2fy", True),
            ("GET /api/users/:id", "/api/users/x%252Fy", True),
            ("GET /api/users/:id", "/api/users/x%5Cy", True),
            ("GET /api/users/:id", "/api/users/x%25y", True),
            ("GET /api/users/[id]", "/api/users/x%2Fy", True),
            ("GET /api/users/:id", "/api/users/x/y", False),
            ("GET /api/premium/*", "/api/premium/abc", True),
            ("GET /api/premium/*", "/api/premium/", True),
            ("GET /api/premium/*", "/api/premium", True),
            ("GET /api/premium/*", "/api/premium/a/b/c", True),
            ("GET /api/premium/*", "/api/premiumx", False),
            ("GET /api/premium/*", "/api/other", False),
            ("GET /api/compute", "/api/compute", True),
            ("GET /api/compute", "/api/compute/", True),
            ("GET /api/compute", "/api/computex", False),
        ],
        ids=[
            "param-baseline",
            "param-encoded-slash",
            "param-lowercase-encoded-slash",
            "param-double-encoded-slash",
            "param-encoded-backslash",
            "param-encoded-percent",
            "bracket-param-encoded-slash",
            "param-real-extra-segment",
            "wildcard-baseline",
            "wildcard-trailing-slash",
            "wildcard-bare-prefix",
            "wildcard-deep-path",
            "wildcard-sibling-prefix",
            "wildcard-unrelated",
            "static-baseline",
            "static-trailing-slash",
            "static-unrelated",
        ],
    )
    def test_route_regex_matches_normalized_path(
        self, pattern: str, escaped_path: str, should_match: bool
    ) -> None:
        server = x402HTTPServerBase(MagicMock(), {pattern: RouteConfig(accepts=[])})
        assert server.requires_payment(_context(escaped_path)) is should_match


class TestDecodedPathDivergenceBypass:
    """A literal route must be protected regardless of which path
    representation (escaped or decoded) a given framework routes on.
    """

    def _server(self, pattern: str = "GET /api/premium") -> x402HTTPServerBase:
        return x402HTTPServerBase(MagicMock(), {pattern: RouteConfig(accepts=[])})

    @pytest.mark.parametrize(
        "escaped_path",
        [
            "/api%2Fpremium",
            "/api%2fpremium",
            "/%61pi%2Fpremium",
        ],
        ids=["encoded-slash", "lowercase-encoded-slash", "encoded-slash-and-letter"],
    )
    def test_literal_route_requires_payment_when_decoded_path_matches(
        self, escaped_path: str
    ) -> None:
        context = _context(escaped_path, decoded_path="/api/premium")
        assert self._server().requires_payment(context) is True

    def test_literal_route_misses_without_decoded_path(self) -> None:
        # Pre-fix behavior: only the escaped path is checked.
        context = _context("/api%2Fpremium", decoded_path=None)
        assert self._server().requires_payment(context) is False

    def test_real_extra_segment_still_not_matched(self) -> None:
        # Guard against over-matching a genuinely different resource.
        context = _context("/api/users/x/y", decoded_path="/api/users/x/y")
        server = self._server(pattern="GET /api/users/:id")
        assert server.requires_payment(context) is False

    def test_unrelated_decoded_path_does_not_require_payment(self) -> None:
        context = _context("/public/report", decoded_path="/public/report")
        assert self._server().requires_payment(context) is False


class TestCorsPreflight:
    """A method-less route must not answer the browser's OPTIONS preflight with a 402."""

    @pytest.mark.parametrize(
        "routes",
        [
            {"/api/premium": RouteConfig(accepts=[])},
            RouteConfig(accepts=[]),
        ],
        ids=["method-less-route", "single-route-config"],
    )
    def test_options_does_not_require_payment(
        self, routes: dict[str, RouteConfig] | RouteConfig
    ) -> None:
        server = x402HTTPServerBase(MagicMock(), routes)
        assert server.requires_payment(_context("/api/premium", "OPTIONS")) is False
        assert server.requires_payment(_context("/api/premium", "GET")) is True

    def test_explicit_options_route_requires_payment(self) -> None:
        server = x402HTTPServerBase(MagicMock(), {"OPTIONS /api/premium": RouteConfig(accepts=[])})
        assert server.requires_payment(_context("/api/premium", "OPTIONS")) is True


class _ExactAuthorizeScheme:
    scheme = "exact"
    default_asset_transfer_method = "default"
    payment_flows = {
        "default": {"supported": ("authorization",), "default": "authorization"},
    }


class TestPaymentFlowRouteValidation:
    def _server(self) -> x402ResourceServer:
        resource_server = x402ResourceServer()
        resource_server.register("eip155:8453", _ExactAuthorizeScheme())
        return resource_server

    def test_unsupported_payment_flow_at_construction(self) -> None:
        with pytest.raises(RouteConfigurationError) as exc:
            x402HTTPServerBase(
                self._server(),
                {
                    "GET /api/data": RouteConfig(
                        accepts=PaymentOption(
                            scheme="exact",
                            pay_to="0x123",
                            price="$0.01",
                            network="eip155:8453",
                            extra={"paymentFlow": "escrow"},
                        )
                    )
                },
            )
        assert len(exc.value.errors) == 1
        assert exc.value.errors[0].reason == "unsupported_payment_flow"
        assert "does not support paymentFlow" in exc.value.errors[0].message

    def test_unsupported_asset_transfer_method_at_construction(self) -> None:
        with pytest.raises(RouteConfigurationError) as exc:
            x402HTTPServerBase(
                self._server(),
                {
                    "GET /api/data": RouteConfig(
                        accepts=PaymentOption(
                            scheme="exact",
                            pay_to="0x123",
                            price="$0.01",
                            network="eip155:8453",
                            extra={"assetTransferMethod": "not-a-real-atm"},
                        )
                    )
                },
            )
        assert len(exc.value.errors) == 1
        assert exc.value.errors[0].reason == "unsupported_asset_transfer_method"
        assert "does not support assetTransferMethod" in exc.value.errors[0].message
