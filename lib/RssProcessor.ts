import {
    IHttp,
    IMessageBuilder,
    IModify,
    IPersistence,
    IRead,
} from '@rocket.chat/apps-engine/definition/accessors';
import {
    IJobContext,
    IProcessor,
    IRecurringStartup,
    StartupType,
} from '@rocket.chat/apps-engine/definition/scheduler';
import {
    IUser,
} from '@rocket.chat/apps-engine/definition/users';

import {
    DEFAULT_SCHEDULER_INTERVAL,
    ITEM_KEY_VERSION,
    MAX_RECENT_ITEM_KEYS,
    POLL_BUDGET_MS,
    RSS_POLL_PROCESSOR_ID,
} from './constants';
import {
    RssConfigStore,
} from './RssConfigStore';
import {
    RssFeedReader,
} from './RssFeedReader';
import {
    createItemFilter,
    parseKeywords,
} from './RssFilter';
import {
    logRss,
} from './RssLogger';
import {
    RssSubscriptionStore,
} from './RssSubscriptionStore';
import {
    ProcessSubscriptionResult,
    RssDeliveryIdentityConfig,
    RssFeedItem,
    RssFilterConfig,
    RssSubscription,
} from './types';
import {
    RssFeedApp,
} from '../RssFeedApp';
import {
    RssSetting,
} from '../config/Settings';

export class RssProcessor implements IProcessor {
    public id = RSS_POLL_PROCESSOR_ID;
    public startupSetting: IRecurringStartup = {
        type: StartupType.RECURRING,
        interval: DEFAULT_SCHEDULER_INTERVAL,
        skipImmediate: true,
    };
    private readonly reader = new RssFeedReader();
    private isPolling = false;

    constructor(private readonly app: RssFeedApp) {}

    public processor = async (
        _jobContext: IJobContext,
        read: IRead,
        modify: IModify,
        http: IHttp,
        persistence: IPersistence,
    ): Promise<void> => {
        if (this.isPolling) {
            return;
        }

        this.isPolling = true;
        const startedAt = Date.now();
        const accessors = resolveSchedulerAccessors(modify, http, persistence);

        try {
            await this.logSchedulerAccessorState(read, accessors);
            const store = new RssSubscriptionStore(read, accessors.persistence);
            // Longest overdue first, so feeds left out by the time budget lead the next run.
            const subscriptions = (await store.getAll()).sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt));

