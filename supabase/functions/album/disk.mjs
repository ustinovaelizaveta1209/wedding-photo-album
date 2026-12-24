export function diskPath(folder, id, extension) {
  return `disk:/${folder}/${id}.${extension}`;
}

function uploadTicket(path, overwrite) {
  const url = new URL('https://cloud-api.yandex.net/v1/disk/resources/upload');
  url.search = new URLSearchParams({ path, overwrite: String(overwrite) });
  return url;
}

async function alreadyExists(response) {
  if (response.status !== 409) return false;
  const error = await response.json().catch(() => null);
  return error?.error === 'DiskResourceAlreadyExistsError';
}

export async function diskFileExists({ token, path, request = fetch }) {
  const response = await request(uploadTicket(path, false), {
    headers: { Authorization: `OAuth ${token}` },
    signal: AbortSignal.timeout(3500),
  });
  return alreadyExists(response);
}

export async function copyToDisk({ token, path, source, request = fetch, onProgress, overwrite = true }) {
  const response = await request(source);
  if (!response.ok) throw new Error(`Original HTTP ${response.status}`);
  await uploadToDisk({ token, path, file: await response.blob(), request, onProgress, overwrite });
}

export async function uploadToDisk({ token, path, file, request = fetch, onProgress, overwrite = true }) {
  const authorize = { Authorization: `OAuth ${token}` };
  const directory = new URL('https://cloud-api.yandex.net/v1/disk/resources');
  directory.searchParams.set('path', path.slice(0, path.lastIndexOf('/')));
  const mkdir = await request(directory, { method: 'PUT', headers: authorize });
  if (!mkdir.ok && mkdir.status !== 409) throw new Error(`Disk folder HTTP ${mkdir.status}`);

  const ticket = await request(uploadTicket(path, overwrite), { headers: authorize });
  if (!overwrite && await alreadyExists(ticket)) return;
  if (!ticket.ok) throw new Error(`Disk upload ticket HTTP ${ticket.status}`);
  const { href } = await ticket.json();
  if (new URL(href).protocol !== 'https:') throw new Error('Invalid upload URL');
  const transfer = { method: 'PUT', body: file };
  if (onProgress && file.size > 0) {
    let sent = 0;
    let lastPercent = 0;
    let lastUpdate = 0;
    transfer.headers = { 'Content-Length': String(file.size) };
    transfer.duplex = 'half';
    transfer.body = file.stream().pipeThrough(new TransformStream({
      async transform(chunk, controller) {
        controller.enqueue(chunk);
        sent += chunk.byteLength;
        const percent = Math.min(99, Math.floor(100 * sent / file.size));
        const now = Date.now();
        if (percent > lastPercent && (now - lastUpdate >= 1000 || percent === 99)) {
          lastPercent = percent;
          lastUpdate = now;
          await onProgress(percent);
        }
      },
    }));
  }
  const result = await request(href, transfer);
  if (!result.ok) throw new Error(`Disk upload HTTP ${result.status}`);
}
