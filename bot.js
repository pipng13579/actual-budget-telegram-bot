import 'dotenv/config';
import { localDate } from './dates.js';
import { pathToFileURL } from 'node:url';
import { SubmissionJournal, acquireLock } from './submission-journal.js';
import { Conversations, ConversationMap, isCancellation } from './conversations.js';
import { createSubmissionService, submissionId, configIdentity, outcomeText, safeCode } from './submissions.js';
import { redactedApi, installApiLogRedaction } from './api-logging.js';
import TelegramBot from 'node-telegram-bot-api';
import { installTelegramRateLimits, retryAfterSeconds, telegramStatus } from './telegram-rate-limit.js';
import * as defaultActualApi from '@actual-app/api';
import {
  parseExpenseText,
  parseDateInput,
  BUILTIN_CATEGORIES,
  learnKeyword,
  loadLearnedKeywords,
} from './parser.js';
import { initVision, parseReceipt as defaultParseReceipt } from './receipt.js';
import { mkdirSync } from 'fs';
import { join } from 'path';
import https from 'https';
import http from 'http';

// Importing this module starts no polling, timers, journal or Actual client.
export function createBotRuntime({ bot: injectedBot, actualApi = redactedApi(defaultActualApi),
  journal: injectedJournal, parseReceipt = defaultParseReceipt, downloadReceipt,
  rateLimitOptions = {}, validateConfiguration = true } = {}) {
const conversations = new Conversations();
let journal = injectedJournal;
let submissions;
let releaseCache;
const timers = [];

// ============================================================
// CONFIG
// ============================================================

const {
  TELEGRAM_BOT_TOKEN,
  ACTUAL_SERVER_URL,
  ACTUAL_SERVER_PASSWORD,
  USER1_TELEGRAM_ID,
  USER2_TELEGRAM_ID,
  USER1_NAME = 'User 1',
  USER2_NAME = 'User 2',
  FAMILY_GROUP_CHAT_ID,
  WEEKLY_SUMMARY_CHAT_ID,
  DAILY_NUDGE_CHAT_ID,
} = process.env;

const ACTUAL_DATA_DIR = process.env.ACTUAL_DATA_DIR || '/tmp/actual-data';
const ACTUAL_BUDGET_DATA_DIR =
  process.env.ACTUAL_BUDGET_DATA_DIR || join(ACTUAL_DATA_DIR, 'budgets');

function compactObject(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined && value !== ''));
}

