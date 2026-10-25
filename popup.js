/**
 * 取一条翻译。i18n.js 提供 I18n 全局对象；这里再包一层，
 * 避免键名写错时整页崩掉（只在控制台提示）。
 */
function t(key, substitutions) {
    try {
        return I18n.t(key, substitutions);
    } catch (e) {
        console.warn('i18n missing:', key);
        return key;
    }
}

class LinkManager {
    constructor() {
        this.MAX_FILTERED = 500;
        this.links = [];
        this.openedLinks = new Set();
        this.filteredUrls = [];
        this.filteredDomains = [];
        this.filteredPathPatterns = [];
        this.filteredKeywords = [];
        this.enableFilter = true;
        this.enablePathPatternFilter = true;
        this.hidePathPatternFiltered = true;
        this.enableKeywordFilter = false;
        this.hideKeywordFiltered = true;
        this.selectedUrls = new Set();
        this.currentPage = 1;
        this.pageSize = 15;
        this.autoMoveOpened = true;
        this.hideOpenedLinks = true;
        this.hideBlockedLinks = true;
        this.searchQuery = '';
        this.fetchRequestId = 0;
        this.isInitialized = false;
        this.linkHistory = [];
        this.rankingEngine = new RankingEngine();

        // ---- 过滤索引（过滤列表变化时重建）----
        // 原实现在渲染热路径里为「每个链接 × 每条路径规则」执行一次 new RegExp，
        // 链接多时会把 popup 卡住；这里统一预编译并缓存。
        this._filteredUrlSet = new Set();
        this._filteredDomainList = [];
        this._filteredKeywordList = [];
        this._pathRegexes = [];
        // 一次渲染内按 URL 记忆化的「是否被屏蔽」结果
        this._blockedCache = new Map();
        // URL → 域名，避免对同一链接反复 new URL()
        this._domainCache = new Map();
        this._historySaveTimer = null;
        // URL → link 对象（关键词判定需要标题）；updateUI 里重建
        this.linksByUrl = new Map();

        this.initElements();
        this.initializeApp();
    }

    async initializeApp() {
        try {
            await Promise.all([
                this.loadOpenedLinks(),
                this.loadSettings(),
                this.loadFilteredUrls(),
                this.loadFilteredDomains(),
                this.loadFilteredPathPatterns(),
                this.loadLinkHistory()
            ]);

            this.setupEventListeners();
            this.setupBulkEventListeners();
            this.rebuildFilterIndexes();
            this.isInitialized = true;

            await this.fetchLinks();
        } catch (error) {
            console.error('初始化应用失败:', error);
            this.showError(t('initFailed'));
        }
    }

    initElements() {
        this.linksContainer = document.getElementById('linksContainer');
        this.totalLinksElement = document.getElementById('totalLinks');
        this.newLinksElement = document.getElementById('newLinks');
        this.openedLinksElement = document.getElementById('openedLinks');
        this.blockedLinksElement = document.getElementById('blockedLinks');
        this.pageInfoElement = document.getElementById('pageInfo');
        this.prevBtn = document.getElementById('prevBtn');
        this.nextBtn = document.getElementById('nextBtn');
        this.refreshBtn = document.getElementById('refreshBtn');
        this.openAllBtn = document.getElementById('openAllBtn');
        this.optionsBtn = document.getElementById('optionsBtn');
        this.autoOpenCheckbox = document.getElementById('autoOpenCheckbox');
        this.hideOpenedCheckbox = document.getElementById('hideOpenedCheckbox');
        this.hideBlockedCheckbox = document.getElementById('hideBlockedCheckbox');
        this.searchInput = document.getElementById('searchInput');
        this.searchClearBtn = document.getElementById('searchClearBtn');
        this.toast = document.getElementById('toast');
        this.blockedUrlsBar = document.getElementById('blockedUrlsBar');
        this.blockedUrlsTags = document.getElementById('blockedUrlsTags');
        this.clearBlockedBtn = document.getElementById('clearBlockedBtn');
        this.bulkActionsBar = document.getElementById('bulkActionsBar');
        this.selectedCount = document.getElementById('selectedCount');
        this.bulkBlockBtn = document.getElementById('bulkBlockBtn');
        this.bulkBlockDomainBtn = document.getElementById('bulkBlockDomainBtn');
        this.bulkCopyBtn = document.getElementById('bulkCopyBtn');
        this.bulkOpenBtn = document.getElementById('bulkOpenBtn');
    }

    async loadOpenedLinks() {
        try {
            const result = await chrome.storage.local.get('openedLinks');
            if (result.openedLinks && Array.isArray(result.openedLinks)) {
                const validUrls = result.openedLinks.filter(url =>
                    url && typeof url === 'string' && url.trim().length > 0
                );
                this.openedLinks = new Set(validUrls);
            }
        } catch (error) {
            console.error('加载已打开链接失败:', error);
            this.openedLinks = new Set();
        }
    }

    async loadSettings() {
        try {
            const result = await chrome.storage.local.get([
                'autoMoveOpened', 'hideOpenedLinks', 'hideBlockedLinks',
                'enableFilter', 'enablePathPatternFilter', 'hidePathPatternFiltered',
                'enableKeywordFilter', 'hideKeywordFiltered'
            ]);
            if (result.autoMoveOpened !== undefined) {
                this.autoMoveOpened = result.autoMoveOpened;
                this.autoOpenCheckbox.checked = this.autoMoveOpened;
            }
            if (result.hideOpenedLinks !== undefined) {
                this.hideOpenedLinks = result.hideOpenedLinks;
                this.hideOpenedCheckbox.checked = this.hideOpenedLinks;
            }
            if (result.hideBlockedLinks !== undefined) {
                this.hideBlockedLinks = result.hideBlockedLinks;
                this.hideBlockedCheckbox.checked = this.hideBlockedLinks;
            }
            if (result.enableFilter !== undefined) {
                this.enableFilter = result.enableFilter;
            }
            if (result.enablePathPatternFilter !== undefined) {
                this.enablePathPatternFilter = result.enablePathPatternFilter;
            }
            if (result.hidePathPatternFiltered !== undefined) {
                this.hidePathPatternFiltered = result.hidePathPatternFiltered;
            }
            if (result.enableKeywordFilter !== undefined) {
                this.enableKeywordFilter = result.enableKeywordFilter;
            }
            if (result.hideKeywordFiltered !== undefined) {
                this.hideKeywordFiltered = result.hideKeywordFiltered;
            }
        } catch (error) {
            console.error('加载设置失败:', error);
        }
    }

    async loadFilteredUrls() {
        try {
            const result = await chrome.storage.local.get('filteredUrls');
            this.filteredUrls = result.filteredUrls || [];
            this.rebuildFilterIndexes();
        } catch (error) {
            console.error('加载屏蔽链接失败:', error);
            this.filteredUrls = [];
        }
    }

