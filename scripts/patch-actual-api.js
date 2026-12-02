// Compatibility fix for the exact pinned 26.7.0 bundle. Remove/reassess on upgrade.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const originalHash = '5397cb2223ecdf5c8283df1807a9824c44fcae2e7d99d549077a51140c58abc5';
const marker = '// Telegram bot: drain background schedules before closing a budget.';
const scheduleReplacements = [
  ['app$17.events.on("sync", ({ type }) => {', `${marker}
var scheduleServiceTask = null;
var scheduleServiceClosing = false;
app$17.events.on("sync", ({ type }) => {
\tif (scheduleServiceClosing || scheduleServiceTask) return;`],
  ['\t\t\trunMutator(() => advanceSchedulesService(type === "success"));\n\t\t\tif (type === "success") savePrefs({ lastScheduleRun: currentDay() });',
    `\t\t\tconst task = runMutator(async () => {
\t\t\t\tawait advanceSchedulesService(type === "success");
\t\t\t\tif (type === "success") await savePrefs({ lastScheduleRun: currentDay() });
\t\t\t});
\t\t\tscheduleServiceTask = task;
\t\t\ttask.then(() => { scheduleServiceTask = null; }, () => {
\t\t\t\tscheduleServiceTask = null;
\t\t\t\t// Do not expose transaction details or leave an unhandled rejection.
\t\t\t\tlogger.warn("Scheduled transaction service failed; will retry on next sync");
\t\t\t});`],
  ['async function closeBudget() {', `async function closeBudget() {
\tscheduleServiceClosing = true;
\ttry {
\t\t// Includes preference persistence. A failure rejects close, keeping the DB open.
\t\tawait scheduleServiceTask;
\t\treturn await closeBudgetAfterSchedules();
\t} finally {
\t\tscheduleServiceClosing = false;
\t}
}
async function closeBudgetAfterSchedules() {`],
];
const errorsMarker = '// Telegram bot: preserve structured budget load and sync failures.';
const errorReplacements = [
  ['function getSyncError(error, id, meta) {', `${errorsMarker}
function budgetApiError(message, reason) {
	return Object.assign(new Error(message), { actualReason: reason });
}
function getSyncError(error, id, meta) {`],
  ['else throw new Error(getSyncError(error, id));', 'else throw budgetApiError(getSyncError(error, id), error);'],
  ['if (!files) throw new Error("Could not get remote files");',
    'if (!files) throw budgetApiError("Could not get remote files", "budget-list-unavailable");'],
  ['if (result.error) throw new Error(getTestKeyError(result.error));',
    'if (result.error) throw budgetApiError(getTestKeyError(result.error), result.error.reason);'],
  ['\t\tawait handlers$1["load-budget"]({ id: localBudget.id });',
    '\t\tawait handlers$1["api/load-budget"]({ id: localBudget.id });'],
  ['throw new Error(getSyncError(result.error.reason, localBudget.id, result.error.meta));',
    'throw budgetApiError(getSyncError(result.error.reason, localBudget.id, result.error.meta), result.error.reason);'],
  ['throw new Error(getDownloadError(result.error));',
    'throw budgetApiError(getDownloadError(result.error), result.error.reason);'],
  ['throw new Error(getSyncError(result.error.reason, id, result.error.meta));',
    'throw budgetApiError(getSyncError(result.error.reason, id, result.error.meta), result.error.reason);'],
  ['\tawait loadBudget$1({ id });\n\tresult = await syncBudget();',
    '\tconst { error } = await loadBudget$1({ id });\n\tif (error) return { error: { reason: error } };\n\tresult = await syncBudget();'],
];
const hash = source => createHash('sha256').update(source).digest('hex');

function replaceChecked(source, replacements) {
  for (const [before, after] of replacements) {
    if (source.split(before).length !== 2) throw new Error('Incomplete or unexpected Actual API bundle patch');
    source = source.replace(before, () => after);
  }
  return source;
}

export function patchSource(source, version) {
  if (version !== '26.7.0') throw new Error('Reassess the Actual API patches before changing versions');
  let original = source;
  // Existing installations can already have the schedule-only patch.
  for (const [patchMarker, replacements] of [[errorsMarker, errorReplacements], [marker, scheduleReplacements]]) {
    if (original.includes(patchMarker)) {
      original = replaceChecked(original, [...replacements].reverse().map(([before, after]) => [after, before]));
    }
  }
  if (hash(original) !== originalHash) throw new Error('Unexpected Actual API bundle; refusing to apply patches');
  return replaceChecked(original, [...scheduleReplacements, ...errorReplacements]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('@actual-app/api');
  const { version } = JSON.parse(readFileSync(resolve(dirname(entry), '../package.json'), 'utf8'));
  const source = readFileSync(entry, 'utf8');
  const patched = patchSource(source, version);
  if (patched !== source) writeFileSync(entry, patched);
  console.log('Actual 26.7.0 schedule lifecycle and budget error patches verified');
}
