"""Forge orchestration — ties the pure progression engine to the ORM.

View/API code calls into here; the pure decision logic stays in
``progression.py``. This module owns DB reads/writes (program generation,
session snapshotting, applying a logged session).
"""

import contextvars
import math
import random
import uuid
from contextlib import contextmanager
from datetime import datetime, time, timedelta
from typing import NamedTuple
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from django.core.exceptions import PermissionDenied
from django.db import IntegrityError, transaction
from django.db.models import prefetch_related_objects
from django.shortcuts import get_object_or_404
from django.db.models import F, Q
from django.utils import timezone
from django.utils.translation import gettext as _
from django.utils.translation import gettext_noop

from the_cauldron.models import (
    AssessmentResult,
    AssessmentSession,
    BlockedExercise,
    CauldronProfile,
    Exercise,
    MovementPattern,
    Muscle,
    PrescribedExercise,
    Program,
    ProgramDay,
    SetLog,
    UserEquipmentProfile,
    WorkoutSession,
)
from the_cauldron.services import loads, norms, progression

# A program is one day. It carries every movement pattern the assessment placed,
# and each time it is opened it serves the least-trained subset of them (see
# ``select_day_prescriptions``), so the rotation emerges from training history
# rather than from a fixed A/B/C rota the user has to pick between.
# Stored in English on every ProgramDay; shown translated (forge_i18n.day_name).
THE_DAY_NAME = gettext_noop("Today's Forge")

# The day trains only this many patterns — the ones whose progression chains have
# the fewest recent usage events — out of the seven it prescribes. The ones left
# out rotate in on their own as the counts shift, grip included (#61): it takes
# its turn in the normal rotation rather than being special-cased.
DAILY_PATTERN_COUNT = 5
# Trailing window for counting usage events per progression chain.
CHAIN_EVENT_WINDOW_DAYS = 14
# Window used when comparing recent AMRAP work (grip selection).
LEAST_TRAINED_WINDOW_DAYS = 30
# Trailing window for comparing the two grips of a split bar-pull-up rung: the
# weaker grip is the one with the lower most-recent AMRAP in this many days.
GRIP_WINDOW_DAYS = 30

# The Trial is a recurring measurement: nudge a retest once the last COMPLETED
# assessment is this old. Completed, not merely opened — an abandoned retake
# must not reset the clock.
RETEST_INTERVAL_DAYS = 30
# How long dismissing the nudge suppresses it before it returns (if still due).
RETEST_DISMISS_DAYS = 3


def get_or_create_equipment_profile(user) -> UserEquipmentProfile:
    profile, _ = UserEquipmentProfile.objects.get_or_create(user=user)
    return profile


def _peer_score_dict(score) -> dict:
    """Serialise a norms.PeerScore for an API response."""
    if not score.has_data:
        return {"has_data": False, "reason": score.reason, "confidence": score.confidence}
    return {
        "has_data": True,
        "flames": score.flames,
        "decile": score.decile,
        "percentile": score.percentile,
        "label": score.label,
        "confidence": score.confidence,
        "approximate": score.approximate,
        "estimated": score.estimated,
        "source": score.source,
        "url": score.url,
        "note": score.note,
    }


def _demographics(user):
    """``(sex, age)`` from the Cauldron profile (#105) for the peer norms.
    Reading never creates the profile row."""
    profile = CauldronProfile.objects.filter(user=user).first()
    if profile is None:
        return CauldronProfile.Sex.UNDISCLOSED, None
    return profile.sex, profile.age()


def peer_score(user, exercise_name, value) -> dict:
    """Peer "flames" score for a result, using the user's age+sex and published
    norms. Always returns a dict (``has_data`` False when not scoreable)."""
    sex, age = _demographics(user)
    return _peer_score_dict(norms.score(exercise_name, value, sex, age))


def best_flames_by_exercise(user) -> dict:
    """Highest "fires" (peer flames, 1-10) the user has ever earned on each
    exercise, keyed by exercise name.

    Flames rise monotonically with the AMRAP value, so the best value the user
    has ever logged for a movement yields the best flames. Sources are every
    AMRAP working set and every Trial result. Only movements with a published
    peer norm and at least one recorded result that scores appear in the result.
    """
    sex, age = _demographics(user)

    best_value = {}  # exercise name -> best AMRAP reps/seconds ever

    def consider(name, value):
        if value is None or name not in norms.EXERCISE_NORMS:
            return
        if value > best_value.get(name, -1):
            best_value[name] = value

    for sl in SetLog.objects.filter(
        session__user=user, is_amrap=True, actual_reps__isnull=False
    ).select_related("exercise"):
        consider(sl.exercise.name, sl.actual_reps)

    for r in AssessmentResult.objects.filter(session__user=user).select_related(
        "tested_exercise"
    ):
        consider(r.tested_exercise.name, r.reps_or_seconds)

    result = {}
    for name, value in best_value.items():
        sc = norms.score(name, value, sex, age)
        if sc.has_data:
            result[name] = {
                "flames": sc.flames,
                "value": value,
                "estimated": sc.estimated,
            }
    return result


def peer_decile_cutoffs(user, exercise_name) -> dict:
    """Decile reference values (P10..P90) for charting this exercise against
    peers. ``{has_data, cutoffs, label, source, url}``."""
    sex, age = _demographics(user)
    cutoffs = norms.decile_cutoffs(exercise_name, sex, age)
    if cutoffs is None:
        return {"has_data": False}
    meta = norms.NORMS[norms.EXERCISE_NORMS[exercise_name]]
    return {
        "has_data": True,
        "cutoffs": cutoffs,
        "label": meta["label"],
        "metric": meta["metric"],
        "source": meta["source"],
        "url": meta["url"],
        "approximate": True,
    }


def owned_equipment_keys(profile) -> set:
    """Equipment keys the user owns. Bodyweight is implicitly always available."""
    return set(profile.equipment.values_list("key", flat=True)) | {"bodyweight"}


def owned_equipment_keys_for(user) -> set:
    """``owned_equipment_keys`` for a user, without creating a profile row — read
    paths must not write. A user with no profile yet has bodyweight only."""
    profile = UserEquipmentProfile.objects.filter(user=user).first()
    return owned_equipment_keys(profile) if profile else {"bodyweight"}


def is_performable(exercise, owned, blocked=()) -> bool:
    """True when the user owns the equipment ``exercise`` needs and it is not
    among ``blocked``.

    Two requirement sets, both of which must hold: EVERY piece of
    ``required_equipment`` is owned, and — when ``alternative_equipment`` is not
    empty — AT LEAST ONE of those is owned. The any-of set is what lets a rung
    read "a bar OR rings" without splitting it into one row per implement.

    Reads both M2Ms through the prefetch cache, so callers should prefetch them
    when checking in bulk."""
    if exercise.pk in blocked:
        return False
    req = {e.key for e in exercise.required_equipment.all()} or {"bodyweight"}
    if not req <= owned:
        return False
    alt = {e.key for e in exercise.alternative_equipment.all()}
    return not alt or bool(alt & owned)


def eligible_exercises(pattern, profile, exclude_ids=None, owned=None):
    """Exercises for a pattern whose required equipment the user owns.

    ``exclude_ids`` (e.g. the user's blocked exercises) are filtered out. Pass
    ``owned`` to reuse a set already computed for this user.
    """
    if owned is None:
        owned = owned_equipment_keys(profile)
    exclude_ids = set(exclude_ids or ())
    return [
        ex
        for ex in pattern.exercises.prefetch_related(
            "required_equipment", "alternative_equipment"
        )
        if is_performable(ex, owned, exclude_ids)
    ]


def blocked_exercise_ids(user) -> set:
    """UUIDs of the exercises this user has blocked."""
    return set(
        BlockedExercise.objects.filter(user=user).values_list("exercise_id", flat=True)
    )


def substitute_for(user, exercise):
    """Closest equal-or-easier stand-in for ``exercise`` in the same pattern that
    is equipment-eligible for ``user`` and not itself blocked. ``None`` if none."""
    profile = get_or_create_equipment_profile(user)
    blocked = blocked_exercise_ids(user)
    candidates = eligible_exercises(exercise.pattern, profile, exclude_ids=blocked)
    return progression.find_substitute(exercise, candidates)


def first_performable_along(exercise, direction, owned, blocked=()):
    """The first rung from ``exercise`` (inclusive) along its ``direction`` links
    (``"progression"`` or ``"regression"``) that the user can perform, or ``None``.

    A single-ladder pattern (lower) interleaves bodyweight and loaded rungs in
    one chain, so the adjacent rung may need gear the user lacks. Walking the
    links keeps an earned advance moving *up* past it — ``substitute_for`` would
    fall back to the nearest easier rung, i.e. the one the user is already on.

    Only rungs skipped for *equipment* are walked past. A blocked rung stops the
    walk (``None``) so the caller falls back to ``substitute_for``, which prefers
    an easier stand-in (or the other grip) over jumping to a harder movement.
    """
    seen = set()
    while exercise is not None and exercise.pk not in seen:
        if exercise.pk in blocked:
            return None
        if is_performable(exercise, owned, blocked):
            return exercise
        seen.add(exercise.pk)
        exercise = getattr(exercise, direction)
    return None


def variant_siblings(exercise):
    """The rungs sharing ``exercise``'s ladder position — every row of the same
    ``variant_group`` (the bar pull-up grips) — or ``[]`` when ``exercise`` does
    not belong to a group. ``grip`` is only the label telling them apart."""
    if not exercise.variant_group:
        return []
    return list(
        Exercise.objects.filter(
            pattern_id=exercise.pattern_id,
            variant_group=exercise.variant_group,
        )
    )


# Back-compat alias: the only variant groups today are the bar pull-up grips.
grip_siblings = variant_siblings


def _recent_amrap_by_exercise(user, exercises, cutoff) -> dict:
    """``{exercise_id: most_recent actual_reps}`` for each of ``exercises`` within
    the window — a single query over the whole set (no per-variant N+1)."""
    if not exercises:
        return {}
    rows = (
        SetLog.objects.filter(
            session__user=user,
            exercise__in=exercises,
            is_amrap=True,
            actual_reps__isnull=False,
            session__performed_at__gte=cutoff,
        )
        .order_by("exercise_id", "-session__performed_at")
        .values_list("exercise_id", "actual_reps")
    )
    most_recent = {}
    for exercise_id, reps in rows:
        # Ordered newest-first per exercise → first row seen is the most recent.
        most_recent.setdefault(exercise_id, reps)
    return most_recent


def select_grip_variant(user, exercise):
    """The grip variant of ``exercise`` to train today — the *weaker* grip.

    Bar pull-up rungs exist as two ``Exercise`` rows at the same
    ``difficulty_rank`` (overhand + underhand). Given either variant, return the
    one whose most-recent AMRAP set in the trailing ``GRIP_WINDOW_DAYS`` has the
    lower ``actual_reps`` (bilateral, so ``actual_reps`` is the score). Rules:

    - A variant with no AMRAP set in the window is treated as the weaker (a
      neglected grip → prioritised).
    - Tie, or neither variant has history → choose randomly.
    - A blocked or equipment-ineligible variant is never returned; the other is
      used regardless of reps. If *both* are unavailable, fall back to a
      substitute (mirrors ``block_exercise``) rather than a forbidden movement.

    Returns ``exercise`` unchanged if it is not a grip-split rung.
    """
    variants = variant_siblings(exercise)
    if len(variants) < 2:
        return exercise  # not a grip-split rung, or missing a sibling

    profile = get_or_create_equipment_profile(user)
    eligible = {e.pk for e in eligible_exercises(exercise.pattern, profile)}
    blocked = blocked_exercise_ids(user)
    candidates = [v for v in variants if v.pk in eligible and v.pk not in blocked]
    if not candidates:
        # Every grip blocked or unusable — don't prescribe a forbidden movement.
        return substitute_for(user, exercise) or exercise
    if len(candidates) == 1:
        return candidates[0]  # the other grip is unavailable — forced, ignore reps

    cutoff = timezone.now() - timedelta(days=GRIP_WINDOW_DAYS)
    recent = _recent_amrap_by_exercise(user, candidates, cutoff)

    # No history in the window → weakest. If any variant is untrained, pick among
    # those (random when more than one is untrained).
    untrained = [v for v in candidates if v.pk not in recent]
    if untrained:
        return random.choice(untrained)
    lowest = min(recent[v.pk] for v in candidates)
    weakest = [v for v in candidates if recent[v.pk] == lowest]
    return random.choice(weakest)


