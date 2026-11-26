'use strict';
// 画面の操作。状態は state にまとめ、変更したら refresh() で画面に反映する。

const COLORS = ['#5b9cff', '#ff8a5b', '#59c98b', '#c77dff', '#ffcc4d', '#4dd2d6', '#ff6f9f', '#a3b85a'];
const CROSSFADE_CHOICES = [0, 0.5, 1, 2, 3, 5];
const JUNCTION_MARGIN = 4; // つなぎ目を試聴するとき、前後に何秒聞くか
const MAX_PEAK = 0.97; // 書き出し時、これを超える音があれば全体の音量を下げる

const $ = (id) => document.getElementById(id);

const state = {
  sources: [], // { id, name, type, blob, buffer, peaks, duration, color, hidden }。blob は保存用の元のファイルのデータ
  clips: [], // { id, sourceId, start, end, gainDb, crossfade }
  fadeIn: 0,
  fadeOut: 3,
};

const editor = {
  sourceId: null,
  selection: null, // { start, end }
  cursor: 0,
  viewStart: 0,
  viewDur: 0,
  editingClipId: null,
};

let timelineCursor = 0;
let nextId = 1;

// ---------- 共通 ----------

function fmt(t) {
  if (!isFinite(t)) return '-';
  const sign = t < 0 ? '-' : '';
  t = Math.abs(t);
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${sign}${m}:${s.toFixed(1).padStart(4, '0')}`;
}

// 「1:15.5」「75.5」のどちらの書き方でも秒に直す
function parseTime(text) {
  const s = String(text).trim().replace(/[：]/g, ':').replace(/[．]/g, '.');
  if (s === '') return NaN;
  const parts = s.split(':');
  if (parts.length > 2) return NaN;
  const nums = parts.map(Number);
  if (nums.some((n) => !isFinite(n))) return NaN;
  return parts.length === 2 ? nums[0] * 60 + nums[1] : nums[0];
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

let toastTimer = null;
function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), isError ? 5000 : 2500);
}

const getSource = (id) => state.sources.find((s) => s.id === id);
const getBuffer = (id) => getSource(id).buffer;
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const settings = () => ({ fadeIn: state.fadeIn, fadeOut: state.fadeOut });
const currentLayout = () => Engine.layout(state.clips);

// ---------- 元に戻す / やり直す ----------

const undoHistory = { stack: [], index: -1 };

function snapshot() {
  return JSON.stringify({ clips: state.clips, fadeIn: state.fadeIn, fadeOut: state.fadeOut });
}

// タイムラインを変更したあとに呼ぶ
function commit() {
  const snap = snapshot();
  if (undoHistory.stack[undoHistory.index] === snap) return;
  undoHistory.stack.length = undoHistory.index + 1;
  undoHistory.stack.push(snap);
  if (undoHistory.stack.length > 200) undoHistory.stack.shift();
  undoHistory.index = undoHistory.stack.length - 1;
  stopPlayback();
  refresh();
}

function restore(snap) {
  const data = JSON.parse(snap);
  state.clips = data.clips;
  state.fadeIn = data.fadeIn;
  state.fadeOut = data.fadeOut;
  // 一覧から外した曲を使う部分が戻ってきたら、その曲も一覧に戻す
  for (const clip of state.clips) getSource(clip.sourceId).hidden = false;
  if (!state.clips.some((c) => c.id === editor.editingClipId)) editor.editingClipId = null;
  stopPlayback();
  refresh();
}

function undo() {
  if (undoHistory.index <= 0) return;
  undoHistory.index--;
  restore(undoHistory.stack[undoHistory.index]);
}

function redo() {
  if (undoHistory.index >= undoHistory.stack.length - 1) return;
  undoHistory.index++;
  restore(undoHistory.stack[undoHistory.index]);
}

// ---------- 曲の読み込み ----------

// プロジェクトに保存できるよう、元のファイルのデータも blob として残しておく
async function createSource(meta, bytes) {
  const blob = new Blob([bytes], { type: meta.type || '' }); // decodeData で bytes が使えなくなる前にコピーする
  const buffer = await Engine.decodeData(bytes);
  return {
    id: meta.id,
    name: meta.name,
    type: meta.type || '',
    blob,
    buffer,
    peaks: Engine.computePeaks(buffer),
    duration: buffer.duration,
    color: meta.color,
    hidden: false,
  };
}

async function addFiles(files) {
  const list = [...files];
  if (list.length === 0) return;
  const projectFile = list.find((f) => f.name.toLowerCase().endsWith(ProjectFile.EXTENSION));
  if (projectFile) {
    openProjectFile(projectFile);
    return;
  }
  Engine.getContext();
  let firstId = null;
  for (const file of list) {
    showLoading(file.name);
    try {
      const source = await createSource({
        id: nextId++,
        name: file.name,
        type: file.type,
        color: COLORS[state.sources.length % COLORS.length],
      }, await file.arrayBuffer());
      state.sources.push(source);
      if (firstId == null) firstId = source.id;
    } catch (err) {
      console.error(err);
      toast(`「${file.name}」を読み込めませんでした。MP3 / WAV / M4A / FLAC のファイルか確認してください。`, true);
    }
  }
  showLoading(null);
  if (firstId != null) selectSource(firstId);
  refresh();
}

let loadingName = null;
function showLoading(name) {
  loadingName = name;
  renderSources();
}

function selectSource(id, selection = null) {
  const source = getSource(id);
  stopPlayback();
  editor.sourceId = id;
  editor.selection = selection;
  editor.cursor = selection ? selection.start : 0;
  editor.viewStart = 0;
  editor.viewDur = source.duration;
  if (selection) zoomToSelection();
  refresh();
}

function removeSource(id) {
  if (state.clips.some((c) => c.sourceId === id)) {
    toast('タイムラインで使っている曲は外せません。先にタイムラインの部分を削除してください。', true);
    return;
  }
  getSource(id).hidden = true;
  if (editor.sourceId === id) {
    stopPlayback();
    editor.sourceId = null;
    editor.editingClipId = null;
  }
  refresh();
}

// ---------- 再生 ----------

const player = { mode: null, nodes: [], ctxStart: 0, offset: 0, end: 0 };

function stopPlayback() {
  for (const node of player.nodes) {
    try { node.stop(); } catch (e) { /* 既に止まっている */ }
  }
  player.nodes = [];
  player.mode = null;
  drawWave();
  drawTimeline();
}

function playerPosition() {
  return player.offset + Math.max(0, Engine.getContext().currentTime - player.ctxStart);
}

function startPlayer(mode, nodes, ctxStart, offset, end) {
  Object.assign(player, { mode, nodes, ctxStart, offset, end });
  requestAnimationFrame(tick);
}

function tick() {
  if (!player.mode) return;
  if (playerPosition() >= player.end) {
    stopPlayback();
    return;
  }
  if (player.mode === 'source') drawWave();
  else drawTimeline();
  requestAnimationFrame(tick);
}

function playSource(from, to) {
  const source = getSource(editor.sourceId);
  if (!source) return;
  stopPlayback();
  from = clamp(from, 0, source.duration);
  to = clamp(to, from, source.duration);
  if (to - from < 0.01) return;
  const ac = Engine.getContext();
  const node = ac.createBufferSource();
  node.buffer = source.buffer;
  node.connect(ac.destination);
  const when = ac.currentTime + 0.05;
  node.start(when, from, to - from);
  startPlayer('source', [node], when, from, to);
}

function playTimeline(from, to = null) {
  const lay = currentLayout();
  if (lay.items.length === 0) {
    toast('タイムラインに部分がありません。');
    return;
  }
  stopPlayback();
  from = clamp(from, 0, lay.total);
  if (from >= lay.total - 0.01) from = 0;
  const ac = Engine.getContext();
  const when = ac.currentTime + 0.05;
  const end = to == null ? lay.total : Math.min(to, lay.total);
  const nodes = Engine.schedule(ac, ac.destination, lay, settings(), getBuffer, from, when, end);
  startPlayer('timeline', nodes, when, from, end);
}

function togglePlay() {
  if (player.mode) stopPlayback();
  else playTimeline(timelineCursor);
}

// ---------- 範囲の選択（波形） ----------

const waveCanvas = $('wave-canvas');

function waveTimeAt(clientX) {
  const rect = waveCanvas.getBoundingClientRect();
  const x = clamp(clientX - rect.left, 0, rect.width);
  return editor.viewStart + (x / rect.width) * editor.viewDur;
}

function waveXOf(t) {
  const rect = waveCanvas.getBoundingClientRect();
  return ((t - editor.viewStart) / editor.viewDur) * rect.width;
}

function setView(start, dur) {
  const source = getSource(editor.sourceId);
  if (!source) return;
  dur = clamp(dur, 0.05, source.duration);
  editor.viewDur = dur;
  editor.viewStart = clamp(start, 0, source.duration - dur);
  renderEditorControls();
  drawWave();
}

function zoomToSelection() {
  const sel = editor.selection;
  if (!sel) return;
  const len = sel.end - sel.start;
  const margin = Math.max(len * 0.15, 0.5);
  setView(sel.start - margin, len + margin * 2);
}

function setSelection(start, end) {
  const source = getSource(editor.sourceId);
  start = clamp(start, 0, source.duration);
  end = clamp(end, 0, source.duration);
  if (end < start) [start, end] = [end, start];
  editor.selection = end - start >= 0.05 ? { start, end } : null;
  renderEditorControls();
  drawWave();
}

let waveDrag = null; // { mode: 'new' | 'start' | 'end', anchor, startX, moved }

waveCanvas.addEventListener('mousedown', (e) => {
  if (!getSource(editor.sourceId) || e.button !== 0) return;
  const t = waveTimeAt(e.clientX);
  const sel = editor.selection;
  let mode = 'new';
  if (sel) {
    if (Math.abs(waveXOf(sel.start) - (e.clientX - waveCanvas.getBoundingClientRect().left)) < 7) mode = 'start';
    else if (Math.abs(waveXOf(sel.end) - (e.clientX - waveCanvas.getBoundingClientRect().left)) < 7) mode = 'end';
  }
  waveDrag = { mode, anchor: t, startX: e.clientX, moved: false };
  e.preventDefault();
});

window.addEventListener('mousemove', (e) => {
  if (waveDrag) {
    if (Math.abs(e.clientX - waveDrag.startX) > 3) waveDrag.moved = true;
    if (!waveDrag.moved) return;
    const t = waveTimeAt(e.clientX);
    const sel = editor.selection;
    if (waveDrag.mode === 'new') setSelection(waveDrag.anchor, t);
    else if (waveDrag.mode === 'start') setSelection(t, sel.end);
    else setSelection(sel.start, t);
    return;
  }
  // 選択範囲の端の上ではカーソルの形を変えて、つかめることを示す
  if (e.target === waveCanvas && editor.selection) {
    const x = e.clientX - waveCanvas.getBoundingClientRect().left;
    const nearEdge = Math.abs(waveXOf(editor.selection.start) - x) < 7 || Math.abs(waveXOf(editor.selection.end) - x) < 7;
    waveCanvas.style.cursor = nearEdge ? 'ew-resize' : 'crosshair';
  }
});

window.addEventListener('mouseup', (e) => {
  if (!waveDrag) return;
  if (!waveDrag.moved) {
    // クリックだけのときは、再生を始める位置（カーソル）を置く
    editor.cursor = waveTimeAt(e.clientX);
    if (player.mode === 'source') playSource(editor.cursor, getSource(editor.sourceId).duration);
    drawWave();
  }
  waveDrag = null;
});

waveCanvas.addEventListener('wheel', (e) => {
  if (!getSource(editor.sourceId)) return;
  e.preventDefault();
  if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    const delta = (e.shiftKey ? e.deltaY : e.deltaX) / 500;
    setView(editor.viewStart + delta * editor.viewDur, editor.viewDur);
    return;
  }
  const t = waveTimeAt(e.clientX);
  const factor = e.deltaY < 0 ? 0.8 : 1.25;
  const dur = editor.viewDur * factor;
  const ratio = (t - editor.viewStart) / editor.viewDur;
  setView(t - ratio * dur, dur);
}, { passive: false });

$('wave-scroll').addEventListener('input', (e) => {
  const source = getSource(editor.sourceId);
  if (!source) return;
  setView((e.target.value / 1000) * (source.duration - editor.viewDur), editor.viewDur);
});

$('btn-zoom-all').addEventListener('click', () => {
  const source = getSource(editor.sourceId);
  if (source) setView(0, source.duration);
});

$('btn-zoom-sel').addEventListener('click', () => {
  if (!editor.selection) toast('先に範囲を選んでください。');
  else zoomToSelection();
});

function applyTimeInput(which, text) {
  const sel = editor.selection || { start: editor.cursor, end: getSource(editor.sourceId).duration };
  const t = parseTime(text);
  if (isNaN(t)) {
    toast('時間は「1:15.5」か「75.5」のように入力してください。', true);
    renderEditorControls();
    return;
  }
  if (which === 'start') setSelection(t, sel.end);
  else setSelection(sel.start, t);
}

$('sel-start').addEventListener('change', (e) => applyTimeInput('start', e.target.value));
$('sel-end').addEventListener('change', (e) => applyTimeInput('end', e.target.value));

document.querySelectorAll('.nudge').forEach((button) => {
  button.addEventListener('click', () => {
    if (!editor.selection) {
      toast('先に範囲を選んでください。');
      return;
    }
    const delta = Number(button.dataset.delta);
    const sel = editor.selection;
    if (button.dataset.target === 'start') setSelection(sel.start + delta, sel.end);
    else setSelection(sel.start, sel.end + delta);
  });
});

$('btn-play-sel').addEventListener('click', () => {
  if (!editor.selection) toast('先に範囲を選んでください。');
  else playSource(editor.selection.start, editor.selection.end);
});

$('btn-play-cursor').addEventListener('click', () => {
  const source = getSource(editor.sourceId);
  if (source) playSource(editor.cursor, source.duration);
});

$('btn-stop-src').addEventListener('click', stopPlayback);

// 範囲を選んでいないときは、曲全体を追加する
function selectedRange() {
  const source = getSource(editor.sourceId);
  return editor.selection || { start: 0, end: source.duration };
}

$('btn-add').addEventListener('click', () => {
  if (!getSource(editor.sourceId)) return;
  const range = selectedRange();
  const prevCrossfade = state.clips.length > 0 ? 2 : 0;
  state.clips.push({
    id: nextId++,
    sourceId: editor.sourceId,
    start: range.start,
    end: range.end,
    gainDb: 0,
    crossfade: prevCrossfade,
  });
  commit();
  toast(`${state.clips.length} 番目に追加しました。`);
});

$('btn-update').addEventListener('click', () => {
  const clip = state.clips.find((c) => c.id === editor.editingClipId);
  if (!clip) return;
  const range = selectedRange();
  clip.start = range.start;
  clip.end = range.end;
  editor.editingClipId = null;
  commit();
  toast('範囲を変更しました。');
});

$('btn-cancel-edit').addEventListener('click', () => {
  editor.editingClipId = null;
  refresh();
});

// ---------- タイムライン ----------

const timelineCanvas = $('timeline-canvas');

function timelineScale(lay) {
  // 短いうちは帯が間延びしないよう、最低でも1分ぶんの幅で表示する
  return Math.max(lay.total, 60);
}

timelineCanvas.addEventListener('click', (e) => {
  const lay = currentLayout();
  if (lay.items.length === 0) return;
  const rect = timelineCanvas.getBoundingClientRect();
  const t = ((e.clientX - rect.left) / rect.width) * timelineScale(lay);
  timelineCursor = clamp(t, 0, lay.total);
  if (player.mode === 'timeline') playTimeline(timelineCursor);
  else drawTimeline();
});

$('btn-play-top').addEventListener('click', () => {
  timelineCursor = 0;
  playTimeline(0);
});
$('btn-play-tl').addEventListener('click', () => playTimeline(timelineCursor));
$('btn-stop-tl').addEventListener('click', stopPlayback);

$('fade-in').addEventListener('change', (e) => {
  state.fadeIn = clamp(Number(e.target.value) || 0, 0, 30);
  commit();
});
$('fade-out').addEventListener('change', (e) => {
  state.fadeOut = clamp(Number(e.target.value) || 0, 0, 30);
  commit();
});

// 部分ごとの平均的な音の大きさを、全体の平均にそろえる
$('btn-level').addEventListener('click', () => {
  if (state.clips.length < 2) {
    toast('部分が2つ以上あるときに使えます。');
    return;
  }
  const levels = state.clips.map((c) => Engine.rmsDb(getBuffer(c.sourceId), c.start, c.end));
  const valid = levels.filter((v) => isFinite(v));
  if (valid.length === 0) return;
  const target = valid.reduce((a, b) => a + b, 0) / valid.length;
  state.clips.forEach((clip, i) => {
    if (!isFinite(levels[i])) return;
    clip.gainDb = Math.round(clamp(target - levels[i], -20, 12) * 2) / 2;
  });
  commit();
  toast('音量をそろえました。気になるときは部分ごとの「音量」で調整してください。');
});

function moveClip(from, to) {
  if (to < 0 || to >= state.clips.length || from === to) return;
  const [clip] = state.clips.splice(from, 1);
  state.clips.splice(to, 0, clip);
  commit();
}

function editClip(clip) {
  editor.editingClipId = clip.id;
  selectSource(clip.sourceId, { start: clip.start, end: clip.end });
  $('editor-body').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function deleteClip(index) {
  const [clip] = state.clips.splice(index, 1);
  if (editor.editingClipId === clip.id) editor.editingClipId = null;
  commit();
  toast('削除しました。「元に戻す」で戻せます。');
}

let dragIndex = null;

function clipElement(item, lay) {
  const clip = item.clip;
  const source = getSource(clip.sourceId);
  const li = document.createElement('li');
  li.className = 'clip' + (clip.id === editor.editingClipId ? ' editing' : '');
  li.draggable = true;

  const crossfadeOptions = CROSSFADE_CHOICES.map((v) => {
    const label = v === 0 ? 'そのままつなぐ' : `クロスフェード ${v}秒`;
    return `<option value="${v}" ${v === clip.crossfade ? 'selected' : ''}>${label}</option>`;
  }).join('');
  const shortened = item.index > 0 && item.xfIn + 0.001 < clip.crossfade;

  li.innerHTML = `
    <div class="clip-handle" title="ドラッグで並べ替え">⠿</div>
    <div class="clip-color" style="background:${source.color}"></div>
    <div class="clip-main">
      <div class="clip-title">
        <span class="clip-no">${item.index + 1}.</span>
        <span class="clip-name"></span>
        <span class="clip-meta">曲の ${fmt(clip.start)} 〜 ${fmt(clip.end)}（${(clip.end - clip.start).toFixed(1)}秒）</span>
        <span class="clip-meta">タイムライン ${fmt(item.pos)} 〜 ${fmt(item.pos + item.dur)}</span>
      </div>
      <div class="clip-controls">
        <label>音量 <input type="number" class="clip-gain" step="0.5" min="-20" max="12" value="${clip.gainDb}"> dB</label>
        ${item.index > 0 ? `<label>前とのつなぎ <select class="clip-xf">${crossfadeOptions}</select></label>` : ''}
        ${shortened ? `<span class="clip-meta">（部分が短いため ${item.xfIn.toFixed(1)}秒 に短縮）</span>` : ''}
        <span class="spacer"></span>
        <div class="clip-buttons">
          ${item.index > 0 ? '<button class="act-junction">▶ つなぎ目を試聴</button>' : ''}
          <button class="act-play">▶ ここから再生</button>
          <button class="act-edit">範囲を直す</button>
          <button class="act-up" title="1つ前へ" ${item.index === 0 ? 'disabled' : ''}>↑</button>
          <button class="act-down" title="1つ後ろへ" ${item.index === lay.items.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="act-delete danger">削除</button>
        </div>
      </div>
    </div>`;
  li.querySelector('.clip-name').textContent = source.name;

  li.querySelector('.clip-gain').addEventListener('change', (e) => {
    clip.gainDb = clamp(Number(e.target.value) || 0, -20, 12);
    commit();
  });
  const xfSelect = li.querySelector('.clip-xf');
  if (xfSelect) {
    xfSelect.addEventListener('change', (e) => {
      clip.crossfade = Number(e.target.value);
      commit();
    });
  }
  const junction = li.querySelector('.act-junction');
  if (junction) {
    junction.addEventListener('click', () => {
      // commit() で再描画される前の item ではなく、最新の配置で位置を求める
      const it = currentLayout().items[state.clips.indexOf(clip)];
      timelineCursor = Math.max(0, it.pos - JUNCTION_MARGIN);
      playTimeline(timelineCursor, it.pos + it.xfIn + JUNCTION_MARGIN);
    });
  }
  li.querySelector('.act-play').addEventListener('click', () => {
    timelineCursor = currentLayout().items[state.clips.indexOf(clip)].pos;
    playTimeline(timelineCursor);
  });
  li.querySelector('.act-edit').addEventListener('click', () => editClip(clip));
  li.querySelector('.act-up').addEventListener('click', () => moveClip(state.clips.indexOf(clip), state.clips.indexOf(clip) - 1));
  li.querySelector('.act-down').addEventListener('click', () => moveClip(state.clips.indexOf(clip), state.clips.indexOf(clip) + 1));
  li.querySelector('.act-delete').addEventListener('click', () => deleteClip(state.clips.indexOf(clip)));

  // ドラッグでの並べ替え。入力欄の上からはドラッグを始めない
  li.addEventListener('dragstart', (e) => {
    if (e.target.closest('input, select, button')) {
      e.preventDefault();
      return;
    }
    dragIndex = item.index;
    li.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(item.index));
  });
  li.addEventListener('dragend', () => {
    dragIndex = null;
    li.classList.remove('dragging');
    document.querySelectorAll('.clip').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
  });
  li.addEventListener('dragover', (e) => {
    if (dragIndex == null) return;
    e.preventDefault();
    const rect = li.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    li.classList.toggle('drop-after', after);
    li.classList.toggle('drop-before', !after);
  });
  li.addEventListener('dragleave', () => li.classList.remove('drop-before', 'drop-after'));
  li.addEventListener('drop', (e) => {
    if (dragIndex == null) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = li.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    let to = item.index + (after ? 1 : 0);
    if (dragIndex < to) to--;
    moveClip(dragIndex, to);
  });

  return li;
}

// ---------- 書き出し ----------

function defaultExportName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `ダンス音源_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

const safeFileName = (name) => name.replace(/[\\/:*?"<>|]/g, '_');

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

let exporting = false;

$('btn-export').addEventListener('click', async () => {
  if (exporting) return;
  const lay = currentLayout();
  if (lay.items.length === 0) {
    toast('タイムラインに部分がありません。', true);
    return;
  }
  const format = $('export-format').value;
  const name = safeFileName($('export-name').value.trim() || defaultExportName());
  stopPlayback();
  exporting = true;
  $('btn-export').disabled = true;
  $('btn-export').textContent = '書き出し中…';
  $('export-progress').hidden = false;
  const setProgress = (p) => { $('export-bar').style.width = `${Math.round(p * 100)}%`; };
  setProgress(0.05);
  try {
    const rendered = await Engine.render(lay, settings(), getBuffer);
    setProgress(format === 'mp3' ? 0.2 : 0.6);
    const reducedDb = Engine.preventClipping(rendered, MAX_PEAK);
    const blob = format === 'mp3'
      ? await Engine.encodeMp3(rendered, 192, (p) => setProgress(0.2 + p * 0.8))
      : Engine.encodeWav(rendered);
    setProgress(1);
    downloadBlob(blob, `${name}.${format}`);
    const note = reducedDb < -0.05 ? `（音割れを防ぐため全体の音量を ${(-reducedDb).toFixed(1)}dB 下げました）` : '';
    toast(`「${name}.${format}」を書き出しました。${note}`);
  } catch (err) {
    console.error(err);
    toast('書き出しに失敗しました。', true);
  } finally {
    exporting = false;
    $('btn-export').disabled = false;
    $('btn-export').textContent = '書き出す';
    setTimeout(() => { $('export-progress').hidden = true; }, 1500);
  }
});

// ---------- プロジェクトの保存と再開 ----------

const project = { name: null, handle: null }; // handle は上書き保存に使う保存先のファイル
const PROJECT_TYPES = [{
  description: '音源エディターのプロジェクト',
  accept: { 'application/octet-stream': [ProjectFile.EXTENSION] },
}];
let savedSnapshot = null; // 最後に保存・読み込みしたときの内容。今と違えば「未保存の変更あり」

const visibleSources = () => state.sources.filter((s) => !s.hidden);
const hasContent = () => state.clips.length > 0 || visibleSources().length > 0;

function projectSnapshot() {
  return JSON.stringify({
    clips: state.clips,
    fadeIn: state.fadeIn,
    fadeOut: state.fadeOut,
    sources: visibleSources().map((s) => s.id),
  });
}

const isDirty = () => projectSnapshot() !== savedSnapshot;

function projectMeta() {
  return {
    app: 'dance-audio-editor',
    version: 1,
    clips: state.clips,
    fadeIn: state.fadeIn,
    fadeOut: state.fadeOut,
    exportName: $('export-name').value.trim(),
    nextId,
  };
}

function projectSources() {
  return visibleSources().map((s) => ({
    meta: { id: s.id, name: s.name, type: s.type, color: s.color },
    blob: s.blob,
  }));
}

function confirmDiscard(action) {
  if (!hasContent() || !isDirty()) return true;
  return confirm(`保存していない変更があります。変更を破棄して${action}か？`);
}

// meta と曲（{ meta, bytes } か { meta, blob }）から作業の状態を作り直す。
// 曲の読み込みに失敗したときは、今の作業を変えずに例外を投げる
async function loadProject(meta, sources, { name, handle, fromAutosave }) {
  stopPlayback();
  Engine.getContext();
  const loaded = [];
  try {
    for (const s of sources) {
      showLoading(s.meta.name);
      loaded.push(await createSource(s.meta, s.bytes || await s.blob.arrayBuffer()));
    }
  } finally {
    showLoading(null);
  }
  const ids = new Set(loaded.map((s) => s.id));
  state.sources = loaded;
  state.clips = meta.clips.filter((c) => ids.has(c.sourceId));
  state.fadeIn = meta.fadeIn;
  state.fadeOut = meta.fadeOut;
  nextId = Math.max(meta.nextId || 1, ...loaded.map((s) => s.id + 1), ...state.clips.map((c) => c.id + 1));
  project.name = name || null;
  project.handle = handle || null;
  $('export-name').value = meta.exportName || defaultExportName();
  Object.assign(editor, { sourceId: null, selection: null, cursor: 0, editingClipId: null });
  timelineCursor = 0;
  undoHistory.stack = [];
  undoHistory.index = -1;
  // 自動保存から戻したときは、ファイルに保存していない変更があった場合だけ「未保存」にする
  savedSnapshot = fromAutosave && meta.dirty ? null : projectSnapshot();
  if (!fromAutosave) {
    // 曲の id が前の作業と重ならないよう、自動保存を消してから保存し直す
    queueAutosave(() => AutoSave.clear());
  }
  lastAutosaveKey = null;
  if (loaded[0]) selectSource(loaded[0].id);
  commit();
}

async function openProjectFile(file, handle = null) {
  if (!confirmDiscard('プロジェクトを開きます')) return;
  dismissRestore(false);
  let parsed;
  try {
    parsed = ProjectFile.parse(await file.arrayBuffer());
  } catch (err) {
    console.error(err);
    toast(`「${file.name}」はプロジェクトファイル（${ProjectFile.EXTENSION}）として読み込めませんでした。`, true);
    return;
  }
  try {
    await loadProject(parsed.meta, parsed.sources, { name: file.name, handle });
    toast(`「${file.name}」を開きました。`);
  } catch (err) {
    console.error(err);
    toast('プロジェクトの中の曲を読み込めませんでした。ファイルが壊れている可能性があります。', true);
  }
}

async function openProject() {
  if (!('showOpenFilePicker' in window)) {
    $('project-input').click();
    return;
  }
  let handle;
  try {
    [handle] = await window.showOpenFilePicker({ types: PROJECT_TYPES });
  } catch (err) {
    if (err.name !== 'AbortError') toast('ファイルを開けませんでした。', true);
    return;
  }
  await openProjectFile(await handle.getFile(), handle);
}

async function saveProject(saveAs) {
  if (!hasContent()) {
    toast('保存する内容がありません。');
    return;
  }
  const snap = projectSnapshot();
  const blob = ProjectFile.build(projectMeta(), projectSources());
  const suggestedName = project.name || `${safeFileName($('export-name').value.trim() || defaultExportName())}${ProjectFile.EXTENSION}`;
  try {
    if ('showSaveFilePicker' in window) {
      let handle = saveAs ? null : project.handle;
      if (handle && (await handle.queryPermission({ mode: 'readwrite' })) !== 'granted') {
        if ((await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') handle = null;
      }
      if (!handle) handle = await window.showSaveFilePicker({ suggestedName, types: PROJECT_TYPES });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      project.handle = handle;
      project.name = handle.name;
    } else {
      // ファイルを選んで保存できないときは、ダウンロードとして保存する
      downloadBlob(blob, suggestedName);
      project.name = suggestedName;
    }
    savedSnapshot = snap;
    refresh();
    toast(`「${project.name}」に保存しました。`);
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error(err);
    toast('保存できませんでした。保存先を変えて「名前を付けて保存」を試してください。', true);
  }
}

function newProject() {
  if (!confirmDiscard('新しく始めます')) return;
  dismissRestore(false);
  stopPlayback();
  state.sources = [];
  state.clips = [];
  state.fadeIn = 0;
  state.fadeOut = 3;
  project.name = null;
  project.handle = null;
  Object.assign(editor, { sourceId: null, selection: null, cursor: 0, editingClipId: null });
  timelineCursor = 0;
  undoHistory.stack = [];
  undoHistory.index = -1;
  $('export-name').value = defaultExportName();
  savedSnapshot = projectSnapshot();
  queueAutosave(() => AutoSave.clear());
  lastAutosaveKey = null;
  commit();
}

// ---------- 自動保存 ----------

const AUTOSAVE_DELAY = 800;
let autosaveEnabled = false; // 前回の作業を復元するか決まるまでは保存しない
let autosaveTimer = null;
let autosaveQueue = Promise.resolve();
let lastAutosaveKey = null;
let pendingRestore = null;

// IndexedDB への書き込みは、順番が入れ替わらないよう1つずつ行う
function queueAutosave(work) {
  autosaveQueue = autosaveQueue.then(work).catch((err) => console.warn('自動保存に失敗しました', err));
}

function scheduleAutosave() {
  if (!autosaveEnabled) return;
  const key = JSON.stringify({ ...projectMeta(), sources: visibleSources().map((s) => s.id), name: project.name });
  if (key === lastAutosaveKey) return;
  // 復元するか選ぶ前に新しい作業を始めたら、前回の作業は破棄する
  if (pendingRestore) dismissRestore(true);
  lastAutosaveKey = key;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    const meta = { ...projectMeta(), projectName: project.name, dirty: isDirty(), savedAt: Date.now() };
    const sources = projectSources();
    queueAutosave(() => AutoSave.save(meta, sources));
  }, AUTOSAVE_DELAY);
}

function dismissRestore(clearSaved) {
  if (!pendingRestore) return;
  pendingRestore = null;
  $('restore-banner').hidden = true;
  if (clearSaved) queueAutosave(() => AutoSave.clear());
}

async function checkAutosave() {
  let saved = null;
  try {
    saved = await AutoSave.load();
  } catch (err) {
    console.warn('自動保存を使えません', err);
    return;
  }
  autosaveEnabled = true;
  if (!saved || (saved.meta.clips.length === 0 && saved.sources.length === 0) || hasContent()) {
    // 読み込みを待つ間に作業を始めていたら、曲の id が重ならないよう前回の分を消してから保存する
    if (saved) queueAutosave(() => AutoSave.clear());
    scheduleAutosave();
    return;
  }
  pendingRestore = saved;
  const d = new Date(saved.meta.savedAt);
  const pad = (n) => String(n).padStart(2, '0');
  $('restore-text').textContent =
    `前回の作業が残っています（${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}、` +
    `${saved.meta.projectName || '保存していないプロジェクト'}、曲 ${saved.sources.length}、部分 ${saved.meta.clips.length}）。`;
  $('restore-banner').hidden = false;
}

$('btn-restore').addEventListener('click', async () => {
  const saved = pendingRestore;
  if (!saved) return;
  pendingRestore = null;
  $('restore-banner').hidden = true;
  try {
    await loadProject(saved.meta, saved.sources, { name: saved.meta.projectName, fromAutosave: true });
    toast('前回の作業を復元しました。');
  } catch (err) {
    console.error(err);
    toast('前回の作業を復元できませんでした。', true);
  }
});

$('btn-discard-restore').addEventListener('click', () => dismissRestore(true));

$('btn-new').addEventListener('click', newProject);
$('btn-open').addEventListener('click', openProject);
$('btn-save').addEventListener('click', () => saveProject(false));
$('btn-save-as').addEventListener('click', () => saveProject(true));
$('project-input').addEventListener('change', (e) => {
  if (e.target.files[0]) openProjectFile(e.target.files[0]);
  e.target.value = '';
});
$('export-name').addEventListener('change', scheduleAutosave);

function renderProjectStatus() {
  const dirty = hasContent() && isDirty();
  const name = project.name || '新しいプロジェクト';
  $('project-name').textContent = name;
  $('project-name').title = name;
  $('project-dirty').hidden = !dirty;
  document.title = `${dirty ? '● ' : ''}${name} - 音源エディター`;
}

// ---------- 描画 ----------

function setupCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { g, width: rect.width, height: rect.height };
}

// 曲の [t0, t1] を、キャンバスの x0〜x1 に波形として描く
function drawWaveRange(g, source, t0, t1, x0, x1, mid, half, color) {
  const width = x1 - x0;
  if (width <= 0) return;
  const perPx = (t1 - t0) / width;
  g.fillStyle = color;
  for (let px = 0; px < width; px++) {
    const mm = Engine.rangeMinMax(source, t0 + px * perPx, t0 + (px + 1) * perPx);
    if (!mm) continue;
    const top = mid - mm.max * half;
    const bottom = mid - mm.min * half;
    g.fillRect(x0 + px, top, 1, Math.max(1, bottom - top));
  }
}

function niceStep(seconds, px) {
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  return steps.find((s) => (s / seconds) * px >= 70) || 600;
}

function drawRuler(g, start, dur, width, height) {
  const step = niceStep(dur, width);
  g.fillStyle = 'rgba(255,255,255,0.55)';
  g.strokeStyle = 'rgba(255,255,255,0.12)';
  g.font = '11px "Yu Gothic UI", sans-serif';
  g.textBaseline = 'top';
  for (let t = Math.ceil(start / step) * step; t <= start + dur; t += step) {
    const x = Math.round(((t - start) / dur) * width) + 0.5;
    g.beginPath();
    g.moveTo(x, 0);
    g.lineTo(x, height);
    g.stroke();
    g.fillText(fmt(t).replace(/\.0$/, ''), x + 3, 3);
  }
}

function drawWave() {
  const source = getSource(editor.sourceId);
  if (!source || $('editor-body').hidden) return;
  const { g, width, height } = setupCanvas(waveCanvas);
  g.fillStyle = cssVar('--wave-bg');
  g.fillRect(0, 0, width, height);
  drawRuler(g, editor.viewStart, editor.viewDur, width, height);

  const x = (t) => ((t - editor.viewStart) / editor.viewDur) * width;
  const sel = editor.selection;
  if (sel) {
    g.fillStyle = cssVar('--selection');
    g.fillRect(x(sel.start), 0, x(sel.end) - x(sel.start), height);
  }
  const mid = height / 2 + 8;
  const half = height / 2 - 14;
  drawWaveRange(g, source, editor.viewStart, editor.viewStart + editor.viewDur, 0, width, mid, half, cssVar('--wave'));
  if (sel) {
    g.fillStyle = cssVar('--selection-edge');
    g.fillRect(x(sel.start) - 1, 0, 2, height);
    g.fillRect(x(sel.end) - 1, 0, 2, height);
  }
  g.fillStyle = cssVar('--cursor');
  g.fillRect(x(editor.cursor), 0, 1, height);
  if (player.mode === 'source') {
    g.fillStyle = cssVar('--playhead');
    g.fillRect(x(playerPosition()) - 1, 0, 2, height);
  }
}

function drawTimeline() {
  const { g, width, height } = setupCanvas(timelineCanvas);
  g.fillStyle = cssVar('--wave-bg');
  g.fillRect(0, 0, width, height);
  const lay = currentLayout();
  const scale = timelineScale(lay);
  drawRuler(g, 0, scale, width, height);
  const x = (t) => (t / scale) * width;

  // 重なる部分が見分けられるよう、上下2段に交互に並べる
  const laneTop = 20;
  const laneH = (height - laneTop - 6) / 2;
  for (const item of lay.items) {
    const source = getSource(item.clip.sourceId);
    const y = laneTop + (item.index % 2) * laneH;
    const x0 = x(item.pos);
    const x1 = x(item.pos + item.dur);
    g.fillStyle = source.color + '33';
    g.fillRect(x0, y + 1, x1 - x0, laneH - 2);
    drawWaveRange(g, source, item.clip.start, item.clip.end, Math.round(x0), Math.round(x1), y + laneH / 2, laneH / 2 - 3, source.color);
    // 音量の変化（フェード）を線で示す
    g.strokeStyle = 'rgba(255,255,255,0.8)';
    g.beginPath();
    const steps = Math.max(2, Math.round(x1 - x0));
    let maxGain = 0;
    for (let k = 0; k <= steps; k++) {
      maxGain = Math.max(maxGain, Engine.envelopeValue(item, lay, settings(), item.pos + (item.dur * k) / steps));
    }
    for (let k = 0; k <= steps; k++) {
      const t = item.pos + (item.dur * k) / steps;
      const v = Engine.envelopeValue(item, lay, settings(), t) / (maxGain || 1);
      const py = y + 2 + (1 - v) * (laneH - 4);
      if (k === 0) g.moveTo(x(t), py);
      else g.lineTo(x(t), py);
    }
    g.stroke();
    g.fillStyle = '#ffffff';
    g.font = 'bold 11px "Yu Gothic UI", sans-serif';
    g.textBaseline = 'top';
    g.fillText(String(item.index + 1), x0 + 4, y + 3);
  }

  if (lay.items.length > 0) {
    g.fillStyle = cssVar('--cursor');
    g.fillRect(x(timelineCursor), 0, 1, height);
  }
  if (player.mode === 'timeline') {
    g.fillStyle = cssVar('--playhead');
    g.fillRect(x(playerPosition()) - 1, 0, 2, height);
  }
}

// ---------- 画面の反映 ----------

function renderSources() {
  const list = $('source-list');
  list.innerHTML = '';
  for (const source of state.sources) {
    if (source.hidden) continue;
    const li = document.createElement('li');
    li.className = source.id === editor.sourceId ? 'active' : '';
    const used = state.clips.filter((c) => c.sourceId === source.id).length;
    li.innerHTML = `
      <span class="source-color" style="background:${source.color}"></span>
      <div class="source-info">
        <div class="source-name"></div>
        <div class="source-meta">${fmt(source.duration)}${used ? `・${used}か所で使用` : ''}</div>
      </div>
      <button class="source-remove" title="一覧から外す">×</button>`;
    li.querySelector('.source-name').textContent = source.name;
    li.querySelector('.source-name').title = source.name;
    li.addEventListener('click', () => {
      editor.editingClipId = null;
      selectSource(source.id);
    });
    li.querySelector('.source-remove').addEventListener('click', (e) => {
      e.stopPropagation();
      removeSource(source.id);
    });
    list.appendChild(li);
  }
  if (loadingName) {
    const li = document.createElement('li');
    li.className = 'loading';
    li.textContent = `読み込み中… ${loadingName}`;
    list.appendChild(li);
  }
}

function renderEditorControls() {
  const source = getSource(editor.sourceId);
  if (!source) return;
  const sel = editor.selection;
  $('sel-start').value = sel ? fmt(sel.start) : '';
  $('sel-end').value = sel ? fmt(sel.end) : '';
  $('sel-start').placeholder = '未選択';
  $('sel-end').placeholder = '未選択';
  $('sel-length').textContent = sel ? `長さ ${(sel.end - sel.start).toFixed(1)}秒` : '範囲を選ばずに追加すると、曲全体を追加します';
  const maxStart = source.duration - editor.viewDur;
  $('wave-scroll').value = maxStart > 0 ? Math.round((editor.viewStart / maxStart) * 1000) : 0;
  $('wave-scroll').disabled = maxStart <= 0;
}

function renderEditor() {
  const source = getSource(editor.sourceId);
  $('editor-empty').hidden = !!source;
  $('editor-body').hidden = !source;
  const editing = state.clips.find((c) => c.id === editor.editingClipId);
  $('editor-title').textContent = source
    ? `— ${source.name}${editing ? `（${state.clips.indexOf(editing) + 1}番目の部分の範囲を直しています）` : ''}`
    : '';
  $('add-buttons').hidden = !!editing;
  $('update-buttons').hidden = !editing;
  if (!source) return;
  renderEditorControls();
  drawWave();
}

function renderTimeline() {
  const lay = currentLayout();
  timelineCursor = clamp(timelineCursor, 0, lay.total);
  const list = $('clip-list');
  list.innerHTML = '';
  for (const item of lay.items) list.appendChild(clipElement(item, lay));
  $('timeline-empty').hidden = lay.items.length > 0;
  $('fade-in').value = state.fadeIn;
  $('fade-out').value = state.fadeOut;
  const total = $('total-time');
  total.textContent = `合計 ${fmt(lay.total)}`;
  total.classList.toggle('over', lay.total > 600);
  total.title = lay.total > 600 ? '10分を超えています' : '';
  drawTimeline();
}

function refresh() {
  renderSources();
  renderEditor();
  renderTimeline();
  $('btn-undo').disabled = undoHistory.index <= 0;
  $('btn-redo').disabled = undoHistory.index >= undoHistory.stack.length - 1;
  renderProjectStatus();
  scheduleAutosave();
}

// ---------- 全体のイベント ----------

$('file-input').addEventListener('change', (e) => {
  addFiles(e.target.files);
  e.target.value = '';
});

// 画面へのファイルのドラッグ＆ドロップ（タイムラインの並べ替えとは区別する）
let dragDepth = 0;
const isFileDrag = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  dragDepth++;
  document.body.classList.add('drag-over');
});
window.addEventListener('dragleave', (e) => {
  if (!isFileDrag(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) document.body.classList.remove('drag-over');
});
window.addEventListener('dragover', (e) => {
  if (isFileDrag(e)) e.preventDefault();
});
window.addEventListener('drop', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('drag-over');
  addFiles(e.dataTransfer.files);
});

$('btn-undo').addEventListener('click', undo);
$('btn-redo').addEventListener('click', redo);

window.addEventListener('keydown', (e) => {
  const typing = e.target.closest && e.target.closest('input, select, textarea');
  if ((e.ctrlKey || e.metaKey) && ['s', 'o'].includes(e.key.toLowerCase())) {
    e.preventDefault();
    if (e.key.toLowerCase() === 'o') openProject();
    else saveProject(e.shiftKey);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !typing) {
    const key = e.key.toLowerCase();
    if (key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if (key === 'y' || (key === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
    return;
  }
  if (e.code === 'Space' && !typing) {
    e.preventDefault();
    // ボタンにフォーカスがあると、スペースでそのボタンも押されてしまうので外す
    if (e.target.tagName === 'BUTTON') e.target.blur();
    togglePlay();
  }
});

// 保存していない変更があるときは、誤って閉じないよう確認する
window.addEventListener('beforeunload', (e) => {
  if (hasContent() && isDirty()) {
    e.preventDefault();
    e.returnValue = '';
  }
});

window.addEventListener('resize', () => {
  drawWave();
  drawTimeline();
});

$('export-name').value = defaultExportName();
savedSnapshot = projectSnapshot();
commit();
checkAutosave();