function parseList(value) {
  if (!value) return [];
  return value
    .split(/[;,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseAccounts(value, fallback = {}) {
  const accounts = {};

  for (const item of parseList(value)) {
    const parts = item.split(':');
    const key = parts.shift()?.trim();
    const id = parts.shift()?.trim();
    const label = parts.join(':').trim();

    if (!key || !id) continue;
    accounts[key.toLowerCase()] = {
      id,
      label: label || key,
    };
  }

  return Object.keys(accounts).length > 0 ? accounts : fallback;
}

function getBudgetAccountKeys(budget, userKey) {
  if (!budget) return [];
  const specific = budget.accountKeysByUser?.[userKey];
  return specific && specific.length > 0 ? specific : Object.keys(budget.accounts);
}

function getBudgetPersonalAccountKeys(budget, userKey, defaultAccountKey) {
  if (!budget) return [];
  const specific = budget.personalAccountKeysByUser?.[userKey];
  if (specific && specific.length > 0) return specific;
  return defaultAccountKey ? [defaultAccountKey] : getBudgetAccountKeys(budget, userKey);
}

const legacyUser1Accounts = compactObject({
  savings: process.env.ACCOUNT_USER1_SAVINGS
    ? { id: process.env.ACCOUNT_USER1_SAVINGS, label: 'Savings Account' }
    : undefined,
  credit: process.env.ACCOUNT_USER1_CREDIT
    ? { id: process.env.ACCOUNT_USER1_CREDIT, label: 'Credit Card' }
    : undefined,
});

const legacyUser2Accounts = compactObject({
  savings: process.env.ACCOUNT_USER2_SAVINGS
    ? { id: process.env.ACCOUNT_USER2_SAVINGS, label: 'Savings Account' }
    : undefined,
  her: process.env.ACCOUNT_USER2_SAVINGS
    ? { id: process.env.ACCOUNT_USER2_SAVINGS, label: 'Partner Savings' }
    : undefined,
});

const legacyFamilyAccounts = compactObject({
  joint: process.env.ACCOUNT_JOINT
    ? { id: process.env.ACCOUNT_JOINT, label: 'Joint Account' }
    : undefined,
});

const USERS = compactObject({
  [USER1_TELEGRAM_ID]: USER1_TELEGRAM_ID
    ? { key: 'user1', name: USER1_NAME, personalBudgetKey: 'user1' }
    : undefined,
  [USER2_TELEGRAM_ID]: USER2_TELEGRAM_ID
    ? { key: 'user2', name: USER2_NAME, personalBudgetKey: 'user2' }
    : undefined,
});

const BUDGETS = {
  user1: {
    key: 'user1',
    label: process.env.BUDGET_USER1_LABEL || `${USER1_NAME} Budget`,
    syncId: process.env.BUDGET_USER1_SYNC_ID || process.env.ACTUAL_SYNC_ID,
    encryptionPassword:
      process.env.BUDGET_USER1_ENCRYPTION_PASSWORD || process.env.ACTUAL_ENCRYPTION_PASSWORD,
    accounts: parseAccounts(process.env.BUDGET_USER1_ACCOUNTS, legacyUser1Accounts),
    defaultAccountKey: (process.env.BUDGET_USER1_DEFAULT_ACCOUNT || 'savings').toLowerCase(),
  },
  user2: {
    key: 'user2',
    label: process.env.BUDGET_USER2_LABEL || `${USER2_NAME} Budget`,
    syncId: process.env.BUDGET_USER2_SYNC_ID,
    encryptionPassword: process.env.BUDGET_USER2_ENCRYPTION_PASSWORD,
    accounts: parseAccounts(process.env.BUDGET_USER2_ACCOUNTS, legacyUser2Accounts),
    defaultAccountKey: (
      process.env.BUDGET_USER2_DEFAULT_ACCOUNT ||
      (legacyUser2Accounts.savings ? 'savings' : 'her')
    ).toLowerCase(),
  },
  family: {
    key: 'family',
    label: process.env.BUDGET_FAMILY_LABEL || 'Family Budget',
    syncId: process.env.BUDGET_FAMILY_SYNC_ID,
    encryptionPassword: process.env.BUDGET_FAMILY_ENCRYPTION_PASSWORD,
    accounts: parseAccounts(process.env.BUDGET_FAMILY_ACCOUNTS, legacyFamilyAccounts),
    defaultAccountKey: (process.env.BUDGET_FAMILY_DEFAULT_ACCOUNT || 'joint').toLowerCase(),
    defaultAccountKeyByUser: compactObject({
      user1: (process.env.BUDGET_FAMILY_USER1_DEFAULT_ACCOUNT || process.env.BUDGET_FAMILY_DEFAULT_ACCOUNT || 'joint').toLowerCase(),
      user2: (process.env.BUDGET_FAMILY_USER2_DEFAULT_ACCOUNT || process.env.BUDGET_FAMILY_DEFAULT_ACCOUNT || 'joint').toLowerCase(),
    }),
    accountKeysByUser: compactObject({
      user1: parseList(process.env.BUDGET_FAMILY_USER1_ACCOUNTS).map((key) => key.toLowerCase()),
      user2: parseList(process.env.BUDGET_FAMILY_USER2_ACCOUNTS).map((key) => key.toLowerCase()),
    }),
    personalAccountKeysByUser: compactObject({
      user1: parseList(process.env.BUDGET_FAMILY_USER1_PERSONAL_ACCOUNTS).map((key) => key.toLowerCase()),
      user2: parseList(process.env.BUDGET_FAMILY_USER2_PERSONAL_ACCOUNTS).map((key) => key.toLowerCase()),
    }),
  },
};

function validateConfig() {
  if (!TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is required.');
  }

  if (Object.keys(USERS).length === 0) {
    console.warn('No Telegram users configured. Set USER1_TELEGRAM_ID and USER2_TELEGRAM_ID.');
  }

  for (const budget of Object.values(BUDGETS)) {
    if (!budget.syncId) {
      console.warn(`${budget.key} has no sync ID; submissions will fail explicitly.`);
    }

    if (Object.keys(budget.accounts).length === 0) {
      console.warn(`${budget.label} has no accounts configured.`);
    }

    const defaults = new Set([
      budget.defaultAccountKey,
      ...Object.values(budget.defaultAccountKeyByUser || {}),
    ]);
    for (const defaultKey of defaults) {
      if (defaultKey && !budget.accounts[defaultKey]) {
        console.warn(`${budget.label} default account "${defaultKey}" is not in its account list.`);
      }
    }
  }
}

function getDefaultAccountKey(budget, userKey) {
  return (
    budget.defaultAccountKeyByUser?.[userKey] ||
    budget.defaultAccountKey ||
    Object.keys(budget.accounts)[0]
  );
}

function resolveBudgetContext(msg) {
  const userId = String(msg.from?.id || '');
  const chatId = String(msg.chat.id);
  const user = USERS[userId];

  if (!user) {
    return {
      error: `I don't recognize you. Your Telegram ID is ${userId}. Add it to .env.`,
    };
  }

  const isPrivate = msg.chat.type === 'private' || chatId === userId;
  const isFamilyGroup = FAMILY_GROUP_CHAT_ID && chatId === String(FAMILY_GROUP_CHAT_ID);
  const budgetKey = isFamilyGroup ? 'family' : isPrivate ? user.personalBudgetKey : null;

  if (!budgetKey) {
    return {
      error: `This chat is not configured. Chat ID: ${chatId}. Set FAMILY_GROUP_CHAT_ID for the shared family budget group.`,
    };
  }

  const budget = BUDGETS[budgetKey];
  if (!budget) {
    return { error: `Budget "${budgetKey}" is not configured.` };
  }

  const defaultAccountKey = getDefaultAccountKey(budget, user.key);
  const accountKeys = getBudgetAccountKeys(budget, user.key).filter((key) => budget.accounts[key]);
  const personalAccountKeys = getBudgetPersonalAccountKeys(budget, user.key, defaultAccountKey).filter(
    (key) => budget.accounts[key]
  );

  if (!budget.accounts[defaultAccountKey]) {
    return {
      error: `${budget.label} default account "${defaultAccountKey}" is not configured in .env.`,
    };
  }

  if (!accountKeys.includes(defaultAccountKey)) return { error: 'The default account is outside your configured account access. Ask the operator to correct the mapping.' };
  if (!personalAccountKeys.includes(defaultAccountKey)) personalAccountKeys.push(defaultAccountKey);

  return {
    user,
    userId,
    chatId,
    budgetKey,
    budget,
    accountKeys,
    personalAccountKeys,
    defaultAccountKey,
    isFamilyGroup,
    isPrivate,
    messageId: msg.message_id,
    messageDate: localDate(msg.date ? new Date(msg.date * 1000) : new Date()),
  };
}

function pendingKey(context) {
  return `${context.budgetKey}:${context.chatId}:${context.userId}`;
}

// ============================================================
// ACTUAL BUDGET
// ============================================================

const budgetStates = new Map();
let actualInitialized = false;
let activeBudgetKey = null;
let actualQueue = Promise.resolve();

function getBudgetState(budgetKey) {
  if (!budgetStates.has(budgetKey)) {
    budgetStates.set(budgetKey, {
      ready: false,
      categoryMap: {},
      categoryIdToName: {},
      categoryNames: [],
      error: null,
    });
  }
  return budgetStates.get(budgetKey);
}

async function ensureActualClient() {
  if (actualInitialized) return;

  if (!ACTUAL_SERVER_URL || !ACTUAL_SERVER_PASSWORD) {
    throw new Error('ACTUAL_SERVER_URL and ACTUAL_SERVER_PASSWORD are required for syncing.');
  }

  mkdirSync(ACTUAL_BUDGET_DATA_DIR, { recursive: true });
  await actualApi.init({
    dataDir: ACTUAL_BUDGET_DATA_DIR,
    serverURL: ACTUAL_SERVER_URL,
    password: ACTUAL_SERVER_PASSWORD,
    verbose: false,
  });

  actualInitialized = true;
}

async function refreshBudgetCategories(state) {
  const categories = await actualApi.getCategories();
  state.categoryMap = {};
  state.categoryIdToName = {};
  state.categoryNames = [];

  for (const cat of categories) {
    if (!cat.name) continue;
    state.categoryMap[cat.name.toLowerCase()] = cat.id;
    state.categoryIdToName[cat.id] = cat.name;
    state.categoryNames.push(cat.name);
  }
}

async function switchToBudget(budgetKey) {
  const budget = BUDGETS[budgetKey];
  if (!budget) throw new Error(`Unknown budget "${budgetKey}".`);
  if (!budget.syncId) throw new Error(`${budget.label} has no sync ID configured.`);

  const state = getBudgetState(budgetKey);
  if (activeBudgetKey === budgetKey && state.ready) return state;

  const downloadOpts = budget.encryptionPassword ? { password: budget.encryptionPassword } : undefined;
  // downloadBudget closes the currently open database before it attempts to
  // find and load the requested budget. Invalidate our state first so a failed
  // switch can never leave us pointing at Actual's now-closed database.
  activeBudgetKey = null;
  state.ready = false;

  try {
    await actualApi.downloadBudget(budget.syncId, downloadOpts);
    await refreshBudgetCategories(state);

    state.ready = true;
    state.error = null;
    activeBudgetKey = budgetKey;
    return state;
  } catch (err) {
    state.error = safeCode(err);
    throw err;
  }
}

async function withBudget(budgetKey, operation) {
  const run = async () => {
    conversations.check();
    await ensureActualClient();
    try {
      const state = await switchToBudget(budgetKey);
      return await operation(state);
    } catch (err) {
      // Force the next queued operation to verify and reopen its budget. This
      // also recovers from API errors that close Actual's process-global DB.
      if (activeBudgetKey === budgetKey) {
        activeBudgetKey = null;
        getBudgetState(budgetKey).ready = false;
      }
      throw err;
    }
  };

  const result = actualQueue.then(run, run);
  actualQueue = result.catch(() => {});
  return result;
}

async function initActualBudgets() {
  for (const budget of Object.values(BUDGETS)) {
    if (!budget.syncId) continue;

    try {
      await withBudget(budget.key, async (state) => state);
      const state = getBudgetState(budget.key);
      console.log(JSON.stringify({ stage: 'initialize', route: budget.key, categories: state.categoryNames.length }));
    } catch (err) {
      const state = getBudgetState(budget.key);
      state.ready = false;
      state.error = safeCode(err);
      console.error(JSON.stringify({ stage: 'initialize', route: budget.key, code: safeCode(err) }));
    }
  }
}

async function getCategoryNamesForBudget(budgetKey) {
  try {
    return await withBudget(budgetKey, async (state) =>
      state.categoryNames.length > 0 ? state.categoryNames : BUILTIN_CATEGORIES
    );
  } catch {
    const state = getBudgetState(budgetKey);
    return state.categoryNames.length > 0 ? state.categoryNames : BUILTIN_CATEGORIES;
  }
}

function resolveCategoryName(categoryName, categoryNames) {
  if (!categoryName) return null;

  return findSingleCategoryMatch(categoryName, categoryNames);
}

function normalizeCategoryText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '');
}

function levenshteinDistance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, index) => [index]);
  for (let j = 1; j <= b.length; j++) rows[0][j] = j;

  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + cost
      );
    }
  }

  return rows[a.length][b.length];
}

function onlyMatch(matches) {
  const unique = [...new Set(matches)];
  return unique.length === 1 ? unique[0] : null;
}

function findSingleCategoryMatch(input, categoryNames) {
  const query = normalizeCategoryText(input);
  if (!query) return null;

  const normalized = categoryNames.map((category) => ({
    category,
    normalized: normalizeCategoryText(category),
  }));

  const exact = onlyMatch(
    normalized
      .filter(({ normalized: category }) => category === query)
      .map(({ category }) => category)
  );
  if (exact) return exact;

  const contains = onlyMatch(
    normalized
      .filter(({ normalized: category }) => category.includes(query) || query.includes(category))
      .map(({ category }) => category)
  );
  if (contains) return contains;

  const scored = normalized
    .map(({ category, normalized: candidate }) => ({
      category,
      score: levenshteinDistance(query, candidate),
      length: Math.max(query.length, candidate.length),
    }))
    .filter(({ score, length }) => score <= Math.max(1, Math.floor(length * 0.25)))
    .sort((a, b) => a.score - b.score);

  if (scored.length === 0) return null;

  const bestScore = scored[0].score;
  const best = scored.filter(({ score }) => score === bestScore);
  return onlyMatch(best.map(({ category }) => category));
}

