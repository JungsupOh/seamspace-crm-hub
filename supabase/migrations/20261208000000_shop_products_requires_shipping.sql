-- ==========================================================
-- CRM-030 — shop_products.requires_shipping (배송이 필요 없는 서비스 상품)
-- ==========================================================
-- 롤백   : supabase/rollback_shop_products_requires_shipping.sql
-- 데이터 : 20261208000100_shop_products_service_flags.sql (이 파일 다음에 실행)
-- 선행   : 20261118010000_b2b_close_shop_products.sql (운영 적용 여부는 확인 필요)
--
-- 왜 하나
--   렌탈(ms-rental-1127), 외주용역비(svc-outsource-1128)처럼 **배송이 없는 상품**을
--   상품 id 하드코딩 없이 만들기 위해서다. 이 값이 false 인 상품만 담긴 주문은
--   배송지·배송비 없이 이름·연락처·이메일만 받고 결제한다.
--
-- 안전한 이유
--   ADD COLUMN ... NOT NULL DEFAULT true 는 기존 행을 전부 true 로 채운다.
--   즉 이 마이그레이션만으로는 화면·주문 동작이 하나도 바뀌지 않는다.
--   값이 false 인 행은 다음 데이터 파일에서 두 상품만 지정한다.
--
-- 순서 (중요)
--   1) 이 마이그레이션 → 2) 데이터 파일 → 3) 함수 배포(shop-catalog,
--   confirm-shop-payment) → 4) 프런트 배포. 컬럼 없이 shop-catalog 를 먼저
--   배포하면 카탈로그가 깨진다.
-- ==========================================================

alter table public.shop_products
  add column if not exists requires_shipping boolean not null default true;

comment on column public.shop_products.requires_shipping is
  '배송 필요 여부. false 면 배송지·배송비 없이 결제하는 서비스 상품(렌탈·용역 등). CRM-030';

-- 확인용 (실행 결과를 기록해 두면 좋다)
--   select id, name, requires_shipping from public.shop_products order by sort_order;
