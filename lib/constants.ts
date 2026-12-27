export const RSS_POLL_PROCESSOR_ID = 'rss-poll-processor';
export const RSS_SUBSCRIPTION_COLLECTION = 'rss-subscription';
export const RSS_GLOBAL_CONFIG_COLLECTION = 'rss-global-config';
export const RSS_CHANNEL_CONFIG_COLLECTION = 'rss-channel-config';
export const MAX_RECENT_ITEM_KEYS = 500;
export const MAX_FEED_ITEMS = 100;
/** Bump when the item key format changes: older subscriptions are re-baselined instead of reposting everything. */
export const ITEM_KEY_VERSION = 2;
/** Stop starting new feeds after this long, as Rocket.Chat times app jobs out after 30 seconds. */
export const POLL_BUDGET_MS = 20000;
export const DEFAULT_SCHEDULER_INTERVAL = '1 minute';
