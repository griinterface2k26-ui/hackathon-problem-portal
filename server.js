const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = process.env.PORT || 3000;
const DATA_PATH = path.join(__dirname, 'data', 'store.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const adminTokens = new Set();

function generatePin() {
  return String(crypto.randomInt(1000, 10000));
}

function readStore() {
  const raw = fs.readFileSync(DATA_PATH, 'utf8');
  return JSON.parse(raw);
}

function writeStore(data) {
  const tmpPath = DATA_PATH + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, DATA_PATH);
}

function ensureInitialized() {
  const store = readStore();
  if (!Array.isArray(store.teams) || store.teams.length === 0) {
    store.teams = store.questions.map((q, idx) => ({
      teamNumber: idx + 1,
      pin: generatePin(),
      questionId: q.id,
      claimedName: null,
      claimedAt: null,
      deviceToken: null,
    }));
    writeStore(store);
  }
}

function getLanUrls() {
  const interfaces = os.networkInterfaces();
  const urls = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        urls.push(`http://${iface.address}:${PORT}`);
      }
    }
  }
  return urls;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1e6) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function isAdminAuthorized(req) {
  const auth = req.headers['authorization'] || '';
  if (!auth.startsWith('Bearer ')) return false;
  const token = auth.slice(7).trim();
  return adminTokens.has(token);
}

function serveStatic(res, filePath, contentType) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    });
    res.end(content);
  });
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

