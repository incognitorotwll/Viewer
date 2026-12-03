import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const js = (name) => fileURLToPath(new URL(`../js/${name}`, import.meta.url));

const documentStub = {
    createElement() {
        return {
            set innerHTML(value) { this._html = String(value); },
            get textContent() { return this._html ? this._html.replace(/<[^>]*>/g, '') : ''; }
        };
    }
};

const CSVParser = new Function('document', readFileSync(js('csvParser.js'), 'utf8') + '\nreturn CSVParser;')(documentStub);
const ActivityExporter = new Function('CSVParser',
    readFileSync(js('exporter.js'), 'utf8') + '\nreturn ActivityExporter;')(CSVParser);

const post = (id, title, body, utc, score) => CSVParser.normalizeItem({
    id, subreddit: 'news', title, selftext: body, author: 'alice', score, created_utc: utc
});
const comment = (id, body, utc, score) => CSVParser.normalizeItem({
    id, subreddit: 'news', body, author: 'alice', score, created_utc: utc, link_id: 't3_x'
});

const ITEMS = [
    post('p1', 'Older post', 'Old body', 1700000000, 10),
    post('p2', 'Newer post', 'New body', 1700100000, 42),
    comment('c1', 'Older comment', 1700050000, 3),
    comment('c2', 'Newer comment', 1700200000, -2)
];

test('clean export has a POSTS section before a COMMENTS section', () => {
    const text = ActivityExporter.buildCleanText(ITEMS);
    assert.ok(text.indexOf('POSTS (2)') !== -1);
    assert.ok(text.indexOf('COMMENTS (2)') !== -1);
    assert.ok(text.indexOf('POSTS (2)') < text.indexOf('COMMENTS (2)'));
});

test('posts are newest first and comments are newest first', () => {
    const text = ActivityExporter.buildCleanText(ITEMS);
    const postsPart = text.slice(text.indexOf('POSTS'), text.indexOf('COMMENTS'));
    assert.ok(postsPart.indexOf('Newer post') < postsPart.indexOf('Older post'));

    const commentsPart = text.slice(text.indexOf('COMMENTS'));
    assert.ok(commentsPart.indexOf('Newer comment') < commentsPart.indexOf('Older comment'));
});

test('entries contain only timestamp, upvotes and content', () => {
    const text = ActivityExporter.buildCleanText(ITEMS);
    assert.match(text, /\[2023-11-16 02:00:00 UTC\] 42 upvotes\nNewer post\n\nNew body/);
    assert.match(text, /\[2023-11-17 05:46:40 UTC\] -2 upvotes\nNewer comment/);

    // No author, subreddit, id, permalink or URL leakage
    assert.ok(!text.includes('alice'));
    assert.ok(!text.includes('r/news'));
    assert.ok(!text.includes('p1'));
});

test('a post body is appended under the title, a comment has only its body', () => {
    const postsPart = ActivityExporter.buildCleanText(ITEMS).split('COMMENTS')[0];
    assert.match(postsPart, /Newer post\n\nNew body/);

    const commentsPart = ActivityExporter.buildCleanText(ITEMS).split('COMMENTS')[1];
    assert.match(commentsPart, /Newer comment/);
    assert.ok(!commentsPart.includes('Newer post'));
});

test('empty sections are labelled', () => {
    const onlyComments = ITEMS.filter(i => i.Type === 'Comment');
    const text = ActivityExporter.buildCleanText(onlyComments);
    assert.match(text, /POSTS \(0\)/);
    assert.match(text, /\(no posts\)/);
});

test('a single upvote is not pluralized', () => {
    const one = CSVParser.normalizeItem({ id: 'u1', subreddit: 's', body: 'nice', author: 'a', score: 1, created_utc: 1700300000 });
    const text = ActivityExporter.buildCleanText([one]);
    assert.match(text, /\] 1 upvote\nnice/);
});

test('items without a usable date sort last and show "Unknown date"', () => {
    const broken = CSVParser.normalizeItem({ id: 'x', subreddit: 's', body: 'No date here', author: 'a' });
    const text = ActivityExporter.buildCleanText([broken, ...ITEMS]);
    const commentsPart = text.slice(text.indexOf('COMMENTS'));
    assert.ok(commentsPart.indexOf('Newer comment') < commentsPart.indexOf('No date here'));
    assert.match(commentsPart, /\[Unknown date\] 0 upvotes\nNo date here/);
});

test('raw JSONL keeps the original objects and round-trips', () => {
    const raw = ActivityExporter.buildRawJsonl(ITEMS);
    const lines = raw.trim().split('\n');
    assert.equal(lines.length, ITEMS.length);

    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.id, 'p1');
    assert.equal(parsed.title, 'Older post');
    assert.equal(parsed.author, 'alice');
});

test('filenames share the timestamp and sanitize the username', () => {
    const names = ActivityExporter.filenames('Some User/../x', 123);
    assert.equal(names.raw, 'reddit_Some_User_.._x_123.jsonl');
    assert.equal(names.clean, 'reddit_Some_User_.._x_123_clean.txt');
});