function findCategoryId(state, categoryName) {
  const exact = state.categoryMap[categoryName.toLowerCase()];
  if (exact) return exact;

  const lower = categoryName.toLowerCase();
  for (const [name, id] of Object.entries(state.categoryMap)) {
    if (name.includes(lower) || lower.includes(name)) return id;
  }
  return null;
}

async function normalizeExpenseCategory(context, expense) {
  if (!expense.category) return expense;

  const categoryNames = await getCategoryNamesForBudget(context.budgetKey);
  const matched = resolveCategoryName(expense.category, categoryNames);
  if (!matched) {
    return {
      ...expense,
      category: null,
      needsCategory: true,
    };
  }

  return {
    ...expense,
    category: matched,
    needsCategory: false,
  };
}

function originFor(context, expense = {}) {
  return expense.origin || { botId: TELEGRAM_BOT_TOKEN.split(':')[0], chatId: context.chatId,
    userId: context.userId, budgetKey: context.budgetKey, messageId: context.messageId };
}

function submissionRequest(context, expense, legs, kind = 'expense') {
  return { id: submissionId(originFor(context, expense)), contextKey: pendingKey(context),
    budgetKey: context.budgetKey, budgetLabel: context.budget.label,
    configIdentity: configIdentity(ACTUAL_SERVER_URL, context.budget),
    accountLabel: legs.map(l => l.label).join(' → '), date: expense.date || context.messageDate, kind, legs };
}

async function addToActual(context, expense, account) {
  conversations.check();
  if (!context.accountKeys.some(k => context.budget.accounts[k]?.id === account?.id)) {
    throw new Error('INVALID_ACCOUNT');
  }
  return submissions.submit(submissionRequest(context, expense, [{ account: account.id, label: account.label,
    amount: Math.round(expense.amount * -100), category: expense.category,
    description: expense.description,
    userNotes: expense.notes || '',
    notes: 'Added by ' + context.user.name + ' via Telegram to ' + context.budget.label +
      (expense.notes ? ' | Notes: ' + expense.notes : '') }]));
}

async function getSpendingByCategory(budgetKey, startDate, endDate, accountIds) {
  return withBudget(budgetKey, async (state) => {
    const accounts = await actualApi.getAccounts();
    const categoryTotals = {};
    let grandTotal = 0;

    for (const account of accounts) {
      if (account.closed || account.offbudget) continue;
      if (accountIds && !accountIds.includes(account.id)) continue;

      const txns = await actualApi.getTransactions(account.id, startDate, endDate);
      for (const txn of txns) {
        if (txn.amount < 0) {
          grandTotal += txn.amount;
          const catName = (txn.category && state.categoryIdToName[txn.category]) || 'Uncategorized';
          categoryTotals[catName] = (categoryTotals[catName] || 0) + txn.amount;
        }
      }
    }

    return { categoryTotals, grandTotal };
  });
}

// ============================================================
// TELEGRAM BOT
// ============================================================

if (validateConfiguration) validateConfig();
const bot = injectedBot || new TelegramBot(TELEGRAM_BOT_TOKEN, {
  request: { timeout: 45_000 }, // Allow the 30-second poll to finish and bound a stalled send.
  polling: {
    autoStart: false,
    interval: 1000,
    params: { timeout: 30 },
  },
});

const pendingExpenses = new ConversationMap(conversations);
installTelegramRateLimits(bot, { ...rateLimitOptions, beforeSend: () => conversations.check() });

function setupSubmissions() {
  journal ||= new SubmissionJournal(process.env.BOT_DATA_DIR ||
    (process.env.ACTUAL_DATA_DIR ? join(ACTUAL_DATA_DIR, 'bot-data') : null));
  submissions ||= createSubmissionService({ api: actualApi, journal, withBudget,
    identityForBudget: key => configIdentity(ACTUAL_SERVER_URL, BUDGETS[key]),
    check: () => conversations.check(), commit: () => conversations.commit() });
}
if (injectedJournal) setupSubmissions();

async function sendSubmissionOutcome(chatId, record, options) {
  const log = { stage: 'telegram-reply', submission: record.id, route: record.budgetKey };
  console.log(JSON.stringify({ ...log, outcome: 'queued' }));
  try {
    await bot.sendMessage(chatId, outcomeText(record), options);
    console.log(JSON.stringify({ ...log, outcome: 'delivered' }));
  } catch (error) {
    if (isCancellation(error)) {
      console.log(JSON.stringify({ ...log, outcome: 'cancelled' }));
    } else {
      console.error(JSON.stringify({ ...log, outcome: 'failed', code: safeCode(error),
        status: telegramStatus(error) }));
    }
    throw error;
  }
}

const cancelWords = /^(?:\/cancel(?:@\w+)?(?:\s.*)?|\/reset(?:@\w+)?(?:\s.*)?|cancel|nevermind|never mind|forget it|forget|nvm|stop|skip|nah|no)$/i;

async function handleUpdate(label, context, args, handler) {
  const msg = args[0];
  const tracked = label === 'photo' || (label === 'message' && msg.text && !msg.text.startsWith('/')) ||
    ['/fix', '/account', '/category', '/comment', '/date'].includes(label);
  if (!tracked) return handler(...args);
  conversations.check();
  const eventId = submissionId(originFor(context));
  const prior = journal.event(eventId);
  if (prior) {
    const record = journal.get(prior.submissionId);
    if (record) await sendSubmissionOutcome(context.chatId, await submissions.submit(record), removeKeyboard());
    else if (prior.status === 'handling' && !pendingExpenses.has(pendingKey(context))) {
      await bot.sendMessage(context.chatId, 'Not added: the earlier conversation was interrupted before submission. Start a new expense.');
    }
    return;
  }
  const origin = pendingExpenses.get(pendingKey(context))?.origin || originFor(context);
  // A photo always starts its own expense, even if another input was pending.
  const linkedId = submissionId(label === 'photo' ? originFor(context) : origin);
  journal.putEvent(eventId, { submissionId: linkedId, status: 'handling' });
  try { return await handler(...args); }
  finally { journal.putEvent(eventId, { submissionId: linkedId, status: 'done' }); }
}

function safeBotHandler(label, handler) {
  return (...args) => {
    const msg = args[0];
    if (shutdownStarted) return Promise.resolve();
    const context = msg?.chat ? resolveBudgetContext(msg) : null;
    let operation;
    if (context && !context.error && cancelWords.test(msg.text?.trim() || '')) {
      // The generic message event receives slash commands too, exactly once.
      try {
        const eventId = submissionId(originFor(context));
        if (journal.event(eventId)?.cancelled) return Promise.resolve();
        journal.putEvent(eventId, { cancelled: true, status: 'done' });
        const committed = conversations.cancel(pendingKey(context));
        pendingExpenses.delete(pendingKey(context));
        operation = () => bot.sendMessage(context.chatId, committed
          ? 'Submission already started; cancellation cannot guarantee reversal. Wait for its result before using /undo.'
          : 'Cancelled the unfinished conversation. You can send a new expense now.', removeKeyboard());
      } catch (error) { operation = () => Promise.reject(error); }
    } else {
      const work = context && !context.error
        ? conversations.run(pendingKey(context), () => handleUpdate(label, context, args, handler)) : Promise.resolve().then(() => handler(...args));
      operation = () => work;
    }
    return Promise.resolve().then(operation)
      .catch(async (err) => {
        if (isCancellation(err)) return;
        console.error(`${label} handler error:`, safeCode(err));
        if (retryAfterSeconds(err) !== null) return;

        const msg = args[0];
        if (!msg?.chat?.id) return;

        try {
          const eventId = context && !context.error ? submissionId(originFor(context)) : null;
          const event = eventId && journal?.event(eventId);
          const recorded = eventId && journal?.get(event?.submissionId || event?.undoTarget || eventId);
          if (recorded) await sendSubmissionOutcome(msg.chat.id, recorded);
          else await bot.sendMessage(msg.chat.id,
            'Something went wrong before a submission was recorded. You can use /reset to reset the current conversation.'
          );
        } catch (sendErr) {
          console.error(`Failed to send ${label} error reply:`, safeCode(sendErr));
        }
      });
  };
}

function onText(pattern, label, handler) {
  bot.onText(pattern, safeBotHandler(label, handler));
}

