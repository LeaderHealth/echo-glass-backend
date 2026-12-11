import postgres from "postgres";
import { z } from "zod";
import type { Env } from "../env";

const PAGE = 100;

// Revisit every booking, including ones paid long before a slot or refund.
// UUID keyset pagination needs no timestamp trigger on the checkout database.
export async function syncEchoPage(source: postgres.Sql, ops: postgres.Sql, company: string, since: string) {
  return ops.begin(async (tx) => {
    const [{ acquired }] = await tx`select pg_try_advisory_xact_lock(hashtextextended('echo-sync', 0)) as acquired`;
    if (!acquired) return { busy: true };
    await tx`set local lock_timeout = '3s'`;
    const [business] = await tx`
      select c.id, cursor.after_id from public.companies c
      left join private.echo_cursor cursor on cursor.company_id = c.id
      where c.id = ${company} and c.currency = 'USD' and c.timezone = 'America/Chicago'`;
    if (!business) throw new Error("Invalid Echo Glass business, currency or time zone");

    // Only load customer details when a booking needs work.
    const page = await source`
      select id, starts_at is not null as scheduled, payment_status = 'refunded' as refunded
      from echo_export.installations where created_at >= ${since}::timestamptz
      ${business.after_id ? source`and id > ${business.after_id}` : source``}
      order by id limit ${PAGE}`;
    const known = page.length ? await tx`
      select booking_id, scheduled, refunded from private.echo_installations
      where company_id = ${company} and booking_id in ${tx(page.map((r) => r.id))}` : [];
    const byId = new Map(known.map((row) => [row.booking_id, row]));
    const changed = page.filter((row) => {
      const previous = byId.get(row.id);
      return previous ? !previous.refunded && (row.refunded || (row.scheduled && !previous.scheduled)) : !row.refunded;
    });
    const counts = { created: 0, time_received: 0, refunded: 0, failed: 0 };
    if (changed.length) {
      const bookings = await source`
        select to_jsonb(i) as booking from echo_export.installations i
        where id in ${source(changed.map((r) => r.id))} and created_at >= ${since}::timestamptz`;
      for (const { booking } of bookings) {
        try {
          const [{ outcome }] = await tx.savepoint((sp) => sp<{ outcome: string }[]>`
            select private.import_echo_installation(${company}, ${sp.json(booking)}) as outcome`);
          if (outcome === "created" || outcome === "time_received" || outcome === "refunded") {
            counts[outcome]++;
          }
        } catch (error) {
          // Keep going; retry this record on the next pass. Raw errors can contain customer data.
          console.error("Echo booking import failed", booking.id, error instanceof postgres.PostgresError ? error.code : "unknown");
          counts.failed++;
        }
      }
    }
    const next = page.length === PAGE ? page[PAGE - 1].id : null;
    await tx`insert into private.echo_cursor (company_id, after_id) values (${company}, ${next})
      on conflict (company_id) do update set after_id = excluded.after_id
      where private.echo_cursor.after_id is distinct from excluded.after_id`;
    return counts;
  });
}

export async function syncEchoBookings(env: Env) {
  if (!env.ECHO_BOOKINGS_DB_URL) return { enabled: false };
  const target = env.SUPABASE_DB_URL || env.DATABASE_URL;
  const company = env.ECHO_COMPANY_ID;
  const since = env.ECHO_BOOKINGS_SINCE;
  if (!target || !company || !z.uuid().safeParse(company).success || !since || !z.iso.datetime({ offset: true }).safeParse(since).success) {
    throw new Error("Configure the operations database, ECHO_COMPANY_ID and ECHO_BOOKINGS_SINCE before syncing");
  }
  const options = { max: 1, prepare: false, connect_timeout: 10, onnotice: () => {} };
  try {
    const host = new URL(target).hostname;
    const local = !host.includes(".") || host === "127.0.0.1" || host.endsWith(".railway.internal");
    const ops = postgres(target, { ...options, ssl: !local });
    const source = postgres(env.ECHO_BOOKINGS_DB_URL, { ...options, ssl: true });
    try {
      return await syncEchoPage(source, ops, company, since);
    } finally {
      await Promise.all([ops.end({ timeout: 5 }), source.end({ timeout: 5 })]);
    }
  } catch {
    // The scheduler reports errors to monitoring. Never include a database URL or SQL parameters.
    throw new Error("Echo Glass sync failed. Check database connectivity, export view and destination company settings.");
  }
}
