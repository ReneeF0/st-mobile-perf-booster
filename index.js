const MODULE_NAME = 'st_mobile_perf_booster';
const PANEL_ID = 'st_mpb_settings_panel';

const DEFAULT_SETTINGS = {
    enabled: true,
    gpuSafeMode: true,
    contentVisibility: true,
    panelListOpt: true,
    imeSmoothMode: true,
    collapseOldHtml: true,
    keepRecentCharCount: 1,
    collapseMinNodes: 12,
    collapseMegaInRecent: false,
    megaBlockThreshold: 600,
    keepLastSwipeOnClean: true,
    auditGlobalRegex: true,
    auditPresetRegex: true,
    auditScopedRegex: false,
    ignoredRegexIds: [],
};

// 运行环境检测（兼容 ST 1.19.x / SillyDroid / TauriTavern 2.3.0 & 2.5.1 / iOS WKWebView）
function detectEnv() {
    const ua = navigator.userAgent || '';
    const isIOS = /iPad|iPhone|iPod/.test(ua)
        || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isTauri = Boolean(window.__TAURITAVERN__);
    const chatSurfaceApi = window.__TAURITAVERN__?.api?.chatSurface || null;
    const isBoundedSurface = chatSurfaceApi?.isManagedOwnershipRequired?.() === true;
    const isAndroid = /Android/i.test(ua);
    return { isIOS, isAndroid, isTauri, isBoundedSurface, chatSurfaceApi };
}

// 检测已安装的其他社区性能优化拓展（柏宝箱 / 鸡尾酒 / 鸡尾酒+ / 砚台）
function detectPeerOptimizers() {
    const found = [];
    const extRootText = [
        document.getElementById('extensions_settings')?.textContent || '',
        document.getElementById('extensions_settings2')?.textContent || '',
    ].join('\n');

    const scripts = Array.from(document.querySelectorAll('script[src]')).map((s) => s.src.toLowerCase());
    const hasScript = (kw) => scripts.some((u) => u.includes(kw));

    if (hasScript('cocktail-plus') || /鸡尾酒\+|cocktail-plus/i.test(extRootText)) {
        found.push('鸡尾酒+ (cocktail-plus)');
    } else if (hasScript('/cocktail/') || /鸡尾酒|st-chat-render-optimizer/i.test(extRootText)) {
        found.push('鸡尾酒 (cocktail)');
    }
    if (hasScript('baibai') || hasScript('resize-guard') || /柏宝箱|柏宝砚|Mobile-Resize-Guard/i.test(extRootText)) {
        found.push('柏宝箱 (BaiBai)');
    }
    if (hasScript('st-mate') || /砚台|st-mate/i.test(extRootText)) {
        found.push('砚台 (st-mate)');
    }
    return found;
}

const KNOWN_HOST_TOP_IDS = new Set([
    'top-settings-holder',
    'sheld',
    'bg1',
    'bg_custom',
    'top-bar',
    'shadow_popup',
    'dialogue_popup',
    'toast-container',
    'movingDivs',
    'loading_prompt',
    'preloader',
]);

const storedNodes = new WeakMap();
let scanTimer = null;
let imeMovingTimer = null;
let lastVisualHeight = window.visualViewport ? window.visualViewport.height : window.innerHeight;
let isInitialized = false;
let isGenerating = false;
let chatSurfaceRegistered = false;
let pendingSwipeConfirm = false;
let pendingSwipeTimer = null;
let lastAuditUnmatchedEnabled = [];
let lastAuditMatchedDisabled = [];

function getContextSafe() {
    if (window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
        return window.SillyTavern.getContext();
    }
    return null;
}

function getSettings() {
    const ctx = getContextSafe();
    if (!ctx || !ctx.extensionSettings) {
        return { ...DEFAULT_SETTINGS };
    }
    if (!ctx.extensionSettings[MODULE_NAME]) {
        ctx.extensionSettings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
    }
    const cfg = ctx.extensionSettings[MODULE_NAME];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (cfg[k] === undefined) {
            cfg[k] = v;
        }
    }
    return cfg;
}

function saveSettings() {
    const ctx = getContextSafe();
    if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
    }
}

function applyTextareaOptimization() {
    const cfg = getSettings();
    const ta = document.getElementById('send_textarea');
    if (!ta) return;
    if (cfg.enabled && cfg.imeSmoothMode) {
        ta.setAttribute('spellcheck', 'false');
        ta.setAttribute('autocorrect', 'off');
    } else {
        ta.removeAttribute('spellcheck');
        ta.removeAttribute('autocorrect');
    }
}

function applyBodyClasses() {
    const cfg = getSettings();
    const env = detectEnv();
    const active = !!cfg.enabled;

    document.body.classList.toggle('st-mpb-ios', env.isIOS);
    document.body.classList.toggle('st-mpb-gpu-safe', active && !!cfg.gpuSafeMode);

    const allowChatCv = active && !!cfg.contentVisibility && !env.isIOS && !env.isBoundedSurface;
    document.body.classList.toggle('st-mpb-cv', allowChatCv);
    document.body.classList.toggle('st-mpb-panel-opt', active && !!cfg.panelListOpt);
    document.body.classList.toggle('st-mpb-ime-opt', active && !!cfg.imeSmoothMode);
    applyTextareaOptimization();

    if (!active || !cfg.imeSmoothMode) {
        endImeTransition();
    }
}

// ----------------------------------------------------------------------------
// 模块 0：轻量键盘优化（仅在视口因软键盘缩放时暂停 #chat 动画，绝不隐藏任何弹窗/抽屉/浮层）
// ----------------------------------------------------------------------------
function endImeTransition() {
    if (imeMovingTimer) {
        clearTimeout(imeMovingTimer);
        imeMovingTimer = null;
    }
    document.body.classList.remove('st-mpb-ime-moving');
}

function triggerImeTransition(durationMs = 260) {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.imeSmoothMode) return;
    document.body.classList.add('st-mpb-ime-moving');
    if (imeMovingTimer) clearTimeout(imeMovingTimer);
    imeMovingTimer = setTimeout(endImeTransition, durationMs);
}


// 点击聊天楼层内的折叠栏/交互控件时，立即解除该楼层的 content-visibility 限制，防止展开后内容漏绘空白
function setupChatInteractGuard() {
    const markMesActive = (target) => {
        if (!target || typeof target.closest !== 'function') return;
        const mes = target.closest('#chat .mes');
        if (!mes) return;
        mes.classList.add('st-mpb-active-mes');
        requestAnimationFrame(() => {
            mes.style.transform = 'translateZ(0)';
            requestAnimationFrame(() => {
                mes.style.transform = '';
            });
        });
    };
    document.addEventListener('click', (e) => {
        if (e.target && e.target.closest && e.target.closest('#chat .mes_text')) {
            markMesActive(e.target);
        }
    }, { passive: true });
    document.addEventListener('toggle', (e) => {
        if (e.target && e.target.tagName === 'DETAILS') {
            markMesActive(e.target);
        }
    }, true);
}

function setupImeGuard() {
    if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', () => {
            const newH = window.visualViewport.height;
            const delta = Math.abs(newH - lastVisualHeight);
            lastVisualHeight = newH;
            if (delta >= 120) {
                triggerImeTransition(260);
            }
        }, { passive: true });
    }
}

// ----------------------------------------------------------------------------
// 模块 A：智能按角色楼层保留 (A=角色, B=User) + 无损防白屏 iframe 收起/展开/重载
// ----------------------------------------------------------------------------
function removeRecollapseBars(scope = document) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    scope.querySelectorAll('.st-mpb-recollapse-bar').forEach((bar) => bar.remove());
}

function isThirdPartyPlaceholder(el) {
    if (!el || el.nodeType !== 1) return false;
    const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    const id = (el.id || '').toLowerCase();
    return cls.includes('cocktail')
        || cls.includes('baibai')
        || cls.includes('st-mate')
        || cls.includes('placeholder')
        || id.includes('cocktail')
        || id.includes('baibai');
}

