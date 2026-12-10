import { h } from './dom.js';
import { ibtn } from './state.js';

let ac; // one AudioContext for the speaking detectors and the microphone gain
const audioCtx = () => (ac ??= new AudioContext());
const processing = (p) => ({ echoCancellation: p.echo ?? true, noiseSuppression: p.noise ?? true, autoGainControl: p.agc ?? true });

// Microphone: the device -> a gain node (the "mic volume" slider) -> the stream that is sent. Also used by the settings mic test.
export async function openMic(prefs) {
  const audio = processing(prefs);
  let raw;
  try { raw = await navigator.mediaDevices.getUserMedia({ audio: prefs.mic ? { ...audio, deviceId: { exact: prefs.mic } } : audio }); }
  catch (e) { if (!prefs.mic) throw e; raw = await navigator.mediaDevices.getUserMedia({ audio }); } // the chosen device is gone: use the default one
  const ctx = audioCtx();
  await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 500))]);
  const gain = ctx.createGain(), out = ctx.createMediaStreamDestination(), src = ctx.createMediaStreamSource(raw);
  out.channelCount = 1;
  gain.gain.value = prefs.micVol ?? 1;
  src.connect(gain); gain.connect(out);
  const an = ctx.createAnalyser(), buf = new Uint8Array(512);
  an.fftSize = 512;
  gain.connect(an);
  let last = JSON.stringify(audio);
  return {
    level() { // 0..1 loudness after the gain, for the settings meter
      an.getByteTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += (v - 128) ** 2;
      return Math.min(1, Math.sqrt(sum / buf.length) / 48);
    },
    stream: ctx.state === 'running' ? out.stream : raw, // a context the browser keeps suspended would send silence: then send the plain microphone
    apply() {
      gain.gain.value = prefs.micVol ?? 1;
      const now = JSON.stringify(processing(prefs));
      if (now !== last) { last = now; raw.getAudioTracks()[0]?.applyConstraints(processing(prefs)).catch(() => {}); }
    },
    stop() { raw.getTracks().forEach((t) => t.stop()); src.disconnect(); gain.disconnect(); },
  };
}

