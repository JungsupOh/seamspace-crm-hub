// /print 관리자 로그인 유지 — 새 탭·새로고침에서도 12시간 동안 다시 로그인하지 않는다.
import { beforeEach, describe, expect, it } from 'vitest';
import { loadSession, saveSession, SESSION_KEEP_MS } from '@/lib/print';

const S = { token: 't', username: 'james3', name: '관리자', adminTicket: 'a.b' };

describe('print 관리자 로그인 유지', () => {
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

  it('저장하면 탭과 상관없이(localStorage) 다시 읽힌다', () => {
    saveSession(S, 1000);
    expect(JSON.parse(localStorage.getItem('print_session') ?? '{}').username).toBe('james3');
    expect(loadSession(1000 + 60_000)).toEqual(S);
  });

  it('12시간이 지나면 버린다', () => {
    saveSession(S, 1000);
    expect(loadSession(1000 + SESSION_KEEP_MS + 1)).toBeNull();
    expect(localStorage.getItem('print_session')).toBeNull();
  });

  it('로그아웃하면 지운다', () => {
    saveSession(S, 1000);
    saveSession(null);
    expect(loadSession(2000)).toBeNull();
  });

  it('저장 시각이 없는 예전 값·깨진 값은 로그인 안 된 것으로', () => {
    sessionStorage.setItem('print_session', JSON.stringify(S));
    expect(loadSession()).toBeNull();
    localStorage.setItem('print_session', '{깨짐');
    expect(loadSession()).toBeNull();
  });
});