def effective_progression_reps(user, trained_exercise, logged_reps):
    """Reps that should drive the shared rung's difficulty progression.

    A grip-split rung is one ladder position trained by two grips. Because the
    Forge deliberately schedules the *weaker* grip, a weak-grip AMRAP must not
    regress or stall the rung — the rung reflects the user's demonstrated pulling
    ability, i.e. the *stronger* grip. So return the best most-recent AMRAP across
    both grips in the window (``logged_reps`` is already persisted, so it is
    included). Non-split movements return ``logged_reps`` unchanged.
    """
    variants = variant_siblings(trained_exercise)
    if len(variants) < 2:
        return logged_reps
    cutoff = timezone.now() - timedelta(days=GRIP_WINDOW_DAYS)
    recent = _recent_amrap_by_exercise(user, variants, cutoff)
    return max([logged_reps, *recent.values()]) if recent else logged_reps


def _repoint_prescription(presc, exercise, profile) -> None:
    """Move ``presc`` onto ``exercise``, resetting the rung-dependent fields."""
    presc.exercise = exercise
    presc.target_reps_min, presc.target_reps_max = progression.rep_targets_for(
        exercise, exercise.rep_range_min, exercise.rep_range_max
    )
    presc.target_load = _initial_load(profile, exercise)
    presc.target_rest_seconds = exercise.rest_seconds
    presc.sessions_at_top = 0
    presc.save()


def _live_prescriptions(user):
    """Prescriptions on the user's active program, ready for a performability
    pass (equipment prefetched, so the scan costs a fixed number of queries)."""
    return PrescribedExercise.objects.filter(
        day__program__user=user, day__program__is_active=True
    ).select_related(
        "day", "exercise__pattern", "pending_progression__pattern"
    ).prefetch_related(
        "exercise__required_equipment", "exercise__alternative_equipment",
        "pending_progression__required_equipment",
        "pending_progression__alternative_equipment",
    )


def unperformable_prescription_ids(user) -> set:
    """PKs of active-program prescriptions the user cannot perform.

    Normally empty: ``sync_program_equipment`` swaps such a prescription for a
    stand-in as soon as the equipment changes. It stays non-empty only when *no*
    rung of that pattern is reachable at all, leaving nothing to swap in. Read
    paths hide those rather than delete them, so the day trains one fewer pattern
    and the movement returns on its own if the equipment does.
    """
    owned = owned_equipment_keys_for(user)
    blocked = blocked_exercise_ids(user)
    return {
        p.pk for p in _live_prescriptions(user) if not is_performable(p.exercise, owned, blocked)
    }


@transaction.atomic
def sync_program_equipment(user) -> dict:
    """Re-point live prescriptions the user can no longer perform.

    Equipment can change *after* a program was generated — the user edits their
    profile, or staff edits it in the admin — which would otherwise leave the
    program prescribing a movement whose gear is gone (e.g. a dumbbell row
    after the machine was removed). Each prescription that is no longer
    performable is swapped to the closest eligible stand-in, and a parked
    ``pending_progression`` that became ineligible is cleared. Where no rung of
    the pattern is reachable there is nothing to swap in, so the row is left for
    the read paths to hide.

    Idempotent — a program already consistent with the profile is untouched.
    Returns ``{"swapped": [{"from", "to"}, ...], "hidden": {prescription pk}}``,
    ``to`` being ``None`` for the rows that had no stand-in.
    """
    profile = get_or_create_equipment_profile(user)
    owned = owned_equipment_keys(profile)
    blocked = blocked_exercise_ids(user)

    candidates_by_pattern = {}

    def candidates(pattern):
        if pattern.pk not in candidates_by_pattern:
            candidates_by_pattern[pattern.pk] = eligible_exercises(
                pattern, profile, exclude_ids=blocked, owned=owned
            )
        return candidates_by_pattern[pattern.pk]

    swapped, hidden = [], set()
    touched = set()  # pattern ids whose prescription changed (#109: volume follows)
    program = None
    for presc in _live_prescriptions(user):
        program = program or presc.day.program
        pending = presc.pending_progression
        clear_pending = pending is not None and not is_performable(pending, owned, blocked)
        if clear_pending:
            presc.pending_progression = None
        if is_performable(presc.exercise, owned, blocked):
            # The movement still works, but the inventory behind its load may
            # not: a plate the user sold can leave target_load unbuildable. Snap
            # it back to the nearest load they can actually assemble.
            fields = ["pending_progression"] if clear_pending else []
            if _resnap_load(presc, profile):
                fields.append("target_load")
            if fields:
                presc.save(update_fields=fields)
                touched.add(presc.pattern_id)
            continue
        substitute = progression.find_substitute(
            presc.exercise, candidates(presc.exercise.pattern)
        )
        swapped.append(
            {"from": presc.exercise.name, "to": substitute.name if substitute else None}
        )
        if substitute is None:
            hidden.add(presc.pk)
            if clear_pending:
                presc.save(update_fields=["pending_progression"])
        else:
            # The full save also persists a cleared pending_progression.
            _repoint_prescription(presc, substitute, profile)
            touched.add(presc.pattern_id)
    if touched and program is not None:
        regenerate_volume(program, touched)
    return {"swapped": swapped, "hidden": hidden}


@transaction.atomic
def block_exercise(user, exercise, reason="") -> dict:
    """Block ``exercise`` for ``user`` and swap any live prescription using it to
    a substitute. Returns ``{"blocked": <uuid>, "substitute": <Exercise|None>,
    "swapped": <int>}``."""
    BlockedExercise.objects.update_or_create(
        user=user, exercise=exercise, defaults={"reason": reason}
    )
    substitute = substitute_for(user, exercise)
    swapped = 0
    profile = get_or_create_equipment_profile(user)
    prescriptions = PrescribedExercise.objects.filter(
        day__program__user=user, day__program__is_active=True, exercise=exercise
    )
    for presc in prescriptions:
        if substitute is None:
            continue
        _repoint_prescription(presc, substitute, profile)
        swapped += 1
    return {"blocked": exercise.pk, "substitute": substitute, "swapped": swapped}


def unblock_exercise(user, exercise) -> None:
    """Remove a block. Live prescriptions are left as-is (the substitute stays;
    the user can retake the Trial or progress back naturally)."""
    BlockedExercise.objects.filter(user=user, exercise=exercise).delete()


def last_logged_load(user_id, exercise):
    """The user's most recent non-zero load on ``exercise``, or ``None``.

    Prefers what they actually lifted (``actual_load``); only when no set records
    one does it fall back to what was last prescribed (``expected_load``).
    """
    recent = SetLog.objects.filter(session__user_id=user_id, exercise=exercise).order_by(
        F("session__performed_at").desc(nulls_last=True), "-session__created_at", "-set_index"
    )
    for field in ("actual_load", "expected_load"):
        value = (
            recent.filter(**{f"{field}__gt": 0}).values_list(field, flat=True).first()
        )
        if value is not None:
            return value
    return None


def latest_trial_score(user_id, pattern_id):
    """``reps_or_seconds`` from the user's most recent completed Trial for a
    pattern, or ``None``."""
    return (
        AssessmentResult.objects.filter(
            session__user_id=user_id,
            session__completed_at__isnull=False,
            pattern_id=pattern_id,
        )
        .order_by("-session__completed_at")
        .values_list("reps_or_seconds", flat=True)
        .first()
    )


def _initial_load(profile, exercise):
    """Starting load when a prescription gets its load from scratch — program
    generation, a ⇄ swap, or landing on a new rung.

    1. Where the user last lifted this exercise, snapped to a load they can build.
    2. Without load history, from their latest Trial score for the pattern
       (``progression.trial_seeded_load``).
    3. Without a usable Trial result, the lightest prescribable load.

    Never 0 for a weighted implement (see ``progression.available_loads``).
    """
    if exercise.progression_mode != Exercise.ProgressionMode.LOAD:
        return None
    user_id = getattr(profile, "user_id", None)
    if not user_id:
        return progression.nearest_available_load(profile, exercise, None)
    history = last_logged_load(user_id, exercise)
    if history is not None:
        return progression.nearest_available_load(profile, exercise, history)
    return progression.trial_seeded_load(
        profile, exercise, latest_trial_score(user_id, exercise.pattern_id)
    )


def _resnap_load(presc, profile) -> bool:
    """Pull ``presc.target_load`` onto the nearest prescribable load.

    Returns True when the value changed. A load-mode prescription whose load is
    already assemblable (and not a weightless 0) is left exactly as it is, so
    this stays idempotent.
    """
    if presc.exercise.progression_mode != Exercise.ProgressionMode.LOAD:
        return False
    if presc.target_load is None:
        return False
    buildable = loads.recipe_for(profile, presc.exercise, presc.target_load) is not None
    zero = presc.target_load <= 0 and loads.implement_for(profile, presc.exercise) != "bands"
    if buildable and not zero:
        return False
    if zero:
        # A 0 carries no information about where the user lifts — start over
        # from their history, as a fresh prescription would.
        snapped = _initial_load(profile, presc.exercise)
    else:
        snapped = progression.nearest_available_load(profile, presc.exercise, presc.target_load)
    if snapped is None and not zero:
        return False
    if snapped == presc.target_load:
        return False
    presc.target_load = snapped
    return True


@transaction.atomic
def generate_program(user, assessment: AssessmentSession, split=None) -> Program:
    """Create a fresh active program from an assessment's placements.

    Every program is a **single** day (``day_index=0``) prescribing every
    movement pattern, whatever ``split`` says. The split no longer shapes the
    plan — which patterns are actually trained is decided per opening by
    ``select_day_prescriptions`` from recent training history. ``split`` is still
    stored so historical rows keep resolving.
    """
    profile = get_or_create_equipment_profile(user)
    split = split or Program.Split.FULL_BODY_3X

    # Deactivate any previous active program.
    Program.objects.filter(user=user, is_active=True).update(is_active=False)

    program = Program.objects.create(
        user=user, source_assessment=assessment, split=split,
        weekly_volume_target=DEFAULT_WEEKLY_VOLUME,
    )

    # placement per pattern key -> placed Exercise
    placements = {
        r.pattern.key: (r.placed_exercise or r.tested_exercise)
        for r in assessment.results.select_related("pattern", "placed_exercise", "tested_exercise")
    }

    day = ProgramDay.objects.create(program=program, day_index=0, name=THE_DAY_NAME)
    target_sets = sets_for_volume(program.weekly_volume_target, weekly_frequency(program, len(placements)))
    for order, key in enumerate(placements):
        ex = placements[key]
        reps_min, reps_max = progression.rep_targets_for(
            ex, ex.rep_range_min, ex.rep_range_max
        )
        PrescribedExercise.objects.create(
            day=day,
            pattern=ex.pattern,
            exercise=ex,
            target_sets=target_sets,
            target_reps_min=reps_min,
            target_reps_max=reps_max,
            target_load=_initial_load(profile, ex),
            target_rest_seconds=ex.rest_seconds,
            order=order,
        )
    return program


# ── Weekly volume (#109) ─────────────────────────────────────────────────────
# ``Program.weekly_volume_target`` is working sets per pattern per week. A
# pattern's sets per session follow from how often it is trained: the split's
# sessions per week, of which each opening trains DAILY_PATTERN_COUNT of the
# day's patterns (``select_day_prescriptions``).
DEFAULT_WEEKLY_VOLUME = 16
VOLUME_MIN, VOLUME_MAX = 4, 40
SETS_MIN, SETS_MAX = 2, 5
SESSIONS_PER_WEEK = {Program.Split.FULL_BODY_3X: 3, Program.Split.UPPER_LOWER_4X: 4}


def weekly_frequency(program, patterns_on_day) -> float:
    """Expected appearances of one pattern per week."""
    sessions = SESSIONS_PER_WEEK.get(program.split, 3)
    if patterns_on_day <= 0:
        return float(sessions)
    return sessions * min(DAILY_PATTERN_COUNT, patterns_on_day) / patterns_on_day


def sets_for_volume(volume, frequency) -> int:
    """``clamp(round(volume / frequency), SETS_MIN, SETS_MAX)`` — half rounds up."""
    return max(SETS_MIN, min(SETS_MAX, math.floor(volume / frequency + 0.5)))


def _served_volume(program):
    """``(prescriptions, frequency)`` of the served day — ``([], None)`` without one."""
    day = ProgramDay.objects.filter(program=program, day_index=0).first()
    if day is None:
        return [], None
    prescriptions = list(day.prescriptions.select_related("exercise").prefetch_related(
        "exercise__required_equipment", "exercise__alternative_equipment"))
    # Only performable movements rotate through the openings (select_day_prescriptions).
    owned = owned_equipment_keys_for(program.user)
    blocked = blocked_exercise_ids(program.user)
    trained = sum(1 for p in prescriptions if is_performable(p.exercise, owned, blocked))
    return prescriptions, weekly_frequency(program, trained)


