/**
 * Arctic Shift Parser - Handles JSON Lines format from Reddit exports,
 * single JSON arrays, and CSV files (both raw Reddit columns and this
 * viewer's own normalized export columns).
 */
class CSVParser {
    /**
     * Check if text is in JSON Lines format
     */
    static isJSONL(text) {
        if (!text) return false;
        const lines = text.split('\n').filter(line => line.trim() !== '');
        if (lines.length === 0) return false;

        // Check first few lines for valid JSON
        const checkLines = Math.min(lines.length, 5);
        let validCount = 0;

        for (let i = 0; i < checkLines; i++) {
            try {
                JSON.parse(lines[i]);
                validCount++;
            } catch (e) {
                // Not valid JSON
            }
        }

        // If more than 50% of lines are valid JSON, it's likely JSONL
        return validCount / checkLines > 0.5;
    }

    /**
     * Parse Arctic Shift data (JSON Lines, JSON array, or CSV)
     */
    static parse(text, options = {}) {
        if (typeof text !== 'string') return [];
        const cleaned = text.replace(/^\uFEFF/, '');

        // First, check if it's JSONL format
        if (this.isJSONL(cleaned)) {
            const lines = cleaned.split('\n').filter(line => line.trim() !== '');
            const results = [];

            for (const line of lines) {
                try {
                    const obj = JSON.parse(line);
                    if (this.isRedditItem(obj)) {
                        results.push(this.normalizeItem(obj));
                    }
                } catch (e) {
                    // Skip invalid JSON lines
                }
            }

            if (results.length > 0) {
                return results;
            }
        }

        // Try parsing as single JSON array
        try {
            const jsonData = JSON.parse(cleaned);
            if (Array.isArray(jsonData)) {
                const results = [];
                for (const obj of jsonData) {
                    if (this.isRedditItem(obj)) {
                        results.push(this.normalizeItem(obj));
                    }
                }
                if (results.length > 0) {
                    return results;
                }
            }
        } catch (e) {
            // Not a single JSON array
        }

        // Fallback: try CSV parsing
        return this.parseCSV(cleaned);
    }

    /**
     * Check if object is a Reddit post or comment.
     * Accepts both raw Reddit/Arctic Shift objects and already-normalized
     * export objects (Title Case columns such as "Date & Time (UTC)").
     */
    static isRedditItem(obj) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;

        // Already normalized by this app
        if (obj.Type === 'Post' || obj.Type === 'Comment') return true;

        // Check for common Reddit fields
        const hasRedditFields = !!obj.id &&
            (obj.subreddit || obj.subreddit_id) &&
            (obj.title !== undefined || obj.selftext !== undefined || obj.body !== undefined);

        // Check for Arctic Shift meta
        const hasArcticMeta = !!obj._meta && (obj._meta.retrieved_2nd_on !== undefined);