function onMessage(event, label, handler) {
  bot.on(event, safeBotHandler(label, handler));
}

// node-telegram-bot-api may emit this if it cannot recover an update offset.
// Registering a listener prevents EventEmitter's default process crash.
bot.on('error', (err) => {
  console.error('Telegram bot error:', safeCode(err));
});

async function sendContextError(msg, contextOrError) {
  if (contextOrError?.error) {
    await bot.sendMessage(msg.chat.id, contextOrError.error);
    return true;
  }
  return false;
}

async function getContextOrReply(msg) {
  conversations.check();
  const context = resolveBudgetContext(msg);
  if (await sendContextError(msg, context)) return null;
  return context;
}

async function downloadFile(fileId) {
  const fileLink = await bot.getFileLink(fileId);

  return new Promise((resolve, reject) => {
    const getter = fileLink.startsWith('https') ? https : http;
    getter.get(fileLink, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
  });
}

async function categoryKeyboard(context) {
  const categories = await getCategoryNamesForBudget(context.budgetKey);
  const buttons = categories.map((cat) => [{ text: cat }]);
  return { reply_markup: { keyboard: buttons, one_time_keyboard: true, resize_keyboard: true } };
}

function removeKeyboard() {
  return { reply_markup: { remove_keyboard: true } };
}

function accountKeyboard(context) {
  const buttons = context.accountKeys.map((key) => {
    const account = context.budget.accounts[key];
    return [{ text: `${account.label} (${key})` }];
  });
  return { reply_markup: { keyboard: buttons, one_time_keyboard: true, resize_keyboard: true } };
}

function extractPostAmountDetails(trailingText, context) {
  const words = trailingText.trim().split(/\s+/).filter(Boolean);
  let accountKey = null;
  const noteWords = [];

  for (const word of words) {
    const normalized = word.toLowerCase().replace(/^[^\w]+|[^\w]+$/g, '');
    if (!accountKey && context.accountKeys.includes(normalized) && context.budget.accounts[normalized]) {
      accountKey = normalized;
      continue;
    }
    noteWords.push(word);
  }

  const selectedKey = accountKey || context.defaultAccountKey;
  return {
    accountKey: selectedKey,
    account: context.budget.accounts[selectedKey],
    notes: noteWords.join(' ').trim(),
  };
}

async function extractCategoryHint(text, context) {
  const hints = [];
  const hintRegex = /#([a-zA-Z0-9_]+)/g;
  let match;
  while ((match = hintRegex.exec(text)) !== null) {
    hints.push(match[1]);
  }

  const cleanText = text.replace(/#[a-zA-Z0-9_]+/g, '').replace(/\s+/g, ' ').trim();
  if (hints.length === 0) {
    return { cleanText, category: null, unmatchedHints: [] };
  }

  const categories = await getCategoryNamesForBudget(context.budgetKey);
  const matches = hints
    .map((hint) => ({ hint, category: findSingleCategoryMatch(hint, categories) }))
    .filter(({ category }) => category);
  const matchedCategories = [...new Set(matches.map(({ category }) => category))];

  return {
    cleanText,
    category: matchedCategories.length === 1 ? matchedCategories[0] : null,
    hints,
    matchedCategories,
    unmatchedHints: hints.filter((hint) => !findSingleCategoryMatch(hint, categories)),
    ambiguous: hints.length > 0 && matchedCategories.length !== 1,
  };
}

function describeCategoryHintProblem(categoryHint, budgetLabel) {
  const hints = categoryHint.hints?.map((hint) => '#' + hint).join(', ') || 'that hashtag';
  if (categoryHint.matchedCategories?.length > 1) {
    return `${hints} matched multiple categories in ${budgetLabel}. Pick one:`;
  }
  return `I couldn't match ${hints} to one clear category in ${budgetLabel}. Pick one:`;
}

function parseTransfer(text, context) {
  const lower = text.toLowerCase().trim();
  if (!lower.startsWith('transfer')) return null;

  const parts = lower.replace('transfer', '').trim().split(/\s+/);
  if (parts.length < 3) return null;

  const amount = parseFloat(parts[0]);
  if (isNaN(amount) || amount <= 0) return null;

  const fromKey = parts[1];
  const toKey = parts[2];
  const from = context.budget.accounts[fromKey];
  const to = context.budget.accounts[toKey];

  if (!from || !to || fromKey === toKey) return null;
  if (!context.accountKeys.includes(fromKey) || !context.accountKeys.includes(toKey)) {
    return { error: 'That transfer uses an account you do not have access to in this chat.' };
  }

  return { amount, from, fromKey, to, toKey };
}

async function confirmExpense(context, expense, account) {
  const result = await addToActual(context, expense, account);
  await sendSubmissionOutcome(context.chatId, result, removeKeyboard());
}

function getPendingExpense(context) {
  return pendingExpenses.get(pendingKey(context));
}

function parseCorrectionAmount(value) {
  const normalized = String(value || '').trim().replace(/^\$/, '').replace(/,/g, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;

  const amount = Number(normalized);
  return Number.isFinite(amount) && amount > 0 && amount < 100000 ? amount : null;
}

function findAccountKey(input, context) {
  const text = String(input || '').trim().toLowerCase();
  return context.accountKeys.find((key) => {
    const account = context.budget.accounts[key];
    const label = `${account.label} (${key})`.toLowerCase();
    return text === key || text === account.label.toLowerCase() || text === label;
  });
}

async function promptPendingExpense(context, pending) {
  if (pending.step === 'category') {
    const amount = pending.amount ? `$${pending.amount.toFixed(2)} for ` : '';
    await bot.sendMessage(
      context.chatId,
      `${amount}"${pending.description}". What category?`,
      await categoryKeyboard(context)
    );
    return;
  }

  if (pending.step === 'amount') {
    await bot.sendMessage(
      context.chatId,
      pending.category
        ? `Category: ${pending.category}. How much was it?`
        : `How much was "${pending.description}"?`,
      removeKeyboard()
    );
    return;
  }

  if (pending.step === 'account') {
    await bot.sendMessage(context.chatId, 'Which account?', accountKeyboard(context));
  }
}

async function advancePendingExpense(context, pending) {
  if (pending.step === 'category') {
    if (pending.needsAmount) {
      pending.step = 'amount';
      await promptPendingExpense(context, pending);
      return;
    }
  }

  if (pending.step === 'amount') {
    if (pending.needsCategory) {
      pending.step = 'category';
      await promptPendingExpense(context, pending);
      return;
    }
  }

  if (pending.step === 'account') {
    const key = pendingKey(context);
    pendingExpenses.delete(key);
    await confirmExpense(context, pending, pending.account);
    return;
  }

  if (pending.step === 'category' || pending.step === 'amount') {
    const key = pendingKey(context);
    pendingExpenses.delete(key);
    await confirmExpense(context, pending, pending.account);
  }
}

async function applyPendingCorrection(context, type, value) {
  const key = pendingKey(context);
  const pending = getPendingExpense(context);
  if (!pending) {
    await bot.sendMessage(context.chatId, 'There is no active expense conversation to update.');
    return;
  }

  if (type === 'amount') {
    const amount = parseCorrectionAmount(value);
    if (!amount) {
      await bot.sendMessage(context.chatId, 'That does not look like a valid amount. Try /fix $12.50.');
      return;
    }
    pending.amount = amount;
    pending.needsAmount = false;
    await bot.sendMessage(context.chatId, `Amount updated to $${amount.toFixed(2)}.`);
    if (pending.step === 'amount') await advancePendingExpense(context, pending);
    else await promptPendingExpense(context, pending);
    return;
  }

  if (type === 'account') {
    const accountKey = findAccountKey(value, context);
    if (!accountKey) {
      await bot.sendMessage(
        context.chatId,
        `I couldn't find that account. Choose one of: ${context.accountKeys.join(', ')}`
      );
      return;
    }
    pending.accountKey = accountKey;
    pending.account = context.budget.accounts[accountKey];
    await bot.sendMessage(context.chatId, `Account updated to ${pending.account.label}.`);
    if (pending.step === 'account') await advancePendingExpense(context, pending);
    else await promptPendingExpense(context, pending);
    return;
  }

  if (type === 'category') {
    const categories = await getCategoryNamesForBudget(context.budgetKey);
    conversations.check();
    const selected = resolveCategoryName(String(value || '').trim().replace(/^#/, ''), categories);
    if (!selected) {
      await bot.sendMessage(
        context.chatId,
        `I couldn't find one clear category for "${value}". Try again:`,
        await categoryKeyboard(context)
      );
      return;
    }
    pending.category = selected;
    pending.needsCategory = false;
    if (pending.description && pending.description !== 'expense') {
      learnKeyword(context.budgetKey, pending.description, selected);
    }
    await bot.sendMessage(context.chatId, `Category updated to ${selected}.`);
    if (pending.step === 'category') await advancePendingExpense(context, pending);
    else await promptPendingExpense(context, pending);
    return;
  }

  if (type === 'comment') {
    const comment = String(value || '').trim();
    if (!comment) {
      await bot.sendMessage(context.chatId, 'Please include the comment after /comment.');
      return;
    }
    pending.notes = comment;
    await bot.sendMessage(context.chatId, 'Comment updated.');
    await promptPendingExpense(context, pending);
    return;
  }

  if (type === 'date') {
    const date = parseDateInput(value);
    if (!date) {
      await bot.sendMessage(context.chatId, 'I could not understand that date. Try /date today or /date 30/5.');
      return;
    }
    pending.date = date;
    await bot.sendMessage(context.chatId, `Date updated to ${date}.`);
    await promptPendingExpense(context, pending);
  }
}

// ============================================================
// DATE HELPERS
// ============================================================

function getMonthRanges() {
  const now = new Date();
  const thisMonthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  const today = localDate(now);

  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const lastMonthStart = `${lastMonth.getFullYear()}-${String(lastMonth.getMonth() + 1).padStart(2, '0')}-01`;
  const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0);
  const lastMonthEndStr = localDate(lastMonthEnd);
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  return {
    thisMonth: { start: thisMonthStart, end: today, label: monthNames[now.getMonth()] },
    lastMonth: { start: lastMonthStart, end: lastMonthEndStr, label: monthNames[lastMonth.getMonth()] },
  };
}

function getWeekRange() {
  const now = new Date();
  const day = now.getDay();
  const monday = new Date(now);
  monday.setDate(now.getDate() - (day === 0 ? 6 : day - 1));

  return {
    start: localDate(monday),
    end: localDate(now),
    label: 'this week',
  };
}

// ============================================================
// QUERY HELPERS
// ============================================================

const QUERY_SIGNALS = [
  'how much',
  'what did',
  'what do',
  "what's",
  'whats',
  'show me',
  'tell me',
  'total',
  'spending',
  'spent',
  'summary',
  'breakdown',
  'biggest',
  'top',
  'highest',
  'compare',
  'versus',
  'vs',
];

const PERSONAL_WORDS = ['i ', "i've", 'my ', 'me ', 'mine'];

function detectPeriod(text) {
  if (/today|tonight/i.test(text)) {
    const today = localDate();
    return { start: today, end: today, label: 'today' };
  }
  if (/this week|past week|last 7/i.test(text)) return getWeekRange();
  if (/last month|previous month/i.test(text)) return getMonthRanges().lastMonth;
  return getMonthRanges().thisMonth;
}

async function detectQueryCategory(context, text) {
  const lower = text.toLowerCase();
  const categories = await getCategoryNamesForBudget(context.budgetKey);

  for (const cat of categories) {
    if (lower.includes(cat.toLowerCase())) return cat;
  }

  for (const cat of categories) {
    const words = cat.toLowerCase().split(/[\s&]+/);
    for (const word of words) {
      if (word.length > 3 && lower.includes(word)) return cat;
    }
  }

  return null;
}

function getAccountIds(context, keys) {
  return keys.map((key) => context.budget.accounts[key]?.id).filter(Boolean);
}

async function handleNaturalQuery(context, text) {
  const lower = text.toLowerCase();
  const isQuery = QUERY_SIGNALS.some((signal) => lower.includes(signal));
  if (!isQuery) return false;

  const isPersonal = PERSONAL_WORDS.some((word) => lower.includes(word));
  const accountIds = isPersonal ? getAccountIds(context, context.personalAccountKeys) : null;
  const who = isPersonal ? context.user.name : context.budget.label;
  const period = detectPeriod(lower);
  const category = await detectQueryCategory(context, lower);
  const wantsBiggest = /biggest|top|highest|most|largest/i.test(lower);
  const wantsComparison = /vs|versus|compare|compared|last month/i.test(lower);

  try {
    const data = await getSpendingByCategory(context.budgetKey, period.start, period.end, accountIds);

    if (Object.keys(data.categoryTotals).length === 0) {
      await bot.sendMessage(context.chatId, `No spending found for ${who} (${period.label}).`);
      return true;
    }

    if (category) {
      const amt = Math.abs((data.categoryTotals[category] || 0) / 100);

      if (wantsComparison) {
        const { lastMonth } = getMonthRanges();
        const lastData = await getSpendingByCategory(context.budgetKey, lastMonth.start, lastMonth.end, accountIds);
        const lastAmt = Math.abs((lastData.categoryTotals[category] || 0) / 100);
        const diff = amt - lastAmt;
        const arrow = diff > 0 ? 'up' : diff < 0 ? 'down' : 'same';

        await bot.sendMessage(
          context.chatId,
          `${who} - ${category}:\n\n` +
            `${period.label}: $${amt.toFixed(2)} (${arrow} $${Math.abs(diff).toFixed(2)})\n` +
            `Last month: $${lastAmt.toFixed(2)}`
        );
      } else {
        await bot.sendMessage(context.chatId, `${who} - ${category} (${period.label}): $${amt.toFixed(2)}`);
      }
      return true;
    }

    if (wantsBiggest) {
      const top3 = Object.entries(data.categoryTotals)
        .sort((a, b) => a[1] - b[1])
        .slice(0, 3)
        .map(([cat, amt], index) => `${index + 1}. ${cat}: $${(Math.abs(amt) / 100).toFixed(2)}`);

      await bot.sendMessage(context.chatId, `${who} - biggest expenses (${period.label}):\n\n${top3.join('\n')}`);
      return true;
    }

    const lines = Object.entries(data.categoryTotals)
      .sort((a, b) => a[1] - b[1])
      .map(([cat, amt]) => `- ${cat}: $${(Math.abs(amt) / 100).toFixed(2)}`);

    await bot.sendMessage(
      context.chatId,
      `${who} - spending (${period.label}):\n\n${lines.join('\n')}\n\nTotal: $${(
        Math.abs(data.grandTotal) / 100
      ).toFixed(2)}`
    );
    return true;
  } catch (err) {
    console.error(`NLQ error for ${context.budget.label}:`, safeCode(err));
    await bot.sendMessage(context.chatId, `Failed to fetch spending data for ${context.budget.label}.`);
    return true;
  }
}

// ============================================================
// COMMANDS
// ============================================================

onText(/\/start/, '/start', async (msg) => {
  const context = await getContextOrReply(msg);
  if (!context) return;

  await bot.sendMessage(
    msg.chat.id,
    `Hey! I'm your budget bot.\n\n` +
      `This chat routes to: ${context.budget.label}\n\n` +
      `Text expenses like:\n` +
      `"lunch 12.50"\n` +
      `"uber to office 8"\n` +
      `"30/5 groceries 45.30 credit weekly shop #grocery"\n\n` +
      `Format: optional date, payee, amount, then optional account, notes, and #category.\n` +
      `The date can also go at the back.\n\n` +
      `Use a hashtag as a category hint:\n` +
      `"grab 12 #transport"\n\n` +
      `Private chats update personal budget files. The configured family group updates the shared family file.\n\n` +
      `Commands: /today, /month, /spend, /fixed, /undo, /reset (/cancel), /fix, /account, /category, /comment, /date, /accounts, /categories, /help`
  );
});

onText(/\/categories/, '/categories', async (msg) => {
  const context = await getContextOrReply(msg);
  if (!context) return;

  const categories = await getCategoryNamesForBudget(context.budgetKey);
  await bot.sendMessage(msg.chat.id, `${context.budget.label} categories:\n\n${categories.map((c) => '- ' + c).join('\n')}`);
});

onText(/\/accounts/, '/accounts', async (msg) => {
  const context = await getContextOrReply(msg);
  if (!context) return;

  const lines = context.accountKeys.map((key) => {
    const account = context.budget.accounts[key];
    const isDefault = key === context.defaultAccountKey ? ' (default)' : '';
    return `- "${key}" -> ${account.label}${isDefault}`;
  });

  await bot.sendMessage(
    msg.chat.id,
    `${context.budget.label} accounts for ${context.user.name}:\n\n${lines.join('\n')}\n\n` +
      `Add the keyword at the end of your message to pick an account. No keyword uses your default.`
  );
});

onText(/^\/fix(?:@\w+)?(?:\s+(.+))?\s*$/i, '/fix', async (msg, match) => {
  const context = await getContextOrReply(msg);
  if (!context) return;
  await applyPendingCorrection(context, 'amount', match?.[1]);
});

onText(/^\/account(?:@\w+)?(?:\s+(.+))?\s*$/i, '/account', async (msg, match) => {
  const context = await getContextOrReply(msg);
  if (!context) return;
  await applyPendingCorrection(context, 'account', match?.[1]);
});

onText(/^\/category(?:@\w+)?(?:\s+(.+))?\s*$/i, '/category', async (msg, match) => {
  const context = await getContextOrReply(msg);
  if (!context) return;
  await applyPendingCorrection(context, 'category', match?.[1]);
});

onText(/^\/comment(?:@\w+)?(?:\s+(.+))?\s*$/i, '/comment', async (msg, match) => {
  const context = await getContextOrReply(msg);
  if (!context) return;
  await applyPendingCorrection(context, 'comment', match?.[1]);
});

onText(/^\/date(?:@\w+)?(?:\s+(.+))?\s*$/i, '/date', async (msg, match) => {
  const context = await getContextOrReply(msg);
  if (!context) return;
  await applyPendingCorrection(context, 'date', match?.[1]);
});

onText(/\/help/, '/help', async (msg) => {
  const context = await getContextOrReply(msg);
  if (!context) return;

  await bot.sendMessage(
    msg.chat.id,
    `This chat updates ${context.budget.label}.\n\n` +
      `EXPENSE SYNTAX\n` +
      `<date optional> <payee> <amount> <account optional> <notes optional> #<category optional>\n\n` +
      `Examples:\n` +
      `lunch 12.50\n` +
      `30/5 lunch 12.50 credit\n` +
      `coffee 5.50 yesterday\n` +
      `Starbucks 6.20 credit team coffee #food\n` +
      `grab 12 #transport\n\n` +
      `Dates can be at the front or back: 30/5, 30 May, today, yesterday, or 5 days ago. ` +
      `No account keyword uses your configured default account. Hashtags are category hints matched against this budget's Actual categories.\n\n` +
      `TRANSFERS\n` +
      `transfer <amount> <from account> <to account>\n` +
      `Example: transfer 500 savings credit\n\n` +
      `QUESTIONS\n` +
      `Ask: "what did I spend today?", "how much did we spend this week?", or "how much on food this month?"\n\n` +
      `COMMANDS\n` +
      `/today · /month · /spend [category] · /fixed · /undo\n` +
      `/accounts · /categories · /help\n` +
      `/reset or /cancel — discard the pending conversation\n\n` +
      `WHILE I AM ASKING A FOLLOW-UP\n` +
      `Reply with the amount, category, or account I asked for. You can also use:\n` +
      `/fix $12.50 · /account pip · /category groceries\n` +
      `/comment team lunch · /date 30/5\n` +
      `A standalone amount (such as $12.50) updates the amount, and #groceries updates the category. ` +
      `Say cancel, nevermind, nvm, forget it, stop, skip, nah, or no to abandon it.`
  );
});

onText(/\/today/, '/today', async (msg) => {
  const context = await getContextOrReply(msg);
  if (!context) return;

  let reply;
  try {
    const today = localDate();
    reply = await withBudget(context.budgetKey, async () => {
      const accounts = await actualApi.getAccounts();
      let total = 0;
      const entries = [];

      for (const account of accounts) {
        if (account.closed || account.offbudget) continue;
        const txns = await actualApi.getTransactions(account.id, today, today);
        for (const txn of txns) {
          if (txn.amount < 0) {
            total += txn.amount;
            entries.push(`- ${txn.imported_payee || txn.payee_name || 'Unknown'}: $${(Math.abs(txn.amount) / 100).toFixed(2)}`);
          }
        }
      }

      if (entries.length === 0) return `No expenses today yet in ${context.budget.label}.`;
      return `${context.budget.label} today's expenses:\n\n${entries.join('\n')}\n\nTotal: $${(Math.abs(total) / 100).toFixed(2)}`;
    });
  } catch (err) {
    if (isCancellation(err)) return;
    console.error('Error fetching today:', safeCode(err));
    reply = `Failed to fetch today's expenses for ${context.budget.label}.`;
  }
  await bot.sendMessage(msg.chat.id, reply);
});

onText(/\/month/, '/month', async (msg) => {
  const context = await getContextOrReply(msg);
  if (!context) return;

  try {
    const { thisMonth } = getMonthRanges();
    const data = await getSpendingByCategory(context.budgetKey, thisMonth.start, thisMonth.end);

    if (data.grandTotal === 0) {
      await bot.sendMessage(msg.chat.id, `No expenses this month yet in ${context.budget.label}.`);
      return;
    }

    const breakdown = Object.entries(data.categoryTotals)
      .sort((a, b) => a[1] - b[1])
      .map(([cat, amt]) => `- ${cat}: $${(Math.abs(amt) / 100).toFixed(2)}`)
      .join('\n');

    await bot.sendMessage(
      msg.chat.id,
      `${context.budget.label} ${thisMonth.label} spending:\n\n${breakdown}\n\nTotal: $${(
        Math.abs(data.grandTotal) / 100
      ).toFixed(2)}`
    );
  } catch (err) {
    console.error('Error fetching month:', safeCode(err));
    await bot.sendMessage(msg.chat.id, `Failed to fetch this month's expenses for ${context.budget.label}.`);
  }
});

onText(/\/spend(.*)/, '/spend', async (msg, match) => {
  const context = await getContextOrReply(msg);
  if (!context) return;

  const query = (match[1] || '').trim().toLowerCase();
  const { thisMonth, lastMonth } = getMonthRanges();

  try {
    const thisData = await getSpendingByCategory(context.budgetKey, thisMonth.start, thisMonth.end);
    const lastData = await getSpendingByCategory(context.budgetKey, lastMonth.start, lastMonth.end);
    const categories = await getCategoryNamesForBudget(context.budgetKey);

    if (query) {
      const matchedCat =
        Object.keys(thisData.categoryTotals).find((cat) => cat.toLowerCase().includes(query)) ||
        Object.keys(lastData.categoryTotals).find((cat) => cat.toLowerCase().includes(query)) ||
        categories.find((cat) => cat.toLowerCase().includes(query));

      if (!matchedCat) {
        await bot.sendMessage(msg.chat.id, `No category matching "${query}". Type /categories to see available categories.`);
        return;
      }

      const thisAmt = Math.abs((thisData.categoryTotals[matchedCat] || 0) / 100);
      const lastAmt = Math.abs((lastData.categoryTotals[matchedCat] || 0) / 100);

      if (thisAmt === 0 && lastAmt === 0) {
        await bot.sendMessage(msg.chat.id, `${matchedCat}: no spending logged this month or last month.`);
        return;
      }

      const diff = thisAmt - lastAmt;
      const arrow = diff > 0 ? 'up' : diff < 0 ? 'down' : 'same';
      const diffStr = diff !== 0 ? ` (${arrow} $${Math.abs(diff).toFixed(2)})` : '';

      await bot.sendMessage(
        msg.chat.id,
        `${context.budget.label} - ${matchedCat}:\n\n` +
          `${thisMonth.label}: $${thisAmt.toFixed(2)}${diffStr}\n` +
          `${lastMonth.label}: $${lastAmt.toFixed(2)}`
      );
      return;
    }

    if (Object.keys(thisData.categoryTotals).length === 0) {
      await bot.sendMessage(msg.chat.id, `No expenses this month yet in ${context.budget.label}.`);
      return;
    }

    const lines = Object.entries(thisData.categoryTotals)
      .sort((a, b) => a[1] - b[1])
      .map(([cat, amt]) => {
        const thisAmt = Math.abs(amt / 100);
        const lastAmt = Math.abs((lastData.categoryTotals[cat] || 0) / 100);
        const diff = thisAmt - lastAmt;
        const arrow = diff > 0 ? 'up' : diff < 0 ? 'down' : '';
        return `- ${cat}: $${thisAmt.toFixed(2)} ${arrow}`.trim();
      });

    await bot.sendMessage(
      msg.chat.id,
      `${context.budget.label} ${thisMonth.label} spending (vs ${lastMonth.label}):\n\n${lines.join('\n')}\n\nTotal: $${(
        Math.abs(thisData.grandTotal) / 100
      ).toFixed(2)}\n\nDrill into any category: /spend grocery`
    );
  } catch (err) {
    console.error('Error in /spend:', safeCode(err));
    await bot.sendMessage(msg.chat.id, `Failed to fetch spending data for ${context.budget.label}.`);
  }
});

const FIXED_CATEGORIES = ['Rent', 'Utilities', 'Insurance'];

onText(/\/fixed/, '/fixed', async (msg) => {
  const context = await getContextOrReply(msg);
  if (!context) return;

  try {
    const { thisMonth } = getMonthRanges();
    const data = await getSpendingByCategory(context.budgetKey, thisMonth.start, thisMonth.end);
    let fixedTotal = 0;
    const lines = [];

    for (const cat of FIXED_CATEGORIES) {
      const matched = Object.keys(data.categoryTotals).find((name) => name.toLowerCase() === cat.toLowerCase());
      const amt = matched ? Math.abs(data.categoryTotals[matched] / 100) : 0;
      fixedTotal += amt;
      lines.push(`- ${cat}: $${amt.toFixed(2)}${amt === 0 ? ' (not logged yet)' : ''}`);
    }

    await bot.sendMessage(
      msg.chat.id,
      `${context.budget.label} fixed monthly expenses (${thisMonth.label}):\n\n${lines.join('\n')}\n\nFixed total: $${fixedTotal.toFixed(2)}`
    );
  } catch (err) {
    console.error('Error in /fixed:', safeCode(err));
    await bot.sendMessage(msg.chat.id, `Failed to fetch fixed expenses for ${context.budget.label}.`);
  }
});

onText(/^\/undo(?:@\w+)?\s*$/i, '/undo', async (msg) => {
  const context = await getContextOrReply(msg);
  if (!context) return;
  const eventId = submissionId(originFor(context));
  const previous = journal.event(eventId);
  const last = previous ? journal.get(previous.undoTarget) : submissions.latest(pendingKey(context));
  if (!previous) journal.putEvent(eventId, { undoTarget: last?.id || null, status: 'done' });
  if (!last) {
    await bot.sendMessage(context.chatId, 'Nothing proven to undo in this chat.');
    return;
  }
  const result = await submissions.undo(last.id, pendingKey(context));
  await sendSubmissionOutcome(context.chatId, result);
});

onText(/\/tag(.*)/, '/tag', async (msg) => {
  await bot.sendMessage(
    msg.chat.id,
    'Tags are no longer stored. Use hashtags as category hints instead, like "grab 12 #transport".'
  );
});

// ============================================================
// AUTOMATED MESSAGES
// ============================================================

function resolveScheduledBudgetKey(chatId, configuredBudgetKey) {
  if (configuredBudgetKey && BUDGETS[configuredBudgetKey]) return configuredBudgetKey;
  if (FAMILY_GROUP_CHAT_ID && String(chatId) === String(FAMILY_GROUP_CHAT_ID)) return 'family';

  const matchingUser = Object.entries(USERS).find(([userId]) => String(userId) === String(chatId));
  if (matchingUser) return matchingUser[1].personalBudgetKey;

  return 'family';
}

function startWeeklySummary() {
  if (!WEEKLY_SUMMARY_CHAT_ID) {
    console.log('Weekly summary disabled (WEEKLY_SUMMARY_CHAT_ID not set).');
    return;
  }

  const budgetKey = resolveScheduledBudgetKey(WEEKLY_SUMMARY_CHAT_ID, process.env.WEEKLY_SUMMARY_BUDGET_KEY || process.env.WEEKLY_SUMMARY_BUDGET);
  let lastSummaryDate = '';

  timers.push(setInterval(async () => {
    const now = new Date();
    const todayStr = localDate(now);
    if (now.getDay() !== 0 || now.getHours() !== 20) return;
    if (lastSummaryDate === todayStr) return;

    lastSummaryDate = todayStr;

    try {
      const week = getWeekRange();
      const data = await getSpendingByCategory(budgetKey, week.start, week.end);
      if (Object.keys(data.categoryTotals).length === 0) return;

      const lines = Object.entries(data.categoryTotals)
        .sort((a, b) => a[1] - b[1])
        .map(([cat, amt]) => `- ${cat}: $${(Math.abs(amt) / 100).toFixed(2)}`);

      await bot.sendMessage(
        WEEKLY_SUMMARY_CHAT_ID,
        `${BUDGETS[budgetKey].label} weekly spending summary (${week.start} to ${week.end}):\n\n${lines.join('\n')}\n\nTotal: $${(
          Math.abs(data.grandTotal) / 100
        ).toFixed(2)}`
      );
    } catch (err) {
      console.error('Weekly summary error:', safeCode(err));
    }
  }, 60 * 60 * 1000));

  console.log(`Weekly summary enabled for ${BUDGETS[budgetKey]?.label || budgetKey} (Sunday 8 PM).`);
}

function startDailyNudge() {
  const chatId = DAILY_NUDGE_CHAT_ID || WEEKLY_SUMMARY_CHAT_ID;
  if (!chatId) {
    console.log('Daily nudge disabled (DAILY_NUDGE_CHAT_ID or WEEKLY_SUMMARY_CHAT_ID not set).');
    return;
  }

  const budgetKey = resolveScheduledBudgetKey(chatId, process.env.DAILY_NUDGE_BUDGET_KEY || process.env.DAILY_NUDGE_BUDGET);
  let lastNudgeDate = '';

  timers.push(setInterval(async () => {
    const now = new Date();
    const todayStr = localDate(now);
    if (now.getHours() !== 22) return;
    if (lastNudgeDate === todayStr) return;

    lastNudgeDate = todayStr;

    try {
      const todayStats = await withBudget(budgetKey, async () => {
        const accounts = await actualApi.getAccounts();
        let todayTotal = 0;
        let todayCount = 0;

        for (const account of accounts) {
          if (account.closed || account.offbudget) continue;
          const txns = await actualApi.getTransactions(account.id, todayStr, todayStr);
          for (const txn of txns) {
            if (txn.amount < 0) {
              todayTotal += txn.amount;
              todayCount++;
            }
          }
        }

        return { todayTotal, todayCount };
      });

      const { thisMonth } = getMonthRanges();
      const monthData = await getSpendingByCategory(budgetKey, thisMonth.start, thisMonth.end);
      const monthTotal = Math.abs(monthData.grandTotal / 100);

      if (todayStats.todayCount === 0) {
        await bot.sendMessage(chatId, `${BUDGETS[budgetKey].label}: no expenses logged today. Month so far: $${monthTotal.toFixed(2)}`);
      } else {
        const todayAmt = Math.abs(todayStats.todayTotal / 100);
        await bot.sendMessage(
          chatId,
          `${BUDGETS[budgetKey].label}: today $${todayAmt.toFixed(2)} across ${todayStats.todayCount} expense${todayStats.todayCount > 1 ? 's' : ''}. Month so far: $${monthTotal.toFixed(2)}`
        );
      }
    } catch (err) {
      console.error('Daily nudge error:', safeCode(err));
    }
  }, 15 * 60 * 1000));

  console.log(`Daily nudge enabled for ${BUDGETS[budgetKey]?.label || budgetKey} (10 PM).`);
}

// ============================================================
// PHOTO HANDLER
// ============================================================

onMessage('photo', 'photo', async (msg) => {
  const context = await getContextOrReply(msg);
  if (!context) return;
  pendingExpenses.delete(pendingKey(context));

  await bot.sendMessage(context.chatId, `Reading your receipt for ${context.budget.label}...`);

  try {
    const photo = msg.photo[msg.photo.length - 1];
    const imageBuffer = await (downloadReceipt || downloadFile)(photo.file_id);
    let result = await parseReceipt(imageBuffer, context.budgetKey);

    if (result.error) {
      await bot.sendMessage(context.chatId, `Could not read receipt: ${result.error}`);
      return;
    }

    conversations.check();
    result = await normalizeExpenseCategory(context, result);
    result.origin = originFor(context);
    result.date ||= context.messageDate;
    const defaultAccount = context.budget.accounts[context.defaultAccountKey];
    if (!result.needsAmount && !result.needsCategory) {
      await confirmExpense(context, result, defaultAccount);
      return;
    }
    pendingExpenses.set(pendingKey(context), {
      ...result,
      step: result.needsAmount ? 'amount' : result.needsCategory ? 'category' : 'account',
      accountKey: context.defaultAccountKey,
      account: defaultAccount,
    });

    if (result.needsAmount) {
      await bot.sendMessage(context.chatId, `I found "${result.description}" but could not read the total.\n\nHow much was it?`);
      return;
    }

    if (result.needsCategory) {
      await bot.sendMessage(
        context.chatId,
        `Got $${result.amount.toFixed(2)} from "${result.description}" but not sure about the category.\n\nPick one:`,
        await categoryKeyboard(context)
      );
      return;
    }

    await bot.sendMessage(
      context.chatId,
      `Got $${result.amount.toFixed(2)} | ${result.category} | "${result.description}"\n\nWhich account?`,
      accountKeyboard(context)
    );
  } catch (err) {
    if (isCancellation(err)) return;
    if (journal.get(submissionId(originFor(context)))) throw err;
    console.error('Photo handler error:', safeCode(err));
    await bot.sendMessage(context.chatId, 'Something went wrong reading that receipt. Try again or type the expense manually.');
  }
});

// ============================================================
// TEXT MESSAGE HANDLER
// ============================================================

onMessage('message', 'message', async (msg) => {
  if (!msg.text || msg.text.startsWith('/')) return;
  if (msg.photo) return;

  const context = await getContextOrReply(msg);
  if (!context) return;

  const key = pendingKey(context);
  const pending = pendingExpenses.get(key);

  if (pending) {
    const cancelWords = ['cancel', 'nevermind', 'never mind', 'forget it', 'forget', 'nvm', 'stop', 'skip', 'nah', 'no'];
    if (cancelWords.includes(msg.text.trim().toLowerCase())) {
      pendingExpenses.delete(key);
      await bot.sendMessage(context.chatId, 'Cancelled.', removeKeyboard());
      return;
    }

    const trimmedText = msg.text.trim();
    if (/^\$?\d+(?:\.\d{1,2})?$/.test(trimmedText.replace(/,/g, ''))) {
      await applyPendingCorrection(context, 'amount', trimmedText);
      return;
    }

    if (/^#\S+$/.test(trimmedText)) {
      await applyPendingCorrection(context, 'category', trimmedText);
      return;
    }

    if (pending.step === 'account') {
      const selectedKey = findAccountKey(msg.text, context);
      if (!selectedKey) {
        await bot.sendMessage(context.chatId, 'Please choose an account from the list.', accountKeyboard(context));
        return;
      }
      await applyPendingCorrection(context, 'account', msg.text);
      return;
    }

    if (pending.step === 'amount') {
      const amount = parseFloat(msg.text.replace(/[^0-9.]/g, ''));
      if (isNaN(amount) || amount <= 0) {
        await bot.sendMessage(context.chatId, 'That does not look like a number. How much was it?');
        return;
      }

      pending.amount = amount;
      pending.needsAmount = false;
      await advancePendingExpense(context, pending);
      return;
    }

    if (pending.step === 'category') {
      await applyPendingCorrection(context, 'category', msg.text.trim());
      return;
    }
  }

  const wasQuery = await handleNaturalQuery(context, msg.text);
  if (wasQuery) return;

  const transfer = parseTransfer(msg.text, context);
  if (transfer?.error) {
    await bot.sendMessage(context.chatId, transfer.error);
    return;
  }

  if (transfer) {
    const notes = 'Transfer by ' + context.user.name + ' via Telegram to ' + context.budget.label;
    const result = await submissions.submit(submissionRequest(context, {}, [
      { account: transfer.from.id, label: transfer.from.label, amount: -Math.round(transfer.amount * 100),
        category: null, description: 'Transfer to ' + transfer.to.label, notes },
      { account: transfer.to.id, label: transfer.to.label, amount: Math.round(transfer.amount * 100),
        category: null, description: 'Transfer from ' + transfer.from.label, notes },
    ], 'transfer'));
    await sendSubmissionOutcome(context.chatId, result);
    return;
  }

  const categoryHint = await extractCategoryHint(msg.text, context);
  let expense = parseExpenseText(categoryHint.cleanText, context.budgetKey);
  if (expense.invalidDate) {
    await bot.sendMessage(context.chatId, 'Not added: invalid calendar date. Use a valid date at the beginning or end of the expense.');
    return;
  }
  const postAmountDetails = extractPostAmountDetails(expense.trailingText || '', context);
  const account = postAmountDetails.account;
  expense.origin = originFor(context);
  expense.date ||= context.messageDate;
  expense.notes = postAmountDetails.notes;

  if (categoryHint.category) {
    expense.category = categoryHint.category;
    expense.needsCategory = false;
  } else if (categoryHint.ambiguous) {
    expense.category = null;
    expense.needsCategory = true;
  }

  expense = await normalizeExpenseCategory(context, expense);

  if (expense.needsAmount && expense.needsCategory) {
    pendingExpenses.set(key, { ...expense, account, step: 'category' });
    await bot.sendMessage(
      context.chatId,
      categoryHint.ambiguous
        ? describeCategoryHintProblem(categoryHint, context.budget.label)
        : `I couldn't match a category for "${expense.description}". Pick one from ${context.budget.label}:`,
      await categoryKeyboard(context)
    );
    return;
  }

  if (expense.needsAmount) {
    pendingExpenses.set(key, { ...expense, account, step: 'amount' });
    await bot.sendMessage(context.chatId, `Got it, "${expense.description}" under ${expense.category} (${account.label}). How much?`);
    return;
  }

  if (expense.needsCategory) {
    pendingExpenses.set(key, { ...expense, account, step: 'category' });
    await bot.sendMessage(
      context.chatId,
      categoryHint.ambiguous
        ? `$${expense.amount.toFixed(2)} for "${expense.description}" (${account.label}). ${describeCategoryHintProblem(categoryHint, context.budget.label)}`
        : `$${expense.amount.toFixed(2)} for "${expense.description}" (${account.label}). What category?`,
      await categoryKeyboard(context)
    );
    return;
  }

  await confirmExpense(context, expense, account);
});

// ============================================================
// STARTUP
// ============================================================

let shutdownStarted = false;

async function shutdown(signal) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  timers.forEach(clearInterval);
  console.log(`Received ${signal}; shutting down...`);

  try {
    await bot.stopPolling({ cancel: true, reason: `${signal} shutdown` });
  } catch (err) {
    console.error('Failed to stop Telegram polling cleanly:', safeCode(err));
  }

  // Let the current Actual operation finish before closing its process-global
  // database. Actual recommends shutdown() so cached files are left clean.
  await conversations.drain();
  await submissions?.drain();
  await actualQueue.catch(() => {});
  if (actualInitialized) {
    try {
      await actualApi.shutdown();
    } catch (err) {
      console.error('Failed to close Actual Budget cleanly:', safeCode(err));
    }
  }
  journal?.close();
  releaseCache?.();
}

async function main() {
  setupSubmissions();
  journal.compact();
  releaseCache = acquireLock(ACTUAL_BUDGET_DATA_DIR, 'telegram-writer.lock');
  console.log('Starting Budget Bot...');
  console.log('---');

  const visionOk = initVision();
  if (!visionOk) console.log('Receipt scanning disabled. Set GOOGLE_APPLICATION_CREDENTIALS to enable.');

  for (const budgetKey of Object.keys(BUDGETS)) {
    loadLearnedKeywords(budgetKey);
  }

  await initActualBudgets();
  await submissions.recover({ startup: true });
  timers.push(setInterval(() => {
    submissions.recover().catch(error => console.error('Recovery failed:', safeCode(error)));
  }, 15_000));

  startWeeklySummary();
  startDailyNudge();
  bot.startPolling({ restart: false }).catch((err) => {
    console.error('Failed to start Telegram polling:', safeCode(err));
  });

  console.log('---');
  console.log('Bot is running. Private chats use personal budgets; the configured group uses the family budget.');
}

return { main, shutdown, withBudget, resolveBudgetContext, pendingExpenses,
  get submissions() { return submissions; }, get journal() { return journal; },
  budgets: BUDGETS, getMonthRanges, getWeekRange };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  installApiLogRedaction();
  const runtime = createBotRuntime();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => runtime.shutdown(signal).then(() => process.exit(0)).catch(error => {
      console.error('Shutdown failed:', safeCode(error));
      process.exit(1);
    }));
  }
  runtime.main().catch(async error => {
    console.error('Bot startup failed:', safeCode(error));
    await runtime.shutdown('startup failure');
    process.exitCode = 1;
  });
}
