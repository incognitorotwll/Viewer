import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const root = new URL('../js/', import.meta.url);
const read = (name) => readFileSync(fileURLToPath(new URL(name, root)), 'utf8');

const documentStub = {
    createElement() {
        return {
            set innerHTML(value) { this._html = String(value); },
            get textContent() { return String(this._html || '').replace(/<[^>]*>/g, ''); }
        };
    }
};

const CSVParser = new Function('document', read('csvParser.js') + '\nreturn CSVParser;')(documentStub);

function makeClient(fetchImpl) {
    const instantTimeout = (fn) => setImmediate(fn);
    return new Function('CSVParser', 'fetch', 'setTimeout',
        read('arcticApi.js') + '\nreturn ArcticApiClient;')(CSVParser, fetchImpl, instantTimeout);
}

function jsonResponse(body, status = 200, headers = {}) {
    const lower = Object.fromEntries(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
    );
    return {
        status,
        ok: status >= 200 && status < 300,
        headers: { get: (name) => lower[String(name).toLowerCase()] ?? null },
        json: async () => body,
        text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
    };
}

function post(id, createdUtc) {
    return {
        id,
        subreddit: 'news',
        title: `post ${id}`,
        selftext: '',
        author: 'alice',
        score: 1,
        created_utc: createdUtc
    };
}

test('fetchUserSummary normalizes the users/search payload', async () => {
    let requested = null;
    const client = makeClient(async (url) => {
        requested = new URL(url);
        return jsonResponse({
            data: [{
                author: 'spez',
                id: '1w72',
                _meta: {
                    earliest_post_at: 1119552314,
                    earliest_comment_at: 1134392748,
                    last_post_at: 1751475161,
                    last_comment_at: 1729645028,
                    num_posts: 549,
                    num_comments: 2568
                }
            }]
        });
    });

    const summary = await client.fetchUserSummary('u/spez');

    assert.equal(requested.pathname, '/api/users/search');
    assert.equal(requested.searchParams.get('author'), 'spez');
    assert.equal(summary.author, 'spez');
    assert.equal(summary.numPosts, 549);
    assert.equal(summary.numComments, 2568);
    assert.equal(summary.firstActivity, 1119552314);
    assert.equal(summary.lastActivity, 1751475161);
});

test('fetchUserHistory sends the date range and paginates with an exclusive cursor', async () => {
    const urls = [];
    const pages = [
        Array.from({ length: 100 }, (_, i) => post(`p${i}`, 1000 + i)),
        Array.from({ length: 3 }, (_, i) => post(`q${i}`, 1200 + i))
    ];

    const client = makeClient(async (url) => {
        urls.push(new URL(url));
        // Only the posts endpoint is paginated in this test.
        if (new URL(url).pathname.endsWith('/comments/search')) {
            return jsonResponse({ data: [] });
        }
        return jsonResponse({ data: pages.shift() });
    });
    client.DELAY_MS = 0;

    const progress = [];
    const items = await client.fetchUserHistory('u/alice', {
        after: 900,
        before: 5000,
        expectedPosts: 103,
        expectedComments: 0
    }, (p) => progress.push(p));

    assert.equal(items.length, 103);

    const postCalls = urls.filter(u => u.pathname === '/api/posts/search');
    assert.equal(postCalls.length, 2);

    for (const url of postCalls) {
        assert.equal(url.searchParams.get('author'), 'alice');
        assert.equal(url.searchParams.get('limit'), '100');
        assert.equal(url.searchParams.get('sort'), 'asc');
        assert.equal(url.searchParams.get('before'), '5000');
    }
    assert.equal(postCalls[0].searchParams.get('after'), '900');
    assert.equal(postCalls[1].searchParams.get('after'), '1099');

    assert.ok(progress.some(p => p.currentType === 'posts' && p.posts === 103));
    assert.ok(progress.some(p => p.expectedTotal === 103));
    assert.ok(progress.some(p => p.currentType === 'posts' && p.requestsMade === 2));
});

test('fetchUserHistory drops duplicate ids across pages', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => post(`p${i}`, 1000 + i));
    const page2 = [post('p99', 1099), post('p100', 1100), post('p101', 1101)];

    const pages = [page1, page2];
    let pageIndex = 0;
    const client = makeClient(async () => jsonResponse({ data: pages[pageIndex++] || [] }));
    client.DELAY_MS = 0;

    const items = await client.fetchUserHistory('alice', {});
    assert.equal(items.length, 102);
    assert.equal(new Set(items.map(i => i.ID)).size, 102);
});

