// server.js - Car API Server Production
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { trackPlate } = require('./plate-tracker');
const { trackColor } = require('./plate-tracker');
const app = express();
const PORT = process.env.PORT || 3000;

// ---------- טעינת מאגר PHEV ----------
let getCombinedPHEVPower = (m, mod, hp, cc) => hp;
let hasPhevData = false;
try {
    const phevModule = require('./phevData');
    if (phevModule && typeof phevModule.getCombinedPHEVPower === 'function') {
        getCombinedPHEVPower = phevModule.getCombinedPHEVPower;
        hasPhevData = true;
    }
} catch (e) {
    console.log('[PHEV DATA] לא נטען:', e.message);
}

// ---------- טעינת מאגר HEV / MHEV ----------
let getCombinedHEVPower = (m, mod, hp, cc, fuel) => hp;
let hasHevData = false;
try {
    const hevModule = require('./hevData');
    if (hevModule && typeof hevModule.getCombinedHEVPower === 'function') {
        getCombinedHEVPower = hevModule.getCombinedHEVPower;
        hasHevData = true;
    }
} catch (e) {
    console.log('[HEV DATA] לא נטען:', e.message);
}

app.use(cors());
app.use(express.json());

const CAR_REGISTRY_ID = "053cea08-09bc-40ec-8f7a-156f0677aff3";
const MODELS_ID = "142afde2-6228-49f9-8a29-9b6c3a0cbe40";
const HISTORY_ID = "56063a99-8a3e-4ff4-912e-5966c0279bad";
const OWNERSHIP_ID = "bb2355dc-9ec7-4f06-9c3f-3344672171da";
const DISABLED_ID = "c8b9f9c8-4612-4068-934f-d4acd2e3c06e";
const IMPORTER_PRICE_ID = "39f455bf-6db0-4926-859d-017f34eacbcb";

// ---------- מנוע טבלת צייד הרכבים (Firebase) ----------
const FIREBASE_DB_URL = "https://carhunterleaderboard-default-rtdb.europe-west1.firebasedatabase.app";

async function getCloudLeaderboard() {
    try {
        const response = await fetch(`${FIREBASE_DB_URL}/leaderboard.json`);
        const data = await response.json();
        return data || {};
    } catch (e) {
        return {};
    }
}

async function saveCloudLeaderboard(leaderboardData) {
    try {
        await fetch(`${FIREBASE_DB_URL}/leaderboard.json`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(leaderboardData)
        });
    } catch (e) {}
}


// ---- כללי כינוי: לכל טלפון מזהה קבוע; כינוי שייך למזהה הזה ----
// רשומה: { count, owner (האש של המזהה, או null לנתונים ישנים), seen (מועד פעילות אחרון) }
const HUNTER_EXPIRE_MS = 30 * 86400000; // שם שלא היה לו סימן חיים 30 יום משתחרר
const HUNTER_NAME_RE = /^[\w֐-׿_-]{2,20}$/;

function hashDevice(id) { return require('crypto').createHash('sha256').update(String(id)).digest('hex'); }

// מחזיר null כשהקריאה נכשלה, כדי שלא נכתוב רשימה ריקה במקום הרשימה האמיתית
async function readHunterBoard() {
    try {
        const r = await fetch(`${FIREBASE_DB_URL}/leaderboard.json`);
        if (!r.ok) return null;
        const data = await r.json();
        return data || {};
    } catch (e) { return null; }
}

function normEntry(name, v) {
    if (typeof v === 'number') return { name, count: v, owner: null, seen: 0 };
    if (v && typeof v === 'object') return { name, count: Number(v.count) || 0, owner: v.owner || null, seen: Number(v.seen) || 0 };
    return null;
}

// שם של משתמש שלא היה פעיל 30 יום נחשב פנוי. שמות ישנים בלי בעלים נשארים גלויים, וכל אחד יכול לתפוס אותם
function isExpired(e) { return !!(e && e.owner && Date.now() - e.seen > HUNTER_EXPIRE_MS); }

app.get('/api/hunter/leaderboard', async (req, res) => {
    const board = await readHunterBoard();
    if (board === null) return res.status(503).json({ success: false, leaderboard: [] });
    const list = Object.entries(board)
        .map(([name, v]) => normEntry(name, v))
        .filter(e => e && !isExpired(e))
        .map(e => ({ name: e.name, count: e.count }))
        .sort((a, b) => b.count - a.count);
    res.json({ success: true, leaderboard: list });
});

