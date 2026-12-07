// /print — 일기 제본 PDF 생성 (관리자 전용)
//
// 흐름: 관리자 로그인 → 사용자 아이디 입력 → 일기 현황·견적 확인 → PDF 생성·다운로드
//       → (여러 명이면 묶음에 담기) → 결제 링크를 만들어 고객에게 보낸다.
//
// **관리자는 결제하지 않는다.** PDF 는 우리 버킷에 보관만 하고(스위트북에는 안 보낸다),
// 고객이 링크에서 배송지를 넣고 결제하면 그때 서버가 스위트북에 올리고 주문한다.
//
// /shop 처럼 공개 라우트지만, 심스페이스 일기 서버 관리자 계정으로만 들어올 수 있다.
// 서버(api/print/login.py)가 허용목록으로 한 번 더 거른다 — 일기 조회 API가 대상
// 사용자를 요청 본문의 username으로 정하기 때문에 화면 단속만으로는 부족하다.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, BookOpen, CalendarClock, CalendarDays, CheckCircle2, Copy, Download, FileText, Link2, Loader2, LogOut, Package, PackagePlus, RefreshCw, Scissors, Search, Trash2, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import { StatCard } from '@/components/StatCard';
import {
  fetchStats, formatWon, formatYm, generateVolume, loadSession, login,
  requote, saveSession, SPLIT_MODE_LABEL,
  type DiaryStats, type GeneratedFile, type PrintSession, type Quote,
  createPayLink, listHeldOrders, payLinkUrl, submitHeldOrder, viewPayLink,
  type HeldOrder,
  type SplitMode,
  type Vendor,
} from '@/lib/print';
import {
  addSentLink, addToBundle, bundleTotals, loadBundle, loadSentLinks, makeBundleItem,
  payLinkPeople, removeFromBundle, saveBundle, saveSentLinks, setSentStatus,
  type BundleItem, type SentLink,
} from '@/lib/printBundle';

