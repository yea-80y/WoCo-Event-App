#!/usr/bin/env node

/**
 * Uploader for the passkey sign-in window (apps/web/dist-auth/).
 *
 * NOT a feed, on purpose. `auth.woco.eth` resolves on L1 with its own resolver, and its
 * contenthash is this collection's IMMUTABLE reference, set by the owner's Safe - so a
 * change to the page that holds every passkey account is a Safe transaction, never a
 * deploy. This script only stamps the bytes and prints what the Safe transaction sets.
 *
 * Re-running it on the same build after a postage-batch swap re-stamps the same bytes
 * and prints the SAME reference: the L1 record stays right, nothing to sign.
 *
 * Refuses anything but a production window: the dev window builds into dist-auth-dev/,
 * and the checks below are the build's own (vite-plugins/auth-window.ts), repeated on
 * the exact bytes being sent.
 *
 * USAGE (from a clean tree; the commit is recorded in .swarm/auth-window.json):
 *   npm run build:auth
 *   node scripts/upload-auth-window.cjs [--allow-dirty]
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const UPLOAD_DIR = path.resolve(__dirname, '../apps/web/dist-auth');
const STATE_FILE = path.resolve(__dirname, '../.swarm/auth-window.json');

/**
 * Why `index` is not a production sign-in window, or [] when it is: the BUILD's own
 * checker (apps/web/vite-plugins/auth-window.ts), run on the exact bytes being sent,
 * so the two can never drift; plus the error document carrying no script, and the Done
 * page (where a recovery code ends) being exactly the build's own scriptless page.
 */
async function windowProblems(index, notFound, done) {
  const { tsImport } = require('tsx/esm/api');
  const plugin = await tsImport('../apps/web/vite-plugins/auth-window.ts', __filename);
  const problems = plugin.authWindowProblems(index, plugin.AUTH_WINDOW_PRODUCTION);
  if (/<script/i.test(notFound)) problems.push('404.html carries a script');
  if (done !== plugin.donePageHtml()) problems.push(`${plugin.AUTH_WINDOW_DONE_PAGE} is not the build's own scriptless page`);
  return problems;
}

/** The commit the build came from, and whether the tree had changes it does not record. */
function buildSource(repo, run = (args) => require('child_process').execFileSync('git', args, { cwd: repo, encoding: 'utf8' })) {
  return { commit: run(['rev-parse', 'HEAD']).trim(), dirty: run(['status', '--porcelain']).trim() !== '' };
}

/** The ENS contenthash for a Swarm reference (ENSIP-7: swarm-ns, CIDv1, swarm-manifest, keccak-256). */
function contenthashFor(ref) {
  if (!/^[0-9a-f]{64}$/.test(ref)) throw new Error(`not a Swarm reference: ${ref}`);
  return `0xe40101fa011b20${ref}`;
}

module.exports = { windowProblems, contenthashFor, buildSource };