function wakeUpIframeLayout(el) {
    const iframes = el.tagName === 'IFRAME'
        ? [el]
        : Array.from(el.querySelectorAll ? el.querySelectorAll('iframe') : []);

    for (const iframe of iframes) {
        try {
            const savedH = parseInt(iframe.dataset.mpbSavedHeight || '0', 10);
            const curH = iframe.getBoundingClientRect().height;
            if (curH < 30 && savedH >= 40) {
                iframe.style.height = `${savedH}px`;
            }

            if (iframe.contentWindow) {
                iframe.contentWindow.dispatchEvent(new Event('resize'));
            }
            const doc = iframe.contentDocument;
            if (doc && doc.documentElement) {
                const realH = Math.max(
                    doc.documentElement.scrollHeight || 0,
                    doc.body ? (doc.body.scrollHeight || 0) : 0,
                );
                if (realH >= 40 && iframe.getBoundingClientRect().height < 40) {
                    iframe.style.height = `${realH}px`;
                }
            }

            setTimeout(() => {
                if (!iframe.isConnected || iframe.classList.contains('st-mpb-iframe-collapsed')) return;
                if (iframe.getBoundingClientRect().height < 30) {
                    iframe.style.minHeight = '280px';
                }
                try {
                    iframe.contentWindow?.dispatchEvent(new Event('resize'));
                } catch (_) {}
            }, 120);
        } catch (_) {}
    }

    try {
        window.dispatchEvent(new Event('resize'));
    } catch (_) {}
}

function reloadIframesInside(el) {
    const iframes = el.tagName === 'IFRAME'
        ? [el]
        : Array.from(el.querySelectorAll ? el.querySelectorAll('iframe') : []);

    for (const iframe of iframes) {
        try {
            if (iframe.hasAttribute('srcdoc')) {
                const html = iframe.getAttribute('srcdoc');
                iframe.setAttribute('srcdoc', html);
            } else if (iframe.src && iframe.src !== 'about:blank') {
                const s = iframe.src;
                iframe.src = s;
            } else if (iframe.contentWindow && typeof iframe.contentWindow.location?.reload === 'function') {
                iframe.contentWindow.location.reload();
            }
        } catch (_) {}
    }
    setTimeout(() => wakeUpIframeLayout(el), 180);
}

function restorePlaceholder(placeholder, addRecollapseBar = false, isRecentChar = false) {
    const entry = storedNodes.get(placeholder);
    if (!entry || !entry.el) return;

    const { el, mode } = entry;
    if (mode === 'iframe') {
        el.classList.remove('st-mpb-iframe-collapsed');
        delete el.dataset.mpbHidden;
        if (placeholder.parentNode) placeholder.remove();
        storedNodes.delete(placeholder);
        wakeUpIframeLayout(el);
    } else {
        // 纯 HTML 无损秒开：直接移除 display:none，事件绑定和折叠状态 100% 完好，绝不白屏
        el.classList.remove('st-mpb-html-collapsed');
        delete el.dataset.mpbHidden;
        if (placeholder.parentNode) placeholder.remove();
        storedNodes.delete(placeholder);
    }

    if (addRecollapseBar && el.parentNode) {
        if (el.previousElementSibling?.classList.contains('st-mpb-recollapse-bar')) {
            el.previousElementSibling.remove();
        }
        const bar = createRecollapseBar(el, isRecentChar, mode);
        el.parentNode.insertBefore(bar, el);
    }
}

function restoreAllCollapsed(scope = document) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    removeRecollapseBars(scope);
    const placeholders = scope.querySelectorAll('.st-mpb-collapsed-box');
    placeholders.forEach((ph) => restorePlaceholder(ph, false, false));
    scope.querySelectorAll('.st-mpb-html-collapsed').forEach((el) => {
        el.classList.remove('st-mpb-html-collapsed');
        delete el.dataset.mpbHidden;
    });
    scope.querySelectorAll('.st-mpb-iframe-collapsed').forEach((el) => {
        el.classList.remove('st-mpb-iframe-collapsed');
        delete el.dataset.mpbHidden;
        wakeUpIframeLayout(el);
    });
}

function countSubNodes(el) {
    return el.getElementsByTagName('*').length;
}

function hasIframeInside(el) {
    return el.tagName === 'IFRAME' || Boolean(el.querySelector && el.querySelector('iframe'));
}

function collapseElement(el, isRecentChar) {
    if (!el || !el.isConnected || !el.parentNode) return;
    if (el.dataset.mpbHidden === '1') return;

    const mode = hasIframeInside(el) ? 'iframe' : 'html';
    const placeholder = createPlaceholder(el, isRecentChar, mode);

    if (mode === 'iframe') {
        const iframes = el.tagName === 'IFRAME' ? [el] : Array.from(el.querySelectorAll('iframe'));
        for (const f of iframes) {
            const h = Math.round(f.getBoundingClientRect().height);
            if (h >= 40) {
                f.dataset.mpbSavedHeight = String(h);
            }
        }
        el.classList.add('st-mpb-iframe-collapsed');
    } else {
        el.classList.add('st-mpb-html-collapsed');
    }

    el.dataset.mpbHidden = '1';
    el.parentNode.insertBefore(placeholder, el);
}

function createRecollapseBar(el, isRecentChar = false, mode = 'html') {
    const isIframeMode = (el.tagName === 'IFRAME' || mode === 'iframe');
    const labelText = isIframeMode ? '旧楼内嵌网页 (iframe) 已展开' : '旧楼状态栏已展开（点击此处一键收起）';

    const bar = document.createElement('div');
    bar.className = 'st-mpb-recollapse-bar';
    bar.setAttribute('role', 'button');
    bar.setAttribute('tabindex', '0');

    const label = document.createElement('span');
    label.className = 'st-mpb-collapsed-label';
    label.textContent = `▲ ${labelText}`;

    const actions = document.createElement('div');
    actions.className = 'st-mpb-recollapse-actions';

    if (isIframeMode) {
        const reloadBtn = document.createElement('button');
        reloadBtn.type = 'button';
        reloadBtn.className = 'st-mpb-recollapse-btn';
        reloadBtn.textContent = '🔄 重载';
        reloadBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            reloadIframesInside(el);
        });
        actions.appendChild(reloadBtn);
    }

    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'st-mpb-recollapse-btn';
    collapseBtn.textContent = '收起';

    const collapseBack = (e) => {
        e.preventDefault();
        e.stopPropagation();
        delete el.dataset.mpbExpanded;
        bar.remove();
        collapseElement(el, isRecentChar);
        refreshStatsUI();
    };
    collapseBtn.addEventListener('click', collapseBack);
    bar.addEventListener('click', collapseBack);

    actions.appendChild(collapseBtn);
    bar.appendChild(label);
    bar.appendChild(actions);
    return bar;
}

function isHeavyElement(el, minNodes, megaOnly, megaThreshold) {
    if (!el || el.nodeType !== 1) return false;
    if (el.classList.contains('st-mpb-collapsed-box') || el.classList.contains('st-mpb-recollapse-bar')) return false;
    if (isThirdPartyPlaceholder(el)) return false;
    if (el.dataset && (el.dataset.mpbExpanded === '1' || el.dataset.mpbHidden === '1')) return false;

    const tag = el.tagName;
    if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'BR' || tag === 'HR') return false;

    const subCount = countSubNodes(el);

    if (megaOnly) {
        if (tag === 'IFRAME' || hasIframeInside(el)) return false;
        return subCount >= megaThreshold;
    }

    if (tag === 'IFRAME') return true;
    if (tag === 'DETAILS' || tag === 'TABLE') {
        return subCount >= Math.max(5, Math.floor(minNodes / 2));
    }
    if (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'MAIN' || tag === 'ASIDE' || tag === 'FORM') {
        if (el.querySelector('iframe, style, table, svg')) return true;
        if (subCount >= minNodes) return true;
    }
    return false;
}

function createPlaceholder(el, isRecentChar = false, mode = 'html') {
    const tag = el.tagName.toLowerCase();
    const nodeCount = countSubNodes(el) + 1;
    let labelText;
    if (tag === 'iframe' || mode === 'iframe') {
        labelText = '已收起旧角色楼层内嵌网页 (iframe)';
    } else if (isRecentChar) {
        labelText = `已折叠超重纯HTML面板 (${nodeCount} 节点)`;
    } else {
        labelText = `已无损隐藏旧楼状态栏 (${nodeCount} 节点，点此秒开)`;
    }

    const box = document.createElement('div');
    box.className = 'st-mpb-collapsed-box';
    box.setAttribute('role', 'button');
    box.setAttribute('tabindex', '0');

    const label = document.createElement('span');
    label.className = 'st-mpb-collapsed-label';
    label.textContent = `⚡ ${labelText}`;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'st-mpb-collapsed-btn';
    btn.textContent = '展开';

    box.appendChild(label);
    box.appendChild(btn);

    const expand = (e) => {
        e.preventDefault();
        e.stopPropagation();
        el.dataset.mpbExpanded = '1';
        restorePlaceholder(box, true, isRecentChar);
        refreshStatsUI();
    };
    box.addEventListener('click', expand);

    storedNodes.set(box, { el, mode });
    return box;
}