def program_sets(user) -> int:
    """Sets per session the active program's volume gives — what a ⇄ swap
    prescribes (#116). ``DEFAULT_TARGET_SETS`` without a program."""
    return _sets_of(Program.objects.filter(user=user, is_active=True).first())


def _sets_of(program) -> int:
    if program is None:
        return DEFAULT_TARGET_SETS
    _, frequency = _served_volume(program)
    if frequency is None:
        return DEFAULT_TARGET_SETS
    return sets_for_volume(program.weekly_volume_target, frequency)


def regenerate_volume(program, pattern_ids=None) -> list:
    """Re-derive ``target_sets`` on the served day from the weekly volume, for
    ``pattern_ids`` only (``None`` = every pattern). Today's untouched sets of
    the prescriptions that changed follow (added or removed, the last stays
    AMRAP); a movement with logged values keeps today's sets as they are.
    Returns the prescriptions whose set count changed."""
    prescriptions, frequency = _served_volume(program)
    if frequency is None:
        return []
    target = sets_for_volume(program.weekly_volume_target, frequency)
    changed = [
        p for p in prescriptions
        if (pattern_ids is None or p.pattern_id in pattern_ids) and p.target_sets != target
    ]
    for presc in changed:
        presc.target_sets = target
    PrescribedExercise.objects.bulk_update(changed, ["target_sets"])
    _rewrite_open_sets(program.user, changed, skip_logged=True)
    return changed


def align_volume(program) -> bool:
    """Put a program whose patterns disagree with its weekly volume back on
    ``DEFAULT_TARGET_SETS`` everywhere (#116): 0038 set every volume to 16
    without regenerating, so the first touched pattern jumped to 5 sets. The
    volume becomes the highest that still gives 3, so losing one pattern later
    doesn't drop to 2. An aligned program is left alone; today's untouched sets
    follow (``regenerate_volume``). Returns whether the program changed."""
    prescriptions, frequency = _served_volume(program)
    if frequency is None:
        return False
    target = sets_for_volume(program.weekly_volume_target, frequency)
    if all(p.target_sets == target for p in prescriptions):
        return False
    volumes = [v for v in range(VOLUME_MIN, VOLUME_MAX + 1)
               if sets_for_volume(v, frequency) == DEFAULT_TARGET_SETS]
    if not volumes:
        return False
    with transaction.atomic():
        program.weekly_volume_target = max(volumes)
        program.save(update_fields=["weekly_volume_target"])
        regenerate_volume(program)
    return True


def set_weekly_volume(user, program, volume) -> dict:
    """Set ``weekly_volume_target`` (VOLUME_MIN–VOLUME_MAX) and regenerate every
    pattern. Raises ``ValueError`` out of range."""
    if isinstance(volume, bool):
        raise ValueError(_("Weekly volume must be a whole number of sets."))
    try:
        number = float(volume)
    except (TypeError, ValueError):
        raise ValueError(_("Weekly volume must be a whole number of sets.")) from None
    if not math.isfinite(number) or number != int(number):
        raise ValueError(_("Weekly volume must be a whole number of sets."))
    volume = int(number)
    if not VOLUME_MIN <= volume <= VOLUME_MAX:
        raise ValueError(_("Weekly volume must be between %(min)s and %(max)s sets.")
                         % {"min": VOLUME_MIN, "max": VOLUME_MAX})
    previous = program.weekly_volume_target
    with transaction.atomic():
        program.weekly_volume_target = volume
        program.save(update_fields=["weekly_volume_target"])
        changed = regenerate_volume(program)
    return {"weekly_volume_target": volume, "changed": len(changed),
            "direction": _direction(previous, volume)}


def _direction(before, after, inverted=False):
    """``up`` / ``down`` / ``same`` — the PostHog enum. ``inverted`` for assisted
    bands, where a lower level is harder."""
    if before is None or after is None or before == after:
        return "same"
    up = after > before
    return "up" if up != inverted else "down"


def _rewrite_open_sets(user, prescriptions, skip_logged=False) -> None:
    """Bring today's open session onto ``prescriptions`` as they now stand
    (exercise, set count, reps, load). With ``skip_logged`` a movement that has
    a logged value is left alone; callers that refuse instead check first."""
    session = resumable_session(user)
    if session is None or not prescriptions:
        return
    profile = get_or_create_equipment_profile(user)
    rows = list(session.set_logs.filter(prescribed_exercise__in=prescriptions))
    by_presc = {}
    for row in rows:
        by_presc.setdefault(row.prescribed_exercise_id, []).append(row)
    for presc in prescriptions:
        open_rows = by_presc.get(presc.pk)
        if not open_rows:
            continue
        if skip_logged and any(r.actual_reps is not None or r.actual_load is not None for r in open_rows):
            continue
        session.set_logs.filter(prescribed_exercise=presc).delete()
        targets = _block_targets(profile, presc.exercise, presc)
        for set_index in range(targets["sets"]):
            is_amrap = set_index == targets["sets"] - 1
            SetLog.objects.create(
                session=session,
                prescribed_exercise=presc,
                exercise=presc.exercise,
                set_index=set_index,
                expected_reps=targets["reps_max"] if is_amrap else targets["reps_min"],
                expected_load=targets["load"],
                is_amrap=is_amrap,
            )


def chain_map_for(pattern_ids) -> dict:
    """``{exercise_id: chain_key}`` for every exercise of ``pattern_ids``.

    A chain is a connected component of the ``progression``/``regression`` links,
    so a pattern's bodyweight ladder and its loaded ladder are separate chains —
    except on a single-ladder pattern (lower), whose rungs form one chain.
    Rungs sharing a ladder position via ``variant_group`` (Pull-up / Chin-up) are
    unioned into the same chain: only the overhand row is guaranteed to be what
    neighbouring rungs link to, and ``select_grip_variant`` alternates grips day
    to day, so counting them apart would halve a chain's tally.

    One query plus in-memory union-find — never a walk per prescription.
    """
    if not pattern_ids:
        return {}
    rows = list(
        Exercise.objects.filter(pattern_id__in=pattern_ids).values(
            "uuid", "pattern_id", "progression_id", "regression_id", "variant_group"
        )
    )
    parent = {r["uuid"]: r["uuid"] for r in rows}

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a, b):
        if b is None or a not in parent or b not in parent:
            return
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    for r in rows:
        union(r["uuid"], r["progression_id"])
        union(r["uuid"], r["regression_id"])
    # Variants share a ladder position → same chain.
    by_position = {}
    for r in rows:
        if not r["variant_group"]:
            continue
        key = (r["pattern_id"], r["variant_group"])
        if key in by_position:
            union(by_position[key], r["uuid"])
        else:
            by_position[key] = r["uuid"]

    return {r["uuid"]: find(r["uuid"]) for r in rows}


def chain_event_counts(user, chain_of, since_days=CHAIN_EVENT_WINDOW_DAYS) -> dict:
    """``{chain_key: number of recent usage events}``.

    One event is one distinct *completed* session in which any exercise of that
    chain was actually worked (a ``SetLog`` with at least one rep — or, for
    holds, one second, since timed moves store seconds in ``actual_reps``).
    Counting distinct sessions rather than sets keeps a four-set movement from
    reading as four times as used as a one-set movement.

    **Every** completed session counts. There is only one day now, so there is no
    longer a subset of sessions that would flatten the tally by training every
    pattern equally — and a chain the user trained via a ⇄ swap must weigh the
    same as one they trained from the prescription. Sessions that are open but
    unlogged have a null ``performed_at`` and are excluded by the window.
    """
    if not chain_of:
        return {}
    cutoff = timezone.now() - timedelta(days=since_days)
    rows = (
        SetLog.objects.filter(
            session__user=user,
            session__status=WorkoutSession.Status.COMPLETED,
            session__performed_at__gte=cutoff,
            actual_reps__gte=1,
        )
        .values_list("exercise_id", "session_id")
        .distinct()
    )
    sessions_by_chain = {}
    for exercise_id, session_id in rows:
        chain = chain_of.get(exercise_id)
        if chain is not None:
            sessions_by_chain.setdefault(chain, set()).add(session_id)
    return {chain: len(sessions) for chain, sessions in sessions_by_chain.items()}


def select_day_prescriptions(user, program_day: ProgramDay) -> list:
    """The prescriptions to actually train on ``program_day``, in display order.

    The day prescribes every pattern but trains only the ``DAILY_PATTERN_COUNT``
    whose progression chains have the fewest usage events in the trailing
    ``CHAIN_EVENT_WINDOW_DAYS`` — the rest are dropped, and rotate back in on
    their own as the counts shift. This applies to every program: there is one
    day, so the bias toward least-trained movements is the only thing deciding
    what today looks like.

    Counting per chain rather than per exercise means climbing a ladder carries
    the tally forward — reps logged on Archer Push-up still count once the
    prescription has advanced to Typewriter Push-up. A chain never used in the
    window counts zero, so it is always kept; ties break by the day's own display
    order for determinism.

    A prescription the user cannot perform at all is never returned — the day
    trains one fewer pattern instead.
    """
    if program_day.program.user_id != user.pk:
        raise PermissionDenied("program_day belongs to another user")
    owned = owned_equipment_keys_for(user)
    blocked = blocked_exercise_ids(user)
    prescriptions = [
        p
        for p in program_day.prescriptions.select_related("exercise", "pattern")
        .prefetch_related(
            "exercise__required_equipment", "exercise__alternative_equipment"
        )
        if is_performable(p.exercise, owned, blocked)
    ]
    if len(prescriptions) <= DAILY_PATTERN_COUNT:
        return prescriptions

    # Chains are keyed off each prescription's *current* exercise, which
    # progression/equipment changes repoint in place.
    chain_of = chain_map_for({p.exercise.pattern_id for p in prescriptions})
    counts = chain_event_counts(user, chain_of)
    least_used = sorted(
        prescriptions,
        key=lambda p: (counts.get(chain_of.get(p.exercise_id), 0), p.order),
    )[:DAILY_PATTERN_COUNT]
    keep = {p.pk for p in least_used}
    # Preserve the day's natural order — this filters the day, it doesn't reorder.
    return [p for p in prescriptions if p.pk in keep]


# ─────────────────────────────────────────────────────────────────────────────
# The ephemeral plan
#
# Opening Today must not write. The plan is computed, handed to the client with
# synthetic set ids, and only becomes a WorkoutSession once the user logs a real
# value — otherwise every page load would leave an empty session behind.
# ─────────────────────────────────────────────────────────────────────────────

# Sets of a pattern before any volume applies, and what ``align_volume`` resets
# to. A ⇄ swap follows the program's volume (``program_sets``).
DEFAULT_TARGET_SETS = 3


# ─────────────────────────────────────────────────────────────────────────────
# "Today" is the date on the device in use (#56)
#
# The web client sends its IANA zone in ``X-Cauldron-Timezone`` on every Forge
# call; ``DeviceTimezoneMixin`` (api.py) scopes it to the request here. MCP calls
# have no device and fall back to ``CauldronProfile.timezone``. The header never
# writes the profile: that stays the user's own setting.
# ─────────────────────────────────────────────────────────────────────────────

DEFAULT_TIMEZONE = "America/Mexico_City"
_DEVICE_ZONE = contextvars.ContextVar("forge_device_zone", default=None)


def _valid_zone(name):
    """``ZoneInfo`` for an IANA name, or ``None`` for anything else."""
    if not name or not isinstance(name, str) or len(name) > 64:
        return None
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError, TypeError):
        return None


@contextmanager
def device_timezone(name):
    """Scope the device's zone to a request (an invalid or missing name is ignored)."""
    token = _DEVICE_ZONE.set(_valid_zone(name))
    try:
        yield
    finally:
        _DEVICE_ZONE.reset(token)


def local_zone(user, tz_name=None):
    """The zone "today" is read in: ``tz_name`` if valid, else the request's
    device zone, else the profile's, else ``DEFAULT_TIMEZONE``."""
    zone = _valid_zone(tz_name) or _DEVICE_ZONE.get()
    if zone is not None:
        return zone
    cached = getattr(user, "_forge_profile_zone", None)
    if cached is None:
        name = CauldronProfile.objects.filter(user=user).values_list("timezone", flat=True).first()
        cached = _valid_zone(name) or ZoneInfo(DEFAULT_TIMEZONE)
        user._forge_profile_zone = cached
    return cached


