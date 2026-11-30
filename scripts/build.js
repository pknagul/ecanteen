'use strict';
// "Build" step: validate the app, then assemble dist/ (what Docker and Render serve).
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const src = path.join(root, 'public');
const out = path.join(root, 'dist', 'public');

const index = path.join(src, 'index.html');
if (!fs.existsSync(index)) throw new Error('public/index.html is missing');
const html = fs.readFileSync(index, 'utf8');
if (!/<title>.+<\/title>/.test(html)) throw new Error('index.html has no <title>');
if (!html.includes('/api/state')) throw new Error('index.html is not wired to the API');
if (/pw:'1234'|pw:'5678'/.test(html)) throw new Error('staff PINs leaked into the page');

fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.cpSync(src, out, { recursive: true });
fs.writeFileSync(
  path.join(out, 'version.json'),
  JSON.stringify({
    commit: process.env.GITHUB_SHA || process.env.RENDER_GIT_COMMIT || 'local',
    builtAt: new Date().toISOString(),
  })
);
console.log(`Built dist/public (${(html.length / 1024).toFixed(0)} KB index.html)`);