        return hasRedditFields || hasArcticMeta;
    }

    /**
     * Normalize Reddit item to standard format.
     * Supports raw Reddit keys (snake_case), Arctic Shift rows, and the
     * viewer's own exported columns.
     */
    static normalizeItem(item) {
        const type = this.detectType(item);

        const createdRaw = this.firstDefined(item.created_utc, item.created);
        const displayDate = this.firstDefined(item['Date & Time (UTC)']);
        const timestamp = this.toEpochSeconds(this.firstDefined(createdRaw, displayDate));

        const normalized = {
            Type: type,
            'Date & Time (UTC)': displayDate !== undefined
                ? String(displayDate)
                : this.formatDate(timestamp),
            Subreddit: this.cleanSubreddit(
                this.firstDefined(item.subreddit, item.subreddit_name_prefixed, item.Subreddit)
            ),
            Title: this.extractTitle(item),
            Content: this.extractContent(item),
            'Media Links': this.extractMediaLinks(item),
            Score: String(this.firstDefined(item.score, item.ups, item.Score, 0)),
            ID: String(this.firstDefined(item.id, item.name, item.ID) ?? ''),
            // Additional Reddit-specific fields
            Author: String(this.firstDefined(item.author, item.Author) ?? ''),
            Permalink: String(this.firstDefined(item.permalink, item.Permalink) ?? ''),
            URL: String(this.firstDefined(item.url, item.url_overridden_by_dest, item.URL) ?? ''),
            Domain: String(this.firstDefined(item.domain, item.Domain) ?? ''),
            Flair: this.extractFlair(item),
            IsSelf: this.toBoolean(this.firstDefined(item.is_self, item.IsSelf, false)),
            IsVideo: this.toBoolean(this.firstDefined(item.is_video, item.IsVideo, false)),
            IsGallery: this.toBoolean(this.firstDefined(item.gallery_data ? true : undefined, item.IsGallery, false)),
            NumComments: Number(this.firstDefined(item.num_comments, item.NumComments, 0)) || 0,
            UpvoteRatio: Number(this.firstDefined(item.upvote_ratio, item.UpvoteRatio, 0)) || 0,
            // Numeric timestamp used for reliable date sorting
            _ts: timestamp,
            // Raw data for debugging
            _raw: item
        };

        // Extract media from various sources
        normalized._mediaUrls = this.extractAllMedia(item);

        return normalized;
    }

    /**
     * Return the first value that is neither undefined, null nor an empty string.
     */
    static firstDefined(...values) {
        for (const value of values) {
            if (value !== undefined && value !== null && value !== '') return value;
        }
        return undefined;
    }

    /**
     * Coerce Reddit/CSV boolean-ish values to a real boolean.
     */
    static toBoolean(value) {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'number') return value !== 0;
        if (typeof value === 'string') {
            const v = value.trim().toLowerCase();
            return v === 'true' || v === '1' || v === 'yes' || v === 'y';
        }
        return false;
    }

    /**
     * Convert epoch seconds/milliseconds or a date string to epoch seconds.
     * Returns null when the value cannot be interpreted.
     */
    static toEpochSeconds(value) {
        if (value === undefined || value === null || value === '') return null;

        if (value instanceof Date) {
            const ms = value.getTime();
            return isNaN(ms) ? null : Math.floor(ms / 1000);
        }

        if (typeof value === 'number') {
            if (!isFinite(value)) return null;
            return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
        }

        const str = String(value).trim();
        if (/^\d+(\.\d+)?$/.test(str)) {
            const num = Number(str);
            return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
        }

        // "2024-01-01 12:00:00 UTC" (produced by formatDate)
        const normalized = str.replace(/\s*UTC$/i, '').replace(' ', 'T') + 'Z';
        const ms = Date.parse(normalized);
        if (!isNaN(ms)) return Math.floor(ms / 1000);

        const fallback = Date.parse(str);
        return isNaN(fallback) ? null : Math.floor(fallback / 1000);
    }

    /**
     * Detect if item is a Post or Comment
     */
    static detectType(item) {
        // Explicit type column (normalized exports)
        const explicit = item.Type !== undefined ? item.Type : item.type;
        if (typeof explicit === 'string') {
            const value = explicit.trim().toLowerCase();
            if (value === 'post') return 'Post';
            if (value === 'comment') return 'Comment';
        }

        // Raw Reddit/Arctic Shift data
        if (item.body !== undefined || item.body_html !== undefined) {
            return 'Comment';
        }
        if (item.selftext !== undefined || item.title !== undefined || item.url !== undefined) {
            return 'Post';
        }
        return 'Post';
    }

    /**
     * Format Unix timestamp to readable date
     */
    static formatDate(timestamp) {
        if (timestamp === undefined || timestamp === null || timestamp === '') return 'Unknown';
        const seconds = this.toEpochSeconds(timestamp);
        if (seconds === null) return 'Unknown';
        const date = new Date(seconds * 1000);
        if (isNaN(date.getTime())) return 'Unknown';
        return date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    }

    /**
     * Clean subreddit name (remove r/ prefix)
     */
    static cleanSubreddit(subreddit) {
        if (!subreddit) return 'unknown';
        return String(subreddit).replace(/^r\//i, '');
    }

    /**
     * Extract title from item
     */
    static extractTitle(item) {
        // For posts
        if (item.title) return String(item.title);
        if (item.Title) return String(item.Title);
        // For comments, use a truncated version of body
        const body = this.firstDefined(item.body, item.Content);
        if (body) {
            const text = String(body);
            if (text.length > 60) {
                return text.substring(0, 60) + '...';
            }
            return text;
        }
        return '';
    }

    /**
     * Extract content from item
     */
    static extractContent(item) {
        // For posts (raw) or normalized exports
        const selftext = this.firstDefined(item.selftext, item.Content);
        if (selftext && selftext !== '[removed]' && selftext !== '[deleted]') {
            return String(selftext);
        }
        // For comments
        if (item.body && item.body !== '[removed]' && item.body !== '[deleted]') {
            return String(item.body);
        }
        // Fallback to HTML
        if (item.selftext_html || item.body_html) {
            const html = item.selftext_html || item.body_html;
            return this.stripHtml(html);
        }
        return '';
    }

    /**
     * Extract flair text
     */
    static extractFlair(item) {
        const flair = this.firstDefined(item.link_flair_text, item.author_flair_text, item.Flair);
        return flair === undefined ? '' : String(flair);
    }

    /**
     * Extract media links from item (space separated, as displayed/stored)
     */
    static extractMediaLinks(item) {
        const links = [];
        const push = (url) => {
            if (!url) return;
            const str = String(url).trim();
            if (str && str !== 'self' && str !== 'default' && str !== 'nsfw' && str !== 'spoiler') {
                links.push(str);
            }
        };

        // Direct URL
        push(item.url);
        push(item.url_overridden_by_dest);
        push(item.URL);

        // Gallery images
        if (item.gallery_data && item.media_metadata) {
            for (const media of Object.values(item.media_metadata)) {
                if (media && media.s && media.s.u) {
                    links.push(this.unescapeHtml(media.s.u));
                }
            }
        }

        // Preview images
        if (item.preview && Array.isArray(item.preview.images)) {
            for (const image of item.preview.images) {
                if (image && image.source && image.source.url) {
                    links.push(this.unescapeHtml(image.source.url));
                }
            }
        }

        // Media embed
        if (item.media && item.media.reddit_video && item.media.reddit_video.fallback_url) {
            links.push(this.unescapeHtml(item.media.reddit_video.fallback_url));
        }

        // Media links field (if present, e.g. from a previous CSV export)
        if (item['Media Links']) {
            const urls = String(item['Media Links']).match(/https?:\/\/[^\s,"']+/g);
            if (urls) links.push(...urls);
        }

        // Thumbnail
        if (item.thumbnail && String(item.thumbnail).startsWith('http')) {
            push(item.thumbnail);
        }

        return links.join(' ');
    }

    /**
     * Extract ALL media including external links
     */
    static extractAllMedia(item) {
        const media = {
            images: [],
            videos: [],
            externalLinks: [],
            gallery: [],
            redditMedia: []
        };

        // Helper to add URL
        const addUrl = (url) => {
            if (!url) return;
            const value = String(url).trim();
            if (!value || value === 'self' || value === 'default' ||
                value === 'nsfw' || value === 'spoiler' || !/^https?:\/\//i.test(value)) {
                return;
            }
            if (this.isImageUrl(value)) {
                media.images.push(value);
            } else if (this.isVideoUrl(value)) {
                media.videos.push(value);
            } else if (value.includes('reddit.com') || value.includes('redd.it')) {
                media.redditMedia.push(value);
            } else {
                media.externalLinks.push(value);
            }
        };

        // Check various fields
        addUrl(item.url);
        addUrl(item.url_overridden_by_dest);
        addUrl(item.URL);

        // Gallery
        if (item.gallery_data && item.media_metadata) {
            for (const mediaObj of Object.values(item.media_metadata)) {
                if (mediaObj && mediaObj.s && mediaObj.s.u) {
                    media.gallery.push(this.unescapeHtml(mediaObj.s.u));
                }
            }
        }

        // Preview images
        if (item.preview && Array.isArray(item.preview.images)) {
            for (const image of item.preview.images) {
                if (image && image.source && image.source.url) {
                    media.images.push(this.unescapeHtml(image.source.url));
                }
            }
        }

        // Video
        if (item.media && item.media.reddit_video && item.media.reddit_video.fallback_url) {
            media.videos.push(this.unescapeHtml(item.media.reddit_video.fallback_url));
        }

        // Video from v.redd.it
        if (item.url && String(item.url).includes('v.redd.it')) {
            media.videos.push(item.url);
        }

        // Thumbnail
        if (item.thumbnail && String(item.thumbnail).startsWith('http')) {
            media.images.push(item.thumbnail);
        }

        // Media links column (CSV round-trip)
        if (item['Media Links']) {
            const urls = String(item['Media Links']).match(/https?:\/\/[^\s,"']+/g) || [];
            for (const url of urls) addUrl(url);
        }

        // The same URL can arrive through several fields; keep each once.
        for (const key of Object.keys(media)) {
            media[key] = [...new Set(media[key])];
        }

        return media;
    }

    /**
     * Decode the HTML entities Reddit leaves in media URLs (&amp;).
     */
    static unescapeHtml(value) {
        return String(value)
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#0*39;/g, "'");
    }

    /**
     * Check if URL is an image
     */
    static isImageUrl(url) {
        if (!url) return false;
        const imageExtensions = /\.(jpg|jpeg|png|gif|webp|bmp|svg|avif|ico)(\?.*)?$/i;
        return imageExtensions.test(url) ||
               url.includes('i.redd.it') ||
               url.includes('i.imgur.com') ||
               url.includes('preview.redd.it');
    }

    /**
     * Check if URL is a video
     */
    static isVideoUrl(url) {
        if (!url) return false;
        const videoExtensions = /\.(mp4|webm|mov|avi)(\?.*)?$/i;
        return videoExtensions.test(url) ||
               url.includes('v.redd.it') ||
               url.includes('youtube.com') ||
               url.includes('youtu.be');
    }

    /**
     * Strip HTML tags
     */
    static stripHtml(html) {
        if (!html) return '';
        const div = document.createElement('div');
        div.innerHTML = html;
        return div.textContent || div.innerText || '';
    }

    /**
     * Parse CSV format (fallback for older exports)
     */
    static parseCSV(text) {
        if (!text) return [];

        // Normalize line endings and drop the BOM
        const normalized = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

        // Split into rows, honoring quoted newlines
        const rows = [];
        let current = '';
        let inQuotes = false;

        for (let i = 0; i < normalized.length; i++) {
            const char = normalized[i];
            if (char === '"') {
                inQuotes = !inQuotes;
                current += char;
            } else if (char === '\n' && !inQuotes) {
                rows.push(current);
                current = '';
            } else {
                current += char;
            }
        }
        if (current !== '') rows.push(current);

        // Drop trailing empty rows
        while (rows.length > 0 && rows[rows.length - 1].trim() === '') {
            rows.pop();
        }
        if (rows.length < 2) return [];

        // Parse headers (supports quoted headers containing commas)
        const headers = this.parseCSVRow(rows[0]).map(h => h.trim());
        if (headers.length === 0 || (headers.length === 1 && headers[0] === '')) return [];

        const result = [];

        for (let i = 1; i < rows.length; i++) {
            if (rows[i].trim() === '') continue;

            const values = this.parseCSVRow(rows[i]);
            if (values.length === 0) continue;

            const obj = {};
            headers.forEach((h, idx) => {
                if (!h) return;
                obj[h] = values[idx] !== undefined ? values[idx] : '';
            });
            result.push(this.normalizeItem(obj));
        }

        return result;
    }

    /**
     * Parse CSV row handling quotes, escaped quotes ("") and commas.
     */
    static parseCSVRow(row) {
        const values = [];
        let current = '';
        let inQuotes = false;

        for (let i = 0; i < row.length; i++) {
            const char = row[i];

            if (char === '"') {
                if (inQuotes && row[i + 1] === '"') {
                    // Escaped quote inside a quoted field
                    current += '"';
                    i++;
                } else {
                    inQuotes = !inQuotes;
                }
            } else if (char === ',' && !inQuotes) {
                values.push(current.trim());
                current = '';
            } else {
                current += char;
            }
        }

        values.push(current.trim());
        return values;
    }
}
