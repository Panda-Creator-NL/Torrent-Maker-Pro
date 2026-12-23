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

// 1. Zorg dat de browser index.html en logo laadt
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

// 2. API: Instellingen ophalen
app.get('/api/settings', (req, res) => {
    res.json({ webhook: process.env.DISCORD_WEBHOOK || '' });
});

// 3. API: De Unraid Server-Verkenner
app.post('/api/verkenner', (req, res) => {
    const doelMap = veiligPadBinnenData(req.body.pad) || BASE_DATA_DIR;

    try {
        const items = fs.readdirSync(doelMap, { withFileTypes: true });
        const bestandenLijst = items.map(item => ({
            naam: item.name,
            isMap: item.isDirectory(),
            pad: path.join(doelMap, item.name)
        }));
        bestandenLijst.sort((a, b) => b.isMap - a.isMap || a.naam.localeCompare(b.naam));
        res.json({ success: true, huidigeMap: doelMap, bestanden: bestandenLijst });
    } catch (fout) {
        res.json({ success: false, error: "Kan map niet openen." });
    }
});

// --- LIVE-SYNC TAAK MANAGER ---

let alleTaken = [];
let werkDraadDraait = false;
let stopAangevraagd = false;
let laatsteConfig = { trackers: '', webhookUrl: '', turbo: true };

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

        const bestaand = alleTaken.find(
            t => t.id === nieuweTaak.id || (t.pad === veiligPad && (t.status === 'wachtend' || t.status === 'bezig' || t.status === 'gestopt'))
        );

        if (bestaand) {
            if (bestaand.status === 'gestopt') {
                bestaand.status = 'wachtend';
            }
        } else {
            alleTaken.push({
                id: nieuweTaak.id,
                pad: veiligPad,
                naam: path.basename(nieuweTaak.naam),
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
    res.json({ success: true, stopping: werkDraadDraait });
});

app.post('/api/hervat', (req, res) => {
    const { trackers, webhookUrl, turbo } = req.body || {};

    if (typeof trackers === 'string' || typeof webhookUrl === 'string' || typeof turbo !== 'undefined') {
        laatsteConfig = {
            trackers: typeof trackers === 'string' ? trackers : laatsteConfig.trackers,
            webhookUrl: typeof webhookUrl === 'string' ? webhookUrl.trim() : laatsteConfig.webhookUrl,
            turbo: typeof turbo !== 'undefined' ? Boolean(turbo) : laatsteConfig.turbo
        };
    }

    stopAangevraagd = false;
    alleTaken.forEach(t => {
        if (t.status === 'gestopt') t.status = 'wachtend';
    });

    res.json({ success: true });

    if (!werkDraadDraait && alleTaken.some(t => t.status === 'wachtend')) {
        startAchtergrondWerk();
    }
});

app.get('/api/status', (req, res) => {
    res.json({
        taken: alleTaken,
        isBezig: werkDraadDraait,
        stopAangevraagd
    });
});

app.post('/api/wis-voltooid', (req, res) => {
    alleTaken = alleTaken.filter(t => t.status === 'wachtend' || t.status === 'bezig' || t.status === 'gestopt');
    res.json({ success: true });
});

function verwijderBestandVeilig(bestandPad) {
    try {
        if (fs.existsSync(bestandPad)) {
            fs.unlinkSync(bestandPad);
        }
    } catch (e) {
        console.warn(`Kon gedeeltelijk bestand niet opruimen (${bestandPad}):`, e.message);
    }
}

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
                const opslagPad = path.join(STORAGE_DIR, taak.naam + '.torrent');

                try {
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
                    taak.status = 'klaar';
                    afgerondInDezeRun++;
                } catch (e) {
                    console.error(`Fout bij ${taak.naam}:`, e);
                    verwijderBestandVeilig(opslagPad);
                    taak.status = 'fout';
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

        if (webhookUrl && afgerondInDezeRun > 0) {
            try {
                await fetch(webhookUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        content: `🎉 **Torrent Maker Pro:** Succesvol ${afgerondInDezeRun} torrent(s) op de achtergrond gegenereerd!`
                    })
                });
            } catch (e) {
                console.warn('Discord webhook versturen mislukt:', e.message);
            }
        }
    } finally {
        werkDraadDraait = false;
        if (stopAangevraagd) {
            alleTaken.forEach(t => {
                if (t.status === 'wachtend') t.status = 'gestopt';
            });
            stopAangevraagd = false;
        } else if (alleTaken.some(t => t.status === 'wachtend')) {
            startAchtergrondWerk();
        }
    }
}

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Torrent-Maker-Pro WebUI draait succesvol op http://0.0.0.0:${PORT}`);
});