import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SUPABASE = fileURLToPath(new URL('..', import.meta.url));
const MIGRACIONES = join(SUPABASE, 'migrations');

// Lo mínimo de Supabase que las migraciones dan por existente. PGlite no trae pg_cron ni pg_net: se simulan con stubs.
const STUBS = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;

-- Como hace Supabase: lo que se cree en public queda accesible a los tres roles de la API.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;

create schema auth;
create table auth.users (
  id uuid primary key default gen_random_uuid(),
  email text,
  raw_user_meta_data jsonb,
  last_sign_in_at timestamptz
);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;
create function auth.role() returns text language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon')
$$;
grant usage on schema auth to anon, authenticated, service_role;

create schema vault;
create table vault.secrets (
  id uuid primary key default gen_random_uuid(),
  name text unique,
  description text not null default '',
  secret text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create view vault.decrypted_secrets as select id, name, description, secret, secret as decrypted_secret, created_at, updated_at from vault.secrets;
create function vault.create_secret(new_secret text, new_name text default null, new_description text default '', new_key_id uuid default null)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into vault.secrets (secret, name, description) values (new_secret, new_name, coalesce(new_description, '')) returning id into v;
  return v;
end $$;
create function vault.update_secret(secret_id uuid, new_secret text default null, new_name text default null, new_description text default null, new_key_id uuid default null)
returns void language plpgsql as $$
begin
  update vault.secrets set secret = coalesce(new_secret, secret), name = coalesce(new_name, name),
    description = coalesce(new_description, description), updated_at = now() where id = secret_id;
end $$;

-- Algunas migraciones se registran solas en el historial de Supabase (se aplicaron fuera de la CLI).
create schema supabase_migrations;
create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);

create schema extensions;
create function extensions.gen_random_bytes(n integer) returns bytea language plpgsql as $$
declare s text := '';
begin
  while length(s) < n * 2 loop s := s || md5(random()::text || clock_timestamp()::text); end loop;
  return decode(substr(s, 1, n * 2), 'hex');
end $$;

create schema cron;
create table cron.job (
  jobid bigserial primary key, schedule text not null, command text not null, nodename text default 'localhost',
  nodeport int default 5432, database text default 'postgres', username text default 'postgres',
  active boolean not null default true, jobname text unique
);
create function cron.schedule(job_name text, schedule text, command text) returns bigint language plpgsql as $$
declare v bigint;
begin
  insert into cron.job (jobname, schedule, command) values (job_name, schedule, command)
  on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command returning jobid into v;
  return v;
end $$;
create function cron.schedule(schedule text, command text) returns bigint language sql as $$
  insert into cron.job (schedule, command) values (schedule, command) returning jobid
$$;
create function cron.unschedule(job_name text) returns boolean language plpgsql as $$
begin delete from cron.job where jobname = job_name; return found; end $$;
create function cron.alter_job(job_id bigint, schedule text default null, command text default null, database text default null,
  username text default null, active boolean default null) returns void language sql as $$
  update cron.job set schedule = coalesce(alter_job.schedule, cron.job.schedule), command = coalesce(alter_job.command, cron.job.command),
    active = coalesce(alter_job.active, cron.job.active) where jobid = job_id
$$;

create schema net;
create function net.http_post(url text, body jsonb default '{}'::jsonb, params jsonb default '{}'::jsonb,
  headers jsonb default '{"Content-Type": "application/json"}'::jsonb, timeout_milliseconds integer default 5000)
returns bigint language sql as $$ select 1::bigint $$;
create function net.http_get(url text, params jsonb default '{}'::jsonb,
  headers jsonb default '{}'::jsonb, timeout_milliseconds integer default 5000)
