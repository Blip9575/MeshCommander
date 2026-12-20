#!/usr/bin/env node
/*
Cross-platform replacement for the Windows-only "WebSite Compiler" (websitecompiler/Firmware-MeshCommander.wcc).

Builds the Intel AMT firmware web UI (one self-contained, gzipped index.html) from the sources in the repo root:
  1. keeps / drops the "###BEGIN###{Feature}" ... "###END###{Feature}" blocks according to the feature list of the build,
  2. inlines every <script src> and <link rel=stylesheet>,
  3. minifies HTML, CSS and JS,
  4. gzips the result and reports its size against the AMT per-file flash limit (64 KB).

Usage: node scripts/build-firmware.js [--variant Large|Medium|Small|all] [--out dist] [--limit 65536] [--js terser|closure]
Exit code is 1 when a built file is over the limit.
*/
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const LIMIT_DEFAULT = 64 * 1024;

// Feature lists, decoded from websitecompiler/Firmware-MeshCommander.wcc (Large = all features of the firmware platform).
const LARGE = ['AgentPresence', 'Alarms', 'AuditLog', 'ContextMenus', 'Desktop', 'DesktopFocus', 'Desktop-Multi', 'DesktopRotation', 'Desktop-Settings', 'DesktopType', 'EventLog', 'EventSubscriptions', 'FileSaver', 'HardwareInfo', 'IDER', 'IDERStats', 'Look-Commander', 'Mode-Firmware', 'NetworkSettings', 'PowerControl', 'PowerControl-Advanced', 'RemoteAccess', 'Scripting', 'Scripting-Editor', 'Storage', 'SystemDefense', 'Terminal', 'Terminal-Enumation-All', 'Terminal-FxEnumation-All', 'TerminalSize', 'VersionWarning', 'Wireless'];
const MEDIUM_OFF = ['AgentPresence', 'Alarms', 'ContextMenus', 'DesktopFocus', 'EventSubscriptions', 'IDERStats', 'Scripting', 'Scripting-Editor'];
// Small keeps only these (decoded from the .wcc file).
const SMALL_ON = ['Desktop', 'Desktop-Multi', 'DesktopRotation', 'Desktop-Settings', 'DesktopType', 'EventLog', 'HardwareInfo', 'Look-Commander', 'Mode-Firmware', 'NetworkSettings', 'PowerControl', 'PowerControl-Advanced', 'Storage', 'VersionWarning', 'Wireless'];
const VARIANTS = {
    Large: LARGE,
    Medium: LARGE.filter(f => !MEDIUM_OFF.includes(f)),
    Small: SMALL_ON
};

const MARK = /###(BEGIN|END)###\{([^}]*)\}/;

// Keep or drop feature blocks. Markers sit on their own line (HTML comment or // comment); the marker lines are removed.
function applyFeatures(text, features, name) {
    const out = [], stack = []; // stack of booleans: is this block kept
    let on = true;
    text.split(/\r?\n/).forEach((line, i) => {
        const m = MARK.exec(line);
        if (m) {
            let f = m[2];
            if (m[1] === 'BEGIN') {
                stack.push(on);
                if (f.startsWith('**')) on = on && features.has(f); // Closure advanced-mode exports, only kept with --js closure
                else if (f.startsWith('!')) on = on && !features.has(f.slice(1));
                else on = on && features.has(f);
            } else {
                if (!stack.length) throw new Error(name + ':' + (i + 1) + ': END without BEGIN (' + f + ')');
                on = stack.pop();
            }
            return;
        }
        if (on) out.push(line);
    });
    if (stack.length) throw new Error(name + ': unterminated feature block');
    return out.join('\n');
}

function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/^﻿/, ''); }

