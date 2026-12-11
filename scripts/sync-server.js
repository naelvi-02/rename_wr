import http from 'http';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { buildGeneratedName } from './fetch-data.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 3009;

// Di VPS, target langsung ke folder rename karena SCP action men-strip folder dist
const OUTPUT_PATH = '/var/www/wr.naelvi.com/html/rename/perhiasan.json';

// Satu rebuild dalam satu waktu: flag ini mencegah klik Sync dua kali
// (atau cron + klik manual) menjalankan dua fetch-data.js bersamaan.
// fetch-data.js sendiri juga punya lockfile, jadi ini lapis kedua.
let syncRunning = false;

// Metadata ringan tanpa parse seluruh file 10MB: lastUpdated + total
// ada di awal JSON. Dipakai endpoint /status yang dipoll frontend.
function readMeta() {
  try {
    const fd = fs.openSync(OUTPUT_PATH, 'r');
    const buf = Buffer.alloc(2048);
    const n = fs.readSync(fd, buf, 0, 2048, 0);
    fs.closeSync(fd);
    const head = buf.subarray(0, n).toString('utf8');
    const lastUpdated = head.match(/"lastUpdated":\s*"([^"]+)"/)?.[1] ?? null;
    const total = head.match(/"total":\s*(\d+)/)?.[1];
    return { lastUpdated, total: total != null ? Number(total) : null };
  } catch {
    return { lastUpdated: null, total: null };
  }
}

// Jalankan satu rebuild fetch-data.js. Return false kalau sudah ada
// rebuild yang berjalan (dipakai tombol Sync dan auto-sync).
// Jangan detached/unref: server harus tahu kapan rebuild selesai supaya
// /status.syncing akurat dan pemicu kedua tidak spawn proses kedua.
function startSync(reason) {
  if (syncRunning) {
    console.log(`Sync (${reason}) skipped: already running.`);
    return false;
  }
  console.log(`Sync started (${reason})...`);
  syncRunning = true;
  const syncProcess = spawn('node', [path.join(__dirname, 'fetch-data.js')], {
    env: { ...process.env, VPS_DEPLOY: 'true' },
    stdio: 'ignore'
  });
  const done = (code) => {
    syncRunning = false;
    console.log(`Sync process (${reason}) exited with code ${code}`);
  };
  syncProcess.on('exit', done);
  syncProcess.on('error', (err) => {
    console.error('Sync process error:', err);
    done(-1);
  });
  return true;
}

// Auto-sync tiap 15 menit: VPS ini tidak punya cron daemon yang jalan
// (crontab tidak terpasang, service cron inactive), jadi interval di
// dalam proses sync-server (PM2, jalan terus) adalah penjaminnya.
// Tanpa ini, database hanya diperbarui kalau ada yang klik Sync Data.
const AUTO_SYNC_MS = 15 * 60 * 1000;
setInterval(() => { startSync('auto'); }, AUTO_SYNC_MS);

const server = http.createServer((req, res) => {
  // Add CORS headers so web app can call it
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  
  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  // Status ringan untuk frontend: tanpa ini frontend harus download ulang
  // perhiasan.json 10MB setiap kali mau cek apakah sync sudah selesai.
  if (req.method === 'GET' && req.url.startsWith('/status')) {
    const meta = readMeta();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...meta, syncing: syncRunning }));
    return;
  }

  if (req.method === 'POST' && req.url === '/webhook') {
    let body = '';
    req.on('data', chunk => { body += chunk.toString(); });
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        if (data && data.item && data.item.barcode) {
          const item = data.item;
          console.log('Webhook received update for barcode:', item.barcode);
          
          let db = { items: {}, total: 0, lastUpdated: new Date().toISOString() };
          if (fs.existsSync(OUTPUT_PATH)) {
            db = JSON.parse(fs.readFileSync(OUTPUT_PATH, 'utf8'));
          }

          // Webhook dari Apps Script belum tentu membawa judul
          // marketplace. Kalau tidak ada, warisi dari data lama supaya
          // nama file tidak balik ke format nama barang di antara
          // full sync. Nama file selalu dihitung ulang dari judul
          // dengan urutan yang sama seperti full sync.
          const existing = db.items[item.barcode];
          if (!item.judulMarketplace && existing?.judulMarketplace) {
            item.judulMarketplace = existing.judulMarketplace;
          }
          if (item.judulMarketplace) {
            item.generatedName = buildGeneratedName(item);
          }

          db.items[item.barcode] = item;
          db.total = Object.keys(db.items).length;
          db.lastUpdated = new Date().toISOString();
          
          fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
          fs.writeFileSync(OUTPUT_PATH, JSON.stringify(db, null, 2));
          
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, message: 'Webhook processed' }));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: 'Invalid payload' }));
        }
      } catch (e) {
        console.error('Webhook error:', e);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: 'Internal error' }));
      }
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/sync') {
    const started = startSync('manual');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(started
      ? { success: true, alreadyRunning: false, message: 'Sync started in background' }
      : { success: true, alreadyRunning: true, message: 'Sync already running' }));
  } else {
    res.writeHead(404);
    res.end('Not Found');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Sync server running on http://127.0.0.1:${PORT}`);
});