def local_today(user, tz_name=None):
    """Today's date for ``user`` on the device in use (see ``local_zone``)."""
    return timezone.now().astimezone(local_zone(user, tz_name)).date()


# Everything ``WorkoutSessionSerializer`` reads per set (#129).
SESSION_DISPLAY_PREFETCH = (
    "set_logs__exercise__pattern",
    "set_logs__exercise__muscles",
    "set_logs__exercise__required_equipment",
    "set_logs__prescribed_exercise",
)


def session_for_display(session, reuse_prefetch=False):
    """``session`` (or its pk) re-read with everything the serializer touches,
    so serializing it costs the same queries for 3 sets as for 12.
    ``reuse_prefetch`` keeps a session a read-only list already loaded with
    ``SESSION_DISPLAY_PREFETCH`` (never after a write: that cache is stale)."""
    if reuse_prefetch and "set_logs" in getattr(session, "_prefetched_objects_cache", {}):
        return session
    pk = getattr(session, "pk", session)
    return (
        WorkoutSession.objects.select_related("program_day", "user")
        .prefetch_related(*SESSION_DISPLAY_PREFETCH)
        .get(pk=pk)
    )


def active_day(user):
    """The single ProgramDay served to ``user``, or ``None`` with no program.

    Always ``day_index=0``. Older multi-day programs keep their days 1..N in the
    database — history references them — but they are never served again.
    """
    program = Program.objects.filter(user=user, is_active=True).first()
    if program is None:
        return None
    return ProgramDay.objects.filter(program=program, day_index=0).first()


def resumable_session(user) -> "WorkoutSession | None":
    """An unfinished session already scheduled for today, if there is one.

    Reopening Today must return the work in progress — logged values and any
    exercises swapped in — rather than a fresh plan that would orphan it.
    """
    return (
        WorkoutSession.objects.filter(
            user=user,
            scheduled_for=local_today(user),
            status=WorkoutSession.Status.PLANNED,
        )
        .order_by("-created_at")
        .first()
    )


def _block_targets(profile, exercise, presc=None, sets=DEFAULT_TARGET_SETS) -> dict:
    """Sets / rep targets / load / rest for one movement on the plan.

    With a prescription behind it those come from the prescription. Without one
    — a ⇄ swap — they come from the exercise itself: a swapped-in movement
    inherits nothing from the movement it replaced. Its ``sets`` are the
    program's (``program_sets``), passed in by the caller.
    """
    if presc is not None:
        return {
            "sets": presc.target_sets,
            "reps_min": presc.target_reps_min,
            "reps_max": presc.target_reps_max,
            "load": presc.target_load,
            "rest": presc.target_rest_seconds,
        }
    reps_min, reps_max = progression.rep_targets_for(
        exercise, exercise.rep_range_min, exercise.rep_range_max
    )
    return {
        "sets": sets,
        "reps_min": reps_min,
        "reps_max": reps_max,
        "load": _initial_load(profile, exercise),
        "rest": exercise.rest_seconds,
    }


def _planned_sets(profile, exercise, presc, session, synthetic_key):
    """Unsaved SetLog rows for one movement, ids stamped ``<key>:<set_index>``."""
    targets = _block_targets(profile, exercise, presc)
    rows = []
    for set_index in range(targets["sets"]):
        is_amrap = set_index == targets["sets"] - 1
        row = SetLog(
            session=session,
            prescribed_exercise=presc,
            exercise=exercise,
            set_index=set_index,
            expected_reps=targets["reps_max"] if is_amrap else targets["reps_min"],
            expected_load=targets["load"],
            is_amrap=is_amrap,
        )
        # Synthetic, non-persisted id. The client keys its inputs off this until
        # the session is written, then re-keys onto the real uuids.
        row.uuid = f"{synthetic_key}:{set_index}"
        rows.append(row)
    return rows


def build_today_plan(user, program_day: ProgramDay) -> list:
    """The plan for ``program_day`` as unsaved SetLog rows — **no DB write**.

    The least-trained patterns, the weaker grip on split rungs: what
    ``create_session_from_plan`` persists once the user logs a value. It does
    not reconcile equipment: reconciliation writes, and a read path must not.
    ``select_day_prescriptions`` already hides anything unperformable.
    """
    profile = get_or_create_equipment_profile(user)
    session = WorkoutSession(
        user=user,
        program_day=program_day,
        scheduled_for=local_today(user),
        status=WorkoutSession.Status.PLANNED,
    )
    rows = []
    for presc in select_day_prescriptions(user, program_day):
        exercise = select_grip_variant(user, presc.exercise)
        rows.extend(_planned_sets(profile, exercise, presc, session, str(presc.uuid)))
    # The serializer lists each set's muscles: one query for the plan, not per row.
    prefetch_related_objects([r.exercise for r in rows], "muscles")
    return rows


def create_session_from_plan(user, program_day: ProgramDay, plan_sets, *, channel=None) -> WorkoutSession:
    """``get_or_create_session_from_plan`` without the ``created`` flag."""
    return get_or_create_session_from_plan(user, program_day, plan_sets, channel=channel)[0]


@transaction.atomic
def get_or_create_session_from_plan(user, program_day: ProgramDay, plan_sets, *, channel=None):
    """Persist the on-screen plan as a real session, on the first logged value.

    ``plan_sets`` is the client's snapshot: one entry per set, carrying
    ``exercise`` (uuid), ``prescription`` (uuid or null for a ⇄ swap) and
    ``set_index``. The *targets* are recomputed here from the prescription (or,
    for a swap, from the exercise itself) rather than trusted from the request —
    the client may only choose which movements are on the day, never what the
    program prescribes for them.

    Raises ``ValueError`` if the snapshot is empty or names a prescription that
    is not on this day. ``channel`` marks where the session came from (web/MCP).

    One planned session per user and day (#56, ``one_planned_session_per_day``):
    when a racing request already wrote today's, that one is returned and this
    snapshot is discarded. Returns ``(session, created)``.
    """
    sync_program_equipment(user)

    # Collapse the per-set snapshot to its movement blocks, preserving order.
    # Ids are parsed here rather than fed straight to a uuid lookup, which would
    # raise on anything malformed instead of reporting a bad request.
    def _uuid_or_none(value):
        try:
            return str(uuid.UUID(str(value)))
        except (TypeError, ValueError, AttributeError):
            return None

    blocks = []
    seen = set()
    swapped_from = {}  # exercise uuid -> prescription uuid a pre-save ⇄ swap replaced (#23)
    for entry in plan_sets or []:
        if not isinstance(entry, dict):
            continue
        exercise_uuid = _uuid_or_none(entry.get("exercise"))
        if exercise_uuid is None:
            continue
        presc_uuid = None
        if entry.get("prescription"):
            presc_uuid = _uuid_or_none(entry["prescription"])
            if presc_uuid is None:
                # Don't silently demote a garbled prescription to a free swap.
                raise ValueError(_("prescription is not on this day"))
        if presc_uuid is None and entry.get("swapped_from"):
            replaced = _uuid_or_none(entry["swapped_from"])
            if replaced is not None:
                swapped_from[exercise_uuid] = replaced
        key = (presc_uuid, exercise_uuid)
        if key in seen:
            continue
        seen.add(key)
        blocks.append(key)
    if not blocks:
        raise ValueError(_("plan is empty"))

    prescriptions = {
        str(p.uuid): p
        for p in PrescribedExercise.objects.filter(day=program_day).select_related("exercise")
    }
    exercises = {
        str(e.uuid): e
        for e in Exercise.objects.filter(uuid__in=[b[1] for b in blocks])
    }

    profile = get_or_create_equipment_profile(user)
    owned = owned_equipment_keys(profile)
    blocked = blocked_exercise_ids(user)
    today = local_today(user)
    try:
        with transaction.atomic():
            session = WorkoutSession.objects.create(
                user=user,
                program_day=program_day,
                scheduled_for=today,
                status=WorkoutSession.Status.PLANNED,
                **({"channel": channel} if channel else {}),
            )
    except IntegrityError:
        existing = WorkoutSession.objects.filter(
            user=user, scheduled_for=today, status=WorkoutSession.Status.PLANNED
        ).first()
        if existing is None:
            raise
        return existing, False
    rows = []
    for presc_uuid, exercise_uuid in blocks:
        exercise = exercises.get(str(exercise_uuid))
        if exercise is None:
            continue
        presc = None
        if presc_uuid:
            presc = prescriptions.get(str(presc_uuid))
            if presc is None:
                raise ValueError(_("prescription is not on this day"))
            # The only movement a prescription may be logged against is its own
            # rung — or a grip variant of it, which is the same ladder position
            # and what ``select_grip_variant`` puts on the plan. Anything else
            # would let the client pair a hard movement's targets with an easy
            # movement's name.
            same_rung = (
                exercise.pk == presc.exercise_id
                or (
                    exercise.pattern_id == presc.exercise.pattern_id
                    and exercise.difficulty_rank == presc.exercise.difficulty_rank
                )
            )
            if not same_rung:
                raise ValueError(_("that movement is not what this prescription trains"))
        elif not is_performable(exercise, owned, blocked):
            # A block with no prescription is a ⇄ swap, and gets the same gate
            # the swap endpoint applies.
            raise ValueError(_("you cannot perform that movement"))
        targets = _block_targets(profile, exercise, presc)
        for set_index in range(targets["sets"]):
            is_amrap = set_index == targets["sets"] - 1
            replaced = None if presc else prescriptions.get(swapped_from.get(str(exercise_uuid)))
            rows.append(SetLog(
                session=session,
                prescribed_exercise=presc,
                swapped_from=replaced,
                exercise=exercise,
                set_index=set_index,
                expected_reps=targets["reps_max"] if is_amrap else targets["reps_min"],
                expected_load=targets["load"],
                is_amrap=is_amrap,
            ))
    SetLog.objects.bulk_create(rows)  # one INSERT however many sets (#129)
    return session, True


# ─────────────────────────────────────────────────────────────────────────────
# ⇄ Change — swap a movement for one from a less-trained chain
# ─────────────────────────────────────────────────────────────────────────────


class SetsAlreadyLogged(Exception):
    """Raised when a swap would discard sets the user has already logged."""


def _current_rung_on_chain(chain_exercises, placement, prescribed=None):
    """Where the user stands on a chain.

    The live prescription wins — it is the source of truth once the engine or the
    user (``set_rung``) has moved it. Without one on this chain, the assessment
    placement if it is on this chain and still eligible; otherwise the chain's
    lowest eligible rung."""
    for candidate in (prescribed, placement):
        if candidate is None:
            continue
        for ex in chain_exercises:
            if ex.pk == candidate.pk:
                return ex
    return min(chain_exercises, key=lambda e: (e.difficulty_rank, e.name))


def swap_candidates(user) -> dict:
    """Every progression chain the user could train instead, least-trained first.

    ``{"candidates": [...], "chains": {exercise_uuid: chain_key}}``.

    One candidate per chain — not per exercise — because a chain is the unit the
    day rotates over. Each carries the chain's pattern, the rung the user is
    currently at on it, that rung's own targets, and how many completed sessions
    in the trailing window worked it. Chains with no equipment-eligible,
    unblocked rung are omitted entirely.

    Which of these are actually offered is the client's call: it drops the chains
    already on screen, including ones put there by an earlier swap. ``chains``
    is what lets it do that — an on-screen movement may sit at a different rung
    of a chain than the one offered here, so matching on exercise alone would
    offer a chain the user is already training.
    """
    profile = get_or_create_equipment_profile(user)
    owned = owned_equipment_keys(profile)
    blocked = blocked_exercise_ids(user)
    sets = program_sets(user)

    pattern_ids = set(MovementPattern.objects.values_list("uuid", flat=True))
    chain_of = chain_map_for(pattern_ids)
    counts = chain_event_counts(user, chain_of)

    # Where the last completed Trial placed the user, keyed by chain.
    placement_by_chain = {}
    last_trial = (
        AssessmentSession.objects.filter(user=user, completed_at__isnull=False)
        .order_by("-completed_at")
        .first()
    )
    if last_trial is not None:
        for result in last_trial.results.select_related("placed_exercise"):
            placed = result.placed_exercise
            if placed is not None:
                placement_by_chain.setdefault(chain_of.get(placed.pk), placed)

    # Where the live program has the user, keyed by chain — outranks the Trial.
    prescribed_by_chain = {}
    for presc in _live_prescriptions(user):
        prescribed_by_chain.setdefault(chain_of.get(presc.exercise_id), presc.exercise)

    eligible_by_chain = {}
    for ex in Exercise.objects.select_related("pattern").prefetch_related(
        "required_equipment", "alternative_equipment"
    ):
        chain = chain_of.get(ex.pk)
        if chain is None or not is_performable(ex, owned, blocked):
            continue
        eligible_by_chain.setdefault(chain, []).append(ex)

    candidates = []
    for chain, exercises in eligible_by_chain.items():
        current = _current_rung_on_chain(
            exercises, placement_by_chain.get(chain), prescribed_by_chain.get(chain)
        )
        # Bar pull-up chains present as the grip the Forge would schedule today.
        current = select_grip_variant(user, current)
        targets = _block_targets(profile, current, None, sets)
        band = loads.implement_for(profile, current) == "bands"
        candidates.append(
            {
                "chain_key": str(chain),
                "pattern_key": current.pattern.key,
                "pattern_name": current.pattern.name,
                "exercise": str(current.uuid),
                "exercise_name": current.name,
                "is_timed": current.is_timed,
                "is_unilateral": current.is_per_side,
                "video_url": current.video_url,
                "cues": current.cues,
                "target_sets": targets["sets"],
                "target_reps_min": targets["reps_min"],
                "target_reps_max": targets["reps_max"],
                "target_load": targets["load"],
                "load_unit": "band" if band else profile.load_unit,
                "band_labels": list(profile.band_levels or []) if band else None,
                "target_rest_seconds": targets["rest"],
                "event_count": counts.get(chain, 0),
            }
        )
    # Least-trained first; name tie-breaks keep the list stable between calls.
    candidates.sort(key=lambda c: (c["event_count"], c["pattern_name"], c["exercise_name"]))
    return {
        "candidates": candidates,
        "chains": {str(ex): str(chain) for ex, chain in chain_of.items()},
    }


