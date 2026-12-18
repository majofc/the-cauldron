from django.db import migrations

ALMONDS_FDC_ID = 170567
GRAMS_PER_ALMOND = 1.2  # USDA SR Legacy: 1 oz (23 whole kernels) = 28.35 g


def add_piece(apps, schema_editor):
    Reagent = apps.get_model("the_cauldron", "Reagent")
    for reagent in Reagent.objects.filter(fdc_id=ALMONDS_FDC_ID):
        units = dict(reagent.grams_per_unit or {})
        if "piece" not in units:
            units["piece"] = GRAMS_PER_ALMOND
            reagent.grams_per_unit = units
            reagent.save(update_fields=["grams_per_unit"])


def remove_piece(apps, schema_editor):
    Reagent = apps.get_model("the_cauldron", "Reagent")
    for reagent in Reagent.objects.filter(fdc_id=ALMONDS_FDC_ID):
        units = dict(reagent.grams_per_unit or {})
        if units.pop("piece", None) == GRAMS_PER_ALMOND:
            reagent.grams_per_unit = units
            reagent.save(update_fields=["grams_per_unit"])


class Migration(migrations.Migration):

    dependencies = [
        ("the_cauldron", "0044_swap_down_and_rep_ceiling"),
    ]

    operations = [
        migrations.RunPython(add_piece, remove_piece),
    ]
