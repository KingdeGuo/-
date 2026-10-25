/**
 * 单元测试（Node 环境，无需浏览器）
 *
 *   node tests/unit.test.js
 *
 * 为了能在 Node 里跑 content.js，这里提供了一个最小化的 DOM / chrome API 桩：
 * 只需要 content.js 用到的那些成员（querySelectorAll、getBoundingClientRect、
 * getAttribute、parentElement、chrome.storage、chrome.runtime.onMessage）。
 */

'use strict';

const assert = require('node:assert');
const path = require('node:path');

// ---------------------------------------------------------------------------
// 最小 DOM / chrome 桩
// ---------------------------------------------------------------------------

function createElement(tagName, options = {}) {
    return {
        tagName: tagName.toUpperCase(),
        id: options.id || '',
        className: options.className || '',
        parentElement: null,
        attributes: options.attributes || {},
        textContent: options.textContent || '',
        getAttribute(name) {
            return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
        },
        getBoundingClientRect() {
            return { top: options.top || 0 };
        }
    };
}

function createAnchor(href, options = {}) {
    const anchor = createElement('a', options);
    anchor.href = href;
    return anchor;
}

function appendChild(parent, child) {
    child.parentElement = parent;
    return child;
}

const storageData = {};
const sentMessages = [];

global.window = {
    location: { href: 'https://example.com/current/page' },
    scrollY: 0
};

const fakeBody = createElement('body');
fakeBody.textContent = 'Some page text published 2026 about testing';

let fakeAnchors = [];

global.document = {
    title: 'Fixture page',
    body: fakeBody,
    readyState: 'complete',
    createTreeWalker: null,
    querySelector(selector) {
        if (selector === 'meta[name="description"]') {
            return createElement('meta', { attributes: { content: 'fixture description' } });
        }
        return null;
    },
    querySelectorAll(selector) {
        assert.strictEqual(selector, 'a[href]', 'unexpected selector: ' + selector);
        return fakeAnchors;
    }
};

global.chrome = {
    runtime: {
        onMessage: {
            listeners: [],
            addListener(fn) { this.listeners.push(fn); }
        }
    },
    storage: {
        local: {
            async get(keys) {
                const result = {};
                const list = Array.isArray(keys) ? keys : [keys];
                list.forEach(key => {
                    if (key in storageData) result[key] = storageData[key];
                });
                return result;
            },
            async set(values) {
                Object.assign(storageData, values);
            }
        }
    }
};

const content = require(path.join(__dirname, '..', 'content.js'));

const fs = require('node:fs');
const vm = require('node:vm');

/** 在沙箱里加载 ranking.js，拿到 RankingEngine 类 */
function loadRankingEngine() {
    const source = fs.readFileSync(path.join(__dirname, '..', 'ranking.js'), 'utf8')
        + '\n;globalThis.__RankingEngine = RankingEngine;';
    const sandbox = { console, URL, URLSearchParams, Map, Set, WeakMap, Date, Math, JSON, Object, Array, String, Number };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: 'ranking.js' });
    return sandbox.__RankingEngine;
}

/** 在沙箱里加载 tampermonkey_script.js，并把内部函数暴露出来 */
function loadUserscript(gmStore, anchors, pageUrl) {
    let source = fs.readFileSync(path.join(__dirname, '..', 'tampermonkey_script.js'), 'utf8');
    const marker = '\n})();';
    const index = source.lastIndexOf(marker);
    assert.ok(index > 0, 'userscript IIFE end not found');
    source = source.slice(0, index) +
        '\n    globalThis.__WLS = { getAllLinks, getFilteredLinks, getDedupKey, getBaseUrl, stripInsignificantParams, isMediaResource };\n' +
        '})();' + source.slice(index + marker.length);

    const sandbox = {
        console, URL, URLSearchParams, Map, Set, WeakMap, Date, Math, JSON, Object, Array, String, Number,
        GM_getValue: (key, fallback) => (Object.prototype.hasOwnProperty.call(gmStore, key) ? gmStore[key] : fallback),
        GM_setValue: (key, value) => { gmStore[key] = value; },
        GM_deleteValue: () => {},
        GM_listValues: () => Object.keys(gmStore),
        GM_registerMenuCommand: () => {},
        GM_addStyle: () => {},
        GM_openInTab: () => {},
        GM_setClipboard: () => {},
        setTimeout: () => 0,
        setInterval: () => 0,
        clearTimeout: () => {},
        alert: () => {},
        navigator: {},
        document: {
            querySelectorAll: () => anchors,
            querySelector: () => null,
            getElementById: () => null,
            createElement: () => ({ style: {}, appendChild() {}, setAttribute() {}, remove() {} }),
            body: {}
        },
        window: {
            location: { href: pageUrl || 'https://example.com/current/page' },
            innerWidth: 1280,
            innerHeight: 800,
            scrollY: 0,
            addEventListener: () => {},
            matchMedia: () => ({ matches: false })
        }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: 'tampermonkey_script.js' });
    return sandbox.__WLS;
}

// ---------------------------------------------------------------------------
// 测试工具
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// popup.js 沙箱（最小 DOM / chrome 桩，用于冒烟测试 LinkManager）
// ---------------------------------------------------------------------------

