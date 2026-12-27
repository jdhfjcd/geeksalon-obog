/**
 * データの読み書き（Firebase Authentication ＋ Firestore）
 * 変更したら `npm install && npm run build` で fb.js を作り直す
 */
import { initializeApp } from 'firebase/app';
import {
  initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, browserPopupRedirectResolver,
  GoogleAuthProvider, signInWithPopup, signOut, connectAuthEmulator, signInWithCredential
} from 'firebase/auth';
import {
  getFirestore, connectFirestoreEmulator, collection, doc, getDoc, getDocs, query, where, orderBy,
  writeBatch, setDoc, updateDoc, serverTimestamp, Timestamp, FieldPath
} from 'firebase/firestore/lite';

const GRAD_YEARS = ['24卒', '25卒', '26卒', '27卒', '28卒', '29卒', '30卒'];
const TARGET_FYS = ['FY23', 'FY24', 'FY25', 'FY26', 'FY27'];
const EVENT_COLORS = ['#FF6253', '#F5B700', '#52B788', '#2EC4B6', '#2F80ED', '#9B5DE5', '#F15BB5', '#6C757D'];
const STATUSES = ['参加', '未定', '不参加'];
const DAY = 86400000;
const USERS_KEY = 'gs_obog_users_v1';

const app = initializeApp(window.FIREBASE_CONFIG);
const auth = initializeAuth(app, {
  persistence: [indexedDBLocalPersistence, browserLocalPersistence], popupRedirectResolver: browserPopupRedirectResolver
});
auth.languageCode = 'ja';
const db = getFirestore(app);
if (__TEST__) {
  connectAuthEmulator(auth, 'http://localhost:9099', { disableWarnings: true });
  connectFirestoreEmulator(db, 'localhost', 8080);
}

function fail(message, code) { const e = new Error(message); e.code = code || ''; e.shown = true; throw e; }

/* ---------- 小物 ---------- */
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const jstDate = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
const today = () => jstDate(Date.now());
const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const validTime = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const dateText = (iso) => (iso ? iso.replace(/-/g, '/') + '(' + '日月火水木金土'[new Date(iso + 'T00:00:00Z').getUTCDay()] + ')' : '');
const timeText = (e) => e.start + (e.end ? '〜' + e.end : '');
const locked = (e) => Date.now() >= e.lockAt.toMillis();
function isPast(e) {
  const end = e.end && e.end > e.start ? e.end + ':00' : '23:59:59';
  return Date.now() > Date.parse(`${e.date}T${end}+09:00`);
}
const countOf = (att, s) => Object.values(att).filter((v) => v === s).length;
const eventRef = (id) => {
  if (!/^[A-Za-z0-9]{20}$/.test(String(id))) fail('イベントが見つかりませんでした。URLを確認してください');
  return doc(db, 'events', String(id));
};

/* ---------- ユーザー ---------- */
let me = null; // 自分のプロフィール（未登録なら null）
async function loadMe() {
  await auth.authStateReady();
  const u = auth.currentUser;
  if (!u) { me = null; return; }
  if (me && me.id === u.uid) return;
  const s = await getDoc(doc(db, 'users', u.uid));
  me = s.exists() ? { id: u.uid, ...s.data() } : null;
}
async function needMember() {
  await loadMe();
  if (!auth.currentUser) fail('ログインが必要です', 'LOGIN');
  if (!me) fail('先に氏名と卒業年度を登録してください');
}

/**
 * 全員のプロフィール。端末に残しておき、前回から変わった人だけを読みに行く。
 * 消された人が残り続けないよう、7日に1回は全員分を読み直す。
 */
let users = null;
async function loadUsers() {
  const uid = auth.currentUser.uid;
  if (!users) {
    try {
      const c = JSON.parse(localStorage.getItem(USERS_KEY) || 'null');
      if (c && c.uid === uid && c.fullAt > Date.now() - 7 * DAY) users = c;
    } catch (e) { /* 読めなければ全員分を取り直す */ }
  }
  if (users && users.checkedAt > Date.now() - 60000) return users.map;
  const ref = collection(db, 'users');
  const snap = await getDocs(users ? query(ref, where('updatedAt', '>=', Timestamp.fromMillis(users.last))) : ref);
  if (!users) users = { uid, fullAt: Date.now(), last: 0, map: {} };
  snap.forEach((d) => {
    const { updatedAt, nameMode, ...v } = d.data();
    users.map[d.id] = v;
    users.last = Math.max(users.last, updatedAt.toMillis());
  });
  users.checkedAt = Date.now();
  try { localStorage.setItem(USERS_KEY, JSON.stringify(users)); } catch (e) { /* 容量不足なら端末には残さない */ }
  return users.map;
}
function forget() {
  me = null; users = null;
  try { localStorage.removeItem(USERS_KEY); } catch (e) { /* 何もしない */ }
}

