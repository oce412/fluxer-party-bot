const IMAGE_CONTENT_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function isPublicHostname(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)
    || host.includes(':')) return false;
  return true;
}

export function normalizeHostedImageUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || !isPublicHostname(url.hostname)) return null;
    const extension = url.pathname.split('.').pop()?.toLowerCase();
    if (!IMAGE_EXTENSIONS.has(extension)) return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

function attachmentValues(attachments) {
  if (!attachments) return [];
  if (Array.isArray(attachments)) return attachments;
  if (typeof attachments.values === 'function') {
    try { return [...attachments.values()]; } catch { /* Continue with cache or object values. */ }
  }
  if (attachments.cache && typeof attachments.cache.values === 'function') {
    try { return [...attachments.cache.values()]; } catch { /* Continue with object values. */ }
  }
  return Object.values(attachments).filter((value) => value && typeof value === 'object');
}

export function findImageAttachment(messageOrAttachments) {
  const attachments = messageOrAttachments?.attachments ?? messageOrAttachments;
  return attachmentValues(attachments).find((attachment) => {
    const contentType = String(attachment?.contentType ?? attachment?.content_type ?? '').split(';')[0].toLowerCase();
    const filename = String(attachment?.filename ?? attachment?.name ?? '');
    const extension = filename.split('.').pop()?.toLowerCase();
    return IMAGE_CONTENT_TYPES.has(contentType) || IMAGE_EXTENSIONS.has(extension);
  }) ?? null;
}

function safeImageFilename(filename, contentType) {
  const original = String(filename ?? 'image').split(/[\\/]/).pop() || 'image';
  const base = original.replace(/\.[^.]*$/, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) || 'image';
  const extension = ({
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
  })[contentType];
  return base + '.' + extension;
}

export async function downloadImageAttachment(attachment, fetchImpl = globalThis.fetch) {
  const rawUrl = String(attachment?.url ?? attachment?.proxyUrl ?? attachment?.proxy_url ?? '').trim();
  if (!rawUrl || typeof fetchImpl !== 'function') throw new TypeError('The image attachment URL is unavailable.');
  let url;
  try { url = new URL(rawUrl); } catch { throw new TypeError('The image attachment URL is invalid.'); }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new TypeError('Image attachments must use a secure HTTPS URL.');
  }

  const response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error('The image attachment could not be downloaded.');
  const contentType = String(response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!IMAGE_CONTENT_TYPES.has(contentType)) throw new TypeError('Only PNG, JPEG, WebP and GIF images are supported.');
  const declaredLength = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
    throw new RangeError('The image must be 10 MiB or smaller.');
  }

  const chunks = [];
  let size = 0;
  if (response.body && Symbol.asyncIterator in Object(response.body)) {
    for await (const chunk of response.body) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_IMAGE_BYTES) throw new RangeError('The image must be 10 MiB or smaller.');
      chunks.push(bytes);
    }
  } else {
    const bytes = Buffer.from(await response.arrayBuffer());
    size = bytes.length;
    if (size > MAX_IMAGE_BYTES) throw new RangeError('The image must be 10 MiB or smaller.');
    chunks.push(bytes);
  }
  if (size === 0) throw new TypeError('The uploaded image is empty.');

  return {
    filename: safeImageFilename(attachment.filename ?? attachment.name, contentType),
    contentType,
    data: Buffer.concat(chunks, size),
  };
}
