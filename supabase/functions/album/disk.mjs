export function diskPath(folder, id, extension) {
  return `disk:/${folder}/${id}.${extension}`;
}

export async function copyToDisk({ token, path, source, request = fetch }) {
  const response = await request(source);
  if (!response.ok) throw new Error(`Original HTTP ${response.status}`);
  await uploadToDisk({ token, path, file: await response.blob(), request });
}

export async function uploadToDisk({ token, path, file, request = fetch }) {
  const authorize = { Authorization: `OAuth ${token}` };
  const directory = new URL('https://cloud-api.yandex.net/v1/disk/resources');
  directory.searchParams.set('path', path.slice(0, path.lastIndexOf('/')));
  const mkdir = await request(directory, { method: 'PUT', headers: authorize });
  if (!mkdir.ok && mkdir.status !== 409) throw new Error(`Disk folder HTTP ${mkdir.status}`);

  const uploadURL = new URL('https://cloud-api.yandex.net/v1/disk/resources/upload');
  uploadURL.search = new URLSearchParams({ path, overwrite: 'true' });
  const ticket = await request(uploadURL, { headers: authorize });
  if (!ticket.ok) throw new Error(`Disk upload ticket HTTP ${ticket.status}`);
  const { href } = await ticket.json();
  if (new URL(href).protocol !== 'https:') throw new Error('Invalid upload URL');
  const result = await request(href, { method: 'PUT', body: file });
  if (!result.ok) throw new Error(`Disk upload HTTP ${result.status}`);
}