async function saveProfile(name, grad, p) {
  if (!auth.currentUser) fail('ログインが必要です', 'LOGIN');
  p = p || {};
  const d = {
    name: str(name, 30), displayName: str(p.displayName, 30), title: str(p.title, 50), gradYear: String(grad || ''),
    nameMode: p.nameMode === 'display' ? 'display' : 'name', avatar: String(p.avatar || '')
  };
  if (!d.name) fail('氏名を入力してください');
  if (!GRAD_YEARS.includes(d.gradYear)) fail('卒業年度を選択してください');
  if (d.avatar.length > 24000) fail('この画像は登録できませんでした。別の画像を選んでください');
  await setDoc(doc(db, 'users', auth.currentUser.uid), { ...d, updatedAt: serverTimestamp() });
  me = { id: auth.currentUser.uid, ...d };
  if (users) users.checkedAt = 0;
  return getInitialData();
}

/* ---------- 一覧 ---------- */
async function getInitialData() {
  await auth.authStateReady();
  const [snap] = await Promise.all([
    getDocs(query(collection(db, 'events'), where('date', '>=', today()), orderBy('date'))), loadMe()
  ]);
  const u = auth.currentUser;
  const events = snap.docs.map((s) => ({ id: s.id, ...s.data() }))
    .sort((a, b) => (a.date + a.start < b.date + b.start ? -1 : a.date + a.start > b.date + b.start ? 1 : 0));
  return {
    loggedIn: !!u, email: u ? u.email : '',
    user: me ? {
      name: me.name, realName: me.name, displayName: me.displayName, title: me.title,
      gradYear: me.gradYear, nameMode: me.nameMode, avatar: me.avatar
    } : null,
    gradYears: GRAD_YEARS, targetFys: TARGET_FYS, eventColors: EVENT_COLORS,
    events: events.map((e) => ({
      id: e.id, sports: e.sports, color: e.color, dateText: dateText(e.date), dateYmd: e.date.replace(/-/g, ''),
      time: timeText(e), place: e.place, taisyo: e.taisyo, count: countOf(e.att, '参加'), maybeCount: countOf(e.att, '未定'),
      myStatus: (me && e.att[me.id]) || '', deadlinePassed: locked(e)
    }))
  };
}

/* ---------- イベント ---------- */
function calendarUrl(e) {
  const f = (ms) => new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '');
  let dates;
  if (e.start) {
    const from = Date.parse(`${e.date}T${e.start}:00Z`);
    let to = e.end ? Date.parse(`${e.date}T${e.end}:00Z`) : from + 2 * 3600000;
    if (to <= from) to += DAY;
    dates = f(from) + '/' + f(to);
  } else dates = e.date.replace(/-/g, '') + '/' + f(Date.parse(e.date) + DAY).slice(0, 8);
  return 'https://calendar.google.com/calendar/render?' + new URLSearchParams({
    action: 'TEMPLATE', text: e.sports, dates, ctz: 'Asia/Tokyo', location: e.place, details: e.detail.slice(0, 800)
  });
}

