import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { cors, bearer, verifyToken, checkPassword, issueToken, passwordConfigured } from './_auth.js';
import { monthlyAmount, getPromo } from './_pricing.js';

// 990 CRM (보기 전용) — the990.co.kr/crm.html 이 부른다.
// 로그인은 관리자 페이지와 같다 (/api/admin 의 login 토큰을 그대로 쓴다).
// 회원·결제·이용권은 읽기만 한다. 바꾸는 건 입실 기록·회원 사진(태블릿), 할 일 완료, 직원 명단, 비용·목표 설정뿐이다.
// POST { action, ...params }  /  Authorization: Bearer <로그인 토큰>

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const DAY = 24 * 60 * 60 * 1000;
const todayKST = () => new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY); // b - a

// 홈페이지 월구독 (subscribers) ↔ 회원 맞추기
// 순서: ① 회원에 직접 연결해 둔 구독(가족 결제 등) ② 번호+이름 같음 ③ 이름만 같음(한 명일 때) ④ 번호만 같고 결제 중인 구독
// 하나도 없으면 브로제이 구독 이용권으로 본다 (자동결제라 만료로 안 셈)
const digitsOf = (p) => String(p || '').replace(/\D/g, '');
async function subsMap() { return memo('subs', 180000, subsMapRaw); }
async function subsMapRaw() {
  const [subs, bj, linked] = await Promise.all([
    supabase.from('subscribers').select('id,name,phone,plan,addons,status,next_billing_date,cancelled_at,paused_at,pause_from_date,created_at,start_date,monthly_price,promo,resume_msg_sent_at').order('created_at', { ascending: true }),
    selectAll(() => supabase.from('crm_passes').select('member_id').in('status', ['사용 중', '예정', '홀딩']).ilike('product_name', '%구독%')),
    supabase.from('crm_members').select('subscriber_id').not('subscriber_id', 'is', null),
  ]);
  if (subs.error) throw subs.error;
  // 이미 어느 회원과 연결된 구독은 이름·번호만 같은 다른 회원(동명이인)에게 붙이지 않는다
  const S = { byId: {}, byPN: {}, byName: {}, byPhone: {}, bj: new Set(bj.map((r) => r.member_id)), linked: new Set(((linked && linked.data) || []).map((r) => r.subscriber_id)) };
  (subs.data || []).forEach((r) => {
    const p = digitsOf(r.phone), n = String(r.name || '').trim();
    S.byId[r.id] = r;
    if (p && n) S.byPN[`${p}|${n}`] = r;
    if (n) (S.byName[n] = S.byName[n] || []).push(r);
    if (p) S.byPhone[p] = r; // 같은 번호면 최근 가입 것
  });
  return S;
}
function subOf(m, S) {
  if (!S) return null;
  if (m.subscriber_id && S.byId[m.subscriber_id]) return S.byId[m.subscriber_id];
  const p = digitsOf(m.phone), n = String(m.name || '').trim();
  if (p && S.byPN[`${p}|${n}`] && !(S.linked && S.linked.has(S.byPN[`${p}|${n}`].id))) return S.byPN[`${p}|${n}`]; // 가족이 대신 내주는 구독: 실제 쓰는 회원에게 연결돼 있으면 결제한 사람에게는 안 붙인다
  const byN = S.byName[n];
  if (byN && byN.length === 1 && !(S.linked && S.linked.has(byN[0].id))) return byN[0];
  const byP = p && S.byPhone[p];
  if (byP && ['active', 'payment_failed'].includes(byP.status) && !(S.linked && S.linked.has(byP.id))) return byP;
  return null;
}
// 월구독 상태: 자동결제 중이면 만료 계산을 안 하고, 해지 신청·결제 실패만 끝나는 날을 본다
function subState(sub, today, m, S) {
  if (!sub) {
    // 홈페이지 구독과 못 맞춘 브로제이 구독 이용권: 자동결제로 보고, 이용권이 끝난 지 10일 넘으면 만료로 본다
    if (m && S && S.bj.has(m.id) && (!m.ends_on || daysBetween(m.ends_on, today) <= 10)) return { kind: '구독 중', next: m.ends_on, unlinked: true };
    return null;
  }
  // 쉬어가기: 홈페이지에서 걸면 status 'paused' + 쉬기 시작하는 날(pause_from_date). 그 전까지는 이미 결제한 기간이라 그대로 구독 중
  if (sub.status === 'paused' || (sub.status === 'active' && sub.paused_at)) {
    const from = sub.pause_from_date ? String(sub.pause_from_date).slice(0, 10) : null;
    if (from && from > today) return { kind: '구독 중', next: sub.next_billing_date, pauseFrom: from };
    return { kind: '쉬어가기', next: sub.next_billing_date };
  }
  if (sub.status === 'active') return { kind: '구독 중', next: sub.next_billing_date };
  if (sub.status === 'payment_failed') return { kind: '결제 실패', end: sub.next_billing_date };
  if (sub.status === 'cancelled') return { kind: '해지 신청', end: sub.next_billing_date };
  return null;
}

// 오늘 날짜 기준으로 단계를 다시 계산 (이관 때 정한 규칙과 같다)
function liveStage(m, today, ss) {
  const started0 = m.first_started_on ? daysBetween(m.first_started_on, today) : null;
  const absent0 = m.last_attended_on ? daysBetween(m.last_attended_on, today) : null;
  if (ss && ss.kind === '구독 중' || ss && ss.kind === '쉬어가기') { // 월구독은 만료 인원으로 안 센다
    if (!m.holding && ss.kind !== '쉬어가기' && (absent0 === null || absent0 >= 14) && !(started0 !== null && started0 < 14)) return '미출석';
    if (started0 !== null && started0 <= 28) return '신규';
    return '정착';
  }
  if (ss && ss.kind === '결제 실패') return ss.end && daysBetween(ss.end, today) <= 14 ? '만료 예정' : '만료·이탈';
  if (m.stage === '만료·이탈' && (!m.ends_on || m.ends_on < today)) return '만료·이탈';
  if (m.ends_on && m.ends_on < today) return '만료·이탈';
  const left = m.ends_on ? daysBetween(today, m.ends_on) : null;
  if (left !== null && left <= 14) return '만료 예정';
  const started = m.first_started_on ? daysBetween(m.first_started_on, today) : null;
  const absent = m.last_attended_on ? daysBetween(m.last_attended_on, today) : null;
  if (!m.holding && (absent === null || absent >= 14) && !(started !== null && started < 14)) return '미출석';
  if (started !== null && started <= 28) return '신규';
  return '정착';
}

const ACTIVE_ST = ['사용 중', '예정', '홀딩'];
// 브로제이 이름 꼬리표 (PT+헬스 등)에 PT가 있으면 PT 이력이 있는 회원 (이용권 기록이 남지 않은 옛 PT 회원)
const hasPtTag = (m) => !!(m && m.pt_history) || /PT/i.test((m && m.usage_tag) || '');
const MEMBER_COLS = 'id,name,phone,gender,usage_tag,pt_history,stage,holding,first_started_on,ends_on,last_attended_on,total_visits,lifetime_paid,counselor,trainer,source,marketing_consent,memo,subscriber_id';

// 1000줄씩 나눠 받기. 서버(미국)와 DB(도쿄)가 멀어서 한 번에 8쪽씩 동시에 받는다 (8천 줄까지 한 번 왕복).
async function selectAll(build) {
  const rows = [];
  for (let from = 0; ; from += 8000) {
    const pages = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map((i) => build().range(from + i * 1000, from + i * 1000 + 999)));
    for (const { data, error } of pages) {
      if (error) throw error;
      rows.push(...data);
      if (data.length < 1000) return rows;
    }
  }
}
// 결과를 기억해 두지 않는다 (항상 DB 최신 그대로 → 입실 체크도 바로 보인다).
// 한 요청 안에서 같은 걸 동시에 여러 군데서 찾을 때만 한 번으로 합친다.
const CACHE = new Map();
async function memo(key, ms, fn) {
  const hit = CACHE.get(key);
  if (hit) return hit;
  const p = Promise.resolve().then(fn);
  CACHE.set(key, p);
  p.finally(() => { if (CACHE.get(key) === p) CACHE.delete(key); }).catch(() => {});
  return p;
}
const clearCache = () => CACHE.clear();

// 체험권만 가진 회원은 '체험'으로 따로 (신규 = 정규 이용권으로 4주 안)
const allPassesCached = () => memo('passes_all', 300000, () => selectAll(() => supabase.from('crm_passes').select('id,member_id,product_name,category,status,starts_on,ends_on,total_count,registered_on,price_paid').neq('status', '무효')));
const trialOnlySet = () => memo('trial_set', 300000, async () => {
  const ps = await selectAll(() => supabase.from('crm_passes').select('member_id,product_name').in('status', ['사용 중', '예정', '홀딩']));
  const live = {}; ps.forEach((p) => { (live[p.member_id] = live[p.member_id] || []).push(p); });
  return new Set(Object.entries(live).filter(([, l]) => l.every((p) => /체험|^PT ?3회$/.test(p.product_name || ''))).map(([k]) => k));
});
function markTrial(list, set) { list.forEach((m) => { if (m.stage !== '만료·이탈' && set.has(m.id)) m.stage = '체험'; }); return list; }
function decorate(m0, today, subs) {
  const sb = subOf(m0, subs), ss = subState(sb, today, m0, subs);
  // 해지 신청·결제 실패한 구독은 결제된 날까지 쓴다 (그 날이 이미 지났으면 브로제이 기간을 본다)
  const m = ss && ss.end && ss.end >= today ? { ...m0, ends_on: ss.end } : m0;
  const live = ss && (ss.kind === '구독 중' || ss.kind === '쉬어가기');
  const stage = liveStage(m, today, ss);
  return {
    ...m,
    holding: m.holding || (ss && ss.kind === '쉬어가기') || false,
    stage,
    sub: ss ? ss.kind : null, next_billing: live ? ss.next : null, sub_linked: ss ? !ss.unlinked : false, pause_from: (ss && ss.pauseFrom) || null,
    // 월구독 이름은 구독 서버의 플랜으로 보여 준다 (다른 작업에서 넣은 변경을 그대로 유지)
    sub_plan: ss && !ss.unlinked && sb && sb.plan ? sb.plan : null, sub_end: (ss && !live && ss.end) || null,
    // 월구독 상세 (보기만): 플랜·애드온·월 금액·시작일 — 바꾸는 건 홈페이지 관리자에서
    sub_detail: ss && !ss.unlinked && sb ? { id: sb.id, plan: sb.plan || null, addons: Array.isArray(sb.addons) ? sb.addons : sb.addons ? [sb.addons] : [], monthly_price: sb.monthly_price || null, promo: sb.promo || null, start: (sb.start_date || sb.created_at || '').slice(0, 10) || null, status: ss.kind, next: ss.next || ss.end || null, pause_from: ss.pauseFrom || null, cancelled_at: sb.cancelled_at ? String(sb.cancelled_at).slice(0, 10) : null, resume_msg_sent: !!sb.resume_msg_sent_at } : null,
    days_left: live ? null : m.ends_on ? daysBetween(today, m.ends_on) : null,
    days_absent: m.last_attended_on ? daysBetween(m.last_attended_on, today) : null,
  };
}

function lockerTotal(rows) {
  if (!rows || !rows.length) return 0;
  const nums = rows.map((l) => l.number);
  const first = Math.min(...nums);
  return Math.ceil((Math.max(...nums) - first + 1) / 8) * 8; // 배치도 칸 수 (세로 8칸씩)
}

// 매출 묶음: PT는 따로(+α), 나머지는 전부 회원권(헬스·월구독·GX·락커 등)
function salesGroup(name, cat) {
  const n = String(name || '');
  if (/러닝|런990|크루/.test(n)) return '러닝크루'; // 회원권 쪽 매출이지만 따로 보여준다
  if (/^(락커|운동복|수건|양도|일일권)/.test(n.trim())) return '기타'; // '락커 · 10개월' 처럼 개월이 들어가도 헬스가 아니다
  if (cat === 'PT' || /PT|피티/i.test(n)) return 'PT';
  if (cat === 'GX 무제한' || /GX|스피닝|줌바|요가|필라|VIP|V\.I\.P|올엑세스|올액세스/.test(n)) return 'GX';
  if (cat === '월구독' || /구독/.test(n)) return '월구독';
  if (cat === '헬스 기간권' || /헬스|개월/.test(n)) return '헬스';
  return '기타';
}
const MEMBERSHIP = ['헬스', '월구독', 'GX', '기타', '러닝크루'];
// 신규·재등록 기준: 등록했던 기록이 하나라도 있으면 재등록(PT가 처음이어도), 아무 기록이 없으면 신규. 체험 결제는 늘 신규이고, 체험·락커는 '등록했던 기록'으로 안 센다
const isTrialPT = (name, price) => salesGroup(name) === 'PT' && (Number(price) === 99000 || /체험/.test(String(name || '')));
const isAddonName = (name, cat) => cat === '부가' || /락커|운동복|수건/.test(String(name || ''));
async function regKind(memberId, name, cat, price, beforeDay) {
  if (!memberId) return '신규';
  const isPT = salesGroup(name, cat) === 'PT';
  const isTrial = (n, c, pr) => c === '체험' || /체험/.test(String(n || '')) || isTrialPT(n, pr);
  if (isTrial(name, cat, price)) return '신규';
  const [ps, mm] = await Promise.all([
    supabase.from('crm_passes').select('product_name,category,price_paid,registered_on,starts_on').eq('member_id', memberId).not('status', 'in', '("무효","환불")'),
    supabase.from('crm_members').select('pt_history').eq('id', memberId).maybeSingle(),
  ]);
  if (ps.error) throw ps.error;
  const prev = ps.data.filter((x) => !isAddonName(x.product_name, x.category) && !isTrial(x.product_name, x.category, x.price_paid)
    && (!beforeDay || !(x.registered_on || x.starts_on) || (x.registered_on || x.starts_on) < beforeDay));
  if (isPT && mm.data && mm.data.pt_history) return '재등록';
  return prev.length ? '재등록' : '신규';
}
const kstDate = (iso) => new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(0, 10);
const kstHour = (iso) => new Date(Date.parse(iso) + 9 * 3600e3).getUTCHours();

const DEFAULT_FINANCE = { profit: 5000000, costs: [] };
async function getFinance() {
  const [{ data, error }, pnl] = await Promise.all([
    supabase.from('crm_settings').select('value').eq('key', 'finance').maybeSingle(),
    supabase.from('crm_pnl_monthly').select('ym,pt_pay').order('ym', { ascending: false }).limit(3),
  ]);
  if (error) throw error;
  const v = (data && data.value) || DEFAULT_FINANCE;
  const costs = (v.costs || []).filter((c) => c && c.name).map((c) => ({ name: String(c.name).slice(0, 40), amount: Math.max(0, Math.round(Number(c.amount) || 0)), note: c.note ? String(c.note).slice(0, 80) : '' }));
  const floor = costs.reduce((a, c) => a + c.amount, 0);
  const profit = Math.max(0, Math.round(Number(v.profit) || 0));
  // PT 강사비(트레이너·매니저 급여)는 매출 따라 움직이니 손익표 최근 3개월 평균으로 잡는다
  if (pnl.error) throw pnl.error;
  const ptAvg = pnl.data.length ? Math.round(pnl.data.reduce((a, r) => a + Number(r.pt_pay), 0) / pnl.data.length) : 0;
  const ptFrom = pnl.data.length ? `${pnl.data[pnl.data.length - 1].ym}~${pnl.data[0].ym}` : null;
  const ptManual = v.ptPay != null && v.ptPay !== '' ? Math.max(0, Math.round(Number(v.ptPay) || 0)) : null; // 직접 넣으면 그걸 쓴다
  const ptPay = ptManual != null ? ptManual : ptAvg;
  return { costs, profit, floor, ptPay, ptAvg, ptManual, ptFrom, breakeven: floor + ptPay, target: floor + ptPay + profit };
}

// 결제 + 상품 이름 (매출 묶음 계산용)
async function passesByIds(ids, known = {}) {
  const need = [...new Set(ids.filter((id) => id && !known[id]))];
  const chunks = [];
  for (let i = 0; i < need.length; i += 150) chunks.push(need.slice(i, i + 150));
  const res = await Promise.all(chunks.map((c) => supabase.from('crm_passes').select('id,product_name,category').in('id', c)));
  const out = { ...known };
  for (const { data, error } of res) { if (error) throw error; data.forEach((p) => { out[p.id] = p; }); }
  return out;
}
// 매출: '매출에서 뺌'(sales_excluded) 표시된 결제는 빼고 센다
const paymentsRaw = (fromISO, toISO) => selectAll(() => { let q = supabase.from('crm_payments').select('id,amount,paid_at,pass_id,member_id,kind,method,method_split,method_note,item').not('sales_excluded', 'is', true).gte('paid_at', fromISO); if (toISO) q = q.lt('paid_at', toISO); return q; });
async function paymentsWithGroup(fromISO, known, toISO, pre) {
  const pays = pre || await paymentsRaw(fromISO, toISO);
  const pm = await passesByIds(pays.map((p) => p.pass_id), known);
  return pays.map((p) => { const ps = pm[p.pass_id] || {}; return { ...p, day: kstDate(p.paid_at), group: salesGroup(ps.product_name || p.item, ps.category) }; }); // 이용권 없는 결제(매출장에서 넣은 것)는 항목 이름으로 나눈다
}


// ---------- 구독 × 출석 (구독 관리자 화면에서 부른다 · 보기 전용) ----------
// 출석 기록의 원본은 CRM 하나. 관리자 화면에는 판단에 필요한 요약만 내려 준다.
// 구독을 이어간 기간: 가입(signup)·복귀(return)로 시작해서 해지(cancel)로 끝나는 구간. 결제 실패는 끊긴 것으로 치지 않는다.
function subIntervals(events, sub, today) {
  const out = []; let start = null, last = null;
  (events || []).slice().sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at))).forEach((e) => {
    const d = kstDate(e.occurred_at); last = d;
    if ((e.event_type === 'signup' || e.event_type === 'return') && !start) start = d;
    else if (e.event_type === 'cancel' && start) { out.push([start, d]); start = null; }
  });
  const live = sub && sub.status !== 'cancelled';
  if (live && !start) start = last || (sub.created_at ? kstDate(sub.created_at) : today);       // 기록에는 끊겼는데 지금 구독 중: 마지막 기록부터로 본다
  if (!live && start) { out.push([start, sub && sub.cancelled_at ? kstDate(sub.cancelled_at) : last || start]); start = null; } // 기록에는 이어지는데 지금 해지 상태
  if (start) out.push([start, null]);
  return out;
}
async function subAttendBase() {
  return memo('sub_attend_base', 60000, async () => {
    const today = todayKST(), from = addDaysYMD(today, -220);
    const [subs, evs, mems] = await Promise.all([
      selectAll(() => supabase.from('subscribers').select('id,name,plan,status,created_at,cancelled_at,start_date')),
      selectAll(() => supabase.from('subscription_events').select('subscriber_id,event_type,occurred_at').in('event_type', ['signup', 'return', 'cancel'])),
      selectAll(() => supabase.from('crm_members').select('id,name,subscriber_id,last_attended_on,total_visits').not('subscriber_id', 'is', null)),
    ]);
    const ids = mems.map((m) => m.id), chunks = [];
    for (let i = 0; i < ids.length; i += 150) chunks.push(ids.slice(i, i + 150));
    const att = (await Promise.all(chunks.map((c) => selectAll(() => supabase.from('crm_attendance').select('member_id,checked_at').in('member_id', c).gte('checked_at', `${from}T00:00:00+09:00`))))).flat();
    const days = {}; att.forEach((a) => { (days[a.member_id] = days[a.member_id] || new Set()).add(kstDate(a.checked_at)); });
    const evBy = {}; evs.forEach((e) => { (evBy[e.subscriber_id] = evBy[e.subscriber_id] || []).push(e); });
    const memBy = {}; mems.forEach((m) => { memBy[m.subscriber_id] = m; });
    const rows = subs.map((sb) => { const m = memBy[sb.id] || null; return { sub: sb, member: m, iv: subIntervals(evBy[sb.id], sb, today), days: m ? [...(days[m.id] || [])].sort() : [] }; });
    return { today, from, rows };
  });
}
const daysIn = (days, a, b) => days.filter((d) => d > a && d <= b).length; // a 다음 날부터 b까지 온 날 수
// 구독 관리자 목록에 띄울 회원 사진: subscriber_id → 사진 서명 주소 (보기 전용)
// CRM 회원과 연결돼 있고 사진이 있는 구독자만. 주소는 photoUrls()가 한 번에 받아 40분 동안 다시 쓴다
async function subPhotos() {
  const rows = await selectAll(() => supabase.from('crm_members').select('subscriber_id,photo_path').not('subscriber_id', 'is', null).not('photo_path', 'is', null));
  const urls = await photoUrls(rows.map((r) => r.photo_path));
  const photos = {};
  rows.forEach((r) => { const u = urls[r.photo_path]; if (u && !photos[r.subscriber_id]) photos[r.subscriber_id] = u; });
  return [200, { photos }];
}
// 구독자 한 명: 이어간 기간 + 출석 요약
async function subAttend({ subscriber_id }) {
  if (!subscriber_id || typeof subscriber_id !== 'string') return [400, { error: '필수 정보 누락' }];
  const { today, rows } = await subAttendBase();
  const r = rows.find((x) => x.sub.id === subscriber_id);
  if (!r) return [404, { error: '구독자를 찾지 못했어요' }];
  const cur = r.iv[r.iv.length - 1] || null, end = cur ? cur[1] || today : today;
  const keep = cur ? { since: cur[0], until: cur[1], days: daysBetween(cur[0], end) + 1, ongoing: !cur[1] } : null;
  const totalDays = r.iv.reduce((a, [s, e]) => a + daysBetween(s, e || today) + 1, 0);
  if (!r.member) return [200, { linked: false, name: r.sub.name, status: r.sub.status, keep, streaks: r.iv.length, total_days: totalDays }];
  const d = r.days, ym = today.slice(0, 7), pm = addDaysYMD(`${ym}-01`, -1).slice(0, 7);
  const mon = addDaysYMD(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7)); // 이번 주 월요일
  const weeks = []; for (let i = 7; i >= 0; i--) { const a = addDaysYMD(mon, -7 * i); weeks.push({ from: a, n: d.filter((x) => x >= a && x <= addDaysYMD(a, 6)).length }); }
  const last = r.member.last_attended_on && (!d.length || r.member.last_attended_on > d[d.length - 1]) ? r.member.last_attended_on : d[d.length - 1] || r.member.last_attended_on || null;
  const sinceN = keep ? d.filter((x) => x >= keep.since && x <= end).length : null;
  return [200, { linked: true, member_id: r.member.id, name: r.sub.name, status: r.sub.status, keep, streaks: r.iv.length, total_days: totalDays,
    month_visits: d.filter((x) => x.slice(0, 7) === ym).length, prev_month_visits: d.filter((x) => x.slice(0, 7) === pm).length, visits_30: daysIn(d, addDaysYMD(today, -30), today),
    last_attended_on: last, days_absent: last ? daysBetween(last, today) : null, weeks,
    visits_since: sinceN, per_week: keep && sinceN != null && keep.days >= 7 && keep.since >= addDaysYMD(today, -219) ? Math.round((sinceN / (keep.days / 7)) * 10) / 10 : null }];
}
// 구독 전체: 출석 분포 · 결제만 되고 안 오는 분 · 달마다 추이 · 해지 전 출석
async function subAttendStats() {
  const { today, rows } = await subAttendBase();
  const activeAt = (r, day) => r.iv.find(([s, e]) => s <= day && (!e || e > day)) || null;
  const liveNow = rows.filter((r) => r.sub.status !== 'cancelled'), linked = liveNow.filter((r) => r.member);
  const bucket = (n) => (n === 0 ? 0 : n <= 3 ? 1 : n <= 7 ? 2 : 3), LABEL = ['0회', '1~3회', '4~7회', '8회 이상'];
  const dist = LABEL.map((k) => ({ k, n: 0 }));
  linked.forEach((r) => { dist[bucket(daysIn(r.days, addDaysYMD(today, -30), today))].n++; });
  // 결제만 되고 안 오는 분: 구독을 30일 넘게 이어 왔는데 최근 30일 동안 한 번도 안 온 분
  const ghostAt = (r, day) => { const iv = activeAt(r, day); return !!iv && iv[0] <= addDaysYMD(day, -30) && daysIn(r.days, addDaysYMD(day, -30), day) === 0; };
  const ghosts = linked.filter((r) => ghostAt(r, today)).map((r) => { const last = r.days[r.days.length - 1] || r.member.last_attended_on || null; const iv = activeAt(r, today);
    return { subscriber_id: r.sub.id, member_id: r.member.id, name: r.sub.name, plan: r.sub.plan, status: r.sub.status, since: iv ? iv[0] : null, last_attended_on: last, days_absent: last ? daysBetween(last, today) : null }; })
    .sort((a, b) => (b.days_absent ?? 9999) - (a.days_absent ?? 9999));
  // 달마다 추이 (지난 6개월 말일 + 오늘): 그날 구독 중이던 분 가운데 안 오던 분
  const marks = []; let first = `${today.slice(0, 7)}-01`;
  for (let i = 0; i < 6; i++) { const end = addDaysYMD(first, -1); marks.unshift({ label: `${+end.slice(5, 7)}월`, day: end }); first = `${end.slice(0, 7)}-01`; }
  marks.push({ label: '지금', day: today });
  const withMember = rows.filter((r) => r.member);
  const trend = marks.map(({ label, day }) => { const act = withMember.filter((r) => activeAt(r, day)), old = act.filter((r) => activeAt(r, day)[0] <= addDaysYMD(day, -30)), g = old.filter((r) => ghostAt(r, day)).length;
    return { label, day, active: act.length, over30: old.length, ghosts: g, rate: old.length ? Math.round((g / old.length) * 100) : null }; });
  // 해지 전 4주 출석: 최근 180일 안에 해지한 분 (해지한 날 앞 28일)
  const since = addDaysYMD(today, -180), before = [];
  withMember.forEach((r) => r.iv.forEach(([s, e]) => { if (e && e >= since && e <= today && daysBetween(s, e) >= 28) before.push(daysIn(r.days, addDaysYMD(e, -28), e)); }));
  const stay = linked.filter((r) => { const iv = activeAt(r, today); return iv && iv[0] <= addDaysYMD(today, -28); }).map((r) => daysIn(r.days, addDaysYMD(today, -28), today));
  const avg = (a) => (a.length ? Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 10) / 10 : null);
  return [200, { asof: today, live: liveNow.length, linked: linked.length, unlinked: liveNow.length - linked.length, dist, ghosts, trend,
    churn: { n: before.length, avg_before: avg(before), zero: before.filter((n) => n === 0).length, low: before.filter((n) => n >= 1 && n <= 3).length, ok: before.filter((n) => n >= 4).length, stay_n: stay.length, stay_avg: avg(stay) } }];
}

// ---------- 복귀 ----------
// 복귀한 날: 이용권이 끊긴 지 2주(복귀 안내 기간)를 넘겨서 다시 등록했으면 그 등록일. 끊김 없이 이어서 재등록한 분은 없음(null).
// 락커·운동복은 빼고 본다. PT는 만료가 없으므로 등록 뒤 반년은 다니는 중으로 친다. 매출 구분(신규/재등록)과는 상관없다.
function backOnMap(passLists, today) {
  const chain = {}, out = {};
  passLists.forEach((d) => (d || []).forEach((p) => {
    if (!p.registered_on || p.registered_on > today || ['무효', '환불'].includes(p.status) || isAddon(p)) return;
    const pt = salesGroup(p.product_name, p.category) === 'PT', half = addDaysYMD(p.registered_on, 180);
    (chain[p.member_id] = chain[p.member_id] || []).push([p.registered_on, pt ? (p.ends_on && p.ends_on > half ? p.ends_on : half) : (p.ends_on || p.registered_on)]);
  }));
  Object.entries(chain).forEach(([id, l]) => {
    l.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    let end = l[0][1];
    for (let i = 1; i < l.length; i++) { const gap = daysBetween(end, l[i][0]); if (gap > 14) out[id] = { on: l[i][0], gap }; if (l[i][1] > end) end = l[i][1]; }
  });
  return out;
}
// 복귀하고 2주 동안은 예전 출석 기록 때문에 '미출석'으로 보이지 않게 한다 (새로 온 회원과 같은 규칙). 대신 복귀 안부 할 일이 챙긴다.
// 3개월(90일) 넘게 쉬다 돌아온 분은 처음 온 분처럼 4주 동안 '신규'로 본다 (NEW 표시·신규 인원). 매출장 구분(재등록·복귀)은 그대로
const BACK_NEW_GAP = 90;
function withBack(m, back, today) {
  if (!back) return m;
  const on = back.on || back, gap = back.gap || null, s = daysBetween(on, today);
  const asNew = gap != null && gap >= BACK_NEW_GAP && s >= 0 && s <= 28 && ['정착', '미출석', '신규'].includes(m.stage);
  return { ...m, back_on: on, back_gap: gap, back_new: asNew, ...(asNew ? { stage: '신규' } : s >= 0 && s < 14 && m.stage === '미출석' ? { stage: '정착' } : {}) };
}

// ---------- 오늘 할 일 ----------
// 할 일은 매일 회원 상태로 새로 만든다. key 에 기준 날짜가 들어가서, 재등록·출석하면 그 할 일은 저절로 사라진다.
function buildTasks(all, today, inGym, passByMember) {
  const out = [];
  const prod = (m) => passByMember[m.id] || m.usage_tag || '이용권';
  const lastTxt = (m) => (m.last_attended_on ? (m.days_absent === 0 ? '오늘 출석' : m.days_absent === 1 ? '어제 출석' : `마지막 출석 ${+m.last_attended_on.slice(5, 7)}.${+m.last_attended_on.slice(8)}`) : '방문 기록 없음');
  for (const m of all) {
    const base = { member_id: m.id, name: m.name, phone: m.phone, in_gym: inGym[m.id] || null };
    // 쉬어가기가 3일 안에 끝나는 분: 다시 시작(결제) 전에 미리 안내 (관리자 페이지에서 이미 안내 문자를 보냈으면 안 띄운다)
    if (m.sub === '쉬어가기' && m.next_billing && !(m.sub_detail && m.sub_detail.resume_msg_sent)) {
      const d = daysBetween(today, m.next_billing);
      if (d >= 0 && d <= 3) out.push({ ...base, key: `subr:${m.id}:${m.next_billing}`, kind: '쉬어가기', stage: m.stage, ends_on: m.next_billing, tag: d === 0 ? '오늘 다시 시작' : `재시작 D-${d}`,
        title: d === 0 ? '쉬어가기가 오늘 끝나요 · 자동결제' : `쉬어가기가 ${d}일 뒤 끝나요 · 자동결제`, sub: [`${+m.next_billing.slice(5, 7)}.${+m.next_billing.slice(8)}부터 다시 이용`, `월구독 ${m.sub_plan || ''}`.trim()], action: '복귀 안내 문자', group: '지금 바로' });
    }
    if (m.sub === '결제 실패' && m.stage === '만료 예정') {
      out.push({ ...base, key: `pay:${m.id}:${m.ends_on}`, kind: '결제 실패', stage: '만료 예정', tag: '결제 실패',
        title: '월구독 카드 결제가 실패했어요', sub: ['월구독', lastTxt(m)], action: '카드 변경 안내', group: '지금 바로' });
    } else if (m.stage === '만료 예정' && !m.holding && m.days_left >= 0) {
      const d = m.days_left, cancel = m.sub === '해지 신청';
      out.push({ ...base, key: `exp:${m.id}:${m.ends_on}`, kind: '재등록', stage: '만료 예정', tag: cancel ? `해지 신청 · D-${d}` : d === 0 ? '오늘 만료' : `D-${d}`,
        title: cancel ? (d === 0 ? '구독이 오늘 끝나요 (해지 신청)' : `구독이 ${d}일 뒤 끝나요 (해지 신청)`) : d === 0 ? '회원권이 오늘 끝나요' : `회원권이 ${d}일 뒤 끝나요`, sub: [cancel ? '월구독' : prod(m), lastTxt(m)],
        action: cancel ? '쉬어가기 안내' : d <= 7 ? '재등록 직접 안내' : '재등록 안내 문자', group: d <= 3 ? '지금 바로' : d <= 7 ? '오늘 안에' : '이번 주 안에' });
    } else if (m.back_on && !m.holding && m.stage !== '만료·이탈' && daysBetween(m.back_on, today) >= 0 && daysBetween(m.back_on, today) <= 13) {
      const s = daysBetween(m.back_on, today), came = !!m.last_attended_on && m.last_attended_on >= m.back_on;
      if (s >= 3 && (!came || m.days_absent >= 5)) out.push({ ...base, key: `back:${m.id}:${m.back_on}`, kind: '신규', stage: m.stage, tag: m.back_new ? '복귀 · 신규' : '복귀',
        title: came ? `복귀 ${s}일째인데 ${m.days_absent}일째 안 오세요` : `복귀 ${s}일째, 아직 안 오셨어요`, sub: [prod(m), came ? lastTxt(m) : '복귀 후 방문 없음'], action: came ? '안부 문자' : '방문 날짜 잡기', group: '오늘 안에' });
    } else if (m.stage === '미출석' && !m.holding) {
      const a = m.days_absent;
      const subOn = m.sub === '구독 중'; // 월구독은 언제든 해지할 수 있어서 2주 미출석을 더 급하게 본다
      if (a != null && a >= 14 && a <= 29) out.push({ ...base, key: `abs14:${m.id}:${m.last_attended_on}`, kind: '미출석', stage: '미출석', tag: '2주',
        title: `${a}일째 안 오셨어요`, sub: [prod(m), lastTxt(m)], action: '안부 문자', group: subOn ? '오늘 안에' : '이번 주 안에' });
      else if (a != null && a >= 30 && a <= 89) out.push({ ...base, key: `abs30:${m.id}:${m.last_attended_on}`, kind: '미출석', stage: '미출석', tag: '1달',
        title: `${a}일째 안 오셨어요`, sub: [prod(m), lastTxt(m)], action: subOn ? '쉬어가기 안내' : '홀딩·연장 제안', group: '이번 주 안에' });
      else if (a != null && a >= 90 && a <= 179) out.push({ ...base, key: `abs90:${m.id}:${m.last_attended_on}`, kind: '미출석', stage: '미출석', tag: '3달',
        title: `${a}일째 안 오셨어요`, sub: [prod(m), lastTxt(m)], action: subOn ? '안부 전화 · 쉬어가기 제안' : '안부 전화 · 홀딩 제안', group: '이번 주 안에' });
      else if (a == null && m.first_started_on) {
        const s = daysBetween(m.first_started_on, today);
        if (s >= 14 && s <= 30) out.push({ ...base, key: `nov:${m.id}:${m.first_started_on}`, kind: '미출석', stage: '미출석', tag: '첫 방문 없음',
          title: `등록 ${s}일째인데 한 번도 안 오셨어요`, sub: [prod(m), '방문 기록 없음'], action: '방문 날짜 잡기', group: '오늘 안에' });
      }
    } else if ((m.stage === '신규' || m.stage === '체험') && m.first_started_on) {
      const s = daysBetween(m.first_started_on, today);
      if (s >= 3 && s <= 13 && (m.days_absent == null || m.days_absent >= 5)) out.push({ ...base, key: `new:${m.id}:${m.first_started_on}`, kind: '신규', stage: m.stage, tag: m.days_absent == null ? '첫 방문 없음' : '신규',
        title: m.days_absent == null ? `등록 ${s}일째, 아직 첫 방문이 없어요` : `등록 ${s}일째인데 ${m.days_absent}일째 안 오세요`, sub: [prod(m), lastTxt(m)], action: m.days_absent == null ? '방문 날짜 잡기' : '안부 문자', group: '오늘 안에' });
    } else if (m.stage === '만료·이탈' && m.ends_on) {
      const e = daysBetween(m.ends_on, today);
      if (e >= 1 && e <= 14) out.push({ ...base, key: `lapse:${m.id}:${m.ends_on}`, kind: '복귀', stage: '만료·이탈', tag: `만료 ${e}일`,
        title: '만료 후 재등록을 안 하셨어요', sub: [prod(m), `총 ${m.total_visits || 0}회 출석`], action: '복귀 안내 문자', group: '이번 주 안에' });
    }
  }
  // 지금 센터에 계신 분은 맨 위로
  out.forEach((t) => { if (t.in_gym) t.group = '지금 바로'; });
  const G = { '지금 바로': 0, '오늘 안에': 1, '이번 주 안에': 2 };
  return out.sort((a, b) => G[a.group] - G[b.group] || String(a.title).localeCompare(String(b.title)));
}

// ---------- 대시보드 ----------
async function dashboard() { return memo('dashboard', 20000, dashboardRaw); }
// 월구독 목록 (보기만): 홈페이지 구독 상태를 회원과 맞춰서 보여 준다. 바꾸는 건 홈페이지 관리자에서
async function subList() { return memo('subList', 60000, subListRaw); }
async function subListRaw() {
  const today = todayKST();
  const [S, members, att] = await Promise.all([
    subsMap(),
    selectAll(() => supabase.from('crm_members').select(MEMBER_COLS).neq('stage', '만료·이탈')),
    supabase.from('crm_attendance').select('member_id,checked_at').gte('checked_at', new Date(Date.parse(`${today.slice(0, 7)}-01T00:00:00+09:00`)).toISOString()),
  ]);
  const monthVisits = {}; (att.data || []).forEach((a) => { monthVisits[a.member_id] = (monthVisits[a.member_id] || 0) + 1; });
  const used = new Set(), rows = [];
  members.forEach((m0) => {
    const m = decorate(m0, today, S); if (!m.sub || !m.sub_detail) return; used.add(m.sub_detail.id);
    rows.push({ member_id: m.id, name: m.name, phone: m.phone, stage: m.stage, last_attended_on: m.last_attended_on, days_absent: m.days_absent, month_visits: monthVisits[m.id] || 0, ...m.sub_detail });
  });
  // 회원과 아직 안 맞춰진 홈페이지 구독 (이름·번호가 달라서 못 찾은 경우): 목록 맨 아래에 '회원 미연결'로
  Object.values(S.byId).forEach((sb) => {
    if (used.has(sb.id)) return;
    const ss = subState(sb, today); if (!ss) return;
    if (ss.kind === '해지 신청' && ss.end && ss.end < today) return;
    if (ss.kind === '결제 실패' && ss.end && daysBetween(ss.end, today) > 14) return; // 2주 넘게 결제가 안 된 구독은 끊긴 것으로 (회원 쪽도 만료·이탈로 본다)
    rows.push({ member_id: null, name: sb.name, phone: sb.phone, stage: null, last_attended_on: null, days_absent: null, month_visits: 0, id: sb.id, plan: sb.plan || null, addons: Array.isArray(sb.addons) ? sb.addons : sb.addons ? [sb.addons] : [], monthly_price: sb.monthly_price || null, promo: sb.promo || null, start: (sb.start_date || sb.created_at || '').slice(0, 10) || null, status: ss.kind, next: ss.next || ss.end || null, pause_from: ss.pauseFrom || null, cancelled_at: sb.cancelled_at ? String(sb.cancelled_at).slice(0, 10) : null, resume_msg_sent: !!sb.resume_msg_sent_at });
  });
  const ord = { '결제 실패': 0, '쉬어가기': 1, '구독 중': 2, '해지 신청': 3 };
  rows.sort((a, b) => (ord[a.status] ?? 9) - (ord[b.status] ?? 9) || String(a.next || '').localeCompare(String(b.next || '')));
  return [200, { today, rows }];
}
async function dashboardRaw() {
  const today = todayKST();
  const month = today.slice(0, 7);
  const recentCut = new Date(Date.parse(today) - 400 * DAY).toISOString().slice(0, 10);
  const todayStartISO = new Date(Date.parse(`${today}T00:00:00+09:00`)).toISOString();
  const monthStartISO = new Date(Date.parse(`${month}-01T00:00:00+09:00`)).toISOString();
  const [members, allPasses, paysPre, lockers, assigns, inq, totalCount, snap, att, attPast, finance, staff, subs, doneRows, smeta, sroles, trialSet] = await Promise.all([
    Promise.all([
      selectAll(() => supabase.from('crm_members').select(MEMBER_COLS).neq('stage', '만료·이탈')),
      selectAll(() => supabase.from('crm_members').select(MEMBER_COLS).eq('stage', '만료·이탈').gte('ends_on', recentCut)),
    ]).then(([a, b]) => a.concat(b)),
    // 최근 200일 안에 끝나거나 아직 안 끝난 이용권만 (6개월 추이·이용권 구성에 충분)
    Promise.all([
      selectAll(() => supabase.from('crm_passes').select('id,member_id,category,product_name,status,starts_on,ends_on,remaining_count,total_count,registered_on').gte('ends_on', new Date(Date.parse(today) - 200 * DAY).toISOString().slice(0, 10))),
      selectAll(() => supabase.from('crm_passes').select('id,member_id,category,product_name,status,starts_on,ends_on,remaining_count,total_count,registered_on').is('ends_on', null)),
    ]).then(([a, b]) => a.concat(b)),
    paymentsRaw(monthStartISO),
    supabase.from('crm_lockers').select('number'),
    selectAll(() => supabase.from('crm_locker_assignments').select('locker_no,member_id,status,ends_on,billing').in('status', ['사용 중', '예정', '홀딩'])),
    supabase.from('crm_inquiries').select('id,name,phone,source,summary,staff_name,return_on,result,inquired_at,member_id').or(INQ_OK).gte('inquired_at', new Date(Date.parse(today) - 30 * DAY).toISOString()),
    supabase.from('crm_members').select('id', { count: 'exact', head: true }),
    supabase.from('crm_members').select('created_at').order('created_at', { ascending: false }).limit(1),
    selectAll(() => supabase.from('crm_attendance').select('member_id,checked_at').gte('checked_at', todayStartISO)),
    selectAll(() => supabase.from('crm_attendance').select('member_id,checked_at').gte('checked_at', new Date(Date.parse(todayStartISO) - 28 * DAY).toISOString()).lt('checked_at', todayStartISO)),
    getFinance(),
    supabase.from('crm_staff').select('id,name,role').eq('active', true).order('created_at'),
    subsMap(),
    selectAll(() => supabase.from('crm_tasks').select('task_key,done_by,done_at,kind,due_on,result,next_on').gte('done_at', new Date(Date.parse(monthStartISO) - 7 * DAY).toISOString())),
    staffMeta(), getRoles(), trialOnlySet(),
  ]);
  for (const r of [lockers, inq, totalCount, snap, staff]) if (r.error) throw r.error;
  const pays = await paymentsWithGroup(monthStartISO, Object.fromEntries(allPasses.map((p) => [p.id, p])), undefined, paysPre);

  // 복귀 판단: 대시보드는 최근 이용권만 읽으므로, 최근 2주 안에 등록한 분들만 옛 이용권까지 따로 읽어서 끊겼다 온 건지 본다 (보통 수십 명, DB 한 번)
  const backIds = [...new Set(allPasses.filter((p) => p.registered_on && p.registered_on >= addDaysYMD(today, -14) && p.registered_on <= today).map((p) => p.member_id))];
  const backRows = [];
  for (let i = 0; i < backIds.length; i += 150) { const r = await supabase.from('crm_passes').select('member_id,product_name,category,ends_on,registered_on,status').in('member_id', backIds.slice(i, i + 150)).neq('status', '무효').limit(5000); if (r.error) throw r.error; backRows.push(r.data); }
  const backMap = backOnMap(backRows, today);
  const all = markTrial(members.map((m) => decorate(m, today, subs)), trialSet).map((m) => withBack(m, backMap[m.id], today));
  const active = all.filter((m) => m.stage !== '만료·이탈');
  const stages = { '체험': 0, '신규': 0, '정착': 0, '미출석': 0, '만료 예정': 0 };
  active.forEach((m) => { stages[m.stage] = (stages[m.stage] || 0) + 1; });
  const byId = Object.fromEntries(all.map((m) => [m.id, m]));

  // 이용권 구성: 한 사람당 하나로 (올엑세스 > 월구독 > 기간권)
  const live = allPasses.filter((p) => ['사용 중', '예정', '홀딩'].includes(p.status));
  const kinds = {}, ptLeft = {}, ptKind = {}, mainPass = {};
  live.forEach((p) => {
    const m = byId[p.member_id]; if (!m || m.stage === '만료·이탈') return;
    const g = salesGroup(p.product_name, p.category);
    (kinds[p.member_id] = kinds[p.member_id] || new Set()).add(g);
    if (g === 'PT') { ptLeft[p.member_id] = (ptLeft[p.member_id] || 0) + (p.remaining_count || 0); if (/체험/.test(p.product_name)) ptKind[p.member_id] = '체험'; }
    else if (!mainPass[p.member_id] || String(p.ends_on) > String(mainPass[p.member_id].ends_on)) mainPass[p.member_id] = p;
  });
  const comp = { '기간권': 0, '월구독': 0, '올엑세스': 0 };
  active.forEach((m) => { const k = kinds[m.id] || new Set(); comp[k.has('GX') ? '올엑세스' : (m.sub === '구독 중' || m.sub === '쉬어가기' || k.has('월구독')) ? '월구독' : '기간권']++; });
  const pt = { '진행 중': 0, '곧 끝남': 0, '쉬는 중': 0, '체험 PT': 0 };
  Object.entries(ptLeft).forEach(([id, left]) => {
    const m = byId[id];
    if (ptKind[id] === '체험') pt['체험 PT']++;
    else if (m && m.days_absent != null && m.days_absent >= 14) pt['쉬는 중']++;
    else if (left <= 3) pt['곧 끝남']++;
    else pt['진행 중']++;
  });

  // 최근 6개월 유효 회원 (각 달 마지막 날 기준, 오늘 달은 오늘)
  const trend = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.parse(`${month}-01`)); d.setUTCMonth(d.getUTCMonth() - i + 1); d.setUTCDate(0);
    const at = i === 0 ? today : d.toISOString().slice(0, 10);
    const set = new Set();
    allPasses.forEach((p) => { if (!['무효', '환불'].includes(p.status) && p.starts_on && p.ends_on && p.starts_on <= at && p.ends_on >= at && salesGroup(p.product_name, p.category) !== 'PT') set.add(p.member_id); });
    trend.push({ month: at.slice(0, 7), count: set.size });
  }

  // 출석 (입실 체크 태블릿)
  const nowMs = Date.now();
  const inGym = {}, hours = Array(24).fill(0), seenToday = new Set();
  att.forEach((a) => {
    seenToday.add(a.member_id); hours[kstHour(a.checked_at)]++;
    if (nowMs - Date.parse(a.checked_at) < 2 * 3600e3) inGym[a.member_id] = new Date(Date.parse(a.checked_at) + 9 * 3600e3).toISOString().slice(11, 16);
  });
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
  const usual = Array(24).fill(0); const usualDays = new Set();
  uniqDays(attPast).forEach((a) => { const d = kstDate(a.checked_at); if (new Date(`${d}T00:00:00Z`).getUTCDay() === dow) { usual[kstHour(a.checked_at)]++; usualDays.add(d); } });
  const nUsual = usualDays.size || 1;

  // 이번 달 매출
  const days = Number(new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).getUTCDate());
  const sales = { 헬스: 0, 월구독: 0, GX: 0, 기타: 0, 러닝크루: 0, PT: 0 };
  const daily = Array(days).fill(0);
  pays.forEach((p) => { if (p.day.slice(0, 7) !== month) return; sales[p.group] += p.amount; daily[+p.day.slice(8) - 1] += p.amount; });
  const membership = MEMBERSHIP.reduce((a, k) => a + sales[k], 0);
  const lastPay = pays.reduce((a, p) => (p.day > a ? p.day : a), '');

  // 할 일
  const passName = Object.fromEntries(Object.entries(mainPass).map(([id, p]) => [id, p.product_name]));
  const tasks = buildTasks(all, today, inGym, passName);
  // 기간 락커가 곧 끝나는 분 (7일 안): 연장 안내. 회원권도 2주 안에 끝나면 재등록 상담 때 같이 하므로 따로 안 띄운다
  assigns.forEach((x) => {
    if ((x.status || '사용 중') !== '사용 중' || x.billing !== '기간 결제' || !x.ends_on) return;
    const d = daysBetween(today, x.ends_on); if (d < 0 || d > 7) return;
    const m = byId[x.member_id]; if (!m) return;
    if (m.ends_on && daysBetween(today, m.ends_on) >= 0 && daysBetween(today, m.ends_on) <= 14) return;
    if (assigns.some((a) => a.locker_no === x.locker_no && a.member_id === x.member_id && a.status === '예정')) return; // 이미 연장해 둠
    tasks.push({ key: `locke:${m.id}:${x.ends_on}`, member_id: m.id, name: m.name, phone: m.phone, in_gym: inGym[m.id] || null, kind: '락커', stage: m.stage, tag: `${x.locker_no}번 락커 · ${d === 0 ? '오늘 끝' : `D-${d}`}`,
      title: d === 0 ? '락커가 오늘 끝나요' : `락커가 ${d}일 뒤 끝나요`, sub: [`${x.locker_no}번 락커`, `${+x.ends_on.slice(5, 7)}.${+x.ends_on.slice(8)} 만료`], action: '락커 연장 안내 문자', group: '이번 주 안에' });
  });
  // 홀딩이 끝나기 3일 전부터: 다시 오시는 날을 미리 안내 (같은 회원의 여러 이용권 홀딩은 한 줄로)
  {
    const hs = await supabase.from('crm_holds').select('pass_id,ends_on').gte('ends_on', today).lte('ends_on', addDaysYMD(today, 3));
    if (hs.error) throw hs.error;
    const pid = Object.fromEntries(allPasses.map((p) => [p.id, p])), seen = new Set(), md = (x) => `${+x.slice(5, 7)}.${+x.slice(8)}`;
    (hs.data || []).sort((a, b) => a.ends_on.localeCompare(b.ends_on)).forEach((h) => {
      const p = pid[h.pass_id]; if (!p || p.status === '무효') return;
      const m = byId[p.member_id]; if (!m || seen.has(m.id)) return; seen.add(m.id);
      const d = daysBetween(today, h.ends_on);
      tasks.push({ key: `holde:${m.id}:${h.ends_on}`, member_id: m.id, name: m.name, phone: m.phone, in_gym: inGym[m.id] || null, kind: '홀딩', stage: m.stage, ends_on: h.ends_on,
        tag: d === 0 ? '홀딩 오늘 끝' : `홀딩 D-${d}`, title: d === 0 ? '홀딩이 오늘 끝나요' : `홀딩이 ${d}일 뒤 끝나요`,
        sub: [`${md(addDaysYMD(h.ends_on, 1))}부터 다시 이용`, passName[m.id] || p.product_name], action: '복귀 안내 문자', group: '지금 바로' }); // 3일 안에 끝나는 일이라 '지금' 칸 (재등록 D-3과 같은 기준)
    });
  }
  // 기간 락커가 끝났는데 아직 정리(비우기·비밀번호 변경) 안 한 락커: 정리하거나 회수할 때까지 계속 띄운다 (락커판의 '만료'와 같은 기준)
  const lx = await supabase.from('crm_locker_assignments').select('locker_no,member_id,ends_on,lock_code_changed_at').eq('status', '만료').eq('billing', '기간 결제').lt('ends_on', today).order('ends_on', { ascending: false });
  const lxSeen = new Set();
  if (!lx.error) lx.data.forEach((x) => {
    if (lxSeen.has(x.locker_no)) return; lxSeen.add(x.locker_no); // 락커마다 가장 최근 것만
    const m = byId[x.member_id]; if (!m) return;
    if (assigns.some((a) => a.locker_no === x.locker_no)) return; // 다시 등록했거나 다른 분이 쓰는 중
    if (x.lock_code_changed_at && kstDate(x.lock_code_changed_at) >= x.ends_on) return;
    tasks.push({ key: `lockx:${m.id}:${x.ends_on}`, member_id: m.id, name: m.name, phone: m.phone, in_gym: inGym[m.id] || null, kind: '락커', stage: m.stage, tag: `${x.locker_no}번 락커`,
      title: '락커 기간이 끝났어요 · 짐을 비우고 비밀번호를 바꿔주세요', sub: [`${x.locker_no}번 락커`, `${+x.ends_on.slice(5, 7)}.${+x.ends_on.slice(8)} 만료`], action: '락커 정리 완료', group: '이번 주 안에' });
  });
  // 구독에 락커 애드온을 넣었는데 아직 락커 번호가 없는 분
  // 락커가 이미 배정돼 있으면(브로제이에서 가져온 '기간 결제' 락커 포함) 할 일에 안 띄운다
  const subLock = new Set(assigns.filter((a) => ['사용 중', '예정', '홀딩'].includes(a.status || '사용 중')).map((a) => a.member_id));
  all.forEach((m) => {
    const sb = subOf(m, subs);
    if (!sb || !['active', 'paused'].includes(sb.status) || !(sb.addons || []).includes('locker') || subLock.has(m.id)) return;
    tasks.push({ key: `lock:${m.id}:`, member_id: m.id, name: m.name, phone: m.phone, in_gym: inGym[m.id] || null, kind: '락커', stage: m.stage, tag: '구독 락커',
      title: '월구독에 락커를 추가했어요 · 락커 번호를 정해주세요', sub: ['월구독 · 락커 애드온', m.last_attended_on ? `마지막 출석 ${+m.last_attended_on.slice(5, 7)}.${+m.last_attended_on.slice(8)}` : '방문 기록 없음'], action: '락커 번호 배정', group: '오늘 안에' });
  });
  // 문의 리턴 연락: 결과가 아직 없고 리턴 날짜가 오늘이거나 지난 문의 (7일 안)
  inq.data.filter((q) => !q.result && !q.member_id && q.return_on && q.return_on <= today && daysBetween(q.return_on, today) <= 7).forEach((q) => {
    const sm = parseInqSummary(q.summary);
    const late = daysBetween(q.return_on, today);
    tasks.push({ key: `inq:${q.id}:${q.return_on}`, member_id: null, inquiry_id: q.id, name: q.name, phone: q.phone, in_gym: null, kind: '유입', stage: '유입',
      tag: `리턴${late ? ` ${late}일 지남` : ' 오늘'}`, title: `상담 ${daysBetween(kstDate(q.inquired_at), today)}일째 · 리턴 연락할 날`,
      sub: [q.source || '문의', ...(sm.reason ? [`미등록 사유: ${sm.reason}`] : []), ...(q.staff_name ? [`상담 ${q.staff_name}`] : [])], action: '리턴 전화', group: '오늘 안에' });
  });
  const done = Object.fromEntries(doneRows.filter((r) => !r.task_key.startsWith('snz:')).map((r) => [r.task_key, r]));
  // '안 받음'으로 미룬 일: due_on 전까지 숨기고, 그날 다시 올라온다
  const snz = Object.fromEntries(doneRows.filter((r) => r.task_key.startsWith('snz:') && r.due_on && r.due_on > today).map((r) => [r.task_key.slice(4), r]));
  const doneToday = doneRows.filter((r) => kstDate(r.done_at) === today);
  // 다음 연락일을 정해 둔 일은 그날 다시 올라온다 (그 전까지는 숨김)
  const again = (r) => r && r.next_on && r.next_on <= today && kstDate(r.done_at) < today;
  const list = tasks.filter((t) => !done[t.key] || kstDate(done[t.key].done_at) === today || again(done[t.key]))
    .map((t) => (again(done[t.key]) ? { ...t, tag: '다시 연락하는 날', group: '오늘 안에' } : done[t.key] ? { ...t, done: true, done_by: done[t.key].done_by, done_at: done[t.key].done_at, result: done[t.key].result } : snz[t.key] ? { ...t, snoozed: snz[t.key].due_on, snoozed_by: snz[t.key].done_by } : t));
  const staffStats = {};
  (staff.data || []).forEach((s) => { staffStats[s.name] = { today: 0, month: 0 }; });
  doneRows.filter((r) => r.done_at >= monthStartISO).forEach((r) => { const s = (staffStats[r.done_by] = staffStats[r.done_by] || { today: 0, month: 0 }); s.month++; if (kstDate(r.done_at) === today) s.today++; });

  // 직원 퇴근 미기록 (지난 2주, 오늘 제외) → 매니저가 출근부에서 입력
  let workMissing = [];
  try {
    const wm = await supabase.from('crm_staff_attendance').select('id,staff_id,work_date,in_at').is('out_at', null).lt('work_date', today).gte('work_date', iso2(Date.parse(today) - 14 * DAY));
    if (!wm.error && wm.data && wm.data.length) {
      const sl = (await supabase.from('crm_staff').select('id,name,role')).data || [];
      const nm = Object.fromEntries(sl.map((x) => [x.id, x.name])), free = new Set(sl.filter((x) => isViewRole(x.role)).map((x) => x.id)); // 프리 트레이너는 출근만 찍는다 → 퇴근 미기록으로 안 띄운다
      workMissing = wm.data.filter((r) => !free.has(r.staff_id)).map((r) => ({ id: r.id, name: nm[r.staff_id] || '-', day: r.work_date, in: kstHM(r.in_at) })).sort((a, b) => b.day.localeCompare(a.day));
    }
  } catch (e) { workMissing = []; }
  const thisMonthLapsed = all.filter((m) => m.stage === '만료·이탈' && m.ends_on && m.ends_on.slice(0, 7) === month).length;
  return [200, {
    today, now: new Date().toISOString(),
    staffLeft: ((await supabase.from('crm_staff').select('name').eq('active', false)).data || []).map((x) => x.name), // 퇴사한 직원 이름 (담당 칸에 '퇴사' 표시)
    snapshotAt: snap.data[0] ? snap.data[0].created_at : null, lastPayDay: lastPay || null,
    totals: {
      members: totalCount.count, active: active.length, holding: active.filter((m) => m.holding).length,
      // 정착: 처음 시작한 지 1~2달 된 분 중 지금도 오시는 분 (최근 2주 안에 방문)
      settle: (() => { const g = all.filter((m) => m.first_started_on && m.first_started_on >= addDaysYMD(today, -60) && m.first_started_on <= addDaysYMD(today, -29)); return { n: g.length, kept: g.filter((m) => m.stage !== '만료·이탈' && m.days_absent != null && m.days_absent < 14).length }; })(),
      inquiries30: inq.data.filter((q) => !q.result || q.result === '상담 중').length, lapsedThisMonth: thisMonthLapsed,
      lockers: lockerTotal(lockers.data), lockersUsed: new Set(assigns.map((a) => a.locker_no)).size,
      lockerSoon: assigns.filter((a) => a.ends_on && daysBetween(today, a.ends_on) >= 0 && daysBetween(today, a.ends_on) <= 7).length,
      ptMembers: Object.keys(ptLeft).length, ptSessionsLeft: Object.values(ptLeft).reduce((a, b) => a + b, 0),
      endingToday: active.filter((m) => m.days_left === 0).length,
      subscribers: comp['월구독'], subCancel: all.filter((m) => m.sub === '해지 신청' && m.stage === '만료 예정').length, subFail: all.filter((m) => m.sub === '결제 실패' && m.stage === '만료 예정').length,
    },
    stages, comp, pt, trend,
    attendance: { now: Object.keys(inGym).length, today: seenToday.size, hours, usual: usual.map((v) => Math.round((v / nUsual) * 10) / 10), hasUsual: usualDays.size > 0 },
    sales: { month, days, byGroup: sales, membership, pt: sales.PT, total: membership + sales.PT, daily, target: finance.target, breakeven: finance.breakeven, floor: finance.floor, ptPay: finance.ptPay, profit: finance.profit },
    tasks: list, doneToday: doneToday.length, workMissing,
    staff: sortStaff(staff.data || [], smeta.order).map((s) => ({ ...s, ...(staffStats[s.name] || { today: 0, month: 0 }) })),
    roleColors: roleColorsOf(sroles, smeta.colors),
  }];
}

// ---------- 할 일 완료 ----------
const TASK_KEY = /^(exp|pay|abs14|abs30|abs90|nov|new|back|lapse|inq|lockx|locke|holde|subr|rv):[0-9a-f-]{36}:[0-9-]{0,10}$/;
const TASK_RESULTS = ['연락 완료', '문자 보냄', '직접 만남', '재등록 의사 있음', '거절', '안 받음'];
const TASK_LABEL = { exp: '재등록 안내', pay: '결제 실패 안내', abs14: '미출석 안부', abs30: '1달 미출석 연락', abs90: '3달 미출석 연락', nov: '첫 방문 연락', new: '신규 안부', back: '복귀 안부', lapse: '복귀 안내', inq: '리턴 연락', lockx: '락커 정리', locke: '락커 연장 안내', holde: '홀딩 복귀 안내', subr: '쉬어가기 복귀 안내', rv: '방문 약속 연락' };
async function taskSnooze({ key, staff, days = 1 }) {
  if (!TASK_KEY.test(String(key || ''))) return [400, { error: '할 일 정보가 맞지 않아요' }];
  const name = String(staff || '').trim();
  if (!name) return [400, { error: '처리한 직원을 골라주세요' }];
  const n = Math.min(7, Math.max(1, Math.round(Number(days) || 1)));
  const [kind, refId] = key.split(':');
  const isInq = kind === 'inq';
  const until = new Date(Date.parse(todayKST()) + n * DAY).toISOString().slice(0, 10);
  const { error } = await supabase.from('crm_tasks').upsert({ task_key: `snz:${key}`, member_id: isInq ? null : refId, inquiry_id: isInq ? refId : null, kind: 'snooze', due_on: until, done_at: new Date().toISOString(), done_by: name, result: '안 받음 · 다시 연락' }, { onConflict: 'task_key' });
  if (error) throw error;
  if (!isInq) await supabase.from('crm_events').insert({ member_id: refId, kind: '할 일', body: `${TASK_LABEL[kind]} · 안 받음 → ${+until.slice(5, 7)}.${+until.slice(8)} 다시 연락`, staff_name: name });
  return [200, { success: true, until }];
}
const CONTACT_METHODS = ['전화', '문자', '인사'];
const CONTACT_RESULTS = ['통화함', '안 받음', '재등록 의사', '거절'];
async function taskDone({ key, staff, note, result, method }) {
  method = CONTACT_METHODS.includes(method) ? method : null;
  if (result && TASK_RESULTS.includes(result)) note = `${result}${note ? ` · ${note}` : ''}`;
  if (!TASK_KEY.test(String(key || ''))) return [400, { error: '할 일 정보가 맞지 않아요' }];
  const name = String(staff || '').trim();
  if (!name) return [400, { error: '처리한 직원을 골라주세요' }];
  const s = await supabase.from('crm_staff').select('id').eq('name', name).eq('active', true).maybeSingle();
  if (s.error) throw s.error;
  if (!s.data) return [400, { error: '직원 명단에 없는 이름이에요' }];
  const [kind, refId] = key.split(':');
  const isInq = kind === 'inq';
  const member_id = isInq ? null : refId;
  const ins = await supabase.from('crm_tasks').upsert({ task_key: key, member_id, inquiry_id: isInq ? refId : null, kind, due_on: todayKST(), done_at: new Date().toISOString(), done_by: name, result: note ? String(note).slice(0, 300) : null, method, next_on: null }, { onConflict: 'task_key' });
  if (ins.error) throw ins.error;
  if (isInq) return [200, { success: true }];
  if (kind === 'lockx') await supabase.from('crm_locker_assignments').update({ lock_code_changed_at: new Date().toISOString() }).eq('member_id', member_id).eq('ends_on', key.split(':')[2]).eq('billing', '기간 결제');
  await supabase.from('crm_events').insert({ member_id, kind: method ? '연락' : '할 일', body: `${method ? `${method} · ` : ''}${TASK_LABEL[kind]}${note ? ` · ${String(note).slice(0, 300)}` : ''}`, staff_name: name });
  return [200, { success: true }];
}
// 연락 뒤 필요할 때만: 결과와 다음 연락일 (둘 다 선택). '안 받음'인데 날짜가 없으면 내일 다시 올린다.
async function contactUpdate({ key, result, next_on, staff, note }) {
  if (!TASK_KEY.test(String(key || ''))) return [400, { error: '할 일 정보가 맞지 않아요' }];
  const today = todayKST(), patch = {};
  if (result !== undefined) { if (result && !CONTACT_RESULTS.includes(result)) return [400, { error: '결과를 다시 골라주세요' }]; patch.result = result || null; }
  if (next_on !== undefined) { if (next_on && (!/^\d{4}-\d{2}-\d{2}$/.test(next_on) || next_on <= today || next_on > addDaysYMD(today, 90))) return [400, { error: '다음 연락일은 내일부터 90일 안에서 골라주세요' }]; patch.next_on = next_on || null; }
  if (patch.result === '안 받음' && !next_on) patch.next_on = addDaysYMD(today, 1);
  if (staff !== undefined && staff) { // 누가 했는지 바꾸기 (명단에 있는 이름만)
    const nm = String(staff).trim(); const ok = await supabase.from('crm_staff').select('id').eq('name', nm).eq('active', true).maybeSingle();
    if (ok.error) throw ok.error; if (!ok.data) return [400, { error: '직원 명단에 없는 이름이에요' }]; patch.done_by = nm; }
  const row = await supabase.from('crm_tasks').select('member_id,done_by,result').eq('task_key', key).maybeSingle();
  if (row.error) throw row.error;
  if (!row.data) return [404, { error: '연락 기록을 찾을 수 없어요' }];
  // 결과(고른 것)와 메모(적은 것)는 한 칸에 '결과 · 메모'로 같이 둔다
  if (patch.result !== undefined || note !== undefined) {
    const cur = String(row.data.result || ''), head = cur.split(' · ')[0], hasHead = CONTACT_RESULTS.includes(head);
    const r1 = patch.result !== undefined ? patch.result : (hasHead ? head : null);
    const n1 = note !== undefined ? String(note || '').trim().slice(0, 200) : (hasHead ? cur.split(' · ').slice(1).join(' · ') : cur);
    patch.result = [r1, n1].filter(Boolean).join(' · ') || null;
  }
  if (!Object.keys(patch).length) return [400, { error: '바꿀 내용이 없어요' }];
  if (patch.done_by) row.data.done_by = patch.done_by;
  const up = { data: row.data }, upd = await supabase.from('crm_tasks').update(patch).eq('task_key', key);
  if (upd.error) throw upd.error;
  if (up.data.member_id) { // 이력에는 연락 한 건을 한 줄로: 방금 남긴 줄 뒤에 결과·다음 연락일을 붙인다
    const now = await supabase.from('crm_tasks').select('result,next_on').eq('task_key', key).maybeSingle();
    const tail = [now.data && now.data.result, now.data && now.data.next_on ? `다음 연락 ${+now.data.next_on.slice(5, 7)}.${+now.data.next_on.slice(8)}` : null].filter(Boolean).join(' · ');
    const ev = await supabase.from('crm_events').select('id,body,at').eq('member_id', up.data.member_id).eq('kind', '연락').order('at', { ascending: false }).limit(1);
    const last = (ev.data || [])[0];
    if (last && last.id != null && kstDate(last.at) === today) await supabase.from('crm_events').update({ body: `${String(last.body).split(' → ')[0]}${tail ? ` → ${tail}` : ''}`, staff_name: up.data.done_by }).eq('id', last.id);
    else if (tail) await supabase.from('crm_events').insert({ member_id: up.data.member_id, kind: '연락', body: tail, staff_name: up.data.done_by });
  }
  return [200, { success: true, ...patch }];
}
async function taskUndo({ key }) {
  if (!TASK_KEY.test(String(key || ''))) return [400, { error: '할 일 정보가 맞지 않아요' }];
  const dayStart = new Date(Date.parse(`${todayKST()}T00:00:00+09:00`)).toISOString();
  const row = await supabase.from('crm_tasks').select('member_id,kind,method,done_at').eq('task_key', key).gte('done_at', dayStart).maybeSingle();
  const del = await supabase.from('crm_tasks').delete().eq('task_key', key).gte('done_at', dayStart);
  if (del.error) throw del.error;
  // 되돌리면 회원 이력에 남긴 줄도 같이 지운다 (안 그러면 안 한 연락이 이력에 남는다)
  if (row.data && row.data.member_id && TASK_LABEL[row.data.kind]) {
    const ev = await supabase.from('crm_events').select('id,body,at').eq('member_id', row.data.member_id).in('kind', ['연락', '할 일']).gte('at', dayStart).order('at', { ascending: false }).limit(5);
    const head = `${row.data.method ? `${row.data.method} · ` : ''}${TASK_LABEL[row.data.kind]}`;
    const hit = (ev.data || []).find((e) => String(e.body || '').startsWith(head));
    if (hit && hit.id != null) await supabase.from('crm_events').delete().eq('id', hit.id);
  }
  return [200, { success: true }];
}

// ---------- 문의 등록 (AI 정리는 나중에) ----------
// summary 에 미등록 사유·관심 상품·다음 할 일을 JSON 으로 담는다
function parseInqSummary(t) { try { const v = JSON.parse(t || '{}'); return v && typeof v === 'object' ? v : {}; } catch (e) { return t ? { note: t } : {}; } }
const INQ_SOURCES = ['워크인', '전화 문의', '네이버 검색', '인스타 DM', '지인소개', '990홈페이지', '전단지', '당근', '기타'];
async function inquiryAdd({ name, phone, source, staff, note, reason, interest, next, return_on }) {
  const n = String(name || '').trim().slice(0, 30);
  const digits = String(phone || '').replace(/\D/g, '');
  if (!n) return [400, { error: '이름을 적어주세요' }];
  const ph = digits.length === 11 ? `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7)}` : digits.length === 10 ? `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}` : (phone ? String(phone).slice(0, 20) : null);
  const ret = /^\d{4}-\d{2}-\d{2}$/.test(String(return_on || '')) ? return_on : new Date(Date.parse(todayKST()) + 3 * DAY).toISOString().slice(0, 10);
  // 이미 회원이면 알려준다
  let existing = null;
  if (ph) { const ex = await supabase.from('crm_members').select('id,name').eq('phone', ph).limit(3); if (ex.error) throw ex.error; existing = (ex.data || []).find((m) => m.name === n) || null; }
  const summary = JSON.stringify({ reason: reason ? String(reason).slice(0, 60) : '', interest: interest ? String(interest).slice(0, 60) : '', next: next ? String(next).slice(0, 200) : '' });
  const { data, error } = await supabase.from('crm_inquiries').insert({ name: n, phone: ph, source: INQ_SOURCES.includes(source) ? source : '기타', raw_note: note ? String(note).slice(0, 2000) : null, summary, staff_name: staff ? String(staff).slice(0, 20) : null, return_on: ret, result: null, member_id: existing ? existing.id : null, inquired_at: new Date().toISOString() }).select('id').maybeSingle();
  if (error) throw error;
  return [200, { success: true, id: data && data.id, existing, return_on: ret }];
}
const INQ_OK = 'legacy_id.is.null,legacy_id.like.notion:*';
async function inquiryList() {
  const [data, sync] = await Promise.all([
    selectAll(() => supabase.from('crm_inquiries').select('id,legacy_id,name,phone,source,raw_note,summary,staff_name,return_on,result,member_id,inquired_at').or(INQ_OK).order('inquired_at', { ascending: false })),
    syncStatus(),
  ]);
  return [200, { today: todayKST(), inquiries: data.map((q) => ({ ...q, ...parseInqSummary(q.summary), raw_note: q.raw_note ? q.raw_note.slice(0, 600) : null, from_notion: String(q.legacy_id || '').startsWith('notion:'), legacy_id: undefined, summary: undefined })), sources: INQ_SOURCES, sync }];
}
async function inquiryUpdate({ id, result, reason, return_on }) {
  if (!id) return [400, { error: '필수 정보 누락' }];
  const cur = await supabase.from('crm_inquiries').select('summary').eq('id', id).maybeSingle();
  if (cur.error) throw cur.error;
  if (!cur.data) return [404, { error: '문의를 찾을 수 없어요' }];
  const patch = {};
  if (result !== undefined) patch.result = ['등록', '미등록', '상담 중'].includes(result) ? result : null;
  if (return_on !== undefined) patch.return_on = /^\d{4}-\d{2}-\d{2}$/.test(String(return_on || '')) ? return_on : null;
  if (reason !== undefined) { const sm = parseInqSummary(cur.data.summary); sm.reason = String(reason || '').slice(0, 60); patch.summary = JSON.stringify(sm); }
  const { error } = await supabase.from('crm_inquiries').update(patch).eq('id', id);
  if (error) throw error;
  return inquiryList({});
}

// ---------- PT 현황 ----------
async function ptBoard({ period = 'month' }) {
  const today = todayKST();
  const month = period === 'lastmonth' ? new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 2, 1)).toISOString().slice(0, 7) : today.slice(0, 7);
  const from = period === 'year' ? `${today.slice(0, 4)}-01-01` : `${month}-01`;
  const to = period === 'year' ? today : new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).toISOString().slice(0, 10);
  const COLS = 'id,member_id,product_name,category,status,starts_on,ends_on,total_count,remaining_count,trainer,price_paid,registered_on';
  // 필요한 걸 한 번에 같이 묻는다 (서버↔DB 왕복 줄이기)
  const [a, b, sess, nrows, nlogs, sync, staffRes] = await Promise.all([
    selectAll(() => supabase.from('crm_passes').select(COLS).eq('category', 'PT')),
    selectAll(() => supabase.from('crm_passes').select(COLS).ilike('product_name', '%PT%')),
    selectAll(() => supabase.from('crm_pt_sessions').select('pass_id,member_id,trainer,unit_price,at').gte('at', kstStart(from)).lt('at', kstEndEx(to))).catch(() => []),
    selectAll(() => supabase.from('crm_pt_notion').select('*')),
    selectAll(() => supabase.from('crm_pt_notion_log').select('notion_id,trainer,member_id,delta,day').gte('day', from).lte('day', to)),
    syncStatus(),
    supabase.from('crm_staff').select('name,role').eq('active', true),
  ]);
  const passes = [...new Map(a.concat(b).map((p) => [p.id, p])).values()];
  const pts = passes.filter((p) => salesGroup(p.product_name, p.category) === 'PT' && p.status !== '무효');
  const live = pts.filter((p) => ['사용 중', '예정', '홀딩'].includes(p.status));
  const ids = [...new Set(pts.map((p) => p.member_id).concat(nrows.map((n) => n.member_id)).filter(Boolean))];
  const names = {};
  const nchunks = []; for (let i = 0; i < ids.length; i += 150) nchunks.push(ids.slice(i, i + 150));
  for (const { data, error } of await Promise.all(nchunks.map((c) => supabase.from('crm_members').select('id,name,phone,last_attended_on,trainer').in('id', c)))) {
    if (error) throw error;
    data.forEach((m) => { names[m.id] = m; });
  }
  const unit = (p) => (p.total_count ? Math.round((p.price_paid || 0) / p.total_count) : 0);
  const dailySess = {}; sess.forEach((x) => { const d = kstDate(x.at); dailySess[d] = (dailySess[d] || 0) + 1; });
  const trainerOf = (p) => (p.trainer || (names[p.member_id] && names[p.member_id].trainer) || '미지정').replace(/쌤|선생님|T$/g, '').trim() || '미지정';
  const newOnes = pts.filter((p) => p.registered_on && p.registered_on >= from && p.registered_on <= to);
  const rows = live.map((p) => {
    const m = names[p.member_id] || {};
    const absent = m.last_attended_on ? daysBetween(m.last_attended_on, today) : null;
    const left = p.remaining_count || 0, total = p.total_count || 0, dl = p.ends_on ? daysBetween(today, p.ends_on) : null;
    const trial = /체험/.test(p.product_name || '');
    let state = '정상';
    if (trial) state = '체험';
    else if (left <= 3) state = '곧 끝남';
    else if (absent != null && absent >= 14) state = '수업 정체';
    else if (dl != null && dl <= 14 && left >= 4) state = `기간 D-${Math.max(dl, 0)}`;
    else if (p.registered_on && daysBetween(p.registered_on, today) <= 14) state = '신규';
    return { id: p.id, member_id: p.member_id, name: m.name || '-', phone: m.phone || null, trainer: trainerOf(p), product: p.product_name, total, left, used: Math.max(0, total - left), left_amount: left * unit(p), price: p.price_paid || 0, ends_on: p.ends_on, days_left: dl, absent, state };
  }).sort((a, b) => b.left - a.left);
  // 노션 PT회원관리가 연동돼 있으면 그쪽(선생님들이 매일 입력)을 기준으로 한다
  const source = nrows.length ? 'notion' : 'broj';
  let stale = 0;
  if (nrows.length) {
    const passOf = {}; live.forEach((p) => { if (!passOf[p.member_id] || String(p.ends_on) > String(passOf[p.member_id].ends_on)) passOf[p.member_id] = p; });
    rows.length = 0;
    const staleBefore = Date.now() - 90 * DAY;
    stale = nrows.filter((n) => n.status !== '완료' && n.notion_edited_at && Date.parse(n.notion_edited_at) < staleBefore).length;
    nrows.filter((n) => n.status !== '완료' && !(n.notion_edited_at && Date.parse(n.notion_edited_at) < staleBefore)).forEach((n) => {
      const p = passOf[n.member_id] || null, m = names[n.member_id] || {};
      const total = n.total || 0, used = n.used || 0, left = n.remaining != null ? n.remaining : Math.max(0, total - used);
      const u = p ? unit(p) : 0, dl = p && p.ends_on ? daysBetween(today, p.ends_on) : null;
      let state = n.status === '쉬는 중' ? '수업 정체' : left <= 3 ? '곧 끝남' : dl != null && dl <= 14 && left >= 4 ? `기간 D-${Math.max(dl, 0)}` : n.status === '시작 전' ? '시작 전' : '정상';
      rows.push({ id: n.notion_id, member_id: n.member_id, name: n.name, phone: m.phone || null, trainer: n.trainer, product: n.status || '', total, left, used, left_amount: left * u, price: p ? p.price_paid || 0 : 0, ends_on: p ? p.ends_on : null, days_left: dl, absent: m.last_attended_on ? daysBetween(m.last_attended_on, today) : null, state, matched: n.matched, edited: n.notion_edited_at });
    });
    rows.sort((a, b) => b.left - a.left);
  }
  const tr = {};
  rows.forEach((r) => { const t = (tr[r.trainer] = tr[r.trainer] || { trainer: r.trainer, members: new Set(), left: 0, used: 0, left_amount: 0, used_amount: 0, new_amount: 0, new_count: 0 }); t.members.add(r.member_id); t.left += r.left; t.used += r.used; t.left_amount += r.left_amount; t.used_amount += r.used * (r.total ? Math.round(r.price / r.total) : 0); });
  // 노션은 '진우'처럼 이름만, 브로제이·직원 명단은 '박진우'처럼 성까지 → 같은 사람으로 맞춘다
  const nTrainers = [...new Set(nrows.map((n) => n.trainer))];
  const tKey = (t) => (source === 'notion' && t && t !== '미지정' ? nTrainers.find((n) => t === n || t.endsWith(n)) || t : t);
  newOnes.forEach((p) => { const k = tKey(trainerOf(p)); const t = (tr[k] = tr[k] || { trainer: k, members: new Set(), left: 0, used: 0, left_amount: 0, used_amount: 0, new_amount: 0, new_count: 0 }); t.new_amount += p.price_paid || 0; t.new_count += p.total_count || 0; });
  if (source === 'notion') Object.keys(tr).forEach((k) => { const v = tr[k]; if (!v.members.size && !v.new_amount && !v.left) delete tr[k]; });
  const unitOfMember = {}; live.forEach((p) => { unitOfMember[p.member_id] = unit(p); });
  if (source === 'notion') { sess.length = 0; nlogs.filter((l) => l.delta > 0).forEach((l) => { for (let i = 0; i < l.delta; i++) sess.push({ trainer: l.trainer, member_id: l.member_id, unit_price: unitOfMember[l.member_id] || 0, at: `${l.day}T12:00:00+09:00` }); }); Object.keys(dailySess).forEach((k) => delete dailySess[k]); sess.forEach((x) => { const d = x.at.slice(0, 10); dailySess[d] = (dailySess[d] || 0) + 1; }); }
  sess.forEach((x) => { const k = (x.trainer || '미지정'); const t = (tr[k] = tr[k] || { trainer: k, members: new Set(), left: 0, used: 0, left_amount: 0, used_amount: 0, new_amount: 0, new_count: 0 }); t.period_used = (t.period_used || 0) + 1; t.period_amount = (t.period_amount || 0) + (x.unit_price || 0); });
  const trainers = Object.values(tr).map((t) => ({ ...t, members: t.members.size, period_used: t.period_used || 0, period_amount: t.period_amount || 0 })).sort((a, b) => b.members - a.members);
  const status = { '진행 중': 0, '쉬는 중': 0, '곧 끝남': 0, '체험 PT': 0 };
  const seen = new Set();
  rows.forEach((r) => { const k = r.member_id || r.id; if (seen.has(k)) return; seen.add(k); status[r.state === '체험' ? '체험 PT' : r.state === '수업 정체' ? '쉬는 중' : r.state === '곧 끝남' ? '곧 끝남' : '진행 중']++; });
  // 전체 PT 진행 속도(지금까지 쓴 횟수 ÷ 지난 기간)로 '다 쓰려면' 추정
  let usedSum = 0, monthsSum = 0;
  rows.forEach((r) => { const p = live.find((x) => x.id === r.id); if (p && p.starts_on && r.used) { usedSum += r.used; monthsSum += Math.max(0.5, daysBetween(p.starts_on, today) / 30); } });
  const perMonth = monthsSum ? usedSum / monthsSum * (rows.filter((r) => r.used).length || 1) : 0;
  const leftTotal = rows.reduce((a, r) => a + r.left, 0);
  const watch = [];
  rows.filter((r) => r.state === '수업 정체').slice(0, 3).forEach((r) => watch.push({ ...r, kind: '수업 정체', title: source === 'notion' ? `${r.left}회 남았는데 '쉬는 중'이에요` : `${r.left}회 남았는데 ${r.absent}일째 센터에 안 오셨어요`, sub: `남은 금액 ${r.left_amount.toLocaleString('ko-KR')}원 · 오래 끊기면 환불 요청으로 이어져요`, action: r.trainer === '미지정' ? '담당 정하고 스케줄 잡기' : `${r.trainer}쌤에게 스케줄 잡기 요청` }));
  rows.filter((r) => r.state === '곧 끝남').slice(0, 3).forEach((r) => watch.push({ ...r, kind: '곧 끝남', title: `${r.left}회 남았어요 · 재등록 상담 타이밍`, sub: `${r.total}회 중 ${r.used}회 진행`, action: r.trainer === '미지정' ? '재등록 상담 문구 복사' : `${r.trainer}쌤에게 재등록 상담 요청` }));
  rows.filter((r) => /^기간/.test(r.state)).slice(0, 3).forEach((r) => watch.push({ ...r, kind: '기간 임박', title: `${r.left}회 남았는데 기간은 ${r.days_left}일 남았어요`, sub: `남은 금액 ${r.left_amount.toLocaleString('ko-KR')}원 · 연장할지 몰아서 할지 정해야 해요`, action: '남은 횟수 안내 문자' }));
  return [200, { today, period, from, to, source, sync, stale, unmatched: rows.filter((r) => r.matched && r.matched !== '자동').length,
    registered: { members: new Set(newOnes.map((p) => p.member_id)).size, sessions: newOnes.reduce((a, p) => a + (p.total_count || 0), 0), amount: newOnes.reduce((a, p) => a + (p.price_paid || 0), 0) },
    remaining: { sessions: leftTotal, amount: rows.reduce((a, r) => a + r.left_amount, 0), months: sess.length >= 20 ? Math.round(leftTotal / (sess.length / Math.max(1, Math.round((Date.parse([to, today].sort()[0]) - Date.parse(from)) / DAY) + 1) * 30) * 10) / 10 : null },
    used: { sessions: sess.length, amount: sess.reduce((a, x) => a + (x.unit_price || 0), 0), perDay: Math.round(sess.length / Math.max(1, Math.round((Date.parse([to, today].sort()[0]) - Date.parse(from)) / DAY) + 1) * 10) / 10, daily: dailySess, lifetime: rows.reduce((a, r) => a + r.used, 0) },
    staff: staffRes.data || [],
    status, trainers, rows, watch, members: seen.size }];
}

// PT 수업 체크: 남은 횟수 1 줄이고 기록을 남긴다
async function ptSession({ pass_id, staff }) {
  if (!pass_id) return [400, { error: '필수 정보 누락' }];
  const { data: p, error } = await supabase.from('crm_passes').select('id,member_id,product_name,total_count,remaining_count,price_paid,trainer').eq('id', pass_id).maybeSingle();
  if (error) throw error;
  if (!p) return [404, { error: '이용권을 찾을 수 없어요' }];
  if (!p.remaining_count || p.remaining_count <= 0) return [400, { error: '남은 횟수가 없어요' }];
  const u = await supabase.from('crm_passes').update({ remaining_count: p.remaining_count - 1 }).eq('id', pass_id).eq('remaining_count', p.remaining_count);
  if (u.error) throw u.error;
  const unit = p.total_count ? Math.round((p.price_paid || 0) / p.total_count) : 0;
  const ins = await supabase.from('crm_pt_sessions').insert({ pass_id, member_id: p.member_id, trainer: p.trainer || null, unit_price: unit, staff_name: staff ? String(staff).slice(0, 20) : null });
  if (ins.error) throw ins.error;
  await supabase.from('crm_events').insert({ member_id: p.member_id, kind: 'PT 수업', body: `${p.product_name} · ${p.total_count - p.remaining_count + 1}회차 (남은 ${p.remaining_count - 1}회)`, staff_name: p.trainer || staff || null });
  return [200, { success: true, left: p.remaining_count - 1 }];
}
async function ptAssign({ pass_id, trainer }) {
  if (!pass_id) return [400, { error: '필수 정보 누락' }];
  const t = trainer ? String(trainer).trim().slice(0, 20) : null;
  const { error } = await supabase.from('crm_passes').update({ trainer: t }).eq('id', pass_id);
  if (error) throw error;
  return [200, { success: true }];
}
async function ptSetLeft({ pass_id, left }) {
  const n = Math.round(Number(left));
  if (!pass_id || !(n >= 0)) return [400, { error: '남은 횟수를 숫자로 적어주세요' }];
  const { data: p, error } = await supabase.from('crm_passes').select('total_count,member_id,product_name,remaining_count').eq('id', pass_id).maybeSingle();
  if (error) throw error;
  if (!p) return [404, { error: '이용권을 찾을 수 없어요' }];
  if (p.total_count && n > p.total_count) return [400, { error: `전체 ${p.total_count}회보다 많을 수 없어요` }];
  const u = await supabase.from('crm_passes').update({ remaining_count: n }).eq('id', pass_id);
  if (u.error) throw u.error;
  await supabase.from('crm_events').insert({ member_id: p.member_id, kind: 'PT', body: `${p.product_name} 남은 횟수 ${p.remaining_count ?? '-'} → ${n}회로 맞춤` });
  return [200, { success: true }];
}

// ---------- 매출 (기간별) ----------
const PLAN_PRICE = { 베이직: 39000, 스탠다드: 69000, 프리미엄: 99000 };
async function revenue({ period = 'month' }) {
  const today = todayKST();
  let from, to, label;
  if (period === 'today') { from = to = today; label = '오늘'; }
  else if (period === 'lastmonth') { const d = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 2, 1)); from = d.toISOString().slice(0, 10); to = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10); label = '지난달'; }
  else { from = `${today.slice(0, 7)}-01`; to = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7), 0)).toISOString().slice(0, 10); label = '이번 달'; }
  const [pays, finance, subs, recent] = await Promise.all([
    // 결제와 이용권 이름을 동시에 받아서 한 번 더 묻지 않게
    Promise.all([paymentsRaw(kstStart(from), kstEndEx(to)), allPassesCached()]).then(([pr, ap]) => paymentsWithGroup(null, Object.fromEntries(ap.map((x) => [x.id, x])), null, pr)),
    getFinance(),
    supabase.from('subscribers').select('name,plan,status,next_billing_date'),
    supabase.from('crm_payments').select('id,amount,paid_at,pass_id,member_id,kind,method,method_split,method_note,item').not('sales_excluded', 'is', true).order('paid_at', { ascending: false }).limit(8),
  ]);
  if (subs.error || recent.error) throw subs.error || recent.error;
  const total = pays.reduce((a, p) => a + p.amount, 0);
  const groups = { PT: 0, 헬스: 0, GX: 0, 월구독: 0, 기타: 0, 러닝크루: 0 };
  pays.forEach((p) => { groups[p.group] += p.amount; });
  const daily = {}; pays.forEach((p) => { daily[p.day] = (daily[p.day] || 0) + p.amount; });
  // 결제 실패 후 2주가 지나면 이탈로 본다 (할 일의 '만료 예정' 14일과 같게)
  const fails = (subs.data || []).filter((x) => x.status === 'payment_failed' && x.next_billing_date && daysBetween(x.next_billing_date, today) <= 14);
  // 목록: 오늘 결제, 없으면 최근 결제
  const listSrc = pays.filter((p) => p.day === today);
  const pick = listSrc.length ? listSrc : recent.data;
  const mids = [...new Set(pick.map((p) => p.member_id).filter(Boolean))];
  const nm = {};
  const [pm, nres] = await Promise.all([passesByIds(pick.map((p) => p.pass_id)), mids.length ? supabase.from('crm_members').select('id,name').in('id', mids) : { data: [] }]);
  if (nres.error) throw nres.error;
  nres.data.forEach((m) => { nm[m.id] = m.name; });
  const list = pick.map((p) => ({ id: p.id, method: p.method || null, split: p.method_split || null, note: p.method_note || null, name: p.member_id ? nm[p.member_id] || '-' : '비회원', member_id: p.member_id || null, amount: p.amount, kind: p.kind, product: (pm[p.pass_id] || {}).product_name || p.item || '-', group: salesGroup((pm[p.pass_id] || {}).product_name || p.item, (pm[p.pass_id] || {}).category), at: p.paid_at }));
  const days = Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;
  // 결제 방법 (월구독은 토스 자동결제 = 빌링결제)
  const methods = {}; PAY_METHODS.concat(['빌링결제', '미입력']).forEach((k) => { methods[k] = { amount: 0, count: 0 }; });
  pays.forEach((p) => {
    if (p.group === '월구독') { methods.빌링결제.amount += p.amount; methods.빌링결제.count++; return; }
    const sp = p.method_split && typeof p.method_split === 'object' ? Object.entries(p.method_split).filter(([k]) => PAY_METHODS.includes(k)) : [];
    if (sp.length > 1) { sp.forEach(([k, v]) => { methods[k].amount += Number(v) || 0; methods[k].count++; }); return; }
    const k = PAY_METHODS.includes(p.method) ? p.method : '미입력'; methods[k].amount += p.amount; methods[k].count++;
  });
  // 신규·재등록 (환불은 빼고, 복귀는 재등록으로, 락커 같은 추가 결제는 따로)
  const kinds = { 신규: { amount: 0, count: 0 }, 재등록: { amount: 0, count: 0 }, 추가: { amount: 0, count: 0 } }, subRenew = { amount: 0, count: 0 };
  pays.filter((p) => p.amount > 0 && p.kind !== '환불').forEach((p) => {
    const k = p.kind === '신규' ? '신규' : p.kind === '추가' ? '추가' : '재등록';
    kinds[k].amount += p.amount; kinds[k].count++;
    if (k === '재등록' && p.group === '월구독') { subRenew.amount += p.amount; subRenew.count++; }
  });
  const rf = pays.filter((p) => p.amount < 0), refund = { amount: -rf.reduce((a, p) => a + p.amount, 0), count: rf.length };
  return [200, { period, label, from, to, today, days, total, refund, count: pays.length - rf.length, groups, daily, methods, kinds, subRenew, goal: period === 'today' ? Math.round(finance.target / 30) : finance.target,
    dailyGoal: Math.round(finance.target / 30), lastPayDay: pays.reduce((a, p) => (p.day > a ? p.day : a), '') || null,
    unpaid: { count: fails.length, amount: fails.reduce((a, x) => a + (PLAN_PRICE[x.plan] || 39000), 0) },
    routes: { 토스자동결제: { amount: groups.월구독, count: pays.filter((p) => p.group === '월구독').length }, 인포결제: { amount: total - groups.월구독, count: pays.filter((p) => p.group !== '월구독').length } },
    list, listIsToday: listSrc.length > 0 }];
}

// ---------- 날짜별 등록 내역 (최신 날짜부터, 하루 단위로 끊어서 '더 보기') ----------
// before: 이 날짜 '전'까지 (YYYY-MM-DD, 없으면 오늘까지) · date: 이 날짜부터 거꾸로 · filter: all | 신규 | 재등록 | 복귀 | 환불 | nosub(월구독 자동결제 빼기)
async function salesDays({ before = '', date = '', filter = 'all', maxDays = 0 } = {}) {
  const today = todayKST(), YMD = /^\d{4}-\d{2}-\d{2}$/;
  const end = YMD.test(date) ? addDaysYMD(date, 1) : YMD.test(before) ? before : addDaysYMD(today, 1); // 이 날 0시 전까지
  const LIMIT = 150;
  let q = supabase.from('crm_payments').select('id,amount,paid_at,pass_id,member_id,kind,method,method_split,method_note,item')
    .not('sales_excluded', 'is', true).lt('paid_at', kstStart(end)).order('paid_at', { ascending: false }).limit(LIMIT);
  if (['신규', '재등록', '복귀', '추가', '환불'].includes(filter)) q = q.eq('kind', filter);
  const { data, error } = await q;
  if (error) throw error;
  const dayOf = (iso) => new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(0, 10);
  let rows = data, next = null;
  if (data.length === LIMIT) {
    const last = dayOf(data[data.length - 1].paid_at);
    const cut = data.filter((x) => dayOf(x.paid_at) !== last);
    // 마지막 날은 잘렸을 수 있어서 다음 쪽에서 통째로 보여준다 (하루가 혼자 150건을 넘으면 그대로)
    if (cut.length) { rows = cut; next = addDaysYMD(last, 1); } else next = last;
  }
  if (filter === 'nosub') rows = rows.filter((x) => !/^토스 자동결제/.test(x.method_note || ''));
  const mids = [...new Set(rows.map((x) => x.member_id).filter(Boolean))];
  const [pm, mres] = await Promise.all([passesByIds(rows.map((x) => x.pass_id)),
    mids.length ? supabase.from('crm_members').select('id,name').in('id', mids) : { data: [] }]);
  if (mres.error) throw mres.error;
  const nm = Object.fromEntries((mres.data || []).map((m) => [m.id, m.name]));
  const days = [], byDay = {};
  rows.forEach((x) => {
    const d = dayOf(x.paid_at), ps = pm[x.pass_id] || {};
    // 월구독에 락커·운동복이 붙은 결제는 item 에 '베이직 구독권 + 락커' 처럼 적어 둔다
    const product = (x.item && /구독/.test(x.item)) ? x.item : (ps.product_name || x.item || '-');
    const group = salesGroup(product, ps.category);
    const auto = /^토스 자동결제/.test(x.method_note || '') || (group === '월구독' && (!x.method || x.method === '카드')); // 월구독 카드결제 = 자동결제 (카운터 현금·계좌는 아님)
    if (!byDay[d]) { byDay[d] = { day: d, total: 0, count: 0, items: [] }; days.push(byDay[d]); }
    byDay[d].total += x.amount; byDay[d].count++;
    // PT 3회 9.9만 = 체험 PT
    const trial = group === 'PT' && (x.amount === 99000 || /체험/.test(product));
    byDay[d].items.push({ id: x.id, name: x.member_id ? nm[x.member_id] || '-' : '비회원', member_id: x.member_id || null, kind: x.kind, product, trial,
      group, amount: x.amount, method: x.method || null, split: x.method_split || null, note: auto ? null : (x.method_note || null), auto });
  });
  let outDays = days;
  if (filter === 'nosub') outDays = days.map((d) => { const it = d.items.filter((x) => !x.auto); return { ...d, items: it, count: it.length, total: it.reduce((a, x) => a + x.amount, 0) }; }).filter((d) => d.items.length);
  const n = Math.max(0, Math.min(60, Number(maxDays) || 0));
  if (n && outDays.length > n) { outDays = outDays.slice(0, n); next = outDays[n - 1].day; } // 이 날 '전'부터 다음 쪽
  return [200, { today, days: outDays, next }];
}

// ---------- 보고서 v2 (월 + 주차, 크마스터처럼 보기 쉽게) ----------
const isTrialName = (nm) => /체험|^PT ?3회$/.test(nm || '');
function monthWeeks(ym) {
  const [y, m] = ym.split('-').map(Number), last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const out = []; for (let i = 0; i * 7 < last; i++) out.push({ n: i + 1, from: `${ym}-${String(i * 7 + 1).padStart(2, '0')}`, to: `${ym}-${String(Math.min(last, i * 7 + 7)).padStart(2, '0')}` });
  return out;
}
async function reportV2({ ym, week }) {
  const today = todayKST();
  const YM = /^\d{4}-\d{2}$/.test(String(ym || '')) && ym <= today.slice(0, 7) ? ym : today.slice(0, 7);
  const weeks = monthWeeks(YM), wk = weeks.find((w) => w.n === Number(week)) || null;
  const iso = (t) => new Date(t).toISOString().slice(0, 10);
  const [y, m] = YM.split('-').map(Number);
  let from, to, prevFrom, prevTo, label;
  if (wk) { from = wk.from; to = wk.to; prevFrom = iso(Date.parse(from) - 7 * DAY); prevTo = iso(Date.parse(from) - DAY); label = `${m}월 ${wk.n}주차`; }
  else { from = `${YM}-01`; to = weeks[weeks.length - 1].to; prevFrom = iso(Date.UTC(y, m - 2, 1)); prevTo = iso(Date.UTC(y, m - 1, 0)); label = `${y}년 ${m}월`; }
  // 진행 중인 기간은 지난 기간도 같은 날짜 수만큼만 비교
  const partial = to > today, end = partial ? today : to;
  const n = Math.round((Date.parse(end) - Date.parse(from)) / DAY) + 1;
  const prevEnd = partial ? [prevTo, iso(Date.parse(prevFrom) + (n - 1) * DAY)].sort()[0] : prevTo;
  const inR = (d, a, b) => d && d >= a && d <= b;
  const t12 = iso(Date.UTC(y, m - 12, 1));
  const [allPasses, pays, inqs, att, subs, members] = await Promise.all([
    allPassesCached(),
    paymentsWithGroup(kstStart(t12 < prevFrom ? t12 : prevFrom), {}, kstEndEx(to)),
    selectAll(() => supabase.from('crm_inquiries').select('id,name,phone,member_id,source,result,summary,raw_note,inquired_at').or(INQ_OK)),
    selectAll(() => supabase.from('crm_attendance').select('member_id,checked_at').gte('checked_at', kstStart(prevFrom)).lt('checked_at', kstEndEx(to))),
    supabase.from('subscribers').select('cancelled_at,status,churn_reason'),
    memo('members_min', 120000, () => selectAll(() => supabase.from('crm_members').select('id,name,phone'))),
  ]);
  if (subs.error) throw subs.error;
  const person = Object.fromEntries(members.map((x) => [x.id, x]));
  const passById = Object.fromEntries(allPasses.map((x) => [x.id, x]));
  const byMember = {}; allPasses.forEach((x) => { (byMember[x.member_id] = byMember[x.member_id] || []).push(x); });
  const firstReg = {}; allPasses.forEach((x) => { if (x.registered_on && (!firstReg[x.member_id] || x.registered_on < firstReg[x.member_id])) firstReg[x.member_id] = x.registered_on; });
  const isCount = (x) => salesGroup(x.product_name, x.category) === 'PT' || (x.total_count > 0 && !/개월|구독/.test(x.product_name || ''));
  // ① 회원 현황 (기간 마지막 날 기준)
  const snap = (d) => {
    const live = allPasses.filter((x) => x.starts_on && x.starts_on <= d && (!x.ends_on || x.ends_on >= d) && !isTrialName(x.product_name));
    const all = new Set(live.map((x) => x.member_id)), per = new Set(live.filter((x) => !isCount(x)).map((x) => x.member_id)), cnt = new Set(live.filter(isCount).map((x) => x.member_id));
    const hold = new Set(live.filter((x) => x.status === '홀딩').map((x) => x.member_id));
    return { total: all.size, period: per.size, count: cnt.size, holding: hold.size };
  };
  const sNow = snap(end), sPrev = snap(prevEnd);
  const trials = {}; allPasses.filter((x) => isTrialName(x.product_name) && inR(x.registered_on, from, end)).forEach((x) => { trials[x.product_name] = (trials[x.product_name] || 0) + 1; });
  // ② 매출 현황
  const pIn = pays.filter((p) => inR(p.day, from, end)), pPrev = pays.filter((p) => inR(p.day, prevFrom, prevEnd));
  const sum = (a) => a.reduce((x, p) => x + p.amount, 0);
  const groups = { 헬스: 0, GX: 0, 월구독: 0, PT: 0, 기타: 0, 러닝크루: 0 }; pIn.forEach((p) => { groups[p.group] = (groups[p.group] || 0) + p.amount; });
  const top = {}; pIn.forEach((p) => { const nm = (passById[p.pass_id] || {}).product_name || '기타'; const o = (top[nm] = top[nm] || { name: nm, count: 0, amount: 0 }); o.count++; o.amount += p.amount; });
  // ③ 고객 퍼널: 유입 → 체험 → 정규 등록(처음 오신 분) → 재등록
  const qIn = inqs.filter((q) => inR(kstDate(q.inquired_at), from, end));
  const bare = (v) => String(v || '').replace(/\(.*?\)|\s/g, '');
  const trialPeople = {}, newPeople = {};
  pIn.forEach((p) => {
    const nm = (passById[p.pass_id] || {}).product_name || '';
    if (isTrialName(nm)) { if (!trialPeople[p.member_id]) trialPeople[p.member_id] = { day: p.day, product: nm }; return; }
    if (p.kind === '신규' && firstReg[p.member_id] && firstReg[p.member_id] >= from && !newPeople[p.member_id]) newPeople[p.member_id] = { day: p.day, product: nm };
  });
  // 브로제이가 '신규'로 안 찍었어도 처음 등록이 이 기간이면 처음 오신 분
  allPasses.filter((x) => !isTrialName(x.product_name) && x.registered_on && inR(x.registered_on, from, end) && firstReg[x.member_id] === x.registered_on && !newPeople[x.member_id]).forEach((x) => { newPeople[x.member_id] = { day: x.registered_on, product: x.product_name }; });
  const returnedN = new Set(pIn.filter((p) => p.kind === '신규' && !isTrialName((passById[p.pass_id] || {}).product_name) && firstReg[p.member_id] && firstReg[p.member_id] < from).map((p) => p.member_id)).size;
  const inqOf = (mid, day) => {
    const ps = person[mid] || {}, until = iso(Date.parse(day) + DAY), since = iso(Date.parse(day) - 180 * DAY);
    let qs = inqs.filter((q) => (q.member_id === mid || (ps.phone && q.phone === ps.phone)) && kstDate(q.inquired_at) <= until);
    if (!qs.length && ps.name) qs = inqs.filter((q) => bare(q.name) === bare(ps.name) && kstDate(q.inquired_at) <= until && kstDate(q.inquired_at) >= since);
    return qs.map((q) => kstDate(q.inquired_at)).sort().pop() || null;
  };
  const regList = Object.entries(newPeople).map(([mid, v]) => { const q = inqOf(mid, v.day); return { member_id: mid, name: (person[mid] || {}).name || '-', day: v.day, product: v.product, origin: q && q >= from ? '이 기간 문의' : q ? '그 전 문의' : '워크인 로그에 없음', inq_day: q }; }).sort((a, b) => b.day.localeCompare(a.day));
  const fromInq = regList.filter((r) => r.origin === '이 기간 문의').length;
  const qState = (q) => (q.result === '등록' ? '전환 완료' : q.result === '미등록' ? '미전환' : '진행 중');
  const inqList = qIn.map((q) => { const sm = parseInqSummary(q.summary); return { member_id: q.member_id, name: q.name, day: kstDate(q.inquired_at), state: qState(q), source: q.source, memo: [sm.reason ? `사유 ${sm.reason}` : '', sm.interest ? `관심 ${sm.interest}` : '', (q.raw_note || '').slice(0, 80)].filter(Boolean).join(' · ') }; }).sort((a, b) => b.day.localeCompare(a.day));
  const trialList = Object.entries(trialPeople).map(([mid, v]) => { const conv = (byMember[mid] || []).some((x) => !isTrialName(x.product_name) && x.registered_on && x.registered_on >= v.day); return { member_id: mid, name: (person[mid] || {}).name || '-', day: v.day, product: v.product, state: conv ? '전환 완료' : '미전환' }; });
  // 재등록: 이 기간에 끝난 회원권(PT·체험·월구독 제외) 중 45일 안에 다음 걸 산 사람
  const nonPT = allPasses.filter((x) => !['PT', '월구독'].includes(salesGroup(x.product_name, x.category)) && !isTrialName(x.product_name));
  const endedBy = {}; nonPT.filter((x) => inR(x.ends_on, from, end)).forEach((x) => { if (!endedBy[x.member_id] || x.ends_on > endedBy[x.member_id].ends_on) endedBy[x.member_id] = x; });
  const renewList = Object.entries(endedBy).map(([mid, x]) => { const nx = (byMember[mid] || []).find((z) => z.id !== x.id && !isTrialName(z.product_name) && z.ends_on > x.ends_on && z.starts_on && z.starts_on <= iso(Date.parse(x.ends_on) + 45 * DAY)); return { member_id: mid, name: (person[mid] || {}).name || '-', day: x.ends_on, product: x.product_name, state: nx ? '재등록' : x.ends_on >= today ? '아직 남음' : '안 함', next: nx ? nx.product_name : null }; }).sort((a, b) => a.day.localeCompare(b.day));
  const renewed = renewList.filter((r) => r.state === '재등록').length, endedDone = renewList.filter((r) => r.state !== '아직 남음').length;
  // ④ 최근 12개월
  const months = []; for (let i = 11; i >= 0; i--) months.push(iso(Date.UTC(y, m - 1 - i, 1)).slice(0, 7));
  const trend = months.map((mo) => ({ ym: mo, revenue: pays.filter((p) => p.day.slice(0, 7) === mo).reduce((a, p) => a + p.amount, 0), newPeople: Object.values(firstReg).filter((d) => d.slice(0, 7) === mo).length, hasPays: mo >= '2025-12' }));
  // ⑤ 출석
  const attU = uniqDays(att);
  const aIn = attU.filter((x) => inR(kstDate(x.checked_at), from, end)), aPrev = attU.filter((x) => inR(kstDate(x.checked_at), prevFrom, prevEnd));
  const hours = Array(24).fill(0); aIn.forEach((x) => hours[kstHour(x.checked_at)]++);
  const dayCnt = new Set(aIn.map((x) => kstDate(x.checked_at))).size;
  // ⑥ 왜 그런가 (경로·미등록 사유·해지 사유)
  const src = {}; qIn.forEach((q) => { const k = q.source || '기록 없음'; const o = (src[k] = src[k] || { source: k, count: 0, joined: 0 }); o.count++; if (q.result === '등록') o.joined++; });
  // 노션에는 '등록'인데 CRM에 결제·이용권이 아직 없는 분 (브로제이 반영 전) — 보고서에서 빠지지 않게 따로 보여준다
  const digits = (v) => String(v || '').replace(/\D/g, '');
  const nameKeys = (v) => { const raw = String(v || ''); const inner = (raw.match(/\(([^)]*)\)/) || [])[1]; return [bare(raw), bare(inner)].filter((k) => k && k.length >= 2); };
  const since120 = iso(Date.parse(end) - 120 * DAY);
  const pendingReg = inqs.filter((q) => q.result === '등록' && inR(kstDate(q.inquired_at), since120, end)).filter((q) => {
    const d = kstDate(q.inquired_at), ph = digits(q.phone), keys = nameKeys(q.name);
    const mids = members.filter((x) => x.id === q.member_id || (ph && digits(x.phone) === ph) || keys.includes(bare(x.name))).map((x) => x.id);
    const after = iso(Date.parse(d) - 3 * DAY);
    return !mids.some((mid) => (byMember[mid] || []).some((x) => (x.registered_on || x.starts_on || '') >= after)); // 체험 등록도 등록 확인으로 본다
  }).map((q) => ({ name: q.name, day: kstDate(q.inquired_at), source: q.source || null, interest: parseInqSummary(q.summary).interest || null }))
    .sort((a, b) => b.day.localeCompare(a.day));
  const noReg = {}; qIn.forEach((q) => { const r = parseInqSummary(q.summary).reason; if (r) noReg[r] = (noReg[r] || 0) + 1; });
  const churn = {}; (subs.data || []).filter((x) => x.status === 'cancelled' && x.cancelled_at && inR(kstDate(x.cancelled_at), from, end) && x.churn_reason && !/테스트|복구/.test(x.churn_reason)).forEach((x) => { const k = String(x.churn_reason).slice(0, 14); churn[k] = (churn[k] || 0) + 1; });
  return [200, {
    today, period: { ym: YM, week: wk ? wk.n : null, label, from, to, end, prevFrom, prevTo: prevEnd, partial, weeks, minYm: '2025-12', lastPayDay: pays.reduce((a, p) => (p.day > a ? p.day : a), '') || null },
    members: { now: sNow, prev: sPrev, trials: Object.entries(trials).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count) },
    sales: { total: sum(pIn), prev: sum(pPrev), count: pIn.length, groups, refund: 0, top: Object.values(top).sort((a, b) => b.amount - a.amount).slice(0, 5) },
    funnel: { inquiries: qIn.length, trial: trialList.length, regular: regList.length, renewed, ended: endedDone, endedAll: renewList.length, fromInq, trialConv: trialList.filter((t) => t.state === '전환 완료').length, returned: returnedN,
      lists: { 유입: inqList, 체험: trialList, 정규: regList, 재등록: renewList }, pendingReg },
    trend,
    attendance: { visits: aIn.length, visitors: new Set(aIn.map((x) => x.member_id)).size, prevVisits: aPrev.length, perDay: dayCnt ? Math.round(aIn.length / dayCnt * 10) / 10 : 0, peakHour: aIn.length ? hours.indexOf(Math.max(...hours)) : null, days: dayCnt },
    why: { sources: Object.values(src).sort((a, b) => b.count - a.count), noReg: Object.entries(noReg).sort((a, b) => b[1] - a[1]), churn: Object.entries(churn).sort((a, b) => b[1] - a[1]).slice(0, 6) },
  }];
}

// ---------- 출석부 (하루 입장 순서) ----------
async function attendanceDay({ date }) {
  const today = todayKST();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) && date <= today ? date : today;
  const rows = await selectAll(() => supabase.from('crm_attendance').select('member_id,checked_at').gte('checked_at', kstStart(d)).lt('checked_at', kstEndEx(d)).order('checked_at', { ascending: true }));
  const ids = [...new Set(rows.map((r) => r.member_id))];
  const chunks = []; for (let i = 0; i < ids.length; i += 150) chunks.push(ids.slice(i, i + 150));
  const monthStart = kstStart(`${d.slice(0, 7)}-01`);
  const [mres, pres, ares, subs, trial] = await Promise.all([
    Promise.all(chunks.map((c) => supabase.from('crm_members').select(`${MEMBER_COLS},photo_path`).in('id', c))),
    Promise.all(chunks.map((c) => selectAll(() => supabase.from('crm_passes').select('member_id,product_name,category,ends_on,status').in('member_id', c).not('status', 'in', '("무효","환불")')))),
    Promise.all(chunks.map((c) => selectAll(() => supabase.from('crm_attendance').select('member_id,checked_at').in('member_id', c).gte('checked_at', monthStart).lt('checked_at', kstEndEx(d))))),
    subsMap(), trialOnlySet(),
  ]);
  const mem = {}, pass = {}, pt = {}, monthN = {};
  mres.forEach(({ data, error }) => { if (error) throw error; markTrial(data.map((m) => decorate(m, today, subs)), trial).forEach((m) => { mem[m.id] = m; }); });
  pres.forEach((data) => { data.forEach((p) => { if (salesGroup(p.product_name, p.category) === 'PT') { if (!pt[p.member_id] || ACTIVE_ST.includes(p.status)) pt[p.member_id] = p.product_name; return; } if (!ACTIVE_ST.includes(p.status) || isAddon(p)) return; if (!pass[p.member_id] || String(p.ends_on) > String(pass[p.member_id].ends_on)) pass[p.member_id] = p; }); });
  ares.forEach((l) => uniqDays(l).forEach((a) => { monthN[a.member_id] = (monthN[a.member_id] || 0) + 1; }));
  // 한 사람이 여러 번 찍으면 처음 입장 기준 한 줄 + 횟수
  const seen = {}, list = [];
  rows.forEach((r) => {
    const t = new Date(Date.parse(r.checked_at) + 9 * 3600e3).toISOString().slice(11, 16);
    if (seen[r.member_id]) { seen[r.member_id].times.push(t); seen[r.member_id].last_at = r.checked_at; return; }
    const m = mem[r.member_id] || {};
    const row = { member_id: r.member_id, name: m.name || '-', stage: m.stage || null, sub: m.sub || null, holding: !!m.holding, days_left: m.days_left ?? null, next_billing: m.next_billing || null,
      pass: pass[r.member_id] ? pass[r.member_id].product_name : (m.usage_tag || null), pt: pt[r.member_id] || (hasPtTag(m) ? 'PT' : null), times: [t], first_at: r.checked_at, last_at: r.checked_at, month: monthN[r.member_id] || 1 };
    seen[r.member_id] = row; list.push(row);
  });
  const nowMs = Date.now();
  list.forEach((x, i) => { x.no = i + 1; x.in_gym = d === today && nowMs - Date.parse(x.last_at) < 2 * 3600e3; });
  // 회원 사진 (없으면 null → 화면에서 빈 얼굴 그림)
  const purl = await photoUrls(list.map((x) => (mem[x.member_id] || {}).photo_path));
  list.forEach((x) => { const pp = (mem[x.member_id] || {}).photo_path; x.photo_url = pp ? purl[pp] || null : null; });
  const hours = Array(24).fill(0); rows.forEach((r) => hours[kstHour(r.checked_at)]++);
  return [200, { date: d, today, total: rows.length, people: list.length, now: list.filter((x) => x.in_gym).length, hours, list }];
}

// ---------- 재등록 엔진 (제1원리: 방문이 재등록을 만든다) ----------
// 원자 5개(사람·약속·방문·돈·연락)로만 계산한다.
// 1) 확률: 지난 기간권이 끝나기 전 60일 방문 횟수 구간별 실제 재등록 비율 (하루 한 번 다시 계산해 저장)
// 2) 위험 금액 = 이용권 값 × (1 - 확률)  3) 할 일 = 방문을 만드는 연락  4) 결과 = 연락 뒤 7일 안에 왔는지
const RENEW_BANDS = [{ k: '0회', lo: 0, hi: 0 }, { k: '1~4회', lo: 1, hi: 4 }, { k: '5~12회', lo: 5, hi: 12 }, { k: '13회 이상', lo: 13, hi: 1e9 }];
const bandOf = (v) => RENEW_BANDS.find((b) => v >= b.lo && v <= b.hi).k;
const isPeriodPass = (p) => ['헬스 기간권', 'GX', '이전 상품'].includes(p.category) && !/(체험|PT|락커|운동복|일일|수건|양도)/.test(p.product_name || '');
const dayKST = (iso) => new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(0, 10);
async function attendanceDays(fromISO) {
  const rows = await selectAll(() => supabase.from('crm_attendance').select('member_id,checked_at').gte('checked_at', fromISO));
  const by = {}; rows.forEach((r) => { (by[r.member_id] = by[r.member_id] || new Set()).add(dayKST(r.checked_at)); });
  return by;
}
const countIn = (set, from, to) => { if (!set) return 0; let n = 0; set.forEach((d) => { if (d >= from && d <= to) n++; }); return n; };
// 지난 기간권 하나하나: 끝나기 k일 전 시점에서 본 '두 달 방문 횟수'와 실제 재등록 여부 (원본에서 언제든 다시 계산)
const RENEW_K = [0, 14, 30];
const horizonOf = (dLeft) => (dLeft < 14 ? 0 : dLeft < 30 ? 14 : 30);
async function renewHistory() {
  const first = await supabase.from('crm_attendance').select('checked_at').order('checked_at', { ascending: true }).limit(1);
  const today = todayKST(), firstDay = first.data && first.data[0] ? dayKST(first.data[0].checked_at) : addDaysYMD(today, -300);
  // 기간: 방문 기록이 90일 이상 쌓인 뒤 끝난 것 ~ 60일 전에 끝난 것 (재등록했는지 볼 시간이 지난 것만)
  const from = [addDaysYMD(today, -330), addDaysYMD(firstDay, 92)].sort().pop(), to = addDaysYMD(today, -60);
  const [passes, att] = await Promise.all([allPassesCached(), attendanceDays(new Date(Date.parse(`${addDaysYMD(from, -92)}T00:00:00+09:00`)).toISOString())]);
  const byMember = {}; passes.forEach((p) => { (byMember[p.member_id] = byMember[p.member_id] || []).push(p); });
  const rows = [];
  Object.values(byMember).forEach((list) => {
    const ended = list.filter((p) => isPeriodPass(p) && p.ends_on && p.ends_on >= from && p.ends_on <= to && !['무효', '환불'].includes(p.status)).sort((a, b) => b.ends_on.localeCompare(a.ends_on))[0];
    if (!ended) return;
    const e = ended.ends_on, lo = addDaysYMD(e, -45), hi = addDaysYMD(e, 60);
    const nx = list.find((q) => q.id !== ended.id && !/(체험|락커|운동복|일일|수건|양도)/.test(q.product_name || '') && q.ends_on && q.ends_on > e && (q.starts_on || q.registered_on || '') >= lo && (q.registered_on || q.starts_on || '') <= hi);
    const v = {}; RENEW_K.forEach((k) => { v[k] = countIn(att[ended.member_id], addDaysYMD(e, -k - 60), addDaysYMD(e, -k)); });
    rows.push({ ends_on: e, v, renewed: !!nx, next_price: nx ? Number(nx.price_paid) || 0 : 0 });
  });
  return { from, to, rows };
}
function renewTable(rows, k) {
  const st = Object.fromEntries(RENEW_BANDS.map((b) => [b.k, { n: 0, renewed: 0 }]));
  rows.forEach((r) => { const b = bandOf(r.v[k]); st[b].n++; if (r.renewed) st[b].renewed++; });
  const total = rows.length, totalR = rows.filter((r) => r.renewed).length;
  return RENEW_BANDS.map((b) => ({ band: b.k, n: st[b.k].n, renewed: st[b.k].renewed, p: st[b.k].n >= 10 ? st[b.k].renewed / st[b.k].n : (total ? totalR / total : 0) }));
}
async function renewModel(force) {
  const st = await supabase.from('crm_settings').select('value').eq('key', 'renew_model').maybeSingle();
  const v = st.data && st.data.value;
  if (!force && v && v.tables && Date.now() - Date.parse(v.at) < DAY) return v;
  const { from, to, rows } = await renewHistory();
  const tables = {}; RENEW_K.forEach((k) => { tables[k] = renewTable(rows, k); });
  const prices = rows.map((r) => r.next_price).filter((x) => x > 0).sort((x, y) => x - y);
  const out = { at: new Date().toISOString(), from, to, total: rows.length, tables, bands: tables[0], renew_value: prices.length ? prices[Math.floor(prices.length / 2)] : 0 };
  await supabase.from('crm_settings').upsert({ key: 'renew_model', value: out, updated_at: out.at }, { onConflict: 'key' });
  return out;
}
// 예측 검증: 그 달보다 '앞서' 끝난 이용권만으로 비율을 만들고, 그 달에 끝난 이용권의 실제 재등록과 비교한다 (끝나기 2주 전 시점 기준)
async function renewCheck() {
  const { from, to, rows } = await renewHistory();
  const K = 14, months = [...new Set(rows.map((r) => r.ends_on.slice(0, 7)))].sort();
  const out = [], cal = Object.fromEntries(RENEW_BANDS.map((b) => [b.k, { n: 0, expected: 0, actual: 0 }]));
  months.forEach((ym) => {
    const prior = rows.filter((r) => r.ends_on < `${ym}-01`), cur = rows.filter((r) => r.ends_on.slice(0, 7) === ym);
    if (prior.length < 60 || !cur.length) return; // 배울 기록이 너무 적은 달은 건너뛴다
    const P = Object.fromEntries(renewTable(prior, K).map((b) => [b.band, b.p]));
    let exp = 0, act = 0;
    cur.forEach((r) => { const b = bandOf(r.v[K]); exp += P[b]; act += r.renewed ? 1 : 0; cal[b].n++; cal[b].expected += P[b]; cal[b].actual += r.renewed ? 1 : 0; });
    out.push({ ym, n: cur.length, learned: prior.length, expected: Math.round(exp * 10) / 10, actual: act });
  });
  const tot = out.reduce((a, m) => ({ n: a.n + m.n, expected: a.expected + m.expected, actual: a.actual + m.actual }), { n: 0, expected: 0, actual: 0 });
  const model = await renewModel();
  return [200, { from, to, total: rows.length, months: out, totals: { ...tot, expected: Math.round(tot.expected) },
    bands: RENEW_BANDS.map((b) => ({ band: b.k, n: cal[b.k].n, expected: cal[b.k].n ? Math.round(cal[b.k].expected / cal[b.k].n * 100) : null, actual: cal[b.k].n ? Math.round(cal[b.k].actual / cal[b.k].n * 100) : null })),
    tables: RENEW_K.map((k) => ({ k, bands: model.tables[k].map((b) => ({ band: b.band, n: b.n, p: Math.round(b.p * 100) })) })),
    contacts: (await renewEngine())[1].outcomes }];
}
async function renewEngine({ refresh } = {}) {
  const today = todayKST(), horizon = addDaysYMD(today, 60);
  const [model, passes, att, members, tasks, recentAtt, pays] = await Promise.all([
    renewModel(!!refresh), allPassesCached(),
    attendanceDays(new Date(Date.now() - 100 * DAY).toISOString()),
    selectAll(() => supabase.from('crm_members').select(MEMBER_COLS).neq('stage', '만료·이탈')),
    selectAll(() => supabase.from('crm_tasks').select('task_key,member_id,kind,done_at,done_by,result,method,next_on').not('member_id', 'is', null).gte('done_at', new Date(Date.now() - 45 * DAY).toISOString())),
    supabase.from('crm_attendance').select('member_id,checked_at').gte('checked_at', new Date(Date.now() - 2 * 3600e3).toISOString()),
    selectAll(() => supabase.from('crm_payments').select('member_id,paid_at,amount').gte('paid_at', new Date(Date.now() - 45 * DAY).toISOString())),
  ]);
  const cell = (dLeft, band) => (model.tables[horizonOf(dLeft)] || model.bands).find((b) => b.band === band) || { p: 0, n: 0 };
  const paidAfter = (mid, iso) => pays.some((x) => x.member_id === mid && x.amount > 0 && x.paid_at > iso);
  // 월구독으로 이어 가는 분은 기간권이 끝나도 재등록 대상이 아니다
  const S = await subsMap();
  const mById = Object.fromEntries(members.filter((m) => { const ss = subState(subOf(m, S), today, m, S); return !(ss && (ss.kind === '구독 중' || ss.kind === '쉬어가기')); }).map((m) => [m.id, m]));
  const inGym = {}; (recentAtt.data || []).forEach((a) => { inGym[a.member_id] = dayKST(a.checked_at) === today ? new Date(Date.parse(a.checked_at) + 9 * 3600e3).toISOString().slice(11, 16) : null; });
  const lastTask = {}; tasks.filter((t) => t.kind !== 'snooze' && t.kind !== 'lockx' && t.kind !== 'locke').forEach((t) => { if (!lastTask[t.member_id] || t.done_at > lastTask[t.member_id].done_at) lastTask[t.member_id] = t; });
  const prices = {}; passes.forEach((p) => { if (Number(p.price_paid) > 0) (prices[p.product_name] = prices[p.product_name] || []).push(Number(p.price_paid)); });
  const medOf = Object.fromEntries(Object.entries(prices).map(([k, v]) => { v.sort((x, y) => x - y); return [k, v[Math.floor(v.length / 2)]]; }));
  // 회원마다 지금 쓰는 기간권 중 가장 늦게 끝나는 것 (60일 안에 끝나는 회원만)
  const cur = {};
  passes.forEach((p) => { if (!mById[p.member_id] || !isPeriodPass(p) || !['사용 중', '홀딩', '예정'].includes(p.status) || !p.ends_on) return; if (!cur[p.member_id] || p.ends_on > cur[p.member_id].ends_on) cur[p.member_id] = p; }); // 다음 이용권(예정)을 이미 등록한 분은 끝나는 날이 뒤로 밀려 대상에서 빠진다
  const rows = [];
  Object.values(cur).forEach((p) => {
    if (p.ends_on < today || p.ends_on > horizon) return;
    const m = mById[p.member_id], set = att[p.member_id];
    if (m.holding || p.status === '홀딩') return; // 쉬는 중인 분에게는 방문 연락을 올리지 않는다
    const v60 = countIn(set, addDaysYMD(today, -60), today), v14 = countIn(set, addDaysYMD(today, -14), today);
    const dLeft = daysBetween(today, p.ends_on), band = bandOf(v60), c0 = cell(dLeft, band), prob = c0.p;
    // 걸린 돈 = 이 회원이 낸 금액 → 없으면 같은 상품 가운데값 → 없으면 재등록 가운데값 (추정 표시)
    const paid = Number(p.price_paid) || 0, value = paid || medOf[p.product_name] || model.renew_value || 0, est = !paid;
    const lt = lastTask[p.member_id];
    const action = inGym[p.member_id] ? '지금 센터에 계심 · 직접 인사하고 다음 방문 약속' : v60 === 0 ? '안부 전화 · 이번 주 방문 약속 잡기' : v60 <= 4 ? '방문 약속 문자 · 루틴 같이 봐 드리기' : '재등록 상담 · 센터 오실 때';
    rows.push({ member_id: p.member_id, name: m.name, phone: m.phone, product: p.product_name, ends_on: p.ends_on, d_left: daysBetween(today, p.ends_on), value, est, v60, v14, band, p: Math.round(prob * 100), basis_n: c0.n, horizon: horizonOf(dLeft), risk: Math.round(value * (1 - prob)), action, in_gym: inGym[p.member_id] || null,
      contacted: lt ? { key: lt.task_key, at: lt.done_at, by: lt.done_by, kind: TASK_LABEL[lt.kind] || lt.kind, result: lt.result || null, method: lt.method || null, next_on: lt.next_on || null, paid: paidAfter(lt.member_id, lt.done_at), visited: !!(set && [...set].some((d) => d > dayKST(lt.done_at) && d <= addDaysYMD(dayKST(lt.done_at), 7))) } : null });
  });
  rows.sort((a, b) => b.risk - a.risk || a.d_left - b.d_left);
  // 연락 기록: 판정하지 않고 사실 세 가지를 나란히 센다 — 직원이 고른 결과 / 그 뒤 7일 안 방문 / 그 뒤 결제
  const since = new Date(Date.now() - 30 * DAY).toISOString(), byResult = {};
  let done = 0, visited = 0, waiting = 0, paid = 0;
  tasks.filter((t) => t.done_at >= since && t.kind !== 'snooze' && t.kind !== 'lockx' && t.kind !== 'locke').forEach((t) => {
    const d0 = dayKST(t.done_at), d7 = addDaysYMD(d0, 7), set = att[t.member_id];
    const hit = !!(set && [...set].some((d) => d > d0 && d <= d7)), pd = paidAfter(t.member_id, t.done_at);
    const k = (t.result || '').split(' · ')[0] || '결과 안 적음'; byResult[k] = byResult[k] || { n: 0, visited: 0, paid: 0 };
    done++; byResult[k].n++; if (hit) { visited++; byResult[k].visited++; } else if (d7 >= today) waiting++;
    if (pd) { paid++; byResult[k].paid++; }
  });
  const sum = (f) => rows.reduce((a, r) => a + f(r), 0);
  return [200, {
    today, model, rows,
    totals: { members: rows.length, value: sum((r) => r.value), est: rows.filter((r) => r.est).length, risk: sum((r) => r.risk), expected: Math.round(sum((r) => r.p) / 100), low: rows.filter((r) => r.v60 <= 4).length },
    outcomes: { days: 30, contacts: done, visited, paid, waiting, byResult: Object.entries(byResult).map(([k, x]) => ({ result: k, ...x })).sort((a, b) => b.n - a.n) },
  }];
}

// ---------- 상황별 문자 문구 (직원이 자기 폰으로 보내는 문자의 기본 문구, 설정에서 고칠 수 있다) ----------
const SMS_DEFAULT = [
  { key: 'rv0', title: '재등록 대상 · 두 달 동안 안 오신 분', body: '{이름}님, 990짐이에요. 요즘 통 못 뵌 것 같아 안부 여쭤요. 이번 주에 편한 날 한 번 오시면 가볍게 루틴 다시 잡아 드릴게요.' },
  { key: 'rv_low', title: '재등록 대상 · 가끔 오시는 분', body: '{이름}님, 990짐이에요. 요즘 운동은 어떠세요? 이번 주에 편한 시간 알려 주시면 루틴 같이 봐 드릴게요.' },
  { key: 'rv_ok', title: '재등록 대상 · 꾸준히 오시는 분', body: '{이름}님, 990짐이에요. 이용권이 {끝나는날}에 끝나요. 꾸준히 오시는 만큼 이어 가시기 좋게 안내해 드릴게요. 오실 때 인포에 말씀해 주세요.' },
  { key: 'exp', title: '회원권 만료 예정', body: '{이름}님, 990짐이에요. 회원권이 곧 끝나요. 연장은 인포에서 바로 도와드릴게요.' },
  { key: 'cancel', title: '월구독 해지 신청', body: "{이름}님, 990짐이에요. 구독 해지 신청 확인했어요. 잠깐 쉬고 싶으실 때는 해지 대신 '쉬어가기'도 있어요. 필요하시면 말씀해 주세요." },
  { key: 'pay', title: '월구독 결제 실패', body: '{이름}님, 990짐이에요. 이번 달 구독 결제가 카드 문제로 안 됐어요. 홈페이지에서 카드만 바꿔 주시면 바로 이어져요.' },
  { key: 'abs', title: '미출석 안부', body: '{이름}님, 990짐이에요. 한동안 못 뵈어서 안부 여쭤요. 다시 오실 때 부담 없게 가벼운 루틴으로 도와드릴게요.' },
  { key: 'new', title: '신규 · 첫 방문 전', body: '{이름}님, 990짐이에요. 등록하시고 아직 못 뵌 것 같아요. 첫 방문 때 기구 사용법부터 같이 봐 드릴게요. 편한 날 알려 주세요.' },
  { key: 'lapse', title: '만료 후 복귀', body: '{이름}님, 990짐이에요. 그동안 함께해 주셔서 감사했어요. 다시 운동 생각나실 때 편하게 연락 주세요.' },
  { key: 'inq', title: '문의 리턴', body: '{이름}님, 990짐이에요. 지난번 문의 주셔서 감사해요. 궁금한 점 있으시면 편하게 물어봐 주세요.' },
  { key: 'back', title: '복귀 · 다시 오신 분', body: '{이름}님, 990짐이에요. 다시 등록해 주셔서 감사해요. 아직 못 뵌 것 같아 연락드려요. 편한 날 오시면 반갑게 인사드릴게요.' },
  { key: 'lock_soon', title: '락커 만료 예정', body: '{이름}님, 990짐이에요. 락커 이용 기간이 곧 끝나요. 계속 쓰시려면 인포에서 연장 도와드릴게요.' },
  { key: 'hold', title: '홀딩 끝나기 전 안내', body: '{이름}님, 990짐이에요. 홀딩이 {끝나는날}까지라 다음 날부터 다시 이용하실 수 있어요. 오시는 날 반갑게 맞을게요!' },
  { key: 'resume', title: '쉬어가기 끝나기 전 안내', body: '{이름}님, 990짐이에요. 쉬어가기가 곧 끝나 {끝나는날}에 자동결제되면서 다시 시작돼요. 더 쉬고 싶으시면 홈페이지에서 재시작일을 미루실 수 있어요. 다시 뵐 날 기다릴게요!' },
  { key: 'lock', title: '락커 기간 만료', body: '{이름}님, 990짐이에요. 락커 이용 기간이 끝났어요. 연장하시거나 짐을 비워 주시면 감사하겠어요.' },
];
async function smsMap() {
  const st = await supabase.from('crm_settings').select('value').eq('key', 'sms_templates').maybeSingle();
  const v = (st.data && st.data.value) || {};
  return SMS_DEFAULT.map((t) => ({ ...t, body: typeof v[t.key] === 'string' && v[t.key].trim() ? v[t.key] : t.body, edited: typeof v[t.key] === 'string' && v[t.key].trim() !== '' && v[t.key] !== t.body }));
}
async function smsTemplates() { return [200, { templates: await smsMap(), vars: ['{이름}', '{끝나는날}'] }]; }
async function smsTemplatesSave({ templates }) {
  const v = {};
  (Array.isArray(templates) ? templates : []).forEach((t) => { const d = SMS_DEFAULT.find((x) => x.key === t.key); if (d && typeof t.body === 'string' && t.body.trim() && t.body.trim() !== d.body) v[t.key] = t.body.trim().slice(0, 300); });
  const { error } = await supabase.from('crm_settings').upsert({ key: 'sms_templates', value: v, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
  return smsTemplates();
}
const smsKeyOf = (key, tag) => { const k = String(key).split(':')[0]; return k === 'exp' ? (/해지/.test(tag || '') ? 'cancel' : 'exp') : k === 'pay' ? 'pay' : /^abs/.test(k) ? 'abs' : k === 'nov' || k === 'new' ? 'new' : k === 'back' ? 'back' : k === 'lapse' ? 'lapse' : k === 'inq' ? 'inq' : k === 'locke' ? 'lock_soon' : k === 'holde' ? 'hold' : k === 'subr' ? 'resume' : /^lock/.test(k) ? 'lock' : 'rv_low'; };

// ---------- 오늘: 할 일은 한 줄 (제1원리) ----------
// 원자 5개(고객·이용권·방문·결제·연락)에서 나온 '지금 해야 할 연락'만 남긴다.
// 순서 = 언제까지(지금 → 오늘 → 이번 주) → 지켜야 할 매출이 큰 순. 센터에 계신 분은 항상 맨 위.
const DUE = { now: 0, today: 1, week: 2 };
const DUE_OF = { '지금 바로': 'now', '오늘 안에': 'today', '이번 주 안에': 'week' };
async function todayQueue() {
  const [[, d], [, e], smsList] = await Promise.all([dashboard(), renewEngine(), smsMap()]);
  const today = e.today, items = [];
  const rv = new Set(e.rows.map((r) => r.member_id));
  let waiting = 0;
  let scheduled = 0;
  e.rows.forEach((r) => {
    const c = r.contacted, cDay = c ? dayKST(c.at) : null, doneToday = cDay === today;
    if (doneToday && !/^rv:/.test(c.key)) return; // 오늘 다른 할 일(결제 실패 안내 등)로 이미 연락한 분
    let again = false;
    if (c && !doneToday) {
      if (c.next_on) { if (c.next_on > today) { scheduled++; return; } again = true; } // 다음 연락일 전까지는 쉰다
      else if (daysBetween(cDay, today) <= 14) { if (!c.visited) waiting++; return; } // 연락했으니 오시는지 지켜보는 중
    }
    if (!again && !doneToday && !r.in_gym && r.v60 >= 5 && r.d_left > 14) return; // 잘 오시는 분은 끝나기 2주 전까지 그냥 둔다
    const due = r.in_gym || r.d_left <= 3 ? 'now' : again || r.d_left <= 14 || r.v60 === 0 ? 'today' : 'week';
    const how = r.v60 === 0 ? '두 달 동안 한 번도 안 오셨어요' : `두 달 동안 ${r.v60}번 오셨어요`;
    const act = r.in_gym ? '직접 인사하고 다음 방문 약속 잡기' : r.v60 === 0 ? '안부 전화로 이번 주 방문 약속 잡기' : r.v60 <= 4 ? '방문 약속 문자 보내기' : '재등록 상담하기';
    items.push({ key: doneToday ? c.key : `rv:${r.member_id}:${today}`, kind: 'renew', member_id: r.member_id, name: r.name, phone: r.phone, in_gym: r.in_gym,
      d_left: r.d_left, v60: r.v60, verb: r.in_gym ? 'meet' : r.v60 === 0 ? 'call' : r.v60 <= 4 ? 'text' : 'meet',
      tag: again ? '다시 연락하는 날' : r.d_left === 0 ? '오늘 끝나요' : `D-${r.d_left}`, why: `${r.product} · ${how}`, action: act, stake: r.risk, stake_est: r.est,
      basis: { of10: Math.round(r.p / 10), n: r.basis_n }, due, sms: r.v60 === 0 ? 'rv0' : r.v60 <= 4 ? 'rv_low' : 'rv_ok', ends_on: r.ends_on,
      done: doneToday, done_by: doneToday ? c.by : null, done_at: doneToday ? c.at : null, result: doneToday ? c.result : null, next_on: doneToday ? c.next_on : null });
  });
  (d.tasks || []).forEach((t) => {
    if (t.snoozed) return;
    if (t.member_id && rv.has(t.member_id) && /^(exp|abs14|abs30|abs90|nov|new|back):/.test(t.key)) return; // 재등록 줄에서 이미 챙김
    items.push({ key: t.key, kind: t.kind, member_id: t.member_id, inquiry_id: t.inquiry_id || null, name: t.name, phone: t.phone, in_gym: t.in_gym,
      verb: t.in_gym ? 'meet' : /문자/.test(t.action) ? 'text' : 'call',
      sms: smsKeyOf(t.key, t.tag), ends_on: t.ends_on || null, tag: t.tag, why: [t.title, ...(t.sub || []).slice(0, 1)].join(' · '), action: t.action, stake: null, due: t.in_gym ? 'now' : DUE_OF[t.group] || 'week',
      done: !!t.done, done_by: t.done_by || null, done_at: t.done_at || null, result: t.done ? t.result || null : null });
  });
  items.sort((a, b) => (a.done - b.done) || (!!b.in_gym - !!a.in_gym) || DUE[a.due] - DUE[b.due] || (b.stake || 0) - (a.stake || 0) || String(a.name).localeCompare(String(b.name)));
  const open = items.filter((x) => !x.done);
  // 할 일 줄의 회원 사진 (서명 주소는 40분 기억). 실패해도 목록은 그대로
  try {
    const ids = [...new Set(items.map((x) => x.member_id).filter(Boolean))];
    if (ids.length) {
      const { data: ph } = await supabase.from('crm_members').select('id,photo_path').in('id', ids).not('photo_path', 'is', null);
      if (ph && ph.length) { const urls = await photoUrls(ph.map((r) => r.photo_path)), pm = {}; ph.forEach((r) => { if (urls[r.photo_path]) pm[r.id] = urls[r.photo_path]; }); items.forEach((x) => { if (pm[x.member_id]) x.photo_url = pm[x.member_id]; }); }
    }
  } catch (e) { console.error('todayQueue photos', e.message); }
  return [200, {
    today, now: new Date().toISOString(), items,
    stake: { total: e.totals.risk, members: e.totals.members, est: e.totals.est },
    counts: { open: open.length, done: items.length - open.length, now: open.filter((x) => x.due === 'now').length, waiting, scheduled },
    outcome: e.outcomes, model: e.model.tables[14].map((b) => ({ band: b.band, of10: Math.round(b.p * 10), n: b.n })), model_total: e.model.total,
    staff: d.staff, workMissing: d.workMissing, sms: Object.fromEntries(smsList.map((t) => [t.key, t.body])),
    map: e.rows.map((r) => ({ member_id: r.member_id, name: r.name, d_left: r.d_left, v60: r.v60, value: r.value, risk: r.risk, p: r.p })),
  }];
}

// ---------- 브로제이 회원 사진 가져오기 (한 번) ----------
// items: [{ phone, name, image(jpeg base64) }]  전화번호로 회원을 찾고, 이미 사진이 있는 회원은 건드리지 않는다
async function photoImport({ key, items }) {
  const st = await supabase.from('crm_settings').select('value').eq('key', 'att_import').maybeSingle();
  if (st.error) throw st.error;
  const v = st.data && st.data.value;
  if (!v || !key || v.key !== key || Date.now() > Date.parse(v.expires)) return [401, { error: '가져오기 키가 맞지 않거나 끝났어요' }];
  if (!Array.isArray(items) || items.length > 30) return [400, { error: '한 번에 30장까지예요' }];
  const members = await selectAll(() => supabase.from('crm_members').select('id,name,phone,photo_path'));
  const byPhone = {}; members.forEach((m) => { const d = String(m.phone || '').replace(/\D/g, ''); if (d) (byPhone[d] = byPhone[d] || []).push(m); });
  const out = { saved: 0, had: 0, nomatch: 0, bad: 0, names: [] };
  for (const it of items) {
    const d = String(it.phone || '').replace(/\D/g, ''); const nm = String(it.name || '').replace(/\(.*?\)/g, '').trim();
    const list = byPhone[d] || [];
    const m = list.length === 1 ? list[0] : list.find((x) => String(x.name || '').replace(/\(.*?\)/g, '').trim() === nm);
    if (!m) { out.nomatch++; continue; }
    if (m.photo_path) { out.had++; continue; }
    const buf = Buffer.from(String(it.image || '').replace(/^data:image\/jpeg;base64,/, ''), 'base64');
    if (buf.length < 2000 || buf.length > 1024 * 1024 || buf[0] !== 0xff || buf[1] !== 0xd8) { out.bad++; continue; }
    const path = `${m.id}.jpg`;
    const up = await supabase.storage.from(PHOTO_BUCKET).upload(path, buf, { contentType: 'image/jpeg', upsert: true });
    if (up.error) throw up.error;
    const u = await supabase.from('crm_members').update({ photo_path: path, photo_taken_at: new Date().toISOString() }).eq('id', m.id).is('photo_path', null);
    if (u.error) throw u.error;
    m.photo_path = path; out.saved++;
  }
  return [200, out];
}

// ---------- 브로제이 출석 가져오기 ----------
// rows: [[전화번호, 입장 시각(ms), 브로제이 출석 번호], ...]  같은 출석 번호는 한 번만 들어간다
async function attendanceImport({ key, rows }) {
  const st = await supabase.from('crm_settings').select('value').eq('key', 'att_import').maybeSingle();
  if (st.error) throw st.error;
  const v = st.data && st.data.value;
  if (!v || !key || v.key !== key || Date.now() > Date.parse(v.expires)) return [401, { error: '가져오기 키가 맞지 않거나 끝났어요' }];
  if (!Array.isArray(rows) || rows.length > 3000) return [400, { error: '한 번에 3000줄까지예요' }];
  const members = await memo('members_phone', 300000, () => selectAll(() => supabase.from('crm_members').select('id,phone')));
  const byPhone = {}; members.forEach((m) => { const d = String(m.phone || '').replace(/\D/g, ''); if (d) byPhone[d] = m.id; });
  const out = [], miss = {};
  rows.forEach((r) => {
    const ph = String(r[0] || '').replace(/\D/g, ''), at = Number(r[1]), bk = Number(r[2]);
    if (!ph || !at || !bk) return;
    const mid = byPhone[ph];
    if (!mid) { miss[ph] = (miss[ph] || 0) + 1; return; }
    out.push({ member_id: mid, checked_at: new Date(at).toISOString(), via: 'broj', broj_key: bk });
  });
  for (let i = 0; i < out.length; i += 500) {
    const { error } = await supabase.from('crm_attendance').upsert(out.slice(i, i + 500), { onConflict: 'broj_key', ignoreDuplicates: true });
    if (error) throw error;
  }
  clearCache();
  return [200, { saved: out.length, unmatched: Object.values(miss).reduce((a, b) => a + b, 0), unmatchedPhones: Object.keys(miss).length }];
}

// 토스 결제 기록 조회 (읽기 전용) — 같은 1회용 키 사용. 미국 서버에만 토스 키가 있다.
// 결과는 crm_settings 'toss_tx' 에 그대로 보관해 CRM 결제와 비교한다 (CRM 결제는 건드리지 않음)
async function tossTx({ key, from, to }) {
  const st = await supabase.from('crm_settings').select('value').eq('key', 'att_import').maybeSingle();
  if (st.error) throw st.error;
  const v = st.data && st.data.value;
  if (!v || !key || v.key !== key || Date.now() > Date.parse(v.expires)) return [401, { error: '가져오기 키가 맞지 않거나 끝났어요' }];
  if (!process.env.TOSS_SECRET_KEY) return [503, { error: '이 서버에는 토스 키가 없어요' }];
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  if (!ymd.test(String(from)) || !ymd.test(String(to))) return [400, { error: '날짜 형식' }];
  const auth = `Basic ${Buffer.from(process.env.TOSS_SECRET_KEY + ':').toString('base64')}`;
  const all = []; let after = null;
  for (let i = 0; i < 50; i++) {
    const qs = new URLSearchParams({ startDate: `${from}T00:00:00`, endDate: `${to}T23:59:59`, limit: '100' });
    if (after) qs.set('startingAfter', after);
    const r = await fetch(`https://api.tosspayments.com/v1/transactions?${qs}`, { headers: { Authorization: auth } });
    const d = await r.json().catch(() => null);
    if (!r.ok || !Array.isArray(d)) return [502, { error: (d && d.message) || '토스 조회 실패' }];
    d.forEach((t) => all.push({ tk: t.transactionKey, pk: t.paymentKey, order: t.orderId, ck: t.customerKey, method: t.method, status: t.status, at: t.transactionAt, amount: t.amount }));
    if (d.length < 100) break;
    after = d[d.length - 1].transactionKey;
  }
  const up = await supabase.from('crm_settings').upsert({ key: 'toss_tx', value: { from, to, fetched_at: new Date().toISOString(), rows: all }, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (up.error) throw up.error;
  return [200, { count: all.length, sum: all.reduce((a, t) => a + (Number(t.amount) || 0), 0) }];
}

// 브로제이 원본 보관 (매출내역·회원·이용권·락커·메모 등) — 같은 1회용 키 사용
const BROJ_KINDS = ['sales', 'members', 'passes', 'lockers', 'memos', 'holds'];
async function brojImport({ key, kind, rows }) {
  const st = await supabase.from('crm_settings').select('value').eq('key', 'att_import').maybeSingle();
  if (st.error) throw st.error;
  const v = st.data && st.data.value;
  if (!v || !key || v.key !== key || Date.now() > Date.parse(v.expires)) return [401, { error: '가져오기 키가 맞지 않거나 끝났어요' }];
  if (!BROJ_KINDS.includes(kind)) return [400, { error: '종류가 맞지 않아요' }];
  if (!Array.isArray(rows) || rows.length > 3000) return [400, { error: '한 번에 3000줄까지예요' }];
  const out = rows.filter((r) => r && Number(r.k)).map((r) => ({ kind, broj_key: Number(r.k), data: r, fetched_at: new Date().toISOString() }));
  for (let i = 0; i < out.length; i += 500) {
    const { error } = await supabase.from('crm_broj_raw').upsert(out.slice(i, i + 500), { onConflict: 'kind,broj_key' });
    if (error) throw error;
  }
  return [200, { saved: out.length }];
}

// ---------- 자동 문자 규칙 (발송 업체 연결 전: 켜고 끄기와 대상 수만) ----------
const MSG_RULES = [
  { key: 'inq_price', stage: '유입', type: '자동 발송', title: '문의 즉시 가격 안내', body: '{이름}님, 990짐에 문의 주셔서 감사해요. 가격표와 시설 사진 → {링크}' },
  { key: 'inq_return', stage: '유입', type: '직원 할 일', title: '1차 리턴 (상담 3일 뒤)', body: '전화 → 안 받으면 문자' },
  { key: 'welcome', stage: '신규', type: '자동 발송', title: '신규 등록 환영 (등록 당일)', body: '{이름}님 990짐 회원이 되신 걸 환영해요. 첫 4주는 저희가 같이 챙겨드릴게요.' },
  { key: 'absent14', stage: '미출석', type: '자동 + 할 일', title: '2주 안부 (14일 미출석)', body: '안부 문자 발송 → 3일 뒤에도 안 오면 직원 할 일 카드 생성' },
  { key: 'exp14', stage: '만료 예정', type: '자동 발송', title: '만료 2주 전 안내', body: '{이름}님 회원권이 {날짜}에 끝나요. 연장은 인포에서 도와드릴게요.' },
  { key: 'exp7', stage: '만료 예정', type: '자동 + 할 일', title: '만료 1주 전 안내', body: '안내 문자 발송 + 직원 할 일 등록 (재등록 직접 안내)' },
  { key: 'payfail', stage: '만료 예정', type: '자동 + 할 일', title: '구독 결제 실패 (실패 즉시)', body: '카드 변경 링크 알림톡 발송 + 직원 할 일 긴급 등록' },
  { key: 'after1', stage: '만료·이탈', type: '자동 발송', title: '만료 후 1·3·6개월 복귀 안내', body: '(광고) {이름}님, 990짐이 보고 싶어요. 복귀 혜택 → {링크}' },
  { key: 'after12', stage: '만료·이탈', type: '자동 발송', title: '만료 후 1년 안내', body: '광고 수신 동의한 분만' },
];
async function msgRules() {
  const [{ data, error }, dash] = await Promise.all([supabase.from('crm_settings').select('value').eq('key', 'msg_rules').maybeSingle(), dashboard()]);
  if (error) throw error;
  const on = (data && data.value) || {};
  const D = dash[1], t = D.tasks;
  const cnt = { inq_price: D.totals.inquiries30, inq_return: t.filter((x) => x.kind === '유입').length, welcome: D.stages['신규'], absent14: t.filter((x) => x.key.startsWith('abs14')).length,
    exp14: t.filter((x) => x.key.startsWith('exp')).length, exp7: t.filter((x) => x.key.startsWith('exp') && /D-[0-7]$|오늘/.test(x.tag)).length, payfail: D.totals.subFail, after1: t.filter((x) => x.key.startsWith('lapse')).length, after12: 0 };
  return [200, { rules: MSG_RULES.map((r) => ({ ...r, enabled: on[r.key] !== false, now: cnt[r.key] || 0 })), attendNotice: on.attend_notice || 'meaningful', connected: false }];
}
async function msgRulesSave({ rules, attendNotice }) {
  const v = {};
  (Array.isArray(rules) ? rules : []).forEach((r) => { if (MSG_RULES.some((x) => x.key === r.key)) v[r.key] = !!r.enabled; });
  if (['every', 'meaningful', 'off'].includes(attendNotice)) v.attend_notice = attendNotice;
  const { error } = await supabase.from('crm_settings').upsert({ key: 'msg_rules', value: v, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
  return msgRules();
}

// ---------- 노션 연동 (읽기만) ----------
// 노션 '워크인 로그' → crm_inquiries, 'PT회원관리'의 트레이너별 '회원 목록' → crm_pt_notion
// 서버 환경 변수 NOTION_TOKEN 이 있어야 하고, 두 페이지가 990crm 연결(읽기 전용)에 공유돼 있어야 한다.
const NOTION_WALKIN_DB = '2afb2efeb4e380f490adda87804061a7';
const NOTION_PT_ROOT = '163b2efeb4e3808a8d43fdca52b84401';
async function notion(path, body) {
  const res = await fetch(`https://api.notion.com/v1/${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${process.env.NOTION_TOKEN}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`notion ${res.status} ${j.code || ''} ${j.message || ''}`); e.status = res.status; e.code = j.code; throw e; }
  return j;
}
async function notionQueryAll(dbId, body = {}) {
  const out = [];
  let cursor;
  for (let i = 0; i < 50; i++) {
    const r = await notion(`databases/${dbId}/query`, { page_size: 100, ...body, ...(cursor ? { start_cursor: cursor } : {}) });
    out.push(...r.results);
    if (!r.has_more) break;
    cursor = r.next_cursor;
  }
  return out;
}
async function notionChildren(id) {
  const out = []; let cursor;
  for (let i = 0; i < 20; i++) {
    const r = await notion(`blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`);
    out.push(...r.results);
    if (!r.has_more) break;
    cursor = r.next_cursor;
  }
  return out;
}
const nv = {
  text: (p) => (p ? (p.title || p.rich_text || []).map((t) => t.plain_text).join('').trim() : ''),
  sel: (p) => (p && p.select ? p.select.name : p && p.status ? p.status.name : ''),
  multi: (p) => (p && p.multi_select ? p.multi_select.map((x) => x.name) : []),
  date: (p) => (p && p.date ? p.date.start : null),
  num: (p) => (p && typeof p.number === 'number' ? p.number : p && p.formula && typeof p.formula.number === 'number' ? p.formula.number : null),
  check: (p) => !!(p && p.checkbox),
  phone: (p) => (p ? p.phone_number || nv.text(p) : ''),
};
const fmtPhone = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length === 11 ? `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}` : d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : (v ? String(v).slice(0, 20) : null); };
const SRC_MAP = { '전화 워크인': '전화 문의', '인스타DM': '인스타 DM', '당근 문의': '당근', '지도 검색': '네이버 검색', '네이버 블로그': '네이버 검색', '네이버톡톡': '네이버 검색', '네이버예약': '네이버 검색' };
const RESULT_MAP = { '등록완': '등록', '미전환': '미등록', '컨택 중': '상담 중', '체험 픽스': '상담 중', '예약완료': '상담 중' };
// 리턴 연락 시점: 문의 3일 뒤 → 7일 뒤 → 30일 뒤 (노션 워크인 로그 매뉴얼과 같음)
function returnOn(inquiredDay, today) {
  const ms = [3, 7, 30].map((n) => new Date(Date.parse(inquiredDay) + n * DAY).toISOString().slice(0, 10));
  const past = ms.filter((d) => d <= today);
  return past.length ? past[past.length - 1] : ms[0];
}
async function syncWalkins(today, phoneToMember) {
  const pages = await notionQueryAll(NOTION_WALKIN_DB, { sorts: [{ timestamp: 'created_time', direction: 'descending' }] });
  // CRM에서 이미 결과(등록/미등록)를 남긴 건 노션이 비어 있으면 그대로 둔다
  const ex = {};
  (await selectAll(() => supabase.from('crm_inquiries').select('legacy_id,result,member_id').like('legacy_id', 'notion:%'))).forEach((r) => { ex[r.legacy_id] = r; });
  let n = 0; const out = [];
  for (const pg of pages) {
    const P = pg.properties || {};
    const name = nv.text(P['고객명']); if (!name) continue;
    const day = nv.date(P['유입날짜']) || pg.created_time.slice(0, 10);
    const status = nv.sel(P['전환여부']);
    const phone = fmtPhone(nv.phone(P['연락처']));
    const srcRaw = nv.multi(P['유입 경로'])[0] || '';
    const result = RESULT_MAP[status] || null;
    const summary = JSON.stringify({ reason: nv.sel(P['미등록 사유']), interest: nv.text(P['가입 상품']), next: nv.text(P['클로징']), status, visited: nv.check(P['방문여부']), returnVia: nv.sel(P['리턴']), registered_on: nv.date(P['등록날짜']), notion_url: pg.url });
    const row = { legacy_id: `notion:${pg.id}`, name: name.slice(0, 30), phone, source: srcRaw ? (SRC_MAP[srcRaw] || srcRaw) : null,
      raw_note: [nv.text(P['메모']), nv.text(P['특이사항'])].filter(Boolean).join(' / ').slice(0, 2000) || null, summary,
      staff_name: (nv.text(P['FC']) || nv.sel(P['담당쌤']) || '').slice(0, 20) || null,
      return_on: result === '등록' || result === '미등록' || daysBetween(day.slice(0, 10), today) > 35 ? null : returnOn(day.slice(0, 10), today),
      result: result === '상담 중' ? null : result, member_id: phone && phoneToMember[phone] ? phoneToMember[phone] : null,
      inquired_at: new Date(Date.parse(`${day.slice(0, 10)}T12:00:00+09:00`)).toISOString() };
    const old = ex[row.legacy_id];
    if (old && old.result && !row.result) { row.result = old.result; row.return_on = null; }
    if (old && old.member_id && !row.member_id) row.member_id = old.member_id;
    out.push(row);
    n++;
  }
  for (let i = 0; i < out.length; i += 200) { const { error } = await supabase.from('crm_inquiries').upsert(out.slice(i, i + 200), { onConflict: 'legacy_id' }); if (error) throw error; }
  return n;
}
async function findPtDatabases() {
  const found = [];
  const walk = async (id, trainer, depth) => {
    if (depth > 7) return;
    for (const b of await notionChildren(id)) {
      if (b.type === 'child_page' && !trainer) await walk(b.id, b.child_page.title.replace(/트레이너|선생님|쌤/g, '').replace(/[^\p{L}\p{N}]/gu, '').trim() || trainer, depth + 1);
      else if (b.type === 'child_database' && /회원 ?목록/.test((b.child_database.title || '').trim()) && !/만료/.test(b.child_database.title || '') && trainer) found.push({ id: b.id, trainer });
      else if (b.has_children && ['column_list', 'column', 'toggle', 'synced_block'].includes(b.type)) await walk(b.id, trainer, depth + 1);
    }
  };
  await walk(NOTION_PT_ROOT, null, 0);
  return found;
}
async function syncPT(today, members, ptMemberIds) {
  const dbs = await findPtDatabases();
  const prev = Object.fromEntries((await selectAll(() => supabase.from('crm_pt_notion').select('notion_id,used'))).map((r) => [r.notion_id, r.used]));
  const byName = {};
  members.forEach((m) => { const k = String(m.name || '').replace(/\s/g, ''); (byName[k] = byName[k] || []).push(m.id); });
  let n = 0; const logs = []; const out = [];
  const lists = await Promise.all(dbs.map((db) => notionQueryAll(db.id)));
  for (const [di, db] of dbs.entries()) {
    for (const pg of lists[di]) {
      const P = pg.properties || {};
      const name = nv.text(P['이름']).replace(/\(.*?\)/g, '').trim(); if (!name) continue;
      const total = nv.num(P['전체세션']), used = nv.num(P['진행세션']);
      const cands = byName[name.replace(/\s/g, '')] || [];
      const withPt = cands.filter((id) => ptMemberIds.has(id));
      const pick = withPt.length === 1 ? withPt[0] : cands.length === 1 ? cands[0] : null;
      const row = { notion_id: pg.id, trainer: db.trainer, name: name.slice(0, 30), status: nv.sel(P['상태']) || null, total: total == null ? null : Math.round(total), used: used == null ? null : Math.round(used),
        remaining: total != null && used != null ? Math.round(total - used) : null, member_id: pick, matched: pick ? '자동' : cands.length > 1 ? '확인 필요' : '없음',
        purpose: nv.multi(P['운동목적']).join(', ') || null, note: nv.text(P['비고']).slice(0, 300) || null, notion_edited_at: pg.last_edited_time, synced_at: new Date().toISOString() };
      out.push(row);
      const before = prev[pg.id];
      if (row.used != null && before != null && row.used !== before) logs.push({ notion_id: pg.id, trainer: db.trainer, member_id: pick, delta: row.used - before, used_after: row.used, day: kstDate(pg.last_edited_time) });
      n++;
    }
  }
  for (let i = 0; i < out.length; i += 200) { const { error } = await supabase.from('crm_pt_notion').upsert(out.slice(i, i + 200), { onConflict: 'notion_id' }); if (error) throw error; }
  if (logs.length) { const { error } = await supabase.from('crm_pt_notion_log').insert(logs); if (error) throw error; }
  return { members: n, trainers: dbs.map((d) => d.trainer), sessionsLogged: logs.reduce((a, l) => a + l.delta, 0) };
}
async function syncStatus() {
  const { data } = await supabase.from('crm_settings').select('value').eq('key', 'notion_sync').maybeSingle();
  // 연결 키는 가져오기를 맡은 서버에만 있다. 다른 서버에서 물어도 최근(이틀 안)에 실제로 가져온 기록이 있으면 연결된 것으로 본다
  const v = (data && data.value) || {};
  return { connected: !!process.env.NOTION_TOKEN || !!(v.at && Date.now() - Date.parse(v.at) < 2 * DAY), ...v };
}
async function notionSync({ force } = {}) {
  if (!process.env.NOTION_TOKEN) return [200, { connected: false, message: '노션 연결 키가 아직 서버에 없어요' }];
  const st = await supabase.from('crm_settings').select('value').eq('key', 'notion_sync').maybeSingle();
  if (st.error) throw st.error;
  const last = st.data && st.data.value && st.data.value.at;
  if (!force && last && Date.now() - Date.parse(last) < 30 * 60 * 1000) return [200, { connected: true, skipped: true, at: last, ...(st.data.value || {}) }];
  const today = todayKST();
  const [members, ptPasses] = await Promise.all([
    selectAll(() => supabase.from('crm_members').select('id,name,phone')),
    selectAll(() => supabase.from('crm_passes').select('member_id,product_name,category').in('status', ['사용 중', '예정', '홀딩'])),
  ]);
  const phoneToMember = {}; members.forEach((m) => { if (m.phone) phoneToMember[m.phone] = m.id; });
  const ptIds = new Set(ptPasses.filter((p) => salesGroup(p.product_name, p.category) === 'PT').map((p) => p.member_id));
  const out = { at: new Date().toISOString() };
  await Promise.all([
    syncWalkins(today, phoneToMember).then((v) => { out.walkins = v; }, (e) => { out.walkinError = e.code === 'object_not_found' || e.status === 404 ? '워크인 로그가 990crm 연결에 공유되지 않았어요' : e.message; }),
    syncPT(today, members, ptIds).then((v) => { out.pt = v; }, (e) => { out.ptError = e.code === 'object_not_found' || e.status === 404 ? 'PT회원관리가 990crm 연결에 공유되지 않았어요' : e.message; }),
  ]);
  const { error } = await supabase.from('crm_settings').upsert({ key: 'notion_sync', value: out, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
  clearCache();
  return [200, { connected: true, ...out }];
}

// ---------- 이용권 수정 · 결제 방법 ----------
const PAY_METHODS = ['카드', '현금', '계좌이체'];
const PASS_STATUS = ['사용 중', '예정', '홀딩', '만료', '무효'];
const iso2 = (t) => new Date(t).toISOString().slice(0, 10);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
async function passUpdate({ id, product_name, status, starts_on, ends_on, registered_on, total_count, remaining_count, price_paid, method, staff }) {
  if (!id) return [400, { error: '필수 정보 누락' }];
  const cur = await supabase.from('crm_passes').select('*').eq('id', id).maybeSingle();
  if (cur.error) throw cur.error;
  if (!cur.data) return [404, { error: '이용권을 찾을 수 없어요' }];
  const p = { ...cur.data }, patch = {};
  const intOrNull = (v) => (v === '' || v == null ? null : Math.max(0, Math.round(Number(v))));
  if (product_name != null && String(product_name).trim()) patch.product_name = String(product_name).trim().slice(0, 60);
  if (status != null) { if (!PASS_STATUS.includes(status)) return [400, { error: '상태를 다시 골라주세요' }]; patch.status = status; }
  if (starts_on !== undefined) { if (starts_on && !isDate(starts_on)) return [400, { error: '시작일을 다시 확인해주세요' }]; patch.starts_on = starts_on || null; }
  if (ends_on !== undefined) { if (ends_on && !isDate(ends_on)) return [400, { error: '만료일을 다시 확인해주세요' }]; patch.ends_on = ends_on || null; }
  const s0 = patch.starts_on !== undefined ? patch.starts_on : p.starts_on, e0 = patch.ends_on !== undefined ? patch.ends_on : p.ends_on;
  if (s0 && e0 && e0 < s0) return [400, { error: '만료일이 시작일보다 빨라요' }];
  // 결제일: 이용권의 등록일 + 그 결제 기록의 날짜를 같이 옮긴다 (매출장 날짜가 따라 바뀐다)
  if (registered_on !== undefined && registered_on) {
    if (!isDate(registered_on)) return [400, { error: '결제일을 다시 확인해주세요' }];
    if (registered_on > todayKST()) return [400, { error: '결제일은 오늘보다 늦을 수 없어요' }];
    patch.registered_on = registered_on;
  }
  if (total_count !== undefined) patch.total_count = intOrNull(total_count);
  if (remaining_count !== undefined) patch.remaining_count = intOrNull(remaining_count);
  const t0 = patch.total_count !== undefined ? patch.total_count : p.total_count, r0 = patch.remaining_count !== undefined ? patch.remaining_count : p.remaining_count;
  if (t0 != null && r0 != null && r0 > t0) return [400, { error: '남은 횟수가 전체 횟수보다 많아요' }];
  if (price_paid !== undefined) patch.price_paid = intOrNull(price_paid) || 0;
  const LABEL = { product_name: '상품명', status: '상태', registered_on: '결제일', starts_on: '시작일', ends_on: '만료일', total_count: '전체 횟수', remaining_count: '남은 횟수', price_paid: '결제 금액' };
  // 시작일을 뒤로(또는 앞으로) 옮겼는데 상태를 따로 고르지 않았으면 '예정' ↔ '사용 중'을 날짜에 맞춘다
  const today = todayKST();
  if (patch.status === undefined && patch.starts_on !== undefined && s0 && ['사용 중', '예정'].includes(p.status)) { const want = s0 > today ? '예정' : '사용 중'; if (want !== p.status) patch.status = want; }
  const changes = Object.keys(patch).filter((k) => String(patch[k] ?? '') !== String(p[k] ?? ''));
  // 락커 이용권이면 같은 기간으로 잡혀 있던 락커 배정도 같이 옮긴다 (이용권만 고쳐서 락커가 두 줄로 겹치던 문제)
  let lockSync = null;
  if (/락커/.test(p.product_name || '') && changes.some((k) => k === 'starts_on' || k === 'ends_on')) {
    const la = await supabase.from('crm_locker_assignments').select('id,locker_no,status,starts_on,ends_on').eq('member_id', p.member_id).eq('billing', '기간 결제').in('status', ['사용 중', '예정', '만료']);
    if (la.error) throw la.error;
    const hit = la.data.filter((a) => a.starts_on === p.starts_on && a.ends_on === p.ends_on);
    if (hit.length === 1) {
      const a = hit[0];
      const busy = await supabase.from('crm_locker_assignments').select('member_id,starts_on,ends_on').eq('locker_no', a.locker_no).in('status', ['사용 중', '예정', '홀딩']).neq('member_id', p.member_id);
      if (busy.error) throw busy.error;
      if (busy.data.some((x) => (!x.ends_on || !s0 || x.ends_on >= s0) && (!e0 || !x.starts_on || x.starts_on <= e0))) return [409, { error: `그 기간에는 ${a.locker_no}번 락커를 다른 회원이 쓰고 있어요` }];
      lockSync = { id: a.id, locker_no: a.locker_no, starts_on: s0, ends_on: e0, status: s0 && s0 > today ? '예정' : e0 && e0 < today ? '만료' : '사용 중' };
    }
  }
  if (changes.length) {
    const upd = {}; changes.forEach((k) => { upd[k] = patch[k]; });
    const { error } = await supabase.from('crm_passes').update(upd).eq('id', id);
    if (error) throw error;
    if (lockSync) { const u = await supabase.from('crm_locker_assignments').update({ starts_on: lockSync.starts_on, ends_on: lockSync.ends_on, status: lockSync.status }).eq('id', lockSync.id); if (u.error) throw u.error; clearCache(); }
    if (changes.includes('registered_on')) {
      // 이 이용권의 결제 기록(환불 빼고) 중 원래 결제일에 찍힌 것만 새 날짜로. 시각(시:분)은 그대로 둔다
      const pr = await supabase.from('crm_payments').select('id,paid_at,kind').eq('pass_id', id).neq('kind', '환불');
      if (pr.error) throw pr.error;
      const rows = (pr.data || []).filter((x) => x.paid_at && (p.registered_on ? kstDate(x.paid_at) === p.registered_on : pr.data.length === 1));
      for (const x of rows) {
        const hms = new Date(Date.parse(x.paid_at) + 9 * 3600e3).toISOString().slice(11, 19);
        const u = await supabase.from('crm_payments').update({ paid_at: new Date(`${patch.registered_on}T${hms}+09:00`).toISOString() }).eq('id', x.id);
        if (u.error) throw u.error;
      }
      clearCache();
    }
  }
  let methodNote = '';
  if (method !== undefined && method !== null) {
    if (method && !PAY_METHODS.includes(method)) return [400, { error: '결제 방법을 다시 골라주세요' }];
    const { error } = await supabase.from('crm_payments').update({ method: method || null, method_split: null, method_note: null }).eq('pass_id', id);
    if (error) throw error;
    methodNote = method ? `결제 방법 ${method}` : '';
  }
  // 회원의 만료일·단계도 맞춘다 (PT 제외, 쓰는 중인 이용권 중 가장 늦은 만료일)
  if (changes.some((k) => ['status', 'ends_on', 'product_name'].includes(k))) await syncMemberEnd(p.member_id);
  const body = changes.map((k) => `${LABEL[k]} ${p[k] ?? '-'} → ${patch[k] ?? '-'}`).concat(methodNote ? [methodNote] : []).concat(lockSync ? [`${lockSync.locker_no}번 락커 기간도 같이 맞춤`] : []).join(', ');
  if (body) await supabase.from('crm_events').insert({ member_id: p.member_id, kind: '이용권 수정', body: `${p.product_name} · ${body}`.slice(0, 500), staff_name: staff ? String(staff).slice(0, 20) : null });
  return member({ id: p.member_id });
}
// 회원 만료일·첫 시작일·단계를 이용권에 맞춘다 (PT·부가 상품은 회원 기간에 안 넣는다)
const isAddon = (p) => p.category === '부가' || /락커|운동복|수건/.test(p.product_name || '');
async function syncMemberEnd(memberId, { allowEarlier = false, removedStart = null } = {}) {
  const [{ data: ps, error: e1 }, { data: m, error: e2 }] = await Promise.all([
    supabase.from('crm_passes').select('product_name,category,status,starts_on,ends_on').eq('member_id', memberId),
    supabase.from('crm_members').select('ends_on,stage,first_started_on').eq('id', memberId).maybeSingle(),
  ]);
  if (e1 || e2) throw e1 || e2;
  if (!m) return;
  const main = ps.filter((x) => salesGroup(x.product_name, x.category) !== 'PT' && !isAddon(x));
  const ends = main.filter((x) => ['사용 중', '예정', '홀딩'].includes(x.status) && x.ends_on).map((x) => x.ends_on).sort();
  const newEnd = ends.length ? ends[ends.length - 1] : null;
  const starts = ps.filter((x) => !isAddon(x) && !['무효', '환불'].includes(x.status) && x.starts_on).map((x) => x.starts_on).sort();
  const today = todayKST();
  const mp = {};
  if (newEnd && newEnd !== m.ends_on) mp.ends_on = newEnd;
  if (!newEnd && allowEarlier && m.ends_on) { const old = main.filter((x) => !['무효', '환불'].includes(x.status) && x.ends_on).map((x) => x.ends_on).sort(); mp.ends_on = old.length ? old[old.length - 1] : null; }
  if (newEnd && allowEarlier && newEnd < (m.ends_on || '')) mp.ends_on = newEnd;
  // 첫 시작일: 비어 있을 때만 채운다. 되돌릴 때는 지운 이용권이 첫 시작이었을 때만 다시 계산한다
  if (!m.first_started_on && starts.length) mp.first_started_on = starts[0];
  if (removedStart && m.first_started_on === removedStart) mp.first_started_on = starts.length ? starts[0] : null;
  if (m.stage === '만료·이탈' && newEnd && newEnd >= today) mp.stage = '정착';
  if (Object.keys(mp).length) { const { error } = await supabase.from('crm_members').update(mp).eq('id', memberId); if (error) throw error; }
}

// ---------- 월구독 자동결제 → CRM 기록 ----------
// 토스 결제 코드는 건드리지 않는다. 구독 DB(subscribers)의 다음 결제일이 넘어가면 그 달 결제가 된 것으로 보고
// CRM 매출·이용권에 기록한다. 금액은 결제 서버와 같은 가격표(_pricing.js)로 계산한다.
// enabled 가 꺼져 있으면(브로제이 전환 전) 기록은 안 하고 '어디까지 봤는지'만 따라간다 → 두 번 잡히지 않는다.
const SUB_SYNC_EVERY = 10 * 60 * 1000;
const addOneMonth = (d) => addDaysYMD(ymdAddMonths(d, 1), 1);
const addDaysYMD = (d, n) => { const x = new Date(Date.parse(d)); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
function memberForSub(s, members) {
  const p = digitsOf(s.phone), n = String(s.name || '').trim();
  return members.find((m) => m.subscriber_id === s.id)
    || members.find((m) => p && digitsOf(m.phone) === p && String(m.name || '').trim() === n)
    || (() => { const c = members.filter((m) => p && digitsOf(m.phone) === p); return c.length === 1 ? c[0] : null; })();
}
async function subSync({ force = false } = {}) {
  const st = await supabase.from('crm_settings').select('value').eq('key', 'sub_sync').maybeSingle();
  if (st.error) throw st.error;
  const cfg = (st.data && st.data.value) || {};
  if (!force && cfg.at && Date.now() - Date.parse(cfg.at) < SUB_SYNC_EVERY) return { skipped: true };
  const { data: subs, error } = await supabase.from('subscribers').select('id,name,phone,plan,addons,status,promo,next_billing_date,created_at');
  if (error) throw error;
  const seen = { ...(cfg.seen || {}) }, seenSt = { ...(cfg.seenSt || {}) }, todo = [], shifts = [], today = todayKST();
  for (const s of subs) {
    const prev = seen[s.id], nb = s.next_billing_date;
    if (cfg.enabled) {
      if (prev === undefined) {
        if (cfg.from && kstDate(s.created_at) >= cfg.from) { const pr = getPromo(s.plan, s.promo); todo.push({ s, first: true, day: kstDate(s.created_at), at: s.created_at, amount: pr ? pr.firstAmount : monthlyAmount(s.plan, s.addons) }); }
      } else if (prev && nb && nb !== prev && prev > today && s.status === 'active' && (cfg.seenSt || {})[s.id] === 'active') {
        // 아직 오지 않은 결제일이 바뀐 것 = 결제가 아니라 시작일을 옮긴 것(예: 12.1 시작으로 가입). 결제는 기록하지 않고 이용권 기간만 새 결제일에 맞춘다
        shifts.push({ s, prev, nb });
      } else if (prev && nb && nb > prev && s.status !== 'paused') {
        // '복구'를 누르면 그날 한 번 결제되고 다음 결제일이 그날+1달이 된다 → 밀린 달까지 세지 말고 한 건만 기록.
        // 해지했던 분이 복구하거나 한 달 넘게 결제가 비었다가 복구 = '복귀'. 며칠 안 된 결제 실패(서버 문제 등) 후 복구는 평소 결제와 같게(재등록) 본다.
        const prevSt = (cfg.seenSt || {})[s.id];
        const restored = s.status === 'active' && ((prevSt && !['active', 'paused'].includes(prevSt)) || nb > addOneMonth(prev));
        if (restored) {
          const d = addDaysYMD(ymdAddMonths(nb, -1), 1);
          if (d <= today) todo.push({ s, first: false, restored: true, comeback: prevSt === 'cancelled' || nb > addOneMonth(addOneMonth(prev)), day: d, at: new Date(Date.parse(`${d}T09:00:00+09:00`)).toISOString(), amount: monthlyAmount(s.plan, s.addons) });
        } else {
          for (let d = prev, i = 0; d < nb && d <= today && i < 12; d = addOneMonth(d), i++) todo.push({ s, first: false, day: d, at: new Date(Date.parse(`${d}T09:00:00+09:00`)).toISOString(), amount: monthlyAmount(s.plan, s.addons) });
        }
      }
    }
    if (nb) seen[s.id] = nb;
    seenSt[s.id] = s.status;
  }
  let recorded = 0;
  const logs = [];
  if (todo.length || shifts.length) {
    const members = await selectAll(() => supabase.from('crm_members').select('id,name,phone,subscriber_id,lifetime_paid,legacy_id'));
    for (const h of shifts) {
      try {
        const m = memberForSub(h.s, members); if (!m) continue;
        const { data: ps, error: pe } = await supabase.from('crm_passes').select('id,starts_on,ends_on').eq('member_id', m.id).eq('category', '월구독').in('status', ['사용 중', '예정']).eq('ends_on', addDaysYMD(h.prev, -1)).limit(1);
        if (pe) throw pe;
        if (!ps.length) continue;
        const st0 = addDaysYMD(ymdAddMonths(h.nb, -1), 1), st = st0 < ps[0].starts_on ? ps[0].starts_on : st0;
        const u = await supabase.from('crm_passes').update({ starts_on: st, ends_on: addDaysYMD(h.nb, -1), status: st > today ? '예정' : '사용 중' }).eq('id', ps[0].id);
        if (u.error) throw u.error;
        await syncMemberEnd(m.id);
        recorded++;
      } catch (e) { logs.push(`${h.s.id.slice(0, 8)} 기간 맞춤: ${e.message}`); }
    }
    for (const t of todo) {
      if (!t.amount) continue;
      try { if (await recordSubPayment(t, members)) recorded++; } catch (e) { logs.push(`${t.s.id.slice(0, 8)} ${t.day}: ${e.message}`); }
    }
  }
  await subLockerSync(subs, today);
  const { error: e2 } = await supabase.from('crm_settings').upsert({ key: 'sub_sync', value: { ...cfg, at: new Date().toISOString(), seen, seenSt, last: { recorded, errors: logs.slice(0, 5) } }, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (e2) throw e2;
  if (recorded) clearCache();
  return { recorded, errors: logs };
}
async function recordSubPayment(t, members) {
  const s = t.s, note = `토스 자동결제 · ${s.id.slice(0, 8)} · ${t.day}`;
  const ex = await supabase.from('crm_payments').select('id').eq('method_note', note).limit(1);
  if (ex.error) throw ex.error;
  if (ex.data.length) return false; // 이미 기록함
  let m = memberForSub(s, members);
  if (m && !m.subscriber_id) { await supabase.from('crm_members').update({ subscriber_id: s.id }).eq('id', m.id); m.subscriber_id = s.id; }
  if (!m) { // 홈페이지에서 처음 가입한 분 → CRM 회원으로 만든다
    const phone = normPhone(s.phone);
    const ins = await supabase.from('crm_members').insert({ name: String(s.name || '이름 없음').slice(0, 30), phone, stage: '체험·신규', checkin_code: digitsOf(phone).slice(-4), source: '990홈페이지', subscriber_id: s.id }).select('id,name,phone,subscriber_id,lifetime_paid,legacy_id').single();
    if (ins.error && ins.error.code === '23505') { // 같은 순간 다른 쪽(입실·5분 점검)이 먼저 만들었다 → 그 회원을 쓴다
      const ex2 = await supabase.from('crm_members').select('id,name,phone,subscriber_id,lifetime_paid,legacy_id').eq('subscriber_id', s.id).maybeSingle();
      if (ex2.error || !ex2.data) throw ins.error;
      m = ex2.data; members.push(m);
    } else { if (ins.error) throw ins.error; m = ins.data; members.push(m); }
  }
  const kind = t.comeback ? '복귀' : await regKind(m.id, `${s.plan} 구독권`, '월구독', t.amount, t.day);
  // 첫 결제 후 시작일을 뒤로 미루면 관리자 페이지가 다음 결제일을 그만큼 미룬다 → 이용권은 결제일이 아니라 다음 결제일 기준으로 잡는다
  let st = t.day, end = addDaysYMD(addOneMonth(t.day), -1);
  const today = todayKST();
  if (t.first && s.next_billing_date && s.next_billing_date > addOneMonth(t.day)) { st = addDaysYMD(ymdAddMonths(s.next_billing_date, -1), 1); end = addDaysYMD(s.next_billing_date, -1); if (st < t.day) st = t.day; }
  const pass = await supabase.from('crm_passes').insert({ member_id: m.id, product_name: `${s.plan} 구독권`, category: '월구독', status: end < today ? '만료' : st > today ? '예정' : '사용 중', starts_on: st, ends_on: end, price_paid: t.amount, registered_on: t.day }).select('id').single();
  if (pass.error) throw pass.error;
  const addonTxt = (s.addons || []).map((a) => (a === 'locker' ? '락커' : a === 'wear' ? '운동복' : a)).join('·');
  const full = monthlyAmount(s.plan, s.addons) || t.amount;
  const promoTxt = t.first && full > t.amount ? `첫 달 ${Math.round((1 - t.amount / full) * 100)}% 할인 체험` : '';
  const label = `${s.plan} 구독권${addonTxt ? ` + ${addonTxt}` : ''}${promoTxt ? ` (${promoTxt})` : ''}`;
  const pay = await supabase.from('crm_payments').insert({ member_id: m.id, pass_id: pass.data.id, list_price: full, amount: t.amount, method: '카드', method_note: note, kind, paid_at: t.at,
    item: addonTxt || promoTxt ? label : null, discount_reason: promoTxt || null });
  if (pay.error) { await supabase.from('crm_passes').delete().eq('id', pass.data.id); if (pay.error.code === '23505') return false; throw pay.error; } // 23505 = 같은 결제를 다른 쪽이 먼저 기록함
  const life = (Number(m.lifetime_paid) || 0) + t.amount;
  await supabase.from('crm_members').update({ lifetime_paid: life, updated_at: new Date().toISOString() }).eq('id', m.id);
  m.lifetime_paid = life;
  await syncMemberEnd(m.id);
  await supabase.from('crm_events').insert({ member_id: m.id, kind: '월구독 결제', body: `${t.first ? '첫 결제' : t.restored ? '복구 결제' : '자동결제'} · ${s.plan}${(s.addons || []).length ? ` + ${(s.addons || []).map((a) => (a === 'locker' ? '락커' : a === 'wear' ? '운동복' : a)).join('·')}` : ''} · ${t.amount.toLocaleString()}원 · ${st} ~ ${end}${st !== t.day ? ` (${+t.day.slice(5, 7)}.${+t.day.slice(8)} 결제)` : ''}` });
  return true;
}
// 구독 락커(애드온): 결제된 날까지 쓰게 끝나는 날을 맞추고, 구독이 끝나면 락커도 끝낸다
async function subLockerSync(subs, today) {
  const { data: las, error } = await supabase.from('crm_locker_assignments').select('id,member_id,status,ends_on').eq('billing', '구독 애드온').in('status', ['사용 중', '예정', '홀딩']);
  if (error) throw error;
  if (!las.length) return;
  const { data: ms, error: e2 } = await supabase.from('crm_members').select('id,name,phone,subscriber_id').in('id', [...new Set(las.map((a) => a.member_id))]);
  if (e2) throw e2;
  for (const a of las) {
    const m = ms.find((x) => x.id === a.member_id); if (!m) continue;
    const s = subs.find((x) => x.id === m.subscriber_id) || subs.find((x) => memberForSub(x, [m]));
    if (!s || !s.next_billing_date) continue;
    const paidTo = addDaysYMD(s.next_billing_date, -1);
    const keep = ['active', 'paused'].includes(s.status) && (s.addons || []).includes('locker');
    const patch = {};
    if (keep && a.ends_on !== paidTo) patch.ends_on = paidTo;
    if (!keep && (!a.ends_on || a.ends_on > paidTo)) patch.ends_on = paidTo;
    const endNow = patch.ends_on || a.ends_on;
    if (!keep && endNow && endNow < today) patch.status = '만료';
    if (Object.keys(patch).length) { const { error: e3 } = await supabase.from('crm_locker_assignments').update(patch).eq('id', a.id); if (e3) throw e3; }
  }
}
// 구독 락커 번호 배정 (할 일 '락커 번호 배정' → 회원 상세에서)
async function subLocker({ member_id, locker_no, staff }) {
  const no = Math.round(Number(locker_no));
  if (!member_id || !no) return [400, { error: '락커 번호를 적어주세요' }];
  const [lk, busy, m, S] = await Promise.all([
    ensureLocker(no).then((data) => ({ data, error: null })),
    supabase.from('crm_locker_assignments').select('member_id,ends_on').eq('locker_no', no).in('status', ['사용 중', '예정', '홀딩']),
    supabase.from('crm_members').select('*').eq('id', member_id).maybeSingle(),
    subsMap(),
  ]);
  if (lk.error || busy.error || m.error) throw lk.error || busy.error || m.error;
  if (!lk.data) return [400, { error: `${no}번 락커가 없어요` }];
  if (lk.data.broken) return [400, { error: `${no}번 락커는 고장으로 표시돼 있어요` }];
  const today = todayKST();
  const other = busy.data.find((x) => x.member_id !== member_id && (!x.ends_on || x.ends_on >= today));
  if (other) return [409, { error: `${no}번은 다른 회원이 쓰고 있어요` }];
  const sb = m.data ? subOf(m.data, S) : null;
  if (!sb || !(sb.addons || []).includes('locker')) return [400, { error: '이 회원 구독에 락커 애드온이 없어요' }];
  const { error } = await supabase.from('crm_locker_assignments').insert({ locker_no: no, member_id, status: '사용 중', starts_on: today, ends_on: sb.next_billing_date ? addDaysYMD(sb.next_billing_date, -1) : null, price_paid: 10000, billing: '구독 애드온' });
  if (error) throw error;
  await supabase.from('crm_events').insert({ member_id, kind: '락커', body: `구독 락커 ${no}번 배정`, staff_name: staff ? String(staff).slice(0, 20) : null });
  clearCache();
  return member({ id: member_id });
}

// 락커를 결제했는데(락커 이용권) 그 기간에 배정된 락커 번호가 없는 것
function lockerPendingOf(passes, lockers, today) {
  const live = (lockers || []).filter((l) => l.billing !== '구독 애드온' && ['사용 중', '예정', '홀딩'].includes(l.status));
  return (passes || []).filter((p) => /락커/.test(p.product_name || '') && ['사용 중', '예정', '홀딩'].includes(p.status) && (!p.ends_on || p.ends_on >= today)
    && !live.some((l) => (!l.ends_on || !p.starts_on || l.ends_on >= p.starts_on) && (!p.ends_on || !l.starts_on || l.starts_on <= p.ends_on)))
    .map((p) => ({ pass_id: p.id, product_name: p.product_name, starts_on: p.starts_on, ends_on: p.ends_on }));
}
// 락커 판(첫 번호부터 세로 8칸씩)에는 보이는데 락커 목록에 아직 없는 번호면 목록에 넣는다
async function ensureLocker(no) {
  const { data, error } = await supabase.from('crm_lockers').select('number,broken').eq('number', no).maybeSingle();
  if (error) throw error;
  if (data) return data;
  const all = await selectAll(() => supabase.from('crm_lockers').select('number'));
  if (!all.length) return null;
  const nums = all.map((l) => l.number), first = Math.min(...nums), last = first + Math.ceil((Math.max(...nums) - first + 1) / 8) * 8 - 1;
  if (no < first || no > last) return null;
  const ins = await supabase.from('crm_lockers').insert({ number: no, broken: false }).select('number,broken').single();
  if (ins.error) throw ins.error;
  return ins.data;
}
// 결제만 해 둔 락커에 번호 배정: 기간은 결제한 락커 이용권 그대로, 결제는 새로 만들지 않는다
async function lockerPlace({ pass_id, locker_no, staff }) {
  const no = Math.round(Number(locker_no));
  if (!pass_id || !no) return [400, { error: '락커 번호를 적어주세요' }];
  const ps = await supabase.from('crm_passes').select('id,member_id,product_name,status,starts_on,ends_on,price_paid').eq('id', pass_id).maybeSingle();
  if (ps.error) throw ps.error;
  const p = ps.data;
  if (!p || !/락커/.test(p.product_name || '')) return [400, { error: '락커 결제를 찾을 수 없어요' }];
  if (!['사용 중', '예정', '홀딩'].includes(p.status)) return [400, { error: '끝났거나 환불된 락커 결제예요' }];
  const today = todayKST();
  const [lk, busy, mine] = await Promise.all([
    ensureLocker(no).then((data) => ({ data, error: null })),
    supabase.from('crm_locker_assignments').select('member_id,starts_on,ends_on').eq('locker_no', no).in('status', ['사용 중', '예정', '홀딩']),
    supabase.from('crm_locker_assignments').select('locker_no,starts_on,ends_on,billing,status').eq('member_id', p.member_id).in('status', ['사용 중', '예정', '홀딩']),
  ]);
  if (lk.error || busy.error || mine.error) throw lk.error || busy.error || mine.error;
  if (!lk.data) return [400, { error: `${no}번 락커가 없어요` }];
  if (lk.data.broken) return [400, { error: `${no}번 락커는 고장으로 표시돼 있어요` }];
  if (!lockerPendingOf([p], mine.data, today).length) return [409, { error: '이 락커 결제는 이미 번호가 배정돼 있어요' }];
  const s0 = p.starts_on || today, e0 = p.ends_on || null;
  const other = busy.data.find((x) => x.member_id !== p.member_id && (!x.ends_on || x.ends_on >= s0) && (!e0 || !x.starts_on || x.starts_on <= e0));
  if (other) return [409, { error: `${no}번은 다른 회원이 쓰고 있어요` }];
  const { error } = await supabase.from('crm_locker_assignments').insert({ locker_no: no, member_id: p.member_id, status: s0 > today ? '예정' : '사용 중', starts_on: s0, ends_on: e0, price_paid: p.price_paid || null, billing: '기간 결제' });
  if (error) throw error;
  await supabase.from('crm_events').insert({ member_id: p.member_id, kind: '락커', body: `${no}번 락커 배정 · ${p.product_name} · ${s0}${e0 ? ` ~ ${e0}` : ''}`, staff_name: staff ? String(staff).slice(0, 20) : null });
  clearCache();
  return member({ id: p.member_id });
}

// ---------- 예약 작업 (서울 서버 예약 기능이 정해진 시간에 부른다) ----------
// tick(5분마다): 서버 깨워두기 + 월구독 자동결제 기록 / nightly(매일 0시 5분): 이용권·락커·회원 단계 정리
// report(매일 밤 11시 30분): 하루 요약 알림 / weekly(월요일 아침 9시): 지난주 요약 알림
async function cronOk(key) {
  const { data, error } = await supabase.from('admin_settings').select('value').eq('key', 'cron_secret').maybeSingle();
  if (error || !data || !data.value || !key) return false;
  const want = String(data.value.k || data.value), got = String(key);
  return want.length === got.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
}
async function cronRun({ job, key }) {
  if (!(await cronOk(key))) return [401, { error: 'unauthorized' }];
  const t0 = Date.now(); let out;
  if (job === 'tick') out = await subSync();
  else if (job === 'nightly') out = await statusSync();
  else if (job === 'report') out = await dailyReport();
  else if (job === 'weekly') out = await weeklyReport();
  else if (job === 'sales') out = await salesReport();
  else return [400, { error: '알 수 없는 작업' }];
  await supabase.from('crm_settings').upsert({ key: `cron_${job}`, value: { at: new Date().toISOString(), ms: Date.now() - t0, out }, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  return [200, { ok: true, job, ...(out || {}) }];
}
const STORED_STAGE = { '체험': '체험·신규', '신규': '체험·신규', '정착': '정착', '미출석': '미출석', '만료 예정': '만료 예정', '만료·이탈': '만료·이탈' };
async function statusSync() {
  const today = todayKST(), out = {};
  const upd = async (label, q) => { const { data, error } = await q.select('id'); if (error) throw error; out[label] = data.length; };
  // 이용권: 시작일이 되면 사용 중, 끝나는 날이 지나면 만료 (홀딩 중인 것은 그대로)
  await upd('passStart', supabase.from('crm_passes').update({ status: '사용 중' }).eq('status', '예정').lte('starts_on', today));
  await upd('passEnd', supabase.from('crm_passes').update({ status: '만료' }).eq('status', '사용 중').lt('ends_on', today));
  // 홀딩: 시작일이 되면 '홀딩', 끝나는 날이 지나면 다시 '사용 중' (끝나는 날이 없는 옛 홀딩은 그대로 둔다)
  {
    const hs = await selectAll(() => supabase.from('crm_holds').select('pass_id,starts_on,ends_on').gte('starts_on', addDaysYMD(today, -400)));
    const openBy = {}, datedBy = {};
    hs.forEach((h) => { if (h.starts_on <= today && (!h.ends_on || h.ends_on >= today)) openBy[h.pass_id] = true; if (h.ends_on) datedBy[h.pass_id] = true; });
    const hp = await selectAll(() => supabase.from('crm_passes').select('id,member_id,status').in('status', ['사용 중', '홀딩']));
    const toHold = hp.filter((p) => p.status === '사용 중' && openBy[p.id]), toUse = hp.filter((p) => p.status === '홀딩' && !openBy[p.id] && datedBy[p.id]);
    for (const [st, list] of [['홀딩', toHold], ['사용 중', toUse]]) for (let i = 0; i < list.length; i += 200) { const { error } = await supabase.from('crm_passes').update({ status: st }).in('id', list.slice(i, i + 200).map((p) => p.id)); if (error) throw error; }
    const on = [...new Set(toHold.map((p) => p.member_id))], stillHeld = new Set(hp.filter((p) => (p.status === '홀딩' && !toUse.includes(p)) || toHold.includes(p)).map((p) => p.member_id)), off = [...new Set(toUse.map((p) => p.member_id))].filter((id) => !stillHeld.has(id));
    if (on.length) { const { error } = await supabase.from('crm_members').update({ holding: true }).in('id', on); if (error) throw error; }
    if (off.length) { const { error } = await supabase.from('crm_members').update({ holding: false }).in('id', off); if (error) throw error;
      const lu = await supabase.from('crm_locker_assignments').update({ status: '사용 중' }).eq('status', '홀딩').in('member_id', off); if (lu.error) throw lu.error; }
    out.holdStart = toHold.length; out.holdEnd = toUse.length;
  }
  // 기간 락커 (구독 락커는 subSync 가 맞춘다)
  await upd('lockStart', supabase.from('crm_locker_assignments').update({ status: '사용 중' }).eq('status', '예정').eq('billing', '기간 결제').lte('starts_on', today));
  await upd('lockEnd', supabase.from('crm_locker_assignments').update({ status: '만료' }).eq('status', '사용 중').eq('billing', '기간 결제').lt('ends_on', today));
  // 회원 단계 저장값을 오늘 기준으로 (목록·대시보드가 빨라지고 정확해진다)
  const [ms, S, trialSet] = await Promise.all([selectAll(() => supabase.from('crm_members').select(MEMBER_COLS)), subsMap(), trialOnlySet()]);
  const live = markTrial(ms.map((m) => decorate(m, today, S)), trialSet);
  const groups = {};
  live.forEach((m, i) => { const want = STORED_STAGE[m.stage] || '정착'; if (ms[i].stage !== want) (groups[want] = groups[want] || []).push(m.id); });
  let changed = 0;
  for (const [st, ids] of Object.entries(groups)) for (let i = 0; i < ids.length; i += 200) { const { error } = await supabase.from('crm_members').update({ stage: st }).in('id', ids.slice(i, i + 200)); if (error) throw error; changed += Math.min(200, ids.length - i); }
  out.memberStage = changed;
  clearCache();
  return out;
}
// 요약 알림은 '설정 → 매일 요약 받기'를 켠 폰에만 보낸다 (매출이 있어서 직원 폰 전체에는 안 보낸다)
async function reportTargets() {
  const st = await supabase.from('crm_settings').select('value').eq('key', 'report_push').maybeSingle();
  const eps = (st.data && st.data.value && st.data.value.endpoints) || [];
  if (!eps.length) return [];
  const [{ data, error }, pp] = await Promise.all([supabase.from('crm_push_subs').select('endpoint,p256dh,auth,staff_name').in('endpoint', eps), pushPeople()]);
  if (error) throw error;
  return data.filter((x) => !x.staff_name || pp.leads.has(x.staff_name)); // 매출 요약은 대표·매니저 폰만
}
async function pushReport(msg) {
  const to = await reportTargets();
  let n = 0; for (const t of to) n += await pushSend(msg, t);
  return { sent: n, targets: to.length };
}
const wonShort = (v) => (v >= 10000 ? `${Math.round(v / 1000) / 10}만원` : `${(v || 0).toLocaleString()}원`);
const DOW = ['일', '월', '화', '수', '목', '금', '토'];
// 그날 처리한 연락·할 일: 누가 · 언제 · 결과 (오늘 화면의 '끝낸 일'에서 날짜를 넘겨 본다, 밤 요약에도 한 줄)
async function doneLog({ date } = {}) {
  const today = todayKST(), d = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) && date <= today ? date : today;
  const r = await supabase.from('crm_tasks').select('task_key,member_id,inquiry_id,kind,done_at,done_by,result,method,next_on,auto_closed').gte('done_at', kstStart(d)).lt('done_at', kstStart(addDaysYMD(d, 1))).order('done_at', { ascending: false });
  if (r.error) throw r.error;
  const rows = (r.data || []).filter((x) => !x.auto_closed && x.done_by);
  const mids = [...new Set(rows.map((x) => x.member_id).filter(Boolean))], qids = [...new Set(rows.map((x) => x.inquiry_id).filter(Boolean))];
  const [ms, qs] = await Promise.all([
    mids.length ? supabase.from('crm_members').select('id,name').in('id', mids) : { data: [] },
    qids.length ? supabase.from('crm_inquiries').select('id,name').in('id', qids) : { data: [] },
  ]);
  if (ms.error || qs.error) throw ms.error || qs.error;
  const nm = new Map([...(ms.data || []), ...(qs.data || [])].map((x) => [x.id, x.name]));
  const items = rows.map((x) => ({ key: x.task_key, member_id: x.member_id, name: nm.get(x.member_id || x.inquiry_id) || '(이름 없음)', action: TASK_LABEL[x.kind] || (x.kind === 'rv' ? '재등록 연락' : x.kind === 'inq' ? '문의 리턴' : '할 일'), method: x.method, result: x.result, next_on: x.next_on, by: x.done_by, at: x.done_at }));
  const by = {}, res = {};
  items.forEach((x) => { by[x.by] = (by[x.by] || 0) + 1; const k = CONTACT_RESULTS.find((c) => String(x.result || '').startsWith(c)); if (k) res[k] = (res[k] || 0) + 1; });
  return [200, { date: d, today, total: items.length, by: Object.entries(by).sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n })), results: res, items }];
}
// 인포가 없는 날: 둘째·넷째 일요일(휴관), 평일 공휴일. 이런 날은 전날 매출이 입력되지 않으므로 낮 매출 알림을 건너뛰고, 다음 영업일에 묶어서 보낸다.
// 평일 공휴일 목록은 우주항공청 월력요항 기준 (2027년분까지). 해가 바뀌면 다음 해 날짜를 추가한다.
const HOLIDAYS_WEEKDAY = new Set(['2026-12-25',
  '2027-01-01', '2027-02-08', '2027-02-09', '2027-03-01', '2027-05-03', '2027-05-05', '2027-05-13', '2027-07-19', '2027-08-16',
  '2027-09-14', '2027-09-15', '2027-09-16', '2027-10-04', '2027-10-11', '2027-12-27']);
const isClosedSunday = (ymd) => { const d = new Date(`${ymd}T00:00:00Z`); if (d.getUTCDay() !== 0) return false; const n = Math.ceil(d.getUTCDate() / 7); return n === 2 || n === 4; };
const noInfoDay = (ymd) => isClosedSunday(ymd) || HOLIDAYS_WEEKDAY.has(ymd);
const mdDow = (ymd) => `${+ymd.slice(5, 7)}/${+ymd.slice(8)}(${DOW[new Date(`${ymd}T00:00:00Z`).getUTCDay()]})`;
// 밤 11시 30분: 그날 출석·연락만. 매출은 다음 날 오전에 입력되므로 여기서 빼고 낮 12시 알림(salesReport)으로 보낸다
async function dailyReport() {
  const today = todayKST();
  if (isClosedSunday(today)) return { skipped: '휴관일' };
  const [, D] = await dashboard();
  const open = D.tasks.filter((t) => !t.done).length;
  const [, L] = await doneLog({ date: today });
  const who = L.by.map((x) => `${x.name} ${x.n}`).join(', '), want = L.results['재등록 의사'];
  const lines = [
    `출석 ${D.attendance.today}명 · 연락 ${L.total}건${who ? ` (${who})` : ''}${want ? ` · 재등록 의사 ${want}` : ''}`,
    `남은 할 일 ${open}건 · 만료 예정 ${D.stages['만료 예정'] || 0}명${D.totals.subFail ? ` · 결제 실패 ${D.totals.subFail}명` : ''}`,
    '매출은 입력이 끝나는 다음 영업일 낮 12시에 보내요',
  ];
  const title = `오늘 마감 · ${mdDow(today)}`, body = lines.join('\n');
  return { ...(await pushReport({ title, body, tag: `report-${today}` })), title, body };
}
// 낮 12시: 어제 매출 확정. 인포가 없던 날(휴관·공휴일)은 건너뛰고, 다음 영업일에 그동안의 날짜를 묶어서 보낸다 (최대 7일)
async function salesReport() {
  const today = todayKST(), y = addDaysYMD(today, -1);
  if (noInfoDay(today)) return { skipped: '인포 없는 날' };
  const st = await supabase.from('crm_settings').select('value').eq('key', 'report_sales').maybeSingle();
  const through = st.data && st.data.value && st.data.value.through;
  if (through && through >= y) return { skipped: '이미 보냄' };
  let from = through ? addDaysYMD(through, 1) : y;
  if (from < addDaysYMD(today, -7)) from = addDaysYMD(today, -7);
  const sameMonth = y.slice(0, 7) === today.slice(0, 7);
  const [pays, dash, monthPays] = await Promise.all([
    paymentsRaw(kstStart(from), kstStart(today)),
    sameMonth ? dashboard() : null,
    sameMonth ? null : paymentsRaw(kstStart(`${y.slice(0, 7)}-01`), kstStart(today)),
  ]);
  const by = {}; pays.forEach((p) => { const d = kstDate(p.paid_at); (by[d] = by[d] || []).push(p); });
  const dayLine = (d) => { const l = by[d] || []; const sum = l.reduce((a, p) => a + (p.amount || 0), 0);
    return !l.length && isClosedSunday(d) ? '휴관' : `매출 ${sum.toLocaleString()}원 · 신규 ${l.filter((p) => p.kind === '신규').length} · 재등록 ${l.filter((p) => p.kind === '재등록').length}`; };
  const days = []; for (let d = from; d <= y; d = addDaysYMD(d, 1)) days.push(d);
  const lines = days.length === 1 ? [dayLine(y)] : days.map((d) => `${mdDow(d)} ${dayLine(d)}`);
  if (!pays.length) lines.push('등록이 없었거나 아직 입력 전일 수 있어요');
  if (sameMonth) { const D = dash[1], pct = D.sales.target ? Math.round(D.sales.total / D.sales.target * 100) : null; lines.push(`이번 달 ${wonShort(D.sales.total)}${pct != null ? ` (목표의 ${pct}%)` : ''}`); }
  else lines.push(`${+y.slice(5, 7)}월 최종 ${wonShort(monthPays.reduce((a, p) => a + (p.amount || 0), 0))}`);
  const title = days.length === 1 ? `어제 매출 확정 · ${mdDow(y)}` : `매출 확정 · ${mdDow(from)}~${mdDow(y)}`, body = lines.join('\n');
  const out = await pushReport({ title, body, tag: `sales-${y}` });
  await supabase.from('crm_settings').upsert({ key: 'report_sales', value: { through: y, at: new Date().toISOString() }, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  return { ...out, from, through: y, title, body };
}
async function weeklyReport() {
  const today = todayKST();
  const to = new Date(Date.parse(`${today}T00:00:00+09:00`)), from = new Date(to.getTime() - 7 * DAY);
  const [pays, inq, [, D]] = await Promise.all([
    paymentsRaw(from.toISOString(), to.toISOString()),
    supabase.from('crm_inquiries').select('id,result,member_id').gte('inquired_at', from.toISOString()).lt('inquired_at', to.toISOString()),
    dashboard(),
  ]);
  if (inq.error) throw inq.error;
  const sum = pays.reduce((a, p) => a + (p.amount || 0), 0), nNew = pays.filter((p) => p.kind === '신규').length, nRe = pays.filter((p) => p.kind === '재등록').length;
  const qn = inq.data.length, qj = inq.data.filter((q) => q.result === '등록' || q.member_id).length;
  const soon = D.tasks.filter((t) => t.kind === '재등록' && !t.done).length;
  const lines = [
    `매출 ${sum.toLocaleString()}원 · 신규 ${nNew}명 · 재등록 ${nRe}명`,
    `문의 ${qn}건 → 등록 ${qj}명${qn ? ` (${Math.round(qj / qn * 100)}%)` : ''}`,
    `이번 주 챙길 분: 만료 예정 ${soon}명 · 미출석 ${D.stages['미출석'] || 0}명`,
  ];
  return pushReport({ title: `지난주 요약 · ${+from.toISOString().slice(5, 7)}/${+addDaysYMD(today, -7).slice(8)}~${+addDaysYMD(today, -1).slice(5, 7)}/${+addDaysYMD(today, -1).slice(8)}`, body: lines.join('\n'), tag: `weekly-${today}` });
}
// 설정: 이 폰으로 매일 요약 받기
async function reportPush({ endpoint, on }) {
  const ep = String(endpoint || ''); if (!/^https:\/\//.test(ep)) return [400, { error: '알림을 먼저 켜 주세요 (위쪽 🔔)' }];
  const st = await supabase.from('crm_settings').select('value').eq('key', 'report_push').maybeSingle();
  if (st.error) throw st.error;
  const eps = new Set((st.data && st.data.value && st.data.value.endpoints) || []);
  if (on === true) {
    const [me, pp] = await Promise.all([supabase.from('crm_push_subs').select('staff_name').eq('endpoint', ep).maybeSingle(), pushPeople()]);
    const who = me.data && me.data.staff_name;
    if (who && !pp.leads.has(who)) return [403, { error: '매일 요약은 대표·매니저 폰만 받을 수 있어요' }];
  }
  if (on === true) eps.add(ep); else if (on === false) eps.delete(ep);
  if (on === true || on === false) { const { error } = await supabase.from('crm_settings').upsert({ key: 'report_push', value: { endpoints: [...eps] }, updated_at: new Date().toISOString() }, { onConflict: 'key' }); if (error) throw error; }
  if (on === 'test') { const sub = await supabase.from('crm_push_subs').select('endpoint,p256dh,auth').eq('endpoint', ep).maybeSingle(); if (sub.data) { const r = await dailyReportMsg(); await pushSend(r, sub.data); } }
  return [200, { on: eps.has(ep), count: eps.size }];
}
async function dailyReportMsg() { const to = await reportTargets(); return { title: '매일 요약 받기가 켜졌어요', body: '밤 11시 30분에 출석·연락을, 다음 날 낮 12시에 어제 매출을 보내드려요', tag: `report-test-${Date.now()}`, _n: to.length }; }

// ---------- 등록·결제 입력 ----------
async function products() {
  const { data, error } = await supabase.from('crm_products').select('id,category,name,list_price,months,sessions,on_sale,sort_order,note').eq('on_sale', true).order('sort_order');
  if (error) throw error;
  return [200, { products: data }];
}
const ymdAddMonths = (iso, n) => { const d = new Date(Date.parse(iso)); const day = d.getUTCDate(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n); const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); d.setUTCDate(Math.min(day, last)); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };
const normPhone = (p) => { const d = digitsOf(p); return d.length === 11 ? `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}` : d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : null; };
// 등록 한 건에 담긴 상품 하나를 확인한다 (상품·기간·횟수·락커·금액). 문제가 있으면 { err: [코드, 본문] }
async function regItem(it, member_id, today) {
  const { product_id, custom, starts_on, ends_on, sessions, trainer, locker_no, months, amount, discount_reason, lock_code } = it || {};
  let prod = null;
  if (product_id) {
    const { data, error } = await supabase.from('crm_products').select('*').eq('id', product_id).maybeSingle();
    if (error) throw error;
    if (!data) return { err: [400, { error: '상품을 다시 골라주세요' }] };
    prod = data;
  } else if (custom && String(custom.name || '').trim()) {
    const cat = ['헬스 기간권', 'GX 무제한', 'PT', '체험', '부가'].includes(custom.category) ? custom.category : '헬스 기간권';
    prod = { id: null, category: cat, name: String(custom.name).trim().slice(0, 60), list_price: null, months: custom.months ? Math.max(1, Math.min(36, Math.round(+custom.months))) : null, sessions: custom.sessions ? Math.max(1, Math.min(200, Math.round(+custom.sessions))) : null };
  } else return { err: [400, { error: '상품을 골라주세요' }] };
  // 락커는 몇 개월인지 골라서 산다 → 이용권 이름에 개월 수를 붙인다 (예: 개인락커 5개월)
  const lm = months != null && months !== '' ? Math.max(1, Math.min(36, Math.round(+months))) : null;
  if (lm && /락커/.test(prod.name)) prod = { ...prod, months: lm, name: /개월/.test(prod.name) ? prod.name : `${prod.name} ${lm}개월` };
  if (prod.category === '월구독') return { err: [400, { error: '월구독은 홈페이지에서 가입해요 (자동결제)' }] };
  let s = starts_on || today;
  if (!isDate(s)) return { err: [400, { error: `${prod.name}: 시작일을 다시 확인해주세요` }] };
  const amt = Math.round(Number(String(amount ?? '').replace(/[^\d]/g, '')));
  if (!Number.isFinite(amt) || amt < 0 || amt > 50000000) return { err: [400, { error: `${prod.name}: 금액을 다시 확인해주세요` }] };
  const isPT = salesGroup(prod.name, prod.category) === 'PT';
  // 체험(체험 PT 3회 등)은 시작일부터 14일이 만료
  let e = ends_on || (prod.months ? ymdAddMonths(s, prod.months) : (prod.category === '체험' || isTrialPT(prod.name, amt) ? addDaysYMD(s, 13) : null));
  if (e && !isDate(e)) return { err: [400, { error: `${prod.name}: 만료일을 다시 확인해주세요` }] };
  if (e && e < s) return { err: [400, { error: `${prod.name}: 만료일이 시작일보다 빨라요` }] };
  const cnt = sessions != null && sessions !== '' ? Math.max(1, Math.min(200, Math.round(+sessions))) : prod.sessions;
  if (isPT && !cnt) return { err: [400, { error: 'PT 횟수를 적어주세요' }] };
  const isLocker = /락커/.test(prod.name);
  const lockNo = locker_no != null && locker_no !== '' ? Math.round(+locker_no) : null;
  let moved = null;
  if (isLocker && lockNo != null) {
    const data = await ensureLocker(lockNo);
    if (!data) return { err: [400, { error: `${lockNo}번 락커가 없어요` }] };
    if (data.broken) return { err: [400, { error: `${lockNo}번 락커는 고장으로 표시돼 있어요` }] };
    const busy = await supabase.from('crm_locker_assignments').select('member_id,starts_on,ends_on,billing').eq('locker_no', lockNo).in('status', ['사용 중', '예정', '홀딩']);
    if (busy.error) throw busy.error;
    // 이 회원이 이미 쓰고 있는 같은 번호(기간 결제)와 겹치면 중복으로 넣지 않고, 쓰던 기간이 끝난 다음 날부터 이어서 시작한다
    // (이미 연장해 둔 기간이 또 있으면 그 뒤로 — 겹치는 게 없을 때까지)
    for (let i = 0; member_id && i < 6; i++) {
      const mine = busy.data.filter((x) => x.member_id === member_id && x.billing === '기간 결제' && x.ends_on && x.ends_on >= s && (!e || !x.starts_on || x.starts_on <= e)).sort((a, b) => String(b.ends_on).localeCompare(String(a.ends_on)))[0];
      if (!mine) break;
      const ns = addDaysYMD(mine.ends_on, 1), wasDefault = !e || (prod.months && e === ymdAddMonths(s, prod.months));
      const ne = prod.months && wasDefault ? ymdAddMonths(ns, prod.months) : e ? addDaysYMD(e, daysBetween(s, ns)) : e;
      moved = { locker_no: lockNo, until: mine.ends_on, starts_on: ns, ends_on: ne };
      s = ns; e = ne;
    }
    if (busy.data.some((x) => x.member_id !== member_id && (!x.ends_on || x.ends_on >= s) && (!e || !x.starts_on || x.starts_on <= e))) return { err: [409, { error: `${lockNo}번은 다른 회원이 쓰고 있어요` }] };
  }
  const code = isLocker && lockNo != null && lock_code != null && String(lock_code).trim() ? String(lock_code).trim().slice(0, 20) : null;
  return { prod, s, e, cnt, isPT, isLocker, lockNo, amt, code, moved, trainer: isPT && trainer ? String(trainer).slice(0, 20) : null, reason: discount_reason ? String(discount_reason).slice(0, 100) : null };
}
// 등록: 상품 하나, 또는 extras에 담긴 상품까지 한 번에 (회원권 + 락커 + 운동복 + PT …). 결제 방법·결제일·담당은 한 번만 받고, 이용권·결제 기록은 상품마다 따로 만든다.
async function register({ inquiry_id, member_id, new_member, product_id, custom, starts_on, ends_on, sessions, trainer, locker_no, months, amount, discount_reason, method, split, method_note, kind, staff, paid_on, lock_code, extras }) {
  const st = staff ? String(staff).slice(0, 20) : null;
  const today = todayKST();
  // 1) 상품들
  const raw = [{ product_id, custom, starts_on, ends_on, sessions, trainer, locker_no, months, amount, discount_reason, lock_code }, ...(Array.isArray(extras) ? extras.slice(0, 7) : [])];
  const items = [];
  for (const r of raw) { const it = await regItem(r, member_id, today); if (it.err) return it.err; items.push(it); }
  const lockNos = items.filter((x) => x.isLocker && x.lockNo != null).map((x) => x.lockNo);
  if (new Set(lockNos).size !== lockNos.length) return [400, { error: '같은 락커 번호를 두 번 골랐어요' }];
  const main = items[0], multi = items.length > 1;
  // 2) 금액·결제 방법 (합계 기준)
  const total = items.reduce((a, x) => a + x.amt, 0);
  if (total > 50000000) return [400, { error: '금액을 다시 확인해주세요' }];
  let pots = null; // 나눠 낸 경우: 결제 방법별 금액
  if (method === '나눠서') {
    const parts = PAY_METHODS.map((k) => [k, Math.round(Number(String((split || {})[k] ?? '').replace(/[^\d]/g, '')) || 0)]).filter(([, v]) => v > 0);
    if (parts.length < 2) return [400, { error: '나눠서 낸 금액을 두 가지 이상 적어주세요' }];
    const sum = parts.reduce((a, [, v]) => a + v, 0);
    if (sum !== total) return [400, { error: `나눠 낸 합계(${sum.toLocaleString()}원)가 결제 금액(${total.toLocaleString()}원)과 달라요` }];
    pots = parts;
  } else if (total > 0 && !PAY_METHODS.includes(method)) return [400, { error: '결제 방법을 골라주세요' }];
  // 상품별 결제 방법: 나눠 낸 금액은 담은 순서대로 채운다 (방법별 합계와 상품별 금액이 모두 정확히 맞는다)
  const left = pots ? pots.map(([k, v]) => [k, v]) : null;
  items.forEach((it) => {
    it.m0 = null; it.sp = null;
    if (it.amt <= 0) return;
    if (!left) { it.m0 = method; return; }
    let need = it.amt; const got = [];
    for (const pot of left) { if (need <= 0) break; const take = Math.min(pot[1], need); if (take > 0) { got.push([pot[0], take]); pot[1] -= take; need -= take; } }
    if (got.length === 1) it.m0 = got[0][0]; else { it.m0 = got.map(([k]) => k).join('+'); it.sp = Object.fromEntries(got); }
  });
  // 결제일: 기본은 오늘(지금 시각). 다른 날을 고르면 그날 낮 12시로 기록 (매출장 날짜가 바뀌지 않게)
  const pd = paid_on ? String(paid_on) : today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pd) || isNaN(new Date(`${pd}T00:00:00+09:00`))) return [400, { error: '결제일을 다시 골라 주세요' }];
  if (pd > today) return [400, { error: '결제일은 오늘 이후로 할 수 없어요' }];
  if (pd < addDaysYMD(today, -366)) return [400, { error: '결제일은 1년 안으로 골라 주세요' }];
  const paidAt = pd === today ? new Date().toISOString() : new Date(`${pd}T12:00:00+09:00`).toISOString();
  // 3) 회원 (새 회원이면 만든다)
  let mid = member_id, created = false;
  if (!mid) {
    const name = String((new_member || {}).name || '').trim().slice(0, 30);
    const phone = normPhone((new_member || {}).phone);
    if (!name) return [400, { error: '이름을 적어주세요' }];
    if (!phone) return [400, { error: '전화번호를 다시 확인해주세요 (010으로 시작하는 11자리)' }];
    const dup = await supabase.from('crm_members').select('id,name').eq('phone', phone).limit(3);
    if (dup.error) throw dup.error;
    for (const d of dup.data) { const again = await recentSame(d.id, main.prod.name, main.s, main.amt); if (again) return again; } // 방금 저장된 걸 다시 보낸 경우
    if (dup.data.length) return [409, { error: `이미 있는 번호예요 (${dup.data.map((x) => x.name).join(', ')}). 기존 회원을 골라주세요`, existing: dup.data }];
    const g = GENDER[(new_member || {}).gender] || null;
    const bd = parseBirth((new_member || {}).birth);
    if (bd === false) return [400, { error: '생년월일은 6자리로 적어주세요 (예: 900315)' }];
    const ins = await supabase.from('crm_members').insert({ name, phone, gender: g, birth: bd, stage: '체험·신규', checkin_code: digitsOf(phone).slice(-4), counselor: st, source: (new_member || {}).source ? String(new_member.source).slice(0, 30) : null }).select('id').single();
    if (ins.error) throw ins.error;
    mid = ins.data.id; created = true;
  } else {
    const ex = await supabase.from('crm_members').select('id').eq('id', mid).maybeSingle();
    if (ex.error) throw ex.error;
    if (!ex.data) return [404, { error: '회원을 찾을 수 없어요' }];
    const again = await recentSame(mid, main.prod.name, main.s, main.amt); if (again) return again; // 두 번 눌렀거나 다시 보낸 경우
  }
  const undo = [];
  try {
    // 신규·재등록: 직원이 고르지 않으면 regKind 기준 (예전에 등록했으면 재등록, PT는 처음 PT면 신규·체험 PT 제외).
    // 여러 상품을 같이 등록하면 락커·운동복 같은 부가 상품은 '추가'로 적어 신규·재등록 건수가 두 번 세어지지 않게 한다. 이용권을 만들기 전에 모두 정해 둔다.
    const picked = ['신규', '재등록'].includes(kind) ? kind : null;
    for (const it of items) {
      if (multi && isAddonName(it.prod.name, it.prod.category)) it.k = '추가';
      else it.k = picked || (created ? '신규' : await regKind(mid, it.prod.name, it.prod.category, it.amt, null));
    }
    // 4) 상품마다 이용권 → 결제 → 락커 (중간에 실패하면 만든 것을 모두 지운다)
    const note = method_note ? String(method_note).trim().slice(0, 100) : null;
    for (const it of items) {
      const { prod, s, e, cnt } = it;
      const pass = await supabase.from('crm_passes').insert({
        member_id: mid, product_id: prod.id, product_name: prod.name,
        category: prod.category === 'GX 무제한' ? 'GX' : prod.category,
        status: s > today ? '예정' : '사용 중', starts_on: s, ends_on: e,
        total_count: cnt || null, remaining_count: cnt || null, trainer: it.trainer,
        price_paid: it.amt, registered_on: pd,
      }).select('id').single();
      if (pass.error) throw pass.error;
      it.pass_id = pass.data.id;
      undo.push(() => supabase.from('crm_passes').delete().eq('id', pass.data.id));
      const pay = await supabase.from('crm_payments').insert({
        member_id: mid, pass_id: pass.data.id, list_price: prod.list_price, amount: it.amt,
        discount_reason: it.reason, method: it.m0, method_split: it.sp, method_note: note, kind: it.k, staff_name: st, paid_at: paidAt,
      }).select('id').single();
      if (pay.error) throw pay.error;
      it.payment_id = pay.data.id;
      undo.push(() => supabase.from('crm_payments').delete().eq('id', pay.data.id));
      if (it.isLocker && it.lockNo != null) {
        const la = await supabase.from('crm_locker_assignments').insert({ locker_no: it.lockNo, member_id: mid, status: s > today ? '예정' : '사용 중', starts_on: s, ends_on: e, price_paid: it.amt, billing: '기간 결제' }).select('id').single();
        if (la.error) throw la.error;
        undo.push(() => supabase.from('crm_locker_assignments').delete().eq('id', la.data.id));
      }
    }
    // 회원 정보 맞추기
    const cur = await supabase.from('crm_members').select('lifetime_paid,trainer').eq('id', mid).single();
    if (cur.error) throw cur.error;
    const mp = { lifetime_paid: (Number(cur.data.lifetime_paid) || 0) + total, updated_at: new Date().toISOString() };
    const ptTr = (items.find((x) => x.isPT && x.trainer) || {}).trainer;
    if (ptTr && !cur.data.trainer) mp.trainer = ptTr;
    const up = await supabase.from('crm_members').update(mp).eq('id', mid);
    if (up.error) throw up.error;
    // 여기부터는 실패해도 등록을 되돌리지 않는다 (부가 정보)
    for (const it of items) if (it.code) { try { await supabase.from('crm_lockers').update({ lock_code: it.code, lock_code_at: new Date().toISOString(), lock_code_by: st }).eq('number', it.lockNo); } catch (e2) { console.error('register lock_code', e2.message); } }
    await syncMemberEnd(mid);
    try { const ph = await supabase.from('crm_members').select('phone').eq('id', mid).single(); await linkInquiries(mid, ph.data && ph.data.phone, inquiry_id); } catch (e) { console.error('linkInquiries', e.message); }
    const howOf = (it) => (it.sp ? Object.entries(it.sp).map(([a, b]) => `${a} ${b.toLocaleString()}원`).join(' + ') : it.m0 || '');
    await supabase.from('crm_events').insert(items.map((it) => ({ member_id: mid, kind: '등록', body: `${it.k} · ${it.prod.name} · ${it.amt.toLocaleString()}원${howOf(it) ? ` (${howOf(it)})` : ''}${note ? ` · ${note}` : ''}${it.lockNo != null && it.isLocker ? ` · ${it.lockNo}번 락커` : ''} · ${it.s}${it.e ? ` ~ ${it.e}` : ''}${pd !== today ? ` · 결제일 ${+pd.slice(5, 7)}.${+pd.slice(8)}` : ''}${multi ? ` · 함께 등록 ${items.length}건` : ''}`.slice(0, 500), staff_name: st })));
    clearCache();
    const [code, body] = await member({ id: mid });
    return [code, { ...body, registered: { pass_id: main.pass_id, payment_id: main.payment_id, created, total, items: items.map((it) => ({ pass_id: it.pass_id, payment_id: it.payment_id, name: it.prod.name, amount: it.amt, kind: it.k, locker_no: it.lockNo, starts_on: it.s, ends_on: it.e, moved: it.moved || null })) } }];
  } catch (err) {
    for (const f of undo.reverse()) { try { await f(); } catch (e2) {} }
    if (created) { try { await supabase.from('crm_members').delete().eq('id', mid); } catch (e2) {} }
    throw err;
  }
}
// 등록 창 '문의에서 불러오기': 아직 회원과 연결 안 된 문의. 검색어가 없으면 최근 60일, 있으면 기간 상관없이 이름·번호·메모에서 찾는다
async function regInquiries({ q = '' } = {}) {
  const key = String(q || '').trim().slice(0, 30), dg = key.replace(/\D/g, '');
  let query = supabase.from('crm_inquiries').select('id,legacy_id,name,phone,source,summary,raw_note,result,inquired_at').is('member_id', null);
  if (!key) query = query.gte('inquired_at', new Date(Date.now() - 60 * DAY).toISOString());
  else if (dg.length >= 3 && dg.length === key.replace(/[\s-]/g, '').length) query = query.ilike('phone', `%${dg.slice(-4)}%`);
  else query = query.or(`name.ilike.*${key.replace(/[,()*]/g, '')}*,raw_note.ilike.*${key.replace(/[,()*]/g, '')}*`);
  const { data, error } = await query.order('inquired_at', { ascending: false }).limit(60);
  if (error) throw error;
  return [200, { inquiries: data.filter((x) => (key || x.result !== '등록') && (!x.legacy_id || String(x.legacy_id).startsWith('notion:'))).map((x) => ({ id: x.id, name: x.name, phone: x.phone, source: x.source, result: x.result, day: kstDate(x.inquired_at), interest: parseInqSummary(x.summary).interest || null, note: x.raw_note ? x.raw_note.slice(0, 80) : null })) }];
}
// 등록하면 그 사람의 문의를 '등록'으로 연결한다 (고른 문의 + 같은 번호의 문의)
async function linkInquiries(mid, phone, inquiryId) {
  const patch = { member_id: mid, result: '등록', return_on: null };
  if (inquiryId) { const { error } = await supabase.from('crm_inquiries').update(patch).eq('id', inquiryId).is('member_id', null); if (error) throw error; }
  if (phone) { const { error } = await supabase.from('crm_inquiries').update(patch).eq('phone', phone).is('member_id', null); if (error) throw error; }
}
// 같은 회원·상품·시작일·금액이 2분 안에 이미 저장됐으면 또 만들지 않는다
async function recentSame(mid, name, s, amt) {
  const { data, error } = await supabase.from('crm_passes').select('id').eq('member_id', mid).eq('product_name', name).eq('starts_on', s).eq('price_paid', amt).is('legacy_id', null).gte('created_at', new Date(Date.now() - 120000).toISOString()).limit(1);
  if (error) throw error;
  if (!data.length) return null;
  const [code, body] = await member({ id: mid });
  return [code, { ...body, registered: { pass_id: data[0].id, again: true } }];
}
// 990crm에서 잘못 넣은 등록 되돌리기 (브로제이에서 온 기록은 안 됨)
async function registerUndo({ pass_id, staff }) {
  if (!pass_id) return [400, { error: '필수 정보 누락' }];
  const p = await supabase.from('crm_passes').select('*').eq('id', pass_id).maybeSingle();
  if (p.error) throw p.error;
  if (!p.data) return [404, { error: '이용권을 찾을 수 없어요' }];
  if (p.data.legacy_id) return [400, { error: '브로제이에서 온 기록은 지울 수 없어요. 수정에서 상태를 바꿔주세요' }];
  const mid = p.data.member_id;
  const pays = await supabase.from('crm_payments').select('id,amount,broj_ppk').eq('pass_id', pass_id);
  if (pays.error) throw pays.error;
  if (pays.data.some((x) => x.broj_ppk)) return [400, { error: '브로제이 결제와 연결된 기록이라 지울 수 없어요' }];
  const paid = pays.data.reduce((a, x) => a + (x.amount || 0), 0);
  if (pays.data.length) { const { error } = await supabase.from('crm_payments').delete().in('id', pays.data.map((x) => x.id)); if (error) throw error; }
  if (/락커/.test(p.data.product_name)) {
    const { error } = await supabase.from('crm_locker_assignments').delete().eq('member_id', mid).eq('starts_on', p.data.starts_on).eq('price_paid', p.data.price_paid || 0).eq('billing', '기간 결제');
    if (error) throw error;
  }
  { const { error } = await supabase.from('crm_passes').delete().eq('id', pass_id); if (error) throw error; }
  // 990crm에서 만든 회원이고 남은 기록이 없으면 회원도 지운다 (테스트로 넣은 회원)
  const [left, att, m] = await Promise.all([
    supabase.from('crm_passes').select('id', { count: 'exact', head: true }).eq('member_id', mid),
    supabase.from('crm_attendance').select('member_id', { count: 'exact', head: true }).eq('member_id', mid),
    supabase.from('crm_members').select('legacy_id,lifetime_paid').eq('id', mid).maybeSingle(),
  ]);
  if (left.error || att.error || m.error) throw left.error || att.error || m.error;
  clearCache();
  if (m.data && !m.data.legacy_id && !left.count && !att.count) {
    await supabase.from('crm_inquiries').update({ member_id: null, result: null }).eq('member_id', mid); // 등록으로 바꿔 둔 문의를 되돌린다
    const { error } = await supabase.from('crm_members').delete().eq('id', mid);
    if (error) throw error;
    return [200, { deleted_member: true }];
  }
  if (m.data) { const { error } = await supabase.from('crm_members').update({ lifetime_paid: Math.max(0, (Number(m.data.lifetime_paid) || 0) - paid) }).eq('id', mid); if (error) throw error; }
  await syncMemberEnd(mid, { allowEarlier: true, removedStart: p.data.starts_on });
  await supabase.from('crm_events').insert({ member_id: mid, kind: '등록 취소', body: `${p.data.product_name} · ${(paid || 0).toLocaleString()}원 등록을 지웠어요`, staff_name: staff ? String(staff).slice(0, 20) : null });
  return member({ id: mid });
}

async function paymentMethod({ id, method }) {
  if (!id) return [400, { error: '필수 정보 누락' }];
  if (method && !PAY_METHODS.includes(method)) return [400, { error: '결제 방법을 다시 골라주세요' }];
  const { error } = await supabase.from('crm_payments').update({ method: method || null, method_split: null, method_note: null }).eq('id', id);
  if (error) throw error;
  return [200, { ok: true }];
}

// ---------- 매출장 엑셀: 한 달 결제를 매출장 시트(구독·기간제·GX·PT)대로 나눠서 돌려준다. 엑셀 파일은 화면에서 만든다 ----------
async function ledgerExport({ ym }) {
  const today = todayKST();
  const m = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(ym || '')) ? ym : today.slice(0, 7);
  if (m > today.slice(0, 7)) return [400, { error: '아직 오지 않은 달이에요' }];
  const from = `${m}-01`, to = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).toISOString().slice(0, 10);
  const pays = await selectAll(() => supabase.from('crm_payments').select('id,amount,paid_at,pass_id,member_id,kind,method,method_split,staff_name,item,discount_reason').not('sales_excluded', 'is', true).gte('paid_at', kstStart(from)).lt('paid_at', kstEndEx(to)).order('paid_at').order('id'));
  const pids = [...new Set(pays.map((p) => p.pass_id).filter(Boolean))], mids = [...new Set(pays.map((p) => p.member_id).filter(Boolean))];
  const chunk = (a) => { const o = []; for (let i = 0; i < a.length; i += 150) o.push(a.slice(i, i + 150)); return o; };
  const [pr, mr] = await Promise.all([
    Promise.all(chunk(pids).map((c) => supabase.from('crm_passes').select('id,product_name,category,total_count,trainer').in('id', c))),
    Promise.all(chunk(mids).map((c) => supabase.from('crm_members').select('id,name').in('id', c))),
  ]);
  const pm = {}, nm = {};
  for (const { data, error } of pr) { if (error) throw error; data.forEach((x) => { pm[x.id] = x; }); }
  for (const { data, error } of mr) { if (error) throw error; data.forEach((x) => { nm[x.id] = x.name; }); }
  const SHEET = { 월구독: '구독', 헬스: '기간제', 기타: '기간제', 러닝크루: '기간제', GX: 'GX', PT: 'PT' };
  const rows = pays.filter((p) => p.amount).map((p) => {
    const ps = pm[p.pass_id] || {}, product = ps.product_name || p.item || '-', g = salesGroup(product, ps.category);
    const pay = { 카드: 0, 현금: 0, 계좌이체: 0 };
    const sp = p.method_split && typeof p.method_split === 'object' ? Object.entries(p.method_split).filter(([k]) => PAY_METHODS.includes(k)) : [];
    if (p.amount > 0 && sp.length > 1) sp.forEach(([k, v]) => { pay[k] += Number(v) || 0; });
    else if (PAY_METHODS.includes(p.method)) pay[p.method] = p.amount;
    else if (g === '월구독') pay.카드 = p.amount; // 토스 자동결제
    return { sheet: SHEET[g] || '기간제', day: kstDate(p.paid_at), name: p.member_id ? nm[p.member_id] || '-' : g === '러닝크루' ? '러닝크루' : '비회원', product, sessions: g === 'PT' && ps.total_count ? ps.total_count : null,
      card: pay.카드, cash: pay.현금, bank: pay.계좌이체, total: p.amount, unknown: p.amount - pay.카드 - pay.현금 - pay.계좌이체,
      staff: (g === 'PT' && ps.trainer) || p.staff_name || '', kind: p.kind === '추가' ? (g === '러닝크루' ? '러닝크루' : /양도/.test(product) ? '양도' : '') : p.kind, note: p.discount_reason || '' };
  });
  return [200, { ym: m, from, to, today, rows, total: rows.reduce((a, r) => a + r.total, 0) }];
}

// ---------- 러닝크루 매출: 회원 없이 한 줄로 넣는다 (매출장처럼 한 달에 한 번) ----------
async function crewPay({ amount, method, date, staff, note }) {
  const amt = Number(String(amount ?? '').replace(/[^\d]/g, ''));
  if (!amt) return [400, { error: '금액을 적어주세요' }];
  if (!PAY_METHODS.includes(method)) return [400, { error: '결제 방법을 골라주세요' }];
  const today = todayKST(), day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : today;
  if (day > today) return [400, { error: '오늘 이후 날짜는 넣을 수 없어요' }];
  const memo = String(note || '').trim().slice(0, 30);
  const item = `러닝크루 · ${memo || `${+day.slice(5, 7)}월`}`;
  const { data, error } = await supabase.from('crm_payments').insert({ member_id: null, pass_id: null, amount: amt, method, kind: '추가', staff_name: staff ? String(staff).slice(0, 20) : null, paid_at: day === today ? new Date().toISOString() : `${day}T12:00:00+09:00`, item }).select('id').single();
  if (error) throw error;
  return [200, { ok: true, id: data.id, item, amount: amt, day }];
}

// ---------- 메모 ----------
async function memoAdd({ member_id, text, staff }) {
  const body = String(text || '').trim().slice(0, 500);
  if (!member_id || !body) return [400, { error: '메모를 적어주세요' }];
  const { error } = await supabase.from('crm_events').insert({ member_id, kind: '메모', body, staff_name: staff ? String(staff).slice(0, 20) : null });
  if (error) throw error;
  return member({ id: member_id });
}

// ---------- 월구독 연결 (가족 카드로 결제하는 회원 등) ----------
async function subSearch({ q }) {
  const t = String(q || '').trim().slice(0, 20);
  let query = supabase.from('subscribers').select('id,name,phone,plan,status,next_billing_date').order('created_at', { ascending: false }).limit(20);
  if (t) query = /^\d{3,}$/.test(t) ? query.ilike('phone', `%${t}%`) : query.ilike('name', `%${t.replace(/[%_,()]/g, '')}%`);
  const { data, error } = await query;
  if (error) throw error;
  return [200, { subscribers: data.map((r) => ({ id: r.id, name: r.name, plan: r.plan, status: r.status, next_billing_date: r.next_billing_date, phone4: digitsOf(r.phone).slice(-4) })) }];
}
async function subLink({ member_id, subscriber_id }) {
  if (!member_id) return [400, { error: '필수 정보 누락' }];
  if (subscriber_id) {
    const ex = await supabase.from('subscribers').select('id').eq('id', subscriber_id).maybeSingle();
    if (ex.error) throw ex.error;
    if (!ex.data) return [400, { error: '구독을 찾을 수 없어요' }];
  }
  const { error } = await supabase.from('crm_members').update({ subscriber_id: subscriber_id || null, updated_at: new Date().toISOString() }).eq('id', member_id);
  if (error && error.code === '23505') return [400, { error: '이 구독은 이미 다른 회원에게 연결돼 있어요' }];
  if (error) throw error;
  return member({ id: member_id });
}

// ---------- 직원 명단 · 직책 ----------
const DEFAULT_ROLES = ['대표', '매니저', '인포', '트레이너', 'FC'];
async function getRoles() {
  const { data, error } = await supabase.from('crm_settings').select('value').eq('key', 'roles').maybeSingle();
  if (error) throw error;
  const list = data && Array.isArray(data.value) ? data.value : DEFAULT_ROLES;
  return list.map((r) => String(r).trim().slice(0, 20)).filter(Boolean);
}
// 직원 순서·직책 색은 설정에 저장 (staff_order: [id...], role_colors: {직책: 색 이름})
const ROLE_COLORS = ['파랑', '남색', '빨강', '하늘', '초록', '주황', '보라', '회색'];
async function staffMeta() {
  const { data, error } = await supabase.from('crm_settings').select('key,value').in('key', ['staff_order', 'role_colors']);
  if (error) throw error;
  const v = Object.fromEntries((data || []).map((x) => [x.key, x.value]));
  return { order: Array.isArray(v.staff_order) ? v.staff_order : [], colors: v.role_colors && typeof v.role_colors === 'object' ? v.role_colors : {} };
}
const sortStaff = (list, order) => list.slice().sort((a, b) => { const x = order.indexOf(a.id), y = order.indexOf(b.id); return (x < 0 ? 1e9 : x) - (y < 0 ? 1e9 : y); });
const roleColorsOf = (roles, colors) => Object.fromEntries(roles.map((r, i) => [r, ROLE_COLORS.includes(colors[r]) ? colors[r] : ROLE_COLORS[i % ROLE_COLORS.length]]));
async function staffList() {
  const [{ data, error }, roles, meta, pins] = await Promise.all([supabase.from('crm_staff').select('id,name,role,active,phone').eq('active', true).order('created_at'), getRoles(), staffMeta(), settingObj(VIEW_PINS_KEY)]);
  if (error) throw error;
  const list = data.map((x) => (isViewRole(x.role) ? { ...x, view_pin: !!pins[x.id] } : x)); // 프리 트레이너: 로그인 비밀번호를 정했는지
  // 퇴사한 직원: 명단에서만 숨기고 기록은 그대로. 퇴사일은 설정(staff_left)에 둔다
  const [gone, leftOn] = await Promise.all([supabase.from('crm_staff').select('id,name,role').eq('active', false).order('created_at'), settingObj('staff_left')]);
  const left = (gone.data || []).map((x) => ({ id: x.id, name: x.name, role: x.role, left_on: leftOn[x.id] || null })).sort((a, b) => String(b.left_on || '').localeCompare(String(a.left_on || '')));
  return [200, { staff: sortStaff(list, meta.order), left, roles, roleColors: roleColorsOf(roles, meta.colors), colorNames: ROLE_COLORS }];
}
async function staffOrder({ ids }) {
  if (!Array.isArray(ids) || ids.length > 100) return [400, { error: '순서가 맞지 않아요' }];
  const { error } = await supabase.from('crm_settings').upsert({ key: 'staff_order', value: ids.map(String).slice(0, 100), updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
  return staffList();
}
async function roleColor({ role, color }) {
  if (!role || !ROLE_COLORS.includes(color)) return [400, { error: '색을 다시 골라주세요' }];
  const meta = await staffMeta();
  const { error } = await supabase.from('crm_settings').upsert({ key: 'role_colors', value: { ...meta.colors, [String(role).slice(0, 20)]: color }, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
  return staffList();
}
const cleanRole = (role, roles) => (role && roles.includes(String(role).trim()) ? String(role).trim() : null);
// 직원 휴대폰 번호: 태블릿에서 11자리를 누르면 출퇴근이 찍힌다. 비워 두면 출퇴근을 안 쓰는 직원.
async function staffPhoneCheck(phone, selfId) {
  const d = String(phone || '').replace(/\D/g, '');
  if (!d) return { phone: null };
  if (!/^010\d{8}$/.test(d)) return { error: '휴대폰 번호 11자리(010…)를 적어주세요' };
  const { data, error } = await supabase.from('crm_staff').select('id,name,phone').eq('active', true);
  if (error) throw error;
  const dup = data.find((x) => x.id !== selfId && String(x.phone || '').replace(/\D/g, '') === d);
  if (dup) return { error: `${dup.name}님과 같은 번호예요` };
  return { phone: `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}` };
}
async function staffAdd({ name, role, phone }) {
  const n = String(name || '').trim().slice(0, 20);
  if (!n) return [400, { error: '이름을 적어주세요' }];
  const ph = await staffPhoneCheck(phone, null);
  if (ph.error) return [400, { error: ph.error }];
  const r = cleanRole(role, await getRoles());
  const ex = await supabase.from('crm_staff').select('id').eq('name', n).maybeSingle();
  if (ex.error) throw ex.error;
  const q = ex.data ? supabase.from('crm_staff').update({ role: r, active: true, ...(ph.phone ? { phone: ph.phone } : {}) }).eq('id', ex.data.id) : supabase.from('crm_staff').insert({ name: n, role: r, active: true, phone: ph.phone });
  const { error } = await q;
  if (error) throw error;
  return staffList();
}
// 이름·직책 고치기. 이름을 바꾸면 이번 달 처리 기록의 이름도 같이 바꾼다.
async function staffUpdate({ id, name, role, phone }) {
  const n = String(name || '').trim().slice(0, 20);
  if (!id || !n) return [400, { error: '이름을 적어주세요' }];
  const cur = await supabase.from('crm_staff').select('id,name').eq('id', id).maybeSingle();
  if (cur.error) throw cur.error;
  if (!cur.data) return [404, { error: '직원을 찾을 수 없어요' }];
  const dup = await supabase.from('crm_staff').select('id').eq('name', n).eq('active', true).maybeSingle();
  if (dup.error) throw dup.error;
  if (dup.data && dup.data.id !== id) return [400, { error: '같은 이름이 이미 있어요' }];
  const ph = phone === undefined ? null : await staffPhoneCheck(phone, id);
  if (ph && ph.error) return [400, { error: ph.error }];
  const { error } = await supabase.from('crm_staff').update({ name: n, role: cleanRole(role, await getRoles()), ...(ph ? { phone: ph.phone } : {}) }).eq('id', id);
  if (error) throw error;
  if (cur.data.name !== n) {
    const t = await supabase.from('crm_tasks').update({ done_by: n }).eq('done_by', cur.data.name);
    if (t.error) throw t.error;
    await supabase.from('crm_push_subs').update({ staff_name: n }).eq('staff_name', cur.data.name); // 알림 폰 주인 이름도 같이
  }
  return staffList();
}
async function staffRemove({ id }) {
  if (!id) return [400, { error: '필수 정보 누락' }];
  const { error } = await supabase.from('crm_staff').update({ active: false }).eq('id', id);
  if (error) throw error;
  const lo = await settingObj('staff_left'); lo[id] = todayKST(); // 퇴사일 기록 (명단에서만 빠지고 기록은 남는다)
  await supabase.from('crm_settings').upsert({ key: 'staff_left', value: lo, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  return staffList();
}
// 퇴사 처리한 직원을 다시 명단에 넣기
async function staffRestore({ id }) {
  if (!id) return [400, { error: '필수 정보 누락' }];
  const s = await supabase.from('crm_staff').select('id,name').eq('id', id).maybeSingle();
  if (s.error) throw s.error; if (!s.data) return [404, { error: '직원을 찾지 못했어요' }];
  const dup = await supabase.from('crm_staff').select('id').eq('name', s.data.name).eq('active', true).maybeSingle();
  if (dup.data) return [409, { error: `같은 이름(${s.data.name})이 이미 명단에 있어요` }];
  const { error } = await supabase.from('crm_staff').update({ active: true }).eq('id', id);
  if (error) throw error;
  const lo = await settingObj('staff_left'); delete lo[id];
  await supabase.from('crm_settings').upsert({ key: 'staff_left', value: lo, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  return staffList();
}
async function rolesSave({ roles }) {
  if (!Array.isArray(roles) || roles.length > 20) return [400, { error: '직책이 맞지 않아요' }];
  const list = [...new Set(roles.map((r) => String(r || '').trim().slice(0, 20)).filter(Boolean))];
  if (!list.length) return [400, { error: '직책을 하나 이상 남겨주세요' }];
  const { error } = await supabase.from('crm_settings').upsert({ key: 'roles', value: list, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
  return staffList();
}

// ---------- 보고서 ----------
// 기간: week(이번 주) · lastweek · month(이번 달) · lastmonth. 같은 길이의 바로 전 기간과 비교한다.
function periodOf(kind, today) {
  const d = new Date(`${today}T00:00:00Z`);
  const iso = (x) => x.toISOString().slice(0, 10);
  const add = (x, n) => { const y = new Date(x); y.setUTCDate(y.getUTCDate() + n); return y; };
  let from, to, label;
  if (kind === 'week' || kind === 'lastweek') {
    const mon = add(d, -((d.getUTCDay() + 6) % 7));
    from = kind === 'week' ? mon : add(mon, -7); to = add(from, 6);
    label = kind === 'week' ? '이번 주' : '지난 주';
    const pf = add(from, -7);
    return { kind, label, from: iso(from), to: iso(to), prevFrom: iso(pf), prevTo: iso(add(pf, 6)) };
  }
  if (kind === '6m') {
    const y6 = d.getUTCFullYear(), m6 = d.getUTCMonth();
    const f = new Date(Date.UTC(y6, m6 - 5, 1)), t = new Date(Date.UTC(y6, m6 + 1, 0));
    return { kind, label: '최근 6개월', from: iso(f), to: iso(t), prevFrom: iso(new Date(Date.UTC(y6, m6 - 11, 1))), prevTo: iso(new Date(Date.UTC(y6, m6 - 5, 0))) };
  }
  const y = d.getUTCFullYear(), m = d.getUTCMonth() - (kind === 'lastmonth' ? 1 : 0);
  from = new Date(Date.UTC(y, m, 1)); to = new Date(Date.UTC(y, m + 1, 0));
  label = kind === 'lastmonth' ? '지난 달' : '이번 달';
  return { kind, label, from: iso(from), to: iso(to), prevFrom: iso(new Date(Date.UTC(y, m - 1, 1))), prevTo: iso(new Date(Date.UTC(y, m, 0))) };
}
const kstStart = (d) => new Date(Date.parse(`${d}T00:00:00+09:00`)).toISOString();
const kstEndEx = (d) => new Date(Date.parse(`${d}T00:00:00+09:00`) + DAY).toISOString();
async function report({ period = 'month' }) {
  const today = todayKST();
  const P = periodOf(['week', 'lastweek', 'month', 'lastmonth', '6m'].includes(period) ? period : 'month', today);
  const [pays, passes, att, tasks, inq, subs, finance, inqAll, pnl] = await Promise.all([
    paymentsWithGroup(kstStart(P.prevFrom), {}, kstEndEx(P.to)),
    selectAll(() => supabase.from('crm_passes').select('id,member_id,category,product_name,status,starts_on,ends_on').gte('ends_on', new Date(Date.parse(P.prevFrom) - 400 * DAY).toISOString().slice(0, 10))),
    selectAll(() => supabase.from('crm_attendance').select('member_id,checked_at').gte('checked_at', kstStart(P.prevFrom)).lt('checked_at', kstEndEx(P.to))),
    selectAll(() => supabase.from('crm_tasks').select('kind,done_by,done_at').gte('done_at', kstStart(P.prevFrom)).lt('done_at', kstEndEx(P.to))),
    supabase.from('crm_inquiries').select('inquired_at').or(INQ_OK).gte('inquired_at', kstStart(P.prevFrom)).lt('inquired_at', kstEndEx(P.to)),
    supabase.from('subscribers').select('created_at,cancelled_at,status,churn_reason'),
    getFinance(),
    supabase.from('crm_inquiries').select('source,result,member_id,summary,inquired_at').or(INQ_OK).gte('inquired_at', kstStart(P.from)).lt('inquired_at', kstEndEx(P.to)),
    supabase.from('crm_pnl_monthly').select('ym,revenue').order('ym'),
  ]);
  if (inqAll.error || pnl.error) throw inqAll.error || pnl.error;
  if (inq.error || subs.error) throw inq.error || subs.error;
  const inR = (d, a, b) => d >= a && d <= b;
  const side = (a, b) => {
    const ps = pays.filter((p) => inR(p.day, a, b));
    const sum = (f) => ps.filter(f).reduce((x, p) => x + p.amount, 0);
    const membership = sum((p) => MEMBERSHIP.includes(p.group)), pt = sum((p) => p.group === 'PT');
    const newM = new Set(ps.filter((p) => p.kind === '신규').map((p) => p.member_id)).size;
    const renewM = new Set(ps.filter((p) => p.kind === '재등록').map((p) => p.member_id)).size;
    // 재등록률: 이 기간에 끝난 회원권(PT·구독 제외) 중 다음 회원권을 산 비율
    const nonPT = passes.filter((x) => !['무효', '환불'].includes(x.status) && !['PT', '월구독'].includes(salesGroup(x.product_name, x.category)) && !/체험/.test(x.product_name || ''));
    const ended = nonPT.filter((x) => x.ends_on && inR(x.ends_on, a, b));
    const later = {};
    nonPT.forEach((x) => { (later[x.member_id] = later[x.member_id] || []).push(x); });
    const endedMembers = [...new Set(ended.map((x) => x.member_id))];
    const renewed = endedMembers.filter((mid) => { const mine = later[mid]; const lastEnd = ended.filter((x) => x.member_id === mid).map((x) => x.ends_on).sort().pop(); return mine.some((x) => x.ends_on > lastEnd && x.starts_on && x.starts_on <= new Date(Date.parse(lastEnd) + 45 * DAY).toISOString().slice(0, 10)); }).length;
    const at = uniqDays(att).filter((x) => inR(kstDate(x.checked_at), a, b));
    const days = Math.round((Date.parse(b) - Date.parse(a)) / DAY) + 1;
    const hours = Array(24).fill(0); at.forEach((x) => hours[kstHour(x.checked_at)]++);
    const tk = tasks.filter((x) => inR(kstDate(x.done_at), a, b));
    const byStaff = {}; tk.forEach((x) => { byStaff[x.done_by] = (byStaff[x.done_by] || 0) + 1; });
    const subNew = (subs.data || []).filter((x) => x.created_at && inR(kstDate(x.created_at), a, b)).length;
    const subCancel = (subs.data || []).filter((x) => x.cancelled_at && inR(kstDate(x.cancelled_at), a, b)).length;
    const daily = {}; ps.forEach((p) => { daily[p.day] = (daily[p.day] || 0) + p.amount; });
    return { from: a, to: b, days, membership, pt, total: membership + pt, groups: Object.fromEntries(['헬스', '월구독', 'GX', '기타', '러닝크루', 'PT'].map((g) => [g, sum((p) => p.group === g)])),
      payCount: ps.length, newMembers: newM, renewMembers: renewM, ended: endedMembers.length, renewed, renewRate: endedMembers.length ? Math.round(renewed / endedMembers.length * 100) : null,
      visits: at.length, visitors: new Set(at.map((x) => x.member_id)).size, perDay: Math.round(at.length / days * 10) / 10, peakHour: at.length ? hours.indexOf(Math.max(...hours)) : null,
      tasksDone: tk.length, byStaff, inquiries: (inq.data || []).filter((x) => inR(kstDate(x.inquired_at), a, b)).length, subNew, subCancel, daily };
  };
  // 아직 진행 중인 기간은 지난 기간도 같은 날짜 수만큼만 비교한다 (예: 1~19일 vs 1~19일)
  const lastPay = pays.reduce((a, p) => (p.day > a ? p.day : a), '');
  const dataEnd = [P.to, today, lastPay || today].sort()[0];
  const n = Math.max(1, Math.round((Date.parse(dataEnd) - Date.parse(P.from)) / DAY) + 1);
  const prevEnd = [P.prevTo, new Date(Date.parse(P.prevFrom) + (n - 1) * DAY).toISOString().slice(0, 10)].sort()[0];
  const partial = dataEnd < P.to;
  const cur = side(P.from, partial ? dataEnd : P.to), prev = side(P.prevFrom, partial ? prevEnd : P.prevTo);
  const isMonth = P.kind === 'month' || P.kind === 'lastmonth';
  const elapsed = P.to > today ? Math.round((Date.parse(today) - Date.parse(P.from)) / DAY) + 1 : cur.days;
  const goal = isMonth ? finance.target : Math.round(finance.target * 7 / 30);
  // ── 시안 보고서용 ──
  // 깔때기: 유입(문의) → 체험(체험권 결제) → 정규 등록(신규 결제) → 재등록
  const inP = (d) => d >= P.from && d <= P.to;
  const trialM = new Set(), newPay = new Set(), regDay = {};
  const passById = Object.fromEntries(passes.map((x) => [x.id, x]));
  pays.filter((p) => inP(p.day)).forEach((p) => {
    const nm = (passById[p.pass_id] || {}).product_name || '';
    if (/체험|^PT ?3회$/.test(nm)) trialM.add(p.member_id);
    else if (p.kind === '신규') { newPay.add(p.member_id); if (!regDay[p.member_id] || p.day < regDay[p.member_id]) regDay[p.member_id] = p.day; }
  });
  // 정규 등록 = 처음 오신 분 (PT만 사도 포함). 브로제이가 '신규'로 찍었어도 이 기간 전에 이용권이 있던 분은 '복귀'로 따로 센다
  const cand = [...newPay];
  const chunks = []; for (let i = 0; i < cand.length; i += 150) chunks.push(cand.slice(i, i + 150));
  const [priorRes, peopleRes, allInq] = await Promise.all([
    Promise.all(chunks.map((c) => supabase.from('crm_passes').select('member_id').in('member_id', c).lt('registered_on', P.from).neq('status', '무효'))),
    Promise.all(chunks.map((c) => supabase.from('crm_members').select('id,name,phone').in('id', c))),
    selectAll(() => supabase.from('crm_inquiries').select('member_id,name,phone,inquired_at').or(INQ_OK)),
  ]);
  const prior = new Set(), person = {};
  priorRes.forEach(({ data, error }) => { if (error) throw error; data.forEach((x) => prior.add(x.member_id)); });
  peopleRes.forEach(({ data, error }) => { if (error) throw error; data.forEach((x) => { person[x.id] = x; }); });
  const regIds = cand.filter((m) => !prior.has(m)), returned = cand.length - regIds.length;
  const regM = new Set(regIds);
  const bare = (v) => String(v || '').replace(/\(.*?\)|\s/g, '');
  const origin = { thisPeriod: 0, earlier: 0, none: 0 }, lag = [];
  regIds.forEach((mid) => {
    const m = person[mid] || {}, rd = regDay[mid], until = new Date(Date.parse(rd) + DAY).toISOString().slice(0, 10), since = new Date(Date.parse(rd) - 180 * DAY).toISOString().slice(0, 10);
    // 연락처·회원 연결이 먼저, 없으면 같은 이름 (반년 안 문의만)
    let qs = allInq.filter((q) => (q.member_id === mid || (m.phone && q.phone === m.phone)) && kstDate(q.inquired_at) <= until);
    if (!qs.length && m.name) qs = allInq.filter((q) => bare(q.name) === bare(m.name) && kstDate(q.inquired_at) <= until && kstDate(q.inquired_at) >= since);
    const last = qs.map((q) => kstDate(q.inquired_at)).sort().pop();
    if (last && last >= P.from) origin.thisPeriod++;
    else if (last) { origin.earlier++; lag.push(daysBetween(last, rd)); }
    else origin.none++;
  });
  const funnel = { inquiries: inqAll.data.length, trial: trialM.size, regular: regM.size, regularFromTrial: regIds.filter((m) => trialM.has(m)).length, renewed: cur.renewed, ended: cur.ended,
    origin, returned, earlierLag: lag.length ? Math.round(lag.reduce((a, b) => a + b, 0) / lag.length) : null };
  // 유입 경로별 문의 수 · 등록 비율
  const src = {};
  inqAll.data.forEach((q) => { const k = q.source || '기록 없음'; const o = (src[k] = src[k] || { source: k, count: 0, joined: 0 }); o.count++; if (q.result === '등록' || q.member_id) o.joined++; });
  // 왜 등록 안 했나 (문의 미등록 사유)
  const noReg = {};
  inqAll.data.forEach((q) => { let r = ''; try { r = JSON.parse(q.summary || '{}').reason || ''; } catch (e) { r = ''; } if (r) noReg[r] = (noReg[r] || 0) + 1; });
  // 왜 그만뒀나 (월구독 해지 사유 → 묶음)
  const CH = [['바빠짐·시간', /바빠|바쁘|일이|일 |회사|스케줄|공부|학교|수능|시간|자주못/], ['이사·지역 이동', /이사|지역|이동|멀어|파주|부산|연신내|캐나다|선교|파견|출장|근처/], ['부상·건강', /부상|통증|허리|손목|염증|임신|건강/],
    ['다른 곳으로', /타 ?센터|타 ?시설|아파트|옐로우|타 ?운동|혼자|직장근처|다른/], ['기간권 전환', /기간권/], ['군 입대·훈련', /군|훈련소|입대/], ['잠시 쉼·복귀 예정', /복귀|다시|휴식|쉬고|월에|월 말|월쯤|후 봐야|시작할/], ['개인 사정', /개인|사정|불화|케어|같이해지/]];
  const churn = {};
  (subs.data || []).filter((x) => x.status === 'cancelled' && x.cancelled_at && kstDate(x.cancelled_at) >= P.from && kstDate(x.cancelled_at) <= P.to && x.churn_reason && !/테스트|복구|수업때/.test(x.churn_reason)).forEach((x) => {
    const hit = CH.find(([, re]) => re.test(x.churn_reason)); const k = hit ? hit[0] : '기타'; churn[k] = (churn[k] || 0) + 1;
  });
  // 최근 6개월 매출(결제 기록) · 손익표 매출
  const m6 = []; for (let i = 5; i >= 0; i--) { const d = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1 - i, 1)); m6.push(d.toISOString().slice(0, 7)); }
  const pays6 = await paymentsWithGroup(kstStart(`${m6[0]}-01`), passById);
  const rev6 = m6.map((ym) => ({ ym, total: pays6.filter((p) => p.day.slice(0, 7) === ym).reduce((a, p) => a + p.amount, 0), pnl: (pnl.data.find((r) => r.ym === ym) || {}).revenue || null }));
  // 요일·시간대 평균 출석
  const heat = Array.from({ length: 7 }, () => Array(6).fill(0)); const dayCount = Array(7).fill(0); const seenDays = new Set();
  uniqDays(att).filter((x) => inP(kstDate(x.checked_at))).forEach((x) => { const d = kstDate(x.checked_at); const w = (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7; const h = kstHour(x.checked_at); const slot = h < 6 ? -1 : Math.min(5, Math.floor((h - 6) / 3)); if (slot >= 0) heat[w][slot]++; if (!seenDays.has(d)) { seenDays.add(d); dayCount[w]++; } });
  const heatAvg = heat.map((row, w) => row.map((v) => (dayCount[w] ? Math.round(v / dayCount[w]) : null)));
  const extra = { funnel, sources: Object.values(src).sort((a, b) => b.count - a.count), noReg: Object.entries(noReg).sort((a, b) => b[1] - a[1]), churn: Object.entries(churn).sort((a, b) => b[1] - a[1]), rev6, heat: heatAvg, heatDays: seenDays.size };
  return [200, { ...extra, period: { ...P, compareTo: partial ? dataEnd : P.to, prevCompareTo: partial ? prevEnd : P.prevTo, partial }, today, elapsed, goal, breakeven: isMonth ? finance.breakeven : Math.round(finance.breakeven * 7 / 30), cur, prev, lastPayDay: pays.reduce((a, p) => (p.day > a ? p.day : a), '') || null }];
}

// ---------- 비용·목표 ----------
async function financeGet() { return [200, { finance: await getFinance() }]; }
async function financeSave({ costs, profit, ptPay }) {
  if (!Array.isArray(costs) || costs.length > 30) return [400, { error: '비용 항목이 맞지 않아요' }];
  const clean = costs.map((c) => ({ name: String(c.name || '').trim().slice(0, 40), amount: Math.max(0, Math.round(Number(c.amount) || 0)), note: c.note ? String(c.note).slice(0, 80) : '' })).filter((c) => c.name);
  const p = Math.max(0, Math.round(Number(profit) || 0));
  const pt = ptPay == null || ptPay === '' ? null : Math.max(0, Math.round(Number(ptPay) || 0));
  const { error } = await supabase.from('crm_settings').upsert({ key: 'finance', value: { costs: clean, profit: p, ptPay: pt }, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
  return financeGet();
}

// ---------- 매출 (올해) ----------
async function salesYear({ year }) {
  const y = /^\d{4}$/.test(String(year)) ? String(year) : todayKST().slice(0, 4);
  const [pays, pnl, finance] = await Promise.all([
    paymentsWithGroup(new Date(Date.parse(`${y}-01-01T00:00:00+09:00`)).toISOString()),
    supabase.from('crm_pnl_monthly').select('*').gte('ym', `${y}-01`).lte('ym', `${y}-12`).order('ym'),
    getFinance(),
  ]);
  if (pnl.error) throw pnl.error;
  const months = {};
  for (let i = 1; i <= 12; i++) months[`${y}-${String(i).padStart(2, '0')}`] = { 헬스: 0, 월구독: 0, GX: 0, 기타: 0, 러닝크루: 0, PT: 0, count: 0 };
  pays.forEach((p) => { const k = p.day.slice(0, 7); if (months[k]) { months[k][p.group] += p.amount; months[k].count++; } });
  const P = Object.fromEntries(pnl.data.map((r) => [r.ym, r]));
  return [200, { year: y, target: finance.target, breakeven: finance.breakeven, months: Object.entries(months).map(([ym, g]) => {
    const r = P[ym];
    const cost_floor = r ? r.space + r.gx + r.ops_staff + r.marketing + r.other_fixed + r.dep + r.tax_reserve : null;
    return { ym, ...g, membership: MEMBERSHIP.reduce((a, k) => a + g[k], 0), pnl: r ? { revenue: r.revenue, net: r.net, pt_pay: r.pt_pay, floor: cost_floor, one_off: r.one_off } : null };
  }) }];
}

// ---------- 회원 목록·검색 ----------
const SORTS = ['reg', 'name', 'status', 'pass', 'left', 'visits', 'last'];
const DB_SORT = { reg: 'first_started_on', name: 'name', left: 'ends_on', last: 'last_attended_on' };
// 회원 목록 표에 보일 이용권 이름·처음 등록일·이번 달 출석 횟수를 붙인다
async function withListExtras(rows, today, pre) {
  if (pre) return listExtras(rows, today, [pre.passes || []], [pre.att || []], [pre.pt_pays || []]);
  const ids = rows.map((m) => m.id);
  const monthStart = new Date(Date.parse(`${today.slice(0, 7)}-01T00:00:00+09:00`)).toISOString();
  const chunks = []; for (let i = 0; i < ids.length; i += 150) chunks.push(ids.slice(i, i + 150));
  const [ps0, at, ptPays] = await Promise.all([
    // 이용권 한 번에: PT는 만료가 없다(만료일 = 환불 기한, 남은 횟수는 계속 사용) → PT 이력이 있으면 +PT. 회원권 이름은 살아 있는 것만.
    // 처음 등록한 날 = 문의에서 회원으로 전환된 날 (나중에 PT를 사도 안 바뀜, 환불한 것도 센다)
    Promise.all(chunks.map((c) => selectAll(() => supabase.from('crm_passes').select('member_id,product_name,category,ends_on,registered_on,status').in('member_id', c).neq('status', '무효')))),
    Promise.all(chunks.map((c) => selectAll(() => supabase.from('crm_attendance').select('member_id,checked_at').in('member_id', c).gte('checked_at', monthStart)))),
    // 이용권 없이 매출장에만 있는 PT 결제도 PT 이력으로 본다
    Promise.all(chunks.map((c) => selectAll(() => supabase.from('crm_payments').select('member_id,item').in('member_id', c).like('item', 'PT%')))),
  ]);
  return listExtras(rows, today, ps0, at, ptPays);
}
function listExtras(rows, today, ps0, at, ptPays) {
  const firsts = ps0, ps = ps0.map((d) => d.filter((p) => p.status !== '환불'));
  const passName = {}, ptName = {}, ptLive = {}, visits = {}, regOn = {};
  firsts.forEach((d) => d.forEach((p) => { if (p.registered_on && p.registered_on <= today && (!regOn[p.member_id] || p.registered_on < regOn[p.member_id])) regOn[p.member_id] = p.registered_on; }));
  ps.forEach((d) => { d.forEach((p) => {
    const g = salesGroup(p.product_name, p.category);
    if (g === 'PT') { if (ACTIVE_ST.includes(p.status)) ptLive[p.member_id] = true; if (!ptName[p.member_id] || ACTIVE_ST.includes(p.status)) ptName[p.member_id] = p.product_name; return; }
    if (!ACTIVE_ST.includes(p.status)) return;
    if (!passName[p.member_id] || String(p.ends_on) > String(passName[p.member_id].ends_on)) passName[p.member_id] = p;
  }); });
  at.forEach((d) => uniqDays(d).forEach((a) => { visits[a.member_id] = (visits[a.member_id] || 0) + 1; }));
  ptPays.forEach((d) => d.forEach((p) => { if (!ptName[p.member_id]) ptName[p.member_id] = 'PT'; }));
  const backOn = backOnMap(ps0, today);
  const subName = (m) => (m.sub_plan && (m.sub === '구독 중' || m.sub === '쉬어가기' || (m.sub_end && m.sub_end >= today)) ? `${m.sub_plan} 구독권` : null);
  return rows.map((m) => ({ ...m, pass_name: subName(m) || (passName[m.id] ? passName[m.id].product_name : null), pt_name: ptName[m.id] || (hasPtTag(m) ? 'PT' : null), pt_live: !!ptLive[m.id], month_visits: visits[m.id] || 0, registered_on: [regOn[m.id], m.first_started_on].filter(Boolean).sort()[0] || null, back_on: null })).map((m) => withBack(m, backOn[m.id], today));
}
// 회원 목록의 이용권 묶음: 구독 → GX(VIP·줌바·스피닝·요가 포함) → PT 포함 → 헬스(일반)
const SEGS = ['헬스', 'GX', 'PT', '구독'];
const GX_RE = /GX|V\.?I\.?P|줌바|스피닝|요가|필라|올엑|올액/i, PT_RE = /PT|피티/i;
function segOf(m, k) {
  const n = String(m.pass_name || m.usage_tag || ''), sub = m.sub === '구독 중' || m.sub === '쉬어가기' || /구독/.test(n);
  if (k === '구독') return sub;
  if (k === 'GX') return !sub && GX_RE.test(n);
  if (k === 'PT') return !!m.pt_name || PT_RE.test(n); // PT를 한 번이라도 한 회원 (목록의 '+PT'와 같은 기준)
  if (k === '헬스') return !sub && !GX_RE.test(n) && !(PT_RE.test(n) && !/헬스/.test(n));
  return true;
}
async function members({ q = '', stage = '', seg = '', limit = 60, offset = 0, sort = '', dir = '' }) {
  const today = todayKST();
  const term = String(q).trim().slice(0, 30);
  // 기본: 유효 회원은 최근 등록한 순, 만료·이탈은 최근 만료 순
  const key = SORTS.includes(sort) ? sort : stage === '만료·이탈' ? 'left' : 'reg';
  const asc = dir === 'asc' ? true : dir === 'desc' ? false : key === 'name' || (key === 'left' && stage !== '만료·이탈');
  let query = supabase.from('crm_members').select(MEMBER_COLS, { count: 'exact' });
  if (term) {
    const digits = term.replace(/\D/g, '');
    query = digits.length >= 3 && digits.length === term.length
      ? query.ilike('phone', `%${digits.slice(-4)}%`)
      : query.ilike('name', `%${term.replace(/[%_,()]/g, '')}%`);
  } else if (stage === '만료·이탈') {
    query = query.eq('stage', '만료·이탈');
  } else {
    query = query.neq('stage', '만료·이탈');
  }
  query = query.order(DB_SORT[key] || 'ends_on', { ascending: key === 'last' ? !asc : asc, nullsFirst: false });
  // 단계는 오늘 기준으로 다시 계산하므로 유효 회원은 전부 받아서 거르고 정렬한다 (최대 수백 명)
  const big = !term && stage !== '만료·이탈';
  let rows, counts = null, count = null, segCounts = null;
  if (big) {
    // 유효 회원 전체(+이용권·출석)는 1분 동안 기억해 두고, 단계 칩·정렬을 바꿀 때는 다시 안 읽는다
    const base = await memo('members_big', 60000, async () => {
      // 유효 회원 + 그 회원들의 이용권·이번 달 출석·PT 결제를 DB 한 번 왕복으로 받는다 (전에는 스무 번 넘게 왕복)
      const [bd, subs0] = await Promise.all([
        supabase.rpc('crm_member_list_bundle', { p_month_start: new Date(Date.parse(`${today.slice(0, 7)}-01T00:00:00+09:00`)).toISOString(), p_order: DB_SORT[key] || 'ends_on', p_asc: key === 'last' ? !asc : asc }),
        subsMap(),
      ]);
      if (!bd.error && bd.data && Array.isArray(bd.data.members)) {
        const b = bd.data, livePs = {};
        (b.passes || []).forEach((p) => { if (ACTIVE_ST.includes(p.status)) (livePs[p.member_id] = livePs[p.member_id] || []).push(p); });
        const tset = new Set(Object.entries(livePs).filter(([, l]) => l.every((p) => /체험|^PT ?3회$/.test(p.product_name || ''))).map(([k]) => k));
        const all = markTrial(b.members.map((m) => decorate(m, today, subs0)), tset);
        const live = all.filter((m) => m.stage !== '만료·이탈');
        return { all, live: await withListExtras(live, today, b), expired: (b.expired || 0) + (all.length - live.length) };
      }
      if (bd.error) console.error('crm_member_list_bundle', bd.error.message); // 기능이 없거나 실패하면 예전 방식으로
      const [{ data, error }, subs, expiredDb, trialSet] = await Promise.all([
        query.range(0, 1999), subsMap(),
        supabase.from('crm_members').select('id', { count: 'exact', head: true }).eq('stage', '만료·이탈'),
        trialOnlySet(),
      ]);
      if (error) throw error;
      const all = markTrial(data.map((m) => decorate(m, today, subs)), trialSet);
      const live = all.filter((m) => m.stage !== '만료·이탈');
      return { all, live: await withListExtras(live, today), expired: (expiredDb.count || 0) + (all.length - live.length) };
    });
    const live = base.live;
    const isSub = (m) => m.sub === '구독 중' || m.sub === '쉬어가기';
    counts = { '': live.length, '월구독': live.filter(isSub).length, '홀딩': live.filter((m) => m.holding).length, '만료·이탈': base.expired };
    ['체험', '신규', '정착', '미출석', '만료 예정'].forEach((k) => { counts[k] = live.filter((m) => m.stage === k).length; });
    if (stage === '월구독') rows = live.filter(isSub);
    else if (stage === '홀딩') rows = live.filter((m) => m.holding);
    else if (stage === '유지') rows = live.filter((m) => m.stage === '정착' || m.stage === '미출석'); // 숫자 > 고객 흐름의 '유지' 칸과 같은 사람들
    else if (stage) rows = live.filter((m) => m.stage === stage);
    else rows = live;
    // 이용권 종류 묶음 (단계와 같이 걸 수 있다): 헬스 · GX · PT 포함 · 구독
    segCounts = { '': rows.length }; SEGS.forEach((k) => { segCounts[k] = rows.filter((m) => segOf(m, k)).length; });
    if (SEGS.includes(seg)) rows = rows.filter((m) => segOf(m, seg));
  } else {
    const [r, subs, trialSet] = await Promise.all([query.range(offset, offset + Math.min(limit, 100) - 1), subsMap(), trialOnlySet()]);
    if (r.error) throw r.error;
    count = r.count;
    rows = await withListExtras(markTrial(r.data.map((m) => decorate(m, today, subs)), trialSet), today);
  }
  let out = rows.slice();
  const STAGE_ORDER = ['체험', '신규', '정착', '미출석', '만료 예정', '만료·이탈'];
  const val = (m) => key === 'reg' ? (m.back_on || m.registered_on) : key === 'name' ? m.name : key === 'status' ? (m.holding ? 9 : STAGE_ORDER.indexOf(m.stage)) : key === 'pass' ? (m.pass_name || m.usage_tag || '') : key === 'left' ? (m.sub === '구독 중' || m.sub === '쉬어가기' ? 9999 : m.days_left) : key === 'visits' ? m.month_visits : m.days_absent;
  out.sort((a, b) => {
    const x = val(a), y = val(b);
    if (x == null || x === '') return y == null || y === '' ? 0 : 1;
    if (y == null || y === '') return -1;
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'ko');
    return asc ? c : -c;
  });
  if (big) out = out.slice(offset, offset + Math.min(limit, 100));
  // 목록 사진: 이번에 보내는 회원들만 서명 주소를 받는다 (주소는 40분 기억). 실패해도 목록은 그대로
  try {
    if (out.length) {
      const { data: ph } = await supabase.from('crm_members').select('id,photo_path').in('id', out.map((m) => m.id)).not('photo_path', 'is', null);
      if (ph && ph.length) {
        const urls = await photoUrls(ph.map((r) => r.photo_path)), pm = {};
        ph.forEach((r) => { if (urls[r.photo_path]) pm[r.id] = urls[r.photo_path]; });
        out = out.map((m) => (pm[m.id] ? { ...m, photo_url: pm[m.id] } : m));
      }
    }
  } catch (e) { console.error('members photos', e.message); }
  return [200, { members: out, total: big ? rows.length : count, counts, segCounts, sort: key, dir: asc ? 'asc' : 'desc' }];
}

// ---------- 회원 상세 ----------
// 회원 한 명 출석부: 한 달 치 입실 기록 + 전체 횟수·첫 기록. 달을 안 정하면 마지막으로 온 달
async function memberAttendance({ id, month }) {
  if (!id) return [400, { error: '필수 정보 누락' }];
  const [lastQ, firstQ, cnt] = await Promise.all([
    supabase.from('crm_attendance').select('checked_at').eq('member_id', id).order('checked_at', { ascending: false }).limit(1),
    supabase.from('crm_attendance').select('checked_at').eq('member_id', id).order('checked_at', { ascending: true }).limit(1),
    supabase.from('crm_attendance').select('member_id', { count: 'exact', head: true }).eq('member_id', id),
  ]);
  if (lastQ.error || firstQ.error || cnt.error) throw lastQ.error || firstQ.error || cnt.error;
  const last = lastQ.data[0] ? kstDate(lastQ.data[0].checked_at) : null, first = firstQ.data[0] ? kstDate(firstQ.data[0].checked_at) : null;
  const ym = /^\d{4}-\d{2}$/.test(String(month || '')) ? month : (last || todayKST()).slice(0, 7);
  const [y, m] = ym.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1) - 9 * 3600e3).toISOString(), to = new Date(Date.UTC(y, m, 1) - 9 * 3600e3).toISOString();
  // 최근 6개월(이번 달 포함) 월별 출석 일수: 하루에 여러 번 찍어도 하루로 센다
  const t0 = todayKST(), [ty, tm] = t0.split('-').map(Number);
  const six = new Date(Date.UTC(ty, tm - 6, 1) - 9 * 3600e3).toISOString();
  const [{ data, error }, six6] = await Promise.all([
    supabase.from('crm_attendance').select('id,checked_at,via').eq('member_id', id).gte('checked_at', from).lt('checked_at', to).order('checked_at', { ascending: false }),
    supabase.from('crm_attendance').select('checked_at').eq('member_id', id).gte('checked_at', six),
  ]);
  if (error || six6.error) throw error || six6.error;
  const byM = {}; [...new Set(six6.data.map((r) => kstDate(r.checked_at)))].forEach((d) => { byM[d.slice(0, 7)] = (byM[d.slice(0, 7)] || 0) + 1; });
  const months = []; for (let i = 5; i >= 0; i--) { const d = new Date(Date.UTC(ty, tm - 1 - i, 1)); const k = d.toISOString().slice(0, 7); months.push({ ym: k, n: byM[k] || 0 }); }
  return [200, { month: ym, rows: data.map((r) => ({ id: r.id, at: r.checked_at, via: r.via || null })), total: cnt.count || 0, first, last, months }];
}
// ---------- 홀딩 · 기간 연장 (원자는 그대로: '이용권'의 끝나는 날을 미루는 일) ----------
// 홀딩 = 쉬는 날수만큼 이용권 끝나는 날을 뒤로 민다. 일찍 풀면 안 쓴 날수만큼 다시 당긴다. PT는 만료가 없어서 대상이 아니다.
const HOLDABLE = (p) => ['사용 중', '예정', '홀딩'].includes(p.status) && p.ends_on && salesGroup(p.product_name, p.category) !== 'PT' && !isAddon(p) && p.category !== '월구독' && !/구독/.test(p.product_name || '');
const mdK = (d) => `${+d.slice(5, 7)}.${+d.slice(8)}`;
async function holdContext(member_id) {
  const today = todayKST();
  const [ps, lk] = await Promise.all([
    supabase.from('crm_passes').select('id,product_name,category,status,starts_on,ends_on').eq('member_id', member_id),
    supabase.from('crm_locker_assignments').select('id,locker_no,status,starts_on,ends_on,billing').eq('member_id', member_id).eq('billing', '기간 결제').in('status', ['사용 중', '홀딩']),
  ]);
  if (ps.error || lk.error) throw ps.error || lk.error;
  const passes = ps.data.filter(HOLDABLE), ids = passes.map((p) => p.id);
  const hs = ids.length ? await supabase.from('crm_holds').select('id,pass_id,starts_on,ends_on,reason,staff_name').in('pass_id', ids) : { data: [] };
  if (hs.error) throw hs.error;
  const open = (hs.data || []).filter((h) => !h.ends_on || h.ends_on >= today); // 지금 쉬는 중이거나 앞으로 쉴 예정
  return { today, passes, lockers: lk.data || [], open };
}
// 바로 뒤에 붙은 다음 이용권(앞 이용권 끝난 다음 날 시작 · 아직 시작 전)을 같은 날수만큼 같이 옮긴다.
// moves: [{ id, oldEnd, delta }] — 끝나는 날이 바뀐 이용권들. 줄줄이 붙어 있으면 계속 따라 옮긴다
async function chainShift(C, moves) {
  const done = new Set(moves.map((x) => x.id)), notes = [];
  let q = moves.filter((x) => x.oldEnd && x.delta);
  while (q.length) {
    const next = [];
    for (const mv of q) {
      const s0 = addDaysYMD(mv.oldEnd, 1);
      for (const p of C.passes) {
        if (done.has(p.id) || p.status !== '예정' || !p.starts_on || p.starts_on !== s0 || p.starts_on <= C.today) continue;
        done.add(p.id);
        const ns = addDaysYMD(p.starts_on, mv.delta), ne = addDaysYMD(p.ends_on, mv.delta);
        const u = await supabase.from('crm_passes').update({ starts_on: ns, ends_on: ne }).eq('id', p.id); if (u.error) throw u.error;
        notes.push(`${p.product_name} ${mdK(p.starts_on)} → ${mdK(ns)} 시작`);
        next.push({ id: p.id, oldEnd: p.ends_on, delta: mv.delta });
        p.starts_on = ns; p.ends_on = ne;
      }
    }
    q = next;
  }
  return notes.length ? ` · 다음 이용권도 같이: ${notes.join(', ')}` : '';
}
async function holdStart({ member_id, starts_on, days, reason, locker, staff }) {
  if (!member_id) return [400, { error: '필수 정보 누락' }];
  const n = Math.round(Number(days));
  if (!(n >= 1 && n <= 180)) return [400, { error: '홀딩 기간은 1일부터 180일까지예요' }];
  const C = await holdContext(member_id), today = C.today, s0 = starts_on || today;
  if (!isDate(s0) || s0 < addDaysYMD(today, -7) || s0 > addDaysYMD(today, 60)) return [400, { error: '시작일은 지난 7일부터 앞으로 60일 사이에서 골라주세요' }];
  if (!C.passes.length) return [400, { error: '홀딩할 기간 이용권이 없어요 (월구독은 홈페이지에서 쉬어가기, PT는 만료가 없어요)' }];
  if (C.open.length) return [400, { error: '이미 홀딩이 잡혀 있어요. 먼저 풀고 다시 잡아주세요' }];
  const e0 = addDaysYMD(s0, n - 1), started = s0 <= today, who = staff ? String(staff).slice(0, 20) : null, why = reason ? String(reason).trim().slice(0, 100) : null;
  const held = C.passes.filter((p) => !(p.status === '예정' && p.starts_on && p.starts_on > e0)); // 홀딩이 끝난 뒤에 시작하는 이용권은 홀딩할 게 없다
  const moves = [];
  for (const p of held) {
    moves.push({ id: p.id, oldEnd: p.ends_on, delta: n });
    const ins = await supabase.from('crm_holds').insert({ pass_id: p.id, starts_on: s0, ends_on: e0, reason: why, staff_name: who });
    if (ins.error) throw ins.error;
    const up = await supabase.from('crm_passes').update({ ends_on: addDaysYMD(p.ends_on, n), ...(started && p.status === '사용 중' ? { status: '홀딩' } : {}) }).eq('id', p.id);
    if (up.error) throw up.error;
  }
  const chainNote = await chainShift(C, moves);
  const withLocker = !!locker && C.lockers.length > 0;
  if (withLocker) for (const l of C.lockers) { const up = await supabase.from('crm_locker_assignments').update({ ends_on: l.ends_on ? addDaysYMD(l.ends_on, n) : l.ends_on, ...(started ? { status: '홀딩' } : {}) }).eq('id', l.id); if (up.error) throw up.error; }
  if (started) { const up = await supabase.from('crm_members').update({ holding: true }).eq('id', member_id); if (up.error) throw up.error; }
  await syncMemberEnd(member_id);
  await supabase.from('crm_events').insert({ member_id, kind: '홀딩', body: `${mdK(s0)} ~ ${mdK(e0)} (${n}일)${why ? ` · ${why}` : ''}${withLocker ? ' · 락커도 같이' : ''} · 이용권 ${held.length}개를 ${n}일 뒤로${chainNote}`, staff_name: who });
  clearCache();
  return member({ id: member_id });
}
// 홀딩 풀기: 오늘부터 다시 이용. 안 쓴 날수만큼 끝나는 날을 다시 당긴다 (아직 시작 전이면 전부 취소)
async function holdEnd({ member_id, staff, auto }) {
  if (!member_id) return [400, { error: '필수 정보 누락' }];
  const C = await holdContext(member_id), today = C.today, who = staff ? String(staff).slice(0, 20) : null;
  const open = C.open.filter((h) => h.ends_on); // 끝나는 날이 없는 옛 홀딩은 날짜를 모르니 상태만 푼다
  if (!C.open.length && !C.passes.some((p) => p.status === '홀딩')) return [400, { error: '풀 홀딩이 없어요' }];
  let back = 0; const moves = [];
  for (const h of open) {
    const p = C.passes.find((x) => x.id === h.pass_id); if (!p) continue;
    const from = h.starts_on > today ? h.starts_on : today, unused = Math.max(0, daysBetween(from, h.ends_on) + 1); back = Math.max(back, unused);
    if (unused) moves.push({ id: p.id, oldEnd: p.ends_on, delta: -unused });
    if (h.starts_on >= today) { const d = await supabase.from('crm_holds').delete().eq('id', h.id); if (d.error) throw d.error; }
    else { const u = await supabase.from('crm_holds').update({ ends_on: addDaysYMD(today, -1) }).eq('id', h.id); if (u.error) throw u.error; }
    p.ends_on = addDaysYMD(p.ends_on, -unused);
  }
  for (const p of C.passes) { const u = await supabase.from('crm_passes').update({ ends_on: p.ends_on, ...(p.status === '홀딩' ? { status: p.starts_on && p.starts_on > today ? '예정' : '사용 중' } : {}) }).eq('id', p.id); if (u.error) throw u.error; }
  for (const l of C.lockers.filter((x) => x.status === '홀딩')) { const u = await supabase.from('crm_locker_assignments').update({ status: '사용 중', ends_on: l.ends_on && back ? addDaysYMD(l.ends_on, -back) : l.ends_on }).eq('id', l.id); if (u.error) throw u.error; }
  const um = await supabase.from('crm_members').update({ holding: false }).eq('id', member_id); if (um.error) throw um.error;
  const chainNote = await chainShift(C, moves);
  await syncMemberEnd(member_id, { allowEarlier: true });
  await supabase.from('crm_events').insert({ member_id, kind: '홀딩', body: `${auto ? '입실해서 자동으로 ' : ''}홀딩 풀기${back ? ` · 안 쓴 ${back}일은 끝나는 날에서 다시 당겼어요` : ''}${chainNote}`, staff_name: who });
  clearCache();
  return member({ id: member_id });
}
// 홀딩 고치기: 시작일·끝나는 날·사유를 바꾼다. 늘어나거나 줄어든 날수만큼 이용권(·락커) 끝나는 날도 같이 옮긴다
async function holdEdit({ member_id, starts_on, ends_on, reason, locker, staff }) {
  if (!member_id) return [400, { error: '필수 정보 누락' }];
  const C = await holdContext(member_id), today = C.today, who = staff ? String(staff).slice(0, 20) : null;
  const open = C.open.filter((h) => h.ends_on);
  if (!open.length) return [400, { error: '고칠 홀딩이 없어요' }];
  const h0 = open.slice().sort((a, b) => a.starts_on.localeCompare(b.starts_on))[0];
  const s1 = starts_on || h0.starts_on, e1 = ends_on || h0.ends_on;
  if (!isDate(s1) || !isDate(e1)) return [400, { error: '날짜를 다시 확인해주세요' }];
  if (e1 < s1) return [400, { error: '끝나는 날이 시작일보다 빨라요' }];
  if (e1 < today) return [400, { error: '끝나는 날이 지났어요. 끝내려면 홀딩 풀기를 써주세요' }];
  if (s1 < addDaysYMD(today, -90) || s1 > addDaysYMD(today, 60)) return [400, { error: '시작일은 지난 90일부터 앞으로 60일 사이에서 골라주세요' }];
  const len0 = daysBetween(h0.starts_on, h0.ends_on) + 1, len1 = daysBetween(s1, e1) + 1, delta = len1 - len0;
  if (len1 > 180) return [400, { error: '홀딩은 한 번에 180일까지예요' }];
  const why = reason === undefined ? undefined : (String(reason || '').trim().slice(0, 100) || null);
  if (s1 === h0.starts_on && e1 === h0.ends_on && (why === undefined || why === (h0.reason || null))) return [400, { error: '바뀐 게 없어요' }];
  const started = s1 <= today, moves = [];
  for (const h of open) {
    const u = await supabase.from('crm_holds').update({ starts_on: s1, ends_on: e1, ...(why !== undefined ? { reason: why } : {}) }).eq('id', h.id); if (u.error) throw u.error;
    const p = C.passes.find((x) => x.id === h.pass_id); if (!p) continue;
    const st = started ? (p.status === '사용 중' ? '홀딩' : p.status) : (p.status === '홀딩' ? (p.starts_on && p.starts_on > today ? '예정' : '사용 중') : p.status);
    const up = await supabase.from('crm_passes').update({ ...(p.ends_on && delta ? { ends_on: addDaysYMD(p.ends_on, delta) } : {}), status: st }).eq('id', p.id); if (up.error) throw up.error;
    if (p.ends_on && delta) moves.push({ id: p.id, oldEnd: p.ends_on, delta });
  }
  const chainNote = await chainShift(C, moves);
  const lks = locker ? C.lockers.filter((l) => l.ends_on) : C.lockers.filter((l) => l.status === '홀딩' && l.ends_on);
  for (const l of lks) { const u = await supabase.from('crm_locker_assignments').update({ ...(delta ? { ends_on: addDaysYMD(l.ends_on, delta) } : {}), status: started ? '홀딩' : '사용 중' }).eq('id', l.id); if (u.error) throw u.error; }
  const um = await supabase.from('crm_members').update({ holding: started }).eq('id', member_id); if (um.error) throw um.error;
  await syncMemberEnd(member_id, { allowEarlier: true });
  await supabase.from('crm_events').insert({ member_id, kind: '홀딩', body: `홀딩 수정 · ${mdK(h0.starts_on)} ~ ${mdK(h0.ends_on)} (${len0}일) → ${mdK(s1)} ~ ${mdK(e1)} (${len1}일)${delta ? ` · 끝나는 날 ${delta > 0 ? '+' : ''}${delta}일` : ''}${why !== undefined && why !== (h0.reason || null) ? ` · 사유: ${why || '없음'}` : ''}${chainNote}`, staff_name: who });
  clearCache();
  return member({ id: member_id });
}
// 홀딩 늘리기: 지금 잡힌 홀딩의 끝나는 날을 n일 미루고, 이용권(·락커) 끝나는 날도 같이 n일 미룬다
async function holdAdd({ member_id, days, reason, locker, staff }) {
  if (!member_id) return [400, { error: '필수 정보 누락' }];
  const n = Math.round(Number(days));
  if (!(n >= 1 && n <= 180)) return [400, { error: '늘릴 날은 1일부터 180일까지예요' }];
  const C = await holdContext(member_id), who = staff ? String(staff).slice(0, 20) : null, why = reason ? String(reason).trim().slice(0, 100) : null;
  const open = C.open.filter((h) => h.ends_on);
  if (!open.length) return [400, { error: '늘릴 홀딩이 없어요. 홀딩을 새로 잡아주세요' }];
  const h0 = open.slice().sort((a, b) => a.starts_on.localeCompare(b.starts_on))[0], to = addDaysYMD(h0.ends_on, n);
  if (daysBetween(h0.starts_on, to) + 1 > 180) return [400, { error: `홀딩은 한 번에 180일까지예요 (지금 ${daysBetween(h0.starts_on, h0.ends_on) + 1}일)` }];
  const moves = [];
  for (const h of open) {
    const u = await supabase.from('crm_holds').update({ ends_on: addDaysYMD(h.ends_on, n), ...(why ? { reason: [h.reason, why].filter(Boolean).join(' / ').slice(0, 100) } : {}) }).eq('id', h.id); if (u.error) throw u.error;
    const p = C.passes.find((x) => x.id === h.pass_id); if (!p || !p.ends_on) continue;
    const up = await supabase.from('crm_passes').update({ ends_on: addDaysYMD(p.ends_on, n) }).eq('id', p.id); if (up.error) throw up.error;
    moves.push({ id: p.id, oldEnd: p.ends_on, delta: n });
  }
  const chainNote = await chainShift(C, moves);
  const lks = locker ? C.lockers.filter((l) => l.ends_on) : [];
  for (const l of lks) { const u = await supabase.from('crm_locker_assignments').update({ ends_on: addDaysYMD(l.ends_on, n) }).eq('id', l.id); if (u.error) throw u.error; }
  await syncMemberEnd(member_id);
  await supabase.from('crm_events').insert({ member_id, kind: '홀딩', body: `홀딩 늘리기 · +${n}일 (${mdK(h0.ends_on)} → ${mdK(to)}까지)${why ? ` · ${why}` : ''}${lks.length ? ' · 락커도 같이' : ''}${chainNote}`, staff_name: who });
  clearCache();
  return member({ id: member_id });
}
async function passExtend({ pass_id, days, reason, locker, staff }) {
  const n = Math.round(Number(days));
  if (!pass_id || !(n >= 1 && n <= 365)) return [400, { error: '연장은 1일부터 365일까지예요' }];
  const cur = await supabase.from('crm_passes').select('id,member_id,product_name,category,status,ends_on').eq('id', pass_id).maybeSingle();
  if (cur.error) throw cur.error;
  const p = cur.data;
  if (!p || !HOLDABLE(p)) return [400, { error: '연장할 수 있는 기간 이용권이 아니에요' }];
  const to = addDaysYMD(p.ends_on, n), who = staff ? String(staff).slice(0, 20) : null, why = reason ? String(reason).trim().slice(0, 100) : null;
  const up = await supabase.from('crm_passes').update({ ends_on: to }).eq('id', p.id); if (up.error) throw up.error;
  const chainNote = await chainShift(await holdContext(p.member_id), [{ id: p.id, oldEnd: p.ends_on, delta: n }]);
  let lockNote = '';
  if (locker) { const C = await holdContext(p.member_id); for (const l of C.lockers.filter((x) => x.ends_on)) { const u = await supabase.from('crm_locker_assignments').update({ ends_on: addDaysYMD(l.ends_on, n) }).eq('id', l.id); if (u.error) throw u.error; lockNote = ' · 락커도 같이'; } }
  await syncMemberEnd(p.member_id);
  await supabase.from('crm_events').insert({ member_id: p.member_id, kind: '기간 연장', body: `${p.product_name} · +${n}일 (${mdK(p.ends_on)} → ${mdK(to)})${why ? ` · ${why}` : ''}${lockNote}${chainNote}`, staff_name: who });
  clearCache();
  return member({ id: p.member_id });
}

// ---------- 대표 숫자 보기 (비용·목표 매출·월별 손익) ----------
// 로그인 비밀번호는 직원도 같이 쓰므로, 대표만 아는 숫자 PIN(4~8자리)으로 화면 가림을 푼다.
// 가림은 화면에서만 하는 것(직원이 실수로 보지 않게)이고, 진짜로 막으려면 직원용 비밀번호를 따로 두어야 한다.
const OWNER_PIN_KEY = 'owner_pin';
const pinHash = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('base64url');
async function ownerPinRow() { const r = await supabase.from('crm_settings').select('value').eq('key', OWNER_PIN_KEY).maybeSingle(); if (r.error) throw r.error; return r.data && r.data.value; }
function pinMatch(pin, v) { if (!v || !v.salt || !v.hash) return false; const a = Buffer.from(pinHash(pin, v.salt)), b = Buffer.from(v.hash); return a.length === b.length && crypto.timingSafeEqual(a, b); }
// 대표·매니저는 각자 PIN. 처음 고를 때 정하고, 그 기기는 대표 숫자가 보이는 기기가 된다. (예전 대표 PIN 'owner_pin'은 대표 PIN으로 이어 쓴다)
const LEAD_PINS_KEY = 'lead_pins';
async function leadInfo(name) {
  const [st, lp] = await Promise.all([supabase.from('crm_staff').select('name,role').eq('active', true).eq('name', String(name || '')).maybeSingle(), supabase.from('crm_settings').select('value').eq('key', LEAD_PINS_KEY).maybeSingle()]);
  if (st.error || lp.error) throw st.error || lp.error;
  if (!st.data || !isLeadRole(st.data.role)) return null;
  const pins = (lp.data && lp.data.value) || {};
  let v = pins[st.data.name];
  if (!v && /대표/.test(st.data.role)) v = await ownerPinRow();
  return { name: st.data.name, role: st.data.role, v, pins };
}
async function leadPin({ name, pin, next }) {
  const L = await leadInfo(name);
  if (!L) return [400, { error: '대표·매니저만 PIN을 써요' }];
  const okPin = (x) => /^\d{4,8}$/.test(String(x || ''));
  if (next !== undefined) {
    if (!okPin(next)) return [400, { error: '숫자 4~8자리로 정해 주세요' }];
    if (L.v && !pinMatch(pin, L.v)) { await new Promise((r) => setTimeout(r, 800)); return [403, { error: '지금 PIN이 맞지 않아요' }]; }
    const salt = crypto.randomBytes(12).toString('base64url');
    const pins = { ...L.pins, [L.name]: { salt, hash: pinHash(next, salt), set_at: new Date().toISOString() } };
    const up = await supabase.from('crm_settings').upsert({ key: LEAD_PINS_KEY, value: pins, updated_at: new Date().toISOString() }, { onConflict: 'key' });
    if (up.error) throw up.error;
    return [200, { ok: true }];
  }
  if (!L.v) return [200, { ok: false, needs_setup: true }];
  if (pin === undefined || pin === '') return [200, { ok: false, needs_setup: false }];
  if (!pinMatch(pin, L.v)) { await new Promise((r) => setTimeout(r, 800)); return [403, { error: 'PIN이 맞지 않아요' }]; }
  return [200, { ok: true }];
}

// ---------- 환불 (원자: '결제' 한 줄(마이너스) + 이용권 상태 '환불') ----------
// 금액은 직원이 직접 적는다. 참고 금액만 계산해서 칸에 흐리게 보여 준다:
//   기간권 = 결제 − 쓴 일수 × (1개월 정가 ÷ 30) − 위약금 10% · 횟수권 = 결제 − 쓴 횟수 × 1회 정가 − 위약금 10%
// 월구독도 기록은 CRM에서 한다 (돈은 토스 상점관리자에서 결제 취소, 다음 결제는 홈페이지 관리자에서 해지). 기준: 결제 후 7일 이내 · 그 뒤 출석 없음 = 전액
const isSubPass = (p) => p.category === '월구독' || /구독/.test(p.product_name || '');
const REFUNDABLE = (p) => !['무효', '환불'].includes(p.status);
async function refundRef(p) {
  const [pays, prods] = await Promise.all([
    supabase.from('crm_payments').select('amount,kind').eq('pass_id', p.id),
    supabase.from('crm_products').select('name,category,months,sessions,list_price'),
  ]);
  if (pays.error || prods.error) throw pays.error || prods.error;
  const paid = (pays.data || []).filter((x) => x.kind !== '환불').reduce((a, x) => a + (x.amount || 0), 0) || p.price_paid || 0;
  const refunded = -(pays.data || []).filter((x) => x.kind === '환불').reduce((a, x) => a + (x.amount || 0), 0);
  const g = salesGroup(p.product_name, p.category), today = todayKST();
  if (isSubPass(p)) {
    const since = p.starts_on || today, days = daysBetween(since, today);
    const at = await supabase.from('crm_attendance').select('checked_at', { count: 'exact', head: true }).eq('member_id', p.member_id).gte('checked_at', kstStart(since));
    if (at.error) throw at.error;
    const visits = at.count || 0, ok = days <= 7 && visits === 0;
    return { sub: true, paid, refunded, counted: false, used: days + 1, visits, eligible: ok, unit: null, unit_label: null, penalty: 0, suggest: ok ? Math.max(0, paid - refunded) : null, max: Math.max(0, paid - refunded) };
  }
  const same = (prods.data || []).filter((x) => x.list_price > 0 && salesGroup(x.name, x.category) === g);
  const counted = p.total_count != null && p.total_count > 0;
  let used = null, unit = null, unitLabel = null;
  if (counted) {
    used = Math.max(0, p.total_count - (p.remaining_count || 0));
    const pk = same.filter((x) => x.sessions > 1 && !/체험/.test(x.name)).sort((a, b) => a.sessions - b.sessions)[0];
    if (pk) { unit = Math.round(pk.list_price / pk.sessions); unitLabel = `1회 ${pk.name} 기준`; }
  } else if (p.starts_on) {
    used = p.starts_on > today ? 0 : daysBetween(p.starts_on, p.ends_on && p.ends_on < today ? p.ends_on : today) + 1;
    const pk = same.filter((x) => x.months > 0).sort((a, b) => a.months - b.months)[0];
    if (pk) { unit = Math.round(pk.list_price / pk.months / 30); unitLabel = `하루 ${pk.name} ÷ ${pk.months * 30}일`; }
  }
  const penalty = Math.round(paid * 0.1);
  const suggest = unit != null && used != null ? Math.max(0, Math.floor((paid - refunded - used * unit - penalty) / 100) * 100) : null;
  return { paid, refunded, counted, used, unit, unit_label: unitLabel, penalty, suggest, max: Math.max(0, paid - refunded) };
}
async function refundContext({ pass_id }) {
  if (!pass_id) return [400, { error: '필수 정보 누락' }];
  const r = await supabase.from('crm_passes').select('*').eq('id', pass_id).maybeSingle();
  if (r.error) throw r.error;
  if (!r.data || !REFUNDABLE(r.data)) return [400, { error: '환불할 수 있는 이용권이 아니에요 (월구독은 토스에서 해지·환불해요)' }];
  const C = await holdContext(r.data.member_id);
  return [200, { pass: { id: r.data.id, product_name: r.data.product_name, starts_on: r.data.starts_on, ends_on: r.data.ends_on, total_count: r.data.total_count, remaining_count: r.data.remaining_count, status: r.data.status }, ref: await refundRef(r.data), lockers: C.lockers.map((l) => ({ locker_no: l.locker_no, ends_on: l.ends_on })) }];
}
async function passRefund({ pass_id, amount, method, reason, staff, locker }) {
  const n = Math.round(Number(String(amount == null ? '' : amount).replace(/[^\d]/g, '')));
  if (!pass_id || !(n >= 0)) return [400, { error: '환불 금액을 적어주세요' }];
  const r = await supabase.from('crm_passes').select('*').eq('id', pass_id).maybeSingle();
  if (r.error) throw r.error;
  const p = r.data;
  if (!p || !REFUNDABLE(p)) return [400, { error: '환불할 수 있는 이용권이 아니에요' }];
  const ref = await refundRef(p);
  if (n > ref.max) return [400, { error: `결제 금액(${ref.max.toLocaleString()}원)보다 많이 환불할 수 없어요` }];
  const who = staff ? String(staff).slice(0, 20) : null, why = reason ? String(reason).trim().slice(0, 100) : null;
  const how = PAY_METHODS.includes(method) ? method : null, today = todayKST();
  if (n > 0) {
    const ins = await supabase.from('crm_payments').insert({ member_id: p.member_id, pass_id: p.id, kind: '환불', amount: -n, method: how, staff_name: who, method_note: why, paid_at: new Date().toISOString() });
    if (ins.error) throw ins.error;
  }
  const keepEnd = p.ends_on && p.ends_on < today ? p.ends_on : (p.starts_on && p.starts_on > today ? p.starts_on : today);
  const up = await supabase.from('crm_passes').update({ status: '환불', ...(p.ends_on ? { ends_on: keepEnd } : {}) }).eq('id', p.id);
  if (up.error) throw up.error;
  let lockNote = '';
  if (locker) {
    const C = await holdContext(p.member_id);
    for (const l of C.lockers) { const u = await supabase.from('crm_locker_assignments').update({ status: '해제', ends_on: today }).eq('id', l.id); if (u.error) throw u.error; lockNote += ` · 락커 ${l.locker_no}번 비움`; }
  }
  if (p.status === '홀딩') { // 쉬던 이용권을 환불하면 홀딩도 오늘로 끝낸다
    const h = await supabase.from('crm_holds').update({ ends_on: today }).eq('pass_id', p.id).or(`ends_on.is.null,ends_on.gte.${today}`); if (h.error) throw h.error;
    const other = await supabase.from('crm_passes').select('id', { count: 'exact', head: true }).eq('member_id', p.member_id).eq('status', '홀딩');
    if (!other.count) { const u = await supabase.from('crm_members').update({ holding: false }).eq('id', p.member_id); if (u.error) throw u.error; }
  }
  await syncMemberEnd(p.member_id, { allowEarlier: true });
  await supabase.from('crm_events').insert({ member_id: p.member_id, kind: '환불', body: `${p.product_name} · ${n.toLocaleString()}원${how ? ` · ${how}` : ''}${why ? ` · ${why}` : ''}${lockNote}`, staff_name: who });
  clearCache();
  return member({ id: p.member_id });
}

// 고객 상태 세 갈래 — 전부 원본(이용권·문의·결제·방문·연락)에서 계산하고 저장하지 않는다
function status3(m, today, lastContact, visitDays) {
  const expired = m.stage === '만료·이탈';
  const use = expired ? '만료' : m.holding ? '홀딩' : '이용 중';
  const started = m.first_started_on ? daysBetween(m.first_started_on, today) : null;
  const sales = m.stage === '체험' ? '체험' : expired ? '이탈'
    : m.days_left != null && (m.days_left <= 14 || (m.days_left <= 60 && !(started != null && started <= 30))) ? '재등록 대상'
    : started != null && started <= 30 ? '신규' : '유지';
  let care = expired ? null : m.days_absent == null || m.days_absent >= 30 ? '안 옴' : m.days_absent >= 14 ? '뜸해짐' : '꾸준함';
  let care_note = null;
  if (lastContact) {
    const cDay = kstDate(lastContact.done_at);
    if (lastContact.next_on && lastContact.next_on >= today) { care = '연락 예정'; care_note = `${+lastContact.next_on.slice(5, 7)}.${+lastContact.next_on.slice(8)}`; }
    else if (daysBetween(cDay, today) <= 14 && !(visitDays || []).some((d) => d > cDay)) { care = '연락 후 대기'; care_note = `${+cDay.slice(5, 7)}.${+cDay.slice(8)} ${lastContact.done_by || ''}`.trim(); }
  }
  return { use, sales, care, care_note };
}
// 생년월일: 6자리(YYMMDD) 또는 8자리. 비우면 null, 틀리면 false. 주민등록번호 뒷자리는 받지 않는다
const GENDER = { 남: '남성', 여: '여성', 남성: '남성', 여성: '여성' };
function parseBirth(v) {
  const d = String(v == null ? '' : v).replace(/\D/g, '');
  if (!d) return null;
  let y, mo, da;
  if (d.length === 6) { const yy = +d.slice(0, 2); y = (yy > +todayKST().slice(2, 4) ? 1900 : 2000) + yy; mo = +d.slice(2, 4); da = +d.slice(4, 6); }
  else if (d.length === 8) { y = +d.slice(0, 4); mo = +d.slice(4, 6); da = +d.slice(6, 8); }
  else return false;
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
  const t = new Date(iso + 'T00:00:00Z');
  if (isNaN(t) || t.toISOString().slice(0, 10) !== iso || y < 1920 || iso > todayKST()) return false;
  return iso;
}
// 사람 카드에서 생년월일·성별 고치기
async function memberInfo({ id, birth, gender, trainer, staff, name, phone, source }) {
  if (!id) return [400, { error: '필수 정보 누락' }];
  const patch = {}, log = [];
  // 회원 창 '정보 수정': 이름·전화번호·오신 경로 (바뀐 것만 이력에 남긴다)
  if (name !== undefined || phone !== undefined || source !== undefined) {
    const cur = await supabase.from('crm_members').select('name,phone,source,checkin_code').eq('id', id).maybeSingle();
    if (cur.error) throw cur.error;
    if (!cur.data) return [404, { error: '회원을 찾지 못했어요' }];
    const c = cur.data;
    if (name !== undefined) { const n = String(name || '').trim().slice(0, 30); if (!n) return [400, { error: '이름을 적어주세요' }]; if (n !== c.name) { patch.name = n; log.push(`이름 ${c.name} → ${n}`); } }
    if (phone !== undefined) {
      const d = digitsOf(phone);
      if (!/^01\d{8,9}$/.test(d)) return [400, { error: '전화번호를 다시 확인해주세요 (예: 010-1234-5678)' }];
      if (d !== digitsOf(c.phone)) {
        const f = fmtPhone(d);
        const ex = await supabase.from('crm_members').select('id,name').in('phone', [f, d]).neq('id', id).limit(1);
        if (ex.error) throw ex.error;
        if ((ex.data || []).length) return [400, { error: `같은 번호를 쓰는 회원이 있어요 (${ex.data[0].name})` }];
        patch.phone = f; log.push(`전화번호 ${c.phone || '없음'} → ${f}`);
        // 입실 번호가 예전 번호 뒷 4자리였으면 새 번호 뒷 4자리로 같이 바꾼다 (따로 정한 번호면 그대로)
        if (!c.checkin_code || c.checkin_code === digitsOf(c.phone).slice(-4)) patch.checkin_code = d.slice(-4);
      }
    }
    if (source !== undefined) { const sv = String(source || '').trim().slice(0, 30) || null; if (sv !== (c.source || null)) { patch.source = sv; log.push(`오신 경로 → ${sv || '없음'}`); } }
  }
  // 담당 직원: 회원 창 드롭다운에서 고른다 (빈 값 = 담당 없음)
  if (trainer !== undefined) patch.trainer = trainer ? String(trainer).trim().slice(0, 20) || null : null;
  if (birth !== undefined) { const bd = parseBirth(birth); if (bd === false) return [400, { error: '생년월일은 6자리로 적어주세요 (예: 900315)' }]; patch.birth = bd; }
  if (gender !== undefined) patch.gender = GENDER[gender] || null;
  if (!Object.keys(patch).length) return [400, { error: '바꿀 내용이 없어요' }];
  const { error } = await supabase.from('crm_members').update(patch).eq('id', id);
  if (error) throw error;
  if (trainer !== undefined) { console.log('memberInfo trainer', id, patch.trainer, staff || ''); clearCache(); }
  if (log.length) { clearCache(); await supabase.from('crm_events').insert({ member_id: id, kind: '정보 수정', body: log.join(' · ').slice(0, 500), staff_name: staff ? String(staff).slice(0, 20) : null }); }
  return member({ id });
}
// 이력 한 줄 지우기: 잘못 남긴 메모·연락 기록만. 등록·결제·환불·홀딩 같은 기록은 매출·이용권과 어긋나지 않게 여기서 못 지운다
// 이력 한 줄 지우기: 기록(로그)만 지워진다. 결제·이용권은 그대로. 환불 기록만 결제와 짝이라 못 지운다
const EVENT_NO_DELETE = ['환불'];
async function eventDelete({ id, member_id, staff }) {
  const eid = Number(id);
  if (!member_id || !Number.isInteger(eid) || eid <= 0) return [400, { error: '필수 정보 누락' }];
  const { data: ev, error } = await supabase.from('crm_events').select('id,member_id,kind').eq('id', eid).maybeSingle();
  if (error) throw error;
  if (!ev || ev.member_id !== member_id) return [404, { error: '이미 지워졌거나 없는 이력이에요' }];
  if (EVENT_NO_DELETE.includes(ev.kind)) return [400, { error: `'${ev.kind}' 이력은 여기서 지울 수 없어요` }];
  const del = await supabase.from('crm_events').delete().eq('id', eid).eq('member_id', member_id).select('id');
  if (del.error) throw del.error;
  console.log('eventDelete', eid, ev.kind, staff || '');
  clearCache();
  return member({ id: member_id });
}
// 이력 글 고치기: 직원이 적은 글(메모·연락·할 일)만. 등록·결제·환불·홀딩처럼 돈·기간 기록은 못 고친다
const EVENT_EDITABLE = ['메모', '연락', '할 일'];
async function eventEdit({ id, member_id, body, staff }) {
  const eid = Number(id), text = String(body ?? '').replace(/\r\n/g, '\n').trim().slice(0, 500);
  if (!member_id || !Number.isInteger(eid) || eid <= 0) return [400, { error: '필수 정보 누락' }];
  if (!text) return [400, { error: '내용을 적어 주세요. 없애려면 지우기를 눌러 주세요' }];
  const { data: ev, error } = await supabase.from('crm_events').select('id,member_id,kind,body').eq('id', eid).maybeSingle();
  if (error) throw error;
  if (!ev || ev.member_id !== member_id) return [404, { error: '이미 지워졌거나 없는 이력이에요' }];
  if (!EVENT_EDITABLE.includes(ev.kind)) return [400, { error: `'${ev.kind}' 이력은 여기서 고칠 수 없어요` }];
  if (text !== ev.body) {
    // 글만 바꾸고 날짜(at)·적은 사람은 그대로. 누가 언제 고쳤는지는 따로 남긴다 (화면에는 날짜에 마우스를 올릴 때만 보임)
    const up = await supabase.from('crm_events').update({ body: text, edited_at: new Date().toISOString(), edited_by: String(staff || '').trim().slice(0, 40) || null }).eq('id', eid).eq('member_id', member_id);
    if (up.error) throw up.error;
    console.log('eventEdit', eid, ev.kind, staff || '');
    clearCache();
  }
  return member({ id: member_id });
}
// 회원 메모(특이사항) 고치기. 빈칸으로 저장하면 메모를 지운다
async function memberMemo({ id, memo, staff }) {
  if (!id) return [400, { error: '필수 정보 누락' }];
  const v = String(memo ?? '').replace(/\r\n/g, '\n').trim().slice(0, 2000) || null;
  const { data, error } = await supabase.from('crm_members').update({ memo: v, updated_at: new Date().toISOString() }).eq('id', id).select('id');
  if (error) throw error;
  if (!data || !data.length) return [404, { error: '회원을 찾을 수 없어요' }];
  clearCache();
  return member({ id });
}
// 입실 기록 고치기: 잘못 찍은 입실 지우기 / 빠진 입실 넣기 (날짜·시간 지정)
// 방문 횟수(total_visits)는 하루 한 번 세므로, 그날 다른 입실이 없을 때만 1 늘리거나 줄인다. 마지막 출석일도 같이 맞춘다.
async function attendFix(member_id, day, delta) {
  const { data: m, error } = await supabase.from('crm_members').select('total_visits,last_attended_on').eq('id', member_id).maybeSingle();
  if (error) throw error;
  if (!m) return;
  const patch = { updated_at: new Date().toISOString() };
  if (delta) patch.total_visits = Math.max(0, (m.total_visits || 0) + delta);
  const { data: lastRow, error: e2 } = await supabase.from('crm_attendance').select('checked_at').eq('member_id', member_id).order('checked_at', { ascending: false }).limit(1);
  if (e2) throw e2;
  const lastDay = lastRow[0] ? kstDate(lastRow[0].checked_at) : null;
  if (delta > 0) { if (!m.last_attended_on || day > m.last_attended_on) patch.last_attended_on = day; }
  else if (m.last_attended_on && m.last_attended_on === day && delta < 0) patch.last_attended_on = lastDay;
  else if (lastDay && (!m.last_attended_on || lastDay > m.last_attended_on)) patch.last_attended_on = lastDay;
  const { error: e3 } = await supabase.from('crm_members').update(patch).eq('id', member_id);
  if (e3) throw e3;
}
async function attendAdd({ member_id, date, time, staff }) {
  const day = String(date || ''), tm = String(time || '');
  if (!member_id || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(tm)) return [400, { error: '날짜와 시간을 골라 주세요' }];
  const at = new Date(`${day}T${tm}:00+09:00`);
  if (isNaN(at)) return [400, { error: '날짜나 시간이 올바르지 않아요' }];
  if (at.getTime() > Date.now() + 60000) return [400, { error: '앞으로의 시간은 넣을 수 없어요' }];
  const ex = await supabase.from('crm_members').select('id').eq('id', member_id).maybeSingle();
  if (ex.error) throw ex.error;
  if (!ex.data) return [404, { error: '회원을 찾을 수 없어요' }];
  const [same, dayRows] = await Promise.all([
    supabase.from('crm_attendance').select('id').eq('member_id', member_id).gte('checked_at', new Date(at.getTime() - 60000).toISOString()).lte('checked_at', new Date(at.getTime() + 60000).toISOString()).limit(1),
    supabase.from('crm_attendance').select('id').eq('member_id', member_id).gte('checked_at', kstStart(day)).lt('checked_at', kstEndEx(day)).limit(1),
  ]);
  if (same.error || dayRows.error) throw same.error || dayRows.error;
  if (same.data.length) return [409, { error: '그 시간에 이미 입실 기록이 있어요' }];
  const ins = await supabase.from('crm_attendance').insert({ member_id, checked_at: at.toISOString(), via: '직원 입력' });
  if (ins.error) throw ins.error;
  await attendFix(member_id, day, dayRows.data.length ? 0 : 1);
  await supabase.from('crm_events').insert({ member_id, kind: '입실', body: `입실 기록 추가 · ${+day.slice(5, 7)}.${+day.slice(8)} ${tm}`, staff_name: staff ? String(staff).slice(0, 20) : null });
  clearCache();
  return [200, { ok: true }];
}
async function attendRemove({ member_id, att_id, staff }) {
  const aid = Number(att_id);
  if (!member_id || !Number.isInteger(aid) || aid <= 0) return [400, { error: '필수 정보 누락' }];
  const { data: row, error } = await supabase.from('crm_attendance').select('id,member_id,checked_at').eq('id', aid).maybeSingle();
  if (error) throw error;
  if (!row || row.member_id !== member_id) return [404, { error: '이미 지워졌거나 없는 입실 기록이에요' }];
  const day = kstDate(row.checked_at);
  const del = await supabase.from('crm_attendance').delete().eq('id', aid).eq('member_id', member_id).select('id');
  if (del.error) throw del.error;
  if (!del.data || !del.data.length) return [404, { error: '이미 지워졌거나 없는 입실 기록이에요' }];
  const left = await supabase.from('crm_attendance').select('id').eq('member_id', member_id).gte('checked_at', kstStart(day)).lt('checked_at', kstEndEx(day)).limit(1);
  if (left.error) throw left.error;
  await attendFix(member_id, day, left.data.length ? 0 : -1);
  const k = new Date(Date.parse(row.checked_at) + 9 * 3600e3).toISOString();
  await supabase.from('crm_events').insert({ member_id, kind: '입실', body: `입실 기록 취소 · ${+day.slice(5, 7)}.${+day.slice(8)} ${k.slice(11, 16)}`, staff_name: staff ? String(staff).slice(0, 20) : null });
  clearCache();
  return [200, { ok: true }];
}
async function member({ id }) {
  if (!id) return [400, { error: '필수 정보 누락' }];
  const today = todayKST();
  const [m, passes, payments, lockers, inquiries, events, att, S, lastC] = await Promise.all([
    supabase.from('crm_members').select('*').eq('id', id).maybeSingle(),
    supabase.from('crm_passes').select('id,product_name,category,status,starts_on,ends_on,total_count,remaining_count,trainer,price_paid,registered_on,legacy_id').eq('member_id', id).order('starts_on', { ascending: true }),
    supabase.from('crm_payments').select('id,amount,list_price,discount_reason,kind,method,method_split,method_note,staff_name,paid_at,pass_id,item,sales_excluded').eq('member_id', id).order('paid_at', { ascending: true }),
    supabase.from('crm_locker_assignments').select('locker_no,status,starts_on,ends_on,price_paid,billing').eq('member_id', id).order('starts_on', { ascending: true }),
    supabase.from('crm_inquiries').select('inquired_at,raw_note,result').eq('member_id', id).order('inquired_at', { ascending: true }),
    supabase.from('crm_events').select('id,kind,body,staff_name,at,edited_at,edited_by').eq('member_id', id).order('at', { ascending: false }).limit(30),
    supabase.from('crm_attendance').select('checked_at').eq('member_id', id).gte('checked_at', new Date(Date.now() - 56 * DAY).toISOString()),
    subsMap(),
    supabase.from('crm_tasks').select('task_key,kind,done_at,done_by,result,method,next_on').eq('member_id', id).neq('kind', 'snooze').order('done_at', { ascending: false }).limit(1),
  ]);
  if (events.error || att.error) throw events.error || att.error;
  const weeks = Array(8).fill(0);
  uniqDays(att.data.map((a) => ({ ...a, member_id: id }))).forEach((a) => { const w = Math.floor((Date.now() - Date.parse(a.checked_at)) / (7 * DAY)); if (w >= 0 && w < 8) weeks[7 - w]++; });
  const err = m.error || passes.error || payments.error || lockers.error || inquiries.error;
  if (err) throw err;
  if (!m.data) return [404, { error: '회원을 찾을 수 없어요' }];
  const { checkin_code, photo_path, ...safe } = m.data; // 출석 번호는 화면에 안 보낸다
  const sb = subOf(safe, S);
  // 체험 여부는 이 회원 이용권만 보고 판단 (전체 이용권을 다시 안 읽는다)
  const livePs = (passes.data || []).filter((p) => ['사용 중', '예정', '홀딩'].includes(p.status));
  const trialSet = new Set(livePs.length && livePs.every((p) => /체험|^PT ?3회$/.test(p.product_name || '')) ? [id] : []);
  const dm = withBack(markTrial([decorate(safe, today, S)], trialSet)[0], backOnMap([(passes.data || []).map((p) => ({ ...p, member_id: id }))], today)[id], today);
  const lc = (lastC.data || [])[0] || null, visitDays = [...new Set(att.data.map((a) => kstDate(a.checked_at)))];
  // 지금 쓰는 락커의 비밀번호 (락커 판과 같은 값). 회원 화면에서 번호와 같이 보여 준다
  const myLk = lockers.data.filter((l) => ['사용 중', '예정', '홀딩'].includes(l.status || '사용 중')).map((l) => l.locker_no);
  const lockerCodes = {};
  if (myLk.length) { const lc2 = await supabase.from('crm_lockers').select('number,lock_code').in('number', myLk); if (!lc2.error) lc2.data.forEach((x) => { if (x.lock_code) lockerCodes[x.number] = x.lock_code; }); }
  return [200, {
    status: status3(dm, today, lc, visitDays),
    hold: await (async () => { const C = await holdContext(id); const h = C.open.filter((x) => x.ends_on).sort((a, b) => a.starts_on.localeCompare(b.starts_on))[0]; const heldIds = new Set(C.open.map((x) => x.pass_id)); return { can: C.passes.length > 0, passes: C.passes.map((p) => ({ id: p.id, product_name: p.product_name, starts_on: p.starts_on, ends_on: p.ends_on, status: p.status, held: heldIds.has(p.id) })), held: [...heldIds], // held: 지금 홀딩이 걸린 이용권만 (시작 전 다음 이용권은 빠짐)
      lockers: C.lockers.map((l) => ({ locker_no: l.locker_no, ends_on: l.ends_on, status: l.status })), now: h ? { starts_on: h.starts_on, ends_on: h.ends_on, reason: h.reason, started: h.starts_on <= today } : null, flag: C.passes.some((p) => p.status === '홀딩') }; })(),
    visits: att.data.map((a) => a.checked_at).sort().reverse(),
    member: { ...dm, photo_url: await photoUrl(photo_path),
      subscription: sb ? { id: sb.id, name: sb.name, plan: sb.plan, addons: sb.addons || [], status: sb.status, next_billing_date: sb.next_billing_date, phone4: digitsOf(sb.phone).slice(-4), linked: safe.subscriber_id === sb.id } : null },
    passes: passes.data, payments: payments.data,
    // 끝난 홀딩까지 이용권별 기록 (브로제이에서 옮긴 홀딩은 이력 칸에 안 남아 있어서 여기서 보여 준다)
    hold_log: await (async () => { const ids = (passes.data || []).map((p) => p.id); if (!ids.length) return []; const r = await supabase.from('crm_holds').select('pass_id,starts_on,ends_on,reason').in('pass_id', ids).order('starts_on', { ascending: true }); return r.error ? [] : r.data || []; })(),
    lockers: lockers.data.map(({ lock_code, ...l }) => l),
    lockerPending: lockerPendingOf(passes.data, lockers.data, today), lockerCodes,
    inquiries: inquiries.data, events: events.data, weeks, attTotal: att.data.length, monthVisits: att.data.filter((x) => kstDate(x.checked_at).slice(0, 7) === today.slice(0, 7)).length,
  }];
}

// ---------- 락커 ----------
async function lockerBoard() {
  const today = todayKST();
  const [lockers, assigns] = await Promise.all([
    selectAll(() => supabase.from('crm_lockers').select('number,room,broken,lock_code,lock_code_at').order('number')),
    selectAll(() => supabase.from('crm_locker_assignments').select('locker_no,member_id,status,starts_on,ends_on,billing').in('status', ['사용 중', '예정', '홀딩', '만료'])),
  ]);
  const S = await subsMap();
  const ids = [...new Set(assigns.map((a) => a.member_id))];
  const names = {}, subBy = {};
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase.from('crm_members').select('id,name,phone,subscriber_id').in('id', ids.slice(i, i + 200));
    if (error) throw error;
    data.forEach((m) => { names[m.id] = m.name; subBy[m.id] = subOf(m, S); });
  }
  const by = {};
  assigns.forEach((a) => {
    const cur = by[a.locker_no];
    if (!cur || String(a.ends_on) > String(cur.ends_on)) by[a.locker_no] = a;
  });
  // 실제 배치도: 첫 번호부터 세로 8칸씩. 표에 없는 번호도 빈 칸으로 채운다.
  const nums = lockers.map((l) => l.number);
  const first = Math.min(...nums), last = first + Math.ceil((Math.max(...nums) - first + 1) / 8) * 8 - 1;
  const meta = Object.fromEntries(lockers.map((l) => [l.number, l]));
  const out = [];
  for (let n = first; n <= last; n++) {
    const a = by[n];
    const code = meta[n] ? { code: meta[n].lock_code || null, code_at: meta[n].lock_code_at || null } : { code: null, code_at: null };
    if (!a) { out.push({ number: n, state: meta[n] && meta[n].broken ? '고장' : '미배정', ...code }); continue; }
    const left = a.ends_on ? daysBetween(today, a.ends_on) : null;
    // 월구독 락커(애드온)는 매달 자동결제로 이어지므로, 구독이 살아 있는 동안은 '임박'으로 띄우지 않는다
    const isSub = a.billing === '구독 애드온', sb = isSub ? subBy[a.member_id] : null;
    const auto = !!(sb && ['active', 'paused'].includes(sb.status) && (sb.addons || []).includes('locker') && a.status !== '만료');
    const state = a.status === '홀딩' ? '홀딩' : a.status === '예정' ? '예정' : auto ? '활성' : left !== null && left < 0 ? '만료' : left !== null && left <= 14 ? '임박' : '활성';
    out.push({ number: n, state, name: names[a.member_id] || null, member_id: a.member_id, starts_on: a.starts_on, ends_on: a.ends_on, days_left: left, sub: isSub, auto, next_billing: auto ? sb.next_billing_date || null : null, ...code });
  }
  return [200, { today, rows: 8, lockers: out }];
}

// 락커 회수: 기간이 끝난 락커를 비우고 비밀번호를 바꾼 뒤 누른다. 그 락커의 '만료' 배정을 '해제'로 바꿔 빈 칸으로 돌린다 (쓰는 중인 락커는 안 된다)
// 락커 비밀번호: 실물 락커마다 하나. 회수할 때 바꾼 번호를 적는다
async function lockerCode({ locker_no, code, staff }) {
  const no = Math.round(Number(locker_no)), c = String(code ?? '').trim().slice(0, 20);
  if (!no) return [400, { error: '락커 번호가 없어요' }];
  const lk = await ensureLocker(no);
  if (!lk) return [400, { error: `${no}번 락커가 없어요` }];
  const { error } = await supabase.from('crm_lockers').update({ lock_code: c || null, lock_code_at: new Date().toISOString(), lock_code_by: staff ? String(staff).slice(0, 20) : null }).eq('number', no);
  if (error) throw error;
  return [200, { ok: true, locker_no: no, code: c || null }];
}
async function lockerReclaim({ locker_no, staff, code, early }) {
  const no = Number(locker_no);
  if (!Number.isInteger(no) || no <= 0) return [400, { error: '락커 번호가 없어요' }];
  // 락커 판과 같은 기준으로 본다: 판에서 '만료'로 보이는 락커만 회수할 수 있다
  const [, board] = await lockerBoard();
  const cell = board.lockers.find((l) => l.number === no);
  if (!cell || cell.state === '미배정' || cell.state === '고장') return [400, { error: `${no}번 락커는 이미 비어 있어요` }];
  if (cell.state !== '만료' && !early) return [400, { error: `${no}번 락커는 아직 쓰는 중이라 회수할 수 없어요` }];
  // 중도 회수: 기간이 남아 있어도 오늘로 끝낸다 (앞으로 이어질 '예정' 배정도 같이 푼다). 환불은 이용권에서 따로
  if (cell.state !== '만료') {
    const today = board.today, who = staff ? String(staff).slice(0, 20) : null;
    const { data, error } = await supabase.from('crm_locker_assignments').select('id,member_id,status,starts_on,ends_on,billing').eq('locker_no', no).in('status', ['사용 중', '예정', '홀딩']);
    if (error) throw error;
    if (!data.length) return [400, { error: `${no}번 락커는 이미 비어 있어요` }];
    const now = new Date().toISOString();
    for (const a of data) { const u = await supabase.from('crm_locker_assignments').update({ status: '해제', lock_code_changed_at: now, ...(a.ends_on && a.ends_on > today && (!a.starts_on || a.starts_on <= today) ? { ends_on: today } : {}) }).eq('id', a.id); if (u.error) throw u.error; }
    if (code != null && String(code).trim()) await lockerCode({ locker_no: no, code, staff });
    const left = data.map((a) => a.ends_on).filter(Boolean).sort().pop(), mid = data[0].member_id, sub = data.some((a) => a.billing === '구독 애드온');
    if (mid) await supabase.from('crm_events').insert({ member_id: mid, kind: '락커', body: `${no}번 락커 중도 회수${left ? ` (${+left.slice(5, 7)}.${+left.slice(8)}까지 남아 있었음)` : ''}${sub ? ' · 월구독 락커 애드온은 따로 빼야 해요' : ''}`, staff_name: who });
    clearCache();
    return [200, { ok: true, locker_no: no, early: true, sub }];
  }
  const { data, error } = await supabase.from('crm_locker_assignments').select('id,member_id,status,ends_on').eq('locker_no', no).in('status', ['사용 중', '만료']).lt('ends_on', board.today);
  if (error) throw error;
  if (!data.length) return [400, { error: `${no}번 락커는 이미 비어 있어요` }];
  const now = new Date().toISOString(), who = staff ? String(staff).slice(0, 20) : null;
  const up = await supabase.from('crm_locker_assignments').update({ status: '해제', lock_code_changed_at: now }).in('id', data.map((a) => a.id));
  if (up.error) throw up.error;
  const last = data.slice().sort((a, b) => String(b.ends_on).localeCompare(String(a.ends_on)))[0];
  if (code != null && String(code).trim()) await lockerCode({ locker_no: no, code, staff });
  if (last.member_id) await supabase.from('crm_events').insert({ member_id: last.member_id, kind: '락커', body: `${no}번 락커 회수 (${last.ends_on ? `${+last.ends_on.slice(5, 7)}.${+last.ends_on.slice(8)} 만료` : '만료'})`, staff_name: who });
  return [200, { ok: true, locker_no: no }];
}

// 락커 이동: 쓰는 중인 락커의 배정(같은 회원의 사용 중·예정·홀딩)을 빈 락커로 옮긴다. 기간·결제는 그대로
async function lockerMove({ from, to, staff }) {
  const a = Math.round(Number(from)), b = Math.round(Number(to));
  if (!a || !b) return [400, { error: '락커 번호가 없어요' }];
  if (a === b) return [400, { error: '같은 락커예요' }];
  const [, board] = await lockerBoard();
  const src = board.lockers.find((l) => l.number === a), dst = board.lockers.find((l) => l.number === b);
  if (!src || !src.member_id || ['미배정', '고장'].includes(src.state)) return [400, { error: `${a}번 락커는 비어 있어요` }];
  if (src.state === '만료') return [400, { error: `${a}번 락커는 기간이 끝났어요. 회수하거나 연장한 뒤 옮겨 주세요` }];
  const lk = await ensureLocker(b);
  if (!lk) return [400, { error: `${b}번 락커가 없어요` }];
  if (lk.broken || (dst && dst.state === '고장')) return [400, { error: `${b}번 락커는 고장으로 표시돼 있어요` }];
  if (dst && dst.state !== '미배정') return [409, { error: `${b}번 락커는 비어 있지 않아요` }];
  const busy = await supabase.from('crm_locker_assignments').select('id').eq('locker_no', b).in('status', ['사용 중', '예정', '홀딩', '만료']).limit(1);
  if (busy.error) throw busy.error;
  if (busy.data.length) return [409, { error: `${b}번 락커는 비어 있지 않아요` }];
  const mv = await supabase.from('crm_locker_assignments').update({ locker_no: b }).eq('locker_no', a).eq('member_id', src.member_id).in('status', ['사용 중', '예정', '홀딩']).select('id');
  if (mv.error) throw mv.error;
  if (!mv.data.length) return [409, { error: '옮길 배정을 찾지 못했어요. 새로고침해 주세요' }];
  // 같은 순간 다른 사람이 같은 칸에 넣었으면 되돌린다
  const chk = await supabase.from('crm_locker_assignments').select('member_id').eq('locker_no', b).in('status', ['사용 중', '예정', '홀딩', '만료']);
  if (chk.error) throw chk.error;
  if (chk.data.some((x) => x.member_id !== src.member_id)) {
    await supabase.from('crm_locker_assignments').update({ locker_no: a }).in('id', mv.data.map((x) => x.id));
    return [409, { error: `${b}번 락커에 방금 다른 회원이 배정됐어요. 다른 칸을 골라 주세요` }];
  }
  await supabase.from('crm_events').insert({ member_id: src.member_id, kind: '락커', body: `${a}번 → ${b}번 락커 이동`, staff_name: staff ? String(staff).slice(0, 20) : null });
  clearCache();
  const meta = await supabase.from('crm_lockers').select('lock_code').eq('number', b).maybeSingle();
  return [200, { ok: true, from: a, to: b, member_id: src.member_id, name: src.name, code: (meta.data && meta.data.lock_code) || null }];
}

// ---------- 입실 체크 태블릿 ----------
// 태블릿은 관리자 비밀번호로 한 번 '기기 등록'을 하면 90일짜리 입실 전용 열쇠를 받는다.
// 이 열쇠로는 번호 찾기·입실·사진 저장만 되고, 회원 목록이나 매출은 볼 수 없다.
const PHOTO_BUCKET = 'member-photos';
const KIOSK_DAYS = 90;
const kioskKey = () => crypto.createHash('sha256').update(`990gym-kiosk|${process.env.ADMIN_TOKEN_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || ''}`).digest();
function kioskToken() {
  const body = Buffer.from(JSON.stringify({ scope: 'kiosk', exp: Date.now() + KIOSK_DAYS * DAY })).toString('base64url');
  return `k.${body}.${crypto.createHmac('sha256', kioskKey()).update(body).digest('base64url')}`;
}
// 새 열쇠(k2): 서명 재료를 DB(crm_settings 'kiosk_secret')에 둬서 미국·서울 서버가 같이 알아본다. 예전 열쇠(k.)는 미국 서버만 알아봐서 한 번 바꿔 준다.
let ksCache = { at: 0, v: null };
async function kioskSecret() {
  if (ksCache.v && Date.now() - ksCache.at < 5 * 60000) return ksCache.v;
  let r = await supabase.from('crm_settings').select('value').eq('key', 'kiosk_secret').maybeSingle();
  if (r.error) throw r.error;
  if (!r.data) {
    await supabase.from('crm_settings').upsert({ key: 'kiosk_secret', value: { s: crypto.randomBytes(32).toString('base64url') }, updated_at: new Date().toISOString() }, { onConflict: 'key', ignoreDuplicates: true });
    r = await supabase.from('crm_settings').select('value').eq('key', 'kiosk_secret').maybeSingle();
    if (r.error) throw r.error;
  }
  ksCache = { at: Date.now(), v: r.data.value.s };
  return ksCache.v;
}
async function kioskToken2() {
  const body = Buffer.from(JSON.stringify({ scope: 'kiosk', v: 2, exp: Date.now() + KIOSK_DAYS * DAY })).toString('base64url');
  return `k2.${body}.${crypto.createHmac('sha256', await kioskSecret()).update(body).digest('base64url')}`;
}
async function isKioskAny(token) {
  if (typeof token !== 'string') return false;
  if (token.startsWith('k.')) return isKiosk(token);
  if (!token.startsWith('k2.')) return false;
  const [, body, sig] = token.split('.');
  const good = crypto.createHmac('sha256', await kioskSecret()).update(body || '').digest('base64url');
  if (!sig || sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return false;
  try { const { scope, exp } = JSON.parse(Buffer.from(body, 'base64url').toString()); return scope === 'kiosk' && exp > Date.now(); } catch (e) { return false; }
}
function isKiosk(token) {
  if (typeof token !== 'string' || !token.startsWith('k.')) return false;
  const [, body, sig] = token.split('.');
  const good = crypto.createHmac('sha256', kioskKey()).update(body || '').digest('base64url');
  if (!sig || sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return false;
  try { const { scope, exp } = JSON.parse(Buffer.from(body, 'base64url').toString()); return scope === 'kiosk' && exp > Date.now(); } catch (e) { return false; }
}

// 사진 여러 장의 주소를 한 번에 (출석부용). 같은 주소를 40분 동안 다시 써서, 화면이 새로 고쳐져도 브라우저가 사진을 다시 받지 않게 한다.
const PHOTO_URLS = new Map();
async function photoUrls(paths) {
  const now = Date.now(), out = {}, need = [];
  [...new Set((paths || []).filter(Boolean))].forEach((p) => { const c = PHOTO_URLS.get(p); if (c && c.until > now) out[p] = c.url; else need.push(p); });
  if (need.length) {
    try {
      const { data, error } = await supabase.storage.from(PHOTO_BUCKET).createSignedUrls(need, 60 * 60);
      if (error) console.error('photoUrls', error.message);
      else (data || []).forEach((d) => { if (d && d.path && d.signedUrl && !d.error) { out[d.path] = d.signedUrl; PHOTO_URLS.set(d.path, { url: d.signedUrl, until: now + 40 * 60000 }); } });
    } catch (e) { console.error('photoUrls', e.message); }
  }
  return out;
}
async function photoUrl(path) {
  if (!path) return null;
  const { data, error } = await supabase.storage.from(PHOTO_BUCKET).createSignedUrl(path, 10 * 60);
  return error ? null : data.signedUrl;
}
const maskName = (n) => { const s = String(n || ''); return s.length <= 1 ? s : s.length === 2 ? `${s[0]}○` : `${s[0]}${'○'.repeat(s.length - 2)}${s[s.length - 1]}`; };

async function kioskRegister() { return [200, { token: await kioskToken2(), days: KIOSK_DAYS }]; }
// 예전 열쇠를 가진 태블릿이 스스로 새 열쇠로 바꾼다 (미국 서버에서, 예전 열쇠로 확인한 뒤)
async function kioskUpgrade() { return [200, { token: await kioskToken2(), days: KIOSK_DAYS }]; }

// 번호 뒷자리 4개로 찾기. 여러 명이면 이름 가운데를 가려서 고르게 한다.
async function checkinFind({ digits }) {
  const d = String(digits || '').replace(/\D/g, '');
  if (d.length !== 4) return [400, { error: '번호 뒷자리 4개를 눌러주세요' }];
  const today = todayKST();
  const find = async () => {
    const [{ data, error }, subs] = await Promise.all([supabase.from('crm_members').select('id,name,phone,stage,holding,ends_on,first_started_on,last_attended_on,photo_path,subscriber_id').like('phone', `%-${d}`), subsMap()]);
    if (error) throw error;
    return { subs, list: data.map((m) => decorate(m, today, subs)).sort((a, b) => (a.stage === '만료·이탈') - (b.stage === '만료·이탈')) };
  };
  let { subs, list } = await find();
  // 방금 홈페이지에서 월구독 가입한 분: 5분마다 도는 점검을 기다리지 않고, 그 자리에서 회원으로 만들어 바로 입실되게 한다
  if (!list.some((m) => m.stage !== '만료·이탈') && Object.values(subs.byId || {}).some((r) => r.status === 'active' && digitsOf(r.phone).endsWith(d) && !subs.linked.has(r.id))) {
    try { await memo('sub_sync_now', 0, () => subSync({ force: true })); } catch (e) { console.error('checkinFind subSync', e.message); }
    clearCache(); ({ list } = await find());
  }
  return [200, { matches: list.map((m) => ({ id: m.id, name: list.length > 1 ? maskName(m.name) : m.name, active: m.stage !== '만료·이탈', has_photo: !!m.photo_path })) }];
}

// ---------- 직원 폰 출석 알림 (웹 푸시) ----------
// 열쇠(VAPID)는 처음 쓸 때 서버가 만들어 admin_settings 'vapid' 에 둔다 (밖으로 안 나간다)
async function vapid() {
  const read = async () => { const { data } = await supabase.from('admin_settings').select('value').eq('key', 'vapid').maybeSingle(); return data ? JSON.parse(data.value) : null; };
  let v = await read();
  if (!v) {
    const { default: webpush } = await import('web-push');
    const k = webpush.generateVAPIDKeys();
    await supabase.from('admin_settings').insert({ key: 'vapid', value: JSON.stringify(k), updated_at: new Date().toISOString() });
    v = await read(); // 동시에 만들었으면 먼저 저장된 걸 쓴다
  }
  return v;
}
async function pushKey() { return [200, { key: (await vapid()).publicKey }]; }
async function pushSubscribe({ sub, staff, device, off, pin }) {
  const ep = sub && String(sub.endpoint || '');
  if (!/^https:\/\//.test(ep)) return [400, { error: '알림 정보가 맞지 않아요' }];
  if (off) { await supabase.from('crm_push_subs').delete().eq('endpoint', ep); return [200, { ok: true }]; }
  const k = sub.keys || {};
  if (!k.p256dh || !k.auth) return [400, { error: '알림 정보가 맞지 않아요' }];
  if (staff) { const L = await leadInfo(staff); if (L && (!L.v || !pinMatch(pin, L.v))) return [403, { error: '대표·매니저 기기는 본인 PIN이 필요해요' }]; }
  const { error } = await supabase.from('crm_push_subs').upsert({ endpoint: ep, p256dh: k.p256dh, auth: k.auth, staff_name: staff ? String(staff).slice(0, 20) : null, device: device ? String(device).slice(0, 60) : null }, { onConflict: 'endpoint' });
  if (error) throw error;
  return [200, { ok: true }];
}
// 이 폰이 누구 폰인지 (CRM 화면에서 확인용)
async function pushWho({ endpoint }) {
  const ep = String(endpoint || ''); if (!ep) return [200, { known: false }];
  const [me, pp] = await Promise.all([supabase.from('crm_push_subs').select('staff_name').eq('endpoint', ep).maybeSingle(), pushPeople()]);
  if (me.error) throw me.error;
  if (!me.data) return [200, { known: false }];
  const n = me.data.staff_name;
  return [200, { known: true, staff_name: n || null, lead: !n || pp.leads.has(n), active: !n || pp.active.has(n) }];
}
// 알림 받는 폰 구분: 폰 주인(직원 명단 이름)의 직책으로 나눈다.
// 대표·매니저 = 모든 알림, 다른 직원 = 입실 알림·직원 호출만, 명단에서 빠진 직원 = 안 보냄. 주인을 아직 안 고른 예전 폰은 모두 받는다.
// 센터 공용(폰·PC, 저장 이름 '센터폰') = 입실 알림·직원 호출·직원 출퇴근 (매출 요약은 안 받는다)
const isLeadRole = (r) => /대표|매니저|실장/.test(r || '');
const CENTER_PHONE = '센터폰';
async function pushPeople() {
  const { data, error } = await supabase.from('crm_staff').select('name,role').eq('active', true);
  if (error) throw error;
  const leads = new Set(data.filter((x) => isLeadRole(x.role)).map((x) => x.name));
  return { active: new Set([...data.map((x) => x.name), CENTER_PHONE]), leads, punch: new Set([...leads, CENTER_PHONE]), view: new Set(data.filter((x) => isViewRole(x.role)).map((x) => x.name)) };
}
// 알림은 서울 서버에서는 대답을 먼저 돌려주고 뒤에서 보낸다 (태블릿이 기다리지 않게). 미국 서버에서는 보낸 뒤 대답.
const later = (p) => { const E = globalThis.EdgeRuntime; if (E && typeof E.waitUntil === 'function') { E.waitUntil(Promise.resolve(p).catch(() => {})); return Promise.resolve(); } return p; };
// 알림 보내기: 등록된 폰 전부 (한 곳만 고르면 only). 2초 넘게 안 기다린다. 없어진 폰은 지운다.
// 담당 이름 비교용: '진우쌤', '박진우 T' 같은 표기 차이를 없앤다
const trKey = (s) => String(s || '').replace(/\s|쌤|선생님|트레이너|T$/g, '').trim();
// trainers: 입실 알림일 때 이 회원 담당 이름들. 프리 트레이너 폰은 여기에 들어 있을 때만 받는다 (다른 알림은 안 받는다)
async function pushSend(msg, only, trainers) {
  try {
    const [{ default: webpush }, v, subs] = await Promise.all([
      import('web-push'), vapid(),
      only ? Promise.resolve({ data: [only] }) : supabase.from('crm_push_subs').select('endpoint,p256dh,auth,staff_name'),
    ]);
    let list = (subs.data || []).filter((x) => x && x.endpoint);
    if (!only) { const pp = await pushPeople(); list = list.filter((x) => !x.staff_name || (pp.active.has(x.staff_name) && (!pp.view.has(x.staff_name) || (trainers && [...trainers].some((t) => { const k = trKey(x.staff_name); return t && (k === t || (t.length >= 2 && k.length >= 2 && (k.endsWith(t) || t.endsWith(k)))); }))))); } // 명단에서 빠진 직원 폰은 안 보냄
    if (!list.length) return 0;
    const body = JSON.stringify(msg);
    const opt = { vapidDetails: { subject: 'https://the990.co.kr', publicKey: v.publicKey, privateKey: v.privateKey }, TTL: 3600, timeout: 2000 };
    const res = await Promise.allSettled(list.map((x) => webpush.sendNotification({ endpoint: x.endpoint, keys: { p256dh: x.p256dh, auth: x.auth } }, body, opt)));
    const gone = list.filter((x, i) => res[i].status === 'rejected' && [404, 410].includes(res[i].reason && res[i].reason.statusCode)).map((x) => x.endpoint);
    if (gone.length) await supabase.from('crm_push_subs').delete().in('endpoint', gone);
    return res.filter((r) => r.status === 'fulfilled').length;
  } catch (e) { console.error('push', e && e.message); return 0; }
}
async function pushTest({ sub }) {
  const ep = sub && sub.endpoint, k = (sub && sub.keys) || {};
  if (!ep || !k.p256dh || !k.auth) return [400, { error: '알림 정보가 맞지 않아요' }];
  const n = await pushSend({ title: '990crm 출석 알림', body: '이 폰으로 출석 알림이 와요 ✓', tag: 'test' }, { endpoint: ep, p256dh: k.p256dh, auth: k.auth });
  return n ? [200, { ok: true }] : [500, { error: '알림을 보내지 못했어요' }];
}
// 출석 횟수는 하루에 한 번으로 센다 (같은 날 여러 번 들어와도 기록은 다 남고, 세는 건 그날 첫 입장 하나)
function uniqDays(rows) {
  const m = new Map();
  rows.forEach((r) => { const k = `${r.member_id}|${kstDate(r.checked_at)}`; const o = m.get(k); if (!o || r.checked_at < o.checked_at) m.set(k, r); });
  return [...m.values()];
}
const hhmm = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(11, 16); // 한국 시각 19:45
function checkinMessage(name, r) {
  // 브로제이 운톡처럼 줄을 나눠서: 이용권 / 종료일(남은 날)
  const sub = r.sub === '구독 중' || r.sub === '쉬어가기';
  const lines = [];
  if (r.again) lines.push(`오늘 ${r.today_n}번째 입실`);
  if (r.product) lines.push(`이용권: ${r.product}`); // PT 남은 횟수는 아직 정확하지 않아 알림에 안 넣는다
  if (sub) lines.push(`월구독${r.next_billing ? ` · 다음 결제 ${r.next_billing}` : ''}`);
  else if (r.ends_on) lines.push(`종료일: ${r.ends_on}${r.days_left != null ? ` (${r.days_left}일 남음)` : ''}`);
  const head = r.again ? '다시 입실' : `출석${r.first_time ? ' · 첫 방문' : ''}`;
  return { title: `${name}님 ${head} · ${hhmm()}${r.day_total ? ` · 오늘 ${r.day_total}명째` : ''}`, body: lines.join('\n') || '정상 출석', tag: `att-${Date.now()}` };
}

async function checkin({ id }) {
  if (!id) return [400, { error: '필수 정보 누락' }];
  const today = todayKST();
  const { data: m, error } = await supabase.from('crm_members').select('id,name,phone,stage,holding,ends_on,first_started_on,last_attended_on,total_visits,photo_path,subscriber_id,trainer').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!m) return [404, { error: '회원을 찾을 수 없어요' }];
  // 홀딩 중인 회원이 입실하면 홀딩을 풀고(안 쓴 날은 끝나는 날에서 당김) 그대로 입실시킨다
  if (m.holding) {
    const [hc, hb] = await holdEnd({ member_id: id, staff: '입실', auto: true });
    if (hc !== 200) { const u = await supabase.from('crm_members').update({ holding: false }).eq('id', id); if (u.error) throw u.error; } // 홀딩 기록 없이 표시만 남아 있던 경우
    await later(pushSend({ title: `${m.name}님 홀딩 중 입실 · ${hhmm()}`, body: '입실해서 홀딩을 자동으로 풀었어요. 안 쓴 날은 끝나는 날에서 당겼어요', tag: `hold-${id}` }));
    return checkin({ id });
  }
  const d = decorate(m, today, await subsMap());
  const [passes, recent, photo] = await Promise.all([
    supabase.from('crm_passes').select('product_name,category,status,ends_on,remaining_count,total_count,trainer').eq('member_id', id).in('status', ['사용 중', '예정', '홀딩']),
    supabase.from('crm_attendance').select('checked_at').eq('member_id', id).gte('checked_at', new Date(Date.now() - 31 * DAY).toISOString()).order('checked_at', { ascending: false }),
    photoUrl(m.photo_path),
  ]);
  if (passes.error || recent.error) throw passes.error || recent.error;
  const base = { name: m.name, photo_url: photo, needs_photo: !m.photo_path };
  const rest = d.sub === '쉬어가기'; // 월구독 쉬어가기 중이면 입실을 막고 인포로 (다시 시작은 홈페이지 관리자에서 재시작일을 당긴다)
  if (d.stage === '만료·이탈' || m.holding || rest) {
    const back = rest && d.next_billing ? ` (${mdK(d.next_billing)}부터 다시 시작)` : '';
    const reason = rest ? `지금 쉬어가기 중이에요${back}. 인포에 말씀해 주세요.` : m.holding ? '지금 홀딩 중이에요. 인포에 말씀해 주세요.' : '이용권이 끝났어요. 인포에 말씀해 주세요.';
    await later(pushSend({ title: `⚠ ${m.name}님 입실 시도 · ${hhmm()}`, body: rest ? `월구독 쉬어가기 중인 회원이에요${back}` : m.holding ? '홀딩 중인 회원이에요' : `이용권이 끝난 회원이에요${m.ends_on ? `\n종료일: ${m.ends_on}` : ''}`, tag: `att-${Date.now()}` }));
    return [200, { ...base, blocked: true, reason }];
  }

  // 10분 안에 또 찍은 건 실수로 보고 무시. 같은 날 다시 들어오면 '다시 입실'로 기록은 남기되 출석 횟수는 하루 한 번.
  const last = recent.data[0] ? Date.parse(recent.data[0].checked_at) : 0;
  const dup = Date.now() - last < 10 * 60 * 1000;
  const todayN = recent.data.filter((r) => kstDate(r.checked_at) === today).length;
  const again = todayN > 0;
  if (!dup) {
    const ins = await supabase.from('crm_attendance').insert({ member_id: id, via: '태블릿' });
    if (ins.error) throw ins.error;
    if (!again) {
      const up = await supabase.from('crm_members').update({ last_attended_on: today, total_visits: (m.total_visits || 0) + 1, updated_at: new Date().toISOString() }).eq('id', id);
      if (up.error) throw up.error;
    }
  }
  const month = today.slice(0, 7);
  const thisMonth = new Set(recent.data.map((r) => kstDate(r.checked_at)).filter((d) => d.slice(0, 7) === month).concat([today])).size;
  const pt = passes.data.filter((p) => /PT/.test(p.product_name) || p.category === 'PT');
  const main = passes.data.filter((p) => !pt.includes(p)).sort((a, b) => String(b.ends_on).localeCompare(String(a.ends_on)))[0];
  const out = { ...base, again, days_left: d.days_left, ends_on: d.ends_on, sub: d.sub, next_billing: d.next_billing, product: main ? main.product_name : null,
    pt_left: pt.reduce((a, p) => a + (p.remaining_count || 0), 0), pt_total: pt.reduce((a, p) => a + (p.total_count || 0), 0),
    this_month: thisMonth, first_time: !m.last_attended_on, dup, today_n: todayN + (dup ? 0 : 1),
    // 태블릿 인사말용: 지난 운동 뒤 며칠 만인지, 오늘이 몇 번째 운동인지
    gap_days: m.last_attended_on && m.last_attended_on < today ? daysBetween(m.last_attended_on, today) : null,
    visits: (m.total_visits || 0) + (again || dup ? 0 : 1) };
  if (!dup) {
    // 오늘 입실한 회원 수 (하루 한 명은 한 번만) + 직원 폰 알림 — 서울 서버에서는 태블릿에 먼저 대답하고 뒤에서
    await later((async () => {
      const dc = await supabase.from('crm_members').select('id', { count: 'exact', head: true }).eq('last_attended_on', today);
      const tr = new Set([m.trainer, ...pt.map((p) => p.trainer)].map(trKey).filter(Boolean)); // 프리 트레이너 폰은 담당 회원 입실만 받는다
      await pushSend(checkinMessage(m.name, { ...out, day_total: dc.error ? null : dc.count }), null, tr); // 10분 안에 또 찍은 건 안 보냄
    })());
  }
  return [200, out];
}

// ---------- 직원 출퇴근 (입실 태블릿에서 휴대폰 번호 11자리) ----------
// 그날 처음 = 출근, 출근 중에 또 = 퇴근. 2분 안에 또 누른 건 실수로 보고 무시. 퇴근을 안 찍은 날은 매니저가 출근부에서 고친다.
const minsTxt = (n) => (n >= 60 ? `${Math.floor(n / 60)}시간${n % 60 ? ` ${n % 60}분` : ''}` : `${n}분`);
const minsOf = (r) => (r.in_at && r.out_at ? Math.max(0, Math.round((Date.parse(r.out_at) - Date.parse(r.in_at)) / 60000)) : 0);
const kstHM = (iso) => new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(11, 16);
// 출퇴근 알림은 대표·매니저 폰과 센터폰으로 (폰 주인을 모르는 기존 등록 폰도 받는다)
async function pushToLeads(msg) {
  const [subs, pp] = await Promise.all([supabase.from('crm_push_subs').select('endpoint,p256dh,auth,staff_name'), pushPeople()]);
  const list = (subs.data || []).filter((x) => !x.staff_name || pp.punch.has(x.staff_name));
  await Promise.all(list.map((x) => pushSend(msg, x)));
}
async function staffPunch({ phone }) {
  const d = String(phone || '').replace(/\D/g, '');
  if (!/^010\d{8}$/.test(d)) return [400, { error: '휴대폰 번호 11자리를 눌러주세요' }];
  const st = await supabase.from('crm_staff').select('id,name,role,phone').eq('active', true);
  if (st.error) throw st.error;
  const s = st.data.find((x) => String(x.phone || '').replace(/\D/g, '') === d);
  if (!s) return [404, { error: '직원 명단에 없는 번호예요. 매니저에게 말씀해 주세요.' }];
  const today = todayKST(), now = Date.now();
  const rows = await supabase.from('crm_staff_attendance').select('id,in_at,out_at').eq('staff_id', s.id).eq('work_date', today).order('in_at');
  if (rows.error) throw rows.error;
  const list = rows.data || [];
  let open = list.find((r) => !r.out_at);
  // 자정 넘겨 퇴근: 오늘 기록이 없고 어제 출근이 16시간 안이면 그 기록의 퇴근으로
  if (!list.length) {
    const y = await supabase.from('crm_staff_attendance').select('id,in_at,out_at').eq('staff_id', s.id).eq('work_date', addDaysYMD(today, -1)).is('out_at', null).order('in_at', { ascending: false }).limit(1);
    if (!y.error && y.data && y.data[0] && now - Date.parse(y.data[0].in_at) < 16 * 3600e3) { open = y.data[0]; list.push(open); }
  }
  const lastOut = list.filter((r) => r.out_at).map((r) => Date.parse(r.out_at)).sort().pop() || 0;
  let kind, at = new Date(now).toISOString(), dup = false;
  // 프리 트레이너: 출근만 찍는다. 그날 이미 찍었으면 다시 눌러도 퇴근이 아니라 '출근(이미 찍음)'
  if (isViewRole(s.role)) {
    const td = list.find((r) => r.in_at && kstDate(r.in_at) === today);
    if (td) return [200, { name: s.name, role: s.role || null, kind: '출근', at: td.in_at, dup: true, worked_min: 0 }];
    const ins = await supabase.from('crm_staff_attendance').insert({ staff_id: s.id, work_date: today, in_at: at, via: '태블릿' });
    if (ins.error) throw ins.error;
    await later(pushToLeads({ title: `${s.name}님 출근 · ${kstHM(at)}`, body: s.role || '프리 트레이너', tag: `work-${now}` }));
    return [200, { name: s.name, role: s.role || null, kind: '출근', at, dup: false, worked_min: 0 }];
  }
  if (open && now - Date.parse(open.in_at) < 2 * 60000) { kind = '출근'; at = open.in_at; dup = true; }
  else if (!open && lastOut && now - lastOut < 2 * 60000) { kind = '퇴근'; at = new Date(lastOut).toISOString(); dup = true; }
  else if (open) {
    const u = await supabase.from('crm_staff_attendance').update({ out_at: at }).eq('id', open.id);
    if (u.error) throw u.error;
    open.out_at = at; kind = '퇴근';
  } else {
    const ins = await supabase.from('crm_staff_attendance').insert({ staff_id: s.id, work_date: today, in_at: at, via: '태블릿' });
    if (ins.error) throw ins.error;
    kind = '출근';
  }
  const worked = list.reduce((a, r) => a + minsOf(r), 0);
  if (!dup) await later(pushToLeads({ title: `${s.name}님 ${kind} · ${kstHM(at)}`, body: kind === '퇴근' ? `오늘 총 ${minsTxt(worked)}` : (s.role || '직원'), tag: `work-${now}` }));
  return [200, { name: s.name, role: s.role || null, kind, at, dup, worked_min: worked }];
}
// 입실 태블릿 '직원 호출' → 직원 폰 전체로 알림. 20초 안에 또 누른 건 한 번으로 친다.
async function staffCall() {
  const prev = await supabase.from('crm_settings').select('value').eq('key', 'staff_call').maybeSingle();
  const last = prev.data && prev.data.value && Date.parse(prev.data.value.at) || 0;
  if (Date.now() - last < 20000) return [200, { ok: true, again: true }];
  const at = new Date().toISOString();
  await supabase.from('crm_settings').upsert({ key: 'staff_call', value: { at }, updated_at: at }, { onConflict: 'key' });
  await later(pushSend({ title: `🔔 직원 호출 · ${kstHM(at)}`, body: '입실 태블릿에서 직원을 찾고 있어요', tag: `call-${Date.now()}`, call: true }));
  return [200, { ok: true, again: false }];
}
// 출근부: 한 달 치 기록 + 직원별 근무시간. 퇴근 안 찍은 지난 날 = missing (근무시간에 안 넣음)
async function staffAttendance({ month }) {
  const today = todayKST();
  const ym = /^\d{4}-\d{2}$/.test(String(month || '')) ? month : today.slice(0, 7);
  const [y, m] = ym.split('-').map(Number);
  const from = `${ym}-01`, to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const [st, rows] = await Promise.all([
    supabase.from('crm_staff').select('id,name,role,phone,active').order('created_at'),
    supabase.from('crm_staff_attendance').select('id,staff_id,work_date,in_at,out_at,note,edited_by').gte('work_date', from).lte('work_date', to).order('work_date', { ascending: false }).order('in_at', { ascending: false }),
  ]);
  if (st.error || rows.error) throw st.error || rows.error;
  const byId = Object.fromEntries(st.data.map((x) => [x.id, x]));
  const freeOf = (r) => isViewRole((byId[r.staff_id] || {}).role); // 프리 트레이너는 출근만: 퇴근 미기록·근무 중으로 안 친다
  const recs = rows.data.map((r) => ({ ...r, name: (byId[r.staff_id] || {}).name || '-', minutes: minsOf(r), missing: !r.out_at && r.work_date < today && !freeOf(r), working: !r.out_at && r.work_date === today && !freeOf(r), in_only: freeOf(r) }));
  const staff = st.data.filter((x) => (x.active && x.phone) || recs.some((r) => r.staff_id === x.id)).map((x) => {
    const mine = recs.filter((r) => r.staff_id === x.id);
    return { id: x.id, name: x.name, role: x.role, phone: x.phone, active: x.active, days: new Set(mine.map((r) => r.work_date)).size, minutes: mine.reduce((a, r) => a + r.minutes, 0), missing: mine.filter((r) => r.missing).length, working: mine.some((r) => r.working) };
  });
  return [200, { month: ym, today, staff, rows: recs }];
}
// 출근부 고치기·추가·지우기 (시각은 한국 시각 HH:MM)
async function staffAttendanceSave({ id, staff_id, work_date, in_time, out_time, remove, staff }) {
  const by = staff ? String(staff).slice(0, 20) : null;
  if (remove) {
    if (!id) return [400, { error: '필수 정보 누락' }];
    const { error } = await supabase.from('crm_staff_attendance').delete().eq('id', id);
    if (error) throw error;
    return [200, { ok: true }];
  }
  const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
  let day = work_date, sid = staff_id;
  if (id) {
    const cur = await supabase.from('crm_staff_attendance').select('staff_id,work_date').eq('id', id).maybeSingle();
    if (cur.error) throw cur.error;
    if (!cur.data) return [404, { error: '기록을 찾을 수 없어요' }];
    day = cur.data.work_date; sid = cur.data.staff_id;
  }
  if (!isDate(day) || !sid) return [400, { error: '날짜와 직원을 골라주세요' }];
  if (!hm.test(String(in_time || ''))) return [400, { error: '출근 시각을 확인해주세요' }];
  if (out_time && !hm.test(String(out_time))) return [400, { error: '퇴근 시각을 확인해주세요' }];
  const inAt = new Date(`${day}T${in_time}:00+09:00`).toISOString();
  let outAt = out_time ? new Date(`${day}T${out_time}:00+09:00`).toISOString() : null;
  if (outAt && outAt <= inAt) outAt = new Date(Date.parse(outAt) + DAY).toISOString(); // 자정 넘긴 퇴근
  const row = { in_at: inAt, out_at: outAt, edited_by: by };
  const q = id ? supabase.from('crm_staff_attendance').update(row).eq('id', id) : supabase.from('crm_staff_attendance').insert({ ...row, staff_id: sid, work_date: day, via: '직접 입력' });
  const { error } = await q;
  if (error) throw error;
  return [200, { ok: true }];
}

// 첫 입실 사진 (태블릿 카메라). jpeg base64, 1MB 이하
async function photoUpload({ id, image }) {
  if (!id || typeof image !== 'string') return [400, { error: '필수 정보 누락' }];
  const b64 = image.replace(/^data:image\/jpeg;base64,/, '');
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 2000 || buf.length > 1024 * 1024 || buf[0] !== 0xff || buf[1] !== 0xd8) return [400, { error: '사진 형식이 맞지 않아요' }];
  const { data: m, error } = await supabase.from('crm_members').select('id').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!m) return [404, { error: '회원을 찾을 수 없어요' }];
  const path = `${id}.jpg`;
  const up = await supabase.storage.from(PHOTO_BUCKET).upload(path, buf, { contentType: 'image/jpeg', upsert: true });
  if (up.error) throw up.error;
  PHOTO_URLS.delete(path); // 새로 찍은 사진이 바로 보이게
  const u = await supabase.from('crm_members').update({ photo_path: path, photo_taken_at: new Date().toISOString() }).eq('id', id);
  if (u.error) throw u.error;
  return [200, { success: true, photo_url: await photoUrl(path) }];
}

// ---------- 프리 트레이너: 사람 탭만 보는 계정 (보기 전용) ----------
// 직책에 '프리'가 들어간 직원 = 본인 폰 번호 + 대표가 정해 준 4자리 비밀번호로 로그인. 고치는 요청은 서버에서 막는다.
// 직원에서 빼거나, 직책을 바꾸거나, 비밀번호를 새로 정하면 그 사람의 로그인은 바로 풀린다.
const VIEW_PINS_KEY = 'view_pins', VIEW_FAIL_KEY = 'view_fail';
const isViewRole = (r) => /프리/.test(r || '');
const VIEW_OK = ['rev', 'viewMe', 'members', 'member', 'memberAttendance', 'lockerBoard', 'staffList', 'dashboard', 'pushKey', 'pushWho', 'pushSubscribe', 'pushTest']; // 문의·PT 목록은 안 보여 준다. 알림은 본인 폰으로만
const vpHash = (pin) => { const salt = crypto.randomBytes(12).toString('base64url'); return `${salt}$${crypto.scryptSync(String(pin), salt, 32).toString('base64url')}`; };
const vpMatch = (pin, h) => { const [salt, key] = String(h || '').split('$'); if (!salt || !key) return false; const a = crypto.scryptSync(String(pin), salt, 32), b = Buffer.from(key, 'base64url'); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const vpTag = (h) => crypto.createHash('sha256').update(String(h)).digest('base64url').slice(0, 12);
async function settingObj(key) { const r = await supabase.from('crm_settings').select('value').eq('key', key).maybeSingle(); if (r.error) throw r.error; return r.data && r.data.value && typeof r.data.value === 'object' ? r.data.value : {}; }
async function settingPut(key, value) { const { error } = await supabase.from('crm_settings').upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' }); if (error) throw error; }
async function viewLogin({ phone, pin }) {
  const d = String(phone || '').replace(/\D/g, ''), p = String(pin || '');
  if (!/^010\d{8}$/.test(d) || !/^\d{4}$/.test(p)) return [400, { error: '폰 번호 11자리와 비밀번호 4자리를 넣어주세요' }];
  const now = Date.now();
  const fail = Object.fromEntries(Object.entries(await settingObj(VIEW_FAIL_KEY)).filter(([, v]) => v && now - v.at < 10 * 60000)); // 10분 지난 건 잊는다
  if (fail[d] && fail[d].n >= 5) return [429, { error: '비밀번호를 여러 번 틀렸어요. 10분 뒤에 다시 해주세요' }];
  const [st, pins] = await Promise.all([supabase.from('crm_staff').select('id,name,role,phone').eq('active', true), settingObj(VIEW_PINS_KEY)]);
  if (st.error) throw st.error;
  const s = (st.data || []).find((x) => isViewRole(x.role) && String(x.phone || '').replace(/\D/g, '') === d);
  const h = s && pins[s.id];
  if (!h || !vpMatch(p, h)) {
    await settingPut(VIEW_FAIL_KEY, { ...fail, [d]: { n: (fail[d] ? fail[d].n : 0) + 1, at: now } });
    await new Promise((r) => setTimeout(r, 800));
    return [401, { error: '번호나 비밀번호가 맞지 않아요' }];
  }
  if (fail[d]) { delete fail[d]; await settingPut(VIEW_FAIL_KEY, fail); }
  const t = await issueToken(supabase, { hours: 30 * 24, scope: `view|${s.id}|${vpTag(h)}` });
  return [200, { ...t, view: { name: s.name, role: s.role } }];
}
// 대표·매니저 화면에서 프리 트레이너 비밀번호 정하기 (pin 비우면 로그인 막기)
async function viewPinSet({ id, pin }) {
  const st = await supabase.from('crm_staff').select('id,name,role,active').eq('id', String(id || '')).maybeSingle();
  if (st.error) throw st.error;
  if (!st.data || !st.data.active) return [404, { error: '직원을 찾지 못했어요' }];
  if (!isViewRole(st.data.role)) return [400, { error: '직책이 프리 트레이너인 분만 정할 수 있어요' }];
  const p = pin == null ? '' : String(pin);
  if (p && !/^\d{4}$/.test(p)) return [400, { error: '비밀번호는 숫자 4자리로 해주세요' }];
  const pins = await settingObj(VIEW_PINS_KEY);
  if (p) pins[st.data.id] = vpHash(p); else delete pins[st.data.id];
  await settingPut(VIEW_PINS_KEY, pins);
  OK_TOKENS.clear();
  return [200, { success: true, pin: !!p }];
}

// 로그인 확인은 같은 서버에서 1분 동안 기억 (매번 DB에 비밀번호를 다시 묻지 않게)
// 돌려주는 값: null(로그인 안 됨) | { view: null }(전체) | { view: 직원 id, name }(프리 트레이너 보기 전용)
const OK_TOKENS = new Map();
const tokScope = (tk) => { try { return JSON.parse(Buffer.from(String(tk).split('.')[0], 'base64url').toString()).scope || null; } catch (e) { return null; } };
async function tokenOk(tk) {
  if (!tk) return null;
  const t = OK_TOKENS.get(tk);
  if (t && Date.now() - t.at < 60000) return t.who;
  const sc = tokScope(tk);
  let who = null;
  if (typeof sc === 'string' && sc.startsWith('view|')) {
    if (!(await verifyToken(supabase, tk, { scopes: [sc] }))) return null;
    const [, sid, tag] = sc.split('|');
    const [st, pins] = await Promise.all([supabase.from('crm_staff').select('id,name,role,active').eq('id', sid).maybeSingle(), settingObj(VIEW_PINS_KEY)]);
    if (st.error) throw st.error;
    if (!st.data || !st.data.active || !isViewRole(st.data.role) || !pins[sid] || vpTag(pins[sid]) !== tag) return null;
    who = { view: sid, name: st.data.name };
  } else {
    if (!(await verifyToken(supabase, tk, { scopes: ['crm'] }))) return null;
    who = { view: null };
  }
  if (OK_TOKENS.size > 200) OK_TOKENS.clear(); OK_TOKENS.set(tk, { at: Date.now(), who });
  return who;
}

const ACTIONS = { rev, subAttend, subAttendStats, subPhotos, dashboard, subList, members, member, memberAttendance, renewEngine, renewCheck, todayQueue, contactUpdate, holdStart, holdEnd, holdAdd, holdEdit, passExtend, smsTemplates, smsTemplatesSave, memberInfo, refundContext, passRefund, leadPin, kioskUpgrade, doneLog, crewPay, ledgerExport, lockerReclaim, lockerPlace, lockerCode, lockerMove, memberMemo, attendAdd, attendRemove, eventDelete, eventEdit, salesDays, lockerBoard, kioskRegister, checkinFind, checkin, photoUpload, staffPunch, staffCall, staffAttendance, staffAttendanceSave,
  taskDone, taskUndo, staffList, staffAdd, staffRemove, staffRestore, financeGet, financeSave, salesYear, subSearch, subLink, staffUpdate, rolesSave, report, memoAdd, inquiryAdd, inquiryList, inquiryUpdate, ptBoard, revenue, msgRules, msgRulesSave, ptSession, ptAssign, ptSetLeft, notionSync, passUpdate, paymentMethod, staffOrder, roleColor, viewPinSet, viewMe: async () => [200, {}], taskSnooze, reportV2, attendanceDay, pushKey, pushSubscribe, pushTest, pushWho, products, register, registerUndo, regInquiries, subLocker, reportPush };
const KIOSK_OK = ['checkinFind', 'checkin', 'photoUpload', 'staffPunch', 'staffCall', 'kioskUpgrade'];
// ---------- 다른 기기에도 바로 보이게: '마지막으로 바뀐 시각' ----------
// 회원·이용권·출석·락커·할 일처럼 화면에 보이는 것이 바뀌는 요청이 끝나면 바뀐 시각을 DB에 한 줄 남긴다.
// 열려 있는 CRM 화면은 10초마다 이 시각만 가볍게 묻고(rev), 달라졌으면 보고 있던 화면을 조용히 다시 불러온다.
// 서버 여러 대가 저마다 잠깐 기억해 둔 목록도, 더 새로운 시각을 보는 순간 비운다.
const CHANGES = new Set(['contactUpdate', 'holdStart', 'holdEnd', 'holdAdd', 'holdEdit', 'passExtend', 'memberInfo', 'passRefund', 'crewPay', 'lockerReclaim', 'lockerPlace', 'lockerCode', 'lockerMove', 'memberMemo', 'attendAdd', 'attendRemove', 'eventDelete', 'eventEdit',
  'kioskRegister', 'checkin', 'photoUpload', 'staffPunch', 'staffAttendanceSave', 'taskDone', 'taskUndo', 'subLink', 'memoAdd', 'inquiryAdd', 'inquiryUpdate', 'ptSession', 'ptAssign', 'ptSetLeft', 'passUpdate', 'paymentMethod', 'taskSnooze', 'register', 'registerUndo', 'subLocker']);
let REV_SEEN = 0;
function seeRev(t) { t = Number(t) || 0; if (t > REV_SEEN && t < Date.now() + 60000) { REV_SEEN = t; clearCache(); } }
async function bumpRev(t) {
  const { error } = await supabase.from('crm_settings').upsert({ key: 'rev', value: { t }, updated_at: new Date(t).toISOString() }, { onConflict: 'key' });
  if (error) console.error('bumpRev', error.message);
}
async function rev() {
  const t = await memo('rev', 2000, async () => { const r = await supabase.from('crm_settings').select('value').eq('key', 'rev').maybeSingle(); return r.data && r.data.value ? Number(r.data.value.t) || 0 : 0; });
  seeRev(t);
  return [200, { t }];
}
const WRITES = ['viewPinSet', 'checkin', 'photoUpload', 'taskDone', 'taskUndo', 'staffAdd', 'staffUpdate', 'staffRemove', 'staffRestore', 'financeSave', 'subLink', 'rolesSave', 'memoAdd', 'inquiryAdd', 'inquiryUpdate', 'msgRulesSave', 'ptSession', 'ptAssign', 'ptSetLeft', 'notionSync', 'passUpdate', 'paymentMethod', 'staffOrder', 'roleColor', 'taskSnooze', 'pushSubscribe', 'pushTest', 'register', 'registerUndo', 'subLocker', 'reportPush'];

export default async function handler(req, res) {
  cors(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method === 'GET' && req.query && req.query.cron === 'notion') {
    if (!process.env.CRON_SECRET || req.headers['authorization'] !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'unauthorized' });
    try { const [code, body] = await notionSync({ force: true }); return res.status(code).json(body); } catch (e) { console.error('notion cron', e); return res.status(500).json({ error: '서버 오류' }); }
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  let params = req.body || {};
  if (typeof params === 'string') { try { params = JSON.parse(params); } catch (e) { params = {}; } }
  // 서버 깨우기 (영업시간 1분마다 DB 예약 작업이 부른다): DB 연결과 태블릿 열쇠를 미리 데워 둔다
  if (params.action === 'ping') { try { await kioskSecret(); } catch (e) {} return res.status(200).json({ ok: true }); }
  // 브로제이 출석 가져오기: 브로제이 화면에서 바로 보내므로 로그인 대신 한 번 쓰는 가져오기 키로 확인
  if (params.action === 'brojImport') {
    try { const [code, body] = await brojImport(params); return res.status(code).json(body); } catch (e) { console.error('brojImport', e); return res.status(500).json({ error: '서버 오류' }); }
  }
  // 로그인: 서울 서버에서도 바로 받는다 (미국 서버까지 안 가서 첫 화면이 빨라진다). 토큰은 두 서버가 같이 쓴다.
  if (params.action === 'login') {
    try {
      if (!(await passwordConfigured(supabase))) return res.status(503).json({ error: '비밀번호 설정 없음' });
      if (!(await checkPassword(supabase, params.password))) { await new Promise((r) => setTimeout(r, 800)); return res.status(401).json({ error: '비밀번호가 올바르지 않습니다.' }); }
      // '이 기기에서 로그인 유지': CRM 전용 30일 토큰. 비밀번호를 바꾸면 바로 풀린다
      return res.status(200).json(await issueToken(supabase, params.remember ? { hours: 30 * 24, scope: 'crm' } : {}));
    } catch (e) { console.error('login', e); return res.status(500).json({ error: '서버 오류' }); }
  }
  // 프리 트레이너 로그인 (폰 번호 + 4자리)
  if (params.action === 'viewLogin') {
    try { const [code, body] = await viewLogin(params); return res.status(code).json(body); } catch (e) { console.error('viewLogin', e); return res.status(500).json({ error: '서버 오류' }); }
  }
  if (params.action === 'cron') {
    try { const [code, body] = await cronRun(params); if (code === 200 && params.job === 'nightly') { clearCache(); await bumpRev(Date.now()); } /* 자정에 단계·상태가 바뀌면 켜 둔 화면도 새로 */ return res.status(code).json(body); } catch (e) { console.error('cron', params.job, e); return res.status(500).json({ error: '서버 오류' }); }
  }
  if (params.action === 'photoImport') {
    try { const [code, body] = await photoImport(params); return res.status(code).json(body); } catch (e) { console.error('photoImport', e); return res.status(500).json({ error: '서버 오류' }); }
  }
  if (params.action === 'tossTx') {
    try { const [code, body] = await tossTx(params); return res.status(code).json(body); } catch (e) { console.error('tossTx', e); return res.status(500).json({ error: '서버 오류' }); }
  }
  if (params.action === 'attendanceImport') {
    try { const [code, body] = await attendanceImport(params); return res.status(code).json(body); } catch (e) { console.error('attendanceImport', e); return res.status(500).json({ error: '서버 오류' }); }
  }
  const fn = ACTIONS[params.action];
  if (!fn) return res.status(400).json({ error: '알 수 없는 요청' });
  // 입실 태블릿은 열쇠를 본문(_k)에 담아 보낸다 → 브라우저의 사전 확인(OPTIONS) 왕복이 없어서 빠르다
  const tk = bearer(req) || (KIOSK_OK.includes(params.action) && typeof params._k === 'string' ? params._k : null);
  const kiosk = KIOSK_OK.includes(params.action) && await isKioskAny(tk);
  const who = kiosk ? { view: null } : await tokenOk(tk);
  if (!who) return res.status(401).json({ error: '로그인이 필요해요' });
  // 프리 트레이너(보기 전용): 사람 탭에서 보는 요청만. 고치는 요청·매출은 막는다
  if (who.view && !VIEW_OK.includes(params.action)) return res.status(403).json({ error: '보기 전용 계정이라 고칠 수 없어요' });
  if (params.action === 'viewMe') return res.status(200).json({ view: !!who.view, name: who.name || null });
  if (who.view && params.action === 'pushSubscribe') params = { ...params, staff: who.name, pin: undefined }; // 프리 트레이너 폰 = 본인 이름으로만 등록
  try {
    const t0 = Date.now();
    if (params.rev) seeRev(params.rev); // 화면이 알고 있는 '바뀐 시각'이 더 새로우면, 기억해 둔 목록을 비우고 새로 읽는다
    let [code, body] = await fn(params);
    if (who.view && code === 200 && body && typeof body === 'object') {
      if (params.action === 'dashboard') body = { ...body, sales: null, workMissing: [] }; // 매출 합계·직원 근무는 빼고 보낸다
      if (params.action === 'lockerBoard' && Array.isArray(body.lockers)) body = { ...body, lockers: body.lockers.map(({ code, code_at, ...x }) => x) }; // 락커 비밀번호는 빼고
      if (params.action === 'staffList' && Array.isArray(body.staff)) body = { ...body, staff: body.staff.map(({ phone, view_pin, ...x }) => x) }; // 직원 폰 번호는 빼고
    }
    if (params.action !== 'rev') console.log(`[시간] ${params.action} ${Date.now() - t0}ms`); // 어느 화면이 느린지 기록에서 본다
    // 바뀌는 요청이 잘 끝났으면 바뀐 시각을 남긴다 (노션 가져오기는 실제로 가져왔을 때만). 서울 서버는 대답을 먼저 보내고 뒤에서 남긴다.
    const changed = code === 200 && (CHANGES.has(params.action) || (params.action === 'notionSync' && body && body.connected && !body.skipped));
    if (changed) {
      const t = Date.now(); REV_SEEN = Math.max(REV_SEEN, t); clearCache();
      await later(bumpRev(t));
      if (body && typeof body === 'object' && !Array.isArray(body)) return res.status(code).json({ ...body, _rev: t });
    }
    return res.status(code).json(body);
  } catch (e) {
    console.error('crm', params.action, e);
    return res.status(500).json({ error: '서버 오류' });
  }
}