export default function Print() {
  const [session, setSession] = useState<PrintSession | null>(() => loadSession());

  // 로그인
  const [adminId, setAdminId] = useState('');
  const [adminPw, setAdminPw] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);

  // 조회
  const [target, setTarget] = useState('');
  const [loading, setLoading] = useState(false);
  const [stats, setStats] = useState<DiaryStats | null>(null);

  // 구간·분책
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  const [splits, setSplits] = useState<string[]>([]);
  // 자동 분권 방식 — 최저가(기본) / 균등. 분책 경계를 직접 지정하면 무시된다.
  const [splitMode, setSplitMode] = useState<SplitMode>('cheapest');
  // 제작 업체는 스위트북 하나다(2026-12 뚝딱샵 중단). 서버 계산 코드는 업체를 받으므로
  // 값은 그대로 넘긴다.
  const vendor: Vendor = 'sweetbook';
  // 일기가 최소 분량(50페이지)에 모자랄 때 뒤를 백지로 채워 만들지. 사용자가 고른다.
  const [allowPadding, setAllowPadding] = useState(false);
  // 비밀글 포함 여부. 기본 포함 — 본인 일기를 본인 책으로 만드는 것이므로.
  const [includeSecret, setIncludeSecret] = useState(true);
  // 로그인 계정 본인의 일기인지. 남의 일기면 비밀글 기본값과 안내 문구가 달라진다.
  const [isOwnDiary, setIsOwnDiary] = useState(true);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [showSplitEditor, setShowSplitEditor] = useState(false);

  // 생성
  const [generating, setGenerating] = useState(false);
  const [progress, setProgress] = useState('');
  const [files, setFiles] = useState<GeneratedFile[]>([]);

  // 묶음 — 여러 사용자의 PDF 를 결제 링크 하나(배송지 하나)로 보낸다.
  const [bundle, setBundle] = useState<BundleItem[]>(() => loadBundle());
  const bundleSum = useMemo(() => bundleTotals(bundle), [bundle]);

  // 결제 링크 — 만든 직후 보여 줄 링크와, 지금까지 보낸 링크 목록
  const [linking, setLinking] = useState<'single' | 'bundle' | null>(null);
  const [createdLink, setCreatedLink] = useState<SentLink | null>(null);
  const [sentLinks, setSentLinks] = useState<SentLink[]>(() => loadSentLinks());
  const [checking, setChecking] = useState<string | null>(null);

  // 결제 완료 · 제작 대기 — 충전금이 모자라 스위트북 주문이 아직 안 들어간 주문
  const [held, setHeld] = useState<{ creditBalance: number | null; orders: HeldOrder[] } | null>(null);
  const [submitting, setSubmitting] = useState<string | null>(null);
  const adminTicket = session?.adminTicket ?? null;

  const loadHeld = useCallback(async () => {
    if (!adminTicket) return;
    try {
      const res = await listHeldOrders(adminTicket);
      setHeld({ creditBalance: res.creditBalance, orders: res.orders ?? [] });
    } catch {
      // 목록을 못 읽어도 나머지 화면은 그대로 쓴다.
      setHeld(null);
    }
  }, [adminTicket]);

  useEffect(() => { void loadHeld(); }, [loadHeld]);

  async function submitHeld(o: HeldOrder) {
    if (!adminTicket) return;
    setSubmitting(o.orderRef);
    try {
      await submitHeldOrder(adminTicket, o.orderRef);
      toast.success(`${o.orderRef} 제작 주문을 넣었습니다.`);
      await loadHeld();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '제작 주문을 넣지 못했습니다.', { duration: 15000 });
    } finally {
      setSubmitting(null);
    }
  }

  function updateBundle(next: BundleItem[]) {
    setBundle(next);
    saveBundle(next);
  }

  // 스위트북 책이 다 올라간 상태여야 주문할 수 있다
  // 결제 링크로 보낼 수 있는 상태 — 모든 권의 PDF 가 우리 버킷에 보관돼 있어야 한다
  const heldPaths = files.map(f => f.held?.path).filter(Boolean) as string[];
  const canLink = files.length > 0 && heldPaths.length === files.length;
  // 지금 화면의 책이 이미 바구니에 들어 있는지 (같은 책을 두 번 담지 않게)
  const inBundle = heldPaths.length > 0 && bundle.some(i => i.volumes.some(v => heldPaths.includes(v.held.path)));

  const monthsInRange = useMemo(() => {
    if (!stats || !range) return [];
    return stats.monthly.filter(m => m.ym >= range.from && m.ym <= range.to);
  }, [stats, range]);

  const maxCount = useMemo(
    () => monthsInRange.reduce((acc, m) => Math.max(acc, m.count), 0),
    [monthsInRange],
  );

  async function handleLogin() {
    if (!adminId.trim() || !adminPw) {
      toast.error('아이디와 비밀번호를 입력해주세요.');
      return;
    }
    setLoggingIn(true);
    try {
      const s = await login(adminId.trim(), adminPw);
      setSession(s);
      saveSession(s);
      setAdminPw('');
      toast.success(`${s.name || s.username}님, 환영합니다.`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '로그인에 실패했습니다.');
    } finally {
      setLoggingIn(false);
    }
  }

  function handleLogout() {
    setSession(null);
    saveSession(null);
    resetQuery();
    setAdminId('');
    setAdminPw('');
  }

  function resetQuery() {
    setStats(null);
    setRange(null);
    setSplits([]);
    setQuote(null);
    setFiles([]);
    setProgress('');
    setShowSplitEditor(false);
    setAllowPadding(false);
  }

  async function handleSearch() {
    if (!session) return;
    if (!target.trim()) {
      toast.error('조회할 사용자 아이디를 입력해주세요.');
      return;
    }
    setLoading(true);
    resetQuery();
    try {
      const s = await fetchStats(session.token, target.trim(), splitMode, vendor);
      setStats(s);
      // 비밀글 기본값은 '포함'. 남의 일기를 뽑는 경우(슈퍼유저 권한)에도 기본은 같고,
      // 대신 안내 문구를 바꿔 포함 여부를 의식적으로 고르게 한다.
      setIsOwnDiary(
        s.username.trim().toLowerCase() === session.username.trim().toLowerCase(),
      );
      if (s.monthly.length > 0) {
        setRange({ from: s.monthly[0].ym, to: s.monthly[s.monthly.length - 1].ym });
        setQuote(s.quote);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : '조회에 실패했습니다.';
      toast.error(message);
      // 토큰 만료면 다시 로그인시킨다.
      if (message.includes('만료') || message.includes('로그인이 필요')) handleLogout();
    } finally {
      setLoading(false);
    }
  }

  /** 구간·분책 경계·분권 방식이 바뀌면 견적만 다시 계산한다(일기 재조회 없음). */
  async function refreshQuote(
    next: { from: string; to: string }, nextSplits: string[], mode: SplitMode = splitMode,
    withSecret: boolean = includeSecret, pad: boolean = allowPadding,
  ) {
    if (!stats) return;
    setQuoting(true);
    setFiles([]);
    try {
      const inRange = nextSplits.filter(ym => ym >= next.from && ym <= next.to);
      // 비밀글을 빼면 월별 편수가 달라져 분권·가격이 모두 달라진다.
      // 서버가 두 집계를 다 내려주므로 일기를 다시 조회하지 않는다.
      const monthly = withSecret ? stats.monthly : (stats.monthlyPublic ?? stats.monthly);
      const q = await requote(
        monthly, next.from, next.to, inRange.length ? inRange : undefined, mode, vendor, pad,
      );
      setQuote(q);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '견적 계산에 실패했습니다.');
    } finally {
      setQuoting(false);
    }
  }

  function changeRange(part: 'from' | 'to', ym: string) {
    if (!range) return;
    let next = { ...range, [part]: ym };
    if (next.from > next.to) next = part === 'from' ? { from: ym, to: ym } : { from: ym, to: ym };
    setRange(next);
    const kept = splits.filter(s => s >= next.from && s < next.to);
    setSplits(kept);
    void refreshQuote(next, kept);
  }

  function toggleSplit(ym: string) {
    if (!range) return;
    const next = splits.includes(ym) ? splits.filter(s => s !== ym) : [...splits, ym].sort();
    setSplits(next);
    void refreshQuote(range, next);
  }

  function changeSplitMode(mode: SplitMode) {
    if (mode === splitMode) return;
    setSplitMode(mode);
    // 분책 경계를 직접 지정한 상태면 자동 분권이 적용되지 않으므로 경계를 비운다.
    setSplits([]);
    if (range) void refreshQuote(range, [], mode);
  }

  function changeAllowPadding(next: boolean) {
    if (next === allowPadding) return;
    setAllowPadding(next);
    if (range) void refreshQuote(range, splits, splitMode, includeSecret, next);
  }

  function changeIncludeSecret(next: boolean) {
    if (next === includeSecret) return;
    setIncludeSecret(next);
    if (range) void refreshQuote(range, splits, splitMode, next);
  }

  async function handleGenerate() {
    if (!session || !stats || !quote || !quote.printable) return;
    setGenerating(true);
    setFiles([]);
    const made: GeneratedFile[] = [];
    try {
      for (const v of quote.volumes) {
        setProgress(`${quote.volumes.length}권 중 ${v.volume}권 만드는 중… (${v.pages}페이지)`);
        const file = await generateVolume(
          session.token, stats.username, v.from, v.to, includeSecret, vendor,
          // hold — 스위트북에 올리지 않고 보관만 한다. 고객이 결제하면 그때 올린다.
          { volume: v.volume, volumeCount: quote.volumes.length, name: stats.name, hold: true },
        );
        made.push(file);
        setFiles([...made]);
      }
      setProgress('');
      toast.success(`PDF ${made.length}권을 만들었습니다.`);
      // 한 권이면 바로 받게 해준다. 여러 권을 동시에 열면 브라우저가 막는다.
      if (made.length === 1) triggerDownload(made[0]);
    } catch (e) {
      setProgress('');
      toast.error(e instanceof Error ? e.message : 'PDF 생성에 실패했습니다.');
    } finally {
      setGenerating(false);
    }
  }

  function currentItem(): BundleItem | null {
    if (!stats || !quote) return null;
    return makeBundleItem({ username: stats.username, name: stats.name, includeSecret, quote, files });
  }

  /**
   * 결제 링크를 만든다. 서버가 페이지 수로 금액을 다시 매겨 서명한다.
   * 링크로 보낸 책은 바구니에서 뺀다 — 같은 책이 링크 두 개로 나가면 두 번 주문될 수 있다.
   */
  async function makeLink(source: 'single' | 'bundle') {
    if (!session) return;
    if (!session.adminTicket) {
      toast.error('결제 링크 기능이 새로 생겨 다시 로그인해야 합니다.');
      handleLogout();
      return;
    }
    let items: BundleItem[];
    if (source === 'bundle') {
      items = bundle;
    } else {
      const it = currentItem();
      if (!it) {
        toast.error('보관되지 않은 권이 있어 링크를 만들 수 없습니다. PDF 를 다시 만들어 주세요.');
        return;
      }
      items = [it];
    }
    if (!items.length) return;

    setLinking(source);
    try {
      const res = await createPayLink(session.adminTicket, payLinkPeople(items));
      const link: SentLink = {
        orderRef: res.orderRef, token: res.token, url: payLinkUrl(res.token),
        names: res.people, books: res.books, amount: res.totalAmount, env: res.env,
        createdAt: new Date().toISOString(), expiresAt: res.expiresAt, status: 'unpaid',
      };
      const nextSent = addSentLink(sentLinks, link);
      setSentLinks(nextSent);
      saveSentLinks(nextSent);
      const sentUsers = new Set(items.map(i => i.username));
      updateBundle(bundle.filter(i => !sentUsers.has(i.username)));
      setCreatedLink(link);
      if (source === 'single') { resetQuery(); setTarget(''); }
    } catch (e) {
      const msg = e instanceof Error ? e.message : '결제 링크를 만들지 못했습니다.';
      toast.error(msg, { duration: 15000 });
      if (msg.includes('다시 로그인')) handleLogout();
    } finally {
      setLinking(null);
    }
  }

  async function copyLink(link: SentLink) {
    try {
      await navigator.clipboard.writeText(link.url);
      toast.success('결제 링크를 복사했습니다. 고객에게 보내 주세요.');
    } catch {
      toast.error('복사하지 못했습니다. 링크를 직접 선택해 복사해 주세요.');
    }
  }

  /** 고객이 결제했는지 확인한다 — 고객 화면과 같은 조회를 쓴다. */
  async function checkLink(link: SentLink) {
    setChecking(link.orderRef);
    let status: SentLink['status'] = 'unpaid';
    try {
      const v = await viewPayLink(link.token);
      status = v.paid ? 'paid' : 'unpaid';
      toast.message(v.paid ? `${link.orderRef} 결제·주문 완료` : `${link.orderRef} 아직 결제 전입니다`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '확인하지 못했습니다.';
      if (msg.includes('만료') || msg.includes('쓸 수 없습니다')) status = 'expired';
      toast.error(msg);
    } finally {
      const next = setSentStatus(sentLinks, link.orderRef, status);
      setSentLinks(next);
      saveSentLinks(next);
      setChecking(null);
    }
  }

  function removeSentLink(orderRef: string) {
    const next = sentLinks.filter(l => l.orderRef !== orderRef);
    setSentLinks(next);
    saveSentLinks(next);
  }

  /** 방금 만든 책을 묶음 바구니에 담고, 다음 사용자를 조회할 수 있게 화면을 비운다. */
  function addCurrentToBundle() {
    const item = currentItem();
    if (!item) {
      toast.error('보관되지 않은 권이 있어 담을 수 없습니다. PDF 를 다시 만들어 주세요.');
      return;
    }
    const res = addToBundle(bundle, item);
    updateBundle(res.items);
    toast.success(
      res.replaced
        ? `${item.name}님 책을 새로 만든 책으로 바꿔 담았습니다.`
        : `${item.name}님 책 ${item.volumes.length}권을 묶음에 담았습니다. 다음 사용자를 조회하세요.`,
    );
    resetQuery();
    setTarget('');
  }

  function downloadUrl(file: GeneratedFile) {
    // Supabase signed URL에 download 파라미터를 붙이면 브라우저가 저장한다.
    return `${file.url}&download=${encodeURIComponent(file.name)}`;
  }

  function triggerDownload(file: GeneratedFile) {
    const a = document.createElement('a');
    a.href = downloadUrl(file);
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  return (
    <div className="min-h-screen bg-muted/20">
      <header className="bg-white border-b sticky top-0 z-30">
        <div className="max-w-3xl mx-auto px-4 h-14 flex items-center">
          <Link to="/shop" className="flex items-center gap-2 text-sm hover:text-primary">
            <ArrowLeft className="h-4 w-4" />스토어
          </Link>
          <span className="flex-1 text-center font-bold">일기 제본 PDF 생성</span>
          <span className="w-16 flex justify-end">
            {session && (
              <button onClick={handleLogout} title="로그아웃"
                className="text-muted-foreground hover:text-foreground">
                <LogOut className="h-4 w-4" />
              </button>
            )}
          </span>
        </div>
      </header>

      <main className="max-w-3xl mx-auto px-4 py-8 space-y-6">
        {/* 프리뷰 주소와 운영 주소가 눈으로 구분이 안 돼 옛 배포를 보고 있는 일이 잦다.
            임시 배포면 대놓고 알려 준다. */}
        {__BUILD_INFO__.env !== 'production' && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <p className="font-medium">임시 배포(프리뷰) 화면입니다.</p>
            <p className="text-xs mt-1">
              최신 기능은 운영 주소에서 확인하세요 —{' '}
              <a href="https://seamspace-crm-hub.vercel.app/print"
                className="underline font-medium">seamspace-crm-hub.vercel.app/print</a>
            </p>
          </div>
        )}
        {!session ? (
          /* ── 1단계: 관리자 로그인 ─────────────────────────────── */
          <div className="bg-white rounded-2xl border border-border p-5 space-y-4 max-w-md mx-auto">
            <div>
              <p className="text-sm font-medium">관리자 로그인</p>
              <p className="text-xs text-muted-foreground mt-1">
                심스페이스 일기 서버의 관리자 계정으로 로그인합니다.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">아이디</Label>
              <Input value={adminId} onChange={e => setAdminId(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') void handleLogin(); }}
                autoComplete="username" className="h-11" />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">비밀번호</Label>
              <Input type="password" value={adminPw} onChange={e => setAdminPw(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') void handleLogin(); }}
                autoComplete="current-password" className="h-11" />
            </div>
            <Button onClick={() => void handleLogin()} disabled={loggingIn} className="w-full h-11">
              {loggingIn ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />확인 중…</> : '로그인'}
            </Button>
          </div>
        ) : (
          <>
            {/* ── 2단계: 사용자 조회 ───────────────────────────────── */}
            <div className="bg-white rounded-2xl border border-border p-5 space-y-4">
              <div className="flex items-baseline justify-between">
                <p className="text-sm font-medium">출력할 사용자</p>
                <p className="text-xs text-muted-foreground">
                  {session.name || session.username} 님으로 로그인됨
                </p>
              </div>
              <div className="flex gap-2">
                <Input value={target} onChange={e => setTarget(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') void handleSearch(); }}
                  placeholder="일기 사용자 아이디 (예: 2026kcnc4319)" className="h-11" />
                <Button onClick={() => void handleSearch()} disabled={loading} className="h-11 px-5">
                  {loading
                    ? <Loader2 className="h-4 w-4 animate-spin" />
                    : <><Search className="h-4 w-4 mr-1.5" />조회</>}
                </Button>
              </div>
              {loading && (
                <p className="text-xs text-muted-foreground">
                  전체 기간을 훑는 중입니다. 일기가 많으면 시간이 걸립니다.
                </p>
              )}
            </div>

            {/* ── 묶음 바구니 ── 여러 사용자의 책을 결제 링크 하나(배송지 하나)로 보낸다.
                사용자를 바꿔 조회해도 남아 있어야 하므로 조회 결과와 따로 둔다. */}
            {bundle.length > 0 && (
              <div className="bg-white rounded-2xl border-2 border-primary/30 p-5 space-y-4">
                <div className="flex items-baseline justify-between">
                  <p className="text-sm font-medium flex items-center gap-1.5">
                    <Package className="h-4 w-4 text-primary" />
                    묶음 · {bundleSum.people}명 · {bundleSum.books}권
                  </p>
                  <p className="text-[11px] text-muted-foreground">결제 링크 하나 · 배송지 하나로 함께 보냅니다</p>
                </div>

                <div className="rounded-xl border border-border divide-y">
                  {bundle.map(item => (
                    <div key={item.username} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                      <div className="min-w-0">
                        <p className="font-medium truncate">
                          {item.name}
                          {item.name !== item.username && (
                            <span className="text-xs text-muted-foreground font-normal ml-1.5">({item.username})</span>
                          )}
                        </p>
                        <p className="text-xs text-muted-foreground tabular">
                          {item.volumes.length}권 · {item.volumes.map(v => `${v.pages}p`).join(' / ')}
                          {item.volumes.some(v => v.blanks > 0) && (
                            <span className="text-amber-600"> · 빈 종이 포함</span>
                          )}
                          {!item.includeSecret && ' · 비밀글 제외'}
                        </p>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <span className="tabular font-medium">{formatWon(item.productTotal)}</span>
                        <button type="button" title="묶음에서 빼기"
                          disabled={linking !== null}
                          onClick={() => updateBundle(removeFromBundle(bundle, item.username))}
                          className="text-muted-foreground hover:text-red-600 disabled:opacity-40">
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="space-y-1 text-sm">
                  <div className="flex justify-between text-muted-foreground">
                    <span>상품 금액 ({bundleSum.books}권 · {bundleSum.pages}페이지)</span>
                    <span className="tabular">{formatWon(bundleSum.productTotal)}</span>
                  </div>
                  <div className="flex justify-between text-muted-foreground">
                    <span>
                      배송비 (한 번)
                      {bundleSum.shippingSaved > 0 && (
                        <span className="text-teal-700 ml-1.5 text-xs">
                          따로 보낼 때보다 {formatWon(bundleSum.shippingSaved)} 적음
                        </span>
                      )}
                    </span>
                    <span className="tabular">{formatWon(bundleSum.shippingFee)}</span>
                  </div>
                  <div className="flex justify-between font-bold text-base pt-1 border-t">
                    <span>합계</span>
                    <span className="tabular">{formatWon(bundleSum.grandTotal)}</span>
                  </div>
                </div>

                <Button className="w-full h-12" onClick={() => void makeLink('bundle')} disabled={linking !== null}>
                  {linking === 'bundle'
                    ? <><Loader2 className="h-4 w-4 animate-spin mr-2" />링크 만드는 중…</>
                    : <><Link2 className="h-4 w-4 mr-2" />결제 링크 만들기 · {formatWon(bundleSum.grandTotal)}</>}
                </Button>
                <p className="text-[11px] text-muted-foreground">
                  PDF 는 우리 저장소에 보관되고, 고객이 링크에서 결제하면 그때 인쇄 업체로 넘어갑니다.
                  묶음 목록은 이 브라우저에 저장되며, 다른 사용자를 조회해 계속 담을 수 있습니다.
                </p>
              </div>
            )}

            {/* ── 결제 완료 · 제작 대기 ── 고객은 결제를 마쳤는데 충전금이 모자라 스위트북 주문이
                아직 안 들어간 주문. 충전한 뒤 '제작 넣기'. 고객 화면에는 결제 완료로만 보인다. */}
            {held && held.orders.length > 0 && (
              <div className="bg-white rounded-2xl border-2 border-rose-300 p-5 space-y-3">
                <div className="flex items-baseline justify-between">
                  <p className="text-sm font-medium flex items-center gap-1.5 text-rose-700">
                    <TriangleAlert className="h-4 w-4" />결제 완료 · 제작 대기 {held.orders.length}건
                  </p>
                  {held.creditBalance != null && (
                    <p className="text-xs text-muted-foreground tabular">충전금 잔액 {formatWon(held.creditBalance)}</p>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  고객 결제는 끝났습니다. 스위트북 충전금을 채운 뒤 제작 넣기를 눌러 주세요.
                  {(() => {
                    const need = held.orders.reduce((n, o) => n + (o.creditNeeded ?? 0), 0);
                    return need > 0 ? ` 필요한 원가 합계 약 ${formatWon(need)}.` : '';
                  })()}
                </p>
                <div className="rounded-xl border border-border divide-y">
                  {held.orders.map(o => (
                    <div key={o.orderRef} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                      <div className="min-w-0">
                        <p className="font-medium truncate">
                          {o.names || '-'}
                          <span className="text-xs text-muted-foreground font-normal ml-1.5">받는 분 {o.recipientName}</span>
                        </p>
                        <p className="text-xs text-muted-foreground tabular">
                          {o.orderRef} · {o.books}권 · 결제 {formatWon(o.totalAmount)}
                          {o.creditNeeded != null && ` · 원가 ${formatWon(o.creditNeeded)}`}
                          {o.status === 'ORDER_FAILED' && <span className="text-rose-600"> · 주문 오류</span>}
                        </p>
                      </div>
                      <Button size="sm" onClick={() => void submitHeld(o)} disabled={submitting !== null}>
                        {submitting === o.orderRef ? <Loader2 className="h-4 w-4 animate-spin" /> : '제작 넣기'}
                      </Button>
                    </div>
                  ))}
                </div>
                <button type="button" onClick={() => void loadHeld()}
                  className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1">
                  <RefreshCw className="h-3 w-3" />다시 불러오기
                </button>
              </div>
            )}

            {/* ── 보낸 결제 링크 ── 다시 복사하고, 고객이 결제했는지 확인한다 */}
            {sentLinks.length > 0 && (
              <div className="bg-white rounded-2xl border border-border p-5 space-y-3">
                <p className="text-sm font-medium flex items-center gap-1.5">
                  <Link2 className="h-4 w-4" />보낸 결제 링크
                </p>
                <div className="rounded-xl border border-border divide-y">
                  {sentLinks.map(l => {
                    const expired = l.status === 'expired' || l.expiresAt * 1000 < Date.now();
                    const badge = l.status === 'paid'
                      ? <span className="text-[11px] rounded px-1.5 py-0.5 bg-teal-50 text-teal-700">결제 완료</span>
                      : expired
                        ? <span className="text-[11px] rounded px-1.5 py-0.5 bg-muted text-muted-foreground">만료</span>
                        : <span className="text-[11px] rounded px-1.5 py-0.5 bg-amber-50 text-amber-700">결제 전</span>;
                    return (
                      <div key={l.orderRef} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                        <div className="min-w-0">
                          <p className="font-medium truncate flex items-center gap-2">
                            {l.names.join('·')} {badge}
                            {l.env !== 'live' && <span className="text-[11px] text-amber-700">테스트</span>}
                          </p>
                          <p className="text-xs text-muted-foreground tabular">
                            {l.orderRef} · {l.books}권 · {formatWon(l.amount)}
                            {' · '}{new Date(l.expiresAt * 1000).toLocaleDateString('ko-KR')}까지
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button type="button" title="링크 복사" onClick={() => void copyLink(l)}
                            className="text-muted-foreground hover:text-foreground"><Copy className="h-4 w-4" /></button>
                          <button type="button" title="결제 여부 확인" onClick={() => void checkLink(l)}
                            disabled={checking === l.orderRef}
                            className="text-muted-foreground hover:text-foreground disabled:opacity-40">
                            <RefreshCw className={`h-4 w-4 ${checking === l.orderRef ? 'animate-spin' : ''}`} />
                          </button>
                          <button type="button" title="목록에서 지우기 (링크는 그대로 유효)"
                            onClick={() => removeSentLink(l.orderRef)}
                            className="text-muted-foreground hover:text-red-600"><Trash2 className="h-4 w-4" /></button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* ── 3단계: 현황 + 견적 ──────────────────────────────── */}
            {stats && (
              <>
                <p className="text-base">
                  <span className="font-semibold">{stats.name}</span>
                  <span className="text-muted-foreground">님이 작성한 글 </span>
                  <span className="font-semibold tabular">{stats.renderable}</span>
                  <span className="text-muted-foreground">개입니다.</span>
                  {stats.name !== stats.username && (
                    <span className="text-xs text-muted-foreground ml-2">({stats.username})</span>
                  )}
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <StatCard title="일기 수" value={`${stats.renderable}편`}
                    icon={<BookOpen className="h-5 w-5" />}
                    subtitle={stats.renderable === 1 ? '1페이지' : `${stats.renderable}페이지`} />
                  <StatCard title="최초 작성일" value={stats.firstDate ?? '-'}
                    icon={<CalendarDays className="h-5 w-5" />} />
                  <StatCard title="최근 작성일" value={stats.lastDate ?? '-'}
                    icon={<CalendarClock className="h-5 w-5" />} />
                </div>

                {stats.skippedCount > 0 && (
                  <div className="flex gap-2 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
                    <TriangleAlert className="h-4 w-4 mt-0.5 shrink-0" />
                    <div>
                      <p className="font-medium">
                        일기 {stats.skippedCount}편은 인쇄할 수 없어 제외했습니다.
                      </p>
                      <p className="text-xs mt-1 text-amber-800">
                        마음신호등 값이 없거나 날짜 형식이 올바르지 않은 일기입니다.
                        전체 {stats.total}편 중 {stats.renderable}편이 인쇄 대상이며,
                        위 페이지 수와 가격은 인쇄되는 분량만 센 것입니다.
                      </p>
                    </div>
                  </div>
                )}

                {stats.monthly.length === 0 ? (
                  <div className="bg-white rounded-2xl border border-border p-5 text-sm text-muted-foreground">
                    인쇄할 수 있는 일기가 없습니다.
                  </div>
                ) : (
                  <div className="bg-white rounded-2xl border border-border p-5 space-y-5">
                    {/* 인쇄 구간 */}
                    <div>
                      <p className="text-sm font-medium mb-3">인쇄할 구간</p>
                      <div className="flex items-center gap-2">
                        <Select value={range?.from} onValueChange={v => changeRange('from', v)}>
                          <SelectTrigger className="h-10"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {stats.monthly.map(m => (
                              <SelectItem key={m.ym} value={m.ym}>{formatYm(m.ym)}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <span className="text-muted-foreground shrink-0">~</span>
                        <Select value={range?.to} onValueChange={v => changeRange('to', v)}>
                          <SelectTrigger className="h-10"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {stats.monthly.map(m => (
                              <SelectItem key={m.ym} value={m.ym}>{formatYm(m.ym)}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>

                    {/* 월별 분포 */}
                    <div>
                      <p className="text-xs text-muted-foreground mb-2">월별 일기 수</p>
                      <div className="flex items-end gap-1 overflow-x-auto pb-1">
                        {monthsInRange.map(m => (
                          <div key={m.ym} className="flex flex-col items-center gap-1 shrink-0 w-9"
                            title={`${formatYm(m.ym)} ${m.count}편`}>
                            <span className="text-[10px] text-muted-foreground tabular">{m.count}</span>
                            <div className="w-5 rounded-t bg-primary/70"
                              style={{ height: `${Math.max(4, (m.count / (maxCount || 1)) * 48)}px` }} />
                            <span className="text-[10px] text-muted-foreground">
                              {m.ym.slice(2).replace('-', '.')}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* 견적 */}
                    {quoting ? (
                      <p className="text-sm text-muted-foreground flex items-center gap-2">
                        <Loader2 className="h-4 w-4 animate-spin" />견적 계산 중…
                      </p>
                    ) : quote && (
                      <div className="space-y-3">
                        {!quote.printable && quote.reason && (
                          <p className="rounded-xl bg-red-50 border border-red-200 p-3 text-sm text-red-800">
                            {quote.reason}
                          </p>
                        )}
                        {quote.warnings.map((w, i) => (
                          <p key={i} className="rounded-xl bg-amber-50 border border-amber-200 p-3 text-sm text-amber-900">
                            {w}
                          </p>
                        ))}

                        {/* 일기가 최소 분량에 모자랄 때 — 채울지 말지는 사람이 정한다.
                            말없이 채우면 절반이 백지인 책을 받고도 왜 그런지 모른다.
                            채우기로 했다가 다시 끌 수 있게, 켜 둔 동안에도 보여 준다. */}
                        {(quote.needsPadding || allowPadding) && (
                          <label className="flex items-start gap-2.5 cursor-pointer rounded-xl border-2 border-amber-300 bg-amber-50/60 p-3">
                            <input type="checkbox" checked={allowPadding}
                              onChange={e => changeAllowPadding(e.target.checked)}
                              className="mt-0.5 h-4 w-4 accent-primary" />
                            <span className="text-sm">
                              <span className="font-medium">
                                {quote.padPages > 0
                                  ? <>뒤에 빈 종이 {quote.padSheets}장({quote.padPages}페이지)을 넣어 만들기</>
                                  : <>모자란 페이지를 빈 종이로 채워 만들기</>}
                              </span>
                              <span className="block text-[11px] text-muted-foreground mt-1">
                                최소 {quote.vendor?.pageMin ?? 50}페이지부터 제작할 수 있어 모자란 만큼을 빈 종이로
                                채웁니다. 빈 종이도 인쇄 비용에 포함됩니다.
                              </span>
                            </span>
                          </label>
                        )}

                        {/* 비밀글 — 본인 일기를 본인 책으로 만드는 것이므로 기본은 포함.
                            다만 책은 배송지로 가므로(부모가 사주는 경우가 많다) 끌 수 있어야 한다.
                            판별이 안 되는 상태면 선택지 자체를 막는다 — 끈 줄 알았는데
                            인쇄되는 것이 제일 나쁘다. */}
                        {stats.secret.count > 0 || stats.secret.unknown > 0 || !stats.secret.detectable ? (
                          <div className="rounded-xl border border-border p-3">
                            {stats.secret.detectable ? (
                              <>
                                <label className="flex items-start gap-2.5 cursor-pointer">
                                  <input
                                    type="checkbox"
                                    checked={includeSecret}
                                    onChange={e => changeIncludeSecret(e.target.checked)}
                                    className="mt-0.5 h-4 w-4 accent-primary"
                                  />
                                  <span className="text-sm">
                                    <span className="font-medium">비밀글 {stats.secret.count}편 포함</span>
                                    {stats.secret.unknown > 0 && (
                                      <span className="text-muted-foreground">
                                        {' '}(공개 여부를 알 수 없는 {stats.secret.unknown}편도 함께)
                                      </span>
                                    )}
                                    <span className={`block text-[11px] mt-0.5 ${isOwnDiary ? 'text-muted-foreground' : 'text-amber-700'}`}>
                                      {isOwnDiary
                                        ? '제작된 책은 배송지로 전달됩니다. 가족이 볼 수 있다는 점을 고려해 주세요.'
                                        : '본인이 아닌 사용자의 일기입니다. 비밀글은 혼자 보려고 쓴 글이므로, 본인 동의 없이 포함하지 마세요.'}
                                    </span>
                                  </span>
                                </label>
                                {!includeSecret && (
                                  <p className="text-[11px] text-muted-foreground mt-2 pl-6">
                                    {stats.secret.count + stats.secret.unknown}편을 빼고 계산했습니다.
                                    편수가 줄어 분권과 금액이 달라질 수 있습니다.
                                  </p>
                                )}
                              </>
                            ) : (
                              <p className="text-sm text-amber-900">
                                비밀글을 가려낼 수 없어 <span className="font-medium">전부 포함</span>해 만듭니다.
                                {stats.secret.observedFields.length > 0 && (
                                  <span className="block text-[11px] text-muted-foreground mt-1">
                                    응답에 들어온 필드: {stats.secret.observedFields.join(', ')}
                                  </span>
                                )}
                              </p>
                            )}
                          </div>
                        ) : null}

                        {/* 분권 방식 — 두 안의 금액을 같이 보여주고 고르게 한다.
                            가격이 구간제라 '균등'이 '최저가'보다 비쌀 수 있다. */}
                        {(quote.options?.length ?? 0) > 1 && quote.options!.some(o => o.volumeCount > 1) && (
                          <div>
                            <p className="text-xs text-muted-foreground mb-1.5">분권 방식</p>
                            <div className="grid grid-cols-2 gap-2">
                              {quote.options!.map(opt => {
                                const active = splits.length === 0 && splitMode === opt.mode;
                                const cheapest = Math.min(
                                  ...quote.options!.filter(o => o.printable).map(o => o.grandTotal),
                                );
                                const diff = opt.grandTotal - cheapest;
                                return (
                                  <button key={opt.mode} type="button"
                                    disabled={!opt.printable}
                                    onClick={() => changeSplitMode(opt.mode)}
                                    className={`relative rounded-xl border-2 p-3 text-left transition-all disabled:opacity-50
                                      ${active ? 'border-primary bg-primary/5 shadow-sm' : 'border-border hover:border-primary/40'}`}>
                                    <p className="font-semibold text-sm">{SPLIT_MODE_LABEL[opt.mode]}</p>
                                    {opt.printable ? (
                                      <>
                                        <p className="text-[11px] text-muted-foreground mt-0.5 tabular">
                                          {opt.volumeCount}권 · {opt.pages.join(' / ')}p
                                        </p>
                                        <p className="text-sm font-bold mt-1 tabular">
                                          {formatWon(opt.grandTotal)}
                                          {diff > 0 && (
                                            <span className="text-[11px] font-normal text-amber-600 ml-1">
                                              +{formatWon(diff)}
                                            </span>
                                          )}
                                        </p>
                                      </>
                                    ) : (
                                      <p className="text-[11px] text-muted-foreground mt-0.5">사용 불가</p>
                                    )}
                                    {active && <CheckCircle2 className="absolute top-3 right-3 h-4 w-4 text-primary" />}
                                  </button>
                                );
                              })}
                            </div>
                            {splits.length > 0 && (
                              <p className="text-[11px] text-muted-foreground mt-1.5">
                                분책 경계를 직접 지정해 두어 자동 분권이 적용되지 않습니다.
                              </p>
                            )}
                          </div>
                        )}

                        {quote.volumes.length > 0 && (
                          <>
                            <div className="rounded-xl border border-border overflow-hidden">
                              {quote.volumes.map(v => (
                                <div key={v.volume}
                                  className="flex items-center justify-between px-4 py-3 border-b last:border-b-0 text-sm">
                                  <div>
                                    <span className="font-medium">{v.volume}권</span>
                                    <span className="text-muted-foreground ml-2">
                                      {formatYm(v.from)}
                                      {v.from !== v.to && ` ~ ${formatYm(v.to)}`}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-4">
                                    <span className="tabular text-muted-foreground">
                                      {v.pages}p
                                      {v.blanks > 0 && (
                                        <span className="text-amber-600 ml-1">(빈 {v.blanks})</span>
                                      )}
                                    </span>
                                    <span className="tabular font-medium w-20 text-right">
                                      {v.price === null ? '—' : formatWon(v.price)}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>

                            <div className="space-y-1 text-sm">
                              <div className="flex justify-between text-muted-foreground">
                                <span>상품 금액 ({quote.volumes.length}권 · {quote.totalPages}페이지)</span>
                                <span className="tabular">{formatWon(quote.productTotal)}</span>
                              </div>
                              <div className="flex justify-between text-muted-foreground">
                                <span>배송비</span>
                                <span className="tabular">{formatWon(quote.shippingFee)}</span>
                              </div>
                              <div className="flex justify-between font-bold text-base pt-1 border-t">
                                <span>합계</span>
                                <span className="tabular">{formatWon(quote.grandTotal)}</span>
                              </div>
                            </div>
                          </>
                        )}

                        {/* 분책 경계 직접 지정 */}
                        {monthsInRange.length > 1 && (
                          <div className="pt-1">
                            <button onClick={() => setShowSplitEditor(v => !v)}
                              className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1.5">
                              <Scissors className="h-3.5 w-3.5" />
                              분책 경계 직접 정하기
                              {splits.length > 0 && ` (${splits.length}곳 지정됨)`}
                            </button>
                            {showSplitEditor && (
                              <div className="mt-3 rounded-xl border border-border p-3">
                                <p className="text-xs text-muted-foreground mb-2">
                                  각 달 뒤에서 권을 나눕니다. 한 권은 {quote.vendor?.pageMin ?? 50}~{quote.vendor?.pageMax ?? 200}페이지여야 합니다.
                                </p>
                                <div className="flex flex-wrap gap-1.5">
                                  {monthsInRange.slice(0, -1).map(m => (
                                    <button key={m.ym} onClick={() => toggleSplit(m.ym)}
                                      className={`text-xs px-2 py-1 rounded-md border transition-colors ${
                                        splits.includes(m.ym)
                                          ? 'bg-primary text-primary-foreground border-primary'
                                          : 'bg-background hover:bg-muted border-border'
                                      }`}>
                                      {m.ym.slice(2).replace('-', '.')} 뒤
                                    </button>
                                  ))}
                                </div>
                                {splits.length > 0 && (
                                  <button onClick={() => { setSplits([]); if (range) void refreshQuote(range, []); }}
                                    className="text-xs text-muted-foreground hover:text-foreground mt-2">
                                    자동 분권으로 되돌리기
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* ── 4단계: 생성 ──────────────────────────────── */}
                {quote?.printable && (
                  <div className="bg-white rounded-2xl border border-border p-5 space-y-4">
                    <Button onClick={() => void handleGenerate()}
                      disabled={generating || quoting} className="w-full h-12 text-base">
                      {generating
                        ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />{progress || '생성 중…'}</>
                        : <><FileText className="h-4 w-4 mr-2" />
                            PDF 만들기 ({quote.volumes.length}권 · {quote.totalPages}페이지)</>}
                    </Button>

                    {generating && (
                      <p className="text-xs text-muted-foreground text-center">
                        페이지가 많으면 한 권에 1분 가까이 걸릴 수 있습니다. 창을 닫지 마세요.
                      </p>
                    )}

                    {files.length > 0 && (
                      <div className="space-y-2">
                        {files.map(f => (
                          <div key={f.name} className="rounded-xl border border-border divide-y overflow-hidden">
                            <a href={downloadUrl(f)}
                              className="flex items-center justify-between px-4 py-3 hover:bg-muted/50 transition-colors">
                              <div className="min-w-0">
                                <p className="text-sm font-medium truncate">본문 · {f.name}</p>
                                <p className="text-xs text-muted-foreground">
                                  {f.pages}페이지
                                  {(f.blanks ?? 0) > 0 && <span className="text-amber-600"> (빈 {f.blanks})</span>}
                                  {' · '}{(f.bytes / 1024 / 1024).toFixed(1)}MB
                                </p>
                              </div>
                              <Download className="h-4 w-4 shrink-0 ml-3" />
                            </a>
                            {f.cover && (
                              <a href={`${f.cover.url}&download=${encodeURIComponent(f.cover.name)}`}
                                className="flex items-center justify-between px-4 py-3 hover:bg-muted/50 transition-colors">
                                <div className="min-w-0">
                                  <p className="text-sm font-medium truncate">표지 · {f.cover.name}</p>
                                  <p className="text-xs text-muted-foreground">
                                    {f.cover.layout === 'spread'
                                      ? `펼침면 1장 · ${f.cover.widthMm}×${f.cover.heightMm}mm · 책등 ${f.cover.spineWidthMm}mm`
                                      : `앞·뒤 2장 · ${f.cover.widthMm}×${f.cover.heightMm}mm`}
                                    {' · '}{(f.cover.bytes / 1024 / 1024).toFixed(1)}MB
                                  </p>
                                </div>
                                <Download className="h-4 w-4 shrink-0 ml-3" />
                              </a>
                            )}
                          </div>
                        ))}
                        <p className="text-xs text-muted-foreground">
                          다운로드 링크는 30분 뒤 만료됩니다. 만료되면 다시 만들어 주세요.
                        </p>

                        {/* 보내기 — PDF 는 우리 저장소에 보관돼 있다. 바로 이 사람만 링크로 보내거나,
                            묶음에 담아 다른 사람 책과 링크 하나(배송지 하나)로 보낸다. */}
                        {canLink && (
                          <div className="grid grid-cols-2 gap-2">
                            <Button variant="outline" className="h-12" onClick={addCurrentToBundle}
                              disabled={linking !== null || inBundle}>
                              <PackagePlus className="h-4 w-4 mr-2" />
                              {inBundle ? '묶음에 담김' : '묶음에 담기'}
                            </Button>
                            <Button className="h-12" onClick={() => void makeLink('single')} disabled={linking !== null}>
                              {linking === 'single'
                                ? <><Loader2 className="h-4 w-4 animate-spin mr-2" />링크 만드는 중…</>
                                : <><Link2 className="h-4 w-4 mr-2" />결제 링크 · {formatWon(quote?.grandTotal ?? 0)}</>}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        )}

        <p className="text-center text-[11px] text-muted-foreground pt-2">
          빌드 {__BUILD_INFO__.sha} · {__BUILD_INFO__.env} · {__BUILD_INFO__.at}
        </p>
      </main>

      {/* ── 결제 링크 생성 완료 ── */}
      <Dialog open={!!createdLink} onOpenChange={o => !o && setCreatedLink(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CheckCircle2 className="h-5 w-5 text-teal-600" />
              결제 링크를 만들었습니다
            </DialogTitle>
          </DialogHeader>
          {createdLink && (
            <div className="space-y-3 text-sm">
              {createdLink.env !== 'live' && (
                <p className="rounded-lg bg-amber-50 border border-amber-200 p-2 text-xs text-amber-800">
                  테스트(Sandbox) 링크입니다. 결제 없이 주문만 접수되고 실제로 제작되지 않습니다.
                </p>
              )}
              <div className="rounded-lg bg-muted/40 p-3 space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-muted-foreground text-xs">대상</span>
                  <span className="text-xs">{createdLink.names.join('·')} · {createdLink.books}권</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground text-xs">결제 금액</span>
                  <span className="text-xs font-medium">{formatWon(createdLink.amount)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground text-xs">주문번호</span>
                  <span className="font-mono text-xs">{createdLink.orderRef}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground text-xs">유효기간</span>
                  <span className="text-xs">{new Date(createdLink.expiresAt * 1000).toLocaleString('ko-KR')}까지</span>
                </div>
              </div>
              <Input readOnly value={createdLink.url} onFocus={e => e.target.select()} className="text-xs font-mono" />
              <Button className="w-full" onClick={() => void copyLink(createdLink)}>
                <Copy className="h-4 w-4 mr-2" />링크 복사
              </Button>
              <p className="text-xs text-muted-foreground">
                고객이 이 링크에서 배송지를 입력하고 결제하면, 그때 인쇄 업체로 넘어가 제작이 시작됩니다.
                결제 전에는 아무것도 인쇄되지 않습니다. 보낸 링크는 화면의 &lsquo;보낸 결제 링크&rsquo;에서 다시
                복사하고 결제 여부를 확인할 수 있습니다.
              </p>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
