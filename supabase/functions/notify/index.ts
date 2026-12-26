// Sends "money added" alerts to the family's phones. Turn "Verify JWT" OFF for this function: the database calls it with
// its own password (push_conf.hook), and the only thing anyone else can ask for is the public alert key.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const db = createClient(URL_, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, x-client-info, apikey, content-type", "content-type": "application/json" };
const reply = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: CORS });
// only the phone makers' own alert services
const OK_HOST = /(^|\.)(fcm\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const TEST_HOST = Deno.env.get("PUSH_TEST_HOST");
const money = (c: number) => "$" + (c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

async function conf() {
  let { data, error } = await db.from("push_conf").select("hook, vapid").eq("id", 1).single();
  if (error) throw error;
  if (!data!.vapid) {   // first use: make the keys. If two calls race, the first one saved is kept
    await db.from("push_conf").update({ vapid: webpush.generateVAPIDKeys() }).eq("id", 1).is("vapid", null);
    ({ data, error } = await db.from("push_conf").select("hook, vapid").eq("id", 1).single());
    if (error) throw error;
  }
  return data as { hook: string; vapid: { publicKey: string; privateKey: string } };
}

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const b = await req.json().catch(() => ({})), c = await conf();
    if (b.action === "key") return reply({ key: c.vapid.publicKey });
    if (b.action !== "load" || req.headers.get("x-hook") !== c.hook) return reply({ error: "no" }, 403);
    const get = async (id: string) => (await db.from("tracker_items").select("data, deleted").eq("owner", b.owner).eq("id", id).maybeSingle()).data;
    const it = await get(b.id); if (!it || it.deleted) return reply({ sent: 0 });
    const d = it.data, loc = await get(d.loc);
    const msg = JSON.stringify({ title: `Money added: ${money(d.cents)}`, body: `${loc?.data?.name || "ATM"}, ${MON[+d.ym.slice(5) - 1]} ${d.day}${d.by ? " · " + d.by : ""}`, tag: b.id, hash: "#atm/" + d.loc });
    const { data: subs } = await db.from("push_subs").select("*").eq("owner", b.owner);
    let sent = 0;
    for (const s of subs || []) {
      if (d.dev && s.dev === d.dev) continue;   // the phone that added it
      const host = new URL(s.endpoint).hostname;
      if (!OK_HOST.test(host) && host !== TEST_HOST) continue;
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, msg,
          { vapidDetails: { subject: "https://aej61295.github.io/atm-tracker/", ...c.vapid }, TTL: 86400, urgency: "high" });
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await db.from("push_subs").delete().eq("endpoint", s.endpoint);   // alerts were turned off on that phone
        else console.warn("push", code, (e as Error).message);
      }
    }
    return reply({ sent });
  } catch (e) { console.error(e); return reply({ error: "failed" }, 500); }
});