if (require.main === module) {
  require('dotenv').config({ path: path.resolve(__dirname, '.env') });
  const BEE_URL = process.env.BEE_URL || 'https://gateway.woco-net.com';
  // The CORE batch, never the builds one: the Safe pins this collection's reference on
  // L1, so it must live as long as auth.woco.eth points at it (swarm-batches.cjs).
  const POSTAGE_BATCH_ID = process.env.POSTAGE_BATCH_ID || '';
  const UPLOAD_SECRET = process.env.UPLOAD_SECRET || '';
  const SSH_HOST = process.env.SSH_HOST || 'root@46.225.174.72';
  const axios = require('axios');
  const tar = require('tar');

  (async () => {
    const index = fs.readFileSync(path.join(UPLOAD_DIR, 'index.html'), 'utf8');
    const notFound = fs.readFileSync(path.join(UPLOAD_DIR, '404.html'), 'utf8');
    const done = fs.readFileSync(path.join(UPLOAD_DIR, 'done.html'), 'utf8');
    const problems = await windowProblems(index, notFound, done);
    if (problems.length) {
      console.error(`REFUSED - not a production sign-in window:\n  - ${problems.join('\n  - ')}`);
      process.exit(1);
    }
    // The Safe pins these bytes for good: they must be traceable to one commit.
    const source = buildSource(path.resolve(__dirname, '..'));
    if (source.dirty && !process.argv.includes('--allow-dirty')) {
      console.error('REFUSED - the tree has uncommitted changes, so these bytes match no commit. Commit, rebuild, or pass --allow-dirty.');
      process.exit(1);
    }
    if (!/^[0-9a-fA-F]{64}$/.test(POSTAGE_BATCH_ID)) {
      console.error('ERROR: POSTAGE_BATCH_ID is not set correctly. Set it in scripts/.env');
      process.exit(1);
    }

    let tunnel = null;
    try {
      await axios.get(`${BEE_URL}/health`, { timeout: 2000, validateStatus: () => true });
    } catch {
      console.log(`Opening SSH tunnel: ${SSH_HOST} -> localhost:3000 ...`);
      tunnel = spawn('ssh', ['-NL', '3000:127.0.0.1:3000', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', SSH_HOST], { stdio: 'ignore' });
      let ready = false;
      for (let i = 0; i < 15 && !ready; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        ready = await axios.get(`${BEE_URL}/health`, { timeout: 2000, validateStatus: () => true }).then(() => true, () => false);
      }
      if (!ready) {
        tunnel.kill();
        console.error(`ERROR: SSH tunnel to ${SSH_HOST} failed to establish after 15s.`);
        process.exit(1);
      }
    }

    try {
      const auth = UPLOAD_SECRET ? { 'x-upload-secret': UPLOAD_SECRET } : {};
      const stream = tar.create({ cwd: UPLOAD_DIR, portable: true, gzip: false }, ['index.html', '404.html', 'done.html']);
      const body = Buffer.from(await new Response(stream).arrayBuffer());
      const resp = await axios.post(`${BEE_URL}/bzz`, body, {
        headers: {
          'Content-Type': 'application/x-tar',
          'Swarm-Postage-Batch-Id': POSTAGE_BATCH_ID,
          'Swarm-Index-Document': 'index.html',
          'Swarm-Error-Document': '404.html',
          'Swarm-Collection': 'true',
          ...auth,
        },
      });
      const ref = String(resp.data.reference).toLowerCase();

      // Read back what a browser will be served: the page itself, and the error page
      // for any other path (never the app, as app.woco.eth.limo once did).
      const page = await axios.get(`${BEE_URL}/bzz/${ref}/`, { responseType: 'text', headers: auth });
      if (page.data !== index) throw new Error('the uploaded index.html does not read back byte for byte');
      const missing = await axios.get(`${BEE_URL}/bzz/${ref}/no-such-page`, { responseType: 'text', headers: auth, validateStatus: () => true });
      if (!String(missing.data).includes('Nothing here')) throw new Error('an unknown path is not answered with 404.html');
      const donePage = await axios.get(`${BEE_URL}/bzz/${ref}/done.html`, { responseType: 'text', headers: auth });
      if (donePage.data !== done) throw new Error('the uploaded done.html does not read back byte for byte');

      const previous = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : null;
      fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
      const state = { ref, contenthash: contenthashFor(ref), commit: source.commit, dirty: source.dirty, uploadedAt: new Date().toISOString(), batch: POSTAGE_BATCH_ID };
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));

      console.log(`\nSign-in window reference: ${ref}`);
      console.log(`ENS contenthash:          ${state.contenthash}`);
      console.log(`Built from:               ${source.commit}${source.dirty ? ' (DIRTY tree)' : ''}`);
      if (previous && previous.ref !== ref) {
        console.log(`\nCHANGED from ${previous.ref}: auth.woco.eth needs a Safe transaction setting the contenthash above.`);
      } else if (previous) {
        console.log('\nSame bytes as the last upload: re-stamped, no Safe transaction needed.');
      }
    } finally {
      tunnel?.kill();
    }
  })().catch((e) => {
    console.error('Upload failed:', e.message);
    process.exit(1);
  });
}