@transaction.atomic
def swap_session_exercise(session: WorkoutSession, from_exercise, to_exercise) -> None:
    """Replace ``from_exercise`` on a *persisted* session with ``to_exercise``.

    The replacement uses the new exercise's own sets, rep targets, rest and load
    — nothing is inherited — and carries no ``prescribed_exercise``, so the
    progression engine skips it while the muscle map, volume analytics and chain
    event counts still see the work.

    Raises ``SetsAlreadyLogged`` if any set being replaced already has a value,
    and ``ValueError`` if the swap does not apply to this session.
    """
    rows = list(session.set_logs.filter(exercise=from_exercise))
    if not rows:
        raise ValueError(_("that movement is not on this session"))
    if any(r.actual_reps is not None or r.actual_load is not None for r in rows):
        raise SetsAlreadyLogged(_("that movement already has logged sets"))
    if session.set_logs.filter(exercise=to_exercise).exists():
        raise ValueError(_("that movement is already on this session"))

    owned = owned_equipment_keys_for(session.user)
    if not is_performable(to_exercise, owned, blocked_exercise_ids(session.user)):
        raise ValueError(_("you cannot perform that movement"))

    profile = get_or_create_equipment_profile(session.user)
    # The session's own program, which may no longer be the active one.
    program = session.program_day.program if session.program_day_id else None
    targets = _block_targets(profile, to_exercise, None, _sets_of(program))
    # Remember what was replaced (#23) — through a chain of swaps too.
    swapped_from_id = rows[0].prescribed_exercise_id or rows[0].swapped_from_id
    session.set_logs.filter(exercise=from_exercise).delete()
    for set_index in range(targets["sets"]):
        is_amrap = set_index == targets["sets"] - 1
        SetLog.objects.create(
            session=session,
            prescribed_exercise=None,
            swapped_from_id=swapped_from_id,
            exercise=to_exercise,
            set_index=set_index,
            expected_reps=targets["reps_max"] if is_amrap else targets["reps_min"],
            expected_load=targets["load"],
            is_amrap=is_amrap,
        )


# ─────────────────────────────────────────────────────────────────────────────
# Set my rung — move a prescription to any rung of its chain, up or down
# ─────────────────────────────────────────────────────────────────────────────


class UnreadyForRung(Exception):
    """Raised when a climb targets a rung the user's last Trial doesn't support
    and they haven't confirmed. ``payload`` quantifies the gap for the client."""

    def __init__(self, payload):
        super().__init__(_("your last Trial doesn't support that rung yet"))
        self.payload = payload


def _is_unready(current, target, trial_score) -> bool:
    """A climb past what the Trial supports. Descending never warns, and a
    lateral move between same-rank rungs never warns (they share a threshold).
    With no Trial score for the pattern there is nothing to warn against."""
    return (
        trial_score is not None
        and target.difficulty_rank > current.difficulty_rank
        and target.placement_threshold > trial_score
    )


def _same_rung(a, b) -> bool:
    """The same ladder position: the same exercise, or another variant of the same
    group (the other grip of a bar pull-up, which ``select_grip_variant``
    alternates day to day anyway)."""
    return a.pk == b.pk or (
        bool(a.variant_group)
        and a.variant_group == b.variant_group
        and a.pattern_id == b.pattern_id
    )


def _chain_rungs(chain_of, chain, owned, blocked) -> list:
    """Every rung of ``chain`` the user can perform, easiest first.

    ``chain_map_for`` already walked the progression/regression links (and unioned
    grip variants), so a single-ladder pattern returns its whole mixed ladder
    rather than one mode's slice."""
    members = [ex_id for ex_id, key in chain_of.items() if key == chain]
    rungs = Exercise.objects.filter(pk__in=members).prefetch_related(
        "required_equipment", "alternative_equipment"
    )
    return sorted(
        (ex for ex in rungs if is_performable(ex, owned, blocked)),
        key=lambda e: (e.difficulty_rank, e.grip != Exercise.Grip.OVERHAND, e.name),
    )


def _rung_entry(presc, chain_prescriptions, rungs, trial_score, anchor) -> dict:
    current = presc.exercise
    return {
        "prescription": str(presc.uuid),
        "prescriptions": [str(p.uuid) for p in chain_prescriptions],
        "pattern_key": current.pattern.key,
        "pattern_name": current.pattern.name,
        "current": str(current.uuid),
        "current_name": current.name,
        "trial_score": trial_score,
        "anchor_name": anchor.name if anchor else None,
        "anchor_is_timed": anchor.is_timed if anchor else False,
        "options": [
            {
                "exercise": str(ex.uuid),
                "name": ex.name,
                "difficulty_rank": ex.difficulty_rank,
                "progression_mode": ex.progression_mode,
                "placement_threshold": ex.placement_threshold,
                "is_timed": ex.is_timed,
                "is_per_side": ex.is_per_side,
                "is_current": _same_rung(ex, current),
                "unready": _is_unready(current, ex, trial_score),
            }
            for ex in rungs
        ],
    }


def _anchor_for(pattern_id, owned=None, blocked=()):
    """The pattern's Trial anchor — the HIGHEST-rank anchor the user can perform.

    Six patterns carry exactly one anchor, so this is that row whatever ``owned``
    says. Grip carries two (Dead Hang, plus Towel Wring Hold for users with
    nowhere to hang): the hardest performable one wins, and the fallback is only
    reached when the hang is out of equipment reach. With no ``owned`` set the
    highest-rank anchor is returned without filtering.
    """
    anchors = list(
        Exercise.objects.filter(
            pattern_id=pattern_id, is_assessment_anchor=True
        ).prefetch_related("required_equipment", "alternative_equipment")
    )
    if not anchors:
        return None
    anchors.sort(key=lambda e: e.difficulty_rank)
    if owned is not None:
        performable = [e for e in anchors if is_performable(e, owned, blocked)]
        if performable:
            return performable[-1]
    return anchors[-1]


def rung_overview(user) -> dict:
    """Every chain the live program trains, with the rungs the user may move to.

    ``{"chains": [entry, ...], "by_exercise": {exercise_uuid: prescription_uuid}}``
    — one entry per chain (a pattern prescribed on several days still shows once;
    ``set_rung`` moves all of them). ``by_exercise`` maps every offered rung to
    the prescription that would move, which is what lets the skill tree turn a tap
    on any rung into a rung change.
    """
    owned = owned_equipment_keys_for(user)
    blocked = blocked_exercise_ids(user)
    live = [p for p in _live_prescriptions(user) if is_performable(p.exercise, owned, blocked)]
    if not live:
        return {"chains": [], "by_exercise": {}}
    chain_of = chain_map_for({p.exercise.pattern_id for p in live})

    by_chain = {}
    for presc in live:
        by_chain.setdefault(chain_of.get(presc.exercise_id), []).append(presc)

    chains, by_exercise = [], {}
    for chain, prescriptions in by_chain.items():
        # The served day (index 0) is the reference — it is what Today's ⇅ posts
        # from, so the flags here match the 409 the server would return.
        presc = min(prescriptions, key=lambda p: (p.day.day_index, p.order))
        pattern_id = presc.exercise.pattern_id
        entry = _rung_entry(
            presc,
            prescriptions,
            _chain_rungs(chain_of, chain, owned, blocked),
            latest_trial_score(user.pk, pattern_id),
            _anchor_for(pattern_id, owned, blocked),
        )
        chains.append(entry)
        for option in entry["options"]:
            by_exercise[option["exercise"]] = entry["prescription"]
    return {"chains": chains, "by_exercise": by_exercise}


def rung_options(user, presc) -> dict:
    """The rungs ``presc`` may move to, for the picker (see ``_rung_entry``)."""
    owned = owned_equipment_keys_for(user)
    blocked = blocked_exercise_ids(user)
    pattern_id = presc.exercise.pattern_id
    chain_of = chain_map_for({pattern_id})
    chain = chain_of.get(presc.exercise_id)
    siblings = [p for p in _live_prescriptions(user) if chain_of.get(p.exercise_id) == chain]
    return _rung_entry(
        presc,
        siblings,
        _chain_rungs(chain_of, chain, owned, blocked),
        latest_trial_score(user.pk, pattern_id),
        _anchor_for(pattern_id, owned, blocked),
    )


@transaction.atomic
def set_rung(user, presc, target, confirm_unready=False) -> dict:
    """Move every live prescription on ``presc``'s chain to ``target``.

    Program-wide on purpose: a pattern prescribed on several days would otherwise
    leave the user on the old rung for the rest. Each prescription is re-derived
    for the new rung (rep targets, load, rest) with ``sessions_at_top`` reset and
    any parked unlock cleared — the engine then climbs from the new position one
    rung at a time. The Trial result is left alone as the historical record.

    An unfinished session for today is brought along too: its untouched sets for
    those prescriptions are rewritten onto the new rung, so reopening Today shows
    the change. If any of them already has a logged value the move is refused, as
    the ⇄ swap does.

    Raises ``ValueError`` when ``target`` is not a performable rung of this chain,
    ``UnreadyForRung`` for an unconfirmed climb past the latest Trial, and
    ``SetsAlreadyLogged``. Returns ``{"exercise": target, "applied_to": n,
    "direction": up|down|same}`` and regenerates the pattern's sets (#109).
    """
    profile = get_or_create_equipment_profile(user)
    owned = owned_equipment_keys(profile)
    blocked = blocked_exercise_ids(user)
    pattern_id = presc.exercise.pattern_id
    chain_of = chain_map_for({pattern_id})
    chain = chain_of.get(presc.exercise_id)
    if chain is None or chain_of.get(target.pk) != chain:
        raise ValueError(_("that rung is not on this ladder"))
    if not is_performable(target, owned, blocked):
        raise ValueError(_("you cannot perform that movement"))

    trial_score = latest_trial_score(user.pk, pattern_id)
    if not confirm_unready and _is_unready(presc.exercise, target, trial_score):
        anchor = _anchor_for(pattern_id, owned, blocked)
        raise UnreadyForRung(
            {
                "required": target.placement_threshold,
                "your_trial": trial_score,
                "pattern": target.pattern.name,
                "pattern_key": target.pattern.key,
                "exercise": target.name,
                "anchor": anchor.name if anchor else None,
                "is_timed": anchor.is_timed if anchor else False,
            }
        )

    # Already on that rung (or its other grip) → leave it alone: re-pointing would
    # wipe earned progress (sessions_at_top, a parked unlock) for no move at all.
    prescriptions = [
        p
        for p in _live_prescriptions(user)
        if chain_of.get(p.exercise_id) == chain and not _same_rung(p.exercise, target)
    ]
    if not prescriptions:
        return {"exercise": target, "applied_to": 0, "direction": "same"}

    session = resumable_session(user)
    open_rows = (
        list(session.set_logs.filter(prescribed_exercise__in=prescriptions))
        if session is not None
        else []
    )
    if any(r.actual_reps is not None or r.actual_load is not None for r in open_rows):
        raise SetsAlreadyLogged(_("that movement already has logged sets"))

    direction = _direction(presc.exercise.difficulty_rank, target.difficulty_rank)
    for p in prescriptions:
        p.pending_progression = None
        _repoint_prescription(p, target, profile)
    # Today's sets follow the new rung first; the volume pass then reloads the
    # prescriptions and adjusts the set count where it changed.
    _rewrite_open_sets(user, prescriptions)
    regenerate_volume(prescriptions[0].day.program, {pattern_id})
    return {"exercise": target, "applied_to": len(prescriptions), "direction": direction}