function collapseHeavyBlocksInContainer(textContainer, { minNodes, megaOnly, megaThreshold }) {
    if (!textContainer) return;

    if (!megaOnly) {
        const iframes = Array.from(textContainer.querySelectorAll('iframe'));
        for (const iframe of iframes) {
            if (!iframe.isConnected || iframe.dataset.mpbExpanded === '1' || iframe.dataset.mpbHidden === '1') continue;
            collapseElement(iframe, false);
        }
    }

    const children = Array.from(textContainer.children);
    for (const child of children) {
        if (!child.isConnected) continue;
        if (child.classList.contains('st-mpb-collapsed-box') || child.classList.contains('st-mpb-recollapse-bar')) continue;
        if (isThirdPartyPlaceholder(child)) continue;

        if (
            (child.tagName === 'DIV' || child.tagName === 'SECTION')
            && child.children.length >= 2
            && child.querySelector('p')
            && countSubNodes(child) >= Math.max(minNodes, 20)
        ) {
            const subChildren = Array.from(child.children);
            let collapsedAnyChild = false;
            for (const sub of subChildren) {
                if (!sub.isConnected || sub.tagName === 'P') continue;
                if (isHeavyElement(sub, minNodes, megaOnly, megaThreshold)) {
                    collapseElement(sub, megaOnly);
                    collapsedAnyChild = true;
                }
            }
            if (collapsedAnyChild) continue;
        }

        if (isHeavyElement(child, minNodes, megaOnly, megaThreshold)) {
            collapseElement(child, megaOnly);
        }
    }
}

function getProtectedCharMesIds(keepCharCount) {
    const protectedSet = new Set();
    if (keepCharCount <= 0) return protectedSet;

    const ctx = getContextSafe();
    if (ctx && Array.isArray(ctx.chat) && ctx.chat.length > 0) {
        let found = 0;
        for (let i = ctx.chat.length - 1; i >= 0 && found < keepCharCount; i--) {
            const msg = ctx.chat[i];
            if (!msg) continue;
            if (!msg.is_user && !msg.is_system) {
                protectedSet.add(i);
                found++;
            }
        }
        return protectedSet;
    }

    const messages = Array.from(document.querySelectorAll('#chat .mes'));
    let found = 0;
    for (let i = messages.length - 1; i >= 0 && found < keepCharCount; i--) {
        const mes = messages[i];
        if (mes.getAttribute('is_user') !== 'true' && mes.getAttribute('is_system') !== 'true') {
            const id = parseInt(mes.getAttribute('mesid'), 10);
            if (!Number.isNaN(id)) {
                protectedSet.add(id);
                found++;
            }
        }
    }
    return protectedSet;
}

function processSingleMessageContent(contentEl, mesid) {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.collapseOldHtml || !contentEl) return;
    if (isGenerating) return;

    const keepCharCount = Math.max(0, Number(cfg.keepRecentCharCount) || 0);
    const minNodes = Math.max(4, Number(cfg.collapseMinNodes) || 12);
    const megaThreshold = Math.max(50, Number(cfg.megaBlockThreshold) || 600);
    const protectedIds = getProtectedCharMesIds(keepCharCount);

    const isProtected = typeof mesid === 'number' && !Number.isNaN(mesid) && protectedIds.has(mesid);

    if (!isProtected) {
        collapseHeavyBlocksInContainer(contentEl, { minNodes, megaOnly: false, megaThreshold });
    } else if (cfg.collapseMegaInRecent) {
        collapseHeavyBlocksInContainer(contentEl, { minNodes, megaOnly: true, megaThreshold });
    } else {
        restoreAllCollapsed(contentEl);
    }
}

function scanAndCollapseOldMessages() {
    const cfg = getSettings();
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;

    if (!cfg.enabled || !cfg.collapseOldHtml) {
        restoreAllCollapsed(chatEl);
        return;
    }
    if (isGenerating) return;

    const keepCharCount = Math.max(0, Number(cfg.keepRecentCharCount) || 0);
    const minNodes = Math.max(4, Number(cfg.collapseMinNodes) || 12);
    const megaThreshold = Math.max(50, Number(cfg.megaBlockThreshold) || 600);
    const protectedIds = getProtectedCharMesIds(keepCharCount);

    const messages = Array.from(chatEl.querySelectorAll('.mes'));
    for (const mes of messages) {
        const textContainer = mes.querySelector('.mes_text');
        if (!textContainer) continue;

        const isUser = mes.getAttribute('is_user') === 'true';
        const mesid = parseInt(mes.getAttribute('mesid'), 10);
        const isProtected = !isUser && !Number.isNaN(mesid) && protectedIds.has(mesid);

        mes.classList.toggle('st-mpb-protected-mes', isProtected);
        if (isProtected) {
            if (cfg.collapseMegaInRecent) {
                collapseHeavyBlocksInContainer(textContainer, { minNodes, megaOnly: true, megaThreshold });
            } else {
                restoreAllCollapsed(textContainer);
            }
        } else {
            collapseHeavyBlocksInContainer(textContainer, { minNodes, megaOnly: false, megaThreshold });
        }
    }
}

function scheduleScan(delay = 220) {
    if (isGenerating) return;
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
        scanTimer = null;
        scanAndCollapseOldMessages();
    }, delay);
}

// ----------------------------------------------------------------------------
// TauriTavern 2.3.0 & 2.5.1 Bounded ChatSurface 官方 Hook 适配
// ----------------------------------------------------------------------------
export async function registerChatSurface() {
    if (chatSurfaceRegistered) return;
    try {
        const api = window.__TAURITAVERN__?.api?.chatSurface;
        if (!api || api.isManagedOwnershipRequired?.() !== true) {
            return;
        }
        chatSurfaceRegistered = true;
        api.registerParticipant({
            id: `${MODULE_NAME}/dom-collapser`,
            protocolVersion: api.protocolVersion,
            didCommitContent({ content, mesid }) {
                try {
                    processSingleMessageContent(content, Number(mesid));
                } catch (err) {
                    console.warn('[ST-Mobile-Perf-Booster] didCommitContent warning:', err);
                }
                return () => {
                    try {
                        restoreAllCollapsed(content);
                    } catch (_) {}
                };
            },
        });
        console.log('[ST-Mobile-Perf-Booster] 已接入 TauriTavern Bounded ChatSurface v1');
    } catch (err) {
        console.warn('[ST-Mobile-Perf-Booster] registerChatSurface skipped:', err);
    }
}

// ----------------------------------------------------------------------------
// 模块 B：生成态防误折保护（仅延迟旧楼收起，绝不暂停卡片动画） & 切后台自动休眠
// ----------------------------------------------------------------------------
let genWatchdogTimer = null;

function resetGenerationState() {
    isGenerating = false;
    if (genWatchdogTimer) {
        clearTimeout(genWatchdogTimer);
        genWatchdogTimer = null;
    }
}

function onGenerationStart() {
    isGenerating = true;
    // 兜底保护：若中途断流/报错漏掉结束事件，最多 180 秒自动复位，防止旧楼永远不再收起
    if (genWatchdogTimer) clearTimeout(genWatchdogTimer);
    genWatchdogTimer = setTimeout(() => {
        genWatchdogTimer = null;
        isGenerating = false;
    }, 180000);
}

function onGenerationEnd() {
    resetGenerationState();
    scheduleScan(750);
}


// ----------------------------------------------------------------------------
// 模块 C：正则体检（已完整回退至 v1.5.0 稳定版，绝不搬运或修改原生正则面板 DOM）
// ----------------------------------------------------------------------------
function parseStRegex(findRegexStr, ctx) {
    if (!findRegexStr || typeof findRegexStr !== 'string') return null;
    let raw = findRegexStr;
    if (ctx && typeof ctx.substituteParams === 'function') {
        try {
            raw = ctx.substituteParams(raw);
        } catch (_) {}
    }

    const match = raw.match(/^\/([\s\S]+)\/([gimsuy]*)$/);
    try {
        if (match) {
            const flags = match[2].replace(/[gy]/g, '');
            return new RegExp(match[1], flags);
        }
        return new RegExp(raw);
    } catch (_) {
        return null;
    }
}

