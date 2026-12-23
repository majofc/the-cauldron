"""Pytest config for The Cauldron tests.

Django settings come from the parent repo's root ``pytest.ini``.
"""

import json
from pathlib import Path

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


STARTER_SPELLS = Path(__file__).resolve().parent / "tests" / "fixtures" / "starter_spells.json"


@pytest.fixture
def starter_spells(monkeypatch):
    """``seed_grimoire`` seeds the 13 former starter spells instead of the real
    ``seed_data/grimoire_spells.json``, which ships none since #126. The seeding
    code (idempotence, moderation, nutrition) keeps its coverage. Returns the path."""
    from the_cauldron.management.commands import seed_grimoire

    real_load = seed_grimoire._load
    monkeypatch.setattr(seed_grimoire, "_load", lambda name: (
        json.loads(STARTER_SPELLS.read_text(encoding="utf-8")) if name == "grimoire_spells.json" else real_load(name)))
    return STARTER_SPELLS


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
