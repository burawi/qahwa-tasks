import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { build } from 'vite';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const directory = await mkdtemp(join(tmpdir(), 'qahwa-photo-upload-'));
const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, 'http://local').pathname;
    const path = extname(pathname) ? pathname : '/index.html';
    const data = await readFile(join(directory, 'dist', path));
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
    response.setHeader('Content-Type', types[extname(path)] ?? 'application/octet-stream');
    response.end(data);
  } catch {
    response.writeHead(404).end();
  }
});

let browser;
try {
  await writeFile(join(directory, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/entry.tsx"></script>');
  await writeFile(join(directory, 'entry.tsx'), await readFile('test/browser/reconnect-fixture.tsx', 'utf8'));
  await build({
    configFile: false, root: directory, publicDir: false, logLevel: 'warn',
    resolve: { alias: {
      'reconnect-app': resolve('src/web/App.tsx'),
      'reconnect-api': resolve('src/web/api.ts'),
      'reconnect-styles': resolve('src/web/styles.css'),
      react: resolve('node_modules/react'),
      'react-dom': resolve('node_modules/react-dom'),
      tweetnacl: resolve('node_modules/tweetnacl/nacl-fast.js'),
    } },
    esbuild: { jsx: 'automatic' },
    build: { target: 'esnext', outDir: join(directory, 'dist'), emptyOutDir: true },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const photoPage = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const pageErrors = [];
  photoPage.on('pageerror', error => pageErrors.push(error.message));
  await photoPage.goto(origin);
  const photoDraft = photoPage.getByRole('textbox', { name: 'Message', exact: true });
  await photoDraft.fill('Keep this draft');
  await photoPage.evaluate(() => {
    const { arrayBuffer, slice } = File.prototype;
    window.photoReads = { fail: true, count: 0 };
    File.prototype.arrayBuffer = async function () {
      if (this.name === 'picker-photo.png') {
        window.photoReads.count++;
        if (window.photoReads.fail) throw new DOMException('Provider read failed', 'NotReadableError');
        await new Promise(resolve => { window.photoReads.finish = resolve; });
      }
      return arrayBuffer.call(this);
    };
    File.prototype.slice = function (...args) {
      if (this.name === 'picker-photo.png') throw new DOMException('Provider slice failed', 'NotReadableError');
      return slice.apply(this, args);
    };
  });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6n8AAAAASUVORK5CYII=', 'base64');
  const photo = { name: 'picker-photo.png', mimeType: 'image/png', buffer: Buffer.concat([png, Buffer.alloc(256 * 1024, 0x5a)]) };
  const pickPhoto = async () => {
    await photoPage.getByRole('button', { name: 'Add files', exact: true }).click();
    const picker = photoPage.waitForEvent('filechooser');
    await photoPage.getByRole('menuitem', { name: 'Photos', exact: true }).click();
    await (await picker).setFiles(photo);
  };
  const photoSend = photoPage.getByRole('button', { name: 'Send', exact: true });
  const attachmentRequests = () => photoPage.evaluate(() => window.reconnectFixture.mutations.filter(request => request.path.includes('/attachments')));
  await pickPhoto();
  const photoError = photoPage.locator('.attachment-chip').getByRole('alert');
  await photoError.waitFor();
  assert.match(await photoError.textContent(), /select it again.*Files/);
  assert.deepEqual(await attachmentRequests(), []);
  assert.equal(await photoDraft.inputValue(), 'Keep this draft');
  assert.equal(await photoSend.isDisabled(), true);
  await photoPage.getByRole('button', { name: 'Remove picker-photo.png' }).click();
  await photoPage.evaluate(() => { window.photoReads.fail = false; });
  await pickPhoto();
  await photoPage.waitForFunction(() => window.photoReads.count === 2 && window.photoReads.finish);
  assert.deepEqual(await attachmentRequests(), []);
  await photoPage.evaluate(() => { window.photoReads.finish(); });
  await photoPage.waitForFunction(() => !document.querySelector('.send-button').disabled);
  assert.equal(await photoPage.evaluate(() => window.photoReads.count), 2);
  assert.equal(await photoDraft.inputValue(), 'Keep this draft');
  const requests = await attachmentRequests();
  assert.deepEqual(requests.map(({ method, path }) => [method, path]), [
    ['POST', '/api/tasks/QAH-0014/attachments'],
    ['PUT', '/api/attachments/upload/chunks/0'],
    ['PUT', '/api/attachments/upload/chunks/1'],
    ['POST', '/api/attachments/upload/complete'],
  ]);
  const [initiate, first, second] = requests;
  assert.deepEqual(initiate.body, { filename: photo.name, mediaType: photo.mimeType, size: photo.buffer.length });
  assert.deepEqual(Buffer.concat([Buffer.from(first.bodyBase64, 'base64'), Buffer.from(second.bodyBase64, 'base64')]), photo.buffer);
  await photoSend.click();
  await photoPage.waitForFunction(() => !document.querySelector('.attachment-chip'));
  assert.deepEqual(await photoPage.evaluate(() => window.reconnectFixture.mutations.find(request => request.path.endsWith('/messages')).body.attachmentIds), ['upload']);

  assert.deepEqual(pageErrors, []);
  console.log('Photo picker read failure, reselect, draft preservation, exact chunk bytes, and Send passed.');
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