ensureInitialized();

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  try {
    // Public static pages
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return serveStatic(res, path.join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin.html')) {
      return serveStatic(res, path.join(PUBLIC_DIR, 'admin.html'), 'text/html; charset=utf-8');
    }

    // Public config (no questions or mappings exposed)
    if (req.method === 'GET' && pathname === '/api/public-config') {
      const store = readStore();
      return sendJson(res, 200, {
        eventTitle: store.eventTitle || 'Hackathon',
        requirePin: Boolean(store.requirePin),
      });
    }

    // Participant claim / view their own question
    if (req.method === 'POST' && pathname === '/api/claim') {
      const body = await parseBody(req);
      const teamName = String(body.teamName || '').trim();
      const teamNumber = Number(body.teamNumber);
      const pin = String(body.pin || '').trim();
      const clientDeviceToken = String(body.deviceToken || '').trim();

      if (!teamName) {
        return sendJson(res, 400, { error: 'Please enter your Team Name.' });
      }
      if (!Number.isInteger(teamNumber) || teamNumber <= 0) {
        return sendJson(res, 400, { error: 'Please enter a valid Team Number.' });
      }

      const store = readStore();
      const team = store.teams.find((t) => t.teamNumber === teamNumber);
      if (!team) {
        return sendJson(res, 404, { error: `Team Number ${teamNumber} is not registered.` });
      }

      if (store.requirePin && team.pin !== pin) {
        return sendJson(res, 403, { error: 'Invalid Secret PIN for this Team Number.' });
      }

      // Prevent the same Team Name from claiming multiple Team Numbers
      const duplicateNameTeam = store.teams.find(
        (t) => t.teamNumber !== teamNumber && t.claimedName && t.claimedName.toLowerCase() === teamName.toLowerCase()
      );
      if (duplicateNameTeam) {
        return sendJson(res, 409, {
          error: `Team Name "${teamName}" has already claimed Team #${duplicateNameTeam.teamNumber}.`,
        });
      }

      if (team.claimedName) {
        const sameName = team.claimedName.toLowerCase() === teamName.toLowerCase();
        const sameDevice = clientDeviceToken && team.deviceToken === clientDeviceToken;
        if (!sameName && !sameDevice) {
          return sendJson(res, 409, {
            error: `Team Number ${teamNumber} has already been claimed. Contact the organizer if this is a mistake.`,
          });
        }
      } else {
        team.claimedName = teamName;
        team.claimedAt = new Date().toISOString();
        team.deviceToken = clientDeviceToken || crypto.randomUUID();
        writeStore(store);
      }

      const question = store.questions.find((q) => q.id === team.questionId);
      if (!question) {
        return sendJson(res, 500, { error: 'Assigned question not found. Contact the organizer.' });
      }

      return sendJson(res, 200, {
        teamNumber: team.teamNumber,
        teamName: team.claimedName,
        claimedAt: team.claimedAt,
        deviceToken: team.deviceToken,
        question: {
          id: question.id,
          title: question.title,
          description: question.description,
        },
      });
    }

    // Admin login
    if (req.method === 'POST' && pathname === '/api/admin/login') {
      const body = await parseBody(req);
      const password = String(body.password || '');
      const store = readStore();
      if (password !== store.adminPassword) {
        return sendJson(res, 401, { error: 'Incorrect admin password.' });
      }
      const token = crypto.randomBytes(24).toString('hex');
      adminTokens.add(token);
      return sendJson(res, 200, { token });
    }

    // Protected Admin routes
    if (pathname.startsWith('/api/admin/')) {
      if (!isAdminAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized. Please log in as admin.' });
      }

      if (req.method === 'GET' && pathname === '/api/admin/overview') {
        const store = readStore();
        return sendJson(res, 200, {
          eventTitle: store.eventTitle,
          requirePin: Boolean(store.requirePin),
          questions: store.questions,
          teams: [...store.teams].sort((a, b) => a.teamNumber - b.teamNumber),
          lanUrls: getLanUrls(),
          port: PORT,
        });
      }

      if (req.method === 'POST' && pathname === '/api/admin/shuffle') {
        const body = await parseBody(req);
        const onlyUnclaimed = Boolean(body.onlyUnclaimed);
        const store = readStore();
        const qIds = store.questions.map((q) => q.id);
        if (qIds.length === 0) {
          return sendJson(res, 400, { error: 'No questions available to shuffle.' });
        }

        const targetTeams = onlyUnclaimed
          ? store.teams.filter((t) => !t.claimedAt)
          : store.teams;

        const usedByClaimed = onlyUnclaimed
          ? new Set(store.teams.filter((t) => t.claimedAt).map((t) => t.questionId))
          : new Set();

        let pool = qIds.filter((id) => !usedByClaimed.has(id));
        if (pool.length === 0) pool = [...qIds];

        let shuffled = [];
        while (shuffled.length < targetTeams.length) {
          shuffled = shuffled.concat(shuffleArray(pool));
        }

        targetTeams.forEach((team, idx) => {
          team.questionId = shuffled[idx];
        });

        writeStore(store);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/admin/assign') {
        const body = await parseBody(req);
        const teamNumber = Number(body.teamNumber);
        const questionId = Number(body.questionId);
        const store = readStore();
        const team = store.teams.find((t) => t.teamNumber === teamNumber);
        const question = store.questions.find((q) => q.id === questionId);
        if (!team || !question) {
          return sendJson(res, 400, { error: 'Invalid team number or question ID.' });
        }
        team.questionId = questionId;
        writeStore(store);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/admin/reset-team') {
        const body = await parseBody(req);
        const teamNumber = Number(body.teamNumber);
        const regeneratePin = Boolean(body.regeneratePin);
        const store = readStore();
        const team = store.teams.find((t) => t.teamNumber === teamNumber);
        if (!team) {
          return sendJson(res, 404, { error: 'Team not found.' });
        }
        team.claimedName = null;
        team.claimedAt = null;
        team.deviceToken = null;
        if (regeneratePin) {
          team.pin = generatePin();
        }
        writeStore(store);
        return sendJson(res, 200, { ok: true, team });
      }

      if (req.method === 'POST' && pathname === '/api/admin/add-team') {
        const body = await parseBody(req);
        const store = readStore();
        const maxNum = store.teams.reduce((m, t) => Math.max(m, t.teamNumber), 0);
        const teamNumber = body.teamNumber ? Number(body.teamNumber) : maxNum + 1;
        if (!Number.isInteger(teamNumber) || teamNumber <= 0) {
          return sendJson(res, 400, { error: 'Team number must be a positive integer.' });
        }
        if (store.teams.some((t) => t.teamNumber === teamNumber)) {
          return sendJson(res, 409, { error: `Team Number ${teamNumber} already exists.` });
        }
        const defaultQ = store.questions[teamNumber % store.questions.length]?.id || store.questions[0]?.id;
        const questionId = body.questionId ? Number(body.questionId) : defaultQ;
        store.teams.push({
          teamNumber,
          pin: generatePin(),
          questionId,
          claimedName: null,
          claimedAt: null,
          deviceToken: null,
        });
        writeStore(store);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/admin/delete-team') {
        const body = await parseBody(req);
        const teamNumber = Number(body.teamNumber);
        const store = readStore();
        const before = store.teams.length;
        store.teams = store.teams.filter((t) => t.teamNumber !== teamNumber);
        if (store.teams.length === before) {
          return sendJson(res, 404, { error: 'Team not found.' });
        }
        writeStore(store);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/admin/update-settings') {
        const body = await parseBody(req);
        const store = readStore();
        if (typeof body.eventTitle === 'string' && body.eventTitle.trim()) {
          store.eventTitle = body.eventTitle.trim();
        }
        if (typeof body.requirePin === 'boolean') {
          store.requirePin = body.requirePin;
        }
        if (typeof body.newPassword === 'string' && body.newPassword.trim().length >= 4) {
          store.adminPassword = body.newPassword.trim();
        }
        writeStore(store);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/admin/update-question') {
        const body = await parseBody(req);
        const id = Number(body.id);
        const title = String(body.title || '').trim();
        const description = String(body.description || '').trim();
        if (!title || !description) {
          return sendJson(res, 400, { error: 'Title and description are required.' });
        }
        const store = readStore();
        const q = store.questions.find((item) => item.id === id);
        if (!q) {
          return sendJson(res, 404, { error: 'Question not found.' });
        }
        q.title = title;
        q.description = description;
        writeStore(store);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/admin/add-question') {
        const body = await parseBody(req);
        const title = String(body.title || '').trim();
        const description = String(body.description || '').trim();
        if (!title || !description) {
          return sendJson(res, 400, { error: 'Title and description are required.' });
        }
        const store = readStore();
        const maxId = store.questions.reduce((m, q) => Math.max(m, q.id), 0);
        const newQ = { id: maxId + 1, title, description };
        store.questions.push(newQ);
        writeStore(store);
        return sendJson(res, 200, { ok: true, question: newQ });
      }
    }

    sendJson(res, 404, { error: 'Route not found.' });
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: err.message || 'Internal server error.' });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`\n[INFO] Port ${PORT} is already in use (server may already be running!).`);
    console.log(`       Try opening http://localhost:${PORT} in your browser.\n`);
    process.exit(0);
  }
  console.error(err);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n==================================================');
  console.log('  Hackathon Problem Statement Portal is LIVE!');
  console.log('==================================================');
  console.log(`  Local (this PC):   http://localhost:${PORT}`);
  const lanUrls = getLanUrls();
  if (lanUrls.length > 0) {
    console.log('  Mobile (same WiFi/Hotspot):');
    lanUrls.forEach((u) => console.log(`    -> ${u}`));
  }
  console.log(`  Admin Panel:       http://localhost:${PORT}/admin`);
  console.log('==================================================\n');
});
