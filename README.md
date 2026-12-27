# Rocket.Chat RSS

Universal and flexible RSS feed client for Rocket.Chat, built on the official Apps-Engine.

## Features

- recurring feed polling through the Rocket.Chat Apps scheduler
- RSS 2.0 and Atom feed parsing
- persistent feed subscriptions stored in app persistence
- per-subscription target room and polling interval
- global, per-channel, and per-subscription delivery identity overrides
- keyword filters: app-wide defaults, per channel and per subscription
- deduplication of previously seen entries, also between feeds of the same channel
- digest message when a feed delivers many items at once
- safe bootstrap behavior that stores current items without flooding rooms on subscribe
- optional dry-run mode for validation before enabling delivery
- slash-command driven operations for subscribe, config, list, pause, resume, test, run, and remove

## Stack

- Rocket.Chat Apps-Engine
- Rocket.Chat Apps CLI (`rc-apps`)
- TypeScript

## References

- Rocket.Chat Apps-Engine overview: <https://developer.rocket.chat/docs/rocketchat-apps-engine>
- Getting started: <https://developer.rocket.chat/v1/docs/getting-started-with-apps-engine>
- Slash commands: <https://developer.rocket.chat/docs/slash-commands>
- App settings: <https://developer.rocket.chat/docs/app-settings>

## Project layout

- `app.json`: Rocket.Chat app manifest
- `RssFeedApp.ts`: main app entrypoint
- `commands/`: slash commands
- `config/`: app settings
- `lib/`: RSS domain/service helpers

## Local setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Install the Rocket.Chat CLI if needed:

   ```bash
   npm install -g @rocket.chat/apps-cli
   ```

3. Package the app:

   ```bash
   npm run package
   ```

4. Deploy to a workspace:

   ```bash
   rc-apps deploy --url <server_url> -u <user> -p <password>
   ```

## Commands

- `/rss help`
- `/rss subscribe <feed-url> [#channel] [interval-minutes]`
- `/rss config global [show|set|clear] [logo|display-name|username] [value]`
- `/rss config <#channel> [show|set|clear] [logo|display-name|username] [value]`
- `/rss config <subscription-id|feed-url> [show|set|clear] [logo|display-name|username] [value]`
- `/rss filter <global|#channel|subscription-id|feed-url> [show]`
- `/rss filter <#channel|subscription-id|feed-url> <set|add|remove> <include|require|exclude> <keyword, keyword, ...>`
- `/rss filter <#channel|subscription-id|feed-url> <off|inherit>`
- `/rss list`
- `/rss remove <subscription-id|feed-url>`
- `/rss pause <subscription-id|feed-url>`
- `/rss resume <subscription-id|feed-url>`
- `/rss run [subscription-id|feed-url]`
- `/rss test <feed-url>`

## Settings

- `Default poll interval minutes`
- `Default target channel`
- `Default user pinning`
- `Request timeout ms`
- `User agent`
- `Default include keywords`, `Default required topic keywords`, `Default exclude keywords`
- `Maximum messages per feed and poll`
- `Dry run mode`
- `Logging level`

`Dry run mode` is enabled by default. While it is enabled, feeds are fetched, parsed, deduplicated, and tracked, but scheduled or manual runs will not post messages into channels.

## Keyword filters

An item is posted when its title or summary matches at least one `include` keyword, at least one `require` keyword and no `exclude` keyword. An empty list imposes no restriction.

- Keywords are separated by commas, match whole words and ignore case. `*` is a wildcard: `vulnerab*`.
- `PHP` does not match file names such as `index.php`.
- A subscription filter replaces the channel filter, which replaces the defaults from the app settings.
- `off` posts everything regardless of inherited filters; `inherit` removes the override.
- Filtered items count as seen, so changing a filter does not post old items.

```text
/rss filter #security set include nginx, PostgreSQL, Windows
/rss filter #security set require CVE, vulnerab*, exploit*
/rss filter #security add include HAProxy
/rss filter rss-abc123 off
```

## Compatibility

`requiredApiVersion` in `app.json` must be a range (`^1.61.0`). A bare `1.61.0` means exactly that version, and Rocket.Chat then disables the app with `compiler_error_disabled` after a server upgrade.

## Branding and Sender Overrides

- `logo` expects a publicly reachable `https://` image URL. The app uses it as the per-message avatar override.
- `display-name` sets the visible alias shown for messages sent by the app user.
- `username` accepts `app` or an existing Rocket.Chat username such as `@newsbot`. When you point to an existing user or bot, the app sends as that account instead of the built-in app user.

Examples:

```text
/rss config global set logo https://example.com/rocketchat-rss-logo.png
/rss config global set display-name RocketChat RSS
/rss config global set username @newsbot
/rss config #security set display-name Security Feeds
/rss config rss-abc123 set username app
```
