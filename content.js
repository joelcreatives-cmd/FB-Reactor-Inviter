/* FB Page Reactor Inviter — content script
 * Injects a floating control panel on Facebook and bulk-clicks the native
 * "Invite" buttons inside an open "People who reacted" dialog.
 *
 * It only ever clicks buttons that Facebook itself renders as actionable
 * (aria-label="Invite", not aria-disabled). It never touches "Invited" or
 * "Following" rows. All pacing is randomized and capped to stay human-like.
 */
(() => {
  "use strict";

  // Guard against double injection (SPA navigations, multiple loads)
  if (window.__fbReactorInviterLoaded) return;
  window.__fbReactorInviterLoaded = true;

  // ----- Defaults & state ----------------------------------------------------
  const DEFAULTS = {
    minDelay: 1,        // seconds between invites (low end)
    maxDelay: 3,        // seconds between invites (high end)
    sessionCap: 100,    // stop after this many invites in one run
    dailyCap: 1000,     // stop once this many invites have been sent today
    breakEvery: 30,     // take a longer pause after this many invites (0 = off)
    breakMin: 10,       // long-break low end (seconds)
    breakMax: 20        // long-break high end (seconds)
  };

  const state = {
    running: false,
    stopRequested: false,
    invited: 0,            // invites we clicked this session
    skipped: 0,            // already-invited + already-following (cumulative, unique)
    skippedInvited: 0,     // of skipped: already had a pending invite
    skippedFollowing: 0,   // of skipped: already follow / like the Page
    scanned: 0,            // unique reactors processed
    settings: { ...DEFAULTS }
  };

  // ----- Small helpers -------------------------------------------------------
  const rand = (min, max) => Math.random() * (max - min) + min;
  const todayKey = () => new Date().toISOString().slice(0, 10); // YYYY-MM-DD

  // Cancellable sleep. We deliberately do NOT use a Web Worker for timing:
  // Facebook's Content-Security-Policy blocks blob workers (worker-src), so it
  // would only log errors. Instead we rely on setTimeout plus the audio
  // keep-alive below — marking the tab "audible" exempts it from Chrome's
  // background-tab throttling, keeping the loop running when you switch tabs.
  let timerSeq = 0;
  const pendingTimers = new Map();
  function bgSleep(ms) {
    return new Promise((resolve) => {
      const id = ++timerSeq;
      const t = setTimeout(() => { pendingTimers.delete(id); resolve(); }, ms);
      pendingTimers.set(id, () => { clearTimeout(t); resolve(); });
    });
  }

  // Resolve every outstanding wait immediately so Stop doesn't sit through a
  // long break before the loop notices the stop flag.
  function cancelAllTimers() {
    for (const [, cancel] of pendingTimers) cancel();
    pendingTimers.clear();
  }

  // Keep-alive: a near-silent Web Audio loop marks the tab "audible", which
  // exempts it from Chrome's background throttling so the loop keeps full speed
  // when you switch tabs. This is CSP-safe (no script is loaded) and works even
  // if the timing worker above is blocked. It needs a user gesture to start,
  // which we have (the Start button click). Stopped when the run ends.
  let audioCtx = null;
  function startKeepAlive() {
    try {
      if (audioCtx) return;
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioCtx = new Ctx();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      gain.gain.value = 0.0001; // inaudible, but non-zero so the tab counts as audible
      osc.frequency.value = 1;
      osc.connect(gain).connect(audioCtx.destination);
      osc.start();
      audioCtx._osc = osc;
      if (audioCtx.state === "suspended") audioCtx.resume();
    } catch (e) { audioCtx = null; }
  }
  function stopKeepAlive() {
    try {
      if (!audioCtx) return;
      if (audioCtx._osc) { try { audioCtx._osc.stop(); } catch (e) {} }
      audioCtx.close();
    } catch (e) {}
    audioCtx = null;
  }

  function getDailyCount(cb) {
    chrome.storage.local.get(["dailyCount"], (res) => {
      const rec = res.dailyCount;
      if (!rec || rec.date !== todayKey()) cb(0);
      else cb(rec.count || 0);
    });
  }
  function bumpDailyCount(cb) {
    chrome.storage.local.get(["dailyCount"], (res) => {
      const rec = res.dailyCount;
      const count = (rec && rec.date === todayKey() ? rec.count : 0) + 1;
      chrome.storage.local.set({ dailyCount: { date: todayKey(), count } }, () => cb(count));
    });
  }

  // ----- DOM targeting (the fragile part — kept in one place) ----------------
  // The reactions dialog is the [role=dialog] that actually contains reactor
  // action buttons. aria-label text is English here ("Invite"/"Invited"/
  // "Following"); change BTN_TEXT below if your Facebook is in another language.
  const BTN = { invite: "Invite", invited: "Invited", following: "Following" };

  function actionButtons(root, label) {
    // Exact match only — "Invited" must NOT match "Invite".
    return Array.from(root.querySelectorAll('[role="button"][aria-label]'))
      .filter((b) => (b.getAttribute("aria-label") || "").trim() === label);
  }

  function findReactionDialog() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
    // Pick the dialog that contains reactor action buttons.
    return dialogs.find((d) =>
      actionButtons(d, BTN.invite).length ||
      actionButtons(d, BTN.invited).length ||
      actionButtons(d, BTN.following).length
    ) || null;
  }

  function findScrollContainer(dialog) {
    const anchor =
      dialog.querySelector(`[role="button"][aria-label="${BTN.invite}"]`) ||
      dialog.querySelector(`[role="button"][aria-label="${BTN.invited}"]`) ||
      dialog.querySelector(`[role="button"][aria-label="${BTN.following}"]`);
    let el = anchor;
    while (el && el !== dialog) {
      const cs = getComputedStyle(el);
      if (/(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 5) return el;
      el = el.parentElement;
    }
    // Fallback: deepest scrollable descendant of the dialog.
    let best = null;
    dialog.querySelectorAll("*").forEach((n) => {
      const cs = getComputedStyle(n);
      if (/(auto|scroll)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 5) {
        if (!best || n.scrollHeight > best.scrollHeight) best = n;
      }
    });
    return best;
  }

  // Detect Facebook's "you're going too fast / temporarily blocked" notices.
  function detectBlock() {
    const re = /(temporarily blocked|going too fast|try again later|action blocked|you can't use this feature|we limit how often|you’re temporarily|you're temporarily)/i;
    const nodes = document.querySelectorAll('[role="dialog"], [role="alert"]');
    for (const n of nodes) {
      if (re.test(n.textContent || "")) return true;
    }
    return false;
  }

  // A stable per-person key from their profile link (so we count each reactor
  // once even though Facebook virtualizes the list — only ~10 rows exist in the
  // DOM at a time). Handles both /username and /profile.php?id=123 links.
  function reactorKey(linkEl) {
    try {
      const u = new URL(linkEl.href, location.origin);
      let key = u.pathname.replace(/\/$/, "");
      if (u.searchParams.has("id")) key += "?id=" + u.searchParams.get("id");
      return key || null;
    } catch (e) {
      return null;
    }
  }

  // Snapshot the reactor rows currently in the DOM: each row's action button,
  // its type (Invite/Invited/Following), disabled state, and stable key.
  function getReactors(dialog) {
    const sel = `[role="button"][aria-label="${BTN.invite}"],[role="button"][aria-label="${BTN.invited}"],[role="button"][aria-label="${BTN.following}"]`;
    const out = [];
    for (const b of dialog.querySelectorAll(sel)) {
      let el = b, link = null;
      for (let i = 0; i < 12 && el; i++) {
        el = el.parentElement;
        if (!el) break;
        const a = el.querySelector('a[href]');
        if (a) { link = a; break; }
      }
      out.push({
        key: link ? reactorKey(link) : null,
        type: (b.getAttribute("aria-label") || "").trim(),
        disabled: b.getAttribute("aria-disabled"),
        button: b
      });
    }
    return out;
  }

  // A signature of the rows currently in view — used to tell whether a scroll
  // actually changed the (virtualized) list, which scrollHeight alone can miss.
  function reactorsSig(reactors) {
    return reactors.map((r) => (r.key || "?") + ":" + r.type).join("|");
  }

  // ----- The main run loop ---------------------------------------------------
  async function run() {
    const dialog = findReactionDialog();
    if (!dialog) {
      log("⚠️ No reactor list found. On a post, click the reaction count to open the list, then press Start.", true);
      return finish("idle");
    }

    getDailyCount(async (startDaily) => {
      let dailySoFar = startDaily;
      if (dailySoFar >= state.settings.dailyCap) {
        log(`🚫 Daily cap reached (${dailySoFar}/${state.settings.dailyCap}). Try again tomorrow.`, true);
        return finish("done");
      }

      setStatus("running");
      log(`▶️ Started. Daily so far: ${dailySoFar}/${state.settings.dailyCap}.`);

      const observed = new Set();     // every reactor key we've encountered
      const invitedKeys = new Set();  // keys we've already clicked Invite on
      const counts = { invited: 0, alreadyInvited: 0, following: 0 };
      let noNewRounds = 0;            // consecutive scrolls that surfaced nobody new
      let pendingWaits = 0;           // cycles spent waiting for a click to register
      let scanLogMark = 0;
      // Be generous before declaring the list exhausted: a single slow chunk
      // fetch from Facebook should not end the run early. Each empty round
      // already includes a wait + a loader nudge below, so 6 means we've truly
      // tried hard to load more.
      const MAX_EMPTY_SCROLLS = 6;

      while (!state.stopRequested) {
        if (detectBlock()) {
          log("🛑 Facebook is rate-limiting / blocking this action. Stopping to protect your account.", true);
          return finish("blocked");
        }
        if (counts.invited >= state.settings.sessionCap) {
          log(`✅ Session cap reached (${state.settings.sessionCap}). Stopping.`);
          return finish("done");
        }
        if (dailySoFar >= state.settings.dailyCap) {
          log(`✅ Daily cap reached (${state.settings.dailyCap}). Stopping.`);
          return finish("done");
        }

        const live = findReactionDialog();
        if (!live) {
          log("⚠️ The reactor dialog was closed. Stopping.", true);
          return finish("idle");
        }

        const reactors = getReactors(live);
        let newThisRound = 0;

        // Account for everyone newly in view. Tracking every key (any type) in
        // `observed` keeps "new this round" accurate for end-of-list detection;
        // we also tally the ones we can't invite.
        for (const r of reactors) {
          if (!r.key || observed.has(r.key)) continue;
          observed.add(r.key);
          newThisRound++;
          if (r.type === BTN.invited) counts.alreadyInvited++;
          else if (r.type === BTN.following) counts.following++;
        }

        // Next person to invite: an enabled "Invite" we haven't clicked yet.
        const target = reactors.find((r) =>
          r.type === BTN.invite && r.disabled !== "true" && (!r.key || !invitedKeys.has(r.key)));

        if (target) {
          if (target.key) invitedKeys.add(target.key);
          noNewRounds = 0;
          pendingWaits = 0;
          target.button.scrollIntoView({ block: "center" });
          target.button.click();
          counts.invited++;
          await new Promise((res) => bumpDailyCount((c) => { dailySoFar = c; res(); }));
          syncStats(counts);
          render();
          log(`➕ Invited #${counts.invited} (today ${dailySoFar}/${state.settings.dailyCap}).`);

          if (state.settings.breakEvery > 0 && counts.invited % state.settings.breakEvery === 0) {
            const br = rand(state.settings.breakMin, state.settings.breakMax);
            setStatus("break");
            log(`⏸️ Taking a ${Math.round(br)}s break…`);
            await bgSleep(br * 1000);
            setStatus("running");
          } else {
            const d = rand(state.settings.minDelay, state.settings.maxDelay);
            if (d > 0) await bgSleep(d * 1000);
          }
          continue;
        }

        // Nobody left to invite in the current view — keep the panel live.
        syncStats(counts);
        render();
        if (state.scanned - scanLogMark >= 25) {
          scanLogMark = state.scanned;
          log(`🔎 Scanned ${state.scanned} — ${counts.invited} invited, ${state.skipped} skipped.`);
        }

        // If the only "Invite" buttons left are ones we just clicked, wait a
        // moment for them to flip to "Invited" instead of scrolling past them.
        const pending = reactors.some((r) => r.type === BTN.invite && r.disabled !== "true");
        if (pending && pendingWaits < 4) { pendingWaits++; await bgSleep(800); continue; }
        pendingWaits = 0;

        // Otherwise scroll to load more. Re-find the scroll container from the
        // LIVE dialog every time: Facebook virtualizes this list and re-renders
        // its inner DOM as you scroll, which detaches any container we captured
        // earlier. A stale container scrolls nothing, no new rows load, and the
        // run wrongly "finishes" long before the real end of the list — that's
        // the early-stop bug (e.g. stopping at 76 with the cap set to 100).
        const scroller = findScrollContainer(live);
        const prevN = reactors.length;
        const prevSig = reactorsSig(reactors);
        const prevH = scroller ? scroller.scrollHeight : 0;
        const last = reactors[reactors.length - 1];
        if (last && last.button) last.button.scrollIntoView({ block: "end" });
        if (scroller) scroller.scrollTop = scroller.scrollHeight;

        // Wait until the row set actually changes (new rows swapped/appended) or
        // the container grows. The row-set signature is the reliable signal — a
        // virtualized list's scrollHeight can stay constant as rows recycle.
        let changed = false;
        for (let waited = 0; waited < 2500 && !state.stopRequested; waited += 100) {
          await bgSleep(100);
          const dNow = findReactionDialog();
          if (!dNow) break;
          const now = getReactors(dNow);
          if (now.length !== prevN || reactorsSig(now) !== prevSig) { changed = true; break; }
          if (scroller && scroller.scrollHeight > prevH + 5) { changed = true; break; }
        }

        // Nothing moved — nudge Facebook's lazy-loader before giving up: scroll
        // up a little, then back to the bottom. A plain scroll-to-bottom often
        // stalls; this jiggle reliably triggers the next chunk fetch.
        if (!changed && scroller) {
          scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight * 1.5);
          await bgSleep(350);
          scroller.scrollTop = scroller.scrollHeight;
          await bgSleep(900);
        }

        if (newThisRound === 0) {
          if (++noNewRounds >= MAX_EMPTY_SCROLLS) {
            log("🏁 No more people to invite in this list.");
            return finish("done");
          }
        } else {
          noNewRounds = 0;
        }
      }

      finish("stopped");
    });
  }

  function finish(status) {
    state.running = false;
    state.stopRequested = false;
    stopKeepAlive();
    setStatus(status);
    render();
    if (status === "done" || status === "stopped" || status === "blocked") {
      log(`Finished — ${state.invited} invited, ${state.skipped} skipped ` +
        `(${state.skippedInvited} already invited, ${state.skippedFollowing} follow the Page), ` +
        `${state.scanned} scanned.`);
    }
  }

  // Push the running tallies into state for display.
  function syncStats(counts) {
    state.invited = counts.invited;
    state.skippedInvited = counts.alreadyInvited;
    state.skippedFollowing = counts.following;
    state.skipped = counts.alreadyInvited + counts.following;
    state.scanned = counts.invited + counts.alreadyInvited + counts.following;
  }

  // ----- UI ------------------------------------------------------------------
  let panel, statusEl, statsEl, logEl, startBtn;

  function setStatus(s) {
    if (!statusEl) return;
    const map = {
      idle: ["Idle", "#65676b"],
      running: ["Running", "#1877f2"],
      break: ["On break", "#b26b00"],
      done: ["Done", "#2e7d32"],
      stopped: ["Stopped", "#65676b"],
      blocked: ["Blocked by FB", "#c62828"]
    };
    const [text, color] = map[s] || map.idle;
    statusEl.textContent = text;
    statusEl.style.background = color;
    if (startBtn) {
      startBtn.textContent = state.running ? "Stop" : "Start";
      startBtn.style.background = state.running ? "#c62828" : "#1877f2";
    }
  }

  function render() {
    if (statsEl) {
      statsEl.innerHTML =
        `<b>${state.invited}</b> invited &nbsp;·&nbsp; <b>${state.skipped}</b> skipped` +
        `<div class="fri-sub">${state.skippedInvited} already invited · ${state.skippedFollowing} follow Page · ${state.scanned} scanned</div>`;
    }
  }

  function log(msg, warn) {
    if (!logEl) return;
    const line = document.createElement("div");
    line.className = "fri-log-line";
    if (warn) line.style.color = "#c62828";
    const t = new Date().toLocaleTimeString();
    line.textContent = `[${t}] ${msg}`;
    logEl.prepend(line);
    while (logEl.children.length > 60) logEl.lastChild.remove();
  }

  function num(id) {
    const v = parseFloat(panel.querySelector(id).value);
    return isNaN(v) ? null : v;
  }

  function readSettings() {
    const s = {
      minDelay: num("#fri-min"),
      maxDelay: num("#fri-max"),
      sessionCap: num("#fri-session"),
      dailyCap: num("#fri-daily"),
      breakEvery: num("#fri-breakevery"),
      breakMin: DEFAULTS.breakMin,
      breakMax: DEFAULTS.breakMax
    };
    // Sanity: keep max >= min.
    if (s.minDelay != null && s.maxDelay != null && s.maxDelay < s.minDelay) s.maxDelay = s.minDelay;
    Object.keys(s).forEach((k) => { if (s[k] == null) s[k] = DEFAULTS[k]; });
    state.settings = s;
    chrome.storage.local.set({ settings: s });
  }

  function applySettingsToInputs(s) {
    panel.querySelector("#fri-min").value = s.minDelay;
    panel.querySelector("#fri-max").value = s.maxDelay;
    panel.querySelector("#fri-session").value = s.sessionCap;
    panel.querySelector("#fri-daily").value = s.dailyCap;
    panel.querySelector("#fri-breakevery").value = s.breakEvery;
  }

  function toggleRun() {
    if (state.running) {
      state.stopRequested = true;
      cancelAllTimers();
      log("⏹️ Stopping after the current step…");
      return;
    }
    readSettings();
    state.running = true;
    state.stopRequested = false;
    state.invited = 0;
    state.skipped = 0;
    state.skippedInvited = 0;
    state.skippedFollowing = 0;
    state.scanned = 0;
    startKeepAlive();
    render();
    setStatus("running");
    run();
  }

  function buildPanel() {
    panel = document.createElement("div");
    panel.id = "fri-panel";
    panel.innerHTML = `
      <div id="fri-header">
        <span id="fri-title">Reactor Inviter</span>
        <span id="fri-status" class="fri-badge">Idle</span>
        <span id="fri-collapse" title="Collapse">–</span>
      </div>
      <div id="fri-body">
        <div id="fri-stats" class="fri-stats">0 invited · 0 skipped</div>
        <button id="fri-start">Start</button>
        <div class="fri-hint">Open a post's reaction list (click the reaction count), switch to the <b>All</b> tab, then press Start. Keeps running if you switch tabs.</div>
        <details id="fri-settings">
          <summary>Settings &amp; safety</summary>
          <div class="fri-grid">
            <label>Delay min (s)<input id="fri-min" type="number" min="0" step="0.5"></label>
            <label>Delay max (s)<input id="fri-max" type="number" min="0" step="0.5"></label>
            <label>Session cap<input id="fri-session" type="number" min="1" step="1"></label>
            <label>Daily cap<input id="fri-daily" type="number" min="1" step="1"></label>
            <label>Break every<input id="fri-breakevery" type="number" min="0" step="1"></label>
          </div>
        </details>
        <div id="fri-log" class="fri-log"></div>
        <div class="fri-disclaimer">Delay 0 = invite with no pause (fastest, but most likely to trigger Facebook's anti-spam block). Automating Facebook actions can violate its Terms of Service. Use at your own risk.</div>
      </div>`;
    document.body.appendChild(panel);

    statusEl = panel.querySelector("#fri-status");
    statsEl = panel.querySelector("#fri-stats");
    logEl = panel.querySelector("#fri-log");
    startBtn = panel.querySelector("#fri-start");

    startBtn.addEventListener("click", toggleRun);
    panel.querySelector("#fri-collapse").addEventListener("click", () => {
      panel.classList.toggle("fri-collapsed");
      panel.querySelector("#fri-collapse").textContent =
        panel.classList.contains("fri-collapsed") ? "+" : "–";
    });
    ["#fri-min", "#fri-max", "#fri-session", "#fri-daily", "#fri-breakevery"]
      .forEach((id) => panel.querySelector(id).addEventListener("change", readSettings));

    chrome.storage.local.get(["settings"], (res) => {
      const s = { ...DEFAULTS, ...(res.settings || {}) };
      state.settings = s;
      applySettingsToInputs(s);
    });

    log("Tip: keeps running when you switch tabs (don't close the tab). A muted audio indicator may appear on the tab while it runs.");
    // Show today's running total in the log on load.
    getDailyCount((c) => log(`Invites sent today: ${c}/${state.settings.dailyCap}.`));
  }

  // Expose a toggle so the toolbar popup can show/hide the panel.
  chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
    if (msg && msg.type === "fri-toggle-panel") {
      panel.style.display = panel.style.display === "none" ? "" : "none";
      sendResponse({ visible: panel.style.display !== "none" });
    }
  });

  if (document.body) buildPanel();
  else document.addEventListener("DOMContentLoaded", buildPanel);
})();
