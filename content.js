// WebLinkSniffer — content script
//
// 职责：提取页面内所有可打开的链接 → 按用户配置过滤 → 回传给 popup。
//
// 结构说明：
// - 整体包在 IIFE 里。原因是 popup 在「找不到 content script」时会用
//   chrome.scripting.executeScript 重新注入本文件；如果是在同一隔离环境里二次执行，
//   顶层的 const/let 会抛 "Identifier has already been declared"，整个脚本直接失败。
// - 用 window 上的标记位防止重复注册 onMessage 监听器（否则一次消息会收到多个响应）。
(() => {
    'use strict';

    const LOADED_FLAG = '__WLS_CONTENT_SCRIPT_LOADED__';

    // 扩展被重载后，旧脚本所在的隔离环境里 chrome.runtime 会失效（id 为空），
    // 此时不能因为「标记位已存在」就跳过，否则注入的新脚本不会注册监听器。
    let hasLiveRuntime = true;
    try {
        hasLiveRuntime = !!(chrome && chrome.runtime && chrome.runtime.id);
    } catch (e) {
        hasLiveRuntime = false;
    }
    if (window[LOADED_FLAG] && hasLiveRuntime) return;

    // ==================== 常量 ====================

    // 无法作为普通页面打开的协议
    const SKIP_SCHEME_PATTERN = /^(?:javascript|mailto|tel|data|blob|sms|callto|about|file|chrome-extension|moz-extension|view-source):/i;

    // 与页面内容无关的追踪 / 缓存 / 交互参数（只用于 dedup，不会改写展示的链接）
    //
    // ⚠️ 不要往这里加 v / t / ver / timestamp / page / id 这类参数：
    //    YouTube 的 ?v=ID、API 的 ?v=2、分页的 ?page=2 都靠参数决定内容，
    //    一旦剥离，不同页面会被算成同一个链接而被去重丢掉。
    const TRACKING_PARAMS = new Set([
        // 营销 / 广告投放
        'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
        'utm_source_platform', 'utm_creative_format', 'utm_marketing_tactic',
        'fbclid', 'gclid', 'msclkid', 'dclid', 'twclid', 'yclid', 'igshid',
        'mc_cid', 'mc_eid', 'mkt_tok', 'vero_id', 'wickedid', 'ck_subscriber_id',
        'oly_enc_id', 'oly_anon_id', 'trk', 'trkcampaign',
        '_ga', '_gl', '_gcl_au', '_hsenc', '_hsmi',
        // 来源 / 推荐
        'ref', 'ref_src', 'ref_url', 'referrer', 'source', 'si',
        // 缓存破坏
        '_', 'nocache', 'rand', 'random',
        // 评论 / 回复交互（WordPress 等，同一篇文章的重复链接）
        'replyto', 'replytocom', 'comment_id', 'commentid', 'showcomment'
    ]);

    const IMAGE_EXTENSIONS = new Set([
        '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.svg', '.webp',
        '.ico', '.tiff', '.tif', '.avif', '.heic', '.heif'
    ]);
    const MEDIA_EXTENSIONS = new Set([
        '.mp4', '.mp3', '.avi', '.mov', '.wmv', '.flv', '.webm',
        '.ogg', '.wav', '.m4a', '.m4v', '.mkv', '.3gp'
    ]);

    const CONTENT_CLASS_PATTERN = /\b(content|article|post|entry|body|text)\b/i;
    const CONTENT_ID_PATTERN = /\b(content|article|post|entry|main)\b/i;

    const MAX_TITLE_LENGTH = 100;
    const MAX_BODY_TEXT_LENGTH = 2000;

    // ==================== URL 规范化 ====================

    /**
     * 哈希路由（#/route、#!/route）属于页面身份的一部分，不能当作锚点剥离。
     */
    function isRouteHash(hash) {
        return typeof hash === 'string' && hash.length > 2 && /^#!?\//.test(hash);
    }

    /**
     * 返回剥离追踪参数后的 search（不带参数时返回空字符串）。
     * 只在真的删除了参数时才重新序列化，避免无谓的编码差异。
     */
    function searchWithoutTrackingParams(parsed) {
        if (!parsed.search) return '';

        const kept = [];
        for (const [key, value] of parsed.searchParams) {
            if (!TRACKING_PARAMS.has(key.toLowerCase())) kept.push([key, value]);
        }
        if (kept.length === parsed.searchParams.size) return parsed.search;
        if (kept.length === 0) return '';

        const params = new URLSearchParams();
        kept.forEach(([key, value]) => params.append(key, value));
        return '?' + params.toString();
    }

    /**
     * URL 的基础部分：去掉尾部斜杠、锚点（哈希路由除外）和追踪参数。
     * 用于判断「同一个页面的不同定位」以及去重。
     */
    function baseUrlFromParsed(parsed) {
        let pathname = parsed.pathname;
        if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);

        const hash = isRouteHash(parsed.hash) ? parsed.hash : '';
        return parsed.origin + pathname + searchWithoutTrackingParams(parsed) + hash;
    }

    /**
     * 去重 Key：在 baseUrl 基础上再规范化 http→https 与 www. 前缀。
     */
    function dedupKeyFromParsed(parsed) {
        // 直接在已解析的 URL 上拼装，避免为去重再 new URL 一次（热路径，每个链接一次）
        let pathname = parsed.pathname;
        if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);

        const protocol = parsed.protocol === 'http:' ? 'https:' : parsed.protocol;
        const host = parsed.hostname.startsWith('www.') ? parsed.hostname.slice(4) : parsed.hostname;
        const port = parsed.port ? ':' + parsed.port : '';
        const hash = isRouteHash(parsed.hash) ? parsed.hash : '';

        return protocol + '//' + host + port + pathname + searchWithoutTrackingParams(parsed) + hash;
    }

    function getBaseUrl(url) {
        try {
            return baseUrlFromParsed(new URL(url));
        } catch (e) {
            let base = String(url);
            const hashIndex = base.indexOf('#');
            if (hashIndex > -1) base = base.substring(0, hashIndex);
            if (base.length > 1 && base.endsWith('/')) base = base.slice(0, -1);
            return base;
        }
    }

    function getDedupKey(url) {
        try {
            return dedupKeyFromParsed(new URL(url));
        } catch (e) {
            return getBaseUrl(url);
        }
    }

    /**
     * 剥离追踪参数（对外接口，保持原有行为：不改写无关参数）。
     */
    function stripInsignificantParams(url) {
        try {
            const parsed = new URL(url);
            if (!parsed.search) return url;
            const search = searchWithoutTrackingParams(parsed);
            if (search === parsed.search) return url;
            parsed.search = search;
            return parsed.toString();
        } catch (e) {
            return url;
        }
    }

    // ==================== 媒体资源判断 ====================

    function isMediaResource(url) {
        let pathname;
        try {
            pathname = typeof url === 'string' ? new URL(url).pathname : url.pathname;
        } catch (e) {
            return false;
        }
        if (!pathname) return false;

        const dotIndex = pathname.lastIndexOf('.');
        if (dotIndex === -1) return false;

        const ext = pathname.slice(dotIndex).toLowerCase();
        return IMAGE_EXTENSIONS.has(ext) || MEDIA_EXTENSIONS.has(ext);
    }

    // ==================== 内容区判断（带缓存） ====================

    /**
     * 判断元素是否位于正文区域。
     *
     * 原实现为每个 <a> 向上遍历最多 20 层父节点，在链接多的页面上是 O(n×depth)
     * 的重复计算。这里改成「对祖先结果做 WeakMap 记忆化」的递归：
     * 每个 DOM 节点最多计算一次，判定顺序与原实现保持一致。
     */
    function createContentAreaResolver() {
        const cache = new WeakMap();

        function classOrIdLooksLikeContent(el) {
            try {
                const className = typeof el.className === 'string' ? el.className : '';
                if (className && CONTENT_CLASS_PATTERN.test(className)) return true;
                const id = el.id || '';
                if (id && CONTENT_ID_PATTERN.test(id)) return true;
            } catch (e) { /* ignore */ }
            return false;
        }

        function resolve(el) {
            if (!el) return true;
            const cached = cache.get(el);
            if (cached !== undefined) return cached;

            let result;
            const tagName = (el.tagName || '').toLowerCase();
            const role = el.getAttribute ? el.getAttribute('role') : null;

            if (tagName === 'nav' || tagName === 'footer' || tagName === 'header' || role === 'navigation') {
                result = false;
            } else if (tagName === 'body' || tagName === 'html' || !el.parentElement) {
                // 没有语义标记的页面：遍历到 body 视为正文（沿用 v3 行为）
                result = true;
            } else if (tagName === 'main' || tagName === 'article' || tagName === 'section' ||
                role === 'main' || role === 'article') {
                result = true;
            } else if (classOrIdLooksLikeContent(el)) {
                result = true;
            } else {
                result = resolve(el.parentElement);
            }

            cache.set(el, result);
            return result;
        }

        return resolve;
    }

    // ==================== 链接提取 ====================

    function extractTitle(anchor, href) {
        // textContent 不触发布局；先按上限截断，避免对大段嵌套结构做完整 trim
        let title = '';
        try {
            title = (anchor.textContent || '').trim();
        } catch (e) { /* ignore */ }

        if (!title) {
            title = anchor.getAttribute('title') || anchor.getAttribute('aria-label') || '';
        }
        if (!title) {
            try {
                const urlObj = new URL(href);
                title = urlObj.hostname + urlObj.pathname;
            } catch (e) {
                title = href;
            }
        }
        if (title.length > MAX_TITLE_LENGTH) {
            title = title.substring(0, MAX_TITLE_LENGTH - 3) + '...';
        }
        return title;
    }

    /**
     * 提取页面中所有链接（已去重，按域名/路径排序）。
     *
     * 返回字段：url / title / hasHashOrQuery / yPosition / isContentArea
     */
    function getAllLinks() {
        const links = [];
        if (typeof document.querySelectorAll !== 'function') return links;

        const resolveContentArea = createContentAreaResolver();
        const seenHrefs = new Set();
        const byDedupKey = new Map(); // dedupKey -> links 中的记录

        let currentPageKey = null;
        try {
            currentPageKey = dedupKeyFromParsed(new URL(window.location.href));
        } catch (e) { /* ignore */ }

        const anchors = document.querySelectorAll('a[href]');
        for (let i = 0; i < anchors.length; i++) {
            const anchor = anchors[i];
            try {
                const href = anchor.href;
                if (!href || SKIP_SCHEME_PATTERN.test(href)) continue;
                if (seenHrefs.has(href)) continue;

                let parsed;
                try {
                    parsed = new URL(href);
                } catch (e) {
                    continue;
                }

                if (isMediaResource(parsed)) continue;

                const dedupKey = dedupKeyFromParsed(parsed);
                // 指向当前页面自身的链接（含 #anchors）没有意义
                if (dedupKey === currentPageKey) continue;

                seenHrefs.add(href);

                let yPosition = 0;
                try {
                    const rect = anchor.getBoundingClientRect();
                    yPosition = rect.top + (window.scrollY || 0);
                } catch (e) { /* ignore */ }

                const cleanUrl = baseUrlFromParsed(parsed);
                const record = {
                    url: href,
                    title: extractTitle(anchor, href),
                    hasHashOrQuery: href !== cleanUrl,
                    yPosition,
                    isContentArea: resolveContentArea(anchor.parentElement),
                    _sortKey: dedupKey
                };

                const existing = byDedupKey.get(dedupKey);
                if (!existing) {
                    record.index = links.length;
                    byDedupKey.set(dedupKey, record);
                    links.push(record);
                } else if (!record.hasHashOrQuery && existing.hasHashOrQuery) {
                    // 同一个页面既有带锚点/参数的链接又有干净的链接时，保留干净的那个
                    const index = existing.index;
                    if (index !== -1) {
                        record.index = index;
                        links[index] = record;
                    }
                    byDedupKey.set(dedupKey, record);
                }
            } catch (error) {
                console.error('处理链接时出错:', error);
            }
        }

        // 稳定输出顺序（域名 + 路径）。popup 会按相关性重新排序，这里只是保证结果可复现。
        // 直接用去重 Key 排序：它已经是「协议→主机→路径」的顺序，不必再为每个链接解析 URL。
        links.sort((a, b) => (a._sortKey < b._sortKey ? -1 : a._sortKey > b._sortKey ? 1 : 0));
        // 排序辅助字段不进入消息负载
        links.forEach(link => {
            delete link._sortKey;
            delete link.index;
        });

        return links;
    }

    // ==================== 过滤 ====================

    /**
     * 读取过滤配置并预编译路径正则（避免对每个链接重复 new RegExp）。
     */
    async function loadFilterContext() {
        const result = await chrome.storage.local.get([
            'filteredDomains',
            'filteredUrls',
            'filteredKeywords',
            'filteredPathPatterns',
            'enableFilter',
            'hideFiltered',
            'enableKeywordFilter',
            'hideKeywordFiltered',
            'enablePathPatternFilter',
            'hidePathPatternFiltered'
        ]);

        const pathRegexes = [];
        if (result.enablePathPatternFilter !== false) {
            (result.filteredPathPatterns || []).forEach(pattern => {
                try {
                    pathRegexes.push(new RegExp(pattern, 'i'));
                } catch (e) {
                    // 无效正则：跳过
                }
            });
        }

        return {
            enableFilter: result.enableFilter !== false,
            hideFiltered: result.hideFiltered !== false,
            filteredDomains: (result.filteredDomains || []).map(d => String(d).toLowerCase()),
            // 精确链接屏蔽交给 popup 处理：popup 的「隐藏已屏蔽」开关和撤销功能
            // 需要拿到这些链接本身，不能在这里提前丢掉。
            enableKeywordFilter: result.enableKeywordFilter === true,
            hideKeywordFiltered: result.hideKeywordFiltered !== false,
            filteredKeywords: (result.filteredKeywords || []).map(k => String(k).toLowerCase()).filter(Boolean),
            hidePathPatternFiltered: result.hidePathPatternFiltered !== false,
            pathRegexes
        };
    }

    function isDomainFiltered(hostname, filteredDomains) {
        return filteredDomains.some(d => hostname === d || hostname.endsWith('.' + d));
    }

    function createFilter(ctx) {
        const hasDomainFilter = ctx.enableFilter && ctx.hideFiltered && ctx.filteredDomains.length > 0;
        const hasKeywordFilter = ctx.enableKeywordFilter && ctx.hideKeywordFiltered && ctx.filteredKeywords.length > 0;
        const hasPathFilter = ctx.pathRegexes.length > 0 && ctx.hidePathPatternFiltered;

        if (!hasDomainFilter && !hasKeywordFilter && !hasPathFilter) {
            return () => true;
        }

        return (link) => {
            try {
                if (hasKeywordFilter) {
                    const title = (link.title || '').toLowerCase();
                    if (title && ctx.filteredKeywords.some(k => title.includes(k))) return false;
                }

                if (hasDomainFilter || hasPathFilter) {
                    let urlObj;
                    try {
                        urlObj = new URL(link.url);
                    } catch (e) {
                        return true;
                    }

                    if (hasDomainFilter && isDomainFiltered(urlObj.hostname.toLowerCase(), ctx.filteredDomains)) {
                        return false;
                    }

                    if (hasPathFilter) {
                        const pathAndQuery = urlObj.pathname + urlObj.search;
                        if (ctx.pathRegexes.some(regex => regex.test(pathAndQuery) || regex.test(urlObj.pathname))) {
                            return false;
                        }
                    }
                }
            } catch (e) {
                return true;
            }
            return true;
        };
    }

    async function getFilteredLinks() {
        const links = getAllLinks();
        if (links.length === 0) return links;

        try {
            const ctx = await loadFilterContext();
            return links.filter(createFilter(ctx));
        } catch (error) {
            console.error('获取过滤设置失败:', error);
            return links;
        }
    }

    // ==================== 页面元信息 ====================

    /**
     * 页面元信息（供排序引擎判断页面类型）。
     * 用 TreeWalker 收集正文文本，凑够长度就停：比 document.body.textContent
     * 在巨型 DOM 上序列化整棵树便宜得多。
     */
    function getPageMeta() {
        let description = '';
        try {
            const meta = document.querySelector('meta[name="description"]');
            description = (meta && (meta.getAttribute('content') || meta.content)) || '';
        } catch (e) { /* ignore */ }

        let bodyText = '';
        try {
            bodyText = collectBodyText(MAX_BODY_TEXT_LENGTH);
        } catch (e) {
            try {
                bodyText = (document.body.textContent || '').substring(0, MAX_BODY_TEXT_LENGTH);
            } catch (e2) { /* ignore */ }
        }

        return {
            title: document.title || '',
            description,
            bodyText
        };
    }

    function collectBodyText(maxLength) {
        const body = document.body;
        if (!body) return '';
        if (typeof document.createTreeWalker !== 'function' || typeof NodeFilter === 'undefined') {
            return (body.textContent || '').replace(/\s+/g, ' ').trim().substring(0, maxLength);
        }

        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, null);
        const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);
        const chunks = [];
        let length = 0;
        let node = walker.nextNode();

        while (node && length < maxLength) {
            const parent = node.parentNode;
            const tagName = parent && parent.tagName ? parent.tagName.toUpperCase() : '';
            if (!skipTags.has(tagName)) {
                const text = (node.nodeValue || '').replace(/\s+/g, ' ').trim();
                if (text) {
                    chunks.push(text);
                    length += text.length + 1;
                }
            }
            node = walker.nextNode();
        }

        return chunks.join(' ').substring(0, maxLength);
    }

    // ==================== 消息接口 ====================

    function buildPayload() {
        return getFilteredLinks().then(links => ({
            links,
            pageUrl: window.location.href,
            pageMeta: getPageMeta()
        }));
    }

    // 标记位放在注册成功之前：如果上面初始化中途抛错，后续注入仍能重新注册
    window[LOADED_FLAG] = true;

    try {
        chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
            if (!request || typeof request !== 'object') return undefined;

            if (request.action === 'ping') {
                sendResponse({ pong: true });
                return false;
            }

            if (request.action === 'getLinks') {
                buildPayload()
                    .then(sendResponse)
                    .catch(error => {
                        console.error('收集链接失败:', error);
                        // 必须始终回包，否则 popup 只能等超时
                        sendResponse({ links: [], pageUrl: window.location.href, pageMeta: {}, error: String(error && error.message || error) });
                    });
                return true; // 异步响应
            }

            return undefined;
        });
    } catch (error) {
        window[LOADED_FLAG] = false;
        console.error('注册消息监听器失败:', error);
    }

    // 供 Node 环境下的单元测试使用（content script 里没有 module，这段不会执行）
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            getBaseUrl,
            getDedupKey,
            stripInsignificantParams,
            isMediaResource,
            isRouteHash,
            getAllLinks,
            getFilteredLinks,
            getPageMeta
        };
    }
})();
