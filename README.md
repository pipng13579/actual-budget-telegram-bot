<div align="center">

# 💰 Actual Budget Telegram Bot

**Log household expenses by texting. No LLMs. No AI costs. Fully private.**

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22+-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Bot_API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![Actual Budget](https://img.shields.io/badge/Actual_Budget-Open_Source-5B21B6)](https://actualbudget.org)

---

*Text `lunch 12.50` and it's categorized, assigned to the right account, and synced to Actual Budget. Snap a receipt and it reads the total. Ask `how much on food this month?` and get an instant answer.*

</div>

## 🤔 The problem

Budget apps either cost $10-15/month or they're clunky and limited. [Actual Budget](https://actualbudget.org) is an excellent open-source alternative with great dashboards, but manually entering every expense gets old fast.

This bot solves the input problem. Your daily interaction is just **texting a Telegram group**. Dashboards and reports stay in Actual Budget where they belong.

**No AI/LLM APIs.** The bot uses a keyword parser that learns from you. Your financial data never touches any third-party AI service.


## ✨ Features

| Feature | How it works |
|---|---|
| 💬 **Text-based entry** | Type `coffee 5.50` or `uber 15 credit` |
| 📸 **Receipt scanning** | Snap a photo, OCR reads total + store |
| 👥 **Multi-user** | Shared Telegram group, expenses route to the right person |
| 💳 **Multi-account** | Add a keyword to pick the bank/card |
| 🧠 **Auto-learning** | Asks once for unknown words, remembers forever |
| 🏷️ **Category hints** | `grab 12 #transport` matches the active budget file's Actual categories |
| 🔄 **Transfers** | `transfer 500 savings credit` moves money between accounts |
| ❓ **Natural language** | `how much on food this month?` or `what did I spend today?` |
| 👤 **Personal queries** | "I" = your spending, "we" = household total |
| 🔔 **Daily nudge** | Auto-sends tonight's spending + month total at 10 PM |
| 📊 **Weekly summary** | Category breakdown every Sunday |
| ↩️ **Undo** | `/undo` deletes your last entry |


## 🏗️ Architecture

```
You text: "uber to office 12.50"
     ↓
Keyword parser → { amount: 12.50, category: "Transportation" }
     ↓
Actual Budget API → transaction logged
     ↓
Bot: "✅ Logged! $12.50 | Transportation | Savings Account"
```

| Component | Purpose | Cost |
|---|---|---|
| Telegram Bot | Input interface | Free |
| Keyword Parser | Categorizes expenses | Free |
| Google Cloud Vision | Receipt OCR | Free (1,000/month) |
| Actual Budget | Dashboards + reports | ~$1-2/month |
| Fly.io | Hosts the bot 24/7 | Free tier |
| **Total** | | **~$1-2/month** |


## 🚀 Quick start

### Prerequisites

- [Actual Budget](https://actualbudget.org) on [PikaPods](https://pikapods.com) or self-hosted
- Node.js 22+
- Telegram account
- Google Cloud account (optional, for receipts)

### Setup

```bash
# Clone
git clone https://github.com/yourusername/actual-budget-telegram-bot.git
cd actual-budget-telegram-bot

# Configure
cp .env.example .env
# Edit .env with Telegram IDs, Actual sync IDs, encryption passwords,
# family group chat ID, and account mappings for each budget file

# Run
npm install
node bot.js
```

### Multi-budget routing

Configure three Actual budget files in `.env`:

| Chat | Budget file |
|---|---|
| User 1 private chat with the bot | `BUDGET_USER1_*` |
| User 2 private chat with the bot | `BUDGET_USER2_*` |
| Configured family group chat | `BUDGET_FAMILY_*` |

Each budget file can have its own sync ID and optional end-to-end encryption password:

```env
BUDGET_USER1_SYNC_ID=...
BUDGET_USER1_ENCRYPTION_PASSWORD=...

BUDGET_USER2_SYNC_ID=...
# no encryption password needed if this file is not encrypted

BUDGET_FAMILY_SYNC_ID=...
BUDGET_FAMILY_ENCRYPTION_PASSWORD=...
```

Downloaded Actual files are cached under `ACTUAL_DATA_DIR/budgets` by default.
This intentionally keeps Actual's `metadata.json` files separate from the bot's
learned-keyword JSON files. Set `ACTUAL_BUDGET_DATA_DIR` to override that cache
location.

Set `ACTUAL_DATA_DIR` to persistent storage (for example `/data`) and
`BOT_DATA_DIR=/data/bot-data`. The bot refuses to start without an explicitly
configured journal location. Preserve both the journal and Actual cache across
upgrades. See [transaction integrity and recovery](TRANSACTION-INTEGRITY.md) for
storage permissions, diagnostics, compatibility decisions, and incident recovery.

In the shared family budget, each user can have a different default account:

```env
BUDGET_FAMILY_ACCOUNTS=user1:actual-account-id:User 1 Family Account;user2:actual-account-id:User 2 Family Account;joint:actual-account-id:Joint Account
BUDGET_FAMILY_USER1_DEFAULT_ACCOUNT=user1
BUDGET_FAMILY_USER2_DEFAULT_ACCOUNT=user2
```

### Get your IDs

| What | Where |
|---|---|
| Telegram bot token | @BotFather on Telegram -> `/newbot` |
| Telegram user IDs | @userinfobot on Telegram |
| Actual Budget Sync IDs | Settings -> Show advanced settings, once per budget file |
| Account IDs | Click an account in Actual, check the URL |
| Family group chat ID | Add @raw_data_bot to the Telegram group |
| Google Vision key | [Cloud Console](https://console.cloud.google.com) -> Vision API -> Service Account -> JSON key |

### Create a Telegram group

Create a group -> add household members + the bot -> make bot admin -> set `FAMILY_GROUP_CHAT_ID` -> start texting.


## 📱 Usage

### Logging expenses

Message the bot privately to update your individual budget file. Message the configured family group to update the shared family budget file.

```
lunch 12.50                    -> Food & Drinks, default account for this chat/budget
lunch 12.50 credit             -> Food & Drinks, Credit Card
30/5 lunch 12.50 credit        -> Logs on May 30 of the current year
lunch 12.50 credit 30 May      -> Date can also go at the back
today lunch 12.50 credit       -> Logs today
coffee 5.50 yesterday          -> Logs yesterday
groceries 45.30 5 days ago     -> Logs five days ago
Starbucks 6.20 credit team coffee #food -> Payee, amount, account, notes, category hint
uber home 15                   -> Transportation, default account
groceries 67.30 joint          -> Groceries, Joint Account
grab 12 #transport             -> matches Transport/Transportation in this budget
[receipt photo]                -> OCR reads total, submits using the configured default account
```

Text format is:

```text
<date optional> <payee> <amount> <account optional> <notes optional> #<category optional>
```

The date can be at the front or back. Supported forms include `30/5`, `30/05/26`, `30 May`, `today`, `yesterday`, and `5 days ago`. Anything before the amount becomes the Actual payee. Anything after the amount is interpreted as an account keyword, category hashtag, and remaining notes. If the account is omitted, the chat/user's configured default account is used.

Examples:

```text
lunch 12.50
30/5 lunch 12.50 credit
lunch 12.50 credit 30 May
coffee 5.50 yesterday
groceries 45.30 5 days ago
Starbucks 6.20 credit team coffee #food
grab 12 #transport
```

Amounts may be written as `12`, `12.50`, `$12.50`, or with commas such as `$1,250.00`. Account keywords and category matches come from the budget configured for the current chat.

### Transfers

```
transfer 500 savings credit    -> -$500 Savings, +$500 Credit Card
```

Transfers only work within the budget file routed for the current chat.

### Category hints

```
grab 12 #transport             -> Transportation, if it is the only best match
grab 12 #trans                 -> asks you to choose if multiple categories match
```

Hashtags are not stored as tags. They are stripped from the description and used only to select a category from the specific Actual budget file routed for the current chat.

### Natural language queries

```
"how much on food this month?"          → Food spending, this month
"what did I spend today?"               → Your personal total today
"what did we spend this week?"          → Household total, this week
"what's our biggest expense?"           → Top 3 categories
"how much on groceries vs last month?"  → Comparison with difference
```

**"I/my/me"** = your spending only. **"We/our"** = combined household.

### Commands

| Command | Description |
|---|---|
| `/today` | Today's expenses |
| `/month` | Monthly breakdown |
| `/spend` | All categories ranked vs last month |
| `/spend food` | Drill into one category |
| `/fixed` | Recurring costs |
| `/undo` | Delete last entry |
| `/reset` | Discard the current conversation and start a new request |
| `/cancel` | Alias for `/reset` |
| `/fix $12.50` | Change the pending amount |
| `/account pip` | Change the pending account |
| `/category groceries` | Search again and change the pending category |
| `/comment team lunch` | Change the pending comment/notes |
| `/date 30/5` | Change the pending date |
| `/accounts` | Your accounts + keywords |
| `/categories` | All categories |
| `/help` | Quick reference |

### Follow-up conversations and corrections

The bot may ask a follow-up question when an expense is missing an amount, category, or account. Reply with the requested value, or use these corrections while the conversation is still pending:

| Function | Syntax | Example |
|---|---|---|
| Change amount | `/fix <amount>` | `/fix $12.50` |
| Change account | `/account <keyword>` | `/account pip` |
| Change category | `/category <name or #hint>` | `/category groceries` |
| Change notes | `/comment <text>` | `/comment team lunch` |
| Change date | `/date <date>` | `/date 30/5` |
| Start over | `/reset` or `/cancel` | `/reset` |

During a pending conversation, a standalone amount such as `$12.50` changes the amount, and a standalone hashtag such as `#groceries` changes the category. Account and category keyboard choices can be sent as replies. Corrections keep the other expense details and continue the conversation; they do not save the expense until all required fields are complete.

### Cancel anytime

Say `cancel`, `nevermind`, `nvm`, `forget it`, `stop`, `skip`, `nah`, or `no`.

You can use `/reset` during an unfinished expense conversation. It discards that
conversation and removes the reply keyboard. Once submission has started, the bot
will explicitly say cancellation cannot guarantee reversal. `/undo` only deletes
the exact last bot-created expense in your chat, after checking its provenance
and that it has not been changed or reconciled elsewhere. Provenance survives
restarts; undo details expire after 90 days.


## 🚢 Deployment

The bot needs to run 24/7 to receive messages.

### Fly.io (free tier)

```bash
fly launch
fly secrets set TELEGRAM_BOT_TOKEN=xxx ACTUAL_SERVER_URL=xxx ...
fly secrets set GCP_KEY_BASE64="$(cat gcp-key.json | base64 | tr -d '\n')"
fly volumes create actual_bot_data --region <your-region> --size 1
fly deploy
fly scale count 1
```

### Docker

```bash
docker build -t budget-bot .
docker run -d --name budget-bot --restart unless-stopped \
  --env-file .env \
  -v budget-bot-data:/data \
  -v $(pwd)/gcp-key.json:/app/gcp-key.json:ro \
  budget-bot
```

### Home server

Run the Docker container on any always-on machine (NAS, Raspberry Pi, old laptop).

### Telegram 429 / "Too Many Requests"

`retry after 452` means Telegram requires a 452-second (7 minute 32 second)
cooldown. The bot now waits that delay plus one second before retrying polling
or a rejected message. Outgoing messages are queued and paced: at least 1.1
seconds apart per private chat and 3.1 seconds per group. Message delivery retries
do not rerun expense writes. After three retries a send still failing is reported
in the logs; the queue keeps the cooldown before attempting the next message.

Logs identify `getUpdates` (polling) versus `sendMessage` (outgoing replies).
Consecutive polling failures back off from 2 to 30 seconds before the next request.
Polling returns to its normal interval after a successful response and still
honors Telegram's `retry_after` on 429. Outgoing replies retry temporary DNS lookup
failures (`EAI_AGAIN`) up to three times.
Expense, transfer and undo replies also log the submission reference and delivery
outcome. Telegram HTTP requests have a 45-second timeout. The `/today` query
releases the Actual budget before it queues its reply.
Previously polling retried every second even during a Telegram cooldown, and
outgoing messages were neither paced nor retried. The error alone does not
identify what initially triggered Telegram's limit.

After updating, rebuild and recreate the bot service in your Compose app so it
uses the new image. Keep only one running instance for this bot token, including
any old deployments on other hosts. Repeated restarts do not clear Telegram's
cooldown. Queued replies are held in memory and are lost on restart.

See [Telegram's rate-limit guidance](https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this).


## 🔔 Automated messages

| When | What |
|---|---|
| Every night 10 PM | "Today: $45.50 across 3 expenses. Month so far: $1,230" |
| Every Sunday 8 PM | Full weekly spending breakdown by category |

Set `WEEKLY_SUMMARY_CHAT_ID` in your environment. Daily nudge uses the same chat ID by default.

For multi-budget setups, also set `WEEKLY_SUMMARY_BUDGET_KEY` and `DAILY_NUDGE_BUDGET_KEY` to `user1`, `user2`, or `family` when the chat ID alone is not enough to infer the target budget.


## 🧠 Auto-learning

The bot starts with built-in keywords (uber → Transportation, netflix → Subscriptions, etc).

When it encounters something new like "acai", it asks you to pick a category. Your choice is **saved permanently**. Next time "acai" appears, it auto-categorizes instantly.

Learned keywords persist across bot restarts separately per budget file, such as `learned-keywords-user1.json`, `learned-keywords-user2.json`, and `learned-keywords-family.json`.


## 🛠️ Customization

**Categories:** Edit `KEYWORD_MAP` in `parser.js` for built-in keyword hints. The bot uses the active Actual budget file's categories for keyboards and validation.

**Accounts:** Configure account mappings in `.env` with `BUDGET_USER1_ACCOUNTS`, `BUDGET_USER2_ACCOUNTS`, and `BUDGET_FAMILY_ACCOUNTS`.

**Family defaults:** Use `BUDGET_FAMILY_USER1_DEFAULT_ACCOUNT` and `BUDGET_FAMILY_USER2_DEFAULT_ACCOUNT` so each user has their own default account inside the shared family budget file.

**Fixed expenses:** Edit `FIXED_CATEGORIES` in `bot.js` for the `/fixed` command.

**Currency:** Change `currency: 'USD'` in `parser.js` and `receipt.js`.


## 💵 Monthly cost

| Item | Cost |
|---|---|
| Actual Budget (PikaPods) | ~$1-2 |
| Google Cloud Vision | $0 |
| Telegram | $0 |
| Fly.io | $0 |
| LLM / AI APIs | **$0** |
| **Total** | **$1-2/month** |


## 📁 Project structure

```
bot.js          Main bot (Telegram + Actual Budget + NLQ + transfers)
parser.js       Keyword parser with auto-learning
receipt.js      Google Cloud Vision receipt scanner
.env.example    Config template
Dockerfile      Docker / Fly.io deployment
fly.toml        Fly.io config
```


## 🤝 Contributing

PRs welcome. Ideas:

- 🚨 Budget alerts (warn when a category exceeds a threshold)
- 📋 Monthly report card (auto-sent on the 1st)
- 📤 CSV export via Telegram
- 🔥 No-spend day streak tracker
- 💱 Multi-currency support
- 🏦 Bank CSV auto-import
- ⏰ Recurring expense auto-entry


## 📄 License

MIT
