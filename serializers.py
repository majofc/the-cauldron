import math

from django.utils.text import capfirst
from django.utils.translation import gettext as _
from rest_framework import serializers
from rest_framework.settings import api_settings

from the_cauldron.forge_i18n import day_name, localized
from the_cauldron.services import loads, progression

from the_cauldron.models import (
    AssessmentResult,
    AssessmentSession,
    Equipment,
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


class _LoadRecipeMixin:
    """Renders "how to build this load" alongside any load a client displays.

    Computed once server-side so the plate arithmetic lives in exactly one place
    (``services.loads``) instead of being re-derived in JS. The profile is
    memoised on the serializer context, so a nested program — one profile, a
    dozen-plus prescriptions — still costs a single query. Read-only: a missing
    profile yields a null recipe rather than creating a row mid-serialization.
    """

    def _profile_for(self, user):
        cache = self.context.setdefault("_forge_profiles", {})
        if user.pk not in cache:
            cache[user.pk] = UserEquipmentProfile.objects.filter(user=user).first()
        return cache[user.pk]

    def _recipe_payload(self, user, exercise, total):
        if total is None or exercise is None:
            return None
        profile = self._profile_for(user)
        recipe = loads.recipe_for(profile, exercise, total)
        return recipe.as_dict() if recipe else None

    def _implement(self, user, exercise):
        """``loads.implement_for``, memoised per exercise on the context so a
        session costs the same queries for 3 sets as for 12 (#129)."""
        cache = self.context.setdefault("_forge_implements", {})
        key = (user.pk, exercise.pk)
        if key not in cache:
            profile = self._profile_for(user)
            cache[key] = loads.implement_for(profile, exercise) if profile else None
        return cache[key]

    def _load_unit_for(self, user, exercise=None):
        """The profile's kg/lb — or ``"band"`` for a band-implement exercise,
        whose load is an index into the user's bands (#55)."""
        profile = self._profile_for(user)
        if profile is None:
            return None
        if exercise is not None and self._implement(user, exercise) == "bands":
            return "band"
        return profile.load_unit

    def _band_labels_for(self, user, exercise):
        """The user's bands, easiest first, for a band load; else None."""
        if self._implement(user, exercise) != "bands":
            return None
        return list(self._profile_for(user).band_levels or [])


class _DisplayNameMixin(serializers.Serializer):
    """``display_name``: ``name_es`` under Spanish, else ``name``. ``name`` stays
    English — it is the key the rest of the API matches on."""

    display_name = serializers.SerializerMethodField()

    def get_display_name(self, obj):
        return localized(obj, "name")


class MuscleSerializer(_DisplayNameMixin, serializers.ModelSerializer):
    class Meta:
        model = Muscle
        fields = ["key", "name", "name_es", "display_name", "region"]


class MovementPatternSerializer(_DisplayNameMixin, serializers.ModelSerializer):
    class Meta:
        model = MovementPattern
        fields = ["uuid", "key", "name", "name_es", "display_name", "primary_muscles", "is_lower_body"]


class EquipmentSerializer(_DisplayNameMixin, serializers.ModelSerializer):
    class Meta:
        model = Equipment
        fields = ["uuid", "key", "name", "name_es", "display_name", "is_loadable", "load_unit"]


class ExerciseSerializer(_DisplayNameMixin, serializers.ModelSerializer):
    pattern_key = serializers.CharField(source="pattern.key", read_only=True)
    required_equipment = serializers.SlugRelatedField(
        slug_field="key", many=True, read_only=True
    )
    # Any-of equipment: owning ONE of these is enough (a bar or rings).
    alternative_equipment = serializers.SlugRelatedField(
        slug_field="key", many=True, read_only=True
    )
    muscles = MuscleSerializer(many=True, read_only=True)
    is_unilateral = serializers.SerializerMethodField()
    display_cues = serializers.SerializerMethodField()

    class Meta:
        model = Exercise
        fields = [
            "uuid", "pattern_key", "name", "name_es", "display_name", "difficulty_rank", "progression_mode",
            "rep_range_min", "rep_range_max", "is_timed", "placement_threshold",
            "required_equipment", "alternative_equipment", "muscles", "video_url",
            "cues", "cues_es", "display_cues", "rest_seconds",
            "is_assessment_anchor", "is_unilateral",
        ]

    def get_display_cues(self, obj):
        return localized(obj, "cues")

    def get_is_unilateral(self, obj):
        # Per-side movements are tested/logged one side at a time. Read from the
        # explicit flag (not the pattern) so archer/typewriter upper-body moves
        # are covered and bilateral squats on the unilateral ladder are not.
        return obj.is_per_side


class UserEquipmentProfileSerializer(serializers.ModelSerializer):
    equipment = serializers.SlugRelatedField(
        slug_field="key", many=True, queryset=Equipment.objects.all(), required=False
    )
    # Plates whose count doesn't divide evenly into a set (6 × 2 kg for a
    # dumbbell pair leaves 2 stranded). Reported so the user can see why a
    # denomination isn't producing steps, rather than silently ignored.
    orphan_plates = serializers.SerializerMethodField()

    class Meta:
        model = UserEquipmentProfile
        fields = [
            "uuid", "equipment", "load_unit",
            "dumbbell_mode", "dumbbell_weights", "dumbbell_plates",
            "dumbbell_handle_weight", "dumbbell_max_plates_per_side",
            "band_levels",
            "barbell_min_increment", "barbell_plates", "bar_weight",
            "barbell_max_plates_per_side",
            "kettlebell_mode", "kettlebell_weights", "kettlebell_plates",
            "kettlebell_handle_weight", "kettlebell_max_plates",
            "orphan_plates",
        ]
        read_only_fields = ["uuid", "orphan_plates"]

    def get_orphan_plates(self, obj):
        return {
            "dumbbells": loads.orphan_plates(obj.dumbbell_plates, 4),
            "barbell": loads.orphan_plates(obj.barbell_plates, 2),
            # A kettlebell consumes plates singly, so it can never strand one.
            "kettlebell": [],
        }

    # ── Validation ────────────────────────────────────────────────────────────
    # Without these, `dumbbell_weights: "hello"` or `[-5]` persists verbatim and
    # only blows up later inside the load engine.

    def _validate_plates(self, value, label):
        label = capfirst(label)
        if not isinstance(value, list):
            raise serializers.ValidationError(_("%(label)s must be a list of plates.") % {"label": label})
        if len(value) > loads.MAX_DENOMINATIONS:
            raise serializers.ValidationError(
                _("At most %(n)s different %(label)s denominations.")
                % {"n": loads.MAX_DENOMINATIONS, "label": label}
            )
        cleaned = []
        for entry in value:
            if not isinstance(entry, dict):
                raise serializers.ValidationError(
                    _('Each %(label)s entry must look like {"weight": 2.5, "count": 4}.') % {"label": label}
                )
            try:
                weight = float(entry["weight"])
                count = int(entry["count"])
            except (KeyError, TypeError, ValueError):
                raise serializers.ValidationError(
                    _('Each %(label)s entry needs a numeric "weight" and a whole "count".') % {"label": label}
                )
            if not math.isfinite(weight) or weight <= 0:
                raise serializers.ValidationError(_("%(label)s weights must be greater than zero.") % {"label": label})
            if weight > loads.MAX_PLATE_WEIGHT:
                raise serializers.ValidationError(
                    _("%(label)s weights can be at most %(n)s.") % {"label": label, "n": loads.MAX_PLATE_WEIGHT}
                )
            if count <= 0:
                raise serializers.ValidationError(_("%(label)s counts must be greater than zero.") % {"label": label})
            if count > loads.MAX_PLATE_COUNT:
                raise serializers.ValidationError(
                    _("At most %(n)s of each %(label)s weight.") % {"label": label, "n": loads.MAX_PLATE_COUNT}
                )
            cleaned.append({"weight": weight, "count": count})
        return cleaned

    def _validate_weights(self, value, label):
        if not isinstance(value, list):
            raise serializers.ValidationError(_("%(label)s must be a list of numbers.") % {"label": label})
        cleaned = []
        for entry in value:
            try:
                weight = float(entry)
            except (TypeError, ValueError):
                raise serializers.ValidationError(_("%(label)s must all be numbers.") % {"label": label})
            if weight <= 0:
                raise serializers.ValidationError(_("%(label)s must all be greater than zero.") % {"label": label})
            cleaned.append(weight)
        return cleaned

    def validate_dumbbell_plates(self, value):
        return self._validate_plates(value, _("dumbbell plate"))

    def validate_barbell_plates(self, value):
        return self._validate_plates(value, _("barbell plate"))

    def validate_kettlebell_plates(self, value):
        return self._validate_plates(value, _("kettlebell plate"))

    def validate_dumbbell_weights(self, value):
        return self._validate_weights(value, _("Dumbbell weights"))

    def validate_kettlebell_weights(self, value):
        return self._validate_weights(value, _("Kettlebell weights"))

    def validate_band_levels(self, value):
        if not isinstance(value, list):
            raise serializers.ValidationError(_("Band levels must be a list."))
        return [str(v) for v in value]

    def _non_negative(self, value, label):
        if value is None:
            return value
        if value < 0:
            raise serializers.ValidationError(_("%(label)s cannot be negative.") % {"label": label})
        return value

    def validate_bar_weight(self, value):
        return self._non_negative(value, _("Bar weight"))

    def validate_dumbbell_handle_weight(self, value):
        return self._non_negative(value, _("Handle weight"))

    def validate_kettlebell_handle_weight(self, value):
        return self._non_negative(value, _("Kettlebell shell weight"))

    def _plate_cap(self, value):
        """Null/blank = no limit; otherwise a whole number of discs, 1–MAX_PLATE_COUNT."""
        if value is None:
            return None
        if value < 1 or value > loads.MAX_PLATE_COUNT:
            raise serializers.ValidationError(
                _("Discs per side must be between 1 and %(n)s, or empty for no limit.")
                % {"n": loads.MAX_PLATE_COUNT}
            )
        return value

    def validate_barbell_max_plates_per_side(self, value):
        return self._plate_cap(value)

    def validate_dumbbell_max_plates_per_side(self, value):
        return self._plate_cap(value)

    def validate_kettlebell_max_plates(self, value):
        return self._plate_cap(value)

    def validate_barbell_min_increment(self, value):
        if value is not None and value <= 0:
            raise serializers.ValidationError(_("Barbell increment must be greater than zero."))
        return value

    def validate(self, attrs):
        """Switching the load unit clears the inventory instead of converting it.

        Denominations belong to their unit — turning 2.5 kg into 5.51 lb would
        invent plates the user does not own and recipes nobody can build. The
        client warns first; this enforces it regardless of who calls the API.

        Only inventory the request did not itself restate is cleared, so the
        UI's "toggle, confirm, re-enter" flow and a single API call that swaps
        unit *and* supplies a matching new inventory both work. What can never
        survive is a value carried over from the previous unit.
        """
        new_unit = attrs.get("load_unit")
        if self.instance and new_unit and new_unit != self.instance.load_unit:
            for field, blank in (
                ("dumbbell_weights", []), ("dumbbell_plates", []),
                ("dumbbell_handle_weight", 0),
                ("barbell_plates", []), ("bar_weight", 0),
                ("kettlebell_weights", []), ("kettlebell_plates", []),
                ("kettlebell_handle_weight", 0),
            ):
                attrs.setdefault(field, blank)
        return attrs


class AssessmentResultSerializer(serializers.ModelSerializer):
    pattern_key = serializers.CharField(source="pattern.key", read_only=True)
    placed_exercise_name = serializers.CharField(
        source="placed_exercise.name", read_only=True
    )

    class Meta:
        model = AssessmentResult
        fields = [
            "uuid", "pattern_key", "tested_exercise", "reps_or_seconds",
            "placed_exercise", "placed_exercise_name",
        ]
        read_only_fields = ["uuid", "placed_exercise", "placed_exercise_name"]


class AssessmentSessionSerializer(serializers.ModelSerializer):
    results = AssessmentResultSerializer(many=True, read_only=True)

    class Meta:
        model = AssessmentSession
        fields = ["uuid", "is_active", "completed_at", "created_at", "results"]


class PrescribedExerciseSerializer(_LoadRecipeMixin, serializers.ModelSerializer):
    exercise_name = serializers.CharField(source="exercise.name", read_only=True)
    pattern_key = serializers.CharField(source="pattern.key", read_only=True)
    is_timed = serializers.BooleanField(source="exercise.is_timed", read_only=True)
    video_url = serializers.CharField(source="exercise.video_url", read_only=True)
    cues = serializers.CharField(source="exercise.cues", read_only=True)
    pending_progression_name = serializers.CharField(
        source="pending_progression.name", read_only=True, default=None
    )
    pending_regression_name = serializers.CharField(
        source="pending_regression.name", read_only=True, default=None
    )
    target_load_recipe = serializers.SerializerMethodField()
    load_unit = serializers.SerializerMethodField()
    # #109: the loads "set my load" can land on (band level indices for bands),
    # null for a difficulty-mode movement.
    load_options = serializers.SerializerMethodField()
    is_band_load = serializers.SerializerMethodField()
    band_labels = serializers.SerializerMethodField()

    class Meta:
        model = PrescribedExercise
        fields = [
            "uuid", "pattern_key", "exercise_name", "is_timed", "video_url", "cues",
            "target_sets", "target_reps_min", "target_reps_max", "target_load",
            "target_load_recipe", "load_unit", "band_labels", "load_options", "is_band_load",
            "target_rest_seconds", "order",
            "pending_progression", "pending_progression_name",
            "pending_regression", "pending_regression_name", "ceiling_notice",
        ]

    def get_target_load_recipe(self, obj):
        return self._recipe_payload(obj.day.program.user, obj.exercise, obj.target_load)

    def get_load_unit(self, obj):
        return self._load_unit_for(obj.day.program.user, obj.exercise)

    def get_band_labels(self, obj):
        return self._band_labels_for(obj.day.program.user, obj.exercise)

    def get_load_options(self, obj):
        if obj.exercise.progression_mode != Exercise.ProgressionMode.LOAD:
            return None
        profile = self._profile_for(obj.day.program.user)
        return progression.available_loads(profile, obj.exercise) if profile else []

    def get_is_band_load(self, obj):
        return self._implement(obj.day.program.user, obj.exercise) == "bands"


class ProgramDaySerializer(serializers.ModelSerializer):
    prescriptions = PrescribedExerciseSerializer(many=True, read_only=True)
    # Stored in English (THE_DAY_NAME); shown in the active language.
    name = serializers.SerializerMethodField()

    class Meta:
        model = ProgramDay
        fields = ["uuid", "day_index", "name", "prescriptions"]

    def get_name(self, obj):
        return day_name(obj.name)


class ProgramSerializer(serializers.ModelSerializer):
    days = ProgramDaySerializer(many=True, read_only=True)

    class Meta:
        model = Program
        fields = ["uuid", "is_active", "split", "weekly_volume_target", "days", "created_at"]


class SetLogSerializer(_LoadRecipeMixin, serializers.ModelSerializer):
    exercise_name = serializers.CharField(source="exercise.name", read_only=True)
    video_url = serializers.CharField(source="exercise.video_url", read_only=True)
    is_timed = serializers.BooleanField(source="exercise.is_timed", read_only=True)
    cues = serializers.CharField(source="exercise.cues", read_only=True)
    muscles = MuscleSerializer(source="exercise.muscles", many=True, read_only=True)
    rest_seconds = serializers.SerializerMethodField()
    is_unilateral = serializers.SerializerMethodField()
    expected_load_recipe = serializers.SerializerMethodField()
    load_unit = serializers.SerializerMethodField()
    band_labels = serializers.SerializerMethodField()
    # The client sends these straight back when it persists the plan, and needs
    # the exercise uuid to name what a ⇄ swap is replacing.
    exercise = serializers.PrimaryKeyRelatedField(read_only=True)
    prescription = serializers.PrimaryKeyRelatedField(
        source="prescribed_exercise", read_only=True
    )
    # #23: the prescription a ⇄ swap replaced; the client posts it back.
    swapped_from = serializers.PrimaryKeyRelatedField(read_only=True)

    class Meta:
        model = SetLog
        fields = [
            "uuid", "exercise", "prescription", "swapped_from",
            "exercise_name", "video_url", "is_timed", "cues", "muscles",
            "rest_seconds", "is_unilateral",
            "set_index", "expected_reps", "expected_load",
            "expected_load_recipe", "load_unit", "band_labels",
            "actual_reps", "actual_load",
            "is_amrap",
        ]
        read_only_fields = ["uuid", "exercise_name", "set_index", "expected_reps",
                            "expected_load", "is_amrap"]

    def get_rest_seconds(self, obj):
        if obj.prescribed_exercise_id:
            return obj.prescribed_exercise.target_rest_seconds
        return obj.exercise.rest_seconds

    def get_is_unilateral(self, obj):
        # Per-side moves are logged per side; reads the same flag as
        # ExerciseSerializer.is_unilateral.
        return obj.exercise.is_per_side

    def get_expected_load_recipe(self, obj):
        return self._recipe_payload(obj.session.user, obj.exercise, obj.expected_load)

    def get_load_unit(self, obj):
        return self._load_unit_for(obj.session.user, obj.exercise)

    def get_band_labels(self, obj):
        return self._band_labels_for(obj.session.user, obj.exercise)


class PlannedSetLogSerializer(SetLogSerializer):
    """A set on the *ephemeral* plan, before anything is written.

    Identical to a persisted set except for the id: a planned row carries a
    synthetic ``<prescription-uuid>:<set-index>`` string instead of a real uuid,
    so it is rendered as text rather than coerced to a UUID.
    """

    uuid = serializers.CharField(read_only=True)


class WorkoutSessionSerializer(serializers.ModelSerializer):
    set_logs = SetLogSerializer(many=True, read_only=True)
    day_name = serializers.SerializerMethodField()
    # The day this session belongs to — the client posts it back to persist a
    # plan, and it is the only day ever served.
    day = serializers.PrimaryKeyRelatedField(source="program_day", read_only=True)
    # Distinguishes a real session from a computed plan (see TodayView), so the
    # client knows whether the first logged value must create the session.
    persisted = serializers.SerializerMethodField()

    class Meta:
        model = WorkoutSession
        fields = [
            "uuid", "day", "day_name", "scheduled_for", "performed_at", "status",
            "persisted", "set_logs",
        ]

    def get_day_name(self, obj):
        return day_name(obj.program_day.name) if obj.program_day_id else None

    def get_persisted(self, obj):
        return True


# ── Write payload shapes (#10) ───────────────────────────────────────────────
# Shape only: a malformed body is a 400 with field errors instead of a 500.
# Domain rules (unknown pattern, placement) stay in services.forge.


class AssessmentResultInputSerializer(serializers.Serializer):
    pattern_key = serializers.CharField(max_length=64)
    tested_exercise = serializers.UUIDField()
    reps_or_seconds = serializers.IntegerField(min_value=0, max_value=100000)
    # Left/right capture was removed in #50; still accepted from old clients.
    left_reps = serializers.IntegerField(min_value=0, required=False, allow_null=True)
    right_reps = serializers.IntegerField(min_value=0, required=False, allow_null=True)


class AssessmentInputSerializer(serializers.Serializer):
    results = AssessmentResultInputSerializer(many=True, allow_empty=False)
    # The web Trial form sends true: a submit over an active Program is a new
    # Trial, not a retry (see ``forge.submit_assessment``).
    new_trial = serializers.BooleanField(required=False, default=False)
    # Ignored: every program is one all-patterns day. Kept for cached clients.
    split = serializers.CharField(required=False, allow_blank=True, allow_null=True)


class SetValuesInputSerializer(serializers.Serializer):
    """One set's values on ``sessions/{uuid}/sets|log/``. Unknown keys (e.g.
    reps in reserve from an old client) are ignored."""

    actual_reps = serializers.IntegerField(min_value=0, max_value=100000, required=False, allow_null=True)
    actual_load = serializers.FloatField(min_value=0, max_value=1000, required=False, allow_null=True)

    def to_internal_value(self, data):
        if not isinstance(data, dict):
            raise serializers.ValidationError(
                {api_settings.NON_FIELD_ERRORS_KEY: [_("Expected an object with actual_reps and actual_load.")]}
            )
        return super().to_internal_value(data)
