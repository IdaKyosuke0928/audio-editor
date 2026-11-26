'use strict';
// 音声の読み込み、タイムラインの計算、再生の予約、書き出しをまとめたもの。
// file:// で開いても動くように、モジュールではなくグローバル変数 Engine で公開する。

const Engine = (() => {
  const SAMPLE_RATE = 44100;
  const PEAK_BLOCK = 256; // 波形表示用に、この数のサンプルごとの最小・最大を先に求めておく
  const FADE_STEPS = 16; // クロスフェードの曲線を、この数の直線で近似する

  let audioContext = null;

  function getContext() {
    if (!audioContext) audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
    if (audioContext.state === 'suspended') audioContext.resume();
    return audioContext;
  }

  // decodeAudioData はコンテキストのサンプリングレートに変換して返すので、
  // すべての曲が同じサンプリングレートになる
  // 渡した ArrayBuffer は使えなくなる（detach される）ので、残したいときは先にコピーすること
  async function decodeData(arrayBuffer) {
    return await getContext().decodeAudioData(arrayBuffer);
  }

  function computePeaks(buffer) {
    const blocks = Math.ceil(buffer.length / PEAK_BLOCK);
    const min = new Float32Array(blocks);
    const max = new Float32Array(blocks);
    const channels = [];
    for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
    for (let b = 0; b < blocks; b++) {
      const s0 = b * PEAK_BLOCK;
      const s1 = Math.min(s0 + PEAK_BLOCK, buffer.length);
      let mn = 1, mx = -1;
      for (const data of channels) {
        for (let i = s0; i < s1; i++) {
          const v = data[i];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      }
      min[b] = mn;
      max[b] = mx;
    }
    return { min, max };
  }

  // 曲の [t0, t1) 秒の範囲の最小値と最大値を返す（波形の描画用）
  function rangeMinMax(source, t0, t1) {
    const buffer = source.buffer;
    const s0 = Math.max(0, Math.floor(t0 * buffer.sampleRate));
    const s1 = Math.min(buffer.length, Math.ceil(t1 * buffer.sampleRate));
    if (s1 <= s0) return null;
    let mn = 1, mx = -1;
    if (s1 - s0 >= PEAK_BLOCK * 2) {
      const b0 = Math.floor(s0 / PEAK_BLOCK);
      const b1 = Math.min(source.peaks.min.length, Math.ceil(s1 / PEAK_BLOCK));
      for (let b = b0; b < b1; b++) {
        if (source.peaks.min[b] < mn) mn = source.peaks.min[b];
        if (source.peaks.max[b] > mx) mx = source.peaks.max[b];
      }
    } else {
      for (let c = 0; c < buffer.numberOfChannels; c++) {
        const data = buffer.getChannelData(c);
        for (let i = s0; i < s1; i++) {
          if (data[i] < mn) mn = data[i];
          if (data[i] > mx) mx = data[i];
        }
      }
    }
    return { min: mn, max: mx };
  }

  // 曲の範囲の RMS（平均的な音の大きさ）を dB で返す
  function rmsDb(buffer, t0, t1) {
    const s0 = Math.max(0, Math.floor(t0 * buffer.sampleRate));
    const s1 = Math.min(buffer.length, Math.ceil(t1 * buffer.sampleRate));
    let sum = 0, count = 0;
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const data = buffer.getChannelData(c);
      for (let i = s0; i < s1; i++) sum += data[i] * data[i];
      count += s1 - s0;
    }
    if (count === 0 || sum === 0) return -Infinity;
    return 10 * Math.log10(sum / count);
  }

  const dbToGain = (db) => Math.pow(10, db / 20);

  // 部分（クリップ）を順に並べたときの、タイムライン上の位置を求める。
  // クロスフェードは前の部分と重ねる秒数で、どちらの部分の長さの半分も超えないようにする。
  function layout(clips) {
    const items = [];
    clips.forEach((clip, i) => {
      const dur = clip.end - clip.start;
      let xfIn = 0;
      let pos = 0;
      if (i > 0) {
        const prev = items[i - 1];
        xfIn = Math.max(0, Math.min(clip.crossfade, prev.dur / 2, dur / 2));
        pos = prev.pos + prev.dur - xfIn;
        prev.xfOut = xfIn;
      }
      items.push({ clip, index: i, pos, dur, xfIn, xfOut: 0 });
    });
    const last = items[items.length - 1];
    return { items, total: last ? last.pos + last.dur : 0 };
  }

  // タイムライン上の時刻 t における、部分 item の音量の倍率
  function envelopeValue(item, lay, settings, t) {
    const end = item.pos + item.dur;
    let v = dbToGain(item.clip.gainDb);
    // クロスフェードは聞こえる音量が下がりにくい sin / cos の曲線にする
    if (item.xfIn > 0 && t < item.pos + item.xfIn) {
      v *= Math.sin((Math.max(0, t - item.pos) / item.xfIn) * Math.PI / 2);
    }
    if (item.xfOut > 0 && t > end - item.xfOut) {
      v *= Math.cos((Math.min(item.xfOut, t - (end - item.xfOut)) / item.xfOut) * Math.PI / 2);
    }
    if (settings.fadeIn > 0 && t < settings.fadeIn) v *= Math.max(0, t) / settings.fadeIn;
    if (settings.fadeOut > 0 && t > lay.total - settings.fadeOut) {
      v *= Math.max(0, lay.total - t) / settings.fadeOut;
    }
    return v;
  }

  // 音量を変える時刻の一覧（この間は直線で変化させる）
  function envelopeTimes(item, lay, settings) {
    const end = item.pos + item.dur;
    const times = [item.pos, end];
    const addCurve = (t0, len) => {
      for (let k = 0; k <= FADE_STEPS; k++) times.push(t0 + (len * k) / FADE_STEPS);
    };
    if (item.xfIn > 0) addCurve(item.pos, item.xfIn);
    if (item.xfOut > 0) addCurve(end - item.xfOut, item.xfOut);
    if (settings.fadeIn > 0) times.push(settings.fadeIn);
    if (settings.fadeOut > 0) times.push(lay.total - settings.fadeOut);
    return [...new Set(times)].filter((t) => t >= item.pos && t <= end).sort((a, b) => a - b);
  }

  // タイムラインの offset 秒の位置から、コンテキストの when 秒に鳴り始めるように予約する。
  // stopAt を指定すると、タイムラインのその位置で止める。
  function schedule(ac, destination, lay, settings, getBuffer, offset, when, stopAt) {
    const nodes = [];
    const limit = stopAt == null ? lay.total : Math.min(stopAt, lay.total);
    for (const item of lay.items) {
      const end = item.pos + item.dur;
      if (end <= offset || item.pos >= limit) continue;
      const startTl = Math.max(item.pos, offset);
      const endTl = Math.min(end, limit);
      const src = ac.createBufferSource();
      src.buffer = getBuffer(item.clip.sourceId);
      const gain = ac.createGain();
      src.connect(gain).connect(destination);
      const at = (t) => when + (t - offset);
      gain.gain.setValueAtTime(envelopeValue(item, lay, settings, startTl), at(startTl));
      for (const t of envelopeTimes(item, lay, settings)) {
        if (t <= startTl || t > endTl) continue;
        gain.gain.linearRampToValueAtTime(envelopeValue(item, lay, settings, t), at(t));
      }
      src.start(at(startTl), item.clip.start + (startTl - item.pos), endTl - startTl);
      nodes.push(src);
    }
    return nodes;
  }

  async function render(lay, settings, getBuffer) {
    const length = Math.max(1, Math.ceil(lay.total * SAMPLE_RATE));
    const oc = new OfflineAudioContext(2, length, SAMPLE_RATE);
    schedule(oc, oc.destination, lay, settings, getBuffer, 0, 0, null);
    return await oc.startRendering();
  }

  // 一番大きい音が maxPeak を超えていたら、全体の音量を下げて音割れを防ぐ。下げた dB を返す。
  function preventClipping(buffer, maxPeak) {
    let peak = 0;
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < data.length; i++) {
        const a = Math.abs(data[i]);
        if (a > peak) peak = a;
      }
    }
    if (peak <= maxPeak) return 0;
    const scale = maxPeak / peak;
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < data.length; i++) data[i] *= scale;
    }
    return 20 * Math.log10(scale);
  }

  function toInt16(data) {
    const out = new Int16Array(data.length);
    for (let i = 0; i < data.length; i++) {
      const v = Math.max(-1, Math.min(1, data[i]));
      out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    return out;
  }

  function encodeWav(buffer) {
    const channels = buffer.numberOfChannels;
    const length = buffer.length;
    const dataSize = length * channels * 2;
    const view = new DataView(new ArrayBuffer(44 + dataSize));
    const writeText = (offset, text) => {
      for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    writeText(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeText(8, 'WAVE');
    writeText(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channels, true);
    view.setUint32(24, buffer.sampleRate, true);
    view.setUint32(28, buffer.sampleRate * channels * 2, true);
    view.setUint16(32, channels * 2, true);
    view.setUint16(34, 16, true);
    writeText(36, 'data');
    view.setUint32(40, dataSize, true);
    const pcm = [];
    for (let c = 0; c < channels; c++) pcm.push(toInt16(buffer.getChannelData(c)));
    let offset = 44;
    for (let i = 0; i < length; i++) {
      for (let c = 0; c < channels; c++) {
        view.setInt16(offset, pcm[c][i], true);
        offset += 2;
      }
    }
    return new Blob([view.buffer], { type: 'audio/wav' });
  }

  // MP3 の変換は時間がかかるので、少しずつ処理して画面が固まらないようにする
  async function encodeMp3(buffer, kbps, onProgress) {
    const left = toInt16(buffer.getChannelData(0));
    const right = toInt16(buffer.getChannelData(buffer.numberOfChannels > 1 ? 1 : 0));
    const encoder = new lamejs.Mp3Encoder(2, buffer.sampleRate, kbps);
    const parts = [];
    const frame = 1152;
    const framesPerYield = 400;
    for (let i = 0; i < left.length; i += frame) {
      const mp3 = encoder.encodeBuffer(left.subarray(i, i + frame), right.subarray(i, i + frame));
      if (mp3.length > 0) parts.push(mp3);
      if ((i / frame) % framesPerYield === 0) {
        onProgress(i / left.length);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    const end = encoder.flush();
    if (end.length > 0) parts.push(end);
    onProgress(1);
    return new Blob(parts, { type: 'audio/mpeg' });
  }

  return {
    getContext, decodeData, computePeaks, rangeMinMax, rmsDb,
    layout, envelopeValue, schedule, render, preventClipping, encodeWav, encodeMp3,
  };
})();
