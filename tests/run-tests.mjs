import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

function extractBetween(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return html.slice(start, end);
}

function extractFunction(name) {
  const pattern = new RegExp(`(?:async )?function ${name}\\(`);
  const match = pattern.exec(html);
  assert.ok(match, `missing function ${name}`);
  const start = match.index;
  const next = /\n    (?:async )?function [A-Za-z0-9_]+\(/.exec(html.slice(match.index + match[0].length));
  assert.ok(next, `missing next function after ${name}`);
  return html.slice(start, match.index + match[0].length + next.index);
}

// Syntax-check the module script without executing it or loading Firebase.
const moduleMatch = html.match(/<script type="module">([\s\S]*?)<\/script>/);
assert.ok(moduleMatch, 'module script exists');
const syntaxOnly = moduleMatch[1].replace(/^\s*import[\s\S]*?;\s*$/gm, '');
new vm.Script(syntaxOnly, { filename: 'index-module.js' });

const timingIds = [...html.matchAll(/\{ id: '([a-z_]+)', label:/g)].map((m) => m[1]).slice(0, 9);
const ingredientIds = [...html.matchAll(/\n        id: '([a-z0-9_]+)',\n        label:/g)].map((m) => m[1]);
assert.equal(timingIds.length, 9);
assert.ok(ingredientIds.length >= 15);

const context = {
  console,
  TIMING_SLOTS: timingIds.map((id) => ({ id })),
  INGREDIENT_TAGS: ingredientIds.map((id) => ({ id })),
  WEEKDAY_LABELS: ['日', '月', '火', '水', '木', '金', '土']
};
vm.createContext(context);

const defaultSettings = extractBetween('    const DEFAULT_REMINDER_TIMES = {', '    /* NOMIDOKI_PURE_HELPERS_START */');
const helpers = extractBetween('    /* NOMIDOKI_PURE_HELPERS_START */', '    /* NOMIDOKI_PURE_HELPERS_END */');
const dateHelpers = [
  extractFunction('formatDateStr'),
  extractFunction('parseDateStr'),
  extractFunction('addDaysToDateStr'),
  extractFunction('isMedicationScheduledForDate')
].join('\n');

vm.runInContext(`
  function getTodayStr() { return '2026-12-19'; }
  ${defaultSettings}
  ${helpers}
  ${dateHelpers}
  globalThis.api = {
    normalizeAppState,
    parseLogKey,
    getAsNeededEntries,
    getScheduledCounts,
    isMedicationScheduledForDate,
    normalizeSettings
  };
`, context);

const api = context.api;
const med = (overrides = {}) => ({
  id: 'med_123',
  type: 'rx',
  name: 'テスト薬',
  dosage: '1錠',
  stock: 10,
  lowStockThreshold: 5,
  memo: '',
  frequencyType: 'daily',
  startDate: '2026-12-19',
  intervalDays: 2,
  weekdays: [6],
  timings: ['after_breakfast', 'asneeded'],
  ingredients: [],
  ...overrides
});

// Timeline key parsing: generated IDs contain underscores.
assert.deepEqual(
  { ...api.parseLogKey('med_123_after_breakfast', [med()]) },
  { medId: 'med_123', slotId: 'after_breakfast', logKey: 'med_123_after_breakfast' }
);
assert.equal(api.parseLogKey('med_123_asneeded_1760000000000', [med()]).slotId, 'asneeded');
assert.equal(api.parseLogKey('med_123_unknown', [med()]), null);

// Start date applies to daily and weekday schedules too.
assert.equal(api.isMedicationScheduledForDate(med({ startDate: '2026-12-20' }), '2026-12-19'), false);
assert.equal(api.isMedicationScheduledForDate(med({ frequencyType: 'weekdays', weekdays: [6], startDate: '2026-12-20' }), '2026-12-19'), false);
assert.equal(api.isMedicationScheduledForDate(med({ frequencyType: 'every_other', startDate: '2026-12-18' }), '2026-12-19'), false);
assert.equal(api.isMedicationScheduledForDate(med({ frequencyType: 'every_other', startDate: '2026-12-18' }), '2026-12-20'), true);

// As-needed records do not inflate scheduled completion.
const dayLogs = {
  med_123_after_breakfast: { taken: true, time: '08:00', sortMinutes: 480, stockDelta: 1 },
  med_123_asneeded_1760000000000: { taken: true, time: '10:00', sortMinutes: 600, stockDelta: 1 },
  med_123_asneeded_1760003600000: { taken: true, time: '11:00', sortMinutes: 660, stockDelta: 0 }
};
assert.deepEqual(
  { ...api.getScheduledCounts([med()], dayLogs, '2026-12-19') },
  { planned: 1, taken: 1, remaining: 0, asNeededTaken: 2 }
);
assert.equal(api.getAsNeededEntries(dayLogs, 'med_123').length, 2);

// Imported state is normalized and unsafe/unknown records are dropped.
const normalized = api.normalizeAppState({
  nickname: '  M41  ',
  medications: [
    med({ id: "bad'id", name: '  サプリ  ', type: 'supp', timings: ['after_breakfast', 'evil'], ingredients: ['vitamin_c', 'evil'], stock: -3 }),
    med({ id: 'med_123', name: '薬', timings: ['after_dinner'] }),
    med({ id: 'med_123', name: '重複IDの薬', timings: ['bedtime'] }),
    { name: '', timings: ['after_breakfast'] }
  ],
  logs: {
    '2026-12-19': {
      med_123_after_dinner: { taken: true, time: '19:00', sortMinutes: 1140, stockDelta: 0 },
      'bad_key': { taken: true, time: '19:00', sortMinutes: 1140 },
      med_123_bedtime: { taken: false, time: '22:00', sortMinutes: 1320 }
    },
    '2026-99-99': { med_123_after_dinner: { taken: true } }
  },
  settings: {
    notificationsEnabled: true,
    reminderTimes: { after_breakfast: '07:45', bedtime: '99:99', evil: '08:00' }
  }
}, 'fallback');
assert.equal(normalized.nickname, 'M41');
assert.equal(normalized.medications.length, 3);
assert.equal(new Set(normalized.medications.map((m) => m.id)).size, 3);
assert.equal(normalized.medications[0].stock, 0);
assert.deepEqual([...normalized.medications[0].timings], ['after_breakfast']);
assert.deepEqual([...normalized.medications[0].ingredients], ['vitamin_c']);
assert.equal(Object.keys(normalized.logs['2026-12-19']).length, 1);
assert.equal(normalized.logs['2026-12-19'].med_123_after_dinner.stockDelta, 0);
assert.equal(normalized.settings.reminderTimes.after_breakfast, '07:45');
assert.equal(normalized.settings.reminderTimes.bedtime, '22:30');
assert.equal('evil' in normalized.settings.reminderTimes, false);

// Static regression checks for the audited issues.
assert.equal(html.includes('{ merge: true }'), false, 'Firestore whole-document replace');
assert.equal(html.includes('users[email] = { uid:'), false, 'no new plaintext local account');
assert.equal(html.includes("key.indexOf('_')"), false, 'no broken timeline key parsing');
assert.ok(html.includes('rel="manifest"'));
assert.ok(html.includes('serviceWorker.register'));
assert.ok(fs.existsSync(path.join(root, 'manifest.webmanifest')));
assert.ok(fs.existsSync(path.join(root, 'sw.js')));
assert.ok(fs.existsSync(path.join(root, 'icon.svg')));

console.log('Nomidoki tests passed');
