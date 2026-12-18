import assert from 'node:assert/strict';
import test from 'node:test';

import { isAnalyzableFile } from './fileFilter.js';

test('accepts the plain text files a repo keeps without an extension', () => {
  for (const name of ['README', 'LICENSE', 'CHANGELOG', 'CONTRIBUTING', '.gitignore', '.gitattributes', '.dockerignore', '.editorconfig']) {
    assert.equal(isAnalyzableFile(name), true, name);
    assert.equal(isAnalyzableFile(`docs/${name}`), true, `docs/${name}`);
  }
});

test('accepts a text file whose extension is allowed', () => {
  for (const name of ['README.md', 'LICENSE.txt', 'notes.markdown', 'CHANGELOG.md']) {
    assert.equal(isAnalyzableFile(name), true, name);
  }
});

test('rejects a binary file that has an allowed name in it', () => {
  for (const name of ['docs/readme-banner.png', 'assets/license-badge.svg', 'img/readme.jpg', 'readme-old.zip', 'docs/license.pdf']) {
    assert.equal(isAnalyzableFile(name, 1200), false, name);
  }
});

test('rejects ordinary binary files and excluded folders', () => {
  assert.equal(isAnalyzableFile('src/logo.png'), false);
  assert.equal(isAnalyzableFile('node_modules/left-pad/readme.md'), false);
  assert.equal(isAnalyzableFile('dist/app.js'), false);
});

test('rejects a file over the size limit', () => {
  assert.equal(isAnalyzableFile('src/big.json', 600000), false);
});

test('keeps source files', () => {
  assert.equal(isAnalyzableFile('src/app/page.tsx', 4000), true);
  assert.equal(isAnalyzableFile('lib/fileFilter.js', 3000), true);
});
