const express = require('express');
const fs = require('fs');
const path = require('path');
const createTorrent = require('create-torrent');

const app = express();
const PORT = process.env.PORT || 8080;
const BASE_DATA_DIR = path.resolve('/data');
const STORAGE_DIR = path.resolve('/storage');

app.use(express.json({ limit: '50mb' }));

function veiligPadBinnenData(invoerPad) {
    const ruwPad = typeof invoerPad === 'string' && invoerPad.trim() ? invoerPad : BASE_DATA_DIR;
    const opgelost = path.resolve(ruwPad);
    if (opgelost === BASE_DATA_DIR || opgelost.startsWith(BASE_DATA_DIR + path.sep)) {
        return opgelost;
    }
    return null;
}

// --- BENCODE HULPFUNCTIES (behoudt info-hash) ---
function decodeBencode(buf) {
    let pos = 0;

    function parseValue() {
        const token = buf[pos];
        if (token === 105) { // 'i'
            pos++;
            const end = buf.indexOf(101, pos); // 'e'
            if (end === -1) throw new Error('Ongeldige bencode integer');
            const num = Number(buf.subarray(pos, end).toString('utf8'));
            pos = end + 1;
            return num;
        }
        if (token === 108) { // 'l'
            pos++;
            const list = [];
            while (buf[pos] !== 101) list.push(parseValue());
            pos++;
            return list;
        }
        if (token === 100) { // 'd'
            pos++;
            const dict = {};
            while (buf[pos] !== 101) {
                const key = parseBytes().toString('utf8');
                dict[key] = parseValue();
            }
            pos++;
            return dict;
        }
        return parseBytes();
    }

    function parseBytes() {
        const colon = buf.indexOf(58, pos); // ':'
        if (colon === -1) throw new Error('Ongeldige bencode stringlengte');
        const len = parseInt(buf.subarray(pos, colon).toString('utf8'), 10);
        pos = colon + 1;
        const slice = buf.subarray(pos, pos + len);
        pos += len;
        return Buffer.from(slice);
    }

    return parseValue();
}

function encodeBencode(val) {
    if (Buffer.isBuffer(val)) {
        return Buffer.concat([Buffer.from(`${val.length}:`), val]);
    }
    if (typeof val === 'string') {
        const b = Buffer.from(val, 'utf8');
        return Buffer.concat([Buffer.from(`${b.length}:`), b]);
    }
    if (typeof val === 'number') {
        return Buffer.from(`i${Math.trunc(val)}e`);
    }
    if (Array.isArray(val)) {
        return Buffer.concat([
            Buffer.from('l'),
            ...val.map(encodeBencode),
            Buffer.from('e')
        ]);
    }
    if (val && typeof val === 'object') {
        const keys = Object.keys(val).sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
        const parts = [Buffer.from('d')];
        for (const k of keys) {
            if (val[k] === undefined) continue;
            parts.push(encodeBencode(Buffer.from(k, 'utf8')));
            parts.push(encodeBencode(val[k]));
        }
        parts.push(Buffer.from('e'));
        return Buffer.concat(parts);
    }
    throw new Error('Niet-ondersteund bencode type');
}

function updateTorrentTrackersInPlace(torrentPad, trackerList) {
    const origineel = fs.readFileSync(torrentPad);
    const data = decodeBencode(origineel);

    if (!data || typeof data !== 'object' || !data.info) {
        throw new Error('Geen geldige .torrent structuur');
    }

    const uniek = Array.from(new Set(trackerList.map(t => t.trim()).filter(Boolean)));
    if (uniek.length > 0) {
        data.announce = Buffer.from(uniek[0], 'utf8');
        data['announce-list'] = uniek.map(t => [Buffer.from(t, 'utf8')]);
    }

    const bijgewerkt = encodeBencode(data);
    const tmpPad = `${torrentPad}.tmp.${process.pid}.${Date.now()}`;

    try {
        fs.writeFileSync(tmpPad, bijgewerkt);
        fs.renameSync(tmpPad, torrentPad); // Vervangt het oude .torrent bestand
    } finally {
        verwijderBestandVeilig(tmpPad);
    }
}

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.get(['/logo.png', '/favicon.ico'], (req, res) => {
    const logoPad = path.join(__dirname, 'logo.png');
    if (fs.existsSync(logoPad)) {
        res.sendFile(logoPad);
    } else {
        res.status(404).end();
    }
});

app.get('/api/settings', (req, res) => {
    res.json({ webhook: process.env.DISCORD_WEBHOOK || '' });
});

app.post('/api/verkenner', (req, res) => {
    const doelMap = veiligPadBinnenData(req.body.pad) || BASE_DATA_DIR;

    try {
        const items = fs.readdirSync(doelMap, { withFileTypes: true });
        const bestandenLijst = items.map(item => ({
            naam: item.name,
            isMap: item.isDirectory(),
            isTorrent: !item.isDirectory() && item.name.toLowerCase().endsWith('.torrent'),
            pad: path.join(doelMap, item.name)
        }));
        bestandenLijst.sort((a, b) => b.isMap - a.isMap || a.naam.localeCompare(b.naam));
        res.json({ success: true, huidigeMap: doelMap, bestanden: bestandenLijst });
    } catch (fout) {
        res.json({ success: false, error: "Kan map niet openen." });
    }
});

let alleTaken = [];
let werkDraadDraait = false;
let stopAangevraagd = false;
let laatsteConfig = { trackers: '', webhookUrl: '', turbo: true };