async function getEventDetail(id) {
  const ref = eventRef(id);
  const [snap] = await Promise.all([getDoc(ref), loadMe()]);
  if (!snap.exists()) fail('イベントが見つかりませんでした。削除されたか、URLが間違っている可能性があります');
  const e = { id: snap.id, ...snap.data() };
  const uid = me ? me.id : '';
  const mine = (uid && e.att[uid]) || '';
  const manage = !!uid && e.organizerId === uid;
  const canLine = manage || mine === '参加' || mine === '未定';

  const none = Promise.resolve(null);
  const data = (p) => p.then((s) => (s && s.exists() ? s.data() : {}));
  const [map, comments, flags, line] = await Promise.all([
    uid ? loadUsers() : {},
    data(uid ? getDoc(doc(ref, 'members', 'comments')) : none),
    data(uid ? getDoc(doc(ref, 'members', 'flags')) : none),
    data(canLine ? getDoc(doc(ref, 'private', 'line')) : none)
  ]);
  const attended = flags.attended || {}, paid = flags.paid || {};
  const joined = Object.keys(e.att).filter((k) => e.att[k] === '参加');
  const person = (k) => {
    const p = map[k] || { name: '退会した人', gradYear: '' };
    return {
      ...(manage ? { userId: k } : {}), name: p.name, disp: p.displayName || '', title: p.title || '', gradYear: p.gradYear,
      avatar: p.avatar || '', comment: comments[k] || '', attended: !!attended[k], paid: !!paid[k]
    };
  };
  const people = (keys) => (uid ? keys.map(person).sort((a, b) => a.gradYear.localeCompare(b.gradYear) || a.name.localeCompare(b.name, 'ja')) : []);
  const by = (s) => people(Object.keys(e.att).filter((k) => e.att[k] === s));
  const past = isPast(e);
  const came = joined.filter((k) => attended[k]).length;
  const divisor = past ? came : joined.length;
  const org = map[e.organizerId];
  return {
    id: e.id, sports: e.sports, color: e.color, dateText: dateText(e.date), dateIso: e.date, time: timeText(e),
    place: e.place, station: e.station, urlPlace: e.urlPlace, price: e.price, priceType: e.priceType || 'total', item: e.item, detail: e.detail,
    deadlineText: dateText(e.deadline), deadlineIso: e.deadline, deadlinePassed: locked(e), isPast: past,
    taisyo: e.taisyo, extras: [], calendarUrl: calendarUrl(e),
    organizerName: org ? org.name : '', organizerDisp: org ? org.displayName : '', organizerGrad: org ? org.gradYear : '',
    loggedIn: !!uid, canManage: manage, canEdit: manage, canLine, lineUrl: line.url || '',
    myStatus: mine, myComment: (uid && comments[uid]) || '', myPaid: !!(uid && paid[uid]),
    count: joined.length, maybeCount: countOf(e.att, '未定'), declineCount: countOf(e.att, '不参加'),
    paidCount: joined.filter((k) => paid[k]).length, attendedCount: came,
    perBasis: past ? 'actual' : 'planned', perDivisor: divisor,
    perPerson: e.price === null ? null : e.priceType === 'person' ? e.price : divisor > 0 ? Math.ceil(e.price / divisor) : null,
    participants: by('参加'), maybes: by('未定'), decliners: by('不参加'),
    unanswered: people(Object.keys(map).filter((k) => !e.att[k]))
  };
}