    async loadFilteredDomains() {
        try {
            const result = await chrome.storage.local.get(['filteredDomains', 'filteredKeywords', 'enableKeywordFilter', 'hideKeywordFiltered']);
            this.filteredDomains = result.filteredDomains || [];
            this.filteredKeywords = result.filteredKeywords || [];
            if (result.enableKeywordFilter !== undefined) this.enableKeywordFilter = result.enableKeywordFilter;
            if (result.hideKeywordFiltered !== undefined) this.hideKeywordFiltered = result.hideKeywordFiltered;
            this.rebuildFilterIndexes();
        } catch (error) {
            console.error('加载屏蔽域名失败:', error);
            this.filteredDomains = [];
        }
    }

    async loadFilteredPathPatterns() {
        try {
            const result = await chrome.storage.local.get('filteredPathPatterns');
            this.filteredPathPatterns = result.filteredPathPatterns || [];
            this.rebuildFilterIndexes();
        } catch (error) {
            console.error('加载路径模式失败:', error);
            this.filteredPathPatterns = [];
        }
    }

    async loadLinkHistory() {
        try {
            const result = await chrome.storage.local.get('linkHistory');
            this.linkHistory = result.linkHistory || [];
        } catch (error) {
            console.error('加载链接历史失败:', error);
            this.linkHistory = [];
        }
    }

    async saveLinkHistory() {
        try {
            if (this.linkHistory.length > 500) {
                this.linkHistory.sort((a, b) => (b.lastClicked || 0) - (a.lastClicked || 0));
                this.linkHistory = this.linkHistory.slice(0, 500);
            }
            await chrome.storage.local.set({ linkHistory: this.linkHistory });
        } catch (error) {
            console.error('保存链接历史失败:', error);
        }
    }

    getTopicWords(text) {
        return this.rankingEngine.tokenize(text).slice(0, 8);
    }

    async recordLinkClicked(url, title) {
        const domain = this.getDomainFromUrl(url) || 'unknown';
        const topicWords = this.getTopicWords(title || '');
        const now = Date.now();
        const today = new Date().toDateString();

        // 查找已有记录
        const existing = this.linkHistory.find(h => h.url === url);
        if (existing) {
            existing.lastClicked = now;
            existing.clickCount = (existing.clickCount || 0) + 1;
            if (title && !existing.title) existing.title = title;
            if (topicWords.length > 0) {
                existing.topicWords = [...new Set([...(existing.topicWords || []), ...topicWords])].slice(0, 12);
            }
            if (existing.lastClickDate === today) {
                existing.todayCount = (existing.todayCount || 0) + 1;
            } else {
                existing.lastClickDate = today;
                existing.todayCount = 1;
            }
        } else {
            this.linkHistory.push({
                url,
                domain,
                title: title || '',
                topicWords,
                firstSeen: now,
                lastClicked: now,
                clickCount: 1,
                lastClickDate: today,
                todayCount: 1
            });
        }

        // 批量打开 15 个链接时不再写 15 次整份历史，合并成一次写盘
        this.scheduleLinkHistorySave();
    }

    scheduleLinkHistorySave() {
        if (this._historySaveTimer) clearTimeout(this._historySaveTimer);
        this._historySaveTimer = setTimeout(() => {
            this._historySaveTimer = null;
            this.saveLinkHistory();
        }, 200);
    }

    flushLinkHistorySave() {
        if (!this._historySaveTimer) return;
        clearTimeout(this._historySaveTimer);
        this._historySaveTimer = null;
        this.saveLinkHistory();
    }

    async saveOpenedLinks() {
        try {
            await chrome.storage.local.set({ openedLinks: Array.from(this.openedLinks) });
        } catch (error) {
            console.error('保存已打开链接失败:', error);
        }
    }

    async saveSettings() {
        try {
            await chrome.storage.local.set({
                autoMoveOpened: this.autoMoveOpened,
                hideOpenedLinks: this.hideOpenedLinks,
                hideBlockedLinks: this.hideBlockedLinks,
                enableFilter: this.enableFilter,
                enablePathPatternFilter: this.enablePathPatternFilter,
                hidePathPatternFiltered: this.hidePathPatternFiltered
            });
        } catch (error) {
            console.error('保存设置失败:', error);
        }
    }

    async saveFilteredUrls() {
        try {
            if (this.filteredUrls.length > this.MAX_FILTERED) {
                this.filteredUrls = this.filteredUrls.slice(-this.MAX_FILTERED);
            }
            this.rebuildFilterIndexes();
            await chrome.storage.local.set({ filteredUrls: this.filteredUrls });
        } catch (error) {
            console.error('保存屏蔽链接失败:', error);
        }
    }

    async saveFilteredDomains() {
        try {
            if (this.filteredDomains.length > this.MAX_FILTERED) {
                this.filteredDomains = this.filteredDomains.slice(-this.MAX_FILTERED);
            }
            this.rebuildFilterIndexes();
            await chrome.storage.local.set({ filteredDomains: this.filteredDomains });
        } catch (error) {
            console.error('保存屏蔽域名失败:', error);
        }
    }

    async saveFilteredPathPatterns() {
        try {
            if (this.filteredPathPatterns.length > this.MAX_FILTERED) {
                this.filteredPathPatterns = this.filteredPathPatterns.slice(-this.MAX_FILTERED);
            }
            this.rebuildFilterIndexes();
            await chrome.storage.local.set({ filteredPathPatterns: this.filteredPathPatterns });
        } catch (error) {
            console.error('保存路径模式失败:', error);
        }
    }

    /**
     * 重建过滤索引：把「列表」换成「Set / 预编译正则」，供热路径查询使用。
     * 过滤列表的每次改动（加载 / 保存 / 清空）都会走到这里。
     */
    rebuildFilterIndexes() {
        this._filteredUrlSet = new Set(this.filteredUrls);
        this._filteredDomainList = this.filteredDomains
            .map(domain => String(domain).trim().toLowerCase())
            .filter(Boolean);
        this._filteredKeywordList = this.enableKeywordFilter && this.hideKeywordFiltered
            ? this.filteredKeywords.map(keyword => String(keyword).trim().toLowerCase()).filter(Boolean)
            : [];
        this._pathRegexes = [];
        if (this.enablePathPatternFilter && this.hidePathPatternFiltered) {
            this.filteredPathPatterns.forEach(pattern => {
                try {
                    this._pathRegexes.push(new RegExp(pattern, 'i'));
                } catch (e) {
                    // 无效正则：跳过（不影响其它规则）
                }
            });
        }
        this.invalidateBlockedCache();
    }

    invalidateBlockedCache() {
        this._blockedCache.clear();
    }

    async batchSaveOpenedLinks(urlsToAdd = [], urlsToRemove = []) {
        try {
            urlsToAdd.forEach(url => this.openedLinks.add(url));
            urlsToRemove.forEach(url => this.openedLinks.delete(url));
            await this.saveOpenedLinks();
        } catch (error) {
            console.error('批量保存失败:', error);
        }
    }