function collectScopedRegexScripts(ctx, cfg) {
    const list = [];

    if (cfg.auditGlobalRegex) {
        const globalList = Array.isArray(ctx.extensionSettings?.regex) ? ctx.extensionSettings.regex : [];
        for (const s of globalList) {
            if (s) list.push({ script: s, scope: '全局', scopeKey: 'global' });
        }
    }

    if (cfg.auditPresetRegex) {
        try {
            const pm = typeof ctx.getPresetManager === 'function' ? ctx.getPresetManager() : null;
            const presetScripts = pm && typeof pm.readPresetExtensionField === 'function'
                ? pm.readPresetExtensionField({ path: 'regex_scripts' })
                : [];
            if (Array.isArray(presetScripts)) {
                for (const s of presetScripts) {
                    if (s) list.push({ script: s, scope: '预设', scopeKey: 'preset' });
                }
            }
        } catch (_) {}
    }

    if (cfg.auditScopedRegex) {
        const chid = ctx.characterId;
        const charObj = (chid !== undefined && chid !== null && Array.isArray(ctx.characters))
            ? ctx.characters[chid]
            : null;
        const scopedList = Array.isArray(charObj?.data?.extensions?.regex_scripts)
            ? charObj.data.extensions.regex_scripts
            : [];
        for (const s of scopedList) {
            if (s) list.push({ script: s, scope: '局部', scopeKey: 'scoped' });
        }
    }

    return list;
}

function collectMatchSpans(re, text, maxHits = 20) {
    const spans = [];
    if (!re || !text) return spans;
    try {
        const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
        const gRe = new RegExp(re.source, flags);
        let m;
        let guard = 0;
        while ((m = gRe.exec(text)) !== null && guard < maxHits) {
            guard++;
            const len = m[0].length;
            if (len === 0) {
                gRe.lastIndex++;
                continue;
            }
            spans.push([m.index, m.index + len]);
        }
    } catch (_) {}
    return spans;
}

function spansOverlap(aStart, aEnd, bStart, bEnd) {
    const overlap = Math.min(aEnd, bEnd) - Math.max(aStart, bStart);
    if (overlap <= 0) return false;
    const minLen = Math.min(aEnd - aStart, bEnd - bStart);
    return minLen > 0 && (overlap / minLen) >= 0.4;
}

function runRegexAudit() {
    const ctx = getContextSafe();
    const cfg = getSettings();
    const box = document.getElementById('st_mpb_regex_audit_box');
    if (!ctx || !box) return;

    if (!Array.isArray(cfg.ignoredRegexIds)) {
        cfg.ignoredRegexIds = [];
    }
    const ignoredSet = new Set(cfg.ignoredRegexIds);

    if (!cfg.auditGlobalRegex && !cfg.auditPresetRegex && !cfg.auditScopedRegex) {
        box.classList.add('open');
        box.innerHTML = '<div>请先至少勾选一个要体检的正则作用域（全局 / 预设 / 局部）。</div>';
        return;
    }

    const chatArr = Array.isArray(ctx.chat) ? ctx.chat : [];
    const corpus = [];
    for (const msg of chatArr) {
        if (!msg) continue;
        if (typeof msg.mes === 'string' && msg.mes) corpus.push(msg.mes);
        if (msg.extra && typeof msg.extra.reasoning === 'string' && msg.extra.reasoning) {
            corpus.push(msg.extra.reasoning);
        }
    }
    document.querySelectorAll('#chat .mes_text').forEach((el) => {
        if (el.innerHTML) corpus.push(el.innerHTML);
    });

    const allScripts = collectScopedRegexScripts(ctx, cfg);

    // 收集全部分组（全局+预设+局部）当前已开启正则在每段文本上的命中区间，用于识别“多选一”同类美化
    const allEnabledScripts = collectScopedRegexScripts(ctx, {
        auditGlobalRegex: true,
        auditPresetRegex: true,
        auditScopedRegex: true,
    }).filter((item) => item.script && !item.script.disabled && !(item.script.promptOnly && !item.script.markdownOnly));

    const enabledSpansByDoc = corpus.map(() => []);
    for (const item of allEnabledScripts) {
        const re = parseStRegex(item.script.findRegex, ctx);
        if (!re) continue;
        for (let i = 0; i < corpus.length; i++) {
            const hits = collectMatchSpans(re, corpus[i], 15);
            if (hits.length > 0) {
                enabledSpansByDoc[i].push(...hits);
            }
        }
    }

    let enabledMatched = 0;
    let promptOnlySkipped = 0;
    let alternativeSkipped = 0;
    let manualIgnoredSkipped = 0;
    const unmatchedEnabled = [];
    const matchedDisabled = [];

    for (const item of allScripts) {
        const s = item.script;
        if (s.promptOnly && !s.markdownOnly) {
            promptOnlySkipped++;
            continue;
        }
        const re = parseStRegex(s.findRegex, ctx);

        if (!s.disabled) {
            let hit = false;
            if (re) {
                for (const text of corpus) {
                    if (re.test(text)) {
                        hit = true;
                        break;
                    }
                }
            }
            if (hit) {
                enabledMatched++;
            } else {
                unmatchedEnabled.push({
                    id: s.id,
                    name: s.scriptName || '(未命名正则)',
                    scope: item.scope,
                    pattern: s.findRegex || '(空或无效正则)',
                });
            }
        } else {
            if (!re) continue;
            if (s.id && ignoredSet.has(s.id)) {
                manualIgnoredSkipped++;
                continue;
            }

            // 检查是否命中，且是否全部命中片段都已被其他“已开启”的同类正则覆盖（多选一美化）
            let anyHit = false;
            let hasUncoveredHit = false;

            for (let i = 0; i < corpus.length; i++) {
                const hits = collectMatchSpans(re, corpus[i], 10);
                if (hits.length === 0) continue;
                anyHit = true;

                const coveredSpans = enabledSpansByDoc[i];
                for (const [hStart, hEnd] of hits) {
                    const alreadyCovered = coveredSpans.some(([cStart, cEnd]) => spansOverlap(hStart, hEnd, cStart, cEnd));
                    if (!alreadyCovered) {
                        hasUncoveredHit = true;
                        break;
                    }
                }
                if (hasUncoveredHit) break;
            }

            if (anyHit) {
                if (!hasUncoveredHit) {
                    alternativeSkipped++;
                } else {
                    matchedDisabled.push({
                        id: s.id,
                        name: s.scriptName || '(未命名正则)',
                        scope: item.scope,
                        pattern: s.findRegex || '',
                    });
                }
            }
        }
    }

    lastAuditUnmatchedEnabled = unmatchedEnabled;
    lastAuditMatchedDisabled = matchedDisabled;
    box.classList.add('open');

    if (allScripts.length === 0) {
        box.innerHTML = '<div>所选作用域下暂无任何正则脚本。</div>';
        return;
    }

    const scopeNames = [
        cfg.auditGlobalRegex ? '全局' : null,
        cfg.auditPresetRegex ? '预设' : null,
        cfg.auditScopedRegex ? '局部' : null,
    ].filter(Boolean).join(' + ');

    const skipNotes = [];
    if (alternativeSkipped > 0) skipNotes.push(`自动跳过同类多选一 ${alternativeSkipped} 条`);
    if (manualIgnoredSkipped > 0) skipNotes.push(`手动忽略 ${manualIgnoredSkipped} 条`);
    if (promptOnlySkipped > 0) skipNotes.push(`仅提示词 ${promptOnlySkipped} 条`);

    const parts = [
        `<div>🔎 体检范围：<b>${scopeNames}</b>（共 ${allScripts.length} 条 ｜ 命中已开 <b>${enabledMatched}</b>）</div>`,
        skipNotes.length > 0 ? `<div class="st-mpb-hint">已过滤：${skipNotes.join(' ｜ ')}</div>` : '',
    ];

    if (matchedDisabled.length > 0) {
        const enableHtml = matchedDisabled.map((u, idx) => `
            <div class="st-mpb-regex-item">
                <input type="checkbox" class="st-mpb-regex-enable-pick" data-idx="${idx}" checked />
                <div class="st-mpb-regex-meta">
                    <div><b>[${escapeHtml(u.scope)}]</b> ${escapeHtml(u.name)}</div>
                    <div class="st-mpb-regex-pattern">${escapeHtml(u.pattern)}</div>
                </div>
                <button type="button" class="st-mpb-regex-ignore-btn" data-id="${escapeHtml(u.id || '')}" title="以后不再提醒开启此条">忽略</button>
            </div>
        `).join('');
        parts.push(`
            <div class="st-mpb-section-title">🟢 已关闭但有未覆盖匹配 (${matchedDisabled.length} 条，可一键开启或点右侧忽略)</div>
            <div class="st-mpb-regex-list">${enableHtml}</div>
            <button id="st_mpb_regex_enable_picked" type="button" class="st-mpb-action-btn">🔔 一键开启所选命中正则</button>
        `);
    } else {
        parts.push('<div>✅ 没有发现遗漏未开的正则（同类多选一已自动过滤）。</div>');
    }

    if (unmatchedEnabled.length > 0) {
        const disableHtml = unmatchedEnabled.map((u, idx) => `
            <label class="st-mpb-regex-item">
                <input type="checkbox" class="st-mpb-regex-disable-pick" data-idx="${idx}" checked />
                <div class="st-mpb-regex-meta">
                    <div><b>[${escapeHtml(u.scope)}]</b> ${escapeHtml(u.name)}</div>
                    <div class="st-mpb-regex-pattern">${escapeHtml(u.pattern)}</div>
                </div>
            </label>
        `).join('');
        parts.push(`
            <div class="st-mpb-section-title">🔴 已开启但当前聊天未命中 (${unmatchedEnabled.length} 条，可关闭省算力)</div>
            <div class="st-mpb-regex-list">${disableHtml}</div>
            <button id="st_mpb_regex_disable_picked" type="button" class="st-mpb-action-btn">🔕 一键关闭所选未命中正则</button>
        `);
    } else {
        parts.push('<div>✅ 所选范围内没有“已开启但未命中”的闲置正则。</div>');
    }

    const footerBtns = [];
    if (cfg.ignoredRegexIds.length > 0) {
        footerBtns.push(`<button id="st_mpb_regex_reset_ignore" type="button" class="st-mpb-action-btn">♻️ 清空忽略 (${cfg.ignoredRegexIds.length})</button>`);
    }
    footerBtns.push('<button id="st_mpb_regex_close_box" type="button" class="st-mpb-action-btn">✖ 收起体检结果</button>');
    parts.push(`<div class="st-mpb-btn-grid">${footerBtns.join('')}</div>`);

    box.innerHTML = parts.join('');

    box.querySelectorAll('.st-mpb-regex-ignore-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const id = btn.dataset.id;
            if (!id) return;
            const c = getSettings();
            if (!Array.isArray(c.ignoredRegexIds)) c.ignoredRegexIds = [];
            if (!c.ignoredRegexIds.includes(id)) {
                c.ignoredRegexIds.push(id);
                saveSettings();
            }
            if (window.toastr) window.toastr.info('已忽略该条正则，以后不再提醒开启。');
            runRegexAudit();
        });
    });

    document.getElementById('st_mpb_regex_reset_ignore')?.addEventListener('click', () => {
        const c = getSettings();
        c.ignoredRegexIds = [];
        saveSettings();
        if (window.toastr) window.toastr.success('已清空正则忽略列表。');
        runRegexAudit();
    });

    document.getElementById('st_mpb_regex_enable_picked')?.addEventListener('click', () => {
        applyRegexToggle('.st-mpb-regex-enable-pick:checked', lastAuditMatchedDisabled, false);
    });
    document.getElementById('st_mpb_regex_disable_picked')?.addEventListener('click', () => {
        applyRegexToggle('.st-mpb-regex-disable-pick:checked', lastAuditUnmatchedEnabled, true);
    });
    document.getElementById('st_mpb_regex_close_box')?.addEventListener('click', () => {
        box.classList.remove('open');
    });
}