test('a 422 query timeout is retried and then succeeds', async () => {
    let calls = 0;
    const client = makeClient(async () => {
        calls++;
        if (calls === 1) {
            return jsonResponse({ data: null, error: 'Timeout. Maybe slow down a bit' }, 422);
        }
        return jsonResponse({ data: [post('x1', 2000)] });
    });

    // calls: posts 422 -> posts retry -> comments
    const items = await client.fetchUserHistory('alice', {});
    assert.equal(calls, 3);
    assert.equal(items.length, 2);
});

test('a non-retryable API error surfaces immediately', async () => {
    let calls = 0;
    const client = makeClient(async () => {
        calls++;
        return jsonResponse({ error: 'bad request' }, 400);
    });

    await assert.rejects(
        () => client.fetchUserHistory('alice', {}),
        /Arctic Shift API error: 400/
    );
    // Posts and comments are attempted independently; both fail, nothing loaded.
    assert.equal(calls, 2);
});

test('a timeout mid-pagination keeps the pages already fetched', async () => {
    let postCalls = 0;
    const warnings = [];
    const client = makeClient(async (url) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/comments/search')) return jsonResponse({ data: [] });
        postCalls++;
        if (postCalls === 1) {
            return jsonResponse({ data: Array.from({ length: 100 }, (_, i) => post(`p${i}`, 1000 + i)) });
        }
        return jsonResponse({ error: 'Timeout. Maybe slow down a bit' }, 422);
    });
    client.DELAY_MS = 0;

    const items = await client.fetchUserHistory('alice', {
        onWarning: (warning) => warnings.push(warning)
    });

    assert.equal(items.length, 100);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].type, 'posts');
    assert.equal(warnings[0].items, 100);
});

test('a failed type does not discard the other type', async () => {
    const warnings = [];
    const client = makeClient(async (url) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/posts/search')) {
            return jsonResponse({ error: 'Timeout. Maybe slow down a bit' }, 422);
        }
        return jsonResponse({ data: [{ id: 'c1', subreddit: 'news', body: 'still here', author: 'alice', created_utc: 5000 }] });
    });
    client.DELAY_MS = 0;

    const items = await client.fetchUserHistory('alice', {
        onWarning: (warning) => warnings.push(warning)
    });

    assert.equal(items.length, 1);
    assert.equal(items[0].Content, 'still here');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].type, 'posts');
    assert.equal(warnings[0].items, 0);
});

test('total failure throws instead of reporting no activity', async () => {
    const client = makeClient(async () => jsonResponse({ error: 'Timeout. Maybe slow down a bit' }, 422));
    client.DELAY_MS = 0;

    await assert.rejects(
        () => client.fetchUserHistory('alice', {}),
        /timed out/i
    );
});

test('a user with no activity returns an empty list', async () => {
    const client = makeClient(async () => jsonResponse({ data: [] }));
    const items = await client.fetchUserHistory('nobody', {});
    assert.deepEqual(items, []);
});

test('countActivityInRange sums aggregate buckets', async () => {
    const urls = [];
    const client = makeClient(async (url) => {
        urls.push(new URL(url));
        if (new URL(url).pathname.includes('/posts/')) {
            return jsonResponse({ data: [{ count: '120' }, { count: '80' }] });
        }
        return jsonResponse({ data: [{ count: '30' }] });
    });
    client._sleep = async () => {};

    const counts = await client.countActivityInRange('alice', { after: 100, before: 200 });

    assert.deepEqual(counts, { posts: 200, comments: 30 });
    assert.equal(urls.length, 2);
    assert.equal(urls[0].searchParams.get('aggregate'), 'created_utc');
    assert.equal(urls[0].searchParams.get('frequency'), 'year');
    assert.equal(urls[0].searchParams.get('author'), 'alice');
    assert.equal(urls[0].searchParams.get('after'), '100');
    assert.equal(urls[0].searchParams.get('before'), '200');
});

test('countActivityInRange returns null when the aggregate fails', async () => {
    const client = makeClient(async () => jsonResponse({ error: 'Timeout. Maybe slow down a bit' }, 422));
    client._sleep = async () => {};

    assert.equal(await client.countActivityInRange('alice', {}), null);
});

test('an underreported estimate never truncates the download', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => post(`p${i}`, 1000 + i));
    const page2 = [post('p100', 1100), post('p101', 1101), post('p102', 1102)];
    const pages = [page1, page2];
    let index = 0;

    const client = makeClient(async (url) => {
        if (new URL(url).pathname.endsWith('/comments/search')) return jsonResponse({ data: [] });
        return jsonResponse({ data: pages[index++] || [] });
    });
    client.DELAY_MS = 0;

    const items = await client.fetchUserHistory('alice', { expectedPosts: 5, expectedComments: 0 });
    assert.equal(items.length, 103);
});
