import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { expect, it, vi } from "vitest";
import { syncEchoBookings, syncEchoPage } from "../src/integrations/echoBookings";

it("does nothing until enabled and requires an explicit company and import cutoff", async () => {
  const env = { SUPABASE_URL: "" };
  expect(await syncEchoBookings(env)).toEqual({ enabled: false });
  await expect(syncEchoBookings({ ...env, ECHO_BOOKINGS_DB_URL: "fixture" })).rejects.toThrow("ECHO_COMPANY_ID");
});

// Opt in only on a disposable Postgres cluster with prelude.sql and all migrations.
// Source fixtures and the export role live in an uncommitted, separate connection.
it.skipIf(!process.env.ECHO_TEST_PGHOST)("imports only verified live website bookings and picks up later changes", async () => {
  const options = { host: process.env.ECHO_TEST_PGHOST, max: 1, prepare: false };
  const ops = postgres(options);
  const website = postgres(options);
  const company = randomUUID();
  const sync = () => syncEchoPage(website, ops, company, "2026-01-01T00:00:00Z");
  try {
    await ops`insert into public.companies (id, name, slug, timezone) values (${company}, 'Fixture', ${company}, 'America/Chicago')`;
    await website.unsafe(`
      begin;
      create table public.booking_services (id int, name text);
      create table public.bookings (
        id uuid default gen_random_uuid(), service_id int, created_at timestamptz default '2026-12-01',
        customer_name text default 'Fixture', customer_email text, customer_phone text,
        address_line1 text default '1 Example St', address_line2 text, city text, postal_code text, customer_notes text,
        starts_at timestamptz, ends_at timestamptz, quoted_total_cents int default 54500,
        deposit_amount_cents int default 27250, status text default 'confirmed',
        payment_status text default 'paid', deposit_first boolean default true
      );
      create table public.booking_payment_operations (
        booking_id uuid, status text default 'paid', currency text default 'usd', amount_cents int default 27250,
        stripe_payment_intent_id text default 'pi_fixture', stripe_checkout_session_id text, livemode boolean, updated_at timestamptz default now()
      );
      insert into public.booking_services select n, 'Mirror ' || n from generate_series(1, 7) n;
      insert into public.bookings (service_id) select id from public.booking_services;
      insert into public.booking_payment_operations (booking_id, stripe_checkout_session_id, livemode, amount_cents)
        select id, case service_id when 1 then 'cs_live_fixture' when 3 then 'cs_test_fixture' end,
          case when service_id = 1 then null else service_id <> 4 end, case when service_id = 5 then 1 else 27250 end
        from public.bookings;
      update public.bookings set created_at = '2025-01-01' where service_id = 6;
      update public.bookings set status = 'pending' where service_id = 7;
    `);
    const setup = readFileSync(new URL("../../../deploy/echo-bookings.sql", import.meta.url), "utf8");
    await website.unsafe(setup.replace(/^begin;|^commit;/gm, ""));
    await website`set local role echo_booking_reader`;
    const [access] = await website`select has_table_privilege(current_user, 'public.bookings', 'select') as readable`;
    expect(access.readable).toBe(false);
    expect(await sync()).toMatchObject({ created: 2, failed: 0 });
    expect(await sync()).toMatchObject({ created: 0, failed: 0 });
    expect(await ops`select title from public.jobs where company_id = ${company} order by title`.values()).toEqual([["Mirror 1"], ["Mirror 2"]]);

    await website`reset role`;
    await website`update public.bookings set starts_at = now(), ends_at = now() + interval '1 hour' where service_id = 1`;
    await website`update public.bookings set payment_status = 'refunded' where service_id = 2`;
    await website`update public.booking_payment_operations set status = 'refunded' where booking_id in (select id from public.bookings where service_id = 2)`;
    await website`set local role echo_booking_reader`;
    expect(await sync()).toEqual({ created: 0, time_received: 1, refunded: 1, failed: 0 });
    expect(await sync()).toEqual({ created: 0, time_received: 0, refunded: 0, failed: 0 });

    // One bad record does not roll back the other import or expose details.
    await website`reset role`;
    await website`update public.bookings set status = 'confirmed', address_line1 = null where service_id = 7`;
    await website`update public.bookings set created_at = now() where service_id = 6`;
    await website`set local role echo_booking_reader`;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await sync()).toMatchObject({ created: 1, failed: 1 });
      expect(log).toHaveBeenCalledWith("Echo booking import failed", expect.any(String), "23502");
    } finally {
      log.mockRestore();
    }
    await website`reset role`;
    await website`update public.bookings set address_line1 = '2 Example St' where service_id = 7`;
    await website`set local role echo_booking_reader`;
    expect(await sync()).toMatchObject({ created: 1, failed: 0 });
    expect(await ops`select count(*)::int from public.clients where company_id = ${company}`.values()).toEqual([[4]]);

    // Fill the first page with already-refunded reservations. An older
    // booking on the next page should still receive its new time exactly once.
    await website`reset role`;
    await website`with skipped as (
      insert into public.bookings (id, service_id, payment_status)
        select lpad(n::text, 32, '0')::uuid, 1, 'refunded' from generate_series(1, 100) n returning id
    ) insert into public.booking_payment_operations (booking_id, status, livemode)
      select id, 'refunded', true from skipped`;
    await website`update public.bookings set starts_at = now(), ends_at = now() + interval '1 hour' where service_id = 7`;
    await website`set local role echo_booking_reader`;
    expect(await sync()).toMatchObject({ created: 0, time_received: 0 });
    expect(await sync()).toMatchObject({ created: 0, time_received: 1 });
    expect(await ops`select after_id from private.echo_cursor where company_id = ${company}`.values()).toEqual([[null]]);
  } finally {
    await website`rollback`;
    await ops`delete from public.companies where id = ${company}`;
    await Promise.all([website.end(), ops.end()]);
  }
});