function createPopupSandbox(links, storage = {}, locale = 'zh_CN') {
    const elements = new Map();
    const messages = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '_locales', locale, 'messages.json'), 'utf8'));
    const missingKeys = new Set();

    function createStubElement(id) {
        const element = {
            id: id || '',
            className: '',
            style: {},
            dataset: {},
            children: [],
            textContent: '',
            innerHTML: '',
            checked: false,
            disabled: false,
            title: '',
            value: '',
            classList: {
                add() {},
                remove() {},
                contains() { return false; },
                toggle() {}
            },
            appendChild(child) { this.children.push(child); return child; },
            removeChild(child) {
                const index = this.children.indexOf(child);
                if (index > -1) this.children.splice(index, 1);
                return child;
            },
            replaceChild(next, previous) { return previous; },
            addEventListener() {},
            removeEventListener() {},
            querySelector() { return null; },
            querySelectorAll() { return []; },
            setAttribute() {},
            getAttribute() { return null; },
            cloneNode() { return createStubElement(id + '_clone'); }
        };
        return element;
    }

    function getElementById(id) {
        if (!elements.has(id)) elements.set(id, createStubElement(id));
        return elements.get(id);
    }

    const document = {
        title: 'Fixture page',
        body: createStubElement('body'),
        readyState: 'complete',
        documentElement: { lang: 'zh-CN', dir: 'ltr' },
        getElementById,
        createElement: tagName => createStubElement(tagName),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {}
    };

    const chrome = {
        i18n: {
            getUILanguage: () => (locale === 'zh_CN' ? 'zh-CN' : 'en'),
            getMessage(key) {
                const entry = messages[key];
                if (!entry) {
                    missingKeys.add(key);
                    return '';
                }
                return entry.message;
            }
        },
        runtime: {
            lastError: null,
            openOptionsPage() {},
            onMessage: { addListener() {} }
        },
        storage: {
            local: {
                async get(keys) {
                    const out = {};
                    const list = Array.isArray(keys) ? keys : [keys];
                    list.forEach(key => {
                        if (Object.prototype.hasOwnProperty.call(storage, key)) out[key] = storage[key];
                    });
                    return out;
                },
                async set(values) { Object.assign(storage, values); }
            }
        },
        tabs: {
            async query() { return [{ id: 1, url: 'https://example.com/page' }]; },
            sendMessage(tabId, message, callback) {
                if (message && message.action === 'ping') return callback({ pong: true });
                if (message && message.action === 'getLinks') {
                    return callback({
                        links: links.map(link => Object.assign({}, link)),
                        pageUrl: 'https://example.com/page',
                        pageMeta: { title: 'Fixture page', description: '', bodyText: 'published' }
                    });
                }
                return callback({});
            },
            async create() { return {}; }
        },
        scripting: {
            async executeScript() { throw new Error('content script 已存在，不应重复注入'); }
        }
    };

    const sandbox = {
        console, URL, URLSearchParams, Map, Set, WeakMap, Date, Math, JSON, Object, Array, String, Number,
        Promise, setTimeout, clearTimeout,
        chrome, document,
        CSS: { escape: value => String(value) },
        navigator: { clipboard: { writeText: async () => {} } },
        localStorage: { getItem: () => null, setItem: () => {} },
        window: {
            location: { href: 'https://example.com/page' },
            scrollY: 0,
            addEventListener() {}
        }
    };
    sandbox.globalThis = sandbox;
    sandbox.window.document = document;

    const vmModule = require('node:vm');
    vmModule.createContext(sandbox);
    for (const file of ['i18n.js', 'ranking.js', 'popup.js']) {
        const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
        const suffix = file === 'ranking.js' ? '\n;globalThis.__RankingEngine = RankingEngine;'
            : file === 'popup.js' ? '\n;globalThis.__LinkManager = LinkManager;' : '';
        vmModule.runInContext(source + suffix, sandbox, { filename: file });
    }

    sandbox.__missingKeys = missingKeys;
    return sandbox;
}

/** 在沙箱里加载 options.js，拿到 OptionsManager 类与缺失翻译集合 */
function createOptionsSandbox(storage = {}, locale = 'zh_CN') {
    const sandbox = createPopupSandbox([], storage, locale);
    const vmModule = require('node:vm');
    sandbox.confirm = () => true;
    sandbox.alert = () => {};
    vmModule.runInContext(
        fs.readFileSync(path.join(__dirname, '..', 'options.js'), 'utf8') + '\n;globalThis.__OptionsManager = OptionsManager;',
        sandbox, { filename: 'options.js' }
    );
    return sandbox;
}

/** 解析 HTML 里的 data-i18n 声明（够用即可，不引入 HTML 解析库） */
function parseI18nElements(html) {
    const elements = [];
    for (const match of html.matchAll(/<([a-zA-Z][\w-]*)([^>]*)>/g)) {
        const attrs = match[2];
        const key = /data-i18n="([^"]+)"/.exec(attrs);
        if (!key) continue;

        const type = /data-i18n-type="([^"]+)"/.exec(attrs);
        const title = /\btitle="([^"]*)"/.exec(attrs);
        const placeholder = /\bplaceholder="([^"]*)"/.exec(attrs);

        elements.push({
            key: key[1],
            type: type ? type[1] : 'text',
            getAttribute(name) {
                if (name === 'data-i18n') return this.key;
                if (name === 'data-i18n-type') return this.type === 'text' && !type ? null : this.type;
                return null;
            },
            textContent: '',
            title: title ? title[1] : '',
            placeholder: placeholder ? placeholder[1] : ''
        });
    }
    return elements;
}

/** 用真实语料运行 i18n.js 的 localizeDocument */
function createI18nSandbox(locale, elements) {
    const messages = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '_locales', locale, 'messages.json'), 'utf8'));
    const sandbox = {
        console,
        chrome: {
            i18n: {
                getUILanguage: () => (locale === 'zh_CN' ? 'zh-CN' : 'en'),
                getMessage: key => (messages[key] ? messages[key].message : '')
            }
        },
        localStorage: { getItem: () => null, setItem: () => {} },
        document: {
            readyState: 'complete',
            documentElement: { lang: '', dir: '' },
            querySelectorAll: selector => (selector === '[data-i18n]' ? elements : []),
            addEventListener() {}
        }
    };
    sandbox.globalThis = sandbox;
    const vmModule = require('node:vm');
    vmModule.createContext(sandbox);
    vmModule.runInContext(
        fs.readFileSync(path.join(__dirname, '..', 'i18n.js'), 'utf8') + '\n;globalThis.__I18n = I18n;',
        sandbox, { filename: 'i18n.js' }
    );
    return sandbox;
}

