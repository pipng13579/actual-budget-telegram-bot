import { setTimeout as sleep } from 'node:timers/promises';
import { safeCode } from './submissions.js';

export function telegramStatus(error) {
  const code = Number(error?.response?.body?.error_code ?? error?.response?.statusCode);
  return Number.isInteger(code) && code >= 400 && code <= 599 ? code : null;
}

export function retryAfterSeconds(error) {
  const body = error?.response?.body;
  if (telegramStatus(error) !== 429) return null;
  const seconds = Number(body?.parameters?.retry_after);
  // Some proxies omit parameters; never fall back to a tight retry loop.
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 60;
}

export function installTelegramRateLimits(bot, {
  now = Date.now,
  wait = sleep,
  warn = console.warn,
  beforeSend = () => {},
} = {}) {
  const normalInterval = bot.options.polling.interval;
  const getUpdates = bot.getUpdates.bind(bot);
  let pollingFailures = 0;
  // Keep the library's cancellable promise for stopPolling().
  bot.getUpdates = (...args) => getUpdates(...args).then((updates) => {
    if (pollingFailures) warn(`Telegram getUpdates recovered after ${pollingFailures} failed poll(s).`);
    pollingFailures = 0;
    bot.options.polling.interval = normalInterval;
    return updates;
  });
  bot.on('polling_error', (error) => {
    const seconds = retryAfterSeconds(error);
    pollingFailures++;
    const backoff = Math.min(30_000, normalInterval * 2 ** Math.min(pollingFailures, 5));
    const retryMs = seconds === null ? backoff : (seconds + 1) * 1000;
    bot.options.polling.interval = retryMs;
    const libraryCode = ['EFATAL', 'ETELEGRAM', 'EPARSE'].includes(error?.code) ? error.code : null;
    warn(JSON.stringify({ stage: 'telegram-polling', code: safeCode(error), status: telegramStatus(error),
      libraryCode, failures: pollingFailures, retryMs }));
  });

  const sendMessage = bot.sendMessage.bind(bot);
  let queue = Promise.resolve();
  let nextGlobalSend = 0;
  const nextChatSend = new Map();
  bot.sendMessage = (chatId, ...args) => {
    const run = async () => {
      const key = String(chatId);
      for (let attempt = 0; ; attempt++) {
        const delay = Math.max(nextGlobalSend, nextChatSend.get(key) || 0) - now();
        if (delay > 0) await wait(delay);
        beforeSend();
        // Telegram allows roughly 1/s per private chat and 20/min per group.
        nextGlobalSend = now() + 50;
        nextChatSend.set(key, now() + (key.startsWith('-') || key.startsWith('@') ? 3100 : 1100));
        try {
          return await sendMessage(chatId, ...args);
        } catch (error) {
          const seconds = retryAfterSeconds(error);
          if (seconds !== null) {
            nextGlobalSend = Math.max(nextGlobalSend, now() + (seconds + 1) * 1000);
            warn(`Telegram sendMessage rate limited; outgoing messages paused for ${seconds + 1}s.`);
            if (attempt >= 3) throw error;
          } else {
            // DNS resolution failed before the request could reach Telegram.
            if (error?.response || safeCode(error) !== 'EAI_AGAIN' || attempt >= 3) throw error;
            const retrySeconds = 2 ** (attempt + 1);
            nextGlobalSend = now() + retrySeconds * 1000;
            warn(`Telegram sendMessage DNS lookup failed; retrying in ${retrySeconds}s.`);
          }
        }
      }
    };
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  };
}
