const express = require('express');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(__dirname));

/********************************************************************
 * AYARLAR (Render > Environment Variables kısmından girilir)
 ********************************************************************/
const PORT = process.env.PORT || 3000;
const DATA_MODE = process.env.DATA_MODE || 'API'; // 'API' (2. Şık) veya 'LOCAL_AIS' (1. Şık)

// 2. Şık (MyShipTracking API v2)
const MYSHIPTRACKING_API_KEY = process.env.MYSHIPTRACKING_API_KEY || '';
const POLL_INTERVAL_SEC = Number(process.env.POLL_INTERVAL_SEC || 120);
const ONLY_FISHING = process.env.ONLY_FISHING === 'true';

// 1. Şık (Kendi Adalar AIS Anteniniz - AIS-catcher)
const INGEST_TOKEN = process.env.INGEST_TOKEN || 'adagazetesi-gizli-anahtar-2026';

// Opsiyonel: Telegram Haber Merkezi Alarmı
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

// Adalar Tarama Kutusu
const ADALAR_BOX = {
  minlat: 40.79,
  maxlat: 40.97,
  minlon: 29.00,
  maxlon: 29.17
};

// 6/1 Tebliğ (2024/20) Harita-23 Resmi Yasak Poligonu
const OFFICIAL_BAN_POLYGON = [
  [40.961400, 29.072117], // Caddebostan
  [40.892100, 29.016900], // Kınalıada KB
  [40.832183, 29.122800], // Büyükada Güney
  [40.848200, 29.150100], // Sedef Doğu
  [40.901300, 29.157600]  // Kartal
];

const vesselStore = new Map();
const lastAlertSent = new Map();
let lastPollStatus = 'Henüz veri çekilmedi';

function isPointInPolygon(lat, lng, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    const intersect = ((yi > lng) !== (yj > lng)) &&
      (lat < (xj - xi) * (lng - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

async function checkAndAlertTelegram(v) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  if (!isPointInPolygon(v.lat, v.lng, OFFICIAL_BAN_POLYGON)) return;
  if (v.speed > 4.5) return;

  const now = Date.now();
  const prev = lastAlertSent.get(v.mmsi) || 0;
  if (now - prev < 30 * 60 * 1000) return;
  lastAlertSent.set(v.mmsi, now);

  const msg =
    `🚨 *ADA GAZETESİ — YASAK BÖLGEDE OLASI GIRGIR İHLALİ*\n` +
    `Tekne: *${v.name}*\n` +
    `MMSI: \`${v.mmsi}\`\n` +
    `Hız: *${v.speed.toFixed(1)} knot* | Rota: ${Math.round(v.course)}°\n` +
    `Konum: \`${v.lat.toFixed(5)}, ${v.lng.toFixed(5)}\`\n` +
    `Harita: https://www.google.com/maps?q=${v.lat.toFixed(5)},${v.lng.toFixed(5)}`;

  try {
    await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: msg, parse_mode: 'Markdown' })
    });
  } catch (e) {
    console.error('Telegram hatası:', e.message);
  }
}