function verwijderBestandVeilig(bestandPad) {
    try {
        if (fs.existsSync(bestandPad)) {
            fs.unlinkSync(bestandPad);
        }
    } catch (e) {
        console.warn(`Kon bestand niet opruimen (${bestandPad}):`, e.message);
    }
}

app.post('/api/maak-batch', (req, res) => {
    const { taken, trackers, webhookUrl, turbo } = req.body || {};

    if (!Array.isArray(taken)) {
        return res.status(400).json({ success: false, error: "Ongeldige takenlijst." });
    }

    laatsteConfig = {
        trackers: typeof trackers === 'string' ? trackers : '',
        webhookUrl: typeof webhookUrl === 'string' ? webhookUrl.trim() : '',
        turbo: Boolean(turbo)
    };

    stopAangevraagd = false;

    taken.forEach(nieuweTaak => {
        const veiligPad = veiligPadBinnenData(nieuweTaak.pad);
        if (!veiligPad || !nieuweTaak.naam) return;

        const isTorrent = veiligPad.toLowerCase().endsWith('.torrent');
        const bestaand = alleTaken.find(
            t => t.id === nieuweTaak.id || (t.pad === veiligPad && (t.status === 'wachtend' || t.status === 'bezig'))
        );

        if (!bestaand) {
            alleTaken.push({
                id: nieuweTaak.id,
                pad: veiligPad,
                naam: path.basename(nieuweTaak.naam),
                actie: isTorrent ? 'update' : 'create',
                status: 'wachtend'
            });
        }
    });

    res.json({ success: true });

    if (!werkDraadDraait) {
        startAchtergrondWerk();
    }
});

app.post('/api/stop', (req, res) => {
    stopAangevraagd = true;
    alleTaken = alleTaken.filter(t => t.status === 'bezig');

    res.json({
        success: true,
        stopping: werkDraadDraait,
        taken: alleTaken
    });
});

app.get('/api/status', (req, res) => {
    res.json({
        taken: alleTaken,
        isBezig: werkDraadDraait,
        stopAangevraagd
    });
});

app.post('/api/wis-voltooid', (req, res) => {
    alleTaken = alleTaken.filter(t => t.status === 'wachtend' || t.status === 'bezig');
    res.json({ success: true });
});

async function startAchtergrondWerk() {
    if (werkDraadDraait) return;
    werkDraadDraait = true;

    let afgerondInDezeRun = 0;

    try {
        if (!fs.existsSync(STORAGE_DIR)) {
            fs.mkdirSync(STORAGE_DIR, { recursive: true });
        }

        const { trackers, webhookUrl, turbo } = laatsteConfig;
        const trackerList = trackers
            .split(/\r?\n/)
            .map(t => t.trim())
            .filter(t => t !== '');

        async function verwerk() {
            while (!stopAangevraagd) {
                const taak = alleTaken.find(t => t.status === 'wachtend');
                if (!taak) break;

                taak.status = 'bezig';
                const isTorrentUpdate = taak.pad.toLowerCase().endsWith('.torrent');
                const opslagPad = path.join(STORAGE_DIR, taak.naam + '.torrent');

                try {
                    if (isTorrentUpdate) {
                        updateTorrentTrackersInPlace(taak.pad, trackerList);
                    } else {
                        await new Promise((resolve, reject) => {
                            const opties = { name: taak.naam };
                            if (trackerList.length > 0) {
                                opties.announceList = trackerList.map(t => [t]);
                            }

                            createTorrent(taak.pad, opties, (err, torrent) => {
                                if (err) return reject(err);
                                fs.writeFile(opslagPad, torrent, (writeErr) => {
                                    if (writeErr) return reject(writeErr);
                                    resolve();
                                });
                            });
                        });
                    }

                    if (stopAangevraagd) {
                        alleTaken = alleTaken.filter(t => t.id !== taak.id);
                    } else {
                        taak.status = 'klaar';
                        afgerondInDezeRun++;
                    }
                } catch (e) {
                    console.error(`Fout bij ${taak.naam}:`, e);
                    if (!isTorrentUpdate) verwijderBestandVeilig(opslagPad);
                    if (stopAangevraagd) {
                        alleTaken = alleTaken.filter(t => t.id !== taak.id);
                    } else {
                        taak.status = 'fout';
                    }
                }
            }
        }

        const aantalWachtend = alleTaken.filter(t => t.status === 'wachtend').length;
        const maxTegelijk = (turbo && aantalWachtend > 50) ? 5 : 1;
        const werknemers = [];
        for (let i = 0; i < maxTegelijk; i++) {
            werknemers.push(verwerk());
        }

        await Promise.all(werknemers);

        if (!stopAangevraagd && webhookUrl && afgerondInDezeRun > 0) {
            try {
                await fetch(webhookUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        content: `🎉 **Torrent Maker Pro:** Succesvol ${afgerondInDezeRun} torrent(s) verwerkt/bijgewerkt!`
                    })
                });
            } catch (e) {
                console.warn('Discord webhook versturen mislukt:', e.message);
            }
        }
    } finally {
        werkDraadDraait = false;
        if (stopAangevraagd) {
            alleTaken = [];
            stopAangevraagd = false;
        } else if (alleTaken.some(t => t.status === 'wachtend')) {
            startAchtergrondWerk();
        }
    }
}

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Torrent-Maker-Pro WebUI draait succesvol op http://0.0.0.0:${PORT}`);
});