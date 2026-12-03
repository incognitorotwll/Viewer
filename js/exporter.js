/**
 * Export helpers: produce the raw Arctic Shift JSONL plus a metadata-stripped,
 * human-readable text file from the currently loaded activity.
 *
 * The stripped file contains only:
 *   - date + time (UTC)
 *   - upvote count
 *   - the post/comment content
 * Posts come first, then comments; each section is newest-first.
 */
class ActivityExporter {
    /**
     * Epoch seconds for an item, falling back to its display date.
     */
    static timestampOf(item) {
        if (typeof item._ts === 'number') return item._ts;
        if (typeof CSVParser !== 'undefined' && CSVParser.toEpochSeconds) {
            return CSVParser.toEpochSeconds(item['Date & Time (UTC)']);
        }
        return null;
    }

    /**
     * `2026-02-11 18:14:30 UTC`
     */
    static formatTimestamp(epochSeconds) {
        if (epochSeconds === null || epochSeconds === undefined) return 'Unknown date';
        const date = new Date(epochSeconds * 1000);
        if (isNaN(date.getTime())) return 'Unknown date';
        const pad = (n) => String(n).padStart(2, '0');
        return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
            `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} UTC`;
    }

    static upvotesOf(item) {
        const value = parseInt(item.Score, 10);
        return Number.isFinite(value) ? value : 0;
    }

    /**
     * Post: title followed by the body (when present).
     * Comment: the body only.
     */
    static contentOf(item) {
        const type = item.Type || 'Comment';
        if (type === 'Comment') {
            return String(item.Content || '').trim();
        }
        const title = String(item.Title || '').trim();
        const body = String(item.Content || '').trim();
        if (title && body) return `${title}\n\n${body}`;
        return title || body;
    }

    /**
     * Newest first; unknown dates go last.
     */
    static sortNewestFirst(items) {
        const time = (item) => {
            const ts = this.timestampOf(item);
            return ts === null ? -Infinity : ts;
        };
        return [...items].sort((a, b) => time(b) - time(a));
    }

    static renderEntry(item) {
        const when = this.formatTimestamp(this.timestampOf(item));
        const score = this.upvotesOf(item);
        const label = Math.abs(score) === 1 ? 'upvote' : 'upvotes';
        const content = this.contentOf(item) || '(no content)';
        return `[${when}] ${score} ${label}\n${content}`;
    }

    static renderSection(title, items) {
        const bar = '='.repeat(20);
        const header = `${bar} ${title} (${items.length}) ${bar}`;
        if (items.length === 0) return `${header}\n\n(no ${title.toLowerCase()})`;
        return `${header}\n\n${items.map(item => this.renderEntry(item)).join('\n\n')}`;
    }

    /**
     * Full stripped text: POSTS section, then COMMENTS section.
     */
    static buildCleanText(items) {
        const posts = this.sortNewestFirst(items.filter(item => item.Type === 'Post'));
        const comments = this.sortNewestFirst(items.filter(item => item.Type !== 'Post'));
        return [
            this.renderSection('POSTS', posts),
            this.renderSection('COMMENTS', comments)
        ].join('\n\n\n');
    }

    /**
     * Raw export, one JSON object per line (the original Arctic Shift shape).
     */
    static buildRawJsonl(items) {
        const lines = items.map(item => JSON.stringify(item._raw || item));
        return lines.length ? lines.join('\n') + '\n' : '';
    }

    /**
     * Filenames for both exports, sharing one timestamp.
     */
    static filenames(user, stamp) {
        const safeUser = String(user || 'unknown').replace(/[^\w.-]+/g, '_');
        const suffix = stamp ? `_${stamp}` : '';
        return {
            raw: `reddit_${safeUser}${suffix}.jsonl`,
            clean: `reddit_${safeUser}${suffix}_clean.txt`
        };
    }
}