// Voice/video/screen calls: one RTCPeerConnection per other participant (mesh), "perfect negotiation" so either side
// may renegotiate at any time (adding a camera or a screen is just another track). The server only relays `sig` messages.
export function createCall({ send, tilesEl, nameOf, notify, onChange, onSpeaking, onVolume, prefs = {} }) {
  const c = { ch: 0, me: 0, ice: [], mic: null, cam: null, screen: null, mute: false, deaf: false, peers: new Map(), tiles: new Map() };
  const KIND = { cam: 'камера', screen: 'экран' };
  let timer;
  const watched = new Map(); // tile key -> speaking detector

  function watch(key, stream, user) {
    if (watched.has(key) || !stream.getAudioTracks().length) return;
    const ctx = audioCtx();
    ctx.resume();
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(an);
    watched.set(key, { an, buf: new Uint8Array(an.fftSize), user, on: false });
    timer ??= setInterval(poll, 120);
  }
  function unwatch(key) {
    const w = watched.get(key);
    if (!w) return;
    if (w.on) onSpeaking(w.user, false);
    watched.delete(key);
    if (!watched.size) { clearInterval(timer); timer = null; }
  }
  function poll() {
    for (const [key, w] of watched) {
      w.an.getByteTimeDomainData(w.buf);
      let sum = 0;
      for (const v of w.buf) sum += (v - 128) ** 2;
      const on = Math.sqrt(sum / w.buf.length) > 4; // RMS on a 0..128 scale
      if (on === w.on) continue;
      w.on = on;
      c.tiles.get(key)?.el.classList.toggle('speaking', on);
      onSpeaking(w.user, on);
    }
  }

  function label(t) { t.label.textContent = nameOf(t.owner) + (t.local ? ' (вы)' : '') + (t.kind ? ` · ${KIND[t.kind] ?? t.kind}` : ''); }
  function tile(key, owner, stream, { local = false, kind = '' } = {}) {
    let t = c.tiles.get(key);
    if (!t) {
      const video = h('video', { autoplay: true, playsInline: true, muted: local || c.deaf, srcObject: stream });
      t = { owner, local, kind, video, label: h('div', { className: 'label' }) };
      t.el = h('div', { className: 'tile', title: 'Развернуть на весь экран', onclick: () => t.el.requestFullscreen?.() },
        video, h('div', { className: 'avatar', textContent: [...nameOf(owner)][0]?.toUpperCase() ?? '?' }), t.label,
        local ? '' : ibtn('volume-2', (e) => { e.stopPropagation(); onVolume?.(owner, e.currentTarget); }, 'Громкость', 'vol'));
      c.tiles.set(key, t);
      output(t);
      tilesEl.append(t.el);
    }
    t.kind = kind;
    t.el.classList.toggle('audio', !stream.getVideoTracks().length); // an audio-only stream shows an avatar instead of a black box
    label(t);
    return t;
  }
  // the master volume, the per-person volume and the chosen speaker apply to every incoming stream
  function output(t) {
    if (t.local) return;
    t.video.volume = (prefs.outVol ?? 1) * (prefs.vol?.[t.owner] ?? 1); // both are 0..1, so the product is too
    if (prefs.speaker && t.video.setSinkId) t.video.setSinkId(prefs.speaker).catch(() => {});
  }
  function removeTile(key) { unwatch(key); c.tiles.get(key)?.el.remove(); c.tiles.delete(key); }

  function addOut(p, kind, stream) {
    send({ t: 'sig', to: p.id, d: { meta: { [stream.id]: kind } } }); // tells the other side what this stream is, before the offer
    stream.getTracks().forEach((t) => p.senders.push({ kind, sender: p.pc.addTrack(t, stream) }));
  }

  function makePeer(id) {
    const pc = new RTCPeerConnection({ iceServers: c.ice });
    const p = { id, pc, polite: c.me < id, making: false, ignore: false, senders: [], meta: {} };
    c.peers.set(id, p);
    if (c.mic) c.mic.getTracks().forEach((t) => pc.addTrack(t, c.mic));
    else pc.addTransceiver('audio', { direction: 'recvonly' }); // a listener without a mic still needs an m-line to get audio
    if (c.cam) addOut(p, 'cam', c.cam);
    if (c.screen) addOut(p, 'screen', c.screen);
    pc.onnegotiationneeded = async () => {
      try { p.making = true; await pc.setLocalDescription(); send({ t: 'sig', to: id, d: { sdp: pc.localDescription } }); }
      catch (e) { console.warn(e); } finally { p.making = false; }
    };
    pc.onicecandidate = ({ candidate }) => { if (candidate) send({ t: 'sig', to: id, d: { ice: candidate } }); };
    pc.ontrack = ({ streams: [st] }) => {
      if (!st) return;
      const t = tile(st.id, id, st, { kind: p.meta[st.id] });
      t.video.muted = c.deaf;
      watch(st.id, st, id);
      st.onremovetrack = () => { if (!st.getTracks().length) removeTile(st.id); else tile(st.id, id, st, { kind: p.meta[st.id] }); };
    };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') pc.restartIce(); };
    return p;
  }

  async function onSig(from, d) {
    if (!c.ch) return;
    const p = c.peers.get(from) ?? makePeer(from);
    const { pc } = p;
    try {
      if (d.meta) {
        Object.assign(p.meta, d.meta);
        for (const [key, t] of c.tiles) if (t.owner === from && p.meta[key]) { t.kind = p.meta[key]; label(t); }
      } else if (d.sdp) {
        p.ignore = !p.polite && d.sdp.type === 'offer' && (p.making || pc.signalingState !== 'stable');
        if (p.ignore) return;
        await pc.setRemoteDescription(d.sdp);
        if (d.sdp.type === 'offer') { await pc.setLocalDescription(); send({ t: 'sig', to: from, d: { sdp: pc.localDescription } }); }
      } else if (d.ice) {
        try { await pc.addIceCandidate(d.ice); } catch (e) { if (!p.ignore) throw e; }
      }
    } catch (e) { console.warn(e); }
  }

  function dropPeer(id) {
    c.peers.get(id)?.pc.close();
    c.peers.delete(id);
    for (const [key, t] of c.tiles) if (t.owner === id) removeTile(key);
  }

  const micOn = () => c.mic?.getAudioTracks().forEach((t) => { t.enabled = !c.mute && !c.deaf; });
  const announce = () => { send({ t: 'vstate', mute: c.mute || c.deaf, deaf: c.deaf }); onChange(); };

  async function join(ch, me, ice) {
    leave();
    Object.assign(c, { ch, me, ice });
    let pipe = null;
    if (navigator.mediaDevices?.getUserMedia) {
      try { pipe = await openMic(prefs); } catch { notify('Нет доступа к микрофону: вы будете только слушать'); }
    } else notify('Микрофон доступен только по HTTPS: вы будете только слушать');
    if (c.ch !== ch) { pipe?.stop(); return; } // left or switched while the permission prompt was open
    c.pipe = pipe;
    c.mic = pipe?.stream ?? null;
    micOn();
    if (c.mic) { tile('local-mic', me, c.mic, { local: true }); watch('local-mic', c.mic, me); }
    send({ t: 'vjoin', ch, mute: c.mute || c.deaf, deaf: c.deaf });
    onChange();
  }

  function leave(tell = true) {
    if (!c.ch) return;
    if (tell) send({ t: 'vleave' });
    stop('screen'); stop('cam');
    c.pipe?.stop();
    c.pipe = c.mic = null;
    for (const id of [...c.peers.keys()]) dropPeer(id);
    removeTile('local-mic');
    c.ch = 0;
    onChange();
  }

  function stop(kind) {
    const s = c[kind];
    if (!s) return;
    s.getTracks().forEach((t) => t.stop());
    for (const p of c.peers.values()) {
      p.senders.filter((x) => x.kind === kind).forEach((x) => p.pc.removeTrack(x.sender));
      p.senders = p.senders.filter((x) => x.kind !== kind);
    }
    c[kind] = null;
    removeTile(s.id);
    onChange();
  }
  async function share(kind, getStream, failMsg) {
    if (c[kind]) return stop(kind);
    if (!c.ch) return;
    let s;
    try { s = await getStream(); } catch { return notify(failMsg); }
    c[kind] = s;
    s.getVideoTracks()[0].onended = () => stop(kind);
    for (const p of c.peers.values()) addOut(p, kind, s);
    tile(s.id, c.me, s, { local: true, kind });
    onChange();
  }

  return {
    state: c,
    join, leave, onSig,
    onPeers: (ids) => ids.forEach(makePeer),
    refreshOutput: () => c.tiles.forEach(output),
    refreshMic: () => c.pipe?.apply(),
    onVoice: (ch, users) => { if (ch === c.ch) for (const id of [...c.peers.keys()]) if (!users.some((u) => u.id === id)) dropPeer(id); },
    toggleMute: () => { c.mute = !c.mute; micOn(); announce(); },
    toggleDeaf: () => { c.deaf = !c.deaf; micOn(); for (const t of c.tiles.values()) if (!t.local) t.video.muted = c.deaf; announce(); },
    toggleCam: () => share('cam', () => navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } }), 'Камера недоступна (нужен HTTPS и разрешение)'),
    toggleScreen: () => share('screen', () => navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true }), 'Показ экрана не запущен (нужен HTTPS и разрешение браузера)'),
  };
}