@transaction.atomic
def set_load(user, presc, load) -> dict:
    """Set the load every live prescription of ``presc``'s exercise trains with.

    The value snaps silently DOWN to the nearest buildable load (UP when only
    the disc-per-side cap blocks it; below the
    lightest → the lightest). Bands take a level index the user owns; on an
    assisted rung the index keeps its meaning (a lower level is more help).
    ``sessions_at_top`` resets and a parked unlock clears; today's untouched
    sets follow. Raises ``ValueError`` (difficulty-mode movement, nothing
    buildable, a non-positive load, a band level not owned) and
    ``SetsAlreadyLogged``. Returns ``{"load", "snapped_from", "applied_to",
    "direction"}`` — ``snapped_from`` is the asked value when it moved, else None.
    """
    exercise = presc.exercise
    if exercise.progression_mode != Exercise.ProgressionMode.LOAD:
        raise ValueError(_("This movement progresses by difficulty, not by load."))
    profile = get_or_create_equipment_profile(user)
    options = progression.available_loads(profile, exercise)
    if not options:
        raise ValueError(_("You have no equipment that loads this movement."))
    try:
        value = float(load)
    except (TypeError, ValueError):
        raise ValueError(_("Enter a number.")) from None
    if not math.isfinite(value):
        raise ValueError(_("Enter a number."))
    if loads.implement_for(profile, exercise) == "bands":
        if value != int(value) or value not in options:
            raise ValueError(_("That isn't a band level you own."))
        snapped = value
    else:
        if value <= 0:
            raise ValueError(_("Enter a load above 0."))
        if progression.blocked_by_plate_cap(profile, exercise, value):
            # Buildable from their plates, but not within the discs a side
            # takes: the next load that fits, not a lighter one.
            snapped = progression.next_load_at_or_above(options, value)
        else:
            below = [o for o in options if o <= value]
            snapped = max(below) if below else min(options)

    # Already on that load → leave it alone, as set_rung does for the same rung:
    # resetting would wipe sessions_at_top and a parked unlock for no change.
    prescriptions = [
        p for p in _live_prescriptions(user)
        if p.exercise_id == exercise.pk and p.target_load != snapped
    ]
    session = resumable_session(user)
    if session is not None and session.set_logs.filter(prescribed_exercise__in=prescriptions).filter(
        Q(actual_reps__isnull=False) | Q(actual_load__isnull=False)
    ).exists():
        raise SetsAlreadyLogged(_("that movement already has logged sets"))

    direction = _direction(presc.target_load, snapped, inverted=getattr(exercise, "is_assisted", False))
    if not prescriptions:
        return {"load": snapped, "snapped_from": value if snapped != value else None,
                "applied_to": 0, "direction": "same"}
    for p in prescriptions:
        p.target_load = snapped
        p.sessions_at_top = 0
        p.pending_progression = None
        p.save(update_fields=["target_load", "sessions_at_top", "pending_progression"])
    _rewrite_open_sets(user, prescriptions)
    if prescriptions:
        regenerate_volume(prescriptions[0].day.program, {exercise.pattern_id})
    return {
        "load": snapped,
        "snapped_from": value if snapped != value else None,
        "applied_to": len(prescriptions),
        "direction": direction,
    }


def _int_or_none(v):
    if v in (None, ""):
        return None
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


# Upper bound on a logged load (kg or lb). Anything above is a typo, not a lift.
MAX_LOGGED_LOAD = 1000


def _load_or_none(v):
    """The user may log a weight different from the prescribed one, so this is
    free-form input and gets the same treatment as reps: junk and negatives
    become None rather than being persisted verbatim."""
    if v in (None, ""):
        return None
    try:
        load = float(v)
    except (TypeError, ValueError):
        return None
    # It drives progression now, so nan/inf must not slip through as "heaviest".
    return load if math.isfinite(load) and 0 <= load <= MAX_LOGGED_LOAD else None


def snap_band_load(profile, value) -> float:
    """A band load is an index into the bands the user owns (#55): round half
    up, then clamp to ``0 … len(band_levels) - 1``."""
    top = max(0, len(profile.band_levels or []) - 1)
    return float(min(max(math.floor(value + 0.5), 0), top))


def _write_set_values(session: WorkoutSession, set_results: dict) -> None:
    """Persist actual reps/load onto ``session``'s sets in one UPDATE. No
    finalization. Any other key in a set's values (e.g. reps in reserve from an old client) is
    ignored."""
    now = timezone.now()
    changed = []
    profile = None
    implements = {}
    for set_log in session.set_logs.select_related("exercise").prefetch_related("exercise__required_equipment"):
        res = set_results.get(str(set_log.uuid))
        if not res:
            continue
        set_log.actual_reps = _int_or_none(res.get("actual_reps"))
        # The heaviest logged load feeds progression (``_progression_base_load``).
        load = _load_or_none(res.get("actual_load"))
        if load is not None:
            if profile is None:
                profile = get_or_create_equipment_profile(session.user)
            ex = set_log.exercise
            if ex.pk not in implements:
                implements[ex.pk] = loads.implement_for(profile, ex)
            if implements[ex.pk] == "bands":
                load = snap_band_load(profile, load)
        set_log.actual_load = load
        set_log.updated_at = now  # bulk_update skips auto_now
        changed.append(set_log)
    if changed:
        SetLog.objects.bulk_update(changed, ["actual_reps", "actual_load", "updated_at"])


@transaction.atomic
def save_session_values(session: WorkoutSession, set_results: dict) -> None:
    """Record values as the user types them, leaving the session ``planned``.

    This is the incremental path behind ``POST sessions/{uuid}/log/``'s sibling
    endpoint: it never runs progression and never completes the session, so a
    half-filled day survives a reload without being treated as finished.
    """
    _write_set_values(session, set_results)


def _performed_at(session: WorkoutSession):
    """When a finalized session counts as performed: now for today's, but a past
    session saved late (the unfinished-session sheet) keeps its own date. Noon,
    so the date survives display in any nearby timezone. "Today" and noon are
    both read in the device's zone (#56)."""
    zone = local_zone(session.user)
    today = timezone.now().astimezone(zone).date()
    if session.scheduled_for and session.scheduled_for < today:
        return datetime.combine(session.scheduled_for, time(12), tzinfo=zone)
    return timezone.now()


def _progression_base_load(session: WorkoutSession, presc, profile):
    """The load ``next_prescription`` should progress from, or ``None`` to keep
    the prescription's own.

    A load-mode movement progresses from the heaviest load actually logged on it
    this session when that beats the target (prescribed 5.5 kg, lifted 19.08 kg),
    snapped to something buildable. Assisted movements invert it: the *lightest*
    band logged is the hardest work done.
    """
    if presc.exercise.progression_mode != "load":
        return None
    logged = [
        v
        for v in session.set_logs.filter(prescribed_exercise=presc)
        .exclude(actual_load=None)
        .values_list("actual_load", flat=True)
    ]
    if not logged:
        return None
    pick = min if presc.exercise.is_assisted else max
    candidates = logged if presc.target_load is None else [presc.target_load, *logged]
    base = pick(candidates)
    if base == presc.target_load:
        return None
    return progression.nearest_available_load(profile, presc.exercise, base)


def _next_rung(user, exercise, owned, blocked):
    """The harder rung ``exercise`` would advance to, or ``None`` at the top of
    the user's ladder (nothing harder they can perform).

    Walks the ``progression`` links past rungs needing missing gear. When the
    walk is stopped by a block, ``substitute_for`` may still offer a harder
    stand-in. An assisted rung that ends its chain (Band-Assisted Pull-up) falls
    back to the easiest harder rung of the same pattern — the unassisted move.
    """
    prog = exercise.progression
    if prog is not None:
        target = first_performable_along(prog, "progression", owned, blocked)
        if target is None:
            sub = substitute_for(user, prog)
            if sub is not None and sub.difficulty_rank > exercise.difficulty_rank:
                target = sub
        if target is not None:
            return target
    if exercise.is_assisted:
        harder = (
            Exercise.objects.filter(
                pattern_id=exercise.pattern_id, difficulty_rank__gt=exercise.difficulty_rank
            )
            .prefetch_related("required_equipment", "alternative_equipment")
            .order_by("difficulty_rank", "created_at")
        )
        return next((e for e in harder if is_performable(e, owned, blocked)), None)
    return None


@transaction.atomic
def apply_session_log(session: WorkoutSession, set_results: dict) -> list:
    """Record actual reps/load and advance prescriptions via the engine.

    ``set_results`` maps SetLog uuid -> {"actual_reps", "actual_load"};
    for a per-side movement ``actual_reps`` is reps per side. Returns a list of human-readable progression deltas.
    """
    profile = get_or_create_equipment_profile(session.user)

    _write_set_values(session, set_results)

    session.status = WorkoutSession.Status.COMPLETED
    session.performed_at = _performed_at(session)
    session.save(update_fields=["status", "performed_at"])

    # Advance each prescription from its AMRAP set. The engine moves along the
    # full ladder, so every rung it lands on is re-checked against what the user
    # can actually do — otherwise logging a session could write back a movement
    # whose equipment they no longer own.
    deltas = []
    blocked = blocked_exercise_ids(session.user)
    owned = owned_equipment_keys(profile)
    amrap_sets = session.set_logs.filter(is_amrap=True).select_related(
        "prescribed_exercise", "prescribed_exercise__exercise"
    )
    performed_as_prescribed = set()
    for amrap in amrap_sets:
        presc = amrap.prescribed_exercise
        if presc is None or amrap.actual_reps is None:
            continue
        # The AMRAP may have been logged on a grip variant (the weaker grip the
        # Forge scheduled today) while ``presc`` tracks the shared rung. Drive the
        # rung from the stronger grip so a weak-grip day never demotes/stalls it.
        reps = effective_progression_reps(session.user, amrap.exercise, amrap.actual_reps)
        performed_as_prescribed.add(presc.pk)
        presc.sessions_swapped_down = 0  # done as prescribed: the swap-down run ends (#23)
        base_load = _progression_base_load(session, presc, profile)
        if base_load is not None:
            presc.target_load = base_load
        new = progression.next_prescription(
            presc, reps, profile, next_rung=_next_rung(session.user, presc.exercise, owned, blocked)
        )

        # Earned a harder rung → don't climb automatically. Park it as a pending
        # "unlock" the user must Accept/Deny, and hold at the current rung.
        if new.advanced:
            target = new.exercise
            if not is_performable(target, owned, blocked):
                target = (
                    first_performable_along(target, "progression", owned, blocked)
                    or substitute_for(session.user, target)
                    or target
                )
            # A rung offered at the ceiling (#24) ends the ceiling notice too.
            presc.ceiling_notice = presc.ceiling_notice_dismissed = ""
            if presc.pending_progression_id is None:
                presc.pending_progression = target
                # The latest evidence wins: an unlock replaces a pending regression.
                presc.pending_regression = None
            presc.save(update_fields=[
                "pending_progression", "pending_regression", "sessions_swapped_down",
                "ceiling_notice", "ceiling_notice_dismissed",
            ])
            deltas.append(
                {
                    "exercise": presc.exercise.name,
                    "message": f"Unlocked: {target.name}! Accept to advance.",
                    "unlock": {
                        "direction": "up",
                        "prescription": str(presc.uuid),
                        "from_name": presc.exercise.name,
                        "to_name": target.name,
                        "to_uuid": str(target.pk),
                    },
                }
            )
            continue

        # If the engine advanced/regressed onto a move the user can't do — blocked
        # or needing equipment they lack — substitute it.
        if not is_performable(new.exercise, owned, blocked):
            reason = "is blocked" if new.exercise.pk in blocked else "needs equipment you don't have"
            sub = substitute_for(session.user, new.exercise)
            if sub is not None:
                new.exercise = sub
                new.message += f" (substituted {sub.name} — original {reason})"
        moved = new.exercise.pk != presc.exercise_id
        presc.exercise = new.exercise
        presc.target_sets = new.target_sets
        # Parity is re-evaluated against the rung we actually landed on — a
        # regression/advance can move onto (or off) a per-side movement.
        presc.target_reps_min, presc.target_reps_max = progression.rep_targets_for(
            new.exercise, new.target_reps_min, new.target_reps_max
        )
        # Moved rungs: on a single-ladder pattern a difficulty regression can land
        # on a loaded rung, which needs a starting load of its own.
        presc.target_load = _initial_load(profile, new.exercise) if moved else new.target_load
        presc.sessions_at_top = new.sessions_at_top
        _set_ceiling_notice(presc, new.ceiling_notice)
        presc.save()
        deltas.append({"exercise": new.exercise.name, "message": new.message})
    deltas.extend(_apply_swap_downs(session, performed_as_prescribed))
    return deltas


