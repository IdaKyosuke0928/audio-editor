'use strict';
// プロジェクトファイル（.dancepj）の組み立てと読み込み、ブラウザ内への自動保存。
//
// .dancepj の中身
//   0〜7 バイト目 : "DANCEPJ1"
//   8〜11 バイト目: 設定（JSON）のバイト数（リトルエンディアン）
//   続けて設定（JSON、UTF-8）、そのあとに曲のファイルのデータを順に並べる。
//   各曲の位置は、設定の sources[].offset / length（曲のデータの先頭からのバイト数）で示す。

const ProjectFile = (() => {
  const MAGIC = 'DANCEPJ1';
  const EXTENSION = '.dancepj';

  // meta: タイムラインなどの設定。sources: [{ meta, blob }]
  function build(meta, sources) {
    let offset = 0;
    const sourceMeta = sources.map(({ meta: m, blob }) => {
      const entry = { ...m, offset, length: blob.size };
      offset += blob.size;
      return entry;
    });
    const json = new TextEncoder().encode(JSON.stringify({ ...meta, sources: sourceMeta }));
    const header = new Uint8Array(12);
    for (let i = 0; i < MAGIC.length; i++) header[i] = MAGIC.charCodeAt(i);
    new DataView(header.buffer).setUint32(8, json.length, true);
    return new Blob([header, json, ...sources.map((s) => s.blob)], { type: 'application/octet-stream' });
  }

  // 戻り値: { meta, sources: [{ meta, bytes }] }。プロジェクトファイルでなければ例外を投げる
  function parse(arrayBuffer) {
    const head = new Uint8Array(arrayBuffer, 0, Math.min(12, arrayBuffer.byteLength));
    const magic = String.fromCharCode(...head.subarray(0, 8));
    if (head.length < 12 || magic !== MAGIC) throw new Error('not a project file');
    const jsonLength = new DataView(arrayBuffer).getUint32(8, true);
    const json = new TextDecoder().decode(new Uint8Array(arrayBuffer, 12, jsonLength));
    const meta = JSON.parse(json);
    const dataStart = 12 + jsonLength;
    const sources = meta.sources.map((m) => ({
      meta: m,
      bytes: arrayBuffer.slice(dataStart + m.offset, dataStart + m.offset + m.length),
    }));
    return { meta, sources };
  }

  return { EXTENSION, build, parse };
})();

// 作業中の内容を IndexedDB に保存しておき、誤って閉じたときに復元できるようにする。
// 曲のデータは大きいので、追加したときに1回だけ保存し、操作のたびには設定だけを保存する。
const AutoSave = (() => {
  const DB_NAME = 'dance-audio-editor';
  const STATE_KEY = 'current';
  let dbPromise = null;

  function open() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('state');
          req.result.createObjectStore('sources');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }

  function request(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function transaction(stores, mode, work) {
    const db = await open();
    const tx = db.transaction(stores, mode);
    const result = await work(tx);
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return result;
  }

  // sources: [{ meta, blob }]。同じ id の曲は中身が変わらないので、保存済みなら書き直さない。
  // 別の作業を始めるときは、id が重ならないよう先に clear() すること
  async function save(meta, sources) {
    await transaction(['state', 'sources'], 'readwrite', async (tx) => {
      const store = tx.objectStore('sources');
      const keys = await request(store.getAllKeys());
      const keep = new Set(sources.map((s) => s.meta.id));
      for (const key of keys) {
        if (!keep.has(key)) store.delete(key);
      }
      for (const s of sources) {
        if (!keys.includes(s.meta.id)) store.put(s, s.meta.id);
      }
      tx.objectStore('state').put({ ...meta, sourceIds: sources.map((s) => s.meta.id) }, STATE_KEY);
    });
  }

  // 戻り値: { meta, sources: [{ meta, blob }] } または null
  async function load() {
    return await transaction(['state', 'sources'], 'readonly', async (tx) => {
      const meta = await request(tx.objectStore('state').get(STATE_KEY));
      if (!meta) return null;
      const sources = [];
      for (const id of meta.sourceIds) {
        const s = await request(tx.objectStore('sources').get(id));
        if (s) sources.push(s);
      }
      return { meta, sources };
    });
  }

  async function clear() {
    await transaction(['state', 'sources'], 'readwrite', async (tx) => {
      tx.objectStore('state').clear();
      tx.objectStore('sources').clear();
    });
  }

  return { save, load, clear };
})();
