/* 🔴 Live streams, used by the app (broadcast) and by Clipz Online (watch).
   The picture goes straight from the streamer's PC to each viewer (WebRTC), so it needs no video
   server and nothing is stored. Supabase Realtime only introduces the two sides to each other:

     streamer: puts {id, key} into the "tfc-online" presence room (done by the app)
     viewer:   "join" {sid, from, uid, key}       on the channel "tfc-stream-<streamer>"
     streamer: "sig"  {to, box: offer}            (or {full} / {no})
     viewer:   "sig"  {to: 'host', from, box: answer}

   That channel is readable by anyone, and offers/answers contain IP addresses, so "box" is
   encrypted between the two of them (ECDH + AES-GCM). Viewer count and "stream ended" go over the
   direct connection. Every viewer costs the streamer upload and encoding, hence MAX_VIEWERS. */
const TfcStream = (() => {
  const MAX_VIEWERS = 5;
  const MAX_BITRATE = 2500e3, MAX_FPS = 30, MAX_W = 1280, MAX_H = 720;   // per viewer
  const CONNECT_MS = 20000;   // no picture by then: it won't work
  const LOST_MS = 8000;       // connection gone this long: give up on it
  const RTC = {iceServers: [{urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']}]};
  const topic = uid => 'tfc-stream-' + uid;

  /* ---------- encryption ---------- */
  const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const EC = {name: 'ECDH', namedCurve: 'P-256'};
  async function makeKeys() {
    const pair = await crypto.subtle.generateKey(EC, false, ['deriveKey']);
    return {priv: pair.privateKey, pub: b64(await crypto.subtle.exportKey('raw', pair.publicKey))};
  }
  async function sharedKey(priv, pub) {
    const theirs = await crypto.subtle.importKey('raw', unb64(pub), EC, false, []);
    return crypto.subtle.deriveKey({name: 'ECDH', public: theirs}, priv, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
  }
  async function seal(key, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({name: 'AES-GCM', iv}, key, new TextEncoder().encode(JSON.stringify(obj)));
    return b64(iv) + '.' + b64(data);
  }
  async function unseal(key, box) {   // throws if it wasn't made with the same key
    const [iv, data] = box.split('.').map(unb64);
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name: 'AES-GCM', iv}, key, data)));
  }

  /* ---------- connection helpers ---------- */
  // Waits until the browser knows its own addresses, so one message carries everything.
  const gathered = pc => pc.iceGatheringState === 'complete' ? Promise.resolve() : new Promise(res => {
    const t = setTimeout(res, 2500);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
  });
  // Game sound in stereo and good quality (WebRTC's default is made for phone calls).
  const stereo = sdp => sdp.replace(/useinbandfec=1(?!;stereo)/g, 'useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000');
  const joined = ch => new Promise((res, rej) => ch.subscribe(s => {
    if (s === 'SUBSCRIBED') res();
    else if (s === 'CHANNEL_ERROR' || s === 'TIMED_OUT') rej(new Error('no connection to Clipz Online'));
  }));
  const isText = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max;

  /* ---------- streamer ----------
     video/audio are cloned, so the recording is never touched. Returns {info, count, replaceVideo, stop}. */
  async function broadcast({sb, uid, video, audio, onViewers}) {
    const keys = await makeKeys(), id = crypto.randomUUID(), viewers = new Map();
    const smaller = track => {   // scaled once here instead of once per viewer
      const t = track.clone();
      t.contentHint = 'motion';
      t.applyConstraints({frameRate: {max: MAX_FPS}, width: {max: MAX_W}, height: {max: MAX_H}}).catch(() => {});
      return t;
    };
    let picture = smaller(video), closed = false;
    const sound = audio ? audio.clone() : null;
    const ch = sb.channel(topic(uid), {config: {broadcast: {self: false}}});
    const say = payload => { if (!closed) Promise.resolve(ch.send({type: 'broadcast', event: 'sig', payload})).catch(() => {}); };
    const count = () => [...viewers.values()].filter(v => v.on).length;
    const tell = (v, msg) => { try { if (v.dc && v.dc.readyState === 'open') v.dc.send(JSON.stringify(msg)); } catch {} };
    const counted = () => { const n = count(); viewers.forEach(v => tell(v, {n})); if (onViewers) onViewers(n); };
    function drop(from) {
      const v = viewers.get(from);
      if (!v) return;
      viewers.delete(from); clearTimeout(v.timer);
      if (v.pc) v.pc.close();
      if (!closed) counted();
    }
    async function join(p) {
      if (closed || p.sid !== id || !isText(p.from, 64) || !isText(p.uid, 64) || !isText(p.key, 200) || viewers.has(p.from)) return;
      const full = viewers.size >= MAX_VIEWERS, v = {on: false};
      if (!full) { viewers.set(p.from, v); v.timer = setTimeout(() => drop(p.from), CONNECT_MS); }
      try {
        const key = v.key = await sharedKey(keys.priv, p.key);
        if (full) { say({to: p.from, box: await seal(key, {full: true})}); return; }
        const ban = await sb.rpc('is_banned', {uid: p.uid});
        if (ban.data === true) { say({to: p.from, box: await seal(key, {no: true})}); drop(p.from); return; }
        if (closed || viewers.get(p.from) !== v) return;
        const pc = v.pc = new RTCPeerConnection(RTC), ms = new MediaStream();
        const tx = pc.addTransceiver(picture, {direction: 'sendonly', streams: [ms], sendEncodings: [{maxBitrate: MAX_BITRATE, maxFramerate: MAX_FPS}]});
        v.sender = tx.sender;
        // H.264 first: graphics cards can encode it and every phone can play it.
        const codecs = (RTCRtpReceiver.getCapabilities('video') || {codecs: []}).codecs;
        const h264 = codecs.filter(c => /h264/i.test(c.mimeType));
        if (h264.length) tx.setCodecPreferences([...h264, ...codecs.filter(c => !h264.includes(c))]);
        if (sound) pc.addTransceiver(sound, {direction: 'sendonly', streams: [ms]});
        v.dc = pc.createDataChannel('info');
        v.dc.onopen = counted;
        v.dc.onclose = () => drop(p.from);
        pc.onconnectionstatechange = () => {
          const s = pc.connectionState;
          if (s === 'connected') { clearTimeout(v.timer); v.on = true; counted(); }
          else if (s === 'failed' || s === 'closed') drop(p.from);
          else if (s === 'disconnected') { clearTimeout(v.timer); v.timer = setTimeout(() => drop(p.from), LOST_MS); }
        };
        await pc.setLocalDescription();
        await gathered(pc);
        say({to: p.from, box: await seal(key, {sdp: pc.localDescription.sdp})});
      } catch (e) { console.warn('stream: viewer could not join', e); drop(p.from); }
    }
    async function answer(p) {
      const v = p.to === 'host' && viewers.get(p.from);
      if (!v || !v.pc || v.answered || !isText(p.box, 60000)) return;
      try {
        const {sdp} = await unseal(v.key, p.box);
        if (v.answered) return;
        v.answered = true;
        await v.pc.setRemoteDescription({type: 'answer', sdp: stereo(sdp)});
      } catch (e) { console.warn('stream: bad answer', e); }
    }
    ch.on('broadcast', {event: 'join'}, m => join(m.payload || {})).on('broadcast', {event: 'sig'}, m => answer(m.payload || {}));
    function stop() {
      if (closed) return;
      closed = true;
      const all = [...viewers.values()];
      viewers.clear();
      all.forEach(v => { clearTimeout(v.timer); tell(v, {end: true}); });
      setTimeout(() => all.forEach(v => { if (v.pc) v.pc.close(); }), 300);   // let "ended" get out first
      picture.stop(); if (sound) sound.stop();
      sb.removeChannel(ch);
    }
    try { await joined(ch); } catch (e) { stop(); throw e; }
    return {
      info: {id, key: keys.pub}, count, stop,
      replaceVideo(track) {   // "follow the game" switched to another monitor
        const old = picture;
        picture = smaller(track);
        viewers.forEach(v => { if (v.sender) v.sender.replaceTrack(picture).catch(() => {}); });
        old.stop();
      },
    };
  }

  /* ---------- viewer ----------
     onState: 'connecting' | 'live' | 'ended' | 'full' | 'no' | 'failed'. onStream gets the MediaStream. */
  function watch({sb, streamer, info, uid, onState, onStream, onCount}) {
    const from = crypto.randomUUID();
    const ch = sb.channel(topic(streamer), {config: {broadcast: {self: false}}});
    let pc = null, done = false, timer = setTimeout(() => finish('failed'), CONNECT_MS), busy = false;
    function finish(state) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (pc) pc.close();
      sb.removeChannel(ch);
      if (state) onState(state);
    }
    (async () => {
      onState('connecting');
      const keys = await makeKeys(), key = await sharedKey(keys.priv, info.key);
      ch.on('broadcast', {event: 'sig'}, async m => {
        const p = m.payload || {};
        if (done || busy || p.to !== from || !isText(p.box, 60000)) return;
        let msg;
        try { msg = await unseal(key, p.box); } catch { return; }   // not from this streamer
        if (done || busy) return;
        if (msg.full) return finish('full');
        if (msg.no) return finish('no');
        busy = true;
        try {
          pc = new RTCPeerConnection(RTC);
          pc.ontrack = e => onStream(e.streams[0]);
          pc.ondatachannel = e => {
            e.channel.onmessage = x => {
              let d; try { d = JSON.parse(x.data); } catch { return; }
              if (d.end) finish('ended');
              else if (Number.isInteger(d.n) && onCount) onCount(d.n);
            };
            e.channel.onclose = () => finish('ended');
          };
          pc.onconnectionstatechange = () => {
            const s = pc.connectionState;
            if (s === 'connected') { clearTimeout(timer); onState('live'); }
            else if (s === 'failed') finish('failed');
            else if (s === 'disconnected') { clearTimeout(timer); timer = setTimeout(() => finish('failed'), LOST_MS); }
          };
          await pc.setRemoteDescription({type: 'offer', sdp: msg.sdp});
          const a = await pc.createAnswer();
          await pc.setLocalDescription({type: 'answer', sdp: stereo(a.sdp)});
          await gathered(pc);
          if (done) return;
          await ch.send({type: 'broadcast', event: 'sig', payload: {to: 'host', from, box: await seal(key, {sdp: pc.localDescription.sdp})}});
        } catch (e) { console.warn('stream: could not connect', e); finish('failed'); }
      });
      await joined(ch);
      if (!done) await ch.send({type: 'broadcast', event: 'join', payload: {sid: info.id, from, uid, key: keys.pub}});
    })().catch(e => { console.warn('stream:', e); finish('failed'); });
    return {stop: () => finish(null)};
  }

  return {MAX_VIEWERS, broadcast, watch};
})();
