import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadImageAttachment, findImageAttachment, normalizeHostedImageUrl } from '../src/image-input.js';

test('accepts public HTTPS image URLs and rejects non-image or unsafe URLs', () => {
  assert.equal(normalizeHostedImageUrl('https://cdn.example.com/help.png?width=800#view'), 'https://cdn.example.com/help.png?width=800');
  assert.equal(normalizeHostedImageUrl('http://cdn.example.com/help.png'), null);
  assert.equal(normalizeHostedImageUrl('https://example.com/page'), null);
  assert.equal(normalizeHostedImageUrl('https://localhost/image.png'), null);
  assert.equal(normalizeHostedImageUrl('https://user:pass@example.com/image.png'), null);
});

test('finds an image attachment among other files', () => {
  const image = { filename: 'poster.webp', contentType: 'image/webp', url: 'https://cdn.example.com/poster.webp' };
  assert.equal(findImageAttachment({ attachments: [{ filename: 'notes.txt' }, image] }), image);
});

test('downloads and validates image bytes with a bounded response size', async () => {
  const data = Buffer.from([1, 2, 3, 4]);
  const fetcher = async () => new Response(data, {
    status: 200,
    headers: { 'content-type': 'image/png', 'content-length': String(data.length) },
  });
  const result = await downloadImageAttachment({
    filename: 'My poster.png',
    url: 'https://cdn.example.com/poster.png',
  }, fetcher);
  assert.equal(result.filename, 'My_poster.png');
  assert.equal(result.contentType, 'image/png');
  assert.deepEqual(result.data, data);

  await assert.rejects(
    downloadImageAttachment({ filename: 'x.svg', url: 'https://cdn.example.com/x.svg' }, async () =>
      new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } })),
    /Only PNG/,
  );
});
