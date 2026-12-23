// ==UserScript==
// @name         Gemini Usage Statusbar HUD
// @namespace    https://gemini.google.com/
// @version      2.2.3
// @description  环绕新版 Gemini 输入框的极简配额进度环与底部状态说明条，采用同源只读 GraphQL 静默刷新 + 官方 /usage 页自动校准，零 XHR/fetch 劫持、零盲扫探测。
// @author       kshipeng & Gemini
// @license      MIT
// @match        https://gemini.google.com/*
// @grant        GM_openInTab
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        unsafeWindow
// @grant        window.close
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const SCRIPT_VERSION = `v${(typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) ? GM_info.script.version : '2.2.3'}`;
    const STORAGE_PREFIX = 'gemini_usage_sync_payload_v38_';
    const REGISTRY_KEY = 'gemini_usage_multi_registry_v38';
    const CFG_STORAGE_KEY = 'gemini_usage_statusbar_cfg_v38';
    const GQL_PROFILE_KEY = 'gemini_usage_gql_profile_v2';
    const SYNC_INTENT_KEY = 'gemini_usage_official_tab_intent_v2';
    const SYNC_LOCK_KEY = 'gemini_usage_official_sync_lock_v2';
    const LAST_AUTO_SYNC_KEY = 'gemini_usage_last_auto_sync_v2';
    const CHANNEL_NAME = 'gemini_usage_broadcast_v38';

    const SYNC_INTENT_TTL_MS = 20000;
    const SYNC_TAB_TIMEOUT_MS = 13000;
    const AUTO_SYNC_COOLDOWN_MS = 10000;
    const MULTI_SYNC_GAP_MS = 450;

    const DEFAULT_GQL_PROFILE = {
        querySignature: '2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=',
        variables: '{"includeUsageLimits":true,"g1Request":{"entrypoints":["GEMINI_USAGE_SETTINGS_UPGRADE_BANNER","GEMINI_USAGE_SETTINGS_AI_CREDITS_UPSELL_CARD","GEMINI_USAGE_SETTINGS_UPGRADE_AND_CREDITS_BANNER"]},"workspaceRequest":{"recommendationsForSurfaceRequests":[{"recommendationSurface":{"rpOnramp":"GEMINI_CHAT_USAGE_LIMITS_UPSELL","version":"1"},"maxRecommendationCount":1}]}}'
    };

    const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL_NAME) : null;
    const isUsagePage = /^(\/u\/\d+)?\/usage(\/|$|\?)/.test(window.location.pathname);
    const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    // =========================================================================
    // 0. 通用存储封装与只读账号上下文识别
    // =========================================================================
    function readStore(key, fallback = null, preferGm = true) {
        try {
            const raw = (preferGm && typeof GM_getValue === 'function' && GM_getValue(key)) || localStorage.getItem(key);
            if (raw) return JSON.parse(raw);
        } catch (_) {}
        return fallback;
    }

    function writeStore(key, value, syncGm = true) {
        const serialized = JSON.stringify(value);
        if (syncGm) {
            try { if (typeof GM_setValue === 'function') GM_setValue(key, serialized); } catch (_) {}
        }
        try { localStorage.setItem(key, serialized); } catch (_) {}
    }

    function readGmOnly(key, fallback = null) {
        try {
            if (typeof GM_getValue === 'function') {
                const raw = GM_getValue(key);
                if (raw) return JSON.parse(raw);
            }
        } catch (_) {}
        return fallback;
    }

    function writeGmOnly(key, value) {
        try {
            if (typeof GM_setValue === 'function') {
                GM_setValue(key, JSON.stringify(value));
            }
        } catch (_) {}
    }

    function unescapeWizString(str) {
        return str ? str.replace(/\\u0040/gi, '@').replace(/\\"/g, '"').trim() : '';
    }

    let cachedScriptIdentity = null;
    let cachedScriptIdentityPath = '';

    function extractIdentityMetadata(doc = document, win = pageWin) {
        const meta = { email: '', gaiaId: '' };
        try {
            const wiz = win && win.WIZ_global_data;
            if (wiz && typeof wiz === 'object') {
                if (typeof wiz.oPEP7c === 'string') meta.email = unescapeWizString(wiz.oPEP7c).toLowerCase();
                if (typeof wiz.S06Grb === 'string') meta.gaiaId = unescapeWizString(wiz.S06Grb);
            }
        } catch (_) {}

        // 只要从 WIZ_global_data 拿到任一身份标识即直接返回，避免每次点击扫描全页 <script>
        if (meta.email || meta.gaiaId) return meta;

        const curPath = (win && win.location && win.location.pathname) || '';
        if (doc === document && cachedScriptIdentity && cachedScriptIdentityPath === curPath) {
            return Object.assign({}, cachedScriptIdentity);
        }

        if (doc && doc.querySelectorAll) {
            for (const s of doc.querySelectorAll('script')) {
                const txt = s.textContent || '';
                if (!txt.includes('oPEP7c') && !txt.includes('S06Grb')) continue;
                if (!meta.email) {
                    const m = txt.match(/"oPEP7c"\s*:\s*"([^"]+)"/);
                    if (m) meta.email = unescapeWizString(m[1]).toLowerCase();
                }
                if (!meta.gaiaId) {
                    const m = txt.match(/"S06Grb"\s*:\s*"([^"]+)"/);
                    if (m) meta.gaiaId = unescapeWizString(m[1]);
                }
                if (meta.email && meta.gaiaId) break;
            }
        }

        if (doc === document) {
            cachedScriptIdentity = Object.assign({}, meta);
            cachedScriptIdentityPath = curPath;
        }
        return meta;
    }

    function maskEmail(email) {
        if (!email || !email.includes('@')) return '';
        const [local, domain] = email.split('@');
        return `${local.length <= 2 ? local[0] : local.slice(0, 2)}***@${domain}`;
    }

    function buildAccountContext(identity, slotIndex) {
        const idx = Number.isInteger(slotIndex) ? slotIndex : (parseInt(slotIndex, 10) || 0);
        const slotTag = `u${idx}`;
        const identityKey = identity.email || identity.gaiaId || slotTag;
        const safeKey = identityKey.replace(/[^a-z0-9@._-]/gi, '_');
        const masked = maskEmail(identity.email);

        return {
            accountId: safeKey,
            slotIndex: idx,
            slotTag,
            email: identity.email || '',
            gaiaId: identity.gaiaId || '',
            displayLabel: masked ? `${slotTag} · ${masked}` : slotTag,
            storageKey: `${STORAGE_PREFIX}${safeKey}`,
            usageUrl: `${window.location.origin}/u/${idx}/usage`,
            appUrl: `${window.location.origin}/u/${idx}/app`
        };
    }

    function resolveAccountContext(doc = document, win = pageWin) {
        let slotIndex = 0;
        const loc = (win && win.location) || window.location;
        const pathMatch = loc.pathname.match(/^\/u\/(\d+)(\/|$)/);
        const authUser = new URLSearchParams(loc.search).get('authuser');

        if (pathMatch) {
            slotIndex = parseInt(pathMatch[1], 10);
        } else if (authUser && /^\d+$/.test(authUser)) {
            slotIndex = parseInt(authUser, 10);
        } else {
            const menuAnchor = doc.querySelector(
                'a[data-test-id="mobile-usage-metrics-button"], a[data-test-id*="usage-metrics"], a[href$="/usage"]'
            );
            const anchorMatch = menuAnchor && (menuAnchor.getAttribute('href') || '').match(/^\/u\/(\d+)\/usage/);
            if (anchorMatch) slotIndex = parseInt(anchorMatch[1], 10);
        }

        return buildAccountContext(extractIdentityMetadata(doc, win), slotIndex);
    }

    // =========================================================================
    // 1. 多账号注册表（仅登记用户实际访问过的账号，不主动探测槽位）
    // =========================================================================
    function readAccountRegistry() {
        const gmMap = readStore(REGISTRY_KEY, {}, true) || {};
        const lsMap = readStore(REGISTRY_KEY, {}, false) || {};
        const merged = Object.assign({}, lsMap);
        for (const [k, v] of Object.entries(gmMap)) {
            if (!merged[k] || (v && (v.timestamp || 0) >= (merged[k].timestamp || 0))) {
                merged[k] = v;
            }
        }
        return merged;
    }

    function writeAccountRegistry(regMap) {
        writeStore(REGISTRY_KEY, regMap, true);
    }

    function deduplicateSlotOwnership(reg, activeAccountId, slotIdx) {
        if (!Number.isInteger(slotIdx)) return;
        const placeholderKey = `u${slotIdx}`;
        if (activeAccountId !== placeholderKey && reg[placeholderKey] && !reg[placeholderKey].email) {
            delete reg[placeholderKey];
        }
        for (const [k, entry] of Object.entries(reg)) {
            if (k !== activeAccountId && entry && entry.slotIndex === slotIdx) {
                entry.slotIndex = null;
                entry.slotTag = '离槽';
                const m = maskEmail(entry.email || '');
                if (m) entry.displayLabel = `离槽 · ${m}`;
            }
        }
    }

    function registerAccountVisited(ctx) {
        if (!ctx || !ctx.accountId) return;
        const reg = readAccountRegistry();
        const prev = reg[ctx.accountId] || {};
        const masked = maskEmail(ctx.email || prev.email || '');
        const slotIdx = ctx.slotIndex ?? prev.slotIndex ?? 0;
        const slotTag = `u${slotIdx}`;

        deduplicateSlotOwnership(reg, ctx.accountId, slotIdx);

        reg[ctx.accountId] = Object.assign({}, prev, {
            accountId: ctx.accountId,
            slotIndex: slotIdx,
            slotTag,
            email: ctx.email || prev.email || '',
            displayLabel: masked ? `${slotTag} · ${masked}` : (ctx.displayLabel || prev.displayLabel || ctx.accountId),
            badgeStr: prev.badgeStr || '',
            domBadgeStr: prev.domBadgeStr || '',
            usageUrl: `${window.location.origin}/u/${slotIdx}/usage`,
            appUrl: `${window.location.origin}/u/${slotIdx}/app`,
            current: prev.current || null,
            weekly: prev.weekly || null,
            updatedStr: prev.updatedStr || '',
            timestamp: prev.timestamp || 0
        });
        writeAccountRegistry(reg);
    }

    function upsertRegistryEntry(payload, fromLiveOwner = false) {
        if (!payload || !payload.accountId || !payload.current || !payload.weekly) return;
        const reg = readAccountRegistry();
        const prev = reg[payload.accountId] || {};
        const slotIdx = payload.slotIndex ?? prev.slotIndex ?? 0;
        const hasSlot = Number.isInteger(slotIdx);
        const slotTag = payload.slotTag || prev.slotTag || (hasSlot ? `u${slotIdx}` : '离槽');
        const email = payload.email || prev.email || '';
        const masked = maskEmail(email);

        if (fromLiveOwner && hasSlot) {
            deduplicateSlotOwnership(reg, payload.accountId, slotIdx);
        }

        reg[payload.accountId] = {
            accountId: payload.accountId,
            slotIndex: hasSlot ? slotIdx : null,
            slotTag,
            email,
            displayLabel: masked ? `${slotTag} · ${masked}` : (payload.displayLabel || prev.displayLabel || payload.accountId),
            badgeStr: payload.badgeStr || prev.badgeStr || '',
            domBadgeStr: payload.domBadgeStr || prev.domBadgeStr || '',
            usageUrl: payload.usageUrl || (hasSlot ? `${window.location.origin}/u/${slotIdx}/usage` : '/usage'),
            appUrl: payload.appUrl || (hasSlot ? `${window.location.origin}/u/${slotIdx}/app` : '/app'),
            current: payload.current,
            weekly: payload.weekly,
            updatedStr: payload.updatedStr || '官方页同步',
            timestamp: payload.timestamp || Date.now()
        };
        writeAccountRegistry(reg);
    }

    // =========================================================================
    // 2. 本地同步意图管理（仅存在油猴本地存储，绝不污染官方 URL）
    // =========================================================================
    function pruneIntents(map, now = Date.now()) {
        const clean = {};
        for (const [k, v] of Object.entries(map || {})) {
            if (v && typeof v.expiresAt === 'number' && v.expiresAt > now) {
                clean[k] = v;
            }
        }
        return clean;
    }

    function setLocalSyncIntent(ctx) {
        const now = Date.now();
        const intents = pruneIntents(readGmOnly(SYNC_INTENT_KEY, {}), now);
        intents[String(ctx.slotIndex)] = {
            slotIndex: ctx.slotIndex,
            accountId: ctx.accountId,
            createdAt: now,
            expiresAt: now + SYNC_INTENT_TTL_MS
        };
        writeGmOnly(SYNC_INTENT_KEY, intents);
    }

    function clearLocalSyncIntent(slotIndex) {
        const intents = pruneIntents(readGmOnly(SYNC_INTENT_KEY, {}));
        const key = String(slotIndex);
        if (intents[key]) {
            delete intents[key];
            writeGmOnly(SYNC_INTENT_KEY, intents);
        }
    }

    function consumeLocalSyncIntent(slotIndex) {
        const now = Date.now();
        const intents = pruneIntents(readGmOnly(SYNC_INTENT_KEY, {}), now);
        const key = String(slotIndex);
        const matched = intents[key] || null;
        if (matched) {
            delete intents[key];
            writeGmOnly(SYNC_INTENT_KEY, intents);
        }
        return matched;
    }

    function acquireSyncLock(accountId) {
        const now = Date.now();
        const lock = readGmOnly(SYNC_LOCK_KEY, null);
        if (lock && lock.accountId === accountId && lock.expiresAt > now) {
            return false;
        }
        writeGmOnly(SYNC_LOCK_KEY, { accountId, expiresAt: now + SYNC_TAB_TIMEOUT_MS + 2000 });
        return true;
    }

    function releaseSyncLock(accountId) {
        const lock = readGmOnly(SYNC_LOCK_KEY, null);
        if (!lock || lock.accountId === accountId) {
            writeGmOnly(SYNC_LOCK_KEY, null);
        }
    }

    function canAutoSyncAccount(accountId) {
        const map = readGmOnly(LAST_AUTO_SYNC_KEY, {}) || {};
        const lastAt = map[accountId] || 0;
        return Date.now() - lastAt >= AUTO_SYNC_COOLDOWN_MS;
    }

    function markAutoSyncAccount(accountId) {
        const map = readGmOnly(LAST_AUTO_SYNC_KEY, {}) || {};
        map[accountId] = Date.now();
        writeGmOnly(LAST_AUTO_SYNC_KEY, map);
    }

    // =========================================================================
    // 3. 重置时间解析与倒计时格式化
    // =========================================================================
    function parseResetToEpoch(resetText, refTimeMs = Date.now()) {
        if (!resetText || typeof resetText !== 'string') return null;
        const timeMatch = resetText.match(/(\d{1,2}):(\d{2})/);
        if (!timeMatch) return null;

        let hour = parseInt(timeMatch[1], 10);
        const min = parseInt(timeMatch[2], 10);
        if (/\bpm\b|下午/i.test(resetText) && hour < 12) hour += 12;
        else if (/\bam\b|上午/i.test(resetText) && hour === 12) hour = 0;

        const ref = new Date(refTimeMs);
        const zhDate = resetText.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
        const enDate = !zhDate && (
            resetText.match(/\b([a-z]{3})[a-z]*\s+(\d{1,2})\b/i) ||
            resetText.match(/\b(\d{1,2})\s+([a-z]{3})[a-z]*\b/i)
        );

        let month = null, day = null;
        if (zhDate) {
            month = parseInt(zhDate[1], 10) - 1;
            day = parseInt(zhDate[2], 10);
        } else if (enDate) {
            const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
            const mStr = isNaN(enDate[1]) ? enDate[1] : enDate[2];
            const dStr = isNaN(enDate[1]) ? enDate[2] : enDate[1];
            const mIdx = months.indexOf(mStr.toLowerCase().slice(0, 3));
            if (mIdx !== -1) {
                month = mIdx;
                day = parseInt(dStr, 10);
            }
        }

        if (month !== null && day !== null) {
            const target = new Date(ref.getFullYear(), month, day, hour, min, 0, 0);
            if (target.getTime() < refTimeMs - 86400000 * 30) target.setFullYear(target.getFullYear() + 1);
            return target.getTime();
        }

        const target = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate(), hour, min, 0, 0);
        if (/明天|明日|tomorrow/i.test(resetText) || target.getTime() <= refTimeMs - 60000) {
            target.setDate(target.getDate() + 1);
        }
        return target.getTime();
    }

    function calcRemainingParts(targetMs) {
        if (!targetMs) return null;
        const diffSec = Math.floor((targetMs - Date.now()) / 1000);
        if (diffSec <= 0) return { expired: true };
        return {
            expired: false,
            d: Math.floor(diffSec / 86400),
            h: Math.floor((diffSec % 86400) / 3600),
            m: Math.floor((diffSec % 3600) / 60),
            s: diffSec % 60
        };
    }

    function formatUltraCompactCountdown(targetMs) {
        const p = calcRemainingParts(targetMs);
        if (!p) return '';
        if (p.expired) return '已重置';
        if (p.d > 0) return `${p.d}d${p.h}h`;
        if (p.h > 0) return `${p.h}h${String(p.m).padStart(2, '0')}m`;
        return `${p.m}m${String(p.s).padStart(2, '0')}s`;
    }

    function formatDetailedCountdown(targetMs, rawClockStr) {
        const suffix = rawClockStr ? ` (${rawClockStr} 重置)` : '';
        const p = calcRemainingParts(targetMs);
        if (!p) return rawClockStr ? `重置时间：${rawClockStr}` : '重置时间：--';
        if (p.expired) return `已到达重置时间，可刷新同步${suffix}`;
        const msStr = `${String(p.m).padStart(2, '0')}分 ${String(p.s).padStart(2, '0')}秒${suffix}`;
        if (p.d > 0) return `剩余 ${p.d}天 ${p.h}小时 ${msStr}`;
        if (p.h > 0) return `剩余 ${p.h}小时 ${msStr}`;
        return `剩余 ${p.m}分 ${String(p.s).padStart(2, '0')}秒${suffix}`;
    }

    function formatEpochToRawClock(epochMs) {
        if (!epochMs) return '';
        const d = new Date(epochMs);
        const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
    }

    // =========================================================================
    // 4. 官方 /usage 页面纯只读 DOM 提取与广播
    // =========================================================================
    function extractMetricsFromDoc(doc, explicitCtx, sourceLabel = '官方页同步') {
        if (!doc || typeof doc.querySelector !== 'function') return null;
        const curNode = doc.querySelector('[data-testid="current-usage"], [data-test-id="current-usage"]');
        const weekNode = doc.querySelector('[data-testid="weekly-usage"], [data-test-id="weekly-usage"]');
        if (!curNode && !weekNode) return null;

        const nowMs = Date.now();
        const parseSection = (rootEl) => {
            if (!rootEl) return { pct: null, resetText: '重置时间：--', rawClock: '', resetAt: null };
            const rawText = rootEl.textContent || '';

            let pct = null;
            const textPctMatch = rawText.match(/(\d+(?:\.\d+)?)\s*%/);
            if (textPctMatch) {
                pct = parseFloat(textPctMatch[1]);
            } else {
                const barEl = rootEl.querySelector('[style*="--x-width"]');
                const stylePctMatch = barEl && (barEl.getAttribute('style') || '').match(/--x-width:\s*(\d+(?:\.\d+)?)%/);
                if (stylePctMatch) pct = parseFloat(stylePctMatch[1]);
            }

            let resetText = '重置时间：--';
            for (const leaf of rootEl.querySelectorAll('span, p, div')) {
                if (leaf.childElementCount === 0) {
                    const t = (leaf.textContent || '').trim();
                    if (/重置时间|Reset/i.test(t)) {
                        resetText = t;
                        break;
                    }
                }
            }
            if (resetText === '重置时间：--') {
                const fallbackMatch = rawText.match(/(?:重置时间\s*[：:]|Resets?\s*)[^\n]+/i);
                if (fallbackMatch) {
                    resetText = fallbackMatch[0].replace(/已使用.*$/, '').trim();
                }
            }
            const resetAt = parseResetToEpoch(resetText, nowMs);
            const tp = resetText.match(/(?:重置时间\s*[：:]|Resets?\s*(?:at\s*)?)\s*(.+)$/i);
            const rawClock = formatEpochToRawClock(resetAt) || (tp ? tp[1].trim() : '');

            return { pct, resetText, rawClock, resetAt };
        };

        const current = parseSection(curNode);
        const weekly = parseSection(weekNode);
        if (current.pct === null && weekly.pct === null) return null;

        let badgeStr = '';
        const h1 = doc.querySelector('header h1');
        if (h1 && h1.parentElement) {
            for (const sp of h1.parentElement.querySelectorAll('span')) {
                const txt = sp.childElementCount === 0 ? sp.textContent.trim() : '';
                if (txt) { badgeStr = txt; break; }
            }
        }

        const detectedCtx = resolveAccountContext(doc, doc.defaultView || pageWin);
        const finalCtx = explicitCtx && typeof explicitCtx === 'object' ? Object.assign({}, detectedCtx, explicitCtx) : detectedCtx;

        return {
            accountId: finalCtx.accountId,
            slotIndex: finalCtx.slotIndex,
            slotTag: finalCtx.slotTag,
            email: finalCtx.email || detectedCtx.email,
            displayLabel: finalCtx.displayLabel || detectedCtx.displayLabel,
            usageUrl: finalCtx.usageUrl,
            appUrl: finalCtx.appUrl,
            current,
            weekly,
            updatedStr: sourceLabel,
            badgeStr,
            domBadgeStr: badgeStr,
            timestamp: nowMs
        };
    }

    function captureUsageGqlProfileFromPerformance() {
        try {
            if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return;
            const entries = performance.getEntriesByType('resource');
            for (let i = entries.length - 1; i >= 0; i--) {
                const name = entries[i] && entries[i].name;
                if (!name || !name.includes('GEMINI_WEB_GRAPHQL/executeQuery') || !name.includes('includeUsageLimits')) continue;
                const u = new URL(name);
                const sig = u.searchParams.get('query_signature');
                const vars = u.searchParams.get('variables');
                if (sig) {
                    writeStore(GQL_PROFILE_KEY, {
                        querySignature: sig,
                        variables: vars || DEFAULT_GQL_PROFILE.variables,
                        updatedAt: Date.now()
                    }, true);
                    return;
                }
            }
        } catch (_) {}
    }

    function publishUsageData(payload, fromLiveOwner = false) {
        if (!payload || !payload.accountId) return;
        upsertRegistryEntry(payload, fromLiveOwner);
        writeStore(`${STORAGE_PREFIX}${payload.accountId}`, payload, true);
        if (bc) {
            try { bc.postMessage({ type: 'GEMINI_HUD_DATA', payload }); } catch (_) {}
        }
    }

    // =========================================================================
    // 模式 A：官方 /usage 页面 —— 零网络劫持、纯只读 DOM 提取与签名自校准
    // =========================================================================
    if (isUsagePage) {
        const pageCtx = resolveAccountContext(document, pageWin);
        const syncIntent = consumeLocalSyncIntent(pageCtx.slotIndex);
        const shouldAutoClose = !!syncIntent;

        let completed = false;
        let obs = null;
        let timer = null;

        const cleanupObserver = () => {
            if (timer) { clearInterval(timer); timer = null; }
            if (obs) { obs.disconnect(); obs = null; }
        };

        const tryExtractAndPublish = () => {
            if (completed) return;
            const liveCtx = resolveAccountContext(document, pageWin);
            if (!liveCtx.email && !liveCtx.gaiaId && syncIntent && syncIntent.accountId) {
                liveCtx.accountId = syncIntent.accountId;
            }
            const data = extractMetricsFromDoc(document, liveCtx, shouldAutoClose ? '官方后台页' : '官方原生页');
            if (!data) return;

            completed = true;
            cleanupObserver();
            captureUsageGqlProfileFromPerformance();
            publishUsageData(data, Boolean(liveCtx.email || liveCtx.gaiaId));

            if (shouldAutoClose && document.visibilityState === 'hidden') {
                setTimeout(() => {
                    try { window.close(); } catch (_) {}
                }, 150);
            }
        };

        obs = new MutationObserver(tryExtractAndPublish);
        obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
        timer = setInterval(tryExtractAndPublish, 200);
        tryExtractAndPublish();

        setTimeout(() => {
            cleanupObserver();
            if (shouldAutoClose && !completed && document.visibilityState === 'hidden') {
                try { window.close(); } catch (_) {}
            }
        }, SYNC_TAB_TIMEOUT_MS);
        return;
    }

    // =========================================================================
    // 模式 B：Gemini 聊天主页面（新版 StyleX UI + 旧版 Angular 兜底）
    // =========================================================================
    if (window.self !== window.top) return;

    let currentCtx = resolveAccountContext(document, pageWin);
    registerAccountVisited(currentCtx);

    const defaultConfig = {
        intervalSec: 0,
        refreshOnSend: true,
        warnThreshold: 70,
        dangerThreshold: 90
    };

    const config = Object.assign({}, defaultConfig, readStore(CFG_STORAGE_KEY, {}, false));
    if (config.intervalSec > 0 && config.intervalSec < 300) {
        config.intervalSec = 300;
    }
    const saveConfig = () => writeStore(CFG_STORAGE_KEY, config, false);

    function getSeverityLevel(pct) {
        if (pct === null || pct === undefined || isNaN(pct)) return 'normal';
        if (pct >= config.dangerThreshold) return 'danger';
        if (pct >= config.warnThreshold) return 'warn';
        return 'normal';
    }

    function detectLightTheme() {
        const candidates = [document.body, document.documentElement];
        for (const node of candidates) {
            if (!node) continue;
            const bg = getComputedStyle(node).backgroundColor || '';
            const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
            if (!m) continue;
            const alpha = m[4] !== undefined ? parseFloat(m[4]) : 1;
            if (alpha < 0.1) continue;
            const lum = 0.299 * parseInt(m[1], 10) + 0.587 * parseInt(m[2], 10) + 0.114 * parseInt(m[3], 10);
            return lum > 140;
        }
        return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
    }

    function el(tag, attrs = {}, children = []) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) {
            if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
            else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
            else if (k === 'text') node.textContent = v;
            else node.setAttribute(k, v);
        }
        for (const child of children) {
            if (child) node.appendChild(child);
        }
        return node;
    }

    // -------------------------------------------------------------------------
    // 宿主 1：底部微缩说明条（位于免责声明上方，不挤占输入框内部空间）
    // -------------------------------------------------------------------------
    const pillHost = el('div', {
        id: 'gemini-usage-pill-host',
        style: {
            position: 'relative',
            zIndex: '5',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            width: '100%',
            margin: '3px 0 0 0',
            lineHeight: '1',
            pointerEvents: 'none',
            boxSizing: 'border-box'
        }
    });
    const pillShadow = pillHost.attachShadow({ mode: 'open' });

    const pillStyle = el('style', {
        text: `
            :host { font-family: 'Google Sans', Roboto, -apple-system, BlinkMacSystemFont, sans-serif; font-size: 11px; user-select: none; }
            .usage-pill {
                pointer-events: auto;
                position: relative; display: inline-flex; align-items: center; gap: 6px;
                height: 18px; padding: 0 8px; border-radius: 999px;
                background: rgba(168, 199, 250, 0.06); border: 1px solid rgba(168, 199, 250, 0.14);
                color: #9aa0a6; cursor: pointer; transition: background 0.2s, border-color 0.2s, color 0.2s;
                white-space: nowrap; box-sizing: border-box; line-height: 1;
            }
            .usage-pill:hover { background: rgba(168, 199, 250, 0.15); border-color: rgba(168, 199, 250, 0.36); color: #e3e3e3; }
            .usage-pill.level-warn { background: rgba(251, 188, 4, 0.1); border-color: rgba(252, 201, 52, 0.42); color: #fde293; }
            .usage-pill.level-danger {
                background: rgba(234, 67, 53, 0.13); border-color: rgba(242, 139, 130, 0.65); color: #f28b82;
                animation: softPulse 2s infinite ease-in-out;
            }
            .usage-pill.theme-light {
                background: rgba(11, 87, 208, 0.04); border-color: rgba(11, 87, 208, 0.14); color: #5f6368;
            }
            .usage-pill.theme-light:hover { background: rgba(11, 87, 208, 0.09); border-color: rgba(11, 87, 208, 0.3); color: #1f1f1f; }
            .usage-pill.theme-light.level-warn { background: rgba(251, 188, 4, 0.1); border-color: rgba(227, 116, 0, 0.42); color: #b06000; }
            .usage-pill.theme-light.level-danger { background: rgba(234, 67, 53, 0.1); border-color: rgba(197, 34, 31, 0.6); color: #c5221f; }
            @keyframes softPulse {
                0%, 100% { box-shadow: 0 0 0 0 rgba(242, 139, 130, 0); }
                50% { box-shadow: 0 0 8px 1px rgba(242, 139, 130, 0.32); }
            }
            .sync-dot { display: none; width: 6px; height: 6px; border-radius: 50%; background: #a8c7fa; flex-shrink: 0; }
            .usage-pill.theme-light .sync-dot { background: #0b57d0; }
            .sync-dot.loading { display: inline-block; animation: blink 0.8s infinite ease-in-out; }
            @keyframes blink {
                0%, 100% { opacity: 0.25; transform: scale(0.8); }
                50% { opacity: 1; transform: scale(1.15); }
            }
            .metric-group { display: inline-flex; align-items: baseline; gap: 3px; }
            .metric-label { opacity: 0.72; font-size: 10.5px; }
            .metric-val { font-weight: 600; font-variant-numeric: tabular-nums; color: #e3e3e3; transition: color 0.2s; }
            .usage-pill.theme-light .metric-val { color: #1f1f1f; }
            .metric-val.level-warn { color: #fcc934; }
            .metric-val.level-danger { color: #ff6b6b; font-weight: 700; }
            .usage-pill.theme-light .metric-val.level-warn { color: #c26401; }
            .usage-pill.theme-light .metric-val.level-danger { color: #c5221f; }
            .countdown-inline { opacity: 0.85; font-size: 10.5px; font-variant-numeric: tabular-nums; margin-left: 1px; }
            .sep { opacity: 0.35; font-size: 10px; }
        `
    });

    const syncDot = el('span', { class: 'sync-dot' });
    const curValText = el('span', { class: 'metric-val', text: '--%' });
    const curCountdownText = el('span', { class: 'countdown-inline', text: '' });
    const weekValText = el('span', { class: 'metric-val', text: '--%' });
    const weekCountdownText = el('span', { class: 'countdown-inline', text: '' });

    const pill = el('div', {
        class: 'usage-pill',
        role: 'button',
        tabindex: '0',
        title: '左键：展开面板 | Alt+左键：静默刷新当前号 | Ctrl/Cmd+Alt+左键：静默同步已登记账号'
    }, [
        syncDot,
        el('div', { class: 'metric-group' }, [el('span', { class: 'metric-label', text: '5h配额' }), curValText, curCountdownText]),
        el('span', { class: 'sep', text: '·' }),
        el('div', { class: 'metric-group' }, [el('span', { class: 'metric-label', text: '周配额' }), weekValText, weekCountdownText])
    ]);

    pillShadow.append(pillStyle, pill);

    // -------------------------------------------------------------------------
    // 宿主 1B：环绕整个输入框的 SVG 进度环
    // -------------------------------------------------------------------------
    const SVG_NS = 'http://www.w3.org/2000/svg';
    function svgEl(tag, attrs = {}) {
        const node = document.createElementNS(SVG_NS, tag);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
        return node;
    }

    const ringHost = el('div', {
        id: 'gemini-usage-ring-host',
        style: {
            position: 'absolute',
            left: '0px',
            top: '0px',
            width: '0px',
            height: '0px',
            pointerEvents: 'none',
            zIndex: '2',
            overflow: 'visible'
        }
    });
    const ringShadow = ringHost.attachShadow({ mode: 'open' });

    const ringStyle = el('style', {
        text: `
            :host { display: block; width: 100%; height: 100%; pointer-events: none; }
            .ring-wrap {
                --ring-track: rgba(168, 199, 250, 0.14);
                --ring-c1: #a8c7fa;
                --ring-c2: #6dd58c;
                --ring-glow: rgba(109, 213, 140, 0.25);
                width: 100%; height: 100%; pointer-events: none;
            }
            .ring-wrap.theme-light {
                --ring-track: rgba(11, 87, 208, 0.1);
                --ring-c1: #1a73e8;
                --ring-c2: #188038;
                --ring-glow: rgba(24, 128, 56, 0.2);
            }
            .ring-wrap.level-warn {
                --ring-c1: #fde293;
                --ring-c2: #fbbc04;
                --ring-glow: rgba(251, 188, 4, 0.35);
            }
            .ring-wrap.theme-light.level-warn {
                --ring-c1: #f9ab00;
                --ring-c2: #e37400;
                --ring-glow: rgba(227, 116, 0, 0.28);
            }
            .ring-wrap.level-danger {
                --ring-c1: #f28b82;
                --ring-c2: #ea4335;
                --ring-glow: rgba(234, 67, 53, 0.45);
            }
            .ring-wrap.theme-light.level-danger {
                --ring-c1: #ea4335;
                --ring-c2: #c5221f;
                --ring-glow: rgba(197, 34, 31, 0.35);
            }
            .ring-svg { display: block; overflow: visible; }
            .ring-track {
                fill: none;
                stroke: var(--ring-track);
                stroke-width: 1.5;
                transition: stroke 0.25s ease;
            }
            .ring-progress {
                fill: none;
                stroke: url(#gemini-hud-ring-grad);
                stroke-width: 2.25;
                stroke-linecap: round;
                transition: stroke-dashoffset 0.35s ease, opacity 0.25s ease, filter 0.25s ease;
                filter: drop-shadow(0 0 3px var(--ring-glow));
            }
            .ring-wrap.level-danger .ring-progress {
                animation: ringPulse 2s infinite ease-in-out;
            }
            @keyframes ringPulse {
                0%, 100% { filter: drop-shadow(0 0 2px var(--ring-glow)); }
                50% { filter: drop-shadow(0 0 7px var(--ring-glow)); }
            }
        `
    });

    const ringGrad = svgEl('linearGradient', { id: 'gemini-hud-ring-grad', x1: '0%', y1: '0%', x2: '100%', y2: '100%' });
    const ringStop1 = svgEl('stop', { offset: '0%', 'stop-color': 'var(--ring-c1)' });
    const ringStop2 = svgEl('stop', { offset: '100%', 'stop-color': 'var(--ring-c2)' });
    ringGrad.append(ringStop1, ringStop2);
    const ringDefs = svgEl('defs');
    ringDefs.appendChild(ringGrad);

    const ringTrack = svgEl('path', { class: 'ring-track' });
    const ringProgress = svgEl('path', {
        class: 'ring-progress',
        pathLength: '100',
        'stroke-dasharray': '100',
        'stroke-dashoffset': '100',
        opacity: '0'
    });
    const ringSvg = svgEl('svg', { class: 'ring-svg', 'aria-hidden': 'true' });
    ringSvg.append(ringDefs, ringTrack, ringProgress);

    const ringWrap = el('div', { class: 'ring-wrap' }, [ringSvg]);
    ringShadow.append(ringStyle, ringWrap);

    let lastRingPct = null;
    let lastRingLevel = 'normal';

    function updateRingVisual(pct, level) {
        lastRingPct = pct;
        lastRingLevel = level || 'normal';
        ringWrap.className = `ring-wrap level-${lastRingLevel}${isLightTheme ? ' theme-light' : ''}`;
        if (pct === null || pct === undefined || isNaN(pct) || pct <= 0) {
            ringProgress.setAttribute('stroke-dashoffset', '100');
            ringProgress.setAttribute('opacity', '0');
        } else {
            const clamped = Math.max(0, Math.min(100, pct));
            ringProgress.setAttribute('stroke-dashoffset', String(100 - clamped));
            ringProgress.setAttribute('opacity', '1');
        }
    }

    // -------------------------------------------------------------------------
    // 宿主 2：顶层弹窗宿主（跟随明/暗色主题）
    // -------------------------------------------------------------------------
    const popoverHost = el('div', {
        id: 'gemini-usage-popover-portal',
        style: { position: 'fixed', left: '0px', top: '0px', width: '0px', height: '0px', overflow: 'visible', zIndex: '2147483647', pointerEvents: 'none' }
    });
    if (document.body) document.body.appendChild(popoverHost);
    const popoverShadow = popoverHost.attachShadow({ mode: 'open' });

    const popoverStyle = el('style', {
        text: `
            :host { font-family: 'Google Sans', Roboto, -apple-system, BlinkMacSystemFont, sans-serif; font-size: 12px; user-select: none; }
            .popover {
                --bg: #1e1f20; --bg-card: #282a2c; --bg-sub: #232426; --bg-hover: #2c2e30;
                --text: #e3e3e3; --text-muted: #9aa0a6; --text-sub: #c4c7c5;
                --border: #444746; --divider: #333537; --bar-track: #3c4043;
                --accent: #a8c7fa; --accent-bg: rgba(168, 199, 250, 0.1); --accent-border: rgba(168, 199, 250, 0.35);
                --badge-bg: #a8c7fa; --badge-text: #062e6f;
                --ok: #6dd58c; --warn: #fcc934; --danger: #ff6b6b; --danger-line: #ff5252;
                --shadow: 0 12px 36px rgba(0, 0, 0, 0.65);

                position: fixed; z-index: 2147483647; width: 352px; max-height: calc(100vh - 24px); overflow-y: auto;
                background: var(--bg); color: var(--text);
                border: 1px solid var(--border); border-radius: 14px; box-shadow: var(--shadow);
                padding: 13px; display: none; flex-direction: column; gap: 9px; pointer-events: auto; box-sizing: border-box;
            }
            .popover.theme-light {
                --bg: #ffffff; --bg-card: #f0f4f9; --bg-sub: #f8f9fa; --bg-hover: #edf2fa;
                --text: #1f1f1f; --text-muted: #5f6368; --text-sub: #444746;
                --border: #dadce0; --divider: #e3e3e3; --bar-track: #dde3ea;
                --accent: #0b57d0; --accent-bg: rgba(11, 87, 208, 0.08); --accent-border: rgba(11, 87, 208, 0.32);
                --badge-bg: #d3e3fd; --badge-text: #041e49;
                --ok: #137333; --warn: #b06000; --danger: #c5221f; --danger-line: #d93025;
                --shadow: 0 12px 32px rgba(0, 0, 0, 0.16);
            }
            .popover.open { display: flex; animation: popFadeIn 0.15s cubic-bezier(0.2, 0, 0, 1); }
            @keyframes popFadeIn { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: translateY(0); } }
            .pop-header { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--divider); padding-bottom: 8px; }
            .pop-title { display: flex; align-items: center; gap: 5px; font-weight: 600; font-size: 12.5px; overflow: hidden; }
            .badge { background: var(--badge-bg); color: var(--badge-text); font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 5px; flex-shrink: 0; }
            .acc-tag {
                background: var(--divider); color: var(--text-sub); font-size: 10px; font-weight: 500; padding: 1px 5px;
                border-radius: 5px; max-width: 125px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
            }
            .header-actions { display: flex; align-items: center; gap: 7px; flex-shrink: 0; }
            .refresh-btn, .mini-btn, .sync-all-btn {
                background: var(--bg-card); color: var(--text); border: 1px solid var(--border); border-radius: 6px;
                padding: 2px 7px; font-size: 11px; cursor: pointer; transition: all 0.15s;
            }
            .refresh-btn:hover, .mini-btn:hover { background: var(--bg-hover); }
            .mini-btn { padding: 1px 6px; font-size: 10px; color: var(--text-muted); }
            .sync-all-btn {
                padding: 1px 7px; font-size: 10px; color: var(--accent);
                background: var(--accent-bg); border-color: var(--accent-border); font-weight: 500;
            }
            .sync-all-btn:hover { opacity: 0.88; }
            .sync-all-btn.busy, .refresh-btn.busy { opacity: 0.6; pointer-events: none; }
            .pop-link { color: var(--accent); text-decoration: none; font-size: 11px; }
            .pop-link:hover { text-decoration: underline; }
            .quota-box {
                background: var(--bg-card); border-radius: 8px; padding: 8px 11px; display: flex;
                flex-direction: column; gap: 5px; border-left: 3px solid var(--ok); transition: border-color 0.25s;
            }
            .quota-box.level-warn { border-left-color: var(--warn); }
            .quota-box.level-danger { border-left-color: var(--danger-line); background: rgba(234, 67, 53, 0.08); }
            .quota-row { display: flex; justify-content: space-between; align-items: center; font-size: 12px; }
            .quota-pct { font-weight: 600; color: var(--ok); }
            .quota-pct.level-warn { color: var(--warn); }
            .quota-pct.level-danger { color: var(--danger); }
            .bar-track { height: 5px; background: var(--bar-track); border-radius: 3px; overflow: hidden; }
            .bar-fill { height: 100%; background: linear-gradient(90deg, var(--accent), var(--ok)); transition: width 0.3s, background 0.25s; }
            .bar-fill.level-warn { background: linear-gradient(90deg, #fde293, #fbbc04); }
            .bar-fill.level-danger { background: linear-gradient(90deg, #f28b82, #ea4335); }
            .quota-reset { font-size: 11px; color: var(--text-sub); font-variant-numeric: tabular-nums; }
            .multi-acc-section {
                background: var(--bg-sub); border: 1px solid var(--divider); border-radius: 8px;
                padding: 7px 9px; display: flex; flex-direction: column; gap: 5px;
            }
            .multi-acc-header {
                display: flex; justify-content: space-between; align-items: center;
                font-size: 11px; color: var(--text-muted); padding-bottom: 4px; border-bottom: 1px dashed var(--divider);
            }
            .multi-acc-actions { display: flex; align-items: center; gap: 5px; }
            .multi-acc-list { display: flex; flex-direction: column; gap: 4px; max-height: 132px; overflow-y: auto; }
            .multi-acc-list::-webkit-scrollbar { width: 4px; }
            .multi-acc-list::-webkit-scrollbar-thumb { background: var(--border); border-radius: 2px; }
            .acc-row {
                display: flex; justify-content: space-between; align-items: center; padding: 4px 6px;
                border-radius: 6px; background: var(--bg); border: 1px solid transparent; cursor: pointer;
                transition: background 0.15s, border-color 0.15s; font-size: 11px; font-variant-numeric: tabular-nums;
            }
            .acc-row:hover { background: var(--bg-hover); border-color: var(--border); }
            .acc-row.current { background: var(--accent-bg); border-color: var(--accent-border); }
            .acc-row-left { display: flex; align-items: center; gap: 5px; min-width: 0; flex: 1; }
            .acc-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--text-muted); flex-shrink: 0; }
            .acc-row.current .acc-dot { background: var(--ok); box-shadow: 0 0 5px rgba(109, 213, 140, 0.7); }
            .acc-name { color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 126px; }
            .acc-row-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
            .acc-metric { display: inline-flex; align-items: baseline; gap: 2px; }
            .acc-k { color: var(--text-muted); font-size: 10px; }
            .acc-v { font-weight: 600; color: var(--ok); }
            .acc-v.level-warn { color: var(--warn); }
            .acc-v.level-danger { color: var(--danger); }
            .acc-cd { color: var(--text-muted); font-size: 10px; margin-left: 1px; }
            .settings-box { background: var(--bg-sub); border: 1px solid var(--divider); border-radius: 8px; padding: 6px 10px; display: flex; flex-direction: column; gap: 5px; font-size: 11px; color: var(--text-sub); }
            .settings-row { display: flex; justify-content: space-between; align-items: center; }
            .num-input { width: 42px; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 4px; padding: 2px 4px; font-size: 11px; text-align: center; }
            .pop-footer {
                display: flex; justify-content: space-between; align-items: center; gap: 8px;
                border-top: 1px solid var(--divider); padding-top: 7px; font-size: 11px; color: var(--text-muted);
            }
            .pop-status {
                flex: 1; min-width: 0; white-space: nowrap; overflow: hidden;
                text-overflow: ellipsis; font-variant-numeric: tabular-nums;
            }
            .ctrl-row { display: flex; align-items: center; gap: 6px; flex-shrink: 0; white-space: nowrap; }
            select, input[type="checkbox"] { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 4px; font-size: 11px; padding: 2px 4px; cursor: pointer; }
        `
    });

    function createQuotaCard(titleText) {
        const box = el('div', { class: 'quota-box' });
        const pct = el('span', { class: 'quota-pct', text: '已使用 --%' });
        const bar = el('div', { class: 'bar-fill', style: { width: '0%' } });
        const reset = el('div', { class: 'quota-reset', text: '点击「↻ 当前」或打开原生用量页同步' });
        box.append(
            el('div', { class: 'quota-row' }, [el('strong', { text: titleText }), pct]),
            el('div', { class: 'bar-track' }, [bar]),
            reset
        );
        return { box, pct, bar, reset };
    }

    const planBadge = el('span', { class: 'badge', text: '--' });
    const accountBadge = el('span', { class: 'acc-tag', title: currentCtx.email || currentCtx.accountId, text: currentCtx.displayLabel });
    const popRefreshBtn = el('button', {
        type: 'button',
        class: 'refresh-btn',
        title: '静默刷新当前账号配额（若签名失效自动通过官方页校准）',
        text: '↻ 当前',
        onClick: (e) => {
            e.stopPropagation();
            triggerUsageSync({ manual: true });
        }
    });
    const openUsageLink = el('a', {
        class: 'pop-link',
        href: currentCtx.usageUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: '原生页 ↗',
        onClick: () => clearLocalSyncIntent(currentCtx.slotIndex)
    });

    const curCard = createQuotaCard('当前用量 (5h 周期)');
    const weekCard = createQuotaCard('每周限额');

    const multiAccTitleSpan = el('span', { text: '已登记账号总览 (1)' });
    const syncRegisteredBtn = el('button', {
        type: 'button',
        class: 'sync-all-btn',
        title: '静默同步所有已访问登记过的账号配额，绝不盲扫未登录槽位',
        text: '↻ 同步已登记',
        onClick: (e) => {
            e.stopPropagation();
            triggerRegisteredAccountsSync();
        }
    });
    const clearOtherAccBtn = el('button', {
        type: 'button',
        class: 'mini-btn',
        title: '仅保留当前账号，清理其他历史账号缓存记录',
        text: '清理其他',
        onClick: (e) => {
            e.stopPropagation();
            const reg = readAccountRegistry();
            writeAccountRegistry(reg[currentCtx.accountId] ? { [currentCtx.accountId]: reg[currentCtx.accountId] } : {});
            renderMultiAccountList();
        }
    });
    const multiAccListEl = el('div', { class: 'multi-acc-list' });
    const multiAccSection = el('div', { class: 'multi-acc-section' }, [
        el('div', { class: 'multi-acc-header' }, [multiAccTitleSpan, el('div', { class: 'multi-acc-actions' }, [syncRegisteredBtn, clearOtherAccBtn])]),
        multiAccListEl
    ]);

    const warnInput = el('input', {
        type: 'number', class: 'num-input', min: '5', max: '94', value: String(config.warnThreshold),
        onChange: (e) => {
            const val = Math.max(5, Math.min(94, parseInt(e.target.value, 10) || 70));
            config.warnThreshold = Math.min(val, config.dangerThreshold - 1);
            e.target.value = String(config.warnThreshold);
            saveConfig();
            if (lastMetricsData) renderMetricsToUI(lastMetricsData);
        }
    });
    const dangerInput = el('input', {
        type: 'number', class: 'num-input', min: '10', max: '99', value: String(config.dangerThreshold),
        onChange: (e) => {
            const val = Math.max(10, Math.min(99, parseInt(e.target.value, 10) || 90));
            config.dangerThreshold = Math.max(val, config.warnThreshold + 1);
            e.target.value = String(config.dangerThreshold);
            saveConfig();
            if (lastMetricsData) renderMetricsToUI(lastMetricsData);
        }
    });

    const settingsBox = el('div', { class: 'settings-box' }, [
        el('div', { class: 'settings-row' }, [
            el('span', { text: '动态变色阈值 (%)' }),
            el('div', { class: 'ctrl-row' }, [
                el('span', { style: { color: '#d9822b' }, text: '预警≥' }), warnInput,
                el('span', { style: { color: '#e04f4f' }, text: '高危≥' }), dangerInput
            ])
        ])
    ]);

    const popUpdatedText = el('span', { class: 'pop-status', text: '等待同步...', title: `版本: ${SCRIPT_VERSION}` });
    function setFooterStatus(text, channelStr = '') {
        const display = text.includes(SCRIPT_VERSION) ? text : `${text} · ${SCRIPT_VERSION}`;
        popUpdatedText.textContent = display;
        popUpdatedText.title = channelStr ? `${display} | 通道: ${channelStr}` : display;
    }

    const intervalSelect = el('select', {
        title: '定时同步频率（默认关闭以减少后台请求）',
        onChange: (e) => {
            config.intervalSec = parseInt(e.target.value, 10);
            saveConfig();
            setupAutoRefresh();
        }
    }, [
        el('option', { value: '0', text: '定时: 关' }),
        el('option', { value: '300', text: '定时: 5m' }),
        el('option', { value: '900', text: '定时: 15m' }),
        el('option', { value: '1800', text: '定时: 30m' })
    ]);
    intervalSelect.value = String(config.intervalSec);

    const sendTriggerChk = el('input', {
        type: 'checkbox',
        onChange: (e) => { config.refreshOnSend = e.target.checked; saveConfig(); }
    });
    sendTriggerChk.checked = !!config.refreshOnSend;

    const popover = el('div', { class: 'popover' }, [
        el('div', { class: 'pop-header' }, [
            el('div', { class: 'pop-title' }, [el('span', { text: '用量监控' }), planBadge, accountBadge]),
            el('div', { class: 'header-actions' }, [popRefreshBtn, openUsageLink])
        ]),
        curCard.box,
        weekCard.box,
        multiAccSection,
        settingsBox,
        el('div', { class: 'pop-footer' }, [
            popUpdatedText,
            el('div', { class: 'ctrl-row' }, [
                el('label', { style: { display: 'flex', alignItems: 'center', gap: '3px', cursor: 'pointer' } }, [sendTriggerChk, el('span', { text: '回答完刷新' })]),
                intervalSelect
            ])
        ])
    ]);

    popoverShadow.append(popoverStyle, popover);

    let isLightTheme = false;
    function syncThemeClasses() {
        const nextLight = detectLightTheme();
        if (nextLight === isLightTheme && pill.classList.contains('theme-light') === nextLight) return;
        isLightTheme = nextLight;
        pill.classList.toggle('theme-light', isLightTheme);
        popover.classList.toggle('theme-light', isLightTheme);
        ringWrap.classList.toggle('theme-light', isLightTheme);
    }
    syncThemeClasses();

    if (window.matchMedia) {
        try {
            window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', syncThemeClasses);
        } catch (_) {}
    }
    const themeAttrObserver = new MutationObserver(() => syncThemeClasses());
    if (document.documentElement) {
        themeAttrObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    }
    if (document.body) {
        themeAttrObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    }

    function updatePopoverPosition() {
        const rect = pill.getBoundingClientRect();
        const centeredLeft = rect.left + rect.width / 2 - 176;
        popover.style.left = `${Math.max(12, Math.min(window.innerWidth - 364, centeredLeft))}px`;
        if (rect.top > 340) {
            popover.style.bottom = `${window.innerHeight - rect.top + 10}px`;
            popover.style.top = 'auto';
        } else {
            popover.style.top = `${rect.bottom + 10}px`;
            popover.style.bottom = 'auto';
        }
    }

    pill.addEventListener('mousedown', (e) => {
        e.stopPropagation();
    });

    pill.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        syncThemeClasses();
        if (e.altKey && (e.ctrlKey || e.metaKey)) return triggerRegisteredAccountsSync();
        if (e.altKey) return triggerUsageSync({ manual: true });
        if (popover.classList.toggle('open')) {
            renderMultiAccountList();
            updatePopoverPosition();
            scheduleNextTick(true);
        }
    });

    pill.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            pill.click();
        }
    });

    window.addEventListener('resize', () => {
        updateRingGeometry();
        if (popover.classList.contains('open')) updatePopoverPosition();
    });

    document.addEventListener('click', (e) => {
        if (!popover.classList.contains('open')) return;
        const path = e.composedPath ? e.composedPath() : [];
        if (!path.includes(pillHost) && !path.includes(popoverHost)) popover.classList.remove('open');
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && popover.classList.contains('open')) {
            popover.classList.remove('open');
        }
    });

    // =========================================================================
    // 5. 多账号总览渲染与本地自适应倒计时
    // =========================================================================
    let lastMetricsData = null;
    let lastAutoResetSyncAt = 0;
    let countdownTimerId = null;

    function getLevelTag(level) {
        return level === 'danger' ? ' [额度告急]' : (level === 'warn' ? ' [接近限额]' : '');
    }

    function renderMultiAccountList() {
        const reg = readAccountRegistry();
        const entries = Object.values(reg).sort((a, b) => {
            if (a.accountId === currentCtx.accountId) return -1;
            if (b.accountId === currentCtx.accountId) return 1;
            return (a.slotIndex ?? 99) - (b.slotIndex ?? 99);
        });

        multiAccTitleSpan.textContent = `已登记账号总览 (${entries.length})`;
        multiAccListEl.replaceChildren();

        if (entries.length === 0) {
            multiAccListEl.appendChild(
                el('div', { style: { color: 'var(--text-muted)', fontSize: '11px', padding: '2px 4px' }, text: '打开其他已登录的 Gemini 账号页即自动登记' })
            );
            return;
        }

        for (const item of entries) {
            const isCur = item.accountId === currentCtx.accountId;
            const cPct = item.current ? item.current.pct : null;
            const wPct = item.weekly ? item.weekly.pct : null;
            const cLevel = getSeverityLevel(cPct);
            const wLevel = getSeverityLevel(wPct);
            const cResetAt = item.current ? item.current.resetAt : null;
            const wResetAt = item.weekly ? item.weekly.resetAt : null;
            const cdStr = formatUltraCompactCountdown(cResetAt);
            const wCdStr = formatUltraCompactCountdown(wResetAt);

            let syncInfo = '尚未同步';
            if (item.timestamp) {
                const timeStr = new Date(item.timestamp).toTimeString().slice(0, 8);
                const diffSec = Math.max(0, Math.floor((Date.now() - item.timestamp) / 1000));
                const ageStr = diffSec < 5
                    ? '刚刚'
                    : (diffSec < 60
                        ? `${diffSec}秒前`
                        : (diffSec < 3600 ? `${Math.floor(diffSec / 60)}分钟前` : `${Math.floor(diffSec / 3600)}小时前`));
                syncInfo = `更新于 ${timeStr} (${ageStr})`;
            }
            const weekTip = wCdStr ? ` | 周重置: ${wCdStr}` : '';
            const hasValidSlot = Number.isInteger(item.slotIndex);

            multiAccListEl.appendChild(el('div', {
                class: `acc-row${isCur ? ' current' : ''}`,
                title: isCur
                    ? `${item.email || item.accountId} | ${syncInfo}${weekTip}\n(当前账号，点击立即静默刷新)`
                    : `${item.email || item.accountId} | ${syncInfo}${weekTip}\n${hasValidSlot ? '(左键打开对话页 | Alt+左键打开官方用量页)' : '(该槽位已切换为其他账号，重新登录该账号后自动关联)'}`,
                onClick: (e) => {
                    e.stopPropagation();
                    if (isCur) {
                        triggerUsageSync({ manual: true });
                    } else if (hasValidSlot) {
                        if (e.altKey) clearLocalSyncIntent(item.slotIndex);
                        window.open(e.altKey ? (item.usageUrl || '/usage') : (item.appUrl || '/app'), '_blank', 'noopener');
                    }
                }
            }, [
                el('div', { class: 'acc-row-left' }, [
                    el('span', { class: 'acc-dot' }),
                    el('span', { class: 'acc-name', text: item.displayLabel || item.accountId })
                ]),
                el('div', { class: 'acc-row-right' }, [
                    el('span', { class: 'acc-metric' }, [
                        el('span', { class: 'acc-k', text: '5h' }),
                        el('span', { class: `acc-v level-${cLevel}`, text: cPct !== null ? `${cPct}%` : '--%' }),
                        el('span', { class: 'acc-cd', 'data-reset-at': cResetAt ? String(cResetAt) : '', text: cdStr ? `(${cdStr})` : '' })
                    ]),
                    el('span', { class: 'acc-metric' }, [
                        el('span', { class: 'acc-k', text: '周' }),
                        el('span', { class: `acc-v level-${wLevel}`, text: wPct !== null ? `${wPct}%` : '--%' })
                    ])
                ])
            ]));
        }
    }

    function resetUIForAccountSwitch() {
        lastMetricsData = null;
        curValText.textContent = '--%';
        curValText.className = 'metric-val';
        curCountdownText.textContent = '';
        curCountdownText.style.color = '';
        weekValText.textContent = '--%';
        weekValText.className = 'metric-val';
        weekCountdownText.textContent = '';
        weekCountdownText.style.color = '';
        updateRingVisual(null, 'normal');
        pill.className = `usage-pill${isLightTheme ? ' theme-light' : ''}`;
        planBadge.textContent = '--';
        accountBadge.textContent = currentCtx.displayLabel;
        accountBadge.title = currentCtx.email || currentCtx.accountId;
        openUsageLink.href = currentCtx.usageUrl;
        setFooterStatus(`已切换至 ${currentCtx.slotTag}`);
        renderMultiAccountList();
    }

    function applyCardMetrics(card, valTextEl, pct, level) {
        if (pct === null || pct === undefined || isNaN(pct)) {
            valTextEl.textContent = '--%';
            valTextEl.className = 'metric-val';
            card.box.className = 'quota-box';
            card.pct.textContent = '已使用 --%';
            card.pct.className = 'quota-pct';
            card.bar.style.width = '0%';
            card.bar.className = 'bar-fill';
            return;
        }
        valTextEl.textContent = `${pct}%`;
        valTextEl.className = `metric-val level-${level}`;
        card.box.className = `quota-box level-${level}`;
        card.pct.textContent = `已使用 ${pct}%${getLevelTag(level)}`;
        card.pct.className = `quota-pct level-${level}`;
        card.bar.style.width = `${Math.min(100, pct)}%`;
        card.bar.className = `bar-fill level-${level}`;
    }

    function renderMetricsToUI(data) {
        if (!data || !data.current || !data.weekly) return;

        refreshAccountContextIfNeeded();
        if (popover.classList.contains('open')) renderMultiAccountList();
        if (data.accountId && data.accountId !== currentCtx.accountId) return;

        const refTs = data.timestamp || Date.now();
        if (!data.current.resetAt && data.current.resetText) data.current.resetAt = parseResetToEpoch(data.current.resetText, refTs);
        if (!data.weekly.resetAt && data.weekly.resetText) data.weekly.resetAt = parseResetToEpoch(data.weekly.resetText, refTs);
        if (data.current.resetAt) data.current.rawClock = formatEpochToRawClock(data.current.resetAt);
        if (data.weekly.resetAt) data.weekly.rawClock = formatEpochToRawClock(data.weekly.resetAt);

        lastMetricsData = data;
        const curPct = data.current.pct;
        const weekPct = data.weekly.pct;
        const curLevel = getSeverityLevel(curPct);
        const weekLevel = getSeverityLevel(weekPct);
        const overallLevel = getSeverityLevel(Math.max(curPct ?? 0, weekPct ?? 0));

        if (!isSyncing && !isBatchSyncing) syncDot.classList.remove('loading');
        pill.className = `usage-pill level-${overallLevel}${isLightTheme ? ' theme-light' : ''}`;
        planBadge.textContent = data.badgeStr || '--';
        accountBadge.textContent = currentCtx.displayLabel;
        accountBadge.title = currentCtx.email || currentCtx.accountId;

        if (curPct !== null) {
            updateRingVisual(curPct, curLevel);
        } else if (weekPct !== null) {
            updateRingVisual(weekPct, weekLevel);
        }
        applyCardMetrics(curCard, curValText, curPct, curLevel);
        applyCardMetrics(weekCard, weekValText, weekPct, weekLevel);

        const timeStr = (data.timestamp ? new Date(data.timestamp) : new Date()).toTimeString().slice(0, 8);
        if (!isBatchSyncing) {
            setFooterStatus(`更新于 ${timeStr}`, data.updatedStr || '官方页同步');
        }
        scheduleNextTick(true);
    }

    function scheduleNextTick(immediate = false) {
        if (countdownTimerId) { clearTimeout(countdownTimerId); countdownTimerId = null; }
        if (document.visibilityState === 'hidden' || !lastMetricsData) return;
        if (immediate) return runTickStep();

        const isPopOpen = popover.classList.contains('open');
        const now = Date.now();
        const curResetAt = lastMetricsData.current && lastMetricsData.current.resetAt;
        const weekResetAt = lastMetricsData.weekly && lastMetricsData.weekly.resetAt;
        const curRemMs = curResetAt ? (curResetAt - now) : Infinity;
        const weekRemMs = weekResetAt ? (weekResetAt - now) : Infinity;
        const soonestRemMs = Math.min(curRemMs > 0 ? curRemMs : Infinity, weekRemMs > 0 ? weekRemMs : Infinity);
        countdownTimerId = setTimeout(runTickStep, (isPopOpen || soonestRemMs <= 3600000) ? 1000 : 15000);
    }

    function updateInlineCountdown(node, resetAt) {
        const raw = formatUltraCompactCountdown(resetAt);
        const formatted = raw ? `(${raw})` : '';
        if (node.textContent !== formatted) {
            node.textContent = formatted;
            node.style.color = raw === '已重置' ? '#34a853' : '';
        }
    }

    function runTickStep() {
        if (!lastMetricsData || document.visibilityState === 'hidden') return;
        const { current: cur, weekly: week } = lastMetricsData;
        const isPopOpen = popover.classList.contains('open');

        if (cur) {
            updateInlineCountdown(curCountdownText, cur.resetAt);
            if (isPopOpen) curCard.reset.textContent = formatDetailedCountdown(cur.resetAt, cur.rawClock);
        }
        if (week) {
            updateInlineCountdown(weekCountdownText, week.resetAt);
            if (isPopOpen) weekCard.reset.textContent = formatDetailedCountdown(week.resetAt, week.rawClock);
        }
        if (isPopOpen) {
            for (const node of multiAccListEl.querySelectorAll('.acc-cd[data-reset-at]')) {
                const ts = parseInt(node.getAttribute('data-reset-at'), 10);
                if (ts) {
                    const s = formatUltraCompactCountdown(ts);
                    node.textContent = s ? `(${s})` : '';
                    node.style.color = s === '已重置' ? '#34a853' : '';
                }
            }
        }

        const now = Date.now();
        const curJustReset = cur && cur.resetAt && now >= cur.resetAt && now - cur.resetAt < 30000;
        const weekJustReset = week && week.resetAt && now >= week.resetAt && now - week.resetAt < 30000;
        if ((curJustReset || weekJustReset) && now - lastAutoResetSyncAt > 120000) {
            lastAutoResetSyncAt = now;
            triggerUsageSync({ manual: false });
        }
        scheduleNextTick(false);
    }

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            syncThemeClasses();
            scheduleNextTick(true);
        } else if (countdownTimerId) {
            clearTimeout(countdownTimerId);
            countdownTimerId = null;
        }
    });

    function loadCachedDataForCurrentAccount() {
        const parsed = readStore(currentCtx.storageKey);
        if (parsed && (!parsed.accountId || parsed.accountId === currentCtx.accountId)) {
            renderMetricsToUI(parsed);
            return parsed;
        }
        return null;
    }

    // -------------------------------------------------------------------------
    // 跨标签实时接收官方 /usage 页发布的数据
    // -------------------------------------------------------------------------
    const pendingSyncResolvers = new Map();

    let lastProcessedTimestamps = new Map();

    function notifyIncomingUsagePayload(payload) {
        if (!payload || !payload.accountId) return;

        const waiter = pendingSyncResolvers.get(payload.accountId);
        if (waiter && (payload.timestamp || Date.now()) >= waiter.startedAt - 500) {
            pendingSyncResolvers.delete(payload.accountId);
            waiter.resolve(payload);
        }

        const prevTs = lastProcessedTimestamps.get(payload.accountId) || 0;
        if (payload.timestamp && payload.timestamp <= prevTs) return;
        if (payload.timestamp) lastProcessedTimestamps.set(payload.accountId, payload.timestamp);

        refreshAccountContextIfNeeded();
        if (popover.classList.contains('open')) renderMultiAccountList();
        if (payload.accountId === currentCtx.accountId) renderMetricsToUI(payload);
    }

    let gmAccListenerId = null;
    function bindAccountStorageListener() {
        if (typeof GM_addValueChangeListener !== 'function') return;
        if (gmAccListenerId !== null && typeof GM_removeValueChangeListener === 'function') {
            try { GM_removeValueChangeListener(gmAccListenerId); } catch (_) {}
        }
        gmAccListenerId = GM_addValueChangeListener(currentCtx.storageKey, (name, oldVal, newVal, remote) => {
            if (remote === false) return;
            if (name === currentCtx.storageKey && newVal) {
                try { notifyIncomingUsagePayload(JSON.parse(newVal)); } catch (_) {}
            }
        });
    }
    bindAccountStorageListener();

    if (typeof GM_addValueChangeListener === 'function') {
        GM_addValueChangeListener(REGISTRY_KEY, (name, oldVal, newVal, remote) => {
            if (remote !== false && popover.classList.contains('open')) renderMultiAccountList();
            if (!newVal || pendingSyncResolvers.size === 0) return;
            try {
                const reg = JSON.parse(newVal);
                for (const [accId, waiter] of Array.from(pendingSyncResolvers.entries())) {
                    const entry = reg && reg[accId];
                    if (entry && entry.current && entry.weekly && (entry.timestamp || 0) >= waiter.startedAt - 500) {
                        pendingSyncResolvers.delete(accId);
                        waiter.resolve(entry);
                    }
                }
            } catch (_) {}
        });
    }

    if (bc) {
        bc.addEventListener('message', (e) => {
            if (e.data && e.data.type === 'GEMINI_HUD_DATA' && e.data.payload) {
                notifyIncomingUsagePayload(e.data.payload);
            }
        });
    }

    window.addEventListener('storage', (e) => {
        refreshAccountContextIfNeeded();
        if (e.key === REGISTRY_KEY && popover.classList.contains('open')) renderMultiAccountList();
        if (e.key === currentCtx.storageKey && e.newValue) {
            try { notifyIncomingUsagePayload(JSON.parse(e.newValue)); } catch (_) {}
        }
    });

    function refreshAccountContextIfNeeded() {
        const nextCtx = resolveAccountContext(document, pageWin);
        if (nextCtx.accountId !== currentCtx.accountId || nextCtx.usageUrl !== currentCtx.usageUrl) {
            const accountChanged = nextCtx.accountId !== currentCtx.accountId;
            currentCtx = nextCtx;
            registerAccountVisited(currentCtx);
            openUsageLink.href = currentCtx.usageUrl;
            accountBadge.textContent = currentCtx.displayLabel;
            accountBadge.title = currentCtx.email || currentCtx.accountId;

            if (accountChanged) {
                resetUIForAccountSwitch();
                bindAccountStorageListener();
                if (!loadCachedDataForCurrentAccount()) {
                    triggerUsageSync({ manual: false });
                }
            }
        }
    }

    // =========================================================================
    // 6. 同源只读 GraphQL 静默同步 + 官方 /usage 页兜底自校准
    // =========================================================================
    let isSyncing = false;
    let isBatchSyncing = false;

    function extractGqlUsageAndAttrs(root) {
        const result = { usageInfo: null, accountAttrs: null };
        function walk(node, depth) {
            if (!node || typeof node !== 'object' || depth > 8) return;
            if (!result.usageInfo && node.getUsageInfo && Array.isArray(node.getUsageInfo.pools)) {
                result.usageInfo = node.getUsageInfo;
            }
            if (!result.accountAttrs && node.accountAttributes && typeof node.accountAttributes === 'object') {
                result.accountAttrs = node.accountAttributes;
            }
            if (result.usageInfo && result.accountAttrs) return;
            if (Array.isArray(node)) {
                for (const item of node) walk(item, depth + 1);
            } else {
                for (const val of Object.values(node)) {
                    if (val && typeof val === 'object') walk(val, depth + 1);
                }
            }
        }
        walk(root, 0);
        return result;
    }

    function mapSubscriptionTierToBadge(tier, accountAttrs, prevDomBadge = '') {
        const raw = typeof tier === 'string' ? tier.trim().toUpperCase() : '';
        const cleaned = raw.replace(/^SUBSCRIPTION_TIER_/, '').replace(/^TIER_/, '');

        if (raw === 'TIER1' || cleaned === 'PRO') return 'PRO';
        if (raw === 'TIER2' || cleaned === 'ULTRA') return 'ULTRA';
        if (cleaned === 'HELIUM' || cleaned === 'PLUS') return 'PLUS';
        if (cleaned === 'NEON') return 'NEON';
        if (raw === 'TIER0' || cleaned === 'FREE' || cleaned === 'NONE' || cleaned === 'UNSUBSCRIBED') return 'FREE';
        if (cleaned === 'ENTERPRISE' || cleaned === 'WORKSPACE' || cleaned === 'DASHER') return 'WORKSPACE';

        if (prevDomBadge) return prevDomBadge;

        if (cleaned && cleaned !== 'UNSPECIFIED' && cleaned !== 'UNKNOWN') {
            return cleaned;
        }
        if (accountAttrs && typeof accountAttrs === 'object') {
            if (accountAttrs.isTier2ConsumerAccount) return 'ULTRA';
            if (accountAttrs.isTier1ConsumerAccount) return 'PRO';
            if (accountAttrs.isTierNeonConsumerAccount) return 'NEON';
            if (accountAttrs.isDasherAccount) return 'WORKSPACE';
        }
        return '--';
    }

    function parsePoolSection(pool) {
        if (!pool || typeof pool !== 'object') {
            return { pct: null, resetText: '重置时间：--', rawClock: '', resetAt: null };
        }
        let pct = null;
        if (typeof pool.percentageUsed === 'number' && !isNaN(pool.percentageUsed)) {
            const rawPct = pool.percentageUsed <= 1 ? pool.percentageUsed * 100 : pool.percentageUsed;
            pct = Math.max(0, Math.min(100, Math.round(rawPct * 10) / 10));
        }
        const isoStr = pool.gxu && typeof pool.gxu.windowRefreshesAt === 'string' ? pool.gxu.windowRefreshesAt : '';
        const parsedMs = isoStr ? Date.parse(isoStr) : NaN;
        const resetAt = Number.isFinite(parsedMs) ? parsedMs : null;
        const rawClock = formatEpochToRawClock(resetAt);
        const resetText = rawClock ? `重置时间：${rawClock}` : '重置时间：--';
        return { pct, resetText, rawClock, resetAt };
    }

    async function trySilentGraphqlSync(ctx) {
        if (!ctx || !Number.isInteger(ctx.slotIndex)) return null;
        const storedProfile = readStore(GQL_PROFILE_KEY, null, true);
        const profile = (storedProfile && storedProfile.querySignature) ? storedProfile : DEFAULT_GQL_PROFILE;

        try {
            const url = new URL(`${window.location.origin}/u/${ctx.slotIndex}/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery`);
            url.searchParams.set('query_signature', profile.querySignature);
            if (profile.variables) url.searchParams.set('variables', profile.variables);

            const resp = await fetch(url.toString(), {
                method: 'GET',
                credentials: 'same-origin',
                cache: 'no-store'
            });
            if (!resp.ok || (resp.url && resp.url.includes('accounts.google.com'))) return null;

            const rawText = await resp.text();
            if (!rawText) return null;
            const cleaned = rawText.replace(/^\)\]\}'\s*/, '').trim();
            if (!cleaned) return null;

            let parsed;
            try {
                parsed = JSON.parse(cleaned);
            } catch (_) {
                return null;
            }

            const { usageInfo, accountAttrs } = extractGqlUsageAndAttrs(parsed);
            if (!usageInfo || !Array.isArray(usageInfo.pools)) return null;

            const curPool = usageInfo.pools.find((p) => p && p.poolType === 'GXU_FIVE_HOURLY');
            const weekPool = usageInfo.pools.find((p) => p && p.poolType === 'GXU_WEEKLY');
            const current = parsePoolSection(curPool);
            const weekly = parsePoolSection(weekPool);
            if (current.pct === null && weekly.pct === null) return null;

            const reg = readAccountRegistry();
            const prevDomBadge = (reg[ctx.accountId] && reg[ctx.accountId].domBadgeStr) || '';
            const payload = {
                accountId: ctx.accountId,
                slotIndex: ctx.slotIndex,
                slotTag: ctx.slotTag,
                email: ctx.email || '',
                displayLabel: ctx.displayLabel,
                usageUrl: ctx.usageUrl,
                appUrl: ctx.appUrl,
                current,
                weekly,
                updatedStr: 'GraphQL静默',
                badgeStr: mapSubscriptionTierToBadge(usageInfo.subscriptionTier, accountAttrs, prevDomBadge),
                domBadgeStr: prevDomBadge,
                timestamp: Date.now()
            };
            const isCurrentLiveOwner = ctx.accountId === currentCtx.accountId && Boolean(ctx.email || ctx.gaiaId);
            publishUsageData(payload, isCurrentLiveOwner);
            lastProcessedTimestamps.set(payload.accountId, payload.timestamp);
            return payload;
        } catch (_) {
            return null;
        }
    }

    function syncAccountViaOfficialTab(ctx) {
        return new Promise((resolve) => {
            if (typeof GM_openInTab !== 'function') {
                setFooterStatus('请点击「原生页 ↗」手动同步');
                return resolve(null);
            }

            if (!acquireSyncLock(ctx.accountId)) {
                return resolve(null);
            }

            const startedAt = Date.now();
            let settled = false;
            let tabHandle = null;

            const finish = (payload) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutId);
                pendingSyncResolvers.delete(ctx.accountId);
                clearLocalSyncIntent(ctx.slotIndex);
                releaseSyncLock(ctx.accountId);

                if (tabHandle && typeof tabHandle.close === 'function') {
                    setTimeout(() => {
                        try { tabHandle.close(); } catch (_) {}
                    }, 150);
                }
                resolve(payload || null);
            };

            pendingSyncResolvers.set(ctx.accountId, { startedAt, resolve: finish });
            setLocalSyncIntent(ctx);

            try {
                // 仅在 GraphQL 签名失效需校准时兜底打开纯净官方页（放在标签栏末尾减少视觉打扰）
                tabHandle = GM_openInTab(ctx.usageUrl, { active: false, insert: false, setParent: true });
            } catch (_) {
                return finish(null);
            }

            const timeoutId = setTimeout(() => finish(null), SYNC_TAB_TIMEOUT_MS);
        });
    }

    async function triggerUsageSync({ manual = false } = {}) {
        refreshAccountContextIfNeeded();
        if (isSyncing || isBatchSyncing) return;

        const ctx = currentCtx;
        if (!manual && !canAutoSyncAccount(ctx.accountId)) {
            return;
        }

        isSyncing = true;
        syncDot.classList.add('loading');
        popRefreshBtn.classList.add('busy');
        openUsageLink.href = ctx.usageUrl;
        setFooterStatus(`静默同步中 (${ctx.slotTag})...`);
        markAutoSyncAccount(ctx.accountId);

        try {
            let payload = await trySilentGraphqlSync(ctx);
            if (!payload && (manual || !lastMetricsData)) {
                setFooterStatus(`签名校准中 (${ctx.slotTag})...`);
                payload = await syncAccountViaOfficialTab(ctx);
            }

            if (payload) {
                renderMetricsToUI(payload);
            } else if (!lastMetricsData) {
                setFooterStatus('同步失败，请打开「原生页 ↗」校准');
            } else {
                const timeStr = (lastMetricsData.timestamp ? new Date(lastMetricsData.timestamp) : new Date()).toTimeString().slice(0, 8);
                setFooterStatus(`更新于 ${timeStr}`, lastMetricsData.updatedStr || 'GraphQL静默');
            }
        } finally {
            isSyncing = false;
            popRefreshBtn.classList.remove('busy');
            if (!isBatchSyncing) syncDot.classList.remove('loading');
        }
    }

    async function triggerRegisteredAccountsSync() {
        if (isBatchSyncing || isSyncing) return;
        refreshAccountContextIfNeeded();
        registerAccountVisited(currentCtx);

        const reg = readAccountRegistry();
        const targets = Object.values(reg)
            .filter((item) => item && item.accountId && Number.isInteger(item.slotIndex))
            .sort((a, b) => {
                if (a.accountId === currentCtx.accountId) return -1;
                if (b.accountId === currentCtx.accountId) return 1;
                return (a.slotIndex ?? 99) - (b.slotIndex ?? 99);
            });

        if (targets.length === 0) {
            return triggerUsageSync({ manual: true });
        }

        isBatchSyncing = true;
        syncDot.classList.add('loading');
        syncRegisteredBtn.classList.add('busy');

        const total = targets.length;
        let done = 0;

        const updateProgress = () => {
            syncRegisteredBtn.textContent = `↻ ${done}/${total}`;
            setFooterStatus(`静默同步已登记 ${done}/${total}...`);
        };
        updateProgress();

        try {
            for (let i = 0; i < targets.length; i++) {
                const item = targets[i];
                const slotCtx = {
                    accountId: item.accountId,
                    slotIndex: item.slotIndex,
                    slotTag: item.slotTag || `u${item.slotIndex}`,
                    email: item.email || '',
                    displayLabel: item.displayLabel || item.accountId,
                    usageUrl: `${window.location.origin}/u/${item.slotIndex}/usage`,
                    appUrl: `${window.location.origin}/u/${item.slotIndex}/app`
                };
                markAutoSyncAccount(slotCtx.accountId);
                let payload = await trySilentGraphqlSync(slotCtx);
                if (!payload) {
                    payload = await syncAccountViaOfficialTab(slotCtx);
                }
                done++;
                if (payload && payload.accountId === currentCtx.accountId) {
                    renderMetricsToUI(payload);
                }
                updateProgress();
                if (i + 1 < targets.length) {
                    await new Promise((r) => setTimeout(r, MULTI_SYNC_GAP_MS));
                }
            }
            setFooterStatus(`已静默同步 ${done}/${total} 个账号 · ${new Date().toTimeString().slice(0, 8)}`, 'GraphQL静默');
            renderMultiAccountList();
        } finally {
            isBatchSyncing = false;
            syncDot.classList.remove('loading');
            syncRegisteredBtn.classList.remove('busy');
            syncRegisteredBtn.textContent = '↻ 同步已登记';
        }
    }

    // =========================================================================
    // 7. 环绕输入框进度环 + 免责声明上方说明条挂载与纯 DOM 发送检测
    // =========================================================================
    let activeInputBox = null;
    let activeRingParent = null;
    let pillMountKind = '';
    let ringResizeObserver = null;

    function findInputBoxAndForm() {
        const textbox = document.querySelector(
            '[data-test-id="prompt-input"], [data-testid="prompt-input"], form div[role="textbox"][contenteditable="true"]'
        );
        if (textbox) {
            const form = textbox.closest('form');
            if (form) {
                const inputBox = Array.from(form.children).find((c) => c.tagName === 'DIV' && c.contains(textbox));
                if (inputBox) return { form, inputBox };
                return { form, inputBox: form };
            }
        }
        const legacyBox = document.querySelector(
            'fieldset.input-area-fieldset, .text-input-field, chat-input .input-area-container'
        );
        if (legacyBox) {
            return { form: legacyBox.closest('form') || legacyBox, inputBox: legacyBox };
        }
        return null;
    }

    function findDisclaimerParagraph(anchorEl) {
        const disclaimerPattern = /Gemini\s*是一款\s*AI|未必正确|double-check|can make mistakes|inaccurate info|AI\s*tool|可能会出错/i;
        let scope = anchorEl && anchorEl.parentElement;
        for (let depth = 0; depth < 5 && scope && scope !== document.body; depth++) {
            const paragraphs = Array.from(scope.querySelectorAll('p')).filter((p) => {
                if (anchorEl && anchorEl.contains(p)) return false;
                const txt = (p.textContent || '').trim();
                return txt.length >= 6 && txt.length <= 160;
            });
            const matched = paragraphs.find((p) => disclaimerPattern.test(p.textContent || ''));
            if (matched) return matched;
            scope = scope.parentElement;
        }
        return null;
    }

    function buildCcwRoundedRectPath(x, y, w, h, r) {
        const rr = Math.max(0, Math.min(r, w / 2, h / 2));
        if (rr <= 0.01) {
            return `M ${x} ${y} V ${y + h} H ${x + w} V ${y} Z`;
        }
        return [
            `M ${x + rr} ${y}`,
            `A ${rr} ${rr} 0 0 0 ${x} ${y + rr}`,
            `V ${y + h - rr}`,
            `A ${rr} ${rr} 0 0 0 ${x + rr} ${y + h}`,
            `H ${x + w - rr}`,
            `A ${rr} ${rr} 0 0 0 ${x + w} ${y + h - rr}`,
            `V ${y + rr}`,
            `A ${rr} ${rr} 0 0 0 ${x + w - rr} ${y}`,
            `H ${x + rr}`,
            'Z'
        ].join(' ');
    }

    let lastRingGeomKey = '';

    function updateRingGeometry() {
        if (!activeInputBox || !activeInputBox.isConnected || !ringHost.isConnected || !activeRingParent) return;
        const w = activeInputBox.offsetWidth;
        const h = activeInputBox.offsetHeight;
        if (w < 20 || h < 20) return;

        const pad = 1;
        const strokeW = 2.25;
        const boxStyle = getComputedStyle(activeInputBox);
        const boxRadius = parseFloat(boxStyle.borderRadius) || 28;

        const svgW = w + pad * 2;
        const svgH = h + pad * 2;
        const inset = strokeW / 2;
        const rectW = Math.max(0, svgW - strokeW);
        const rectH = Math.max(0, svgH - strokeW);
        const rx = Math.max(0, Math.min(boxRadius + pad - inset, rectW / 2, rectH / 2));

        let leftPx = -pad;
        let topPx = -pad;
        if (activeRingParent !== activeInputBox) {
            const boxRect = activeInputBox.getBoundingClientRect();
            const parentRect = activeRingParent.getBoundingClientRect();
            const parentStyle = getComputedStyle(activeRingParent);
            const bLeft = parseFloat(parentStyle.borderLeftWidth) || 0;
            const bTop = parseFloat(parentStyle.borderTopWidth) || 0;
            leftPx = Math.round((boxRect.left - parentRect.left - bLeft - pad) * 10) / 10;
            topPx = Math.round((boxRect.top - parentRect.top - bTop - pad) * 10) / 10;
        }

        const geomKey = `${leftPx},${topPx},${svgW},${svgH},${rx}`;
        if (geomKey === lastRingGeomKey) return;
        lastRingGeomKey = geomKey;

        ringHost.style.left = `${leftPx}px`;
        ringHost.style.top = `${topPx}px`;
        ringHost.style.width = `${svgW}px`;
        ringHost.style.height = `${svgH}px`;

        ringSvg.setAttribute('width', String(svgW));
        ringSvg.setAttribute('height', String(svgH));
        ringSvg.setAttribute('viewBox', `0 0 ${svgW} ${svgH}`);

        const d = buildCcwRoundedRectPath(inset, inset, rectW, rectH, rx);
        ringTrack.setAttribute('d', d);
        ringProgress.setAttribute('d', d);
    }

    function observeRingTarget(inputBox, ringParent) {
        if (ringResizeObserver) {
            ringResizeObserver.disconnect();
            ringResizeObserver = null;
        }
        if (typeof ResizeObserver === 'function' && inputBox) {
            ringResizeObserver = new ResizeObserver(() => updateRingGeometry());
            ringResizeObserver.observe(inputBox);
            if (ringParent && ringParent !== inputBox) ringResizeObserver.observe(ringParent);
        }
    }

    let mountScheduled = false;
    function mountIntoInputBar() {
        mountScheduled = false;
        syncThemeClasses();

        const found = findInputBoxAndForm();
        if (found) {
            const { form, inputBox } = found;

            // 1. 挂载环绕输入框的进度环
            const formPos = getComputedStyle(form).position;
            const desiredRingParent = (form !== inputBox && formPos !== 'static') ? form : inputBox;
            if (!ringHost.isConnected || activeInputBox !== inputBox || activeRingParent !== desiredRingParent) {
                if (desiredRingParent === inputBox && getComputedStyle(inputBox).position === 'static') {
                    inputBox.style.position = 'relative';
                }
                desiredRingParent.appendChild(ringHost);
                activeInputBox = inputBox;
                activeRingParent = desiredRingParent;
                lastRingGeomKey = '';
                observeRingTarget(inputBox, desiredRingParent);
                updateRingVisual(lastRingPct, lastRingLevel);
            }
            updateRingGeometry();

            // 2. 挂载说明条到免责声明上方（如免责声明尚未出现则先紧贴 <form> 下方，出现后自动迁至其上方）
            const disclaimerP = findDisclaimerParagraph(form);
            if (disclaimerP && disclaimerP.parentElement) {
                const pParent = disclaimerP.parentElement;
                const pStyle = getComputedStyle(pParent);
                const isHorizontalFlex = pStyle.display.includes('flex') && pStyle.flexDirection.startsWith('row');
                const insertParent = isHorizontalFlex && pParent.parentElement ? pParent.parentElement : pParent;
                const insertRef = isHorizontalFlex && pParent.parentElement ? pParent : disclaimerP;

                if (!pillHost.isConnected || pillMountKind !== 'disclaimer' || pillHost.nextElementSibling !== insertRef) {
                    insertParent.insertBefore(pillHost, insertRef);
                    pillMountKind = 'disclaimer';
                }
                const dStyle = getComputedStyle(disclaimerP);
                const dTopGap = (parseFloat(dStyle.marginTop) || 0) + (parseFloat(dStyle.paddingTop) || 0);
                pillHost.style.marginTop = '3px';
                pillHost.style.marginBottom = dTopGap > 5 ? `${-Math.min(Math.floor(dTopGap - 4), 8)}px` : '1px';
            } else if (!pillHost.isConnected && form.parentElement) {
                form.parentElement.insertBefore(pillHost, form.nextSibling);
                pillHost.style.marginTop = '3px';
                pillHost.style.marginBottom = '0px';
                pillMountKind = 'form-after';
            }
        }

        if (!popoverHost.isConnected && document.body) {
            document.body.appendChild(popoverHost);
        }
        refreshAccountContextIfNeeded();
    }

    let lastDisclaimerProbeAt = 0;
    const domObserver = new MutationObserver(() => {
        const disconnected = !pillHost.isConnected
            || !ringHost.isConnected
            || !popoverHost.isConnected
            || !activeInputBox
            || !activeInputBox.isConnected;
        const shouldProbeDisclaimer = !disconnected
            && pillMountKind !== 'disclaimer'
            && (Date.now() - lastDisclaimerProbeAt > 1000);
        if (!disconnected && !shouldProbeDisclaimer) return;
        if (shouldProbeDisclaimer) lastDisclaimerProbeAt = Date.now();
        if (!mountScheduled) {
            mountScheduled = true;
            requestAnimationFrame(mountIntoInputBar);
        }
    });
    if (document.body) {
        domObserver.observe(document.body, { childList: true, subtree: true });
    }
    mountIntoInputBar();

    // 纯 DOM 交互检测（完全不劫持 XHR / fetch）
    let sendDebounceTimer = null;
    function schedulePostSendRefresh(delayMs = 2500) {
        if (!config.refreshOnSend) return;
        if (sendDebounceTimer) clearTimeout(sendDebounceTimer);
        sendDebounceTimer = setTimeout(() => triggerUsageSync({ manual: false }), delayMs);
    }

    function isGeneratingNow() {
        if (document.querySelector(
            '[data-test-id*="stop"], [data-testid*="stop"], ' +
            '[data-mat-icon-name="stop"], .stop-icon, ' +
            'button[aria-label*="Stop" i], button[aria-label*="停止"]'
        )) {
            return true;
        }
        const form = document.querySelector('[data-test-id="prompt-input"], [data-testid="prompt-input"]')?.closest('form');
        if (form) {
            for (const btn of form.querySelectorAll('button')) {
                const txt = (btn.textContent || '').trim();
                if (txt === 'stop' || txt === 'stop_circle') return true;
            }
        }
        return false;
    }

    let answerWatchTimer = null;
    function waitForAnswerCompletion() {
        if (!config.refreshOnSend) return;
        if (answerWatchTimer) clearInterval(answerWatchTimer);

        let seenGenerating = false;
        const startAt = Date.now();

        answerWatchTimer = setInterval(() => {
            const elapsed = Date.now() - startAt;
            const generating = isGeneratingNow();

            if (generating) {
                seenGenerating = true;
            } else if (seenGenerating) {
                clearInterval(answerWatchTimer);
                answerWatchTimer = null;
                schedulePostSendRefresh(2500);
            } else if (elapsed > 6000) {
                // 极短回复或后台标签节流导致错过 stop 按钮出现时，做一次带冷却保护的静默刷新兜底
                clearInterval(answerWatchTimer);
                answerWatchTimer = null;
                schedulePostSendRefresh(1500);
            }

            if (elapsed > 300000) {
                clearInterval(answerWatchTimer);
                answerWatchTimer = null;
            }
        }, 350);
    }

    function isSendButtonElement(btn) {
        if (!btn) return false;
        const testId = btn.getAttribute('data-test-id') || btn.getAttribute('data-testid') || '';
        if (testId === 'send-button') return true;

        if (
            btn.closest('bard-mode-switcher, [data-test-id*="bard-mode"], [data-test-id*="model"], speech-dictation-mic-button') ||
            btn.hasAttribute('aria-haspopup') ||
            btn.querySelector('[data-mat-icon-name="mic"], [data-mat-icon-name="stop"], [data-mat-icon-name="expand_more"], [data-mat-icon-name="keyboard_arrow_down"]')
        ) {
            return false;
        }
        const aria = (btn.getAttribute('aria-label') || '') + ' ' + (btn.getAttribute('mattooltip') || '');
        const inPromptForm = !!(btn.closest('form') && btn.closest('form').querySelector('[data-test-id="prompt-input"], [data-testid="prompt-input"]'));
        return (
            (inPromptForm && btn.type === 'submit') ||
            btn.classList.contains('send-button') ||
            !!btn.closest('send-button, .send-button-container') ||
            !!btn.querySelector('[data-mat-icon-name="send"], .send-button-icon') ||
            /发送|Send|Submit/i.test(aria)
        );
    }

    window.addEventListener('click', (e) => {
        setTimeout(refreshAccountContextIfNeeded, 150);
        if (!config.refreshOnSend || !e.target || typeof e.target.closest !== 'function') return;
        const btn = e.target.closest('button');
        if (btn && isSendButtonElement(btn)) {
            waitForAnswerCompletion();
        }
    }, true);

    window.addEventListener('submit', (e) => {
        if (!config.refreshOnSend || !e.target || typeof e.target.querySelector !== 'function') return;
        if (e.target.querySelector('[data-test-id="prompt-input"], [data-testid="prompt-input"]')) {
            waitForAnswerCompletion();
        }
    }, true);

    window.addEventListener('keydown', (e) => {
        if (!config.refreshOnSend) return;
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target && typeof e.target.closest === 'function') {
            const editor = e.target.closest('[data-test-id="prompt-input"], [data-testid="prompt-input"], div[role="textbox"], .ql-editor, rich-textarea');
            if (editor && editor.textContent.trim().length > 0) {
                waitForAnswerCompletion();
            }
        }
    }, true);

    let autoRefreshTimer = null;
    function setupAutoRefresh() {
        if (autoRefreshTimer) { clearInterval(autoRefreshTimer); autoRefreshTimer = null; }
        if (config.intervalSec >= 300) {
            autoRefreshTimer = setInterval(() => {
                if (document.visibilityState === 'visible') triggerUsageSync({ manual: false });
            }, config.intervalSec * 1000);
        }
    }

    // 初始加载：先秒级渲染本地缓存；若无缓存、已过重置时间或缓存超过 60 秒，静默刷新一次
    const cached = loadCachedDataForCurrentAccount();
    renderMultiAccountList();
    setupAutoRefresh();

    const nowInit = Date.now();
    const shouldInitialSync = !cached
        || !cached.timestamp
        || (nowInit - cached.timestamp >= 60000)
        || (cached.current && cached.current.resetAt && nowInit >= cached.current.resetAt)
        || (cached.weekly && cached.weekly.resetAt && nowInit >= cached.weekly.resetAt);

    if (shouldInitialSync) {
        triggerUsageSync({ manual: false });
    }
})();
