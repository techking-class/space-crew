// 스페이스 크루 : 배신자를 찾아라 - 게임 서버
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const MAP = require('./public/map.js');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 20000 });

app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.send('ok'));
// 관리자(선생님) 페이지와 TV 큰 화면 주소
app.get(['/host', '/host/'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get(['/tv', '/tv/'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'screen.html')));

const PORT = process.env.PORT || 3000;
// 관리자 비밀번호 (Render 환경변수 TEACHER_PASSWORD를 넣으면 그 값이 우선)
const TEACHER_PASSWORD = process.env.TEACHER_PASSWORD || '2580';

const MAX_PLAYERS = 40;
const TICK_HZ = 12;
const LEAVE_GRACE_MS = 180000; // 게임 중 연결이 끊겨도 3분 동안 자리를 지켜 줌
const SABOTAGE_COOLDOWN_MS = 35000;
const DOOR_LOCK_MS = 12000;

const COLORS = [
  '#e6372f', '#2f6be6', '#2fbf4a', '#f5c518', '#f28c28', '#8e44ec',
  '#ff6fb5', '#3fe0d0', '#8b5a2b', '#f2f2f2', '#4a4a4a', '#a3e635',
  '#1e3a8a', '#ffb4a2', '#7f8c8d', '#b8860b', '#00897b', '#c0392b'
];

// 이름 필터 (필요하면 단어를 더 추가하세요)
const BAD_WORDS = ['시발', '씨발', '씨빨', 'ㅅㅂ', 'ㅆㅂ', '병신', 'ㅂㅅ', '개새', '새끼', 'ㅅㄲ', '존나', 'ㅈㄴ', '좆', '지랄', 'ㅈㄹ',
  '미친', '닥쳐', '꺼져', '엠창', '느금', '니애미', '애미', '애비', 'fuck', 'shit', 'bitch', 'sex', '섹스', '변태', '찐따', '장애'];

const game = {
  phase: 'lobby', // lobby | playing | meeting | ended
  players: new Map(), // token -> player
  teachers: new Map(), // token -> socketId
  screens: new Set(), // 전자칠판 화면 socketId
  kicked: new Set(),
  kickedList: [], // { kid, token, name }
  nextKid: 1,
  bodies: [],
  meeting: null,
  endInfo: null,
  sab: null, // { type: 'lights' } | { type: 'doors', room, until }
  sabReadyAt: 0,
  quiz: [],
  nextPid: 1,
  settings: { impostors: 0, killCooldown: 25, discussTime: 30, voteTime: 45, tasksPerPlayer: 5, quizPerPlayer: 1, level: 'normal',
    roles: { sheriff: true, doctor: true, engineer: true, shifter: true } }
};

// ---------- 도우미 ----------
const now = () => Date.now();
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const shuffle = arr => {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const allPlayers = () => [...game.players.values()];
const byPid = pid => allPlayers().find(p => p.pid === pid);
const playerOf = socket => game.players.get(socket.data.token);
const isTeacher = socket => socket.data.teacher === true && game.teachers.has(socket.data.token);
const socketOf = p => (p && p.socketId ? io.sockets.sockets.get(p.socketId) : null);
const teacherSockets = () => [...game.teachers.values()].map(id => io.sockets.sockets.get(id)).filter(Boolean);
const screenSockets = () => [...game.screens].map(id => io.sockets.sockets.get(id)).filter(Boolean);
const doorsNow = () => (game.sab && game.sab.type === 'doors' ? MAP.doorsFor(game.sab.room) : null);

function autoImpostors(n) {
  if (n <= 6) return 1;
  if (n <= 12) return 2;
  if (n <= 20) return 3;
  if (n <= 26) return 4;
  return 5;
}

function checkName(name, token) {
  const flat = name.replace(/[\s._\-~!@#$%^&*0-9]/g, '').toLowerCase();
  if (BAD_WORDS.some(w => flat.includes(w))) return '사용할 수 없는 이름이에요. 다른 이름을 써 주세요.';
  for (const p of game.players.values()) {
    if (p.token !== token && p.name === name) return '이미 같은 이름의 대원이 있어요. 성이나 번호를 붙여 주세요.';
  }
  return null;
}

function parseQuiz(text) {
  const out = [];
  for (const line of String(text || '').split('\n').slice(0, 100)) {
    const parts = line.split('|').map(s => s.trim()).filter(s => s.length);
    if (parts.length < 4) continue;
    const ans = Number(parts[parts.length - 1]);
    const choices = parts.slice(1, -1).slice(0, 4);
    if (!Number.isInteger(ans) || ans < 1 || ans > choices.length || choices.length < 2) continue;
    out.push({ q: parts[0].slice(0, 120), c: choices.map(c => c.slice(0, 40)), a: ans - 1 });
  }
  return out;
}

function taskProgress() {
  let total = 0, done = 0;
  for (const p of game.players.values()) {
    if (p.role !== 'crew') continue;
    for (const t of p.tasks) { total++; if (t.done) done++; }
  }
  return total === 0 ? 0 : done / total;
}

function rosterFor(viewer, teacher) {
  const viewerDead = viewer && viewer.role && !viewer.alive && game.phase !== 'lobby';
  return {
    players: allPlayers().filter(p => !p.kicked).map(p => ({
      pid: p.pid,
      name: p.name,
      color: p.color,
      connected: p.connected,
      dead: game.phase === 'lobby' ? false : (!p.alive && (teacher || p.deadKnown || viewerDead)),
      role: teacher ? p.role : undefined,
      pin: teacher ? p.pin : undefined
    })),
    teacherOnline: game.teachers.size > 0,
    kicked: teacher ? game.kickedList.map(k => ({ kid: k.kid, name: k.name })) : undefined,
    settings: game.settings,
    quizCount: game.quiz.length,
    phase: game.phase
  };
}

function broadcastRoster() {
  for (const p of game.players.values()) {
    const s = socketOf(p);
    if (s) s.emit('roster', rosterFor(p, false));
  }
  const tr = rosterFor(null, true);
  teacherSockets().forEach(s => s.emit('roster', tr));
  const sr = rosterFor(null, false);
  screenSockets().forEach(s => s.emit('roster', sr));
}

function toastAll(msg) { io.emit('toast', msg); }

function sendGameStart(p, resume) {
  const s = socketOf(p);
  if (!s) return;
  const mates = p.role === 'impostor'
    ? allPlayers().filter(o => o.role === 'impostor' && o !== p).map(o => o.pid)
    : [];
  s.emit('gameStart', { role: p.role, special: p.special || null, mates, x: p.x, y: p.y, resume: !!resume, quiz: game.quiz, level: game.settings.level });
}

function teleport(p, x, y) {
  p.x = x; p.y = y;
  const s = socketOf(p);
  if (s) s.emit('teleport', { x, y });
}

function gatherAtTable() {
  const list = allPlayers();
  list.forEach((p, i) => {
    const sp = MAP.spawnPoint(i, list.length);
    teleport(p, sp.x, sp.y);
  });
}

function newStats() { return { tasks: 0, kills: 0, reports: 0, correct: 0, votes: 0, arrests: 0, saves: 0 }; }

// ---------- 특수 역할 ----------
// 대원 편: 보안관(한 판에 1번 체포), 의사(회의마다 1명 보호), 엔지니어(환풍구 사용)
// 배신자 편: 변장자(다른 대원 모습으로 잠깐 변신)
const SHIFT_MS = 15000, SHIFT_COOLDOWN = 30000, ARREST_RANGE = 100, SHIELD_RANGE = 130;
const SPECIAL_NAME = { sheriff: '보안관', doctor: '의사', engineer: '엔지니어', shifter: '변장자' };
function assignSpecials(list) {
  const R = game.settings.roles;
  const crew = shuffle(list.filter(p => p.role === 'crew'));
  const imps = shuffle(list.filter(p => p.role === 'impostor'));
  const crewRoles = ['sheriff', 'doctor', 'engineer'].filter(k => R[k]);
  // 대원이 너무 적으면 특수 역할은 대원의 절반까지만
  const maxCrewSpecial = Math.max(1, Math.floor(crew.length / 2));
  crewRoles.slice(0, maxCrewSpecial).forEach((k, i) => { if (crew[i]) crew[i].special = k; });
  if (R.shifter && imps[0]) imps[0].special = 'shifter';
}

// ---------- 게임 흐름 ----------
function startGame() {
  for (const [tok, p] of game.players) if (!p.connected || p.kicked) game.players.delete(tok);
  const list = allPlayers();
  if (list.length < 3) {
    teacherSockets().forEach(s => s.emit('toast', '최소 3명이 있어야 시작할 수 있어요.'));
    return;
  }

  let n = game.settings.impostors || autoImpostors(list.length);
  n = Math.max(1, Math.min(n, Math.floor((list.length - 1) / 2)));
  const impostors = new Set(shuffle(list).slice(0, n).map(p => p.pid));
  const t = now();
  const normal = MAP.stations.filter(s => s.type !== 'quiz');
  const quizSt = MAP.stations.filter(s => s.type === 'quiz');
  const quizN = game.quiz.length ? game.settings.quizPerPlayer : 0;

  list.forEach((p, i) => {
    p.role = impostors.has(p.pid) ? 'impostor' : 'crew';
    p.alive = true;
    p.deadKnown = false;
    p.emergencyLeft = 1;
    p.killReadyAt = t + 10000;
    p.moving = false;
    p.inVent = null;
    p.sprintUntil = 0;
    p.sprintReadyAt = 0;
    p.special = null;
    p.arrestUsed = false;
    p.shieldUsed = false;
    p.shielded = false;
    p.shieldBy = null;
    p.shiftAs = null;
    p.shiftUntil = 0;
    p.shiftReadyAt = t + 15000;
    p.stats = newStats();
    p.tasks = shuffle(normal).slice(0, game.settings.tasksPerPlayer)
      .concat(shuffle(quizSt).slice(0, quizN))
      .map(st => ({ s: st.id, done: false }));
    const sp = MAP.spawnPoint(i, list.length);
    p.x = sp.x; p.y = sp.y;
  });

  assignSpecials(list);
  game.bodies = [];
  game.meeting = null;
  game.endInfo = null;
  game.sab = null;
  game.sabReadyAt = t + 20000;
  game.phase = 'playing';
  list.forEach(p => sendGameStart(p, false));
  broadcastRoster();
}

function endGame(winner, reason) {
  game.phase = 'ended';
  game.meeting = null;
  game.sab = null;
  game.endInfo = {
    winner,
    reason,
    impostors: allPlayers().filter(p => p.role === 'impostor').map(p => p.pid),
    stats: allPlayers().filter(p => p.role && !p.kicked).map(p => Object.assign({ pid: p.pid, role: p.role, special: p.special || null, alive: p.alive }, p.stats))
  };
  for (const p of game.players.values()) p.deadKnown = true;
  broadcastRoster();
}

function checkWin() {
  if (game.phase !== 'playing' && game.phase !== 'meeting') return false;
  const list = allPlayers();
  const aliveImp = list.filter(p => p.alive && p.role === 'impostor').length;
  const aliveCrew = list.filter(p => p.alive && p.role === 'crew').length;
  if (aliveImp === 0) { endGame('crew', '배신자를 모두 찾아냈어요!'); return true; }
  if (aliveImp >= aliveCrew) { endGame('impostor', '배신자가 우주선을 장악했어요!'); return true; }
  if (taskProgress() >= 1) { endGame('crew', '모든 미션을 완료했어요!'); return true; }
  return false;
}

function backToLobby() {
  for (const [tok, p] of game.players) if (!p.connected || p.kicked) game.players.delete(tok);
  for (const p of game.players.values()) {
    p.role = null; p.alive = true; p.deadKnown = false; p.tasks = [];
    if (p.leaveTimer) { clearTimeout(p.leaveTimer); p.leaveTimer = null; }
  }
  game.phase = 'lobby';
  game.bodies = [];
  game.meeting = null;
  game.endInfo = null;
  game.sab = null;
  broadcastRoster();
}

function startMeeting(caller, reason, body) {
  const t = now();
  game.phase = 'meeting';
  game.meeting = {
    caller: caller.pid,
    reason,
    body: body ? body.id : null,
    stage: 'discuss',
    endsAt: t + game.settings.discussTime * 1000,
    votes: {},
    result: null
  };
  game.bodies = [];
  game.sab = null;
  for (const p of game.players.values()) { if (!p.alive) p.deadKnown = true; p.inVent = null; p.sprintUntil = 0; p.shiftAs = null; }
  gatherAtTable();
  broadcastRoster();
}

function resolveVotes() {
  const m = game.meeting;
  const tally = {};
  for (const [voter, target] of Object.entries(m.votes)) {
    tally[target] = (tally[target] || 0) + 1;
    const vp = byPid(Number(voter)), tp = target === 'skip' ? null : byPid(Number(target));
    if (vp && vp.stats) {
      vp.stats.votes++;
      if (tp && tp.role === 'impostor' && vp.role === 'crew') vp.stats.correct++;
    }
  }

  let best = null, bestCount = 0, tie = false;
  for (const [target, count] of Object.entries(tally)) {
    if (count > bestCount) { best = target; bestCount = count; tie = false; }
    else if (count === bestCount) tie = true;
  }

  let ejected = null, wasImpostor = false;
  if (best && best !== 'skip' && !tie) {
    const p = byPid(Number(best));
    if (p && p.alive) {
      p.alive = false;
      p.deadKnown = true;
      ejected = p.pid;
      wasImpostor = p.role === 'impostor';
    }
  }

  const impostorsLeft = allPlayers().filter(p => p.alive && p.role === 'impostor').length;
  m.stage = 'result';
  m.endsAt = now() + 7000;
  m.result = { ejected, wasImpostor, tie, tally, impostorsLeft };
  broadcastRoster();
}

function finishMeeting() {
  if (checkWin()) return;
  const t = now();
  for (const p of game.players.values()) {
    if (p.role === 'impostor') p.killReadyAt = t + game.settings.killCooldown * 1000;
    p.shieldUsed = false;
    p.shielded = false;
    p.shieldBy = null;
    p.shiftAs = null;
    p.shiftUntil = 0;
    if (p.special === 'shifter') p.shiftReadyAt = t + 10000;
  }
  game.sabReadyAt = Math.max(game.sabReadyAt, t + 15000);
  game.meeting = null;
  game.phase = 'playing';
  broadcastRoster();
}

function updateTimers() {
  const t = now();
  if (game.sab && game.sab.type === 'doors' && t >= game.sab.until) game.sab = null;
  const m = game.meeting;
  if (game.phase !== 'meeting' || !m) return;
  if (m.stage === 'discuss' && t >= m.endsAt) {
    m.stage = 'vote';
    m.endsAt = t + game.settings.voteTime * 1000;
  } else if (m.stage === 'vote') {
    const voters = allPlayers().filter(p => p.alive && p.connected);
    const allVoted = voters.every(p => m.votes[p.pid] !== undefined);
    if (t >= m.endsAt || allVoted) resolveVotes();
  } else if (m.stage === 'result' && t >= m.endsAt) {
    finishMeeting();
  }
}

function meetingPublic() {
  const m = game.meeting;
  if (!m) return null;
  return {
    stage: m.stage,
    rem: Math.max(0, Math.ceil((m.endsAt - now()) / 1000)),
    caller: m.caller,
    reason: m.reason,
    body: m.body,
    voted: Object.keys(m.votes).map(Number),
    result: m.result
  };
}

function sabPublic() {
  if (!game.sab) return null;
  if (game.sab.type === 'doors') return { type: 'doors', room: game.sab.room, rem: Math.max(0, Math.ceil((game.sab.until - now()) / 1000)) };
  return { type: 'lights' };
}

// 게임에서 빠진 사람 처리: 탈락 처리하고 남은 미션은 완료로 계산
function removeFromGame(p, msg) {
  if (game.phase === 'lobby') { game.players.delete(p.token); broadcastRoster(); return; }
  p.leftGame = true;
  p.alive = false;
  p.deadKnown = true;
  for (const t of p.tasks) t.done = true;
  if (game.meeting && game.meeting.votes[p.pid] !== undefined) delete game.meeting.votes[p.pid];
  if (msg) toastAll(msg);
  broadcastRoster();
  checkWin();
}

// ---------- 소켓 ----------
io.on('connection', socket => {
  socket.emit('phase', game.phase);

  socket.on('join', data => {
    // 전자칠판 화면 입장 (배신자·위치 정보 없음)
    if (data && data.screen) {
      game.screens.add(socket.id);
      socket.data.screen = true;
      socket.emit('joined', { screen: true, colors: COLORS });
      socket.emit('roster', rosterFor(null, false));
      return;
    }

    const token = data && typeof data.token === 'string' ? data.token.slice(0, 64) : null;
    if (!token) return;

    // 선생님 입장
    if (data.teacherKey !== undefined && data.teacherKey !== null && data.teacherKey !== '') {
      if (String(data.teacherKey) !== TEACHER_PASSWORD) {
        socket.emit('errorMsg', '선생님 비밀번호가 맞지 않아요.');
        return;
      }
      game.teachers.set(token, socket.id);
      socket.data.token = token;
      socket.data.teacher = true;
      socket.emit('joined', { teacher: true, colors: COLORS, quizText: game.quizText || '' });
      broadcastRoster();
      return;
    }

    const name = String(data.name || '').trim().replace(/\s+/g, ' ').slice(0, 10);
    const pin = String(data.pin || '').replace(/\D/g, '').slice(0, 4);
    if (game.kicked.has(token) || game.kickedList.some(k => k.name === name)) {
      socket.emit('kicked');
      return;
    }
    if (!name) { socket.emit('errorMsg', '이름을 입력해 주세요.'); return; }
    if (pin.length !== 4) { socket.emit('errorMsg', '비밀번호 숫자 4자리를 입력해 주세요.'); return; }

    let p = game.players.get(token);

    // 재입장: 이 기기는 처음이지만, 같은 이름의 대원이 이미 있으면 비밀번호로 확인
    if (!p) {
      const same = allPlayers().find(o => o.name === name && !o.kicked);
      if (same) {
        if (same.pin !== pin) {
          socket.emit('errorMsg', game.phase === 'lobby'
            ? '이미 같은 이름의 대원이 있어요. 내 이름이 맞다면 처음 정한 비밀번호를 입력하고, 아니라면 성이나 번호를 붙여 주세요.'
            : '비밀번호가 맞지 않아요. 처음 들어올 때 정한 숫자 4자리를 입력하세요. 잊었다면 선생님께 물어보세요.');
          return;
        }
        const old = socketOf(same);
        if (old && old.id !== socket.id) { old.emit('replaced'); old.data.token = null; }
        game.players.delete(same.token);
        same.token = token;
        game.players.set(token, same);
        p = same;
        socket.emit('toast', game.phase === 'lobby' ? '다시 탑승했어요!' : '게임에 다시 들어왔어요! 🚀');
      }
    }

    if (p) {
      if (p.pin && p.pin !== pin && !data.auto) {
        socket.emit('errorMsg', '비밀번호가 맞지 않아요.');
        return;
      }
      if (game.phase === 'lobby' && p.name !== name) {
        const err = checkName(name, token);
        if (err) { socket.emit('errorMsg', err); return; }
        p.name = name;
      }
      p.socketId = socket.id;
      p.connected = true;
      p.kicked = false;
      if (p.leaveTimer) { clearTimeout(p.leaveTimer); p.leaveTimer = null; }
      if (p.leftGame && game.phase !== 'lobby') socket.emit('toast', '오래 나가 있어서 유령으로 다시 들어왔어요.');
      p.leftGame = false;
    } else {
      if (game.phase !== 'lobby') {
        socket.emit('errorMsg', '지금은 게임이 진행 중이에요. 튕겨서 다시 들어오는 거라면 처음 이름과 비밀번호를 똑같이 입력하세요. 새로 온 친구는 이번 판이 끝나면 들어올 수 있어요.');
        return;
      }
      if (game.players.size >= MAX_PLAYERS) {
        socket.emit('errorMsg', `최대 ${MAX_PLAYERS}명까지 들어올 수 있어요.`);
        return;
      }
      const err = checkName(name, token);
      if (err) { socket.emit('errorMsg', err); return; }
      const pid = game.nextPid++;
      p = {
        pid, token, name, pin,
        color: COLORS[(pid - 1) % COLORS.length],
        socketId: socket.id, connected: true, kicked: false,
        role: null, alive: true, deadKnown: false, tasks: [], stats: newStats(),
        x: MAP.spawn.x, y: MAP.spawn.y, f: 1, moving: false,
        emergencyLeft: 1, killReadyAt: 0, lastMove: now(), leaveTimer: null
      };
      game.players.set(token, p);
    }

    socket.data.token = token;
    socket.emit('joined', { pid: p.pid, colors: COLORS });
    if (game.phase !== 'lobby' && p.role) sendGameStart(p, true);
    broadcastRoster();
  });

  socket.on('setColor', color => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'lobby' || !COLORS.includes(color)) return;
    p.color = color;
    broadcastRoster();
  });

  // ----- 선생님 전용 -----
  socket.on('settings', s => {
    if (!isTeacher(socket) || game.phase !== 'lobby' || !s) return;
    const pick = (v, allowed, cur) => (allowed.includes(Number(v)) ? Number(v) : cur);
    const st = game.settings;
    st.impostors = pick(s.impostors, [0, 1, 2, 3, 4, 5, 6], st.impostors);
    st.killCooldown = pick(s.killCooldown, [15, 25, 35, 45], st.killCooldown);
    st.discussTime = pick(s.discussTime, [15, 30, 60, 90], st.discussTime);
    st.voteTime = pick(s.voteTime, [30, 45, 60], st.voteTime);
    st.tasksPerPlayer = pick(s.tasksPerPlayer, [3, 4, 5, 6, 7], st.tasksPerPlayer);
    st.quizPerPlayer = pick(s.quizPerPlayer, [0, 1, 2, 3], st.quizPerPlayer);
    if (['easy', 'normal', 'hard'].includes(s.level)) st.level = s.level;
    if (s.roles && typeof s.roles === 'object') {
      for (const k of Object.keys(st.roles)) if (k in s.roles) st.roles[k] = !!s.roles[k];
    }
    broadcastRoster();
  });

  socket.on('setQuiz', text => {
    if (!isTeacher(socket) || game.phase !== 'lobby') return;
    game.quizText = String(text || '').slice(0, 20000);
    game.quiz = parseQuiz(game.quizText);
    socket.emit('toast', game.quiz.length ? `퀴즈 ${game.quiz.length}문제를 저장했어요.` : '저장된 퀴즈가 없어요. 형식을 확인해 주세요.');
    broadcastRoster();
  });

  socket.on('start', () => {
    if (!isTeacher(socket) || game.phase !== 'lobby') return;
    startGame();
  });

  socket.on('backToLobby', () => {
    if (!isTeacher(socket) || game.phase !== 'ended') return;
    backToLobby();
  });

  socket.on('forceEnd', () => {
    if (!isTeacher(socket) || game.phase === 'lobby') return;
    toastAll('선생님이 게임을 종료했어요.');
    backToLobby();
  });

  socket.on('kick', pid => {
    if (!isTeacher(socket)) return;
    const p = byPid(Number(pid));
    if (!p) return;
    game.kicked.add(p.token);
    game.kickedList.push({ kid: game.nextKid++, token: p.token, name: p.name });
    p.kicked = true;
    p.connected = false;
    const s = socketOf(p);
    if (s) { s.emit('kicked'); s.data.token = null; }
    p.socketId = null;
    removeFromGame(p, null);
  });

  socket.on('unkick', kid => {
    if (!isTeacher(socket)) return;
    const k = game.kickedList.find(x => x.kid === Number(kid));
    if (!k) return;
    game.kicked.delete(k.token);
    game.kickedList = game.kickedList.filter(x => x !== k);
    const kp = game.players.get(k.token);
    if (kp) kp.kicked = false; // 게임 중이면 이름+비밀번호로 다시 들어올 수 있게
    socket.emit('toast', `${k.name}님이 다시 들어올 수 있어요.`);
    broadcastRoster();
  });

  // ----- 게임 플레이 -----
  socket.on('move', d => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || !d) return;
    const x = Number(d.x), y = Number(d.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const t = now();
    const dt = Math.max(16, t - p.lastMove);
    p.lastMove = t;
    if (p.inVent) { socket.emit('teleport', { x: p.x, y: p.y }); return; }
    const speed = MAP.speed * (t < p.sprintUntil + 400 ? MAP.sprintMul : 1) * (p.alive ? 1 : MAP.ghostMul);
    const maxStep = (speed * dt / 1000) * 1.6 + 20;
    let wallOk;
    if (!p.alive) wallOk = x >= 0 && y >= 0 && x <= MAP.width && y <= MAP.height; // 유령은 벽을 통과
    else {
      const doors = doorsNow();
      const blockedByDoor = doors && !MAP.isWalkable(x, y, doors) && MAP.isWalkable(p.x, p.y, doors);
      wallOk = MAP.isWalkable(x, y) && !blockedByDoor;
    }
    if (Math.hypot(x - p.x, y - p.y) > maxStep || !wallOk) {
      socket.emit('teleport', { x: p.x, y: p.y });
      return;
    }
    p.x = x; p.y = y;
    p.f = d.f === -1 ? -1 : 1;
    p.moving = !!d.m;
  });

  // 보안관: 한 판에 1번 체포. 배신자면 배신자 탈락, 아니면 보안관이 탈락
  socket.on('arrest', targetPid => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || !p.alive || p.special !== 'sheriff' || p.arrestUsed || p.inVent) return;
    const target = byPid(Number(targetPid));
    if (!target || target === p || !target.alive || target.inVent) return;
    if (dist(p, target) > ARREST_RANGE + 20) return;
    p.arrestUsed = true;
    if (target.role === 'impostor') {
      target.alive = false; target.deadKnown = true; target.moving = false; target.shiftAs = null;
      p.stats.arrests++;
      const ts = socketOf(target);
      if (ts) ts.emit('arrested');
      socket.emit('toast', `🚓 정답! ${target.name}님은 배신자였어요.`);
      toastAll(`🚓 보안관이 배신자 ${target.name}님을 체포했어요!`);
    } else {
      p.alive = false; p.deadKnown = true; p.moving = false;
      socket.emit('arrestFail', target.name);
      toastAll(`🚓 보안관이 무고한 대원을 체포하려다 탈락했어요!`);
    }
    io.emit('arrestFx', { x: Math.round(target.x), y: Math.round(target.y), ok: target.role === 'impostor' });
    broadcastRoster();
    checkWin();
  });

  // 의사: 회의마다 1명에게 보호막 (다음 회의까지, 공격 한 번을 막아 줌)
  socket.on('shield', targetPid => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || !p.alive || p.special !== 'doctor' || p.shieldUsed || p.inVent) return;
    const target = byPid(Number(targetPid));
    if (!target || target === p || !target.alive) return;
    if (dist(p, target) > SHIELD_RANGE + 20) return;
    p.shieldUsed = true;
    target.shielded = true;
    target.shieldBy = p.pid;
    socket.emit('toast', `🛡️ ${target.name}님에게 보호막을 씌웠어요. 다음 회의까지 한 번 지켜 줘요.`);
  });

  // 변장자: 다른 대원 모습으로 15초 변신 (대기시간 30초)
  socket.on('shift', targetPid => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || !p.alive || p.special !== 'shifter' || p.inVent) return;
    const t = now();
    if (t < p.shiftReadyAt) return;
    const target = byPid(Number(targetPid));
    if (!target || target === p || target.kicked) return;
    p.shiftAs = target.pid;
    p.shiftUntil = t + SHIFT_MS;
    p.shiftReadyAt = t + SHIFT_COOLDOWN;
    io.emit('shiftFx', { x: Math.round(p.x), y: Math.round(p.y) });
  });

  socket.on('sprint', () => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || p.inVent) return;
    const t = now();
    if (t < (p.sprintReadyAt || 0)) return;
    p.sprintUntil = t + MAP.sprintMs;
    p.sprintReadyAt = t + MAP.sprintCooldown;
  });

  socket.on('task', stationId => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || p.role !== 'crew') return;
    const task = p.tasks.find(t => t.s === stationId && !t.done);
    const st = MAP.stations.find(s => s.id === stationId);
    if (!task || !st) return;
    if (dist(p, st) > MAP.useRange + 40) return;
    task.done = true;
    p.stats.tasks++;
    checkWin();
  });

  socket.on('kill', targetPid => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || !p.alive || p.role !== 'impostor' || p.inVent) return;
    const t = now();
    if (t < p.killReadyAt) return;
    const target = byPid(Number(targetPid));
    if (!target || !target.alive || target.role === 'impostor' || target.inVent) return;
    if (dist(p, target) > MAP.killRange + 15) return;

    if (target.shielded) {
      // 의사의 보호막이 막아 줌 (보호막은 한 번 쓰면 사라짐)
      target.shielded = false;
      p.killReadyAt = t + 10000;
      socket.emit('toast', '🛡️ 보호막에 막혔어요! 10초 뒤에 다시 시도할 수 있어요.');
      socket.emit('blocked');
      const tsk = socketOf(target);
      if (tsk) { tsk.emit('toast', '🛡️ 누군가 나를 공격했지만 보호막이 막아 줬어요!'); tsk.emit('blocked'); }
      const doc = byPid(target.shieldBy);
      if (doc) { doc.stats.saves++; const ds = socketOf(doc); if (ds) ds.emit('toast', `🛡️ 보호막이 ${target.name}님을 지켜 냈어요!`); }
      target.shieldBy = null;
      io.emit('shieldFx', { x: Math.round(target.x), y: Math.round(target.y) });
      return;
    }

    target.alive = false;
    target.moving = false;
    target.inVent = null;
    game.bodies.push({ id: target.pid, x: target.x, y: target.y });
    teleport(p, target.x, target.y);
    p.killReadyAt = t + game.settings.killCooldown * 1000;
    p.stats.kills++;
    const ts = socketOf(target);
    if (ts) ts.emit('youDied');
    socket.emit('didKill');
    io.emit('killFx', { x: Math.round(target.x), y: Math.round(target.y) });
    broadcastRoster();
    checkWin();
  });

  socket.on('vent', () => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || !p.alive || p.inVent) return;
    if (p.role !== 'impostor' && p.special !== 'engineer') return;
    const here = MAP.vents.find(v => dist(p, v) <= MAP.useRange + 30);
    if (!here) return;
    p.inVent = here.id;
    p.moving = false;
    p.sprintUntil = 0;
    teleport(p, here.x, here.y);
    io.emit('ventFx', { x: here.x, y: here.y });
  });

  socket.on('ventMove', id => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || !p.alive || !p.inVent) return;
    const cur = MAP.vents.find(v => v.id === p.inVent), to = MAP.vents.find(v => v.id === id);
    if (!cur || !to || to.g !== cur.g || to.id === cur.id) return;
    p.inVent = to.id;
    teleport(p, to.x, to.y);
  });

  socket.on('ventExit', () => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || !p.inVent) return;
    const v = MAP.vents.find(x => x.id === p.inVent);
    p.inVent = null;
    if (v) io.emit('ventFx', { x: v.x, y: v.y });
  });

  socket.on('sabotage', d => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || !p.alive || p.role !== 'impostor' || !d) return;
    const t = now();
    if (game.sab || t < game.sabReadyAt) return;
    if (d.type === 'lights') {
      game.sab = { type: 'lights' };
      toastAll('⚠️ 우주선의 불이 꺼졌어요! 전기실에서 고쳐 주세요.');
    } else if (d.type === 'doors' && MAP.rooms.some(r => r.id === d.room)) {
      game.sab = { type: 'doors', room: d.room, until: t + DOOR_LOCK_MS };
      toastAll(`🔒 ${MAP.roomName(d.room)}의 문이 잠겼어요!`);
    } else return;
    game.sabReadyAt = t + SABOTAGE_COOLDOWN_MS;
  });

  socket.on('fixLights', () => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || !p.alive || !game.sab || game.sab.type !== 'lights') return;
    if (dist(p, MAP.lightPanel) > MAP.useRange + 40) return;
    game.sab = null;
    toastAll(`💡 ${p.name}님이 불을 다시 켰어요!`);
  });

  socket.on('report', bodyId => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || !p.alive || p.inVent) return;
    const body = game.bodies.find(b => b.id === Number(bodyId));
    if (!body || dist(p, body) > MAP.reportRange + 20) return;
    p.stats.reports++;
    startMeeting(p, 'report', body);
  });

  socket.on('emergency', () => {
    const p = playerOf(socket);
    if (!p || game.phase !== 'playing' || !p.alive || p.emergencyLeft <= 0 || p.inVent) return;
    if (dist(p, MAP.button) > MAP.useRange + 40) return;
    p.emergencyLeft--;
    startMeeting(p, 'emergency', null);
  });

  socket.on('vote', target => {
    const p = playerOf(socket);
    const m = game.meeting;
    if (!p || !m || game.phase !== 'meeting' || m.stage !== 'vote' || !p.alive) return;
    if (m.votes[p.pid] !== undefined) return;
    if (target === 'skip') { m.votes[p.pid] = 'skip'; return; }
    const tp = byPid(Number(target));
    if (!tp || !tp.alive) return;
    m.votes[p.pid] = String(tp.pid);
  });

  socket.on('disconnect', () => {
    if (socket.data.screen) { game.screens.delete(socket.id); return; }
    if (socket.data.teacher) {
      if (game.teachers.get(socket.data.token) === socket.id) game.teachers.delete(socket.data.token);
      broadcastRoster();
      return;
    }
    const p = playerOf(socket);
    if (!p || p.socketId !== socket.id || p.kicked) return;
    p.connected = false;
    if (game.phase === 'lobby') {
      game.players.delete(p.token);
    } else {
      p.moving = false;
      p.leaveTimer = setTimeout(() => {
        if (!p.connected && game.phase !== 'lobby') removeFromGame(p, `${p.name}님이 게임을 떠났어요.`);
      }, LEAVE_GRACE_MS);
    }
    broadcastRoster();
  });
});

