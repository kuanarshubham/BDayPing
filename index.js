import 'dotenv/config';
import crypto from 'crypto';
import { createRequire } from 'module';
import express from 'express';
import {
    makeWASocket,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    normalizeMessageContent
} from '@whiskeysockets/baileys';
import { useMongoDBAuthState } from './mongoAuth.js';
import { MongoClient } from 'mongodb';
import cron from 'node-cron';
import qrcode from 'qrcode-terminal';

const require = createRequire(import.meta.url);
const QRCode = require('qrcode-terminal/vendor/QRCode');
const QRErrorCorrectLevel = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel');

function qrToSvg(text) {
    const qr = new QRCode(-1, QRErrorCorrectLevel.L);
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    const margin = 4;
    const size = count + margin * 2;
    let rects = '';
    for (let r = 0; r < count; r++) {
        for (let c = 0; c < count; c++) {
            if (qr.isDark(r, c)) {
                rects += `<rect x="${c + margin}" y="${r + margin}" width="1" height="1"/>`;
            }
        }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="320" height="320" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/><g fill="#000000">${rects}</g></svg>`;
}

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI;
const OWNER_JID = process.env.OWNER_JID;
const TZ = process.env.TZ || 'Asia/Kolkata';
const QR_SECRET = process.env.QR_SECRET;

const SESSION_SALT = crypto.randomBytes(32).toString('hex');

function safeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function getAuthToken() {
    return crypto.createHmac('sha256', SESSION_SALT).update(QR_SECRET).digest('hex');
}

function isQrAuthorized(req) {
    if (!QR_SECRET) return false;
    const cookieHeader = req.headers.cookie || '';
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        if (part.slice(0, idx).trim() === 'qr_auth') {
            return safeEqual(part.slice(idx + 1).trim(), getAuthToken());
        }
    }
    return false;
}

function renderPasswordForm(errorMsg = '') {
    const errHtml = errorMsg ? `<p style="color:#c62828;margin:0 0 12px">${errorMsg}</p>` : '';
    return `<!doctype html><html><body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f5f5f5"><form method="POST" action="/qr" style="background:#fff;padding:24px;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,0.1);display:flex;flex-direction:column;gap:12px;min-width:260px"><h2 style="margin:0">BDayPing QR Login</h2>${errHtml}<input type="password" name="password" placeholder="Enter password" required autofocus style="padding:10px;border:1px solid #ccc;border-radius:6px;font-size:14px"><button type="submit" style="padding:10px;border:none;border-radius:6px;background:#111;color:#fff;font-size:14px;cursor:pointer">Unlock</button></form></body></html>`;
}

if (!MONGO_URI || !OWNER_JID) {
    console.error("Missing required environment variables: MONGO_URI, OWNER_JID");
    process.exit(1);
}

// Prevent Baileys from crashing the app on unhandled connection errors
process.on('uncaughtException', (err) => {
    console.error('Caught exception: ', err);
});
process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

let waStatus = 'connecting';
let currentSock = null;
let latestQr = null;
let resetWhatsAppSession = null;

// Initialize Express server
const app = express();
app.use(express.urlencoded({ extended: false }));

app.get('/ping', (req, res) => {
    res.status(200).send(`Bot is awake! WhatsApp: ${waStatus}`);
});

app.get('/qr', (req, res) => {
    if (!QR_SECRET) {
        return res.status(404).send('Not found');
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (!isQrAuthorized(req)) {
        return res.status(200).send(renderPasswordForm());
    }
    if (waStatus === 'connected') {
        return res.status(200).send('<!doctype html><html><body style="font-family:sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;height:100vh;margin:0;background:#f5f5f5"><h2>✅ Connected to WhatsApp!</h2><form method="POST" action="/qr/reset"><button type="submit" style="padding:10px 16px;border:none;border-radius:6px;background:#c62828;color:#fff;font-size:14px;cursor:pointer">Reset &amp; Re-link Session</button></form></body></html>');
    }
    if (!latestQr) {
        return res.status(200).send(`<!doctype html><html><head><meta http-equiv="refresh" content="3"></head><body style="font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0"><h2>⏳ Waiting for QR code... (${waStatus})</h2></body></html>`);
    }
    const svg = qrToSvg(latestQr);
    return res.status(200).send(`<!doctype html><html><head><meta http-equiv="refresh" content="10"></head><body style="font-family:sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0;background:#f5f5f5"><h2>Scan with WhatsApp</h2><p>Linked Devices &rarr; Link a Device</p><div style="padding:16px;background:#fff;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,0.1)">${svg}</div></body></html>`);
});

app.post('/qr', (req, res) => {
    if (!QR_SECRET) {
        return res.status(404).send('Not found');
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    const submitted = req.body?.password || '';
    if (!safeEqual(submitted, QR_SECRET)) {
        return res.status(401).send(renderPasswordForm('❌ Incorrect password'));
    }
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const secureFlag = isHttps ? '; Secure' : '';
    res.setHeader('Set-Cookie', `qr_auth=${getAuthToken()}; HttpOnly; SameSite=Strict; Path=/qr; Max-Age=600${secureFlag}`);
    return res.redirect(303, '/qr');
});

app.post('/qr/reset', async (req, res) => {
    if (!QR_SECRET) {
        return res.status(404).send('Not found');
    }
    if (!isQrAuthorized(req)) {
        return res.status(401).send(renderPasswordForm('❌ Please unlock first'));
    }
    if (resetWhatsAppSession) {
        await resetWhatsAppSession();
    }
    return res.redirect(303, '/qr');
});
app.listen(PORT, () => {
    console.log(`Keep-alive server listening on port ${PORT}`);
});

// Setup MongoDB and Baileys
async function startBot() {
    const mongoClient = new MongoClient(MONGO_URI);
    await mongoClient.connect();
    console.log("Connected to MongoDB");

    const db = mongoClient.db();
    const birthdaysCollection = db.collection('birthdays');
    const authCollection = db.collection('auth_sessions_v3');

    // Create an index on the 'date' field to make searches O(log N) instead of O(N)
    await birthdaysCollection.createIndex({ date: 1 });

    let reconnectTimer = null;
    let activeSock = null;

    function scheduleReconnect(delayMs) {
        if (reconnectTimer) return;
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connectToWhatsApp().catch(err => {
                console.error('Reconnect attempt failed:', err);
                scheduleReconnect(5000);
            });
        }, delayMs);
    }

    resetWhatsAppSession = async () => {
        console.log('Manual session reset requested via /qr/reset. Clearing auth state...');
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        const oldSock = activeSock;
        activeSock = null;
        currentSock = null;
        latestQr = null;
        waStatus = 'logged_out';
        try {
            oldSock?.end?.(new Error('Manual session reset'));
        } catch (err) {
            console.error('Error closing old socket during reset:', err);
        }
        await authCollection.deleteMany({});
        scheduleReconnect(2000);
    };

    async function connectToWhatsApp() {
        waStatus = 'connecting';
        const { state, saveCreds } = await useMongoDBAuthState(authCollection);
        const { version, isLatest } = await fetchLatestBaileysVersion();
        console.log(`Using WhatsApp Web v${version.join('.')} (isLatest: ${isLatest})`);

        const sock = makeWASocket({
            version,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys)
            },
            fireInitQueries: false,
            printQRInTerminal: false
        });
        activeSock = sock;

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            if (sock !== activeSock) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                waStatus = 'awaiting_qr';
                latestQr = qr;
                qrcode.generate(qr, { small: true });
                console.log("Scan the QR code above or open /qr in your browser to authenticate.");
            }

            if (connection === 'close') {
                currentSock = null;
                latestQr = null;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const isLoggedOut = statusCode === DisconnectReason.loggedOut;

                console.log('Connection closed due to', lastDisconnect?.error, 'statusCode:', statusCode);

                if (isLoggedOut) {
                    waStatus = 'logged_out';
                    console.log('WhatsApp session logged out (401). Clearing saved auth state and requesting a new QR code...');
                    try {
                        await authCollection.deleteMany({});
                    } catch (err) {
                        console.error('Failed to clear auth collection:', err);
                    }
                    scheduleReconnect(3000);
                } else if (statusCode === DisconnectReason.connectionReplaced) {
                    waStatus = 'disconnected';
                    console.warn('Connection replaced (440) - another instance may be using this session. Retrying in 15s...');
                    scheduleReconnect(15000);
                } else {
                    waStatus = 'disconnected';
                    console.log('Reconnecting to WhatsApp in 3s...');
                    scheduleReconnect(3000);
                }
            } else if (connection === 'open') {
                waStatus = 'connected';
                latestQr = null;
                currentSock = sock;
                console.log('Connected to WhatsApp');
            }
        });

        sock.ev.on('messages.upsert', async (m) => {
            if (sock !== activeSock) return;
            try {
                for (const msg of m.messages) {
                    if (!msg?.key?.fromMe) continue;

                    const content = normalizeMessageContent(msg.message);
                    const text = (
                        content?.conversation ||
                        content?.extendedTextMessage?.text ||
                        ''
                    ).trim();

                    console.log('[WA msg]', {
                        type: m.type,
                        remoteJid: msg.key.remoteJid,
                        id: msg.key.id,
                        stubType: msg.messageStubType,
                        hasMessage: Boolean(msg.message),
                        textPreview: text ? text.slice(0, 30) : null
                    });

                    if (m.type !== 'notify' || !text) continue;

                    // !ping command for testing
                    if (text === '!ping') {
                        await sock.sendMessage(msg.key.remoteJid, { text: `🏓 Pong! Bot is awake.` });
                    }

                    // !getid command to find group ID
                    if (text === '!getid') {
                        await sock.sendMessage(msg.key.remoteJid, { text: `This chat's ID is: ${msg.key.remoteJid}` });
                    }

                    // !doc command to show all available commands
                    if (text === '!doc') {
                        const docText = `🤖 *BDayPing Bot Commands* 🤖\n\n` +
                                        `*!add [Name] [DD-MM]* - Add a birthday (e.g., !add Aman-Kumar-Rai 19-09)\n` +
                                        `*!list* - View all saved birthdays\n` +
                                        `*!ping* - Check if the bot is running\n` +
                                        `*!getid* - Get the ID of the current chat/group\n` +
                                        `*!doc* - Show this help menu`;
                        await sock.sendMessage(msg.key.remoteJid, { text: docText });
                    }

                    // !add command: e.g., !add Aman-Kumar-Rai 19-09
                    if (text.startsWith('!add ')) {
                        const parts = text.split(/\s+/);
                        if (parts.length >= 3) {
                            const date = parts.pop();
                            const name = parts.slice(1).join(' ');

                            // Basic date validation DD-MM
                            const dateRegex = /^(0[1-9]|[12][0-9]|3[01])-(0[1-9]|1[0-2])$/;
                            if (dateRegex.test(date)) {
                                await birthdaysCollection.insertOne({ name, date });
                                await sock.sendMessage(msg.key.remoteJid, { text: `✅ Added ${name} on ${date}` });
                            } else {
                                await sock.sendMessage(msg.key.remoteJid, { text: `❌ Invalid date format. Use DD-MM (e.g., 19-09).` });
                            }
                        } else {
                            await sock.sendMessage(msg.key.remoteJid, { text: `❌ Invalid command format. Use: !add [Name] [DD-MM]` });
                        }
                    }

                    // !list command
                    if (text === '!list') {
                        const allBirthdays = await birthdaysCollection
                            .find({})
                            .collation({ locale: 'en', strength: 2 })
                            .sort({ name: 1 })
                            .toArray();
                        if (allBirthdays.length === 0) {
                            await sock.sendMessage(msg.key.remoteJid, { text: `No birthdays saved yet.` });
                        } else {
                            let replyText = `🎂 *Saved Birthdays* 🎂\n\n`;
                            allBirthdays.forEach(b => {
                                replyText += `- ${b.name}: ${b.date}\n`;
                            });
                            await sock.sendMessage(msg.key.remoteJid, { text: replyText });
                        }
                    }
                }
            } catch (err) {
                console.error('Error handling incoming message:', err);
            }
        });
    }

    // Cron Job - 10:00 PM Daily (registered once outside connectToWhatsApp)
    cron.schedule('0 22 * * *', async () => {
        try {
            console.log("Running cron job for tomorrow's birthdays...");

            if (!currentSock || waStatus !== 'connected') {
                console.warn(`Skipping birthday reminder: WhatsApp is not connected (status: ${waStatus}).`);
                return;
            }

            // Calculate tomorrow's date based on cron timezone
            const tomorrow = new Date(new Date().toLocaleString("en-US", { timeZone: TZ }));
            tomorrow.setDate(tomorrow.getDate() + 1);

            const dd = String(tomorrow.getDate()).padStart(2, '0');
            const mm = String(tomorrow.getMonth() + 1).padStart(2, '0');
            const tomorrowStr = `${dd}-${mm}`;

            const matches = await birthdaysCollection.find({ date: tomorrowStr }).toArray();

            if (matches.length > 0) {
                const names = matches.map(m => m.name);
                const namesStr = names.length === 1 ? names[0] : (names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]);
                const reminderText = `🎉 Reminder: It's ${namesStr}'s birthday tomorrow!`;

                await currentSock.sendMessage(OWNER_JID, { text: reminderText });
                console.log(`Sent reminder for: ${namesStr}`);
            } else {
                await currentSock.sendMessage(OWNER_JID, { text: `Today is no one Bday` });
                console.log(`No birthdays for tomorrow (${tomorrowStr}). Sent daily check-in message.`);
            }
        } catch (err) {
            console.error("Error running birthday reminder cron job:", err);
        }
    }, {
        scheduled: true,
        timezone: TZ
    });

    await connectToWhatsApp();
}

startBot().catch(err => {
    console.error("Failed to start bot:", err);
});
