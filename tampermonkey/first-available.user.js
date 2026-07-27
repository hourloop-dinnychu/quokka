// ==UserScript==
// @name         First Available on Admin
// @namespace    https://hourloop.com/
// @description  Shows "First Available" inline next to ASIN links on admin.hourloop.com. Cached values render automatically; a miss shows an "FA?" button that scrapes the Seller Central Opportunity Explorer product page once in a background tab, then shares the result org-wide via Quokka's Firestore cache. Zero-LLM (slash-commands only).
// @version      1.1
// @match        https://admin.hourloop.com/*
// @match        https://sellercentral.amazon.com/opportunity-explorer/product/*
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @connect      guild.hourloop.com
// @connect      integ.guild.hourloop.com
// @connect      run.app
// @connect      sellercentral.amazon.com
// @run-at       document-idle
// ==/UserScript==

// ─────────────────────────────────────────────────────────────────────────────
//  FIRST AVAILABLE ON ADMIN (standalone, read-only)
//  Inline "FA: <date>" badges next to ASIN links on admin.hourloop.com.
//  Three-tier: L1 per-browser GM cache (permanent — the date never changes)
//  → L2 shared Quokka Firestore cache via zero-LLM slash-commands
//  → L3 one-time background-tab scrape of the Seller Central Opportunity
//  Explorer product page (same page sc-click-hover scrapes), which then
//  writes back to L1 + L2 so nobody ever scrapes that ASIN again.
//
//  TO USE THIS, YOU MUST BE SIGNED IN TO BOTH:
//   • guild.hourloop.com
//   • Amazon Seller Central
// ─────────────────────────────────────────────────────────────────────────────
(function () {
    'use strict';

    // ── Config — currently pointed at INTEG for development. When promoting
    // to prod, switch BOTH lines: base → https://guild.hourloop.com and the
    // agent id → Quokka's PROD id (integ and prod ids differ).
    const GUILD_BASE      = 'https://integ.guild.hourloop.com';
    const QUOKKA_AGENT_ID = 'jH0eKn56mM1kgt0NGRDx';

    const MAILBOX      = 'hl_fa_latest';
    const SCRAPE_PARAM = 'hl_fa_scrape';
    const ASIN_HREF_RE = /(?:\/product\/|\/dp\/|\/gp\/product\/)([A-Z0-9]{10})(?=[/?#]|$)/i;
    const PERSIST_PREFIX = 'hl_fa_v1_';   // permanent — first-available never changes

    // ════════════════════════════════════════════════════════════════════════
    //  SELLER CENTRAL SIDE — runs in the background tab we open, scrapes & closes
    // ════════════════════════════════════════════════════════════════════════
    if (location.hostname === 'sellercentral.amazon.com') {
        const params = new URLSearchParams(location.search);
        if (!params.has(SCRAPE_PARAM)) return; // user browsing manually — do nothing

        const m = ASIN_HREF_RE.exec(location.pathname);
        if (!m) return;
        const asin = m[1].toUpperCase();

        function readFirstAvailable() {
            // The OE page shows a "First Available:" label + date. The exact
            // markup varies, so find the SMALLEST element containing the label
            // and take the date from the same node or its next sibling.
            let best = null;
            for (const el of document.querySelectorAll(
                'span,div,label,td,th,p,li,b,strong,h1,h2,h3,h4,h5,h6')) {
                const t = (el.textContent || '').trim();
                if (t.length > 120 || !/first available/i.test(t)) continue;
                if (!best || t.length < (best.textContent || '').trim().length) best = el;
            }
            if (!best) return null;
            // Case 1: "First Available: May 12, 2023" in the same node
            const m1 = /first available\s*:?\s*(.{3,60})/i.exec(best.textContent || '');
            if (m1 && /\d/.test(m1[1])) return m1[1].trim();
            // Case 2: value lives in the next sibling element
            const sib = best.nextElementSibling;
            if (sib) {
                const v = (sib.textContent || '').trim();
                if (v && v.length <= 60 && /\d/.test(v)) return v;
            }
            return null;
        }

        function isSignin() {
            return /\/ap\/signin|\/signin/.test(location.href) ||
                   document.querySelector('input[name="password"]') !== null;
        }

        function finish(payload) {
            GM_setValue(MAILBOX, Object.assign({ asin, ts: Date.now() }, payload));
            setTimeout(() => { try { window.close(); } catch (e) {} }, 150);
        }

        const DEADLINE = Date.now() + 20000; // 20s budget for the SPA to render
        const poll = setInterval(() => {
            const val = readFirstAvailable();
            if (val) {
                clearInterval(poll);
                finish({ ok: true, first_available: val });
            } else if (isSignin()) {
                clearInterval(poll);
                finish({ ok: false, msg: 'Not logged in to Seller Central.' });
            } else if (Date.now() > DEADLINE) {
                // Don't cache "absent" from a timeout — a slow SPA would poison
                // the shared cache permanently. Leave it retryable instead.
                clearInterval(poll);
                finish({ ok: false, msg: 'First Available did not load in time.' });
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

        const url = `https://sellercentral.amazon.com/opportunity-explorer/product/${asin}?${SCRAPE_PARAM}=1`;
        const tab = GM_openInTab(url, { active: false, insert: true, setParent: true });
        tabHandles.set(asin, tab);

        setTimeout(() => {
            if (inFlight.has(asin)) {
                inFlight.delete(asin);
                closeTab(asin);
                setResult(asin, { error: 'No response from Seller Central (not logged in, or it timed out).' }, false);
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
                source: 'oe_scrape',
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
