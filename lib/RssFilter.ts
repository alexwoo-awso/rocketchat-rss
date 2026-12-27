import { RssFeedItem, RssFilterConfig } from './types';

export const FILTER_LISTS = ['include', 'require', 'exclude'] as const;
export type RssFilterList = typeof FILTER_LISTS[number];

/** Splits a comma/newline separated keyword list, dropping blanks and case-insensitive duplicates. */
export function parseKeywords(input: unknown): Array<string> {
    const seen = new Set<string>();

    return String(input ?? '')
        .split(/[,\n]/)
        .map((keyword) => keyword.trim().replace(/\s+/g, ' '))
        .filter((keyword) => {
            const id = keyword.toLowerCase();
            if (!keyword.replace(/\*/g, '') || seen.has(id)) {
                return false;
            }

            seen.add(id);
            return true;
        });
}

/** Restores a filter read from persistence. An empty object is meaningful: it switches inherited filters off. */
export function toFilterConfig(value: unknown): RssFilterConfig | undefined {
    if (!value || typeof value !== 'object') {
        return undefined;
    }

    const config: RssFilterConfig = {};
    for (const list of FILTER_LISTS) {
        const keywords = (value as RssFilterConfig)[list];
        if (Array.isArray(keywords) && keywords.length) {
            config[list] = keywords.filter((keyword) => typeof keyword === 'string');
        }
    }

    return config;
}

/**
 * An item passes when it matches any `include` keyword, any `require` keyword and no `exclude` keyword.
 * Empty lists impose no restriction.
 */
export function createItemFilter(config: RssFilterConfig): (item: RssFeedItem) => boolean {
    const include = compileKeywords(config.include);
    const require = compileKeywords(config.require);
    const exclude = compileKeywords(config.exclude);

    return (item) => {
        const text = `${item.title}\n${item.summary ?? ''}`;

        return (!include || include.test(text))
            && (!require || require.test(text))
            && !(exclude && exclude.test(text));
    };
}

/**
 * Keywords match whole words, case-insensitively; `*` stands for any run of word characters.
 * A preceding dot also blocks a match, so `PHP` does not match file names such as `index.php`.
 */
function compileKeywords(keywords: Array<string> | undefined): RegExp | undefined {
    if (!keywords?.length) {
        return undefined;
    }

    const alternatives = keywords.map((keyword) => keyword
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*+/g, '[\\p{L}\\p{N}_]*')
        .replace(/ /g, '\\s+'));

    return new RegExp(`(?<![\\p{L}\\p{N}_.])(?:${alternatives.join('|')})(?![\\p{L}\\p{N}_])`, 'iu');
}
