-- Tiendas de Shopify sin lista fija de marcas: la marca es el nombre de la tienda en Effi (nombre_ecommerce) en mayúsculas,
-- que es como torre_shopify cruza los pedidos. Conectar otra tienda pasa a ser secretos + carga histórica.
alter table public.shopify_pedidos drop constraint shopify_pedidos_marca_check;
alter table public.shopify_pedidos add constraint shopify_pedidos_marca_check check (marca ~ '^[A-Z0-9]{2,24}$');