async function pollMyShipTrackingAPI() {
  if (DATA_MODE !== 'API') return;
  const apiKey = MYSHIPTRACKING_API_KEY.trim();
  if (!apiKey) {
    lastPollStatus = 'MYSHIPTRACKING_API_KEY girilmedi';
    return;
  }

  const url = `https://api.myshiptracking.com/api/v2/vessel/zone` +
    `?minlat=${ADALAR_BOX.minlat}&maxlat=${ADALAR_BOX.maxlat}` +
    `&minlon=${ADALAR_BOX.minlon}&maxlon=${ADALAR_BOX.maxlon}&minutesBack=60`;

  try {
    const res = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'x-api-key': apiKey,
        'Accept': 'application/json'
      }
    });
    const json = await res.json();

    if (!res.ok || json.status === 'error') {
      lastPollStatus = `API Hatası (HTTP ${res.status}): ${json.code || ''} - ${json.message || JSON.stringify(json)}`;
      console.error('[API]', lastPollStatus);
      return;
    }

    const list = Array.isArray(json.data) ? json.data : [];
    const now = Date.now();
    for (const item of list) {
      const isFishing = item.vtype === 10 || item.vtype === 30;
      if (ONLY_FISHING && !isFishing) continue;

      const vessel = {
        mmsi: String(item.mmsi),
        name: (item.vessel_name || `TEKNE-${item.mmsi}`).trim(),
        lat: Number(item.lat),
        lng: Number(item.lng),
        speed: Number(item.speed || 0),
        course: Number(item.course || 0),
        vtype: item.vtype || 0,
        lastSeen: now
      };

      if (vessel.lat && vessel.lng) {
        vesselStore.set(vessel.mmsi, vessel);
        checkAndAlertTelegram(vessel);
      }
    }
    lastPollStatus = `OK (${list.length} gemi, ${new Date().toLocaleTimeString('tr-TR')})`;
    console.log(`[API] ${lastPollStatus}`);
  } catch (err) {
    lastPollStatus = `Bağlantı Hatası: ${err.message}`;
    console.error('[API] Veri çekme hatası:', err.message);
  }
}

// 1. Şık: Kendi AIS İstasyonunuz (AIS-catcher HTTP Push)
app.post('/api/ais-ingest', (req, res) => {
  const token = req.headers['x-ingest-token'] || req.query.token;
  if (token !== INGEST_TOKEN) {
    return res.status(403).json({ error: 'Yetkisiz istasyon anahtarı' });
  }

  const msgs = req.body?.msgs || [];
  const now = Date.now();

  for (const m of msgs) {
    if (!m.mmsi) continue;
    const id = String(m.mmsi);
    const existing = vesselStore.get(id) || {
      mmsi: id, name: `TEKNE-${id}`, lat: null, lng: null,
      speed: 0, course: 0, vtype: 0, lastSeen: now
    };

    if (m.shipname) existing.name = m.shipname.trim();
    if (m.shiptype) existing.vtype = Number(m.shiptype);
    if (typeof m.lat === 'number' && typeof m.lon === 'number') {
      existing.lat = m.lat;
      existing.lng = m.lon;
      existing.speed = Number(m.speed || 0);
      existing.course = Number(m.course || 0);
      existing.lastSeen = now;
    }

    vesselStore.set(id, existing);
    if (existing.lat && existing.lng && (!ONLY_FISHING || existing.vtype === 30)) {
      checkAndAlertTelegram(existing);
    }
  }

  lastPollStatus = `Yerel AIS (${msgs.length} mesaj)`;
  res.json({ ok: true, received: msgs.length });
});

app.get('/vessels.json', (req, res) => {
  const now = Date.now();
  const maxAgeMs = 15 * 60 * 1000;
  const active = [];

  for (const [id, v] of vesselStore.entries()) {
    if (now - v.lastSeen > maxAgeMs) {
      vesselStore.delete(id);
      continue;
    }
    if (!v.lat || !v.lng) continue;
    if (ONLY_FISHING && v.vtype !== 30 && v.vtype !== 10) continue;

    if (
      v.lat >= ADALAR_BOX.minlat && v.lat <= ADALAR_BOX.maxlat &&
      v.lng >= ADALAR_BOX.minlon && v.lng <= ADALAR_BOX.maxlon
    ) {
      active.push(v);
    }
  }
  res.json(active);
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    mode: DATA_MODE,
    onlyFishing: ONLY_FISHING,
    activeVessels: vesselStore.size,
    lastPollStatus
  });
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Ada Gazetesi AIS Sunucusu çalışıyor (Port: ${PORT}, Mod: ${DATA_MODE})`);
  if (DATA_MODE === 'API') {
    pollMyShipTrackingAPI();
    setInterval(pollMyShipTrackingAPI, POLL_INTERVAL_SEC * 1000);
  }
});