let passed = 0;
const failures = [];

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (error) {
        failures.push({ name, error });
        console.log('  ✗ ' + name);
        console.log('    ' + (error && error.message || error));
    }
}

async function testAsync(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (error) {
        failures.push({ name, error });
        console.log('  ✗ ' + name);
        console.log('    ' + (error && error.message || error));
    }
}

function resetFixtures(anchors, options = {}) {
    fakeAnchors = anchors;
    global.window.location.href = options.pageUrl || 'https://example.com/current/page';
    Object.keys(storageData).forEach(key => delete storageData[key]);
    sentMessages.length = 0;
}

function urls(links) {
    return links.map(link => link.url);
}

// ---------------------------------------------------------------------------
// URL 规范化
// ---------------------------------------------------------------------------

console.log('\nURL 规范化');

test('getBaseUrl 剥离追踪参数', () => {
    assert.strictEqual(
        content.getBaseUrl('https://example.com/a?utm_source=x&utm_medium=y&id=42'),
        'https://example.com/a?id=42'
    );
});

test('getBaseUrl 保留决定页面内容的参数', () => {
    // YouTube ?v= 必须保留，否则所有视频会被去重成一条
    assert.strictEqual(
        content.getBaseUrl('https://www.youtube.com/watch?v=abc123'),
        'https://www.youtube.com/watch?v=abc123'
    );
    assert.strictEqual(
        content.getBaseUrl('https://example.com/api?ver=2'),
        'https://example.com/api?ver=2'
    );
    assert.strictEqual(
        content.getBaseUrl('https://example.com/list?page=3'),
        'https://example.com/list?page=3'
    );
    assert.strictEqual(
        content.getBaseUrl('https://example.com/list?t=120'),
        'https://example.com/list?t=120'
    );
});

test('getBaseUrl 去掉尾部斜杠与锚点', () => {
    assert.strictEqual(content.getBaseUrl('https://example.com/a/'), 'https://example.com/a');
    assert.strictEqual(content.getBaseUrl('https://example.com/a/#section'), 'https://example.com/a');
});

test('getBaseUrl 保留哈希路由', () => {
    assert.strictEqual(content.getBaseUrl('https://example.com/app#/users'), 'https://example.com/app#/users');
    assert.strictEqual(content.getBaseUrl('https://example.com/app/#!/users'), 'https://example.com/app#!/users');
});

test('getDedupKey 统一协议与 www', () => {
    assert.strictEqual(
        content.getDedupKey('http://www.Example.com/a/'),
        content.getDedupKey('https://example.com/a')
    );
});

test('getDedupKey 不会把不同视频/分页合并', () => {
    assert.notStrictEqual(
        content.getDedupKey('https://www.youtube.com/watch?v=aaa'),
        content.getDedupKey('https://www.youtube.com/watch?v=bbb')
    );
    assert.notStrictEqual(
        content.getDedupKey('https://example.com/list?page=1'),
        content.getDedupKey('https://example.com/list?page=2')
    );
});

test('stripInsignificantParams 无参数时原样返回', () => {
    const url = 'https://example.com/a?foo=bar';
    assert.strictEqual(content.stripInsignificantParams(url), url);
    assert.strictEqual(
        content.stripInsignificantParams('https://example.com/a?utm_source=x'),
        'https://example.com/a'
    );
});

test('isMediaResource 只过滤媒体文件', () => {
    assert.strictEqual(content.isMediaResource('https://example.com/a.jpg'), true);
    assert.strictEqual(content.isMediaResource('https://example.com/a.mp4'), true);
    assert.strictEqual(content.isMediaResource('https://example.com/a.html'), false);
    assert.strictEqual(content.isMediaResource('https://example.com/watch?v=x'), false);
    assert.strictEqual(content.isMediaResource('https://example.com/article.md'), false);
});

// ---------------------------------------------------------------------------
// 链接提取
// ---------------------------------------------------------------------------

console.log('\n链接提取');

test('过滤掉 javascript: / mailto: / 媒体 / 当前页面自身', () => {
    const main = createElement('main');
    const anchors = [
        appendChild(main, createAnchor('javascript:void(0)', { textContent: 'js' })),
        appendChild(main, createAnchor('mailto:a@b.com', { textContent: 'mail' })),
        appendChild(main, createAnchor('https://cdn.example.com/x.png', { textContent: 'img' })),
        appendChild(main, createAnchor('https://example.com/current/page', { textContent: 'self' })),
        appendChild(main, createAnchor('https://example.com/current/page#top', { textContent: 'self anchor' })),
        appendChild(main, createAnchor('https://example.com/ok', { textContent: 'ok' }))
    ];
    resetFixtures(anchors);
    assert.deepStrictEqual(urls(content.getAllLinks()), ['https://example.com/ok']);
});

test('不同视频 / 不同分页不会被去重', () => {
    const main = createElement('main');
    const anchors = [
        appendChild(main, createAnchor('https://www.youtube.com/watch?v=aaa', { textContent: 'video a' })),
        appendChild(main, createAnchor('https://www.youtube.com/watch?v=bbb', { textContent: 'video b' })),
        appendChild(main, createAnchor('https://example.com/list?page=1', { textContent: 'page 1' })),
        appendChild(main, createAnchor('https://example.com/list?page=2', { textContent: 'page 2' }))
    ];
    resetFixtures(anchors);
    const links = content.getAllLinks();
    assert.strictEqual(links.length, 4, 'expected 4 distinct links, got ' + links.length + ': ' + urls(links).join(', '));
});

test('同一页面的锚点/追踪变体只保留干净链接', () => {
    const main = createElement('main');
    const anchors = [
        appendChild(main, createAnchor('https://example.com/post#comments', { textContent: 'comments' })),
        appendChild(main, createAnchor('https://example.com/post?utm_source=newsletter', { textContent: 'post' })),
        appendChild(main, createAnchor('https://example.com/post', { textContent: 'post clean' }))
    ];
    resetFixtures(anchors);
    const links = content.getAllLinks();
    assert.strictEqual(links.length, 1);
    assert.strictEqual(links[0].url, 'https://example.com/post');
    assert.strictEqual(links[0].title, 'post clean');
});

