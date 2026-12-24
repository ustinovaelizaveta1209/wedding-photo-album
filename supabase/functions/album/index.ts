import { createClient } from "npm:@supabase/supabase-js@2";
import { copyToDisk, diskPath } from "./disk.mjs";

const env = Deno.env;
const db = createClient(env.get("SUPABASE_URL")!, env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const bucket = db.storage.from("wedding");
const diskToken = env.get("YANDEX_DISK_TOKEN");
const organizer = env.get("ORGANIZER_USER_ID");
const formats = new Set(["jpg", "png", "webp", "heic", "heif"]);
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

async function signed(path: string) {
  return checked(await bucket.createSignedUrl(path, 300))!.signedUrl;
}

async function purgeDeleted() {
  const cutoff = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const deleted = checked(await db.from("photos").select("id,ext").eq("state","deleted")
    .eq("purged",false).lt("created_at",cutoff).limit(100))!;
  for (const row of deleted) {
    checked(await bucket.remove([`original/${row.id}.${row.ext}`,`preview/${row.id}.jpg`]));
    checked(await db.from("photos").update({purged:true}).eq("id",row.id).eq("state","deleted"));
  }
}

async function removeExpiredUploads() {
  const cutoff = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const expired = checked(await db.from("photos").select("id,ext")
    .in("state",["pending","rejected"]).lt("created_at",cutoff).limit(100))!;
  for (const row of expired) {
    const changed = checked(await db.from("photos").update({state:"rejected"})
      .in("state",["pending","rejected"]).eq("id",row.id).select("id"));
    if (!changed?.length) continue;
    checked(await bucket.remove([`original/${row.id}.${row.ext}`,`preview/${row.id}.jpg`]));
    checked(await db.from("photos").delete().eq("id",row.id).eq("state","rejected"));
  }
}

async function backUp(folder: string) {
  if (!diskToken) return { connected: false };
  const row = checked(await db.rpc("claim_backup"))?.[0];
  if (!row) return { connected: true };
  const path = row.disk_path ?? diskPath(folder, row.id, row.ext);
  let patch: Record<string, unknown> = { disk_path: path, lease: null };
  try {
    checked(await db.from("photos").update({ disk_path: path }).eq("id",row.id).eq("lease",row.lease));
    const directory = new URL("https://cloud-api.yandex.net/v1/disk/resources");
    directory.searchParams.set("path", path.substring(0, path.lastIndexOf("/")));
    const response = await fetch(directory, {
      method: "PUT", headers: { Authorization: `OAuth ${diskToken}` },
    });
    if (!response.ok && response.status !== 409) throw new Error("Cannot create Disk folder");
    await copyToDisk({ token: diskToken, path, source: await signed(`original/${row.id}.${row.ext}`) });
    patch.backup = "copied";
  } catch {
    patch.backup = row.attempts >= 8 ? "failed" : "waiting";
    patch.retry_at = new Date(Date.now() + Math.min(3600, 15 * 2 ** row.attempts) * 1000).toISOString();
  }
  checked(await db.from("photos").update(patch).eq("id", row.id).eq("lease", row.lease));
  return { connected: true };
}

Deno.serve(async (req) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "content-type": "application/json",
    "cache-control": "no-store",
  };
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
  if (req.method === "OPTIONS") return new Response(null, { headers });
  if (req.method !== "POST") return json({ error: "Метод недоступен" }, 405);
  try {
    const input = await req.json();
    const settings = checked(await db.from("settings").select("*").single())!;
    const { guest_token, disk_folder, ...album } = settings;
    if (input.action === "backup") {
      const secret = env.get("BACKUP_WORKER_SECRET");
      if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) return json({}, 403);
      await removeExpiredUploads();
      await purgeDeleted();
      return json(await backUp(disk_folder));
    }

    const guest = input.token === guest_token;
    if (input.action === "guest" && guest) {
      const rows = album.gallery ? checked(await db.from("photos")
        .select("id,preview,created_at").eq("state","approved")
        .order("created_at",{ascending:false}).limit(Math.max(100, Math.min(1000, Number(input.limit) || 100))))! : [];
      const photos = await Promise.all(rows.map(async row => ({
        id: row.id, url: row.preview ? await signed(`preview/${row.id}.jpg`) : null,
      })));
      return json({ names: album.names, day: album.day, welcome: album.welcome,
        color: album.color, cover: album.cover, accepting: album.accepting, gallery: album.gallery, photos });
    }

    if (["reserve", "finish"].includes(input.action)) {
      if (!guest || !album.accepting) return json({error:"Приём фотографий закрыт"},403);
      const { id, ext, name, bytes } = input;
      if (!uuid.test(id)) return json({},400);
      if (input.action === "reserve") {
        if (!formats.has(ext) || typeof name !== "string" || !Number.isInteger(bytes) || bytes < 1 || bytes > 20971520) {
          return json({error:"Поддерживаются JPEG, PNG, WebP и HEIC/HEIF до 20 МиБ"},400);
        }
        const result = await db.rpc("reserve_photo", {
          p_id:id, p_token:guest_token, p_name:name.slice(0,200), p_ext:ext, p_bytes:bytes,
        });
        if (result.error || !result.data?.[0]) return json({error:"Лимит загрузки исчерпан или приём закрыт"},409);
        const row = result.data[0];
        if (["hidden","approved"].includes(row.state)) return json({done:true});
        if (row.state !== "pending" || row.ext !== ext || row.bytes !== bytes ||
            Date.now() - new Date(row.created_at).getTime() > 45 * 60 * 1000) return json({},409);
        const originalPath = `original/${id}.${ext}`;
        const previewPath = `preview/${id}.jpg`;
        const original = checked(await bucket.createSignedUploadUrl(originalPath))!;
        const preview = checked(await bucket.createSignedUploadUrl(previewPath))!;
        return json({original, preview});
      }

      const row = checked(await db.from("photos").select("*").eq("id",id).eq("guest_token",guest_token).maybeSingle());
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
      const rows = checked(await db.from("photos").select("id,name,ext,bytes,state,preview,backup,created_at")
        .in("state",["hidden","approved","deleted"]).order("created_at",{ascending:false})
        .range(input.offset || 0,(input.offset || 0) + 99))!;
      return json({settings:{...album,guest_token,disk_folder},connected:Boolean(diskToken),photos:
        await Promise.all(rows.map(async row => ({...row,url: row.preview && row.state !== "deleted" ?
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
      if (input.action === "original") return json({url:await signed(path)});
      if (!["hidden","approved","deleted"].includes(input.state)) return json({},400);
      if (input.state === "deleted") {
        const changed = checked(await db.from("photos").update({state:"deleted",
          backup:row.backup === "copied" ? "copied" : "missing"})
          .eq("id",row.id).eq("backup",row.backup).neq("backup","copying").select("id"));
        if (!changed?.length) return json({error:"Идёт резервное копирование. Повторите позже."},409);
        checked(await bucket.remove([path,`preview/${row.id}.jpg`]));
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