/** LINE で「リンクをコピー」すると前後に文章が付くことがあるので、招待リンクだけを取り出す */
function lineLink(v) {
  const s = str(v, 1000);
  if (!s) return '';
  const m = /https:\/\/line\.me\/(?:R\/)?ti\/g2?\/[A-Za-z0-9_-]+/.exec(s);
  if (!m) fail('LINEグループの招待リンクを確認してください。「https://line.me/…/ti/g/…」の形のリンクを貼り付けてください');
  return m[0];
}
function readEvent(f) {
  const e = {
    sports: str(f.sports, 50), color: EVENT_COLORS.includes(f.color) ? f.color : EVENT_COLORS[0],
    date: str(f.date, 10), start: str(f.start, 5), end: str(f.end, 5), place: str(f.place, 100),
    station: str(f.station, 30).replace(/駅$/, ''), urlPlace: str(f.urlPlace, 500), price: str(f.price, 12),
    priceType: f.priceType === 'person' ? 'person' : 'total',
    deadline: str(f.deadline, 10), item: str(f.item, 100), detail: str(f.detail, 2000),
    taisyo: TARGET_FYS.filter((y) => (f.taisyo || []).includes(y))
  };
  if (!e.sports) fail('イベント名を入力してください');
  if (!validDate(e.date)) fail('開催日を入力してください');
  if ((e.start && !validTime(e.start)) || (e.end && !validTime(e.end))) fail('時刻を確認してください');
  if (e.end && !e.start) fail('開始時刻も入力してください');
  if (e.deadline && !validDate(e.deadline)) fail('締切の日付を確認してください');
  if (e.deadline && e.deadline > e.date) fail('締切は開催日以前にしてください');
  if (e.urlPlace && !/^https?:\/\/\S+$/.test(e.urlPlace)) fail('場所のURLは https:// から始まるものを入力してください');
  if (e.price !== '' && !/^\d{1,8}$/.test(e.price)) fail('料金は0以上の整数で入力してください');
  e.price = e.price === '' ? null : Number(e.price);
  // 出欠を変えられるのは、締切日（なければ開催日）の終わりまで
  e.lockAt = Timestamp.fromMillis(Date.parse((e.deadline || e.date) + 'T00:00:00+09:00') + DAY);
  return e;
}
async function createEvent(form) {
  await needMember();
  const e = readEvent(form), url = lineLink(form.line);
  if (e.date < today()) fail('開催日は今日以降にしてください');
  const ref = doc(collection(db, 'events'));
  const b = writeBatch(db);
  b.set(ref, { ...e, organizerId: me.id, att: {}, createdAt: serverTimestamp() });
  if (url) b.set(doc(ref, 'private', 'line'), { url });
  await b.commit();
  return ref.id;
}
/** 手順書を出すか：初めての登録か、最後の登録から2ヶ月以上たっているとき */
async function needsGuide() {
  await needMember();
  const snap = await getDocs(query(collection(db, 'events'), where('organizerId', '==', me.id)));
  const last = Math.max(0, ...snap.docs.map((d) => d.data().createdAt.toMillis()));
  const border = new Date();
  border.setMonth(border.getMonth() - 2);
  return last <= border.getTime();
}
async function updateEvent(id, form) {
  await needMember();
  const e = readEvent(form), url = lineLink(form.line), ref = eventRef(id);
  const b = writeBatch(db);
  b.update(ref, e);
  if (url) b.set(doc(ref, 'private', 'line'), { url }); else b.delete(doc(ref, 'private', 'line'));
  await b.commit();
  return getEventDetail(id);
}
async function setAttendance(id, status, comment) {
  await needMember();
  if (!STATUSES.includes(status)) fail('出欠を選んでください');
  const ref = eventRef(id);
  const b = writeBatch(db);
  b.update(ref, new FieldPath('att', me.id), status);
  b.set(doc(ref, 'members', 'comments'), { [me.id]: str(comment, 100) }, { merge: true });
  await b.commit();
  return getEventDetail(id);
}
async function setFlag(id, userId, field, value) {
  await needMember();
  if (field !== 'attended' && field !== 'paid') fail('対応していない操作です');
  await setDoc(doc(eventRef(id), 'members', 'flags'), { [field]: { [userId]: !!value } }, { merge: true });
  return getEventDetail(id);
}

/* ---------- 画面から呼ぶ入口 ---------- */
const actions = { getInitialData, getEventDetail, registerUser: saveProfile, updateProfile: saveProfile, createEvent, updateEvent, setAttendance, setFlag, needsGuide };
const MESSAGES = {
  'permission-denied': '操作できませんでした。締切を過ぎたか、権限がない可能性があります',
  'resource-exhausted': '今日使える無料枠の上限に達しました。日本時間の夕方以降にもう一度お試しください',
  'auth/popup-blocked': 'ログイン画面が開けませんでした。ブラウザのポップアップを許可してください',
  'auth/network-request-failed': '通信に失敗しました。電波の良いところでもう一度お試しください',
  'auth/unauthorized-domain': 'このURLではログインできません。運営者に連絡してください'
};
function friendly(e) {
  if (e.shown) return e;
  console.error(e);
  const out = new Error(MESSAGES[e.code] || '通信に失敗しました。時間をおいてもう一度お試しください');
  out.code = e.code || '';
  return out;
}
window.OBOG = {
  call: async (name, ...args) => { try { return await actions[name](...args); } catch (e) { throw friendly(e); } },
  /** ログイン画面を閉じただけのときは null を返す */
  login: async () => {
    try {
      await signInWithPopup(auth, new GoogleAuthProvider());
      forget();
      return await getInitialData();
    } catch (e) {
      if (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request') return null;
      throw friendly(e);
    }
  },
  logout: async () => { forget(); await signOut(auth); }
};
if (__TEST__) {
  window.OBOG.testLogin = async (sub) => {
    await signInWithCredential(auth, GoogleAuthProvider.credential(JSON.stringify({ sub, email: sub + '@example.com', email_verified: true })));
    forget();
    return getInitialData();
  };
}
