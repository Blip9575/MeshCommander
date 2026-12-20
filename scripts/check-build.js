#!/usr/bin/env node
/*
Checks for scripts/build-firmware.js (no CI needed): node scripts/check-build.js [--strict]
 - unit checks of the feature-block filter,
 - builds every variant into a temp dir and verifies the gzip output is self-contained and consistent,
 - reports size against the 64 KB limit; with --strict an over-limit variant is a failure (otherwise a warning).
*/
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const { VARIANTS, applyFeatures, build, LIMIT_DEFAULT } = require('./build-firmware.js');
const strict = process.argv.includes('--strict');
let failures = 0, checks = 0;
function check(name, cond, detail) { checks++; if (!cond) { failures++; console.log('FAIL  ' + name + (detail ? ' - ' + detail : '')); } else console.log('ok    ' + name); }

// feature filter
const sample = ['a', '<!-- ###BEGIN###{X} -->', 'x', '// ###BEGIN###{!Y}', 'noY', '// ###END###{!Y}', '<!-- ###END###{X} -->', '<!-- ###BEGIN###{Z} -->', 'z', '<!-- ###END###{Z} -->', 'b'].join('\n');
check('filter keeps enabled and drops disabled blocks', applyFeatures(sample, new Set(['X']), 's') === 'a\nx\nnoY\nb');
check('filter negation hides block when feature enabled', applyFeatures(sample, new Set(['X', 'Y']), 's') === 'a\nx\nb');
check('filter nesting: disabled parent drops enabled child', applyFeatures(sample, new Set(['Y']), 's') === 'a\nb');
let threw = false; try { applyFeatures('###BEGIN###{Q}\nq', new Set(), 's'); } catch (e) { threw = true; }
check('filter rejects unterminated block', threw);
check('Small is a subset of Medium, Medium of Large', VARIANTS.Small.every(f => VARIANTS.Medium.includes(f)) && VARIANTS.Medium.every(f => VARIANTS.Large.includes(f)));

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-check-'));
    const sizes = {};
    for (const v of Object.keys(VARIANTS)) {
        const r = await build(v, tmp, 'terser');
        sizes[v] = r.gz;
        const html = zlib.gunzipSync(fs.readFileSync(path.join(tmp, 'Firmware-' + v + '.gz'))).toString('utf8');
        check(v + ': gzip round-trips to the html written', html === fs.readFileSync(path.join(tmp, 'Firmware-' + v + '.html'), 'utf8'));
        check(v + ': no feature markers left', !/###(BEGIN|END)###/.test(html));
        check(v + ': no external script/stylesheet references', !/<script[^>]*\ssrc=/.test(html) && !/<link[^>]*rel=["']?stylesheet/.test(html));
        check(v + ': NW.js-only code (require fs) excluded', !/require\(['"]fs['"]\)/.test(html));
        const ok = r.gz <= LIMIT_DEFAULT;
        if (!ok && strict) check(v + ': gzip ' + r.gz + ' B within ' + LIMIT_DEFAULT + ' B', false, 'over by ' + (r.gz - LIMIT_DEFAULT) + ' B');
        else console.log((ok ? 'ok    ' : 'WARN  ') + v + ': gzip ' + r.gz + ' B ' + (ok ? 'within' : 'OVER') + ' the ' + LIMIT_DEFAULT + ' B limit');
    }
    check('variants shrink Large > Medium > Small', sizes.Large > sizes.Medium && sizes.Medium > sizes.Small);
    fs.rmSync(tmp, { recursive: true });
    console.log('\n' + (checks - failures) + '/' + checks + ' checks passed' + (failures ? ', ' + failures + ' FAILED' : ''));
    process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
