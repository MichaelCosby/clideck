const test = require('node:test');
const assert = require('node:assert/strict');
const {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} = require('fs');
const { execFileSync } = require('child_process');
const { Readable } = require('stream');
const { tmpdir } = require('os');
const { join } = require('path');
const {
  UploadError,
  collisionName,
  saveUpload,
  validUploadName,
} = require('../src/upload');

test('uploads save privately without overwrite and remove oversized partials', async (context) => {
  const cwd = mkdtempSync(join(tmpdir(), 'clideck-upload-'));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));

  const first = await saveUpload(Readable.from(['first']), cwd, 'image.png');
  const second = await saveUpload(Readable.from(['second']), cwd, 'image.png');
  assert.equal(first.name, 'image.png');
  assert.equal(second.name, 'image-1.png');
  assert.equal(readFileSync(first.path, 'utf8'), 'first');
  assert.equal(readFileSync(second.path, 'utf8'), 'second');
  assert.equal(first.size, 5);

  await assert.rejects(
    saveUpload(Readable.from(['123', '456']), cwd, 'large.bin', 5),
    (error) => error instanceof UploadError && error.code === 'too_large',
  );
  const uploads = join(realpathSync(cwd), '.clideck', 'uploads');
  assert.equal(first.path, join(uploads, 'image.png'));
  assert.equal(readdirSync(uploads).includes('large.bin'), false);
});

test('uploads leave a git checkout clean', async (context) => {
  const cwd = mkdtempSync(join(tmpdir(), 'clideck-upload-'));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd });

  await saveUpload(Readable.from(['pixels']), cwd, 'image.png');
  await saveUpload(Readable.from(['*']), cwd, '.gitignore');
  assert.equal(execFileSync('git', ['status', '--porcelain', '-uall'], { cwd, encoding: 'utf8' }), '');
});

test('uploads refuse an upload folder that is a symlink', async (context) => {
  const cwd = mkdtempSync(join(tmpdir(), 'clideck-upload-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'clideck-elsewhere-'));
  context.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  });
  symlinkSync(elsewhere, join(cwd, '.clideck'), 'junction');

  await assert.rejects(
    saveUpload(Readable.from(['x']), cwd, 'image.png'),
    (error) => error instanceof UploadError && error.code === 'upload_dir',
  );
  assert.deepEqual(readdirSync(join(elsewhere, 'uploads')), []);
});

test('upload names are basenames and collision suffixes precede extensions', () => {
  assert.equal(validUploadName('report.tar.gz'), true);
  for (const name of ['', '.', '..', '../x', 'a/b', 'a\\b', 'a\0b']) {
    assert.equal(validUploadName(name), false, name);
  }
  assert.equal(collisionName('report.tar.gz', 2), 'report.tar-2.gz');
  assert.equal(collisionName('.env', 1), '.env-1');
});
