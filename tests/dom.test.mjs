import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM, ResourceLoader, VirtualConsole } from 'jsdom';

const root = fileURLToPath(new URL('..', import.meta.url));
const indexPath = path.join(root, 'index.html');

/**
 * Serve js/js and css files from disk for http://localhost URLs; stub out
 * any remote resources (web fonts) so the tests stay offline and fast.
 */
class LocalLoader extends ResourceLoader {
    fetch(url) {
        const parsed = new URL(url);
        if (parsed.hostname === 'localhost') {
            const filePath = path.join(root, decodeURIComponent(parsed.pathname));
            if (filePath.startsWith(root) && existsSync(filePath)) {
                return Promise.resolve(readFileSync(filePath));
            }
        }
        return Promise.resolve(Buffer.from(''));
    }
}

async function createApp() {
    const dom = await JSDOM.fromFile(indexPath, {
        runScripts: 'dangerously',
        resources: new LocalLoader(),
        url: 'http://localhost/index.html',
        pretendToBeVisual: true,
        virtualConsole: new VirtualConsole()
    });

    await new Promise((resolve) => {
        if (dom.window.document.readyState === 'complete') return resolve();
        dom.window.addEventListener('load', resolve);
    });

    const { window } = dom;
    const app = window.app;
    assert.ok(app, 'app should initialize on DOMContentLoaded');

    return { dom, window, app };
}

/** Normalize a raw Reddit object inside the page context. */
function normalize(window, raw) {
    window.__raw = raw;
    return window.eval('CSVParser.normalizeItem(window.__raw)');
}

function makeItems(window) {
    return [
        normalize(window, {
            id: 'p1', subreddit: 'news', title: 'Alpha post', selftext: 'hello world',
            author: 'alice', score: 50, created_utc: 1700000000, num_comments: 2
        }),
        normalize(window, {
            id: 'p2', subreddit: 'pics', title: 'Beta post', selftext: 'zzz',
            author: 'alice', score: 1, created_utc: 1700001000
        }),
        normalize(window, {
            id: 'c1', subreddit: 'news', body: 'A comment mentioning alpha',
            author: 'alice', score: 5, created_utc: 1700002000, link_id: 't3_p1'
        })
    ];
}

