export function diskPath(folder, id, extension) {
  return `disk:/${folder}/${id}.${extension}`;
}

export async function copyToDisk({ token, path, source, request = fetch }) {
  const authorize = { Authorization: `OAuth ${token}` };
  const uploadURL = new URL('https://cloud-api.yandex.net/v1/disk/resources/upload');
  uploadURL.search = new URLSearchParams({ path, overwrite: 'true' });
  const ticket = await request(uploadURL, { headers: authorize });
  if (!ticket.ok) throw new Error(`Disk upload ticket HTTP ${ticket.status}`);
  const { href } = await ticket.json();
  if (new URL(href).protocol !== 'https:') throw new Error('Invalid upload URL');
  const response = await request(source);
  if (!response.ok) throw new Error(`Original HTTP ${response.status}`);
  const result = await request(href, { method: 'PUT', body: await response.blob() });
  if (!result.ok) throw new Error(`Disk upload HTTP ${result.status}`);
}
