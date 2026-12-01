#!/usr/bin/env node
/**
 * Re-proves the numbers that docs/RELEASE_CHECKLIST.md §1e states in prose.
 *
 * Each variant is measured by `scripts/qa-home.mjs`, which renders the real
 * client against the real ApiRoutes and writes `qa-out/metrics-<width>-<lang>-<theme>.json`.
 * The checklist is the authority; if a number here is wrong, the checklist says
 * so first and this script is the one that has to change.
 *
 *   node scripts/check-release.mjs              # 1440/1180/900/640 × zh,en × light,dark
 *   node scripts/check-release.mjs --widths 1440,640 --verbose
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};
const verbose = args.includes('--verbose');
const widths = (flag('--widths', '1440,1180,900,640') || '').split(',').map((value) => Number(value.trim())).filter(Boolean);
const langs = ['zh', 'en'];
const themes = ['light', 'dark'];

// Home: the panel's own layout. 640 squeezes the watchlist into one column, so a
// handful of long English fund names still truncate there by design.
const HOME = { 1440: { cards: 8, sections: 14, gaps: 12, clipped: 0 }, 1180: { cards: 8, sections: 14, gaps: 12, clipped: 0 }, 900: { cards: 8, sections: 14, gaps: 12, clipped: 0 }, 640: { cards: 8, sections: 14, gaps: 12, clipped: 8 } };
// Detail: one section, ten cards plus the chart, nothing clipped at any width.
const DETAIL = { cards: 11, sections: 1, gaps: 0, clipped: 0 };

let checks = 0;
let failures = 0;
const fail = (label, message) => {
  failures += 1;
  console.log(`  FAIL  ${label} — ${message}`);
};

for (const width of widths) {
  for (const lang of langs) {
    for (const theme of themes) {
      const label = `${width}-${lang}-${theme}`;
      const run = (open) => {
        const extra = open ? ['--open', open] : [];
        execFileSync(process.execPath, ['scripts/qa-home.mjs', '--width', String(width), '--lang', lang, '--theme', theme, '--height', '1200', ...extra], { cwd: PLUGIN, stdio: verbose ? 'inherit' : 'ignore' });
        const file = path.join(PLUGIN, 'qa-out', `metrics-${label}.json`);
        const metrics = JSON.parse(readFileSync(file, 'utf8'));
        // The payload carries the measured lists; the console summary prints their
        // lengths, so compare counts instead of objects.
        for (const key of ['cards', 'sections', 'gaps', 'clipped']) {
          if (Array.isArray(metrics[key])) metrics[key] = metrics[key].length;
        }
        return metrics;
      };

      const home = run(null);
      const expectedHome = HOME[width];
      checks += 1;
      if (!expectedHome) fail(`home@${label}`, 'no baseline for this width');
      else if (home.cards !== expectedHome.cards) fail(`home@${label}`, `cards ${home.cards} ≠ ${expectedHome.cards}`);
      else if (home.sections !== expectedHome.sections) fail(`home@${label}`, `sections ${home.sections} ≠ ${expectedHome.sections}`);
      else if (home.gaps !== expectedHome.gaps) fail(`home@${label}`, `gaps ${home.gaps} ≠ ${expectedHome.gaps}`);
      else if (home.clipped > expectedHome.clipped) fail(`home@${label}`, `clipped ${home.clipped} > ${expectedHome.clipped}`);
      else console.log(`  ok    home@${label}  cards ${home.cards} sections ${home.sections} gaps ${home.gaps} clipped ${home.clipped}`);

      const detail = run('detail');
      checks += 1;
      if (!detail.click || !detail.click.detailAfter) fail(`detail@${label}`, 'the detail view never opened');
      else if (detail.cards !== DETAIL.cards) fail(`detail@${label}`, `cards ${detail.cards} ≠ ${DETAIL.cards}`);
      else if (detail.sections !== DETAIL.sections) fail(`detail@${label}`, `sections ${detail.sections} ≠ ${DETAIL.sections}`);
      else if (detail.gaps !== DETAIL.gaps) fail(`detail@${label}`, `gaps ${detail.gaps} ≠ ${DETAIL.gaps}`);
      else if (detail.clipped !== DETAIL.clipped) fail(`detail@${label}`, `clipped ${detail.clipped} ≠ ${DETAIL.clipped}`);
      else console.log(`  ok    detail@${label}  cards ${detail.cards} sections ${detail.sections} gaps ${detail.gaps} clipped ${detail.clipped}`);
    }
  }
}

console.log(`release check: ${checks - failures}/${checks} comparisons match docs/RELEASE_CHECKLIST.md §1e`);
process.exit(failures ? 1 : 0);
