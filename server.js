const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const bodyParser = require('body-parser');
const cors = require('cors');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(bodyParser.json());

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// Firebase admin init (optional) - if not configured DB ops are skipped but app still runs
let admin = null, db = null;
try {
  admin = require('firebase-admin');
  const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || './serviceAccountKey.json';
  const databaseURL = process.env.FIREBASE_DATABASE_URL;
  if(!fs.existsSync(serviceAccountPath) || !databaseURL){ console.warn('Firebase not configured. DB functionality will be disabled.'); }
  else {
    admin.initializeApp({ credential: admin.credential.cert(require(serviceAccountPath)), databaseURL });
    db = admin.database();
    console.log('Firebase initialized.');
  }
} catch(e){ console.warn('Firebase init error:', e.message); }

// Helper to push and return key
async function pushTo(path, data){
  if(!db) return { ok: false };
  const ref = db.ref(path).push();
  await ref.set(Object.assign({ _ts: Date.now() }, data));
  return { ok:true, key: ref.key };
}

async function setTo(path, data){
  if(!db) return { ok:false };
  await db.ref(path).set(Object.assign({ _ts: Date.now() }, data));
  return { ok:true };
}

// In-memory fallback store (non-persistent) when Firebase not configured
const fallback = { registrations: {}, wins: {}, withdraws: {}, draws: [] };

// ---- API ---- //

// Admin creates registration and receives regId (admin can send regId to player)
app.post('/api/create', async (req, res) => {
  try {
    const { name, phone, payment, board } = req.body;
    if(!name || !phone) return res.status(400).json({ error: 'name & phone required' });
    const regId = (name.split(' ').map(s=>s[0]).join('') || 'X') + Math.floor(Math.random()*9000+1000);
    const record = { name, phone, payment: +payment || 0, board: board || '', regId, createdAt: Date.now() };
    if(db){ const r = await pushTo('/registrations', record); record.key = r.key; io.emit('newRegistration', record); return res.json({ ok:true, registration: record }); }
    // fallback
    const key = 'r_' + Object.keys(fallback.registrations).length;
    record.key = key; fallback.registrations[key] = record; io.emit('newRegistration', record);
    return res.json({ ok:true, registration: record });
  } catch(e){ console.error(e); return res.status(500).json({ error:'server error' }); }
});

// Validate registration when player enters regId (ensures admin created it)
app.post('/api/validate', async (req, res) => {
  try {
    const { regId, name, phone, board, payment } = req.body;
    if(!regId) return res.status(400).json({ error: 'regId required' });
    if(db){
      const snap = await db.ref('/registrations').orderByChild('regId').equalTo(regId).once('value');
      if(!snap.exists()) return res.json({ ok:false, error:'regId not found' });
      const recs = snap.val();
      const key = Object.keys(recs)[0];
      const reg = recs[key];
      // optionally match phone/name
      return res.json({ ok:true, registration: Object.assign({ key }, reg) });
    } else {
      const reg = Object.values(fallback.registrations).find(r=>r.regId===regId);
      if(!reg) return res.json({ ok:false, error:'regId not found (fallback)' });
      return res.json({ ok:true, registration: reg });
    }
  } catch(e){ console.error(e); return res.status(500).json({ error:'server error' }); }
});

// Player join notification endpoint (optional tracking)
app.post('/api/player-joined', async (req, res) => {
  try {
    const { regKey, playerId } = req.body;
    // store or log
    io.emit('playerJoined', { regKey, playerId, ts: Date.now() });
    return res.json({ ok:true });
  } catch(e){ return res.status(500).json({ error:'server error' }); }
});

// Receive win reports (from frontend)
app.post('/api/win', async (req, res) => {
  try {
    const { player, regId, board } = req.body;
    const record = { player, regId, board, createdAt: Date.now() };
    if(db){ const r = await pushTo('/wins', record); record.key = r.key; io.emit('bingoWinBroadcast', record); return res.json({ ok:true, win: record }); }
    const key = 'w_' + Object.keys(fallback.wins).length; record.key = key; fallback.wins[key]=record; io.emit('bingoWinBroadcast', record); return res.json({ ok:true, win: record });
  } catch(e){ console.error(e); return res.status(500).json({ error:'server error' }); }
});

app.post('/api/withdraw', async (req, res) => {
  try {
    const { player, regId, amount } = req.body;
    const record = { player, regId, amount: +amount, createdAt: Date.now() };
    if(db){ const r = await pushTo('/withdraws', record); record.key = r.key; io.emit('withdrawRequest', record); return res.json({ ok:true }); }
    const key = 'x_' + Object.keys(fallback.withdraws).length; fallback.withdraws[key]=record; io.emit('withdrawRequest', record); return res.json({ ok:true });
  } catch(e){ console.error(e); return res.status(500).json({ error:'server error' }); }
});

// Admin draws or broadcasts a number
app.post('/api/draw', async (req, res) => {
  try {
    const payload = req.body || {};
    if(db){ const r = await pushTo('/draws', payload); io.emit('numberDrawn', payload); return res.json({ ok:true }); }
    fallback.draws.push(payload); io.emit('numberDrawn', payload); return res.json({ ok:true });
  } catch(e){ console.error(e); return res.status(500).json({ error:'server error' }); }
});

// stats
app.get('/api/stats', async (req, res) => {
  try {
    if(db){
      const regs = await db.ref('/registrations').once('value');
      const wins = await db.ref('/wins').once('value');
      const withs = await db.ref('/withdraws').once('value');
      return res.json({ registrations: regs.numChildren(), wins: wins.numChildren(), withdraws: withs.numChildren() });
    } else {
      return res.json({ registrations: Object.keys(fallback.registrations).length, wins: Object.keys(fallback.wins).length, withdraws: Object.keys(fallback.withdraws).length });
    }
  } catch(e){ console.error(e); return res.status(500).json({ error:'server error' }); }
});

app.get('/', (req,res)=> res.send('Bingo backend running'));

// Socket handling
io.on('connection', socket => {
  console.log('socket connected', socket.id);
  socket.on('bingoWin', async data => {
    try {
      const { player, regId, board } = data;
      const record = { player, regId, board, createdAt: Date.now() };
      if(db){ const r = await pushTo('/wins', record); record.key = r.key; }
      io.emit('bingoWinBroadcast', record);
    } catch(e){ console.error('socket win err', e.message); }
  });
  socket.on('numberDraw', data => {
    io.emit('numberDrawn', data);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, ()=> console.log('Server listening on', PORT));
