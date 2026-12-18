/* The Forge — adaptive calisthenics front-end.
   Talks to /cauldron/api/ (DRF). No framework; vanilla fetch + DOM. */
(function () {
  "use strict";

  const API = window.FORGE_API; // e.g. /cauldron/api/
  const FORGE_ROOT = window.FORGE_ROOT || "/cauldron/forge/"; // e.g. /cauldron/forge/
  // data-tab key → URL slug. Mirrors FORGE_SECTIONS in views.py; keep in step.
  const TAB_SLUGS = {
    equipment: "equipment",
    trial: "the-trial",
    today: "today",
    exercises: "exercises",
    progress: "progress",
    about: "about",
  };
  const SLUG_TABS = Object.fromEntries(Object.entries(TAB_SLUGS).map(([t, s]) => [s, t]));
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const LOADABLE = ["dumbbells", "bands", "barbell"];

  // ── i18n ───────────────────────────────────────────────────────────────────
  // UI strings come translated from the server (forge_i18n.forge_strings →
  // #forge-i18n); `%(name)s` placeholders. Plurals ship as `<key>_one` /
  // `<key>_other` (ngettext at n=1 / n=2). Catalog names (#forge-catalog-i18n)
  // are keyed by the English name, which stays the identifier everywhere —
  // translate only at display time.
  const LANG = String(window.FORGE_LANG || document.documentElement.lang || "en");
  const IS_ES = LANG.toLowerCase().startsWith("es");
  const I18N = JSON.parse(($("#forge-i18n") || {}).textContent || "{}");
  const CATALOG = JSON.parse(($("#forge-catalog-i18n") || {}).textContent || "{}");

  function t(key, vars) {
    let s = I18N[key] || key;
    if (vars) s = s.replace(/%\((\w+)\)s/g, (_, name) => (name in vars ? vars[name] : ""));
    return s;
  }
  function tn(key, n, vars) {
    return t(`${key}_${n === 1 ? "one" : "other"}`, Object.assign({ n }, vars));
  }
  // Display names. Unknown names (e.g. a rung added after the page loaded)
  // fall back to the English name they came with.
  function exName(name) {
    const e = (CATALOG.exercises || {})[name];
    return (e && e.name) || name || "";
  }
  function exCues(name, fallback) {
    const e = (CATALOG.exercises || {})[name];
    return (e && e.cues) || fallback || "";
  }
  function patternName(key, fallback) {
    return (CATALOG.patterns || {})[key] || fallback || key || "";
  }
  function muscleName(key, fallback) {
    return (CATALOG.muscles || {})[key] || fallback || key || "";
  }
  function equipName(key, fallback) {
    return (CATALOG.equipment || {})[key] || fallback || key || "";
  }
  const fmtNum = (n, opts) => new Intl.NumberFormat(LANG, opts).format(n);
  // "8 reps" / "30 seconds", pluralised.
  function unitCount(isTimed, n) {
    return tn(isTimed ? "n_seconds" : "n_reps", n);
  }
  // A YYYY-MM-DD date in the page language (noon, so no timezone shifts the day).
  function fmtDate(iso, opts = { year: "numeric", month: "short", day: "numeric" }) {
    const d = new Date(`${String(iso).slice(0, 10)}T12:00:00`);
    return isNaN(d) ? String(iso) : d.toLocaleDateString(LANG, opts);
  }
  // Case- and accent-insensitive search key ("Sentadilla" matches "sentadílla").
  function foldText(s) {
    return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  }
  // "Blocked. Substitute: X. Swapped in 2 live prescriptions."
  function blockedNotice(res) {
    const parts = [t("blocked")];
    parts.push(res.substitute ? t("substitute_is", { name: exName(res.substitute.name) }) : t("no_substitute"));
    if (res.swapped) parts.push(tn("swapped_n", res.swapped));
    return parts.join(" ");
  }

  // ── XSS guard ─────────────────────────────────────────────────────────────
  function esc(str) {
    const d = document.createElement("div");
    d.textContent = str == null ? "" : String(str);
    return d.innerHTML;
  }

  // ── CSRF (Django) ──────────────────────────────────────────────────────────
  function getCookie(name) {
    const m = document.cookie.match("(^|;)\\s*" + name + "\\s*=\\s*([^;]+)");
    return m ? decodeURIComponent(m.pop()) : "";
  }

  // "Today" is the date on this device (#56): the server reads the zone from
  // every call. Never stored; an unknown zone falls back server-side.
  const DEVICE_TZ = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (_) { return ""; }
  })();

  async function api(path, { method = "GET", body } = {}) {
    const opts = {
      method,
      headers: { "X-CSRFToken": getCookie("csrftoken") },
      credentials: "same-origin",
    };
    if (DEVICE_TZ) opts.headers["X-Cauldron-Timezone"] = DEVICE_TZ;
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const resp = await fetch(API + path, opts);
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`${resp.status}: ${text}`);
    }
    return resp.status === 204 ? null : resp.json();
  }

  // Pull a readable line out of an `api()` rejection. DRF field errors arrive as
  // `{"dumbbell_plates": ["..."]}` behind a "400: " prefix — surface the message
  // itself so a rejected inventory tells the user what was wrong with it.
  function apiErrorText(err) {
    const raw = String((err && err.message) || "");
    const body = raw.replace(/^\d+:\s*/, "");
    try {
      const data = JSON.parse(body);
      const msgs = [];
      Object.entries(data).forEach(([field, val]) => {
        const list = Array.isArray(val) ? val : [val];
        list.forEach((m) => msgs.push(field === "detail" ? String(m) : `${field}: ${m}`));
      });
      if (msgs.length) return msgs.join(" ");
    } catch (e) { /* not JSON — fall through to the raw text */ }
    return body || t("err_generic");
  }

  // ── UI helpers ─────────────────────────────────────────────────────────────
  const loader = $("#forge-loader");
  const toast = $("#forge-toast");
  let toastTimer = null;

  const forgeApp = $("#forge-app");

  function showLoader(on) {
    loader.hidden = !on;
    loader.innerHTML = "";
    if (on) {
      if (window.CauldronLoader) {
        loader.appendChild(window.CauldronLoader.build(window.CauldronLoader.randomCaption(), 120));
      }
      forgeApp.setAttribute("inert", "");
    } else {
      forgeApp.removeAttribute("inert");
    }
  }
  function notify(msg) {
    toast.textContent = msg;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.hidden = true), 4000);
  }

  // ── Section URLs ───────────────────────────────────────────────────────────
  // Every section has its own URL; the app itself never reloads. `switchTab` is
  // the single choke point for section changes, so history lives there.
  function sectionUrl(name) {
    const slug = TAB_SLUGS[name];
    return slug ? FORGE_ROOT + slug + "/" : null;
  }

  function writeHistory(name, replace) {
    const url = sectionUrl(name);
    if (!url) return;
    // Re-selecting the current section shouldn't stack a duplicate entry.
    if (!replace && url === location.pathname) return;
    history[replace ? "replaceState" : "pushState"]({ tab: name }, "", url);
  }

  function tabFromPath(pathname) {
    const m = pathname.match(/\/forge\/([^/]+)\/?$/);
    return m ? SLUG_TABS[m[1]] : null;
  }

  function switchTab(name, push = true) {
    $$(".forge-tab").forEach((t) => t.classList.toggle("is-active", t.dataset.tab === name));
    $$(".forge-panel").forEach((p) => p.classList.toggle("is-active", p.dataset.panel === name));
    if (push) writeHistory(name);
    if (name === "trial") loadTrial();
    if (name === "today") loadToday();
    if (name === "exercises") {
      if (catalogView === "tree") loadCatalogTree();
      else loadCatalog();
    }
    if (name === "progress") { loadProgress(); loadHistory(); }
  }

  $$(".forge-tab").forEach((t) => t.addEventListener("click", () => switchTab(t.dataset.tab)));

  window.addEventListener("popstate", (e) => {
    const name = (e.state && e.state.tab) || tabFromPath(location.pathname);
    if (name) switchTab(name, false);
  });

  // ── Forge sound + timers ───────────────────────────────────────────────────
  // Mystical "ping" presets synthesised with the Web Audio API (no asset files).
  let _audioCtx = null;
  function audioCtx() {
    if (!_audioCtx) _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    return _audioCtx;
  }
  function tone(ctx, freq, t0, dur, gain, type) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type || "sine";
    o.frequency.value = freq;
    o.connect(g); g.connect(ctx.destination);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(gain, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.start(t0); o.stop(t0 + dur + 0.05);
  }
  const CHIMES = {
    cauldron: (c, t) => { tone(c, 528, t, 1.9, 0.25, "sine"); tone(c, 792, t, 2.3, 0.12, "sine"); tone(c, 1056, t, 2.7, 0.07, "sine"); },
    ember: (c, t) => { tone(c, 880, t, 1.2, 0.25, "triangle"); tone(c, 1320, t, 0.9, 0.10, "sine"); },
    gong: (c, t) => { tone(c, 196, t, 2.8, 0.30, "sine"); tone(c, 233, t, 2.5, 0.12, "sine"); tone(c, 392, t, 1.9, 0.07, "triangle"); },
    triad: (c, t) => { [523.25, 659.25, 783.99].forEach((f, i) => tone(c, f, t + i * 0.16, 1.0, 0.20, "sine")); },
  };
  const CHIME_LABELS = {
    cauldron: t("chime_cauldron"), ember: t("chime_ember"), gong: t("chime_gong"), triad: t("chime_triad"),
  };
  function getChime() { return localStorage.getItem("forge-chime") || "cauldron"; }
  function setChime(name) { localStorage.setItem("forge-chime", name); }
  function playChime(name) {
    try {
      const c = audioCtx();
      if (c.state === "suspended") c.resume();
      (CHIMES[name] || CHIMES.cauldron)(c, c.currentTime);
    } catch (e) { /* audio unavailable — silent */ }
  }

  // The stopwatch button (#133): an icon (▶ / ■) and a text label. At ≤768px
  // the label is visually hidden, so the button stays a square inside the card.
  const SW_ICON = { start: "▶", stop: "■" };
  function timerBtnHtml() {
    return `<button type="button" class="forge-timer-btn" title="${esc(t("timer_title"))}" aria-label="${esc(t("sw_start"))}">` +
      `<span class="forge-timer-icon" aria-hidden="true">${SW_ICON.start}</span>` +
      `<span class="forge-timer-label">${esc(t("sw_start"))}</span></button>`;
  }
  function setTimerBtn(btn, running) {
    const key = running ? "sw_stop" : "sw_start";
    const icon = btn.querySelector(".forge-timer-icon");
    const label = btn.querySelector(".forge-timer-label");
    if (icon) icon.textContent = running ? SW_ICON.stop : SW_ICON.start;
    if (label) label.textContent = t(key);
    btn.setAttribute("aria-label", t(key));
    btn.classList.toggle("is-running", running);
  }

  // Count-up stopwatch: fills the row's number input each second until toggled.
  const swTimers = new WeakMap();
  function toggleStopwatch(btn) {
    // A per-side hold has one stopwatch per side, so prefer the enclosing
    // .forge-leg; otherwise the row holds the single input.
    const cell = btn.closest(".forge-leg, .forge-set-row, .forge-trial-row");
    const input = cell && cell.querySelector("input[type=number]");
    if (!input) return;
    if (swTimers.has(input)) {
      clearInterval(swTimers.get(input));
      swTimers.delete(input);
      setTimerBtn(btn, false);
      // Hold finished — notify listeners (e.g. the worked-muscle map) now that
      // the value is final, rather than on every tick while still timing.
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    if (!input.value || isNaN(+input.value)) input.value = 0;
    setTimerBtn(btn, true);
    const id = setInterval(() => { input.value = (parseInt(input.value, 10) || 0) + 1; }, 1000);
    swTimers.set(input, id);
  }

  // Rest countdown: pings (mystical chime) when the rest is up.
  const restTimers = new WeakMap();
  function toggleRest(btn) {
    if (restTimers.has(btn)) {
      clearInterval(restTimers.get(btn));
      restTimers.delete(btn);
      btn.classList.remove("is-running");
      btn.textContent = btn.dataset.label;
      return;
    }
    const total = parseInt(btn.dataset.rest, 10) || 60;
    if (!btn.dataset.label) btn.dataset.label = btn.textContent;
    let remaining = total;
    btn.classList.add("is-running");
    const tick = () => {
      if (remaining <= 0) {
        clearInterval(restTimers.get(btn));
        restTimers.delete(btn);
        btn.classList.remove("is-running");
        btn.textContent = t("rested");
        playChime(getChime());
        setTimeout(() => { btn.textContent = btn.dataset.label; }, 3000);
        return;
      }
      const m = Math.floor(remaining / 60), s = remaining % 60;
      btn.textContent = `⏱ ${m}:${String(s).padStart(2, "0")}`;
      remaining--;
    };
    tick();
    restTimers.set(btn, setInterval(tick, 1000));
  }

  // Delegated handling for dynamically-rendered timer/rest/sound controls.
  $("#forge-app").addEventListener("click", (e) => {
    const sw = e.target.closest(".forge-timer-btn");
    if (sw) { e.preventDefault(); toggleStopwatch(sw); return; }
    const rb = e.target.closest(".forge-rest-btn");
    if (rb) { e.preventDefault(); toggleRest(rb); return; }
    const pv = e.target.closest(".forge-chime-preview");
    if (pv) { e.preventDefault(); playChime(getChime()); return; }
    const sk = e.target.closest(".forge-skip-ex-btn");
    if (sk) {
      e.preventDefault();
      sk.closest(".forge-ex-block")?.remove();
      updateTodayMuscleMap();
      // Skipping frees that chain up again, so the ⇄ options change with it.
      refreshSwapButtons();
      return;
    }
    const rung = e.target.closest(".forge-rung-ex-btn");
    if (rung) {
      e.preventDefault();
      const block = rung.closest(".forge-ex-block");
      if (!rung.disabled && block) openRungPicker(block.dataset.prescription);
      return;
    }
    const sw2 = e.target.closest(".forge-swap-ex-btn");
    if (sw2) {
      e.preventDefault();
      if (!sw2.disabled) openSwapModal(sw2.closest(".forge-ex-block"));
      return;
    }
  });

  // ── Results reveal + unlock celebration ────────────────────────────────────
  const revealEl = $("#forge-reveal");
  const revealBody = $("#forge-reveal-body");
  const revealActions = $("#forge-reveal-actions");
  const anvil = $("#forge-anvil");

  function flamesMarkup(lit) {
    let s = `<div class="forge-flames" role="img" aria-label="${esc(t("flames_aria", { n: lit }))}">`;
    for (let i = 0; i < 10; i++) {
      s += `<span class="forge-flame${i < lit ? " lit" : ""}" style="--i:${i}">🔥</span>`;
    }
    return s + "</div>";
  }

  // "You've mastered X. The path to Y is open — take it?" (names in <strong>).
  // A move down (#23) reads "Your last sessions swapped X for Y. Move down?".
  function unlockText(u) {
    return t(u.direction === "down" ? "regress_text" : "unlock_text", {
      from: `<strong>${esc(exName(u.from_name))}</strong>`,
      to: `<strong>${esc(exName(u.to_name))}</strong>`,
    });
  }

  // One parked suggestion — up (an unlock) or down — answered in the overlay.
  async function resolveUnlock(u) {
    const down = u.direction === "down";
    const body = down
      ? `<h3 class="forge-reveal-title forge-unlock-title">${esc(t("regress_title", { name: exName(u.to_name) }))}</h3>` +
        `<p class="forge-unlock-text">${unlockText(u)}</p>`
      : `<div class="forge-unlock-burst" aria-hidden="true"><span>🔨</span><span>✨</span><span>🔥</span></div>` +
        `<h3 class="forge-reveal-title forge-unlock-title">${esc(t("unlock_title"))}</h3>` +
        `<p class="forge-unlock-text">${unlockText(u)}</p>`;
    const act = await step(body, [
      { act: "accept", cls: "btn-cauldron--primary", label: down ? t("accept") : t("claim_it") },
      { act: "deny", cls: "btn-cauldron--ghost", label: down ? t("deny") : t("not_yet") },
    ]);
    await answerSuggestion(u, act);
  }

  async function answerSuggestion(u, act) {
    const down = u.direction === "down";
    try {
      await api(`${down ? "regression" : "progression"}/${u.prescription}/${act}/`, { method: "POST" });
      notify(act === "accept"
        ? t(down ? "moved_down_to" : "advanced_to", { name: exName(u.to_name) })
        : t("holding_level"));
    } catch (e) { notify(t("err_progression")); }
  }

  function scoreCardMarkup(item) {
    const sc = item.score || {};
    if (!sc.has_data) {
      return `<div class="forge-score-row forge-score-row--nodata">` +
        `<span class="forge-score-ex">${esc(exName(item.exercise))}</span>` +
        `<span class="forge-score-note">${esc(sc.reason || t("no_peer_data"))}</span></div>`;
    }
    const approx = sc.estimated
      ? `<span class="forge-score-approx" title="${esc(t("score_est_title"))}">${esc(t("score_est"))}</span>`
      : sc.approximate
      ? `<span class="forge-score-approx" title="${esc(t("score_approx_title"))}">${esc(t("score_approx"))}</span>`
      : "";
    const note = sc.note ? `<div class="forge-score-subnote">${esc(sc.note)}</div>` : "";
    const topPct = Math.max(1, 100 - Math.round(sc.percentile));
    return `<div class="forge-score-row">` +
      `<div class="forge-score-head"><span class="forge-score-ex">${esc(exName(item.exercise))} · ${item.value}</span>` +
      `<span class="forge-score-decile">${esc(t("score_decile", { pct: `${topPct}%`, decile: sc.decile }))}</span></div>` +
      flamesMarkup(sc.flames) +
      `<div class="forge-score-meta">${esc(t("score_vs_peers", { n: sc.flames }))} ${approx} · ` +
      `<a href="${sc.url}" target="_blank" rel="noopener" data-no-loader>${esc(t("score_norms", { label: sc.label }))}</a></div>` +
      note + `</div>`;
  }

  function igniteFlames(scope) {
    $$(".forge-flame.lit", scope).forEach((f, i) =>
      setTimeout(() => f.classList.add("ablaze"), 200 + i * 110)
    );
  }

  function openOverlay() {
    revealActions.hidden = true;
    revealActions.innerHTML = "";
    revealBody.innerHTML = "";
    revealEl.hidden = false;
    document.body.classList.add("forge-overlay-open");
    anvil.classList.add("forging");
  }
  function closeOverlay() {
    revealEl.hidden = true;
    document.body.classList.remove("forge-overlay-open");
  }
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // Shows one panel of content + buttons; resolves when a button is clicked.
  function step(bodyHtml, buttons) {
    return new Promise((resolve) => {
      revealBody.innerHTML = bodyHtml;
      igniteFlames(revealBody);
      revealActions.innerHTML = buttons
        .map((b) => `<button class="btn-cauldron ${b.cls}" data-act="${b.act}">${esc(b.label)}</button>`)
        .join("");
      revealActions.hidden = false;
      revealActions.querySelectorAll("button").forEach((btn) =>
        btn.addEventListener("click", () => resolve(btn.dataset.act), { once: true })
      );
    });
  }

  async function showResults({ peer = [], unlocks = [], title = t("verdict") }) {
    openOverlay();
    await wait(1300); // let the forge roar before the reveal
    anvil.classList.remove("forging");

    // Celebrate each earned unlock first (Accept/Deny), and any move down.
    for (const u of unlocks) await resolveUnlock(u);

    // Then the flames verdict.
    const scored = peer.filter((p) => p.score && p.score.has_data)
      .sort((a, b) => b.score.flames - a.score.flames);
    let html = `<h3 class="forge-reveal-title">${title}</h3>`;
    if (scored.length) {
      html += scoreCardMarkup(scored[0]);
      const rest = scored.slice(1);
      if (rest.length) {
        html += `<details class="forge-score-more"><summary>${esc(t("other_movements", { n: rest.length }))}</summary>` +
          rest.map(scoreCardMarkup).join("") + `</details>`;
      }
    } else {
      const reason = (peer.find((p) => p.score && p.score.reason) || {}).score?.reason ||
        t("peer_hint_rating");
      html += `<p class="forge-score-note forge-score-note--center">${esc(reason)}</p>`;
    }
    await step(html, [{ act: "done", cls: "btn-cauldron--primary", label: t("continue") }]);
    closeOverlay();
  }

  // Game-like session report using ForgeAnvil overlay. The anvil, then the
  // unlocks (Claim it / Not yet); with goToProgress the day's save ends on the
  // Progress tab with the session it just stored highlighted (#120).
  async function showSessionReport(res, { goToProgress = false } = {}) {
    const unlocks = (res.progression || []).filter((d) => d.unlock).map((d) => d.unlock);
    const peer = res.peer || [];

    // Build custom content node for the anvil card.
    const content = document.createElement("div");
    content.className = "forge-session-report";

    // Unlocked exercises section (moves down are only asked, not celebrated).
    const ups = unlocks.filter((u) => u.direction !== "down");
    if (ups.length) {
      const unlocksEl = document.createElement("div");
      unlocksEl.className = "forge-report-unlocks";
      const sectionTitle = document.createElement("h4");
      sectionTitle.className = "forge-report-section-title";
      sectionTitle.textContent = t("report_unlocks");
      unlocksEl.appendChild(sectionTitle);
      ups.forEach((u) => {
        const iconKey = exIconKey(u.to_name);
        const item = document.createElement("div");
        item.className = "forge-report-unlock-item";
        if (iconKey && window.ForgeIcons) {
          const iconSpan = document.createElement("span");
          iconSpan.className = "forge-report-unlock-icon";
          iconSpan.setAttribute("aria-hidden", "true");
          iconSpan.innerHTML = window.ForgeIcons.html(iconKey, "2");
          item.appendChild(iconSpan);
        }
        const textSpan = document.createElement("span");
        textSpan.className = "forge-report-unlock-text";
        const strong = document.createElement("strong");
        strong.textContent = exName(u.to_name);
        textSpan.appendChild(strong);
        textSpan.appendChild(document.createTextNode(" " + t("unlocked_from", { name: exName(u.from_name) })));
        item.appendChild(textSpan);
        unlocksEl.appendChild(item);
      });
      content.appendChild(unlocksEl);
    }

    // Flames peer scores section.
    const scored = peer.filter((p) => p.score && p.score.has_data)
      .sort((a, b) => b.score.flames - a.score.flames);
    if (scored.length) {
      const scoresEl = document.createElement("div");
      scoresEl.className = "forge-report-scores";
      const sectionTitle = document.createElement("h4");
      sectionTitle.className = "forge-report-section-title";
      sectionTitle.textContent = t("report_flames");
      scoresEl.appendChild(sectionTitle);
      scored.forEach((p) => {
        const flames = Math.min(parseInt(p.score.flames, 10) || 0, 5);
        const flameStr = "🔥".repeat(flames);
        const iconKey = exIconKey(p.exercise_name || "");
        const item = document.createElement("div");
        item.className = "forge-report-score-item";
        if (iconKey && window.ForgeIcons) {
          const iconSpan = document.createElement("span");
          iconSpan.className = "forge-report-score-icon";
          iconSpan.setAttribute("aria-hidden", "true");
          iconSpan.innerHTML = window.ForgeIcons.html(iconKey, "2");
          item.appendChild(iconSpan);
        }
        const nameSpan = document.createElement("span");
        nameSpan.className = "forge-report-score-name";
        nameSpan.textContent = exName(p.exercise_name);
        const flamesSpan = document.createElement("span");
        flamesSpan.className = "forge-report-score-flames";
        flamesSpan.title = tn("n_flames", flames);
        flamesSpan.textContent = flameStr || "–";
        item.appendChild(nameSpan);
        item.appendChild(flamesSpan);
        scoresEl.appendChild(item);
      });
      content.appendChild(scoresEl);
    } else {
      const reason = (peer.find((p) => p.score && p.score.reason) || {}).score?.reason ||
        t("peer_hint_flames");
      const note = document.createElement("p");
      note.className = "forge-score-note forge-score-note--center";
      note.textContent = reason;
      content.appendChild(note);
    }

    // Use ForgeAnvil if available; otherwise fall back to old showResults.
    if (!window.ForgeAnvil) {
      await showResults({ peer, unlocks, title: t("session_forged") });
      if (goToProgress) showSavedInProgress(res.session);
      return;
    }

    const { closed } = window.ForgeAnvil.celebrate({
      eyebrow: t("anvil_eyebrow"),
      title: t("anvil_title"),
      sub: t("anvil_sub"),
      cta: t("anvil_cta"),
      content,
      strikes: 3,
    });

    // However the anvil is closed (its button, Escape or the backdrop), the
    // unlocks still get their Claim it / Not yet before anything else.
    await closed;

    if (unlocks.length) {
      openOverlay();
      for (const u of unlocks) await resolveUnlock(u);
      closeOverlay();
    }
    if (goToProgress) showSavedInProgress(res.session);
  }

  // ── Just-saved highlight (#120) ───────────────────────────────────────────
  // The session the day's save just stored, waiting to be marked once in the
  // history list and once on the chart. Both render on their own fetch, so each
  // takes its turn when it draws; the mark fades after JUST_SAVED_MS.
  const JUST_SAVED_MS = 2000;
  let justSaved = null; // { uuid, pending: Set("history" | "chart") }

  function showSavedInProgress(session) {
    justSaved = session && session.uuid
      ? { uuid: session.uuid, pending: new Set(["history", "chart"]) }
      : null;
    switchTab("progress"); // reloads the chart + history and pushes /forge/progress/
    // The tabs sit just under the page header: the top of the page shows them and
    // the start of Progress (scrolling to the tabs would tuck them under the sticky nav).
    window.scrollTo({ top: 0 });
  }

  // True once per renderer while a just-saved session waits to be shown.
  function takeJustSaved(where) {
    if (!justSaved || !justSaved.pending.has(where)) return null;
    justSaved.pending.delete(where);
    const { uuid } = justSaved;
    if (!justSaved.pending.size) justSaved = null;
    return uuid;
  }

  function flashJustSaved(el) {
    if (!el) return;
    el.classList.add("is-just-saved");
    setTimeout(() => el.classList.remove("is-just-saved"), JUST_SAVED_MS);
  }

  // ── Equipment ────────────────────────────────────────────────────────────--
  let allEquipment = [];

  async function loadEquipment() {
    showLoader(true);
    try {
      allEquipment = fetchEquipmentList();
      const profile = await api("equipment/");
      renderEquipment(allEquipment, new Set(profile.equipment));
      $("#forge-dumbbells").value = (profile.dumbbell_weights || []).join(", ");
      $("#forge-bands").value = (profile.band_levels || []).join(", ");
      $("#forge-barbell-inc").value = profile.barbell_min_increment || "";
      $("#forge-dumbbell-plates").value = fmtPlates(profile.dumbbell_plates);
      $("#forge-dumbbell-handle").value = profile.dumbbell_handle_weight ?? "";
      $("#forge-dumbbell-cap").value = profile.dumbbell_max_plates_per_side ?? "";
      $("#forge-barbell-plates").value = fmtPlates(profile.barbell_plates);
      $("#forge-bar-weight").value = profile.bar_weight ?? "";
      $("#forge-barbell-cap").value = profile.barbell_max_plates_per_side ?? "";
      $("#forge-kettlebells").value = (profile.kettlebell_weights || []).join(", ");
      $("#forge-kettlebell-plates").value = fmtPlates(profile.kettlebell_plates);
      $("#forge-kettlebell-handle").value = profile.kettlebell_handle_weight ?? "";
      $("#forge-kettlebell-cap").value = profile.kettlebell_max_plates ?? "";
      setLoadUnit(profile.load_unit === "lb" ? "lb" : "kg");
      setImplementMode("dumbbell", profile.dumbbell_mode || "fixed");
      setImplementMode("kettlebell", profile.kettlebell_mode || "fixed");
      renderOrphans(profile.orphan_plates);
      api("program/").then((program) => {
        $("#forge-volume-input").value = program.weekly_volume_target;
        $("#forge-volume").hidden = false;
      }).catch(() => { $("#forge-volume").hidden = true; });
    } catch (e) {
      notify(t("err_load_equipment"));
    } finally {
      showLoader(false);
    }
  }

  // Equipment list (mirrors backend Equipment.Key) with an arcane line icon each.
  const EQUIP_ICON = {
    pullup_bar: '<path d="M4 6h16M7 6v5M17 6v5"/><circle cx="7" cy="13" r="2"/><circle cx="17" cy="13" r="2"/>',
    dumbbells: '<path d="M3 9v6M6 7v10M18 7v10M21 9v6M6 12h12"/>',
    barbell: '<path d="M2 10v4M5 8v8M19 8v8M22 10v4M5 12h14"/>',
    bands: '<path d="M4 5c6 4 10 4 16 0M4 12c6 4 10 4 16 0M4 19c6 4 10 4 16 0"/>',
    bench: '<path d="M3 10h18M5 10v8M19 10v8M3 14h18"/>',
    kettlebell: '<path d="M9 6a3 3 0 0 1 6 0"/><path d="M7 9c-1 4-2 5-2 8h14c0-3-1-4-2-8a5 5 0 0 0-10 0Z"/>',
    rings: '<path d="M7 3v5M17 3v5"/><circle cx="7" cy="13" r="4"/><circle cx="17" cy="13" r="4"/>',
    ab_wheel: '<circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="1.5"/><path d="M2 12h4M18 12h4"/>',
  };

  // Maps exercise display names (lowercase) to forge-icons.js glyph keys.
  const EXERCISE_ICON_MAP = {
    "wall push-up": "wallpush", "wall push": "wallpush",
    "incline push-up": "inclinepush", "incline push": "inclinepush",
    "knee push-up": "kneepush", "knee push": "kneepush",
    "push-up": "pushup", "push up": "pushup",
    "diamond push-up": "diamondpush", "diamond push": "diamondpush",
    "archer push-up": "archerpush", "archer push": "archerpush",
    "row": "row", "inverted row": "row",
    "negative pull-up": "negpull", "negative pull": "negpull",
    "pull-up": "pullup", "pull up": "pullup",
    "archer pull-up": "archerpull", "archer pull": "archerpull",
    "pike push-up": "pikepush", "pike push": "pikepush",
    "deep pike push-up": "deeppike", "deep pike": "deeppike",
    "wall handstand push-up": "wallhspu", "wall hspu": "wallhspu",
    "handstand push-up": "hspu", "hspu": "hspu",
    "assisted split squat": "assistsplit",
    "split squat": "splitsquat",
    "bulgarian split squat": "bulgarian", "bulgarian": "bulgarian",
    "pistol squat": "pistol", "pistol": "pistol",
    "knee plank": "kneeplank",
    "plank": "plank",
    "rkc plank": "rkcplank",
    "hollow body": "hollow", "hollow hold": "hollow",
    "glute bridge": "glutebridge",
    "single-leg bridge": "slbridge", "single leg bridge": "slbridge",
    "hip thrust": "hipthrust",
    "nordic curl": "nordic", "nordic": "nordic",
  };

  function exIconKey(name) {
    return EXERCISE_ICON_MAP[name.toLowerCase()] || null;
  }

  // Weekly volume (#109): sets per pattern per week; sets per session follow.
  (function wireVolume() {
    const btn = $("#forge-volume-save");
    if (!btn) return;
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        const program = await api("program/", {
          method: "PATCH", body: { weekly_volume_target: Number($("#forge-volume-input").value) },
        });
        notify(t("volume_saved", { n: program.weekly_volume_target }));
      } catch (err) {
        const { data } = apiErrorPayload(err);
        notify((data && data.detail) || t("err_volume"));
      } finally {
        btn.disabled = false;
      }
    });
  }());

  function fetchEquipmentList() {
    return [
      { key: "pullup_bar", name: "Pull-up Bar" },
      { key: "dumbbells", name: "Dumbbells" },
      { key: "barbell", name: "Barbell + Plates" },
      { key: "bands", name: "Resistance Bands" },
      { key: "bench", name: "Bench" },
      { key: "kettlebell", name: "Kettlebell" },
      { key: "rings", name: "Gymnastic Rings" },
      { key: "ab_wheel", name: "Ab Wheel" },
    ];
  }

  function renderEquipment(list, owned) {
    const grid = $("#forge-equipment-grid");
    grid.innerHTML = "";
    list.forEach((eq) => {
      const label = document.createElement("label");
      label.className = "forge-equip-card" + (owned.has(eq.key) ? " is-on" : "");
      const icon =
        `<svg class="forge-equip-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
        `stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${
          EQUIP_ICON[eq.key] || ""
        }</svg>`;
      label.innerHTML =
        `<input type="checkbox" value="${eq.key}" ${owned.has(eq.key) ? "checked" : ""}>` +
        `<span class="forge-equip-glow" aria-hidden="true"></span>` +
        icon +
        `<span class="forge-equip-name">${esc(equipName(eq.key, eq.name))}</span>` +
        `<span class="forge-equip-check" aria-hidden="true">✦</span>`;
      const input = label.querySelector("input");
      input.addEventListener("change", () => {
        label.classList.toggle("is-on", input.checked);
        toggleLoadableFields();
      });
      grid.appendChild(label);
    });
    toggleLoadableFields();
  }

  function selectedEquipment() {
    return $$("#forge-equipment-grid input:checked").map((i) => i.value);
  }

  function toggleLoadableFields() {
    const sel = new Set(selectedEquipment());
    $$("#forge-loadable [data-for]").forEach((el) => {
      el.hidden = !sel.has(el.dataset.for);
    });
  }

  function parseList(str) {
    return str.split(",").map((s) => s.trim()).filter(Boolean);
  }

  // ── Plate inventory ────────────────────────────────────────────────────────
  // Inventories are typed as "2.5x8, 1.25x4" — a denomination and how many of
  // them are owned. Parsing THROWS on junk instead of silently dropping it: a
  // quietly discarded plate means loads the user can build never get offered.

  function parsePlates(str, label) {
    return parseList(str).map((chunk) => {
      const m = chunk.match(/^([\d.]+)\s*[x×*]\s*(\d+)$/i);
      if (!m) {
        throw new Error(t("plates_format", { label, chunk }));
      }
      const weight = parseFloat(m[1]);
      const count = parseInt(m[2], 10);
      if (isNaN(weight) || weight <= 0) throw new Error(t("plates_weight", { label, chunk }));
      if (isNaN(count) || count <= 0) throw new Error(t("plates_count", { label, chunk }));
      return { weight, count };
    });
  }

  function parseWeights(str, label) {
    return parseList(str).map((chunk) => {
      const n = Number(chunk);
      if (isNaN(n)) throw new Error(t("weights_nan", { label, chunk }));
      if (n <= 0) throw new Error(t("weights_positive", { label, chunk }));
      return n;
    });
  }

  function fmtPlates(plates) {
    return (plates || []).map((p) => `${p.weight}x${p.count}`).join(", ");
  }

  // Which unit every weight on the page is expressed in. Never converted —
  // switching wipes the inventory instead (see setLoadUnit).
  let loadUnit = "kg";

  function setLoadUnit(unit) {
    loadUnit = unit;
    $$(".forge-unit-btn", $("#forge-unit")).forEach((btn) => {
      const on = btn.dataset.unit === unit;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-pressed", String(on));
    });
    $$(".forge-unit-tag").forEach((tag) => { tag.textContent = unit; });
  }

  function clearInventoryInputs() {
    ["#forge-dumbbells", "#forge-dumbbell-plates", "#forge-dumbbell-handle",
     "#forge-barbell-plates", "#forge-bar-weight",
     "#forge-kettlebells", "#forge-kettlebell-plates", "#forge-kettlebell-handle",
    ].forEach((sel) => { const el = $(sel); if (el) el.value = ""; });
    renderOrphans(null);
  }

  (function wireUnitBtns() {
    const host = $("#forge-unit");
    if (!host) return;
    $$(".forge-unit-btn", host).forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.unit;
        if (next === loadUnit) return;
        // A 2.5 kg plate is not 2.5 lb, and converting would invent
        // denominations nobody owns — so the inventory goes, not the numbers.
        const ok = window.confirm(t("unit_switch_confirm", { unit: next }));
        if (!ok) return;
        setLoadUnit(next);
        clearInventoryInputs();
      });
    });
  }());

  function setImplementMode(implement, mode) {
    const host = $(`[data-mode-for="${implement}"]`);
    if (host) {
      $$(".forge-mode-btn", host).forEach((btn) => {
        const on = btn.dataset.mode === mode;
        btn.classList.toggle("is-on", on);
        btn.setAttribute("aria-pressed", String(on));
      });
    }
    ["fixed", "plates"].forEach((m) => {
      const panel = $(`[data-mode-panel="${implement}-${m}"]`);
      if (panel) panel.hidden = m !== mode;
    });
  }

  function implementMode(implement) {
    const on = $(`[data-mode-for="${implement}"] .forge-mode-btn.is-on`);
    return on ? on.dataset.mode : "fixed";
  }

  (function wireModeBtns() {
    $$("[data-mode-for]").forEach((host) => {
      const implement = host.dataset.modeFor;
      $$(".forge-mode-btn", host).forEach((btn) => {
        btn.addEventListener("click", () => setImplementMode(implement, btn.dataset.mode));
      });
    });
  }());

  // Odd counts strand plates that can never be used (a dumbbell pair eats 4 at a
  // time). Say so rather than leaving the user wondering why 6 × 2 kg only
  // yields one step.
  function renderOrphans(orphans) {
    const box = $("#forge-orphans");
    if (!box) return;
    const parts = [];
    Object.entries(orphans || {}).forEach(([implement, plates]) => {
      (plates || []).forEach((p) => {
        parts.push(`${p.count} × ${fmtLoad(p.weight, loadUnit)} (${equipName(implement, implement)})`);
      });
    });
    box.hidden = !parts.length;
    box.textContent = parts.length
      ? t("orphans", { list: parts.join(" · ") })
      : "";
  }

  function showEquipError(msg) {
    const box = $("#forge-equip-error");
    if (!box) return;
    box.hidden = !msg;
    box.textContent = msg || "";
  }

  // ── Load display ───────────────────────────────────────────────────────────
  // Bands are ordered levels, not weights, so they never get a kg/lb suffix.

  function unitLabel(unit) {
    return unit === "kg" || unit === "lb" ? unit : "";
  }

  // A band load is an index into the bands the user owns (#55): "light band" /
  // "liga light"; past the list, "Band N" (1-based). Never "kg"/"lb".
  function bandName(load, labels) {
    const i = Math.round(Number(load));
    const label = Array.isArray(labels) ? labels[i] : undefined;
    return label != null && label !== "" ? t("band_label", { label }) : t("band_level", { n: i + 1 });
  }

  function fmtLoad(load, unit, labels) {
    if (load == null) return "";
    if (unit === "band") return bandName(load, labels);
    const u = unitLabel(unit);
    return u ? `${fmtNum(load)} ${u}` : String(load);
  }

  // The actual-load field of a set row: a select of the owned bands for a band
  // load (value = index), else a number with its unit.
  function actualLoadField(s, cls, ariaLabel) {
    if (s.load_unit === "band") {
      const labels = s.band_labels || [];
      const current = s.actual_load == null ? "" : String(Math.round(s.actual_load));
      const options = [`<option value="">${esc(bandName(s.expected_load, labels))}</option>`]
        .concat(labels.map((_, i) =>
          `<option value="${i}"${String(i) === current ? " selected" : ""}>${esc(bandName(i, labels))}</option>`));
      return `<label class="forge-load-actual"><span class="forge-load-actual-label">${esc(t("load"))}</span>` +
        `<select class="forge-trial-input ${cls}" data-uuid="${s.uuid}" aria-label="${esc(ariaLabel)}">` +
        `${options.join("")}</select></label>`;
    }
    return `<label class="forge-load-actual"><span class="forge-load-actual-label">${esc(t("load"))}</span>` +
      `<input type="number" min="0" step="0.25" class="forge-trial-input ${cls}" ` +
      `data-uuid="${s.uuid}" value="${s.actual_load ?? ""}" placeholder="${s.expected_load}" ` +
      `aria-label="${esc(ariaLabel)}">` +
      `<span class="forge-load-unit">${esc(unitLabel(s.load_unit))}</span></label>`;
  }

  // "2 × 2.5 kg + 1 × 1.25 kg per side" — the fewest plates that make the load.
  function fmtRecipe(recipe, unit) {
    if (!recipe) return "";
    const plates = recipe.per_side || [];
    const u = unitLabel(unit);
    if (!plates.length) return t("recipe_bare");
    const parts = plates.map((p) => `${p.count} × ${fmtNum(p.weight)}${u ? ` ${u}` : ""}`);
    // Kettlebell plates stack in one shell; everything else is mirrored.
    return t(recipe.stacked ? "recipe_in_bell" : "recipe_per_side", { plates: parts.join(" + ") });
  }

  function fmtRest(sec) {
    if (sec >= 60) {
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return s ? t("rest_m_s", { m, s }) : t("rest_m", { m });
    }
    return t("rest_s", { s: sec });
  }

  $("#forge-save-equipment").addEventListener("click", async () => {
    const num = (sel, fallback) => {
      const v = parseFloat($(sel).value);
      return isNaN(v) ? fallback : v;
    };
    // Disc capacity: blank (or nonsense) = no limit → null.
    const cap = (sel) => {
      const v = parseInt($(sel).value, 10);
      return Number.isFinite(v) && v > 0 ? v : null;
    };
    let body;
    try {
      showEquipError("");
      body = {
        equipment: selectedEquipment(),
        load_unit: loadUnit,
        dumbbell_mode: implementMode("dumbbell"),
        dumbbell_weights: parseWeights($("#forge-dumbbells").value, t("lbl_dumbbell_weights")),
        dumbbell_plates: parsePlates($("#forge-dumbbell-plates").value, t("lbl_dumbbell_plates")),
        dumbbell_handle_weight: num("#forge-dumbbell-handle", 0),
        dumbbell_max_plates_per_side: cap("#forge-dumbbell-cap"),
        band_levels: parseList($("#forge-bands").value),
        barbell_min_increment: num("#forge-barbell-inc", 2.5),
        barbell_plates: parsePlates($("#forge-barbell-plates").value, t("lbl_barbell_plates")),
        bar_weight: num("#forge-bar-weight", 0),
        barbell_max_plates_per_side: cap("#forge-barbell-cap"),
        kettlebell_mode: implementMode("kettlebell"),
        kettlebell_weights: parseWeights($("#forge-kettlebells").value, t("lbl_kettlebell_weights")),
        kettlebell_plates: parsePlates($("#forge-kettlebell-plates").value, t("lbl_kettlebell_plates")),
        kettlebell_handle_weight: num("#forge-kettlebell-handle", 0),
        kettlebell_max_plates: cap("#forge-kettlebell-cap"),
      };
    } catch (err) {
      // A parse failure is the user's typo, not a server problem — show exactly
      // what to fix instead of dropping the entry and saving something else.
      showEquipError(err.message);
      notify(t("err_parse_weights"));
      return;
    }
    showLoader(true);
    try {
      const saved = await api("equipment/", { method: "PUT", body });
      renderOrphans(saved.orphan_plates);
      notify(t("equipment_saved"));
      switchTab("trial");
    } catch (e) {
      showEquipError(apiErrorText(e));
      notify(t("err_save_equipment"));
    } finally {
      showLoader(false);
    }
  });

  // ── The Trial ────────────────────────────────────────────────────────────--

  // Per-pattern Trial history, keyed by pattern_key — feeds the Evolution
  // toggles. Loaded alongside the Trial; an empty/failed load just renders the
  // empty state rather than blocking the Trial itself.
  let trialHistory = {};

  async function loadTrial() {
    showLoader(true);
    try {
      const [patterns, exercises, program, history] = await Promise.all([
        api("patterns/"),
        api("exercises/?equipment=mine"),
        api("program/").catch(() => null),
        api("assessment/history/").catch(() => ({ patterns: [] })),
      ]);
      trialHistory = {};
      (history.patterns || []).forEach((p) => { trialHistory[p.pattern_key] = p; });
      renderTrial(patterns, exercises);
      $("#forge-retake").hidden = !program;
    } catch (e) {
      notify(t("err_load_trial"));
    } finally {
      showLoader(false);
    }
  }

  function renderTrial(patterns, exercises) {
    const list = $("#forge-trial-list");
    list.innerHTML = "";
    patterns.forEach((p) => {
      // Pick an easy-ish anchor exercise the user is eligible for.
      const candidates = exercises
        .filter((e) => e.pattern_key === p.key)
        .sort((a, b) => a.difficulty_rank - b.difficulty_rank);
      if (!candidates.length) return;
      // Prefer the curated assessment anchor (a stable bodyweight test move).
      // ``candidates`` is already equipment-filtered and rank-ascending, so the
      // LAST anchor in it is the hardest one the user can actually perform —
      // grip carries two (Dead Hang, with Towel Wring Hold for users with
      // nowhere to hang); every other pattern carries exactly one. No anchor at
      // all falls back to the 2nd-easiest eligible exercise.
      const anchors = candidates.filter((e) => e.is_assessment_anchor);
      const anchor =
        anchors[anchors.length - 1] ||
        candidates[Math.min(1, candidates.length - 1)];
      const row = document.createElement("div");
      row.className = "forge-trial-row";
      row.dataset.pattern = p.key;
      row.dataset.exercise = anchor.uuid;
      // Catalog strings are seeded, not user input, but they still go through
      // esc() before innerHTML — and the video href is scheme-checked, as the
      // exercise modal already does.
      const video = anchor.video_url && /^https?:\/\//i.test(anchor.video_url)
        ? `<a class="forge-video-link" href="${esc(anchor.video_url)}" target="_blank" rel="noopener" data-no-loader>${esc(t("watch_how"))}</a>`
        : "";
      const unit = anchor.is_timed ? t("unit_seconds") : t("unit_reps");
      const rest = anchor.rest_seconds
        ? `<div class="forge-trial-rest">${esc(t("trial_rest", { rest: fmtRest(anchor.rest_seconds) }))}</div>`
        : "";
      // One input per pattern: every anchor is a bilateral movement.
      const inputs = anchor.is_timed
        ? `<div class="forge-timed-cell">` +
          `<input class="forge-trial-input" type="number" min="0" placeholder="0" aria-label="${esc(t("result_for", { name: exName(anchor.name) }))}">` +
          timerBtnHtml() +
          `</div>`
        : `<input class="forge-trial-input" type="number" min="0" placeholder="0" aria-label="${esc(t("result_for", { name: exName(anchor.name) }))}">`;
      // A per-side move tested with one box needs to say so — "8" means 8 each
      // side, not 8 total.
      const perSideNote = anchor.is_unilateral
        ? ` <span class="forge-trial-perleg">${esc(t("unit_per_side", { unit }))}</span>`
        : "";
      row.innerHTML =
        `<div>` +
        `<div class="forge-trial-pattern">${esc(patternName(p.key))}</div>` +
        `<div class="forge-trial-move">${esc(exName(anchor.name))}${perSideNote}</div>` +
        `<div class="forge-trial-cues">${esc(exCues(anchor.name, anchor.cues))} (${esc(unit)})</div>` +
        rest +
        video +
        evolutionMarkup(p.key, anchor) +
        `</div>` +
        `<div class="forge-trial-inputwrap">${inputs}</div>`;
      list.appendChild(row);
    });
    wireEvolutionToggles();
  }

  // ── Trial evolution (per-row history) ──────────────────────────────────────
  // A collapsible panel under each Trial row plotting that pattern across
  // Trials: performance, ladder-normalised so a rung promotion never reads as
  // a setback.
  // Hand-rolled inline SVG reusing the .forge-chart-* classes; no chart library.

  const VERDICT_LABELS = {
    progress: t("verdict_progress"),
    "no change": t("verdict_same"),
    setback: t("verdict_setback"),
    none: t("verdict_first"),
  };

  function evolutionMarkup(patternKey, anchor) {
    const series = trialHistory[patternKey];
    const points = (series && series.points) || [];
    return (
      `<div class="forge-evolution" data-pattern="${patternKey}">` +
      `<button type="button" class="forge-evolution-toggle" aria-expanded="false">` +
      `<span class="forge-evolution-caret" aria-hidden="true">▸</span> ${esc(t("evolution"))}` +
      `<span class="forge-evolution-count">${
        points.length ? tn("n_trials", points.length) : t("no_history")
      }</span>` +
      `</button>` +
      `<div class="forge-evolution-panel" hidden>${evolutionBody(points, anchor)}</div>` +
      `</div>`
    );
  }

  function evolutionBody(points, anchor) {
    if (!points.length) {
      return `<p class="forge-help forge-evolution-empty">${esc(t("evolution_empty"))}</p>`;
    }
    const latest = points[points.length - 1];
    const verdict = VERDICT_LABELS[latest.verdict] || VERDICT_LABELS.none;
    let html =
      `<div class="forge-evolution-verdict forge-verdict--${latest.verdict.replace(" ", "-")}">` +
      `${esc(t("evolution_latest", { value: unitCount(anchor.is_timed, latest.reps_or_seconds), name: exName(latest.exercise) }))} · ${esc(verdict)}</div>`;
    // Performance: plot the ladder-normalised score, but label the dots with the
    // raw value the user actually recorded (in the right unit).
    html +=
      `<div class="forge-evolution-chart">` +
      `<div class="forge-evolution-label">${esc(t("evolution_perf"))}</div>` +
      sparkline(
        points.map((p) => ({
          x: p.date,
          y: p.ladder_score,
          title: `${fmtDate(p.date.slice(0, 10))}: ${unitCount(p.is_timed, p.reps_or_seconds)} · ${exName(p.exercise)}`,
        })),
        { zeroFloor: true }
      ) +
      `</div>`;
    return html;
  }

  // Minimal inline-SVG line chart. ``signed`` centres the axis on zero and draws
  // a baseline; ``zeroFloor`` anchors the scale at zero. A single point renders
  // as a lone dot rather than a degenerate line.
  function sparkline(pts, { signed = false, zeroFloor = false } = {}) {
    // padR leaves room for the final x-axis label, which is centred on the last
    // point and would otherwise overflow the viewBox and clip.
    const W = 320, H = 96, padL = 34, padR = 22, padT = 10, padB = 20;
    const ys = pts.map((p) => p.y);
    let lo = Math.min(...ys), hi = Math.max(...ys);
    if (signed) {
      const bound = Math.max(10, Math.abs(lo), Math.abs(hi));
      lo = -bound; hi = bound;
    } else if (zeroFloor) {
      lo = 0; hi = Math.max(hi, 1);
    }
    if (hi === lo) { hi = lo + 1; }
    const n = pts.length;
    const xFor = (i) =>
      padL + (n === 1 ? (W - padL - padR) / 2 : (i * (W - padL - padR)) / (n - 1));
    const yFor = (v) => H - padB - ((v - lo) / (hi - lo)) * (H - padT - padB);

    const grid = [0, 0.5, 1]
      .map((f) => {
        const y = padT + f * (H - padT - padB);
        const label = Math.round((hi - f * (hi - lo)) * 10) / 10;
        return (
          `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" class="forge-chart-grid"/>` +
          `<text x="${padL - 6}" y="${y + 4}" class="forge-chart-axis" text-anchor="end">${esc(String(label))}</text>`
        );
      })
      .join("");
    const zeroLine =
      signed && lo < 0 && hi > 0
        ? `<line x1="${padL}" y1="${yFor(0)}" x2="${W - padR}" y2="${yFor(0)}" class="forge-chart-decile"/>`
        : "";
    const line =
      n > 1
        ? `<polyline points="${pts.map((p, i) => `${xFor(i)},${yFor(p.y)}`).join(" ")}" class="forge-chart-line"/>`
        : "";
    const dots = pts
      .map(
        (p, i) =>
          `<circle cx="${xFor(i)}" cy="${yFor(p.y)}" r="3.5" class="forge-chart-dot"><title>${esc(
            p.title
          )}</title></circle>`
      )
      .join("");
    const step = Math.ceil(n / 4);
    const xLabels = pts
      .map((p, i) =>
        i % step === 0 || i === n - 1
          ? `<text x="${xFor(i)}" y="${H - 6}" class="forge-chart-axis" text-anchor="middle">${esc(
              fmtDate(p.x.slice(0, 10), { month: "numeric", day: "numeric" })
            )}</text>`
          : ""
      )
      .join("");
    return (
      `<svg viewBox="0 0 ${W} ${H}" class="forge-chart-svg forge-evolution-svg" ` +
      `preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(t("trial_history"))}">` +
      grid + zeroLine + line + dots + xLabels +
      `</svg>`
    );
  }

  function wireEvolutionToggles() {
    $$(".forge-evolution-toggle").forEach((btn) => {
      btn.addEventListener("click", () => {
        const panel = btn.nextElementSibling;
        if (!panel) return;
        const willShow = panel.hidden;
        panel.hidden = !willShow;
        btn.setAttribute("aria-expanded", String(willShow));
        const caret = $(".forge-evolution-caret", btn);
        if (caret) caret.textContent = willShow ? "▾" : "▸";
      });
    });
  }

  // Merge a list of `.forge-actual` inputs into a {setUuid: {...}} results map.
  // What the user actually lifted for a set: the weight they typed if they typed
  // one, otherwise the prescribed load carried on the reps input. Blank stays
  // blank rather than defaulting to the target.
  function actualLoadFor(inp) {
    const field = $(`.forge-actual-load[data-uuid="${inp.dataset.uuid}"]`);
    if (field && field.value.trim() !== "") {
      const typed = parseFloat(field.value);
      if (!isNaN(typed) && typed >= 0) return typed;
    }
    return inp.dataset.load === "" ? null : parseFloat(inp.dataset.load);
  }

  // One input per set — for a per-side movement the value means "reps per side".
  // Limb measurement lives in the Trial, so workout logging no longer splits
  // Left/Right. Used by both manual Save and earphones mode.
  function collectActualInputs(inputs) {
    const sets = {};
    inputs.forEach((inp) => {
      const reps = parseInt(inp.value, 10);
      if (isNaN(reps)) return;
      sets[inp.dataset.uuid] = { actual_reps: reps, actual_load: actualLoadFor(inp) };
    });
    return sets;
  }

  $("#forge-submit-trial").addEventListener("click", async () => {
    const results = $$(".forge-trial-row").map((row) => ({
      pattern_key: row.dataset.pattern,
      tested_exercise: row.dataset.exercise,
      reps_or_seconds: parseInt(row.querySelector("input").value, 10) || 0,
    }));
    if (!results.length) return notify(t("set_equipment_first"));
    showLoader(true);
    try {
      // No split to choose any more — every program is one all-patterns day.
      // ``new_trial``: filling the form in is a fresh Trial even over an active
      // program (the retest banner lands here without a retake).
      const res = await api("assessment/", { method: "POST", body: { results, new_trial: true } });
      showLoader(false);
      if (res.idempotent) {
        // Nothing was recorded — never celebrate the previous Trial's flames.
        notify(t("trial_already_recorded"));
        switchTab("today");
        return;
      }
      await showResults({
        peer: res.peer || [],
        title: t("trial_verdict"),
      });
      switchTab("today");
    } catch (e) {
      notify(t("err_forge_program"));
    } finally {
      showLoader(false);
    }
  });

  $("#forge-retake").addEventListener("click", async () => {
    if (!confirm(t("retake_confirm"))) return;
    showLoader(true);
    try {
      await api("assessment/retake/", { method: "POST" });
      notify(t("retake_opened"));
      loadTrial();
    } catch (e) {
      notify(t("err_retake"));
    } finally {
      showLoader(false);
    }
  });

  // ── Today ────────────────────────────────────────────────────────────────--
  let currentSession = null;

  // There is one day. Opening it writes nothing — `today/` hands back a computed
  // plan whose set ids are synthetic, and the session is only created once the
  // user logs their first real value. `persisted` says which of the two we hold.
  async function loadToday() {
    showLoader(true);
    try {
      await settleUnfinished();
      currentSession = await api("today/").catch(async (err) => {
        // Raced a session left unfinished in another tab: settle it, retry once.
        const { status, data } = apiErrorPayload(err);
        if (status !== 409 || !data || data.code !== "unfinished_session") return null;
        await settleUnfinished();
        return api("today/").catch(() => null);
      });
      if (!currentSession) {
        $("#forge-today-list").innerHTML = `<p class="forge-help">${esc(t("no_program"))}</p>`;
        $("#forge-log-session").hidden = true;
        $("#forge-earphones").hidden = true;
        return;
      }
      renderToday(currentSession);
      renderRetestBanner(currentSession);
      renderTodayNotices(currentSession && currentSession.notices);
      $("#forge-log-session").hidden = false;
      $("#forge-earphones").hidden = !voiceSupported();
      loadSwapCandidates();
    } catch (e) {
      notify(t("err_load_today"));
    } finally {
      showLoader(false);
    }
  }

  // ── Unfinished past session ────────────────────────────────────────────────
  // A day whose sets were logged but never saved. Today stays shut until the
  // user saves it (progression runs, dated to its own day) or deletes it, so
  // today's plan is never built from prescriptions that missed its results.
  const unfinishedModal = $("#forge-unfinished-modal");

  async function settleUnfinished() {
    let pending = null;
    try {
      pending = await api("sessions/unfinished/");
    } catch (e) {
      return; // Today's own 409 brings us back here if it really is pending.
    }
    if (!pending || !pending.session) return;
    showLoader(false);
    await resolveUnfinished(pending.session);
    showLoader(true);
  }

  function renderUnfinished(session) {
    const groups = new Map();
    (session.set_logs || []).forEach((s) => {
      if (!groups.has(s.exercise)) groups.set(s.exercise, []);
      groups.get(s.exercise).push(s);
    });
    const day = session.scheduled_for
      ? fmtDate(session.scheduled_for, { weekday: "long", month: "short", day: "numeric" })
      : t("an_earlier_day");
    let html =
      `<p class="forge-help">${t("unfinished_help", { day: `<strong>${esc(day)}</strong>` })}</p>`;
    groups.forEach((sets) => {
      const meta = sets[0];
      const unit = meta.is_timed ? t("unit_s") : t("unit_reps");
      html +=
        `<div class="forge-ex-block"><div class="forge-ex-head">` +
        `<span class="forge-ex-name">${esc(exName(meta.exercise_name))}</span></div>`;
      sets.forEach((s) => {
        const loadInput = s.expected_load == null
          ? ""
          : actualLoadField(s, "forge-unfinished-load",
            t("weight_for_set", { n: s.set_index + 1, name: exName(meta.exercise_name) }));
        html +=
          `<div class="forge-set-row${s.is_amrap ? " is-amrap" : ""}">` +
          `<span class="forge-set-label">${esc(t("set_n", { n: s.set_index + 1 }))}${
            s.is_unilateral ? ` <span class="forge-trial-perleg">${esc(t("per_side_dot"))}</span>` : ""
          }</span>` +
          `<span class="forge-set-expected">${esc(t("target_n", { n: s.expected_reps, unit }))}${
            s.expected_load == null ? "" : ` @ ${esc(fmtLoad(s.expected_load, s.load_unit, s.band_labels))}`}</span>` +
          `<input type="number" min="0" class="forge-trial-input forge-unfinished-reps" ` +
          `data-uuid="${s.uuid}" data-load="${s.expected_load ?? ""}" value="${s.actual_reps ?? ""}" ` +
          `placeholder="${s.expected_reps}" aria-label="${esc(t("unit_for_set", { unit, n: s.set_index + 1, name: exName(meta.exercise_name) }))}">` +
          loadInput +
          `</div>`;
      });
      html += `</div>`;
    });
    $("#forge-unfinished-body").innerHTML = html;
  }

  // Every set is sent, so a value cleared on the sheet is cleared server-side.
  // An empty load beside logged reps means the prescribed load, as on Today.
  function collectUnfinished() {
    const sets = {};
    $$("#forge-unfinished-body .forge-unfinished-reps").forEach((inp) => {
      const reps = parseInt(inp.value, 10);
      const field = $(`#forge-unfinished-body .forge-unfinished-load[data-uuid="${inp.dataset.uuid}"]`);
      let load = field && field.value.trim() !== "" ? parseFloat(field.value) : NaN;
      if (isNaN(load) || load < 0) {
        load = !isNaN(reps) && inp.dataset.load !== "" ? parseFloat(inp.dataset.load) : null;
      }
      sets[inp.dataset.uuid] = { actual_reps: isNaN(reps) ? null : reps, actual_load: load };
    });
    return sets;
  }

  function resolveUnfinished(session) {
    renderUnfinished(session);
    const save = $("#forge-unfinished-save");
    const del = $("#forge-unfinished-delete");
    del.textContent = t("delete_it");
    delete del.dataset.armed;
    unfinishedModal.hidden = false;
    document.body.classList.add("forge-overlay-open");
    return new Promise((resolve) => {
      const done = () => {
        unfinishedModal.hidden = true;
        document.body.classList.remove("forge-overlay-open");
        save.onclick = null;
        del.onclick = null;
        resolve();
      };
      save.onclick = async () => {
        showLoader(true);
        try {
          const res = await api(`sessions/${session.uuid}/log/`, {
            method: "POST",
            body: { sets: collectUnfinished() },
          });
          done();
          showLoader(false);
          // A past day's session: stay on Today, the current day is still to do.
          await showSessionReport(res);
        } catch (e) {
          notify(t("err_save_that_session"));
        } finally {
          showLoader(false);
        }
      };
      // Two taps, no confirm() dialog: the first arms the button.
      del.onclick = async () => {
        if (!del.dataset.armed) {
          del.dataset.armed = "1";
          del.textContent = t("tap_again_delete");
          return;
        }
        showLoader(true);
        try {
          await api(`sessions/${session.uuid}/`, { method: "DELETE" });
          done();
          notify(t("session_deleted"));
        } catch (e) {
          notify(t("err_delete_session"));
        } finally {
          showLoader(false);
        }
      };
    });
  }

  // Inline, dismissible nudge to retake the Trial once the last completed one is
  // 30 days old. Deliberately not a modal — it must never block the session the
  // user came here to log.
  function renderRetestBanner(payload) {
    const host = $("#forge-retest-banner");
    if (!host) return;
    if (!payload || !payload.retest_due) {
      host.hidden = true;
      host.innerHTML = "";
      return;
    }
    const days = payload.days_since_last_trial;
    host.hidden = false;
    host.innerHTML =
      `<div class="forge-retest-text">` +
      `<strong>${esc(t("retest_title"))}</strong> ${esc(tn("retest_text", days))}` +
      `</div>` +
      `<div class="forge-retest-actions">` +
      `<button type="button" class="btn-cauldron btn-cauldron--primary forge-retest-go">${esc(t("take_trial"))}</button>` +
      `<button type="button" class="forge-retest-dismiss" aria-label="${esc(t("dismiss_reminder"))}">✕</button>` +
      `</div>`;
    $(".forge-retest-go", host).addEventListener("click", () => switchTab("trial"));
    $(".forge-retest-dismiss", host).addEventListener("click", async () => {
      host.hidden = true;
      try {
        await api("assessment/reminder/dismiss/", { method: "POST" });
      } catch (e) {
        // Dismissal is a convenience — a failed write just means the banner
        // returns on the next load. Don't interrupt the session for it.
      }
    });
  }

  // Parked suggestions (#23 up/down) and rep-ceiling prompts (#24), inline above
  // the workout like the retest nudge — never blocking.
  function renderTodayNotices(notices) {
    const host = $("#forge-today-notices");
    if (!host) return;
    host.innerHTML = "";
    const { suggestions = [], ceiling = [] } = notices || {};
    suggestions.forEach((u) => {
      const down = u.direction === "down";
      const card = document.createElement("div");
      card.className = "forge-retest-banner forge-notice";
      card.setAttribute("role", "status");
      card.innerHTML =
        `<div class="forge-retest-text"><strong>${esc(down ? t("regress_title", { name: exName(u.to_name) }) : t("unlock_title"))}</strong> ` +
        `${unlockText(u)}</div>` +
        `<div class="forge-retest-actions">` +
        `<button type="button" class="btn-cauldron btn-cauldron--primary" data-act="accept">${esc(down ? t("accept") : t("claim_it"))}</button>` +
        `<button type="button" class="btn-cauldron btn-cauldron--ghost" data-act="deny">${esc(down ? t("deny") : t("not_yet"))}</button>` +
        `</div>`;
      card.querySelectorAll("button").forEach((btn) => btn.addEventListener("click", async () => {
        card.remove();
        await answerSuggestion(u, btn.dataset.act);
      }, { once: true }));
      host.appendChild(card);
    });
    ceiling.forEach((n) => {
      const card = document.createElement("div");
      card.className = "forge-retest-banner forge-notice";
      card.setAttribute("role", "status");
      card.innerHTML =
        `<div class="forge-retest-text">${esc(t(`ceiling_${n.notice}`, { name: exName(n.exercise_name) }))}</div>` +
        `<div class="forge-retest-actions">` +
        `<button type="button" class="forge-retest-dismiss" aria-label="${esc(t("dismiss_reminder"))}">✕</button></div>`;
      $(".forge-retest-dismiss", card).addEventListener("click", async () => {
        card.remove();
        try {
          await api(`prescription/${n.prescription}/ceiling-notice/dismiss/`, { method: "POST" });
        } catch (e) { /* comes back next load; never interrupt the session */ }
      }, { once: true });
      host.appendChild(card);
    });
    host.hidden = !host.children.length;
  }

  // Map each set-log uuid → the muscles its exercise trains, for the daily
  // worked-muscle diagram (revealed once every set is logged).
  let muscleBySetUuid = {};
  // Recipes are computed server-side and cached per rendered row, so clicking a
  // load never re-derives plate maths in the browser.
  let recipeBySetUuid = {};
  let recipeByPrescriptionUuid = {};
  let prescriptionByExerciseName = {};

  function renderToday(session) {
    const list = $("#forge-today-list");
    list.innerHTML = "";
    muscleBySetUuid = {};
    recipeBySetUuid = {};
    (session.set_logs || []).forEach((s) => {
      muscleBySetUuid[s.uuid] = s.muscles || [];
      if (s.expected_load_recipe) {
        recipeBySetUuid[s.uuid] = Object.assign({}, s.expected_load_recipe, {
          unit: s.load_unit,
          bandLabels: s.band_labels,
          exerciseName: s.exercise_name,
        });
      }
    });
    // Group set logs by exercise. Keyed on the uuid, not the name — a ⇄ swap can
    // put two rungs of related movements on the day at once.
    const groups = new Map();
    session.set_logs.forEach((s) => {
      if (!groups.has(s.exercise)) groups.set(s.exercise, []);
      groups.get(s.exercise).push(s);
    });
    groups.forEach((sets, exerciseUuid) => {
      const meta = sets[0] || {};
      const name = meta.exercise_name;
      const block = document.createElement("div");
      block.className = "forge-ex-block";
      // The plan snapshot posted on the first logged value is read back off
      // these, so a skipped block simply never reaches the server.
      block.dataset.exercise = exerciseUuid;
      if (meta.prescription) block.dataset.prescription = meta.prescription;
      // A ⇄ swap remembers the prescription it replaced (#23).
      if (meta.swapped_from) block.dataset.swappedFrom = meta.swapped_from;
      const rest = meta.rest_seconds ? fmtRest(meta.rest_seconds) : "";
      const video = meta.video_url
        ? `<a class="forge-video-link" href="${meta.video_url}" target="_blank" rel="noopener" data-no-loader>${esc(t("watch_how"))}</a>`
        : "";
      const unit = meta.is_timed ? t("unit_s") : t("unit_reps");
      const iconKey = exIconKey(name);
      const iconHTML = (iconKey && window.ForgeIcons)
        ? `<span class="forge-ex-icon" aria-hidden="true">${window.ForgeIcons.html(iconKey)}</span>`
        : "";
      block.innerHTML =
        `<div class="forge-ex-head">` +
        iconHTML +
        `<span class="forge-ex-name">${esc(exName(name))}</span>${video}` +
        // Only a prescribed movement has a rung to move; a ⇄ swap-in does not.
        (meta.prescription
          ? `<button type="button" class="forge-rung-ex-btn" ` +
            `title="${esc(t("rung_btn_title"))}">${esc(t("rung_btn"))}</button>`
          : "") +
        `<button type="button" class="forge-swap-ex-btn" ` +
        `title="${esc(t("swap_btn_title"))}">${esc(t("swap_btn"))}</button>` +
        `<button type="button" class="forge-skip-ex-btn" title="${esc(t("skip_btn_title"))}">${esc(t("skip_btn"))}</button>` +
        `</div>`;
      sets.forEach((s) => {
        const row = document.createElement("div");
        row.className = "forge-set-row" + (s.is_amrap ? " is-amrap" : "");
        // One input per set, always. For a per-side movement the number means
        // "reps per side" — limb measurement belongs to the Trial, not to daily
        // logging, so nothing here splits Left/Right any more (timed per-side
        // holds included).
        // The load carries its unit, and — when we know how to assemble it —
        // becomes a button that opens the plate recipe.
        const loadCell = s.expected_load == null
          ? ""
          : recipeBySetUuid[s.uuid]
          ? `<button type="button" class="forge-load-btn" data-recipe-uuid="${s.uuid}" ` +
            `title="${esc(t("load_btn_title"))}">${esc(fmtLoad(s.expected_load, s.load_unit, s.band_labels))}</button>`
          : `<span class="forge-load-plain">${esc(fmtLoad(s.expected_load, s.load_unit, s.band_labels))}</span>`;
        // A logged weight may differ from the prescribed one (a plate went
        // missing, or the day felt strong). It is recorded as history only —
        // progression still advances from the prescription.
        const loadInput = s.expected_load == null
          ? ""
          : actualLoadField(s, "forge-actual-load", t("weight_for_set", { n: s.set_index + 1, name: exName(name) }));
        // Reps already logged are rendered back in: a resumed session has to
        // come back with the user's work on screen, not an empty form.
        const input =
          `<input type="number" min="0" class="forge-trial-input forge-actual" ` +
          `data-uuid="${s.uuid}" data-load="${s.expected_load ?? ""}" ` +
          `value="${s.actual_reps ?? ""}" placeholder="${s.expected_reps}">`;
        const inputCell = meta.is_timed
          ? `<div class="forge-timed-cell">${input}${timerBtnHtml()}</div>`
          : input;
        row.innerHTML =
          `<span class="forge-set-label">${esc(t("set_n", { n: s.set_index + 1 }))}${
            s.is_unilateral ? ` <span class="forge-trial-perleg">${esc(t("per_side_dot"))}</span>` : ""
          }</span>` +
          `<span class="forge-set-expected">${esc(t("target_n", { n: s.expected_reps, unit }))}${
            loadCell ? " @ " : ""}${loadCell}</span>` +
          inputCell +
          loadInput;
        block.appendChild(row);
      });
      // Rest timer that pings when done (mystical chime).
      if (meta.rest_seconds) {
        const restRow = document.createElement("div");
        restRow.className = "forge-rest-row";
        restRow.innerHTML =
          `<button type="button" class="forge-rest-btn" data-rest="${meta.rest_seconds}">` +
          `${esc(t("start_rest", { rest: fmtRest(meta.rest_seconds) }))}</button>`;
        block.appendChild(restRow);
      }
      list.appendChild(block);
    });
    updateTodayMuscleMap();
    refreshSwapButtons();
  }

  // ── Persisting the plan ────────────────────────────────────────────────────
  // Nothing is written until the user logs a real value. The first one posts the
  // on-screen plan, gets back a session with real uuids, and re-keys the inputs
  // onto them; every later edit is an incremental patch.

  // The on-screen plan, read back off the DOM so a skipped block is genuinely
  // gone. Targets are recomputed server-side — this only says which movements
  // are on the day.
  function planSnapshot() {
    const entries = [];
    $$("#forge-today-list .forge-ex-block").forEach((block) => {
      $$(".forge-actual", block).forEach((input, index) => {
        entries.push({
          exercise: block.dataset.exercise,
          prescription: block.dataset.prescription || null,
          swapped_from: block.dataset.swappedFrom || null,
          set_index: index,
        });
      });
    });
    return entries;
  }

  // Point the rendered inputs at the session's real set uuids. Planned rows are
  // keyed `<prescription>:<index>`, which nothing server-side knows about, so
  // they are matched back by (exercise, set_index).
  function rekeyInputs(session) {
    const realUuid = {};
    (session.set_logs || []).forEach((s) => {
      realUuid[`${s.exercise}:${s.set_index}`] = s.uuid;
    });
    muscleBySetUuid = {};
    recipeBySetUuid = {};
    (session.set_logs || []).forEach((s) => {
      muscleBySetUuid[s.uuid] = s.muscles || [];
      if (s.expected_load_recipe) {
        recipeBySetUuid[s.uuid] = Object.assign({}, s.expected_load_recipe, {
          unit: s.load_unit,
          bandLabels: s.band_labels,
          exerciseName: s.exercise_name,
        });
      }
    });
    // Old synthetic id → new real id, built from the rep inputs (one per set, in
    // set order). Everything else on the row is remapped through this rather
    // than by its own position, since only some sets carry a load recipe.
    const remap = {};
    $$("#forge-today-list .forge-ex-block").forEach((block) => {
      const exercise = block.dataset.exercise;
      $$(".forge-actual", block).forEach((input, index) => {
        const uuid = realUuid[`${exercise}:${index}`];
        if (!uuid) return;
        remap[input.dataset.uuid] = uuid;
        input.dataset.uuid = uuid;
      });
    });
    $$("#forge-today-list .forge-actual-load").forEach((input) => {
      const uuid = remap[input.dataset.uuid];
      if (uuid) input.dataset.uuid = uuid;
    });
    $$("#forge-today-list [data-recipe-uuid]").forEach((btn) => {
      const uuid = remap[btn.dataset.recipeUuid];
      if (uuid) btn.dataset.recipeUuid = uuid;
    });
  }

  // Guards against two quick keystrokes each creating a session.
  let sessionCreation = null;

  async function ensureSession() {
    if (currentSession && currentSession.persisted) return currentSession;
    if (sessionCreation) return sessionCreation;
    sessionCreation = (async () => {
      const session = await api("sessions/", {
        method: "POST",
        body: { sets: planSnapshot() },
      });
      currentSession = Object.assign({}, currentSession, session);
      rekeyInputs(session);
      return currentSession;
    })();
    try {
      return await sessionCreation;
    } finally {
      sessionCreation = null;
    }
  }

  // Values are patched a beat after typing stops, so holding a key down doesn't
  // fire a request per digit.
  let saveTimer = null;

  function queueValueSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveValues, 600);
  }

  async function saveValues() {
    const sets = collectActualInputs($$(".forge-actual"));
    if (!Object.keys(sets).length) return;
    try {
      await ensureSession();
      // ensureSession re-keys the inputs, so re-read them onto the real uuids.
      const keyed = collectActualInputs($$(".forge-actual"));
      await api(`sessions/${currentSession.uuid}/sets/`, {
        method: "POST",
        body: { sets: keyed },
      });
      refreshSwapButtons();
    } catch (e) {
      // Values stay on screen; Save session is still there as the backstop.
      notify(t("err_save_values"));
    }
  }

  // ── ⇄ Change ───────────────────────────────────────────────────────────────
  let swapCandidates = [];
  let chainByExercise = {};

  async function loadSwapCandidates() {
    try {
      const data = await api("today/swap-candidates/");
      swapCandidates = data.candidates || [];
      chainByExercise = data.chains || {};
    } catch (e) {
      swapCandidates = [];
      chainByExercise = {};
    }
    refreshSwapButtons();
  }

  // A block whose sets carry values is locked — swapping it would throw the work
  // away. Chains already on screen (including ones an earlier swap put there)
  // are never offered.
  function blockHasValues(block) {
    return $$(".forge-actual", block).some((i) => i.value.trim() !== "");
  }

  function onScreenChains() {
    const chains = new Set();
    $$("#forge-today-list .forge-ex-block").forEach((block) => {
      const chain = chainByExercise[block.dataset.exercise];
      if (chain) chains.add(chain);
    });
    return chains;
  }

  function eligibleCandidates() {
    const taken = onScreenChains();
    return swapCandidates.filter((c) => !taken.has(c.chain_key));
  }

  function refreshSwapButtons() {
    const remaining = eligibleCandidates().length;
    $$("#forge-today-list .forge-ex-block").forEach((block) => {
      const logged = blockHasValues(block);
      // A rung change rewrites today's sets, so it locks the same way ⇄ does.
      const rungBtn = $(".forge-rung-ex-btn", block);
      if (rungBtn) {
        rungBtn.disabled = logged;
        rungBtn.title = logged ? t("already_logged") : t("rung_btn_title");
      }
      const btn = $(".forge-swap-ex-btn", block);
      if (!btn) return;
      let reason = "";
      if (logged) reason = t("already_logged");
      else if (!remaining) reason = t("no_swap_left");
      btn.disabled = Boolean(reason);
      btn.title = reason || t("swap_btn_title");
    });
  }

  const swapModal = $("#forge-swap-modal");
  const swapBody = $("#forge-swap-body");
  let swapTargetBlock = null;

  function closeSwapModal() {
    if (!swapModal) return;
    swapModal.hidden = true;
    swapBody.innerHTML = "";
    swapTargetBlock = null;
    document.body.classList.remove("forge-overlay-open");
  }

  function openSwapModal(block) {
    if (!swapModal) return;
    swapTargetBlock = block;
    renderChainPicker();
    swapModal.hidden = false;
    document.body.classList.add("forge-overlay-open");
  }

  // Step 1 — pick a chain. Grouped by pattern, least-trained first, each row
  // showing how many sessions worked it; the very lowest is badged.
  function renderChainPicker() {
    const candidates = eligibleCandidates();
    if (!candidates.length) {
      swapBody.innerHTML = `<p class="forge-help">${esc(t("no_swap_left"))}</p>`;
      return;
    }
    const lowest = candidates[0].chain_key;
    const byPattern = new Map();
    candidates.forEach((c) => {
      const label = patternName(c.pattern_key, c.pattern_name);
      if (!byPattern.has(label)) byPattern.set(label, []);
      byPattern.get(label).push(c);
    });
    // Patterns ordered by their own least-trained chain, so the recommendation
    // sits at the top of the list rather than buried alphabetically.
    const patterns = Array.from(byPattern.entries()).sort(
      (a, b) => a[1][0].event_count - b[1][0].event_count
    );
    let html =
      `<p class="forge-help">${esc(t("swap_help"))}</p>`;
    patterns.forEach(([patternName, rows]) => {
      html += `<h4 class="forge-swap-group">${esc(patternName)}</h4><ul class="forge-swap-list">`;
      rows.forEach((c) => {
        const badge =
          c.chain_key === lowest
            ? `<span class="forge-swap-badge">${esc(t("least_trained"))}</span>`
            : "";
        html +=
          `<li><button type="button" class="forge-swap-option" data-chain="${esc(c.chain_key)}">` +
          `<span class="forge-swap-option-name">${esc(exName(c.exercise_name))}</span>${badge}` +
          `<span class="forge-swap-option-count">${esc(tn("n_sessions", c.event_count))}</span></button></li>`;
      });
      html += `</ul>`;
    });
    swapBody.innerHTML = html;
  }

  // Step 2 — confirm, showing exactly what will be prescribed. The replacement
  // brings its own sets, rep targets, rest and load; nothing is inherited.
  function renderSwapConfirm(candidate) {
    const unit = candidate.is_timed ? t("unit_s") : t("unit_reps");
    const reps =
      candidate.target_reps_min === candidate.target_reps_max
        ? `${candidate.target_reps_max}`
        : `${candidate.target_reps_min}–${candidate.target_reps_max}`;
    const load =
      candidate.target_load == null
        ? ""
        : `<li>${esc(t("load_value", { load: fmtLoad(candidate.target_load, candidate.load_unit, candidate.band_labels) }))}</li>`;
    swapBody.innerHTML =
      `<h4 class="forge-swap-confirm-name">${esc(exName(candidate.exercise_name))}</h4>` +
      `<p class="forge-help">${esc(patternName(candidate.pattern_key, candidate.pattern_name))}</p>` +
      `<ul class="forge-swap-targets">` +
      `<li>${esc(t(candidate.is_unilateral ? "sets_x_reps_side" : "sets_x_reps", {
        sets: tn("n_sets", candidate.target_sets), reps, unit,
      }))}</li>` +
      load +
      `<li>${esc(t("rest_value", { rest: fmtRest(candidate.target_rest_seconds) }))}</li>` +
      `</ul>` +
      `<div class="forge-reveal-actions">` +
      `<button type="button" class="btn-cauldron btn-cauldron--ghost forge-swap-back">${esc(t("back"))}</button>` +
      `<button type="button" class="btn-cauldron btn-cauldron--primary forge-swap-confirm" ` +
      `data-chain="${esc(candidate.chain_key)}">${esc(t("use_instead"))}</button>` +
      `</div>`;
  }

  async function applySwap(candidate) {
    const block = swapTargetBlock;
    if (!block) return;
    const fromExercise = block.dataset.exercise;
    closeSwapModal();
    showLoader(true);
    try {
      if (currentSession && currentSession.persisted) {
        // The session exists, so the swap has to be persisted too — a reload
        // must come back with the movement the user chose.
        const session = await api(`sessions/${currentSession.uuid}/swap/`, {
          method: "POST",
          body: { from_exercise: fromExercise, to_exercise: candidate.exercise },
        });
        currentSession = Object.assign({}, currentSession, session);
      } else {
        // Still ephemeral — swap in place; the plan is only ever posted whole.
        currentSession.set_logs = swapPlannedSets(
          currentSession.set_logs || [],
          fromExercise,
          candidate
        );
      }
      renderToday(currentSession);
    } catch (e) {
      notify(apiErrorText(e) || t("err_change_exercise"));
    } finally {
      showLoader(false);
    }
  }

  // Replace a movement on the *unsaved* plan. Synthetic ids again, so the rows
  // are indistinguishable from the ones `today/` handed us.
  function swapPlannedSets(setLogs, fromExercise, candidate) {
    // The prescription being replaced (or the one an earlier swap replaced).
    const from = setLogs.find((s) => s.exercise === fromExercise) || {};
    const swappedFrom = from.prescription || from.swapped_from || null;
    const replacement = [];
    for (let i = 0; i < candidate.target_sets; i++) {
      const isAmrap = i === candidate.target_sets - 1;
      replacement.push({
        uuid: `swap:${candidate.exercise}:${i}`,
        exercise: candidate.exercise,
        prescription: null,
        swapped_from: swappedFrom,
        exercise_name: candidate.exercise_name,
        video_url: candidate.video_url,
        cues: candidate.cues,
        is_timed: candidate.is_timed,
        is_unilateral: candidate.is_unilateral,
        muscles: [],
        rest_seconds: candidate.target_rest_seconds,
        set_index: i,
        expected_reps: isAmrap ? candidate.target_reps_max : candidate.target_reps_min,
        expected_load: candidate.target_load,
        expected_load_recipe: null,
        load_unit: candidate.load_unit,
        actual_reps: null,
        actual_load: null,
        is_amrap: isAmrap,
      });
    }
    const out = [];
    let inserted = false;
    setLogs.forEach((s) => {
      if (s.exercise !== fromExercise) {
        out.push(s);
        return;
      }
      // Drop in where the replaced movement sat, so the day doesn't reshuffle.
      if (!inserted) {
        out.push(...replacement);
        inserted = true;
      }
    });
    // Nothing matched — append rather than silently dropping the choice.
    if (!inserted) out.push(...replacement);
    return out;
  }

  if (swapModal) {
    swapModal.addEventListener("click", (e) => {
      if (e.target === swapModal) { closeSwapModal(); return; }
      const option = e.target.closest(".forge-swap-option");
      if (option) {
        const candidate = swapCandidates.find((c) => c.chain_key === option.dataset.chain);
        if (candidate) renderSwapConfirm(candidate);
        return;
      }
      if (e.target.closest(".forge-swap-back")) { renderChainPicker(); return; }
      const confirm = e.target.closest(".forge-swap-confirm");
      if (confirm) {
        const candidate = swapCandidates.find((c) => c.chain_key === confirm.dataset.chain);
        if (candidate) applySwap(candidate);
      }
    });
  }
  $("#forge-swap-close")?.addEventListener("click", closeSwapModal);

  // Reveal the front/back muscle map once every set on the day is logged,
  // highlighting the union of muscles trained by the completed exercises.
  function collapseTodayMuscleMap() {
    const panel = $("#forge-today-muscles-panel");
    const toggle = $("#forge-today-muscles-toggle");
    if (panel) panel.hidden = true;
    if (toggle) toggle.setAttribute("aria-expanded", "false");
  }

  function updateTodayMuscleMap() {
    const box = $("#forge-today-muscles");
    const body = $("#forge-today-muscles-body");
    if (!box || !body) return;
    const inputs = $$(".forge-actual");
    const complete =
      inputs.length > 0 &&
      inputs.every((i) => i.value.trim() !== "" && !isNaN(parseFloat(i.value)));
    if (!complete) {
      box.hidden = true;
      body.innerHTML = "";
      collapseTodayMuscleMap(); // reset to collapsed for next time
      return;
    }
    const worked = new Map(); // key → display name
    inputs.forEach((i) => {
      (muscleBySetUuid[i.dataset.uuid] || []).forEach((m) =>
        worked.set(m.key, muscleName(m.key, m.name))
      );
    });
    let html = window.ForgeAnatomy
      ? window.ForgeAnatomy.svg(Array.from(worked.keys()))
      : "";
    if (worked.size) {
      html +=
        `<ul class="forge-muscle-legend">` +
        Array.from(worked.values())
          .sort((a, b) => a.localeCompare(b, LANG))
          .map((n) => `<li class="forge-muscle-chip">${esc(n)}</li>`)
          .join("") +
        `</ul>`;
    }
    body.innerHTML = html;
    box.hidden = false;
  }

  // Live-update the map as reps are entered (manual typing or earphones mode).
  const todayListEl = $("#forge-today-list");
  if (todayListEl) {
    todayListEl.addEventListener("input", (e) => {
      const cls = e.target.classList;
      if (!cls) return;
      if (cls.contains("forge-actual")) {
        updateTodayMuscleMap();
        // The first value here is what turns the plan into a real session.
        refreshSwapButtons();
        queueValueSave();
      } else if (cls.contains("forge-actual-load")) {
        queueValueSave();
      }
    });
  }

  // The muscle map stays collapsed by default; this toggle expands/hides it.
  const muscleMapToggle = $("#forge-today-muscles-toggle");
  if (muscleMapToggle) {
    muscleMapToggle.addEventListener("click", () => {
      const panel = $("#forge-today-muscles-panel");
      if (!panel) return;
      const willShow = panel.hidden;
      panel.hidden = !willShow;
      muscleMapToggle.setAttribute("aria-expanded", String(willShow));
    });
  }

  // Save still finalizes: run progression, complete the session, show the reveal.
  // Values are already being persisted as they're typed — this is the ceremony,
  // not the first write.
  $("#forge-log-session").addEventListener("click", async () => {
    if (!currentSession) return;
    const logged = Object.keys(collectActualInputs($$(".forge-actual"))).length;
    if (!logged && !currentSession.persisted) {
      notify(t("log_one_set"));
      return;
    }
    showLoader(true);
    try {
      clearTimeout(saveTimer);
      await ensureSession();
      const sets = collectActualInputs($$(".forge-actual"));
      const res = await api(`sessions/${currentSession.uuid}/log/`, { method: "POST", body: { sets } });
      $("#forge-log-session").hidden = true;
      showLoader(false);
      await showSessionReport(res, { goToProgress: true });
    } catch (e) {
      notify(t("err_save_session"));
    } finally {
      showLoader(false);
    }
  });

  // ── Exercises (catalog + blocking) ─────────────────────────────────────────
  let catalogGroups = [];
  let catalogMineOnly = false;
  // Shared name + muscle filters, applied across both the tree and cards views.
  let exNameFilter = "";
  let exMuscleFilter = "";
  let exMuscleFilterReady = false;

  function exMuscleKeys(ex) {
    return (ex.muscles || []).map((m) => m.key);
  }

  function passesExFilter(ex) {
    const nm = foldText(exNameFilter.trim());
    if (nm && !foldText(exName(ex.name)).includes(nm) && !foldText(ex.name).includes(nm)) return false;
    if (exMuscleFilter && !exMuscleKeys(ex).includes(exMuscleFilter)) return false;
    return true;
  }

  // Populate the muscle dropdown once, from the union of muscles in the data.
  function populateExMuscleFilter(exercises) {
    if (exMuscleFilterReady) return;
    const sel = $("#forge-ex-muscle");
    if (!sel) return;
    const seen = new Map();
    exercises.forEach((ex) =>
      (ex.muscles || []).forEach((m) => seen.set(m.key, muscleName(m.key, m.name)))
    );
    if (!seen.size) return; // wait for data that actually carries muscles
    Array.from(seen.entries())
      .sort((a, b) => a[1].localeCompare(b[1], LANG))
      .forEach(([key, name]) => {
        const o = document.createElement("option");
        o.value = key;
        o.textContent = name;
        sel.appendChild(o);
      });
    exMuscleFilterReady = true;
  }

  // Re-render whichever exercise view is active, applying the current filters.
  function renderExercisesView() {
    if (catalogView === "tree") {
      if (treeData) renderSkillTree(treeData.exercises, treeData.catalogMap, treeData.stateMap);
    } else {
      renderCatalog();
    }
  }

  async function loadCatalog() {
    showLoader(true);
    try {
      const data = await api("catalog/");
      catalogGroups = data.groups || [];
      populateExMuscleFilter(catalogGroups.flatMap((g) => g.exercises || []));
      renderCatalog();
    } catch (e) {
      notify(t("err_load_exercises"));
    } finally {
      showLoader(false);
    }
  }

  function renderCatalog() {
    const host = $("#forge-catalog");
    host.innerHTML = "";
    const groups = catalogMineOnly
      ? catalogGroups.filter((g) => g.owned)
      : catalogGroups;
    if (!groups.length) {
      host.innerHTML = `<p class="forge-help">${esc(t("no_exercises"))}</p>`;
      return;
    }
    let shown = 0;
    groups.forEach((g) => {
      const exList = g.exercises.filter(passesExFilter);
      if (!exList.length) return; // no matches in this equipment group
      shown += exList.length;
      const section = document.createElement("div");
      section.className = "forge-cat-group" + (g.owned ? "" : " is-unowned");
      const owned = g.owned
        ? ""
        : `<span class="forge-cat-tag" title="${esc(t("not_owned_title"))}">${esc(t("not_owned"))}</span>`;
      let rows = "";
      exList.forEach((ex) => {
        const eligible = ex.eligible;
        const blockedCls = ex.is_blocked ? " is-blocked" : "";
        const sub =
          ex.is_blocked && ex.substitute
            ? `<span class="forge-cat-sub">${t("using_sub", { name: `<strong>${esc(exName(ex.substitute.name))}</strong>` })}</span>`
            : ex.is_blocked
            ? `<span class="forge-cat-sub forge-cat-sub--none">${esc(t("no_sub"))}</span>`
            : "";
        const btnLabel = ex.is_blocked ? t("unblock") : t("block");
        const btnAct = ex.is_blocked ? "unblock" : "block";
        const fires =
          ex.best_fires != null
            ? `<span class="forge-cat-fires${ex.best_fires_estimated ? " is-estimated" : ""}" ` +
              `title="${esc(t(ex.best_fires_estimated ? "best_fires_title_est" : "best_fires_title", {
                name: exName(ex.name), n: ex.best_fires, value: unitCount(ex.is_timed, ex.best_fires_value),
              }))}">` +
              `🔥 <strong>${ex.best_fires}</strong><span class="forge-cat-fires-max">/10</span>` +
              `${ex.best_fires_estimated ? `<span class="forge-cat-fires-est">${esc(t("est"))}</span>` : ""}</span>`
            : "";
        rows +=
          `<div class="forge-cat-row${blockedCls}">` +
          `<div class="forge-cat-meta">` +
          `<span class="forge-cat-name">${esc(exName(ex.name))}${fires}</span>` +
          `<span class="forge-cat-pattern">${esc(patternName(ex.pattern_key, ex.pattern_name))}` +
          (eligible ? "" : ` · <span class="forge-cat-tag">${esc(t("needs_gear"))}</span>`) + `</span>` +
          sub +
          `</div>` +
          `<button class="btn-cauldron btn-cauldron--ghost forge-cat-btn" ` +
          `data-action="${btnAct}" data-uuid="${ex.uuid}">${btnLabel}</button>` +
          `</div>`;
      });
      section.innerHTML =
        `<h3 class="forge-cat-head">${esc(equipName(g.equipment_key, g.equipment_name))}${owned}</h3>` +
        `<div class="forge-cat-rows">${rows}</div>`;
      host.appendChild(section);
    });
    if (!shown) {
      host.innerHTML = `<p class="forge-help">${esc(t("no_exercises_match"))}</p>`;
    }
  }

  // Event delegation for block/unblock buttons.
  $("#forge-catalog").addEventListener("click", async (e) => {
    const btn = e.target.closest(".forge-cat-btn");
    if (!btn) return;
    const { action, uuid } = btn.dataset;
    btn.disabled = true;
    try {
      const res = await api(`exercises/${uuid}/${action}/`, { method: "POST" });
      if (action === "block") {
        notify(blockedNotice(res));
      } else {
        notify(t("unblocked"));
      }
      await loadCatalog(); // refresh blocked flags + substitutes
    } catch (err) {
      notify(t("err_update_exercise"));
      btn.disabled = false;
    }
  });

  const catalogMineToggle = $("#forge-catalog-mine");
  if (catalogMineToggle) {
    catalogMineToggle.addEventListener("change", () => {
      catalogMineOnly = catalogMineToggle.checked;
      renderCatalog();
    });
  }

  // Name + muscle filters re-render whichever exercise view is active.
  const exSearchEl = $("#forge-ex-search");
  if (exSearchEl) {
    exSearchEl.addEventListener("input", () => {
      exNameFilter = exSearchEl.value;
      renderExercisesView();
    });
  }
  const exMuscleSel = $("#forge-ex-muscle");
  if (exMuscleSel) {
    exMuscleSel.addEventListener("change", () => {
      exMuscleFilter = exMuscleSel.value;
      renderExercisesView();
    });
  }

  // ── Skill tree ────────────────────────────────────────────────────────────
  let catalogView = "tree"; // "tree" | "cards"
  let prescriptionByRung = {}; // exercise uuid → prescription that could move onto it
  let currentRungs = new Set(); // exercise uuids the program is already on
  let treeData = null; // last-loaded {exercises, catalogMap, stateMap} for re-filtering

  const PATTERN_ORDER = [
    "horizontal_push", "vertical_pull", "vertical_push",
    "lower_unilateral", "core_anti_extension", "hinge", "grip",
  ];

  // Coarse per-pattern label shown on each skill-tree track header. The
  // structured per-exercise Muscle M2M (exercise.muscles) is the source of truth
  // for the muscle chips and the front/back diagram; this map is display-only.
  const PATTERN_MUSCLES = {
    horizontal_push: t("pm_horizontal_push"),
    vertical_pull: t("pm_vertical_pull"),
    vertical_push: t("pm_vertical_push"),
    lower_unilateral: t("pm_lower_unilateral"),
    core_anti_extension: t("pm_core_anti_extension"),
    hinge: t("pm_hinge"),
    grip: t("pm_grip"),
  };

  const PATTERN_ICON_PATHS = {
    horizontal_push: '<path d="M4 16h13"/><path d="M17 16l-5-5"/><path d="M17 16l-5 5"/><rect x="22" y="8" width="6" height="16" rx="1"/>',
    vertical_pull:   '<path d="M6 6h20"/><path d="M16 6v15"/><path d="M16 21l-5-5"/><path d="M16 21l5-5"/>',
    vertical_push:   '<path d="M16 26V11"/><path d="M16 11l-5 5"/><path d="M16 11l5 5"/><path d="M8 6h16"/>',
    lower_unilateral:'<path d="M12 5v9l-4 13"/><path d="M12 14l5 4-2 9"/><circle cx="12" cy="5" r="2"/>',
    core_anti_extension:'<path d="M4 20h24"/><path d="M7 20c4-9 14-9 18 0"/><circle cx="16" cy="9" r="2"/>',
    hinge:           '<path d="M5 11v6"/><path d="M27 11v6"/><path d="M5 14h22"/><path d="M9 14V9"/><path d="M23 14V9"/>',
    // A bar with a hand hanging off it — the pattern is measured by how long you hold on.
    grip:            '<path d="M5 8h22"/><path d="M11 8v5a5 5 0 0 0 10 0V8"/><path d="M13 18v6"/><path d="M19 18v6"/>',
  };

  const TREE_STATE_LABELS = {
    done: t("state_done"), current: t("state_current"), next: t("state_next"),
    locked: t("state_locked"), blocked: t("state_blocked"), noprogram: "",
  };

  // Structural equipment: non-loadable, fixed fixtures.
  // Exercises that only require these (plus bodyweight) are part of the
  // bodyweight spine. Exercises that also require loadable gear (dumbbells,
  // barbell, bands, kettlebell, ab_wheel) go in the gear branch.
  const STRUCTURAL_EQUIP = new Set(["bodyweight", "pullup_bar", "bench", "rings"]);

  function isSpineExercise(ex) {
    // Any-of equipment counts as well: a "bar OR rings" hang is structural.
    const keys = ex.required_equipment.concat(ex.alternative_equipment || []);
    return !keys.length || keys.every((k) => STRUCTURAL_EQUIP.has(k));
  }

  function computeExerciseStates(exercises, catalogMap, currentByPattern) {
    const byPattern = {};
    exercises.forEach((ex) => {
      (byPattern[ex.pattern_key] = byPattern[ex.pattern_key] || []).push(ex);
    });
    const stateMap = {};
    Object.entries(byPattern).forEach(([patternKey, exList]) => {
      const currentNames = currentByPattern[patternKey] || new Set();
      let maxCurrentRank = -1;
      exList.forEach((ex) => {
        if (currentNames.has(ex.name)) maxCurrentRank = Math.max(maxCurrentRank, ex.difficulty_rank);
      });
      exList.forEach((ex) => {
        const cat = catalogMap[ex.uuid] || {};
        const isBlocked = cat.is_blocked || false;
        if (currentNames.has(ex.name)) {
          stateMap[ex.uuid] = isBlocked ? "blocked" : "current";
        } else if (maxCurrentRank > -1 && ex.difficulty_rank < maxCurrentRank) {
          stateMap[ex.uuid] = "done";
        } else {
          const eligible = cat.eligible !== undefined ? cat.eligible : false;
          if (isBlocked) stateMap[ex.uuid] = "blocked";
          else if (eligible) stateMap[ex.uuid] = maxCurrentRank === -1 ? "noprogram" : "next";
          else stateMap[ex.uuid] = "locked";
        }
      });
    });
    return stateMap;
  }

  async function loadCatalogTree() {
    showLoader(true);
    try {
      const [exercises, catalog, program, rungs] = await Promise.all([
        api("exercises/"),
        api("catalog/"),
        api("program/").catch(() => null),
        api("rungs/").catch(() => null),
      ]);
      prescriptionByRung = (rungs && rungs.by_exercise) || {};
      // Rungs the program already sits on — including the other grip of a split
      // rung, which the tree itself doesn't mark as current.
      currentRungs = new Set();
      ((rungs && rungs.chains) || []).forEach((c) =>
        c.options.forEach((o) => { if (o.is_current) currentRungs.add(o.exercise); })
      );
      const catalogMap = {};
      (catalog.groups || []).forEach((g) => {
        g.exercises.forEach((ex) => { catalogMap[ex.uuid] = ex; });
      });
      const currentByPattern = {};
      prescriptionByExerciseName = {};
      recipeByPrescriptionUuid = {};
      if (program) {
        program.days.forEach((d) => {
          d.prescriptions.forEach((p) => {
            if (!currentByPattern[p.pattern_key]) currentByPattern[p.pattern_key] = new Set();
            currentByPattern[p.pattern_key].add(p.exercise_name);
            // Keep the prescribed load so the exercise modal can show what the
            // programme currently asks for, recipe and all.
            prescriptionByExerciseName[p.exercise_name] = p;
            if (p.target_load_recipe) {
              recipeByPrescriptionUuid[p.uuid] = Object.assign({}, p.target_load_recipe, {
                unit: p.load_unit,
                bandLabels: p.band_labels,
                exerciseName: p.exercise_name,
              });
            }
          });
        });
      }
      const stateMap = computeExerciseStates(exercises, catalogMap, currentByPattern);
      treeData = { exercises, catalogMap, stateMap };
      populateExMuscleFilter(exercises);
      renderSkillTree(exercises, catalogMap, stateMap);
    } catch (e) {
      notify(t("err_load_tree"));
    } finally {
      showLoader(false);
    }
  }

  function fmtRepsRange(ex) {
    if (ex.rep_range_min == null) return "";
    const range = ex.rep_range_min === ex.rep_range_max
      ? `${ex.rep_range_min}` : `${ex.rep_range_min}–${ex.rep_range_max}`;
    return t(ex.is_timed ? "range_hold" : "range_reps", { range });
  }

  function renderSkillTree(exercises, catalogMap, stateMap) {
    const host = $("#forge-tree");
    host.innerHTML = "";
    const visible = exercises.filter(passesExFilter);
    if (!visible.length) {
      host.innerHTML = `<p class="forge-help">${esc(t("no_exercises_match"))}</p>`;
      return;
    }
    const byPattern = {};
    visible.forEach((ex) => {
      (byPattern[ex.pattern_key] = byPattern[ex.pattern_key] || []).push(ex);
    });
    Object.values(byPattern).forEach((arr) =>
      arr.sort((a, b) => a.difficulty_rank - b.difficulty_rank)
    );
    const frag = document.createDocumentFragment();

    PATTERN_ORDER.forEach((patKey) => {
      const exList = byPattern[patKey];
      if (!exList || !exList.length) return;

      const track = document.createElement("div");
      track.className = "ftree-track";

      const head = document.createElement("div");
      head.className = "ftree-track-head";
      head.innerHTML =
        `<svg class="ftree-pattern-icon" viewBox="0 0 32 32" fill="none" stroke="currentColor" ` +
        `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
        (PATTERN_ICON_PATHS[patKey] || "") + `</svg>`;
      const nameEl = document.createElement("div");
      nameEl.className = "ftree-pattern-name";
      nameEl.textContent = patternName(patKey);
      head.appendChild(nameEl);
      track.appendChild(head);

      const musclesEl = document.createElement("div");
      musclesEl.className = "ftree-pattern-muscles";
      musclesEl.textContent = PATTERN_MUSCLES[patKey] || "";
      track.appendChild(musclesEl);

      const spine = exList.filter(isSpineExercise);
      const gear  = exList.filter((ex) => !isSpineExercise(ex));

      const orbIcons = {
        done: "✦", current: "●", next: "○", noprogram: "○", locked: "⊘", blocked: "✕",
      };

      function buildLadder(list) {
        const ladder = document.createElement("div");
        ladder.className = "ftree-ladder";
        list.forEach((ex) => {
          const state = stateMap[ex.uuid] || "locked";
          const cat   = catalogMap[ex.uuid] || {};

          const node = document.createElement("div");
          node.className = "ftree-node";
          node.setAttribute("data-state", state);
          node.setAttribute("data-uuid", ex.uuid);
          node.setAttribute("tabindex", "0");
          node.setAttribute("role", "button");
          node.setAttribute("aria-label", `${exName(ex.name)} — ${TREE_STATE_LABELS[state] || state}`);

          const orb = document.createElement("div");
          orb.className = "ftree-node-orb";
          orb.textContent = orbIcons[state] || "○";
          orb.setAttribute("aria-hidden", "true");

          const tile = document.createElement("div");
          tile.className = "ftree-node-tile";

          const info = document.createElement("div");
          info.className = "ftree-node-info";
          const nameDiv = document.createElement("div");
          nameDiv.className = "ftree-node-name";
          nameDiv.textContent = exName(ex.name);
          info.appendChild(nameDiv);
          const reps = fmtRepsRange(ex);
          if (reps) {
            const repsDiv = document.createElement("div");
            repsDiv.className = "ftree-node-reps";
            repsDiv.textContent = reps;
            info.appendChild(repsDiv);
          }
          tile.appendChild(info);

          const label = TREE_STATE_LABELS[state];
          if (label) {
            const badge = document.createElement("span");
            badge.className = `ftree-node-badge ftree-node-badge--${state}`;
            badge.textContent = label;
            tile.appendChild(badge);
          }

          if (cat.best_fires != null) {
            const fires = document.createElement("span");
            fires.className = "ftree-node-fires";
            fires.title = t("best_score_title", { n: cat.best_fires });
            fires.textContent = `🔥${cat.best_fires}`;
            tile.appendChild(fires);
          }

          node.appendChild(orb);
          node.appendChild(tile);

          const openModal = () => openExerciseModal(ex, state, cat);
          node.addEventListener("click", openModal);
          node.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); openModal(); }
          });

          ladder.appendChild(node);
        });
        return ladder;
      }

      if (spine.length) {
        const lbl = document.createElement("div");
        lbl.className = "ftree-section-label";
        lbl.textContent = t("tree_bodyweight");
        track.appendChild(lbl);
        track.appendChild(buildLadder(spine));
      }
      if (gear.length) {
        const lbl = document.createElement("div");
        lbl.className = "ftree-section-label";
        lbl.textContent = t("tree_with_equipment");
        track.appendChild(lbl);
        track.appendChild(buildLadder(gear));
      }

      frag.appendChild(track);
    });
    host.appendChild(frag);
  }

  // ── Exercise detail modal ─────────────────────────────────────────────────
  const exModal = $("#forge-ex-modal");
  const exModalBody = $("#forge-ex-modal-body");
  const exModalActions = $("#forge-ex-modal-actions");

  function openExerciseModal(ex, state, cat) {
    rungPicker = null;
    exModalBody.innerHTML = "";
    exModalActions.innerHTML = "";

    exModalBody.innerHTML =
      `<p class="forge-ex-modal-name">${esc(exName(ex.name))}</p>` +
      `<p class="forge-ex-modal-pattern">${esc(patternName(ex.pattern_key))}</p>`;

    if (TREE_STATE_LABELS[state]) {
      const s = document.createElement("div");
      s.className = `forge-ex-modal-state forge-ex-modal-state--${state}`;
      s.textContent = TREE_STATE_LABELS[state];
      exModalBody.appendChild(s);
    }

    function addSection(label, html) {
      const sec = document.createElement("div");
      sec.className = "forge-ex-modal-section";
      sec.innerHTML = `<div class="forge-ex-modal-label">${label}</div>${html}`;
      exModalBody.appendChild(sec);
    }

    const reps = fmtRepsRange(ex);
    if (reps) addSection(esc(t("sec_target")), `<div class="forge-ex-modal-value">${esc(reps)}</div>`);
    const presc = prescriptionByExerciseName[ex.name];
    if (presc && presc.target_load != null) {
      const body = presc.target_load_recipe
        ? `<button type="button" class="forge-load-btn" data-recipe-prescription="${presc.uuid}" ` +
          `title="${esc(t("load_btn_title"))}">${esc(fmtLoad(presc.target_load, presc.load_unit, presc.band_labels))}</button>`
        : `<div class="forge-ex-modal-value">${esc(fmtLoad(presc.target_load, presc.load_unit, presc.band_labels))}</div>`;
      addSection(esc(t("sec_prescribed_load")), body);
    }
    if (presc && presc.load_options && presc.load_options.length && state !== "blocked") {
      addSection(esc(t("sec_set_load")), loadControlHtml(presc));
      $("#forge-set-load-btn", exModalBody).addEventListener("click", () => submitLoad(presc));
    }
    if (ex.muscles && ex.muscles.length) {
      const chips = ex.muscles
        .map((m) => `<span class="forge-muscle-chip">${esc(muscleName(m.key, m.name))}</span>`)
        .join("");
      addSection(
        esc(t("sec_muscles")),
        `<div class="forge-muscle-chips">${chips}</div>` +
          (window.ForgeAnatomy ? window.ForgeAnatomy.svg(ex.muscles.map((m) => m.key)) : "")
      );
    }
    const cues = exCues(ex.name, ex.cues);
    if (cues) addSection(esc(t("sec_cues")), `<div class="forge-ex-modal-cues">${esc(t("quoted", { text: cues }))}</div>`);
    if (ex.video_url && /^https:\/\//i.test(ex.video_url)) {
      addSection(esc(t("sec_video")), `<a class="forge-video-link" href="${esc(ex.video_url)}" target="_blank" rel="noopener" data-no-loader>${esc(t("watch_how"))}</a>`);
    }

    const req = ex.required_equipment.filter((k) => k !== "bodyweight");
    const alt = (ex.alternative_equipment || []).filter((k) => k !== "bodyweight");
    if (req.length || alt.length) {
      const tag = (label) => `<span class="forge-ex-modal-equip-tag">${esc(label)}</span>`;
      const label = (k) => equipName(k, k.replace(/_/g, " "));
      // Any-of options read as one "a or b" tag — owning either is enough.
      const tags = req.map((k) => tag(label(k))).join("") +
        (alt.length ? tag(alt.map(label).join(t("or"))) : "");
      addSection(esc(t("sec_equipment")), `<div class="forge-ex-modal-equip">${tags}</div>`);
    }

    if (cat.best_fires != null) {
      addSection(
        esc(t("sec_peer_score")),
        flamesMarkup(cat.best_fires) +
        `<div class="forge-score-note">${esc(t("score_vs_peers", { n: cat.best_fires }))}</div>`
      );
      igniteFlames(exModalBody);
    }

    if (state === "blocked" && cat.substitute) {
      addSection(esc(t("sec_substitute")), `<div class="forge-ex-modal-value">→ ${esc(exName(cat.substitute.name))}</div>`);
    }

    // Any rung the program could move to: the current one opens the full picker,
    // any other becomes a one-tap "make this my rung".
    const rungPresc = prescriptionByRung[ex.uuid];
    if (rungPresc && state !== "blocked") {
      const rungBtn = document.createElement("button");
      rungBtn.className = "btn-cauldron btn-cauldron--primary";
      if (state === "current" || currentRungs.has(ex.uuid)) {
        rungBtn.textContent = t("change_my_rung");
        rungBtn.addEventListener("click", () => openRungPicker(rungPresc));
      } else {
        rungBtn.textContent = t("make_my_rung");
        rungBtn.addEventListener("click", () =>
          setRung(rungPresc, { exercise: ex.uuid, name: ex.name }, false)
        );
      }
      exModalActions.appendChild(rungBtn);
    }

    const isBlocked = state === "blocked";
    const actionBtn = document.createElement("button");
    actionBtn.className = `btn-cauldron ${isBlocked ? "btn-cauldron--primary" : "btn-cauldron--ghost"}`;
    actionBtn.textContent = isBlocked ? t("unblock") : t("block_exercise");
    actionBtn.addEventListener("click", async () => {
      actionBtn.disabled = true;
      const act = isBlocked ? "unblock" : "block";
      try {
        const res = await api(`exercises/${ex.uuid}/${act}/`, { method: "POST" });
        if (act === "block") {
          notify(blockedNotice({ substitute: res.substitute }));
        } else {
          notify(t("unblocked"));
        }
        closeExerciseModal();
        loadCatalogTree();
      } catch (err) {
        notify(t("err_update_exercise"));
        actionBtn.disabled = false;
      }
    });
    exModalActions.appendChild(actionBtn);

    exModal.hidden = false;
    document.body.classList.add("forge-overlay-open");
  }

  function closeExerciseModal() {
    exModal.hidden = true;
    document.body.classList.remove("forge-overlay-open");
  }

  // ── Load recipe modal ─────────────────────────────────────────────────────
  // Reuses the exercise overlay's card and close/backdrop behaviour; it only
  // swaps in different content and offers no exercise actions.
  function openRecipeModal(load, recipe, unit, exerciseName, labels) {
    exModalBody.innerHTML = "";
    exModalActions.innerHTML = "";
    exModalBody.innerHTML =
      `<p class="forge-ex-modal-name">${esc(fmtLoad(load, unit, labels))}</p>` +
      (exerciseName ? `<p class="forge-ex-modal-pattern">${esc(exName(exerciseName))}</p>` : "");

    const section = (label, html) => {
      const sec = document.createElement("div");
      sec.className = "forge-ex-modal-section";
      sec.innerHTML = `<div class="forge-ex-modal-label">${label}</div>${html}`;
      exModalBody.appendChild(sec);
    };

    const plates = (recipe && recipe.per_side) || [];
    if (!plates.length) {
      section(esc(t("sec_how_build")), `<div class="forge-ex-modal-value">${esc(t("bare_no_plates"))}</div>`);
    } else {
      const rows = plates
        .map((p) => `<li class="forge-recipe-row"><span class="forge-recipe-count">${p.count} ×</span> ` +
          `<span class="forge-recipe-plate">${esc(fmtNum(p.weight))}${unitLabel(unit) ? ` ${unitLabel(unit)}` : ""}</span></li>`)
        .join("");
      section(
        esc(t(recipe.stacked ? "sec_load_bell" : "sec_load_side")),
        `<ul class="forge-recipe-list">${rows}</ul>` +
        `<div class="forge-ex-modal-cues">${esc(fmtRecipe(recipe, unit))}</div>`
      );
    }
    const left = (recipe && recipe.leftover_plates) || [];
    if (left.length) {
      section(
        esc(t("sec_leftover")),
        `<div class="forge-ex-modal-value">${esc(
          left.map((p) => `${p.count} × ${fmtNum(p.weight)}${unitLabel(unit) ? ` ${unitLabel(unit)}` : ""}`).join(", ")
        )}</div>`
      );
    }
    exModal.hidden = false;
    document.body.classList.add("forge-overlay-open");
  }

  // Any load anywhere on the page opens its recipe — Today rows and the program
  // view both mark their buttons with the recipe's source.
  document.addEventListener("click", (e) => {
    const btn = e.target.closest && e.target.closest(".forge-load-btn");
    if (!btn) return;
    const setUuid = btn.dataset.recipeUuid;
    const presUuid = btn.dataset.recipePrescription;
    const entry = setUuid ? recipeBySetUuid[setUuid] : presUuid ? recipeByPrescriptionUuid[presUuid] : null;
    if (!entry) return;
    openRecipeModal(entry.total, entry, entry.unit, entry.exerciseName, entry.bandLabels);
  });

  const exModalCloseBtn = $("#forge-ex-modal-close");
  if (exModalCloseBtn) exModalCloseBtn.addEventListener("click", closeExerciseModal);
  if (exModal) {
    exModal.addEventListener("click", (e) => { if (e.target === exModal) closeExerciseModal(); });
  }

  // ── Set my load (#109) ────────────────────────────────────────────────────
  // Program-wide for the exercise; the server snaps DOWN to a buildable load.
  // Bands pick one of the owned levels (an index; on assisted rungs a lower
  // level is more help).
  function loadControlHtml(presc) {
    const field = presc.is_band_load
      ? `<select class="forge-set-load-input" id="forge-set-load-value" aria-label="${esc(t("sec_set_load"))}">${
        presc.load_options.map((v) => `<option value="${v}"${v === presc.target_load ? " selected" : ""}>${
          esc(bandName(v, presc.band_labels))}</option>`).join("")}</select>`
      : `<input type="number" class="forge-set-load-input" id="forge-set-load-value" min="0" step="any" inputmode="decimal" ` +
        `value="${presc.target_load ?? ""}" aria-label="${esc(t("sec_set_load"))}">` +
        `<span class="forge-load-unit">${esc(unitLabel(presc.load_unit))}</span>`;
    return `<div class="forge-set-load">${field}` +
      `<button type="button" class="btn-cauldron btn-cauldron--ghost" id="forge-set-load-btn">${esc(t("set_load_save"))}</button></div>` +
      `<p class="forge-help">${esc(t("set_load_help"))}</p>`;
  }

  async function submitLoad(presc) {
    const btn = $("#forge-set-load-btn", exModalBody);
    const value = Number($("#forge-set-load-value", exModalBody).value);
    btn.disabled = true;
    try {
      const res = await api(`prescription/${presc.uuid}/set-load/`, { method: "POST", body: { load: value } });
      const shown = fmtLoad(res.load, presc.load_unit, presc.band_labels);
      notify(res.snapped_from != null
        ? t("load_snapped", { asked: fmtLoad(res.snapped_from, presc.load_unit, presc.band_labels), load: shown })
        : t("load_set", { load: shown }));
      closeExerciseModal();
      // Today's untouched sets were rewritten server-side: refresh them like a rung move.
      const panel = $(".forge-panel.is-active");
      if (panel && panel.dataset.panel === "today") refreshTodayAfterRungChange(presc.uuid);
      else loadCatalogTree();
    } catch (err) {
      const { data } = apiErrorPayload(err);
      notify((data && data.detail) || t("err_set_load"));
      btn.disabled = false;
    }
  }

  // ── ⇅ Set my rung ─────────────────────────────────────────────────────────
  // Drawn inside the exercise sheet. The move is program-wide and checked on the
  // server: a climb past the latest Trial comes back 409 with the gap, which the
  // user can confirm or back out of — it is a warning, never a block.
  let rungPicker = null; // last-loaded options, so Back redraws without a fetch

  // `api()` rejects with "<status>: <body>"; recover both for flows that branch
  // on a structured error rather than just showing it.
  function apiErrorPayload(err) {
    const m = String((err && err.message) || "").match(/^(\d+):\s*([\s\S]*)$/);
    if (!m) return { status: 0, data: null };
    try {
      return { status: Number(m[1]), data: JSON.parse(m[2]) };
    } catch (e) {
      return { status: Number(m[1]), data: null };
    }
  }

  function showExerciseSheet() {
    exModal.hidden = false;
    document.body.classList.add("forge-overlay-open");
  }

  async function openRungPicker(prescUuid) {
    if (!prescUuid) return;
    showLoader(true);
    try {
      rungPicker = await api(`prescription/${prescUuid}/set-rung/`);
    } catch (e) {
      notify(t("err_load_ladder"));
      return;
    } finally {
      showLoader(false);
    }
    renderRungPicker();
    showExerciseSheet();
  }

  function renderRungPicker() {
    const p = rungPicker;
    exModalActions.innerHTML = "";
    const trialNote = p.trial_score == null
      ? ""
      : ` ${t("rung_trial_note", { mark: `<em>${esc(t("above_trial_lc"))}</em>` })}`;
    let html =
      `<p class="forge-ex-modal-name">${esc(t("change_your_rung"))}</p>` +
      `<p class="forge-ex-modal-pattern">${esc(patternName(p.pattern_key, p.pattern_name))}</p>` +
      `<p class="forge-help">${esc(t("rung_help"))}${trialNote}</p>` +
      `<ul class="forge-swap-list">`;
    p.options.forEach((o) => {
      const badges =
        (o.is_current ? `<span class="forge-swap-badge">${esc(t("current"))}</span>` : "") +
        (o.unready ? `<span class="forge-swap-badge forge-rung-badge--unready">${esc(t("above_trial"))}</span>` : "");
      html +=
        `<li><button type="button" class="forge-swap-option forge-rung-option${o.is_current ? " is-current" : ""}" ` +
        `data-exercise="${esc(o.exercise)}"${o.is_current ? ' aria-current="true"' : ""}>` +
        `<span class="forge-rung-option-rank" aria-hidden="true">${o.difficulty_rank}</span>` +
        `<span class="forge-swap-option-name">${esc(exName(o.name))}${o.is_per_side ? ` ${esc(t("per_side_dot"))}` : ""}</span>` +
        `${badges}</button></li>`;
    });
    exModalBody.innerHTML = html + `</ul>`;
  }

  // The 409 gap, in the user's terms: the anchor they were tested on, and how far
  // their last Trial falls short of what places at this rung.
  function renderRungWarning(prescUuid, target, gap) {
    const required = `<strong>${esc(unitCount(gap.is_timed, gap.required))}</strong>`;
    const yours = `<strong>${esc(gap.your_trial)}</strong>`;
    exModalBody.innerHTML =
      `<p class="forge-ex-modal-name">${esc(exName(gap.exercise || target.name))}</p>` +
      `<p class="forge-ex-modal-pattern">${esc(patternName(gap.pattern_key, gap.pattern))}</p>` +
      `<div class="forge-rung-warning" role="alert">${
        gap.anchor
          ? t("rung_warning_anchor", { required, anchor: esc(exName(gap.anchor)), yours })
          : t("rung_warning", { required, yours })
      }</div>`;
    exModalActions.innerHTML = "";
    const back = document.createElement("button");
    back.className = "btn-cauldron btn-cauldron--ghost";
    const fromPicker = rungPicker && rungPicker.prescription === prescUuid;
    back.textContent = fromPicker ? t("back") : t("cancel");
    back.addEventListener("click", () => (fromPicker ? renderRungPicker() : closeExerciseModal()));
    const go = document.createElement("button");
    go.className = "btn-cauldron btn-cauldron--primary";
    go.textContent = t("move_anyway");
    go.addEventListener("click", () => setRung(prescUuid, target, true));
    exModalActions.append(back, go);
  }

  async function setRung(prescUuid, target, confirmUnready) {
    showLoader(true);
    try {
      await api(`prescription/${prescUuid}/set-rung/`, {
        method: "POST",
        body: { exercise: target.exercise, confirm_unready: confirmUnready },
      });
    } catch (err) {
      const { status, data } = apiErrorPayload(err);
      if (status === 409 && data && data.unready) {
        renderRungWarning(prescUuid, target, data);
        showExerciseSheet();
      } else {
        notify(apiErrorText(err) || t("err_change_rung"));
      }
      return;
    } finally {
      showLoader(false);
    }
    rungPicker = null;
    closeExerciseModal();
    notify(t("now_training", { name: exName(target.name) }));
    const panel = $(".forge-panel.is-active");
    if (panel && panel.dataset.panel === "today") refreshTodayAfterRungChange(prescUuid);
    else if (panel && panel.dataset.panel === "exercises" && catalogView === "tree") loadCatalogTree();
  }

  // A saved session was rewritten server-side, so reloading it is exact. An
  // unsaved plan lives only in the browser — ⇄ swaps and skips included — so
  // only the moved movement is replaced, from a fresh plan, and the rest stays.
  async function refreshTodayAfterRungChange(prescUuid) {
    if (!currentSession || currentSession.persisted) {
      loadToday();
      return;
    }
    try {
      const fresh = await api("today/");
      const replacement = (fresh.set_logs || []).filter((s) => s.prescription === prescUuid);
      if (!replacement.length) {
        loadToday();
        return;
      }
      const onScreen = new Set($$("#forge-today-list .forge-ex-block").map((b) => b.dataset.exercise));
      const out = [];
      let inserted = false;
      (currentSession.set_logs || []).forEach((s) => {
        if (s.prescription !== prescUuid) {
          out.push(s);
          return;
        }
        if (!inserted) {
          out.push(...replacement);
          inserted = true;
        }
      });
      if (!inserted) out.push(...replacement);
      // Skipped blocks are gone from the DOM but not from the snapshot — keep them gone.
      const moved = new Set(replacement.map((s) => s.exercise));
      currentSession.set_logs = out.filter((s) => moved.has(s.exercise) || onScreen.has(s.exercise));
      renderToday(currentSession);
    } catch (e) {
      loadToday();
    }
  }

  if (exModal) {
    exModal.addEventListener("click", (e) => {
      const option = e.target.closest(".forge-rung-option");
      if (!option || !rungPicker || option.classList.contains("is-current")) return;
      const o = rungPicker.options.find((x) => x.exercise === option.dataset.exercise);
      if (o) setRung(rungPicker.prescription, { exercise: o.exercise, name: o.name }, false);
    });
  }

  // ── Dismissing sheets ─────────────────────────────────────────────────────
  // One Escape handler for every dismissable dialog. Earphones mode exits through
  // its own ✕, and the results reveal is a gate — neither is listed.
  const DISMISSABLE = [[exModal, closeExerciseModal], [swapModal, closeSwapModal]];
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !document.body.classList.contains("forge-overlay-open")) return;
    const open = DISMISSABLE.find(([el]) => el && !el.hidden);
    if (open) {
      e.preventDefault();
      open[1]();
    }
  });

  // Drag a sheet's head down to dismiss it — shared with the Journal (cauldron-sheet.js).
  function wireSheetSwipe(overlay, close) {
    const sheet = overlay && $(".forge-sheet", overlay);
    window.CauldronSheet.wireSwipe(sheet, sheet && $(".forge-sheet-head", sheet), close);
  }
  wireSheetSwipe(exModal, closeExerciseModal);
  wireSheetSwipe(swapModal, closeSwapModal);

  // ── View toggle ───────────────────────────────────────────────────────────
  const treeContainer = $("#forge-tree");
  const catalogContainer = $("#forge-catalog");
  const catalogFilterLabel = $("#forge-catalog-filter-label");

  $$(".forge-view-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const view = btn.dataset.view;
      if (view === catalogView) return;
      catalogView = view;
      $$(".forge-view-btn").forEach((b) => {
        b.classList.toggle("is-active", b.dataset.view === view);
        b.setAttribute("aria-pressed", b.dataset.view === view ? "true" : "false");
      });
      if (view === "tree") {
        catalogContainer.hidden = true;
        if (catalogFilterLabel) catalogFilterLabel.hidden = true;
        treeContainer.hidden = false;
        loadCatalogTree();
      } else {
        treeContainer.hidden = true;
        if (catalogFilterLabel) catalogFilterLabel.hidden = false;
        catalogContainer.hidden = false;
        loadCatalog();
      }
    });
  });

  // ── History ──────────────────────────────────────────────────────────────--
  async function loadHistory() {
    const savedUuid = takeJustSaved("history");
    showLoader(true);
    try {
      const sessions = await api("sessions/");
      const completed = sessions.filter((s) => s.status === "completed");
      const wrap = $("#forge-history");
      if (!completed.length) {
        wrap.innerHTML = `<p class="forge-help">${esc(t("no_saved_sessions"))}</p>`;
        return;
      }
      wrap.innerHTML = "";
      completed.forEach((s) => {
        const card = document.createElement("div");
        card.className = "forge-history-card";
        card.dataset.session = s.uuid;
        const when = s.performed_at
          ? new Date(s.performed_at).toLocaleString(LANG, { dateStyle: "medium", timeStyle: "short" })
          : "—";
        let rows = `<div class="forge-history-date">${esc(s.day_name || t("session"))} · ${esc(when)}</div>`;
        s.set_logs.forEach((sl) => {
          const cls = sl.actual_reps >= (sl.expected_reps || 0) ? "forge-delta-up" : "forge-delta-down";
          rows +=
            `<div class="forge-history-set"><span>${esc(t("history_set", { name: exName(sl.exercise_name), n: sl.set_index + 1 }))}</span>` +
            `<span class="${cls}">${esc(t("history_reps", {
              actual: sl.actual_reps ?? "–", expected: sl.expected_reps ?? "–",
              unit: sl.is_timed ? t("unit_s") : t("unit_reps"),
            }))}</span></div>`;
        });
        card.innerHTML = rows;
        wrap.appendChild(card);
        if (s.uuid === savedUuid) flashJustSaved(card);
      });
    } catch (e) {
      notify(t("err_load_history"));
    } finally {
      showLoader(false);
    }
  }

  // ── Progression chart ────────────────────────────────────────────────────--
  let progressPoints = [];
  // Band exercises chart their load in band steps named after the user's bands (#55).
  let chartLoadUnit = null;
  let chartBandLabels = null;
  let chartPeriod = "day";
  let chartMetric = "total_volume";
  let chartExercise = "";
  let chartMuscle = "";
  let decileCutoffs = null; // {10: v, ...} for the selected exercise, or null
  let exerciseFilterReady = false;
  let chartMuscleFilterReady = false;

  async function loadProgress() {
    const savedUuid = takeJustSaved("chart");
    try {
      const params = [];
      if (chartExercise) params.push(`exercise=${encodeURIComponent(chartExercise)}`);
      if (chartMuscle) params.push(`muscle=${encodeURIComponent(chartMuscle)}`);
      const qs = params.length ? `?${params.join("&")}` : "";
      const data = await api("progress/" + qs);
      progressPoints = data.points || [];
      chartLoadUnit = data.load_unit || null;
      chartBandLabels = data.band_labels || null;
      populateExerciseFilter(data.exercises || []);
      populateChartMuscleFilter(data.muscles || []);
    } catch (e) {
      progressPoints = [];
    }
    // Decile reference lines only when a specific exercise with norms is chosen.
    decileCutoffs = null;
    if (chartExercise) {
      try {
        const norms = await api(`norms/?exercise=${encodeURIComponent(chartExercise)}`);
        if (norms.has_data) decileCutoffs = norms.cutoffs;
      } catch (e) { /* no norms for this move */ }
    }
    drawChart();
    if (savedUuid) flashSavedPoint(savedUuid);
  }

  // The chart is bucketed by period: mark the dot whose bucket holds the session.
  function flashSavedPoint(uuid) {
    const point = progressPoints.find((p) => p.session === uuid);
    if (!point) return; // filtered out of the chart
    const key = periodKey(point.date, chartPeriod);
    const dot = $$("#forge-chart .forge-chart-dot").find((d) => d.dataset.key === key);
    flashJustSaved(dot);
  }

  function populateExerciseFilter(names) {
    if (exerciseFilterReady) return; // populate once; preserve selection
    const sel = $("#forge-chart-exercise");
    if (!sel) return;
    names.forEach((n) => {
      const o = document.createElement("option");
      o.value = n; o.textContent = exName(n);
      sel.appendChild(o);
    });
    sel.addEventListener("change", () => {
      chartExercise = sel.value;
      loadProgress();
    });
    exerciseFilterReady = true;
  }

  function populateChartMuscleFilter(muscles) {
    if (chartMuscleFilterReady) return; // populate once; preserve selection
    const sel = $("#forge-chart-muscle");
    if (!sel || !muscles.length) return;
    muscles.forEach((m) => {
      const o = document.createElement("option");
      o.value = m.key; o.textContent = muscleName(m.key, m.name);
      sel.appendChild(o);
    });
    sel.addEventListener("change", () => {
      chartMuscle = sel.value;
      loadProgress();
    });
    chartMuscleFilterReady = true;
  }

  // Bucket key for a date string at the chosen granularity.
  function periodKey(iso, period) {
    const d = new Date(iso);
    if (period === "month") {
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    }
    if (period === "week") {
      // ISO-ish week: year + week number.
      const onejan = new Date(d.getFullYear(), 0, 1);
      const week = Math.ceil(((d - onejan) / 86400000 + onejan.getDay() + 1) / 7);
      return `${d.getFullYear()}-W${String(week).padStart(2, "0")}`;
    }
    return iso.slice(0, 10); // day
  }

  // A bucket key ("2026-10-21", "2026-W43", "2026-10") in the page language.
  function periodLabel(key, short) {
    if (/W\d+$/.test(key)) return t("week_label", { n: Number(key.split("W")[1]) });
    if (/^\d{4}-\d{2}$/.test(key)) {
      return fmtDate(`${key}-01`, short ? { month: "short" } : { month: "long", year: "numeric" });
    }
    return fmtDate(key, short ? { month: "numeric", day: "numeric" } : undefined);
  }

  function aggregate() {
    const buckets = new Map();
    progressPoints.forEach((p) => {
      const k = periodKey(p.date, chartPeriod);
      const cur = buckets.get(k) || 0;
      // Volume/reps sum within a period; best_amrap and top_load take the max.
      buckets.set(k, chartMetric === "best_amrap" || chartMetric === "top_load"
        ? Math.max(cur, p[chartMetric] || 0)
        : cur + (p[chartMetric] || 0));
    });
    return Array.from(buckets.entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }

  function drawChart() {
    const host = $("#forge-chart");
    const series = aggregate();
    if (series.length === 0) {
      host.innerHTML = `<p class="forge-help">${esc(t("chart_empty"))}</p>`;
      return;
    }
    const W = 640, H = 240, padL = 44, padR = 16, padT = 16, padB = 36;
    const vals = series.map((s) => s[1]);
    const n = series.length;

    // Decile reference lines: only when a specific exercise (with norms) is
    // charted on the AMRAP metric. Show the cutoff just below the lowest value,
    // the one just above the highest, and every cutoff in between.
    const legend = $("#forge-chart-legend");
    let deciles = [];
    if (decileCutoffs && chartMetric === "best_amrap") {
      const cuts = Object.entries(decileCutoffs)
        .map(([d, v]) => ({ d: +d, v: +v })).sort((a, b) => a.v - b.v);
      const lo = Math.min(...vals), hi = Math.max(...vals);
      const below = cuts.filter((c) => c.v <= lo).slice(-1);
      const between = cuts.filter((c) => c.v > lo && c.v < hi);
      const above = cuts.filter((c) => c.v >= hi).slice(0, 1);
      deciles = [...below, ...between, ...above];
    }
    if (legend) {
      legend.hidden = deciles.length === 0;
      if (deciles.length) legend.textContent = t("chart_deciles", { name: exName(chartExercise) });
    }

    const decileMax = deciles.length ? Math.max(...deciles.map((c) => c.v)) : 0;
    const maxV = Math.max(...vals, decileMax, 1);
    const xFor = (i) => padL + (n === 1 ? (W - padL - padR) / 2 : (i * (W - padL - padR)) / (n - 1));
    const yFor = (v) => H - padB - (v / maxV) * (H - padT - padB);

    // A band load axis steps one band at a time, labelled with band names.
    const bandAxis = chartMetric === "top_load" && chartLoadUnit === "band";
    const valueText = (v) => (bandAxis ? bandName(v, chartBandLabels) : fmtNum(v));
    const gridFractions = bandAxis
      ? Array.from({ length: Math.round(maxV) + 1 }, (_, i) => 1 - i / Math.max(1, Math.round(maxV)))
      : [0, 0.25, 0.5, 0.75, 1];
    const gridLines = gridFractions.map((f) => {
      const y = padT + f * (H - padT - padB);
      const label = bandAxis ? valueText(Math.round(maxV * (1 - f))) : Math.round(maxV * (1 - f));
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" class="forge-chart-grid"/>` +
        `<text x="${padL - 8}" y="${y + 4}" class="forge-chart-axis" text-anchor="end">${esc(String(label))}</text>`;
    }).join("");

    const decileLines = deciles.map((c) => {
      const y = yFor(c.v);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" class="forge-chart-decile"/>` +
        `<text x="${W - padR}" y="${y - 3}" class="forge-chart-decile-label" text-anchor="end">${esc(t("decile_short", { d: c.d }))}</text>`;
    }).join("");

    const linePts = series.map((s, i) => `${xFor(i)},${yFor(s[1])}`).join(" ");
    const area = `M ${padL},${H - padB} L ` + series.map((s, i) => `${xFor(i)},${yFor(s[1])}`).join(" L ") +
      ` L ${xFor(n - 1)},${H - padB} Z`;
    const dots = series.map((s, i) =>
      `<circle cx="${xFor(i)}" cy="${yFor(s[1])}" r="3.5" class="forge-chart-dot" data-key="${esc(s[0])}"><title>${esc(periodLabel(s[0]))}: ${esc(valueText(s[1]))}</title></circle>`
    ).join("");
    // X labels: show a handful to avoid crowding.
    const step = Math.ceil(n / 6);
    const xLabels = series.map((s, i) =>
      i % step === 0 || i === n - 1
        ? `<text x="${xFor(i)}" y="${H - 12}" class="forge-chart-axis" text-anchor="middle">${esc(periodLabel(s[0], true))}</text>`
        : ""
    ).join("");

    host.innerHTML =
      `<svg viewBox="0 0 ${W} ${H}" class="forge-chart-svg" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(t("chart_aria"))}">` +
      gridLines +
      decileLines +
      `<path d="${area}" class="forge-chart-area"/>` +
      `<polyline points="${linePts}" class="forge-chart-line"/>` +
      dots + xLabels +
      `</svg>`;
  }

  $$(".forge-period").forEach((b) =>
    b.addEventListener("click", () => {
      chartPeriod = b.dataset.period;
      $$(".forge-period").forEach((x) => x.classList.toggle("is-active", x === b));
      drawChart();
    })
  );
  const metricSel = $("#forge-chart-metric");
  if (metricSel) metricSel.addEventListener("change", () => { chartMetric = metricSel.value; drawChart(); });

  // Rest-ping sound picker.
  const chimeSel = $("#forge-chime-select");
  if (chimeSel) {
    chimeSel.value = getChime();
    chimeSel.addEventListener("change", () => { setChime(chimeSel.value); playChime(chimeSel.value); });
  }

  // ── Earphones mode — hands-free, voice-guided Today session ─────────────────
  // Speaks each set (exercise, target, rest) via the Web Speech API and listens
  // for the user's reps / "start"-"stop" / "skip" / "exit". Pure client layer
  // over the existing Today data + the existing sessions/<uuid>/log/ endpoint.
  // Recognition is Chromium-only; everything degrades to on-screen buttons.
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const SPEECH_LANG = IS_ES ? "es-MX" : "en-US";
  function voiceSupported() {
    return !!(window.speechSynthesis && SR);
  }

  // Voice INPUT (microphone) is opt-in and OFF by default: the browser's speech
  // recognition plays a "ding" earcon every time it starts listening, and it
  // restarts on each silence timeout (rest, between reps) — a constant beep on
  // earphones. Off → spoken guidance still plays, the user taps to log.
  function voiceInputEnabled() { return localStorage.getItem("forge-voice-input") === "on"; }
  function setVoiceInputEnabled(on) { localStorage.setItem("forge-voice-input", on ? "on" : "off"); }
  // Phrase prompts for the active mode: spoken commands vs. on-screen buttons.
  function micCue(sayPhrase, tapPhrase) { return voiceInputEnabled() ? sayPhrase : tapPhrase; }

  const voice = {
    active: false,
    steps: [],       // flattened, ordered set descriptors for the session
    idx: 0,
    collected: {},   // set uuid -> { actual_reps, actual_load }
    state: "idle",   // ready_timed | timing | awaiting_reps | resting | done
    recog: null,
    wantListen: false,
    swId: null,      // count-up stopwatch (timed holds)
    restId: null,    // rest countdown
    elapsed: 0,
    lastAnnounce: "",
    ttsVoice: null,
  };

  // Spoken numbers (recognition mostly returns digits; this catches the rest).
  // Spanish keys are accent-folded, see foldText().
  const NUM_WORDS = {
    zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
    eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13,
    fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
    nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60,
    seventy: 70, eighty: 80, ninety: 90,
  };
  // Spanish only on a Spanish page: "once" is 11 in Spanish, not in English.
  // No "un"/"una" — they are articles far more often than counts.
  if (IS_ES) Object.assign(NUM_WORDS, {
    cero: 0, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7,
    ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15,
    dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19, veinte: 20,
    veintiuno: 21, veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25,
    veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29,
    treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
  });
  // Voice commands, English words always understood; Spanish added when the
  // page is in Spanish (folded, no accents).
  const VOICE_WORDS = {
    exit: "exit|quit|cancel|close|abort" + (IS_ES ? "|salir|sal|terminar|cerrar|cancelar" : ""),
    repeat: "repeat|again|pardon" + (IS_ES ? "|repite|repetir|otra vez" : ""),
    start: "start|begin|go|ready|now" + (IS_ES ? "|empieza|empezar|inicia|iniciar|comienza|ya|listo|lista|vamos" : ""),
    // Not "para"/"ya": everyday words that would end a hold mid-sentence.
    stop: "stop|done|finished|finish|end" + (IS_ES ? "|alto|parar|detente|listo|lista|termine" : ""),
    none: "none|nothing|skip" + (IS_ES ? "|ninguna|ninguno|nada|salta|saltar|omitir" : ""),
    skiprest: "skip|next|ready|continue|go|done" + (IS_ES ? "|salta|saltar|siguiente|listo|lista|sigue|seguir|vamos|ya" : ""),
  };
  const voiceRe = (key) => new RegExp(`\\b(${VOICE_WORDS[key]})\\b`);
  function wordsToNumber(text) {
    const tokens = foldText(text).replace(/[-,]/g, " ").split(/\s+/);
    let total = null;
    for (const tok of tokens) {
      if (Object.prototype.hasOwnProperty.call(NUM_WORDS, tok)) {
        total = (total || 0) + NUM_WORDS[tok];
      }
    }
    return total;
  }
  function parseReps(alts) {
    for (const a of alts) {
      const m = String(a).match(/\d+/);
      if (m) { const n = parseInt(m[0], 10); if (n >= 0 && n <= 999) return n; }
      const w = wordsToNumber(a);
      if (w != null) return w;
    }
    return null;
  }

  // ── DOM helpers ──
  const vEl = (name) => $("#forge-voice-" + name);
  const setProgress = (t) => { vEl("progress").textContent = t; };
  const setExercise = (t) => { vEl("exercise").textContent = t; };
  const setTarget = (t) => { vEl("target").textContent = t || ""; };
  const setInstruction = (t) => { vEl("instruction").textContent = t || ""; };
  const showMic = (on) => { vEl("mic").hidden = !on; };
  function showTimer(on) { vEl("timer").hidden = !on; }
  function updateTimer(sec) {
    const m = Math.floor(sec / 60), s = sec % 60;
    vEl("timer").textContent = `${m}:${String(s).padStart(2, "0")}`;
  }
  function setControls(buttons) {
    vEl("controls").innerHTML = buttons
      .map((b) =>
        `<button type="button" class="btn-cauldron ` +
        `${b.act === "exit" || b.act === "skipset" || b.act === "skiprest" ? "btn-cauldron--ghost" : "btn-cauldron--primary"} ` +
        `forge-voice-cmd" data-act="${b.act}">${esc(b.label)}</button>`)
      .join("");
  }
  function setRepsControls() {
    vEl("controls").innerHTML =
      `<div class="forge-voice-reps">` +
      `<input type="number" min="0" id="forge-voice-reps-input" class="forge-trial-input" placeholder="${esc(t("unit_reps"))}" inputmode="numeric">` +
      `<button type="button" class="btn-cauldron btn-cauldron--primary forge-voice-cmd" data-act="logreps">${esc(t("v_log"))}</button>` +
      `</div>` +
      `<button type="button" class="btn-cauldron btn-cauldron--ghost forge-voice-cmd" data-act="skipset">${esc(t("v_skip"))}</button>` +
      `<button type="button" class="btn-cauldron btn-cauldron--ghost forge-voice-cmd" data-act="exit">${esc(t("v_exit"))}</button>`;
  }

  // ── Speech (TTS) ──
  function pickVoice() {
    if (!window.speechSynthesis) return;
    const choose = () => {
      const vs = window.speechSynthesis.getVoices();
      voice.ttsVoice = IS_ES
        ? vs.find((v) => /es[-_]MX/i.test(v.lang)) || vs.find((v) => /es[-_]US/i.test(v.lang)) ||
          vs.find((v) => /^es/i.test(v.lang)) || null
        : vs.find((v) => /en[-_]US/i.test(v.lang)) || vs.find((v) => /^en/i.test(v.lang)) || null;
    };
    choose();
    if (!voice.ttsVoice) window.speechSynthesis.onvoiceschanged = choose;
  }
  // Spoken "3… 2… 1" cue for the final seconds of a rest or a targeted hold
  // (earphones mode only). speak() cancels the mic while talking, so re-arm
  // listening afterwards or the user could no longer say "stop"/"skip" in the
  // last few seconds. Cues are driven by the rest/hold intervals, so clearing
  // those intervals (skip, stop, exit) automatically cancels pending cues.
  const COUNTDOWN_WORDS = { 3: t("v_count_3"), 2: t("v_count_2"), 1: t("v_count_1") };
  function speakCountdown(n) {
    const word = COUNTDOWN_WORDS[n];
    if (!word) return;
    speak(word).then(() => { if (voice.active) startListening(); });
  }

  function speak(text) {
    return new Promise((resolve) => {
      if (!window.speechSynthesis) return resolve();
      stopListening(); // don't let the mic hear our own voice
      try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = SPEECH_LANG;
        u.rate = 1.0;
        if (voice.ttsVoice) u.voice = voice.ttsVoice;
        u.onend = resolve;
        u.onerror = resolve;
        window.speechSynthesis.speak(u);
      } catch (e) { resolve(); }
    });
  }

  // ── Speech recognition (STT) ──
  function startListening() {
    if (!SR || !voice.active) return;
    // Mic off → never arm recognition, so the browser never beeps.
    if (!voiceInputEnabled()) { voice.wantListen = false; showMic(false); return; }
    voice.wantListen = true;
    if (voice.recog) return;
    const r = new SR();
    r.lang = SPEECH_LANG;
    r.continuous = true;
    r.interimResults = false;
    r.maxAlternatives = 4;
    r.onresult = (ev) => {
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        if (res.isFinal) handleHeard(Array.from(res).map((a) => a.transcript));
      }
    };
    r.onerror = (ev) => {
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
        voice.wantListen = false;
        micDenied();
      }
    };
    r.onend = () => {
      voice.recog = null;
      if (voice.active && voice.wantListen) setTimeout(startListening, 250);
    };
    try { r.start(); voice.recog = r; showMic(true); }
    catch (e) { /* start() throws if already running — ignore */ }
  }
  function stopListening() {
    voice.wantListen = false;
    showMic(false);
    if (voice.recog) {
      try { voice.recog.onend = null; voice.recog.stop(); } catch (e) { /* noop */ }
      voice.recog = null;
    }
  }
  function micDenied() {
    showMic(false);
    setInstruction(t("v_mic_blocked"));
    notify(t("v_mic_denied"));
  }

  // ── Command routing ──
  function handleHeard(alts) {
    const primary = (alts[0] || "").trim();
    vEl("heard").textContent = primary ? t("quoted", { text: primary }) : "";
    const heard = foldText(alts.join(" • "));

    if (voiceRe("exit").test(heard)) return command("exit");
    if (voiceRe("repeat").test(heard)) return command("repeat");

    switch (voice.state) {
      case "ready_timed":
        if (voiceRe("start").test(heard)) return command("start");
        break;
      case "timing":
        if (voiceRe("stop").test(heard)) return command("stop");
        break;
      case "awaiting_reps": {
        const n = parseReps(alts);
        if (n != null) return command("reps", n);
        if (voiceRe("none").test(heard)) return command("skipset");
        break;
      }
      case "resting":
        if (voiceRe("skiprest").test(heard)) return command("skiprest");
        break;
    }
  }
  function command(act, arg) {
    switch (act) {
      case "exit": return exitVoice();
      case "repeat": return reAnnounce();
      case "start": if (voice.state === "ready_timed") beginHold(); return;
      case "stop": if (voice.state === "timing") endHold(); return;
      case "reps": if (voice.state === "awaiting_reps") recordReps(arg); return;
      case "logreps": {
        const el = $("#forge-voice-reps-input");
        const v = el ? parseInt(el.value, 10) : NaN;
        if (!isNaN(v) && voice.state === "awaiting_reps") recordReps(v);
        return;
      }
      case "skipset":
        if (voice.state === "awaiting_reps" || voice.state === "ready_timed") afterSet();
        return;
      case "skiprest": if (voice.state === "resting") skipRest(); return;
    }
  }

  // ── Flow ──
  function buildSteps(session) {
    const logs = session.set_logs || [];
    const totals = {};
    logs.forEach((s) => { totals[s.exercise_name] = (totals[s.exercise_name] || 0) + 1; });
    const seen = {};
    return logs.map((s) => {
      seen[s.exercise_name] = (seen[s.exercise_name] || 0) + 1;
      return {
        uuid: s.uuid,
        exerciseName: s.exercise_name,
        isTimed: !!s.is_timed,
        isAmrap: !!s.is_amrap,
        targetReps: s.expected_reps,
        expectedLoad: s.expected_load,
        loadUnit: s.load_unit,
        bandLabels: s.band_labels,
        loadRecipe: s.expected_load_recipe || null,
        restSeconds: s.rest_seconds || 0,
        cues: s.cues || "",
        setNumber: seen[s.exercise_name],
        totalSets: totals[s.exercise_name],
      };
    });
  }

  async function announceStep(i) {
    if (!voice.active) return; // a late .then() after exit must not revive the UI
    voice.idx = i;
    if (i >= voice.steps.length) return finishVoice();
    const s = voice.steps[i];
    voice.state = s.isTimed ? "ready_timed" : "awaiting_reps";
    const name = exName(s.exerciseName);
    const setOf = t("v_set_of", { n: s.setNumber, total: s.totalSets });
    setProgress(`${setOf}${s.isAmrap && !s.isTimed ? " · AMRAP" : ""}`);
    setExercise(name);
    // Hands-free: the weight is useless without its unit, and a short recipe
    // saves walking back to the screen to see which plates to grab.
    const loadStr = s.expectedLoad != null ? ` ${t("v_at", { load: fmtLoad(s.expectedLoad, s.loadUnit, s.bandLabels) })}` : "";
    const recipeStr = s.loadRecipe ? ` — ${fmtRecipe(s.loadRecipe, s.loadUnit)}` : "";
    setTarget(
      s.isTimed
        ? (s.isAmrap ? t("v_hold_max") : t("v_target_hold", { n: s.targetReps }))
        : s.isAmrap
        ? t("v_amrap_target", { n: s.targetReps })
        : `${t("target_n", { n: s.targetReps, unit: t("unit_reps") })}${loadStr}`
    );

    const startHint = micCue(t("v_say_start"), t("v_tap_start"));
    const repsHint = micCue(t("v_say_reps"), t("v_tap_reps"));
    let say = `${name}. ${setOf}. `;
    if (s.isTimed) {
      say += s.isAmrap
        ? `${t("v_hold_max")}. ${startHint}`
        : `${t("v_target_hold_say", { n: s.targetReps })} ${startHint}`;
    } else if (s.isAmrap) {
      say += `${t("v_amrap_say")}${loadStr}${recipeStr}. ${repsHint}`;
    } else {
      say += `${t("v_target_reps_say", { n: s.targetReps })}${loadStr}${recipeStr}. ${repsHint}`;
    }
    const cues = exCues(s.exerciseName, s.cues);
    if (s.setNumber === 1 && cues) say += ` ${cues}`;
    voice.lastAnnounce = say;

    if (s.isTimed) {
      setInstruction(micCue(t("v_i_say_start"), t("v_i_tap_start")));
      setControls([
        { label: t("sw_start"), act: "start" },
        { label: t("v_skip"), act: "skipset" },
        { label: t("v_exit"), act: "exit" },
      ]);
    } else {
      setInstruction(micCue(t("v_i_say_reps"), t("v_i_tap_reps")));
      setRepsControls();
    }
    await speak(say);
    startListening();
  }

  function reAnnounce() {
    const txt =
      voice.state === "resting" ? t("v_still_resting")
      : voice.state === "timing" ? tn("v_holding_so_far", voice.elapsed)
      : voice.lastAnnounce;
    if (txt) speak(txt).then(startListening);
  }

  // Re-label the current step's on-screen instruction for the active input mode
  // (used when the user flips the Voice input toggle mid-session).
  function refreshVoiceInstruction() {
    switch (voice.state) {
      case "ready_timed":   setInstruction(micCue(t("v_i_say_start"), t("v_i_tap_start"))); break;
      case "timing":        setInstruction(micCue(t("v_i_say_stop"), t("v_i_tap_stop"))); break;
      case "awaiting_reps": setInstruction(micCue(t("v_i_say_reps"), t("v_i_tap_reps"))); break;
      case "resting":       setInstruction(micCue(t("v_i_say_skip"), t("v_i_tap_skip"))); break;
    }
  }

  function beginHold() {
    voice.state = "timing";
    voice.elapsed = 0;
    showTimer(true); updateTimer(0);
    setInstruction(micCue(t("v_i_say_stop"), t("v_i_tap_stop")));
    setControls([{ label: t("v_stop_btn"), act: "stop" }, { label: t("v_exit"), act: "exit" }]);
    // Spoken 3-2-1 cue as a targeted hold nears its target duration. Cue only —
    // the hold does not auto-stop; the user still says "stop". No countdown for
    // AMRAP ("as long as you can") holds or targets shorter than 3s.
    const step = voice.steps[voice.idx];
    const holdTarget = (step && !step.isAmrap && step.targetReps >= 3) ? step.targetReps : 0;
    voice.swId = setInterval(() => {
      voice.elapsed++;
      updateTimer(voice.elapsed);
      if (holdTarget) {
        const left = holdTarget - voice.elapsed;
        if (left >= 1 && left <= 3) speakCountdown(left);
      }
    }, 1000);
    speak(t("v_go")).then(startListening);
  }
  function endHold() {
    if (voice.state !== "timing") return; // ignore a duplicate "stop"
    voice.state = "busy";                 // block re-entry during the spoken ack
    if (voice.swId) { clearInterval(voice.swId); voice.swId = null; }
    showTimer(false);
    const secs = voice.elapsed;
    recordValue(secs);
    speak(tn("v_recorded_secs", secs)).then(afterSet);
  }

  function recordReps(n) {
    if (voice.state !== "awaiting_reps") return; // ignore a duplicate number
    voice.state = "busy";                        // block re-entry during the ack
    recordValue(n);
    speak(tn("v_logged_reps", n)).then(afterSet);
  }
  function recordValue(v) {
    const step = voice.steps[voice.idx];
    voice.collected[step.uuid] = { actual_reps: v, actual_load: step.expectedLoad };
    // Mirror into the Today input so a manual Save still works if they exit.
    const inp = $(`.forge-actual[data-uuid="${step.uuid}"]`);
    if (inp) {
      inp.value = v;
      // Keep the worked-muscle map in sync when reps arrive via earphones mode.
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  function afterSet() {
    if (!voice.active) return;
    const nextI = voice.idx + 1;
    if (nextI >= voice.steps.length) return finishVoice();
    const rest = voice.steps[voice.idx].restSeconds || 0;
    if (rest > 0) beginRest(rest, nextI);
    else announceStep(nextI);
  }
  // Spoken preview of the upcoming set, appended to the rest-start announcement
  // so earphones users know what's next without looking. Mirrors announceStep's
  // phrasing (load shown as "at N", matching announceStep — no unit). (#16)
  function nextExercisePhrase(step) {
    if (!step) return "";
    const load = step.expectedLoad != null ? ` ${t("v_at", { load: step.expectedLoad })}` : "";
    let detail;
    if (step.isTimed) {
      detail = step.isAmrap ? t("v_next_hold_max") : t("v_next_hold", { n: step.targetReps });
    } else if (step.isAmrap) {
      detail = t("v_next_amrap");
    } else {
      detail = `${t("v_next_target", { n: step.targetReps })}${load}`;
    }
    return t("v_next", { name: exName(step.exerciseName), detail });
  }
  function beginRest(total, nextI) {
    voice.state = "resting";
    let remaining = total;
    setProgress(t("v_recover"));
    setExercise(t("v_rest"));
    setTarget("");
    showTimer(true); updateTimer(remaining);
    setInstruction(micCue(t("v_rest_say_skip", { rest: fmtRest(total) }), t("v_rest_tap_skip", { rest: fmtRest(total) })));
    setControls([{ label: t("v_skip_rest"), act: "skiprest" }, { label: t("v_exit"), act: "exit" }]);
    voice.restId = setInterval(() => {
      remaining--;
      if (remaining <= 0) {
        clearInterval(voice.restId); voice.restId = null;
        showTimer(false);
        playChime(getChime());
        speak(t("v_rest_over")).then(() => announceStep(nextI));
        return;
      }
      // Spoken 3-2-1 heads-up before rest ends. Skip rests shorter than 3s
      // (no room for a full countdown); the chime + "Rest over." still play at 0.
      if (total >= 3 && remaining <= 3) speakCountdown(remaining);
      updateTimer(remaining);
    }, 1000);
    const nextPhrase = nextExercisePhrase(voice.steps[nextI]);
    const restLine = nextPhrase ? `${tn("v_rest_for", total)} ${nextPhrase}` : tn("v_rest_for", total);
    speak(restLine).then(startListening);
  }
  function skipRest() {
    if (voice.restId) { clearInterval(voice.restId); voice.restId = null; }
    showTimer(false);
    announceStep(voice.idx + 1);
  }

  async function finishVoice() {
    if (voice.state === "done") return; // guard against a double-advance double-POST
    voice.state = "done";
    stopListening();
    showTimer(false);
    setProgress(t("v_done"));
    setExercise(t("v_complete"));
    setTarget("");
    setControls([]);
    vEl("heard").textContent = "";
    const sets = voice.collected;
    if (!Object.keys(sets).length) {
      setInstruction(t("v_no_sets"));
      await speak(t("v_no_sets_say"));
      return closeVoice();
    }
    setInstruction(t("v_saving"));
    await speak(t("v_complete_say"));
    try {
      const res = await api(`sessions/${currentSession.uuid}/log/`, { method: "POST", body: { sets } });
      closeVoice();
      $("#forge-log-session").hidden = true;
      $("#forge-earphones").hidden = true;
      await showSessionReport(res, { goToProgress: true });
    } catch (e) {
      notify(t("err_save_session"));
      setInstruction(t("v_save_failed"));
      closeVoice();
    }
  }

  function exitVoice() {
    if (window.speechSynthesis) { try { window.speechSynthesis.cancel(); } catch (e) {} }
    speak(t("v_exiting"));
    closeVoice();
    notify(t("v_closed"));
  }
  function closeVoice() {
    voice.active = false;
    stopListening();
    if (voice.swId) { clearInterval(voice.swId); voice.swId = null; }
    if (voice.restId) { clearInterval(voice.restId); voice.restId = null; }
    if (window.speechSynthesis) { try { window.speechSynthesis.cancel(); } catch (e) {} }
    $("#forge-voice").hidden = true;
    document.body.classList.remove("forge-overlay-open");
  }

  async function startVoice() {
    if (!voiceSupported()) { notify(t("v_unsupported")); return; }
    if (!currentSession) { notify(t("v_open_day")); return; }
    // Starting a guided workout is a commitment to doing it, so persist the plan
    // now rather than mid-set: the steps then key off real set uuids and never
    // have to be re-keyed underneath a running session.
    try {
      await ensureSession();
    } catch (e) {
      notify(t("err_session_start"));
      return;
    }
    const allSteps = buildSteps(currentSession);
    if (!allSteps.length) { notify(t("v_nothing_today")); return; }
    // Build a map of already-filled set UUIDs directly from DOM inputs, via the
    // shared collector so manual entry and earphones mode agree on the shape
    // (one value per set — "reps per side" for per-side movements).
    const preCollected = collectActualInputs($$(".forge-actual"));
    const steps = allSteps.filter((s) => !(s.uuid in preCollected));
    if (!steps.length) { notify(t("v_all_filled")); return; }
    voice.steps = steps; voice.idx = 0; voice.collected = preCollected; voice.active = true;
    pickVoice();
    try { audioCtx().resume(); } catch (e) { /* gesture unlock */ }
    setProgress(`🎧 ${t("v_mode")}`);
    setExercise(t("v_getting_ready"));
    setTarget(""); setInstruction(""); setControls([]);
    vEl("heard").textContent = "";
    $("#forge-voice").hidden = false;
    document.body.classList.add("forge-overlay-open");
    await speak(t("v_on"));
    announceStep(0);
  }

  const earBtn = $("#forge-earphones");
  if (earBtn) earBtn.addEventListener("click", startVoice);
  // Discreet corner mic button: reflects + flips the voice-input preference.
  const micToggle = $("#forge-voice-mictoggle");
  function syncMicToggle() {
    if (!micToggle) return;
    const on = voiceInputEnabled();
    micToggle.classList.toggle("is-muted", !on);
    micToggle.setAttribute("aria-pressed", on ? "true" : "false");
    const msg = on ? t("v_input_on") : t("v_input_off");
    micToggle.title = msg;
    micToggle.setAttribute("aria-label", msg);
  }
  if (micToggle) {
    syncMicToggle();
    micToggle.addEventListener("click", () => {
      const on = !voiceInputEnabled();
      setVoiceInputEnabled(on);
      syncMicToggle();
      if (!voice.active) return;
      // Apply immediately to the in-progress session.
      if (on) {
        if (["ready_timed", "timing", "awaiting_reps", "resting"].indexOf(voice.state) !== -1) startListening();
      } else {
        stopListening();
      }
      refreshVoiceInstruction();
    });
  }
  const exitBtn = $("#forge-voice-exit");
  if (exitBtn) exitBtn.addEventListener("click", () => command("exit"));
  const voiceControls = $("#forge-voice-controls");
  if (voiceControls) {
    voiceControls.addEventListener("click", (e) => {
      const b = e.target.closest(".forge-voice-cmd");
      if (b) command(b.dataset.act);
    });
    // Enter in the reps fallback input logs the value.
    voiceControls.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target.id === "forge-voice-reps-input") {
        e.preventDefault(); command("logreps");
      }
    });
  }

  // ── Init ─────────────────────────────────────────────────────────────────--
  const initialTab = window.FORGE_INITIAL_TAB || "equipment";
  // The server already rendered this section active; stamp the entry so
  // back/forward has state to return to.
  writeHistory(initialTab, true);
  loadEquipment();
  if (initialTab !== "equipment") switchTab(initialTab, false);
})();