test('重复 href 只出现一次', () => {
    const main = createElement('main');
    const anchors = [
        appendChild(main, createAnchor('https://example.com/a', { textContent: 'a1' })),
        appendChild(main, createAnchor('https://example.com/a', { textContent: 'a2' }))
    ];
    resetFixtures(anchors);
    assert.strictEqual(content.getAllLinks().length, 1);
});

test('正文区判断：nav 内为非正文，main 内为正文', () => {
    const nav = createElement('nav');
    const main = createElement('main');
    const nested = appendChild(createElement('div', { className: 'post-content' }), createAnchor('https://example.com/deep', { textContent: 'deep' }));
    appendChild(main, nested);

    const anchors = [
        appendChild(nav, createAnchor('https://example.com/nav-link', { textContent: 'nav' })),
        appendChild(main, createAnchor('https://example.com/main-link', { textContent: 'main' })),
        nested
    ];
    resetFixtures(anchors);
    const links = content.getAllLinks();
    const byUrl = Object.fromEntries(links.map(link => [link.url, link]));
    assert.strictEqual(byUrl['https://example.com/nav-link'].isContentArea, false);
    assert.strictEqual(byUrl['https://example.com/main-link'].isContentArea, true);
    assert.strictEqual(byUrl['https://example.com/deep'].isContentArea, true);
});

test('标题回退到 title 属性，再回退到 URL', () => {
    const main = createElement('main');
    const anchors = [
        appendChild(main, createAnchor('https://example.com/with-title', { attributes: { title: 'T 属性标题' } })),
        appendChild(main, createAnchor('https://example.com/no-title', {}))
    ];
    resetFixtures(anchors);
    const byUrl = Object.fromEntries(content.getAllLinks().map(link => [link.url, link]));
    assert.strictEqual(byUrl['https://example.com/with-title'].title, 'T 属性标题');
    assert.strictEqual(byUrl['https://example.com/no-title'].title, 'example.com/no-title');
});

test('超长标题被截断', () => {
    const main = createElement('main');
    const anchor = appendChild(main, createAnchor('https://example.com/long', { textContent: 'x'.repeat(300) }));
    resetFixtures([anchor]);
    const links = content.getAllLinks();
    assert.ok(links[0].title.length <= 100, 'title length ' + links[0].title.length);
    assert.ok(links[0].title.endsWith('...'));
});

// ---------------------------------------------------------------------------
// 过滤
// ---------------------------------------------------------------------------

console.log('\n过滤');

function buildFilterFixture() {
    const main = createElement('main');
    const anchors = [
        appendChild(main, createAnchor('https://twitter.com/someone', { textContent: 'twitter profile' })),
        appendChild(main, createAnchor('https://example.com/news/1', { textContent: '普通新闻' })),
        appendChild(main, createAnchor('https://example.com/blog/1', { textContent: '推广文章' })),
        appendChild(main, createAnchor('https://example.com/blocked-exact', { textContent: 'exact blocked' }))
    ];
    resetFixtures(anchors);
    return anchors;
}