def _set_ceiling_notice(presc, notice) -> None:
    """Raise the #24 equipment prompt once: a notice the user dismissed isn't
    raised again until the movement leaves the ceiling."""
    if not notice:
        presc.ceiling_notice = presc.ceiling_notice_dismissed = ""
    elif notice != presc.ceiling_notice_dismissed:
        presc.ceiling_notice = notice


# Consecutive swap-down sessions that park a regression suggestion (#23).
SWAPS_TO_REGRESS = 2
MAX_LADDER_WALK = 40


def is_easier_rung(prescribed, performed) -> bool:
    """``performed`` is below ``prescribed`` on its ladder: reachable by
    following ``.regression`` (or a grip variant of such a rung). A grip variant
    of the prescribed rung itself is the same rung, not easier."""
    if performed.pk == prescribed.pk or performed.pattern_id != prescribed.pattern_id:
        return False
    if prescribed.variant_group and performed.variant_group == prescribed.variant_group:
        return False
    rung, seen = prescribed.regression, {prescribed.pk}
    while rung is not None and rung.pk not in seen and len(seen) < MAX_LADDER_WALK:
        if rung.pk == performed.pk or (rung.variant_group and rung.variant_group == performed.variant_group):
            return True
        seen.add(rung.pk)
        rung = rung.regression
    return False


def _apply_swap_downs(session, performed_as_prescribed) -> list:
    """Count sessions where a prescription was ⇄ swapped to an easier rung and
    that swap's to-failure set was logged; at SWAPS_TO_REGRESS, park the rung
    performed this time as ``pending_regression`` (#23). Swapped reps are never
    scored against the prescription."""
    deltas = []
    swaps = (
        session.set_logs.filter(is_amrap=True, prescribed_exercise=None, swapped_from__isnull=False)
        .exclude(actual_reps=None)
        .select_related("exercise", "swapped_from__exercise")
    )
    done = set()
    for amrap in swaps:
        presc_id = amrap.swapped_from_id
        if presc_id in done or presc_id in performed_as_prescribed:
            continue
        if not is_easier_rung(amrap.swapped_from.exercise, amrap.exercise):
            continue
        done.add(presc_id)
        presc = PrescribedExercise.objects.select_for_update().select_related("exercise").get(pk=presc_id)
        presc.sessions_swapped_down += 1
        if presc.sessions_swapped_down < SWAPS_TO_REGRESS:
            presc.save(update_fields=["sessions_swapped_down"])
            deltas.append({
                "exercise": presc.exercise.name,
                "message": f"Swapped down to {amrap.exercise.name} "
                           f"({presc.sessions_swapped_down}/{SWAPS_TO_REGRESS}).",
            })
            continue
        presc.pending_regression = amrap.exercise
        presc.pending_progression = None  # the latest evidence wins
        presc.sessions_swapped_down = 0
        presc.save(update_fields=["pending_regression", "pending_progression", "sessions_swapped_down"])
        deltas.append({
            "exercise": presc.exercise.name,
            "message": f"Suggested: move down to {amrap.exercise.name}.",
            "unlock": {
                "direction": "down",
                "prescription": str(presc.uuid),
                "from_name": presc.exercise.name,
                "to_name": amrap.exercise.name,
                "to_uuid": str(amrap.exercise.pk),
            },
        })
    return deltas


@transaction.atomic
def accept_progression(user, prescription) -> "Exercise | None":
    """Apply a parked unlock: climb to the harder rung. Returns the new Exercise
    (or None if nothing was pending)."""
    prog = prescription.pending_progression
    if prog is None:
        return None
    profile = get_or_create_equipment_profile(user)
    # Respect a block — or an equipment change — since the unlock was earned.
    owned, blocked = owned_equipment_keys(profile), blocked_exercise_ids(user)
    if not is_performable(prog, owned, blocked):
        prog = (
            first_performable_along(prog, "progression", owned, blocked)
            or substitute_for(user, prog)
            or prog
        )
    prescription.pending_progression = None
    _repoint_prescription(prescription, prog, profile)
    return prog


@transaction.atomic
def deny_progression(user, prescription) -> None:
    """Decline a parked unlock: stay on the current rung and reset the counter so
    the unlock must be re-earned before prompting again."""
    prescription.pending_progression = None
    prescription.sessions_at_top = 0
    prescription.save(update_fields=["pending_progression", "sessions_at_top"])


@transaction.atomic
def accept_regression(user, prescription) -> "Exercise | None":
    """Move down to the parked easier rung (#23), with its own sets/rep range/
    load. Re-checks performability and blocks like ``accept_progression``;
    returns the new Exercise, or None if nothing was pending."""
    target = prescription.pending_regression
    if target is None:
        return None
    profile = get_or_create_equipment_profile(user)
    owned, blocked = owned_equipment_keys(profile), blocked_exercise_ids(user)
    if not is_performable(target, owned, blocked):
        target = (
            first_performable_along(target, "regression", owned, blocked)
            or substitute_for(user, target)
            or target
        )
    prescription.pending_regression = None
    prescription.sessions_swapped_down = 0
    _repoint_prescription(prescription, target, profile)
    return target


@transaction.atomic
def deny_regression(user, prescription) -> None:
    """Decline a parked regression: offered again only after SWAPS_TO_REGRESS
    more swap-down sessions."""
    prescription.pending_regression = None
    prescription.sessions_swapped_down = 0
    prescription.save(update_fields=["pending_regression", "sessions_swapped_down"])


def today_notices(user) -> dict:
    """What Today shows above the workout: parked suggestions (an unlock up, or
    a move down after swap-downs, #23) and #24 ceiling prompts."""
    rows = (
        PrescribedExercise.objects.filter(day__program__user=user, day__program__is_active=True)
        .filter(
            Q(pending_progression__isnull=False) | Q(pending_regression__isnull=False) | ~Q(ceiling_notice="")
        )
        .select_related("exercise", "pending_progression", "pending_regression")
        .order_by("order")
    )
    suggestions, ceiling = [], []
    for p in rows:
        for direction, target in (("up", p.pending_progression), ("down", p.pending_regression)):
            if target is not None:
                suggestions.append({
                    "direction": direction, "prescription": str(p.uuid),
                    "from_name": p.exercise.name, "to_name": target.name, "to_uuid": str(target.pk),
                })
        if p.ceiling_notice:
            ceiling.append({"prescription": str(p.uuid), "exercise_name": p.exercise.name,
                            "notice": p.ceiling_notice})
    return {"suggestions": suggestions, "ceiling": ceiling}


def dismiss_ceiling_notice(prescription) -> None:
    """The user saw the #24 equipment prompt: hide it until it applies anew."""
    if prescription.ceiling_notice:
        prescription.ceiling_notice_dismissed = prescription.ceiling_notice
        prescription.ceiling_notice = ""
        prescription.save(update_fields=["ceiling_notice", "ceiling_notice_dismissed"])


# ─────────────────────────────────────────────────────────────────────────────
# Unfinished past sessions
#
# A day logged but never saved would otherwise drop its results: Today only
# resumes *today's* session, so yesterday's half-logged one was silently
# abandoned and its progression never ran. The newest is offered back to the
# user (save → progression, or delete); older ones are closed as skipped.
# ─────────────────────────────────────────────────────────────────────────────


def _close_stale_unfinished(user) -> None:
    stale = list(_stale_unfinished(user).values_list("pk", flat=True))
    if stale:
        WorkoutSession.objects.filter(pk__in=stale).update(status=WorkoutSession.Status.SKIPPED)


def _unfinished_sessions(user):
    """Planned sessions from before today with at least one logged value,
    newest first."""
    return (
        WorkoutSession.objects.filter(
            user=user,
            status=WorkoutSession.Status.PLANNED,
            scheduled_for__lt=local_today(user),
        )
        .filter(Q(set_logs__actual_reps__isnull=False) | Q(set_logs__actual_load__isnull=False))
        .distinct()
        .order_by("-scheduled_for", "-created_at")
    )


def has_unfinished_session(user) -> bool:
    """The check behind the Today gate. Ignores stale sessions (see
    ``_stale_unfinished``) — those are closed by ``unfinished_session``."""
    return _unfinished_sessions(user).exclude(pk__in=_stale_unfinished(user)).exists()


@transaction.atomic
def unfinished_session(user) -> "WorkoutSession | None":
    """The newest unfinished past session, after closing every older or stale
    one as ``skipped`` (no progression; their values stay as history)."""
    _close_stale_unfinished(user)
    sessions = list(_unfinished_sessions(user))
    if not sessions:
        return None
    newest, older = sessions[0], sessions[1:]
    if older:
        WorkoutSession.objects.filter(pk__in=[s.pk for s in older]).update(
            status=WorkoutSession.Status.SKIPPED
        )
    return newest


def _stale_unfinished(user):
    """Unfinished sessions that can no longer be saved meaningfully: from a
    program the user has since replaced, or older than a session they went on
    to complete — their reps would be replayed onto prescriptions that already
    moved past them."""
    last_done = (
        WorkoutSession.objects.filter(user=user, status=WorkoutSession.Status.COMPLETED)
        .exclude(scheduled_for=None)
        .order_by("-scheduled_for")
        .values_list("scheduled_for", flat=True)
        .first()
    )
    stale = Q(program_day__isnull=True) | ~Q(program_day__program__is_active=True)
    if last_done is not None:
        stale |= Q(scheduled_for__lte=last_done)
    return _unfinished_sessions(user).filter(stale).order_by()


class SessionAlreadyCompleted(Exception):
    """A completed session is history and is never deleted."""


@transaction.atomic
def discard_session(session: WorkoutSession) -> None:
    """Delete an unfinished session and its SetLogs. Prescriptions are untouched."""
    if session.status == WorkoutSession.Status.COMPLETED:
        raise SessionAlreadyCompleted(_("A completed session can't be deleted."))
    session.delete()


@transaction.atomic
def retake_assessment(user, *, channel=None) -> AssessmentSession:
    """Deactivate the current assessment + program and open a fresh assessment.
    History is preserved (rows are kept, just flagged inactive)."""
    AssessmentSession.objects.filter(user=user, is_active=True).update(is_active=False)
    Program.objects.filter(user=user, is_active=True).update(is_active=False)
    # Starting a retake IS acting on the nudge — suppress it while the user works
    # through the Trial, otherwise the banner nags through the very flow it asked
    # for. The 30-day clock only clears once the retake is completed.
    dismiss_retest_prompt(user)
    return AssessmentSession.objects.create(
        user=user, is_active=True, **({"channel": channel} if channel else {})
    )


# ─────────────────────────────────────────────────────────────────────────────
# Retest nudge
# ─────────────────────────────────────────────────────────────────────────────


def dismiss_retest_prompt(user) -> None:
    """Suppress the retest banner for ``RETEST_DISMISS_DAYS``."""
    profile = get_or_create_equipment_profile(user)
    profile.retest_prompt_dismissed_at = timezone.now()
    profile.save(update_fields=["retest_prompt_dismissed_at", "updated_at"])


def retest_status(user) -> dict:
    """Whether to nudge the user to retake the Trial, and the age of the last one.

    Due when the last COMPLETED assessment is at least ``RETEST_INTERVAL_DAYS``
    old AND the nudge has not been dismissed within ``RETEST_DISMISS_DAYS``.
    Keying off completion means an abandoned retake never resets the clock.
    A user who has never completed a Trial is not nudged — they are already
    being sent to the Trial by the empty-program path.
    """
    last = (
        AssessmentSession.objects.filter(user=user, completed_at__isnull=False)
        .order_by("-completed_at")
        .first()
    )
    now = timezone.now()
    if last is None:
        return {
            "retest_due": False,
            "last_trial_at": None,
            "days_since_last_trial": None,
        }

    days_since = (now - last.completed_at).days
    due = days_since >= RETEST_INTERVAL_DAYS
    if due:
        dismissed_at = get_or_create_equipment_profile(user).retest_prompt_dismissed_at
        if dismissed_at is not None and dismissed_at > now - timedelta(
            days=RETEST_DISMISS_DAYS
        ):
            due = False
    return {
        "retest_due": due,
        "last_trial_at": last.completed_at.isoformat(),
        "days_since_last_trial": days_since,
    }