    setupEventListeners() {
        this.prevBtn.addEventListener('click', () => this.goToPage(this.currentPage - 1));
        this.nextBtn.addEventListener('click', () => this.goToPage(this.currentPage + 1));
        this.refreshBtn.addEventListener('click', () => {
            this.selectedUrls.clear();
            this.fetchLinks();
        });
        this.openAllBtn.addEventListener('click', () => this.openCurrentPageLinks());
        this.optionsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());
        this.autoOpenCheckbox.addEventListener('change', (e) => {
            this.autoMoveOpened = e.target.checked;
            this.saveSettings();
            this.updateUI();
        });
        this.hideOpenedCheckbox.addEventListener('change', (e) => {
            this.hideOpenedLinks = e.target.checked;
            this.saveSettings();
            this.selectedUrls.clear();
            this.updateUI();
        });
        this.hideBlockedCheckbox.addEventListener('change', (e) => {
            this.hideBlockedLinks = e.target.checked;
            this.saveSettings();
            this.selectedUrls.clear();
            this.updateUI();
        });
        this.searchInput.addEventListener('input', (e) => {
            this.searchQuery = e.target.value.trim().toLowerCase();
            this.currentPage = 1;
            this.selectedUrls.clear();
            this.updateUI();
        });
        this.searchClearBtn.addEventListener('click', () => {
            this.searchInput.value = '';
            this.searchQuery = '';
            this.currentPage = 1;
            this.selectedUrls.clear();
            this.updateUI();
        });
        this.clearBlockedBtn.addEventListener('click', () => {
            if (this.filteredUrls.length === 0 && this.filteredDomains.length === 0 && this.filteredPathPatterns.length === 0) return;
            this.filteredUrls = [];
            this.filteredDomains = [];
            this.filteredPathPatterns = [];
            Promise.all([this.saveFilteredUrls(), this.saveFilteredDomains(), this.saveFilteredPathPatterns()]).then(() => {
                this.updateBlockedUrlsBar();
                this.calculateStats();
                this.showToast(t('clearedAllBlocks'));
                this.fetchLinks();
            });
        });

