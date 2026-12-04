// A database's schema as plain, comparable lines: every table, column (type,
// default, nullability, identity, generation, collation), constraint, index,
// enum, function, trigger, view, sequence and extension in `public`.
//
// Used to prove the baseline migration (src/db/baseline/) builds the same
// schema as the full migration history. Read from the catalogues rather than
// `pg_dump`, so it needs no client binary of the server's version, and a
// difference comes back as a named line, not a diff of a 6,000-line dump.
//
// Column ORDER is compared by rank, not `attnum`: a dropped column leaves a gap
// in `attnum` that a database built in one step does not have, and the gap
// changes nothing an app can see. Comments are not compared: they document the
// schema and are not part of it.

import type { Sql } from "postgres";

export async function schemaFingerprint(sql: Sql): Promise<string[]> {
  const lines: string[] = [];
  const add = (rows: readonly { line: string }[]) => lines.push(...rows.map((r) => r.line));

  add(await sql<{ line: string }[]>`
    select 'extension ' || extname as line from pg_extension where extname <> 'plpgsql' order by 1`);

  add(await sql<{ line: string }[]>`
    select 'enum ' || t.typname || ' (' || string_agg(e.enumlabel, ', ' order by e.enumsortorder) || ')' as line
    from pg_type t join pg_enum e on e.enumtypid = t.oid join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public' group by t.typname order by 1`);

  add(await sql<{ line: string }[]>`
    select 'relation ' || c.relname || ' ' || c.relkind::text as line
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f') order by 1`);

  add(await sql<{ line: string }[]>`
    select 'column ' || c.relname || '.' || a.attname
      || ' #' || rank() over (partition by c.oid order by a.attnum)
      || ' ' || format_type(a.atttypid, a.atttypmod)
      || case when a.attnotnull then ' not null' else '' end
      || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '')
      || case when a.attidentity <> '' then ' identity ' || a.attidentity::text else '' end
      || case when a.attgenerated <> '' then ' generated ' || a.attgenerated::text else '' end
      || coalesce(' collate ' || nullif(co.collname, 'default'), '') as line
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    left join pg_collation co on co.oid = a.attcollation and a.attcollation <> 0
    where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f') and a.attnum > 0 and not a.attisdropped
    order by 1`);

  add(await sql<{ line: string }[]>`
    select 'constraint ' || c.relname || '.' || k.conname || ' ' || pg_get_constraintdef(k.oid, true)
      || case when k.condeferrable then ' deferrable' else '' end
      || case when k.condeferred then ' initially deferred' else '' end
      || case when not k.convalidated then ' not valid' else '' end as line
    from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' order by 1`);

  add(await sql<{ line: string }[]>`
    select 'index ' || indexname || ' ' || indexdef as line from pg_indexes where schemaname = 'public' order by 1`);

  add(await sql<{ line: string }[]>`
    select 'function ' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') ' || md5(pg_get_functiondef(p.oid)) as line
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind in ('f', 'p')
      and not exists (select 1 from pg_depend dep where dep.objid = p.oid and dep.deptype = 'e')
    order by 1`);

  add(await sql<{ line: string }[]>`
    select 'trigger ' || c.relname || '.' || t.tgname || ' ' || pg_get_triggerdef(t.oid, true) as line
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and not t.tgisinternal order by 1`);

  add(await sql<{ line: string }[]>`
    select 'view ' || c.relname || ' ' || md5(pg_get_viewdef(c.oid, true)) as line
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('v', 'm') order by 1`);

  add(await sql<{ line: string }[]>`
    select 'sequence ' || sequencename || ' ' || data_type::text || ' ' || start_value || ' ' || increment_by as line
    from pg_sequences where schemaname = 'public' order by 1`);

  return lines;
}

/** Lines in one fingerprint and not the other, each side named. Empty when equal. */
export function fingerprintDiff(a: readonly string[], b: readonly string[], aName: string, bName: string): string[] {
  const inB = new Set(b);
  const inA = new Set(a);
  return [...a.filter((l) => !inB.has(l)).map((l) => `only in ${aName}: ${l}`), ...b.filter((l) => !inA.has(l)).map((l) => `only in ${bName}: ${l}`)];
}