function applyRegexToggle(selector, sourceList, targetDisabled) {
    const picks = Array.from(document.querySelectorAll(selector));
    if (picks.length === 0) {
        if (window.toastr) window.toastr.info('请先勾选至少一条正则。');
        return;
    }

    let changedCount = 0;
    for (const cb of picks) {
        const idx = parseInt(cb.dataset.idx, 10);
        const item = sourceList[idx];
        if (!item || !item.id) continue;

        const row = document.getElementById(item.id);
        const toggle = row ? row.querySelector('.disable_regex') : null;
        if (toggle && toggle.checked !== targetDisabled) {
            toggle.checked = targetDisabled;
            toggle.dispatchEvent(new Event('input', { bubbles: true }));
            toggle.dispatchEvent(new Event('change', { bubbles: true }));
            changedCount++;
        }
    }

    if (window.toastr) {
        const actionText = targetDisabled ? '关闭' : '开启';
        if (changedCount > 0) {
            window.toastr.success(`已安全${actionText} ${changedCount} 条正则并同步保存！`);
        } else {
            window.toastr.info('未找到对应的正则开关（请确认原生正则扩展已加载）。');
        }
    }
    runRegexAudit();
    refreshStatsUI();
}


function parseStRegexExact(findRegexStr, ctx) {
    if (!findRegexStr || typeof findRegexStr !== 'string') return null;
    let raw = findRegexStr;
    if (ctx && typeof ctx.substituteParams === 'function') {
        try {
            raw = ctx.substituteParams(raw);
        } catch (_) {}
    }
    const match = raw.match(/^\/([\s\S]+)\/([gimsuy]*)$/);
    try {
        if (match) {
            const flags = match[2].replace(/y/g, '');
            return new RegExp(match[1], flags);
        }
        return new RegExp(raw, 'g');
    } catch (_) {
        return null;
    }
}