/** Put data into the app without going through a file upload. */
function loadItems(app, items) {
    app.renderer.setData(items);
    app.accumulatedData = items;
    app.currentUser = 'alice';
    app.showDashboard();
    app.updateStats();
    app.updateSubredditFilter();
    app.updateUserBadge('alice');
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

function click(window, element) {
    element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
}

const cards = (window) => window.document.querySelectorAll('#activityFeed .activity-card');

test('type chips filter the feed and show an active state', async () => {
    const { window, app } = await createApp();
    loadItems(app, makeItems(window));

    assert.equal(cards(window).length, 3);

    const commentChip = window.document.querySelector('.chip[data-type="Comment"]');
    click(window, commentChip);

    assert.equal(cards(window).length, 1);
    assert.match(window.document.querySelector('#activityFeed').textContent, /A comment mentioning alpha/);
    assert.ok(commentChip.classList.contains('chip-active'));

    const allChip = window.document.querySelector('.chip[data-type="all"]');
    assert.ok(!allChip.classList.contains('chip-active'));

    click(window, allChip);
    assert.equal(cards(window).length, 3);
});

test('sort buttons reorder by score and update the active state', async () => {
    const { window, app } = await createApp();
    loadItems(app, makeItems(window));

    const scoreBtn = window.document.getElementById('sortScoreBtn');
    const dateBtn = window.document.getElementById('sortDateBtn');

    click(window, scoreBtn);
    assert.ok(scoreBtn.classList.contains('active-sort'));
    assert.ok(!dateBtn.classList.contains('active-sort'));

    const scores = () => [...window.document.querySelectorAll('#activityFeed .score-number')]
        .map(el => Number(el.textContent));
    assert.deepEqual(scores(), [50, 5, 1]);

    // Clicking again toggles to ascending
    click(window, scoreBtn);
    assert.deepEqual(scores(), [1, 5, 50]);
});

test('the top nav search mirrors the feed search', async () => {
    const { window, app } = await createApp();
    loadItems(app, makeItems(window));

    const navSearch = window.document.getElementById('navSearchInput');
    navSearch.value = 'beta';
    navSearch.dispatchEvent(new window.Event('input', { bubbles: true }));

    assert.equal(cards(window).length, 1);
    assert.match(window.document.querySelector('#activityFeed').textContent, /Beta post/);
    assert.equal(window.document.getElementById('searchInput').value, 'beta');

    navSearch.value = '';
    navSearch.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(cards(window).length, 3);
});

test('the user badge keeps its avatar markup', async () => {
    const { window, app } = await createApp();
    loadItems(app, makeItems(window));

    const badge = window.document.getElementById('userBadge');
    assert.equal(badge.querySelector('.user-badge-name').textContent, 'u/alice');
    assert.ok(badge.querySelector('.user-badge-avatar'), 'avatar span must survive');
    assert.equal(badge.style.display, 'inline-block');
});

test('fetching with a date range passes epoch bounds to the API client', async () => {
    const { window, app } = await createApp();
    const items = makeItems(window);

    window.__stub = { items, summary: null, fetchArgs: null, countArgs: null };
    window.eval(`
        ArcticApiClient.countActivityInRange = async (username, range) => {
            window.__stub.countArgs = { username, range };
            return { posts: 1, comments: 1 };
        };
        ArcticApiClient.fetchUserHistory = async (username, options, onProgress) => {
            window.__stub.fetchArgs = { username, options };
            if (onProgress) onProgress({
                posts: window.__stub.items.length, comments: 0,
                total: window.__stub.items.length, expectedTotal: 0, currentType: 'posts'
            });
            return window.__stub.items;
        };
        ArcticApiClient.fetchUserSummary = async () => { throw new Error('should not be called'); };
    `);

    window.document.getElementById('rangeFrom').value = '2024-01-01';
    window.document.getElementById('rangeTo').value = '2024-02-01';
    window.document.getElementById('usernameSearchInput').value = 'u/alice';

    click(window, window.document.getElementById('fetchUserBtn'));
    await flush();

    const args = window.__stub.fetchArgs;
    assert.ok(args, 'fetch should have been requested');
    assert.equal(args.username, 'alice');
    assert.equal(args.options.after, Math.floor(new Date(2024, 0, 1).getTime() / 1000));
    assert.equal(args.options.before, Math.floor(new Date(2024, 1, 2).getTime() / 1000));

    // Counting is display-only: the download bounds passed to the fetch are
    // exactly the dates the user entered.
    assert.equal(window.__stub.countArgs.range.after, args.options.after);
    assert.equal(window.__stub.countArgs.range.before, args.options.before);
    assert.equal(args.options.after, Math.floor(new Date(2024, 0, 1).getTime() / 1000));
    assert.equal(args.options.before, Math.floor(new Date(2024, 1, 2).getTime() / 1000));

    assert.equal(cards(window).length, 3);
    assert.match(window.document.getElementById('fileInfo').textContent, /selected date range/);
});

test('progress shows requests made versus requests required', async () => {
    const { window, app } = await createApp();

    app.updateApiProgress({
        posts: 120, comments: 0, total: 120,
        expectedPosts: 250, expectedComments: 100,
        requestsMade: 2, currentType: 'posts'
    });

    const text = window.document.getElementById('apiProgressText').textContent;
    assert.match(text, /2 of 4 requests/); // ceil(250/100) + ceil(100/100)
    assert.match(text, /120 items/);
});

test('progress falls back to a request count when totals are unknown', async () => {
    const { window, app } = await createApp();

    app.updateApiProgress({
        posts: 40, comments: 0, total: 40,
        expectedPosts: 0, expectedComments: 0,
        requestsMade: 3, currentType: 'comments'
    });

    const text = window.document.getElementById('apiProgressText').textContent;
    assert.match(text, /3 requests/);
    assert.ok(!text.includes(' of '));
});

test('an all-time fetch uses the summary totals for progress', async () => {
    const { window } = await createApp();
    const items = makeItems(window);

    window.__stub = {
        items,
        summary: { author: 'alice', numPosts: 2, numComments: 1, firstActivity: 1, lastActivity: 2 },
        fetchArgs: null
    };
    window.eval(`
        ArcticApiClient.fetchUserSummary = async () => window.__stub.summary;
        ArcticApiClient.fetchUserHistory = async (username, options, onProgress) => {
            window.__stub.fetchArgs = { username, options };
            if (onProgress) onProgress({
                posts: 2, comments: 1, total: 3,
                expectedPosts: 2, expectedComments: 1, expectedTotal: 3,
                currentType: 'comments'
            });
            return window.__stub.items;
        };
    `);

    window.document.getElementById('usernameSearchInput').value = 'alice';
    click(window, window.document.getElementById('fetchUserBtn'));
    await flush();

    const args = window.__stub.fetchArgs;
    assert.equal(args.options.after, null);
    assert.equal(args.options.before, null);
    assert.equal(args.options.expectedPosts, 2);
    assert.equal(args.options.expectedComments, 1);
    assert.equal(cards(window).length, 3);
});

test('range detection fills the date inputs and reports the window', async () => {
    const { window, app } = await createApp();

    window.__stub = {
        summary: {
            author: 'alice', numPosts: 3, numComments: 4,
            firstActivity: Date.UTC(2015, 4, 10) / 1000,
            lastActivity: Date.UTC(2023, 10, 20) / 1000
        }
    };
    window.eval(`
        ArcticApiClient.fetchUserSummary = async () => window.__stub.summary;
    `);

    window.document.getElementById('usernameSearchInput').value = 'alice';
    click(window, window.document.getElementById('detectRangeBtn'));
    await flush();

    assert.match(window.document.getElementById('rangeInfo').textContent, /3 posts, 4 comments/);
    assert.equal(window.document.getElementById('rangeFrom').value, '2015-05-10');
    assert.equal(window.document.getElementById('rangeTo').value, '2023-11-20');
});

test('an inverted date range is rejected before any request', async () => {
    const { window, app } = await createApp();

    window.__stub = { fetchArgs: null };
    window.eval(`
        ArcticApiClient.fetchUserHistory = async () => {
            window.__stub.fetchArgs = 'called';
            return [];
        };
    `);

    window.document.getElementById('rangeFrom').value = '2024-05-01';
    window.document.getElementById('rangeTo').value = '2024-01-01';
    window.document.getElementById('usernameSearchInput').value = 'alice';

    click(window, window.document.getElementById('fetchUserBtn'));
    await flush();

    assert.equal(window.__stub.fetchArgs, null);
    assert.match(window.document.getElementById('fileInfo').textContent, /❌.*From.*before/s);
});

test('the "All time" button clears the selected range', async () => {
    const { window } = await createApp();

    window.document.getElementById('rangeFrom').value = '2020-01-01';
    window.document.getElementById('rangeTo').value = '2021-01-01';
    click(window, window.document.getElementById('clearRangeBtn'));

    assert.equal(window.document.getElementById('rangeFrom').value, '');
    assert.equal(window.document.getElementById('rangeTo').value, '');
    assert.match(window.document.getElementById('rangeInfo').textContent, /all available activity/i);
});

test('saving writes both the raw JSONL and the cleaned text file', async () => {
    const { window, app } = await createApp();
    loadItems(app, makeItems(window));

    window.__saved = [];
    window.eval(`
        window.showDirectoryPicker = async () => ({
            name: 'Downloads',
            getFileHandle: async (name) => ({
                createWritable: async () => ({
                    write: async (content) => { window.__saved.push({ name, content }); },
                    close: async () => {}
                })
            })
        });
    `);

    await app.saveToDirectory();

    assert.equal(window.__saved.length, 2);
    const raw = window.__saved.find(f => f.name.endsWith('.jsonl'));
    const clean = window.__saved.find(f => f.name.endsWith('_clean.txt'));
    assert.ok(raw, 'raw JSONL file should be written');
    assert.ok(clean, 'cleaned text file should be written');

    assert.match(raw.name, /^reddit_alice_\d+\.jsonl$/);
    assert.match(clean.name, /^reddit_alice_\d+_clean\.txt$/);

    assert.equal(raw.content.trim().split('\n').length, 3);

    assert.match(clean.content, /POSTS \(2\)/);
    assert.match(clean.content, /COMMENTS \(1\)/);
    assert.ok(clean.content.indexOf('POSTS') < clean.content.indexOf('COMMENTS'));

    // Newest post (p2) before oldest (p1)
    assert.ok(clean.content.indexOf('Beta post') < clean.content.indexOf('Alpha post'));

    // Metadata stripped
    assert.ok(!clean.content.includes('alice'));
    assert.ok(!clean.content.includes('r/news'));

    assert.match(window.document.getElementById('fileInfo').textContent, /Saved 2 files/);
});

test('saving falls back to two downloads without the directory picker', async () => {
    const { window, app } = await createApp();
    loadItems(app, makeItems(window));

    const downloads = [];
    window.URL.createObjectURL = () => 'blob:test';
    window.URL.revokeObjectURL = () => {};
    window.HTMLAnchorElement.prototype.click = function () {
        downloads.push({ name: this.download, href: this.href });
    };

    await app.saveToDirectory();

    assert.equal(downloads.length, 2);
    assert.ok(downloads.some(d => d.name.endsWith('.jsonl')));
    assert.ok(downloads.some(d => d.name.endsWith('_clean.txt')));
});

test('multi-author data loads as a subreddit dump', async () => {
    const { window, app } = await createApp();
    const items = [
        normalize(window, { id: 'a1', subreddit: 'news', title: 'One', selftext: '', author: 'alice', score: 1, created_utc: 1700000000 }),
        normalize(window, { id: 'b1', subreddit: 'news', title: 'Two', selftext: '', author: 'bob', score: 2, created_utc: 1700000100 }),
        normalize(window, { id: 'c1', subreddit: 'news', body: 'Three', author: 'carol', score: 3, created_utc: 1700000200 })
    ];

    const summary = app.summarizeDataset(items);
    assert.equal(summary.isSingleUser, false);
    assert.equal(summary.authorCount, 3);
    assert.equal(summary.topSubreddit, 'news');

    app.finishProcessing(items, [], [{ file: 'r_news.jsonl', count: 3, summary }]);

    assert.equal(cards(window).length, 3);
    const badge = window.document.getElementById('userBadge');
    assert.match(badge.querySelector('.user-badge-name').textContent, /r\/news . 3 authors/);
    assert.match(window.document.getElementById('fileInfo').textContent, /dump/);
    assert.match(window.document.getElementById('uploadStatus').textContent, /3 authors/);
});

test('uploading a multi-author JSONL file works end to end', async () => {
    const { window, app } = await createApp();

    const raw = [
        { id: 'x1', subreddit: 'pics', title: 'First', selftext: '', author: 'alice', score: 1, created_utc: 1700000000 },
        { id: 'x2', subreddit: 'pics', title: 'Second', selftext: '', author: 'bob', score: 2, created_utc: 1700000100 },
        { id: 'x3', subreddit: 'pics', body: 'Third', author: 'carol', score: 3, created_utc: 1700000200 }
    ];
    const file = new window.File([raw.map(o => JSON.stringify(o)).join('\n')], 'r_pics.jsonl',
        { type: 'application/jsonl' });

    app.handleFiles([file]);
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(cards(window).length, 3);
    assert.match(window.document.getElementById('userBadge').textContent, /3 authors/);
    assert.match(window.document.getElementById('fileInfo').textContent, /dump/);
});

test('each card shows the poster next to the subreddit', async () => {
    const { window, app } = await createApp();
    loadItems(app, makeItems(window));

    const card = window.document.querySelector('#activityFeed .activity-card');
    const subreddit = card.querySelector('.card-subreddit');
    const author = card.querySelector('.card-author-inline');

    assert.ok(subreddit, 'subreddit label should exist');
    assert.ok(author, 'author should be shown next to the subreddit');
    assert.match(author.textContent, /^u\/alice$/);
    assert.equal(author.parentElement, subreddit.parentElement);
    assert.equal(card.querySelector('.card-author'), null, 'old right-side author removed');
});

test('a new upload wipes the previously loaded dataset', async () => {
    const { window, app } = await createApp();
    loadItems(app, makeItems(window)); // alice, 3 items
    assert.equal(cards(window).length, 3);

    const raw = [
        { id: 'z1', subreddit: 'pics', title: 'Zed one', selftext: '', author: 'zed', score: 1, created_utc: 1700000000 },
        { id: 'z2', subreddit: 'pics', title: 'Zed two', selftext: '', author: 'yan', score: 2, created_utc: 1700000100 }
    ];
    const file = new window.File([raw.map(o => JSON.stringify(o)).join('\n')], 'r_pics.jsonl',
        { type: 'application/jsonl' });

    app.handleFiles([file]);
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(cards(window).length, 2);
    assert.equal(app.accumulatedData.length, 2);
    assert.equal(app.filesLoaded.length, 1);
    assert.equal(app.filesLoaded[0], 'r_pics.jsonl');
    assert.equal(app.currentUser, null);
    assert.match(window.document.getElementById('userBadge').textContent, /r\/pics/);
});

test('a partial fetch still loads the items received and flags the result', async () => {
    const { window, app } = await createApp();
    const items = makeItems(window);

    window.__stub = { items };
    window.eval(`
        ArcticApiClient.fetchUserSummary = async () => null;
        ArcticApiClient.fetchUserHistory = async (username, options, onProgress) => {
            if (options.onWarning) {
                options.onWarning({ type: 'comments', items: 40, error: new Error('timeout') });
            }
            if (onProgress) onProgress({
                posts: 3, comments: 40, total: 43,
                expectedPosts: 0, expectedComments: 0,
                requestsMade: 1, currentType: 'comments'
            });
            return window.__stub.items;
        };
    `);

    window.document.getElementById('usernameSearchInput').value = 'alice';
    click(window, window.document.getElementById('fetchUserBtn'));
    await flush();

    assert.equal(cards(window).length, 3);
    assert.match(window.document.getElementById('fileInfo').textContent, /partial/i);
    assert.match(window.document.getElementById('uploadStatus').textContent, /kept what was received/i);
});