returns bigint language sql as $$ select 1::bigint $$;
`;

const archivos = readdirSync(MIGRACIONES).filter((f) => f.endsWith('.sql')).sort();

function leer(f: string): string {
  let sql = readFileSync(join(MIGRACIONES, f), 'utf8');
  // PGlite no trae pg_cron ni pg_net: sus schemas ya existen como stubs, así que se quitan los "create extension" en memoria
  // (los archivos no se tocan).
  sql = sql.replace(/create\s+extension\s+(if\s+not\s+exists\s+)?"?(pg_cron|pg_net)"?[^;]*;/gi, '');
  return sql;
}

let db: PGlite;

async function como<T>(userId: string | null, fn: () => Promise<T>): Promise<T> {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId ?? '']);
  await db.exec('set role authenticated');
  try {
    return await fn();
  } finally {
    await db.exec('reset role');
  }
}

describe('migraciones de Supabase', () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(STUBS);
    for (const f of archivos) {
      try {
        await db.exec(leer(f));
      } catch (e) {
        throw new Error(`Falló la migración ${f}: ${(e as Error).message}`);
      }
    }
  }, 180_000);

  afterAll(async () => {
    await db?.close();
  });

  it('hay migraciones y se aplican todas en orden sobre una base vacía', async () => {
    expect(archivos.length).toBeGreaterThan(70);
    const r = await db.query<{ n: number }>("select count(*)::int as n from pg_tables where schemaname = 'public'");
    expect(r.rows[0].n).toBeGreaterThan(20);
  });

  it('no deja tablas, vistas ni funciones con "dropi" en el nombre', async () => {
    const r = await db.query<{ nombre: string }>(`
      select c.relname as nombre from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname ilike '%dropi%'
      union all
      select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname ilike '%dropi%'`);
    expect(r.rows).toEqual([]);
  });

  it('ninguna función pública menciona Dropi en su cuerpo', async () => {
    const r = await db.query<{ proname: string }>(`
      select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prosrc ilike '%dropi%'`);
    expect(r.rows).toEqual([]);
  });

  it('todas las tablas de public tienen RLS habilitado', async () => {
    const r = await db.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public' and not rowsecurity order by 1",
    );
    expect(r.rows).toEqual([]);
  });

  // La lista de nombres a vigilar (clientes, IDs de Effi, proyectos) NO va en el repo público: se lee de
  // supabase/test/.prohibidos.txt (ignorado por git), una palabra o regex por línea. Sin ese archivo solo se vigila Dropi.
  it('ni migraciones, funciones ni generador mencionan clientes reales ni proyectos concretos', () => {
    const archivoLocal = join(SUPABASE, 'test', '.prohibidos.txt');
    const locales = existsSync(archivoLocal)
      ? readFileSync(archivoLocal, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
      : [];
    const prohibido = new RegExp(['dropi', ...locales].join('|'), 'i');
    const archivosTexto: string[] = [];
    const recorrer = (dir: string) => {
      for (const e of readdirSync(dir)) {
        if (e === 'node_modules' || e === 'test') continue;
        const p = join(dir, e);
        if (statSync(p).isDirectory()) recorrer(p);
        else archivosTexto.push(p);
      }
    };
    recorrer(SUPABASE);
    const hallazgos: string[] = [];
    for (const p of archivosTexto) {
      const t = readFileSync(p, 'utf8');
      const nombre = p.slice(SUPABASE.length);
      if (prohibido.test(nombre)) hallazgos.push(`nombre: ${nombre}`);
      t.split('\n').forEach((l, i) => {
        if (prohibido.test(l)) hallazgos.push(`${nombre}:${i + 1}: ${l.trim().slice(0, 100)}`);
      });
    }
    expect(hallazgos).toEqual([]);
  });

  it('el SQL no deja cuentas ni sociedades de ejemplo sembradas', async () => {
    const r = await db.query<{ n: number }>('select count(*)::int as n from public.effi_accounts');
    expect(r.rows[0].n).toBe(0);
  });

  describe('permisos por cuenta (SECURITY DEFINER)', () => {
    const dueno = '00000000-0000-0000-0000-000000000001';
    const sinAcceso = '00000000-0000-0000-0000-000000000002';
    const conAcceso = '00000000-0000-0000-0000-000000000003';

    beforeAll(async () => {
      // El primer usuario queda como dueño por el trigger app_nuevo_usuario.
      await db.query("insert into auth.users (id, email) values ($1, 'dueno@example.com'), ($2, 'sin@example.com'), ($3, 'con@example.com')", [
        dueno,
        sinAcceso,
        conAcceso,
      ]);
      await db.exec(`
        insert into public.effi_accounts (slug, nombre, tipo, pais, divisa, empresa_id) values
          ('T_UNO', 'Tienda de prueba', 'tienda', 'GT', 'GTQ', 1),
          ('P_UNO', 'Proveeduría de prueba', 'proveeduria', 'GT', 'GTQ', 2);
        update public.app_usuarios set rol = 'empleado', activo = true where user_id = '${conAcceso}';
        insert into public.app_permisos (user_id, cuenta, modulos) values
          ('${conAcceso}', 'T_UNO', array['automatizacion']),
          ('${conAcceso}', 'P_UNO', array['resumen']);
      `);
    });

    it('una tienda nueva entra a la vigilancia del agente (auto_config) y la creación sigue apagada', async () => {
      const r = await db.query<{ modo: string; creacion_habilitada: boolean }>(
        "select modo, creacion_habilitada from public.auto_config where cuenta = 'T_UNO'",
      );
      expect(r.rows).toEqual([{ modo: 'vigilar', creacion_habilitada: false }]);
      const h = await db.query<{ ok: boolean }>("select public.auto_creacion_habilitada('T_UNO') as ok");
      expect(h.rows[0].ok).toBe(false);
    });

    it('auto_lista: sin acceso a la cuenta no devuelve la config', async () => {
      const q = () => db.query<{ modo: string | null; n: number }>(
        "select public.auto_lista('T_UNO', 3) -> 'config' ->> 'modo' as modo, jsonb_array_length(public.auto_lista('T_UNO', 3) -> 'ordenes') as n",
      );
      const sin = await como(sinAcceso, q);
      expect(sin.rows[0].modo).toBeNull();
      const anon = await como(null, q);
      expect(anon.rows[0].modo).toBeNull();
      const con = await como(conAcceso, q);
      expect(con.rows[0].modo).toBe('vigilar');
      const owner = await como(dueno, q);
      expect(owner.rows[0].modo).toBe('vigilar');
    });

    it('auto_lista: el acceso a otra cuenta no abre la config de esta', async () => {
      // conAcceso solo tiene el módulo "resumen" en P_UNO: no debe ver nada de automatización allí.
      const r = await como(conAcceso, () => db.query<{ modo: string | null }>(
        "select public.auto_lista('P_UNO', 3) -> 'config' ->> 'modo' as modo",
      ));
      expect(r.rows[0].modo).toBeNull();
    });

    it('prov_datos: sin acceso no devuelve el avance de carga de la proveeduría', async () => {
      const q = () => db.query<{ carga: string }>("select (public.prov_datos('P_UNO', '2026-01-01', '2026-01-31') -> 'carga')::text as carga");
      const sin = await como(sinAcceso, q);
      expect(sin.rows[0].carga).toBe('null');
      const owner = await como(dueno, q);
      expect(owner.rows[0].carga).toContain('avance');
    });

    it('la creación de remisiones exige creación habilitada en la cuenta (no un slug fijo)', async () => {
      await expect(
        como(dueno, () => db.query("select public.auto_cambiar_modo('T_UNO', 'automatico')")),
      ).rejects.toThrow(/no está habilitado/);
      await db.exec("update public.auto_config set creacion_habilitada = true where cuenta = 'T_UNO'");
      await como(dueno, () => db.query("select public.auto_cambiar_modo('T_UNO', 'automatico')"));
      const r = await db.query<{ modo: string }>("select modo from public.auto_config where cuenta = 'T_UNO'");
      expect(r.rows[0].modo).toBe('automatico');
    });
  });

  describe('permisos por módulo', () => {
    const dueno = '00000000-0000-0000-0000-000000000001';
    const soloNovedades = '00000000-0000-0000-0000-000000000011';
    const conResumen = '00000000-0000-0000-0000-000000000012';
    const socio = '00000000-0000-0000-0000-000000000013';
    // "Hoy" en la zona de la tienda (tz_offset_min por defecto: −300), no en UTC: después de las 7 p. m. en Colombia
    // la fecha UTC ya es mañana y el filtro por día no encontraría la guía.
    const hoy = new Date(Date.now() - 300 * 60_000).toISOString().slice(0, 10);
    const mes = hoy.slice(0, 8) + '01';

    beforeAll(async () => {
      await db.query(
        "insert into auth.users (id, email) values ($1, 'nov@example.com'), ($2, 'res@example.com'), ($3, 'socio@example.com')",
        [soloNovedades, conResumen, socio],
      );
      await db.exec(`
        insert into public.effi_accounts (slug, nombre, tipo, pais, divisa, empresa_id) values ('T_MOD', 'Tienda módulos', 'tienda', 'GT', 'GTQ', 3);
        update public.app_usuarios set rol = 'empleado', activo = true where user_id in ('${soloNovedades}', '${conResumen}');
        update public.app_usuarios set rol = 'socio', sociedades = array['Principal'] where user_id = '${socio}';
        insert into public.app_permisos (user_id, cuenta, modulos) values
          ('${soloNovedades}', 'T_MOD', array['novedades']),
          ('${conResumen}', 'T_MOD', array['resumen']);
        insert into public.effi_guias (cuenta, empresa, sucursal, id, guia, fecha_trans, est_guia_efficommerce, valor_declarado)
          values ('T_MOD', 3, 1, 1, 'G1', now(), 2, 100);
        insert into public.app_publicidad_diaria (cuenta, fecha, cuenta_ads, monto_cop) values ('T_MOD', '${hoy}', 'ads1', 5000);
        insert into public.app_gastos (cuenta, fecha, categoria, concepto, monto, origen) values ('T_MOD', '${hoy}', 'software', 'herramienta', 700, 'manual');
      `);
    });

    const despachados = (u: string) =>
      como(u, async () => {
        const r = await db.query<{ n: number }>(`select (public.kpi_despacho('T_MOD', '${hoy}', '${hoy}') -> 'despachado' ->> 'n')::int as n`);
        return r.rows[0].n;
      });
    const utilidad = (u: string) =>
      como(u, async () => {
        const r = await db.query<{ pub: string | null; apps: string }>(
          `select public.kpi_utilidad('T_MOD', '${hoy}', '${hoy}') -> 'publicidad' ->> 'cop' as pub,
                  public.kpi_utilidad('T_MOD', '${hoy}', '${hoy}') -> 'gastos' -> 'apps' ->> 'total' as apps`,
        );
        return r.rows[0];
      });
    const filasPublicidad = (u: string) =>
      como(u, async () => {
        const r = await db.query<{ a: number; b: number }>(
          "select (select count(*) from public.app_publicidad_diaria)::int as a, (select count(*) from public.app_gastos)::int as b",
        );
        return r.rows[0];
      });

    it('empleado con solo "novedades": no obtiene kpi_despacho, kpi_utilidad ni publicidad de la cuenta', async () => {
      expect(await despachados(soloNovedades)).toBe(0);
      const u = await utilidad(soloNovedades);
      expect(Number(u.pub ?? 0)).toBe(0);
      expect(Number(u.apps)).toBe(0);
      expect(await filasPublicidad(soloNovedades)).toEqual({ a: 0, b: 0 });
    });

    it('empleado con "resumen" sí ve esos datos', async () => {
      expect(await despachados(conResumen)).toBe(1);
      const u = await utilidad(conResumen);
      expect(Number(u.pub)).toBe(5000);
      expect(Number(u.apps)).toBe(700);
      // Publicidad y el detalle de gastos son solo de dueño y socios, aunque el empleado tenga "resumen": ve el total en el P&L.
      expect(await filasPublicidad(conResumen)).toEqual({ a: 0, b: 0 });
    });

    it('un pedido pagado cuenta como venta por el total de su remisión, y sin "resumen" no se ve', async () => {
      // Guía pagada (sin recaudo) con valor declarado fijo, y su remisión de contado por 120.000 con una devolución de 20.000.
      const cmv = async () => Number((await como(conResumen, async () => (await db.query<{ pyg: { concepto: string; monto: string }[] }>(
        `select public.kpi_utilidad('T_MOD', '${hoy}', '${hoy}') -> 'pyg' as pyg`)).rows[0]!)).pyg.find((l) => l.concepto === 'Costo de mercancía vendida')?.monto ?? 0);
      const cmvAntes = await cmv();
      await db.exec(`
        insert into public.effi_guias (cuenta, empresa, sucursal, id, guia, fecha_trans, est_guia_efficommerce, valor_declarado, recaudo, valor_recaudo, t_trans_ref, sucursal_ref, id_ref)
          values ('T_MOD', 3, 1, 2, 'G2', now(), 4, 100000, false, 0, 4, 1, 50);
        select public.effi_upsert_remisiones('T_MOD', 3, jsonb_build_array(jsonb_build_object(
          'id', '50', 'sucursal', '1', 'fecha_trans', to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS'), 'total', '120000.0000', 'devolucion', '20000.0000',
          'p_costo_promedio_empresa', '36000.0000', 'vigente', '1', 'nombre_cliente', 'No se guarda', 'telefono_cliente', '300',
          'lista_formas_pago', jsonb_build_array(jsonb_build_object('t_forma_pago', '1', 'tipo_forma_pago', 'Contado', 'valor', '120000.00')),
          'lista_medios_pago', jsonb_build_array(jsonb_build_object('t_medio_pago', '6', 'nombre_banco', 'Pasarela', 'numero_cuenta', '123', 'valor', '120000.00')))));
      `);
      const cols = await db.query<{ c: string }>(`select string_agg(column_name, ',') c from information_schema.columns where table_name = 'effi_remisiones'`);
      expect(cols.rows[0]!.c).not.toMatch(/(^|,)(cliente|nombre_cliente|id_cliente|dni_cliente|telefono_cliente|direccion_cliente|email_cliente|observacion)(,|$)/);
      expect(JSON.stringify((await db.query(`select medios_pago from public.effi_remisiones where id = 50`)).rows[0])).not.toMatch(/123/);
      const leer = (u: string) => como(u, async () => (await db.query<{ pyg: { concepto: string; monto: string }[]; pag: { n: number; venta: string } | null }>(
        `select public.kpi_utilidad('T_MOD', '${hoy}', '${hoy}') -> 'pyg' as pyg, public.kpi_despacho('T_MOD', '${hoy}', '${hoy}') -> 'pagados' as pag`)).rows[0]!);
      const r = await leer(conResumen);
      const linea = (c: string) => Number(r.pyg.find((l) => l.concepto === c)?.monto);
      expect(linea('Venta pagada (anticipada)')).toBe(120000);
      expect(linea('Devolución de venta pagada')).toBe(-20000);
      expect(r.pag).toMatchObject({ n: 1, entregados: 1, sin_remision: 0 });
      expect(Number(r.pag!.venta)).toBe(120000);
      // Sin costo en el wallet, el costo del pagado es el de la remisión neto de lo devuelto: 36.000 × 100/120 = 30.000.
      expect(cmvAntes - (await cmv())).toBeCloseTo(30000, 2);
      const sin = await leer(soloNovedades);
      expect(sin.pyg).toEqual([]);
      await db.exec(`delete from public.effi_guias where cuenta = 'T_MOD' and id = 2; delete from public.effi_remisiones where cuenta = 'T_MOD';`);
    });

    it('dueño y socio siguen viendo todo', async () => {
      for (const u of [dueno, socio]) {
        expect(await despachados(u)).toBe(1);
        expect(Number((await utilidad(u)).pub)).toBe(5000);
        expect(await filasPublicidad(u)).toEqual({ a: 1, b: 1 });
      }
    });

    it('resultados por marca, canal y forma de pago; pauta por regla de campaña; gastos fijos causados por día', async () => {
      await db.exec(`
        insert into public.app_ecommerce_marca (cuenta, ecommerce, marca, canal) values ('T_MOD', 9, 'Noara', 'whatsapp');
        select public.effi_upsert_remisiones('T_MOD', 3, jsonb_build_array(jsonb_build_object(
          'id', '60', 'sucursal', '1', 'fecha_trans', to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS'), 'total', '50000.0000', 'devolucion', '0',
          'p_costo_promedio_empresa', '20000.0000', 'vigente', '1', 'ecommerce', '9', 'nombre_ecommerce', 'Tienda de prueba',
          'lista_formas_pago', jsonb_build_array(jsonb_build_object('t_forma_pago', '1', 'tipo_forma_pago', 'Contado', 'valor', '50000.00')))));
        insert into public.app_publicidad_campanas (cuenta, fecha, cuenta_ads, campana, monto_cop) values
          ('T_MOD', '${hoy}', 'ads1', 'BODY prueba', 4000), ('T_MOD', '${hoy}', 'ads1', 'Otra', 1000);
        insert into public.app_publicidad_reglas (cuenta, campana_patron, marca, canal) values ('T_MOD', 'body', 'Noara', 'tienda');
        insert into public.app_gastos_fijos (cuenta, concepto, categoria, monto_mensual, desde) values ('T_MOD', 'Fee operación', 'operacion', 3100, '${mes}');
        insert into public.app_gastos (cuenta, fecha, categoria, concepto, monto, origen, gasto_fijo)
          select 'T_MOD', '${hoy}', 'operacion', 'Pago del fee', 3100, 'extracto', id from public.app_gastos_fijos where cuenta = 'T_MOD';
        insert into public.app_gastos (cuenta, fecha, categoria, concepto, monto, origen) values ('T_MOD', '${hoy}', 'mercancia', 'Compra', 9999, 'manual');
      `);
      type R = {
        ventas: { marca: string; canal: string; forma: string; venta: string; costo: string }[];
        pauta: { marca: string; canal: string | null; cop: string }[];
        gastos: { categoria: string; origen: string; monto: string }[];
      };
      const leer = (u: string) => como(u, async () =>
        (await db.query<{ r: R }>(`select public.kpi_resultados('T_MOD', '${hoy}', '${hoy}') as r`)).rows[0]!.r);
      const r = await leer(dueno);
      const noara = r.ventas.find((v) => v.marca === 'Noara')!;
      expect(noara).toMatchObject({ canal: 'whatsapp', forma: 'pagado' });
      expect(Number(noara.venta)).toBe(50000);
      expect(Number(noara.costo)).toBe(20000);
      expect(r.pauta.map((p) => [p.marca, p.canal, Number(p.cop)])).toEqual([['Noara', 'tienda', 4000], ['Sin asignar', null, 1000]]);
      // El fijo se causa por día (3.100 / días del mes); su pago en el extracto y la compra de mercancía no restan.
      const dias = new Date(Number(hoy.slice(0, 4)), Number(hoy.slice(5, 7)), 0).getDate();
      expect(r.gastos.map((g) => [g.categoria, g.origen])).toEqual([['operacion', 'fijo'], ['software', 'manual']]);
      expect(Number(r.gastos[0]!.monto)).toBeCloseTo(3100 / dias, 6);
      // Sin ser socio no hay resultados, aunque tenga "resumen"; en kpi_utilidad ve el total de gastos pero no el detalle.
      const e = await leer(conResumen);
      expect(e.ventas).toEqual([]);
      expect(e.gastos).toEqual([]);
      const det = await como(conResumen, async () => (await db.query<{ d: unknown[] }>(
        `select public.kpi_utilidad('T_MOD', '${hoy}', '${hoy}') -> 'gastos' -> 'apps' -> 'detalle' as d`)).rows[0]!.d);
      expect(det).toEqual([]);
      await db.exec(`
        delete from public.app_gastos where cuenta = 'T_MOD' and categoria <> 'software';
        delete from public.app_gastos_fijos where cuenta = 'T_MOD';
        delete from public.app_publicidad_campanas where cuenta = 'T_MOD';
        delete from public.effi_remisiones where cuenta = 'T_MOD';`);
    });

    it('costo definido por artículo: reemplaza el de Effi solo en las órdenes que traen un artículo de la lista', async () => {
      await db.exec(`
        select public.effi_upsert_remisiones('T_MOD', 3, (select jsonb_agg(jsonb_build_object(
          'id', x.id, 'sucursal', '1', 'fecha_trans', to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS'), 'total', '100000.0000', 'devolucion', x.dev,
          'p_costo_promedio_empresa', '7000.0000', 'vigente', '1',
          'lista_formas_pago', jsonb_build_array(jsonb_build_object('t_forma_pago', '1', 'tipo_forma_pago', 'Contado', 'valor', '100000.00'))))
          from (values ('80', '50000'), ('81', '0')) x(id, dev)));
        insert into public.effi_ordenes (cuenta, empresa, sucursal, id, fecha_trans, vigente, sucursal_remision_v, id_remision_v, detalles) values
          ('T_MOD', 3, 1, 800, now(), false, 1, 80, '[{"articulo": 11, "cantidad": 2, "costo": 3000}, {"articulo": 12, "cantidad": 1, "costo": 1000}]'),
          ('T_MOD', 3, 1, 801, now(), false, 1, 81, '[{"articulo": 12, "cantidad": 7, "costo": 9999}]');
      `);
      const costo = (u: string) => como(u, async () => (await db.query<{ r: { ventas: { costo: string }[] } }>(
        `select public.kpi_resultados('T_MOD', '${hoy}', '${hoy}') as r`)).rows[0]!.r.ventas.reduce((a, v) => a + Number(v.costo), 0));
      const antes = await costo(dueno);
      await como(dueno, () => db.exec(`insert into public.app_costos_articulo (cuenta, articulo, costo) values ('T_MOD', 11, 20000)`));
      // Remisión 80: de 7.000 a 2 × 20.000 + 1.000 = 41.000, a la mitad por la devolución. La 81 no trae artículos de la lista.
      expect((await costo(dueno)) - antes).toBeCloseTo((41000 - 7000) / 2, 2);
      expect(await como(conResumen, async () => (await db.query('select 1 from public.app_costos_articulo')).rows)).toEqual([]);
      await db.exec(`
        delete from public.app_costos_articulo where cuenta = 'T_MOD';
        delete from public.effi_ordenes where cuenta = 'T_MOD' and id in (800, 801); delete from public.effi_remisiones where cuenta = 'T_MOD';`);
    });

    it('convenio 50-50: la parte del aliado y su alistamiento se causan por día de guía; la tarifa por guía también', async () => {
      // Guía con recaudo 100.000, flete 15.000 y costo 24.000 en el wallet; su orden trae el producto del convenio.
      await db.exec(`
        insert into public.effi_guias (cuenta, empresa, sucursal, id, guia, fecha_trans, est_guia_efficommerce, recaudo, valor_recaudo, t_trans_ref, sucursal_ref, id_ref)
          values ('T_MOD', 3, 1, 7, 'G7', now(), 2, true, 100000, 4, 1, 70);
        select public.effi_upsert_remisiones('T_MOD', 3, jsonb_build_array(jsonb_build_object(
          'id', '70', 'sucursal', '1', 'fecha_trans', to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS'), 'total', '100000.0000', 'devolucion', '0',
          'p_costo_promedio_empresa', '24000.0000', 'vigente', '1',
          'lista_formas_pago', jsonb_build_array(jsonb_build_object('t_forma_pago', '2', 'tipo_forma_pago', 'Contado a 1 día', 'valor', '100000.00')))));
        insert into public.effi_ordenes (cuenta, empresa, sucursal, id, fecha_trans, vigente, sucursal_remision_v, id_remision_v, detalles)
          values ('T_MOD', 3, 1, 700, now(), false, 1, 70, '[{"descripcion": "Blusa Prueba (S-M)", "cantidad": 5, "costo": 4800}]');
        insert into public.effi_wallet (cuenta, id, t_movimiento, valor, vigente, fecha_trans, guia_inicial) values
          ('T_MOD', 701, 1, 100000, true, now(), 'G7'), ('T_MOD', 702, 7, -15000, true, now(), 'G7'), ('T_MOD', 703, 13, -24000, true, now(), 'G7');
        refresh materialized view public.effi_mv_guia_wallet;
        insert into public.app_publicidad_campanas (cuenta, fecha, cuenta_ads, campana, monto_cop) values ('T_MOD', '${hoy}', 'ads1', 'Adsets - Blusa Prueba - ABO', 6000);
        insert into public.app_convenios (cuenta, nombre, patron_articulo, patron_campana, reparto, alistamiento_guia, servicio_guia, desde)
          values ('T_MOD', 'Convenio prueba', 'blusa prueba', 'blusa prueba', 0.5, 1650, 2300, '${mes}');
        insert into public.app_costos_guia (cuenta, concepto, categoria, monto_guia, desde) values ('T_MOD', 'Servicio por guía', 'operacion', 2300, '${mes}');
      `);
      const k = await como(socio, async () => (await db.query<{ c: { guias: number; utilidad: string; participacion: string; total: string; pauta: string; pendiente_giro: string }[] }>(
        `select public.kpi_resultados_convenios('T_MOD', '${hoy}', '${hoy}') as c`)).rows[0]!.c);
      expect(k).toHaveLength(1);
      // 100.000 − 15.000 − 24.000 − 1.650 − 2.300 − 6.000 = 51.050; al aliado 25.525 + 1.650 de alistamiento.
      expect(k[0]!.guias).toBe(1);
      expect(Number(k[0]!.pauta)).toBe(6000);
      expect(Number(k[0]!.utilidad)).toBe(51050);
      expect(Number(k[0]!.total)).toBe(27175);
      expect(Number(k[0]!.pendiente_giro)).toBe(27175);
      const g = await como(dueno, async () => (await db.query<{ r: { gastos: { origen: string; monto: string; n: number }[] } }>(
        `select public.kpi_resultados('T_MOD', '${hoy}', '${hoy}') as r`)).rows[0]!.r.gastos);
      expect(Number(g.find((x) => x.origen === 'convenio')!.monto)).toBe(27175);
      const porGuia = g.find((x) => x.origen === 'por_guia')!;
      expect(Number(porGuia.monto)).toBe(2300 * porGuia.n);
      // Sin ser socio no ve el convenio.
      expect(await como(conResumen, async () => (await db.query<{ c: unknown[] }>(
        `select public.kpi_resultados_convenios('T_MOD', '${hoy}', '${hoy}') as c`)).rows[0]!.c)).toEqual([]);
      await db.exec(`
        delete from public.app_convenios where cuenta = 'T_MOD'; delete from public.app_costos_guia where cuenta = 'T_MOD';
        delete from public.app_publicidad_campanas where cuenta = 'T_MOD'; delete from public.effi_wallet where cuenta = 'T_MOD' and id > 700;
        refresh materialized view public.effi_mv_guia_wallet;
        delete from public.effi_ordenes where cuenta = 'T_MOD' and id = 700; delete from public.effi_remisiones where cuenta = 'T_MOD';
        delete from public.effi_guias where cuenta = 'T_MOD' and id = 7;`);
    });

    it('gasto fijo compartido: cada cuenta asume su porcentaje de guías del mes y la suma no cambia', async () => {
      await db.exec(`
        insert into public.effi_accounts (slug, nombre, tipo, pais, divisa, empresa_id) values ('T_COMP', 'Tienda compartida', 'tienda', 'GT', 'GTQ', 4);
        insert into public.effi_guias (cuenta, empresa, sucursal, id, guia, fecha_trans, est_guia_efficommerce) values
          ('T_MOD', 3, 1, 901, 'C1', '2026-05-10 18:00Z', 1), ('T_MOD', 3, 1, 902, 'C2', '2026-05-11 18:00Z', 1), ('T_MOD', 3, 1, 903, 'C3', '2026-05-12 18:00Z', 1),
          ('T_COMP', 4, 1, 904, 'C4', '2026-05-20 18:00Z', 1);
        insert into public.app_gastos_fijos (cuenta, concepto, categoria, monto_mensual, desde, hasta, comparte_con)
          values ('T_MOD', 'Nómina', 'personal', 3100, '2026-05-01', '2026-06-30', 'T_COMP');
      `);
      const monto = async (cuenta: string, desde: string, hasta: string) => Number((await db.query<{ m: string }>(
        `select coalesce(sum(monto), 0) as m from public.app_gastos_fijos_causados('${cuenta}', '${desde}', '${hasta}')`)).rows[0]!.m);
      expect(await monto('T_MOD', '2026-05-01', '2026-05-31')).toBeCloseTo(2325);
      expect(await monto('T_COMP', '2026-05-01', '2026-05-31')).toBeCloseTo(775);
      // Un rango parcial usa el porcentaje del mes completo.
      expect(await monto('T_COMP', '2026-05-01', '2026-05-01')).toBeCloseTo(25);
      // Junio no tiene guías: queda entero en la cuenta del gasto.
      expect(await monto('T_MOD', '2026-06-01', '2026-06-30')).toBeCloseTo(3100);
      expect(await monto('T_COMP', '2026-06-01', '2026-06-30')).toBe(0);
      const p = await db.query<{ ok: boolean }>("select has_function_privilege('authenticated', 'public.app_gastos_fijos_causados(text, date, date)', 'execute') as ok");
      expect(p.rows[0]!.ok).toBe(false);
      await db.exec(`
        delete from public.app_gastos_fijos where cuenta = 'T_MOD'; delete from public.effi_guias where id between 901 and 904;
        delete from public.auto_config where cuenta = 'T_COMP'; delete from public.effi_accounts where slug = 'T_COMP';`);
    });

    it('app_cuentas_visibles_en es la unión de los módulos y no la puede ejecutar anon', async () => {
      const r = await como(conResumen, () => db.query<{ v: string[] }>("select public.app_cuentas_visibles_en(array['resumen', 'novedades']) as v"));
      expect(r.rows[0].v).toEqual(['T_MOD']);
      const n = await como(soloNovedades, () => db.query<{ v: string[] }>("select public.app_cuentas_visibles_en(array['resumen', 'dinero']) as v"));
      expect(n.rows[0].v).toEqual([]);
      const g = await db.query<{ ok: boolean }>("select has_function_privilege('anon', 'public.app_cuentas_visibles_en(text[])', 'execute') as ok");
      expect(g.rows[0].ok).toBe(false);
    });

    it('En vivo: con solo "guias" la operación sale pero los campos de dinero salen en 0/false; con "dinero" o "resumen" salen llenos', async () => {
      const soloGuias = '00000000-0000-0000-0000-000000000014';
      const conDinero = '00000000-0000-0000-0000-000000000015';
      await db.query("insert into auth.users (id, email) values ($1, 'guias@example.com'), ($2, 'dinero@example.com')", [soloGuias, conDinero]);
      await db.exec(`
        update public.app_usuarios set rol = 'empleado', activo = true where user_id in ('${soloGuias}', '${conDinero}');
        insert into public.app_permisos (user_id, cuenta, modulos) values
          ('${soloGuias}', 'T_MOD', array['guias']), ('${conDinero}', 'T_MOD', array['guias', 'dinero']);
        insert into public.effi_wallet (cuenta, id, t_movimiento, valor, vigente, fecha_trans) values ('T_MOD', 1, 1, 300, true, now());
        insert into public.effi_guia_estados (cuenta, empresa, sucursal, id_guia, fecha_hist_est, guia_inicial_adicional, est_guia_new, est_guia_new_efficommerce)
          values ('T_MOD', 3, 1, 1, now(), false, 2, 2);
        update public.effi_guias set valor_recaudo = 100, fecha_recaudo = now() where cuenta = 'T_MOD' and id = 1;
      `);
      const leer = (u: string) =>
        como(u, async () => {
          const r = await db.query<{ recaudo: string; pagos: string; eventos: number; valor: string; pagada: boolean; ops: number }>(
            `with v as (select public.envivo_vivo(array['T_MOD'], 60) as j)
             select (j -> 'pulso' -> 'cuentas' -> 0 ->> 'recaudo_hoy') as recaudo, (j -> 'pulso' -> 'cuentas' -> 0 ->> 'pagos_hoy') as pagos,
                    jsonb_array_length(j -> 'eventos') as eventos, (j -> 'eventos' -> 0 ->> 'valor_recaudo') as valor,
                    (j -> 'eventos' -> 0 ->> 'pagada')::boolean as pagada,
                    (select count(*) from jsonb_each(j -> 'pulso' -> 'cuentas' -> 0 -> 'hoy'))::int as ops
             from v`,
          );
          return r.rows[0];
        });
      const sin = await leer(soloGuias);
      expect(sin.eventos).toBe(1);
      expect(Number(sin.recaudo)).toBe(0);
      expect(Number(sin.pagos)).toBe(0);
      expect(Number(sin.valor)).toBe(0);
      expect(sin.pagada).toBe(false);
      for (const u of [conDinero, conResumen, dueno, socio]) {
        const con = await leer(u);
        if (u === conResumen) {
          // "resumen" no incluye "guias": no ve En vivo, pero si lo viera el dinero saldría lleno (ver app_cuentas_visibles_en).
          expect(con.eventos).toBe(0);
          continue;
        }
        expect(Number(con.recaudo)).toBe(300);
        expect(Number(con.pagos)).toBe(1);
        expect(Number(con.valor)).toBe(100);
        expect(con.pagada).toBe(true);
      }
    });

    it('ninguna función ni política pública usa app_cuentas_visibles() sin módulo', async () => {
      const f = await db.query<{ proname: string }>(
        "select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prosrc ~ 'app_cuentas_visibles[(][)]'",
      );
      expect(f.rows).toEqual([]);
      const p = await db.query<{ policyname: string }>(
        "select policyname from pg_policies where schemaname = 'public' and (coalesce(qual, '') || coalesce(with_check, '')) ~ 'app_cuentas_visibles[(][)]'",
      );
      expect(p.rows).toEqual([]);
    });
  });

  describe('effi_ingest (lo que guarda el sync de Effi)', () => {
    const resp = (data: unknown[]) => JSON.stringify({ ok: true, data, paginacion: { total: data.length, total_paginas: 1 } });
    const ingest = async (recurso: string, data: unknown[]) =>
      (await db.query<{ n: number }>('select public.effi_ingest($1, $2, $3::jsonb) as n', ['TIENDA_ING', recurso, resp(data)])).rows[0]!.n;

    beforeAll(async () => {
      await db.exec(`insert into public.effi_accounts (slug, nombre, tipo, pais, divisa, tz_offset_min) values ('TIENDA_ING', 'Ingesta', 'tienda', 'CO', 'COP', -300)`);
    });

    it('guarda guías, quita campos vacíos y toma la empresa de la primera guía', async () => {
      const g = { id: 1, empresa: 555, sucursal: 1, guia: '9001', recaudo: 1, valor_recaudo: '89900.00', fecha_trans: '2026-10-20 15:00:00', fecha_estado_final: '' };
      expect(await ingest('guias', [g])).toBe(1);
      expect(await ingest('guias', [g])).toBe(1); // upsert: actualiza, no duplica
      const r = await db.query<{ n: number; empresa: string; utc: string }>(
        `select (select count(*)::int from public.effi_guias where cuenta = 'TIENDA_ING') n,
                (select empresa_id::text from public.effi_accounts where slug = 'TIENDA_ING') empresa,
                (select to_char(fecha_trans at time zone 'UTC', 'YYYY-MM-DD HH24:MI') from public.effi_guias where cuenta = 'TIENDA_ING') utc`);
      expect(r.rows[0]).toEqual({ n: 1, empresa: '555', utc: '2026-10-20 15:00' });
    });

    it('guarda el historial (id → id_guia, empresa de la cuenta), no lo duplica y actualiza el último cambio', async () => {
      const h = { id: 1, sucursal: 1, fecha_hist_est: '2026-10-22 08:30:00', guia_inicial_adicional: 1, est_guia_new: 4, estado_new: 'Entregada', guia: '9001' };
      expect(await ingest('hist', [h])).toBe(1);
      expect(await ingest('hist', [h])).toBe(0);
      const r = await db.query<{ u: string }>(`select to_char(ultimo_cambio_estado at time zone 'UTC', 'YYYY-MM-DD HH24:MI') u from public.effi_guias where cuenta = 'TIENDA_ING'`);
      expect(r.rows[0]!.u).toBe('2026-10-22 08:30');
    });

    it('el historial actualiza el estado de la guía (inicial y adicional) y una guía releída no vuelve atrás', async () => {
      const g = { id: 2, empresa: 555, sucursal: 1, guia: '9002', recaudo: 0, valor_recaudo: '0', est_guia_efficommerce: 1, estado_efficommerce: 'Generada', fecha_trans: '2026-11-03 15:00:00' };
      await ingest('guias', [g]);
      const h = (fecha: string, est: number, estado: string, inicial = 1) =>
        ({ id: 2, sucursal: 1, fecha_hist_est: fecha, guia_inicial_adicional: inicial, est_guia_new: est * 10, estado_new: estado, est_guia_new_efficommerce: est, estado_new_efficommerce: estado, guia: '9002' });
      // Llegan desordenados: manda el más reciente.
      await ingest('hist', [h('2026-11-06 09:00:00', 4, 'Entregada a destino'), h('2026-11-04 10:00:00', 2, 'En transito')]);
      await ingest('hist', [h('2026-11-07 11:00:00', 2, 'En transito', 0)]);
      const leer = async () => (await db.query<{ est: number; adic: number; final: string; estado_u: string }>(
        `select g.est_guia_efficommerce est, g.est_guia_adicional_efficommerce adic,
                to_char(g.fecha_estado_final at time zone 'UTC', 'YYYY-MM-DD HH24:MI') final, v.estado_u
           from public.effi_guias g join public.v_guias v using (cuenta, empresa, sucursal, id)
          where g.cuenta = 'TIENDA_ING' and g.id = 2`)).rows[0];
      expect(await leer()).toEqual({ est: 4, adic: 2, final: '2026-11-06 09:00', estado_u: 'ENTREGADO' });
      await ingest('guias', [g]); // el sync vuelve a traer la guía con el estado viejo
      expect((await leer())!.est).toBe(4);
      // Effi ya la tiene devuelta (el historial no trajo ese cambio): el estado final de la guía manda.
      await ingest('guias', [{ ...g, est_guia_efficommerce: 5, estado_efficommerce: 'Devolución a origen', fecha_estado_final: '2026-11-09 12:00:00' }]);
      expect(await leer()).toEqual({ est: 5, adic: 2, final: '2026-11-09 12:00', estado_u: 'DEVOLUCION' });
    });

    it('relee cada día las guías de los últimos 45 días', async () => {
      const r = await db.query<{ command: string }>(`select command from cron.job where jobname = 'effi-releer-guias'`);
      expect(r.rows[0]!.command).toMatch(/effi_sync_encolar\('guias'/);
    });

    it('guarda remisiones con su forma de pago (contado = pagada) y sin campos vacíos', async () => {
      const rm = { id: '7', sucursal: '1', fecha_trans: '2026-11-03 14:00:00', total: '99900.0000', vigente: '1', fecha_anular: '', id_guia_transporte: '2',
        lista_formas_pago: [{ t_forma_pago: '2', tipo_forma_pago: 'Contado a 1 día', valor: '99900.00' }] };
      expect(await ingest('remisiones', [rm])).toBe(1);
      expect(await ingest('remisiones', [{ ...rm, lista_formas_pago: [{ t_forma_pago: '1', tipo_forma_pago: 'Contado', valor: '99900.00' }] }])).toBe(1);
      const r = await db.query<{ pagada: boolean; empresa: string; vigente: boolean }>(`select pagada, empresa::text, vigente from public.effi_remisiones where cuenta = 'TIENDA_ING'`);
      expect(r.rows).toEqual([{ pagada: true, empresa: '555', vigente: true }]);
    });

    it('guarda órdenes sin datos de la clienta, con etiquetas, detalle y la hora en que cambia el estado', async () => {
      const o = { id: '900', sucursal: '1', fecha_trans: '2026-11-03 14:00:00', est_orden_v: '1', estado: 'Generada', total: '120000.0000',
        ecommerce: '4', nombre_ecommerce: 'TIENDA', name_venta_ecommerce: '#1', nombre_cliente: 'No se guarda', telefono_cliente: '300',
        email_cliente: 'x@y.co', direccion_cliente: 'Calle 1', observacion: 'Tags: releasit_cod_form<br />Cash on Delivery (COD)', vigente: '1',
        nombre_ciudad: 'Ciudad', id_remision_v: '',
        lista_formas_pago: [{ t_forma_pago: '2', tipo_forma_pago: 'Contado a 1 día', valor: '120000.00' }],
        lista_detalles: [{ articulo: '13', descripcion: 'Prenda (Negro / L)', cantidad: '2.000', p_venta: '60000.0000', descuento: '0.0000', p_costo_promedio_empresa: '11000.0000', gift: '0' }] };
      expect(await ingest('ordenes', [o])).toBe(1);
      const leer = async () => (await db.query<{ est: number; desde: string | null; etiquetas: string[]; pagada: boolean; det: { articulo: number; costo: number }[]; rem: string | null }>(
        `select est_orden_v est, to_char(estado_desde, 'YYYY-MM-DD HH24:MI') desde, etiquetas, pagada, detalles det, id_remision_v::text rem
           from public.effi_ordenes where cuenta = 'TIENDA_ING' and id = 900`)).rows[0]!;
      expect(await leer()).toMatchObject({ est: 1, desde: '2026-11-03 14:00', etiquetas: ['releasit', 'cod'], pagada: false, rem: null });
      expect((await leer()).det).toEqual([{ articulo: 13, descripcion: 'Prenda (Negro / L)', cantidad: 2, p_venta: 60000, descuento: 0, costo: 11000, gift: false }]);
      const cols = await db.query<{ c: string }>(`select string_agg(column_name, ',') c from information_schema.columns where table_name = 'effi_ordenes'`);
      expect(cols.rows[0]!.c).not.toMatch(/(^|,)(cliente|nombre_cliente|id_cliente|dni_cliente|telefono_cliente|direccion_cliente|email_cliente|observacion)(,|$)/);
      // Misma lectura: el estado no cambia y estado_desde tampoco.
      await ingest('ordenes', [o]);
      expect((await leer()).desde).toBe('2026-11-03 14:00');
      // Confirmada y remisionada: estado_desde pasa a la hora de la lectura.
      await ingest('ordenes', [{ ...o, est_orden_v: '2', estado: 'CONFIRMADO EFFICHAT', sucursal_remision_v: '1', id_remision_v: '50' }]);
      const r = await leer();
      expect(r).toMatchObject({ est: 2, rem: '50' });
      expect(r.desde).not.toBe('2026-11-03 14:00');
      // Pagada por pasarela: la orden sigue en "Contado a 1 día" pero la observación trae Bold.
      await ingest('ordenes', [{ ...o, observacion: 'Pago con Bold' }]);
      expect((await leer()).pagada).toBe(true);
      const crons = await db.query<{ jobname: string }>(`select jobname from cron.job where jobname like 'effi-releer-ordenes%' order by 1`);
      expect(crons.rows.map((x) => x.jobname)).toEqual(['effi-releer-ordenes-45d', 'effi-releer-ordenes-7d']);
    });

    it('agrupa motivos de anulación y tapa datos personales', async () => {
      const g = async (t: string | null) => (await db.query<{ g: string }>('select public.effi_motivo_grupo($1) g', [t])).rows[0]!.g;
      expect(await g('x')).toBe('Sin motivo válido');
      expect(await g('.')).toBe('Sin motivo válido');
      expect(await g(null)).toBe('Sin motivo válido');
      expect(await g('NO CONTESTA NINGÚN MEDIO')).toBe('Sin contacto');
      expect(await g('Repetido')).toBe('Repetido');
      expect(await g('NTC')).toBe('Sin cobertura');
      expect(await g('se anula por falta de producto en 953')).toBe('Falta de producto');
      expect(await g('Anulación automática por pedido cancelado en Shopify')).toBe('Cancelado en la tienda');
      expect(await g('cliente cancela, dice no haber hecho pedido')).toBe('No reconoce el pedido');
      expect(await g('no interesado')).toBe('Cliente cancela');
      expect(await g('Pedido pagado por anticipado. Se reemplaza por remisión con forma de pago Contado.')).toBe('Se rehace');
      expect(await g('se anula por falta de stock en producto')).toBe('Falta de producto');
      expect(await g('se anula por faltante en tangas')).toBe('Falta de producto');
      expect(await g('nttc')).toBe('Sin cobertura');
      expect(await g('Rehecha: clienta pide otro color en vez de rojo')).toBe('Se rehace');
      expect(await g('Rehecha sin recaudo: clienta pago por Bold')).toBe('Se rehace');
      expect(await g('Clienta corrige: 5 unidades')).toBe('Se rehace');
      expect(await g('Pedido de prueba de automatización - no despachar')).toBe('Pedido de prueba');
      expect(await g('sin información')).toBe('Sin motivo válido');
      expect(await g('[número]')).toBe('Sin motivo válido');
      expect(await g('se anula por direccion')).toBe('Error en el pedido');
      const t = (await db.query<{ t: string }>(`select public.effi_texto_seguro('Clienta (315 808 2803) dice<br />que no: a@b.co') t`)).rows[0]!.t;
      expect(t).toBe('Clienta ([número]) dice que no: [correo]');
    });

    it('torre: reemplazo de remisión, cancelaciones sin motivo y alerta de pagado que se cierra', async () => {
      const dueno = '00000000-0000-0000-0000-000000000001';
      await db.exec(`delete from public.effi_ordenes where cuenta = 'TIENDA_ING'`);
      const ahora = Date.now();
      const f = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
      const cp = (t: string) => [{ t_forma_pago: t, tipo_forma_pago: t === '1' ? 'Contado' : 'Contado a 1 día', valor: '100000.00' }];
      await ingest('remisiones', [
        // Anulada y su duplicado de contado creado 6 s antes de anularla (misma clienta, sin pedido de Shopify).
        { id: '301', sucursal: '1', cliente: '77', total: '100000', vigente: '0', fecha_trans: f(ahora - 3600_000), fecha_anular: f(ahora - 600_000),
          observacion_anular: 'Pedido pagado por anticipado. Se reemplaza', lista_formas_pago: cp('2'), name_venta_ecommerce: '#1' },
        { id: '302', sucursal: '1', cliente: '77', total: '100000', vigente: '1', fecha_trans: f(ahora - 606_000), id_guia_transporte: '40', lista_formas_pago: cp('1') },
        // Pagada cuya guía se devolvió, de otra clienta.
        { id: '303', sucursal: '1', cliente: '88', total: '100000', vigente: '1', fecha_trans: f(ahora - 5 * 86400_000), id_guia_transporte: '41',
          lista_formas_pago: cp('1'), convenio_dropshipping: 'abc' },
      ]);
      await db.exec(`insert into public.effi_guias (cuenta, empresa, sucursal, id, guia, fecha_trans, est_guia_efficommerce, recaudo, valor_recaudo, t_trans_ref, sucursal_ref, id_ref)
        values ('TIENDA_ING', 555, 1, 41, 'GP41', now() - interval '5 days', 5, false, 0, 4, 1, 303)`);
      await ingest('ordenes', [
        { id: '801', sucursal: '1', cliente: '90', fecha_trans: f(ahora - 86400_000), est_orden_v: '1', estado: 'Generada', total: '50000', vigente: '0',
          fecha_anular: f(ahora - 3600_000), observacion_anular: 'x', lista_formas_pago: cp('2') },
        { id: '802', sucursal: '1', cliente: '91', fecha_trans: f(ahora - 86400_000), est_orden_v: '1', estado: 'Generada', total: '50000', vigente: '0',
          fecha_anular: f(ahora - 3600_000), observacion_anular: 'No contesta ningún medio', lista_formas_pago: cp('2') },
        { id: '803', sucursal: '1', cliente: '92', fecha_trans: f(ahora - 50 * 3600_000), est_orden_v: '1', estado: 'Generada', total: '70000', vigente: '1', lista_formas_pago: cp('2') },
      ]);
      const rr = await db.query<{ nueva: string }>(`select id_nueva::text nueva from public.v_remision_reemplazo where cuenta = 'TIENDA_ING' and id = 301`);
      expect(rr.rows).toEqual([{ nueva: '302' }]);
      expect((await db.query<{ d: boolean }>(`select dropshipping d from public.effi_remisiones where cuenta = 'TIENDA_ING' and id = 303`)).rows[0]!.d).toBe(true);
      type Torre = { alertas_pagados: { guia: string; remision: string | null }[]; cola: { resumen: { est_orden_v: number; n: number; mas_48h: number }[] };
        cancelaciones: { sin_motivo_valido: { motivo: string }[]; por_motivo: { motivo: string; n: number }[] };
        remisiones: { anuladas: { con_reemplazo: number; sin_reemplazo: unknown[] } } };
      const torre = () => como(dueno, async () => (await db.query<{ t: Torre }>(`select public.torre_operativa('TIENDA_ING') t`)).rows[0]!.t);
      let t = await torre();
      expect(t.alertas_pagados.map((a) => a.guia)).toEqual(['GP41']);
      expect(t.cola.resumen).toMatchObject([{ est_orden_v: 1, n: 1, mas_48h: 1 }]);
      expect(t.cancelaciones.sin_motivo_valido.map((x) => x.motivo)).toEqual(['x']);
      expect(t.cancelaciones.por_motivo).toEqual(expect.arrayContaining([expect.objectContaining({ motivo: 'Sin contacto', n: 1 })]));
      expect(t.remisiones.anuladas).toMatchObject({ con_reemplazo: 1, sin_reemplazo: [] });
      // Se reembolsó: alguien lo registra y la alerta sale.
      await como(dueno, () => db.query(`select public.torre_cerrar_alerta('TIENDA_ING', 'GP41', 'Reembolso por transferencia')`));
      t = await torre();
      expect(t.alertas_pagados).toEqual([]);
      // Sin el módulo "torre" no se ve nada.
      expect(await como(null, async () => (await db.query<{ t: Torre | null }>(`select public.torre_operativa('TIENDA_ING') t`)).rows[0]!.t)).toBeNull();
    });

    it('guarda wallet y novedades, y rechaza recursos o cuentas desconocidas', async () => {
      expect(await ingest('wallet', [{ id: 77, t_movimiento: 1, tipo_movimiento: 'Recaudo de venta', valor: '89900.00', guia_inicial: '9001', fecha_trans: '2026-10-23 10:00:00' }])).toBe(1);
      expect(await ingest('novedades_2', [{ id: 5, empresa: 555, guia: '9001', estado_novedad: 'Abierta' }])).toBe(1);
      await expect(ingest('otra_cosa', [{ id: 1 }])).rejects.toThrow(/Recurso desconocido/);
      await expect(db.query(`select public.effi_ingest('NO_EXISTE', 'guias', '{"data":[]}')`)).rejects.toThrow(/Cuenta desconocida/);
    });

    it('un usuario con sesión no puede llamarla', async () => {
      await expect(como(null, () => db.query(`select public.effi_ingest('TIENDA_ING', 'guias', '{"data":[]}')`))).rejects.toThrow(/permission denied/);
    });

    it('deja programados el sync cada minuto y el refresco de resúmenes activo', async () => {
      const r = await db.query<{ jobname: string; active: boolean }>(`select jobname, active from cron.job where jobname in ('effi-sync', 'effi-resumenes') order by 1`);
      expect(r.rows).toEqual([{ jobname: 'effi-resumenes', active: true }, { jobname: 'effi-sync', active: true }]);
      const ag = await db.query<{ jobname: string }>(`select jobname from cron.job where jobname in ('auto-vigilancia', 'auto-convertir') order by 1`);
      expect(ag.rows.map((x) => x.jobname)).toEqual(['auto-convertir', 'auto-vigilancia']);
    });
  });

  describe('pedidos de Shopify', () => {
    it('guarda el pedido sin datos de la clienta y no deja que un webhook viejo pise uno nuevo', async () => {
      await db.exec(`insert into public.effi_accounts (slug, nombre, tipo, pais, divisa, tz_offset_min) values ('TIENDA_SHOP', 'Shop', 'tienda', 'CO', 'COP', -300) on conflict do nothing`);
      const p = {
        id: 5001, name: '#1001', created_at: '2026-12-16T10:00:00-05:00', updated_at: '2026-12-16T10:05:00-05:00', cancelled_at: null,
        financial_status: 'pending', fulfillment_status: null, payment_gateway_names: ['Cash on Delivery (COD)'], source_name: 'web',
        tags: 'releasit_cod_form, cod', currency: 'COP', subtotal_price: '99900.00', total_discounts: '50100.00', total_price: '99900.00',
        total_shipping_price_set: { shop_money: { amount: '0.00' } }, test: false, email: 'x@y.co', phone: '3000000000', note: 'Llamar',
        customer: { first_name: 'No', last_name: 'Guardar' },
        shipping_address: { name: 'No Guardar', address1: 'Calle 1', phone: '3000000000', city: 'Ciudad', province: 'Depto' },
        line_items: [{ variant_id: 77, product_id: 7, sku: 'ABC', title: 'Prenda', variant_title: 'Negro / S-M', quantity: 3, price: '50000.00', total_discount: '50100.00' }],
      };
      const up = (x: unknown) => db.query(`select public.shopify_upsert_pedido('TIENDA_SHOP', 'ZENIT', $1::jsonb)`, [JSON.stringify(x)]);
      await up(p);
      const leer = async () => (await db.query<{ name: string; etiquetas: string[]; ciudad: string; total: string; cancelado: string | null; lineas: unknown[] }>(
        `select name, etiquetas, ciudad, total::text, cancelado_en::text cancelado, lineas from public.shopify_pedidos where cuenta = 'TIENDA_SHOP' and id = 5001`)).rows[0]!;
      expect(await leer()).toMatchObject({ name: '#1001', etiquetas: ['releasit_cod_form', 'cod'], ciudad: 'Ciudad', total: '99900.00', cancelado: null });
      expect((await leer()).lineas).toEqual([{ variante: 77, producto: 7, sku: 'ABC', titulo: 'Prenda', variante_titulo: 'Negro / S-M', cantidad: 3, precio: 50000, descuento: 50100 }]);
      const fila = (await db.query<{ t: string }>(`select row_to_json(s)::text t from public.shopify_pedidos s where cuenta = 'TIENDA_SHOP'`)).rows[0]!.t;
      expect(fila).not.toMatch(/x@y\.co|3000000000|Guardar|Calle 1|Llamar/);
      // Cancelado en la tienda.
      await up({ ...p, updated_at: '2026-12-16T11:00:00-05:00', cancelled_at: '2026-12-16T11:00:00-05:00', cancel_reason: 'customer' });
      expect((await leer()).cancelado).not.toBeNull();
      // Un webhook anterior que llega tarde no revive el pedido.
      await up(p);
      expect((await leer()).cancelado).not.toBeNull();
      const priv = await db.query<{ ok: boolean }>(`select has_function_privilege('authenticated', 'public.shopify_upsert_pedido(text, text, jsonb)', 'execute') ok`);
      expect(priv.rows[0]!.ok).toBe(false);
    });

    it('la relectura guarda pedidos en lote y queda programada a diario', async () => {
      const lote = [5101, 5102].map((id) => ({ id, name: `#${id}`, created_at: '2026-09-02T10:00:00-05:00', updated_at: '2026-09-02T10:00:00-05:00', line_items: [] }));
      const n = await db.query<{ n: number }>(`select public.shopify_upsert_pedidos('TIENDA_SHOP', 'NOARA', $1::jsonb) n`, [JSON.stringify(lote)]);
      expect(n.rows[0]!.n).toBe(2);
      const c = await db.query<{ n: number }>(`select count(*)::int n from public.shopify_pedidos where cuenta = 'TIENDA_SHOP' and marca = 'NOARA'`);
      expect(c.rows[0]!.n).toBe(2);
      const cron = await db.query<{ schedule: string }>(`select schedule from cron.job where jobname = 'shopify-releer-diario'`);
      expect(cron.rows[0]!.schedule).toBe('0 9 * * *');
      await db.query(`select public.shopify_upsert_pedidos('TIENDA_SHOP', 'KORA', $1::jsonb)`, [JSON.stringify([{ id: 5201, line_items: [] }])]);
      // Una tienda nueva no necesita migración; la marca va en mayúsculas porque así cruza con el nombre de la tienda en Effi.
      await db.query(`select public.shopify_upsert_pedidos('TIENDA_SHOP', 'OTRATIENDA', $1::jsonb)`, [JSON.stringify([{ id: 5202, line_items: [] }])]);
      await expect(db.query(`select public.shopify_upsert_pedidos('TIENDA_SHOP', 'otra tienda', $1::jsonb)`, [JSON.stringify([{ id: 5203, line_items: [] }])])).rejects.toThrow(/marca_check/);
    });

    it('torre: pedido de Shopify sin orden en Effi y variante que cambia de artículo', async () => {
      const dueno = '00000000-0000-0000-0000-000000000001';
      const hace = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
      const ped = (id: number, h: number, extra: Record<string, unknown> = {}) => ({
        id, name: `#${id}`, created_at: hace(h), updated_at: hace(h), cancelled_at: null, test: false, total_price: '100000.00',
        payment_gateway_names: ['Cash on Delivery (COD)'],
        line_items: [{ variant_id: 9, product_id: 1, title: 'Blusa', variant_title: 'Negro / S', quantity: 1, price: '100000.00' }], ...extra });
      const orden = (id: number, pedido: number, h: number, articulo: number) => db.query(
        `insert into public.effi_ordenes (cuenta, empresa, sucursal, id, fecha_trans, ecommerce, nombre_ecommerce, id_venta_ecommerce, vigente, detalles)
         values ('TIENDA_ING', 555, 1, $1, $2, 3, 'ZENIT', $3, true, $4::jsonb)`,
        [id, hace(h), String(pedido), JSON.stringify([{ articulo, descripcion: 'Blusa (Negro / S)', cantidad: 1 }])]);
      // Antes de la conexión (no cuenta), con orden y artículo 26, con orden y artículo 1059 (cambio), sin orden, cancelado, muy reciente.
      await db.query(`select public.shopify_upsert_pedidos('TIENDA_ING', 'ZENIT', $1::jsonb)`, [JSON.stringify([
        ped(9000, 300), ped(9001, 200), ped(9002, 30), ped(9003, 20), ped(9004, 20, { cancelled_at: hace(19) }), ped(9005, 1), ped(9006, 20, { tags: 'releasit_cod_form, no-effi' })])]);
      await orden(9101, 9001, 200, 26);
      await orden(9102, 9002, 30, 1059);
      type T = { sin_orden: { pedido: string }[]; cambios_vinculo: { articulo_antes: string; articulo_ahora: string }[]; resumen: { marca: string; sin_orden: number }[] };
      const t = await como(dueno, async () => (await db.query<{ t: T }>(`select public.torre_shopify('TIENDA_ING', 30) t`)).rows[0]!.t);
      expect(t.sin_orden.map((x) => x.pedido)).toEqual(['#9003']);
      expect(t.cambios_vinculo).toMatchObject([{ articulo_antes: '26', articulo_ahora: '1059' }]);
      expect(t.resumen).toMatchObject([{ marca: 'ZENIT', sin_orden: 1 }]);
      expect(await como(null, async () => (await db.query<{ t: T | null }>(`select public.torre_shopify('TIENDA_ING', 30) t`)).rows[0]!.t)).toBeNull();
    });
  });

  describe('script conectar-cuenta-effi.sql', () => {
    const script = readFileSync(join(SUPABASE, 'scripts', 'conectar-cuenta-effi.sql'), 'utf8');

    it('sin API key no hace nada y avisa', async () => {
      await expect(db.exec(script)).rejects.toThrow(/Pega tu API key/);
    });

    it('con la key crea la cuenta, guarda la key en Vault, encola la historia y apaga la demo', async () => {
      await db.exec(`insert into public.effi_accounts (slug, nombre, tipo, pais, divisa) values ('DEMO_X_CO', 'demo', 'tienda', 'CO', 'COP')`);
      const sql = script
        .replace("'PEGA_AQUI_TU_API_KEY';", "'clave-de-prueba-0123456789-abcdef';")
        .replace("'TIENDA_CO';", "'TIENDA_SCRIPT_GT';")
        .replace("v_pais         text    := 'CO';", "v_pais         text    := 'GT';");
      await db.exec(sql);
      const r = await db.query<Record<string, unknown>>(`
        select (select divisa from public.effi_accounts where slug = 'TIENDA_SCRIPT_GT') divisa,
               (select tz_offset_min from public.effi_accounts where slug = 'TIENDA_SCRIPT_GT') tz,
               (select count(*)::int from vault.decrypted_secrets where name = 'effi_api_key_TIENDA_SCRIPT_GT' and decrypted_secret = 'clave-de-prueba-0123456789-abcdef') key,
               (select string_agg(recurso, ',' order by id) from public.effi_sync_jobs where cuenta = 'TIENDA_SCRIPT_GT') jobs,
               (select activa from public.effi_accounts where slug = 'DEMO_X_CO') demo_activa`);
      expect(r.rows[0]).toEqual({ divisa: 'GTQ', tz: -360, key: 1, jobs: 'guias,hist,wallet,novedades_1,novedades_2', demo_activa: false });
      // Correrlo otra vez (p. ej. al renovar la key) no duplica la carga histórica.
      await db.exec(sql);
      const j = await db.query<{ n: number }>(`select count(*)::int n from public.effi_sync_jobs where cuenta = 'TIENDA_SCRIPT_GT'`);
      expect(j.rows[0]!.n).toBe(5);
    });
  });

  describe('effi_activar_cuenta', () => {
    it('exige una API key propia y encola toda la historia con las guías primero', async () => {
      await db.exec(`
        insert into public.effi_accounts (slug, nombre, tipo, pais, divisa, activa) values
          ('ACT_UNO_CO', 'Uno', 'tienda', 'CO', 'COP', true), ('ACT_DOS_CO', 'Dos', 'tienda', 'CO', 'COP', false);
        select public.effi_set_api_key('ACT_UNO_CO', 'clave-de-prueba-uno-0123456789');
      `);
      const activar = () => db.exec(`select public.effi_activar_cuenta('ACT_DOS_CO')`);
      await expect(activar()).rejects.toThrow(/Falta la API key/);
      await db.exec(`select public.effi_set_api_key('ACT_DOS_CO', 'clave-de-prueba-uno-0123456789')`);
      await expect(activar()).rejects.toThrow(/misma de otra cuenta/);
      await db.exec(`select public.effi_set_api_key('ACT_DOS_CO', 'clave-de-prueba-dos-0123456789')`);
      await activar();
      await activar(); // repetirla no duplica la carga
      const r = await db.query<Record<string, unknown>>(`
        select (select activa from public.effi_accounts where slug = 'ACT_DOS_CO') activa,
               (select string_agg(recurso, ',' order by id) from public.effi_sync_jobs where cuenta = 'ACT_DOS_CO') jobs`);
      expect(r.rows[0]).toEqual({ activa: true, jobs: 'guias,ordenes,remisiones,wallet,novedades_2,novedades_1,hist' });
    });
  });

  describe('dos tiendas en el mismo país', () => {
    it('la cuenta de Meta asignada va solo a su tienda; las demás siguen por país', async () => {
      await db.exec(`
        update public.effi_accounts set recibe_meta = false where pais = 'CO';
        insert into public.effi_accounts (slug, nombre, tipo, pais, divisa, recibe_meta) values
          ('PAU_UNO_CO', 'Uno', 'tienda', 'CO', 'COP', true), ('PAU_DOS_CO', 'Dos', 'tienda', 'CO', 'COP', false);
        insert into public.meta_cuentas_ads (id, nombre, cuenta) values ('901', 'Ads Dos', 'PAU_DOS_CO');
      `);
      const filas = [
        { pais: 'CO', fecha: '2026-12-01', cuenta_ads: 'Ads Uno', campana: 'a', monto_cop: 100 },
        { pais: 'CO', fecha: '2026-12-01', cuenta_ads: 'Ads Dos', campana: 'b', monto_cop: 40 },
        { pais: 'EC', fecha: '2026-12-01', cuenta_ads: 'Ads Dos', campana: 'b', monto_cop: 2 },
      ];
      const r = await db.query<{ r: Record<string, unknown> }>(
        `select public.meta_guardar($1::jsonb, array['Ads Uno', 'Ads Dos'], '2026-12-01', '2026-12-01') r`, [JSON.stringify(filas)]);
      expect(r.rows[0]!.r).toEqual({ filas: 3, omitidas: 0, por_tienda: { PAU_UNO_CO: 100, PAU_DOS_CO: 42 } });
    });

    it('una carga larga pendiente no frena la relectura de las demás ni se duplica', async () => {
      await db.exec(`
        update public.effi_accounts set activa = slug in ('PAU_UNO_CO', 'PAU_DOS_CO');
        insert into public.effi_sync_jobs (cuenta, recurso, desde_utc, hasta_utc, avance_utc)
        values ('PAU_DOS_CO', 'ordenes', now() - interval '60 days', now(), now() - interval '50 days');
      `);
      const encolar = async () => (await db.query<{ n: number }>(`select public.effi_sync_encolar('ordenes', now() - interval '7 days', now()) n`)).rows[0]!.n;
      expect(await encolar()).toBe(1);
      expect(await encolar()).toBe(0); // la de recién ya cubre el rango
    });

    it('la limpieza borra solo avisos procesados de más de 7 días', async () => {
      await db.exec(`
        insert into public.effi_webhook_events (cuenta, delivery_id, evento, payload, recibido_en, procesado_en) values
          ('PAU_UNO_CO', 'viejo', 'e', '{}', now() - interval '9 days', now()),
          ('PAU_UNO_CO', 'viejo-sin-procesar', 'e', '{}', now() - interval '9 days', null),
          ('PAU_UNO_CO', 'nuevo', 'e', '{}', now(), now());
        select public.limpiar_registros_tecnicos();
      `);
      const r = await db.query<{ d: string }>(`select string_agg(delivery_id, ',' order by delivery_id) d from public.effi_webhook_events where cuenta = 'PAU_UNO_CO'`);
      expect(r.rows[0]!.d).toBe('nuevo,viejo-sin-procesar');
    });
  });

  describe('effi_renombrar_cuenta', () => {
    it('mueve guías, historial, sync y la API key al nombre nuevo y borra el viejo', async () => {
      await db.exec(`
        insert into public.effi_accounts (slug, nombre, tipo, pais, divisa, empresa_id) values ('REN_EFFI', 'Ren', 'tienda', 'CO', 'COP', 7);
        insert into public.effi_guias (cuenta, empresa, sucursal, id, guia) values ('REN_EFFI', 7, 1, 1, 'R1');
        insert into public.effi_guia_estados (cuenta, empresa, sucursal, id_guia, fecha_hist_est, guia_inicial_adicional, est_guia_new) values ('REN_EFFI', 7, 1, 1, now(), true, 2);
        insert into public.effi_sync_jobs (cuenta, recurso, desde_utc, hasta_utc, avance_utc) values ('REN_EFFI', 'guias', now() - interval '1 day', now(), now() - interval '1 day');
        select public.effi_set_api_key('REN_EFFI', 'clave-de-prueba-renombrar-123456');
      `);
      await db.exec(`select public.effi_renombrar_cuenta('REN_EFFI', 'REN_CO')`);
      const r = await db.query<Record<string, unknown>>(`
        select (select count(*)::int from public.effi_accounts where slug = 'REN_EFFI') viejo,
               (select empresa_id::int from public.effi_accounts where slug = 'REN_CO') empresa,
               (select count(*)::int from public.effi_guias where cuenta = 'REN_CO') guias,
               (select count(*)::int from public.effi_guia_estados where cuenta = 'REN_CO') estados,
               (select count(*)::int from public.effi_sync_jobs where cuenta = 'REN_CO') jobs,
               (select count(*)::int from vault.decrypted_secrets where name = 'effi_api_key_REN_CO' and decrypted_secret = 'clave-de-prueba-renombrar-123456') key,
               (select bloqueado_hasta = '-infinity' from public.effi_sync_lock) candado_libre`);
      expect(r.rows[0]).toEqual({ viejo: 0, empresa: 7, guias: 1, estados: 1, jobs: 1, key: 1, candado_libre: true });
    });

    it('rechaza nombres inválidos o ya usados', async () => {
      await expect(db.exec(`select public.effi_renombrar_cuenta('REN_CO', 'minusculas')`)).rejects.toThrow(/MAYÚSCULAS/);
      await expect(db.exec(`select public.effi_renombrar_cuenta('NO_EXISTE_CO', 'OTRA_CO')`)).rejects.toThrow(/desconocida/);
    });

    it('el script de conexión exige que el nombre termine en el país', async () => {
      const script = readFileSync(join(SUPABASE, 'scripts', 'conectar-cuenta-effi.sql'), 'utf8')
        .replace("'PEGA_AQUI_TU_API_KEY';", "'clave-de-prueba-0123456789-abcdef';")
        .replace("'TIENDA_CO';", "'MI_MARCA_EFFI';");
      await expect(db.exec(script)).rejects.toThrow(/debe terminar en _CO/);
    });

    it('un usuario con sesión no puede renombrar cuentas', async () => {
      await expect(como(null, () => db.query(`select public.effi_renombrar_cuenta('REN_CO', 'REN2_CO')`))).rejects.toThrow(/permission denied/);
    });
  });

  describe('tiempo real (envivo_senales)', () => {
    it('una ingesta de varias filas deja una sola señal por cuenta', async () => {
      await db.exec(`insert into public.effi_accounts (slug, nombre, tipo, pais, divisa, empresa_id) values ('RT_CO', 'RT', 'tienda', 'CO', 'COP', 9)`);
      await db.exec(`insert into public.effi_guia_estados (cuenta, empresa, sucursal, id_guia, fecha_hist_est, guia_inicial_adicional, est_guia_new)
        values ('RT_CO', 9, 1, 1, now(), true, 2), ('RT_CO', 9, 1, 2, now(), true, 4)`);
      const r = await db.query<{ n: number }>(`select count(*)::int n from public.envivo_senales where cuenta = 'RT_CO'`);
      expect(r.rows[0]!.n).toBe(1);
    });

    it('las órdenes del agente también marcan la cuenta', async () => {
      await db.exec(`delete from public.envivo_senales where cuenta = 'RT_CO'`);
      await db.exec(`insert into public.auto_ordenes (cuenta, sucursal, id, fecha_orden) values ('RT_CO', 1, 77, now())`);
      const r = await db.query<{ n: number }>(`select count(*)::int n from public.envivo_senales where cuenta = 'RT_CO'`);
      expect(r.rows[0]!.n).toBe(1);
    });

    it('un usuario sin acceso a la cuenta no ve su señal', async () => {
      const r = await como('00000000-0000-0000-0000-0000000000ee', () => db.query(`select * from public.envivo_senales where cuenta = 'RT_CO'`));
      expect(r.rows).toEqual([]);
    });

    it('las funciones del webhook solo las usa el servidor', async () => {
      for (const f of [`effi_sync_token_valor()`, `effi_webhook_secreto('RT_CO', 'guia_transporte.tracking')`,
        `effi_set_webhook_secreto('RT_CO', 'guia_transporte.tracking', 'x')`]) {
        await expect(como(null, () => db.query(`select public.${f}`))).rejects.toThrow(/permission denied/);
      }
    });

    it('guarda y lee el secreto de un webhook', async () => {
      await db.exec(`select public.effi_set_webhook_secreto('RT_CO', 'guia_transporte.tracking', 'secreto-de-prueba-64')`);
      const r = await db.query<{ s: string }>(`select public.effi_webhook_secreto('RT_CO', 'guia_transporte.tracking') s`);
      expect(r.rows[0]!.s).toBe('secreto-de-prueba-64');
      await expect(db.exec(`select public.effi_set_webhook_secreto('RT_CO', 'evento raro', 'x')`)).rejects.toThrow(/Evento inválido/);
    });

    it('con un secreto guardado, la cuenta exige firma en todos sus avisos', async () => {
      const r = await db.query<{ rt: boolean; otra: boolean }>(
        `select public.effi_webhook_requiere_firma('RT_CO') rt, public.effi_webhook_requiere_firma('RT_OTRA_CO') otra`);
      expect(r.rows[0]).toEqual({ rt: true, otra: false });
      await expect(como(null, () => db.query(`select public.effi_webhook_requiere_firma('RT_CO')`))).rejects.toThrow(/permission denied/);
    });

    it('el freno del webhook deja pasar un disparo por clave cada N segundos', async () => {
      const reservar = async (c: string) => (await db.query<{ ok: boolean }>(`select public.effi_webhook_reservar($1, 5) ok`, [c])).rows[0]!.ok;
      expect(await reservar('sync')).toBe(true);
      expect(await reservar('sync')).toBe(false);
      expect(await reservar('vigilar:RT_CO')).toBe(true);
      await db.exec(`update public.effi_webhook_cooldown set ultimo = now() - interval '6 seconds' where clave = 'sync'`);
      expect(await reservar('sync')).toBe(true);
      await expect(como(null, () => db.query(`select public.effi_webhook_reservar('sync', 5)`))).rejects.toThrow(/permission denied/);
    });

    it('la vigilancia de órdenes corre cada minuto', async () => {
      const r = await db.query<{ schedule: string }>(`select schedule from cron.job where jobname = 'auto-vigilancia'`);
      expect(r.rows[0]!.schedule).toBe('* * * * *');
    });
  });
});
