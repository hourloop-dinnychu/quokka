// ==UserScript==
// @name         First Available on Admin
// @namespace    https://hourloop.com/
// @description  Shows Amazon "Date First Available" inline next to ASIN links on admin.hourloop.com. Cached values render automatically; a miss shows an "FA?" button that scrapes the public Amazon product page once in a background tab, then shares the result org-wide via Quokka's Firestore cache. Zero-LLM (slash-commands only).
// @version      1.0
// @match        https://admin.hourloop.com/*
// @match        https://www.amazon.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @connect      guild.hourloop.com
// @connect      integ.guild.hourloop.com
// @connect      run.app
// @run-at       document-idle
// ==/UserScript==

// ─────────────────────────────────────────────────────────────────────────────
//  FIRST AVAILABLE ON ADMIN (standalone, read-only)
//  Inline "FA: <date>" badges next to ASIN links on admin.hourloop.com.
//  Three-tier: L1 per-browser GM cache (permanent — the date never changes)
//  → L2 shared Quokka Firestore cache via zero-LLM slash-commands
//  → L3 one-time background-tab scrape of the public Amazon product page,
//  which then writes back to L1 + L2 so nobody ever scrapes that ASIN again.
//
//  TO USE: be signed in to guild.hourloop.com. (The Amazon product page is
//  public — no Seller Central login needed.)
// ─────────────────────────────────────────────────────────────────────────────
(function () {
    'use strict';

    // ── Config — set your agent id (from the Quokka page URL in Guild) ───────
    const GUILD_BASE      = 'https://guild.hourloop.com'; // integ dev: https://integ.guild.hourloop.com
    const QUOKKA_AGENT_ID = 'REPLACE_WITH_QUOKKA_AGENT_ID';

    const MAILBOX      = 'hl_fa_latest';
    const SCRAPE_PARAM = 'hl_fa_scrape';
    const ASIN_HREF_RE = /(?:\/product\/|\/dp\/|\/gp\/product\/)([A-Z0-9]{10})(?=[/?#]|$)/i;
    const PERSIST_PREFIX = 'hl_fa_v1_';   // permanent — first-available never changes

    // ════════════════════════════════════════════════════════════════════════
    //  AMAZON SIDE — runs only in the background tab we open, scrapes & closes
    // ════════════════════════════════════════════════════════════════════════
    if (location.hostname === 'www.amazon.com') {
        const params = new URLSearchParams(location.search);
        if (!params.has(SCRAPE_PARAM)) return; // user browsing manually — do nothing

        const m = ASIN_HREF_RE.exec(location.pathname);
        if (!m) return;
        const asin = m[1].toUpperCase();

        function readFirstAvailable() {
            // Layout A: detail-bullets list (most PDPs)
            for (const li of document.querySelectorAll(
                '#detailBullets_feature_div li, #detailBulletsWrapper_feature_div li')) {
                const label = li.querySelector('span.a-text-bold');
                if (!label || !/date first available/i.test(label.textContent || '')) continue;
                const val = label.nextElementSibling && label.nextElementSibling.textContent;
                if (val && val.trim()) return val.trim();
            }
            // Layout B: product-details table
            for (const tr of document.querySelectorAll(
                '#productDetails_detailBullets_sections1 tr, table.prodDetTable tr')) {
                const th = tr.querySelector('th');
                if (!th || !/date first available/i.test(th.textContent || '')) continue;
                const td = tr.querySelector('td');
                if (td && td.textContent.trim()) return td.textContent.trim();
            }
            return null;
        }

        function detailSectionPresent() {
            return document.querySelector(
                '#detailBullets_feature_div, #detailBulletsWrapper_feature_div, ' +
                '#productDetails_detailBullets_sections1, #prodDetails') !== null;
        }

        function isBlocked() {
            return document.querySelector('form[action*="validateCaptcha"]') !== null;
        }

        function finish(payload) {
            GM_setValue(MAILBOX, Object.assign({ asin, ts: Date.now() }, payload));
            setTimeout(() => { try { window.close(); } catch (e) {} }, 150);
        }

        const DEADLINE = Date.now() + 20000;
        let settledSince = 0; // detail section rendered but no FA row — confirm absence
        const poll = setInterval(() => {
            const val = readFirstAvailable();
            if (val) {
                clearInterval(poll);
                finish({ ok: true, first_available: val });
            } else if (isBlocked()) {
                clearInterval(poll);
                finish({ ok: false, msg: 'Amazon showed a captcha — try again later.' });
            } else if (detailSectionPresent()) {
                // Section is up with no FA row; wait 2s of stability before
                // declaring it absent (the SPA may still be filling rows in).
                if (!settledSince) settledSince = Date.now();
                if (Date.now() - settledSince > 2000) {
                    clearInterval(poll);
                    finish({ ok: true, absent: true });
                }
            } else if (Date.now() > DEADLINE) {
                clearInterval(poll);
                finish({ ok: false, msg: 'Product page did not load in time.' });
            }
        }, 400);

        return;
    }

    // Admin side only runs on admin.hourloop.com.
    if (location.hostname !== 'admin.hourloop.com') return;

    // ════════════════════════════════════════════════════════════════════════
    //  ADMIN SIDE — inline badges + batch cache lookup + on-demand scrape
    // ════════════════════════════════════════════════════════════════════════

    const results  = new Map();  // asin → {first_available, absent} | {error}
    const badges   = new Map();  // asin → [badge elements]
    const inFlight = new Set();  // asins with a background tab open
    const tabHandles = new Map();
    const pendingLookup = new Set(); // asins queued for the next L2 batch

    // ── L1 permanent per-browser cache ───────────────────────────────────────
    function loadPersisted(asin) {
        return GM_getValue(PERSIST_PREFIX + asin, null);
    }
    function savePersisted(asin, entry) {
        try { GM_setValue(PERSIST_PREFIX + asin, entry); } catch (e) {}
    }

    function closeTab(asin) {
        const t = tabHandles.get(asin);
        if (t && typeof t.close === 'function') { try { t.close(); } catch (e) {} }
        tabHandles.delete(asin);
    }

    // ── Guild auth breaker + rate cap (same pattern as sc-click-hover) ───────
    const AUTH_BREAKER_KEY = 'hl_fa_auth_block';
    const AUTH_BREAKER_MS  = 3 * 60 * 1000;

    function authBreakerActive() {
        const until = GM_getValue(AUTH_BREAKER_KEY, 0);
        return typeof until === 'number' && Date.now() < until;
    }
    function tripAuthBreaker()  { GM_setValue(AUTH_BREAKER_KEY, Date.now() + AUTH_BREAKER_MS); }
    function clearAuthBreaker() {
        if (GM_getValue(AUTH_BREAKER_KEY, 0)) GM_deleteValue(AUTH_BREAKER_KEY);
    }

    let _rateCapUntil = 0;
    function rateCapActive() { return Date.now() < _rateCapUntil; }
    function tripRateCap(r) {
        let waitMs = 60 * 1000;
        try {
            const m = /^retry-after:\s*(\d+)/im.exec(r.responseHeaders || '');
            if (m) waitMs = Math.min(10 * 60 * 1000, parseInt(m[1], 10) * 1000);
        } catch (e) {}
        _rateCapUntil = Date.now() + waitMs;
    }

    function gmPost(url, headers, data) {
        return new Promise(resolve => {
            GM_xmlhttpRequest({
                method: 'POST', url, headers, data, timeout: 9000,
                onload:    r  => resolve(r || null),
                onerror:   () => resolve(null),
                ontimeout: () => resolve(null),
            });
        });
    }

    // Handoff-style slash dispatch (agent-owner migration, 2026-07): a fast
    // cookie-credentialed /handoff to Guild (ACL + metering), then the actual
    // zero-LLM slash-command goes direct to Quokka's own Cloud Run with the
    // returned one-time credentials.
    async function quokkaSlash(command) {
        if (authBreakerActive() || rateCapActive()) return null;
        const h = await gmPost(`${GUILD_BASE}/agents/${QUOKKA_AGENT_ID}/handoff`,
                               { 'Content-Type': 'application/json' }, '{}');
        if (h && (h.status === 401 || h.status === 403)) { tripAuthBreaker(); return null; }
        if (h && h.status === 429) { tripRateCap(h); return null; }
        if (!h || h.status < 200 || h.status >= 300) return null;
        clearAuthBreaker();
        let creds = null;
        try { creds = JSON.parse(h.responseText); } catch (e) { return null; }
        if (!creds || !creds.agent_url || !creds.oidc || !creds.principal) return null;

        const r = await gmPost(
            `${String(creds.agent_url).replace(/\/+$/, '')}/v1/chat/completions`,
            { 'Content-Type': 'application/json',
              'Authorization': `Bearer ${creds.oidc}`,
              'X-Guild-Principal': creds.principal },
            JSON.stringify({ stream: false, messages: [{ role: 'user', content: command }] }));
        if (!r || r.status < 200 || r.status >= 300) return null;
        try {
            const env = JSON.parse(r.responseText);
            let c = env && env.choices && env.choices[0] && env.choices[0].message
                  ? env.choices[0].message.content : null;
            if (c == null) return null;
            return typeof c === 'string' ? JSON.parse(c) : c;
        } catch (e) { return null; }
    }

    // ── Badge rendering (textContent only — never innerHTML) ─────────────────
    function badgeFor(asin) {
        const b = document.createElement('span');
        b.dataset.hlFaAsin = asin;
        b.style.cssText = 'margin-left:6px;font-size:11px;color:#666;' +
            'background:#f0f2f5;border-radius:5px;padding:1px 6px;white-space:nowrap;';
        b.textContent = '…';
        if (!badges.has(asin)) badges.set(asin, []);
        badges.get(asin).push(b);
        return b;
    }

    function renderAsin(asin) {
        const entry = results.get(asin);
        for (const b of badges.get(asin) || []) {
            // reset click state
            b.onclick = null;
            b.style.cursor = 'default';
            b.style.color = '#666';
            if (!entry) { b.textContent = '…'; continue; }
            if (entry.pendingScrape) { b.textContent = 'FA: loading…'; continue; }
            if (entry.error) {
                b.textContent = 'FA: retry';
                b.title = entry.error;
                b.style.cursor = 'pointer';
                b.onclick = () => startTabScrape(asin);
            } else if (entry.absent) {
                b.textContent = 'FA: —';
                b.title = 'Amazon listing shows no Date First Available';
            } else if (entry.first_available) {
                b.textContent = 'FA: ' + entry.first_available;
            } else {
                // genuine miss — one click scrapes it once, for everyone, forever
                b.textContent = 'FA?';
                b.title = 'Click to fetch Date First Available (one-time, then cached for everyone)';
                b.style.color = '#0066c0';
                b.style.cursor = 'pointer';
                b.onclick = () => startTabScrape(asin);
            }
        }
    }

    function setResult(asin, entry, persist) {
        results.set(asin, entry);
        if (persist) savePersisted(asin, entry);
        renderAsin(asin);
    }

    // ── L3: one-time background-tab scrape of the public product page ────────
    function startTabScrape(asin) {
        if (inFlight.has(asin)) return;
        inFlight.add(asin);
        setResult(asin, { pendingScrape: true }, false);

        const url = `https://www.amazon.com/dp/${asin}?${SCRAPE_PARAM}=1`;
        const tab = GM_openInTab(url, { active: false, insert: true, setParent: true });
        tabHandles.set(asin, tab);

        setTimeout(() => {
            if (inFlight.has(asin)) {
                inFlight.delete(asin);
                closeTab(asin);
                setResult(asin, { error: 'No response from Amazon (timeout).' }, false);
            }
        }, 30000);
    }

    GM_addValueChangeListener(MAILBOX, function (_name, _old, val) {
        if (!val || !val.asin) return;
        const asin = val.asin;
        if (!inFlight.has(asin)) return;
        inFlight.delete(asin);
        closeTab(asin);
        if (val.ok) {
            const entry = { first_available: val.first_available || null,
                            absent: !!val.absent };
            setResult(asin, entry, true);                       // L1
            quokkaSlash(`/fa_cache_set ${JSON.stringify({      // L2, fire-and-forget
                asin,
                first_available: val.first_available || '',
                absent: !!val.absent,
            })}`);
        } else {
            setResult(asin, { error: val.msg || 'Scrape failed.' }, false);
        }
    });

    // ── L2 batch lookup (debounced; one zero-LLM call per page scan) ─────────
    let batchTimer = null;
    function queueLookup(asin) {
        pendingLookup.add(asin);
        clearTimeout(batchTimer);
        batchTimer = setTimeout(runBatchLookup, 500);
    }

    async function runBatchLookup() {
        const asins = [...pendingLookup].slice(0, 200);
        if (!asins.length) return;
        asins.forEach(a => pendingLookup.delete(a));

        const data = await quokkaSlash(`/fa_cache_get ${JSON.stringify({ asins })}`);
        if (!data || !data.ok) {
            // Signed out / Guild unreachable — leave misses clickable so the
            // user can still scrape locally; L1 hits already rendered.
            asins.forEach(a => { if (!results.has(a)) setResult(a, {}, false); });
            return;
        }
        for (const a of asins) {
            const hit = data.hits && data.hits[a];
            if (hit) {
                setResult(a, { first_available: hit.first_available || null,
                               absent: !!hit.absent }, true);   // seed L1
            } else if (!results.has(a)) {
                setResult(a, {}, false);                        // miss → "FA?"
            }
        }
    }

    // ── Wire ASIN links ──────────────────────────────────────────────────────
    function attachTo(anchor) {
        if (anchor.dataset.hlFaWired) return;
        anchor.dataset.hlFaWired = '1';
        const m = ASIN_HREF_RE.exec(anchor.getAttribute('href') || '');
        if (!m) return;
        const asin = m[1].toUpperCase();

        anchor.insertAdjacentElement('afterend', badgeFor(asin));

        if (results.has(asin)) { renderAsin(asin); return; }
        const persisted = loadPersisted(asin);
        if (persisted) { setResult(asin, persisted, false); return; }
        renderAsin(asin);           // show "…" while the batch runs
        queueLookup(asin);
    }

    function scanAndAttach() {
        document.querySelectorAll(
            'a[href*="/opportunity-explorer/product/"], ' +
            'a[href*="amazon.com/dp/"], a[href*="amazon.com/gp/product/"]'
        ).forEach(attachTo);
    }

    // ── Boot ─────────────────────────────────────────────────────────────────
    scanAndAttach();
    new MutationObserver(scanAndAttach).observe(document.body, { childList: true, subtree: true });

})();
