// Ciné Commu — serveur de watch party synchronisée
// Lancer : npm install && npm start  →  http://localhost:3000

const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const os = require('os');
const net = require('net');
const dns = require('dns').promises;
const crypto = require('crypto');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 3000;
const MAX_USERS = Number(process.env.MAX_USERS || 200);
const MAX_TRANSCODES = Number(process.env.MAX_TRANSCODES || 3); // conversions ffmpeg simultanées max
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1'; // autoriser les liens du réseau local (NAS…)
const VIDEOS_DIR = path.join(__dirname, 'videos');
const VIDEO_EXT = /\.(mp4|webm|ogg|ogv|m4v|mov|mkv|avi|ts|m2ts|flv|wmv|mpg|mpeg)$/i;
const HLS_DIR = path.join(os.tmpdir(), 'cine-commu-hls');
const FFMPEG = process.env.FFMPEG_PATH || safeRequire('ffmpeg-static') || 'ffmpeg';
const UA = 'VLC/3.0.21 LibVLC/3.0.21'; // beaucoup de liens "VLC" n'acceptent que ce lecteur

function safeRequire(m) { try { return require(m); } catch { return null; } }

if (!fs.existsSync(VIDEOS_DIR)) fs.mkdirSync(VIDEOS_DIR);
fs.rmSync(HLS_DIR, { recursive: true, force: true });
fs.mkdirSync(HLS_DIR, { recursive: true });

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

app.use(express.static(path.join(__dirname, 'public')));
// Les films déposés dans ./videos sont servis ici (avec support du "Range" pour avancer/reculer)
app.use('/videos', express.static(VIDEOS_DIR));
// Flux convertis par ffmpeg (mode compatible VLC)
app.use('/hls', express.static(HLS_DIR, {
  setHeaders: (res, p) => { if (p.endsWith('.m3u8')) res.setHeader('Cache-Control', 'no-store'); },
}));
app.get('/hls.js', (_req, res) => res.sendFile(require.resolve('hls.js/dist/hls.min.js')));

// ---------- Mode compatible VLC : ffmpeg convertit n'importe quel lien en HLS lisible par le navigateur ----------
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const l = ip.toLowerCase();
  if (l.startsWith('::ffff:')) return isPrivateIp(l.slice(7));
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80');
}

/** Renvoie l'entrée à donner à ffmpeg (URL vérifiée ou fichier du dossier videos/) */
async function resolveInput(src) {
  if (src.startsWith('/videos/')) {
    const file = path.join(VIDEOS_DIR, path.basename(decodeURIComponent(src.slice(8))));
    if (!fs.existsSync(file)) throw new Error('Fichier introuvable');
    return { input: file, protocols: 'file' };
  }
  let url;
  try { url = new URL(src); } catch { throw new Error('Lien invalide'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('Seuls les liens http(s) sont acceptés');
  if (!ALLOW_PRIVATE) {
    const addrs = await dns.lookup(url.hostname, { all: true }).catch(() => { throw new Error('Site introuvable'); });
    if (addrs.some((a) => isPrivateIp(a.address))) throw new Error('Adresse locale refusée (mets ALLOW_PRIVATE=1 pour l\'autoriser)');
  }
  return { input: url.href, protocols: 'http,https,tcp,tls,crypto' };
}

function inputArgs({ input, protocols }) {
  const httpOpts = protocols !== 'file'
    ? ['-user_agent', UA, '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5']
    : [];
  return ['-hide_banner', '-protocol_whitelist', protocols, ...httpOpts, '-i', input];
}

/** Lit les infos du fichier (codecs, durée) sans le télécharger en entier */
function probe(src) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, inputArgs(src));
    let err = '';
    p.stderr.on('data', (d) => { err += d; if (err.length > 2e5) p.kill('SIGKILL'); });
    const t = setTimeout(() => p.kill('SIGKILL'), 20000);
    p.on('error', () => { clearTimeout(t); reject(new Error('ffmpeg introuvable sur le serveur')); });
    p.on('close', () => {
      clearTimeout(t);
      const v = err.match(/Stream #\S+.*?Video: (.+)/);
      if (!v) return reject(new Error('Impossible de lire ce lien (vidéo introuvable ou protégée)'));
      const dur = err.match(/Duration: (\d+):(\d+):([\d.]+)/);
      resolve({
        videoLine: v[1],
        hasAudio: /Stream #\S+.*?Audio: /.test(err),
        duration: dur ? +dur[1] * 3600 + +dur[2] * 60 + +dur[3] : null,
      });
    });
  });
}

const transcodes = new Map(); // roomId -> { proc, dir }

function stopTranscode(roomId) {
  const t = transcodes.get(roomId);
  if (!t) return;
  transcodes.delete(roomId);
  t.proc.kill('SIGKILL');
  setTimeout(() => fs.rm(t.dir, { recursive: true, force: true }, () => {}), 3000);
}

