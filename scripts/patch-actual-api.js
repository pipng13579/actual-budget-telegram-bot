// Compatibility fix for the exact pinned 26.11.0 bundle. Remove/reassess on upgrade.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const originalHash = 'ecca1e89ee2d554662a6dda3f188a5f69b7ed015ce8246e6073b1187dd96b7d8';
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
// 26.11.0 exposes error.code natively. Propagate the two ignored load results.
const errorReplacements = [
  ['\t\tawait handlers$1["load-budget"]({ id: localBudget.id });',
    '\t\tawait handlers$1["api/load-budget"]({ id: localBudget.id });'],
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
  if (version !== '26.11.0') throw new Error('Reassess the Actual API patches before changing versions');
  const replacements = [...scheduleReplacements, ...errorReplacements];
  const original = source.includes(marker)
    ? replaceChecked(source, [...replacements].reverse().map(([before, after]) => [after, before]))
    : source;
  if (hash(original) !== originalHash) throw new Error('Unexpected Actual API bundle; refusing to apply patches');
  return replaceChecked(original, replacements);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('@actual-app/api');
  const { version } = JSON.parse(readFileSync(resolve(dirname(entry), '../package.json'), 'utf8'));
  const source = readFileSync(entry, 'utf8');
  const patched = patchSource(source, version);
  if (patched !== source) writeFileSync(entry, patched);
  console.log('Actual 26.11.0 schedule lifecycle and budget error patches verified');
}
