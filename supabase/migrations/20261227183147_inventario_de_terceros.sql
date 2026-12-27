-- Cuenta de Effi cuyo inventario no es de la sociedad: lo recuperado como costo de mercancía es de los dueños del
-- inventario y la utilidad del año es de la sociedad. Si el año da pérdida, la asume el inventario.
-- El nombre de los dueños se carga en la base, no aquí (repo público). Sin 'inventario_desde' la cuenta no lleva reparto.
alter table public.effi_accounts
  add column inventario_de text,
  add column inventario_desde date,
  add constraint effi_accounts_inventario check ((inventario_de is null) = (inventario_desde is null));
comment on column public.effi_accounts.inventario_de is 'Dueños del inventario cuando no es de la sociedad.';
comment on column public.effi_accounts.inventario_desde is 'Primer día del reparto. Desde el año siguiente, cada acumulado arranca el 1 de enero.';
