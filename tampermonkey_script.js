// ==UserScript==
// @name         网址获取增强版
// @namespace    http://tampermonkey.net/
// @version      1.3
// @description  获取当前网页中的所有超链接，轻量相关性排序、链接去重、分页展示，支持域名/关键词/路径模式过滤，一键屏蔽链接/域名/路径
// @author       KingdeGuo
// @match        *://*/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @grant        GM_openInTab
// @grant        GM_setClipboard
// @run-at       document-end
// ==/UserScript==

(function() {
    'use strict';

    const MAX_FILTERED = 500;        // 屏蔽列表上限（与扩展保持一致）
    const MAX_OPENED_LINKS = 5000;   // 已打开记录上限，避免无限增长

    // 与页面内容无关的追踪 / 缓存 / 交互参数（只用于 dedup，不会改写展示的链接）
    //
    // ⚠️ 不要往这里加 v / t / ver / timestamp / page 这类参数：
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

    // 哈希路由（#/route、#!/route）属于页面身份的一部分，不能当作锚点剥离
    function isRouteHash(hash) {
        return typeof hash === 'string' && hash.length > 2 && /^#!?\//.test(hash);
    }

    // 返回剥离追踪参数后的 search（不带参数时返回空字符串）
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

    // URL 的基础部分：去掉尾部斜杠、锚点（哈希路由除外）和追踪参数
    function baseUrlFromParsed(parsed) {
        let pathname = parsed.pathname;
        if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);

        const hash = isRouteHash(parsed.hash) ? parsed.hash : '';
        return parsed.origin + pathname + searchWithoutTrackingParams(parsed) + hash;
    }

    // 去重 Key：在 baseUrl 基础上再规范化 http→https 与 www. 前缀
    function dedupKeyFromParsed(parsed) {
        let pathname = parsed.pathname;
        if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);

        const protocol = parsed.protocol === 'http:' ? 'https:' : parsed.protocol;
        const host = parsed.hostname.startsWith('www.') ? parsed.hostname.slice(4) : parsed.hostname;
        const port = parsed.port ? ':' + parsed.port : '';
        const hash = isRouteHash(parsed.hash) ? parsed.hash : '';

        return protocol + '//' + host + port + pathname + searchWithoutTrackingParams(parsed) + hash;
    }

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

    // 检查 URL 是否是图片或媒体资源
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

    const DOC_EXTENSIONS = new Set(['pdf', 'md', 'docx', 'pptx', 'xlsx', 'csv']);

    // 通用 / 导航式锚文本（这类链接通常不是正文）
    const GENERIC_ANCHOR = /^(更多|more|点击|click|here|这里|详情|detail|查看|view|link|链接|下一页|上一页|prev|next|»|«|分享|share|收藏|favorite)$/i;

    /**
     * 轻量相关性打分。
     *
     * 用户脚本是「复制粘贴即用」的单文件，没法 @require 扩展里的 ranking.js，
     * 所以这里只保留最影响观感的几个信号（标题质量、路径深度、同域、追踪参数、
     * 文档类型），不引入完整的排序引擎。
     */
    function scoreLink(link, parsed, pageHostname) {
        const title = (link.title || '').trim();
        let score = 0;

        if (title && !/^https?:/i.test(title)) {
            if (title.length >= 15 && title.length <= 80) score += 20;
            else if (title.length >= 8) score += 10;
            else if (title.length >= 3) score += 4;
            if (GENERIC_ANCHOR.test(title)) score -= 15;
        } else {
            score -= 10;
        }

        const pathname = parsed.pathname;
        const depth = pathname.split('/').filter(Boolean).length;
        if (depth >= 2 && depth <= 4) score += 10;
        else if (depth === 1) score += 4;

        if (pageHostname && parsed.hostname === pageHostname) score += 8;

        let tracking = 0;
        for (const key of parsed.searchParams.keys()) {
            if (TRACKING_PARAMS.has(key.toLowerCase())) tracking++;
        }
        score -= tracking * 6;

        const dotIndex = pathname.lastIndexOf('.');
        const ext = dotIndex > -1 ? pathname.slice(dotIndex + 1).toLowerCase() : '';
        if (DOC_EXTENSIONS.has(ext)) score += 6;

        return score;
    }

    // 获取页面中的所有超链接（已去重，按域名/路径排序）
    //
    // 说明：这里的链接在用户脚本里不参与打分排序，所以不再计算 yPosition /
    // isContentArea —— 那需要为每个 <a> 触发一次 getBoundingClientRect（强制布局），
    // 在链接多的页面上非常昂贵，而结果从来没有人读取。
    function getAllLinks() {
        const links = [];
        const seenHrefs = new Set();
        const byDedupKey = new Map();

        let currentPageKey = null;
        let pageHostname = '';
        try {
            const pageUrl = new URL(window.location.href);
            currentPageKey = dedupKeyFromParsed(pageUrl);
            pageHostname = pageUrl.hostname;
        } catch (e) { /* ignore */ }

        const anchorElements = document.querySelectorAll('a[href]');

        for (let i = 0; i < anchorElements.length; i++) {
            const anchor = anchorElements[i];
            try {
                const href = anchor.href;
                if (!href) continue;

                let parsed;
                try {
                    parsed = new URL(href);
                } catch (e) {
                    continue;
                }

                // 只保留可以用普通标签页打开的 http(s) 链接
                if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
                if (isMediaResource(parsed)) continue;
                if (seenHrefs.has(href)) continue;

                const dedupKey = dedupKeyFromParsed(parsed);
                // 指向当前页面自身的链接（含 #anchors）没有意义
                if (dedupKey === currentPageKey) continue;

                seenHrefs.add(href);

                let title = (anchor.textContent || '').trim();
                if (!title) {
                    title = anchor.getAttribute('title') || anchor.getAttribute('aria-label') || '';
                }
                if (!title) {
                    title = parsed.hostname + parsed.pathname;
                }
                if (title.length > 100) {
                    title = title.substring(0, 97) + '...';
                }

                const cleanUrl = baseUrlFromParsed(parsed);
                const record = {
                    url: href,
                    title,
                    hasHashOrQuery: href !== cleanUrl,
                    _sortKey: dedupKey
                };
                record.score = scoreLink(record, parsed, pageHostname);

                const existing = byDedupKey.get(dedupKey);
                if (!existing) {
                    byDedupKey.set(dedupKey, record);
                    links.push(record);
                } else if (!record.hasHashOrQuery && existing.hasHashOrQuery) {
                    // 同一页面既有带锚点/参数的链接又有干净的链接时，保留干净的那个
                    const index = links.indexOf(existing);
                    if (index !== -1) links[index] = record;
                    byDedupKey.set(dedupKey, record);
                }
            } catch (error) {
                console.error('处理链接时出错:', error);
            }
        }

        // 相关性优先，同分时用去重 Key（协议→主机→路径）保证顺序稳定
        links.sort((a, b) => (
            b.score - a.score || (a._sortKey < b._sortKey ? -1 : a._sortKey > b._sortKey ? 1 : 0)
        ));
        links.forEach(link => {
            delete link._sortKey;
            delete link.score;
        });

        return links;
    }

    // 获取过滤后的链接
    function getFilteredLinks() {
        const links = getAllLinks();
        if (links.length === 0) return links;

        const filteredDomains = (GM_getValue('filteredDomains', []) || [])
            .map(domain => String(domain).trim().toLowerCase()).filter(Boolean);
        const filteredKeywords = (GM_getValue('filteredKeywords', []) || [])
            .map(keyword => String(keyword).trim().toLowerCase()).filter(Boolean);
        const filteredUrls = new Set(GM_getValue('filteredUrls', []) || []);
        const filteredPathPatterns = GM_getValue('filteredPathPatterns', []) || [];
        const enableFilter = GM_getValue('enableFilter', true) !== false;
        const enableKeywordFilter = GM_getValue('enableKeywordFilter', false) === true;
        const hideKeywordFiltered = GM_getValue('hideKeywordFiltered', true) !== false;
        const enablePathPatternFilter = GM_getValue('enablePathPatternFilter', true) !== false;
        const hidePathPatternFiltered = GM_getValue('hidePathPatternFiltered', true) !== false;

        // 预编译路径正则（避免对每个链接重复 new RegExp）
        const pathRegexes = [];
        if (enablePathPatternFilter && hidePathPatternFiltered) {
            filteredPathPatterns.forEach(pattern => {
                try {
                    pathRegexes.push(new RegExp(pattern, 'i'));
                } catch (e) {
                    // 无效正则，跳过
                }
            });
        }

        const checkDomain = enableFilter && filteredDomains.length > 0;
        const checkKeyword = enableKeywordFilter && hideKeywordFiltered && filteredKeywords.length > 0;
        const checkPath = pathRegexes.length > 0;

        if (!checkDomain && !checkKeyword && !checkPath && filteredUrls.size === 0) {
            return links;
        }

        return links.filter(link => {
            // 精确 URL 屏蔽（本脚本的「屏蔽」按钮写入这里）
            if (filteredUrls.has(link.url)) return false;

            if (checkKeyword) {
                const title = (link.title || '').toLowerCase();
                if (title && filteredKeywords.some(keyword => title.includes(keyword))) return false;
            }

            if (!checkDomain && !checkPath) return true;

            let urlObj;
            try {
                urlObj = new URL(link.url);
            } catch (e) {
                return true;
            }

            if (checkDomain) {
                const hostname = urlObj.hostname.toLowerCase();
                if (filteredDomains.some(domain => hostname === domain || hostname.endsWith('.' + domain))) {
                    return false;
                }
            }

            if (checkPath) {
                const pathAndQuery = urlObj.pathname + urlObj.search;
                if (pathRegexes.some(regex => regex.test(pathAndQuery) || regex.test(urlObj.pathname))) {
                    return false;
                }
            }

            return true;
        });
    }

    // 判断是否为移动端
    function isMobile() {
        return window.innerWidth <= 768 || 'ontouchstart' in window;
    }

    // HTML 转义（防 XSS）
    function escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    // GM_openInTab 封装（单个链接，激活新标签页）
    // 注意：不要传 setParent —— 那会给打开的页面设置 window.opener，存在反向标签劫持风险
    function openUrlInNewTab(url) {
        try {
            GM_openInTab(url, { active: true, insert: true });
        } catch (e) {
            window.open(url, '_blank');
        }
    }

    // 页面内轻提示（替代 alert）
    function showToast(message) {
        try {
            const toast = document.createElement('div');
            toast.textContent = message;
            toast.style.cssText = 'position:fixed;bottom:80px;left:50%;transform:translateX(-50%);background:#1f2937;color:white;padding:10px 20px;border-radius:10px;font-size:14px;z-index:2147483647;box-shadow:0 4px 12px rgba(0,0,0,0.2);';
            document.body.appendChild(toast);
            setTimeout(() => {
                toast.style.opacity = '0';
                toast.style.transition = 'opacity 0.3s';
                setTimeout(() => toast.remove(), 300);
            }, 1200);
        } catch (e) {
            // 忽略提示失败
        }
    }

    // 复制到剪贴板：GM_setClipboard → navigator.clipboard → execCommand 逐级降级
    function copyToClipboard(text) {
        try {
            if (typeof GM_setClipboard === 'function') {
                GM_setClipboard(text, 'text');
                return true;
            }
        } catch (e) { /* 继续降级 */ }

        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
                return true;
            }
        } catch (e) { /* 继续降级 */ }

        return fallbackCopy(text);
    }

    function fallbackCopy(text) {
        try {
            const textarea = document.createElement('textarea');
            textarea.value = text;
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            textarea.select();
            const ok = document.execCommand('copy');
            textarea.remove();
            return ok;
        } catch (e) {
            return false;
        }
    }

    // 批量打开链接时不激活（避免反复切换标签页）
    function openUrlInBackground(url) {
        try {
            GM_openInTab(url, { active: false, insert: true });
        } catch (e) {
            window.open(url, '_blank');
        }
    }

    // ===== 链接管理器类 =====
    class LinkManager {
        constructor() {
            this.links = [];
            this.openedLinks = new Set(GM_getValue('openedLinks', []));
            this.filteredUrls = GM_getValue('filteredUrls', []);
            this.filteredDomains = GM_getValue('filteredDomains', []);
            this.filteredPathPatterns = GM_getValue('filteredPathPatterns', []);
            this.selectedUrls = new Set();
            this.currentPage = 1;
            this.pageSize = 15;
            this.autoMoveOpened = GM_getValue('autoMoveOpened', true);
            this.hideOpenedLinks = GM_getValue('hideOpenedLinks', true);
            this.hideBlockedLinks = GM_getValue('hideBlockedLinks', true);
            this.searchQuery = '';
            this.showModal = false;
            this.closeTimer = null;
            this.createUI();
            this.fetchLinks();
        }

        // 所有 DOM 查询都限制在模态框内部：页面本身的同名 id/class 不会被误选中，
        // 也不会因为给宿主页面的 .open-link 绑事件而重复触发
        q(selector) {
            return this.modal ? this.modal.querySelector(selector) : null;
        }

        // 底部抽屉只在窄屏 CSS 下生效，JS 动画必须用同一条件
        isBottomSheet() {
            try {
                return window.matchMedia('(max-width: 768px)').matches;
            } catch (e) {
                return window.innerWidth <= 768;
            }
        }

        async fetchLinks() {
            this.links = await getFilteredLinks();
            // 重新取链接后回到第一页，避免停留在已不存在的页码上
            this.currentPage = 1;
            this.render();
        }

        createUI() {
            // 添加CSS样式（包含移动端适配）
            GM_addStyle(`
                #linkManagerModal {
                    position: fixed;
                    top: 0;
                    left: 0;
                    width: 100%;
                    height: 100%;
                    background: rgba(0,0,0,0.5);
                    z-index: 2147483647;
                    display: none;
                }
                #linkManagerModal .link-manager-container {
                    position: absolute;
                    top: 50%;
                    left: 50%;
                    transform: translate(-50%, -50%);
                    width: 90%;
                    max-width: 800px;
                    background: white;
                    border-radius: 12px;
                    padding: 20px;
                    box-shadow: 0 8px 30px rgba(0,0,0,0.3);
                    max-height: 80vh;
                    overflow-y: auto;
                }
                #linkManagerModal .controls-bar {
                    display: flex;
                    justify-content: space-between;
                    margin-bottom: 15px;
                    align-items: center;
                    flex-wrap: wrap;
                    gap: 10px;
                }
                #linkManagerModal .stats-bar {
                    display: flex;
                    gap: 15px;
                    margin-bottom: 15px;
                    font-size: 14px;
                    color: #666;
                    flex-wrap: wrap;
                }
                #linkManagerModal .pagination-controls {
                    display: flex;
                    gap: 10px;
                    align-items: center;
                }
                #linkManagerModal .pagination-btn {
                    padding: 5px 10px;
                    cursor: pointer;
                    background: #f0f0f0;
                    border: 1px solid #ddd;
                    border-radius: 4px;
                }
                #linkManagerModal .pagination-btn:hover {
                    background: #e0e0e0;
                }
                #linkManagerModal .pagination-btn:disabled {
                    opacity: 0.5;
                    cursor: not-allowed;
                }
                #linkManagerModal .link-item {
                    padding: 10px;
                    border: 1px solid #eee;
                    border-radius: 6px;
                    margin-bottom: 8px;
                    background: #fafafa;
                }
                #linkManagerModal .link-item.selected {
                    background: #e6f3ff;
                    border-color: #007cba;
                }
                #linkManagerModal .link-title {
                    font-weight: bold;
                    margin-bottom: 5px;
                    display: block;
                }
                #linkManagerModal .link-url {
                    color: #666;
                    font-size: 12px;
                    word-break: break-all;
                    display: block;
                }
                #linkManagerModal .link-actions {
                    margin-top: 8px;
                    display: flex;
                    gap: 8px;
                    flex-wrap: wrap;
                }
                #linkManagerModal .link-btn {
                    padding: 4px 8px;
                    border: 1px solid #ccc;
                    background: #fff;
                    cursor: pointer;
                    border-radius: 4px;
                    font-size: 12px;
                }
                #linkManagerModal .link-btn:hover {
                    background: #f0f0f0;
                }
                #linkManagerModal .search-box {
                    padding: 8px;
                    border: 1px solid #ccc;
                    border-radius: 6px;
                    width: 200px;
                }
                #linkManagerModal .close-btn {
                    position: absolute;
                    top: 10px;
                    right: 15px;
                    font-size: 24px;
                    cursor: pointer;
                    color: #999;
                    z-index: 1;
                }
                #linkManagerModal .close-btn:hover {
                    color: #333;
                }
                #linkManagerModal .checkbox-container {
                    display: inline-flex;
                    align-items: center;
                    gap: 5px;
                }
                /* 下拉拖拽手柄（移动端 Bottom Sheet） */
                #linkManagerModal .drag-handle {
                    display: none;
                    width: 40px;
                    height: 4px;
                    background: #ccc;
                    border-radius: 2px;
                    margin: 0 auto 8px auto;
                }
                /* ===== 移动端适配 - Bottom Sheet 风格 ===== */
                @media (max-width: 768px) {
                    #linkManagerModal {
                        background: rgba(0,0,0,0.4);
                    }
                    #linkManagerModal .link-manager-container {
                        position: fixed;
                        bottom: 0;
                        left: 0;
                        top: auto;
                        width: 100%;
                        max-width: 100%;
                        height: 85vh;
                        max-height: 85vh;
                        transform: none;
                        border-radius: 16px 16px 0 0;
                        padding: 10px 12px 20px;
                        background: #f8f9fa;
                        box-shadow: 0 -4px 20px rgba(0,0,0,0.15);
                    }
                    #linkManagerModal .drag-handle {
                        display: block;
                    }
                    #linkManagerModal .link-manager-container h2 {
                        font-size: 16px;
                        margin-top: 0;
                        margin-bottom: 8px;
                        text-align: center;
                    }
                    /* 外层 controls-bar（搜索栏 + 分页）改为横向紧凑布局 */
                    #linkManagerModal .controls-bar {
                        flex-direction: row;
                        flex-wrap: nowrap;
                        align-items: center;
                        gap: 6px;
                        margin-bottom: 8px;
                    }
                    #linkManagerModal .search-box {
                        width: auto;
                        flex: 1;
                        min-width: 0;
                        font-size: 14px;
                        padding: 6px 8px;
                    }
                    #linkManagerModal .controls-bar .pagination-controls {
                        flex-shrink: 0;
                        display: flex;
                        gap: 4px;
                        align-items: center;
                    }
                    #linkManagerModal .pagination-btn {
                        padding: 6px 10px;
                        font-size: 12px;
                        min-height: 32px;
                        min-width: 32px;
                    }
                    #linkManagerModal .pagination-controls span {
                        font-size: 12px;
                        white-space: nowrap;
                    }
                    /* 第二栏 controls-bar（复选框 + 刷新按钮）改为行内包裹 */
                    #linkManagerModal .controls-bar + .controls-bar {
                        flex-direction: row;
                        flex-wrap: wrap;
                        gap: 4px;
                        margin-bottom: 6px;
                    }
                    #linkManagerModal .stats-bar {
                        font-size: 12px;
                        gap: 0;
                        justify-content: space-between;
                        margin-bottom: 6px;
                        padding: 6px 8px;
                        background: #fff;
                        border-radius: 8px;
                        box-shadow: 0 1px 3px rgba(0,0,0,0.08);
                    }
                    #linkManagerModal .stats-bar div {
                        white-space: nowrap;
                    }
                    #linkManagerModal .link-item {
                        padding: 8px;
                        margin-bottom: 6px;
                    }
                    #linkManagerModal .link-title {
                        font-size: 13px;
                        line-height: 1.3;
                        white-space: nowrap;
                        overflow: hidden;
                        text-overflow: ellipsis;
                    }
                    #linkManagerModal .link-url {
                        font-size: 10px;
                        line-height: 1.3;
                        white-space: nowrap;
                        overflow: hidden;
                        text-overflow: ellipsis;
                    }
                    #linkManagerModal .link-actions {
                        gap: 4px;
                        display: grid;
                        grid-template-columns: 1fr 1fr;
                        margin-top: 6px;
                    }
                    #linkManagerModal .link-btn {
                        padding: 6px 6px;
                        font-size: 12px;
                        min-height: 34px;
                        flex: none;
                        width: 100%;
                        border-radius: 6px;
                    }
                    #linkManagerModal .link-btn.open-link {
                        background: #007cba;
                        color: white;
                        border-color: #007cba;
                    }
                    #linkManagerModal .link-btn.copy-link {
                        background: #f0f0f0;
                    }
                    #linkManagerModal .link-btn.block-link {
                        background: #fff5f5;
                        color: #c92a2a;
                        border-color: #ffc9c9;
                    }
                    #linkManagerModal .link-btn.block-domain {
                        background: #fff4e6;
                        color: #d9480f;
                        border-color: #ffd8a8;
                    }
                    #linkManagerModal .close-btn {
                        top: 6px;
                        right: 10px;
                        font-size: 24px;
                        padding: 4px;
                    }
                    #linkManagerModal .checkbox-container {
                        padding: 0;
                    }
                    #linkManagerModal .checkbox-container label {
                        font-size: 12px;
                    }
                    #linkManagerModal .checkbox-container input[type="checkbox"] {
                        width: 16px;
                        height: 16px;
                    }
                    /* 底部的 controls-bar（打开全部 + 保存设置）改为两列等宽 */
                    #linkManagerModal #linksContainer + .controls-bar {
                        display: grid;
                        grid-template-columns: 1fr 1fr;
                        gap: 6px;
                        margin-top: 8px;
                    }
                    #linkManagerModal #linksContainer + .controls-bar .pagination-btn {
                        width: 100%;
                        padding: 10px;
                        font-size: 13px;
                        min-height: 40px;
                        border-radius: 8px;
                    }
                }
                /* 小屏手机适配（≤375px，如 iPhone SE） */
                @media (max-width: 375px) {
                    #linkManagerModal .link-manager-container {
                        padding: 8px 6px 16px;
                        height: 90vh;
                        max-height: 90vh;
                    }
                    #linkManagerModal .link-manager-container h2 {
                        font-size: 14px;
                        margin-bottom: 6px;
                    }
                    #linkManagerModal .link-item {
                        padding: 6px;
                        margin-bottom: 4px;
                    }
                    #linkManagerModal .link-title {
                        font-size: 12px;
                    }
                    #linkManagerModal .link-url {
                        font-size: 9px;
                    }
                    #linkManagerModal .link-actions {
                        grid-template-columns: 1fr 1fr;
                        gap: 3px;
                    }
                    #linkManagerModal .link-btn {
                        padding: 4px 4px;
                        font-size: 11px;
                        min-height: 30px;
                    }
                    #linkManagerModal .stats-bar {
                        padding: 4px 6px;
                        font-size: 11px;
                    }
                    #linkManagerModal .pagination-btn {
                        padding: 4px 6px;
                        font-size: 11px;
                        min-height: 28px;
                    }
                    #linkManagerModal .search-box {
                        font-size: 13px;
                        padding: 4px 6px;
                    }
                }
                /* 横屏手机适配 */
                @media (max-height: 500px) and (orientation: landscape) {
                    #linkManagerModal .link-manager-container {
                        padding: 6px 10px;
                        display: flex;
                        flex-direction: column;
                        height: 95vh;
                        max-height: 95vh;
                    }
                    #linkManagerModal .link-manager-container h2 {
                        font-size: 14px;
                        margin-bottom: 4px;
                    }
                    #linkManagerModal .stats-bar {
                        margin-bottom: 4px;
                        padding: 3px 6px;
                    }
                    #linkManagerModal .controls-bar {
                        margin-bottom: 4px;
                    }
                    #linkManagerModal .link-item {
                        padding: 4px 6px;
                        margin-bottom: 3px;
                    }
                    #linkManagerModal .link-title {
                        font-size: 12px;
                    }
                    #linkManagerModal .link-actions {
                        margin-top: 3px;
                        grid-template-columns: repeat(4, 1fr);
                    }
                    #linkManagerModal .link-btn {
                        padding: 2px 4px;
                        min-height: 24px;
                        font-size: 10px;
                    }
                }
            `);

            // 创建模态框（Bottom Sheet 结构）
            this.modal = document.createElement('div');
            this.modal.id = 'linkManagerModal';
            this.modal.innerHTML = `
                <div class="link-manager-container">
                    <div class="drag-handle"></div>
                    <span class="close-btn">&times;</span>
                    <h2>网址获取管理器</h2>
                    <div class="controls-bar">
                        <input type="text" id="searchInput" class="search-box" placeholder="搜索链接...">
                        <div class="pagination-controls">
                            <button id="prevBtn" class="pagination-btn">上一页</button>
                            <span id="pageInfo">第 1 页，共 1 页</span>
                            <button id="nextBtn" class="pagination-btn">下一页</button>
                        </div>
                    </div>
                    <div class="controls-bar">
                        <div class="checkbox-container">
                            <input type="checkbox" id="autoOpenCheckbox">
                            <label for="autoOpenCheckbox">自动移动已打开链接到末尾</label>
                        </div>
                        <div class="checkbox-container">
                            <input type="checkbox" id="hideOpenedCheckbox">
                            <label for="hideOpenedCheckbox">隐藏已打开链接</label>
                        </div>
                        <button id="refreshBtn" class="pagination-btn">刷新链接</button>
                    </div>
                    <div class="stats-bar">
                        <div>总链接数: <span id="totalLinks">0</span></div>
                        <div>新链接: <span id="newLinks">0</span></div>
                        <div>已打开链接: <span id="openedLinks">0</span></div>
                    </div>
                    <div id="linksContainer"></div>
                    <div class="controls-bar">
                        <div>
                            <button id="openAllBtn" class="pagination-btn">打开当前页全部链接</button>
                        </div>
                        <div>
                            <button id="saveSettingsBtn" class="pagination-btn">保存设置</button>
                        </div>
                    </div>
                </div>
            `;
            document.body.appendChild(this.modal);

            // 点击遮罩层关闭
            this.modal.addEventListener('click', (e) => {
                if (e.target === this.modal) {
                    this.closeModal();
                }
            });

            // 绑定事件
            this.bindEvents();
        }

        closeModal() {
            this.showModal = false;
            const container = this.q('.link-manager-container');
            if (this.isBottomSheet()) {
                // 底部滑出动画（延迟隐藏，所以要把计时器存下来，
                // 否则「关闭后 250ms 内重新打开」会把刚打开的窗口又藏起来）
                container.style.transform = 'translateY(100%)';
                container.style.transition = 'transform 0.25s cubic-bezier(0.32, 0.72, 0, 1)';
                clearTimeout(this.closeTimer);
                this.closeTimer = setTimeout(() => {
                    this.modal.style.display = 'none';
                    container.style.transform = '';
                    container.style.transition = '';
                }, 250);
            } else {
                this.modal.style.display = 'none';
            }
        }

        bindEvents() {
            // 关闭按钮
            this.q('.close-btn').addEventListener('click', () => {
                this.closeModal();
            });

            // 上一页
            this.q('#prevBtn').addEventListener('click', () => {
                if (this.currentPage > 1) {
                    this.currentPage--;
                    this.render();
                }
            });

            // 下一页
            this.q('#nextBtn').addEventListener('click', () => {
                if (this.currentPage < this.getTotalPages()) {
                    this.currentPage++;
                    this.render();
                }
            });

            // 搜索
            this.q('#searchInput').addEventListener('input', (e) => {
                this.searchQuery = e.target.value.toLowerCase();
                this.currentPage = 1;
                this.render();
            });

            // 自动移动已打开链接复选框（改了立刻生效并持久化）
            const autoOpenCheckbox = this.q('#autoOpenCheckbox');
            autoOpenCheckbox.checked = this.autoMoveOpened;
            autoOpenCheckbox.addEventListener('change', (e) => {
                this.autoMoveOpened = e.target.checked;
                GM_setValue('autoMoveOpened', this.autoMoveOpened);
                this.render();
            });

            // 隐藏已打开链接复选框：原来只改内存值、不重渲染，勾选了没有任何反应
            const hideOpenedCheckbox = this.q('#hideOpenedCheckbox');
            hideOpenedCheckbox.checked = this.hideOpenedLinks;
            hideOpenedCheckbox.addEventListener('change', (e) => {
                this.hideOpenedLinks = e.target.checked;
                GM_setValue('hideOpenedLinks', this.hideOpenedLinks);
                this.currentPage = 1;
                this.render();
            });

            // 刷新链接
            this.q('#refreshBtn').addEventListener('click', () => {
                this.fetchLinks();
            });

            // 保存设置
            this.q('#saveSettingsBtn').addEventListener('click', () => {
                GM_setValue('autoMoveOpened', this.autoMoveOpened);
                GM_setValue('hideOpenedLinks', this.hideOpenedLinks);
                showToast('设置已保存');
            });

            // 打开当前页全部链接
            this.q('#openAllBtn').addEventListener('click', () => {
                this.openCurrentPageLinks();
            });

            // 移动端：触摸拖拽关闭（下滑手势）
            const container = this.q('.link-manager-container');
            let touchStartY = 0;
            let touchCurrentY = 0;
            let isSwiping = false;

            container.addEventListener('touchstart', (e) => {
                // 只在顶部区域触发下滑关闭（前 60px）
                if (e.touches[0].clientY - container.getBoundingClientRect().top < 60) {
                    touchStartY = e.touches[0].clientY;
                    isSwiping = true;
                }
            }, { passive: true });

            container.addEventListener('touchmove', (e) => {
                if (!isSwiping) return;
                touchCurrentY = e.touches[0].clientY;
                const delta = touchCurrentY - touchStartY;
                if (delta > 0) {
                    container.style.transform = `translateY(${delta}px)`;
                    container.style.transition = 'none';
                }
            }, { passive: true });

            container.addEventListener('touchend', () => {
                if (!isSwiping) return;
                isSwiping = false;
                const delta = touchCurrentY - touchStartY;
                if (delta > 100) {
                    // 下滑超过 100px 关闭
                    this.closeModal();
                } else {
                    // 回弹到原始位置
                    container.style.transform = 'translateY(0)';
                    container.style.transition = 'transform 0.2s cubic-bezier(0.32, 0.72, 0, 1)';
                    setTimeout(() => {
                        container.style.transition = '';
                    }, 200);
                }
            }, { passive: true });
        }

        // 使用 GM_openInTab 打开当前页所有链接（不会被浏览器弹窗拦截）
        openCurrentPageLinks() {
            const startIndex = (this.currentPage - 1) * this.pageSize;
            const currentPageLinks = this.getDisplayLinks().slice(startIndex, startIndex + this.pageSize);
            if (currentPageLinks.length === 0) return;

            // 先标记 + 一次落盘 + 立即重渲染：原来逐条 setTimeout 打开，
            // 列表不刷新，重复点击会把同一批链接再开一遍
            currentPageLinks.forEach(link => {
                this.openedLinks.add(link.url);
                openUrlInBackground(link.url);
            });
            this.saveOpenedLinks();
            this.render();
        }

        // 使用 GM_openInTab 在新标签页打开链接（浏览器不会拦截）
        openLinkInNewWindow(url) {
            openUrlInNewTab(url);
        }

        markAsOpened(url) {
            this.openedLinks.add(url);
            this.saveOpenedLinks();
        }

        saveOpenedLinks() {
            let list = Array.from(this.openedLinks);
            if (list.length > MAX_OPENED_LINKS) {
                // 只保留最近的，避免 GM 存储无限增长
                list = list.slice(-MAX_OPENED_LINKS);
                this.openedLinks = new Set(list);
            }
            GM_setValue('openedLinks', list);
        }

        getDisplayLinks() {
            let links = this.links;

            // 应用搜索过滤
            if (this.searchQuery) {
                links = links.filter(link => 
                    link.title.toLowerCase().includes(this.searchQuery) || 
                    link.url.toLowerCase().includes(this.searchQuery)
                );
            }

            // 应用已打开链接过滤
            if (this.hideOpenedLinks) {
                links = links.filter(link => !this.openedLinks.has(link.url));
            }

            // 「自动移动已打开链接到末尾」：这个开关以前只存值，从来没被使用
            if (this.autoMoveOpened && !this.hideOpenedLinks) {
                const unopened = [];
                const opened = [];
                links.forEach(link => {
                    (this.openedLinks.has(link.url) ? opened : unopened).push(link);
                });
                return unopened.concat(opened);
            }

            return links;
        }

        getTotalPages() {
            const filteredLinks = this.getDisplayLinks();
            return Math.max(1, Math.ceil(filteredLinks.length / this.pageSize));
        }

        render() {
            // 一次算出显示列表并复用：原来 render() 内部调用了 4 次 getDisplayLinks()
            const displayLinks = this.getDisplayLinks();
            const totalPages = Math.max(1, Math.ceil(displayLinks.length / this.pageSize));

            // 过滤后条数变少时页码可能越界（例如打开/屏蔽掉最后一页的链接），必须夹紧，
            // 否则会渲染出空白列表、并且上一页要连点两次才能恢复
            if (this.currentPage > totalPages) this.currentPage = totalPages;
            if (this.currentPage < 1) this.currentPage = 1;

            // 统计信息
            const openedCount = this.links.reduce((count, link) => (
                this.openedLinks.has(link.url) ? count + 1 : count
            ), 0);
            this.q('#totalLinks').textContent = this.links.length;
            this.q('#openedLinks').textContent = openedCount;
            this.q('#newLinks').textContent = this.links.length - openedCount;

            // 更新页面信息 / 按钮状态
            this.q('#pageInfo').textContent = `第 ${this.currentPage} 页，共 ${totalPages} 页`;
            this.q('#prevBtn').disabled = this.currentPage <= 1;
            this.q('#nextBtn').disabled = this.currentPage >= totalPages;

            // 渲染链接列表
            const linksContainer = this.q('#linksContainer');
            linksContainer.innerHTML = '';

            const startIndex = (this.currentPage - 1) * this.pageSize;
            const pageLinks = displayLinks.slice(startIndex, startIndex + this.pageSize);

            if (pageLinks.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'empty-state';
                empty.textContent = this.searchQuery ? '没有匹配的链接' : '没有可显示的链接';
                empty.style.cssText = 'padding: 24px; text-align: center; color: #999;';
                linksContainer.appendChild(empty);
                return;
            }

            pageLinks.forEach(link => {
                const isOpened = this.openedLinks.has(link.url);
                const linkItem = document.createElement('div');
                linkItem.className = `link-item ${isOpened ? 'opened' : ''}`;
                linkItem.innerHTML = `
                    <div class="link-title">${escapeHtml(link.title)}</div>
                    <div class="link-url">${escapeHtml(link.url)}</div>
                    <div class="link-actions">
                        <button class="link-btn open-link" data-url="${encodeURIComponent(link.url)}">打开</button>
                        <button class="link-btn copy-link" data-url="${encodeURIComponent(link.url)}">复制</button>
                        <button class="link-btn block-link" data-url="${encodeURIComponent(link.url)}">屏蔽</button>
                        <button class="link-btn block-domain" data-url="${encodeURIComponent(link.url)}">屏蔽域名</button>
                        ${isOpened ?
                          '<span style="color: green; font-size: 12px; display: flex; align-items: center;">✓ 已打开</span>' :
                          '<span style="color: #999; font-size: 12px; display: flex; align-items: center;">未打开</span>'}
                    </div>
                `;
                linksContainer.appendChild(linkItem);
            });

            // 绑定链接操作事件
            this.bindLinkEvents();
        }

        // 事件只绑定到模态框内「本次 render 新建」的按钮上。
        // 原来用 document.querySelectorAll('.open-link')，会连宿主页面里同名的元素一起绑，
        // 每渲染一次就多绑一次，导致一次点击打开多个标签页。
        bindLinkEvents() {
            const container = this.q('#linksContainer');
            if (!container) return;

            container.querySelectorAll('.open-link').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    const url = decodeURIComponent(e.currentTarget.dataset.url);
                    openUrlInNewTab(url);
                    this.markAsOpened(url);
                    this.render();
                    showToast('正在打开链接...');
                });
            });

            container.querySelectorAll('.copy-link').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    const url = decodeURIComponent(e.currentTarget.dataset.url);
                    showToast(copyToClipboard(url) ? '链接已复制到剪贴板' : '复制失败');
                });
            });

            container.querySelectorAll('.block-link').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    const url = decodeURIComponent(e.currentTarget.dataset.url);
                    // 以存储里的最新列表为准：多标签页同时使用时不会互相覆盖
                    const list = GM_getValue('filteredUrls', []) || [];
                    if (!list.includes(url)) {
                        list.push(url);
                        GM_setValue('filteredUrls', list.slice(-MAX_FILTERED));
                    }
                    this.filteredUrls = list;
                    this.fetchLinks();
                });
            });

            container.querySelectorAll('.block-domain').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    const url = decodeURIComponent(e.currentTarget.dataset.url);
                    let domain;
                    try {
                        domain = new URL(url).hostname;
                    } catch (err) {
                        console.error('解析域名失败:', err);
                        return;
                    }
                    const list = GM_getValue('filteredDomains', []) || [];
                    if (!list.includes(domain)) {
                        list.push(domain);
                        GM_setValue('filteredDomains', list.slice(-MAX_FILTERED));
                    }
                    this.filteredDomains = list;
                    this.fetchLinks();
                });
            });
        }
    }

    // ===== 可拖拽悬浮按钮（深度移动端优化） =====
    function createFloatingButton() {
        // 保存/加载位置
        function savePosition(x, y) {
            GM_setValue('fabX', x);
            GM_setValue('fabY', y);
        }
        function loadPosition() {
            return { x: GM_getValue('fabX', null), y: GM_getValue('fabY', null) };
        }

        // 添加按钮 + 角标样式（使用最高 z-index 避免被遮挡）
        GM_addStyle(`
            #showLinksBtn {
                position: fixed;
                z-index: 2147483647;
                background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                color: white;
                border: none;
                border-radius: 50%;
                width: 52px;
                height: 52px;
                cursor: grab;
                box-shadow: 0 4px 20px rgba(102, 126, 234, 0.5);
                display: flex;
                align-items: center;
                justify-content: center;
                touch-action: none;
                user-select: none;
                -webkit-user-select: none;
                transition: box-shadow 0.3s, opacity 0.3s, transform 0.2s;
                opacity: 0.9;
                padding: 0;
                outline: none;
                -webkit-tap-highlight-color: transparent;
            }
            #showLinksBtn:hover,
            #showLinksBtn:focus {
                opacity: 1;
                box-shadow: 0 6px 25px rgba(102, 126, 234, 0.6);
            }
            #showLinksBtn:active {
                cursor: grabbing;
                transform: scale(0.92);
                opacity: 1;
            }
            #showLinksBtn.dragging {
                transition: none !important;
                opacity: 1;
                transform: scale(1.15);
                box-shadow: 0 10px 35px rgba(102, 126, 234, 0.7);
            }

            /* 链接数量角标 */
            #showLinksBtn .badge {
                position: absolute;
                top: -4px;
                right: -4px;
                min-width: 18px;
                height: 18px;
                background: #ff4757;
                color: white;
                font-size: 10px;
                font-weight: bold;
                border-radius: 10px;
                display: flex;
                align-items: center;
                justify-content: center;
                padding: 0 4px;
                box-shadow: 0 2px 6px rgba(255,71,87,0.4);
                border: 2px solid white;
            }

            /* 移动端：稍小一点，右下角偏上位置 */
            @media (max-width: 768px) {
                #showLinksBtn {
                    width: 48px;
                    height: 48px;
                    opacity: 0.85;
                }
                #showLinksBtn .badge {
                    min-width: 16px;
                    height: 16px;
                    font-size: 9px;
                    top: -3px;
                    right: -3px;
                }
            }

            /* 极小屏 */
            @media (max-width: 375px) {
                #showLinksBtn {
                    width: 44px;
                    height: 44px;
                }
            }
        `);

        const btn = document.createElement('button');
        btn.id = 'showLinksBtn';
        // 链接图标 SVG + 数量角标
        btn.innerHTML = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg><span class="badge" id="linkCountBadge">0</span>`;
        btn.title = '查看页面链接';
        document.body.appendChild(btn);

        // 设置初始位置
        const saved = loadPosition();
        let posX, posY;
        if (saved.x !== null && saved.y !== null) {
            posX = saved.x;
            posY = saved.y;
        } else if (isMobile()) {
            // 移动端：放在屏幕右侧中间偏下，避开顶部浏览器工具栏和底部导航条
            posX = window.innerWidth - 64;
            posY = window.innerHeight * 0.65;
        } else {
            posX = window.innerWidth - 72;
            posY = 20;
        }
        btn.style.left = posX + 'px';
        btn.style.top = posY + 'px';

        // 更新链接数量角标
        function updateBadge() {
            try {
                // 后台标签页不做无意义的扫描
                if (document.hidden) return;
                const links = getAllLinks();
                const badge = document.getElementById('linkCountBadge');
                if (badge) {
                    const count = links.length;
                    badge.textContent = count > 99 ? '99+' : count;
                    badge.style.display = count > 0 ? 'flex' : 'none';
                }
            } catch (e) {
                // 忽略错误
            }
        }
        // 延迟更新角标（等页面完全加载）
        setTimeout(updateBadge, 1500);
        // 页面变化时更新
        window.addEventListener('popstate', updateBadge);
        // 每 5 秒检查一次（Ajax 页面）
        setInterval(updateBadge, 5000);

        // === 拖拽逻辑（同时支持鼠标和触控） ===
        let isDragging = false;
        let startX, startY, origX, origY;

        function onDragStart(clientX, clientY) {
            isDragging = true;
            startX = clientX;
            startY = clientY;
            origX = posX;
            origY = posY;
            btn.classList.add('dragging');
        }

        function onDragMove(clientX, clientY) {
            if (!isDragging) return;
            const dx = clientX - startX;
            const dy = clientY - startY;
            posX = origX + dx;
            posY = origY + dy;
            // 边界限制
            posX = Math.max(0, Math.min(window.innerWidth - btn.offsetWidth, posX));
            posY = Math.max(0, Math.min(window.innerHeight - btn.offsetHeight, posY));
            btn.style.left = posX + 'px';
            btn.style.top = posY + 'px';
        }

        function onDragEnd() {
            if (!isDragging) return;
            isDragging = false;
            btn.classList.remove('dragging');

            // 只是「点一下」：不吸附、不写存储（否则每次点击都会把按钮吸到屏幕边缘）
            if (Math.abs(posX - origX) + Math.abs(posY - origY) < 4) {
                posX = origX;
                posY = origY;
                return;
            }

            // 吸附到最近的边缘（左/右）
            const snapMargin = 12;
            if (posX + btn.offsetWidth / 2 < window.innerWidth / 2) {
                posX = snapMargin;
            } else {
                posX = window.innerWidth - btn.offsetWidth - snapMargin;
            }
            // 垂直边界保护
            posX = Math.max(0, Math.min(window.innerWidth - btn.offsetWidth, posX));
            posY = Math.max(10, Math.min(window.innerHeight - btn.offsetHeight - 10, posY));
            btn.style.left = posX + 'px';
            btn.style.top = posY + 'px';
            savePosition(posX, posY);
        }

        // 鼠标事件
        btn.addEventListener('mousedown', (e) => {
            e.preventDefault();
            onDragStart(e.clientX, e.clientY);
            function onMove(e2) { onDragMove(e2.clientX, e2.clientY); }
            function onUp() {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
                onDragEnd();
            }
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });

        // 触控事件
        btn.addEventListener('touchstart', (e) => {
            const touch = e.touches[0];
            onDragStart(touch.clientX, touch.clientY);
        }, { passive: true });
        btn.addEventListener('touchmove', (e) => {
            const touch = e.touches[0];
            onDragMove(touch.clientX, touch.clientY);
        }, { passive: true });
        btn.addEventListener('touchend', () => {
            onDragEnd();
        }, { passive: true });

        // === 点击/触摸打开管理器 ===
        let linkManager = null;
        // 使用 pointer 事件统一处理 tap（区分点击和拖拽）
        let isPointerDown = false;
        let pointerStartX = 0;
        let pointerStartY = 0;

        btn.addEventListener('pointerdown', (e) => {
            isPointerDown = true;
            pointerStartX = e.clientX;
            pointerStartY = e.clientY;
        });

        btn.addEventListener('pointerup', (e) => {
            if (!isPointerDown) return;
            isPointerDown = false;
            // 如果发生了明显的移动，视为拖拽，不触发点击
            const dx = Math.abs(e.clientX - pointerStartX);
            const dy = Math.abs(e.clientY - pointerStartY);
            if (dx > 8 || dy > 8) return;

            // 打开管理器
            if (!linkManager) {
                linkManager = new LinkManager();
            }
            // 取消可能还在等待的「隐藏窗口」计时器（关闭后 250ms 内重点开的情况）
            linkManager.showModal = true;
            clearTimeout(linkManager.closeTimer);
            linkManager.modal.style.display = 'block';
            linkManager.fetchLinks();

            // 移动端 Bottom Sheet 滑入动画（与 CSS 的窄屏条件保持一致）
            if (linkManager.isBottomSheet()) {
                const container = linkManager.modal.querySelector('.link-manager-container');
                container.style.transform = 'translateY(100%)';
                container.style.transition = 'transform 0.3s cubic-bezier(0.32, 0.72, 0, 1)';
                requestAnimationFrame(() => {
                    container.style.transform = 'translateY(0)';
                });
            }
        });

        // 窗口变化时重新定位
        let resizeTimer;
        window.addEventListener('resize', () => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                posX = Math.min(posX, window.innerWidth - btn.offsetWidth - 10);
                posY = Math.min(posY, window.innerHeight - btn.offsetHeight - 10);
                btn.style.left = Math.max(0, posX) + 'px';
                btn.style.top = Math.max(10, posY) + 'px';
                savePosition(posX, posY);
            }, 300);
        });
    }

    // 初始化：等待页面加载完成后创建悬浮按钮
    setTimeout(createFloatingButton, 1000);

})();
