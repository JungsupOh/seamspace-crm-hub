-- ==========================================================
-- CRM-030 — 서비스 상품 2건만 requires_shipping = false
-- ==========================================================
-- 선행   : 20261208000000_shop_products_requires_shipping.sql
-- 롤백   : supabase/rollback_shop_products_requires_shipping.sql
--          (값만 되돌리려면 아래 '되돌리기' 두 줄만 실행해도 된다)
--
-- 대상 (이 두 행 외에는 아무것도 건드리지 않는다)
--   ms-rental-1127    마인드 스튜디오 1일 렌탈           770,000원  active=false
--   svc-outsource-1128 액티브시니어를 위한 인터뷰앱개발  1,500,000원 active=false
--
-- 여러 번 실행해도 안전하다: 이미 false 인 행은 UPDATE 대상이 아니다.
-- ==========================================================

update public.shop_products
   set requires_shipping = false
 where id in ('ms-rental-1127', 'svc-outsource-1128')
   and requires_shipping is distinct from false;

-- 확인용 — 두 행만 false, 나머지는 전부 true 여야 한다.
--   select id, name, active, requires_shipping
--     from public.shop_products
--    order by requires_shipping, sort_order;

-- 되돌리기 (값만):
--   update public.shop_products set requires_shipping = true
--    where id in ('ms-rental-1127', 'svc-outsource-1128');