// ---------- 주기적으로 상태 전송 ----------
setInterval(() => {
  updateTimers();
  if (game.phase === 'lobby') return;

  const list = allPlayers().filter(p => !p.kicked);
  const t = now();
  const living = [], ghosts = [];
  const hidden = new Map(); // 환풍구 안에 있는 사람 (본인에게만 보임)
  for (const p of list) {
    if (p.shiftAs && (t >= p.shiftUntil || !p.alive)) {
      p.shiftAs = null;
      if (p.alive) io.emit('shiftFx', { x: Math.round(p.x), y: Math.round(p.y) });
    }
    const sprinting = t < (p.sprintUntil || 0) ? 1 : 0;
    const row = [p.pid, Math.round(p.x), Math.round(p.y), p.f, p.moving ? 1 : 0, p.alive ? 0 : 1, sprinting, p.shiftAs || 0];
    if (p.inVent) { hidden.set(p.pid, row); continue; }
    (p.alive ? living : ghosts).push(row);
  }
  const bodies = game.bodies.map(b => [b.id, Math.round(b.x), Math.round(b.y)]);
  const base = { ph: game.phase, bd: bodies, tp: taskProgress(), mt: meetingPublic(), end: game.endInfo, sab: sabPublic() };
  const everyone = living.concat(ghosts);

  for (const p of list) {
    const s = socketOf(p);
    if (!s || !p.connected) continue;
    let pl = p.alive ? living : everyone;
    if (hidden.has(p.pid)) pl = pl.concat([hidden.get(p.pid)]);
    s.emit('s', Object.assign({}, base, {
      pl,
      me: {
        alive: p.alive,
        iv: p.inVent || null,
        rs: Math.max(0, (p.sprintUntil || 0) - t),
        rc: Math.max(0, Math.ceil(((p.sprintReadyAt || 0) - t) / 1000)),
        kc: Math.max(0, Math.ceil((p.killReadyAt - t) / 1000)),
        sc: p.role === 'impostor' ? Math.max(0, Math.ceil((game.sabReadyAt - t) / 1000)) : 0,
        em: p.emergencyLeft,
        tasks: p.tasks,
        sp: p.special || null,
        au: p.arrestUsed ? 1 : 0,
        su: p.shieldUsed ? 1 : 0,
        sh: p.shielded && p.special !== 'doctor' ? 1 : 0,
        sb: p.special === 'doctor' ? ((allPlayers().find(o => o.shieldBy === p.pid && o.shielded) || {}).pid || 0) : 0,
        fx: p.special === 'shifter' ? Math.max(0, Math.ceil((p.shiftReadyAt - t) / 1000)) : 0,
        fa: p.shiftAs || 0
      }
    }));
  }

  // 선생님 관전 화면: 모든 정보
  const ts = teacherSockets();
  if (ts.length) {
    const full = list.map(p => [p.pid, Math.round(p.x), Math.round(p.y), p.f, p.moving ? 1 : 0, p.alive ? 0 : 1,
      p.role === 'impostor' ? 1 : 0, p.tasks.filter(x => x.done).length, p.tasks.length, p.connected ? 1 : 0, p.inVent ? 1 : 0,
      p.special || '', p.shiftAs || 0, p.shielded ? 1 : 0]);
    const payload = Object.assign({}, base, { pl: full, sc: Math.max(0, Math.ceil((game.sabReadyAt - t) / 1000)) });
    ts.forEach(s => s.emit('T', payload));
  }
  const sc = screenSockets();
  if (sc.length) sc.forEach(s => s.emit('P', base));
}, 1000 / TICK_HZ);

server.listen(PORT, () => console.log(`스페이스 크루 서버 실행 중: http://localhost:${PORT}`));
