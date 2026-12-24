import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createClient } from '@supabase/supabase-js';
import QRCode from 'qrcode';
import { Zip, ZipPassThrough } from 'fflate';
import './style.css';

const endpoint = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const supabase = endpoint && key ? createClient(endpoint, key) : null;
const hashParams = new URLSearchParams(location.hash.slice(1));
const token = hashParams.get('album');
const adminPath = location.hash === '#admin';

async function api<T>(action: string, values: object = {}): Promise<T> {
  const session = adminPath ? (await supabase!.auth.getSession()).data.session : null;
  const response = await fetch(`${endpoint}/functions/v1/album`, {
    method: 'POST',
    headers: { apikey: key, 'Content-Type': 'application/json',
      ...(session && { Authorization: `Bearer ${session.access_token}` }) },
    body: JSON.stringify({ action, token, ...values }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'Операция недоступна');
  return result;
}

type Photo = { id: string; url: string | null; name: string; ext: string;
  state: string; backup: string; bytes: number; diskOnly: boolean };
type Settings = { names: string; day: string | null; welcome: string; color: string;
  cover: string | null; accepting: boolean; gallery: boolean; disk_folder: string;
  guest_token: string; quota: number };
type GuestData = Settings & { diskReady: boolean };
type AdminData = { settings: Settings; photos: Photo[]; connected: boolean };
type Job = { id: string; file: File; kind: 'photo' | 'video'; state: string; retry?: boolean };

const message = (error: unknown) => error instanceof Error ? error.message : 'Операция недоступна';

async function uploadToAlbum(job: Job) {
  const {id,file} = job;
  const extension = (file.name.split('.').pop() ?? '').toLowerCase().replace(/^jpeg$/, 'jpg');
  const video = job.kind === 'video';
  const formats = video ? ['mp4','mov'] : ['jpg','png','webp','heic','heif'];
  if (!formats.includes(extension)) throw new Error(video ?
    'Выберите видео в формате MP4 или MOV' : 'Выберите фото в формате JPEG, PNG, WebP или HEIC');
  const limit = video ? 40 : 20;
  if (file.size < 1 || file.size > limit * 1024 * 1024) {
    throw new Error(`Размер файла должен быть до ${limit} МиБ`);
  }
  const response = await fetch(`${endpoint}/functions/v1/album?upload=disk`, {
    method:'POST',
    headers:{
      apikey:key, 'Content-Type':'application/octet-stream',
      'X-Wedding-Token':token ?? '',
      'X-Photo-Id':id, 'X-Photo-Name':encodeURIComponent(file.name),
      'X-Photo-Extension':extension,
    },
    body:file,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.done) throw new Error(result.error ?? 'Не удалось отправить файл');
}

function Guest() {
  const [album, setAlbum] = useState<GuestData>();
  const [error, setError] = useState('');
  const [jobs, setJobs] = useState<Job[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    async function refresh() {
      try {
        const data = await api<GuestData>('guest');
        if (alive) { setAlbum(data); setError(''); }
      } catch (e) {
        if (alive) { setAlbum(undefined); setError(message(e)); }
      }
    }
    void refresh();
    const timer = setInterval(refresh, 15000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  const update = (id: string, state: string, retry = false) =>
    setJobs(current => current.map(job => job.id === id ? {...job,state,retry} : job));

  async function send(batch: Job[]) {
    setBusy(true);
    for (const job of batch) {
      try {
        update(job.id, job.kind === 'video' ? 'Отправляем видео…' : 'Отправляем фото…');
        await uploadToAlbum(job);
        update(job.id,job.kind === 'video' ? 'Видео отправлено' : 'Фото отправлено');
      } catch (e) { update(job.id,message(e),true); }
    }
    setBusy(false);
  }
  function select(files: FileList | null, kind: Job['kind'] = 'photo') {
    if (!files?.length) return;
    const batch = Array.from(files, file => ({ id:crypto.randomUUID(), file, kind, state:'В очереди' }));
    setJobs(current => [...current,...batch]);
    void send(batch);
  }

  if (!album) return <main><h1>Свадебный альбом</h1><p role="status">{error || 'Открываем альбом…'}</p></main>;
  const canSend = album.accepting && album.diskReady;
  return <main style={{'--accent':album.color} as React.CSSProperties}>
    <header>
      {album.cover && <img className="cover" src={album.cover} alt="" />}
      <h1>{album.names}</h1>
      {album.day && <p><time dateTime={album.day}>{new Date(album.day+'T12:00:00').toLocaleDateString('ru-RU',{dateStyle:'long'})}</time></p>}
      <p>{album.welcome}</p>
    </header>
    {canSend ? <section className="actions">
      <label className="button">Сделать фото<input type="file" accept="image/*" capture="environment"
        disabled={busy} onChange={e => {select(e.target.files);e.target.value='';}} /></label>
      <label className="button secondary">Загрузить из галереи<input type="file"
        accept="image/*,.heic,.heif" multiple disabled={busy}
        onChange={e => {select(e.target.files);e.target.value='';}} /></label>
      <label className="button secondary">Загрузить видео<input type="file"
        accept="video/mp4,video/quicktime,.mp4,.mov" multiple disabled={busy}
        onChange={e => {select(e.target.files,'video');e.target.value='';}} /></label>
    </section> : <p>{album.accepting ? "Альбом готовится к приёму фотографий." : "Приём фотографий приостановлен."}</p>}
    {!!jobs.length && <ul aria-live="polite">{jobs.map(job =>
      <li key={job.id}>{job.file.name} · {job.state}{job.retry && canSend &&
        <button disabled={busy} onClick={() => void send([job])}>Повторить</button>}</li>)}</ul>}
  </main>;
}

function PrintCard() {
  const [qr, setQr] = useState('');
  const [names, setNames] = useState('Свадебный альбом');
  const [error,setError] = useState('');
  useEffect(() => {
    const link = `${location.origin}${location.pathname}#album=${encodeURIComponent(token ?? '')}`;
    void Promise.all([api<GuestData>('guest'),QRCode.toDataURL(link,{width:800,margin:4})])
      .then(([album,image])=>{setNames(album.names);setQr(image);})
      .catch(e=>setError(message(e)));
  },[]);
  return <main><section><div className="print">
    <h1>{names}</h1><p>Отсканируйте, чтобы сделать фото</p>
    {qr && <img className="qr" src={qr} alt="QR-код свадебного альбома"/>}
    </div>{qr && <div className="actions">
      <a className="button" href={qr} download="wedding-qr.png">Скачать QR в PNG</a>
      <button className="secondary" onClick={()=>window.print()}>Печать</button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </section></main>;
}

function Thumbnail({photo}:{photo:Photo}) {
  return photo.url ? <img className="photo" src={photo.url} loading="lazy" alt={photo.name || 'Фото гостя'}/>
    : <div className="placeholder">Превью недоступно</div>;
}

function fileName(photo: Photo) {
  const base = photo.name.replace(/\.[^.]*$/, '').replace(/[^\p{L}\p{N}_. -]/gu,'_').slice(0,100);
  return `${base || 'photo'}-${photo.id}.${photo.ext}`;
}

function save(blob: Blob, name: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

async function downloadArchive(photos: Photo[], part: number) {
  const chunks: BlobPart[] = [];
  let zipError: Error | null = null;
  const zip = new Zip((error, chunk) => {
    if (error) zipError = error;
    else if (chunk) chunks.push(new Uint8Array(chunk));
  });
  for (const photo of photos) {
    const {url} = await api<{url:string}>('original',{id:photo.id});
    const response = await fetch(url);
    if (!response.ok) throw new Error('Не удалось скачать оригинал');
    const entry = new ZipPassThrough(fileName(photo));
    zip.add(entry);
    entry.push(new Uint8Array(await response.arrayBuffer()),true);
  }
  zip.end();
  if (zipError) throw zipError;
  save(new Blob(chunks,{type:'application/zip'}),`wedding-part-${part}.zip`);
}

function Admin() {
  const [session, setSession] = useState(false);
  const [ready, setReady] = useState(false);
  const [data, setData] = useState<AdminData>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [qr, setQr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const {data:{subscription}} = supabase!.auth.onAuthStateChange((_event,current) => {
      setSession(Boolean(current)); setReady(true);
    });
    return () => subscription.unsubscribe();
  }, []);
  async function refresh() {
    const first = await api<AdminData>('admin');
    for (let offset=100; first.photos.length === offset; offset+=100) {
      const next = await api<AdminData>('admin',{offset});
      first.photos.push(...next.photos);
    }
    setData(first);
  }
  async function run(task: () => Promise<unknown>) {
    setBusy(true);setError('');setNotice('');
    try { await task(); } catch(e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  useEffect(() => { if (session) void run(refresh); else setData(undefined); },[session]);
  const settings = data?.settings;
  const guestLink = settings ? `${location.origin}${location.pathname}#album=${settings.guest_token}` : '';
  useEffect(() => {
    if (guestLink) void QRCode.toDataURL(guestLink,{width:640,margin:4}).then(setQr).catch(e=>setError(message(e)));
  },[guestLink]);

  if (!ready) return <main><p>Загружаем кабинет…</p></main>;
  if (!session) return <main><h1>Вход организатора</h1>
    <form onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      void run(async () => {
        const {error} = await supabase!.auth.signInWithPassword({
          email:String(fields.get('email')),password:String(fields.get('password')),
        });
        if (error) throw new Error('Проверьте почту и пароль');
      });
    }}>
      <label>Почта<input name="email" type="email" autoComplete="username" required/></label>
      <label>Пароль<input name="password" type="password" autoComplete="current-password" required/></label>
      <button disabled={busy}>Войти</button>
    </form>{error && <p role="alert">{error}</p>}</main>;

  const change = <K extends keyof Settings>(key: K, value: Settings[K]) =>
    setData(current => current ? {...current,settings:{...current.settings,[key]:value}} : current);
  const action = (name:string, values:object = {}) => void run(async () => {await api(name,values);await refresh();});
  const active = data?.photos.filter(photo => photo.state !== 'deleted') ?? [];
  const parts: Photo[][] = [];
  let partBytes = 0;
  for (const photo of active.filter(photo=>!photo.diskOnly)) {
    if (!parts.length || partBytes + photo.bytes > 64*1024*1024) {parts.push([]);partBytes=0;}
    parts.at(-1)!.push(photo);
    partBytes += photo.bytes;
  }
  return <main className="admin">
    <h1>Кабинет организатора</h1>
    <div className="actions"><button onClick={()=>void run(refresh)} disabled={busy}>Обновить</button>
    <button className="secondary" onClick={()=>void supabase!.auth.signOut()}>Выйти</button></div>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {data && settings && <>
      <section><h2>Настройки альбома</h2>
        <form onSubmit={event=>{event.preventDefault();action('settings',{settings});}}>
          <label>Имена пары<input value={settings.names} required onChange={e=>change('names',e.target.value)}/></label>
          <label>Дата<input type="date" value={settings.day ?? ''} onChange={e=>change('day',e.target.value)}/></label>
          <label>Приветствие<textarea value={settings.welcome} onChange={e=>change('welcome',e.target.value)}/></label>
          <label>Цвет<input type="color" value={settings.color} onChange={e=>change('color',e.target.value)}/></label>
          <label>HTTPS-ссылка на обложку<input type="url" value={settings.cover ?? ''} onChange={e=>change('cover',e.target.value)}/></label>
          <label>Папка на Яндекс Диске<input value={settings.disk_folder} onChange={e=>change('disk_folder',e.target.value)} required/></label>
          <label className="check"><input type="checkbox" checked={settings.accepting} onChange={e=>change('accepting',e.target.checked)}/>Принимать фотографии</label>
          <button disabled={busy}>Сохранить</button>
        </form>
      </section>
      <section>
        <div className="print"><h2>{settings.names}</h2><p>Отсканируйте, чтобы добавить фото</p>
        {qr && <img className="qr" src={qr} alt="QR-код свадебного альбома"/>}</div>
        <div className="actions"><button onClick={()=>void run(async()=>{await navigator.clipboard.writeText(guestLink);setNotice('Ссылка скопирована');})}>Копировать ссылку</button>
          {qr && <a className="button secondary" href={qr} download="wedding-qr.png">Скачать PNG</a>}
          <button className="secondary" onClick={()=>window.print()}>Печать</button>
          <button className="secondary" onClick={()=>{if(confirm('Старый QR-код перестанет принимать гостей. Создать новый?')) action('rotate');}}>Переиздать ссылку</button>
        </div>
      </section>
      <section><h2>Хранилище Яндекс Диска</h2>
        <p>{data.connected ? 'Токен настроен на сервере' : 'Ожидает подключения'}</p>
        <p>В очереди {data.photos.filter(p=>['waiting','copying'].includes(p.backup)).length} · Скопировано {data.photos.filter(p=>p.backup==='copied').length} · Требуют внимания {data.photos.filter(p=>['failed','missing'].includes(p.backup)).length}</p>
        <button disabled={busy} onClick={()=>action('retry')}>Повторить неудачные попытки</button>
      </section>
      <section><h2>Снимки</h2>
        <p>Новые оригиналы хранятся на Яндекс Диске. Снимков в альбоме: {active.length}.</p>
        <div className="actions">{parts.map((part,index)=><button key={index} disabled={busy}
          onClick={()=>void run(()=>downloadArchive(part,index+1))}>ZIP {index+1} из {parts.length}</button>)}</div>
        <div className="grid">{data.photos.map(photo=><article key={photo.id}>
          {!photo.diskOnly && <Thumbnail photo={photo}/>}<p className="filename">{photo.name}</p>
          <small>{{waiting:'В очереди',copying:'Копируется',copied:'Есть копия',failed:'Ошибка копирования',missing:'Оригинал удалён до копирования'}[photo.backup]}</small>
          {photo.state !== 'deleted' && <div className="photo-actions">
            {!photo.diskOnly && <button disabled={busy} onClick={()=>void run(async()=>{
              const {url}=await api<{url:string}>('original',{id:photo.id});
              const response=await fetch(url);
              if(!response.ok) throw new Error('Скачивание не удалось');
              save(await response.blob(),fileName(photo));
            })}>Оригинал</button>}
            <button disabled={busy} onClick={()=>{if(confirm('Убрать запись из альбома? Фото на Яндекс Диске сохранится.')) action('moderate',{id:photo.id,state:'deleted'});}}>Удалить</button>
          </div>}
        </article>)}</div>
      </section>
    </>}
  </main>;
}

createRoot(document.getElementById('root')!).render(
  !supabase ? <main><h1>Свадебный альбом</h1><p>Требуется подключение Supabase.</p></main>
  : adminPath ? <Admin/> : token && hashParams.has('print') ? <PrintCard/> : token ? <Guest/> :
  <main><h1>Свадебный альбом</h1><p>Отсканируйте QR-код с приглашения или карточки на столе.</p>
    <a href="#admin" onClick={() => setTimeout(() => location.reload(),0)}>Вход организатора</a></main>,
);
