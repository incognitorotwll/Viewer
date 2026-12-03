import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const parserPath = fileURLToPath(new URL('../js/csvParser.js', import.meta.url));

// Minimal document stub: CSVParser only uses it to strip HTML.
const documentStub = {
    createElement() {
        return {
            _html: '',
            set innerHTML(value) {
                this._html = String(value);
            },
            get textContent() {
                return this._html.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&');
            }
        };
    }
};

function loadCSVParser() {
    const code = readFileSync(parserPath, 'utf8') + '\nreturn CSVParser;';
    // eslint-disable-next-line no-new-func
    return new Function('document', code)(documentStub);
}

const CSVParser = loadCSVParser();

const rawPost = {
    id: 'p1',
    name: 't3_p1',
    subreddit: 'news',
    title: 'Hello, world',
    selftext: 'A post body',
    author: 'alice',
    score: 42,
    created_utc: 1700000000,
    permalink: '/r/news/comments/p1/hello/',
    url: 'https://i.redd.it/example.png',
    is_self: false,
    num_comments: 7,
    upvote_ratio: 0.93
};

const rawComment = {
    id: 'c1',
    subreddit: 'news',
    body: 'A comment body',
    author: 'alice',
    score: 5,
    created_utc: 1700000100,
    link_id: 't3_p1'
};

test('parses JSON Lines into posts and comments', () => {
    const text = JSON.stringify(rawPost) + '\n' + JSON.stringify(rawComment) + '\n';
    const items = CSVParser.parse(text);

    assert.equal(items.length, 2);
    assert.equal(items[0].Type, 'Post');
    assert.equal(items[0].Subreddit, 'news');
    assert.equal(items[0].Score, '42');
    assert.equal(items[0]._ts, 1700000000);
    assert.equal(items[0]['Date & Time (UTC)'], '2023-11-14 22:13:20 UTC');

    assert.equal(items[1].Type, 'Comment');
    assert.equal(items[1].Content, 'A comment body');
    assert.equal(items[1]._ts, 1700000100);
});

test('parses a single JSON array', () => {
    const items = CSVParser.parse(JSON.stringify([rawPost, rawComment]));
    assert.equal(items.length, 2);
    assert.deepEqual(items.map(i => i.Type), ['Post', 'Comment']);
});

test('parses CSV with CRLF, quoted commas and escaped quotes', () => {
    const csv = [
        'Type,Date & Time (UTC),Subreddit,Title,Content,Score,ID,Author,URL',
        'Post,"2024-01-02 03:04:05 UTC",news,"Hello, world","He said ""hi""",10,p1,alice,',
        'Comment,"2024-01-03 00:00:00 UTC",news,,C1 body,-2,c1,alice,'
    ].join('\r\n');

    const items = CSVParser.parse(csv);
    assert.equal(items.length, 2);

    assert.equal(items[0].Type, 'Post');
    assert.equal(items[0].Title, 'Hello, world');
    assert.equal(items[0].Content, 'He said "hi"');
    assert.equal(items[0].Score, '10');
    assert.equal(items[0].Author, 'alice');
    assert.equal(items[0]._ts, Date.UTC(2024, 0, 2, 3, 4, 5) / 1000);

    assert.equal(items[1].Type, 'Comment');
    assert.equal(items[1].Content, 'C1 body');
    assert.equal(items[1].Score, '-2');
});

test('a normalized CSV export round-trips without losing type or fields', () => {
    const normalized = CSVParser.normalizeItem(rawPost);

    const header = ['Type', 'Date & Time (UTC)', 'Subreddit', 'Title', 'Content',
        'Media Links', 'Score', 'ID', 'Author', 'Permalink', 'URL', 'Domain',
        'Flair', 'IsSelf', 'IsVideo', 'IsGallery', 'NumComments', 'UpvoteRatio'];

    const escape = (value) => `"${String(value === undefined ? '' : value).replace(/"/g, '""')}"`;
    const row = header.map(h => escape(normalized[h])).join(',');

    const parsed = CSVParser.parse(header.join(',') + '\n' + row);
    assert.equal(parsed.length, 1);

    const item = parsed[0];
    assert.equal(item.Type, 'Post');
    assert.equal(item.Title, 'Hello, world');
    assert.equal(item.Content, 'A post body');
    assert.equal(item.Subreddit, 'news');
    assert.equal(item.Score, '42');
    assert.equal(item.Author, 'alice');
    assert.equal(item.URL, 'https://i.redd.it/example.png');
    assert.equal(item['Date & Time (UTC)'], normalized['Date & Time (UTC)']);
    assert.equal(item._ts, 1700000000);
    assert.deepEqual([...item._mediaUrls.images], ['https://i.redd.it/example.png']);
});

test('CSV rows from raw Reddit columns detect comments correctly', () => {
    const csv = 'id,subreddit,author,score,created_utc,body\n' +
        'c9,news,bob,1,1700000200,"line one"\n';
    const items = CSVParser.parse(csv);
    assert.equal(items.length, 1);
    assert.equal(items[0].Type, 'Comment');
    assert.equal(items[0].Content, 'line one');
});

test('multi-line quoted CSV values survive parsing', () => {
    const csv = 'id,subreddit,author,created_utc,body\n' +
        'c2,news,bob,1700000200,"first line\nsecond line"\n';
    const items = CSVParser.parse(csv);
    assert.equal(items.length, 1);
    assert.equal(items[0].Content, 'first line\nsecond line');
});

test('date handling tolerates missing or malformed values', () => {
    const items = CSVParser.parse('Type,Date & Time (UTC),Subreddit,Title,Content,Score,ID,Author\n' +
        'Post,,news,No date,body,0,x1,alice\n');
    assert.equal(items.length, 1);
    assert.equal(items[0]['Date & Time (UTC)'], 'Unknown');
    assert.equal(items[0]._ts, null);
});

test('missing optional fields become empty strings, not "undefined"', () => {
    const items = CSVParser.parse('Type,Subreddit,Title,Content,Score,ID,Author\n' +
        'Post,news,Only title,body,0,t1,alice\n');
    assert.equal(items.length, 1);
    assert.equal(items[0].ID, 't1');
    assert.equal(items[0].URL, '');
    assert.equal(items[0].Permalink, '');
    assert.equal(items[0].Domain, '');
    assert.equal(items[0].Flair, '');
});

test('input that is neither JSON nor CSV returns an empty array', () => {
    assert.deepEqual(CSVParser.parse(''), []);
    assert.deepEqual(CSVParser.parse('just one line'), []);
});