function runRegexBenchmark() {
    const ctx = getContextSafe();
    const cfg = getSettings();
    const box = document.getElementById('st_mpb_regex_audit_box');
    if (!ctx || !box) return;

    if (!cfg.auditGlobalRegex && !cfg.auditPresetRegex && !cfg.auditScopedRegex) {
        box.classList.add('open');
        box.innerHTML = '<div>请先在上方勾选至少一个正则范围（全局 / 预设 / 局部）。</div>';
        return;
    }

    const chatArr = Array.isArray(ctx.chat) ? ctx.chat : [];
    const sampleTexts = [];
    // 取最近 40 楼作为测速样本，总字符上限约 100KB，避免极端回溯卡死手机
    let totalChars = 0;
    for (let i = chatArr.length - 1; i >= 0 && sampleTexts.length < 40 && totalChars < 100000; i--) {
        const msg = chatArr[i];
        if (!msg || typeof msg.mes !== 'string' || !msg.mes) continue;
        sampleTexts.push(msg.mes);
        totalChars += msg.mes.length;
    }

    if (sampleTexts.length === 0) {
        box.classList.add('open');
        box.innerHTML = '<div>当前未打开聊天记录或聊天为空，请先进入一个聊天再测速。</div>';
        return;
    }

    const allScripts = collectScopedRegexScripts(ctx, cfg);
    const enabledScripts = allScripts.filter((item) => item.script && !item.script.disabled);

    box.classList.add('open');
    if (enabledScripts.length === 0) {
        box.innerHTML = '<div>所选范围内当前没有已开启的正则。</div>';
        return;
    }

    const results = [];
    let grandTotalMs = 0;

    for (const item of enabledScripts) {
        const s = item.script;
        const re = parseStRegexExact(s.findRegex, ctx);
        if (!re) continue;

        let elapsed = 0;
        let hitFloors = 0;
        let aborted = false;

        for (let i = 0; i < sampleTexts.length; i++) {
            const text = sampleTexts[i];
            const t0 = performance.now();
            try {
                if (re.global) re.lastIndex = 0;
                let matched = false;
                text.replace(re, () => {
                    matched = true;
                    return '';
                });
                if (matched) hitFloors++;
            } catch (_) {}
            elapsed += (performance.now() - t0);
            // 单条正则累计超 50ms 提前熔断，防止灾难性回溯锁死页面
            if (elapsed >= 50) {
                aborted = true;
                break;
            }
        }

        grandTotalMs += elapsed;
        results.push({
            id: s.id,
            name: s.scriptName || '(未命名正则)',
            scope: item.scope,
            pattern: s.findRegex || '',
            ms: elapsed,
            hitFloors,
            aborted,
            promptOnly: Boolean(s.promptOnly && !s.markdownOnly),
        });
    }

    results.sort((a, b) => b.ms - a.ms);
    const topSlow = results.slice(0, 15);
    lastAuditUnmatchedEnabled = topSlow;

    const scopeNames = [
        cfg.auditGlobalRegex ? '全局' : null,
        cfg.auditPresetRegex ? '预设' : null,
        cfg.auditScopedRegex ? '局部' : null,
    ].filter(Boolean).join(' + ');

    const rowsHtml = topSlow.map((r, idx) => {
        const badge = r.aborted || r.ms >= 15 ? '🔴' : (r.ms >= 3 ? '🟡' : '🟢');
        const msText = r.aborted ? `>${r.ms.toFixed(1)}ms (疑似回溯)` : `${r.ms.toFixed(2)}ms`;
        const tagText = r.promptOnly ? ' · 仅提示词' : '';
        return `
            <label class="st-mpb-regex-item">
                <input type="checkbox" class="st-mpb-bench-disable-pick" data-idx="${idx}" />
                <div class="st-mpb-regex-meta">
                    <div>${badge} <b>${msText}</b> ｜ [${escapeHtml(r.scope)}] ${escapeHtml(r.name)}</div>
                    <div class="st-mpb-regex-pattern">命中 ${r.hitFloors}/${sampleTexts.length} 楼${tagText} ｜ ${escapeHtml(r.pattern)}</div>
                </div>
            </label>
        `;
    }).join('');

    box.innerHTML = [
        `<div>⏱️ 范围：<b>${scopeNames}</b> ｜ 已开 <b>${enabledScripts.length}</b> 条 ｜ 样本 <b>${sampleTexts.length}</b> 楼</div>`,
        `<div>总耗时：<b>${grandTotalMs.toFixed(2)} ms</b>（按单条耗时从慢到快 Top ${topSlow.length}）</div>`,
        `<div class="st-mpb-hint">🔴 ≥15ms 明显拖慢 ｜ 🟡 ≥3ms 偏慢 ｜ 🟢 &lt;3ms 轻量（勾选想停用的条目再点关闭）</div>`,
        `<div class="st-mpb-regex-list">${rowsHtml}</div>`,
        `<div class="st-mpb-btn-grid">
            <button id="st_mpb_bench_disable_picked" type="button" class="st-mpb-action-btn">关闭所选正则</button>
            <button id="st_mpb_bench_close_box" type="button" class="st-mpb-action-btn">收起测速</button>
        </div>`,
    ].join('');

    document.getElementById('st_mpb_bench_disable_picked')?.addEventListener('click', () => {
        const picks = Array.from(document.querySelectorAll('.st-mpb-bench-disable-pick:checked'));
        if (picks.length === 0) {
            if (window.toastr) window.toastr.info('请先勾选要关闭的慢正则。');
            return;
        }
        let changedCount = 0;
        for (const cb of picks) {
            const idx = parseInt(cb.dataset.idx, 10);
            const item = topSlow[idx];
            if (!item || !item.id) continue;
            const row = document.getElementById(item.id);
            const toggle = row ? row.querySelector('.disable_regex') : null;
            if (toggle && !toggle.checked) {
                toggle.checked = true;
                toggle.dispatchEvent(new Event('input', { bubbles: true }));
                toggle.dispatchEvent(new Event('change', { bubbles: true }));
                changedCount++;
            }
        }
        if (window.toastr) {
            if (changedCount > 0) {
                window.toastr.success(`已关闭 ${changedCount} 条慢正则并同步保存！`);
            } else {
                window.toastr.info('未找到对应的正则开关（请先点开一次原生正则面板再试）。');
            }
        }
        runRegexBenchmark();
    refreshStatsUI();
    });

    document.getElementById('st_mpb_bench_close_box')?.addEventListener('click', () => {
        box.classList.remove('open');
    });
}

// ----------------------------------------------------------------------------
// 模块 D：全页 DOM 大户 + 单个拓展/插件 DOM 精确透视排行
// ----------------------------------------------------------------------------
function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function describeEl(el) {
    if (!el) return '?';
    if (el.id === 'secrets_datalists') return '酒馆自带密钥表 (#secrets_datalists)';
    let s = el.tagName.toLowerCase();
    if (el.id) {
        s += `#${el.id}`;
    } else if (el.className && typeof el.className === 'string' && el.className.trim()) {
        const cls = el.className.trim().split(/\s+/).slice(0, 2).join('.');
        s += `.${cls}`;
    } else {
        // 匿名容器尝试提取内部第一个有 ID 的子节点或短标题，方便辨认插件
        const innerIdEl = el.querySelector('[id]');
        if (innerIdEl && innerIdEl.id) {
            s += ` (含 #${innerIdEl.id.slice(0, 24)})`;
        } else {
            const titleEl = el.querySelector('h1, h2, h3, h4, b, header, button');
            const hint = titleEl && titleEl.textContent ? titleEl.textContent.replace(/\s+/g, ' ').trim().slice(0, 14) : '';
            if (hint) s += ` ("${hint}")`;
        }
    }
    return s;
}

function extractExtensionLabel(el) {
    const header = el.querySelector('.inline-drawer-header b, .inline-drawer-header span, .inline-drawer-header, h3, h4');
    if (header && header.textContent) {
        const txt = header.textContent.replace(/\s+/g, ' ').trim();
        if (txt) return txt.slice(0, 32);
    }
    if (el.id) return `#${el.id}`;
    return describeEl(el);
}

function collectPerExtensionDomRank() {
    const items = [];
    const containers = [
        document.getElementById('extensions_settings'),
        document.getElementById('extensions_settings2'),
    ].filter(Boolean);

    for (const container of containers) {
        for (const child of Array.from(container.children)) {
            if (!child || child.nodeType !== 1) continue;
            const count = child.getElementsByTagName('*').length + 1;
            const name = extractExtensionLabel(child);
            const isSelf = child.id === PANEL_ID;
            items.push({
                name: isSelf ? `${name} (本助手)` : name,
                count,
                source: '设置面板',
            });
        }
    }

    for (const child of Array.from(document.body.children)) {
        if (!child || child.nodeType !== 1) continue;
        if (child.id && KNOWN_HOST_TOP_IDS.has(child.id)) continue;
        const count = child.getElementsByTagName('*').length + 1;
        if (count >= 150) {
            items.push({
                name: describeEl(child),
                count,
                source: '顶层浮层',
            });
        }
    }

    items.sort((a, b) => b.count - a.count);
    return items;
}

function collectDomOffenders() {
    const buckets = [
        { name: '拓展设置区 (#extensions_settings*)', els: [document.getElementById('extensions_settings'), document.getElementById('extensions_settings2')] },
        { name: '聊天消息区 (#chat)', el: document.getElementById('chat') },
        { name: '预设/提示词面板 (#left-nav-panel)', el: document.getElementById('left-nav-panel') },
        { name: '世界书条目 (#world_popup_entries_list)', el: document.getElementById('world_popup_entries_list') },
        { name: '角色卡列表 (#rm_print_characters_block)', el: document.getElementById('rm_print_characters_block') },
        { name: 'API连接面板 (#rm_api_block)', el: document.getElementById('rm_api_block') },
        { name: '高级格式化A (#AdvancedFormatting)', el: document.getElementById('AdvancedFormatting') },
        { name: 'UI美化设置 (#user-settings-block)', el: document.getElementById('user-settings-block') },
        { name: '背景图库 (#Backgrounds)', el: document.getElementById('Backgrounds') },
        { name: 'User人设 (#PersonaManagement)', el: document.getElementById('PersonaManagement') },
    ];

    const results = [];
    for (const b of buckets) {
        let count = 0;
        if (b.el) {
            count = b.el.getElementsByTagName('*').length;
        } else if (Array.isArray(b.els)) {
            for (const item of b.els) {
                if (item) count += item.getElementsByTagName('*').length;
            }
        }
        results.push({ name: b.name, count });
    }

    for (const child of Array.from(document.body.children)) {
        if (!child || child.nodeType !== 1) continue;
        if (child.id && KNOWN_HOST_TOP_IDS.has(child.id)) continue;
        const c = child.getElementsByTagName('*').length;
        if (c >= 600) {
            results.push({ name: `外部挂载 (${describeEl(child)})`, count: c });
        }
    }

    let maxMesNodes = 0;
    let maxMesId = '';
    document.querySelectorAll('#chat .mes').forEach((mes) => {
        const c = mes.getElementsByTagName('*').length;
        if (c > maxMesNodes) {
            maxMesNodes = c;
            maxMesId = mes.getAttribute('mesid') || '?';
        }
    });

    results.sort((a, b) => b.count - a.count);
    return { topList: results, maxMesNodes, maxMesId };
}