// נקרא בפתיחת האפליקציה, בכל חיפוש ובשמירת כינוי. מוסיף/מעדכן רק את השורה של המשתמש
app.post('/api/hunter/update', async (req, res) => {
    const { nickname, count, oldNickname, deviceId } = req.body || {};
    const nick = String(nickname || '').trim();
    const dev = String(deviceId || '');
    if (!HUNTER_NAME_RE.test(nick)) return res.status(400).json({ success: false, message: 'כינוי לא תקין' });
    if (dev.length < 16 || dev.length > 100) return res.status(400).json({ success: false, message: 'מזהה מכשיר לא תקין' });
    const owner = hashDevice(dev);

    const board = await readHunterBoard();
    if (board === null) return res.status(503).json({ success: false, message: 'השרת לא זמין, נסה שוב' });

    const cur = normEntry(nick, board[nick]);
    if (cur && cur.owner && cur.owner !== owner && !isExpired(cur)) {
        return res.status(409).json({ success: false, message: 'הכינוי תפוס' });
    }

    const entry = { count: Math.max(0, Math.floor(Number(count) || 0)), owner, seen: Date.now() };
    const r = await rdbFetch(`leaderboard/${nick}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entry) });
    if (!r.ok) return res.status(500).json({ success: false, message: 'שגיאה בשמירה' });

    // שינוי כינוי: מוחקים רק את הכינוי הישן של אותו מכשיר
    const old = String(oldNickname || '').trim();
    if (old && old !== nick && HUNTER_NAME_RE.test(old)) {
        const oe = normEntry(old, board[old]);
        if (oe && oe.owner === owner) await rdbFetch(`leaderboard/${old}`, { method: 'DELETE' });
    }
    res.json({ success: true });
});


let accelTable = [];
const ACCEL_FILES = [
    "acceleration.json", "acceleration2.json", "acceleration3.json", "acceleration4.json",
    "acceleration5.json", "acceleration6.json", "acceleration7.json", "acceleration8.json",
    "acceleration9.json", "acceleration10.json", "acceleration11.json", "acceleration12.json",
    "acceleration13.json", "acceleration14.json", "acceleration15.json", "acceleration16.json",
    "acceleration17.json", "acceleration18.json", "acceleration19.json", "acceleration20.json",
    "acceleration21.json", "acceleration22.json", "acceleration23.json", "acceleration24.json",
    "acceleration25.json", "acceleration26.json", "acceleration27.json", "acceleration28.json",
    "acceleration29.json", "acceleration30.json", "acceleration31.json"
];

ACCEL_FILES.forEach(fileName => {
    try {
        const filePath = path.join(__dirname, fileName);
        if (fs.existsSync(filePath)) {
            const raw = fs.readFileSync(filePath, "utf8");
            const data = JSON.parse(raw);
            if (Array.isArray(data)) accelTable = accelTable.concat(data);
        }
    } catch (e) {}
});

const HE_MAKE_ALIASES = {
    "אבארט": "Abarth", "קופרה": "Cupra", "אאודי": "Audi", "אודי": "Audi",
    "אופל": "Opel", "אינפיניטי": "Infiniti", "ניסאן": "Nissan", "איווייס": "Aiways",
    "אורה": "ORA", "אוואטר": "AVATR", "אומודה": "OMODA", "איסוזו": "Isuzu",
    "אל אי וי סי": "LEVC", "אלפא רומיאו": "Alfa Romeo", "מ.ג": "MG", "אם ג'י": "MG",
    "אסטון מרטין": "Aston Martin", "אקספנג": "XPENG", "ב.מ.וו": "BMW", "בי ווי די": "BYD",
    "ביואיק": "Buick", "בנטלי": "Bentley", "ג'אקו": "JAECOO", "גאקו": "JAECOO",
    "ג'י.איי.סי": "GAC", "ג'י.אם.סי": "GMC", "ג'יפ": "Jeep", "יונדאי": "Hyundai",
    "ג'נסיס": "Genesis", "ג'ילי": "Geely", "דאצ'יה": "Dacia", "דודג'": "Dodge",
    "דונגפנג": "Dongfeng", "די אס": "DS", "דייהטסו": "Daihatsu", "דיפאל": "Deepal",
    "הונצי": "Hongqi", "הונדה": "Honda", "וויה": "Voyah", "וולבו": "Volvo",
    "וואי": "WEY", "זיקר": "Zeekr", "טויוטה": "Toyota", "טסלה": "Tesla",
    "יגואר": "Jaguar", "יודו": "Yudo", "לינק אנד קו": "Lynk & Co", "ליפמוטור": "Leapmotor",
    "למבורגיני": "Lamborghini", "לנד רובר": "Land Rover", "לקסוס": "Lexus",
    "מאזדה": "Mazda", "מיני": "Mini", "מזארטי": "Maserati", "מרצדס": "Mercedes-Benz",
    "מקלארן": "McLaren", "מיצובישי": "Mitsubishi", "מקסוס": "Maxus", "ניאו": "NIO",
    "סאאב": "Saab", "סיאט": "Seat", "סובארו": "Subaru", "סוזוקי": "Suzuki",
    "סמארט": "Smart", "סיטרואן": "Citroen", "סקודה": "Skoda", "סקייוול": "Skywell",
    "פולסטאר": "Polestar", "סרס": "Seres", "פוטון": "Foton", "פולקסווגן": "Volkswagen",
    "פורד": "Ford", "פורשה": "Porsche", "פורתינג": "Forthing", "פיאט": "Fiat",
    "פיג'ו": "Peugeot", "פרארי": "Ferrari", "צ'רי": "Chery", "קאדילאק": "Cadillac",
    "קיה": "Kia", "קיי גי מוביליט": "KGM", "קרייזלר": "Chrysler", "רולס רוייס": "Rolls-Royce",
    "שברולט": "Chevrolet", "רנו": "Renault"
};

function norm(s) {
    return String(s || "").toLowerCase().replace(/[^a-z0-9א-ת]/g, "");
}

function lookupAccel(makeTexts, modelTexts, year, hp, cc) {
    const makes = makeTexts.map(norm).filter(Boolean);
    const models = modelTexts.map(norm).filter(Boolean);
    const y = Number(year);

    for (const r of accelTable) {
        const rMake = norm(r.make);
        const rModel = norm(r.model);
        if (!makes.some(m => m.includes(rMake))) continue;
        if (!models.some(m => m.includes(rModel))) continue;
        if (!Number.isNaN(y) && r.yearStart != null) {
            if (y < r.yearStart) continue;
            if (r.yearEnd != null && y > r.yearEnd) continue;
        }
        if (hp != null && r.hp != null && Math.abs(r.hp - hp) > 2) continue;
        if (cc != null && r.cc != null && Math.abs(r.cc - cc) > 30) continue;
        return { seconds: r.seconds, source: r.source || "נתון יצרן" };
    }
    return null;
}

app.use((req, res, next) => {
    if (req.url !== '/') {
        console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
    }
    next();
});

// מטמון לתשובות המאגר: אותו רכב לא נשאל שוב מהמאגר במשך 10 דקות.
// זה מפחית מאוד את מספר הבקשות, כי מאגר משרד התחבורה מגביל קצב.
const dsCache = new Map();
const DS_CACHE_TTL_MS = 10 * 60 * 1000;

// ---------- מאגרים מקומיים במחשב (שרת lookup, נתיב /datasets) ----------
// מזהה מאגר של data.gov.il -> שם הטבלה במחשב
const LOCAL_TABLE = {
    "053cea08-09bc-40ec-8f7a-156f0677aff3": "registry_full",
    "56063a99-8a3e-4ff4-912e-5966c0279bad": "km_history",
    "bb2355dc-9ec7-4f06-9c3f-3344672171da": "ownership",
    "c8b9f9c8-4612-4068-934f-d4acd2e3c06e": "disabled",
    "851ecab1-0622-4dbe-a6c7-f950cf82abf9": "cancelled",
    "36bf1404-0be4-49d2-82dc-2f1ead4a8b93": "recalls",
    "03adc637-b6fe-402b-9937-7c3d3afc9140": "personal_import"
};
// כל הבקשות לאותו רכב בזמן קצר משתמשות באותה תשובה מהמחשב
const localCache = new Map();
const LOCAL_CACHE_MS = 5 * 60 * 1000;   // תשובה מוצלחת: 5 דקות
const LOCAL_FAIL_MS = 30 * 1000;        // מחשב לא זמין: לא מנסים שוב 30 שניות
const LOCAL_TIMEOUT_MS = 3000;

async function fetchLocalDatasets(plate) {
    const base = process.env.LOOKUP_URL, key = process.env.LOOKUP_KEY;
    if (!base || !key) return null;
    const hit = localCache.get(plate);
    if (hit && Date.now() - hit.at < hit.ttl) return hit.data;
    let data = null;
    try {
        const r = await fetch(`${base}/datasets?plate=${encodeURIComponent(plate)}`,
            { headers: { 'X-Key': key }, signal: AbortSignal.timeout(LOCAL_TIMEOUT_MS) });
        if (r.ok) {
            const j = await r.json();
            data = j.found ? (j.tables || {}) : {};
        }
    } catch (e) { data = null; }
    localCache.set(plate, { at: Date.now(), ttl: data === null ? LOCAL_FAIL_MS : LOCAL_CACHE_MS, data });
    return data;
}

// מחזיר את השורות מהמחשב, או null אם אין מה לקחת משם (אז שואלים את מאגר הממשלה)
async function fetchLocalTable(table, plate) {
    const tables = await fetchLocalDatasets(plate);
    if (!tables || !tables[table] || !tables[table].length) return null;
    return tables[table];
}

// חיפוש לפי כמה שדות בטבלה אחת במחשב (מאגר דגמים, מחירון יבואן). מחזיר null אם המחשב לא זמין
async function fetchLocalQuery(table, filters) {
    const base = process.env.LOOKUP_URL, key = process.env.LOOKUP_KEY;
    if (!base || !key) return null;
    const clean = {};
    for (const [k, v] of Object.entries(filters)) {
        if (v === undefined || v === null || String(v) === '') return null;
        clean[k] = String(v);
    }
    const cacheKey = table + '|' + JSON.stringify(clean);
    const hit = localCache.get(cacheKey);
    if (hit && Date.now() - hit.at < hit.ttl) return hit.data;
    let data = null;
    try {
        const qs = new URLSearchParams({ table, ...clean }).toString();
        const r = await fetch(`${base}/query?${qs}`,
            { headers: { 'X-Key': key }, signal: AbortSignal.timeout(LOCAL_TIMEOUT_MS) });
        if (r.ok) {
            const j = await r.json();
            data = j.found ? (j.rows || []) : [];
        }
    } catch (e) { data = null; }
    localCache.set(cacheKey, { at: Date.now(), ttl: data === null ? LOCAL_FAIL_MS : LOCAL_CACHE_MS, data });
    return data;
}

// חיפוש לפי מספר רכב בלבד. חיפושים אחרים (שלדה, דגם, מחירון) נשארים במאגר הממשלה
function plateFromFilters(f) {
    const v = f.mispar_rechev ?? f.MISPAR_RECHEV ?? f['MISPAR RECHEV'];
    if (v === undefined || v === null) return null;
    const digits = String(v).replace(/\D/g, '');
    return digits || null;
}

async function searchDatastore(resourceId, filters, limit = 100, q = "") {
    // קודם מנסים את המחשב. אם הוא לא זמין, או שאין בו את הרכב, שואלים את מאגר הממשלה כמו קודם
    const localTable = LOCAL_TABLE[resourceId];
    const localPlate = (!q && filters) ? plateFromFilters(filters) : null;
    if (localTable && localPlate) {
        const localRows = await fetchLocalTable(localTable, localPlate);
        if (localRows) return localRows.slice(0, limit);
    }

    const f = filters ? `&filters=${encodeURIComponent(JSON.stringify(filters))}` : "";
    const qq = q ? `&q=${encodeURIComponent(q)}` : "";
    const url = `https://data.gov.il/api/3/action/datastore_search?resource_id=${resourceId}${f}${qq}&limit=${limit}`;
    const cached = dsCache.get(url);
    if (cached && Date.now() - cached.at < DS_CACHE_TTL_MS) return cached.records;

    // כשמאגר העירוני מגביל קצב או מחזיר דף שגיאה (לא JSON) – מנסים שוב פעם אחת
    let data = null;
    for (let attempt = 0; attempt < 2 && !data; attempt++) {
        if (attempt > 0) await new Promise(r => setTimeout(r, 1500));
        const response = await fetch(url);
        const text = await response.text();
        try { data = JSON.parse(text); } catch (e) { data = null; }
    }
    if (!data) {
        throw new Error('DATASTORE_UNAVAILABLE');
    }
    if (!data.success) return [];
    const records = data.result?.records || [];
    dsCache.set(url, { at: Date.now(), records });
    return records;
}

function toText(value) {
    if (value == null) return null;
    const s = String(value).trim();
    if (s === "" || /^dnf$/i.test(s)) return null;
    return s;
}

function toNumber(value) {
    const s = toText(value);
    if (s === null) return null;
    const n = Number(s.replace(/,/g, ""));
    return Number.isNaN(n) ? null : n;
}

const ORIGIN_LABELS = {
    "": "פרטי", "החכר": "החכרה (ליסינג)", "השכרה": "השכרה",
    "יבוא אישי": "יבוא אישי", "יבוא אישי-משומש": "יבוא אישי משומש",
    "מדינת ישראל": "רכב ממשלתי", "ביס לנהיגה\"": "בית ספר לנהיגה", "משומש מיבואן": "משומש מיבואן"
};

function labelOwnership(raw) {
    const t = toText(raw);
    if (t === null) return "פרטי";
    return ORIGIN_LABELS[t] || t;
}

function testStatus(expiry) {
    if (!expiry) return null;
    const d = new Date(expiry);
    if (isNaN(d)) return null;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return d >= today;
}

const BODY_TYPE_MAP = {
    "MPV": "מיניוואן", "SUV": "פנאי / שטח", "HATCHBACK": "האצ'בק", "SEDAN": "סדאן",
    "ESTATE": "סטיישן", "STATION": "סטיישן", "COUPE": "קופה", "CABRIO": "קבריולה (גג פתוח)",
    "CABRIOLET": "קבריולה (גג פתוח)", "CONVERTIBLE": "קבריולה (גג פתוח)", "PICKUP": "טנדר",
    "VAN": "מסחרי / ואן", "MINIVAN": "מיניוואן", "CROSSOVER": "קרוסאובר"
};

function resolveBodyType(car, row) {
    const rawMerkav = toText(row?.merkav) || toText(car?.merkav);
    if (rawMerkav) {
        const clean = rawMerkav.trim();
        if (BODY_TYPE_MAP[clean]) return BODY_TYPE_MAP[clean];
        if (BODY_TYPE_MAP[clean.toUpperCase()]) return BODY_TYPE_MAP[clean.toUpperCase()];
        return clean;
    }
    return null;
}

async function checkDisabled(plate) {
    try {
        const cleanPlate = String(plate).replace(/\D/g, "");
        let records = await searchDatastore(DISABLED_ID, { "MISPAR RECHEV": cleanPlate }, 5);
        if (!records || records.length === 0) {
            records = await searchDatastore(DISABLED_ID, { "MISPAR RECHEV": Number(cleanPlate) }, 5);
        }
        if (records && records.length > 0) {
            const match = records[0];
            return { hasBadge: true, badgeType: match["SUG TAV"] || match["SUG_TAV"] || null };
        }
        return { hasBadge: false, badgeType: null };
    } catch (e) {
        return { hasBadge: false, badgeType: null };
    }
}

async function fetchCarRecord(plate) {
    const records = await searchDatastore(CAR_REGISTRY_ID, { mispar_rechev: Number(plate) }, 1);
    return records[0] || null;
}

async function fetchHistoryRecord(plate) {
    const records = await searchDatastore(HISTORY_ID, { mispar_rechev: Number(plate) }, 1);
    return records[0] || null;
}

async function fetchOwnershipRows(plate) {
    const rows = await searchDatastore(OWNERSHIP_ID, { mispar_rechev: Number(plate) }, 100);
    return rows
        .map(r => ({ date: toText(r.baalut_dt), type: labelOwnership(r.baalut) }))
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

async function fetchImporterPriceApi(car, row) {
    try {
        const tozeretCd = toNumber(car.tozeret_cd) ?? (row ? toNumber(row.tozeret_cd) : null);
        const degemCd = toNumber(car.degem_cd) ?? (row ? toNumber(row.degem_cd) : null);
        const year = toNumber(car.shnat_yitzur);

        if (tozeretCd == null || degemCd == null) {
            return { importerPrice: null, importerName: null, source: 'none' };
        }

        const impFilters = { tozeret_cd: tozeretCd, degem_cd: degemCd };
        let records = await fetchLocalQuery('importer_prices', impFilters);
        let source = 'pc';
        if (!records || !records.length) {
            records = await searchDatastore(IMPORTER_PRICE_ID, impFilters, 20);
            source = 'api';
        }

        if (records && records.length > 0) {
            const match = records.find(r => !year || Number(r.shnat_yitzur) === year) || records[0];
            return {
                importerPrice: toNumber(match.mehir) || null,
                importerName: toText(match.shem_yevuan) || null,
                source
            };
        }
    } catch (e) {
        console.error('[IMPORTER API ERROR]', e.message);
    }
    return { importerPrice: null, importerName: null, source: 'none' };
}

function buildHistory(h) {
    if (!h) return null;
    const changes = [];
    if (Number(h.shinui_mivne_ind) === 1) changes.push("שינוי במבנה הרכב");
    if (Number(h.shnui_zeva_ind) === 1) changes.push("שינוי צבע");
    if (Number(h.shinui_zmig_ind) === 1) changes.push("שינוי צמיגים");

    return {
        origin: labelOwnership(h.mkoriut_nm),
        firstRegistration: toText(h.rishum_rishon_dt),
        kmSinceTest: toNumber(h.kilometer_test_aharon),
        changes
    };
}

// תאריך רישום ראשון: תומך בפורמט ISO ובפורמט dd/mm/yyyy
function parseRegDate(s) {
    if (!s) return null;
    const iso = new Date(s);
    if (!isNaN(iso)) return iso;
    const m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/.exec(s);
    if (m) return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    return null;
}

// הודעה לרכב שנרשם לפני פחות מ-3 שנים ואין לו דיווח קילומטראז' מטסט
function kmNoteFor(history) {
    if (!history) return null;
    const first = parseRegDate(history.firstRegistration);
    if (!first) return null;
    const threeYearsAgo = new Date();
    threeYearsAgo.setFullYear(threeYearsAgo.getFullYear() - 3);
    const underThreeYears = first > threeYearsAgo;
    const noTestKm = !history.kmSinceTest; // null או 0
    if (underThreeYears && noTestKm) {
        return "ברכב חדש בישראל הטסט הראשון נערך רק אחרי 3 שנים, ולכן עד אז אין דיווח קילומטראז' ממאגר הטסטים.";
    }
    return null;
}

async function getModelRows(filters) {
    const local = await fetchLocalQuery('models', filters);
    if (local && local.length) return local.map(r => ({ ...r, _src: 'pc' }));
    try { return (await searchDatastore(MODELS_ID, filters, 100)).map(r => ({ ...r, _src: 'api' })); }
    catch (e) { return []; }
}

async function findModelRow(car) {
    const year = car.shnat_yitzur != null ? Number(car.shnat_yitzur) : null;
    const attempts = [];
    if (car.tozeret_cd != null && car.degem_cd != null && year) {
        attempts.push({ tozeret_cd: Number(car.tozeret_cd), degem_cd: Number(car.degem_cd), shnat_yitzur: year });
    }
    if (car.degem_nm && year) {
        attempts.push({ degem_nm: String(car.degem_nm), shnat_yitzur: year });
    }
    for (const filters of attempts) {
        const rows = await getModelRows(filters);
        if (rows.length === 0) continue;
        return rows.find(r => toNumber(r.koah_sus) != null && toNumber(r.CO2_WLTP) != null)
            || rows.find(r => toNumber(r.koah_sus) != null)
            || rows[0];
    }
    return null;
}

// ---------- קילומטראז' חי מהמחשב (שרת lookup דרך Tailscale Funnel) ----------
async function fetchLiveKm(plate) {
    const base = process.env.LOOKUP_URL, key = process.env.LOOKUP_KEY;
    if (!base || !key) return null;
    try {
        const r = await fetch(`${base}/lookup?plate=${encodeURIComponent(plate)}`,
            { headers: { 'X-Key': key }, signal: AbortSignal.timeout(8000) });
        if (!r.ok) { console.error('[LIVE KM] status', r.status); return null; }
        const j = await r.json();
        return j.found && j.km ? Number(j.km) : null;
    } catch (e) { console.error('[LIVE KM] error', e.name, e.message); return null; }
}

async function fetchLiveHistory(plate) {
    const base = process.env.LOOKUP_URL, key = process.env.LOOKUP_KEY;
    if (!base || !key) return null;
    try {
        const r = await fetch(`${base}/history?plate=${encodeURIComponent(plate)}`,
            { headers: { 'X-Key': key }, signal: AbortSignal.timeout(8000) });
        if (!r.ok) return null;
        const j = await r.json();
        return j.found ? j.changes : [];
    } catch (e) { return null; }
}

app.get('/', (req, res) => {
    res.status(200).send('Car API is running successfully!');
});

app.get('/api/car/inspect', async (req, res) => {
    try {
        const [carRows, modelRows] = await Promise.all([
            searchDatastore(CAR_REGISTRY_ID, null, 1),
            searchDatastore(MODELS_ID, null, 1)
        ]);
        res.json({
            success: true,
            carFields: Object.keys(carRows[0] || {}),
            modelFields: Object.keys(modelRows[0] || {})
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// רכב שאינו במאגר הרישום הפעיל אבל נמצא במאגר הביטולים הסופיים: מציגים את אותו עמוד, עם סימון "ירד מהכביש"
async function fetchCancelledRecord(plate) {
    try {
        const records = await searchDatastore(CANCELLED_RESOURCE_ID, { mispar_rechev: Number(plate) }, 1);
        return records[0] || null;
    } catch (e) { return null; }
}

function buildRemovedCarData(plate, rec) {
    const date = findCancelDate(rec);
    return {
        plate,
        manufacturer: toText(rec.tozeret_nm) || 'לא ידוע',
        model: toText(rec.kinuy_mishari) || toText(rec.degem_nm) || 'לא ידוע',
        trim: null,
        year: toText(rec.shnat_yitzur) || 'לא ידוע',
        transmission: null,
        color: toText(rec.tzeva_rechev) || toText(rec.zeva_rechev) || 'לא ידוע',
        chassis: toText(rec.misgeret),
        tireFront: null, tireRear: null, lastTest: null,
        engineCc: toNumber(rec.nefach_manoa) ?? toNumber(rec.nefah_manoa),
        horsepower: null, combinedHorsepower: null, isPhev: false, isHybridOrPhev: false,
        acceleration0to100: null, accelerationSource: null,
        importerPrice: null, importerName: null,
        testExpiry: null, testValid: null,
        ownership: labelOwnership(rec.baalut),
        owners: null, disabled: false,
        bodyType: null, merkav: null, kmSinceTest: null,
        pollutionGroup: null, greenScore: null,
        technical: { drivetrain: null, totalWeight: null, towWithBrakes: null, towWithoutBrakes: null, doors: null, seats: null, windows: null, airbags: null, safetyLevel: null },
        equipment: { ac: null, abs: null, sunroof: null, alloyWheels: null, powerSteering: null },
        safety: { laneDeparture: null, pedestrianDetection: null, rearCamera: null, blindSpot: null, adaptiveCruise: null, signRecognition: null, parkingSensorsFront: null, autoBrakeForward: null, autoBrakeReverse: null, autoHighBeam: null, driverDrowsiness: null, tirePressure: null },
        emissions: { co2Wltp: null, noxWltp: null, hcWltp: null, pmWltp: null, co2City: null, co2Highway: null, source: null },
        fuel: { type: null, kmPerLiterCity: null, kmPerLiterHighway: null, kmPerLiter: null, kmPerLiterPetrol: null, kmPerLiterDiesel: null, isHybridOrPhev: false, isPhev: false, isElectric: false, note: '' },
        removedFromRoad: { date: date }
    };
}

app.get('/api/car/:plate', async (req, res) => {
    const plate = req.params.plate.replace(/\D/g, "");
    // מספר רכב לא תקין לא נשלח למאגר (למשל "0")
    if (plate.length < 5 || plate.length > 9 || Number(plate) === 0) {
        return res.status(400).json({ success: false, message: "מספר רכב לא תקין" });
    }
    try {
        const localCar = await fetchLocalTable('registry_full', plate);
        const car = localCar ? localCar[0] : await fetchCarRecord(plate);
        const source = localCar ? 'pc' : 'api';
        if (!car) {
            const removedRec = await fetchCancelledRecord(plate);
            if (removedRec) trackPlate(plate);
            if (removedRec) return res.json({ success: true, data: buildRemovedCarData(plate, removedRec) });
            return res.json({ success: false, message: "המספר אינו קיים במאגר משרד התחבורה" });
        }

        const liveKmPromise = fetchLiveKm(plate);
        const liveHistoryPromise = fetchLiveHistory(plate);
        const [row, historyRaw, ownershipList, disabledResult] = await Promise.all([
            findModelRow(car),
            fetchHistoryRecord(plate),
            fetchOwnershipRows(plate),
            checkDisabled(plate)
        ]);

        const kmLive = await liveKmPromise;
        const kmHistory = await liveHistoryPromise;
        const importerData = await fetchImporterPriceApi(car, row);
        const history = buildHistory(historyRaw);

        const manufacturer = car.tozeret_nm || "לא ידוע";
        const model = car.kinuy_mishari || car.degem_nm || row?.kinuy_mishari || "לא ידוע";
        const trim = toText(row?.ramat_gimur) || toText(car.ramat_gimur) || null;
        const year = car.shnat_yitzur || "לא ידוע";
        const hp = toNumber(row?.koah_sus) ?? toNumber(car.koah_sus);
        const engineCc = toNumber(row?.nefah_manoa) ?? toNumber(car.nefah_manoa);
        const fuelType = toText(row?.sug_delek_nm) || toText(car.sug_delek_nm) || "";

        let combinedHp = hp;
        let isPhev = false;
        let isHev = false;

        const carDesc = `${manufacturer} ${car.degem_nm || ''} ${trim || ''} ${model} ${fuelType}`;

        try {
            if (hasPhevData) {
                const phevVal = getCombinedPHEVPower(carDesc, model, hp, engineCc);
                if (phevVal && phevVal > hp) {
                    combinedHp = phevVal;
                    isPhev = true;
                }
            }

            if (!isPhev && hasHevData) {
                const hevVal = getCombinedHEVPower(carDesc, model, hp, engineCc, fuelType);
                if (hevVal && hevVal > hp) {
                    combinedHp = hevVal;
                    isHev = true;
                }
            }
        } catch (calcErr) {
            console.error('[HYBRID CALC ERROR]', calcErr);
        }

        const isHybridOrPhev = isPhev || isHev;

        const testExpiry = car.tokef_dt || null;
        const bodyType = resolveBodyType(car, row);

        const makeTexts = [manufacturer, car.tozeret_nm, car.kinuy_mishari, car.sug_degem].filter(Boolean);
        for (const [he, en] of Object.entries(HE_MAKE_ALIASES)) {
            if (String(manufacturer).includes(he) || String(car.tozeret_nm || "").includes(he)) {
                makeTexts.push(en);
            }
        }
        const modelTexts = [car.kinuy_mishari, car.degem_nm, car.ramat_gimur, model].filter(Boolean);
        const acceleration = lookupAccel(makeTexts, modelTexts, year, hp, engineCc);

        const fv = (key) => {
            const a = row ? row[key] : undefined;
            const b = car[key];
            const v = (a !== undefined && a !== null && String(a).trim() !== "") ? a : b;
            return (v === undefined || v === null || String(v).trim() === "") ? null : v;
        };
        const fnum = (key) => {
            const v = fv(key);
            if (v === null) return null;
            const n = Number(v);
            return Number.isNaN(n) ? null : n;
        };
        const fflag = (key) => {
            const n = fnum(key);
            return n === null ? null : n === 1;
        };

        const isAutomatic = fflag("automatic_ind");
        const transmission = isAutomatic === null ? null : (isAutomatic ? "אוטומטי" : "ידני");

        const technical = {
            drivetrain: fv("hanaa_nm"),
            totalWeight: fnum("mishkal_kolel"),
            towWithBrakes: fnum("kosher_grira_im_blamim"),
            towWithoutBrakes: fnum("kosher_grira_bli_blamim"),
            doors: fnum("mispar_dlatot"),
            seats: fnum("mispar_moshavim"),
            windows: fnum("mispar_halonot_hashmal"),
            airbags: fnum("mispar_kariot_avir"),
            safetyLevel: fnum("ramat_eivzur_betihuty")
        };

        const equipment = {
            ac: fflag("mazgan_ind"), abs: fflag("abs_ind"),
            sunroof: fflag("halon_bagg_ind"), alloyWheels: fflag("galgaley_sagsoget_kala_ind"),
            powerSteering: fflag("hege_koah_ind")
        };

        const safety = {
            laneDeparture: fflag("bakarat_stiya_menativ_ind") ?? fflag("bakarat_stiya_activ_s"),
            pedestrianDetection: fflag("zihuy_holchey_regel_ind") ?? fflag("blimat_hirum_lifnei_holhei_regel_ofanaim"),
            rearCamera: fflag("matzlemat_reverse_ind") ?? fflag("matzlemet_reverse_ind"),
            blindSpot: fflag("zihuy_beshetah_nistar_ind"),
            adaptiveCruise: fflag("bakarat_shyut_adaptivit_ind"),
            signRecognition: fflag("zihuy_tamrurey_tnua_ind"),
            parkingSensorsFront: fflag("nitur_merhak_milfanim_ind"),
            autoBrakeForward: fflag("teura_automatit_benesiya_kadima_ind"),
            autoBrakeReverse: fflag("blima_otomatit_nesia_leahor_ind"),
            autoHighBeam: fflag("shlita_automatit_beorot_gvohim_ind"),
            driverDrowsiness: fflag("zihuy_matzav_hitkarvut_mesukenet_ind"),
            tirePressure: fflag("hayshaney_lahatz_avir_batzmigim_ind")
        };

        const fnumGramsToMg = (key) => {
            const n = fnum(key);
            return n === null ? null : Math.round(n * 1000 * 10) / 10;
        };
        const emissions = {
            co2Wltp: fnum("CO2_WLTP") ?? fnum("kamut_CO2"),
            noxWltp: fnum("NOX_WLTP") ?? fnumGramsToMg("kamut_NOX"),
            hcWltp: fnum("HC_WLTP") ?? fnumGramsToMg("kamut_HC"),
            pmWltp: fnum("PM_WLTP") ?? fnumGramsToMg("kamut_PM10"),
            co2City: fnum("kamut_CO2_city"),
            co2Highway: fnum("kamut_CO2_hway"),
            source: fnum("CO2_WLTP") !== null ? "WLTP"
                : fnum("kamut_CO2") !== null ? "kamut"
                : (fnum("kamut_CO2_city") !== null || fnum("kamut_CO2_hway") !== null) ? "kamut_city_highway"
                : null
        };

        const FUEL_CO2_PER_LITER = { petrol: 2310, diesel: 2680 };
        const isElectricFuel = /חשמל/.test(fuelType);
        let fuelKind = null;
        if (/דיזל|סולר/.test(fuelType)) fuelKind = 'diesel';
        else if (/בנזין/.test(fuelType)) fuelKind = 'petrol';
        const kmPerLiterFor = (perL) => (!isElectricFuel && emissions.co2Wltp > 0)
            ? Math.round((perL / emissions.co2Wltp) * 10) / 10
            : null;
        const kmPerLiterPetrol = kmPerLiterFor(FUEL_CO2_PER_LITER.petrol);
        const kmPerLiterDiesel = kmPerLiterFor(FUEL_CO2_PER_LITER.diesel);
        const perLiterForKind = fuelKind === 'diesel' ? FUEL_CO2_PER_LITER.diesel : fuelKind === 'petrol' ? FUEL_CO2_PER_LITER.petrol : null;
        const kmPerLiterOf = (co2) => (perLiterForKind && !isElectricFuel && co2 > 0)
            ? Math.round((perLiterForKind / co2) * 10) / 10
            : null;
        const fuel = {
            type: fuelKind,
            kmPerLiterCity: kmPerLiterOf(emissions.co2City),
            kmPerLiterHighway: kmPerLiterOf(emissions.co2Highway),
            kmPerLiter: fuelKind === 'petrol' ? kmPerLiterPetrol : fuelKind === 'diesel' ? kmPerLiterDiesel : null,
            kmPerLiterPetrol,
            kmPerLiterDiesel,
            isHybridOrPhev: Boolean(isHybridOrPhev),
            isPhev: Boolean(isPhev),
            isElectric: isElectricFuel,
            note: 'הערכה לפי מבחן מעבדה WLTP ולא לפי נהיגה אמיתית'
        };

        // מקור לכל פריט: pc = מהמחשב, api = ממאגר הממשלה, github = קבצים, none = אין נתון
        const sources = {
            registry: localCar ? 'pc' : 'api',
            model: row ? (row._src || 'none') : 'none',
            importer: importerData.source || 'none',
            ownership: (await fetchLocalTable('ownership', plate)) ? 'pc' : 'api',
            history: (await fetchLocalTable('km_history', plate)) ? 'pc' : 'api',
            disabled: (await fetchLocalTable('disabled', plate)) ? 'pc' : 'api',
            km: (kmLive !== null && kmLive !== undefined) ? 'pc' : 'none',
            acceleration: acceleration ? 'github' : 'none'
        };

        trackPlate(plate);
        trackColor(plate, acceleration ? 'green' : 'red');
        res.json({
            success: true,
            data: {
                plate, source, manufacturer, model, trim, year, transmission,
                color: car.zeva_rechev || car.tzeva_rechev || "לא ידוע",
                chassis: toText(car.misgeret),
                tireFront: toText(car.zmig_kidmi),
                tireRear: toText(car.zmig_ahori),
                lastTest: toText(car.mivchan_acharon_dt),
                engineCc,
                horsepower: hp,
                combinedHorsepower: isHybridOrPhev ? combinedHp : null,
                isPhev: Boolean(isPhev),
                isHybridOrPhev: Boolean(isHybridOrPhev),
                acceleration0to100: acceleration ? acceleration.seconds : null,
                accelerationSource: acceleration ? acceleration.source : null,
                importerPrice: importerData.importerPrice,
                importerName: importerData.importerName,
                testExpiry,
                testValid: testStatus(testExpiry),
                ownership: ownershipList.length ? ownershipList[ownershipList.length - 1].type : labelOwnership(car.baalut),
                // סוחר לא נחשב ליד: סופרים רק בעלים פרטיים/אחרים
                owners: countOwnershipHands(ownershipList) || null,
                disabled: Boolean(disabledResult?.hasBadge),
                bodyType, merkav: bodyType,
                kmSinceTest: history?.kmSinceTest ?? null,
                pollutionGroup: fnum("kvutzat_zihum"),
                greenScore: fnum("madad_yarok"),
                technical, equipment, safety, emissions, fuel, kmLive, kmHistory, sources,
                kmNote: kmNoteFor(history)
            }
        });
    } catch (error) {
        console.error('[CAR API ERROR]', error);
        if (error.message === 'DATASTORE_UNAVAILABLE') {
            return res.status(503).json({ success: false, message: 'שירות משרד התחבורה לא זמין כרגע, נסה שוב בעוד דקה' });
        }
        res.status(500).json({ success: false, error: "שגיאה בשליפה", message: 'שגיאה בשליפת הנתונים, נסה שוב' });
    }
});

app.get('/api/history/:plate', async (req, res) => {
    const plate = req.params.plate.replace(/\D/g, "");
    try {
        const [historyRaw, ownershipList] = await Promise.all([
            fetchHistoryRecord(plate),
            fetchOwnershipRows(plate)
        ]);
        const history = buildHistory(historyRaw);
        res.json({ success: true, history: history || {}, ownershipList });
    } catch (e) {
        res.status(500).json({ success: false, message: "שגיאה בשליפת ההיסטוריה" });
    }
});

function mapCandidate(r) {
    return {
        plate: String(r.mispar_rechev ?? ''),
        manufacturer: toText(r.tozeret_nm) || '',
        model: toText(r.kinuy_mishari) || toText(r.degem_nm) || '',
        year: r.shnat_yitzur ?? null
    };
}

app.get('/api/search/chassis/:chassis', async (req, res) => {
    const chassis = String(req.params.chassis || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (chassis.length < 5) {
        return res.status(400).json({ success: false, results: [], message: 'מספר שלדה קצר מדי' });
    }
    try {
        let records = await fetchLocalQuery('registry_full', { misgeret: chassis });
        if (!records || !records.length) records = await searchDatastore(CAR_REGISTRY_ID, { misgeret: chassis }, 50);
        res.json({ success: true, results: records.map(mapCandidate) });
    } catch (e) {
        console.error('[CHASSIS SEARCH ERROR]', e);
        res.status(500).json({ success: false, results: [], message: 'שגיאה בחיפוש' });
    }
});

const BIKE_REGISTRY_ID = "bf9df4e2-d90d-4c0a-a400-19e15af8e95f";

const BIKE_ALLOWED_FIELDS = [
    "mispar_rechev", "tozeret_nm", "tozeret_eretz_nm", "degem_nm",
    "shnat_yitzur", "sug_delek_nm", "nefach_manoa", "hespek",
    "mishkal_kolel", "mispar_mekomot", "misgeret", "moed_aliya_lakvish",
    "baalut", "mkoriut_nm"
];

function pickBikeFields(rec) {
    const out = {};
    for (const key of BIKE_ALLOWED_FIELDS) {
        const v = rec[key];
        if (v === null || v === undefined) continue;
        const s = String(v).trim();
        if (s === "" || /^dnf$/i.test(s)) continue;
        out[key] = s;
    }
    return out;
}

app.get('/api/bike/inspect', async (req, res) => {
    try {
        const url = `https://data.gov.il/api/3/action/datastore_search?resource_id=${BIKE_REGISTRY_ID}&limit=1`;
        const r = await fetch(url);
        const text = await r.text();
        let j;
        try {
            j = JSON.parse(text);
        } catch (e) {
            return res.json({
                success: false,
                stage: 'parse',
                httpStatus: r.status,
                contentType: r.headers.get('content-type'),
                preview: text.slice(0, 200)
            });
        }
        if (!j.success) {
            return res.json({ success: false, stage: 'datastore', error: j.error || null, httpStatus: r.status });
        }
        const sample = j.result.records[0] || {};
        res.json({ success: true, total: j.result.total, fields: Object.keys(sample) });
    } catch (e) {
        res.json({ success: false, stage: 'network', error: e.message });
    }
});

app.get('/api/bike/datasets', async (req, res) => {
    const terms = ['אופנוע', 'דו גלגלי', 'דגמי רכב', 'כלי רכב', 'רישוי רכב', 'מנוע הילוכים'];
    try {
        const results = await Promise.all(terms.map(async t => {
            try {
                const r = await fetch('https://data.gov.il/api/3/action/package_search?q=' + encodeURIComponent(t) + '&rows=20');
                const j = await r.json();
                return (j && j.result && j.result.results) || [];
            } catch (e) { return []; }
        }));
        const seen = new Map();
        for (const list of results) {
            for (const p of list) {
                if (!seen.has(p.id)) {
                    seen.set(p.id, {
                        title: p.title,
                        resources: (p.resources || []).map(x => ({ id: x.id, name: x.name, format: x.format }))
                    });
                }
            }
        }
        const out = [...seen.values()];
        res.json({ success: true, count: out.length, datasets: out });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.get('/api/bike/:plate', async (req, res) => {
    const plate = req.params.plate.replace(/\D/g, '');
    if (plate.length < 5) return res.json({ success: false, message: 'מספר לא תקין' });
    try {
        const localBike = await fetchLocalTable('bikes', plate);
        if (localBike) return res.json({ success: true, data: pickBikeFields(localBike[0]) });
        const filters = encodeURIComponent(JSON.stringify({ mispar_rechev: Number(plate) }));
        const url = `https://data.gov.il/api/3/action/datastore_search?resource_id=${BIKE_REGISTRY_ID}&filters=${filters}&limit=1`;
        const r = await fetch(url);
        const j = await r.json();
        const rec = j?.success ? j.result.records[0] : null;
        if (!rec) return res.json({ success: false, message: 'לא נמצא אופנוע במספר זה' });
        res.json({ success: true, data: pickBikeFields(rec) });
    } catch (e) {
        res.status(500).json({ success: false, message: 'שגיאה בשליפה' });
    }
});

const HEAVY_REGISTRY_ID = "cd3acc5c-03c3-4c89-9c54-d40f93c0d790";

app.get('/api/heavy/inspect', async (req, res) => {
    try {
        const url = `https://data.gov.il/api/3/action/datastore_search?resource_id=${HEAVY_REGISTRY_ID}&limit=1`;
        const r = await fetch(url);
        const text = await r.text();
        let j;
        try {
            j = JSON.parse(text);
        } catch (e) {
            return res.json({ success: false, stage: 'parse', httpStatus: r.status, preview: text.slice(0, 200) });
        }
        if (!j.success) {
            return res.json({ success: false, stage: 'datastore', error: j.error || null, httpStatus: r.status });
        }
        const sample = (j.result && j.result.records && j.result.records[0]) || {};
        res.json({ success: true, total: j.result.total, fields: Object.keys(sample) });
    } catch (e) {
        res.json({ success: false, stage: 'network', error: e.message });
    }
});

const HEAVY_ALLOWED_FIELDS = [
    "mispar_rechev", "tozeret_nm", "tozeret_eretz_nm", "degem_nm", "shnat_yitzur",
    "sug_delek_nm", "nefach_manoa", "mishkal_kolel", "hanaa_nm", "grira_nm",
    "zmig_kidmi", "zmig_ahori", "moed_aliya_lakvish", "kvutzat_sug_rechev"
];

app.get('/api/heavy/:plate', async (req, res) => {
    const plate = req.params.plate.replace(/\D/g, '');
    if (plate.length < 5) return res.json({ success: false, message: 'מספר לא תקין' });
    try {
        const localHeavy = await fetchLocalTable('heavy', plate);
        if (localHeavy) {
            const outLocal = {};
            for (const key of HEAVY_ALLOWED_FIELDS) {
                const v = localHeavy[0][key];
                if (v === null || v === undefined) continue;
                const sv = String(v).trim();
                if (sv === "" || /^dnf$/i.test(sv)) continue;
                outLocal[key] = sv;
            }
            return res.json({ success: true, data: outLocal });
        }
        const filters = encodeURIComponent(JSON.stringify({ mispar_rechev: Number(plate) }));
        const url = `https://data.gov.il/api/3/action/datastore_search?resource_id=${HEAVY_REGISTRY_ID}&filters=${filters}&limit=1`;
        const r = await fetch(url);
        const j = await r.json();
        const rec = j?.success ? j.result.records[0] : null;
        if (!rec) return res.json({ success: false, message: 'לא נמצא רכב כבד במספר זה' });
        const out = {};
        for (const key of HEAVY_ALLOWED_FIELDS) {
            const v = rec[key];
            if (v === null || v === undefined) continue;
            const s = String(v).trim();
            if (s === "" || /^dnf$/i.test(s)) continue;
            out[key] = s;
        }
        res.json({ success: true, data: out });
    } catch (e) {
        res.status(500).json({ success: false, message: 'שגיאה בשליפה' });
    }
});

// ---------- מאגר כלי רכב ביבוא אישי (data.gov.il) ----------
const PERSONAL_IMPORT_ID = "03adc637-b6fe-402b-9937-7c3d3afc9140";

app.get('/api/personal-import/:plate', async (req, res) => {
    const plate = req.params.plate.replace(/\D/g, '');
    if (plate.length < 5) return res.json({ success: false, message: 'מספר לא תקין' });
    try {
        const records = await searchDatastore(PERSONAL_IMPORT_ID, { mispar_rechev: Number(plate) }, 1);
        const r = records[0];
        if (!r) return res.json({ success: false, message: 'הרכב לא נמצא במאגר יבוא אישי' });

        // למאגר יבוא אישי אין כוח סוס. מנסים למצוא אותו במאגר הדגמים הרשמי לפי שם דגם, שנה ונפח מנוע
        let horsepower = null;
        try {
            const year = toNumber(r.shnat_yitzur);
            const cc = toNumber(r.nefach_manoa);
            const rows = await searchDatastore(MODELS_ID, { degem_nm: String(r.degem_nm || ''), shnat_yitzur: year }, 100);
            const match = rows.find(x => toNumber(x.koah_sus) != null
                && (cc == null || toNumber(x.nefah_manoa) == null || Math.abs(toNumber(x.nefah_manoa) - cc) <= 30));
            if (match) horsepower = toNumber(match.koah_sus);
        } catch (e) {}

        res.json({
            success: true,
            data: {
                plate,
                horsepower,
                manufacturer: toText(r.tozeret_nm),
                manufacturerCountry: toText(r.tozeret_eretz_nm),
                model: toText(r.degem_nm),
                engineModel: toText(r.degem_manoa),
                year: toNumber(r.shnat_yitzur),
                engineCc: toNumber(r.nefach_manoa),
                totalWeight: toNumber(r.mishkal_kolel),
                fuel: toText(r.sug_delek_nm),
                vehicleType: toText(r.sug_rechev_nm),
                importType: toText(r.sug_yevu),
                firstOnRoad: toText(r.moed_aliya_lakvish),
                lastTest: toText(r.mivchan_acharon_dt),
                licenseValidUntil: toText(r.tokef_dt)
            }
        });
    } catch (e) {
        if (e.message === 'DATASTORE_UNAVAILABLE') {
            return res.status(503).json({ success: false, message: 'שירות משרד התחבורה לא זמין כרגע, נסה שוב בעוד דקה' });
        }
        res.status(500).json({ success: false, message: 'שגיאה בשליפה' });
    }
});


// ---------- תזכורות טסט ותו חניה (התראות דחיפה) ----------
// הרשומות נשמרות ב-Firebase. לכל רשומה יש מזהה וטוקן מחיקה, והטוקן נשמר רק כהאש.
let webpush = null;
try { webpush = require('web-push'); } catch (e) { console.log('web-push לא מותקן, התראות לא יישלחו'); }
if (webpush && process.env.VAPID_PUBLIC && process.env.VAPID_PRIVATE) {
    webpush.setVapidDetails('mailto:support@example.com', process.env.VAPID_PUBLIC, process.env.VAPID_PRIVATE);
}
const REMINDERS_PATH = 'reminders';
const REMINDER_STAGES = [30, 14, 7, 0];

// גישה למסד בעזרת חשבון שירות (FIREBASE_SERVICE_ACCOUNT ב-Render)
let dbTokenCache = { token: null, exp: 0 };
async function getDbToken() {
    if (dbTokenCache.token && Date.now() < dbTokenCache.exp - 60000) return dbTokenCache.token;
    const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
    if (!sa.client_email || !sa.private_key) throw new Error('FIREBASE_SERVICE_ACCOUNT חסר');
    const crypto = require('crypto');
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600
    })}`;
    const sig = crypto.sign('RSA-SHA256', Buffer.from(unsigned), sa.private_key).toString('base64url');
    const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` })
    });
    const data = await r.json();
    if (!data.access_token) throw new Error('קבלת טוקן מ-Google נכשלה');
    dbTokenCache = { token: data.access_token, exp: Date.now() + (data.expires_in || 3600) * 1000 };
    return data.access_token;
}

async function rdbFetch(path, opts = {}) {
    const headers = { ...(opts.headers || {}), Authorization: `Bearer ${await getDbToken()}` };
    return fetch(`${FIREBASE_DB_URL}/${path}.json`, { ...opts, headers });
}

function isDate(v) { return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v); }

function hashToken(token) {
    return require('crypto').createHash('sha256').update(String(token)).digest('hex');
}

app.post('/api/reminders', async (req, res) => {
    const { name, plate, testDate, stickerDate, insuranceDate, subscription, consent } = req.body || {};
    const cleanName = String(name || '').trim().slice(0, 40);
    const cleanPlate = String(plate || '').replace(/\D/g, '');
    if (!consent) return res.status(400).json({ success: false, message: 'יש לאשר את תנאי השמירה' });
    if (!cleanName) return res.status(400).json({ success: false, message: 'יש להזין שם לרכב' });
    if (cleanPlate.length < 7 || cleanPlate.length > 8) return res.status(400).json({ success: false, message: 'מספר רכב לא תקין' });
    if (!isDate(testDate) && !isDate(stickerDate) && !isDate(insuranceDate)) return res.status(400).json({ success: false, message: 'יש להזין לפחות תאריך אחד' });
    if (!subscription || typeof subscription.endpoint !== 'string') return res.status(400).json({ success: false, message: 'חסרה הרשמה להתראות' });
    try {
        const id = require('crypto').randomBytes(8).toString('hex');
        const token = require('crypto').randomBytes(16).toString('hex');
        const record = {
            name: cleanName,
            plate: cleanPlate,
            testDate: isDate(testDate) ? testDate : null,
            stickerDate: isDate(stickerDate) ? stickerDate : null,
            insuranceDate: isDate(insuranceDate) ? insuranceDate : null,
            subscription,
            tokenHash: hashToken(token),
            sent: {},
            createdAt: new Date().toISOString()
        };
        const r = await rdbFetch(`${REMINDERS_PATH}/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(record) });
        if (!r.ok) throw new Error('DB');
        res.json({ success: true, id, token });
    } catch (e) {
        res.status(500).json({ success: false, message: 'שגיאה בשמירת התזכורת' });
    }
});

app.delete('/api/reminders/:id', async (req, res) => {
    const id = String(req.params.id || '').replace(/[^a-f0-9]/g, '');
    const token = String(req.headers['x-token'] || '');
    if (!id || !token) return res.status(400).json({ success: false, message: 'חסר מזהה או טוקן' });
    try {
        const r = await rdbFetch(`${REMINDERS_PATH}/${id}`);
        const rec = await r.json();
        if (!rec || rec.tokenHash !== hashToken(token)) return res.status(403).json({ success: false, message: 'לא נמצאה תזכורת מתאימה' });
        await rdbFetch(`${REMINDERS_PATH}/${id}`, { method: 'DELETE' });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, message: 'שגיאה במחיקת התזכורת' });
    }
});

// נקרא פעם ביום ממשימה מתוזמנת (Render Cron Job), עם סוד בכותרת
app.post('/api/reminders/run', async (req, res) => {
    if (!process.env.CRON_SECRET || req.headers['x-cron-secret'] !== process.env.CRON_SECRET) {
        return res.status(401).json({ success: false });
    }
    if (!webpush) return res.status(500).json({ success: false, message: 'web-push לא מותקן' });
    let sentCount = 0, removed = 0;
    try {
        const r = await rdbFetch(REMINDERS_PATH);
        const all = (await r.json()) || {};
        const today = Date.UTC(...new Date().toISOString().slice(0, 10).split('-').map((x, i) => i === 1 ? Number(x) - 1 : Number(x)));
        for (const [id, rec] of Object.entries(all)) {
            const items = [
                { key: 'test', date: rec.testDate, label: 'הטסט', kind: 'טסט' },
                { key: 'sticker', date: rec.stickerDate, label: 'תוקף תו החניה', kind: 'תו חניה' },
                { key: 'insurance', date: rec.insuranceDate, label: 'הביטוח', kind: 'ביטוח' }
            ];
            for (const it of items) {
                if (!it.date) continue;
                const [y, m, d] = it.date.split('-').map(Number);
                const daysLeft = Math.round((Date.UTC(y, m - 1, d) - today) / 86400000);
                if (daysLeft < 0) continue;
                const due = REMINDER_STAGES.filter(st => daysLeft <= st && !(rec.sent || {})[`${it.key}${st}`]);
                if (!due.length) continue;
                const body = daysLeft === 0
                    ? `${it.label} של ${rec.name} (${rec.plate}) פג היום`
                    : `${it.label} של ${rec.name} (${rec.plate}) יפוג בעוד ${daysLeft} ימים`;
                try {
                    await webpush.sendNotification(rec.subscription, JSON.stringify({ title: `תזכורת ${it.kind}`, body, url: '/reminders.html' }));
                    sentCount++;
                    const sent = { ...(rec.sent || {}) };
                    for (const st of due) sent[`${it.key}${st}`] = true;
                    await rdbFetch(`${REMINDERS_PATH}/${id}/sent`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sent) });
                    rec.sent = sent;
                } catch (e) {
                    // הרשמה שפגה (410/404) נמחקת כדי לא לשלוח אליה שוב
                    if (e && (e.statusCode === 404 || e.statusCode === 410)) {
                        await rdbFetch(`${REMINDERS_PATH}/${id}`, { method: 'DELETE' });
                        removed++;
                        break;
                    }
                }
            }
        }
        res.json({ success: true, sent: sentCount, removed });
    } catch (e) {
        res.status(500).json({ success: false, message: 'שגיאה בשליחת התזכורות' });
    }
});

// ---------- ריקולים פתוחים (קריאת שירות, data.gov.il) ----------
const RECALLS_RESOURCE_ID = "36bf1404-0be4-49d2-82dc-2f1ead4a8b93";

app.get('/api/recalls/:plate', async (req, res) => {
    const plate = req.params.plate.replace(/\D/g, "");
    if (plate.length < 5 || plate.length > 9 || Number(plate) === 0) {
        return res.status(400).json({ success: false, message: "מספר רכב לא תקין" });
    }
    try {
        const rows = await searchDatastore(RECALLS_RESOURCE_ID, { MISPAR_RECHEV: Number(plate) }, 100);
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const recalls = rows.map(r => {
            const openedAt = toText(r.TAARICH_PTICHA);
            const d = openedAt ? new Date(openedAt) : null;
            const validDate = d !== null && !isNaN(d);
            const monthsOpen = validDate ? Math.floor((today - d) / (30.44 * 86400000)) : null;
            return {
                recallId: toText(r.RECALL_ID),
                type: toText(r.SUG_RECALL),
                category: toText(r.SUG_TAKALA),
                description: toText(r.TEUR_TAKALA),
                openedAt,
                monthsOpen,
                overSixMonths: validDate ? monthsOpen >= 6 : null
            };
        });
        res.json({ success: true, count: recalls.length, recalls });
    } catch (e) {
        if (e.message === 'DATASTORE_UNAVAILABLE') {
            return res.status(503).json({ success: false, message: 'שירות משרד התחבורה לא זמין כרגע, נסה שוב בעוד דקה' });
        }
        res.status(500).json({ success: false, message: 'שגיאה בשליפת הריקולים' });
    }
});

// ---------- כלי רכב שירדו מהכביש ובוטלו סופית (data.gov.il) ----------
const CANCELLED_RESOURCE_ID = "851ecab1-0622-4dbe-a6c7-f950cf82abf9";
const CANCELLED_NOTE = 'לפי מאגר משרד התחבורה של ביטולי רישום סופיים. המערכת לא יכולה לדעת אם הרכב חזר לכביש מאז, ולכן המידע אינו מדויק ב-100%: ייתכן שהרכב נמכר, הוחלף בו מספר או נגנב.';

function findCancelDate(rec) {
    const keys = Object.keys(rec).sort((a, b) => (/bitul|ביטול|taarich|dt/i.test(b) ? 1 : 0) - (/bitul|ביטול|taarich|dt/i.test(a) ? 1 : 0));
    for (const k of keys) {
        if (!/bitul|ביטול|taarich|dt/i.test(k)) continue;
        const v = toText(rec[k]);
        if (!v) continue;
        const iso = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
        const dmy = v.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})/);
        if (dmy) return `${dmy[1].padStart(2, '0')}/${dmy[2].padStart(2, '0')}/${dmy[3]}`;
    }
    return null;
}

app.get('/api/cancelled/:plate', async (req, res) => {
    const plate = req.params.plate.replace(/\D/g, "");
    if (plate.length < 5 || plate.length > 9 || Number(plate) === 0) {
        return res.json({ success: true, found: false });
    }
    try {
        const records = await searchDatastore(CANCELLED_RESOURCE_ID, { mispar_rechev: Number(plate) }, 1);
        const rec = records[0];
        if (!rec) return res.json({ success: true, found: false });
        const date = findCancelDate(rec);
        const message = date
            ? `הרכב ירד מהכביש בתאריך ${date} ${CANCELLED_NOTE}`
            : `הרכב מופיע במאגר רכבים שירדו מהכביש ובוטלו סופית ${CANCELLED_NOTE}`;
        res.json({ success: true, found: true, date, message });
    } catch (e) {
        // אם המאגר לא זמין, מחזירים "לא נמצא" כדי שההודעה הרגילה תוצג
        res.json({ success: true, found: false });
    }
});

// ---------- תמונת רכב (שמירה אוטומטית למחשב הביתי: HOME_IMAGES_URL) ----------
const CARIMAGES_BASE = 'https://carimagesapi.com';
const carImageCache = new Map();
const CARIMAGE_NEG_MS = 10 * 60 * 1000;
let carImagePlaceholderHash = undefined;

async function imageHashFromBuffer(buf) {
    if (!buf || !buf.length) return null;
    return require('crypto').createHash('sha256').update(buf).digest('hex');
}

async function getPlaceholderHash(key) {
    if (carImagePlaceholderHash !== undefined) return carImagePlaceholderHash;
    try {
        const qs = new URLSearchParams({ api_key: key, make: 'Seat', model: 'NOSUCHMODEL0000', year: '2000' }).toString();
        const r = await fetch(`${CARIMAGES_BASE}/api/v1/signed-url?${qs}`, { signal: AbortSignal.timeout(5000) });
        const j = r.ok ? await r.json() : null;
        if (j && typeof j.url === 'string') {
            const imgRes = await fetch(j.url, { redirect: 'follow', signal: AbortSignal.timeout(5000) });
            if (imgRes.ok) {
                carImagePlaceholderHash = await imageHashFromBuffer(Buffer.from(await imgRes.arrayBuffer()));
            }
        } else {
            carImagePlaceholderHash = null;
        }
    } catch (e) {
        return null;
    }
    return carImagePlaceholderHash;
}

let carImageCalls = { month: '', count: 0 };
function countCarImageCall() {
    const month = new Date().toISOString().slice(0, 7);
    if (carImageCalls.month !== month) carImageCalls = { month, count: 0 };
    carImageCalls.count++;
    if (carImageCalls.count % 100 === 0) {
        console.log(`[CAR IMAGE] קריאות לספק החודש: ${carImageCalls.count} מתוך 5000`);
    }
}

async function saveImageToPC(fileName, buffer) {
    const baseUrl = (process.env.HOME_IMAGES_URL || '').replace(/\/+$/, '');
    if (!baseUrl) {
        console.error('[PC SAVE] חסר HOME_IMAGES_URL ב-Environment');
        return null;
    }

    try {
        const res = await fetch(`${baseUrl}/api/save-image`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-lookup-key': 'lohit_images_2026'
            },
            body: JSON.stringify({
                filename: fileName,
                base64: buffer.toString('base64')
            }),
            signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) {
            const errText = await res.text();
            console.error(`[PC SAVE FAIL] ${res.status} (${fileName}):`, errText);
            return null;
        }
        console.log(`[PC SAVE OK] נשמר בהצלחה במחשב: ${fileName}`);
        return `${baseUrl}/images/${fileName}`;
    } catch (e) {
        console.error('[PC SAVE ERROR]', e.message);
        return null;
    }
}

function buildSmartModelCandidates(make, kinuy, degem, trim) {
    const rawList = [kinuy, degem, trim].filter(Boolean).map(s => String(s).trim());
    if (!rawList.length) return [];

    const fullText = rawList.join(' ').toUpperCase();
    const hasAmg = /\bAMG\b/.test(fullText);
    const hasM = /\bM[\s-]?(SPORT|PERFORMANCE|PACKAGE|LINE)?\b/.test(fullText);

    // הסרת מילות רעש נפוצות של משרד התחבורה
    const stripNoise = (str) => String(str || '')
        .replace(/\b(4MATIC|XDRIVE|QUATTRO|ALLGRIP|4MOTION|AWD|FWD|RWD|2WD|4WD|PHEV|MHEV|HEV|HYBRID|ELECTRIC|EV|TURBO|TSI|TFSI|TDI|GDI|MPI|CVT|DSG|DCT|AUTO|LINE|EDITION|PACK|PACKAGE|STYLE|LUXURY|ELEGANCE|EXECUTIVE|PREMIUM|PRESTIGE|COMFORT|DYNAMIC|ACTIVE|ADVANCE|ADVANCED|TECH|SPORT|PLUS|PRO|MAX)\b/gi, ' ')
        .replace(/[^\w\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const cleanedParts = rawList.map(stripNoise).filter(Boolean);
    const primary = cleanedParts[0] || rawList[0];
    const firstToken = primary.split(/\s+/)[0] || '';
    const alphaPrefix = (firstToken.match(/^[A-Za-z]+/) || [''])[0].toUpperCase();

    const out = [];
    const add = (val) => {
        const v = String(val || '').replace(/\s+/g, ' ').trim();
        if (v && v.length >= 1 && !out.some(x => x.toLowerCase() === v.toLowerCase())) {
            out.push(v);
        }
    };

    // 1. התאמה חכמה למרצדס-בנץ (GLS450 AMG -> GLS-Class AMG -> GLS-Class)
    if (make === 'Mercedes-Benz') {
        const classLetters = ['GLA', 'GLB', 'GLC', 'GLE', 'GLS', 'CLA', 'CLS', 'CLE', 'EQA', 'EQB', 'EQC', 'EQE', 'EQS', 'SLC', 'SLK', 'SL', 'A', 'B', 'C', 'E', 'G', 'S', 'V'];
        const matchedClass = classLetters.find(c => alphaPrefix === c || (c.length === 1 && alphaPrefix === c && /^\d/.test(firstToken.slice(1))));
        if (matchedClass) {
            const baseClass = `${matchedClass}-Class`;
            if (hasAmg) add(`${baseClass} AMG`);
            add(baseClass);
        }
    }

    // 2. התאמה חכמה לב.מ.וו (320I -> 3 Series, X5 XDRIVE40I -> X5)
    if (make === 'BMW') {
        if (/^[1-8]\d{2}[A-Z]*$/i.test(firstToken)) {
            add(`${firstToken[0]} Series`);
        } else if (/^X[1-7]/i.test(firstToken)) {
            add(firstToken.slice(0, 2).toUpperCase());
        } else if (/^Z[34]/i.test(firstToken)) {
            add(firstToken.slice(0, 2).toUpperCase());
        } else if (/^I[34578X]/i.test(firstToken)) {
            add(firstToken.slice(0, 2).toLowerCase());
        }
        if (hasM && out.length) add(`${out[0]} M`);
    }

    // 3. התאמה חכמה למאזדה (MAZDA3 -> 3, CX5 -> CX-5)
    if (make === 'Mazda') {
        const mNum = primary.match(/MAZDA\s*([2356])/i);
        if (mNum) add(mNum[1]);
        const cx = primary.match(/CX[\s-]?(\d+)/i);
        if (cx) add(`CX-${cx[1]}`);
    }

    // 4. התאמה חכמה ללקסוס (RX350H -> RX, NX300 -> NX)
    if (make === 'Lexus' && /^(UX|NX|RX|GX|LX|IS|ES|GS|LS|RC|LC)\d+/i.test(firstToken)) {
        add(firstToken.slice(0, 2).toUpperCase());
    }

    // 5. כללי לכל הרכבים: הדגם הנקי המלא, ואחריו המילה הראשונה הנקייה (למשל "Leon" מתוך "Leon FR")
    add(primary);
    if (firstToken && firstToken.length >= 2) add(firstToken);
    if (trim) add(trim);
    if (kinuy) add(kinuy);

    // מגבילים ל-3 מועמדים הכי מדויקים כדי לשמור על מכסת הקריאות
    return out.slice(0, 3);
}

// בודק בקטלוג של הספק אם השנה נמצאת בטווח של אחד הדורות של הדגם.
// מחזיר true/false, או null אם לא ניתן לבדוק (אז ממשיכים כרגיל)
const carYearCache = new Map();
async function providerYearCovered(key, make, model, year) {
    try {
        const y = Number(year);
        if (!y) return null;
        const ck = [make, model].join('|').toLowerCase();
        let entry = carYearCache.get(ck);
        if (!entry || Date.now() > entry.until) {
            const r = await fetch(`${CARIMAGES_BASE}/api/v1/makes/${encodeURIComponent(make)}/models/${encodeURIComponent(model)}?api_key=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(5000) });
            if (!r.ok) return null;
            const j = await r.json();
            const gens = Array.isArray(j) ? j : (j.generations || j.data || []);
            entry = { gens, until: Date.now() + 24 * 60 * 60 * 1000 };
            carYearCache.set(ck, entry);
        }
        if (!entry.gens.length) return null;
        return entry.gens.some(g => {
            const from = Number(g.year_start), to = g.year_end == null ? Infinity : Number(g.year_end);
            return y >= from && y <= to;
        });
    } catch (e) { return null; }
}

// מחזיר את תווית הדור שהשנה נמצאת בו, למשל "2020-2024" או "2020-now".
// אם לא ניתן לזהות דור (או שהשנה לא מכוסה) מחזיר null, ואז משתמשים בשנה כרגיל.
async function generationLabel(key, make, model, year) {
    try {
        const y = Number(year);
        if (!y) return null;
        const ck = [make, model].join('|').toLowerCase();
        let entry = carYearCache.get(ck);
        if (!entry || Date.now() > entry.until) {
            const r = await fetch(`${CARIMAGES_BASE}/api/v1/makes/${encodeURIComponent(make)}/models/${encodeURIComponent(model)}?api_key=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(5000) });
            if (!r.ok) return null;
            const j = await r.json();
            const gens = Array.isArray(j) ? j : (j.generations || j.data || []);
            entry = { gens, until: Date.now() + 24 * 60 * 60 * 1000 };
            carYearCache.set(ck, entry);
        }
        const g = entry.gens.find(g => {
            const from = Number(g.year_start), to = g.year_end == null ? Infinity : Number(g.year_end);
            return y >= from && y <= to;
        });
        if (!g) return null;
        return `${g.year_start}-${g.year_end == null ? 'now' : g.year_end}`;
    } catch (e) { return null; }
}

app.get('/api/car-image/:plate', async (req, res) => {
    const plate = req.params.plate.replace(/\D/g, '');
    const key = process.env.CARIMAGES_KEY || process.env.CAR_IMAGES_KEY;
    const homeBase = (process.env.HOME_IMAGES_URL || '').replace(/\/+$/, '');

    if (!key || plate.length < 5 || plate.length > 9 || Number(plate) === 0) {
        return res.json({ success: true, url: null });
    }
    try {
        const localCar = await fetchLocalTable('registry_full', plate);
        const car = localCar ? localCar[0] : await fetchCarRecord(plate);
        if (!car) return res.json({ success: true, url: null });

        const hebMake = String(car.tozeret_nm || '');
        let make = null;
        for (const [he, en] of Object.entries(HE_MAKE_ALIASES)) {
            if (hebMake.includes(he)) { make = en; break; }
        }
        let kinuy = toText(car.kinuy_mishari);
        const degem = toText(car.degem_nm);
        const trim = toText(car.ramat_gimur);
        const year = toText(car.shnat_yitzur);

        // אם השם המסחרי (כמו LEON) חסר ברשומת הרכב הראשית, מושכים אותו מטבלת הדגמים
        if (!kinuy) {
            const modelRow = await findModelRow(car);
            if (modelRow) kinuy = toText(modelRow.kinuy_mishari);
        }

        if (kinuy) {
            const englishMakes = [...new Set(Object.values(HE_MAKE_ALIASES))];
            const words = kinuy.trim().split(/\s+/);
            const hit = englishMakes.find(m => m.toUpperCase() === words[0].toUpperCase());
            if (hit) {
                make = hit;
                kinuy = words.slice(1).join(' ') || null;
            }
        }
        if (!make || (!kinuy && !degem) || !year) {
            return res.json({ success: true, url: null });
        }

        const candidates = buildSmartModelCandidates(make, kinuy, degem, trim);
        const cleanSlug = (s) => String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

        // שלב 1: בדיקה אם אחת הווריאציות כבר שמורה בזיכרון או במחשב הביתי (0 קריאות API!)
        for (const model of candidates) {
            const label = (await generationLabel(key, make, model, year)) || String(year);
            const fileName = `${cleanSlug(make)}_${cleanSlug(model)}_${label}.webp`;
            const cacheKey = [make, model, label].join('|');
            const hit = carImageCache.get(cacheKey);
            if (hit && Date.now() < hit.until && hit.url) {
                console.log(`[CAR IMAGE HIT] memory_cache: ${fileName}`);
                return res.json({ success: true, url: hit.url, source: 'memory_cache' });
            }

            if (homeBase) {
                const localImageUrl = `${homeBase}/images/${fileName}`;
                const pcCheck = await fetch(localImageUrl, { method: 'HEAD', signal: AbortSignal.timeout(3000) }).catch(() => null);
                if (pcCheck && pcCheck.ok) {
                    console.log(`[CAR IMAGE HIT] home_pc_cache: ${fileName}`);
                    carImageCache.set(cacheKey, { url: localImageUrl, until: Date.now() + 24 * 60 * 60 * 1000 });
                    return res.json({ success: true, url: localImageUrl, source: 'home_pc_cache' });
                }
            }
        }

        // שלב 2: אם לא קיים במחשב הביתי - פונים ל-CarImagesAPI ושומרים אוטומטית למחשב
        for (const model of candidates) {
            const label = (await generationLabel(key, make, model, year)) || String(year);
            const cacheKey = [make, model, label].join('|');
            const hit = carImageCache.get(cacheKey);
            if (hit && Date.now() < hit.until && !hit.url) continue;

            const covered = await providerYearCovered(key, make, model, year);
            if (covered === false) {
                console.log(`[CAR IMAGE YEAR] ${make} ${model} ${year} לא מכוסה אצל הספק`);
                carImageCache.set(cacheKey, { url: null, until: Date.now() + 24 * 60 * 60 * 1000 });
                continue;
            }
            countCarImageCall();
            console.log(`[CAR IMAGE QUERY] make="${make}" model="${model}" year="${year}"`);
            const qs = new URLSearchParams({ api_key: key, make, model, year }).toString();
            const r = await fetch(`${CARIMAGES_BASE}/api/v1/signed-url?${qs}`, { signal: AbortSignal.timeout(5000) });
            const j = r.ok ? await r.json() : null;
            const signedUrl = j && typeof j.url === 'string' ? j.url : null;

            if (!signedUrl) {
                carImageCache.set(cacheKey, { url: null, until: Date.now() + CARIMAGE_NEG_MS });
                continue;
            }

            const imgRes = await fetch(signedUrl, { redirect: 'follow', signal: AbortSignal.timeout(6000) }).catch(() => null);
            if (!imgRes || !imgRes.ok) {
                carImageCache.set(cacheKey, { url: null, until: Date.now() + CARIMAGE_NEG_MS });
                continue;
            }

            const imgBuffer = Buffer.from(await imgRes.arrayBuffer());
            const placeholder = await getPlaceholderHash(key);
            const realHash = placeholder ? await imageHashFromBuffer(imgBuffer) : null;

            if (placeholder && realHash === placeholder) {
                console.log(`[CAR IMAGE PLACEHOLDER] דולג: ${make} ${model} ${year}`);
                carImageCache.set(cacheKey, { url: null, until: Date.now() + 24 * 60 * 60 * 1000 });
                continue;
            }

            const fileName = `${cleanSlug(make)}_${cleanSlug(model)}_${label}.webp`;
            const savedUrl = await saveImageToPC(fileName, imgBuffer);
            const finalUrl = savedUrl || signedUrl;

            carImageCache.set(cacheKey, { url: finalUrl, until: Date.now() + 24 * 60 * 60 * 1000 });
            return res.json({ success: true, url: finalUrl, source: savedUrl ? 'saved_to_pc' : 'signed_url' });
        }

        console.log(`[CAR IMAGE MISS] לא נמצאה תמונה עבור ${plate} (${make} | ${candidates.join(', ')})`);
        res.json({ success: true, url: null });
    } catch (e) {
        console.error('[CAR IMAGE ERROR]', e.message);
        res.json({ success: true, url: null });
    }
});

// ===== עדכון אפליקציה =====
// מספר הגרסה האחרונה שזמינה בגוגל פליי. מעדכנים כאן רק אחרי שהבנייה החדשה כבר זמינה בחנות.
// 0 = אין באנר עדכון.
const APP_LATEST_VERSION = 0;
const APP_PLAY_URL = 'https://play.google.com/store/apps/details?id=com.lohit.carsearch';
// יד = בעלות פרטית עם משך זמן (חודש או יותר). סוחר לא נחשב יד, וגם בעלות של 0 חודשים לא נחשבת.
// החישוב זהה לטבלה באתר: אותו מיון, והמשך הבעלות הוא עד הבעלים הבא (או היום).
function countOwnershipHands(list) {
    const parse = (v) => {
        if (!v) return null;
        const m = String(v).trim().match(/^(\d{4})(\d{2})$/) || String(v).trim().match(/^(\d{4})-(\d{2})/);
        if (!m) return null;
        const y = parseInt(m[1], 10), mo = parseInt(m[2], 10);
        if (mo < 1 || mo > 12 || y < 1950) return null;
        return { y, mo };
    };
    const now = new Date();
    const today = { y: now.getFullYear(), mo: now.getMonth() + 1 };
    const items = list.map(o => ({ type: o.type, p: parse(o.date) }));
    items.sort((a, b) => {
        if (!a.p) return 1;
        if (!b.p) return -1;
        return a.p.y !== b.p.y ? a.p.y - b.p.y : a.p.mo - b.p.mo;
    });
    let hands = 0;
    items.forEach((it, i) => {
        if (!it.p || /סוחר/.test(String(it.type))) return;
        const next = items[i + 1];
        const end = next && next.p ? next.p : today;
        const months = (end.y - it.p.y) * 12 + (end.mo - it.p.mo);
        if (months > 0) hands++;
    });
    return hands;
}

app.get('/api/app-version', (req, res) => {
    res.json({ latest: APP_LATEST_VERSION, url: APP_PLAY_URL });
});

app.listen(PORT, () => {
    console.log(`השרת רץ בפורט ${PORT}`);
});
