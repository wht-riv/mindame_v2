import React, { useEffect, useMemo, useRef, useState } from 'react';
import { addDoc, collection, deleteDoc, deleteField, doc, getDoc, getDocs, limit, orderBy, query, serverTimestamp, setDoc, Timestamp, updateDoc, where } from 'firebase/firestore';
import { db, firebaseReady, ensureAnonymousUser } from './firebase.js';

const APP_VERSION = '6.3.0';

const EXCUSES = [
  'どこから手をつけるか分からない',
  '眠い・だるい',
  '面倒くさい',
  '疲れた',
  '時間がない',
  'あとでやる',
  'スマホを見続けてしまう',
  '布団から出られない',
  '全部やるのが大変',
  '今日は無理'
];

const STEPS = [
  'ゴミを1つ捨てる',
  '服を1枚片付ける',
  '食器を1枚洗う',
  '机の上のものを1つ戻す',
  'カーテンを開ける',
  '布団から出る',
  '洗面所に行く',
  '歯を磨く',
  'スマホを置く',
  'タイマーを3分かける'
];

const INTENTION_PRESETS = [
  '机の上を片付けたい',
  '洗濯物をしまいたい',
  '食器を洗いたい',
  'お風呂に入りたい',
  '朝食を用意したい',
  'ゴミをまとめたい'
];

const MAX_CHOICES = 3;
const MAX_CANDIDATES = 5;

// 空文字・前後空白・完全重複を除去する
const cleanList = xs => {
  if (!Array.isArray(xs)) return [];
  const out = [];
  for (const x of xs) {
    if (typeof x !== 'string') continue;
    const t = x.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
};
const listOf = cleanList;

// 初回設定で本人が登録した候補（preset）と、本人が過去に自由入力して保存した履歴（history）のみから最大5件を生成
// 共通プリセット一覧は含めず、重複表示しない
const buildCandidates = (preferred, history) => {
  const out = [];
  cleanList(preferred).forEach(t => {
    if (!out.some(o => o.text === t)) out.push({ text: t, source: 'preset' });
  });
  cleanList(history).forEach(t => {
    if (!out.some(o => o.text === t)) out.push({ text: t, source: 'history' });
  });
  return out.slice(0, MAX_CANDIDATES);
};
const EXCLUDED_STEP_CANDIDATES = [
  '明日やる',
  '明日の朝に回す',
  '後でやる',
  'あとでやる',
  '今日は休む',
  '今日は休息日'
];
const isExcludedStepCandidate = text => {
  if (typeof text !== 'string') return true;
  const t = text.trim();
  if (!t) return true;
  return EXCLUDED_STEP_CANDIDATES.some(ex => t === ex || t.includes(ex));
};
const needsPrefs = p => !p || listOf(p.preferredDailyIntentions).length === 0 || listOf(p.preferredExcuses).length === 0;

const REACTIONS = [
  { id: 'wakaru', label: 'わかる', icon: '🤲' },
  { id: 'sankou', label: '参考になる', icon: '💡' },
  { id: 'dekisou', label: 'できそう', icon: '👣' }
];

const LIMITS = { intention: 80, excuse: 60, step: 80, memo: 200 };
const SK = 'mindameParticipantCodeV53';
const cleanCode = v => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20);

// ---- チーム構成（A / B / X）----
const TEAM_CONFIGS = {
  community_a: {
    label: 'Aチーム',
    communityId: 'community_a',
    studyPhase: 'main',
    cohortId: 'club_existing'
  },
  community_b: {
    label: 'Bチーム',
    communityId: 'community_b',
    studyPhase: 'main',
    cohortId: 'class_new'
  },
  community_x: {
    label: 'Xチーム',
    communityId: 'community_x',
    studyPhase: 'pilot',
    cohortId: 'seminar_pilot'
  }
};
const SELECTABLE_TEAM_IDS = ['community_a', 'community_b'];
const VALID_COMMUNITY_IDS = ['community_a', 'community_b', 'community_x'];

function normalizeCommunityProfile(profile) {
  const validIds = [
    'community_a',
    'community_b',
    'community_x'
  ];

  if (validIds.includes(profile?.communityId)) {
    return {
      ...profile,
      communityId: profile.communityId,
      studyPhase:
        profile.studyPhase ||
        (profile.communityId === 'community_x'
          ? 'pilot'
          : 'main'),
      cohortId:
        profile.cohortId ||
        (profile.communityId === 'community_a'
          ? 'club_existing'
          : profile.communityId === 'community_b'
            ? 'class_new'
            : 'seminar_pilot')
    };
  }

  // communityIdのない既存利用者はX扱い
  return {
    ...profile,
    communityId: 'community_x',
    studyPhase: 'pilot',
    cohortId: 'seminar_pilot'
  };
}

function hasInvalidCommunityId(rawProfile) {
  if (!rawProfile || typeof rawProfile !== 'object') return false;
  const cid = rawProfile.communityId;
  if (cid === undefined || cid === null || cid === '') return false;
  return !VALID_COMMUNITY_IDS.includes(cid);
}

function getEffectiveTeam(profile) {
  if (!profile || typeof profile !== 'object' || hasInvalidCommunityId(profile)) {
    return { communityId: null, studyPhase: null, cohortId: null, isValid: false };
  }
  const normalized = normalizeCommunityProfile(profile);
  const expected = TEAM_CONFIGS[normalized.communityId];
  const isValid = !!expected
    && VALID_COMMUNITY_IDS.includes(normalized.communityId)
    && normalized.studyPhase === expected.studyPhase
    && normalized.cohortId === expected.cohortId;
  return {
    communityId: normalized.communityId,
    studyPhase: normalized.studyPhase,
    cohortId: normalized.cohortId,
    isValid
  };
}

function classifyFirebaseError(error, actionLabel = '処理') {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  if (code === 'invalid-profile') {
    return 'プロフィール情報（チーム設定）が一致しません。研究担当者へご連絡ください。';
  }
  if (code === 'permission-denied' || code.endsWith('/permission-denied')) {
    return `権限エラーのため${actionLabel}できませんでした（permission-denied）。`;
  }
  if (
    code === 'failed-precondition'
    || code.endsWith('/failed-precondition')
    || /requires an index/i.test(message)
  ) {
    return `インデックス未作成のため${actionLabel}できませんでした（failed-precondition）。管理者にインデックス作成をご依頼ください。`;
  }
  const codeText = code ? `（${code}）` : '';
  return `通信エラーのため${actionLabel}できませんでした${codeText}。通信状況を確認してもう一度お試しください。`;
}

// 分析用に records / events / publicPostsV4 へ複製する研究条件（既存プロフィールは X チーム互換）
const cohortFieldsOf = p => {
  const t = getEffectiveTeam(p);
  return {
    studyPhase: t.studyPhase,
    cohortId: t.cohortId,
    communityId: t.communityId
  };
};

const MSG_INVALID_CODE = '参加番号を確認してください。\n案内された番号を3文字以上の半角英数字で入力してください。';
const MSG_CODE_LOCKED = '登録済みの参加番号は変更できません。\n変更が必要な場合は研究担当者へご連絡ください。';
const MSG_NO_COMMUNITY = 'チーム情報を確認できませんでした。\n研究担当者へご連絡ください。';
const uniq = xs => xs.filter((x, i, a) => x && a.indexOf(x) === i);

// URL ?demo=1 でデモモード初期値を決定
const urlDemo = new URLSearchParams(window.location.search).get('demo') === '1';

// ---- 生活日（Asia/Tokyo・毎朝4:00境界）----
const HOUR_MS = 60 * 60 * 1000;
const jstDateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' });
// 0:00〜3:59 は前日の生活日
const getLifeDate = (date = new Date()) => jstDateFormat.format(new Date(date.getTime() - 4 * HOUR_MS));
const lifeDateToStart = lifeDate => new Date(`${lifeDate}T04:00:00+09:00`);
const getLifeDayStart = (date = new Date()) => lifeDateToStart(getLifeDate(date));
const getNextLifeDayStart = (date = new Date()) => new Date(getLifeDayStart(date).getTime() + 24 * HOUR_MS);
const today = () => getLifeDate();

const tsToMs = v => {
  if (!v) return null;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (typeof v.seconds === 'number') return v.seconds * 1000;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : t;
};

// 振り返り可能時刻 = 「次の生活日の4:00」と「作戦登録から6時間後」の遅いほう
function getReviewAvailableMs(record) {
  const saved = tsToMs(record.reviewAvailableAt);
  if (saved) return saved;
  const created = tsToMs(record.createdAt);
  const lifeDate = record.recordDate || (created ? getLifeDate(new Date(created)) : null);
  if (!lifeDate) return null;
  const next = lifeDateToStart(lifeDate).getTime() + 24 * HOUR_MS;
  return created ? Math.max(next, created + 6 * HOUR_MS) : next;
}

function isReviewLocked(record, demoMode) {
  if (!record || demoMode) return false;
  const ms = getReviewAvailableMs(record);
  return ms ? Date.now() < ms : false;
}
// ---- 結果定義・旧データ互換・集計 ----
/**
 * @typedef {"acted" | "not_acted"} ActionStatus
 * @typedef {"planned_step" | "other_method"} StartMethod
 */
const ACTION_STATUS_OPTIONS = [
  { value: 'acted', label: '取り組めた' },
  { value: 'not_acted', label: '取り組めなかった' }
];
const VALID_ACTION_STATUSES = ['acted', 'not_acted'];

const START_METHOD_OPTIONS = [
  { value: 'planned_step', label: '決めた一歩から始めた' },
  { value: 'other_method', label: '別の方法から始めた' }
];
const VALID_START_METHODS = ['planned_step', 'other_method'];

// 新形式（actionStatus / startMethod）および旧形式（actionResult / outcomeStatus）を読み取り時に安全に正規化する
// 既存データは一括更新せず、読み取り時のみ解釈する
function normalizeReview(r) {
  if (!r || typeof r !== 'object') return { actionStatus: null, startMethod: null };

  // 1. 新形式（actionStatus / startMethod）を最優先
  if (r.actionStatus === 'acted') {
    const sm = VALID_START_METHODS.includes(r.startMethod) ? r.startMethod : null;
    return { actionStatus: 'acted', startMethod: sm };
  }
  if (r.actionStatus === 'not_acted') {
    return { actionStatus: 'not_acted', startMethod: null };
  }

  // 2. 前バージョン形式（actionResult）互換
  if (r.actionResult === 'planned_method') return { actionStatus: 'acted', startMethod: 'planned_step' };
  if (r.actionResult === 'alternative_method') return { actionStatus: 'acted', startMethod: 'other_method' };
  if (r.actionResult === 'not_started') return { actionStatus: 'not_acted', startMethod: null };

  // 3. 旧形式（outcomeStatus）互換
  const o = r.outcomeStatus;
  if (o === 'acted' || o === 'done' || o === 'planned_method') {
    return { actionStatus: 'acted', startMethod: 'planned_step' };
  }
  if (o === 'changed' || o === 'alternative_method') {
    return { actionStatus: 'acted', startMethod: 'other_method' };
  }
  if (o === 'partial') {
    return { actionStatus: 'acted', startMethod: null };
  }
  if (o === 'not_done' || o === 'not_started') {
    return { actionStatus: 'not_acted', startMethod: null };
  }
  // unknown や未振り返り
  return { actionStatus: null, startMethod: null };
}