function closureMinify(js) {
    const { spawnSync } = require('child_process');
    const bin = path.join(ROOT, 'node_modules', '.bin', 'google-closure-compiler');
    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mc-'));
    fs.writeFileSync(path.join(tmp, 'in.js'), js);
    const r = spawnSync(bin, ['--compilation_level=ADVANCED', '--warning_level=QUIET', '--jscomp_off=*', '--js', path.join(tmp, 'in.js'),
        '--js_output_file', path.join(tmp, 'out.js'), '--language_in=ECMASCRIPT_2021', '--language_out=ECMASCRIPT5', '--strict_mode_input=false'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('closure compiler failed: ' + (r.stderr || r.stdout));
    const out = fs.readFileSync(path.join(tmp, 'out.js'), 'utf8');
    fs.rmSync(tmp, { recursive: true });
    return out;
}

async function build(variant, outDir, jsMode) {
    const { minify: htmlMinify } = require('html-minifier-terser');
    const features = new Set(VARIANTS[variant]);
    if (jsMode === 'closure') features.add('**ClosureAdvancedMode');
    let html = applyFeatures(read('index.html'), features, 'index.html');
    const inlined = [];
    // Inline external scripts and stylesheets (after feature filtering of the page so excluded files are never read).
    const bundle = [];
    html = html.replace(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>\s*<\/script>/g, (all, src) => {
        inlined.push(src);
        const js = applyFeatures(read(src), features, src);
        if (jsMode === 'closure') { bundle.push(js); return ''; }
        return '<script type="text/javascript">' + js.replace(/<\/script/gi, '<\\/script') + '</script>';
    });
    if (jsMode === 'closure') { // one bundle, placed where the page's own inline script is (it runs last, as before)
        html = html.replace(/<script[^>]*>([\s\S]*?)<\/script>/, (all, js) => '<script>' + closureMinify(bundle.join('\n;\n') + '\n;\n' + js).replace(/<\/script/gi, '<\\/script') + '</script>');
    }
    html = html.replace(/<link\b[^>]*\bhref="([^"]+\.css)"[^>]*>/g, (all, href) => {
        inlined.push(href);
        return '<style>' + applyFeatures(read(href), features, href) + '</style>';
    });
    const min = await htmlMinify(html, {
        collapseWhitespace: true, conservativeCollapse: false, removeComments: true,
        removeRedundantAttributes: false, removeAttributeQuotes: true,
        minifyCSS: true, minifyJS: jsMode === 'closure' ? false : { compress: { passes: 2 }, mangle: true, format: { comments: false } },
        ignoreCustomComments: [], processConditionalComments: false
    });
    const buf = Buffer.from('﻿' + min, 'utf8'); // the committed firmware files start with a BOM
    const gz = zlib.gzipSync(buf, { level: 9 });
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'Firmware-' + variant + '.html'), buf);
    fs.writeFileSync(path.join(outDir, 'Firmware-' + variant + '.gz'), gz);
    return { variant, raw: buf.length, gz: gz.length, inlined };
}

async function main() {
    const args = process.argv.slice(2), opt = { variant: 'all', out: 'dist', limit: LIMIT_DEFAULT, js: 'terser' };
    for (let i = 0; i < args.length; i += 2) {
        const k = (args[i] || '').replace(/^--/, '');
        if (!(k in opt) || args[i + 1] === undefined) { console.error('usage: build-firmware.js [--variant Large|Medium|Small|all] [--out dir] [--limit bytes] [--js terser|closure]'); process.exit(2); }
        opt[k] = args[i + 1];
    }
    const names = opt.variant === 'all' ? Object.keys(VARIANTS) : [opt.variant];
    if (names.some(n => !VARIANTS[n])) { console.error('unknown variant ' + opt.variant); process.exit(2); }
    const limit = +opt.limit; let over = 0;
    for (const n of names) {
        const r = await build(n, path.resolve(ROOT, opt.out), opt.js);
        const pct = (r.gz * 100 / limit).toFixed(1), ok = r.gz <= limit;
        if (!ok) over++;
        console.log('Firmware-' + n + '.gz  raw ' + r.raw + ' B  gzip ' + r.gz + ' B  = ' + pct + '% of ' + limit + ' B limit  ' + (ok ? 'OK' : 'OVER LIMIT by ' + (r.gz - limit) + ' B') + '  (' + r.inlined.length + ' files inlined)');
    }
    process.exit(over ? 1 : 0);
}

module.exports = { VARIANTS, applyFeatures, build, LIMIT_DEFAULT };
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