        // popup 关闭前把待写入的点击历史落盘
        window.addEventListener('pagehide', () => this.flushLinkHistorySave());
    }

    setupBulkEventListeners() {
        this.bulkBlockBtn.addEventListener('click', () => {
            const urls = Array.from(this.selectedUrls);
            if (urls.length === 0) return;
            const newUrls = urls.filter(u => !this.filteredUrls.includes(u));
            if (newUrls.length === 0) {
                this.showToast(t('allSelectedBlocked'));
                return;
            }
            this.filteredUrls.push(...newUrls);
            this.saveFilteredUrls().then(() => {
                this.selectedUrls.clear();
                this.updateBlockedUrlsBar();
                this.removeBlockedLinksFromView(newUrls);
                this.showToast(t('blockedLinksCount', { count: newUrls.length }));
            });
        });

        this.bulkBlockDomainBtn.addEventListener('click', () => {
            const urls = Array.from(this.selectedUrls);
            if (urls.length === 0) return;
            const domains = new Set();
            urls.forEach(url => {
                const domain = this.getDomainFromUrl(url);
                if (domain) domains.add(domain);
            });
            const newDomains = Array.from(domains).filter(d => !this.filteredDomains.includes(d));
            if (newDomains.length === 0) {
                this.showToast(t('allSelectedDomainsBlocked'));
                return;
            }
            this.filteredDomains.push(...newDomains);
            this.saveFilteredDomains().then(() => {
                this.selectedUrls.clear();
                this.updateBlockedUrlsBar();
                this.removeBlockedDomainFromView(newDomains);
                this.showToast(t('blockedDomainsCount', { count: newDomains.length }));
            });
        });

        this.bulkCopyBtn.addEventListener('click', () => {
            const urls = Array.from(this.selectedUrls);
            if (urls.length === 0) return;
            const text = urls.join('\n');
            this.copyText(text, t('copiedLinksCount', { count: urls.length }));
        });

        this.bulkOpenBtn.addEventListener('click', async () => {
            const urls = Array.from(this.selectedUrls);
            if (urls.length === 0) return;
            const selectedLinks = this.links.filter(l => urls.includes(l.url));
            for (const link of selectedLinks) {
                await this.openLink(link.url, link.title);
            }
            await this.batchSaveOpenedLinks(urls, []);
            this.selectedUrls.clear();
            if (this.autoMoveOpened) this.applyOpenedPartition();
            this.updateUI();
            this.showToast(t('openedLinksCount', { count: urls.length }));
        });
    }

    async fetchLinks() {
        const currentRequestId = ++this.fetchRequestId;
        this.showLoading();
        try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            if (!tab || tab.id === undefined) {
                this.showError(t('noActiveTab'));
                return;
            }
            if (this.isUnsupportedUrl(tab.url)) {
                this.showError(t('internalPage'));
                return;
            }

            await this.ensureContentScript(tab.id);
            const response = await this.sendMessageToTab(tab.id, { action: 'getLinks' });
            if (currentRequestId !== this.fetchRequestId) return;
            if (!response || !Array.isArray(response.links)) {
                throw new Error(t('invalidLinkData'));
            }
            if (response.error) throw new Error(response.error);

            this.links = response.links;
            this.currentPageUrl = response.pageUrl || '';
            this.pageMeta = response.pageMeta || {};
            if (this.links.length === 0) {
                this.showEmpty();
            } else {
                this.sortLinks();
                this.updateUI();
            }
        } catch (error) {
            if (currentRequestId !== this.fetchRequestId) return;
            console.error('获取链接失败:', error);
            this.showError(t('fetchFailed'), error && error.message ? error.message : t('connectionFailed'));
        }
    }

    /**
     * 浏览器内部页面 / 扩展商店无法注入脚本，提前给出提示。
     */
    isUnsupportedUrl(url) {
        if (!url) return true;
        if (/^(chrome|edge|brave|opera|vivaldi|about|devtools|view-source|chrome-extension|moz-extension|data|javascript):/i.test(url)) {
            return true;
        }
        return /^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url);
    }

    /**
     * 确保目标标签页里有可用的 content script。
     * 先用 ping 探测：只有探测失败才注入，避免重复注入（重复注入会注册多个监听器）。
     */
    async ensureContentScript(tabId) {
        try {
            const pong = await this.sendMessageToTab(tabId, { action: 'ping' }, 800);
            if (pong && pong.pong) return;
        } catch (e) {
            // 页面里还没有 content script
        }
        await this.injectContentScript(tabId);
    }

    sendMessageToTab(tabId, message, timeout = 5000) {
        return new Promise((resolve, reject) => {
            const timeoutId = setTimeout(() => reject(new Error(t('requestTimeout'))), timeout);
            chrome.tabs.sendMessage(tabId, message, (response) => {
                clearTimeout(timeoutId);
                if (chrome.runtime.lastError) {
                    reject(new Error(chrome.runtime.lastError.message));
                } else {
                    resolve(response);
                }
            });
        });
    }

    async injectContentScript(tabId) {
        try {
            await chrome.scripting.executeScript({
                target: { tabId: tabId },
                files: ['content.js']
            });
        } catch (error) {
            console.error('Content script 注入失败:', error);
            throw error;
        }
    }

    showLoading() {
        this.linksContainer.textContent = '';
        const loadingState = document.createElement('div');
        loadingState.className = 'loading-state';
        loadingState.textContent = t('loadingLinks');
        this.linksContainer.appendChild(loadingState);
        this.totalLinksElement.textContent = '-';
        this.pageInfoElement.textContent = t('loading');
        this.prevBtn.disabled = true;
        this.nextBtn.disabled = true;
        this.openAllBtn.disabled = true;
    }

    showEmpty() {
        this.linksContainer.textContent = '';
        const emptyState = document.createElement('div');
        emptyState.className = 'empty-state';
        emptyState.textContent = t('emptyNoLinks');
        this.linksContainer.appendChild(emptyState);
        this._updatePageTypeBadge('');
        this.totalLinksElement.textContent = '0';
        this.pageInfoElement.textContent = t('page', { pageNum: 1, totalPages: 1 });
        this.prevBtn.disabled = true;
        this.nextBtn.disabled = true;
        this.openAllBtn.disabled = true;
    }

    // ========== 多阶段智能排序系统 ==========

    sortLinks() {
        this.rankedGroups = null;
        this.rankedScores = null;

        if (this.links.length < 4) {
            this.links.sort((a, b) => a.url.localeCompare(b.url));
            return;
        }

        const stats = this.computeLinkStatistics();
        stats.currentPageUrl = this.currentPageUrl;
        stats.linkHistory = this.linkHistory;
        stats.pageMeta = this.pageMeta || {};

        const result = this.rankingEngine.rank(this.links, stats, this.linkHistory);
        this.rankedGroups = result.groups;
        this.rankedScores = result.scores;
        this.pageType = result.pageType;
        this.sessionBehavior = result.sessionBehavior;

        // 更新页面类型标签
        this._updatePageTypeBadge(result.pageType);

        // 最终排序：未打开优先，未打开的部分做域名打散
        const scoreByUrl = new Map(result.scores.map(item => [item.link.url, item.total]));
        const unopened = [];
        const opened = [];
        result.ranked.forEach(link => {
            (this.openedLinks.has(link.url) ? opened : unopened).push(link);
        });

        const dispersed = this.domainDispersion(unopened.map(link => ({
            link,
            domain: this.getDomainFromUrl(link.url) || 'unknown',
            compositeScore: scoreByUrl.get(link.url) || 0
        }))).map(item => item.link);

        this.links = dispersed.concat(opened);
    }

    _updatePageTypeBadge(pageType) {
        const PAGE_TYPE_KEYS = {
            'github-repo': 'pageTypeGithubRepo', 'github-issues': 'pageTypeGithubIssues', 'github': 'pageTypeGithub',
            'docs': 'pageTypeDocs', 'qa': 'pageTypeQa', 'news': 'pageTypeNews',
            'blog': 'pageTypeBlog', 'ecommerce': 'pageTypeEcommerce', 'video': 'pageTypeVideo',
            'forum': 'pageTypeForum', 'wiki': 'pageTypeWiki', 'generic': 'pageTypeGeneric'
        };
        const PAGE_TYPE_ICONS = {
            'github-repo': '💻', 'github-issues': '🐛', 'github': '💻',
            'docs': '📚', 'qa': '💬', 'news': '📰',
            'blog': '✍️', 'ecommerce': '🛒', 'video': '🎬',
            'forum': '🗣️', 'wiki': '📖', 'generic': ''
        };

        const label = PAGE_TYPE_KEYS[pageType] ? t(PAGE_TYPE_KEYS[pageType]) : '';
        const icon = PAGE_TYPE_ICONS[pageType] || '';

        const badge = document.getElementById('pageTypeBadge');
        if (badge) {
            badge.textContent = icon ? `${icon} ${label}` : label;
        }
    }

    computeLinkStatistics() {
        const stats = {
            maxYPosition: 0,
            domainCounts: new Map(),
            domainList: [],
            totalDomainTypes: 0,
            pathDepths: [],
            avgPathDepth: 0,
            contentAreaLinks: 0,
            contentAreaRatio: 0,
            hasTitleCount: 0,
            avgTitleLength: 0,
            urlPatterns: new Map(),
            totalLinks: this.links.length,
            maxDomainCount: 0,
            uniqueWordsInTitles: new Set(),
            userDomainClicks: new Map(),
            userTotalClicks: 0,
            userRecentDomains: new Set(),
            titleWordDF: new Map(),
            totalTitleWords: 0,
            avgTitleWords: 0
        };

        let totalTitleLength = 0;
        let totalTitleWordCount = 0;

        this.links.forEach(link => {
            if (link.yPosition > stats.maxYPosition) {
                stats.maxYPosition = link.yPosition;
            }

            try {
                const domain = new URL(link.url).hostname;
                const count = (stats.domainCounts.get(domain) || 0) + 1;
                stats.domainCounts.set(domain, count);
                if (count > stats.maxDomainCount) stats.maxDomainCount = count;
            } catch (e) {}

            if (link.isContentArea) stats.contentAreaLinks++;

            const title = (link.title || '').trim();
            if (title && !title.startsWith('http')) {
                stats.hasTitleCount++;
                totalTitleLength += title.length;
                const words = title.toLowerCase().split(/\W+/).filter(w => w.length > 1);
                totalTitleWordCount += words.length;
                words.forEach(w => {
                    stats.uniqueWordsInTitles.add(w);
                    stats.titleWordDF.set(w, (stats.titleWordDF.get(w) || 0) + 1);
                });
            }

            try {
                const depth = new URL(link.url).pathname.split('/').filter(Boolean).length;
                stats.pathDepths.push(depth);
            } catch (e) {}
        });

        stats.domainList = [...stats.domainCounts.entries()].sort((a, b) => b[1] - a[1]);
        stats.totalDomainTypes = stats.domainCounts.size;
        stats.avgTitleLength = stats.hasTitleCount > 0 ? 
            totalTitleLength / stats.hasTitleCount : 0;
        stats.avgPathDepth = stats.pathDepths.length > 0 ?
            stats.pathDepths.reduce((a, b) => a + b, 0) / stats.pathDepths.length : 0;
        stats.contentAreaRatio = stats.totalLinks > 0 ?
            stats.contentAreaLinks / stats.totalLinks : 0;
        stats.avgTitleWords = stats.hasTitleCount > 0 ?
            totalTitleWordCount / stats.hasTitleCount : 0;
        stats.totalTitleWords = totalTitleWordCount;

        this.linkHistory.forEach(h => {
            const clicks = h.clickCount || 1;
            stats.userTotalClicks += clicks;
            stats.userDomainClicks.set(h.domain, (stats.userDomainClicks.get(h.domain) || 0) + clicks);
            if (h.lastClickDate === new Date().toDateString()) {
                stats.userRecentDomains.add(h.domain);
            }
        });

        return stats;
    }

    /**
     * 域名打散：相邻两条尽量来自不同域名，同一域名内保持分数顺序。
     *
     * 原实现是「while 扫描 + splice 摘除」的 O(n²)，链接上千时明显卡顿。
     * 这里按域名分桶，每轮挑「剩余条目最多」的域名（同分取分数更高的），
     * 复杂度 O(n × 域名数)，且能把大域名摊开、避免收尾时连排。
     */
    domainDispersion(items) {
        if (items.length <= 2) return items;

        const buckets = new Map();
        items.forEach(item => {
            let bucket = buckets.get(item.domain);
            if (!bucket) {
                bucket = { items: [], index: 0 };
                buckets.set(item.domain, bucket);
            }
            // items 已按相关性降序，桶内顺序天然就是分数顺序
            bucket.items.push(item);
        });

        const domains = [...buckets.keys()];
        const domainCount = domains.length;
        // 单一域名，或域名太碎（打散没有意义且轮转变慢）时保持原顺序
        if (domainCount === 1 || domainCount > 64) return items;

        const result = [];
        let lastDomain = null;

        while (result.length < items.length) {
            // 优先「剩余条目最多」的域名，这样能把大域名摊开、避免收尾时连排；
            // 并列时取分数更高的那条（桶头）
            let bestDomain = null;
            let bestRemaining = -1;
            let bestScore = -Infinity;

            for (let i = 0; i < domainCount; i++) {
                const domain = domains[i];
                if (domain === lastDomain) continue;

                const bucket = buckets.get(domain);
                const remaining = bucket.items.length - bucket.index;
                if (remaining <= 0) continue;

                const nextScore = bucket.items[bucket.index].compositeScore || 0;
                if (remaining > bestRemaining || (remaining === bestRemaining && nextScore > bestScore)) {
                    bestDomain = domain;
                    bestRemaining = remaining;
                    bestScore = nextScore;
                }
            }

            if (bestDomain === null) {
                // 剩下的都属于上一个域名（无法再打散），直接继续
                for (let i = 0; i < domainCount; i++) {
                    const bucket = buckets.get(domains[i]);
                    if (bucket.index < bucket.items.length) {
                        bestDomain = domains[i];
                        break;
                    }
                }
                if (bestDomain === null) break;
            }

            const bucket = buckets.get(bestDomain);
            result.push(bucket.items[bucket.index++]);
            lastDomain = bestDomain;
        }

        return result;
    }

    getDomainFromUrl(url) {
        const cached = this._domainCache.get(url);
        if (cached !== undefined) return cached;
        let domain = null;
        try {
            domain = new URL(url).hostname;
        } catch (e) {
            domain = null;
        }
        this._domainCache.set(url, domain);
        return domain;
    }

    /**
     * 是否被屏蔽。结果按 URL 缓存一次渲染周期（updateUI 会清空缓存），
     * 因为统计、过滤、渲染会重复查询同一批 URL。
     */
    isUrlBlocked(url) {
        const cached = this._blockedCache.get(url);
        if (cached !== undefined) return cached;

        const blocked = this._computeUrlBlocked(url);
        this._blockedCache.set(url, blocked);
        return blocked;
    }

    _computeUrlBlocked(url) {
        if (this._filteredUrlSet.has(url)) return true;

        if (this.enableFilter && this._filteredDomainList.length > 0) {
            const domain = this.getDomainFromUrl(url);
            if (domain) {
                const hostname = domain.toLowerCase();
                if (this._filteredDomainList.some(d => hostname === d || hostname.endsWith('.' + d))) return true;
            }
        }

        if (this._filteredKeywordList.length > 0) {
            const link = this.linksByUrl && this.linksByUrl.get(url);
            const title = (link ? link.title : '').toLowerCase();
            if (title && this._filteredKeywordList.some(keyword => title.includes(keyword))) return true;
        }

        if (this._pathRegexes.length > 0) {
            try {
                const urlObj = new URL(url);
                const pathAndQuery = urlObj.pathname + urlObj.search;
                if (this._pathRegexes.some(regex => regex.test(pathAndQuery) || regex.test(urlObj.pathname))) {
                    return true;
                }
            } catch (e) { /* 非法 URL：不屏蔽 */ }
        }

        return false;
    }

    isDomainBlocked(url) {
        const domain = this.getDomainFromUrl(url);
        if (!domain) return false;
        const hostname = domain.toLowerCase();
        return this._filteredDomainList.some(d => hostname === d || hostname.endsWith('.' + d));
    }

    extractPathPattern(url) {
        try {
            const urlObj = new URL(url);
            const parts = urlObj.pathname.split('/').filter(Boolean);
            if (parts.length >= 1) {
                return '/' + parts[0] + '/';
            }
            return null;
        } catch (e) {
            return null;
        }
    }

    getFilteredLinks() {
        let filtered = this.links;
        if (this.hideBlockedLinks) {
            filtered = filtered.filter(link => !this.isUrlBlocked(link.url));
        }
        if (this.hideOpenedLinks) {
            filtered = filtered.filter(link => !this.openedLinks.has(link.url));
        }
        if (this.searchQuery) {
            filtered = filtered.filter(link => {
                const title = (link.title || '').toLowerCase();
                const url = link.url.toLowerCase();
                return title.includes(this.searchQuery) || url.includes(this.searchQuery);
            });
        }
        return filtered;
    }

    calculateStats() {
        let totalLinks = 0;
        let newCount = 0;
        let openedCount = 0;
        let blockedCount = 0;
        this.links.forEach(link => {
            const isBlocked = this.isUrlBlocked(link.url);
            const isOpened = this.openedLinks.has(link.url);
            totalLinks++;
            if (isOpened) openedCount++;
            if (isBlocked) blockedCount++;
            if (!isOpened && !isBlocked) newCount++;
        });
        this.totalLinksElement.textContent = totalLinks;
        this.newLinksElement.textContent = newCount;
        this.openedLinksElement.textContent = openedCount;
        this.blockedLinksElement.textContent = blockedCount;
    }

    updateUI() {
        this.invalidateBlockedCache();
        this.linksByUrl = new Map(this.links.map(link => [link.url, link]));

        const filteredLinks = this.getFilteredLinks();
        this.calculateStats();
        this.renderLinks(filteredLinks);
        this.updatePagination(filteredLinks);
        this.updateBulkActionsBar();
    }

    renderLinks(preFilteredLinks) {
        const filteredLinks = preFilteredLinks || this.getFilteredLinks();
        const totalPages = Math.ceil(filteredLinks.length / this.pageSize);
        if (this.currentPage > totalPages && totalPages > 0) this.currentPage = totalPages;

        const startIndex = (this.currentPage - 1) * this.pageSize;
        const endIndex = Math.min(startIndex + this.pageSize, filteredLinks.length);
        const pageLinks = filteredLinks.slice(startIndex, endIndex);

        if (pageLinks.length === 0) {
            this.linksContainer.innerHTML = this.getEmptyStateHtml(filteredLinks.length);
            return;
        }

        this.linksContainer.innerHTML = '';

        // 构建分组显示
        if (this.rankedGroups && this.rankedGroups.size > 1) {
            const pageUrls = new Set(pageLinks.map(l => l.url));
            const REGION_KEYS = {
                main: 'regionMain', article: 'regionArticle', section: 'regionSection',
                other: 'regionOther', nav: 'regionNav', aside: 'regionAside',
                header: 'regionHeader', footer: 'regionFooter'
            };
            const REGION_ICONS = {
                main: '📄', article: '📰', section: '📂',
                other: '🔗', nav: '🧭', aside: '📌',
                header: '🔝', footer: '📋'
            };

            this.rankedGroups.forEach((groupItems, region) => {
                let visibleItems = groupItems.filter(item => pageUrls.has(item.link.url));
                if (visibleItems.length === 0) return;

                // 分组视图里原来没有「已打开的移到末尾」，勾选后看不到任何变化
                if (this.autoMoveOpened) {
                    const unopenedItems = [];
                    const openedItems = [];
                    visibleItems.forEach(item => {
                        (this.openedLinks.has(item.link.url) ? openedItems : unopenedItems).push(item);
                    });
                    visibleItems = unopenedItems.concat(openedItems);
                }

                // 区域标题
                const header = document.createElement('div');
                header.className = 'group-header';
                const icon = REGION_ICONS[region] || '🔗';
                const label = REGION_KEYS[region] ? t(REGION_KEYS[region]) : region;

                const iconSpan = document.createElement('span');
                iconSpan.className = 'group-icon';
                iconSpan.textContent = icon;

                const labelSpan = document.createElement('span');
                labelSpan.className = 'group-label';
                labelSpan.textContent = label;

                const countSpan = document.createElement('span');
                countSpan.className = 'group-count';
                countSpan.textContent = visibleItems.length;

                const openAllBtn = document.createElement('button');
                openAllBtn.className = 'group-open-btn';
                openAllBtn.textContent = t('openAll');
                openAllBtn.title = t('openAllInGroup', { label });
                const groupUrls = visibleItems.map(item => item.link.url);
                openAllBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this._openGroupLinks(groupUrls, visibleItems.map(i => i.link));
                });

                header.appendChild(iconSpan);
                header.appendChild(labelSpan);
                header.appendChild(countSpan);
                header.appendChild(openAllBtn);
                this.linksContainer.appendChild(header);

                // 链接列表
                visibleItems.forEach(item => {
                    const link = item.link;
                    const isOpened = this.openedLinks.has(link.url);
                    const isBlocked = this.isUrlBlocked(link.url);
                    const isSelected = this.selectedUrls.has(link.url);
                    const importance = this._getImportanceLevel(item.total);
                    const el = this.createLinkElement(link, isOpened, isBlocked, isSelected, importance);
                    this.linksContainer.appendChild(el);
                });
            });
        } else {
            // 无分组数据时（链接太少），直接渲染
            pageLinks.forEach(link => {
                const isOpened = this.openedLinks.has(link.url);
                const isBlocked = this.isUrlBlocked(link.url);
                const isSelected = this.selectedUrls.has(link.url);
                const el = this.createLinkElement(link, isOpened, isBlocked, isSelected, 'medium');
                this.linksContainer.appendChild(el);
            });
        }
    }

    _getImportanceLevel(score) {
        if (score >= 70) return 'high';
        if (score >= 45) return 'medium';
        return 'low';
    }

    async _openGroupLinks(urls, linkObjects) {
        const unopenedUrls = urls.filter(u => !this.openedLinks.has(u));
        if (unopenedUrls.length === 0) {
            this.showToast(t('groupAllOpened'));
            return;
        }
        const linksToOpen = linkObjects.filter(l => unopenedUrls.includes(l.url));
        for (const link of linksToOpen) {
            await this.openLink(link.url, link.title);
        }
        await this.batchSaveOpenedLinks(unopenedUrls, []);
        if (this.autoMoveOpened) this.applyOpenedPartition();
        this.showToast(t('openedLinksCount', { count: unopenedUrls.length }));
        this.updateUI();
    }

    getEmptyStateHtml(totalFiltered) {
        if (totalFiltered === 0 && this.searchQuery) {
            const safeQuery = this.escapeHtml(this.searchQuery);
            return `<div class="empty-state">${t('emptyNoMatch', { query: safeQuery })}</div>`;
        }
        if (totalFiltered === 0 && (this.hideOpenedLinks || this.hideBlockedLinks)) {
            return `<div class="empty-state">${t('emptyAllHidden')}</div>`;
        }
        return `<div class="empty-state">${t('noLinksFound')}</div>`;
    }

    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    createLinkElement(link, isOpened, isBlocked, isSelected, importance = 'medium') {
        const div = document.createElement('div');
        div.className = `link-item ${isOpened ? 'link-opened' : ''} ${isSelected ? 'selected' : ''}`;
        div.dataset.url = link.url;

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'link-checkbox-bulk';
        checkbox.checked = isSelected;
        checkbox.title = t('selectForBatch');
        checkbox.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleSelectUrl(link.url, e.target.checked);
        });

        const importanceDot = document.createElement('span');
        importanceDot.className = `importance-dot importance-${importance}`;
        importanceDot.title = importance === 'high' ? t('relevanceHigh')
            : importance === 'medium' ? t('relevanceMedium') : t('relevanceLow');

        const contentDiv = document.createElement('div');
        contentDiv.className = 'link-content';

        const title = document.createElement('div');
        title.className = 'link-title';
        title.textContent = link.title || link.url;
        title.title = link.title || link.url;

        const urlEl = document.createElement('div');
        urlEl.className = 'link-url';
        urlEl.textContent = link.url;
        urlEl.title = link.url;

        contentDiv.appendChild(title);
        contentDiv.appendChild(urlEl);

        contentDiv.addEventListener('click', () => {
            this.openLink(link.url, link.title);
            if (!this.openedLinks.has(link.url)) {
                this.toggleLinkOpened(link.url, true);
            }
        });

        div.appendChild(checkbox);
        div.appendChild(importanceDot);
        div.appendChild(contentDiv);

        const actionsDiv = document.createElement('div');
        actionsDiv.className = 'link-actions';

        const copyBtn = document.createElement('button');
        copyBtn.className = 'link-action-btn copy-btn';
        copyBtn.title = t('copyLink');
        copyBtn.textContent = '📋';
        copyBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.copyLink(link.url);
        });

        const blockBtn = document.createElement('button');
        blockBtn.className = `link-action-btn block-btn${isBlocked ? ' blocked' : ''}`;
        blockBtn.title = isBlocked ? t('blocked') : t('blockThisLink');
        blockBtn.textContent = '🚫';
        if (!isBlocked) {
            blockBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.blockLink(link.url);
            });
        }

        const domainBlockBtn = document.createElement('button');
        const domainBlocked = this.isDomainBlocked(link.url);
        domainBlockBtn.className = `link-action-btn domain-block-btn${domainBlocked ? ' blocked' : ''}`;
        domainBlockBtn.title = domainBlocked ? t('domainBlocked') : t('blockThisDomain');
        domainBlockBtn.textContent = '🌐';
        if (!domainBlocked) {
            domainBlockBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.blockDomainFromUrl(link.url);
            });
        }

        const pathBlockBtn = document.createElement('button');
        const pathPattern = this.extractPathPattern(link.url);
        const pathBlocked = pathPattern && this.filteredPathPatterns.includes(pathPattern);
        pathBlockBtn.className = `link-action-btn path-block-btn${pathBlocked ? ' blocked' : ''}`;
        pathBlockBtn.title = pathBlocked
            ? t('pathPatternBlocked')
            : (pathPattern ? t('blockThisPath', { pattern: pathPattern }) : t('noPathPattern'));
        pathBlockBtn.textContent = '🔗';
        if (!pathBlocked && pathPattern) {
            pathBlockBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.blockPathPatternFromUrl(link.url);
            });
        }

        actionsDiv.appendChild(copyBtn);
        actionsDiv.appendChild(blockBtn);
        actionsDiv.appendChild(domainBlockBtn);
        actionsDiv.appendChild(pathBlockBtn);
        div.appendChild(actionsDiv);

        return div;
    }

    toggleSelectUrl(url, selected) {
        if (selected) {
            this.selectedUrls.add(url);
        } else {
            this.selectedUrls.delete(url);
        }
        this.updateBulkActionsBar();

        const itemEl = this.linksContainer.querySelector(`[data-url="${CSS.escape(url)}"]`);
        if (itemEl) {
            if (selected) {
                itemEl.classList.add('selected');
            } else {
                itemEl.classList.remove('selected');
            }
        }
    }

    updateBulkActionsBar() {
        const count = this.selectedUrls.size;
        if (count === 0) {
            this.bulkActionsBar.style.display = 'none';
        } else {
            this.bulkActionsBar.style.display = 'flex';
            this.selectedCount.textContent = t('selectedCount', { count });
        }
    }

    async toggleLinkOpened(url, opened) {
        if (opened) {
            this.openedLinks.add(url);
        } else {
            this.openedLinks.delete(url);
        }
        await this.saveOpenedLinks();
        // 打开一条链接不需要重跑整个排序引擎，只做一次稳定的「未打开在前」分区
        if (this.autoMoveOpened) this.applyOpenedPartition();
        this.updateUI();
    }

    /**
     * 稳定的「未打开在前」分区，O(n)。用于打开链接后的重排。
     */
    applyOpenedPartition() {
        const unopened = [];
        const opened = [];
        this.links.forEach(link => {
            (this.openedLinks.has(link.url) ? opened : unopened).push(link);
        });
        this.links = unopened.concat(opened);
    }

    updatePagination(preFilteredLinks) {
        const filteredLinks = preFilteredLinks || this.getFilteredLinks();
        const totalPages = Math.ceil(filteredLinks.length / this.pageSize);
        this.pageInfoElement.textContent = totalPages > 0
            ? t('page', { pageNum: this.currentPage, totalPages })
            : t('page', { pageNum: 1, totalPages: 1 });
        this.prevBtn.disabled = this.currentPage <= 1;
        this.nextBtn.disabled = this.currentPage >= totalPages;
        this.openAllBtn.disabled = filteredLinks.length === 0;
    }

    goToPage(page) {
        const filteredLinks = this.getFilteredLinks();
        const totalPages = Math.ceil(filteredLinks.length / this.pageSize);
        if (page < 1 || page > totalPages) return;
        this.currentPage = page;
        this.renderLinks();
        this.updatePagination();
    }

    async openCurrentPageLinks() {
        const filteredLinks = this.getFilteredLinks();
        const startIndex = (this.currentPage - 1) * this.pageSize;
        const endIndex = Math.min(startIndex + this.pageSize, filteredLinks.length);
        const pageLinks = filteredLinks.slice(startIndex, endIndex);
        for (const link of pageLinks) {
            await this.openLink(link.url, link.title);
        }
        await this.batchSaveOpenedLinks(pageLinks.map(l => l.url), []);
        if (this.autoMoveOpened) this.applyOpenedPartition();
        this.updateUI();
    }

    async openLink(url, title) {
        try {
            await chrome.tabs.create({ url, active: false });
            this.rankingEngine.recordSessionClick(url);
            this.recordLinkClicked(url, title || '').catch(err =>
                console.error('记录链接历史失败:', err)
            );
        } catch (error) {
            console.error('打开链接失败:', error);
        }
    }

    async copyLink(url) {
        await this.copyText(url, t('copyLinkSuccess'));
    }

    async copyText(text, successMsg) {
        try {
            await navigator.clipboard.writeText(text);
            this.showToast(successMsg);
        } catch (error) {
            try {
                const textarea = document.createElement('textarea');
                textarea.value = text;
                textarea.style.position = 'fixed';
                textarea.style.opacity = '0';
                document.body.appendChild(textarea);
                textarea.select();
                document.execCommand('copy');
                document.body.removeChild(textarea);
                this.showToast(successMsg);
            } catch (e) {
                console.error('复制失败:', e);
                this.showToast(t('copyFailed'), true);
            }
        }
    }

    async blockLink(url) {
        if (this.filteredUrls.includes(url)) {
            this.showToast(t('linkAlreadyBlocked'));
            return;
        }
        this.filteredUrls.push(url);
        this.selectedUrls.delete(url);
        await this.saveFilteredUrls();

        this.updateBlockedUrlsBar();
        this.calculateStats();
        this.showToastWithUndo(t('linkBlocked'), () => this.undoBlockUrl(url));
        this.updateUI();
    }

    async blockDomainFromUrl(url) {
        const domain = this.getDomainFromUrl(url);
        if (!domain) {
            this.showToast(t('cannotParseDomain'), true);
            return;
        }
        if (this.filteredDomains.includes(domain)) {
            this.showToast(t('domainAlreadyBlocked'));
            return;
        }
        this.filteredDomains.push(domain);
        this.selectedUrls.delete(url);
        await this.saveFilteredDomains();

        this.updateBlockedUrlsBar();
        this.calculateStats();
        this.showToastWithUndo(t('domainBlockedToast', { domain }), () => this.undoBlockDomain(domain));
        this.updateUI();
    }

    removeBlockedDomainFromView(domainOrDomains) {
        const domains = Array.isArray(domainOrDomains) ? domainOrDomains : [domainOrDomains];
        this.links = this.links.filter(link => {
            try {
                const linkDomain = new URL(link.url).hostname;
                return !domains.some(d => linkDomain === d || linkDomain.endsWith('.' + d));
            } catch (e) { return true; }
        });
        this.currentPage = 1;
        this.updateUI();
    }

    removeBlockedLinksFromView(urls) {
        const urlSet = new Set(urls);
        this.links = this.links.filter(link => !urlSet.has(link.url));
        this.currentPage = 1;
        this.updateUI();
    }

    async undoBlockUrl(url) {
        const index = this.filteredUrls.indexOf(url);
        if (index > -1) {
            this.filteredUrls.splice(index, 1);
            await this.saveFilteredUrls();
            this.updateBlockedUrlsBar();
            this.calculateStats();
            this.showToast(t('undoBlock'));
            this.fetchLinks();
        }
    }

    async blockPathPatternFromUrl(url) {
        const pattern = this.extractPathPattern(url);
        if (!pattern) {
            this.showToast(t('cannotExtractPath'), true);
            return;
        }
        if (this.filteredPathPatterns.includes(pattern)) {
            this.showToast(t('pathAlreadyBlocked'));
            return;
        }
        if (pattern.length < 3) {
            this.showToast(t('pathTooShort'));
            return;
        }
        this.filteredPathPatterns.push(pattern);
        await this.saveFilteredPathPatterns();

        this.updateBlockedUrlsBar();
        this.calculateStats();
        this.showToastWithUndo(t('pathBlockedToast', { pattern }), () => this.undoBlockPathPattern(pattern));
        this.updateUI();
    }

    async removeBlockedPathPattern(pattern) {
        const index = this.filteredPathPatterns.indexOf(pattern);
        if (index > -1) {
            this.filteredPathPatterns.splice(index, 1);
            await this.saveFilteredPathPatterns();
            this.updateBlockedUrlsBar();
            this.calculateStats();
            this.showToast(t('pathUnblocked'));
            this.fetchLinks();
        }
    }

    async undoBlockPathPattern(pattern) {
        const index = this.filteredPathPatterns.indexOf(pattern);
        if (index > -1) {
            this.filteredPathPatterns.splice(index, 1);
            await this.saveFilteredPathPatterns();
            this.updateBlockedUrlsBar();
            this.calculateStats();
            this.showToast(t('undoBlockPath'));
            this.fetchLinks();
        }
    }

    async undoBlockDomain(domain) {
        const index = this.filteredDomains.indexOf(domain);
        if (index > -1) {
            this.filteredDomains.splice(index, 1);
            await this.saveFilteredDomains();
            this.updateBlockedUrlsBar();
            this.calculateStats();
            this.showToast(t('undoBlockDomain'));
            this.fetchLinks();
        }
    }

    async removeBlockedUrl(url) {
        const index = this.filteredUrls.indexOf(url);
        if (index > -1) {
            this.filteredUrls.splice(index, 1);
            await this.saveFilteredUrls();
            this.updateBlockedUrlsBar();
            this.calculateStats();
            this.showToast(t('linkUnblocked'));
            this.fetchLinks();
        }
    }

    async removeBlockedDomain(domain) {
        const index = this.filteredDomains.indexOf(domain);
        if (index > -1) {
            this.filteredDomains.splice(index, 1);
            await this.saveFilteredDomains();
            this.updateBlockedUrlsBar();
            this.calculateStats();
            this.showToast(t('domainUnblocked'));
            this.fetchLinks();
        }
    }

    updateBlockedUrlsBar() {
        const totalBlocked = this.filteredUrls.length + this.filteredDomains.length + this.filteredPathPatterns.length;
        if (totalBlocked === 0) {
            this.blockedUrlsBar.style.display = 'none';
            return;
        }
        this.blockedUrlsBar.style.display = 'block';
        this.blockedUrlsTags.innerHTML = '';

        // 用 textContent 构建：域名 / 路径来自页面 URL，不能当 HTML 拼进去
        const addTag = (className, icon, text, title, onClick) => {
            const tag = document.createElement('span');
            tag.className = 'blocked-tag' + (className ? ' ' + className : '');
            tag.textContent = `${icon} ${text} `;
            const removeMark = document.createElement('span');
            removeMark.className = 'remove-tag';
            removeMark.textContent = '✕';
            tag.appendChild(removeMark);
            tag.title = title;
            tag.addEventListener('click', onClick);
            this.blockedUrlsTags.appendChild(tag);
        };

        this.filteredPathPatterns.forEach(pattern => {
            const shortPattern = pattern.length > 20 ? pattern.substring(0, 17) + '...' : pattern;
            addTag('path-tag', '🔗', shortPattern, t('clickToUnblockPath', { pattern }),
                () => this.removeBlockedPathPattern(pattern));
        });

        this.filteredDomains.forEach(domain => {
            const shortDomain = domain.length > 25 ? domain.substring(0, 22) + '...' : domain;
            addTag('domain-tag', '🌐', shortDomain, t('clickToUnblockDomain', { domain }),
                () => this.removeBlockedDomain(domain));
        });

        this.filteredUrls.forEach(url => {
            const shortUrl = url.length > 30 ? url.substring(0, 27) + '...' : url;
            addTag('', '🚫', shortUrl, t('clickToUnblockUrl', { url }),
                () => this.removeBlockedUrl(url));
        });
    }

    showToast(message, isError = false) {
        this.toast.textContent = message;
        this.toast.className = 'toast show' + (isError ? ' error' : '');
        if (this.toastTimer) clearTimeout(this.toastTimer);
        this.toastTimer = setTimeout(() => this.toast.classList.remove('show'), 2500);
    }

    showToastWithUndo(message, undoCallback) {
        this.toast.textContent = '';

        const text = document.createElement('span');
        text.textContent = message;

        const undoBtn = document.createElement('button');
        undoBtn.className = 'toast-undo';
        undoBtn.textContent = t('undo');
        undoBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            undoCallback();
            this.toast.classList.remove('show');
        });

        this.toast.appendChild(text);
        this.toast.appendChild(document.createTextNode(' '));
        this.toast.appendChild(undoBtn);
        this.toast.className = 'toast show';

        if (this.toastTimer) clearTimeout(this.toastTimer);
        this.toastTimer = setTimeout(() => this.toast.classList.remove('show'), 4000);
    }

    showError(message, detail = '') {
        // message 来自代码里的固定文案，detail 可能来自浏览器报错，需要转义
        const safeDetail = detail
            ? `<br><small style="color: #9ca3af; display: block; margin-top: 8px;">${this.escapeHtml(detail)}</small>`
            : '';
        this.linksContainer.innerHTML = `<div class="error-state">${message}${safeDetail}</div>`;
        this.totalLinksElement.textContent = '0';
        this.pageInfoElement.textContent = t('page', { pageNum: 1, totalPages: 1 });
        this.prevBtn.disabled = true;
        this.nextBtn.disabled = true;
        this.openAllBtn.disabled = true;
    }
}

document.addEventListener('DOMContentLoaded', () => {
    new LinkManager();
});