function getReviewLabel(r) {
  const { actionStatus, startMethod } = normalizeReview(r);
  if (actionStatus === 'acted') {
    if (startMethod === 'planned_step') return '取り組めた（決めた一歩から）';
    if (startMethod === 'other_method') return '取り組めた（別の方法から）';
    return '取り組めた';
  }
  if (actionStatus === 'not_acted') return '取り組めなかった';
  return '振り返りなし';
}

function getReviewBadgeClass(r) {
  const { actionStatus, startMethod } = normalizeReview(r);
  if (actionStatus === 'not_acted') return 'not_started';
  if (actionStatus === 'acted' && startMethod === 'other_method') return 'alternative_method';
  return '';
}

// 集計処理：
// ・主要な着手率 = acted件数 ÷ (acted + not_acted)
// ・actedの開始方法を3分類（planned_step / other_method / unknown(開始方法不明の旧データ)）で集計
function summarizeReviews(records) {
  let acted = 0;
  let notActed = 0;
  let plannedStep = 0;
  let otherMethod = 0;
  let unknownMethod = 0;
  (records || []).forEach(r => {
    const { actionStatus, startMethod } = normalizeReview(r);
    if (actionStatus === 'acted') {
      acted++;
      if (startMethod === 'planned_step') plannedStep++;
      else if (startMethod === 'other_method') otherMethod++;
      else unknownMethod++;
    } else if (actionStatus === 'not_acted') {
      notActed++;
    }
  });
  const total = acted + notActed;
  const actionRate = total > 0 ? acted / total : null;
  return {
    acted,
    notActed,
    total,
    actionRate,
    startMethods: {
      planned_step: plannedStep,
      other_method: otherMethod,
      unknown: unknownMethod
    }
  };
}
const intentionOf = r => (
  r && (
    (typeof r.dailyIntentionText === 'string' && r.dailyIntentionText.trim())
    || (typeof r.goalText === 'string' && r.goalText.trim())
  )
) || '今日の作戦';
const normalizeReactionType = t => (t === 'seed' ? 'dekisou' : t);

// ---- 共有確認状態の永続化・互換判定・復元 ----
const VALID_SHARE_STATUSES = ['pending', 'shared', 'skipped'];
const makePostId = (ownerUid, recordId) => `${ownerUid}_${recordId}`;

function resolveEffectiveShareStatus(record, currentLifeDate = today()) {
  if (!record || typeof record !== 'object') return null;
  if (typeof record.sharedPostId === 'string' && record.sharedPostId.trim()) return 'shared';
  if (VALID_SHARE_STATUSES.includes(record.shareStatus)) return record.shareStatus;
  // shareStatus が欠落している既存記録（過去日・修正前データ）は再表示しない
  if (record.recordDate && currentLifeDate && record.recordDate < currentLifeDate) return 'skipped';
  return 'skipped';
}

function buildShareDraftFromRecord(record) {
  if (!record || !record.id) return null;
  const dailyIntentionText = (
    (typeof record.dailyIntentionText === 'string' && record.dailyIntentionText.trim())
    || (typeof record.goalText === 'string' && record.goalText.trim())
    || '今日の作戦'
  );
  const excuseText = typeof record.predictedExcuse === 'string' ? record.predictedExcuse.trim() : '';
  const firstStepText = typeof record.firstStepText === 'string' ? record.firstStepText.trim() : '';
  if (!dailyIntentionText || !excuseText || !firstStepText) return null;
  return {
    recordId: record.id,
    dailyIntentionText,
    excuseText,
    firstStepText,
    sharedPostId: null
  };
}

