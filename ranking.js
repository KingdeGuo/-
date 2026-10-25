/**
 * Adaptive Ranking Engine v3.1
 *
 * 三维排序范式：
 * 1. 页面上下文理解（这是什么类型的页面？哪些链接最重要？）
 * 2. 链接语义理解（这个链接是什么？它和页面的关系是什么？）
 * 3. 用户行为学习（这个用户现在在做什么？他关心什么？）
 *
 * 性能说明（v3.1）：
 * - 每个链接只解析一次 URL，派生信息（hostname / pathname / 扩展名 / 追踪参数个数）
 *   放在 linkContext 里传给各个评分函数。此前一个链接会被 new URL() 6~7 次。
 * - 历史记录相关的查询（同域名是否点过、今天点了多少次）改成在 rank() 开始处
 *   一次性建立索引，避免 O(链接数 × 历史条数) 的重复扫描。
 */

class RankingEngine {
    constructor() {
        this.sessionClicks = [];              // 本次会话的点击记录（有上限）
        this.sessionDomainCounts = new Map();  // 会话内域名点击统计
    }

    // ====================================================================
    // 1. 页面上下文理解
    // ====================================================================

    /**
     * 检测页面类型，返回类型标识和该类型下的链接重要性权重
     */
    detectPageType(pageUrl, pageMeta) {
        const url = (pageUrl || '').toLowerCase();
        const body = (pageMeta && pageMeta.bodyText || '').substring(0, 2000).toLowerCase();

        if (url.includes('github.com')) {
            if (/github\.com\/[^/]+\/[^/?#]+$/.test(url)) return 'github-repo';
            if (url.includes('/issues') || url.includes('/pull/')) return 'github-issues';
            return 'github';
        }

        if (url.includes('docs.') || url.includes('/docs/') || url.includes('/documentation/') ||
            url.includes('/api/') || url.includes('/reference/') || url.includes('/handbook/')) {
            return 'docs';
        }

        if (url.includes('stackoverflow.com') || url.includes('quora.com') ||
            url.includes('/questions/') || url.includes('/q/')) {
            return 'qa';
        }

        if (url.includes('news') || url.includes('bbc.') || url.includes('cnn.') ||
            url.includes('reuters.') || url.includes('/article/') || url.includes('/story/')) {
            return 'news';
        }

        if (url.includes('blog') || url.includes('/post/') || url.includes('/article/') ||
            url.includes('/p/') || body.includes('发表于') || body.includes('published')) {
            return 'blog';
        }

        if (url.includes('amazon.') || url.includes('taobao.') || url.includes('jd.') ||
            url.includes('/product/') || url.includes('/item/')) {
            return 'ecommerce';
        }

        if (url.includes('youtube.') || url.includes('bilibili.') || url.includes('vimeo.')) {
            return 'video';
        }

        if (url.includes('reddit.') || url.includes('/forum/') || url.includes('/thread/')) {
            return 'forum';
        }

        if (url.includes('wikipedia.') || url.includes('wiki')) {
            return 'wiki';
        }

        return 'generic';
    }

    /**
     * 根据页面类型返回区域权重调整策略
     */
    getPageTypeStrategy(pageType) {
        const strategies = {
            'github-repo': {
                regionBoost: { main: 10, aside: 15, nav: 5 },
                linkBoost: { sameDomain: 20, hasCodePath: 25, hasReadme: 30 },
                penalty: { tracking: 15 }
            },
            'docs': {
                regionBoost: { main: 15, aside: 10, nav: 0 },
                linkBoost: { sameDomain: 15, hasTutorialPath: 20, hasApiPath: 15 },
                penalty: { tracking: 10 }
            },
            'blog': {
                regionBoost: { main: 20, aside: 5, nav: -5 },
                linkBoost: { sameDomain: 10, hasArticlePath: 15, hasYearPath: 10 },
                penalty: { tracking: 12 }
            },
            'news': {
                regionBoost: { main: 25, aside: 0, nav: -10 },
                linkBoost: { sameDomain: 5, hasArticlePath: 20, hasYearPath: 15 },
                penalty: { tracking: 15 }
            },
            'qa': {
                regionBoost: { main: 20, aside: 5, nav: -5 },
                linkBoost: { sameDomain: 15, hasAnswerLink: 20 },
                penalty: { tracking: 10 }
            },
            'wiki': {
                regionBoost: { main: 15, aside: 10, nav: 0 },
                linkBoost: { sameDomain: 20, hasReferencePath: 15 },
                penalty: { tracking: 5 }
            },
            'generic': {
                regionBoost: {},
                linkBoost: { sameDomain: 10 },
                penalty: { tracking: 10 }
            }
        };
        return strategies[pageType] || strategies.generic;
    }

    // ====================================================================
    // 2. 链接语义理解
    // ====================================================================

    /**
     * 每个链接解析一次 URL，派生后续评分要用的所有信息。
     */
    buildLinkContext(link, pageHostname) {
        const url = link.url || '';
        let parsed = null;
        try {
            parsed = new URL(url);
        } catch (e) {
            parsed = null;
        }

        const pathname = parsed ? parsed.pathname : '';
        const lowerPath = pathname.toLowerCase();
        const dotIndex = lowerPath.lastIndexOf('.');
        const ext = dotIndex > -1 ? lowerPath.slice(dotIndex + 1) : '';
        const hasSearch = !!(parsed && parsed.search);

        let trackingCount = 0;
        if (hasSearch) {
            for (const key of parsed.searchParams.keys()) {
                if (RankingEngine.TRACKING_PARAMS.has(key.toLowerCase())) trackingCount++;
            }
        }

        return {
            parsed,
            hostname: parsed ? parsed.hostname : '',
            pathname,
            lowerPath,
            ext,
            hasSearch,
            pathDepth: pathname.split('/').filter(Boolean).length,
            trackingCount,
            isSameDomain: !!(pageHostname && parsed && parsed.hostname === pageHostname),
            tokens: null // 懒加载，见 tokensOf()
        };
    }

    tokensOf(link, linkContext) {
        if (!linkContext.tokens) {
            linkContext.tokens = this.tokenize((link.title || '').trim());
        }
        return linkContext.tokens;
    }

    /**
     * 分析链接的语义角色（它是干什么的？）
     */
    classifyLinkSemantics(link, linkContext) {
        const title = (link.title || '').trim().toLowerCase();
        const semantics = [];

        if (link.isContentArea && title.length >= 10) semantics.push('content');
        if (linkContext.pathDepth <= 1 && !linkContext.hasSearch) semantics.push('navigation');
        if (!linkContext.isSameDomain) semantics.push('external');
        if (RankingEngine.RESOURCE_EXTENSIONS.has(linkContext.ext)) semantics.push('resource');
        if (RankingEngine.CODE_HOST_PATTERN.test(linkContext.hostname)) semantics.push('code');
        if (RankingEngine.SOCIAL_HOST_PATTERN.test(linkContext.hostname)) semantics.push('social');

        if (semantics.length === 0) semantics.push('other');
        return semantics;
    }

    /**
     * 分析锚文本质量
     */
    anchorTextScore(link) {
        const title = (link.title || '').trim();
        if (!title || title.startsWith('http')) return 0;

        let score = 0;
        const words = title.split(/\s+/);

        // 描述性长度：3-15 词最佳
        if (words.length >= 3 && words.length <= 15) score += 20;
        else if (words.length >= 2) score += 10;
        else score -= 5;

        // 字符长度：15-80 最佳
        if (title.length >= 15 && title.length <= 80) score += 15;
        else if (title.length >= 8) score += 8;

        // 包含动词（描述性锚文本的特征）
        const lower = title.toLowerCase();
        let hasVerb = false;
        for (const verb of RankingEngine.ACTION_WORDS) {
            if (lower.includes(verb)) {
                hasVerb = true;
                break;
            }
        }
        if (hasVerb) score += 10;

        // 包含具体名词（非泛化文本）
        if (/\b(api|sdk|guide|tutorial|docs?|reference|example|demo)\b/i.test(title)) score += 8;

        // 导航/通用文本惩罚
        if (RankingEngine.GENERIC_ANCHOR_PATTERNS.some(p => p.test(title))) score -= 25;

        return Math.max(-20, Math.min(score, 50));
    }

    // ====================================================================
    // 3. 用户行为学习
    // ====================================================================

    /**
     * 记录本次会话的点击行为
     */
    recordSessionClick(url) {
        const parsed = this.parseUrl(url);
        if (!parsed) return;
        const domain = parsed.hostname;

        this.sessionClicks.push({ url, domain, time: Date.now() });
        this.sessionDomainCounts.set(domain, (this.sessionDomainCounts.get(domain) || 0) + 1);

        // popup 可能开很久，会话记录只保留最近的
        if (this.sessionClicks.length > RankingEngine.MAX_SESSION_CLICKS) {
            this.sessionClicks.splice(0, this.sessionClicks.length - RankingEngine.MAX_SESSION_CLICKS);
        }
    }

    /**
     * 分析会话行为模式
     */
    analyzeSessionBehavior() {
        if (this.sessionClicks.length === 0) {
            return { pattern: 'new', focus: null, diversity: 0, recentCount: 0 };
        }

        // 最近 30 秒的点击
        const now = Date.now();
        const recent = this.sessionClicks.filter(c => now - c.time < 30000);
        const recentDomainCounts = new Map();
        recent.forEach(c => {
            recentDomainCounts.set(c.domain, (recentDomainCounts.get(c.domain) || 0) + 1);
        });

        // 行为模式判断
        let pattern = 'browse'; // 默认浏览模式
        if (recent.length >= 3) {
            pattern = recentDomainCounts.size <= 2 ? 'deep-dive' : 'explore';
        }

        // 关注焦点：最近点击最多的域名
        let focus = null;
        let focusCount = 0;
        recentDomainCounts.forEach((count, domain) => {
            if (count > focusCount) {
                focus = domain;
                focusCount = count;
            }
        });

        // 多样性：会话中不同域名的比例
        const uniqueDomains = new Set(this.sessionClicks.map(c => c.domain)).size;
        const diversity = uniqueDomains / this.sessionClicks.length;

        return { pattern, focus, diversity, recentCount: recent.length };
    }

    /**
     * 根据会话行为动态调整分数
     */
    applySessionBoost(score, linkContext, behavior) {
        const domain = linkContext.hostname;
        if (!domain) return score;

        let adjustment = 0;

        switch (behavior.pattern) {
            case 'deep-dive':
                // 深度阅读模式：优先同域名内容，抑制跨域
                adjustment += domain === behavior.focus ? 20 : -10;
                break;

            case 'explore':
                // 探索模式：优先跨域链接，同域名已经看够了
                adjustment += domain !== behavior.focus ? 15 : -8;
                break;

            case 'browse':
            default:
                break;
        }

        // 全局会话疲劳
        const sessionClicks = this.sessionDomainCounts.get(domain) || 0;
        if (sessionClicks >= 3) adjustment -= sessionClicks * 3;

        return score + adjustment;
    }

    // ====================================================================
    // 综合打分
    // ====================================================================

    computeScore(link, linkContext, stats, userProfile, pageTypeStrategy) {
        // 1. 区域权重
        const region = this.classifyRegion(link, linkContext);
        const regionBoost = pageTypeStrategy.regionBoost[region] || 0;
        let score = (RankingEngine.REGION_WEIGHTS[region] || 60) + regionBoost;

        // 2. 内容质量
        score += this.contentQualityScore(link, linkContext);

        // 3. 锚文本质量
        score += this.anchorTextScore(link);

        // 4. 用户兴趣匹配
        score += this.computeInterestScore(link, linkContext, userProfile);

        // 5. 链接语义加分
        const semantics = this.classifyLinkSemantics(link, linkContext);
        if (semantics.includes('content')) score += 15;
        if (semantics.includes('navigation')) score -= 5;
        if (semantics.includes('resource')) score += 8;
        if (semantics.includes('social')) score -= 10;

        // 6. 页面类型特定加分
        const linkBoost = pageTypeStrategy.linkBoost || {};
        if (linkBoost.sameDomain && linkContext.isSameDomain) score += linkBoost.sameDomain;

        const lowerPath = linkContext.lowerPath;
        if (linkBoost.hasCodePath && (lowerPath.includes('/src/') || lowerPath.includes('/lib/') || lowerPath.includes('/tree/'))) {
            score += linkBoost.hasCodePath;
        }
        // 原实现的 path 已被转成小写，却拿 'CHANGELOG' 去比较，条件永远不成立
        if (linkBoost.hasReadme && (lowerPath.includes('readme') || lowerPath.includes('changelog'))) {
            score += linkBoost.hasReadme;
        }
        if (linkBoost.hasTutorialPath && /(tutorial|guide|howto|learn)/.test(lowerPath)) {
            score += linkBoost.hasTutorialPath;
        }
        if (linkBoost.hasArticlePath && /(article|post|blog|story|news)/.test(lowerPath)) {
            score += linkBoost.hasArticlePath;
        }
        if (linkBoost.hasYearPath && /20(2[0-9]|3[0-9])/.test(lowerPath)) {
            score += (linkBoost.hasYearPath || 10);
        }
        if (linkBoost.hasReferencePath && /(reference|api|docs|spec)/.test(lowerPath)) {
            score += (linkBoost.hasReferencePath || 10);
        }

        // 追踪参数惩罚
        if (linkContext.trackingCount > 0) {
            score -= linkContext.trackingCount * (pageTypeStrategy.penalty && pageTypeStrategy.penalty.tracking || 8);
        }

        // 7. 行为信号
        score += this.behaviorScore(link, linkContext, stats);

        // 8. 新颖度
        score += this.noveltyScore(link, linkContext, stats);

        // 9. 位置信号
        score += this.positionScore(link, stats);

        return { total: Math.max(0, score), region, semantics };
    }

    // ====================================================================
    // 主排序管线
    // ====================================================================

    rank(links, stats, linkHistory) {
        if (!links || links.length === 0) {
            return {
                ranked: [],
                groups: new Map(),
                scores: [],
                pageType: 'generic',
                sessionBehavior: this.analyzeSessionBehavior()
            };
        }

        // 1. 页面上下文
        const pageType = this.detectPageType(stats.currentPageUrl, stats.pageMeta);
        const pageTypeStrategy = this.getPageTypeStrategy(pageType);
        const pageHostname = this.hostnameOf(stats.currentPageUrl);

        // 2. 用户兴趣画像
        const userProfile = this.computeUserInterestProfile(linkHistory);

        // 3. 会话行为分析
        const sessionBehavior = this.analyzeSessionBehavior();

        // 4. 历史索引：把「每条链接都要扫一遍历史」变成一次扫描
        const history = this.buildHistoryIndex(linkHistory);
        const historyStats = {
            historyDomains: history.domains,
            historyUrls: history.urls,
            todayDomainClicks: history.todayClicks
        };
        // 合并一次，循环里不再分配（原实现每个链接都会新建一个 stats 副本）
        const mergedStats = Object.assign({}, stats, historyStats);

        // 5. 逐链接打分
        const scored = new Array(links.length);
        for (let i = 0; i < links.length; i++) {
            const link = links[i];
            const linkContext = this.buildLinkContext(link, pageHostname);
            const { total, region, semantics } = this.computeScore(
                link, linkContext, mergedStats, userProfile, pageTypeStrategy
            );
            scored[i] = {
                link,
                total: this.applySessionBoost(total, linkContext, sessionBehavior),
                region,
                semantics
            };
        }

        // 6. 排序
        scored.sort((a, b) => b.total - a.total);

        // 7. 分组（按区域）
        const groups = new Map();
        for (let i = 0; i < scored.length; i++) {
            const region = scored[i].region;
            let bucket = groups.get(region);
            if (!bucket) {
                bucket = [];
                groups.set(region, bucket);
            }
            bucket.push(scored[i]);
        }

        const sortedGroups = new Map();
        RankingEngine.GROUP_ORDER.forEach(region => {
            const bucket = groups.get(region);
            if (bucket) sortedGroups.set(region, bucket);
        });

        return {
            ranked: scored.map(item => item.link),
            groups: sortedGroups,
            scores: scored,
            pageType,
            sessionBehavior
        };
    }

    /**
     * 历史索引：域名集合、URL 集合、今日域名点击次数。
     */
    buildHistoryIndex(linkHistory) {
        const domains = new Set();
        const urls = new Set();
        const todayClicks = new Map();

        if (!linkHistory || linkHistory.length === 0) {
            return { domains, urls, todayClicks };
        }

        const today = new Date().toDateString();
        for (let i = 0; i < linkHistory.length; i++) {
            const entry = linkHistory[i];
            if (entry.domain) domains.add(entry.domain);
            if (entry.url) urls.add(entry.url);
            if (entry.domain && entry.lastClickDate === today) {
                todayClicks.set(entry.domain, (todayClicks.get(entry.domain) || 0) + (entry.todayCount || 0));
            }
        }
        return { domains, urls, todayClicks };
    }

    // ====================================================================
    // 内容质量评分
    // ====================================================================

    contentQualityScore(link, linkContext) {
        let score = 0;
        const title = (link.title || '').trim();

        if (title && !title.startsWith('http')) {
            if (title.length >= 10 && title.length <= 80) score += 20;
            else if (title.length >= 5) score += 10;
            else score -= 10;

            const words = this.tokensOf(link, linkContext);
            if (words.length >= 3 && words.length <= 12) score += 12;
        } else {
            score -= 12;
        }

        const depth = linkContext.pathDepth;
        if (depth >= 2 && depth <= 4) score += 12;
        else if (depth === 1) score += 6;
        if (!linkContext.hasSearch) score += 8;
        if (linkContext.parsed && linkContext.parsed.protocol === 'https:') score += 4;

        if (RankingEngine.BINARY_EXTENSIONS.has(linkContext.ext)) score -= 35;

        return Math.max(0, Math.min(score, 80));
    }

    // ====================================================================
    // 用户兴趣画像
    // ====================================================================

    computeUserInterestProfile(history) {
        if (!history || history.length === 0) return new Map();

        const profile = new Map();
        let totalWeight = 0;
        for (let i = 0; i < history.length; i++) {
            totalWeight += history[i].clickCount || 1;
        }
        if (totalWeight <= 0) return profile;

        history.forEach(entry => {
            const weight = (entry.clickCount || 1) / totalWeight;
            const recentBonus = this._recencyWeight(entry.lastClicked);

            this.tokenize(entry.title || '').forEach(token => {
                profile.set(token, (profile.get(token) || 0) + weight * recentBonus);
            });

            this.tokenize(entry.domain || '').forEach(token => {
                profile.set(token, (profile.get(token) || 0) + weight * recentBonus * 0.3);
            });
        });

        return profile;
    }

    computeInterestScore(link, linkContext, userProfile) {
        if (userProfile.size === 0) return 0;

        const tokens = this.tokensOf(link, linkContext);
        if (tokens.length === 0) return 0;

        let score = 0;
        const termFreq = new Map();
        tokens.forEach(token => termFreq.set(token, (termFreq.get(token) || 0) + 1));

        const tokenCount = tokens.length;
        termFreq.forEach((tf, term) => {
            const weight = userProfile.get(term);
            if (weight) score += (tf / tokenCount) * weight;
        });

        return Math.min(score * 100, 60);
    }

    // ====================================================================
    // 行为信号 & 新颖度 & 位置
    // ====================================================================

    behaviorScore(link, linkContext, stats) {
        const domain = linkContext.hostname;
        if (!domain) return 0;

        let score = 0;

        const userClicks = (stats.userDomainClicks && stats.userDomainClicks.get(domain)) || 0;
        if (userClicks > 0) score += Math.min(Math.log(1 + userClicks) * 6, 20);

        if (stats.userRecentDomains && stats.userRecentDomains.has(domain)) score += 12;

        const todayClicks = (stats.todayDomainClicks && stats.todayDomainClicks.get(domain)) || 0;
        if (todayClicks >= 5) score -= 18;
        else if (todayClicks >= 3) score -= 10;

        if (stats.historyDomains && !stats.historyDomains.has(domain)) score += 6;
        if (stats.historyUrls && !stats.historyUrls.has(link.url)) score += 4;

        return score;
    }

    noveltyScore(link, linkContext, stats) {
        let score = 0;

        if (!linkContext.isSameDomain) score += 10;

        const domain = linkContext.hostname;
        if (domain && stats.domainCounts) {
            const count = stats.domainCounts.get(domain) || 1;
            if (count === 1) score += 8;
            else if (count <= 2) score += 4;
        }

        if (RankingEngine.DOCUMENT_EXTENSIONS.has(linkContext.ext)) score += 6;

        return score;
    }

    positionScore(link, stats) {
        if (!stats || !stats.maxYPosition || stats.maxYPosition <= 0) return 0;
        if (link.yPosition === undefined || link.yPosition < 0) return 0;
        const normalizedY = link.yPosition / stats.maxYPosition;
        return 25 * Math.exp(-3 * normalizedY);
    }

    // ====================================================================
    // 区域分类
    // ====================================================================

    classifyRegion(link, linkContext) {
        if (link.isContentArea) return 'main';

        // 路径很浅且不像内容页 → 视为导航链接
        if (linkContext.pathDepth <= 1) {
            if (!RankingEngine.CONTENT_PATH_PATTERN.test(linkContext.lowerPath)) return 'nav';
        }

        return 'other';
    }

    // ====================================================================
    // Tokenization & Helpers
    // ====================================================================

    tokenize(text) {
        if (!text) return [];
        return text
            .toLowerCase()
            .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
            .split(/\s+/)
            .filter(w => w.length > 1 && !RankingEngine.STOP_WORDS.has(w));
    }

    parseUrl(url) {
        try {
            return new URL(url);
        } catch (e) {
            return null;
        }
    }

    hostnameOf(url) {
        const parsed = this.parseUrl(url);
        return parsed ? parsed.hostname : '';
    }

    _recencyWeight(lastClicked) {
        if (!lastClicked) return 0.3;
        const days = (Date.now() - lastClicked) / 86400000;
        return Math.exp(-days / 30);
    }
}

// ====================================================================
// 静态配置
// ====================================================================

// 区域权重基准值（原来是 getter，每个链接都会新建一次对象）
RankingEngine.REGION_WEIGHTS = {
    main: 100, article: 95, section: 80,
    aside: 50, nav: 40, footer: 20, header: 35, other: 60
};

RankingEngine.GROUP_ORDER = ['main', 'article', 'section', 'other', 'nav', 'aside', 'header', 'footer'];

RankingEngine.MAX_SESSION_CLICKS = 200;

// 追踪参数：只认明确的营销/统计参数，绝不包含 v / t / ver / page 这类会决定内容的参数
RankingEngine.TRACKING_PARAMS = new Set([
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
    'fbclid', 'gclid', 'msclkid', 'dclid', 'twclid', 'yclid', 'igshid',
    'mc_cid', 'mc_eid', 'mkt_tok', 'vero_id', 'wickedid', '_ga', '_gl', '_hsenc', '_hsmi',
    'ref', 'ref_src', 'ref_url', 'referrer', 'source', 'si', 'trk', 'trkcampaign',
    'oly_enc_id', 'oly_anon_id', 'ck_subscriber_id'
]);

RankingEngine.RESOURCE_EXTENSIONS = new Set([
    'pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'csv', 'zip', 'tar', 'gz'
]);

RankingEngine.DOCUMENT_EXTENSIONS = new Set(['pdf', 'md', 'docx', 'pptx', 'xlsx', 'csv']);

RankingEngine.BINARY_EXTENSIONS = new Set(['exe', 'apk', 'zip', 'rar']);

RankingEngine.CODE_HOST_PATTERN = /(^|\.)(github\.com|gitlab\.com|bitbucket\.org)$/i;
RankingEngine.SOCIAL_HOST_PATTERN = /(^|\.)(twitter\.com|x\.com|facebook\.com|linkedin\.com|weibo\.com)$/i;
RankingEngine.CONTENT_PATH_PATTERN = /(article|post|blog|news|tutorial|guide|docs|read|paper|research)/;

RankingEngine.ACTION_WORDS = [
    '如何', '怎么', '使用', '安装', '配置', '创建', '构建', '实现',
    'how', 'use', 'install', 'setup', 'create', 'build', 'implement', 'learn'
];

RankingEngine.GENERIC_ANCHOR_PATTERNS = [
    /^(更多|more|learn more|read more|点击|click|here|这里|详情|detail|查看|link|url)$/i,
    /^(下一页|上一页|prev|next|»|«)$/i,
    /^(分享|share|收藏|favorite)$/i,
    /^(广告|ad|sponsored|推广|promotion)$/i
];

RankingEngine.STOP_WORDS = new Set([
    'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
    'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
    'should', 'may', 'might', 'can', 'shall', 'to', 'of', 'in', 'for',
    'on', 'with', 'at', 'by', 'from', 'as', 'into', 'through', 'during',
    'before', 'after', 'above', 'below', 'between', 'and', 'but', 'or',
    'nor', 'not', 'so', 'yet', 'both', 'either', 'neither', 'each', 'every',
    'all', 'any', 'few', 'more', 'most', 'other', 'some', 'such', 'only',
    'own', 'same', 'than', 'too', 'very', 'just', 'this', 'that', 'these',
    'those', 'it', 'its', 'here', 'there', 'when', 'where', 'why', 'how',
    'which', 'who', 'whom', 'what', '的', '了', '在', '是', '我', '有',
    '和', '就', '不', '人', '都', '一', '上', '也', '很', '到', '说',
    '要', '去', '你', '会', '着', '没有', '看', '好', '自己', '这', '他',
    '她', '它', '们', '那', '些', '什么', '怎么', '如何', '哪个', '为什么',
    '因为', '所以', '但是', '而且', '或者', '如果', '虽然', '然后', '可以',
    '应该', '需要', '已经', '还是', '比较', '非常', '真的', '关于', '对于',
    '你们', '我们', '他们', '进行', '使用', '通过', '以及', '只是', '就是',
    '更多', '查看', '了解', '阅读', '详情', '点击', '链接', '新', '最新'
]);