async function startTranscode(roomId, src) {
  if (!transcodes.has(roomId) && transcodes.size >= MAX_TRANSCODES) {
    throw new Error('Le serveur convertit déjà trop de vidéos, réessaie dans un moment');
  }
  const input = await resolveInput(src);
  const info = await probe(input);
  stopTranscode(roomId);

  const live = !info.duration;
  // H.264 8 bits : on recopie l'image telle quelle (rapide). Sinon (HEVC, 10 bits, MPEG-4, …) on convertit.
  const copyVideo = /^h264/.test(info.videoLine) && !/High 10|High 4:[24]|yuv4(22|44)|10le/.test(info.videoLine);
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(HLS_DIR, id);
  fs.mkdirSync(dir);

  const args = [
    ...inputArgs(input), '-loglevel', 'error',
    '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
    ...(copyVideo
      ? ['-c:v', 'copy']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
         '-vf', "scale='min(1920,iw)':-2", '-g', '48', '-sc_threshold', '0']),
    '-c:a', 'aac', '-ac', '2', '-b:a', '160k',
    '-f', 'hls', '-hls_time', '4',
    ...(live
      ? ['-hls_list_size', '8', '-hls_flags', 'delete_segments+independent_segments']
      : ['-hls_list_size', '0', '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments']),
    '-hls_segment_filename', path.join(dir, 's%05d.ts'),
    path.join(dir, 'index.m3u8'),
  ];
  const proc = spawn(FFMPEG, args);
  let errLog = '';
  proc.stderr.on('data', (d) => { errLog = (errLog + d).slice(-2000); });
  transcodes.set(roomId, { proc, dir });

  // On attend que les premiers morceaux soient prêts
  const playlist = path.join(dir, 'index.m3u8');
  await new Promise((resolve, reject) => {
    const started = Date.now();
    const iv = setInterval(() => {
      if (fs.existsSync(playlist) && /#EXTINF/.test(fs.readFileSync(playlist, 'utf8'))) { clearInterval(iv); resolve(); }
      else if (proc.exitCode !== null || Date.now() - started > 60000) {
        clearInterval(iv);
        if (transcodes.get(roomId)?.proc === proc) stopTranscode(roomId);
        console.error('ffmpeg :', errLog);
        reject(new Error('La conversion a échoué (lien mort, protégé ou format inconnu)'));
      }
    }, 300);
  });

  return {
    src: `/hls/${id}/index.m3u8`,
    original: src,
    mode: 'compat',
    live,
    duration: info.duration,
    note: copyVideo ? 'copie rapide' : 'conversion vidéo',
  };
}

process.on('exit', () => { for (const id of transcodes.keys()) stopTranscode(id); });
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

app.get('/api/videos', (_req, res) => {
  const files = fs.readdirSync(VIDEOS_DIR).filter((f) => VIDEO_EXT.test(f));
  res.json(files.map((f) => ({ name: f, src: '/videos/' + encodeURIComponent(f) })));
});

app.get('/api/rooms/:id', (req, res) => {
  const room = rooms.get(cleanRoomId(req.params.id));
  res.json({ count: room ? room.users.size : 0, max: MAX_USERS });
});

// ---------- État des salons ----------
/** rooms: id -> { hostId, video, playing, time, updatedAt, users: Map<socketId,{id,name,color}> } */
const rooms = new Map();

const COLORS = ['#ff6b6b', '#ffa94d', '#ffd43b', '#69db7c', '#38d9a9', '#4dabf7', '#748ffc', '#da77f2', '#f783ac'];