export default function App() {
  const sessionStart = useRef(new Date());
  const reviewOpenedAt = useRef(null);
  const reviewStartSaved = useRef(false);
  const savingRef = useRef(false);
  const shareBusyRef = useRef(false);
  const communityReqSeqRef = useRef(0);
  const [ready, setReady] = useState(false);
  const [authFailed, setAuthFailed] = useState(false);
  const [uid, setUid] = useState('');
  const [code, setCode] = useState('');
  const [codeIn, setCodeIn] = useState('');
  const [selectedTeam, setSelectedTeam] = useState('');
  const [entryError, setEntryError] = useState('');
  const [notice, setNotice] = useState('');
  const [profile, setProfile] = useState(null);
  const [profileInvalid, setProfileInvalid] = useState(false);
  const [profileLoaded, setProfileLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [initialLoading, setInitialLoading] = useState(false);
  const [savingPlan, setSavingPlan] = useState(false);
  const [savingReview, setSavingReview] = useState(false);
  const [sharingPost, setSharingPost] = useState(false);
  const [decidingShare, setDecidingShare] = useState(false);
  const [loadingCommunity, setLoadingCommunity] = useState(false);
  const [shareError, setShareError] = useState('');
  const [communityError, setCommunityError] = useState('');
  const [records, setRecords] = useState([]);
  const [posts, setPosts] = useState([]);
  const [tab, setTab] = useState('home');
  const [flow, setFlow] = useState(null);
  const [reviewTarget, setReviewTarget] = useState(null);
  const [shareDraft, setShareDraft] = useState(null);
  const [toast, setToast] = useState('');
  const [demoMode, setDemoMode] = useState(urlDemo);
  const effectiveTeam = useMemo(() => getEffectiveTeam(profile), [profile]);

  const msg = t => { setToast(t); setTimeout(() => setToast(''), 2200) };
  const toggleDemo = () => setDemoMode(v => !v);

  // エラーログ（個人情報・入力内容は保存しない。失敗しても再帰しない）
  async function logError(errorType, operation, err) {
    console.error(`App error [${errorType}:${operation}]:`, err?.code, err?.message, err);
    try {
      if (!uid) return;
      await addDoc(collection(db, 'systemErrorsV1'), {
        uid,
        participantCode: code || null,
        errorType,
        operation,
        message: String((err && err.code) || 'unknown').slice(0, 60),
        appVersion: APP_VERSION,
        createdAt: serverTimestamp()
      });
    } catch (e) {
      console.error('Error log failed:', e?.code, e?.message, e);
    }
  }

  // イベントログ（必要最小限。once指定は生活日につき1回）
  async function logEvent(eventType, extra = {}) {
    try {
      if (!uid || !code) return;
      const recordDate = getLifeDate();
      const data = {
        participantCode: code,
        ...cohortFieldsOf(profile),
        eventType,
        recordId: extra.recordId || null,
        postId: extra.postId || null,
        reactionType: extra.reactionType || null,
        recordDate,
        appVersion: APP_VERSION,
        createdAt: serverTimestamp()
      };
      const col = collection(db, 'participantsV4', uid, 'events');
      if (extra.once) {
        const ref = doc(col, `${recordDate}_${eventType}`);
        const exists = await getDoc(ref);
        if (exists.exists()) return;
        await setDoc(ref, data);
      } else {
        await addDoc(col, data);
      }
    } catch (e) {
      console.error('Event log failed:', e && e.code);
    }
  }

  useEffect(() => {
    if (!firebaseReady) return;
    ensureAnonymousUser()
      .then(u => { setUid(u.uid); setReady(true) })
      .catch(e => { console.error('Auth error:', e && e.code); setAuthFailed(true) });
  }, []);
  // 既存プロフィールを参加番号より先に確認する（保存済みの参加番号・研究条件を常に優先）
  useEffect(() => { if (ready && uid) loadAll({ silent: false, restoreShare: true }) }, [ready, uid]);
  useEffect(() => {
    const f = () => {
      if (document.visibilityState === 'visible' && uid && profile && !flow) {
        loadAll({ silent: true, restoreShare: true });
      }
    };
    document.addEventListener('visibilitychange', f);
    return () => document.removeEventListener('visibilitychange', f);
  }, [uid, !!profile, flow]);
  useEffect(() => { if (profile && uid && code) logEvent('app_opened', { once: true }) }, [!!profile, uid, code]);

  async function loadAll({ silent = false, restoreShare = true } = {}) {
    if (!silent && !profileLoaded) setInitialLoading(true);
    try {
      const pr = doc(db, 'participantsV4', uid), ps = await getDoc(pr);
      const data = ps.exists() ? ps.data() : null;
      let nextProfile = null;
      let nextInvalid = false;
      let sortedRecords = [];
      if (data) {
        nextInvalid = hasInvalidCommunityId(data);
        nextProfile = nextInvalid ? data : normalizeCommunityProfile(data);
        const savedCode = typeof data.participantCode === 'string' ? data.participantCode.trim() : '';
        const localCode = (localStorage.getItem(SK) || '').trim().toUpperCase();
        if (savedCode) {
          // localStorage の参加番号が書き換えられていても、登録済みの参加番号を使い続ける
          if (localCode && localCode !== savedCode.toUpperCase()) setNotice(MSG_CODE_LOCKED);
          localStorage.setItem(SK, savedCode);
          setCode(savedCode);
        }
        const rs = await getDocs(collection(pr, 'records'));
        sortedRecords = rs.docs
          .map(x => ({ id: x.id, ...x.data() }))
          .sort((a, b) => (b.recordDate || '').localeCompare(a.recordDate || '') || (tsToMs(b.createdAt) || 0) - (tsToMs(a.createdAt) || 0));

        if (restoreShare) {
          const currentLifeDate = today();
          const todayRec = sortedRecords.find(r => r.recordDate === currentLifeDate) || null;
          if (todayRec && resolveEffectiveShareStatus(todayRec, currentLifeDate) === 'pending') {
            const draft = buildShareDraftFromRecord(todayRec);
            if (draft) {
              let alreadySharedPostId = null;
              try {
                const candidatePostId = makePostId(uid, todayRec.id);
                const postSnap = await getDoc(doc(db, 'publicPostsV4', candidatePostId));
                if (postSnap.exists() && postSnap.data()?.ownerUid === uid) {
                  alreadySharedPostId = candidatePostId;
                }
              } catch (postCheckErr) {
                console.warn('share-restore-post-check-skipped', postCheckErr?.code || postCheckErr?.message);
              }
              if (alreadySharedPostId) {
                sortedRecords = sortedRecords.map(r => (
                  r.id === todayRec.id
                    ? { ...r, shareStatus: 'shared', sharedPostId: alreadySharedPostId }
                    : r
                ));
                void updateDoc(doc(db, 'participantsV4', uid, 'records', todayRec.id), {
                  ownerUid: uid,
                  shareStatus: 'shared',
                  sharedPostId: alreadySharedPostId,
                  shareDecidedAt: serverTimestamp(),
                  updatedAt: serverTimestamp()
                }).catch(syncErr => console.warn('share-status-sync-failed', syncErr?.code || syncErr?.message));
              } else {
                setShareDraft(draft);
                setShareError('');
                setFlow('share-confirm');
              }
            }
          }
        }
        setRecords(sortedRecords);
      }
      setProfileInvalid(nextInvalid);
      setProfile(nextProfile);
      setLoadFailed(false);
      setProfileLoaded(true);
    } catch (e) {
      console.error('profile-load-failed', {
        code: e?.code,
        message: e?.message,
        stack: e?.stack,
        communityId: profile?.communityId,
        studyPhase: profile?.studyPhase,
        cohortId: profile?.cohortId
      });
      logError('read', 'loadAll', e);
      // 読み込み失敗時に新規登録画面へ進むと既存プロフィールを上書きしうるため、再読み込みを促す
      if (!profileLoaded) setLoadFailed(true);
      msg(classifyFirebaseError(e, '読み込み'));
    } finally {
      if (!silent) setInitialLoading(false);
    }
  }

  function enter() {
    if (profile) { setEntryError(MSG_CODE_LOCKED); return; }
    const c = cleanCode(codeIn);
    if (c.length < 3) { setEntryError(MSG_INVALID_CODE); return; }
    setEntryError('');
    setSelectedTeam('');
    setCode(c);
  }

  function confirmTeam(teamId) {
    if (profile) { setNotice(MSG_CODE_LOCKED); return; }
    if (!SELECTABLE_TEAM_IDS.includes(teamId)) return;
    setSelectedTeam(teamId);
  }

  async function onboard(v) {
    try {
      const c = cleanCode(code);
      if (c.length < 3) {
        setCode('');
        setSelectedTeam('');
        setEntryError(MSG_INVALID_CODE);
        return;
      }
      if (!SELECTABLE_TEAM_IDS.includes(selectedTeam)) {
        setSelectedTeam('');
        return;
      }
      const team = TEAM_CONFIGS[selectedTeam];
      const ref = doc(db, 'participantsV4', uid);
      const existing = await getDoc(ref);
      if (existing.exists()) {
        // 既存プロフィールは上書きしない（参加番号・チームの変更防止）
        setNotice(MSG_CODE_LOCKED);
        await loadAll();
        return;
      }
      const intentions = cleanList(v.intentions);
      const excuses = cleanList(v.excuses);
      const base = {
        ownerUid: uid,
        participantCode: c,
        communityId: team.communityId,
        studyPhase: team.studyPhase,
        cohortId: team.cohortId,
        customExcuses: excuses,
        preferredDailyIntentions: intentions,
        preferredExcuses: excuses,
        savedFirstSteps: [],
        appVersion: APP_VERSION
      };
      await setDoc(ref, { ...base, consentedAt: serverTimestamp(), createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      localStorage.setItem(SK, c);
      setCode(c);
      setSelectedTeam('');
      setProfileInvalid(false);
      setProfile(normalizeCommunityProfile(base));
    } catch (e) {
      console.error('profile-update-failed', {
        operation: 'onboard',
        code: e?.code,
        message: e?.message,
        stack: e?.stack,
        communityId: selectedTeam || null
      });
      logError('write', 'onboard', e);
      msg(classifyFirebaseError(e, '登録'));
    }
  }

  async function savePrefs(v) {
    try {
      const intentions = cleanList(v.intentions);
      const excuses = cleanList(v.excuses);
      const updates = {
        preferredDailyIntentions: intentions,
        preferredExcuses: excuses,
        customExcuses: cleanList([...cleanList(profile.customExcuses), ...excuses]).slice(0, 20),
        appVersion: APP_VERSION
      };
      await updateDoc(doc(db, 'participantsV4', uid), { ...updates, updatedAt: serverTimestamp() });
      setProfile(p => ({ ...p, ...updates }));
    } catch (e) {
      console.error('profile-update-failed', {
        operation: 'savePrefs',
        code: e?.code,
        message: e?.message,
        stack: e?.stack,
        communityId: profile?.communityId,
        studyPhase: profile?.studyPhase,
        cohortId: profile?.cohortId
      });
      logError('write', 'savePrefs', e);
      msg(classifyFirebaseError(e, '保存'));
    }
  }

  const pending = records.find(r => !normalizeReview(r).actionStatus) || null;
  const latestReviewed = records.find(r => !!normalizeReview(r).actionStatus) || null;
  const todayRecord = records.find(r => r.recordDate === today()) || null;
  const current = demoMode ? pending : todayRecord;
  const pendingLocked = isReviewLocked(pending, demoMode);
  const planBlocked = !demoMode && !!todayRecord;

  function openPlan() {
    if (planBlocked) return;
    setFlow('plan');
    logEvent('plan_opened');
  }

  async function savePlan(v) {
    if (savingPlan || savingRef.current) return;
    const intention = (v.intention || '').trim(), excuse = (v.excuse || '').trim(), step = (v.step || '').trim();
    if (!intention || intention.length > LIMITS.intention || !excuse || excuse.length > LIMITS.excuse || !step || step.length > LIMITS.step) return;
    savingRef.current = true;
    setSavingPlan(true);
    try {
      const now = new Date();
      const lifeDate = getLifeDate(now);
      if (!demoMode && records.some(r => r.recordDate === lifeDate)) { msg('今日の作戦は記録済みです。'); setFlow(null); return; }
      const id = demoMode ? `${lifeDate}-${now.getTime()}` : lifeDate;
      const ref = doc(db, 'participantsV4', uid, 'records', id);
      if (!demoMode) {
        const existing = await getDoc(ref);
        if (existing.exists()) {
          const existingRec = { id: existing.id, ...existing.data() };
          if (resolveEffectiveShareStatus(existingRec, lifeDate) === 'pending') {
            const draft = buildShareDraftFromRecord(existingRec);
            if (draft) {
              setShareDraft(draft);
              setShareError('');
              setFlow('share-confirm');
              void loadAll({ silent: true, restoreShare: false });
              return;
            }
          }
          msg('今日の作戦は記録済みです。');
          setFlow(null);
          void loadAll({ silent: true, restoreShare: false });
          return;
        }
      }
      const okSource = s => (s === 'preset' || s === 'history' ? s : 'custom');
      const dailyIntentionSource = okSource(v.intentionSource);
      const excuseSource = okSource(v.excuseSource);
      const stepSource = okSource(v.stepSource);
      const sec = Math.floor((now.getTime() - sessionStart.current.getTime()) / 1000);
      const sessionDurationSeconds = Number.isInteger(sec) && sec >= 0 && sec < 86400 ? sec : null;
      const availMs = Math.max(getNextLifeDayStart(now).getTime(), now.getTime() + 6 * HOUR_MS);
      const d = {
        ownerUid: uid,
        participantCode: code,
        ...cohortFieldsOf(profile),
        appVersion: APP_VERSION,
        recordDate: lifeDate,
        lifeDayStart: Timestamp.fromDate(getLifeDayStart(now)),
        dailyIntentionText: intention,
        dailyIntentionSource,
        predictedExcuse: excuse,
        excuseSource,
        firstStepText: step,
        stepSource,
        shareStatus: 'pending',
        sharedPostId: null,
        shareDecidedAt: null,
        actionStatus: null,
        startMethod: null,
        reviewMemo: null,
        outcomeStatus: null,
        predictionMatched: null,
        actualExcuse: null,
        actualExcuseSource: null,
        sessionStartedAt: Timestamp.fromDate(sessionStart.current),
        planStartedAt: Timestamp.fromDate(v.planStartedAt),
        planCompletedAt: serverTimestamp(),
        sessionDurationSeconds,
        reviewAvailableAt: Timestamp.fromDate(new Date(availMs)),
        reviewStartedAt: null,
        reviewCompletedAt: null,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      };
      await setDoc(ref, d);

      const savedLocalRecord = {
        id,
        ...d,
        planCompletedAt: Timestamp.now(),
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now()
      };
      setRecords(prev => [savedLocalRecord, ...prev.filter(r => r.id !== id)]);

      // 作戦保存成功直後に共有確認画面へ遷移する（loadAll / loadCommunity を待たない）
      setShareDraft({
        recordId: id,
        dailyIntentionText: intention,
        excuseText: excuse,
        firstStepText: step,
        sharedPostId: null
      });
      setShareError('');
      setFlow('share-confirm');
      msg('今日の作戦を記録しました。');

      const prevSavedSteps = cleanList(profile.savedFirstSteps);
      const nextSavedSteps = isExcludedStepCandidate(step)
        ? prevSavedSteps.slice(0, 20)
        : cleanList([step, ...prevSavedSteps]).slice(0, 20);
      const updates = {
        appVersion: APP_VERSION,
        savedDailyIntentions: cleanList([intention, ...cleanList(profile.savedDailyIntentions)]).slice(0, 20),
        customExcuses: cleanList([excuse, ...cleanList(profile.customExcuses)]).slice(0, 20),
        savedFirstSteps: nextSavedSteps
      };
      setProfile(p => (p ? { ...p, ...updates } : p));
      void updateDoc(doc(db, 'participantsV4', uid), { ...updates, updatedAt: serverTimestamp() })
        .catch(prefErr => {
          console.error('profile-update-failed', {
            operation: 'savePlanCandidateUpdate',
            code: prefErr?.code,
            message: prefErr?.message,
            stack: prefErr?.stack,
            communityId: profile?.communityId,
            studyPhase: profile?.studyPhase,
            cohortId: profile?.cohortId
          });
          logError('write', 'savePlanCandidateUpdate', prefErr);
        });
      void logEvent('plan_completed', { recordId: id });
    } catch (e) {
      console.error('profile-update-failed', {
        operation: 'savePlan',
        code: e?.code,
        message: e?.message,
        stack: e?.stack,
        communityId: profile?.communityId,
        studyPhase: profile?.studyPhase,
        cohortId: profile?.cohortId
      });
      logError('write', 'savePlan', e);
      msg(classifyFirebaseError(e, '記録'));
    } finally {
      savingRef.current = false;
      setSavingPlan(false);
    }
  }

  async function publishExcuse(share) {
    if (!shareDraft || sharingPost || decidingShare || shareBusyRef.current) return;
    shareBusyRef.current = true;

    const recordId = shareDraft.recordId;
    const recordRef = doc(db, 'participantsV4', uid, 'records', recordId);

    if (!share) {
      setDecidingShare(true);
      setShareError('');
      try {
        await updateDoc(recordRef, {
          ownerUid: uid,
          shareStatus: 'skipped',
          sharedPostId: null,
          shareDecidedAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
        setRecords(prev => prev.map(r => (
          r.id === recordId
            ? { ...r, shareStatus: 'skipped', sharedPostId: null, shareDecidedAt: Timestamp.now(), updatedAt: Timestamp.now() }
            : r
        )));
        setShareError('');
        setShareDraft(null);
        setFlow(null);
        setTab('home');
      } catch (e) {
        console.error('share-skip-failed', {
          code: e?.code,
          message: e?.message,
          stack: e?.stack,
          recordId
        });
        logError('write', 'skipShare', e);
        const errMsg = '共有できませんでした。時間をおいて再度お試しください。';
        setShareError(errMsg);
        msg(errMsg);
      } finally {
        shareBusyRef.current = false;
        setDecidingShare(false);
      }
      return;
    }

    const normalized = profile && !profileInvalid && !hasInvalidCommunityId(profile)
      ? normalizeCommunityProfile(profile)
      : null;
    const team = getEffectiveTeam(normalized);
    const textIntention = (shareDraft.dailyIntentionText ?? shareDraft.intention ?? '').trim();
    const textExcuse = (shareDraft.excuseText ?? shareDraft.predictedExcuse ?? shareDraft.excuse ?? '').trim();
    const textStep = (shareDraft.firstStepText ?? shareDraft.step ?? '').trim();

    if (
      !uid
      || !profile
      || !normalized
      || !team.isValid
      || !VALID_COMMUNITY_IDS.includes(normalized.communityId)
      || !normalized.studyPhase
      || !normalized.cohortId
      || !recordId
      || !textIntention
      || !textExcuse
      || !textStep
    ) {
      const invalidErr = { code: 'invalid-profile', message: 'Profile or post payload validation failed' };
      console.error('community-share-failed', {
        code: invalidErr.code,
        message: invalidErr.message,
        communityId: profile?.communityId,
        studyPhase: profile?.studyPhase,
        cohortId: profile?.cohortId
      });
      const uiMsg = classifyFirebaseError(invalidErr, '共有');
      setShareError(uiMsg);
      msg(uiMsg);
      shareBusyRef.current = false;
      return;
    }

    setSharingPost(true);
    setShareError('');
    try {
      const postId = makePostId(uid, recordId);
      const postRef = doc(db, 'publicPostsV4', postId);

      // 1. publicPostsV4 へ決定的IDで投稿作成（既に存在すれば重複投稿を作らず records 更新へ進む）
      let postCreatedOrExists = shareDraft.sharedPostId === postId;
      if (!postCreatedOrExists) {
        try {
          await setDoc(postRef, {
            ownerUid: uid,
            recordId,
            participantCode: normalized.participantCode || code,
            communityId: normalized.communityId,
            studyPhase: normalized.studyPhase,
            cohortId: normalized.cohortId,
            dailyIntentionText: textIntention,
            goalText: textIntention,
            predictedExcuse: textExcuse,
            excuseText: textExcuse,
            firstStepText: textStep,
            isVisible: true,
            appVersion: APP_VERSION,
            createdAt: serverTimestamp(),
            hiddenAt: null
          }, { merge: false });
          postCreatedOrExists = true;
        } catch (postErr) {
          try {
            const existingPostSnap = await getDoc(postRef);
            if (existingPostSnap.exists() && existingPostSnap.data()?.ownerUid === uid) {
              postCreatedOrExists = true;
            }
          } catch (recheckErr) {
            console.warn('share-post-recheck-failed', recheckErr?.code || recheckErr?.message);
          }
          if (!postCreatedOrExists) {
            console.error('community-share-failed', {
              code: postErr?.code,
              message: postErr?.message,
              stack: postErr?.stack,
              communityId: normalized.communityId,
              studyPhase: normalized.studyPhase,
              cohortId: normalized.cohortId
            });
            logError('share', 'publishExcuse', postErr);
            const shortErr = '共有できませんでした。時間をおいて再度お試しください。';
            setShareError(shortErr);
            msg(shortErr);
            return;
          }
        }
      }

      setShareDraft(prev => (prev ? { ...prev, sharedPostId: postId } : prev));
      console.info('community-share-succeeded', {
        postId,
        recordId,
        communityId: normalized.communityId,
        studyPhase: normalized.studyPhase,
        cohortId: normalized.cohortId
      });

      // 2. 投稿作成成功後、元の records を shared へ更新
      try {
        await updateDoc(recordRef, {
          ownerUid: uid,
          shareStatus: 'shared',
          sharedPostId: postId,
          shareDecidedAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
      } catch (recErr) {
        console.error('share-status-update-failed', {
          code: recErr?.code,
          message: recErr?.message,
          stack: recErr?.stack,
          recordId,
          postId
        });
        logError('write', 'publishExcuseRecordStatus', recErr);
        const retryMsg = '共有できませんでした。時間をおいて再度お試しください。';
        setShareError(retryMsg);
        msg(retryMsg);
        return;
      }

      setRecords(prev => prev.map(r => (
        r.id === recordId
          ? { ...r, shareStatus: 'shared', sharedPostId: postId, shareDecidedAt: Timestamp.now(), updatedAt: Timestamp.now() }
          : r
      )));
      void logEvent('post_shared', { recordId, postId });

      // 3. 共有確認画面を閉じてホームへ戻る（一覧読込みの完了を待たない）
      setShareDraft(null);
      setFlow(null);
      setTab('home');
      msg('共有しました。');

      // 4. 投稿一覧をバックグラウンドで非同期更新
      void refreshCommunitySafely(normalized);
    } finally {
      shareBusyRef.current = false;
      setSharingPost(false);
    }
  }

  async function openReview(targetRecord = null) {
    const target = targetRecord && targetRecord.id ? targetRecord : pending;
    if (!target || !uid || (target.ownerUid && target.ownerUid !== uid)) return;
    const isUnreviewed = !normalizeReview(target).actionStatus;
    if (isUnreviewed && isReviewLocked(target, demoMode)) return;
    setReviewTarget(target);
    setFlow('review');
    reviewOpenedAt.current = new Date();
    reviewStartSaved.current = !!target.reviewStartedAt;
    logEvent('review_opened', { recordId: target.id });
    if (!target.reviewStartedAt) {
      try {
        const startPatch = {
          ownerUid: uid,
          reviewStartedAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        };
        if ('actionResult' in target && target.actionResult == null) startPatch.actionResult = deleteField();
        if ('alternativeActionText' in target && target.alternativeActionText == null) startPatch.alternativeActionText = deleteField();
        await updateDoc(doc(db, 'participantsV4', uid, 'records', target.id), startPatch);
        reviewStartSaved.current = true;
      } catch (e) {
        logError('write', 'reviewStart', e);
      }
    }
  }

  async function saveReview(v) {
    const target = reviewTarget || pending;
    if (savingReview || savingRef.current || !target || !target.id) return false;
    if (!uid || (target.ownerUid && target.ownerUid !== uid)) {
      msg('記録を更新する権限がありません。');
      return false;
    }
    const actionStatus = v.actionStatus;
    if (!VALID_ACTION_STATUSES.includes(actionStatus)) return false;
    if (actionStatus === 'acted' && !VALID_START_METHODS.includes(v.startMethod)) return false;
    if (actionStatus === 'not_acted') {
      if (!['yes', 'no', 'unknown'].includes(v.predictionMatched)) return false;
      if (v.predictionMatched === 'no' && !(v.actualExcuse || '').trim()) return false;
    }
    const memoRaw = (v.reviewMemo || '').trim();
    if (memoRaw.length > LIMITS.memo) return false;

    savingRef.current = true;
    setSavingReview(true);
    try {
      const saved = cleanList([...listOf(profile.preferredExcuses), ...listOf(profile.customExcuses)]);
      const reviewMemo = memoRaw ? memoRaw : null;
      const startMethod = actionStatus === 'acted' ? v.startMethod : null;
      const predictionMatched = actionStatus === 'not_acted' ? (v.predictionMatched || null) : null;
      const actual = actionStatus === 'not_acted' && predictionMatched === 'no' ? (v.actualExcuse || '').trim() : null;
      const actualExcuseSource = actual
        ? (saved.includes(actual) ? 'saved' : EXCUSES.includes(actual) ? 'preset' : 'custom')
        : null;

      const data = {
        ownerUid: uid,
        actionStatus,
        startMethod,
        reviewMemo,
        predictionMatched,
        actualExcuse: actual || null,
        actualExcuseSource,
        actionResult: deleteField(),
        alternativeActionText: deleteField(),
        reviewCompletedAt: serverTimestamp(),
        reviewedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        appVersion: APP_VERSION
      };
      if (actionStatus !== 'not_acted') data.selfBlameAfterNotStarted = deleteField();
      if (!reviewStartSaved.current && reviewOpenedAt.current) data.reviewStartedAt = Timestamp.fromDate(reviewOpenedAt.current);

      await updateDoc(doc(db, 'participantsV4', uid, 'records', target.id), data);

      setRecords(prev => prev.map(r => {
        if (r.id !== target.id) return r;
        const next = {
          ...r,
          ownerUid: uid,
          actionStatus,
          startMethod,
          reviewMemo,
          predictionMatched,
          actualExcuse: actual || null,
          actualExcuseSource,
          reviewedAt: Timestamp.now(),
          updatedAt: Timestamp.now(),
          appVersion: APP_VERSION
        };
        delete next.actionResult;
        delete next.alternativeActionText;
        if (actionStatus !== 'not_acted') delete next.selfBlameAfterNotStarted;
        return next;
      }));

      if (actionStatus === 'not_acted' && v.addActualToLibrary && actual) {
        try {
          const xs = cleanList([actual, ...listOf(profile.customExcuses)]).slice(0, 20);
          await updateDoc(doc(db, 'participantsV4', uid), { customExcuses: xs, updatedAt: serverTimestamp() });
          setProfile(p => ({ ...p, customExcuses: xs }));
        } catch (e) {
          console.error('profile-update-failed', {
            operation: 'addActualToLibrary',
            code: e?.code,
            message: e?.message,
            stack: e?.stack,
            communityId: profile?.communityId,
            studyPhase: profile?.studyPhase,
            cohortId: profile?.cohortId
          });
          logError('write', 'addActualToLibrary', e);
        }
      }
      logEvent('review_completed', { recordId: target.id });
      await loadAll({ silent: true, restoreShare: false });
      setReviewTarget(null);
      setFlow(null);
      setTab('home');
      msg('振り返りを記録しました。');
      return true;
    } catch (e) {
      console.error('saveReview error:', e?.code, e?.message, e);
      logError('write', 'saveReview', e);
      msg('記録できませんでした。');
      return false;
    } finally {
      savingRef.current = false;
      setSavingReview(false);
    }
  }

  async function refreshCommunitySafely(targetProfile = profile) {
    try {
      await loadCommunity(targetProfile);
    } catch (e) {
      console.error('community-refresh-failed', e?.code, e?.message);
    }
  }

  async function loadCommunity(targetProfile = profile) {
    if (import.meta.env.DEV) console.count('loadCommunity called');
    const reqId = ++communityReqSeqRef.current;
    // 有効なチーム情報がないプロフィールでは、全件取得を行わず不整合エラーを明示する
    const isInvalid = !targetProfile || profileInvalid || hasInvalidCommunityId(targetProfile);
    const normalized = !isInvalid ? normalizeCommunityProfile(targetProfile) : null;
    const team = getEffectiveTeam(normalized);
    if (!team.isValid) {
      setPosts([]);
      const invalidErr = { code: 'invalid-profile', message: 'Invalid community profile' };
      console.error('community-load-failed', {
        code: invalidErr.code,
        message: invalidErr.message,
        communityId: targetProfile?.communityId,
        studyPhase: targetProfile?.studyPhase,
        cohortId: targetProfile?.cohortId
      });
      setCommunityError(classifyFirebaseError(invalidErr, '読み込み'));
      return;
    }
    setLoadingCommunity(true);
    setCommunityError('');
    try {
      // 同じ communityId の公開投稿だけを Firestore クエリで取得する（A/B/X を完全分離）
      const snap = await getDocs(query(
        collection(db, 'publicPostsV4'),
        where('communityId', '==', normalized.communityId),
        where('isVisible', '==', true),
        orderBy('createdAt', 'desc'),
        limit(50)
      ));
      const all = snap.docs.map(x => ({ id: x.id, ...x.data() }));
      await Promise.all(all.map(async p => {
        const counts = { wakaru: 0, sankou: 0, dekisou: 0 };
        let myReaction = null;
        try {
          const reactions = await getDocs(collection(db, 'publicPostsV4', p.id, 'reactions'));
          reactions.docs.forEach(x => {
            const d = x.data();
            const type = normalizeReactionType(d.type); // 旧seedはdekisouとして扱う
            if (type && counts[type] !== undefined) counts[type]++;
            if ((x.id === uid || d.ownerUid === uid) && type && counts[type] !== undefined) myReaction = type;
          });
        } catch (reactErr) {
          console.error('community-reactions-load-failed', {
            postId: p.id,
            code: reactErr?.code,
            message: reactErr?.message,
            stack: reactErr?.stack,
            communityId: normalized.communityId,
            studyPhase: normalized.studyPhase,
            cohortId: normalized.cohortId
          });
          logError('read', 'loadReactions', reactErr);
        }
        p.counts = counts;
        p.myReaction = myReaction;
      }));
      if (reqId !== communityReqSeqRef.current) return;
      setPosts(all.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0)));
      void logEvent('community_view', { once: true });
    } catch (e) {
      if (reqId !== communityReqSeqRef.current) return;
      console.error('community-load-failed', {
        code: e?.code,
        message: e?.message,
        stack: e?.stack,
        communityId: normalized.communityId,
        studyPhase: normalized.studyPhase,
        cohortId: normalized.cohortId
      });
      logError('read', 'loadCommunity', e);
      const shortErr = classifyFirebaseError(e, '読み込み');
      setCommunityError(shortErr);
      msg(shortErr);
    } finally {
      if (reqId === communityReqSeqRef.current) setLoadingCommunity(false);
    }
  }

  useEffect(() => {
    if (tab === 'community' && !flow && uid && profile) {
      void refreshCommunitySafely(profile);
    }
  }, [tab, flow, uid, !!profile, effectiveTeam.communityId]);

  async function react(post, reactionId) {
    if (!uid) { msg('認証が確認できませんでした。'); return; }
    if (!REACTIONS.some(r => r.id === reactionId)) return;
    // 同じチームの投稿にだけリアクションできる（Security Rules でも遮断）
    const team = getEffectiveTeam(profile);
    const postCommunityId = post.communityId || 'community_x';
    if (!team.isValid || profileInvalid || postCommunityId !== team.communityId) return;

    const prevMyReaction = post.myReaction;
    const prevCounts = { ...(post.counts || { wakaru: 0, sankou: 0, dekisou: 0 }) };
    const isSame = prevMyReaction === reactionId;
    const nextMyReaction = isSame ? null : reactionId;
    const nextCounts = { ...prevCounts };
    if (prevMyReaction && nextCounts[prevMyReaction] !== undefined) nextCounts[prevMyReaction] = Math.max(0, (nextCounts[prevMyReaction] || 0) - 1);
    if (!isSame && nextCounts[reactionId] !== undefined) nextCounts[reactionId] = (nextCounts[reactionId] || 0) + 1;

    // 楽観的UI更新
    setPosts(list => list.map(p => p.id === post.id ? { ...p, counts: nextCounts, myReaction: nextMyReaction } : p));

    const ref = doc(db, 'publicPostsV4', post.id, 'reactions', uid);
    try {
      if (isSame) {
        await deleteDoc(ref);
      } else {
        const data = { ownerUid: uid, type: reactionId, updatedAt: serverTimestamp() };
        if (!prevMyReaction) data.createdAt = serverTimestamp();
        await setDoc(ref, data, { merge: true });
      }
      logEvent(isSame ? 'reaction_removed' : prevMyReaction ? 'reaction_changed' : 'reaction_added', { postId: post.id, reactionType: reactionId });
    } catch (err) {
      console.error('community-reaction-failed', {
        postId: post.id,
        code: err?.code,
        message: err?.message,
        stack: err?.stack,
        communityId: profile?.communityId,
        studyPhase: profile?.studyPhase,
        cohortId: profile?.cohortId
      });
      logError('reaction', 'react', err);
      setPosts(list => list.map(p => p.id === post.id ? { ...p, counts: prevCounts, myReaction: prevMyReaction } : p));
      msg(classifyFirebaseError(err, 'リアクションの保存'));
    }
  }

  async function hidePost(post) {
    if (post.ownerUid !== uid) return;
    try {
      await updateDoc(doc(db, 'publicPostsV4', post.id), { isVisible: false, hiddenAt: serverTimestamp() });
      void logEvent('post_hidden', { postId: post.id });
      void refreshCommunitySafely(profile);
    } catch (e) {
      logError('write', 'hidePost', e);
      msg('取り消せませんでした。');
    }
  }

  const shell = (children, extra = {}) => <Shell demoMode={demoMode} toggleDemo={toggleDemo} toast={toast} notice={notice} closeNotice={() => setNotice('')} {...extra}>{children}</Shell>;

  if (!firebaseReady) return shell(<Card><h1>Firebase設定を確認してください</h1></Card>);
  if (authFailed) return shell(<Card><h1>接続できませんでした</h1><p className="muted">時間をおいて再読み込みしてください。</p></Card>);
  if (!ready) return shell(<Loading />);
  if (loadFailed) return shell(<Card><h1>読み込めませんでした</h1><p className="muted">通信状況を確認して、もう一度お試しください。</p><button className="primary" onClick={() => loadAll()}>再読み込み</button></Card>);
  if (!profileLoaded || initialLoading) return shell(<Loading />);
  if (!profile) {
    // 新規登録前：1. 参加番号入力 → 2. チーム選択（A/B） → 3. 最初の設定
    if (!code || cleanCode(code).length < 3) {
      return shell(<Entry value={codeIn} setValue={v => { setCodeIn(v); if (entryError) setEntryError(''); }} enter={enter} error={entryError} />);
    }
    if (!selectedTeam || !SELECTABLE_TEAM_IDS.includes(selectedTeam)) {
      return shell(<TeamSelect code={code} onConfirm={confirmTeam} onBack={() => { setCode(''); setSelectedTeam(''); }} />);
    }
    return shell(<Onboard submit={onboard} />);
  }
  if (needsPrefs(profile)) return shell(<PreferenceSetup profile={profile} submit={savePrefs} />);
  const activeReviewItem = reviewTarget
    ? (records.find(r => r.id === reviewTarget.id) || reviewTarget)
    : (pending && !pendingLocked ? pending : null);
  if (flow === 'plan') return shell(<Plan profile={profile} records={records} save={savePlan} saving={savingPlan} back={() => setFlow(null)} />);
  if (flow === 'share-confirm' && shareDraft) return shell(<PublicExcuse draft={shareDraft} publish={publishExcuse} sharingPost={sharingPost} decidingShare={decidingShare} error={shareError} />);
  if (flow === 'review' && activeReviewItem) return shell(<Review item={activeReviewItem} profile={profile} save={saveReview} saving={savingReview} back={() => { setReviewTarget(null); setFlow(null); }} />);
  return (
    <Shell demoMode={demoMode} toggleDemo={toggleDemo} profile={profile} toast={toast} notice={notice} closeNotice={() => setNotice('')}>
      <div className="page">
        {tab === 'home' && <Home pending={pending} latestReviewed={latestReviewed} pendingLocked={pendingLocked} current={current} planBlocked={planBlocked} review={openReview} plan={openPlan} />}
        {tab === 'excuses' && <MyRecords records={records} profile={profile} editReview={openReview} />}
        {tab === 'community' && (
          <Community
            posts={posts}
            uid={uid}
            react={react}
            hidePost={hidePost}
            communityReady={effectiveTeam.isValid && !profileInvalid}
            loadingCommunity={loadingCommunity}
            error={communityError}
            retry={() => loadCommunity()}
          />
        )}
      </div>
      <Nav tab={tab} setTab={setTab} />
    </Shell>
  );
}

function Shell({ children, demoMode, toggleDemo, toast, notice, closeNotice }) {
  return (
    <div className="shell">
      <header>
        <b>みんだめ</b>
        <button type="button" className="demo-toggle" onClick={toggleDemo} title="デモモード切替">
          {demoMode ? <span className="demo-badge">DEMO</span> : <span className="demo-off">●</span>}
        </button>
      </header>
      {notice && (
        <div className="notice app-notice" role="alert">
          <p className="pre-line">{notice}</p>
          {closeNotice && <button type="button" className="notice-close" onClick={closeNotice}>閉じる</button>}
        </div>
      )}
      <main>{children}</main>
      {toast && <div className="toast pre-line">{toast}</div>}
    </div>
  );
}

function Card({ children, className = '' }) { return <section className={'card ' + className}>{children}</section> }
function Loading() { return <div className="center"><div className="loader" /><p>記録を確認しています</p></div> }

function Entry({ value, setValue, enter, error }) {
  return (
    <div className="entry">
      <p className="eyebrow">今日の言い訳と一歩</p>
      <h1>みんだめ</h1>
      <label>参加番号<input value={value} onChange={e => setValue(e.target.value)} placeholder="案内された参加番号" autoCapitalize="characters" autoComplete="off" inputMode="text" aria-invalid={!!error} aria-describedby={error ? 'entry-error' : undefined} /></label>
      {error && <p id="entry-error" className="field-error pre-line" role="alert">{error}</p>}
      <button className="primary" onClick={enter}>はじめる</button>
      <small>本名や学籍番号は入力しないでください。</small>
    </div>
  );
}

function TeamSelect({ code, onConfirm, onBack }) {
  const [picked, setPicked] = useState('');
  const [confirming, setConfirming] = useState(false);
  const pickedTeam = SELECTABLE_TEAM_IDS.includes(picked) ? TEAM_CONFIGS[picked] : null;
  return (
    <div className="stack">
      <button type="button" className="back" onClick={onBack}>← 参加番号を修正する</button>
      <p className="eyebrow">参加番号：{code}</p>
      <h1>案内されたチームを選んでください</h1>
      <Card>
        <div className="choices" role="radiogroup" aria-label="案内されたチーム">
          {SELECTABLE_TEAM_IDS.map(id => {
            const t = TEAM_CONFIGS[id];
            const selected = picked === id;
            return (
              <label key={id} className={selected ? 'choice radio-label on' : 'choice radio-label'}>
                <input
                  type="radio"
                  name="teamSelect"
                  value={id}
                  checked={selected}
                  disabled={confirming}
                  onChange={() => { setPicked(id); setConfirming(false); }}
                />
                <span>{t.label}</span>
              </label>
            );
          })}
        </div>
        <p className="muted pre-line team-note">
          {'メールまたはLINEで案内されたチームを選んでください。\n分からない場合は登録せず、研究担当者へご連絡ください。'}
        </p>
      </Card>
      {!confirming ? (
        <button
          type="button"
          className="primary"
          disabled={!pickedTeam}
          onClick={() => setConfirming(true)}
        >このチームで登録する</button>
      ) : (
        <Card className="confirm-box" aria-live="polite">
          <p className="pre-line">
            <strong>{`${pickedTeam.label}で登録します。\n登録後は自分で変更できません。`}</strong>
          </p>
          <div className="confirm-actions">
            <button type="button" className="primary" onClick={() => onConfirm(picked)}>確定して次へ</button>
            <button type="button" className="secondary" onClick={() => setConfirming(false)}>選び直す</button>
          </div>
        </Card>
      )}
    </div>
  );
}

const between = a => a.length >= 1 && a.length <= MAX_CHOICES;

function MultiPick({ title, hint, presets, value, setValue, maxLength, placeholder }) {
  const [extra, setExtra] = useState('');
  const [notice, setNotice] = useState('');
  const full = value.length >= MAX_CHOICES;
  const tryAdd = x => {
    if (value.includes(x)) return true;
    if (full) { setNotice(`選べるのは${MAX_CHOICES}個までです。ほかを選ぶときは、選択中のものを外してください。`); return false; }
    setNotice('');
    setValue([...value, x]);
    return true;
  };
  const toggle = x => {
    if (value.includes(x)) { setNotice(''); setValue(value.filter(v => v !== x)); }
    else tryAdd(x);
  };
  const add = () => {
    const x = extra.trim().slice(0, maxLength);
    if (!x) return;
    if (tryAdd(x)) setExtra('');
  };
  return (
    <Card>
      <div className="count-head">
        <h2>{title}</h2>
        <b>{value.length}/{MAX_CHOICES}</b>
      </div>
      {hint && <p className="muted">{hint}</p>}
      <div className="chips">
        {presets.map(x => (
          <button key={x} type="button" className={value.includes(x) ? 'chip on' : 'chip'} aria-pressed={value.includes(x)} onClick={() => toggle(x)}>{x}</button>
        ))}
      </div>
      <div className="add-row">
        <input value={extra} onChange={e => setExtra(e.target.value)} placeholder={placeholder} maxLength={maxLength} />
        <button type="button" className="secondary" disabled={!extra.trim()} onClick={add}>追加</button>
      </div>
      {notice && <p className="notice" role="status">{notice}</p>}
      {value.length > 0 && (
        <div className="selected-list">
          {value.map(x => <button key={x} type="button" onClick={() => toggle(x)}>{x}<span>×</span></button>)}
        </div>
      )}
    </Card>
  );
}

function PreferencePickers({ intentions, setIntentions, excuses, setExcuses }) {
  return (
    <>
      <MultiPick
        title="日常の中で「できたらいいな」とよく思うこと（1〜3個）"
        hint="毎日の質問で、ここで選んだものが候補として表示されます。自分で書いて追加することもできます。"
        presets={INTENTION_PRESETS} value={intentions} setValue={setIntentions}
        maxLength={LIMITS.intention} placeholder="自分で書く（例：机の上を片付けたい）"
      />
      <MultiPick
        title="よくある言い訳（1〜3個）"
        hint="候補から選んでも、自分で書いてもかまいません。"
        presets={EXCUSES} value={excuses} setValue={setExcuses}
        maxLength={LIMITS.excuse} placeholder="自分で書く（例：時間がない）"
      />
    </>
  );
}

function Onboard({ submit }) {
  const [ok, setOk] = useState(false);
  const [intentions, setIntentions] = useState([]);
  const [excuses, setExcuses] = useState([]);
  return (
    <div className="stack">
      <h1>最初の設定</h1>
      <Card>
        <p>毎日、その日にできたらいいなと思うことを1つ決めます。同じことでも別のことでもかまいません。</p>
      </Card>
      <Card>
        <label className="check">
          <input type="checkbox" checked={ok} onChange={e => setOk(e.target.checked)} />
          操作記録を研究データとして利用する説明を読み、同意します
        </label>
      </Card>
      <PreferencePickers intentions={intentions} setIntentions={setIntentions} excuses={excuses} setExcuses={setExcuses} />
      <button className="primary" disabled={!ok || !between(intentions) || !between(excuses)} onClick={() => submit({ intentions, excuses })}>設定を保存</button>
    </div>
  );
}

// 既存利用者向け：preferredDailyIntentions / preferredExcuses が未設定のときだけ表示
function PreferenceSetup({ profile, submit }) {
  const [intentions, setIntentions] = useState(() => listOf(profile.preferredDailyIntentions).slice(0, MAX_CHOICES));
  const [excuses, setExcuses] = useState(() => {
    const pref = listOf(profile.preferredExcuses);
    return (pref.length ? pref : listOf(profile.customExcuses)).slice(0, MAX_CHOICES);
  });
  const [busy, setBusy] = useState(false);
  return (
    <div className="stack">
      <h1>追加の設定</h1>
      <Card>
        <p>毎日の質問で表示する候補を選びます。毎日、その日にできたらいいなと思うことを1つ決めます。同じことでも別のことでもかまいません。</p>
      </Card>
      <PreferencePickers intentions={intentions} setIntentions={setIntentions} excuses={excuses} setExcuses={setExcuses} />
      <button
        className="primary"
        disabled={busy || !between(intentions) || !between(excuses)}
        onClick={async () => { setBusy(true); await submit({ intentions, excuses }); setBusy(false); }}
      >設定を保存</button>
    </div>
  );
}

function TripleCard({ intention, excuse, step, badge = null }) {
  const title = (typeof intention === 'string' && intention.trim()) || '今日の作戦';
  const excuseText = typeof excuse === 'string' ? excuse.trim() : '';
  const stepText = (typeof step === 'string' && step.trim()) || '一歩は未登録';
  return (
    <div className="minimal-plan">
      <div className="minimal-plan-head">
        <h3 className="minimal-plan-title">{title}</h3>
        {badge}
      </div>
      <p className="minimal-plan-sentence">
        「{excuseText}」な時でも、<br />
        <strong>{stepText}</strong>ならできるかも。
      </p>
    </div>
  );
}

function Home({ pending, latestReviewed, pendingLocked, current, planBlocked, review, plan }) {
  const latestRev = latestReviewed ? normalizeReview(latestReviewed) : null;
  const latestMemo = latestReviewed
    ? (typeof latestReviewed.reviewMemo === 'string' && latestReviewed.reviewMemo.trim()
      ? latestReviewed.reviewMemo.trim()
      : (latestRev && latestRev.actionStatus === 'acted' && latestRev.startMethod === 'other_method' && latestReviewed.alternativeActionText) || '')
    : '';
  return (
    <div className="stack">
      <div>
        <p className="eyebrow">ホーム</p>
        <h1>今日の記録</h1>
      </div>
      <Card className={pending && !pendingLocked ? 'attention' : ''}>
        <h2>振り返り</h2>
        {pending ? (
          <>
            <p className="pair"><span>やりたい</span><b>{intentionOf(pending)}</b></p>
            <p className="pair"><span>一歩目</span><b>{pending.firstStepText}</b></p>
            {pendingLocked
              ? <p className="muted">振り返りは翌朝4:00からできます。</p>
              : <button className="primary" onClick={() => review()}>振り返る</button>}
          </>
        ) : latestReviewed ? (
          <>
            <div className="post-head">
              <strong>前回の振り返り</strong>
              <span className={`result-badge ${getReviewBadgeClass(latestReviewed)}`}>{getReviewLabel(latestReviewed)}</span>
            </div>
            <p className="pair"><span>やりたい</span><b>{intentionOf(latestReviewed)}</b></p>
            {latestMemo && (
              <p className="pair"><span>メモ</span><b>{latestMemo}</b></p>
            )}
            <button type="button" className="secondary" onClick={() => review(latestReviewed)}>振り返りを編集する</button>
          </>
        ) : (
          <p className="muted">振り返る記録はありません。</p>
        )}
      </Card>
      <Card className={current ? 'minimal-card' : ''}>
        {current ? (
          <>
            <TripleCard
              intention={intentionOf(current)}
              excuse={current.predictedExcuse}
              step={current.firstStepText}
              badge={<span className="done minimal-badge">記録済み</span>}
            />
            {!planBlocked && (
              <button className="primary minimal-card-cta" onClick={plan}>今日の作戦を考える</button>
            )}
          </>
        ) : (
          <>
            <h2>今日の作戦</h2>
            <p>今日、できたらいいなと思うことと、出てきそうな言い訳を出し、その言い訳があってもできそうな一歩を考えます。</p>
            <button className="primary" disabled={planBlocked} onClick={plan}>今日の作戦を考える</button>
          </>
        )}
      </Card>
    </div>
  );
}

const EMPTY_PICK = { text: '', pick: null };
// 候補をそのまま使えば候補の入力元、1文字でも編集したら custom
const pickSource = s => (s.pick && s.text.trim() === s.pick.text ? s.pick.source : 'custom');

function ChipPick({ id, title, hint, note, items, state, setState, maxLength, placeholder, example }) {
  const cur = state.text.trim();
  const list = items.slice(0, MAX_CANDIDATES);
  return (
    <Card>
      <h2><label htmlFor={id}>{title}</label></h2>
      {hint && <p id={`${id}-hint`} className="muted">{hint}</p>}
      <input
        id={id}
        value={state.text}
        onChange={e => { const v = e.target.value; setState(s => ({ ...s, text: v })); }}
        maxLength={maxLength}
        placeholder={list.length === 0 ? placeholder : '自分の言葉で入力'}
        aria-describedby={hint ? `${id}-hint` : undefined}
      />
      {note && <small className="muted example-hint">{note}</small>}
      {list.length > 0 ? (
        <div className="ref-box">
          <small className="ref-title">参考にする</small>
          <div className="chips ref-chips">
            {list.map(x => (
              <button
                key={x.text}
                type="button"
                className={cur === x.text ? 'chip chip-sm on' : 'chip chip-sm'}
                aria-pressed={cur === x.text}
                onClick={() => setState({ text: x.text, pick: x })}
              >
                {x.text}
              </button>
            ))}
          </div>
        </div>
      ) : (
        !note && example && <small className="muted example-hint">{example}</small>
      )}
    </Card>
  );
}

function Plan({ profile, records, save, saving, back }) {
  const [planStartedAt] = useState(() => new Date());
  const [intention, setIntention] = useState(EMPTY_PICK);
  const [excuse, setExcuse] = useState(EMPTY_PICK);
  const [step, setStep] = useState(EMPTY_PICK);
  const intentionItems = useMemo(
    () => buildCandidates(
      profile.preferredDailyIntentions,
      [...records.map(r => r.dailyIntentionText), ...listOf(profile.savedDailyIntentions)]
    ),
    [profile, records]
  );
  const excuseItems = useMemo(
    () => buildCandidates(
      profile.preferredExcuses,
      [...records.map(r => r.predictedExcuse), ...records.map(r => r.actualExcuse), ...listOf(profile.customExcuses)]
    ),
    [profile, records]
  );
  const stepItems = useMemo(() => {
    const usedSteps = cleanList(records.map(r => r.firstStepText)).filter(s => !isExcludedStepCandidate(s));
    const customSaved = listOf(profile.savedFirstSteps)
      .filter(s => (!STEPS.includes(s) || usedSteps.includes(s)) && !isExcludedStepCandidate(s));
    const preferred = listOf(profile.preferredFirstSteps).filter(s => !isExcludedStepCandidate(s));
    return buildCandidates(preferred, [...usedSteps, ...customSaved]);
  }, [profile, records]);
  const i = intention.text.trim(), e = excuse.text.trim(), s = step.text.trim();
  const valid = i && i.length <= LIMITS.intention && e && e.length <= LIMITS.excuse && s && s.length <= LIMITS.step;
  return (
    <div className="stack">
      <button className="back" onClick={back}>← ホームへ</button>
      <h1>今日の作戦</h1>
      <p className="muted">候補を参考にしながら、自分の言葉で書いてください。</p>
      <ChipPick
        id="plan-intention"
        title="今日、できたらいいなと思うことは？"
        hint="今日の生活の中で、少しでもできたらいいことを書いてください。"
        items={intentionItems} state={intention} setState={setIntention}
        maxLength={LIMITS.intention} placeholder="例：机の上を片付けたい"
        example="入力例：机の上を片付けたい／洗濯物をしまいたい／風呂に入りたい"
      />
      <ChipPick
        id="plan-excuse"
        title="それをやらないとしたら、どんな言い訳をしそう？"
        hint="始める前に、自分の中で出てきそうな言葉を書いてください。"
        items={excuseItems} state={excuse} setState={setExcuse}
        maxLength={LIMITS.excuse} placeholder="例：時間がない"
        example="入力例：どこから手をつけるか分からない／眠い・だるい／時間がない"
      />
      <ChipPick
        id="plan-method"
        title="その言い訳があっても、何ならできそう？"
        hint="今日のうちにできて、実行したかを後から判断できる小さな動作を書いてください。"
        note="例：ゴミを1つ捨てる／食器を1枚、流しへ運ぶ／必要な物を1つ出す"
        items={stepItems} state={step} setState={setStep}
        maxLength={LIMITS.step} placeholder="例：ゴミを1つ捨てる"
        example="入力例：ゴミを1つ捨てる／食器を1枚、流しへ運ぶ／必要な物を1つ出す"
      />
      {valid && (
        <Card>
          <h2>確認</h2>
          <TripleCard intention={i} excuse={e} step={s} />
        </Card>
      )}
      <button
        className="primary"
        disabled={!valid || saving}
        onClick={() => save({
          intention: i,
          excuse: e,
          step: s,
          intentionSource: pickSource(intention),
          excuseSource: pickSource(excuse),
          stepSource: pickSource(step),
          planStartedAt
        })}
      >記録する</button>
    </div>
  );
}

function PublicExcuse({ draft, publish, sharingPost, decidingShare, error }) {
  const intention = draft.dailyIntentionText || draft.goalText || draft.intention || '今日の作戦';
  const excuse = draft.excuseText || draft.predictedExcuse || draft.excuse || '';
  const step = draft.firstStepText || draft.step || '';
  const busy = sharingPost || decidingShare;
  return (
    <div className="stack">
      <p className="eyebrow">記録しました</p>
      <h1>今日の作戦</h1>
      <Card className="minimal-card">
        <TripleCard intention={intention} excuse={excuse} step={step} />
      </Card>
      <Card>
        <h2>匿名で共有する？（任意）</h2>
        <p className="muted">参加者に匿名で表示されます。個人が分かる内容が含まれていないか確認してください。</p>
      </Card>
      {error && <p className="field-error pre-line" role="alert">{error}</p>}
      <button type="button" className="primary" disabled={busy} onClick={() => publish(true)}>{sharingPost ? '共有しています...' : '匿名で共有する'}</button>
      <button type="button" className="secondary" disabled={busy} onClick={() => publish(false)}>{decidingShare ? '更新しています...' : '共有しない'}</button>
    </div>
  );
}

function Review({ item, profile, save, saving, back }) {
  const initial = normalizeReview(item);
  const [actionStatus, setActionStatus] = useState(initial.actionStatus || '');
  const [startMethod, setStartMethod] = useState(
    initial.actionStatus === 'acted' ? (initial.startMethod || '') : ''
  );
  const [match, setMatch] = useState(
    initial.actionStatus === 'not_acted' ? (item.predictionMatched || '') : ''
  );
  const [actual, setActual] = useState(
    initial.actionStatus === 'not_acted' && item.predictionMatched === 'no' ? (item.actualExcuse || '') : ''
  );
  const [reviewMemo, setReviewMemo] = useState(
    typeof item.reviewMemo === 'string'
      ? item.reviewMemo
      : (initial.actionStatus === 'acted' && initial.startMethod === 'other_method' && typeof item.alternativeActionText === 'string'
        ? item.alternativeActionText
        : '')
  );
  const [addActual, setAddActual] = useState(true);
  const [error, setError] = useState('');
  const memoRef = useRef(null);
  const actualRef = useRef(null);

  const actualOptions = useMemo(
    () => cleanList([...listOf(profile.preferredExcuses), ...listOf(profile.customExcuses)]).slice(0, MAX_CANDIDATES),
    [profile]
  );

  const chooseStatus = v => {
    setActionStatus(v);
    setError('');
    if (v !== 'acted') setStartMethod('');
    if (v !== 'not_acted') {
      setMatch('');
      setActual('');
    }
  };

  const handleSubmit = async e => {
    e.preventDefault();
    if (saving) return;
    if (!VALID_ACTION_STATUSES.includes(actionStatus)) {
      setError('actionStatus');
      return;
    }
    if (actionStatus === 'acted' && !VALID_START_METHODS.includes(startMethod)) {
      setError('startMethod');
      return;
    }
    if (actionStatus === 'not_acted') {
      if (!match) {
        setError('match');
        return;
      }
      if (match === 'no' && !actual.trim()) {
        setError('actual');
        if (actualRef.current) actualRef.current.focus();
        return;
      }
    }
    const memoTrimmed = reviewMemo.trim();
    if (memoTrimmed.length > LIMITS.memo) {
      setError('memoLength');
      if (memoRef.current) memoRef.current.focus();
      return;
    }
    setError('');
    try {
      const payload = {
        actionStatus,
        startMethod: actionStatus === 'acted' ? startMethod : null,
        reviewMemo: memoTrimmed || null,
        predictionMatched: actionStatus === 'not_acted' ? match : null,
        actualExcuse: actionStatus === 'not_acted' && match === 'no' ? actual.trim() : null,
        addActualToLibrary: actionStatus === 'not_acted' && match === 'no' && addActual
      };
      const ok = await save(payload);
      if (ok === false) setError('saveFailed');
    } catch (err) {
      console.error('Review submit error:', err?.code, err?.message, err);
      setError('saveFailed');
    }
  };

  return (
    <form className="stack" onSubmit={handleSubmit} noValidate>
      <button type="button" className="back" onClick={back}>← ホームへ</button>
      <h1>振り返り</h1>
      <Card>
        <p className="pair"><span>やりたい</span><b>{intentionOf(item)}</b></p>
        <p className="pair"><span>言い訳</span><b>{item.predictedExcuse}</b></p>
        <p className="pair"><span>一歩目</span><b>{item.firstStepText}</b></p>
      </Card>
      <Card>
        <h2 id="review-status-heading">前回『できたらいいな』と思ったことに対して、何か取り組めましたか？</h2>
        <div className="choices" role="radiogroup" aria-labelledby="review-status-heading">
          {ACTION_STATUS_OPTIONS.map(opt => {
            const selected = actionStatus === opt.value;
            return (
              <label key={opt.value} className={selected ? 'choice radio-label on' : 'choice radio-label'}>
                <input
                  type="radio"
                  name="actionStatus"
                  value={opt.value}
                  checked={selected}
                  onChange={() => chooseStatus(opt.value)}
                />
                <span>{opt.label}</span>
              </label>
            );
          })}
        </div>
        {error === 'actionStatus' && (
          <p className="field-error" role="alert">当てはまるものを1つ選んでください。</p>
        )}
      </Card>
      {actionStatus === 'acted' && (
        <Card>
          <h2 id="review-start-heading">取り掛かるとき、最初に決めた一歩から始めましたか？</h2>
          <div className="choices" role="radiogroup" aria-labelledby="review-start-heading">
            {START_METHOD_OPTIONS.map(opt => {
              const selected = startMethod === opt.value;
              return (
                <label key={opt.value} className={selected ? 'choice radio-label on' : 'choice radio-label'}>
                  <input
                    type="radio"
                    name="startMethod"
                    value={opt.value}
                    checked={selected}
                    onChange={() => {
                      setStartMethod(opt.value);
                      if (error === 'startMethod' || error === 'saveFailed') setError('');
                    }}
                  />
                  <span>{opt.label}</span>
                </label>
              );
            })}
          </div>
          {error === 'startMethod' && (
            <p className="field-error" role="alert">どちらか1つ選んでください。</p>
          )}
        </Card>
      )}
      {actionStatus === 'not_acted' && (
        <Card>
          <h2 id="review-match-heading">事前に予測した言い訳は、実際にも当てはまりましたか？</h2>
          <p className="muted">予測した言い訳：{item.predictedExcuse}</p>
          <div className="choices" role="radiogroup" aria-labelledby="review-match-heading">
            {[
              { value: 'yes', label: '当てはまった' },
              { value: 'no', label: '別の言い訳だった' },
              { value: 'unknown', label: 'よく分からない' }
            ].map(opt => {
              const selected = match === opt.value;
              return (
                <label key={opt.value} className={selected ? 'choice radio-label on' : 'choice radio-label'}>
                  <input
                    type="radio"
                    name="predictionMatched"
                    value={opt.value}
                    checked={selected}
                    onChange={() => {
                      setMatch(opt.value);
                      if (error === 'match' || error === 'actual' || error === 'saveFailed') setError('');
                    }}
                  />
                  <span>{opt.label}</span>
                </label>
              );
            })}
          </div>
          {error === 'match' && (
            <p className="field-error" role="alert">当てはまるものを1つ選んでください。</p>
          )}
          {match === 'no' && (
            <>
              <label htmlFor="actual-excuse-input">
                実際の言い訳
                <input
                  id="actual-excuse-input"
                  ref={actualRef}
                  value={actual}
                  maxLength={LIMITS.excuse}
                  onChange={e => {
                    setActual(e.target.value);
                    if (error === 'actual') setError('');
                  }}
                  placeholder="例：時間がなかった"
                  aria-required="true"
                  aria-invalid={error === 'actual'}
                  aria-describedby={error === 'actual' ? 'actual-excuse-error' : undefined}
                />
              </label>
              {error === 'actual' && (
                <p id="actual-excuse-error" className="field-error" role="alert">実際の言い訳を入力してください。</p>
              )}
              {actualOptions.length > 0 && (
                <div className="ref-box">
                  <small className="ref-title">参考にする</small>
                  <div className="chips ref-chips">
                    {actualOptions.map(x => (
                      <button key={x} type="button" className={actual.trim() === x ? 'chip chip-sm on' : 'chip chip-sm'} onClick={() => { setActual(x); if (error === 'actual') setError(''); }}>{x}</button>
                    ))}
                  </div>
                </div>
              )}
              <label className="check">
                <input type="checkbox" checked={addActual} onChange={e => setAddActual(e.target.checked)} />
                この言い訳を言い訳集にも追加する
              </label>
            </>
          )}
        </Card>
      )}
      {(actionStatus === 'acted' || actionStatus === 'not_acted') && (
        <Card>
          <h2>
            <label htmlFor="review-memo-input">
              {actionStatus === 'acted'
                ? '実際にしたことを、よければ教えてください（任意）'
                : 'その日の状況について、残しておきたいことがあれば教えてください（任意）'}
            </label>
          </h2>
          <p id="review-memo-hint" className="muted">
            本名や所属など、個人が特定できる情報は書かないでください。このメモは本人の非公開記録だけに保存され、匿名共有には表示されません。
          </p>
          <textarea
            id="review-memo-input"
            ref={memoRef}
            rows={3}
            value={reviewMemo}
            onChange={e => {
              setReviewMemo(e.target.value);
              if (error === 'memoLength' || error === 'saveFailed') setError('');
            }}
            placeholder={actionStatus === 'acted'
              ? '例：最初にコップを洗い、その後に皿も2枚洗った'
              : '例：今日は休息日にした／帰宅が遅くなり、明日に回した'}
            aria-invalid={error === 'memoLength' || reviewMemo.trim().length > LIMITS.memo}
            aria-describedby={error === 'memoLength' ? 'review-memo-hint review-memo-error' : 'review-memo-hint'}
          />
          <small className="char-count" aria-live="polite">{reviewMemo.trim().length} / {LIMITS.memo}文字</small>
          {error === 'memoLength' && (
            <p id="review-memo-error" className="field-error" role="alert">{LIMITS.memo}文字以内で入力してください。</p>
          )}
        </Card>
      )}
      {error === 'saveFailed' && (
        <p className="field-error" role="alert">保存できませんでした。入力内容は残っていますので、通信状況を確認してもう一度お試しください。</p>
      )}
      <button type="submit" className="primary" disabled={saving}>{saving ? '保存しています...' : '保存する'}</button>
    </form>
  );
}

function MyRecords({ records, profile, editReview }) {
  const [view, setView] = useState('history');
  const titleMap = {
    history: '振り返り履歴',
    reasons: '未着手の言い訳',
    steps: '取り組めた記録'
  };
  return (
    <div className="stack">
      <div>
        <p className="eyebrow">自分の記録</p>
        <h1>{titleMap[view]}</h1>
      </div>
      <div className="record-switch three">
        <button type="button" className={view === 'history' ? 'on' : ''} onClick={() => setView('history')}>履歴</button>
        <button type="button" className={view === 'reasons' ? 'on' : ''} onClick={() => setView('reasons')}>言い訳</button>
        <button type="button" className={view === 'steps' ? 'on' : ''} onClick={() => setView('steps')}>集計</button>
      </div>
      {view === 'history' && <RecordHistoryList records={records} editReview={editReview} />}
      {view === 'reasons' && <ReasonList records={records} profile={profile} />}
      {view === 'steps' && <StepList records={records} />}
    </div>
  );
}

function RecordHistoryList({ records, editReview }) {
  if (records.length === 0) {
    return <Card><p className="muted">まだ記録がありません。</p></Card>;
  }
  return (
    <>
      <p className="muted">これまでの作戦と振り返りの結果を確認・編集できます。</p>
      {records.map(r => {
        const rev = normalizeReview(r);
        const memo = typeof r.reviewMemo === 'string' && r.reviewMemo.trim()
          ? r.reviewMemo.trim()
          : (rev.actionStatus === 'acted' && rev.startMethod === 'other_method' && r.alternativeActionText) || '';
        return (
          <Card key={r.id}>
            <div className="post-head">
              <strong>{r.recordDate || '記録'}</strong>
              <span className={`result-badge ${getReviewBadgeClass(r)}`}>{getReviewLabel(r)}</span>
            </div>
            <p className="pair"><span>やりたい</span><b>{intentionOf(r)}</b></p>
            <p className="pair"><span>言い訳</span><b>{r.predictedExcuse || '—'}</b></p>
            <p className="pair"><span>一歩</span><b>{r.firstStepText || '—'}</b></p>
            {memo && (
              <p className="pair"><span>メモ</span><b>{memo}</b></p>
            )}
            {rev.actionStatus === 'not_acted' && r.predictionMatched === 'no' && r.actualExcuse && (
              <p className="pair"><span>実際の言い訳</span><b>{r.actualExcuse}</b></p>
            )}
            {rev.actionStatus && (
              <button type="button" className="secondary" onClick={() => editReview(r)}>振り返りを編集</button>
            )}
          </Card>
        );
      })}
    </>
  );
}

function ReasonList({ records, profile }) {
  const data = useMemo(() => {
    const map = {};
    (profile.customExcuses || []).forEach(x => { if (x) map[x] = 0 });
    const add = x => { if (!x) return; map[x] = (map[x] || 0) + 1 };
    records.forEach(r => {
      if (normalizeReview(r).actionStatus !== 'not_acted') return;
      if (r.predictionMatched === 'yes') add(r.predictedExcuse);
      if (r.predictionMatched === 'no') add(r.actualExcuse);
    });
    return Object.entries(map).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ja'));
  }, [records, profile]);
  return (
    <>
      <p className="muted">取り組めなかった日に記録された言い訳の回数です。</p>
      {data.length === 0
        ? <Card><p className="muted">まだ登録された言い訳がありません。</p></Card>
        : data.map((x, i) => <Card key={x.name}><div className="rank"><b>{i + 1}</b><h2>{x.name}</h2><strong>{x.count}回</strong></div></Card>)
      }
    </>
  );
}

function StepList({ records }) {
  const summary = useMemo(() => summarizeReviews(records), [records]);
  const data = useMemo(() => {
    const map = {};
    records.forEach((r, i) => {
      if (!r.firstStepText) return;
      const x = map[r.firstStepText] || {
        name: r.firstStepText,
        setCount: 0,
        plannedCount: 0,
        otherCount: 0,
        unknownCount: 0,
        doneCount: 0,
        last: 0,
        excuses: {}
      };
      x.setCount++;
      x.last = Math.max(x.last, (tsToMs(r.createdAt) || 0) / 1000 || records.length - i);
      const rev = normalizeReview(r);
      if (rev.actionStatus === 'acted') {
        x.doneCount++;
        if (rev.startMethod === 'planned_step') x.plannedCount++;
        else if (rev.startMethod === 'other_method') x.otherCount++;
        else x.unknownCount++;
        if (r.predictedExcuse) x.excuses[r.predictedExcuse] = (x.excuses[r.predictedExcuse] || 0) + 1;
      }
      map[r.firstStepText] = x;
    });
    return Object.values(map)
      .map(x => ({ ...x, topExcuses: Object.entries(x.excuses).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ja')).slice(0, 3) }))
      .sort((a, b) => b.doneCount - a.doneCount || b.last - a.last);
  }, [records]);
  const rateText = summary.actionRate !== null ? `${Math.round(summary.actionRate * 100)}%` : '—';
  return (
    <>
      <Card>
        <h2>全体の振り返り集計</h2>
        <div className="step-stats">
          <span>取り組めた <b>{summary.acted}</b></span>
          <span>取り組めず <b>{summary.notActed}</b></span>
          <span>着手率 <b>{rateText}</b></span>
        </div>
        <div className="step-stats">
          <span>決めた一歩 <b>{summary.startMethods.planned_step}</b></span>
          <span>別の方法 <b>{summary.startMethods.other_method}</b></span>
          <span>旧・不明 <b>{summary.startMethods.unknown}</b></span>
        </div>
      </Card>
      <p className="muted">最初に決めた一歩ごとの取り組み回数です（別の方法から始めた場合も集計に含まれます）。</p>
      {data.length === 0
        ? <Card><p className="muted">まだ記録がありません。</p></Card>
        : data.map((x, i) => (
          <Card key={x.name}>
            <div className="rank"><b>{i + 1}</b><h2>{x.name}</h2><strong>{x.doneCount}回</strong></div>
            <div className="step-stats">
              <span>設定した <b>{x.setCount}</b></span>
              <span>決めた一歩 <b>{x.plannedCount}</b></span>
              <span>別の方法 <b>{x.otherCount}</b></span>
            </div>
            {x.unknownCount > 0 && (
              <p className="muted"><small>開始方法不明の旧データ：{x.unknownCount}回</small></p>
            )}
            {x.topExcuses.length > 0 && (
              <div className="excuse-links">
                <small>取り組めた日の言い訳</small>
                {x.topExcuses.map(([name, count]) => <span key={name}>「{name}」 <b>{count}回</b></span>)}
              </div>
            )}
          </Card>
        ))
      }
    </>
  );
}

function Community({ posts, uid, react, hidePost, communityReady, loadingCommunity, error, retry }) {
  return (
    <div className="stack">
      <div>
        <h1>みんな</h1>
        <p className="muted">みんなが共有した今日の言い訳と一歩です。</p>
      </div>
      {error ? (
        <Card>
          <p className="field-error pre-line" role="alert">{error}</p>
          {retry && <button type="button" className="secondary" disabled={loadingCommunity} onClick={retry}>{loadingCommunity ? '読み込んでいます...' : '再読み込み'}</button>}
        </Card>
      ) : !communityReady
        ? <Card><p className="muted pre-line">{MSG_NO_COMMUNITY}</p></Card>
        : loadingCommunity && posts.length === 0
          ? <Card><p className="muted">読み込んでいます...</p></Card>
          : posts.length === 0
            ? <Card><p className="muted">まだ共有された作戦はありません。</p></Card>
            : posts.map(p => <Post key={p.id} post={p} uid={uid} react={react} hidePost={hidePost} />)
      }
    </div>
  );
}

function Post({ post, uid, react, hidePost }) {
  const title = intentionOf(post);
  const excuse = (post.excuseText || post.predictedExcuse || '').trim();
  const step = (post.firstStepText || '').trim() || '一歩は未登録';
  const isMine = post.ownerUid === uid;
  return (
    <Card className="post minimal-card">
      <TripleCard
        intention={title}
        excuse={excuse}
        step={step}
        badge={isMine ? <small className="yours minimal-badge">あなたの記録</small> : null}
      />
      <div className="reacts minimal-reacts">
        {REACTIONS.map(r => (
          <button
            key={r.id}
            type="button"
            aria-label={r.label}
            className={post.myReaction === r.id ? 'selected seed-button' : 'seed-button'}
            onClick={() => react(post, r.id)}
          >{r.icon} {r.label} <span>{(post.counts && post.counts[r.id]) || 0}</span></button>
        ))}
      </div>
      {isMine && (
        <div className="post-actions">
          <button type="button" className="hide post-hide" onClick={() => hidePost(post)}>共有を取り消す</button>
        </div>
      )}
    </Card>
  );
}

function Nav({ tab, setTab }) {
  return (
    <nav>
      <button className={tab === 'home' ? 'on' : ''} onClick={() => setTab('home')}><span>⌂</span>ホーム</button>
      <button className={tab === 'excuses' ? 'on' : ''} onClick={() => setTab('excuses')}><span>▣</span>自分の記録</button>
      <button className={tab === 'community' ? 'on' : ''} onClick={() => setTab('community')}><span>◌</span>みんな</button>
    </nav>
  );
}