function collectDiagnostics() {
    const ctx = getContextSafe();
    const chatArr = (ctx && Array.isArray(ctx.chat)) ? ctx.chat : [];
    const domNodes = document.getElementsByTagName('*').length;
    const renderedMes = document.querySelectorAll('#chat .mes').length;
    const collapsedBoxes = document.querySelectorAll('#chat .st-mpb-collapsed-box').length;

    let hiddenSwipes = 0;
    let totalChars = 0;
    for (const msg of chatArr) {
        if (!msg) continue;
        if (typeof msg.mes === 'string') totalChars += msg.mes.length;
        if (Array.isArray(msg.swipes) && msg.swipes.length > 1) {
            hiddenSwipes += (msg.swipes.length - 1);
            for (const s of msg.swipes) {
                if (typeof s === 'string') totalChars += s.length;
            }
        }
    }
    const approxKB = Math.round((totalChars * 2) / 1024);
    const offenders = collectDomOffenders();
    const extRank = collectPerExtensionDomRank();

    return {
        domNodes,
        renderedMes,
        collapsedBoxes,
        chatLength: chatArr.length,
        hiddenSwipes,
        approxKB,
        offenders,
        extRank,
    };
}

function refreshStatsUI() {
    const box = document.getElementById('st_mpb_stats_box');
    if (!box) return;
    const d = collectDiagnostics();
    const env = detectEnv();
    const domWarn = d.domNodes > 15000 ? ' 🔴过高' : (d.domNodes > 8000 ? ' ⚠️偏高' : ' ✅健康');
    const swipeWarn = d.hiddenSwipes > 30 ? ' ⚠️建议清理' : '';
    const windowNote = env.isTauri ? '（当前窗口）' : '';

    const topHtml = d.offenders.topList
        .filter((x) => x.count > 0)
        .slice(0, 5)
        .map((x) => `<li>${escapeHtml(x.name)}：<b>${x.count}</b></li>`)
        .join('');

    const extHtml = d.extRank
        .slice(0, 10)
        .map((x) => {
            const badge = x.count >= 1500 ? '🔴' : (x.count >= 500 ? '🟡' : '🟢');
            return `<li>${badge} ${escapeHtml(x.name)} <span style="opacity:0.7;">[${x.source}]</span>：<b>${x.count}</b></li>`;
        })
        .join('');

    const heaviestLine = d.offenders.maxMesNodes > 0
        ? `<div>最重单楼：第 <b>${escapeHtml(d.offenders.maxMesId)}</b> 楼（<b>${d.offenders.maxMesNodes}</b> 节点）</div>`
        : '';

    box.innerHTML = [
        `<div>页面总 DOM 节点：<b>${d.domNodes}</b>${domWarn}</div>`,
        `<div>已渲染楼层：<b>${d.renderedMes}</b> 楼 ｜ 已收起面板：<b>${d.collapsedBoxes}</b> 处</div>`,
        heaviestLine,
        `<div>载入楼层${windowNote}：<b>${d.chatLength}</b> 楼 ｜ 预估文本：<b>${d.approxKB} KB</b></div>`,
        `<div>隐藏 Swipe 分支${windowNote}：<b>${d.hiddenSwipes}</b> 条${swipeWarn}</div>`,
        topHtml ? `<div class="st-mpb-section-title">📊 页面区域 DOM 排行 Top 5</div><ul class="st-mpb-top-list">${topHtml}</ul>` : '',
        extHtml ? `<div class="st-mpb-section-title">🔌 单个拓展/浮层 DOM 排行 Top 10</div><ul class="st-mpb-top-list">${extHtml}</ul>` : '',
    ].join('');
}

async function cleanHiddenSwipes(btnEl) {
    const ctx = getContextSafe();
    if (!ctx || !Array.isArray(ctx.chat) || ctx.chat.length === 0) {
        if (window.toastr) window.toastr.info('当前没有可清理的聊天记录。');
        return;
    }

    const cfg = getSettings();
    const endIndex = cfg.keepLastSwipeOnClean ? ctx.chat.length - 1 : ctx.chat.length;
    let count = 0;
    for (let i = 0; i < endIndex; i++) {
        const msg = ctx.chat[i];
        if (msg && Array.isArray(msg.swipes) && msg.swipes.length > 1) {
            count += (msg.swipes.length - 1);
        }
    }

    if (count === 0) {
        if (window.toastr) window.toastr.info('当前没有多余的隐藏 Swipe 分支。');
        return;
    }

    if (!pendingSwipeConfirm) {
        pendingSwipeConfirm = true;
        if (btnEl) btnEl.textContent = `⚠️ 再点一次确认 (${count}条)`;
        if (pendingSwipeTimer) clearTimeout(pendingSwipeTimer);
        pendingSwipeTimer = setTimeout(() => {
            pendingSwipeConfirm = false;
            if (btnEl) btnEl.textContent = '清理隐藏分支';
        }, 5000);
        return;
    }

    pendingSwipeConfirm = false;
    if (pendingSwipeTimer) clearTimeout(pendingSwipeTimer);
    if (btnEl) btnEl.textContent = '清理隐藏分支';

    for (let i = 0; i < endIndex; i++) {
        const msg = ctx.chat[i];
        if (!msg || !Array.isArray(msg.swipes) || msg.swipes.length <= 1) continue;

        const idx = Number.isInteger(msg.swipe_id) ? msg.swipe_id : 0;
        const activeText = msg.swipes[idx] !== undefined ? msg.swipes[idx] : msg.mes;
        msg.swipes = [activeText];
        msg.swipe_id = 0;

        if (Array.isArray(msg.swipe_info) && msg.swipe_info.length > 1) {
            msg.swipe_info = [msg.swipe_info[idx] || {}];
        }
    }

    if (typeof ctx.saveChatConditional === 'function') {
        await ctx.saveChatConditional();
    }
    refreshStatsUI();
    if (window.toastr) {
        window.toastr.success(`已清理 ${count} 条隐藏分支并保存！`);
    }
}

// ----------------------------------------------------------------------------
// 设置面板 UI 构建
// ----------------------------------------------------------------------------