function cleanRoomId(id) {
  return String(id || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32) || 'salon';
}
function cleanText(s, max) {
  return String(s || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
}
function currentTime(room) {
  return room.playing ? room.time + (Date.now() - room.updatedAt) / 1000 : room.time;
}
function snapshot(room) {
  return {
    hostId: room.hostId,
    video: room.video,
    playing: room.playing,
    time: currentTime(room),
    serverTime: Date.now(),
    users: [...room.users.values()],
    max: MAX_USERS,
  };
}
function sendState(roomId) {
  const room = rooms.get(roomId);
  if (room) io.to(roomId).emit('state', snapshot(room));
}
function systemMsg(roomId, text) {
  io.to(roomId).emit('chat', { system: true, text, at: Date.now() });
}

io.on('connection', (socket) => {
  let roomId = null;
  let lastMsgs = [];

  const isHost = () => roomId && rooms.get(roomId)?.hostId === socket.id;

  socket.on('ping-time', (cb) => typeof cb === 'function' && cb(Date.now()));

  socket.on('join', ({ room, name } = {}, cb) => {
    if (typeof cb !== 'function') return;
    if (roomId) return cb({ ok: false, error: 'Déjà dans un salon.' });

    const id = cleanRoomId(room);
    const pseudo = cleanText(name, 24) || 'Invité';
    let r = rooms.get(id);
    if (!r) {
      r = { hostId: socket.id, video: null, playing: false, time: 0, updatedAt: Date.now(), users: new Map() };
      rooms.set(id, r);
    }
    if (r.users.size >= MAX_USERS) {
      return cb({ ok: false, error: `Salon plein (${MAX_USERS}/${MAX_USERS}). Réessaie plus tard.` });
    }

    roomId = id;
    r.users.set(socket.id, { id: socket.id, name: pseudo, color: COLORS[r.users.size % COLORS.length] });
    socket.join(id);
    cb({ ok: true, room: id, you: socket.id });
    sendState(id);
    systemMsg(id, `${pseudo} a rejoint le salon`);
  });

  // ----- Contrôles réservés à l'hôte -----
  function setVideo(rid, video) {
    const r = rooms.get(rid);
    if (!r) return;
    r.video = video;
    r.playing = false;
    r.time = 0;
    r.updatedAt = Date.now();
    sendState(rid);
    systemMsg(rid, `🎬 Nouvelle vidéo lancée${video.mode === 'compat' ? ` (mode compatible VLC, ${video.note}${video.live ? ', direct' : ''})` : ''}`);
  }

  let loading = false;
  socket.on('load', async ({ src, mode } = {}) => {
    if (!isHost() || loading) return;
    const url = cleanText(src, 2000);
    if (!url) return;
    const rid = roomId;
    if (mode !== 'compat') {
      stopTranscode(rid);
      return setVideo(rid, { src: url, original: url, mode: 'direct' });
    }
    loading = true;
    systemMsg(rid, '⏳ Préparation de la vidéo en mode compatible VLC…');
    try {
      const video = await startTranscode(rid, url);
      if (!rooms.has(rid)) return stopTranscode(rid);
      setVideo(rid, video);
    } catch (e) {
      systemMsg(rid, '❌ ' + e.message);
    } finally {
      loading = false;
    }
  });

  function control(playing, time) {
    if (!isHost()) return;
    const r = rooms.get(roomId);
    if (!r.video) return;
    r.playing = !!playing;
    r.time = Math.max(0, Number(time) || 0);
    r.updatedAt = Date.now();
    socket.to(roomId).emit('control', { playing: r.playing, time: r.time, serverTime: r.updatedAt });
  }
  socket.on('play', ({ time } = {}) => control(true, time));
  socket.on('pause', ({ time } = {}) => control(false, time));
  socket.on('seek', ({ time } = {}) => control(rooms.get(roomId)?.playing, time));
  // Battement régulier de l'hôte pour corriger la dérive des spectateurs
  socket.on('heartbeat', ({ time, playing } = {}) => control(playing, time));

  socket.on('give-host', ({ id } = {}) => {
    if (!isHost()) return;
    const r = rooms.get(roomId);
    const target = r.users.get(id);
    if (!target) return;
    r.hostId = id;
    sendState(roomId);
    systemMsg(roomId, `${target.name} est maintenant l'hôte`);
  });

  // ----- Chat & réactions -----
  socket.on('chat', ({ text } = {}) => {
    if (!roomId) return;
    const now = Date.now();
    lastMsgs = lastMsgs.filter((t) => now - t < 5000);
    if (lastMsgs.length >= 5) return socket.emit('chat', { system: true, text: 'Doucement ! (anti-spam)', at: now });
    const msg = cleanText(text, 400);
    if (!msg) return;
    lastMsgs.push(now);
    const u = rooms.get(roomId).users.get(socket.id);
    io.to(roomId).emit('chat', { name: u.name, color: u.color, host: isHost(), text: msg, at: now });
  });

  const EMOJIS = ['😂', '😱', '❤️', '🔥', '👏', '😭'];
  let lastReact = 0;
  socket.on('react', ({ emoji } = {}) => {
    if (!roomId || !EMOJIS.includes(emoji) || Date.now() - lastReact < 400) return;
    lastReact = Date.now();
    io.to(roomId).emit('react', { emoji });
  });

  socket.on('disconnect', () => {
    if (!roomId) return;
    const r = rooms.get(roomId);
    if (!r) return;
    const u = r.users.get(socket.id);
    r.users.delete(socket.id);
    if (r.users.size === 0) {
      rooms.delete(roomId);
      stopTranscode(roomId);
      return;
    }
    if (r.hostId === socket.id) {
      r.time = currentTime(r);
      r.updatedAt = Date.now();
      r.hostId = r.users.keys().next().value; // le plus ancien devient hôte
      systemMsg(roomId, `${r.users.get(r.hostId).name} est maintenant l'hôte`);
    }
    if (u) systemMsg(roomId, `${u.name} est parti`);
    sendState(roomId);
  });
});

server.listen(PORT, () => {
  console.log(`🎬 Ciné Commu en ligne : http://localhost:${PORT}  (max ${MAX_USERS} par salon)`);
});