(async () => {
    await testAsync('域名过滤生效（enableFilter + hideFiltered）', async () => {
        buildFilterFixture();
        Object.assign(storageData, {
            filteredDomains: ['twitter.com'],
            enableFilter: true,
            hideFiltered: true
        });
        const links = await content.getFilteredLinks();
        assert.deepStrictEqual(urls(links).sort(), [
            'https://example.com/blocked-exact',
            'https://example.com/blog/1',
            'https://example.com/news/1'
        ]);
    });

    await testAsync('hideFiltered=false 时不隐藏被过滤域名', async () => {
        buildFilterFixture();
        Object.assign(storageData, {
            filteredDomains: ['twitter.com'],
            enableFilter: true,
            hideFiltered: false
        });
        const links = await content.getFilteredLinks();
        assert.ok(urls(links).includes('https://twitter.com/someone'), 'twitter link should be kept');
    });

    await testAsync('关键词过滤生效', async () => {
        buildFilterFixture();
        Object.assign(storageData, {
            enableKeywordFilter: true,
            hideKeywordFiltered: true,
            filteredKeywords: ['推广']
        });
        const links = await content.getFilteredLinks();
        assert.deepStrictEqual(urls(links).sort(), [
            'https://example.com/blocked-exact',
            'https://example.com/news/1',
            'https://twitter.com/someone'
        ]);
    });

    await testAsync('路径正则过滤 + 非法正则不崩溃', async () => {
        buildFilterFixture();
        Object.assign(storageData, {
            enablePathPatternFilter: true,
            hidePathPatternFiltered: true,
            filteredPathPatterns: ['/blog/', '[invalid(']
        });
        const links = await content.getFilteredLinks();
        assert.ok(!urls(links).includes('https://example.com/blog/1'));
        assert.ok(urls(links).includes('https://example.com/news/1'));
    });

    await testAsync('精确屏蔽链接交给 popup 决定（不在 content 端丢弃）', async () => {
        buildFilterFixture();
        Object.assign(storageData, {
            filteredUrls: ['https://example.com/blocked-exact']
        });
        const links = await content.getFilteredLinks();
        assert.ok(urls(links).includes('https://example.com/blocked-exact'),
            'popup 的「隐藏已屏蔽」开关需要拿到这条链接');
    });

    await testAsync('消息接口：getLinks 返回 links/pageUrl/pageMeta', async () => {
        buildFilterFixture();
        const listener = chrome.runtime.onMessage.listeners[0];
        assert.ok(listener, 'listener should be registered');

        const payload = await new Promise((resolve) => {
            const keepAlive = listener({ action: 'getLinks' }, {}, resolve);
            assert.strictEqual(keepAlive, true);
        });

        assert.strictEqual(payload.pageUrl, 'https://example.com/current/page');
        assert.strictEqual(payload.pageMeta.title, 'Fixture page');
        assert.strictEqual(payload.links.length, 4);
    });

    await testAsync('消息接口：ping 返回 pong', async () => {
        const listener = chrome.runtime.onMessage.listeners[0];
        const response = await new Promise(resolve => listener({ action: 'ping' }, {}, resolve));
        assert.deepStrictEqual(response, { pong: true });
    });

    // -----------------------------------------------------------------------
    console.log('\n排序引擎（ranking.js）');

    const RankingEngine = loadRankingEngine();

    function makeStats(overrides = {}) {
        return Object.assign({
            currentPageUrl: 'https://example.com/post/1',
            pageMeta: { title: 'A post', description: '', bodyText: 'published today' },
            maxYPosition: 1000,
            domainCounts: new Map([['example.com', 3], ['other.com', 1]]),
            contentAreaLinks: 3,
            totalLinks: 4,
            totalDomainTypes: 2,
            userDomainClicks: new Map(),
            userRecentDomains: new Set(),
            linkHistory: []
        }, overrides);
    }

    function makeLink(url, title, extra = {}) {
        return Object.assign({ url, title, isContentArea: true, yPosition: 10 }, extra);
    }

    test('rank 返回完整结果并按分数降序', () => {
        const engine = new RankingEngine();
        const links = [
            makeLink('https://other.com/x/y', 'A detailed guide about testing'),
            makeLink('https://example.com/a/b', 'Short'),
            makeLink('https://example.com/c/d', 'Another detailed tutorial for building things'),
            makeLink('https://example.com/e/f', '下一章')
        ];
        const result = engine.rank(links, makeStats(), []);

        assert.strictEqual(result.ranked.length, 4);
        for (let i = 1; i < result.scores.length; i++) {
            assert.ok(result.scores[i - 1].total >= result.scores[i].total, 'scores must be descending');
        }
        assert.ok(result.groups instanceof Map && result.groups.size > 0);
        assert.strictEqual(result.pageType, 'blog');
    });

    test('空链接列表不会崩', () => {
        const engine = new RankingEngine();
        const result = engine.rank([], makeStats(), []);
        assert.strictEqual(result.ranked.length, 0);
        assert.strictEqual(result.groups.size, 0);
        assert.strictEqual(result.pageType, 'generic');
    });

    test('追踪参数会降低得分', () => {
        const engine = new RankingEngine();
        const clean = makeLink('https://example.com/doc/guide', 'A long descriptive guide title here');
        const tracked = makeLink('https://example.com/doc/guide?utm_source=a&utm_medium=b', 'A long descriptive guide title here');
        const result = engine.rank([tracked, clean], makeStats(), []);
        const scoreOf = url => result.scores.find(item => item.link.url === url).total;
        assert.ok(scoreOf(clean.url) > scoreOf(tracked.url), 'clean url should outrank tracked url');
    });

    test('v / t / page 参数不会被当作追踪参数惩罚', () => {
        const engine = new RankingEngine();
        const plain = makeLink('https://example.com/watch', 'A long descriptive guide title here');
        const withV = makeLink('https://example.com/watch?v=abc', 'A long descriptive guide title here');
        const result = engine.rank([withV, plain], makeStats(), []);
        const scoreOf = url => result.scores.find(item => item.link.url === url).total;
        // 参数会在 contentQualityScore 里扣一次分，但不该有 tracking 惩罚（差 10 分）
        assert.ok(scoreOf(plain.url) - scoreOf(withV.url) < 10);
    });

    test('历史记录索引生效：访问过的域名/URL 不再给新颖度加分', () => {
        const engine = new RankingEngine();
        const link = makeLink('https://example.com/a/b', 'A long descriptive guide title here');
        const fresh = engine.rank([link], makeStats(), []);
        const visited = engine.rank([link], makeStats(), [{
            url: link.url, domain: 'example.com', title: 'x', clickCount: 1,
            lastClicked: Date.now(), lastClickDate: new Date().toDateString(), todayCount: 1
        }]);
        assert.ok(fresh.scores[0].total > visited.scores[0].total);
    });

    test('页面类型识别', () => {
        const engine = new RankingEngine();
        assert.strictEqual(engine.detectPageType('https://github.com/foo/bar', {}), 'github-repo');
        assert.strictEqual(engine.detectPageType('https://github.com/foo/bar/issues/1', {}), 'github-issues');
        assert.strictEqual(engine.detectPageType('https://example.com/docs/api/x', {}), 'docs');
        assert.strictEqual(engine.detectPageType('https://example.com/about', {}), 'generic');
    });

    test('tokenize 去掉停用词与单字符', () => {
        const engine = new RankingEngine();
        // 注意：class 来自 vm 沙箱，数组原型不同，用 JSON 比较
        assert.strictEqual(JSON.stringify(engine.tokenize('The Quick brown fox')), JSON.stringify(['quick', 'brown', 'fox']));
        assert.strictEqual(JSON.stringify(engine.tokenize('的 中文 测试')), JSON.stringify(['中文', '测试']));
    });

    test('会话点击记录有上限', () => {
        const engine = new RankingEngine();
        for (let i = 0; i < RankingEngine.MAX_SESSION_CLICKS + 50; i++) {
            engine.recordSessionClick('https://example.com/p/' + i);
        }
        assert.strictEqual(engine.sessionClicks.length, RankingEngine.MAX_SESSION_CLICKS);
        const behavior = engine.analyzeSessionBehavior();
        assert.strictEqual(behavior.pattern, 'deep-dive');
    });

    // -----------------------------------------------------------------------
    console.log('\n用户脚本（tampermonkey_script.js）');

    const gmStore = {};
    const tmMain = createElement('main');
    const tmAnchors = [
        appendChild(tmMain, createAnchor('https://www.youtube.com/watch?v=aaa', { textContent: 'video a' })),
        appendChild(tmMain, createAnchor('https://www.youtube.com/watch?v=bbb', { textContent: 'video b' })),
        appendChild(tmMain, createAnchor('https://example.com/list?page=1', { textContent: 'page 1' })),
        appendChild(tmMain, createAnchor('https://example.com/list?page=2', { textContent: 'page 2' })),
        appendChild(tmMain, createAnchor('https://example.com/post#comments', { textContent: 'comments' })),
        appendChild(tmMain, createAnchor('https://example.com/post', { textContent: 'post clean' })),
        appendChild(tmMain, createAnchor('tel:+123456', { textContent: 'phone' })),
        appendChild(tmMain, createAnchor('data:text/html,hi', { textContent: 'data' })),
        appendChild(tmMain, createAnchor('https://example.com/current/page', { textContent: 'self' })),
        appendChild(tmMain, createAnchor('https://cdn.example.com/a.jpg', { textContent: 'image' })),
        appendChild(tmMain, createAnchor('https://example.com/blocked-exact', { textContent: 'blocked' })),
        appendChild(tmMain, createAnchor('https://twitter.com/someone', { textContent: 'tweet' })),
        appendChild(tmMain, createAnchor('https://example.com/blog/ad', { textContent: '广告文章' }))
    ];
    const tm = loadUserscript(gmStore, tmAnchors);

    test('用户脚本：不同视频/分页不会被去重', () => {
        const links = tm.getAllLinks();
        assert.strictEqual(links.length, 8, 'got ' + links.map(l => l.url).join(', '));
    });

    test('用户脚本：非 http(s) 协议、媒体、自身链接被过滤', () => {
        const urls = tm.getAllLinks().map(link => link.url);
        assert.ok(!urls.some(url => url.startsWith('tel:') || url.startsWith('data:')));
        assert.ok(!urls.includes('https://cdn.example.com/a.jpg'));
        assert.ok(!urls.includes('https://example.com/current/page'));
    });

    test('用户脚本：过滤生效（精确 URL / 域名 / 关键词 / 路径）', () => {
        Object.assign(gmStore, {
            filteredUrls: ['https://example.com/blocked-exact'],
            filteredDomains: ['twitter.com'],
            enableFilter: true,
            enableKeywordFilter: true,
            hideKeywordFiltered: true,
            filteredKeywords: ['广告'],
            enablePathPatternFilter: true,
            hidePathPatternFiltered: true,
            filteredPathPatterns: ['/blog/', '[invalid(']
        });
        const urls = tm.getFilteredLinks().map(link => link.url);
        assert.ok(!urls.includes('https://example.com/blocked-exact'));
        assert.ok(!urls.includes('https://twitter.com/someone'));
        assert.ok(!urls.includes('https://example.com/blog/ad'));
        assert.ok(urls.includes('https://www.youtube.com/watch?v=aaa'));
        assert.ok(urls.includes('https://example.com/list?page=2'));
        Object.keys(gmStore).forEach(key => delete gmStore[key]);
    });

    test('用户脚本：轻量相关性排序（好标题 > 泛化锚文本）', () => {
        const main = createElement('main');
        const anchors = [
            appendChild(main, createAnchor('https://example.com/post/a', { textContent: '更多' })),
            appendChild(main, createAnchor('https://example.com/post/b', { textContent: 'A detailed guide about building things safely' })),
            appendChild(main, createAnchor('https://other.com/x', { textContent: 'Short' }))
        ];
        const api = loadUserscript({}, anchors, 'https://example.com/page');
        const titles = api.getAllLinks().map(link => link.title);
        assert.strictEqual(titles[0], 'A detailed guide about building things safely');
        assert.strictEqual(titles[titles.length - 1], '更多');
    });

    test('用户脚本：URL 助手与扩展版一致', () => {
        assert.strictEqual(tm.getBaseUrl('https://www.youtube.com/watch?v=abc'), 'https://www.youtube.com/watch?v=abc');
        assert.strictEqual(tm.getBaseUrl('https://example.com/a?utm_source=x'), 'https://example.com/a');
        assert.notStrictEqual(
            tm.getDedupKey('https://example.com/list?page=1'),
            tm.getDedupKey('https://example.com/list?page=2')
        );
        assert.strictEqual(tm.isMediaResource('https://example.com/a.png'), true);
        assert.strictEqual(tm.isMediaResource('https://example.com/a.html'), false);
    });

    // -----------------------------------------------------------------------
    console.log('\npopup 逻辑（LinkManager）');

    const popupLinks = [
        { url: 'https://a.com/1', title: 'Alpha one', isContentArea: true, yPosition: 10 },
        { url: 'https://a.com/2', title: 'Alpha two', isContentArea: true, yPosition: 20 },
        { url: 'https://b.com/1', title: 'Beta one', isContentArea: false, yPosition: 30 },
        { url: 'https://c.com/docs/guide', title: 'Gamma guide about testing', isContentArea: true, yPosition: 40 },
        { url: 'https://d.com/x?utm_source=news&utm_medium=mail', title: 'Delta tracked', isContentArea: false, yPosition: 50 }
    ];
    const popupStorage = { filteredUrls: [], filteredDomains: [], filteredPathPatterns: [] };
    const popupSandbox = createPopupSandbox(popupLinks, popupStorage);
    const manager = new popupSandbox.__LinkManager();

    // 等 initializeApp 里的异步加载 / fetchLinks 完成
    await new Promise(resolve => setTimeout(resolve, 50));

    test('popup：初始化后拿到链接并完成排序分组', () => {
        assert.strictEqual(manager.links.length, popupLinks.length);
        assert.ok(manager.rankedGroups && typeof manager.rankedGroups.get === 'function', 'rankedGroups 应存在');
        assert.ok(manager.rankedGroups.size >= 1);
        assert.ok(manager.pageType, 'pageType 应被设置');
    });

    test('popup：排序结果未被破坏（每条链接仍在）', () => {
        const urls = manager.links.map(link => link.url).sort();
        assert.strictEqual(JSON.stringify(urls), JSON.stringify(popupLinks.map(link => link.url).sort()));
    });

    test('popup：isUrlBlocked 命中精确 URL / 域名 / 路径 / 关键词', () => {
        manager.filteredUrls = ['https://a.com/1'];
        manager.filteredDomains = ['b.com'];
        manager.filteredPathPatterns = ['/docs/'];
        manager.filteredKeywords = ['tracked'];
        manager.enableKeywordFilter = true;
        manager.hideKeywordFiltered = true;
        manager.rebuildFilterIndexes();
        manager.linksByUrl = new Map(manager.links.map(link => [link.url, link]));

        assert.strictEqual(manager.isUrlBlocked('https://a.com/1'), true, '精确 URL');
        assert.strictEqual(manager.isUrlBlocked('https://sub.b.com/x'), true, '子域名');
        assert.strictEqual(manager.isUrlBlocked('https://c.com/docs/guide'), true, '路径正则');
        assert.strictEqual(manager.isUrlBlocked('https://d.com/x?utm_source=news&utm_medium=mail'), true, '关键词');
        assert.strictEqual(manager.isUrlBlocked('https://e.com/ok'), false, '无关链接');

        // 缓存命中后结果一致
        assert.strictEqual(manager.isUrlBlocked('https://e.com/ok'), false);
    });

    test('popup：非法路径正则被跳过，不影响其它规则', () => {
        manager.filteredPathPatterns = ['[invalid(', '/docs/'];
        manager.rebuildFilterIndexes();
        manager.invalidateBlockedCache();
        assert.strictEqual(manager.isUrlBlocked('https://c.com/docs/guide'), true);
        assert.strictEqual(manager.isUrlBlocked('https://c.com/blog/post'), false);
    });

    test('popup：隐藏已屏蔽 / 隐藏已打开 / 搜索 生效', () => {
        manager.filteredUrls = ['https://a.com/1'];
        manager.filteredDomains = [];
        manager.filteredPathPatterns = [];
        manager.filteredKeywords = [];
        manager.enableKeywordFilter = false;
        manager.rebuildFilterIndexes();
        manager.hideBlockedLinks = true;
        manager.hideOpenedLinks = false;
        manager.openedLinks = new Set(['https://b.com/1']);
        manager.searchQuery = '';

        let visible = manager.getFilteredLinks().map(link => link.url);
        assert.ok(!visible.includes('https://a.com/1'), '屏蔽项应隐藏');
        assert.ok(visible.includes('https://b.com/1'), 'hideOpenedLinks=false 时应显示已打开');

        manager.searchQuery = 'gamma';
        visible = manager.getFilteredLinks().map(link => link.url);
        assert.strictEqual(JSON.stringify(visible), JSON.stringify(['https://c.com/docs/guide']));
    });

    test('popup：未打开链接排在已打开之前', () => {
        manager.openedLinks = new Set(['https://a.com/2']);
        manager.applyOpenedPartition();
        assert.strictEqual(manager.links[manager.links.length - 1].url, 'https://a.com/2');
    });

    test('popup：域名打散让相邻条目尽量不同域名', () => {
        const items = [
            { link: { url: 'https://a.com/1' }, domain: 'a.com', compositeScore: 100 },
            { link: { url: 'https://a.com/2' }, domain: 'a.com', compositeScore: 90 },
            { link: { url: 'https://a.com/3' }, domain: 'a.com', compositeScore: 80 },
            { link: { url: 'https://b.com/1' }, domain: 'b.com', compositeScore: 70 },
            { link: { url: 'https://c.com/1' }, domain: 'c.com', compositeScore: 60 }
        ];
        const result = manager.domainDispersion(items);
        assert.strictEqual(result.length, items.length);
        for (let i = 1; i < result.length; i++) {
            assert.notStrictEqual(result[i].domain, result[i - 1].domain, '出现了相邻同域名：' + result.map(r => r.domain).join(','));
        }
    });

    test('popup：单域名时打散保持原顺序', () => {
        const items = [1, 2, 3].map(i => ({ link: { url: 'https://a.com/' + i }, domain: 'a.com', compositeScore: 10 - i }));
        const result = manager.domainDispersion(items);
        assert.strictEqual(JSON.stringify(result.map(r => r.link.url)), JSON.stringify(items.map(r => r.link.url)));
    });

    // -----------------------------------------------------------------------
    console.log('\n国际化（i18n）');

    const enMessages = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '_locales', 'en', 'messages.json'), 'utf8'));
    const zhMessages = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '_locales', 'zh_CN', 'messages.json'), 'utf8'));

    test('语料：中英 key 集合一致、无空值', () => {
        const enKeys = Object.keys(enMessages).sort();
        const zhKeys = Object.keys(zhMessages).sort();
        assert.strictEqual(JSON.stringify(enKeys), JSON.stringify(zhKeys));
        const empty = enKeys.filter(key => !enMessages[key].message || !zhMessages[key].message);
        assert.strictEqual(JSON.stringify(empty), '[]');
    });

    test('语料：占位符中英一致', () => {
        const placeholders = text => (text.match(/\{\{\s*(\w+)\s*\}\}/g) || []).sort().join(',');
        const bad = Object.keys(enMessages).filter(key => (
            placeholders(enMessages[key].message) !== placeholders(zhMessages[key].message)
        ));
        assert.strictEqual(JSON.stringify(bad), '[]');
    });

    test('界面引用的 key 都有翻译（HTML / JS / 动态映射）', () => {
        const used = new Set();

        for (const file of ['popup.html', 'options.html']) {
            const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
            for (const match of html.matchAll(/data-i18n="([^"]+)"/g)) used.add(match[1]);
        }

        for (const file of ['popup.js', 'options.js']) {
            const js = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
            for (const match of js.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)) used.add(match[1]);
            // 页面类型 / 区域标签是「查表拿 key」，把两张映射表里的值也纳入检查
            for (const map of js.matchAll(/(?:PAGE_TYPE_KEYS|REGION_KEYS)\s*=\s*\{([\s\S]*?)\};/g)) {
                for (const entry of map[1].matchAll(/:\s*'([^']+)'/g)) used.add(entry[1]);
            }
        }

        const missing = [...used].filter(key => !enMessages[key] || !zhMessages[key]).sort();
        assert.strictEqual(JSON.stringify(missing), '[]', '缺少翻译: ' + missing.join(', '));
        assert.ok(used.size > 80, '扫描到的 key 数量异常: ' + used.size);
    });

    const zhPopupSandbox = createPopupSandbox(popupLinks, {}, 'zh_CN');
    const zhPopupManager = new zhPopupSandbox.__LinkManager();
    await new Promise(resolve => setTimeout(resolve, 50));

    test('popup（中文）：页面类型徽章 / 分页文案已本地化', () => {
        // fixture 的 bodyText 含 "published"，按引擎规则会识别成博客页
        assert.strictEqual(zhPopupSandbox.document.getElementById('pageTypeBadge').textContent, '✍️ 博客文章');
        assert.strictEqual(zhPopupSandbox.document.getElementById('pageInfo').textContent, '第 1 页 / 共 1 页');
        assert.strictEqual(zhPopupSandbox.document.getElementById('totalLinks').textContent, 5);
        assert.strictEqual(zhPopupSandbox.__missingKeys.size, 0, '缺少翻译: ' + [...zhPopupSandbox.__missingKeys].join(', '));
    });

    test('popup（中文）：空状态 / 提示文案已本地化', () => {
        zhPopupManager.searchQuery = '不存在的关键字';
        const html = zhPopupManager.getEmptyStateHtml(0);
        assert.ok(html.includes('没有找到匹配'), html);
        zhPopupManager.searchQuery = '';
        assert.ok(zhPopupManager.getEmptyStateHtml(0).includes('所有链接已打开或已隐藏'));
        assert.strictEqual(zhPopupManager.showToast && true, true);
    });

    const enPopupSandbox = createPopupSandbox(popupLinks, {}, 'en');
    const enPopupManager = new enPopupSandbox.__LinkManager();
    await new Promise(resolve => setTimeout(resolve, 50));

    test('popup（英文）：不再输出中文文案', () => {
        assert.strictEqual(enPopupSandbox.document.getElementById('pageTypeBadge').textContent, '✍️ Blog post');
        assert.strictEqual(enPopupSandbox.document.getElementById('pageInfo').textContent, 'Page 1 of 1');
        assert.strictEqual(enPopupSandbox.__missingKeys.size, 0, '缺少翻译: ' + [...enPopupSandbox.__missingKeys].join(', '));
        assert.ok(enPopupManager.links.length === popupLinks.length);
    });

    const optionsSandbox = createOptionsSandbox({}, 'zh_CN');
    const optionsManager = new optionsSandbox.__OptionsManager();
    await new Promise(resolve => setTimeout(resolve, 30));

    test('options：默认域名加载并渲染', () => {
        assert.strictEqual(optionsManager.filteredDomains.length, 7);
        assert.strictEqual(optionsManager.domainList.children.length, 7);
        assert.strictEqual(optionsSandbox.__missingKeys.size, 0, '缺少翻译: ' + [...optionsSandbox.__missingKeys].join(', '));
    });

    test('popup.html / options.html 的 data-i18n 都能被填充（中英各一遍）', () => {
        const allowedTypes = new Set(['text', 'title', 'placeholder', 'html']);

        for (const locale of ['zh_CN', 'en']) {
            for (const file of ['popup.html', 'options.html']) {
                const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
                const elements = parseI18nElements(html);
                assert.ok(elements.length >= 15, file + ' 的 data-i18n 数量异常: ' + elements.length);

                const messages = locale === 'zh_CN' ? zhMessages : enMessages;
                const sandbox = createI18nSandbox(locale, elements);
                for (const element of elements) {
                    assert.ok(allowedTypes.has(element.type), file + ' 未知的 data-i18n-type: ' + element.type);
                    const value = element.type === 'title' ? element.title
                        : element.type === 'placeholder' ? element.placeholder
                        : element.textContent;
                    const expected = messages[element.key].message;
                    if (expected.includes('{{')) continue; // 带占位符的键不在 HTML 里用
                    assert.strictEqual(value, expected,
                        file + ' [' + locale + '] ' + element.key + ' 填充错误');
                }
                assert.ok(sandbox.document.documentElement.lang, file + ' 未设置 html[lang]');
            }
        }
    });

    test('options：提示与空列表占位走翻译', () => {
        const toast = optionsSandbox.document.getElementById('toast');
        optionsManager.newDomainInput.value = '';
        optionsManager.addDomain();
        assert.strictEqual(toast.textContent, '请输入域名');

        optionsManager.keywordList.children.length = 0;
        optionsManager.filteredKeywords = [];
        optionsManager.renderKeywordList();
        assert.strictEqual(optionsManager.keywordList.children[0].textContent, '暂无过滤关键词');

        optionsManager.filteredPathPatterns = [];
        optionsManager.pathPatternList.children.length = 0;
        optionsManager.renderPathPatternList();
        assert.ok(optionsManager.pathPatternList.children[0].textContent.includes('暂无路径模式'));
    });

    // -----------------------------------------------------------------------
    console.log('\n' + '-'.repeat(48));
    if (failures.length === 0) {
        console.log(`全部通过：${passed} 个测试`);
        process.exit(0);
    }
    console.log(`失败 ${failures.length} 个 / 共 ${failures.length + passed} 个`);
    failures.forEach(f => console.log(' - ' + f.name));
    process.exit(1);
})();
