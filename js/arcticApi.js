/**
 * Arctic Shift API client with pagination and optional date-range filtering.
 * Fetches posts and comments for a username.
 *
 * API reference: https://github.com/ArthurHeitmann/arctic_shift/tree/master/api
 * `after` / `before` accept epoch seconds, ISO dates, or relative offsets.
 */
class ArcticApiClient {
    static BASE_URL = 'https://arctic-shift.photon-reddit.com/api';
    static DELAY_MS = 600; // Delay between paginated requests
    static PAGE_LIMIT = 100;
    static MAX_PAGES = 500;

    /**
     * Normalize a username (strip whitespace and the optional u/ prefix).
     */
    static cleanUsername(username) {
        return String(username || '').trim().replace(/^u\//i, '').trim();
    }

    /**
     * Look up a user's aggregate activity metadata.
     * This is a single cheap request (no post/comment bodies) and is used to
     * discover the range of an account's activity before downloading it.
     *
     * @param {string} username
     * @returns {Promise<null|{author, id, numPosts, numComments, earliestPostAt,
     *   earliestCommentAt, lastPostAt, lastCommentAt, firstActivity, lastActivity}>}
     */
    static async fetchUserSummary(username) {
        const cleanUser = this.cleanUsername(username);
        if (!cleanUser) throw new Error('Username is required');

        const params = new URLSearchParams({ author: cleanUser, limit: 1 });
        const response = await this._requestWithRetry(`${this.BASE_URL}/users/search?${params}`);
        const row = ((response && response.data) || [])[0];
        if (!row) return null;

        const meta = row._meta || {};
        const earliest = [meta.earliest_post_at, meta.earliest_comment_at]
            .filter(v => typeof v === 'number' && v > 0);
        const latest = [meta.last_post_at, meta.last_comment_at]
            .filter(v => typeof v === 'number' && v > 0);

        return {
            author: row.author || cleanUser,
            id: row.id || null,
            numPosts: Number(meta.num_posts) || 0,
            numComments: Number(meta.num_comments) || 0,
            earliestPostAt: meta.earliest_post_at || null,
            earliestCommentAt: meta.earliest_comment_at || null,
            lastPostAt: meta.last_post_at || null,
            lastCommentAt: meta.last_comment_at || null,
            firstActivity: earliest.length ? Math.min(...earliest) : null,
            lastActivity: latest.length ? Math.max(...latest) : null,
            meta
        };
    }

    /**
     * Fetch all posts and comments for a user, optionally within a date range.
     *
     * @param {string} username - Reddit username (with or without u/)
     * @param {object|function} [options] - { after, before, expectedPosts, expectedComments }
     *   after/before are epoch seconds / ISO date strings. Both are optional.
     * @param {function} [onProgress] - Callback with
     *   { posts, comments, total, expectedTotal, currentType }
     * @returns {Promise<Array>} Normalized items
     */
    static async fetchUserHistory(username, options = {}, onProgress) {
        // Backwards compatibility: fetchUserHistory(name, onProgress)
        if (typeof options === 'function') {
            onProgress = options;
            options = {};
        }

        const cleanUser = this.cleanUsername(username);
        if (!cleanUser) throw new Error('Username is required');

        const range = {
            after: options.after ?? null,
            before: options.before ?? null
        };
        const expectedPosts = Number(options.expectedPosts) || 0;
        const expectedComments = Number(options.expectedComments) || 0;

        const allItems = [];
        let postCount = 0;
        let commentCount = 0;
        let postRequests = 0;
        let commentRequests = 0;
        const warnings = [];

        const report = (currentType) => {
            if (!onProgress) return;
            onProgress({
                posts: postCount,
                comments: commentCount,
                total: postCount + commentCount,
                expectedPosts,
                expectedComments,
                expectedTotal: expectedPosts + expectedComments,
                requestsMade: postRequests + commentRequests,
                postRequests,
                commentRequests,
                currentType
            });
        };

        const notifyWarning = (warning) => {
            warnings.push(warning);
            if (typeof options.onWarning === 'function') {
                try { options.onWarning(warning); } catch (e) { /* listener errors are not fatal */ }
            }
        };

        // Each type is fetched independently: a timeout in one must not discard
        // the other, and pages already received must survive.
        let posts = [];
        report('posts');
        try {
            posts = await this._paginatedFetch('posts', cleanUser, range, (count, requests) => {
                postCount = count;
                postRequests = requests;
                report('posts');
            }, notifyWarning);
        } catch (err) {
            notifyWarning({ type: 'posts', items: 0, error: err });
        }
        allItems.push(...posts.map(p => CSVParser.normalizeItem(p)));

        // Small pause before switching endpoints, especially after a timeout.
        await this._sleep(300);

        let comments = [];
        report('comments');
        try {
            comments = await this._paginatedFetch('comments', cleanUser, range, (count, requests) => {
                commentCount = count;
                commentRequests = requests;
                report('comments');
            }, notifyWarning);
        } catch (err) {
            notifyWarning({ type: 'comments', items: 0, error: err });
        }
        allItems.push(...comments.map(c => CSVParser.normalizeItem(c)));

        // Nothing at all came back and something failed: surface the error so the
        // UI does not report "no activity" for what was really a timeout.
        if (allItems.length === 0 && warnings.length > 0) {
            throw warnings[0].error;
        }

        return allItems;
    }

    /**
     * Best-effort count of items inside a date range, used only to display
     * request progress. Counts are estimates: they must never bound, trim or
     * stop the actual download.
     *
     * @returns {Promise<null|{posts: number, comments: number}>} null on failure
     */
    static async countActivityInRange(username, range = {}) {
        const cleanUser = this.cleanUsername(username);
        if (!cleanUser) return null;

        const countType = async (type) => {
            const params = new URLSearchParams({
                aggregate: 'created_utc',
                frequency: 'year',
                author: cleanUser
            });
            if (range.after) params.set('after', range.after);
            if (range.before) params.set('before', range.before);

            const response = await this._requestWithRetry(
                `${this.BASE_URL}/${type}/search/aggregate?${params}`, 2);
            const buckets = (response && response.data) || [];
            return buckets.reduce((sum, bucket) => sum + (parseInt(bucket.count, 10) || 0), 0);
        };

        try {
            const posts = await countType('posts');
            await this._sleep(300);
            const comments = await countType('comments');
            return { posts, comments };
        } catch (err) {
            // Aggregates time out on large accounts; the bar just stays approximate.
            console.warn('Range count unavailable:', err.message);
            return null;
        }
    }

    /**
     * Paginate through a search endpoint using created_utc as an exclusive cursor.
     * Duplicate ids are dropped defensively.
     */
    static async _paginatedFetch(type, author, range = {}, onProgress, onWarning) {
        const endpoint = `${this.BASE_URL}/${type}/search`;
        const allResults = [];
        const seenIds = new Set();
        let after = range.after;
        let lastCursor = null;
        let page = 0;
        let requestsMade = 0;

        while (page < this.MAX_PAGES) {
            const params = new URLSearchParams({
                author: author,
                limit: this.PAGE_LIMIT,
                sort: 'asc' // oldest first for stable pagination
            });
            if (after !== null && after !== undefined && after !== '') params.set('after', after);
            if (range.before) params.set('before', range.before);

            const url = `${endpoint}?${params}`;
            let response;
            try {
                response = await this._requestWithRetry(url);
            } catch (err) {
                // Keep whatever this type already returned; only a failure on
                // the very first page is fatal for this type.
                if (allResults.length === 0) throw err;
                onWarning?.({
                    type,
                    items: allResults.length,
                    error: err,
                    message: `${type} stopped after ${allResults.length} items`
                });
                break;
            }
            requestsMade++;
            const data = response.data || [];

            if (data.length === 0) break;

            for (const item of data) {
                const key = item.id || item.name;
                if (key && seenIds.has(key)) continue;
                if (key) seenIds.add(key);
                allResults.push(item);
            }
            onProgress?.(allResults.length, requestsMade);

            // A short page means we've reached the end (or the before bound).
            if (data.length < this.PAGE_LIMIT) break;

            const lastItem = data[data.length - 1];
            const lastCreated = lastItem.created_utc || lastItem.created;
            if (!lastCreated) break;

            // Safety: never loop on a cursor that doesn't advance.
            if (String(lastCreated) === String(lastCursor)) break;
            lastCursor = lastCreated;

            // `after` is exclusive, so this advances past the last seen item.
            after = lastCreated;
            page++;

            // Delay between requests to be respectful
            await this._sleep(this.DELAY_MS);
        }

        return allResults;
    }

    /**
     * Request with retry on rate limit (429), query timeouts (422) and network errors.
     */
    static async _requestWithRetry(url, maxRetries = 3) {
        let lastError = null;

        for (let attempt = 0; attempt < maxRetries; attempt++) {
            try {
                const response = await fetch(url, {
                    headers: { 'Accept': 'application/json' }
                });

                if (response.status === 429) {
                    lastError = new Error(
                        'Arctic Shift is rate limiting requests. Please wait a moment and try again.'
                    );
                    if (attempt < maxRetries - 1) {
                        await this._sleep(this._rateLimitWaitMs(response));
                    }
                    continue;
                }

                if (!response.ok) {
                    const body = await this._readBody(response);
                    const error = new Error(this._friendlyError(response.status, body));
                    error.status = response.status;

                    // Only timeouts (422) and server errors are worth retrying.
                    const retryable = response.status === 422 || response.status >= 500;
                    if (!retryable) throw error;

                    lastError = error;
                    if (attempt < maxRetries - 1) {
                        await this._sleep(2000 * (attempt + 1));
                    }
                    continue;
                }

                return await response.json();
            } catch (err) {
                if (err && err.status) throw err; // non-retryable HTTP error
                lastError = err;
                if (attempt < maxRetries - 1) {
                    await this._sleep(2000 * (attempt + 1)); // Linear backoff
                }
            }
        }

        throw lastError || new Error('Arctic Shift API request failed');
    }

    static async _readBody(response) {
        try {
            const text = await response.text();
            try {
                const parsed = JSON.parse(text);
                return parsed && (parsed.error || parsed.message) ? String(parsed.error || parsed.message) : text;
            } catch (e) {
                return text;
            }
        } catch (e) {
            return '';
        }
    }

    static _friendlyError(status, body) {
        const detail = String(body || '').trim();
        const timedOut = status === 422 || /timeout|timed out/i.test(detail);

        if (timedOut) {
            return 'Arctic Shift timed out. Try a narrower date range, then fetch again.';
        }
        if (status === 404) {
            return 'Arctic Shift could not find that user.';
        }
        if (status >= 500) {
            return 'Arctic Shift is having trouble right now. Please try again shortly.';
        }
        return `Arctic Shift API error: ${status}${detail ? ` — ${detail}` : ''}`;
    }

    static _rateLimitWaitMs(response) {
        const resetAt = response.headers.get('X-RateLimit-Reset-At');
        if (resetAt) {
            const waitMs = parseInt(resetAt, 10) * 1000 - Date.now();
            return Math.max(waitMs + 250, 1000);
        }
        const resetIn = response.headers.get('X-RateLimit-Reset');
        if (resetIn) {
            return Math.max((parseInt(resetIn, 10) || 5) * 1000, 1000);
        }
        return 5000;
    }

    static _sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}