            for (const subscription of subscriptions) {
                if (!this.shouldRun(subscription)) {
                    continue;
                }

                if (Date.now() - startedAt > POLL_BUDGET_MS) {
                    break;
                }

                try {
                    await this.processSubscription(
                        subscription,
                        read,
                        accessors.modify,
                        accessors.http,
                        accessors.persistence,
                    );
                } catch (error) {
                    await this.logUnexpectedError(
                        read,
                        `Unexpected scheduler failure for subscription ${subscription.id} (${subscription.feedUrl})`,
                        error,
                    );
                }
            }
        } catch (error) {
            await this.logUnexpectedError(read, 'RSS scheduler processor failed before subscription processing started', error);
        } finally {
            this.isPolling = false;
        }
    };

    public async processSubscription(
        subscription: RssSubscription,
        read: IRead,
        modify: IModify | undefined,
        http: IHttp | undefined,
        persistence: IPersistence | undefined,
        force = false,
    ): Promise<ProcessSubscriptionResult> {
        const store = new RssSubscriptionStore(read, persistence);
        const now = new Date();

        if (subscription.isPaused && !force) {
            return {
                subscription,
                deliveredCount: 0,
                detectedCount: 0,
                filteredCount: 0,
                bootstrapItemCount: 0,
                dryRun: false,
                skipped: 'Subscription is paused.',
            };
        }

        try {
            if (!http) {
                throw new Error('HTTP accessor is unavailable in the scheduler context.');
            }

            const feed = await this.reader.readFeed(subscription.feedUrl, read, http);
            const isBootstrap = subscription.itemKeyVersion !== ITEM_KEY_VERSION
                || (!subscription.lastSuccessAt && !subscription.recentItemKeys.length);
            const newItems = this.getNewItems(subscription, feed.items);
            const siblingUrls = await this.getSiblingItemUrls(subscription, store);
            const matchesFilter = createItemFilter(await this.resolveFilter(subscription, read));
            const wantedItems = newItems.filter((item) => !siblingUrls.has(item.key) && matchesFilter(item));
            const dryRun = Boolean(await read.getEnvironmentReader().getSettings().getValueById(RssSetting.DryRunMode));
            const pinItems = Boolean(await read.getEnvironmentReader().getSettings().getValueById(RssSetting.DefaultUserPinning));
            const deliveredCount = isBootstrap
                ? 0
                : await this.deliverItems(subscription, feed.title, wantedItems, read, modify, persistence, dryRun, pinItems);

            const updatedSubscription: RssSubscription = {
                ...subscription,
                feedTitle: feed.title,
                lastCheckedAt: now.toISOString(),
                lastSuccessAt: now.toISOString(),
                lastPostedAt: deliveredCount > 0 ? now.toISOString() : subscription.lastPostedAt,
                nextRunAt: addMinutes(now, subscription.intervalMinutes).toISOString(),
                recentItemKeys: this.mergeRecentKeys(isBootstrap ? [] : subscription.recentItemKeys, feed.items),
                itemKeyVersion: ITEM_KEY_VERSION,
                updatedAt: now.toISOString(),
            };

            await this.saveSubscription(store, {
                ...updatedSubscription,
                lastError: undefined,
            }, read);

            return {
                subscription: updatedSubscription,
                feedTitle: feed.title,
                deliveredCount,
                detectedCount: newItems.length,
                filteredCount: newItems.length - wantedItems.length,
                bootstrapItemCount: isBootstrap ? feed.items.length : 0,
                dryRun,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Unknown feed processing error.';
            const updatedSubscription: RssSubscription = {
                ...subscription,
                lastCheckedAt: now.toISOString(),
                lastError: message,
                nextRunAt: addMinutes(now, subscription.intervalMinutes).toISOString(),
                updatedAt: now.toISOString(),
            };

            await this.saveSubscription(store, updatedSubscription, read, `Unable to persist failed RSS subscription ${subscription.id}`);
            await this.logUnexpectedError(read, `RSS poll failed for ${subscription.feedUrl}: ${message}`, error);

            return {
                subscription: updatedSubscription,
                deliveredCount: 0,
                detectedCount: 0,
                filteredCount: 0,
                bootstrapItemCount: 0,
                dryRun: false,
                error: message,
            };
        }
    }

    private shouldRun(subscription: RssSubscription): boolean {
        if (subscription.isPaused) {
            return false;
        }

        const nextRunAt = Date.parse(subscription.nextRunAt);
        if (Number.isNaN(nextRunAt)) {
            return true;
        }

        return nextRunAt <= Date.now();
    }

    private getNewItems(subscription: RssSubscription, items: Array<RssFeedItem>): Array<RssFeedItem> {
        const known = new Set(subscription.recentItemKeys);

        return items
            .filter((item) => !known.has(item.key))
            .reverse();
    }

    private mergeRecentKeys(existing: Array<string>, items: Array<RssFeedItem>): Array<string> {
        const merged = [...items.map((item) => item.key), ...existing];
        return Array.from(new Set(merged)).slice(0, MAX_RECENT_ITEM_KEYS);
    }

    private async deliverItems(
        subscription: RssSubscription,
        feedTitle: string,
        items: Array<RssFeedItem>,
        read: IRead,
        modify: IModify | undefined,
        persistence: IPersistence | undefined,
        dryRun: boolean,
        pinItems: boolean,
    ): Promise<number> {
        if (!items.length || dryRun) {
            return 0;
        }

        if (!modify) {
            throw new Error('Message creator accessor is unavailable in the scheduler context.');
        }

        const room = await read.getRoomReader().getById(subscription.roomId);
        const identityConfig = await this.resolveIdentityConfig(subscription, read, persistence);
        const sender = await this.resolveSender(identityConfig, read);
        if (!room || !sender) {
            throw new Error('Target room or sender user is unavailable.');
        }

        const limit = Number(await read.getEnvironmentReader().getSettings().getValueById(RssSetting.MaxMessagesPerPoll)) || 0;
        const needsDigest = limit > 0 && items.length > limit;
        // Items are ordered oldest first: the newest get their own message, the older ones go into the digest.
        const digestItems = needsDigest ? items.slice(0, items.length - limit) : [];
        const singleItems = needsDigest ? items.slice(-limit) : items;

        for (const text of this.buildDigestMessages(feedTitle, digestItems)) {
            const builder = modify.getCreator().startMessage();
            builder
                .setRoom(room)
                .setSender(sender)
                .setGroupable(false)
                .setParseUrls(false)
                .setText(text);
            this.applyIdentity(builder, identityConfig);
            await modify.getCreator().finish(builder);
        }

        for (const item of singleItems) {
            const hasAttachment = Boolean(item.summary || item.author || item.publishedAt);
            const builder = modify.getCreator().startMessage();
            builder
                .setRoom(room)
                .setSender(sender)
                .setGroupable(false)
                .setText(this.buildMessageText(feedTitle, item, hasAttachment));

            this.applyIdentity(builder, identityConfig);

            if (hasAttachment) {
                builder.addAttachment({
                    color: '#1d74f5',
                    title: {
                        value: item.title,
                        link: item.url,
                    },
                    text: item.summary ? truncate(item.summary, 350) : undefined,
                    author: item.author ? { name: item.author } : undefined,
                    timestamp: item.publishedAt ? new Date(item.publishedAt) : undefined,
                });
            }

            if (pinItems) {
                builder.setData({
                    ...builder.getMessage(),
                    pinned: true,
                    pinnedAt: new Date(),
                    pinnedBy: {
                        _id: sender.id,
                        username: sender.username,
                        name: sender.name,
                    },
                });
            }

            await modify.getCreator().finish(builder);
        }

        return items.length;
    }

    private applyIdentity(builder: IMessageBuilder, identityConfig: RssDeliveryIdentityConfig): void {
        if (identityConfig.displayName) {
            builder.setUsernameAlias(identityConfig.displayName);
        }

        if (identityConfig.avatarUrl) {
            builder.setAvatarUrl(identityConfig.avatarUrl);
        }
    }

    /** Lists items as links, split so each message stays below Rocket.Chat's default 5000 character limit. */
    private buildDigestMessages(feedTitle: string, items: Array<RssFeedItem>): Array<string> {
        const messages: Array<string> = [];
        let current = '';

        for (const item of items) {
            const title = truncate(item.title.replace(/[[\]<>|]/g, ' '), 200);
            const line = item.url ? `- [${title}](${item.url})` : `- ${title}`;
            if (current && current.length + line.length > 4000) {
                messages.push(current);
                current = '';
            }

            current = current ? `${current}\n${line}` : `**${feedTitle}** (digest)\n${line}`;
        }

        return current ? [...messages, current] : messages;
    }

    private buildMessageText(feedTitle: string, item: RssFeedItem, hasAttachment: boolean): string {
        if (hasAttachment) {
            return `**${feedTitle}**`;
        }

        const lines = [
            `**${feedTitle}**`,
            item.url ? `<${item.url}|${item.title}>` : item.title,
        ];

        if (item.summary) {
            lines.push(truncate(item.summary, 350));
        }

        return lines.join('\n');
    }

    /** The most specific filter wins as a whole: subscription, then channel, then the app settings. */
    public async resolveFilter(subscription: RssSubscription, read: IRead): Promise<RssFilterConfig> {
        if (subscription.filter) {
            return subscription.filter;
        }

        const channelConfig = await new RssConfigStore(read).getChannel(subscription.roomId);
        return channelConfig?.filter ?? this.getDefaultFilter(read);
    }

    public async getDefaultFilter(read: IRead): Promise<RssFilterConfig> {
        const settings = read.getEnvironmentReader().getSettings();

        return {
            include: parseKeywords(await settings.getValueById(RssSetting.FilterInclude)),
            require: parseKeywords(await settings.getValueById(RssSetting.FilterRequire)),
            exclude: parseKeywords(await settings.getValueById(RssSetting.FilterExclude)),
        };
    }

    /** URLs already handled by other feeds of the same room, so overlapping feeds do not post an item twice. */
    private async getSiblingItemUrls(subscription: RssSubscription, store: RssSubscriptionStore): Promise<Set<string>> {
        const siblings = (await store.getAll())
            .filter((other) => other.id !== subscription.id && other.roomId === subscription.roomId);

        return new Set(siblings
            .flatMap((other) => other.recentItemKeys)
            .filter((key) => /^https?:\/\//i.test(key)));
    }

    private async resolveIdentityConfig(
        subscription: RssSubscription,
        read: IRead,
        persistence: IPersistence | undefined,
    ): Promise<RssDeliveryIdentityConfig> {
        const configStore = new RssConfigStore(read, persistence);
        const [globalConfig, channelConfig] = await Promise.all([
            configStore.getGlobal(),
            configStore.getChannel(subscription.roomId),
        ]);

        return {
            avatarUrl: subscription.identityConfig?.avatarUrl ?? channelConfig?.identityConfig?.avatarUrl ?? globalConfig.avatarUrl,
            displayName: subscription.identityConfig?.displayName ?? channelConfig?.identityConfig?.displayName ?? globalConfig.displayName,
            senderUsername: normalizeSenderUsername(
                subscription.identityConfig?.senderUsername,
                channelConfig?.identityConfig?.senderUsername,
                globalConfig.senderUsername,
            ),
        };
    }

    private async resolveSender(identityConfig: RssDeliveryIdentityConfig, read: IRead): Promise<IUser | undefined> {
        if (identityConfig.senderUsername) {
            try {
                return await read.getUserReader().getByUsername(identityConfig.senderUsername);
            } catch (error) {
                await this.logUnexpectedError(read, `Unable to load configured sender @${identityConfig.senderUsername}`, error);
            }
        }

        return read.getUserReader().getAppUser();
    }

    private async saveSubscription(
        store: RssSubscriptionStore,
        subscription: RssSubscription,
        read: IRead,
        errorPrefix = `Unable to persist RSS subscription ${subscription.id}`,
    ): Promise<void> {
        try {
            // Polling can take a while: keep configuration changed meanwhile and do not revive removed subscriptions.
            const stored = await store.getById(subscription.id);
            if (!stored) {
                return;
            }

            await store.save({
                ...subscription,
                isPaused: stored.isPaused,
                filter: stored.filter,
                identityConfig: stored.identityConfig,
            });
        } catch (error) {
            await this.logUnexpectedError(read, errorPrefix, error);
        }
    }

    private async logUnexpectedError(read: IRead, prefix: string, error: unknown): Promise<void> {
        if (error instanceof Error) {
            const detail = error.stack ?? error.message;
            await logRss(this.app, read, 'error', `${prefix}: ${detail}`);
            return;
        }

        await logRss(this.app, read, 'error', `${prefix}: ${String(error)}`);
    }

    private async logSchedulerAccessorState(read: IRead, accessors: {
        modify: IModify | undefined;
        http: IHttp | undefined;
        persistence: IPersistence | undefined;
    }): Promise<void> {
        if (accessors.modify && accessors.http && accessors.persistence) {
            return;
        }

        await logRss(
            this.app,
            read,
            'warn',
            `RSS scheduler accessor availability: modify=${String(Boolean(accessors.modify))}, http=${String(Boolean(accessors.http))}, persistence=${String(Boolean(accessors.persistence))}`,
        );
    }
}

function addMinutes(value: Date, minutes: number): Date {
    return new Date(value.getTime() + minutes * 60 * 1000);
}

function truncate(value: string, maxLength: number): string {
    return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

function resolveSchedulerAccessors(
    modify: IModify,
    http: IHttp,
    persistence: IPersistence,
): {
    modify: IModify | undefined;
    http: IHttp | undefined;
    persistence: IPersistence | undefined;
} {
    if (hasModifyAccessor(modify) && hasHttpAccessor(http)) {
        return {
            modify,
            http,
            persistence: hasPersistenceAccessor(persistence) ? persistence : undefined,
        };
    }

    if (hasHttpAccessor(modify as unknown) && hasPersistenceAccessor(http as unknown)) {
        return {
            modify: undefined,
            http: modify as unknown as IHttp,
            persistence: http as unknown as IPersistence,
        };
    }

    return {
        modify: hasModifyAccessor(modify) ? modify : undefined,
        http: hasHttpAccessor(http) ? http : hasHttpAccessor(modify as unknown) ? modify as unknown as IHttp : undefined,
        persistence: hasPersistenceAccessor(persistence)
            ? persistence
            : hasPersistenceAccessor(http as unknown)
                ? http as unknown as IPersistence
                : undefined,
    };
}

function hasModifyAccessor(value: unknown): value is IModify {
    return Boolean(value) && typeof (value as IModify).getCreator === 'function';
}

function hasHttpAccessor(value: unknown): value is IHttp {
    return Boolean(value) && typeof (value as IHttp).get === 'function';
}

function hasPersistenceAccessor(value: unknown): value is IPersistence {
    return Boolean(value)
        && typeof (value as IPersistence).updateByAssociations === 'function'
        && typeof (value as IPersistence).create === 'function';
}

function normalizeSenderUsername(...values: Array<string | undefined>): string | undefined {
    for (const value of values) {
        const trimmed = value?.trim();
        if (!trimmed || trimmed === 'app') {
            continue;
        }

        return trimmed.replace(/^@/, '');
    }

    return undefined;
}