function buildSettingsPanel() {
    if (document.getElementById(PANEL_ID)) return;

    const container = document.getElementById('extensions_settings2')
        || document.getElementById('extensions_settings');
    if (!container) return;

    const cfg = getSettings();
    const env = detectEnv();
    const hostLabel = env.isTauri ? 'TauriTavern' : 'SillyTavern / SD';
    const osLabel = env.isIOS ? 'iOS' : (env.isAndroid ? 'Android' : 'Web');

    const toggleRow = (id, label, checked) => `
        <label class="st-mpb-item">
            <span class="st-mpb-item-label">${label}</span>
            <span class="st-mpb-switch">
                <input id="${id}" type="checkbox" ${checked ? 'checked' : ''} />
                <span class="st-mpb-slider"></span>
            </span>
        </label>`;

    const html = `
<div id="${PANEL_ID}" class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
        <b>移动端性能助手</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
        <div class="st-mpb-settings-group">
            <div class="st-mpb-env-bar">
                <span><span class="st-mpb-env-dot"></span><b>${hostLabel}</b> · ${osLabel}</span>
                <span class="st-mpb-env-tag">v2.1</span>
            </div>

            <div class="st-mpb-card">
                <div class="st-mpb-card-title">核心优化</div>
                ${toggleRow('st_mpb_enabled', '总开关', cfg.enabled)}
                ${toggleRow('st_mpb_gpu_safe', 'GPU 减负模式', cfg.gpuSafeMode)}
                ${toggleRow('st_mpb_ime_smooth', '键盘顺滑优化', cfg.imeSmoothMode)}
                ${toggleRow('st_mpb_panel_opt', '顶栏抽屉优化', cfg.panelListOpt)}
                ${toggleRow('st_mpb_cv', '屏外楼层休眠', cfg.contentVisibility)}
            </div>

            <div class="st-mpb-card">
                <div class="st-mpb-card-title">楼层收起</div>
                ${toggleRow('st_mpb_collapse_html', '收起旧楼状态栏 / iframe', cfg.collapseOldHtml)}
                <div class="st-mpb-item">
                    <label class="st-mpb-item-label" for="st_mpb_keep_recent_char">保留最新角色楼层</label>
                    <input id="st_mpb_keep_recent_char" class="st-mpb-num-input" type="number" min="0" max="20" value="${cfg.keepRecentCharCount}" />
                </div>
                <div class="st-mpb-item">
                    <label class="st-mpb-item-label" for="st_mpb_min_nodes">旧楼折叠节点阈值</label>
                    <input id="st_mpb_min_nodes" class="st-mpb-num-input" type="number" min="4" max="200" value="${cfg.collapseMinNodes}" />
                </div>
                ${toggleRow('st_mpb_collapse_mega', '折叠最新楼超重纯 HTML', cfg.collapseMegaInRecent)}
                <div class="st-mpb-item">
                    <label class="st-mpb-item-label" for="st_mpb_mega_threshold">超重纯 HTML 阈值</label>
                    <input id="st_mpb_mega_threshold" class="st-mpb-num-input" type="number" min="100" max="5000" value="${cfg.megaBlockThreshold}" />
                </div>
            </div>

            <div class="st-mpb-card">
                <div class="st-mpb-card-title">正则与分支</div>
                <div class="st-mpb-scope-row">
                    <span class="st-mpb-item-label">体检范围</span>
                    <div class="st-mpb-scope-pills">
                        <label class="st-mpb-pill"><input id="st_mpb_audit_global" type="checkbox" ${cfg.auditGlobalRegex ? 'checked' : ''} /><span>全局</span></label>
                        <label class="st-mpb-pill"><input id="st_mpb_audit_preset" type="checkbox" ${cfg.auditPresetRegex ? 'checked' : ''} /><span>预设</span></label>
                        <label class="st-mpb-pill"><input id="st_mpb_audit_scoped" type="checkbox" ${cfg.auditScopedRegex ? 'checked' : ''} /><span>局部</span></label>
                    </div>
                </div>
                ${toggleRow('st_mpb_keep_last_swipe', '清理时保留最新楼分支', cfg.keepLastSwipeOnClean)}
            </div>

            <div id="st_mpb_stats_box" class="st-mpb-stats-card">点击「刷新诊断」查看当前 DOM 状态</div>
            <div id="st_mpb_regex_audit_box" class="st-mpb-regex-audit-box"></div>

            <div class="st-mpb-btn-grid">
                <button id="st_mpb_btn_refresh" type="button" class="st-mpb-action-btn">刷新诊断</button>
                <button id="st_mpb_btn_regex_audit" type="button" class="st-mpb-action-btn">体检正则</button>
                <button id="st_mpb_btn_regex_bench" type="button" class="st-mpb-action-btn">正则测速</button>
                <button id="st_mpb_btn_clean_swipes" type="button" class="st-mpb-action-btn">清理隐藏分支</button>
                <button id="st_mpb_btn_rescan" type="button" class="st-mpb-action-btn">收起旧楼</button>
                <button id="st_mpb_btn_expand_all" type="button" class="st-mpb-action-btn">全部展开</button>
            </div>
        </div>
    </div>
</div>`;

    container.insertAdjacentHTML('beforeend', html);

    const bindCheckbox = (id, key, afterFn) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('change', () => {
            const c = getSettings();
            c[key] = el.checked;
            saveSettings();
            if (afterFn) afterFn();
        });
    };

    const bindNumber = (id, key, min, max, afterFn) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('change', () => {
            const c = getSettings();
            let val = parseInt(el.value, 10);
            if (Number.isNaN(val)) val = DEFAULT_SETTINGS[key];
            val = Math.min(max, Math.max(min, val));
            el.value = String(val);
            c[key] = val;
            saveSettings();
            if (afterFn) afterFn();
        });
    };

    bindCheckbox('st_mpb_enabled', 'enabled', () => {
        applyBodyClasses();
        scheduleScan(50);
    });
    bindCheckbox('st_mpb_gpu_safe', 'gpuSafeMode', applyBodyClasses);
    bindCheckbox('st_mpb_ime_smooth', 'imeSmoothMode', applyBodyClasses);
    bindCheckbox('st_mpb_panel_opt', 'panelListOpt', applyBodyClasses);
    bindCheckbox('st_mpb_cv', 'contentVisibility', applyBodyClasses);
    bindCheckbox('st_mpb_collapse_html', 'collapseOldHtml', () => scheduleScan(50));
    bindCheckbox('st_mpb_collapse_mega', 'collapseMegaInRecent', () => {
        restoreAllCollapsed();
        scheduleScan(50);
    });
    bindCheckbox('st_mpb_keep_last_swipe', 'keepLastSwipeOnClean');
    bindCheckbox('st_mpb_audit_global', 'auditGlobalRegex');
    bindCheckbox('st_mpb_audit_preset', 'auditPresetRegex');
    bindCheckbox('st_mpb_audit_scoped', 'auditScopedRegex');

    bindNumber('st_mpb_keep_recent_char', 'keepRecentCharCount', 0, 20, () => {
        restoreAllCollapsed();
        scheduleScan(50);
    });
    bindNumber('st_mpb_min_nodes', 'collapseMinNodes', 4, 200, () => {
        restoreAllCollapsed();
        scheduleScan(50);
    });
    bindNumber('st_mpb_mega_threshold', 'megaBlockThreshold', 100, 5000, () => {
        restoreAllCollapsed();
        scheduleScan(50);
    });

    document.getElementById('st_mpb_btn_refresh')?.addEventListener('click', refreshStatsUI);
    document.getElementById('st_mpb_btn_regex_audit')?.addEventListener('click', runRegexAudit);
    document.getElementById('st_mpb_btn_regex_bench')?.addEventListener('click', runRegexBenchmark);
    document.getElementById('st_mpb_btn_rescan')?.addEventListener('click', () => {
        removeRecollapseBars(document.getElementById('chat') || document);
        document.querySelectorAll('#chat [data-mpb-expanded]').forEach((el) => {
            delete el.dataset.mpbExpanded;
        });
        scanAndCollapseOldMessages();
        refreshStatsUI();
    });
    document.getElementById('st_mpb_btn_expand_all')?.addEventListener('click', () => {
        restoreAllCollapsed();
        refreshStatsUI();
    });
    const cleanBtn = document.getElementById('st_mpb_btn_clean_swipes');
    cleanBtn?.addEventListener('click', () => cleanHiddenSwipes(cleanBtn));

    refreshStatsUI();
}

// ----------------------------------------------------------------------------
// 初始化入口（兼容 TauriTavern 2.3.0 / 2.5.1 延迟激活与 SillyTavern 1.19.x）
// ----------------------------------------------------------------------------
async function init() {
    if (isInitialized) return;

    const ttReady = window.__TAURITAVERN__?.ready || window.__TAURITAVERN_MAIN_READY__;
    if (ttReady && typeof ttReady.then === 'function') {
        try {
            await ttReady;
        } catch (_) {}
    }

    const ctx = getContextSafe();
    if (!ctx) return;
    isInitialized = true;

    const env = detectEnv();
    applyBodyClasses();
    buildSettingsPanel();
    setupImeGuard();
    setupChatInteractGuard();

    const { eventSource, event_types } = ctx;
    if (eventSource && event_types) {
        if (!env.isBoundedSurface) {
            const scanEvents = [
                event_types.CHAT_CHANGED,
                event_types.CHAT_LOADED,
                event_types.CHARACTER_MESSAGE_RENDERED,
                event_types.USER_MESSAGE_RENDERED,
                event_types.MORE_MESSAGES_LOADED,
                event_types.MESSAGE_SWIPED,
                event_types.MESSAGE_UPDATED,
                event_types.MESSAGE_EDITED,
                event_types.MESSAGE_DELETED,
            ].filter(Boolean);

            for (const ev of scanEvents) {
                eventSource.on(ev, () => {
                    if (ev === event_types.CHAT_CHANGED || ev === event_types.CHAT_LOADED) {
                        resetGenerationState();
                    }
                    scheduleScan(240);
                });
            }
        }

        if (env.isBoundedSurface && event_types.CHAT_CHANGED) {
            eventSource.on(event_types.CHAT_CHANGED, resetGenerationState);
        }

        if (event_types.GENERATION_STARTED) {
            eventSource.on(event_types.GENERATION_STARTED, onGenerationStart);
        }
        if (event_types.GENERATION_ENDED) {
            eventSource.on(event_types.GENERATION_ENDED, onGenerationEnd);
        }
        if (event_types.GENERATION_STOPPED) {
            eventSource.on(event_types.GENERATION_STOPPED, onGenerationEnd);
        }
    }


    if (!env.isBoundedSurface) {
        scheduleScan(700);
    }

    console.log(`[ST-Mobile-Perf-Booster] v2.1.0 已加载 (Tauri=${env.isTauri}, Bounded=${env.isBoundedSurface}, iOS=${env.isIOS})`);
}

function bootstrap() {
    if (getContextSafe()) {
        init();
        return;
    }
    if (window.jQuery) {
        window.jQuery(() => init());
    } else if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => init(), { once: true });
    } else {
        setTimeout(() => init(), 300);
    }
}

bootstrap();
