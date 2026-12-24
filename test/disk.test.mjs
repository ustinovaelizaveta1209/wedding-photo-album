import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyToDisk, diskPath } from '../supabase/functions/album/disk.mjs';

test('copies exactly the original bytes into a stable, photo-specific path', async () => {
  const original = Uint8Array.of(255,216,255,1,2,3,255,217);
  const copies = new Map();
  let activePath;
  const path = diskPath('Наша свадьба','id-1','jpg');
  const hash = data => createHash('sha256').update(data).digest('hex');
  const request = async (url, options) => {
    if (url instanceof URL) {
      assert.equal(options.headers.Authorization,'OAuth test-token');
      if (options.method === 'PUT') return new Response(null,{status:409});
      assert.equal(url.searchParams.get('overwrite'),'true');
      activePath = url.searchParams.get('path');
      return Response.json({href:'https://upload.example/file'});
    }
    if (url === 'https://storage.example/file') return new Response(original);
    assert.equal(options.method,'PUT');
    assert.equal(options.headers,undefined);
    copies.set(activePath,hash(new Uint8Array(await options.body.arrayBuffer())));
    return new Response(null,{status:201});
  };
  const transfer = photoPath => copyToDisk({token:'test-token',path:photoPath,source:'https://storage.example/file',request});
  await transfer(path);
  await transfer(path);
  assert.equal(copies.size,1);
  assert.equal(copies.get(path),hash(original));
  await transfer(diskPath('Наша свадьба','id-2','jpg'));
  assert.equal(copies.size,2);
});

test('failed transfer can be repeated after a temporary error', async () => {
  let failed = false;
  const request = async url => {
    if (url instanceof URL && url.pathname.endsWith('/resources')) return new Response(null,{status:201});
    if (url instanceof URL) return Response.json({href:'https://upload.example/file'});
    if (url.includes('storage')) return new Response('original');
    if (!failed) { failed = true; return new Response(null,{status:503}); }
    return new Response(null,{status:201});
  };
  const options = {token:'test-token',path:diskPath('Wedding','id','heic'),source:'https://storage.example/file',request};
  await assert.rejects(copyToDisk(options),/503/);
  await copyToDisk(options);
});

test('reports sent bytes and reserves 100 percent for the confirmed response', async () => {
  const size = 180000;
  const original = new Uint8Array(size).fill(17);
  const reported = [];
  let confirmed = false;
  const request = async (url, options) => {
    if (url instanceof URL && url.pathname.endsWith('/resources')) return new Response(null,{status:201});
    if (url instanceof URL) return Response.json({href:'https://upload.example/file'});
    if (url.includes('storage')) return new Response(original);
    assert.equal(options.headers['Content-Length'],String(size));
    const received = new Uint8Array(await new Response(options.body).arrayBuffer());
    assert.deepEqual(received,original);
    assert.equal(reported.at(-1),99);
    assert.ok(reported.every(percent=>percent > 0 && percent < 100));
    confirmed = true;
    return new Response(null,{status:201});
  };
  await copyToDisk({token:'test-token',path:diskPath('Wedding','id','jpg'),
    source:'https://storage.example/file',request,
    onProgress:async percent => {assert.equal(confirmed,false);reported.push(percent);},
  });
  assert.equal(confirmed,true);
});

test('checks a lost completion using the exact existing-file response', async () => {
  const {diskFileExists} = await import('../supabase/functions/album/disk.mjs');
  const path = diskPath('Wedding','unique','mp4');
  const reply = (status,error) => Response.json({error},{status});
  const probe = response => diskFileExists({token:'test-token',path,request:async url=>{
    assert.equal(url.searchParams.get('overwrite'),'false');
    assert.equal(url.searchParams.get('path'),path);
    return response;
  }});
  assert.equal(await probe(reply(409,'DiskResourceAlreadyExistsError')),true);
  assert.equal(await probe(reply(409,'DiskUploadFileUrlAlreadyExistsError')),false);
  assert.equal(await probe(reply(200,null)),false);
  assert.equal(await probe(reply(403,'ForbiddenError')),false);
});
