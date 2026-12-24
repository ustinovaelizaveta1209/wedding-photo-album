import { createClient } from "npm:@supabase/supabase-js@2";
import { copyToDisk, diskFileExists, diskPath, uploadToDisk } from "./disk.mjs";

const env = Deno.env;
const db = createClient(env.get("SUPABASE_URL")!, env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const bucket = db.storage.from("wedding");
const incoming = db.storage.from("wedding-incoming");
const diskToken = env.get("YANDEX_DISK_TOKEN");
const organizer = env.get("ORGANIZER_USER_ID");
const photoFormats = new Set(["jpg", "png", "webp", "heic", "heif"]);
const videoFormats = new Set(["mp4", "mov"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checked<T>({ data, error }: {data: T; error: unknown}): T {
  if (error) throw error;
  return data;
}

function isImage(data: ArrayBuffer, ext: string) {
  const b = new Uint8Array(data);
  const ascii = (start: number, end: number) => String.fromCharCode(...b.slice(start, end));
  if (ext === "jpg") return b[0] === 255 && b[1] === 216 && b[2] === 255;
  if (ext === "png") return b[0] === 137 && ascii(1, 8) === "PNG\r\n\x1a\n";
  if (ext === "webp") return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
  return ascii(4, 8) === "ftyp" &&
    /heic|heix|heim|heis|hevc|hevx|mif1|msf1/.test(ascii(8, 64));
}

async function signed(path: string, from = bucket) {
  return checked(await from.createSignedUrl(path, 300))!.signedUrl;
}

const cameraChunkBytes = 512 * 1024;

function chunkPath(id: string, index: number) {
  return `parts/${id}/${index}`;
}

async function clearChunks(id: string) {
  const partFolder = `parts/${id}`;
  const parts = checked(await incoming.list(partFolder,{limit:100}))!;
  if (parts.length) checked(await incoming.remove(parts.map(part=>`${partFolder}/${part.name}`)));
}

async function purgeCopied() {
  const copied = checked(await db.from("photos").select("id,ext")
    .eq("transient",true).eq("backup","copied").eq("purged",false).limit(30))!;
  for (const row of copied) {
    await clearChunks(row.id);
    checked(await incoming.remove([`${row.id}.${row.ext}`]));
    checked(await db.from("photos").update({purged:true}).eq("id",row.id));
  }
}

async function purgeDeleted() {
  const cutoff = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const deleted = checked(await db.from("photos").select("id,ext,transient").eq("state","deleted")
    .eq("purged",false).lt("created_at",cutoff).limit(100))!;
  for (const row of deleted) {
    if (row.transient) {
      await clearChunks(row.id);
      checked(await incoming.remove([`${row.id}.${row.ext}`]));
    }
    else checked(await bucket.remove([`original/${row.id}.${row.ext}`,`preview/${row.id}.jpg`]));
    checked(await db.from("photos").update({purged:true}).eq("id",row.id).eq("state","deleted"));
  }
}

async function removeExpiredUploads() {
  const cutoff = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const expired = checked(await db.from("photos").select("id,ext,transient")
    .in("state",["pending","rejected"]).is("disk_sha256",null).lt("created_at",cutoff).limit(100))!;
  for (const row of expired) {
    const changed = checked(await db.from("photos").update({state:"rejected"})
      .in("state",["pending","rejected"]).eq("id",row.id).select("id"));
    if (!changed?.length) continue;
    if (row.transient) {
      await clearChunks(row.id);
      checked(await incoming.remove([`${row.id}.${row.ext}`]));
    }
    else checked(await bucket.remove([`original/${row.id}.${row.ext}`,`preview/${row.id}.jpg`]));
    checked(await db.from("photos").delete().eq("id",row.id).eq("state","rejected"));
  }
}

async function reconcileDiskTransfers(token: string) {
  const pending = checked(await db.from("photos").select("id,disk_path,backup,lease")
    .eq("transient",true).not("disk_path","is",null).in("state",["hidden","approved"])
    .or("and(backup.eq.copying,disk_progress.eq.99),and(backup.eq.waiting,attempts.gt.0),backup.eq.failed")
    .order("retry_at",{ascending:false}).limit(8))!;

  await Promise.all(pending.map(async row => {
    try {
      if (!await diskFileExists({token,path:row.disk_path})) return;
      const update = db.from("photos").update({backup:"copied",disk_progress:100,lease:null})
        .eq("id",row.id).eq("backup",row.backup).in("state",["hidden","approved"]);
      checked(await (row.lease ? update.eq("lease",row.lease) : update.is("lease",null)));
    } catch {
      console.warn("Could not reconcile a Disk transfer");
    }
  }));
}

async function backUp(folder: string) {
  if (!diskToken) return { connected: false };
  const row = checked(await db.rpc("claim_backup"))?.[0];
  if (!row) return { connected: true };
  const path = row.disk_path ?? diskPath(folder, row.id, row.ext);
  let patch: Record<string, unknown> = { disk_path: path, lease: null };
  try {
    checked(await db.from("photos").update({ disk_path: path, disk_progress: 0 }).eq("id",row.id).eq("lease",row.lease));
    const filename = `${row.id}.${row.ext}`;
    const source = row.transient ? await signed(filename,incoming) : await signed(`original/${filename}`);
    await copyToDisk({ token: diskToken, path, source, overwrite:!row.transient, onProgress: row.transient ? async (percent: number) => {
      try {
        checked(await db.from("photos").update({disk_progress:percent}).eq("id",row.id).eq("lease",row.lease));
      } catch {
        console.warn("Could not update Disk transfer progress");
      }
    } : undefined });
    patch.backup = "copied";
    patch.disk_progress = 100;
  } catch {
    patch.backup = row.attempts >= 8 ? "failed" : "waiting";
    patch.disk_progress = 0;
    patch.retry_at = new Date(Date.now() + Math.min(3600, 15 * 2 ** row.attempts) * 1000).toISOString();
  }
  checked(await db.from("photos").update(patch).eq("id", row.id).eq("lease", row.lease));
  return { connected: true };
}

declare const EdgeRuntime: {waitUntil(promise: Promise<unknown>): void};

async function runBackupTick(folder: string) {
  if (diskToken) await reconcileDiskTransfers(diskToken);
  await purgeCopied();
  await removeExpiredUploads();
  await purgeDeleted();
  return backUp(folder);
}

const maxPhotoBytes = 20 * 1024 * 1024;

function isVideo(data: ArrayBuffer) {
  const header = new Uint8Array(data, 0, Math.min(20,data.byteLength));
  const tag = String.fromCharCode(...header.slice(4,8));
  const brand = String.fromCharCode(...header.slice(8,12));
  return header.byteLength >= 16 && tag === "ftyp"
    && /^(qt  |isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV|dash)$/.test(brand);
}

async function readOriginal(req: Request, limit: number): Promise<ArrayBuffer | null> {
  const reader = req.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const {value, done} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  if (!size) return null;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

Deno.serve(async (req) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-wedding-token, x-photo-id, x-photo-name, x-photo-extension",
    "content-type": "application/json",
    "cache-control": "no-store",
  };
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
  if (req.method === "OPTIONS") return new Response(null, { headers });
  if (req.method !== "POST") return json({ error: "Метод недоступен" }, 405);
  try {
    const uploadMode = new URL(req.url).searchParams.get("upload");
    const isDiskUpload = uploadMode === "disk";
    const isCameraChunk = uploadMode === "camera-chunk";
    const input = isDiskUpload || isCameraChunk ? null : await req.json();
    const settings = checked(await db.from("settings").select("*").single())!;
    const { guest_token, disk_folder, ...album } = settings;
    if (isCameraChunk) {
      if (req.headers.get("x-wedding-token") !== guest_token) {
        return json({error:"Гостевая ссылка больше не действует"},403);
      }
      const id = req.headers.get("x-photo-id") ?? "";
      const part = new URL(req.url).searchParams.get("part");
      if (!uuid.test(id) || !part || !/^\d+$/.test(part)) return json({},400);
      const index = Number(part);
      const row = checked(await db.from("photos").select("ext,bytes,state,created_at")
        .eq("id",id).eq("guest_token",guest_token).eq("transient",true).maybeSingle());
      if (!row || row.state !== "pending" || !photoFormats.has(row.ext) ||
          Date.now() - new Date(row.created_at).getTime() > 45 * 60 * 1000) {
        return json({error:"Эта попытка загрузки закрыта. Выберите фото заново."},409);
      }
      const expected = Math.min(cameraChunkBytes,row.bytes - index * cameraChunkBytes);
      if (expected <= 0) return json({},400);
      const bytes = await readOriginal(req,expected);
      if (!bytes || bytes.byteLength !== expected) return json({error:"Получена неполная часть фото"},400);
      const path = chunkPath(id,index);
      const {error} = await incoming.upload(path,bytes,{contentType:"application/octet-stream",upsert:false});
      if (error) {
        const {data:existing} = await incoming.info(path);
        if (existing?.size !== expected) return json({error:"Часть фото не сохранена. Повторяем передачу."},503);
      }
      return json({saved:true});
    }

    if (isDiskUpload) {
      if (req.headers.get("x-wedding-token") !== guest_token || !album.accepting) {
        return json({error:"Приём фотографий закрыт"},403);
      }
      if (!diskToken) return json({error:"Яндекс Диск ожидает подключения"},503);
      const id = req.headers.get("x-photo-id") ?? "";
      const ext = req.headers.get("x-photo-extension") ?? "";
      const video = videoFormats.has(ext);
      if (!uuid.test(id) || (!video && !photoFormats.has(ext))) {
        return json({error:"Формат файла не поддерживается"},400);
      }
      const limit = video ? 40 * 1024 * 1024 : maxPhotoBytes;
      const limitLabel = video ? "40 МиБ" : "20 МиБ";
      if (Number(req.headers.get("content-length")) > limit) {
        return json({error:`Файл больше ${limitLabel}`},413);
      }
      const bytes = await readOriginal(req,limit);
      if (bytes === null) return json({error:`Загрузите файл размером до ${limitLabel}`},413);
      if (!(video ? isVideo(bytes) : isImage(bytes,ext))) {
        return json({error:"Содержимое файла не соответствует формату"},400);
      }
      const name = decodeURIComponent(req.headers.get("x-photo-name") ?? "photo").slice(0,200);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
      const sha256 = Array.from(hash, byte => byte.toString(16).padStart(2,"0")).join("");
      const {data,error} = await db.rpc("reserve_disk_photo", {
        p_id:id,p_token:guest_token,p_name:name,p_ext:ext,p_bytes:bytes.byteLength,p_sha256:sha256,
      });
      const row = data?.[0];
      if (error || !row) return json({error:"Слишком много загрузок или файл изменился. Повторите попытку."},409);
      if (["hidden","approved"].includes(row.state) && row.backup === "copied") return json({done:true});
      if (row.state !== "pending") return json({error:"Загрузка закрыта"},409);
      try {
        await uploadToDisk({token:diskToken,path:row.disk_path,file:new Blob([bytes]),onProgress:undefined});
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        console.error("Yandex Disk transfer failed",reason.startsWith("Disk ") ? reason : "network");
        return json({error:reason.endsWith("507") ? "На Яндекс Диске закончилось место" :
          "Яндекс Диск не принял файл. Повторите загрузку."},503);
      }
      checked(await db.from("photos").update({state:"hidden",backup:"copied"}).eq("id",id).eq("state","pending"));
      return json({done:true});
    }

    if (input.action === "backup") {
      const secret = env.get("BACKUP_WORKER_SECRET");
      if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) return json({}, 403);
      const task = runBackupTick(disk_folder);
      if (typeof EdgeRuntime !== "undefined") {
        EdgeRuntime.waitUntil(task.catch(() => console.error("Disk worker tick failed")));
        return json({connected:Boolean(diskToken)});
      }
      return json(await task);
    }

    const guest = input.token === guest_token;
    if (input.action === "guest" && guest) {
      return json({ names: album.names, day: album.day, welcome: album.welcome,
        color: album.color, cover: album.cover, accepting: album.accepting, diskMode: true, diskReady: Boolean(diskToken), gallery: false, photos: [] });
    }

    if (input.action === "upload-status") {
      if (!guest) return json({},403);
      const ids = Array.isArray(input.ids) ? input.ids.filter((id: unknown) =>
        typeof id === "string" && uuid.test(id)).slice(0,100) : [];
      if (!ids.length) return json({items:[]});
      const items = checked(await db.from("photos").select("id,backup,disk_progress")
        .eq("guest_token",guest_token).eq("transient",true).in("id",ids));
      return json({items});
    }

    if (["reserve-temporary","accept-temporary","camera-parts"].includes(input.action)) {
      if (!guest) return json({error:"Гостевая ссылка больше не действует"},403);
      if (!diskToken) return json({error:"Яндекс Диск ожидает подключения"},503);
      const {id,ext,name,bytes} = input;
      if (typeof id !== "string" || !uuid.test(id)) return json({},400);
      if (input.action === "reserve-temporary") {
        if (!album.accepting) return json({error:"Приём файлов закрыт"},403);
        if ((!photoFormats.has(ext) && !videoFormats.has(ext)) || typeof name !== "string" ||
          !Number.isInteger(bytes) || bytes < 1 || bytes > (videoFormats.has(ext) ? 2 * maxPhotoBytes : maxPhotoBytes)) {
          return json({error:"Размер или формат файла не поддерживается"},400);
        }
        const {data,error} = await db.rpc("reserve_temporary_media",{
          p_id:id,p_token:guest_token,p_name:name.slice(0,200),p_ext:ext,p_bytes:bytes,
        });
        if (error || !data?.[0]) return json({error:"Очередь загрузки занята. Повторите через минуту."},409);
        const row = data[0];
        if (["hidden","approved"].includes(row.state)) return json({accepted:true,backup:row.backup});
        if (row.state !== "pending" || Date.now() - new Date(row.created_at).getTime() > 45 * 60 * 1000) {
          return json({error:"Срок попытки истёк. Выберите файл заново."},409);
        }
        if (input.camera === true && photoFormats.has(ext)) return json({ready:true});
        const ticket = checked(await incoming.createSignedUploadUrl(`${id}.${ext}`))!;
        return json(ticket);
      }

      const row = checked(await db.from("photos").select("*").eq("id",id)
        .eq("guest_token",guest_token).eq("transient",true).maybeSingle());
      if (!row) return json({},404);
      if (["hidden","approved"].includes(row.state)) return json({accepted:true,backup:row.backup});
      if (row.state !== "pending") return json({error:"Выберите файл заново"},409);
      const filename = `${id}.${row.ext}`;
      const camera = input.camera === true || input.action === "camera-parts";
      if (camera && !photoFormats.has(row.ext)) return json({},400);
      if (input.action === "camera-parts") {
        const parts = checked(await incoming.list(`parts/${id}`,{limit:100}))!;
        return json({parts:parts.filter(part=>/^\d+$/.test(part.name)).map(part=>Number(part.name))});
      }
      if (camera) {
        const existing = await incoming.info(filename);
        if (existing.data?.size !== row.bytes) {
          const content = new Uint8Array(row.bytes);
          const count = Math.ceil(row.bytes / cameraChunkBytes);
          for (let first = 0; first < count; first += 4) {
            const downloads = await Promise.all(Array.from({length:Math.min(4,count-first)},(_,i)=>
              incoming.download(chunkPath(id,first + i))));
            for (const [i,download] of downloads.entries()) {
              const offset = (first + i) * cameraChunkBytes;
              if (download.error || download.data.size !== Math.min(cameraChunkBytes,row.bytes-offset)) {
                return json({error:"Не все части фото получены. Нажмите «Повторить»."},409);
              }
              content.set(new Uint8Array(await download.data.arrayBuffer()),offset);
            }
          }
          if (!isImage(content.buffer,row.ext)) return json({error:"Содержимое фото не соответствует формату"},400);
          const saved = await incoming.upload(filename,content,{contentType:"application/octet-stream",upsert:false});
          if (saved.error && (await incoming.info(filename)).data?.size !== row.bytes) {
            return json({error:"Не удалось собрать фото. Нажмите «Повторить»."},503);
          }
        }
      }
      const {data:info,error} = await incoming.info(filename);
      if (error || !info) return json({error:"Файл ещё загружается. Повторите попытку."},409);
      const response = await fetch(await signed(filename,incoming),{headers:{Range:"bytes=0-63"}});
      if (!response.ok) return json({error:"Не удалось проверить файл. Повторите попытку."},503);
      const header = await response.arrayBuffer();
      const valid = videoFormats.has(row.ext) ? isVideo(header) : isImage(header,row.ext);
      if (info.size !== row.bytes || !valid) {
        checked(await db.from("photos").update({state:"rejected"}).eq("id",id).eq("state","pending"));
        return json({error:"Формат файла или его размер не соответствует заявленному"},400);
      }
      const updated = checked(await db.from("photos").update({state:"hidden"})
        .eq("id",id).eq("state","pending").select("backup"));
      if (updated?.length) return json({accepted:true,backup:updated[0].backup});
      const latest = checked(await db.from("photos").select("state,backup").eq("id",id).single());
      if (latest && ["hidden","approved"].includes(latest.state)) return json({accepted:true,backup:latest.backup});
      return json({error:"Повторите попытку загрузки"},409);
    }

    if (input.action === "reserve") return json({error:"Обновите страницу для загрузки на Яндекс Диск"},409);
    if (input.action === "finish") {
      if (!guest || !album.accepting) return json({error:"Приём фотографий закрыт"},403);
      const { id } = input;
      if (!uuid.test(id)) return json({},400);
      const row = checked(await db.from("photos").select("*").eq("id",id).eq("guest_token",guest_token).is("disk_sha256",null).eq("transient",false).maybeSingle());
      if (!row) return json({},404);
      if (["hidden","approved"].includes(row.state)) return json({done:true});
      if (row.state !== "pending") return json({},409);
      const path = `original/${id}.${row.ext}`;
      const original = await bucket.download(path);
      if (original.error) return json({error:"Оригинал ещё не загружен"},409);
      if (original.data.size !== row.bytes || !isImage(await original.data.arrayBuffer(),row.ext)) {
        checked(await db.from("photos").update({state:"rejected"}).eq("id",id).eq("state","pending"));
        await bucket.remove([path,`preview/${id}.jpg`]);
        return json({error:"Формат файла или его размер не соответствует заявленному"},400);
      }
      const preview = await bucket.download(`preview/${id}.jpg`);
      const hasPreview = !preview.error && preview.data.size <= 900000 &&
        isImage(await preview.data.arrayBuffer(),"jpg");
      const updated = checked(await db.from("photos").update({state:"hidden",preview:hasPreview})
        .eq("state","pending").eq("id",id).select("id"));
      if (!updated?.length) {
        const latest = checked(await db.from("photos").select("state").eq("id",id).single());
        if (!latest || !["approved","hidden"].includes(latest.state)) return json({},409);
      }
      return json({done:true});
    }

    const bearer = req.headers.get("authorization")?.replace(/^Bearer /i,"") ?? "";
    const { data: { user } } = await db.auth.getUser(bearer);
    if (!organizer || user?.id !== organizer) return json({error:"Доступ закрыт"},403);

    if (input.action === "admin") {
      const rows = checked(await db.from("photos").select("id,name,ext,bytes,state,preview,backup,created_at,disk_sha256,transient")
        .in("state",["hidden","approved","deleted"]).order("created_at",{ascending:false})
        .range(input.offset || 0,(input.offset || 0) + 99))!;
      return json({settings:{...album,guest_token,disk_folder},connected:Boolean(diskToken),photos:
        await Promise.all(rows.map(async ({disk_sha256, transient, ...row}) => ({...row,diskOnly:Boolean(disk_sha256 || transient),url: row.preview && row.state !== "deleted" ?
          await signed(`preview/${row.id}.jpg`) : null})))});
    }
    if (input.action === "settings") {
      const { names, day, welcome, color, cover, gallery, accepting, disk_folder } = input.settings;
      if (typeof disk_folder !== "string" || !disk_folder.trim() || /[/\\]/.test(disk_folder)) {
        return json({error:"Укажите имя папки без косых черт"},400);
      }
      if (cover && !/^https:\/\//i.test(cover)) return json({error:"Для обложки нужна HTTPS-ссылка"},400);
      checked(await db.from("settings").update({names,day:day || null,welcome,color,cover:cover || null,
        gallery,accepting,disk_folder}).eq("id",true));
      return json({});
    }
    if (input.action === "rotate") {
      checked(await db.from("settings").update({guest_token:crypto.randomUUID()}).eq("id",true));
      return json({});
    }
    if (input.action === "retry") {
      checked(await db.from("photos").update({backup:"waiting",attempts:0,retry_at:new Date().toISOString()})
        .eq("backup","failed"));
      return json({});
    }
    if (input.action === "original" || input.action === "moderate") {
      const row = checked(await db.from("photos").select("*").eq("id",input.id).in("state",["hidden","approved"]).single())!;
      const path = `original/${row.id}.${row.ext}`;
      if (input.action === "original") {
        if (row.disk_sha256 || row.transient) return json({error:"Оригинал доступен в папке на Яндекс Диске"},409);
        return json({url:await signed(path)});
      }
      if (!["hidden","approved","deleted"].includes(input.state)) return json({},400);
      if (input.state === "deleted") {
        const changed = checked(await db.from("photos").update({state:"deleted",
          backup:row.backup === "copied" ? "copied" : "missing"})
          .eq("id",row.id).eq("backup",row.backup).neq("backup","copying").select("id"));
        if (!changed?.length) return json({error:"Идёт резервное копирование. Повторите позже."},409);
        if (!row.disk_sha256 && !row.transient) checked(await bucket.remove([path,`preview/${row.id}.jpg`]));
      } else {
        checked(await db.from("photos").update({state:input.state}).eq("id",row.id).in("state",["hidden","approved"]));
      }
      return json({});
    }
    return json({},404);
  } catch (error) {
    console.error("Album request failed", error instanceof Error ? error.name : "database");
    return json({error:"Операция не выполнена. Попробуйте ещё раз."},500);
  }
});
