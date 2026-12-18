"""Pytest config for The Cauldron tests.

Django settings come from the parent repo's root ``pytest.ini``.
"""

import pytest


def pytest_configure(config):
    config.addinivalue_line("markers", "age_gate: run with the real adults-only gate (#115)")


@pytest.fixture(autouse=True)
def _adults_by_default(request, monkeypatch):
    """Test users are made without a birth year, which the age gate (#115)
    would stop at the door. Every test runs as an adult unless it's marked
    ``age_gate`` to exercise the gate itself."""
    if request.node.get_closest_marker("age_gate"):
        return
    from the_cauldron.services import age_gate

    monkeypatch.setattr(age_gate, "blocked", lambda user, today=None: None)


@pytest.fixture(autouse=True)
def _fresh_throttle_counters(request):
    """Rate-limit counters (#10) live in the shared DB cache: start every
    database test from zero so throttles never leak between tests. Tests without
    the database never touch the cache, and must not open it."""
    names = set(request.fixturenames)
    if names & {"db", "transactional_db"} or request.node.get_closest_marker("django_db"):
        request.getfixturevalue("transactional_db" if "transactional_db" in names else "db")
        from django.core.cache import cache

        cache.clear()