# ─────────────────────────────────────────────────────────────────────────────
# Trial history
# ─────────────────────────────────────────────────────────────────────────────


def ladder_score(result) -> float:
    """Where a Trial result sits on the ladder, as a single comparable number.

    ``difficulty_rank`` of the rung the user was placed on, plus the fraction of
    that rung's rep range they achieved. Normalising this way means climbing a
    rung reads as progress even though the raw reps reset — comparing bare reps
    across rungs would report a promotion as a setback.
    """
    placed = result.placed_exercise
    if placed is None:
        return 0.0
    rep_max = placed.rep_range_max or 1
    return placed.difficulty_rank + min(1.0, (result.reps_or_seconds or 0) / rep_max)


def _verdict(delta) -> str:
    if delta is None:
        return "none"
    if delta > 0:
        return "progress"
    if delta < 0:
        return "setback"
    return "no change"


def trial_history(user) -> dict:
    """Per-pattern Trial series, oldest first, for the Evolution charts.

    Only completed Trials are included — an open retake has no results yet and
    would plot as a phantom zero. Each point carries its verdict against the
    immediately prior Trial *of the same pattern*, computed on ``ladder_score``.
    """
    results = (
        AssessmentResult.objects.filter(
            session__user=user, session__completed_at__isnull=False
        )
        .select_related("session", "pattern", "tested_exercise", "placed_exercise")
        .order_by("session__completed_at", "session__created_at")
    )

    by_pattern = {}
    for r in results:
        entry = by_pattern.setdefault(
            r.pattern.key,
            {
                "pattern_key": r.pattern.key,
                "pattern_name": r.pattern.name,
                "points": [],
            },
        )
        score = ladder_score(r)
        prev = entry["points"][-1] if entry["points"] else None
        delta = None if prev is None else round(score - prev["ladder_score"], 3)
        entry["points"].append(
            {
                "date": r.session.completed_at.isoformat(),
                "exercise": r.tested_exercise.name,
                "reps_or_seconds": r.reps_or_seconds,
                "is_timed": r.tested_exercise.is_timed,
                "ladder_score": round(score, 3),
                "delta_vs_prev": delta,
                "verdict": _verdict(delta),
            }
        )
    return {"patterns": list(by_pattern.values())}


# ─────────────────────────────────────────────────────────────────────────────
# Shared by the REST API (api.py) and the MCP tools (mcp_server/tools/forge*.py)
# ─────────────────────────────────────────────────────────────────────────────


class TrialInputError(ValueError):
    """A Trial submission the user has to fix (no results, a bad score)."""


def trial_anchors(user) -> list:
    """``[(pattern, anchor_exercise | None)]`` — what each pattern is tested
    with for this user's equipment and blocks (``_anchor_for``)."""
    profile = get_or_create_equipment_profile(user)
    owned = owned_equipment_keys(profile)
    blocked = blocked_exercise_ids(user)
    return [(p, _anchor_for(p.pk, owned, blocked)) for p in MovementPattern.objects.order_by("name")]


@transaction.atomic
class TrialSubmission(NamedTuple):
    assessment: AssessmentSession
    program: Program
    peer: list
    # True when nothing was written: a retry of a Trial already submitted.
    idempotent: bool = False


def _peer_entry(user, pattern_key, tested, score) -> dict:
    return {
        "pattern_key": pattern_key,
        "exercise": tested.name,
        "value": score,
        "score": peer_score(user, tested.name, score),
    }


def _current_submission(user) -> "TrialSubmission | None":
    """The active Program, the assessment it came from and its peer scores —
    what a duplicate submit gets back."""
    program = Program.objects.filter(user=user, is_active=True).select_related("source_assessment").first()
    if program is None:
        return None
    assessment = program.source_assessment or (
        AssessmentSession.objects.filter(user=user).exclude(completed_at=None).order_by("-completed_at").first()
    )
    if assessment is None:
        return None
    peer = [
        _peer_entry(user, r.pattern.key, r.tested_exercise, r.reps_or_seconds)
        for r in assessment.results.select_related("pattern", "tested_exercise").order_by("created_at")
    ]
    return TrialSubmission(assessment, program, peer, idempotent=True)


# A new-Trial submit identical to the Trial completed this recently is a retry
# (double tap, network retry), not a second Trial.
TRIAL_RETRY_WINDOW = timedelta(minutes=10)


def _is_retry_of(current: "TrialSubmission", results) -> bool:
    """Whether ``results`` repeats ``current``'s Trial, completed moments ago."""
    completed = current.assessment.completed_at
    if completed is None or completed < timezone.now() - TRIAL_RETRY_WINDOW:
        return False
    try:
        submitted = {str(r.get("pattern_key")): int(r.get("reps_or_seconds")) for r in results}
    except (TypeError, ValueError):
        return False
    recorded = {p["pattern_key"]: p["value"] for p in current.peer}
    return submitted == recorded


@transaction.atomic
def submit_assessment(user, results, *, channel=None, new_trial=False) -> TrialSubmission:
    """Record the Trial's AMRAP results, place each pattern and forge the program.

    ``results``: ``[{"pattern_key", "tested_exercise" (uuid), "reps_or_seconds"}]``.
    Reuses an open (resultless) active assessment; opens one only for a first
    Trial (no active Program). Returns a ``TrialSubmission``; ``peer`` holds the
    "fires" of each result. An unknown pattern or exercise is a 404; a bad score
    a ``TrialInputError``.

    Idempotent (#26): submits for one user are serialized on their equipment
    profile row, and a submit that finds no open assessment while a Program is
    active is a retry (double tap, network retry, MCP replay). It writes nothing
    and returns the current assessment + Program with ``idempotent=True``. A
    deliberate redo goes through ``retake_assessment`` first — or passes
    ``new_trial=True`` (the web Trial form: the user filled it in on purpose),
    which opens the fresh assessment here unless the results repeat a Trial
    completed within ``TRIAL_RETRY_WINDOW``.
    """
    if not results:
        raise TrialInputError(_("results required."))
    profile = get_or_create_equipment_profile(user)
    UserEquipmentProfile.objects.select_for_update().filter(pk=profile.pk).first()
    session = (
        AssessmentSession.objects.select_for_update()
        .filter(user=user, is_active=True, completed_at__isnull=True)
        .first()
    )
    if session is None:
        current = _current_submission(user)
        if current is not None and (not new_trial or _is_retry_of(current, results)):
            return current
        session = retake_assessment(user, channel=channel)
    blocked = blocked_exercise_ids(user)
    peer = []
    for item in results:
        pattern = get_object_or_404(MovementPattern, key=item.get("pattern_key"))
        try:
            tested_uuid = uuid.UUID(str(item.get("tested_exercise")))
        except (TypeError, ValueError):
            raise TrialInputError(
                _("tested_exercise for %(pattern)s must be an exercise id.") % {"pattern": pattern.key}
            ) from None
        tested = get_object_or_404(Exercise, uuid=tested_uuid)
        try:
            score = int(item.get("reps_or_seconds"))
        except (TypeError, ValueError):
            raise TrialInputError(
                _("reps_or_seconds for %(pattern)s must be a whole number.") % {"pattern": pattern.key}
            ) from None
        if score < 0:
            raise TrialInputError(_("reps_or_seconds for %(pattern)s can't be negative.") % {"pattern": pattern.key})
        ladder = eligible_exercises(pattern, profile, exclude_ids=blocked)
        placed = progression.place_from_assessment(ladder, score)
        session.results.update_or_create(
            pattern=pattern,
            defaults={"tested_exercise": tested, "reps_or_seconds": score, "placed_exercise": placed},
        )
        peer.append(_peer_entry(user, pattern.key, tested, score))
    session.completed_at = timezone.now()
    session.save(update_fields=["completed_at"])
    # The Trial no longer asks for a split — every program is the same single
    # all-patterns day. ``Program.split`` keeps its default.
    program = generate_program(user, session)
    return TrialSubmission(session, program, peer)


def progress_points(user, exercise=None, muscle=None) -> dict:
    """One point per completed session (total reps, volume, best AMRAP, top
    load) for the progress chart. ``exercise`` (a rung label) or ``muscle`` (a
    key) narrow every point; sessions with nothing matching are left out.

    Band loads are indices, not weights (#55): their volume counts band steps
    (reps × (index + 1)), and when the chart is narrowed to a band exercise the
    payload carries ``band_labels`` so its load axis reads in band names."""
    profile = UserEquipmentProfile.objects.filter(user=user).prefetch_related("equipment").first()
    sessions = (
        WorkoutSession.objects.filter(user=user, status="completed")
        .prefetch_related("set_logs__exercise__muscles", "set_logs__exercise__required_equipment")
        .order_by("performed_at", "created_at")
    )
    implements = {}

    def is_band(ex):
        if ex.pk not in implements:
            implements[ex.pk] = profile is not None and loads.implement_for(profile, ex) == "bands"
        return implements[ex.pk]

    points = []
    exercises = set()
    band_exercise = False
    for s in sessions:
        total_reps = 0
        total_volume = 0.0
        top_set = 0
        top_load = None
        counted = False
        for sl in s.set_logs.all():
            # Grip variants of a bar pull-up collapse to one rung label so the
            # daily grip choice stays invisible.
            label = sl.exercise.rung_label
            exercises.add(label)
            if exercise and label != exercise:
                continue
            if muscle and not any(m.key == muscle for m in sl.exercise.muscles.all()):
                continue
            if sl.actual_reps is None:
                continue
            counted = True
            total_reps += sl.actual_reps
            band = is_band(sl.exercise)
            if band:
                total_volume += sl.actual_reps * ((sl.actual_load or 0) + 1)
                band_exercise = band_exercise or bool(exercise)
            else:
                total_volume += sl.actual_reps * (sl.actual_load or 1)
            if sl.is_amrap:
                top_set = max(top_set, sl.actual_reps)
            if sl.actual_load is not None:
                # The hardest load: heaviest, or the lightest band when it assists.
                pick = min if sl.exercise.is_assisted else max
                top_load = sl.actual_load if top_load is None else pick(top_load, sl.actual_load)
        if (exercise or muscle) and not counted:
            continue
        when = s.performed_at or s.created_at
        points.append({
            # Lets the client mark the session it just saved on the chart (#120).
            "session": str(s.uuid),
            "date": when.isoformat(),
            "total_reps": total_reps,
            "total_volume": round(total_volume, 1),
            "best_amrap": top_set,
            "top_load": top_load,
        })
    muscles = [{"key": m.key, "name": m.name} for m in Muscle.objects.all().order_by("name")]
    return {
        "points": points, "exercises": sorted(exercises), "muscles": muscles,
        "load_unit": "band" if band_exercise else (profile.load_unit if profile else None),
        "band_labels": list(profile.band_levels or []) if band_exercise else None,
    }


def session_peer_scores(user, session) -> list:
    """Peer "fires" for each AMRAP test set performed in ``session``."""
    return [
        {
            "exercise": a.exercise.name,
            "value": a.actual_reps,
            "score": peer_score(user, a.exercise.name, a.actual_reps),
        }
        for a in session.set_logs.filter(is_amrap=True).select_related("exercise")
        if a.actual_reps is not None
    ]


def pending_unfinished(user) -> "WorkoutSession | None":
    """The unfinished past session gating Today, **without writing** — unlike
    ``unfinished_session``, which also closes stale/older ones as skipped."""
    return _unfinished_sessions(user).exclude(pk__in=_stale_unfinished(user)).first()


def mark_equipment_configured(profile) -> bool:
    """Stamp the first time the equipment profile is saved. True if it was new."""
    if profile.configured_at is not None:
        return False
    profile.configured_at = timezone.now()
    profile.save(update_fields=["configured_at", "updated_at"])
    return True


def active_program(user) -> "Program | None":
    """The active program with its prescriptions prefetched, hiding any the user
    can no longer perform (no stand-in to swap in)."""
    from django.db.models import Prefetch

    hidden = unperformable_prescription_ids(user)
    return (
        Program.objects.filter(user=user, is_active=True)
        .prefetch_related(
            Prefetch(
                "days__prescriptions",
                queryset=PrescribedExercise.objects.exclude(pk__in=hidden).select_related(
                    "exercise", "pattern", "pending_progression"
                ),
            )
        )
        .first()
    )
