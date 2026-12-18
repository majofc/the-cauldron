/* Daily nutrition front-end (#80–#84): legal gate, sensitive-data consent,
   daily goals (profile) and the Journal: the moving 24 h / 7-day window, time in
   range, the meal log and the ritual planner.
   Talks to /cauldron/api/ (DRF). Vanilla fetch + DOM, like grimoire.js.
   Every server string reaches the DOM through esc() or textContent.
   UI strings come translated from the server (nutrition_i18n.py → #nutrition-i18n). */
(function () {
  "use strict";

  const CFG = window.NUTRITION || {};
  const API = CFG.api; // /cauldron/api/
  const GAPI = CFG.grimoireApi; // /cauldron/api/grimoire/
  const PAGE = CFG.page;
  const IS_ES = String(CFG.lang || "").toLowerCase().startsWith("es");
  const I18N = JSON.parse(document.getElementById("nutrition-i18n").textContent);
  const PREFILL = JSON.parse(document.getElementById("nutrition-prefill").textContent);
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function t(key, vars) {
    let s = I18N[key] || key;
    if (vars) s = s.replace(/%\((\w+)\)s/g, (_, name) => (name in vars ? vars[name] : ""));
    return s;
  }

  // Mirrors ReagentNutrients.FIELDS (field → display unit) and grimoire.js's groups.
  const NUTRIENTS = [
    ["kcal", "kcal"], ["protein_g", "g"], ["carbs_g", "g"], ["sugar_g", "g"], ["added_sugar_g", "g"],
    ["fiber_g", "g"], ["fat_g", "g"], ["sat_fat_g", "g"], ["mono_fat_g", "g"], ["poly_fat_g", "g"],
    ["trans_fat_g", "g"], ["omega3_ala_g", "g"], ["omega3_epa_g", "g"], ["omega3_dha_g", "g"],
    ["omega6_la_g", "g"], ["cholesterol_mg", "mg"], ["sodium_mg", "mg"], ["potassium_mg", "mg"],
    ["calcium_mg", "mg"], ["iron_mg", "mg"], ["vit_a_ug", "µg"], ["vit_c_mg", "mg"],
    ["vit_d_ug", "µg"], ["vit_b12_ug", "µg"],
    // #125
    ["thiamin_mg", "mg"], ["riboflavin_mg", "mg"], ["niacin_mg", "mg"], ["pantothenic_mg", "mg"], ["vit_b6_mg", "mg"], ["folate_ug", "µg"], ["vit_e_mg", "mg"], ["vit_k_ug", "µg"], ["zinc_mg", "mg"], ["magnesium_mg", "mg"], ["selenium_ug", "µg"], ["phosphorus_mg", "mg"],
  ];
  const UNIT_OF = Object.fromEntries(NUTRIENTS);
  const NUTRIENT_GROUPS = [
    ["grp_macros", ["kcal", "protein_g", "carbs_g", "sugar_g", "added_sugar_g", "fiber_g"]],
    ["grp_fats", ["fat_g", "sat_fat_g", "mono_fat_g", "poly_fat_g", "trans_fat_g",
      "omega3_ala_g", "omega3_epa_g", "omega3_dha_g", "omega6_la_g"]],
    ["grp_minerals", ["cholesterol_mg", "sodium_mg", "potassium_mg", "calcium_mg", "iron_mg",
      "zinc_mg", "magnesium_mg", "selenium_ug", "phosphorus_mg"]],
    ["grp_vitamins", ["vit_a_ug", "vit_c_mg", "vit_d_ug", "vit_b12_ug", "thiamin_mg", "riboflavin_mg",
      "niacin_mg", "pantothenic_mg", "vit_b6_mg", "folate_ug", "vit_e_mg", "vit_k_ug"]],
  ];
  const KEY_TOTALS = ["kcal", "protein_g", "carbs_g", "fat_g"];
  const GOAL_KINDS = ["none", "at_least", "at_most", "between"];
  const SLOTS = ["breakfast", "lunch", "dinner", "snack"];
  // Suggested time per slot (#132), as PlannedMeal.SLOT_TIMES.
  const SLOT_TIMES = { breakfast: "08:00", lunch: "14:00", snack: "17:00", dinner: "20:00" };
  const REAGENT_UNITS = ["g", "kg", "ml", "l", "tsp", "tbsp", "cup", "oz", "lb", "piece"];

  // ── XSS guard ─────────────────────────────────────────────────────────────
  const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  function esc(str) {
    return (str == null ? "" : String(str)).replace(/[&<>"']/g, (c) => ESC[c]);
  }

  // ── API ────────────────────────────────────────────────────────────────────
  function getCookie(name) {
    const m = document.cookie.match("(^|;)\\s*" + name + "\\s*=\\s*([^;]+)");
    return m ? decodeURIComponent(m.pop()) : "";
  }

  class ApiError extends Error {
    constructor(status, data) {
      super(`${status}`);
      this.status = status;
      this.data = data;
    }
  }

  async function request(base, path, { method = "GET", body } = {}) {
    const opts = { method, headers: { "X-CSRFToken": getCookie("csrftoken") }, credentials: "same-origin" };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const resp = await fetch(base + path, opts);
    if (resp.status === 204) return null;
    let data = null;
    try { data = await resp.json(); } catch (e) { /* non-JSON error page */ }
    if (!resp.ok) throw new ApiError(resp.status, data);
    return data;
  }
  const api = (path, opts) => request(API, path, opts);
  const gapi = (path, opts) => request(GAPI, path, opts);

  // DRF errors → one readable line (messages are already translated server-side).
  function errorText(err) {
    if (!(err instanceof ApiError) || !err.data) return t("error_generic");
    if (err.data.detail) return String(err.data.detail);
    const msgs = [];
    const walk = (val) => {
      if (Array.isArray(val)) val.forEach(walk);
      else if (val && typeof val === "object") Object.values(val).forEach(walk);
      else if (val) msgs.push(String(val));
    };
    walk(err.data);
    return msgs.join(" · ") || t("error_generic");
  }

  function showError(el, err) {
    if (!el) return;
    el.textContent = err ? (typeof err === "string" ? err : errorText(err)) : "";
    el.hidden = !err;
  }

  const toastEl = $("#grim-toast");
  let toastTimer = null;
  function toast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3200);
  }

  function debounce(fn, ms) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
  }

  // ── Formatting ─────────────────────────────────────────────────────────────
  function fmtAmount(v) {
    if (v == null) return "—";
    const a = Math.abs(v);
    return String(Number(v.toFixed(a >= 10 ? 0 : a >= 1 ? 1 : 2)));
  }

  // "≥ 12 g" when some entries lacked the value: the real amount can only be higher.
  function valueText(key, value, missing) {
    return `${missing ? "≥ " : ""}${fmtAmount(value)} ${UNIT_OF[key]}`;
  }

  function targetText(g) {
    const unit = UNIT_OF[g.nutrient];
    if (g.kind === "at_least") return t("target_at_least", { value: fmtAmount(g.min_value), unit });
    if (g.kind === "at_most") return t("target_at_most", { value: fmtAmount(g.max_value), unit });
    return t("target_between", { min: fmtAmount(g.min_value), max: fmtAmount(g.max_value), unit });
  }

  // The bare range ("≥ 60 g"), for where a label ("My goal", "Recommended") already precedes it.
  function rangeText(g) {
    const unit = UNIT_OF[g.nutrient];
    if (g.kind === "at_least") return `≥ ${fmtAmount(g.min_value)} ${unit}`;
    if (g.kind === "at_most") return `≤ ${fmtAmount(g.max_value)} ${unit}`;
    return `${fmtAmount(g.min_value)}–${fmtAmount(g.max_value)} ${unit}`;
  }

  function fmtDate(iso, opts = { day: "numeric", month: "short", year: "numeric" }) {
    if (!iso) return "";
    return new Date(`${iso}T00:00:00`).toLocaleDateString(IS_ES ? "es-MX" : "en-US", opts);
  }

  function fmtNum(n) {
    return String(Number(Number(n).toFixed(2)));
  }

  const statusBadge = (status) =>
    `<span class="nut-status nut-status--${esc(status)}">${esc(t(`status_${status}`))}</span>`;

  // ── Legal gate (#84) ───────────────────────────────────────────────────────
  function initAccept() {
    const form = $("#nut-accept-form");
    const btn = $("#nut-accept-btn");
    const boxes = $$('input[name="documents"]', form);
    const sync = () => { btn.disabled = !boxes.every((b) => b.checked); };
    boxes.forEach((b) => b.addEventListener("change", sync));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        await api("legal/accept/", { method: "POST", body: { documents: boxes.map((b) => b.value) } });
        location.assign(CFG.next || "/cauldron/");
      } catch (err) {
        showError($("#nut-accept-error"), err);
        sync();
      }
    });
  }

  // ── Age gate (#115): the birth year, once ──────────────────────────────────
  function initAge() {
    const form = $("#nut-age-form");
    const btn = $("#nut-age-btn");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const year = $("#nut-age-year").value;
      if (year === "") return showError($("#nut-age-error"), t("age_required"));
      btn.disabled = true;
      try {
        const res = await api("age/", { method: "POST", body: { birth_year: Number(year) } });
        // Under 18 the page reloads into "Access not available".
        if (res.code) location.reload();
        else location.assign(CFG.next || "/cauldron/");
      } catch (err) {
        showError($("#nut-age-error"), err);
        btn.disabled = false;
      }
    });
  }

  // ── Sensitive-data consent ─────────────────────────────────────────────────
  function initConsent() {
    const check = $("#nut-consent-check");
    const btn = $("#nut-consent-btn");
    if (!check || !btn) return;
    check.addEventListener("change", () => { btn.disabled = !check.checked; });
    btn.addEventListener("click", async () => {
      if (!check.checked) return;
      btn.disabled = true;
      try {
        await api("legal/accept/", { method: "POST", body: { documents: ["sensitive_consent"] } });
        location.reload();
      } catch (err) {
        showError($("#nut-consent-error"), err);
        btn.disabled = false;
      }
    });
  }

  const hasConsent = () => !$("#nut-app").hidden;

  // ════════════════════════════════════════════════════════════════════════
  // Profile: goals (#80), settings
  // ════════════════════════════════════════════════════════════════════════

  // The read-only recommended goal (#105) beside each of the user's own.
  function recCellHtml(key, rec) {
    if (!rec || rec.status !== "adult") return "";
    const goal = rec.byKey[key];
    let body;
    if (goal) {
      body = `${esc(rangeText(goal))} <span class="nut-rec-source"${goal.note ? ` title="${esc(goal.note)}"` : ""}>${esc(goal.source)}</span>`;
    } else if (rec.none[key]) {
      body = `<span class="grim-help">${esc(rec.none[key])}</span>`;
    } else if (rec.needs_weight.includes(key)) {
      body = `<span class="grim-help">${esc(t("rec_needs_weight"))}</span>`;
    } else {
      // Left out because the fallbacks for missing sex/age disagree: ask for those.
      const fields = rec.assumed.filter((f) => f !== "activity").map((f) => t(`rec_field_${f}`)).join(", ");
      body = `<span class="grim-help">${esc(t("rec_unresolved", { fields }))}</span>`;
    }
    return `<span class="nut-goal-rec"><span class="nut-goal-rec-label">${esc(t("rec_label"))}</span> ${body}</span>`;
  }

  // Goals as last saved, the recommendations and the hidden gauges (#131).
  const goalsState = { byKey: {}, rec: null, hidden: new Set() };

  // The eye decides whether the nutrient gets a gauge in the Journal (#131).
  // Off (and disabled) only while there's neither my goal nor a recommended one.
  function eyeHtml(key) {
    const eligible = Boolean(goalsState.byKey[key] || (goalsState.rec && goalsState.rec.byKey[key]));
    const on = eligible && !goalsState.hidden.has(key);
    const label = t(on ? "eye_hide" : "eye_show");
    return `<button type="button" class="nut-goal-eye${on ? " is-on" : ""}" data-eye aria-pressed="${on}"
        aria-label="${esc(`${label}: ${t(`n_${key}`)}`)}" title="${esc(label)}"${eligible ? "" : " disabled"}>
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
        <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" fill="none" stroke="currentColor" stroke-width="1.8"/>
        <circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/>
        ${on ? "" : '<path d="M4 4l16 16" stroke="currentColor" stroke-width="1.8"/>'}
      </svg></button>`;
  }

  function goalRowHtml(key, goal, rec) {
    const kind = goal ? goal.kind : "none";
    const low = goal && goal.min_value != null ? goal.min_value : "";
    const high = goal && goal.max_value != null ? goal.max_value : "";
    return `<div class="nut-goal" data-nutrient="${key}" data-kind="${kind}">
      ${eyeHtml(key)}
      <span class="nut-goal-name">${esc(t(`n_${key}`))}</span>
      <select class="nut-goal-kind" aria-label="${esc(t("goal_kind_for", { nutrient: t(`n_${key}`) }))}">${GOAL_KINDS.map((k) =>
        `<option value="${k}"${k === kind ? " selected" : ""}>${esc(t(`goal_${k}`))}</option>`).join("")}</select>
      <input type="number" class="nut-goal-min" min="0" step="any" inputmode="decimal" value="${esc(low)}"
             aria-label="${esc(t("goal_min_for", { nutrient: t(`n_${key}`) }))}">
      <input type="number" class="nut-goal-max" min="0" step="any" inputmode="decimal" value="${esc(high)}"
             aria-label="${esc(t("goal_max_for", { nutrient: t(`n_${key}`) }))}">
      <span class="nut-goal-unit">${esc(UNIT_OF[key])}</span>
      <span class="nut-goal-row-error grim-error" role="alert" hidden></span>
      ${recCellHtml(key, rec)}
    </div>`;
  }

  // Which inputs a goal kind uses: at least → min, at most → max, between → both.
  function syncGoalRow(row) {
    const kind = $(".nut-goal-kind", row).value;
    row.dataset.kind = kind;
    $(".nut-goal-min", row).hidden = !(kind === "at_least" || kind === "between");
    $(".nut-goal-max", row).hidden = !(kind === "at_most" || kind === "between");
  }

  async function loadGoals() {
    const box = $("#nut-goal-rows");
    try {
      const d = await api("goals/");
      const byKey = Object.fromEntries(d.goals.map((g) => [g.nutrient, g]));
      const rec = {
        ...d.recommended,
        byKey: Object.fromEntries(d.recommended.goals.map((g) => [g.nutrient, g])),
        none: Object.fromEntries(d.recommended.none.map((x) => [x.nutrient, x.note])),
      };
      goalsState.byKey = byKey;
      goalsState.rec = rec;
      goalsState.hidden = new Set(d.hidden_gauges || []);
      renderRecStatus(d.recommended);
      box.innerHTML = NUTRIENT_GROUPS.map(([group, keys]) => `<fieldset class="nut-goal-group">
          <legend>${esc(t(group))}</legend>${keys.map((k) => goalRowHtml(k, byKey[k], rec)).join("")}</fieldset>`).join("");
      $$(".nut-goal", box).forEach(syncGoalRow);
    } catch (err) {
      box.innerHTML = `<p class="grim-error">${esc(errorText(err))}</p>`;
    }
  }

  // Why the recommendations are missing or rough: under 18, data not given.
  function renderRecStatus(rec) {
    const el = $("#nut-rec-status");
    if (!el) return;
    let text = "";
    if (rec.status === "minor") text = t("rec_minor");
    else if (rec.assumed.length) text = t("rec_assumed", { fields: rec.assumed.map((f) => t(`rec_field_${f}`)).join(", ") });
    el.textContent = text;
    el.hidden = !text;
  }

  // ── About you (#105): body data. Birth year and sex need no consent. ──
  async function loadBody() {
    try {
      const b = await api("body/");
      $("#nut-birth-year").value = b.birth_year ?? "";
      $("#nut-sex").value = b.sex || "undisclosed";
      $("#nut-weight").value = b.weight_kg ?? "";
      $("#nut-activity").value = b.activity_level || "";
      // Without the consent they can only be cleared, not added or changed.
      $("#nut-weight").disabled = !b.has_consent && b.weight_kg == null;
      $("#nut-activity").disabled = !b.has_consent && !b.activity_level;
      $("#nut-body-consent").hidden = b.has_consent;
      focusMissingBodyField(b);
    } catch (err) { /* the fields just stay empty */ }
  }

  // Arriving from the journal's "Add your weight" (#114): scroll to "About you"
  // and focus what's missing. Weight needs the consent first, so without it
  // the consent section gets the focus instead.
  function focusMissingBodyField(b) {
    if (location.hash !== "#nut-body-form") return;
    let target;
    if (b.weight_kg == null && !b.has_consent) target = $("#nut-consent-check");
    else if (b.weight_kg == null) target = $("#nut-weight");
    else if (!b.birth_year) target = $("#nut-birth-year");
    else if (!b.sex || b.sex === "undisclosed") target = $("#nut-sex");
    else target = $("#nut-weight");
    if (!target) return;
    const section = target.closest("section") || target;
    section.scrollIntoView({ behavior: "smooth", block: "start" });
    target.focus({ preventScroll: true });
  }

  async function saveBody(e) {
    e.preventDefault();
    const errEl = $("#nut-body-error");
    showError(errEl, null);
    const year = $("#nut-birth-year").value;
    const body = { birth_year: year === "" ? null : Number(year), sex: $("#nut-sex").value };
    if (!$("#nut-weight").disabled) {
      const weight = $("#nut-weight").value;
      body.weight_kg = weight === "" ? null : Number(weight);
      body.activity_level = $("#nut-activity").value;
    }
    try {
      await api("body/", { method: "PATCH", body });
      toast(t("toast_body_saved"));
      if (hasConsent()) loadGoals();
    } catch (err) {
      showError(errEl, err);
    }
  }

  // One row as a goal, or why it can't be saved yet (#131): a "between" with one
  // value or min > max stays on screen with its error and isn't sent.
  function readGoalRow(row) {
    const kind = $(".nut-goal-kind", row).value;
    const min = $(".nut-goal-min", row).hidden ? null : ($(".nut-goal-min", row).value || null);
    const max = $(".nut-goal-max", row).hidden ? null : ($(".nut-goal-max", row).value || null);
    const goal = { nutrient: row.dataset.nutrient, kind, min_value: min, max_value: max };
    if (kind === "none") return { goal: null };
    if ((kind !== "at_most" && min == null) || (kind !== "at_least" && max == null)) return { error: t("goal_incomplete") };
    if (kind === "between" && Number(min) > Number(max)) return { error: t("goal_min_over_max") };
    return { goal };
  }

  // The full set to PUT: every complete row; an incomplete one keeps what was saved.
  function goalSetFromForm() {
    return $$("#nut-goal-rows .nut-goal").map((row) => {
      const read = readGoalRow(row);
      if (read.error) return goalsState.byKey[row.dataset.nutrient] || null;
      return read.goal;
    }).filter(Boolean).map((g) => ({ nutrient: g.nutrient, kind: g.kind, min_value: g.min_value, max_value: g.max_value }));
  }

  function setGoalStatus(text) {
    const el = $("#nut-goal-status");
    if (el) el.textContent = text;
  }

  // Autosave (#131): a row saves on change (blur or select), once it is complete.
  let goalSave = Promise.resolve();
  function autosaveGoal(row) {
    const errEl = $("#nut-goal-error");
    const rowErr = $(".nut-goal-row-error", row);
    const read = readGoalRow(row);
    rowErr.hidden = !read.error;
    rowErr.textContent = read.error || "";
    if (read.error) return;
    showError(errEl, null);
    setGoalStatus(t("goal_saving"));
    goalSave = goalSave.then(async () => {
      try {
        const d = await api("goals/", { method: "PUT", body: { goals: goalSetFromForm() } });
        goalsState.byKey = Object.fromEntries(d.goals.map((g) => [g.nutrient, g]));
        goalsState.hidden = new Set(d.hidden_gauges || []);
        $$("#nut-goal-rows .nut-goal").forEach((r) => {
          $("[data-eye]", r).outerHTML = eyeHtml(r.dataset.nutrient);
        });
        setGoalStatus(t("goal_saved"));
        if (!$("#nut-history").hidden) loadHistory();
      } catch (err) {
        setGoalStatus("");
        showError(errEl, err);
      }
    });
  }

  async function toggleEye(btn) {
    const row = btn.closest(".nut-goal");
    const key = row.dataset.nutrient;
    const visible = btn.getAttribute("aria-pressed") !== "true";
    const before = new Set(goalsState.hidden);
    // Optimistic: flip now, roll back if the save fails.
    if (visible) goalsState.hidden.delete(key); else goalsState.hidden.add(key);
    btn.outerHTML = eyeHtml(key);
    try {
      const d = await api("goals/gauges/", { method: "PATCH", body: { nutrient: key, visible } });
      goalsState.hidden = new Set(d.hidden_gauges || []);
    } catch (err) {
      goalsState.hidden = before;
      $("[data-eye]", row).outerHTML = eyeHtml(key);
      showError($("#nut-goal-error"), err);
    }
  }

  async function loadHistory() {
    const box = $("#nut-history");
    try {
      const d = await api("goals/history/");
      if (!d.history.length) {
        box.innerHTML = `<p class="grim-help">${esc(t("history_empty"))}</p>`;
        return;
      }
      box.innerHTML = `<ul class="nut-history-list">${d.history.map((g) => {
        const range = g.valid_to
          ? t("history_range", { from: fmtDate(g.valid_from), to: fmtDate(g.valid_to) })
          : t("history_since", { from: fmtDate(g.valid_from) });
        return `<li${g.valid_to ? "" : ' class="is-active"'}><strong>${esc(t(`n_${g.nutrient}`))}</strong>
          ${esc(targetText(g))} <span class="grim-help">${esc(range)}</span></li>`;
      }).join("")}</ul>`;
    } catch (err) {
      box.innerHTML = `<p class="grim-error">${esc(errorText(err))}</p>`;
    }
  }

  async function loadSettings() {
    try {
      const me = await api("me/");
      $("#nut-tz").value = me.timezone;
    } catch (err) { /* the field just stays empty */ }
    const list = $("#nut-tz-list");
    const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
    list.innerHTML = zones.map((z) => `<option value="${esc(z)}"></option>`).join("");
    try {
      const legal = await api("legal/");
      const c = legal.accepted.sensitive_consent;
      $("#nut-consent-state").textContent = c && !c.withdrawn_at
        ? t("consent_given_on", {
          date: new Date(c.accepted_at).toLocaleDateString(IS_ES ? "es-MX" : "en-US", { day: "numeric", month: "short", year: "numeric" }),
          version: c.version,
        })
        : "";
    } catch (err) { /* informational only */ }
  }

  // ── Connected assistants (MCP, #89) ──
  // A timestamp shown on the viewer's own calendar day (not the UTC one).
  const fmtStamp = (iso) => new Date(iso).toLocaleDateString(IS_ES ? "es-MX" : "en-US", { day: "numeric", month: "short", year: "numeric" });

  async function loadConnections() {
    const list = $("#nut-mcp-list");
    try {
      const { connections } = await api("mcp/connections/");
      list.innerHTML = connections.length
        ? connections.map((c) => `<li class="nut-mcp-item" data-uuid="${esc(c.uuid)}">
            <div class="nut-entry-body"><strong>${esc(c.name || t("mcp_unnamed"))}</strong>
              <span class="nut-entry-amount">${esc(t("mcp_connected_on", { date: fmtStamp(c.created_at) }))}${c.last_used_at ? ` · ${esc(t("mcp_last_used", { date: fmtStamp(c.last_used_at) }))}` : ""}</span></div>
            <button type="button" class="grim-link-btn grim-danger" data-mcp-disconnect>${esc(t("mcp_disconnect"))}</button>
          </li>`).join("")
        : `<li class="grim-help nut-empty">${esc(t("mcp_none"))}</li>`;
    } catch (err) {
      list.innerHTML = `<li class="grim-error">${esc(errorText(err))}</li>`;
    }
  }

  async function onConnectionsClick(e) {
    const btn = e.target.closest("[data-mcp-disconnect]");
    if (!btn) return;
    if (btn.dataset.armed !== "1") {
      btn.dataset.armed = "1";
      btn.textContent = t("mcp_disconnect_confirm");
      return;
    }
    try {
      await api(`mcp/connections/${encodeURIComponent(btn.closest(".nut-mcp-item").dataset.uuid)}/`, { method: "DELETE" });
      toast(t("toast_mcp_disconnected"));
      loadConnections();
    } catch (err) { toast(errorText(err)); }
  }

  function initProfile() {
    initConsent();
    loadConnections();
    loadBody();
    $("#nut-mcp-list").addEventListener("click", onConnectionsClick);
    $("#nut-body-form").addEventListener("submit", saveBody);
    if (!hasConsent()) return;
    loadGoals();
    loadSettings();
    // No "Save goals" button any more (#131): Enter just commits the row.
    $("#nut-goal-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const row = document.activeElement && document.activeElement.closest(".nut-goal");
      if (row) autosaveGoal(row);
    });
    $("#nut-goal-rows").addEventListener("change", (e) => {
      const row = e.target.closest(".nut-goal");
      if (!row) return;
      if (e.target.classList.contains("nut-goal-kind")) syncGoalRow(row);
      autosaveGoal(row);
    });
    $("#nut-goal-rows").addEventListener("click", (e) => {
      const eye = e.target.closest("[data-eye]");
      if (eye && !eye.disabled) toggleEye(eye);
    });
    $("#nut-history-toggle").addEventListener("click", (e) => {
      const box = $("#nut-history");
      box.hidden = !box.hidden;
      e.currentTarget.setAttribute("aria-expanded", String(!box.hidden));
      e.currentTarget.textContent = box.hidden ? t("history_show") : t("history_hide");
      if (!box.hidden) loadHistory();
    });
    $("#nut-tz-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("me/", { method: "PATCH", body: { timezone: $("#nut-tz").value.trim() } });
        toast(t("toast_tz_saved"));
      } catch (err) {
        toast(errorText(err));
      }
    });
    const withdraw = $("#nut-withdraw-btn");
    withdraw.addEventListener("click", async () => {
      if (withdraw.dataset.armed !== "1") {
        withdraw.dataset.armed = "1";
        withdraw.textContent = t("withdraw_confirm");
        return;
      }
      try {
        await api("legal/withdraw/", { method: "POST", body: { delete_data: $("#nut-withdraw-delete").checked } });
        location.reload();
      } catch (err) {
        toast(errorText(err));
      }
    });
  }

  // ════════════════════════════════════════════════════════════════════════
  // Journal: meal log (#81) + ritual planner (#83)
  // ════════════════════════════════════════════════════════════════════════

  const journal = { entries: [], editing: null, source: "spell", picked: null, planPicked: null, seq: 0 };
  const isToday = () => CFG.day === CFG.today;
  const spellTitle = (s) => (IS_ES && s.title_es) || s.title;
  const reagentName = (r) => (IS_ES && r.name_es) || r.name;
  const unitText = (u, qty) => {
    if (u === "serving") return Number(qty) === 1 ? t("unit_serving") : t("unit_servings");
    if (u === "portion") return "";
    return I18N[`unit_${u}`] || u;
  };
  const amountText = (e) => (e.unit === "portion" ? "" : `${fmtNum(e.quantity)} ${unitText(e.unit, e.quantity)}`);
  const spellLink = (uuid) => `${CFG.grimoireRoot}spell/${encodeURIComponent(uuid)}/`;

  function nowTime() {
    const d = new Date();
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  // The list shows what the gauges count (#124): the window ending at the
  // scrubber's tick, fetched once the scrubber settles.
  async function loadWindow() {
    const my = ++journal.seq;
    const end = roll.data && !roll.follow ? roll.data.ticks[roll.index] : null;
    const qs = `span=${roll.span}${end ? `&end=${encodeURIComponent(end)}` : ""}`;
    try {
      const [win, plan] = await Promise.all([
        api(`intake/window/?${qs}`),
        api(`plan/day/?date=${encodeURIComponent(CFG.day)}`),
      ]);
      if (my !== journal.seq) return;
      journal.entries = win.entries;
      renderWindowHead(win, end);
      renderEntries(win.entries, win.end_date);
      renderUpcoming(win.planned);
      renderPlan(plan);
    } catch (err) {
      $("#nut-entries").innerHTML = `<li class="grim-error">${esc(errorText(err))}</li>`;
    }
  }
  const loadWindowSoon = debounce(loadWindow, 250);
  const loadDay = loadWindow; // the plan and the list reload together

  function renderWindowHead(win, end) {
    const el = $("#nut-log-window");
    if (!el) return;
    const days = roll.span === "24h" ? "24h" : "7d";
    el.textContent = end ? t(`window_until_${days}`, { end: fmtTick(end) }) : t(`window_last_${days}`);
  }

  // Something was logged, edited, eaten or removed: the window moves, then the list.
  function refreshAll() {
    loadRolling();
  }

  function goalListHtml(goals) {
    return `<ul class="nut-goal-status">${goals.map((g) => `<li class="nut-goal-line nut-goal-line--${esc(g.status)}">
        <span class="nut-goal-line-name">${esc(t(`n_${g.nutrient}`))}</span>
        <strong>${esc(valueText(g.nutrient, g.value, g.missing))}</strong>
        <span class="grim-help">${esc(targetText(g))}</span>
        ${statusBadge(g.status)}</li>`).join("")}</ul>`;
  }

  // "21:30" on the window end's date; "yesterday 21:30" / "Tue 3 Mar, 21:30" otherwise.
  function entryWhen(e, endDate) {
    if (!endDate || e.local_date === endDate) return e.local_time;
    const prev = new Date(`${endDate}T12:00:00`);
    prev.setDate(prev.getDate() - 1);
    const two = (n) => String(n).padStart(2, "0");
    const yesterday = `${prev.getFullYear()}-${two(prev.getMonth() + 1)}-${two(prev.getDate())}`;
    if (e.local_date === yesterday) return t("when_yesterday", { time: e.local_time });
    return t("when_day", { day: fmtDate(e.local_date, { weekday: "short", day: "numeric", month: "short" }), time: e.local_time });
  }

  function renderEntries(entries, endDate) {
    const list = $("#nut-entries");
    if (!entries.length) {
      list.innerHTML = `<li class="grim-help nut-empty">${esc(t("entries_empty_window"))}</li>`;
      return;
    }
    list.innerHTML = entries.map((e) => {
      const kcal = e.nutrients.kcal != null || e.missing.kcal
        ? valueText("kcal", e.nutrients.kcal || 0, e.missing.kcal) : "";
      const name = e.source === "spell" && e.spell
        ? `<a class="grim-casting-spell" href="${esc(spellLink(e.spell))}">${esc(e.label)}</a>`
        : `<span class="grim-casting-spell">${esc(e.label)}</span>`;
      const grams = e.grams != null && e.unit !== "g" ? ` <span class="grim-help">(${esc(fmtAmount(e.grams))} g)</span>` : "";
      return `<li class="nut-entry" data-uuid="${esc(e.uuid)}">
        <time class="nut-entry-time">${esc(entryWhen(e, endDate))}</time>
        <div class="nut-entry-body">${name}
          <span class="nut-entry-amount">${esc(amountText(e))}${grams}</span>
          ${e.planned_meal ? `<span class="grim-badge">${esc(t("from_plan"))}</span>` : ""}
          ${e.estimated ? `<span class="grim-badge is-warn">${esc(t("badge_estimated_short"))}</span>` : ""}
        </div>
        <span class="nut-entry-kcal">${esc(kcal)}</span>
        <div class="grim-casting-actions">
          <button type="button" class="grim-link-btn" data-entry-edit>${esc(t("act_edit"))}</button>
          <button type="button" class="grim-link-btn grim-danger" data-entry-delete>${esc(t("act_delete"))}</button>
        </div></li>`;
    }).join("");
  }

  // Plans not eaten yet, from the window end's day on (#124). They have a date
  // and a time but haven't happened, so they sit apart from the window.
  function renderUpcoming(meals) {
    const box = $("#nut-upcoming");
    if (!box) return;
    if (!meals.length) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    box.innerHTML = `<h3 class="grim-section-title">${esc(t("upcoming_title"))}</h3>
      <ul class="nut-entries">${meals.map((m) => `<li class="nut-plan-item nut-entry" data-uuid="${esc(m.uuid)}">
        <time class="nut-entry-time">${esc(t("when_day", { day: fmtDate(m.date, { weekday: "short", day: "numeric", month: "short" }), time: String(m.time || "").slice(0, 5) }))}</time>
        <div class="nut-entry-body"><span class="grim-casting-spell">${esc(m.spell_title)}</span>
          <span class="nut-entry-amount">${esc(t(`slot_${m.slot}`))} · ${esc(`${fmtNum(m.quantity)} ${unitText(m.unit, m.quantity)}`)}</span></div>
        <span class="nut-entry-kcal"></span>
        <div class="grim-casting-actions"><button type="button" class="grim-link-btn" data-plan-eat>${esc(t("plan_eat"))}</button></div>
      </li>`).join("")}</ul>`;
  }

  // ── How you're doing: the moving window + time in range (services/rolling.py) ──
  // One GET rolling/ brings every hourly tick of the history: values, goal
  // bands and statuses, all judged on the server. Dragging the scrubber or the
  // chart only re-renders; it never asks the server again.
  const SVG = "http://www.w3.org/2000/svg";
  const roll = { span: "24h", days: 7, data: null, index: 0, follow: true, nutrient: null, seq: 0, geom: null };
  const tickDay = (iso) => String(iso).slice(0, 10);
  const tickClock = (iso) => String(iso).slice(11, 16);
  const fmtTick = (iso) => `${fmtDate(tickDay(iso), { weekday: "short", day: "numeric", month: "short" })}, ${tickClock(iso)}`;
  const lastIndex = () => (roll.data ? roll.data.ticks.length - 1 : 0);
  // "Now": the last real tick. Ticks after it are projected (#132, 24h only).
  const nowIndex = () => {
    const d = roll.data;
    if (!d) return 0;
    const projected = d.projected || [];
    let i = d.ticks.length - 1;
    while (i > 0 && projected[i]) i -= 1;
    return i;
  };
  const isProjected = (i) => Boolean(roll.data && roll.data.projected && roll.data.projected[i]);
  const spanHours = () => (roll.span === "24h" ? 24 : 7 * 24);

  // A tick moved back by some hours, still on the user's own clock: ticks come
  // with their UTC offset ("…T18:00:00-06:00"), so the browser's zone never matters.
  function shiftIso(iso, hoursBack) {
    const m = String(iso).match(/([+-])(\d\d):(\d\d)$/);
    const offset = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
    const d = new Date(Date.parse(iso) - hoursBack * 3600e3 + offset * 60e3);
    const two = (n) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}T${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
  }

  function niceMax(v) {
    if (!(v > 0)) return 1;
    const p = 10 ** Math.floor(Math.log10(v));
    for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  }

  // Two goal sets judged over the same window (#105): "mine" and "who" (recommended).
  const SETS = ["mine", "who"];
  const statusOf = (n, i, set) => {
    const st = roll.data.sets[set].status[n];
    return st ? st[i] : null;
  };

  // What a gauge shows (#117): off my goal but inside the recommended one is
  // "near" (yellow), not "missed"; an uncertain recommendation greys it instead.
  // Display only — time in range still judges against my goal.
  function shownStatus(n, i) {
    const mine = statusOf(n, i, "mine");
    const who = statusOf(n, i, "who");
    if (!mine) return who;
    if (mine === "missed" && who === "met") return "near";
    if (mine === "missed" && who === "uncertain") return "uncertain";
    return mine;
  }

  function goalOf(n, i, set = "mine") {
    const s = roll.data.sets[set];
    const low = s.low[n] ? s.low[n][i] : null;
    const high = s.high[n] ? s.high[n][i] : null;
    if (low == null && high == null) return null;
    return { nutrient: n, kind: low != null && high != null ? "between" : low != null ? "at_least" : "at_most", min_value: low, max_value: high };
  }

  const summaryOf = (n, set) => roll.data.sets[set].summary.find((x) => x.nutrient === n) || null;

  // Why some gauges have no recommended goal (#114): no weight, or a sex/birth
  // year the fallbacks can't agree without. Each line links to "About you".
  function renderWhoMissing(who) {
    const el = $("#nut-who-missing");
    if (!el) return;
    const names = (keys) => keys.map((n) => t(`n_${n}`)).join(", ");
    const link = (label) => `<a href="${esc(`${CFG.profile}#nut-body-form`)}">${esc(label)}</a>`;
    const lines = [];
    if (who.status_reason === "adult" && (who.needs_weight || []).length) {
      lines.push(`${esc(t("who_needs_weight", { nutrients: names(who.needs_weight) }))} ${link(t("who_needs_weight_link"))}`);
    }
    if (who.status_reason === "adult" && (who.unresolved || []).length) {
      const fields = (who.assumed || []).filter((f) => f !== "activity").map((f) => t(`rec_field_${f}`)).join(", ");
      lines.push(`${esc(t("who_unresolved", { nutrients: names(who.unresolved), fields }))} ${link(t("who_unresolved_link"))}`);
    }
    el.innerHTML = lines.map((line) => `<span class="nut-who-missing-line">${line}</span>`).join("");
    el.hidden = !lines.length;
  }

  function initialIndex(d) {
    const last = d.ticks.length - 1;
    if (CFG.day === CFG.today) return last;
    for (let i = last; i >= 0; i -= 1) if (tickDay(d.ticks[i]) === CFG.day) return i;
    return last;
  }

  async function loadRolling() {
    const my = ++roll.seq;
    try {
      // One request: scrubbing (also into the projected hours) never asks again.
      const ahead = roll.span === "24h" ? "&ahead=24" : "";
      const d = await api(`rolling/?span=${roll.span}&days=${roll.days}${ahead}`);
      if (my !== roll.seq) return;
      const kept = roll.data && !roll.follow ? roll.data.ticks[roll.index] : null;
      roll.data = d;
      const found = kept ? d.ticks.indexOf(kept) : -1;
      roll.index = found >= 0 ? found : (roll.follow ? nowIndex() : initialIndex(d));
      roll.follow = roll.index === nowIndex();
      if (!d.tracked.includes(roll.nutrient)) roll.nutrient = d.tracked[0] || null;
      $("#nut-who-minor").hidden = d.sets.who.status_reason !== "minor";
      renderWhoMissing(d.sets.who);
      const scrub = $("#nut-scrub");
      scrub.max = String(lastIndex());
      scrub.value = String(roll.index);
      scrub.disabled = lastIndex() < 1;
      renderTimelineDays();
      renderChips();
      renderHistory();
      renderNow();
      loadWindow();
    } catch (err) {
      $("#nut-gauges").innerHTML = `<p class="grim-error">${esc(errorText(err))}</p>`;
    }
  }

  function setIndex(i) {
    roll.index = Math.max(0, Math.min(lastIndex(), i));
    roll.follow = roll.index === nowIndex();
    $("#nut-scrub").value = String(roll.index);
    renderNow();
    renderChips();
    moveCursor();
    loadWindowSoon();
  }

  function renderNow() {
    const d = roll.data;
    if (!d) return;
    const i = roll.index;
    const iso = d.ticks[i];
    const range = t("window_range", { from: fmtTick(shiftIso(iso, spanHours())), to: fmtTick(iso) });
    $("#nut-window-range").textContent = range;
    const projected = isProjected(i);
    $("#nut-window-label").textContent = projected ? t("window_projection") : roll.follow ? t("window_live") : t("window_past");
    $("#nut-projection-note").hidden = !projected;
    $("#nut-scrub").setAttribute("aria-valuetext", projected ? `${t("window_projection")}: ${range}` : range);
    placeWindow();
    $("#nut-now-btn").hidden = roll.follow;
    // Gauges (#131): my goal or any recommended one, minus the eyes turned off.
    const hidden = new Set(d.hidden_gauges || []);
    const eligible = d.tracked.filter((n) => statusOf(n, i, "mine") != null || statusOf(n, i, "who") != null);
    const goals = eligible.filter((n) => !hidden.has(n));
    // Everything hidden: no heading, note or empty grid at all.
    const allHidden = eligible.length > 0 && !goals.length;
    $("#nut-now-title").hidden = allHidden;
    $("#nut-legend").hidden = allHidden;
    $("#nut-gauges").hidden = allHidden;
    const note = roll.span === "7d" ? `<p class="grim-help">${esc(t("avg_note"))}</p>` : "";
    $("#nut-gauges").innerHTML = allHidden ? "" : goals.length
      ? `${note}${goals.map((n) => gaugeHtml(n, i)).join("")}`
      : `${note}<p class="grim-help">${esc(t("no_goals_yet"))} <a class="grim-back" href="${esc(CFG.profile)}">${esc(t("set_goals"))}</a></p>
         <dl class="grim-macros nut-key-totals">${KEY_TOTALS.map((k) =>
          `<div><dt>${esc(t(`n_${k}`))}</dt><dd>${esc(valueText(k, d.values[k][i], d.missing[k][i]))}</dd></div>`).join("")}</dl>`;
    if (!$("#nut-all").hidden) renderAll();
  }

  // The highlighted stretch of the timeline: exactly the hours the window counts.
  function placeWindow() {
    const d = roll.data;
    const span = Math.max(1, d.ticks.length - 1);
    const end = roll.index / span;
    const width = Math.min(end, spanHours() / (span * d.step_hours));
    const el = $("#nut-timeline-window");
    el.style.left = `${(end - width) * 100}%`;
    el.style.width = `${Math.max(width * 100, 0.6)}%`;
    // The projected stretch past now (#132), drawn apart.
    const future = $("#nut-timeline-future");
    const nowAt = nowIndex() / span;
    future.hidden = nowAt >= 1;
    future.style.left = `${nowAt * 100}%`;
    future.style.width = `${(1 - nowAt) * 100}%`;
  }

  function renderTimelineDays() {
    const d = roll.data;
    const span = Math.max(1, d.ticks.length - 1);
    const midnights = d.ticks.map((iso, i) => [iso, i]).filter(([iso]) => tickClock(iso) === "00:00");
    // As many day labels as fit (~64px each, leaving room for "now"), never overlapping.
    const width = $("#nut-timeline-days").clientWidth || 600;
    const fit = Math.max(1, Math.floor(width / 64) - 1);
    const every = Math.max(1, Math.ceil(midnights.length / fit));
    // Labels near the right edge would collide with "now".
    const nowAt = nowIndex() / span;
    $("#nut-timeline-days").innerHTML = midnights.filter(([, i], k) => k % every === 0 && Math.abs(i / span - nowAt) > 72 / width).map(([iso, i]) =>
      `<span style="left:${(i / span) * 100}%">${esc(fmtDate(tickDay(iso), { weekday: "short", day: "numeric" }))}</span>`).join("")
      + `<span class="is-now" style="left:${nowAt * 100}%">${esc(t("today_now"))}</span>`;
  }

  // One gauge, both ranges: my goal filled, the recommended one dashed. The
  // headline status and delta follow my goal, or the recommended one without it.
  function gaugeHtml(n, i) {
    const d = roll.data;
    const value = d.values[n][i];
    const missing = d.missing[n][i];
    const mine = goalOf(n, i, "mine");
    const who = goalOf(n, i, "who");
    const status = shownStatus(n, i);
    const goal = mine || who;
    const low = goal.min_value;
    const high = goal.max_value;
    const unit = UNIT_OF[n];
    const bound = (g) => Math.max((g && g.max_value) || 0, ((g && g.min_value) || 0) * 1.25);
    const top = Math.max(value, bound(mine), bound(who), 1) * 1.1;
    const at = (x) => Math.min(100, (x / top) * 100);
    const band = (g, cls) => {
      if (!g) return "";
      const from = g.min_value != null ? at(g.min_value) : 0;
      const to = g.max_value != null ? at(g.max_value) : 100;
      return `<span class="${cls}" style="left:${from}%;width:${Math.max(0, to - from)}%"></span>`;
    };
    // My goal's dot follows the gauge, so "near" is yellow there too.
    const dotOf = (set) => (set === "mine" && status === "near" ? status : statusOf(n, i, set));
    const target = (set, g) => `<span class="nut-gauge-target nut-gauge-target--${set}">
        <span class="nut-dot nut-dot--${esc(dotOf(set))}" aria-hidden="true"></span>
        ${esc(t(`set_${set}`))}: ${esc(rangeText(g))} · ${esc(t(`status_${statusOf(n, i, set)}`))}</span>`;
    let delta;
    if (status === "not_logged") delta = t("gauge_nothing");
    else if (high != null && value > high) delta = t("gauge_over", { n: fmtAmount(value - high), unit });
    else if (low != null && value < low) delta = t(missing ? "gauge_short_maybe" : "gauge_short", { n: fmtAmount(low - value), unit });
    else delta = t("gauge_in");
    const name = t(`n_${n}`);
    const targets = SETS.map((set) => [set, goalOf(n, i, set)]).filter(([, g]) => g);
    const label = `${name}: ${valueText(n, value, missing)}, ${status === "near" ? `${t("status_near")}, ` : ""}${targets.map(([set, g]) =>
      `${t(`set_${set}`)} ${rangeText(g)} ${t(`status_${statusOf(n, i, set)}`)}`).join(", ")}`;
    return `<button type="button" class="nut-gauge nut-gauge--${esc(status)}${n === roll.nutrient ? " is-selected" : ""}"
        data-nutrient="${n}" aria-pressed="${n === roll.nutrient}" aria-label="${esc(label)}">
      <span class="nut-gauge-head"><span class="nut-gauge-name">${esc(name)}</span>
        <span class="nut-gauge-value">${esc(valueText(n, value, missing))}</span></span>
      <span class="nut-gauge-track" aria-hidden="true">
        ${band(mine, "nut-gauge-band")}${band(who, "nut-gauge-band nut-gauge-band--who")}
        <span class="nut-gauge-fill" style="width:${at(value)}%"></span>
      </span>
      <span class="nut-gauge-foot"><span class="nut-gauge-delta">${esc(delta)}</span>${statusBadge(status)}</span>
      <span class="nut-gauge-targets">${targets.map(([set, g]) => target(set, g)).join("")}</span>
    </button>`;
  }

  function renderAll() {
    const d = roll.data;
    const i = roll.index;
    $("#nut-all").innerHTML = NUTRIENT_GROUPS.map(([group, keys]) => `<div class="grim-nutrient-group"><h3>${esc(t(group))}</h3>
      <dl class="grim-nutrient-table">${keys.map((k) => `<div${d.missing[k][i] ? ' class="is-incomplete"' : ""}>
        <dt>${esc(t(`n_${k}`))}</dt><dd>${esc(valueText(k, d.values[k][i], d.missing[k][i]))}</dd></div>`).join("")}</dl></div>`).join("");
  }

  function renderChips() {
    const d = roll.data;
    const pct = (n, set) => {
      const s = summaryOf(n, set);
      return s ? `${s.pct == null ? "—" : `${s.pct}%`}` : null;
    };
    $("#nut-hist-chips").innerHTML = d.tracked.map((n) => {
      const parts = SETS.map((set) => [set, pct(n, set)]).filter(([, v]) => v != null);
      const short = shortfall(n, roll.index);
      const shortTitle = short ? ` title="${esc(t(short === "missed" ? "chip_short" : "chip_maybe_short"))}"` : "";
      return `<button type="button" class="grim-scope-btn${n === roll.nutrient ? " is-on" : ""}${short ? ` is-short is-short--${short}` : ""}"
        data-chip="${n}" aria-pressed="${n === roll.nutrient}"${shortTitle}>${esc(t(`n_${n}`))}${short ? `<span class="sr-only"> (${esc(t(short === "missed" ? "chip_short" : "chip_maybe_short"))})</span>` : ""}
        <span class="nut-chip-pct">${parts.map(([set, v]) => `<span class="nut-chip-set nut-chip-set--${set}" title="${esc(t(`set_${set}`))}">${esc(v)}</span>`).join(" · ")}</span></button>`;
    }).join("");
  }

  // Below the goal's minimum at tick i (#125): my goal, else the recommended one.
  // "missed" = known short; "uncertain" = short, but unknown values could cover it.
  function shortfall(n, i) {
    const d = roll.data;
    if (!d || !d.logged[i]) return null;
    const goal = goalOf(n, i, "mine") || goalOf(n, i, "who");
    if (!goal || goal.min_value == null || d.values[n][i] >= goal.min_value) return null;
    return d.missing[n][i] ? "uncertain" : "missed";
  }

  function selectNutrient(n) {
    roll.nutrient = n;
    renderChips();
    renderHistory();
    renderNow();
  }

  function svgEl(name, attrs) {
    const el = document.createElementNS(SVG, name);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  }

  function renderHistory() {
    const d = roll.data;
    const n = roll.nutrient;
    const box = $("#nut-hist");
    if (!n) {
      box.innerHTML = `<p class="grim-help">${esc(t("adh_no_goals"))}</p>`;
      roll.geom = null;
      return;
    }
    // Time in range against each set the nutrient has: "My goal X %", "Recommended Y %".
    const stat = SETS.map((set) => {
      const s = summaryOf(n, set);
      if (!s) return "";
      const share = (k) => (s.judged ? `${Math.round((k / s.judged) * 100)}%` : "—");
      return s.judged
        ? `<div class="nut-tir-set nut-tir-set--${set}"><p class="nut-tir"><strong class="nut-tir-pct">${s.pct}%</strong>
            <span>${esc(t(`tir_of_time_${set}`))}</span></p>
           <p class="grim-help">${esc(t("tir_breakdown", { out: share(s.out_of_range), unc: share(s.uncertain), hours: s.not_logged * d.step_hours }))}</p></div>`
        : `<p class="grim-help">${esc(t(`set_${set}`))}: ${esc(t("tir_none"))}</p>`;
    }).join("");
    box.innerHTML = `<div class="nut-tir-sets">${stat}</div>
      <div class="nut-chart" id="nut-chart"><div class="nut-tip" id="nut-tip" hidden></div></div>
      <ol class="nut-strip" id="nut-strip" aria-label="${esc(t("strip_label"))}"></ol>
      <details class="nut-table"><summary>${esc(t("table_show"))}</summary><div id="nut-table"></div></details>`;
    drawChart(n);
    drawStrip(n);
  }

  function drawChart(n) {
    const d = roll.data;
    const wrap = $("#nut-chart");
    const W = Math.max(300, Math.round(wrap.clientWidth || 640));
    const H = 220;
    const m = { l: 52, r: 12, t: 24, b: 30 };
    const pw = W - m.l - m.r;
    const ph = H - m.t - m.b;
    const N = nowIndex() + 1; // projected ticks never enter time in range
    const vals = d.values[n];
    let peak = 0;
    for (let i = 0; i < N; i += 1) {
      if (d.logged[i]) peak = Math.max(peak, vals[i]);
      for (const set of SETS) {
        const s = d.sets[set];
        if (s.low[n]) peak = Math.max(peak, s.high[n][i] || 0, (s.low[n][i] || 0) * 1.25);
      }
    }
    const yMax = niceMax(peak * 1.05);
    const x = (i) => m.l + (N > 1 ? (i / (N - 1)) * pw : pw);
    const y = (v) => m.t + ph - (Math.min(v, yMax) / yMax) * ph;
    roll.geom = { x, y, m, pw, N, W, H };

    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img",
      "aria-label": t("chart_label", { nutrient: t(`n_${n}`), span: t(roll.span === "24h" ? "span_24h" : "span_7d"), days: roll.days }) });
    // Recessive grid: three hairlines with clean values.
    for (const v of [0, yMax / 2, yMax]) {
      svg.appendChild(svgEl("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: "nut-grid" }));
      const label = svgEl("text", { x: m.l - 8, y: y(v) + 4, class: "nut-axis", "text-anchor": "end" });
      label.textContent = `${fmtAmount(v)}`;
      svg.appendChild(label);
    }
    const unitLabel = svgEl("text", { x: m.l, y: m.t - 12, class: "nut-axis", "text-anchor": "start" });
    unitLabel.textContent = UNIT_OF[n];
    // Day labels at local midnights, thinned to about six.
    const midnights = d.ticks.map((iso, i) => [iso, i]).filter(([iso]) => tickClock(iso) === "00:00");
    const every = Math.max(1, Math.ceil(midnights.length / 6));
    midnights.forEach(([iso, i], k) => {
      if (k % every) return;
      const label = svgEl("text", { x: x(i), y: H - 8, class: "nut-axis", "text-anchor": "middle" });
      label.textContent = fmtDate(tickDay(iso), { day: "numeric", month: "short" });
      svg.appendChild(label);
    });
    // Goal bands: the range that counts as met, segment by segment as goals
    // change — mine filled, the recommended one (#105) dashed on top.
    for (const set of SETS) {
      const s = d.sets[set];
      if (!s.low[n]) continue;
      let band = [];
      const flushBand = () => {
        if (band.length > 1) {
          const top = band.map(([i, lo, hi]) => `${x(i)},${y(hi == null ? yMax : hi)}`);
          const bottom = band.slice().reverse().map(([i, lo]) => `${x(i)},${y(lo == null ? 0 : lo)}`);
          svg.appendChild(svgEl("polygon", { points: [...top, ...bottom].join(" "), class: set === "who" ? "nut-band nut-band--who" : "nut-band" }));
        }
        band = [];
      };
      for (let i = 0; i < N; i += 1) {
        const lo = s.low[n][i];
        const hi = s.high[n][i];
        if (lo == null && hi == null) flushBand();
        else band.push([i, lo, hi]);
      }
      flushBand();
    }
    // The line: the window's value, broken where nothing was logged.
    let path = "";
    let pen = false;
    for (let i = 0; i < N; i += 1) {
      if (!d.logged[i]) { pen = false; continue; }
      path += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(vals[i]).toFixed(1)}`;
      pen = true;
    }
    if (path) svg.appendChild(svgEl("path", { d: path, class: "nut-line" }));
    svg.appendChild(svgEl("line", { id: "nut-cursor-line", class: "nut-cursor", y1: m.t, y2: m.t + ph }));
    svg.appendChild(svgEl("circle", { id: "nut-cursor-dot", class: "nut-cursor-dot", r: 5 }));
    svg.appendChild(svgEl("line", { id: "nut-hover-line", class: "nut-hover", y1: m.t, y2: m.t + ph, visibility: "hidden" }));
    const hit = svgEl("rect", { x: m.l, y: m.t, width: pw, height: ph, class: "nut-hit" });
    svg.appendChild(hit);
    svg.appendChild(unitLabel);
    wrap.appendChild(svg);

    const indexAt = (evt) => {
      const r = svg.getBoundingClientRect();
      const px = ((evt.clientX - r.left) / r.width) * W;
      return Math.round(((px - m.l) / pw) * (N - 1));
    };
    let dragging = false;
    hit.addEventListener("pointermove", (evt) => {
      const i = Math.max(0, Math.min(N - 1, indexAt(evt)));
      showTip(n, i);
      if (dragging) setIndex(i);
    });
    hit.addEventListener("pointerleave", () => { hideTip(); dragging = false; });
    hit.addEventListener("pointerdown", (evt) => {
      dragging = true;
      hit.setPointerCapture(evt.pointerId);
      setIndex(indexAt(evt));
    });
    hit.addEventListener("pointerup", () => { dragging = false; });
    moveCursor();
  }

  function moveCursor() {
    const g = roll.geom;
    const line = document.getElementById("nut-cursor-line");
    const dot = document.getElementById("nut-cursor-dot");
    if (!g || !line) return;
    const i = Math.min(roll.index, g.N - 1);
    line.setAttribute("x1", g.x(i));
    line.setAttribute("x2", g.x(i));
    const logged = roll.data.logged[i];
    dot.setAttribute("visibility", logged ? "visible" : "hidden");
    if (logged) {
      dot.setAttribute("cx", g.x(i));
      dot.setAttribute("cy", g.y(roll.data.values[roll.nutrient][i]));
    }
  }

  function showTip(n, i) {
    const g = roll.geom;
    const d = roll.data;
    const tip = $("#nut-tip");
    const hover = document.getElementById("nut-hover-line");
    hover.setAttribute("x1", g.x(i));
    hover.setAttribute("x2", g.x(i));
    hover.setAttribute("visibility", "visible");
    tip.innerHTML = `<strong>${esc(fmtTick(d.ticks[i]))}</strong>
      <span>${esc(d.logged[i] ? valueText(n, d.values[n][i], d.missing[n][i]) : t("status_not_logged"))}</span>
      ${SETS.map((set) => {
        const goal = goalOf(n, i, set);
        const status = statusOf(n, i, set);
        return goal ? `<span class="grim-help">${esc(t(`set_${set}`))}: ${esc(rangeText(goal))}</span>${status ? statusBadge(status) : ""}` : "";
      }).join("")}`;
    tip.hidden = false;
    const wrapW = $("#nut-chart").clientWidth;
    const px = (g.x(i) / g.W) * wrapW;
    tip.style.left = `${Math.min(Math.max(px, 70), wrapW - 70)}px`;
  }

  function hideTip() {
    const tip = $("#nut-tip");
    const hover = document.getElementById("nut-hover-line");
    if (tip) tip.hidden = true;
    if (hover) hover.setAttribute("visibility", "hidden");
  }

  function drawStrip(n) {
    const d = roll.data;
    // The day strip follows my goal, or the recommended one without it.
    const set = d.sets.mine.daily[n] ? "mine" : "who";
    const byDay = Object.fromEntries((d.sets[set].daily[n] || []).map((x) => [x.date, x]));
    const days = [...new Set(d.ticks.slice(0, nowIndex() + 1).map(tickDay))];
    $("#nut-strip").innerHTML = days.map((day) => {
      const cell = byDay[day];
      const label = cell
        ? t("strip_day", { date: fmtDate(day, { weekday: "long", day: "numeric", month: "long" }), pct: `${cell.pct}%`, hours: cell.judged * d.step_hours })
        : t("strip_empty", { date: fmtDate(day, { weekday: "long", day: "numeric", month: "long" }) });
      const style = cell ? ` style="--in:${(0.12 + (cell.pct / 100) * 0.88).toFixed(2)}"` : "";
      return `<li><button type="button" class="nut-strip-day${cell ? "" : " is-empty"}"${style} data-day="${day}"
        title="${esc(label)}" aria-label="${esc(label)}"></button></li>`;
    }).join("");
    $("#nut-table").innerHTML = `<table class="nut-tir-table"><thead><tr><th scope="col">${esc(t("th_day"))}</th>
      <th scope="col">${esc(t("th_pct"))}</th><th scope="col">${esc(t("th_hours"))}</th></tr></thead><tbody>${days.map((day) => {
      const cell = byDay[day];
      return `<tr><td>${esc(fmtDate(day))}</td><td>${cell ? `${cell.pct}%` : "—"}</td><td>${cell ? cell.judged * d.step_hours : 0}</td></tr>`;
    }).join("")}</tbody></table>`;
  }

  function onRollingClick(e) {
    const span = e.target.closest("[data-span]");
    if (span) {
      roll.span = span.dataset.span;
      $$("[data-span]").forEach((b) => { b.classList.toggle("is-on", b === span); b.setAttribute("aria-pressed", String(b === span)); });
      loadRolling();
      return true;
    }
    const days = e.target.closest("[data-days]");
    if (days) {
      roll.days = Number(days.dataset.days);
      $$("[data-days]").forEach((b) => { b.classList.toggle("is-on", b === days); b.setAttribute("aria-pressed", String(b === days)); });
      loadRolling();
      return true;
    }
    const chip = e.target.closest("[data-chip]");
    if (chip) { selectNutrient(chip.dataset.chip); return true; }
    const gauge = e.target.closest(".nut-gauge");
    if (gauge) {
      // Selects it for the history chart and opens its cauldron (#107).
      selectNutrient(gauge.dataset.nutrient);
      openCauldron(gauge.dataset.nutrient);
      return true;
    }
    const day = e.target.closest("[data-day]");
    if (day) {
      const ticks = roll.data.ticks;
      for (let i = ticks.length - 1; i >= 0; i -= 1) if (tickDay(ticks[i]) === day.dataset.day) { setIndex(i); break; }
      return true;
    }
    if (e.target.closest("#nut-now-btn")) { setIndex(nowIndex()); return true; }
    if (e.target.closest("#nut-all-toggle")) {
      const box = $("#nut-all");
      box.hidden = !box.hidden;
      e.target.setAttribute("aria-expanded", String(!box.hidden));
      e.target.textContent = box.hidden ? t("all_show") : t("all_hide");
      if (!box.hidden) renderAll();
      return true;
    }
    return false;
  }

  // ── The goal cauldron (#107): what a card's number is made of ──
  // GET rolling/breakdown/ for the card's nutrient, window and tick. The potion
  // (seen from above) is a pie of the top spells/reagents; what's unknown rises
  // as fog, and each fog item can be filled (POST rolling/fill/).
  const cauldron = { nutrient: null, data: null, seq: 0 };
  const POT = { cx: 160, cy: 118, r: 112, squash: 0.34 };

  function slicePath(r, a0, a1) {
    if (a1 - a0 >= Math.PI * 2 - 1e-6) return `M${-r},0a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0Z`;
    const p = (a) => `${(r * Math.cos(a)).toFixed(2)},${(r * Math.sin(a)).toFixed(2)}`;
    return `M0,0L${p(a0)}A${r},${r} 0 ${a1 - a0 > Math.PI ? 1 : 0},1 ${p(a1)}Z`;
  }

  const rowName = (row) => (row.kind === "others" ? t("cauldron_others", { n: row.groups }) : row.label);
  const reagentLink = (uuid) => `${CFG.grimoireRoot}reagent/${encodeURIComponent(uuid)}/`;
  const rowLink = (row) => (row.spell ? spellLink(row.spell) : row.reagent ? reagentLink(row.reagent) : null);
  const nutAmount = (n, v) => `${fmtAmount(v)} ${UNIT_OF[n]}`;

  function cauldronStatus(n) {
    const i = roll.index;
    return shownStatus(n, i) || "none";
  }

  async function openCauldron(n) {
    const dlg = $("#nut-cauldron");
    if (!dlg || !roll.data) return;
    cauldron.nutrient = n;
    $("#nut-cauldron-title").textContent = t(`n_${n}`);
    const iso = roll.data.ticks[roll.index];
    $("#nut-cauldron-sub").textContent = t("window_range", { from: fmtTick(shiftIso(iso, spanHours())), to: fmtTick(iso) })
      + (roll.span === "7d" ? ` · ${t("cauldron_avg")}` : "");
    dlg.dataset.status = cauldronStatus(n);
    if (!dlg.open) dlg.showModal();
    await loadCauldron(true);
  }

  async function loadCauldron(animate) {
    const my = ++cauldron.seq;
    const n = cauldron.nutrient;
    const iso = roll.data.ticks[roll.index];
    try {
      const d = await api(`rolling/breakdown/?span=${roll.span}&nutrient=${encodeURIComponent(n)}&end=${encodeURIComponent(iso)}`);
      if (my !== cauldron.seq) return;
      cauldron.data = d;
      renderCauldron(d, animate);
    } catch (err) {
      if (my !== cauldron.seq) return;
      $("#nut-cauldron-body").innerHTML = `<p class="grim-error">${esc(errorText(err))}</p>`;
    }
  }

  function potSvg(d) {
    const n = d.nutrient;
    const sized = d.pie.filter((row) => row.amount > 0);
    const sum = sized.reduce((a, row) => a + row.amount, 0);
    let a = -Math.PI / 2;
    const slices = sized.map((row, k) => {
      const a0 = a;
      a += (row.amount / sum) * Math.PI * 2;
      const mid = (a0 + a) / 2;
      const href = rowLink(row);
      const label = `${rowName(row)}: ${nutAmount(n, row.amount)}${row.pct != null ? ` (${row.pct}%)` : ""}`;
      const shape = `<path class="nut-slice nut-slice--${row.kind === "others" ? "others" : k}" d="${slicePath(POT.r, a0, a)}"
          style="--i:${k};--dx:${(Math.cos(mid) * 10).toFixed(1)}px;--dy:${(Math.sin(mid) * 10).toFixed(1)}px"/>`;
      return href
        ? `<a href="${esc(href)}" class="nut-slice-link" data-label="${esc(label)}" aria-label="${esc(label)}">${shape}</a>`
        : `<g class="nut-slice-link" tabindex="0" role="img" data-label="${esc(label)}" aria-label="${esc(label)}">${shape}</g>`;
    }).join("");
    const fogCount = d.fog.length ? Math.min(7, 2 + d.fog.length * 2) : 0;
    const full = d.fog.length && !sized.length;
    const fog = Array.from({ length: full ? 9 : fogCount }, (_, k) =>
      `<ellipse class="nut-fog" cx="${POT.cx - 90 + ((k * 47) % 180)}" cy="${POT.cy - 6 - (k % 3) * 14}" rx="${46 + (k % 2) * 18}" ry="${14 + (k % 3) * 5}" style="--i:${k}"/>`).join("");
    const embers = Array.from({ length: 7 }, (_, k) =>
      `<circle class="nut-ember" cx="${92 + k * 23}" cy="${276 - (k % 2) * 5}" r="${5 + (k % 3) * 2}" style="--i:${k}"/>`).join("");
    const bubbles = sized.length || full ? Array.from({ length: 5 }, (_, k) =>
      `<circle class="nut-bubble" cx="${POT.cx - 70 + k * 34}" cy="${POT.cy + (k % 2 ? 8 : -6)}" r="${3 + (k % 3)}" style="--i:${k}"/>`).join("") : "";
    return `<svg viewBox="0 0 320 300" role="img" aria-labelledby="nut-cauldron-title nut-cauldron-total">
      <defs><filter id="nut-fog-blur" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="7"/></filter></defs>
      <g class="nut-embers" aria-hidden="true">${embers}</g>
      <path class="nut-pot-leg" d="M78 250 L66 284 M242 250 L254 284" aria-hidden="true"/>
      <path class="nut-pot" d="M36 ${POT.cy} Q36 262 160 262 Q284 262 284 ${POT.cy} Z" aria-hidden="true"/>
      <ellipse class="nut-pot-rim" cx="${POT.cx}" cy="${POT.cy}" rx="${POT.r + 12}" ry="${(POT.r + 12) * POT.squash}" aria-hidden="true"/>
      <g transform="translate(${POT.cx} ${POT.cy}) scale(1 ${POT.squash})">
        <circle class="nut-potion" r="${POT.r}" aria-hidden="true"/>
        <g class="nut-swirl">${slices}</g>
      </g>
      <g aria-hidden="true">${bubbles}</g>
      <g class="nut-fogs${full ? " is-full" : ""}" filter="url(#nut-fog-blur)" aria-hidden="true">${fog}</g>
      <text class="nut-steam" x="${POT.cx}" y="44" text-anchor="middle" aria-hidden="true">${esc(t(`n_${n}`))}</text>
    </svg>`;
  }

  function fillFormHtml(n, target) {
    const name = (IS_ES && target.name_es) || target.name;
    const hint = target.editable ? t("fill_own") : t("fill_copy");
    return `<form class="nut-fill" data-reagent="${esc(target.reagent)}">
      <label class="grim-field"><span>${esc(t("fill_reagent_label", { name, unit: UNIT_OF[n] }))}</span>
        <input type="number" name="value" min="0" step="any" inputmode="decimal" required></label>
      <button type="submit" class="btn-cauldron btn-cauldron--ghost">${esc(t("fill_save"))}</button>
      <p class="grim-help">${esc(hint)}</p>
    </form>`;
  }

  function fogItemHtml(n, item) {
    const href = rowLink(item);
    const name = href ? `<a href="${esc(href)}">${esc(item.label)}</a>` : esc(item.label);
    let forms;
    if (!item.fill) forms = `<p class="grim-help">${esc(t("fill_gone"))}</p>`;
    else if (item.fill.not_owner) forms = `<p class="grim-help">${esc(t("fill_not_owner"))}</p>`;
    else if (item.fill.quick) {
      forms = item.fill.quick.map((q) => `<form class="nut-fill" data-entry="${esc(q.entry)}">
          <label class="grim-field"><span>${esc(t("fill_quick_label", { time: fmtTick(q.eaten_at), unit: UNIT_OF[n] }))}</span>
            <input type="number" name="value" min="0" step="any" inputmode="decimal" required></label>
          <button type="submit" class="btn-cauldron btn-cauldron--ghost">${esc(t("fill_save"))}</button>
        </form>`).join("");
    } else if (item.fill.reagents.length) forms = item.fill.reagents.map((r) => fillFormHtml(n, r)).join("");
    else forms = `<p class="grim-help">${esc(t("fill_none"))}</p>`;
    const partly = item.amount > 0 ? ` · ${esc(t("fog_partly", { amount: nutAmount(n, item.amount) }))}` : "";
    return `<li class="nut-fog-item"><p><strong>${name}</strong>
        <span class="grim-help">${esc(t(item.entries === 1 ? "cauldron_entries_one" : "cauldron_entries_other", { n: item.entries }))}${partly}</span></p>${forms}</li>`;
  }

  function renderCauldron(d, animate) {
    const n = d.nutrient;
    const dlg = $("#nut-cauldron");
    dlg.dataset.status = cauldronStatus(n);
    $("#nut-cauldron-total").textContent = d.entries
      ? `${d.lower_bound ? "≥ " : ""}${nutAmount(n, d.total)}${d.span === "7d" ? ` ${t("cauldron_per_day")}` : ""}`
      : "";
    const pot = $("#nut-cauldron-pot");
    pot.classList.toggle("is-pouring", Boolean(animate));
    pot.classList.toggle("is-empty", !d.entries);
    pot.innerHTML = potSvg(d);
    $("#nut-cauldron-caption").textContent = "";
    if (!d.entries) {
      $("#nut-cauldron-body").innerHTML = `<p class="grim-help nut-cauldron-empty">${esc(t("cauldron_empty"))}</p>`;
      return;
    }
    const list = d.pie.length
      ? `<ol class="nut-cauldron-list">${d.pie.map((row, k) => {
        const href = rowLink(row);
        const name = href ? `<a href="${esc(href)}">${esc(rowName(row))}</a>` : esc(rowName(row));
        return `<li><span class="nut-swatch nut-slice--${row.kind === "others" ? "others" : k}" aria-hidden="true"></span>
          <span class="nut-cauldron-name">${name}${row.estimated ? ` <span class="grim-badge is-warn">${esc(t("badge_estimated_short"))}</span>` : ""}</span>
          <span class="nut-cauldron-amount">${esc(nutAmount(n, row.amount))}</span>
          <span class="nut-cauldron-pct">${row.pct != null ? `${row.pct}%` : ""}</span></li>`;
      }).join("")}</ol>`
      : `<p class="grim-help">${esc(t("cauldron_all_fog"))}</p>`;
    const fog = d.fog.length
      ? `<section class="nut-cauldron-fog" aria-labelledby="nut-fog-title">
          <h3 class="grim-section-title" id="nut-fog-title">${esc(t("fog_title"))}</h3>
          <p class="grim-help">${esc(t("fog_help"))}</p>
          <ul class="nut-fog-list">${d.fog.map((item) => fogItemHtml(n, item)).join("")}</ul></section>`
      : "";
    $("#nut-cauldron-body").innerHTML = list + fog;
  }

  async function fillGap(form) {
    const input = form.elements.value;
    const body = { nutrient: cauldron.nutrient, value: input.value };
    if (form.dataset.reagent) body.reagent = form.dataset.reagent;
    else body.entry = form.dataset.entry;
    const btn = form.querySelector("button");
    btn.disabled = true;
    try {
      const res = await api("rolling/fill/", { method: "POST", body });
      toast(t(res.entries_refreshed ? "fill_saved" : "fill_saved_only"));
      await loadCauldron(false);
      loadRolling();
    } catch (err) {
      toast(errorText(err));
      btn.disabled = false;
    }
  }

  function showSliceCaption(el) {
    const link = el && el.closest(".nut-slice-link");
    $$(".nut-slice-link.is-lifted", $("#nut-cauldron-pot")).forEach((x) => { if (x !== link) x.classList.remove("is-lifted"); });
    if (link) link.classList.add("is-lifted");
    $("#nut-cauldron-caption").textContent = link ? link.dataset.label : "";
  }

  function initCauldron() {
    const dlg = $("#nut-cauldron");
    if (!dlg) return;
    $("#nut-cauldron-close").addEventListener("click", () => dlg.close());
    // A click on the backdrop (outside the panel) closes it too.
    dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
    // On phones it is a bottom sheet: dragging its head down closes it too.
    if (window.CauldronSheet) window.CauldronSheet.wireSwipe(dlg, $(".nut-cauldron-head", dlg), () => dlg.close());
    dlg.addEventListener("close", () => {
      cauldron.seq += 1;
      const card = $(`.nut-gauge[data-nutrient="${cauldron.nutrient}"]`);
      if (card) card.focus();
    });
    dlg.addEventListener("submit", (e) => {
      const form = e.target.closest(".nut-fill");
      if (!form) return;
      e.preventDefault();
      fillGap(form);
    });
    const pot = $("#nut-cauldron-pot");
    pot.addEventListener("mouseover", (e) => showSliceCaption(e.target));
    pot.addEventListener("mouseleave", () => showSliceCaption(null));
    pot.addEventListener("focusin", (e) => showSliceCaption(e.target));
    pot.addEventListener("focusout", () => showSliceCaption(null));
  }

  function initRolling() {
    $("#nut-scrub").addEventListener("input", (e) => setIndex(Number(e.target.value)));
    window.addEventListener("resize", debounce(() => { if (roll.data) { renderTimelineDays(); renderHistory(); } }, 200));
    // The window moves with the clock: refresh while it's following "now".
    setInterval(() => { if (roll.follow && !document.hidden) loadRolling(); }, 5 * 60 * 1000);
    loadRolling();
    initCauldron();
  }

  // ── Entry form ──
  // "spell" / "reagent" follow whatever was picked from the one search box;
  // "quick" is typing it by hand when the search doesn't have it.
  function setSource(source, reagent = null) {
    journal.source = source;
    $$("#nut-entry-form [data-for]").forEach((el) => {
      el.hidden = !el.dataset.for.split(" ").includes(source);
    });
    const unit = $("#nut-entry-unit");
    const units = source === "spell" ? ["serving", "g"] : reagentUnits(reagent);
    unit.innerHTML = units.map((u) => `<option value="${u}">${esc(u === "serving" ? t("unit_servings") : (I18N[`unit_${u}`] || u))}</option>`).join("");
  }

  // An ingredient's own measures first (its standard one, e.g. a glass of
  // Coca-Cola, is the default), then weight, then volume if it has a density.
  // Unknown (an entry being edited): every unit.
  function reagentUnits(r) {
    if (!r || !r.grams_per_unit) return REAGENT_UNITS;
    const own = ["glass", "piece", "cup", "tbsp", "tsp"].filter((u) => r.grams_per_unit[u]);
    const volume = r.density_g_per_ml ? ["ml", "l", "cup", "tbsp", "tsp"] : [];
    return [...new Set([...own, "g", "kg", "oz", "lb", ...volume])];
  }

  function pick(target, item) {
    const isPlan = target === "plan";
    if (isPlan) journal.planPicked = item; else journal.picked = item;
    const el = $(isPlan ? "#nut-plan-picked" : "#nut-entry-picked");
    el.hidden = !item;
    el.innerHTML = item
      ? `<span class="grimoire-reagent">${esc(item.title)}</span> <button type="button" class="grim-link-btn" data-unpick="${target}">${esc(t("change"))}</button>`
      : "";
    $(isPlan ? "#nut-plan-search" : "#nut-entry-search").hidden = !!item;
    $(isPlan ? "#nut-plan-results" : "#nut-entry-results").hidden = true;
    if (!isPlan && item && item.kind) {
      setSource(item.kind, item);
      $("#nut-entry-form").elements.quantity.value = "1";
    }
  }

  const fold = (x) => String(x).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

  async function search(target, q) {
    const results = $(target === "plan" ? "#nut-plan-results" : "#nut-entry-results");
    if (!q.trim()) {
      results.hidden = true;
      return;
    }
    try {
      const qs = encodeURIComponent(q);
      const asSpell = (s) => ({ kind: "spell", uuid: s.uuid, title: spellTitle(s), servings: s.servings });
      let rows;
      if (target === "plan") {
        rows = (await gapi(`spells/?q=${qs}`)).slice(0, 8).map(asSpell);
      } else {
        // Dishes and ingredients in one list: exact name, then starts-with, then the rest.
        const [spells, reagents] = await Promise.all([gapi(`spells/?q=${qs}`), gapi(`reagents/?q=${qs}`)]);
        const f = fold(q);
        const rank = (r) => (fold(r.title) === f ? 0 : fold(r.title).startsWith(f) ? 1 : 2);
        rows = [
          ...spells.slice(0, 6).map(asSpell),
          ...reagents.slice(0, 6).map((r) => ({
            kind: "reagent", uuid: r.uuid, title: reagentName(r),
            grams_per_unit: r.grams_per_unit, density_g_per_ml: r.density_g_per_ml,
          })),
        ].filter((r) => !journal.editing || r.kind === journal.editing.source) // a logged entry keeps its kind
          .map((r, i) => [rank(r), i, r]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, 8).map((x) => x[2]);
      }
      const kindTag = (r) => (target === "plan" ? "" : ` <span class="nut-kind">${esc(t(r.kind === "spell" ? "kind_spell" : "kind_reagent"))}</span>`);
      results.innerHTML = (rows.length
        ? rows.map((r, i) => `<li role="option" tabindex="-1" data-i="${i}">${esc(r.title)}${kindTag(r)}</li>`).join("")
        : `<li class="grim-help">${esc(t("no_matches"))}</li>`)
        + (target === "plan" || journal.editing ? "" : `<li role="option" tabindex="-1" class="nut-manual" data-manual>${esc(t("type_it_in", { q: q.trim() }))}</li>`);
      results._rows = rows;
      results.hidden = false;
    } catch (err) {
      results.innerHTML = `<li class="grim-error">${esc(errorText(err))}</li>`;
      results.hidden = false;
    }
  }
  const searchEntrySoon = debounce((q) => search("entry", q), 250);
  const searchPlanSoon = debounce((q) => search("plan", q), 250);

  function resetEntryForm() {
    const form = $("#nut-entry-form");
    form.reset();
    journal.editing = null;
    pick("entry", null);
    $("#nut-entry-search").value = "";
    setSource("spell");
    form.elements.time.value = isToday() ? nowTime() : "12:00";
    form.elements.quantity.value = "1";
    $("#nut-entry-form-title").textContent = t("form_log");
    $("#nut-entry-submit").textContent = t("form_log_btn");
    $("#nut-entry-cancel").hidden = true;
    showError($("#nut-entry-error"), null);
  }

  function editEntry(entry) {
    const form = $("#nut-entry-form");
    journal.editing = entry;
    setSource(entry.source);
    form.elements.time.value = entry.local_time;
    if (entry.source === "quick") {
      form.elements.label.value = entry.label;
      for (const k of KEY_TOTALS) form.elements[k].value = entry.nutrients[k] != null ? entry.nutrients[k] : "";
      pick("entry", null);
    } else {
      pick("entry", { uuid: entry.source === "spell" ? entry.spell : entry.reagent, title: entry.label, keep: true });
      form.elements.quantity.value = entry.quantity;
      form.elements.unit.value = entry.unit;
    }
    $("#nut-entry-form-title").textContent = t("form_edit");
    $("#nut-entry-submit").textContent = t("form_save_btn");
    $("#nut-entry-cancel").hidden = false;
    form.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  // Floating "Log a meal": jumps to the form (a fresh one unless an edit is open)
  // and hides itself while the form is on screen.
  function initFab() {
    const fab = $("#nut-fab");
    const form = $("#nut-entry-form");
    fab.addEventListener("click", () => {
      if (!journal.editing) resetEntryForm();
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      form.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "center" });
      const target = journal.source === "quick" ? form.elements.label : $("#nut-entry-search");
      (target.hidden ? form.elements.quantity : target).focus({ preventScroll: true });
    });
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(([e]) => fab.classList.toggle("is-away", e.isIntersecting), { threshold: 0.25 })
        .observe(form);
    }
  }

  async function submitEntry(e) {
    e.preventDefault();
    const form = $("#nut-entry-form");
    const errEl = $("#nut-entry-error");
    showError(errEl, null);
    const time = form.elements.time.value || (isToday() ? nowTime() : "12:00");
    const body = { source: journal.source, eaten_at: `${CFG.day}T${time}` };
    if (journal.source === "quick") {
      body.label = form.elements.label.value.trim();
      // Keep values the form doesn't show (an entry may carry more than the key totals).
      body.values = {};
      if (journal.editing && journal.editing.source === "quick") {
        Object.assign(body.values, journal.editing.nutrients);
        for (const k of KEY_TOTALS) delete body.values[k];
      }
      for (const k of KEY_TOTALS) if (form.elements[k].value !== "") body.values[k] = Number(form.elements[k].value);
    } else {
      const picked = journal.picked;
      if (!picked) {
        showError(errEl, t("pick_food_first"));
        return;
      }
      // Editing keeps the logged snapshot unless another spell/ingredient was picked.
      if (!picked.keep) body[journal.source] = picked.uuid;
      body.quantity = Number(form.elements.quantity.value);
      body.unit = form.elements.unit.value;
    }
    try {
      if (journal.editing) {
        await api(`intake/${encodeURIComponent(journal.editing.uuid)}/`, { method: "PATCH", body });
        toast(t("toast_entry_saved"));
      } else {
        await api("intake/", { method: "POST", body });
        toast(t("toast_entry_logged"));
      }
      resetEntryForm();
      refreshAll();
    } catch (err) {
      showError(errEl, err);
    }
  }

  // ── Plan ──
  function renderPlan(plan) {
    const box = $("#nut-plan");
    box.innerHTML = SLOTS.map((slot) => {
      const meals = plan.meals.filter((m) => m.slot === slot);
      const items = meals.map((m) => {
        const kcal = m.nutrients ? valueText("kcal", m.nutrients.kcal || 0, m.missing && m.missing.kcal) : "";
        const title = m.spell && m.available
          ? `<a class="grim-casting-spell" href="${esc(spellLink(m.spell))}">${esc(m.spell_title)}</a>`
          : `<span class="grim-casting-spell is-removed">${esc(m.spell_title)}</span>`;
        const actions = m.eaten
          ? `<span class="nut-status nut-status--met">${esc(t("plan_eaten"))}</span>`
          : `${m.available ? `<button type="button" class="grim-link-btn" data-plan-eat>${esc(t("plan_eat"))}</button>` : `<span class="grim-help">${esc(t("plan_unavailable"))}</span>`}
             <button type="button" class="grim-link-btn grim-danger" data-plan-remove>${esc(t("act_remove"))}</button>`;
        return `<li class="nut-plan-item${m.eaten ? " is-eaten" : ""}" data-uuid="${esc(m.uuid)}">
          <div class="nut-entry-body">${title}<span class="nut-entry-amount">${esc(`${fmtNum(m.quantity)} ${unitText(m.unit, m.quantity)}`)}${m.grams != null && m.unit !== "g" ? ` (${esc(fmtAmount(m.grams))} g)` : ""}</span></div>
          <span class="nut-entry-kcal">${esc(kcal)}</span>
          <div class="grim-casting-actions">${actions}</div></li>`;
      }).join("");
      return `<div class="nut-slot"><h3 class="grim-section-title">${esc(t(`slot_${slot}`))}</h3>
        ${items ? `<ul class="nut-plan-list">${items}</ul>` : `<p class="grim-help nut-empty">${esc(t("slot_empty"))}</p>`}</div>`;
    }).join("");
    const pending = plan.meals.some((m) => !m.eaten && m.available);
    const projected = $("#nut-projected");
    if (!pending) {
      projected.innerHTML = "";
      return;
    }
    const byKey = Object.fromEntries(plan.projected.map((n) => [n.key, n]));
    projected.innerHTML = `<h3 class="grim-section-title">${esc(t("projected_title"))}</h3>
      <dl class="grim-macros nut-key-totals">${KEY_TOTALS.map((k) =>
        `<div><dt>${esc(t(`n_${k}`))}</dt><dd>${esc(valueText(k, byKey[k].value, byKey[k].missing))}</dd></div>`).join("")}</dl>
      ${plan.goals.length ? goalListHtml(plan.goals) : ""}`;
  }

  async function submitPlan(e) {
    e.preventDefault();
    const form = $("#nut-plan-form");
    const errEl = $("#nut-plan-error");
    showError(errEl, null);
    if (!journal.planPicked) {
      showError(errEl, t("pick_spell_first"));
      return;
    }
    try {
      await api("plan/", {
        method: "POST",
        body: {
          date: CFG.day,
          slot: form.elements.slot.value,
          time: form.elements.time.value || null,
          spell: journal.planPicked.uuid,
          quantity: Number(form.elements.quantity.value),
          unit: form.elements.unit.value,
        },
      });
      toast(t("toast_planned"));
      pick("plan", null);
      $("#nut-plan-search").value = "";
      refreshAll();
    } catch (err) {
      showError(errEl, err);
    }
  }

  async function onJournalClick(e) {
    if (onRollingClick(e)) return;
    // Not in the search: type it by hand, starting from what was searched.
    if (e.target.closest("[data-manual]")) {
      const form = $("#nut-entry-form");
      const q = $("#nut-entry-search").value.trim();
      pick("entry", null);
      setSource("quick");
      form.elements.label.value = q;
      form.elements.kcal.focus();
      return;
    }
    if (e.target.closest("[data-back-search]")) {
      if (journal.editing) return; // a logged entry keeps its kind while editing
      setSource("spell");
      $("#nut-entry-search").focus();
      return;
    }
    const option = e.target.closest(".grim-suggest li[data-i]");
    if (option) {
      const list = option.parentElement;
      const row = list._rows[Number(option.dataset.i)];
      pick(list.id === "nut-plan-results" ? "plan" : "entry", row);
      return;
    }
    const unpick = e.target.closest("[data-unpick]");
    if (unpick) {
      pick(unpick.dataset.unpick, null);
      $(unpick.dataset.unpick === "plan" ? "#nut-plan-search" : "#nut-entry-search").focus();
      return;
    }
    const entryEl = e.target.closest(".nut-entry");
    if (entryEl && e.target.closest("[data-entry-edit]")) {
      const entry = journal.entries.find((x) => x.uuid === entryEl.dataset.uuid);
      if (entry) editEntry(entry);
      return;
    }
    const del = e.target.closest("[data-entry-delete]");
    if (entryEl && del) {
      if (del.dataset.armed !== "1") {
        del.dataset.armed = "1";
        del.textContent = t("act_delete_confirm");
        return;
      }
      try {
        await api(`intake/${encodeURIComponent(entryEl.dataset.uuid)}/`, { method: "DELETE" });
        if (journal.editing && journal.editing.uuid === entryEl.dataset.uuid) resetEntryForm();
        refreshAll();
      } catch (err) { toast(errorText(err)); }
      return;
    }
    const planEl = e.target.closest(".nut-plan-item");
    if (planEl && e.target.closest("[data-plan-eat]")) {
      try {
        // Logged at its planned date and time, or now if that is still ahead (#132); the entry stays editable.
        await api(`plan/${encodeURIComponent(planEl.dataset.uuid)}/eat/`, { method: "POST", body: {} });
        toast(t("toast_eaten"));
        refreshAll();
      } catch (err) { toast(errorText(err)); }
      return;
    }
    if (planEl && e.target.closest("[data-plan-remove]")) {
      try {
        await api(`plan/${encodeURIComponent(planEl.dataset.uuid)}/`, { method: "DELETE" });
        loadDay();
      } catch (err) { toast(errorText(err)); }
    }
  }

  function initJournal() {
    initConsent();
    $("#nut-day-title").textContent = isToday()
      ? `${t("today")} · ${fmtDate(CFG.day, { weekday: "long", day: "numeric", month: "long" })}`
      : fmtDate(CFG.day, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    if (!hasConsent()) return;
    resetEntryForm();
    roll.follow = isToday(); // a past day opens the window at that day's end
    initRolling(); // the list follows once the window is known (#124)
    initFab();
    $("#nut-entry-form").addEventListener("submit", submitEntry);
    $("#nut-plan-form").addEventListener("submit", submitPlan);
    // The planned time follows the slot until the user picks one (#132).
    const planForm = $("#nut-plan-form");
    const slotTime = () => { planForm.elements.time.value = SLOT_TIMES[planForm.elements.slot.value] || ""; };
    planForm.elements.slot.addEventListener("change", slotTime);
    slotTime();
    $("#nut-entry-cancel").addEventListener("click", resetEntryForm);
    $("#nut-entry-search").addEventListener("input", (e) => searchEntrySoon(e.target.value));
    $("#nut-plan-search").addEventListener("input", (e) => searchPlanSoon(e.target.value));
    $("#nut-app").addEventListener("click", onJournalClick);
    if (PREFILL) {
      const item = { uuid: PREFILL.uuid, title: PREFILL.title, servings: PREFILL.servings };
      if (PREFILL.mode === "plan") {
        pick("plan", item);
        $("#nut-plan-form").scrollIntoView({ block: "center" });
      } else {
        setSource("spell");
        pick("entry", item);
        $("#nut-entry-form").scrollIntoView({ block: "center" });
      }
    }
  }

  if (PAGE === "accept") initAccept();
  else if (PAGE === "age") initAge();
  else if (PAGE === "profile") initProfile();
  else if (PAGE === "journal") initJournal();
})();
