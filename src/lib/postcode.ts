// Daum 우편번호 검색 — 스크립트를 처음 쓸 때 한 번만 불러온다.
// /print 관리자·결제 링크·학생 주문·/shop 결제가 같은 코드를 쓴다.

export interface PostcodeResult {
  zonecode: string;
  address: string;
}

type PostcodeCtor = new (o: { oncomplete: (d: PostcodeResult) => void }) => { open: () => void };

const SCRIPT_SRC = '//t1.daumcdn.net/mapjsapi/bundle/postcode/prod/postcode.v2.js';

export function openPostcode(onComplete: (d: PostcodeResult) => void) {
  const w = window as unknown as { daum?: { Postcode?: PostcodeCtor } };
  if (!w.daum?.Postcode) {
    const script = document.createElement('script');
    script.src = SCRIPT_SRC;
    script.onload = () => openPostcode(onComplete);
    document.head.appendChild(script);
    return;
  }
  new w.daum.Postcode({ oncomplete: onComplete }).open();
}
