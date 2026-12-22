/**
 * Row Level Security tesztek a seedelt demó adatokon.
 * Minden szerepkörrel (owner / agent / assistant) és egy másik szervezet felhasználójával
 * belépünk a nyilvános (anon) kulccsal — pontosan úgy, ahogy a böngésző is.
 */
import { config } from "dotenv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import { DEMO_ACCOUNTS } from "@/config/demo";
import type { PlanTier } from "@/lib/auth/session";

config({ path: ".env.local" });

const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const password = process.env.DEMO_USER_PASSWORD!;

type Client = SupabaseClient<Database>;

async function signIn(email: string): Promise<{ client: Client; userId: string }> {
  const client = createClient<Database>(url, anonKey, { auth: { persistSession: false } });
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error || !data.user) throw new Error(`Belépés sikertelen (${email}): ${error?.message}`);
  return { client, userId: data.user.id };
}

let owner: Awaited<ReturnType<typeof signIn>>;
let agent: Awaited<ReturnType<typeof signIn>>;
let assistant: Awaited<ReturnType<typeof signIn>>;
let solo: Awaited<ReturnType<typeof signIn>>;
let anon: Client;
let kapuOrgId: string;

beforeAll(async () => {
  [owner, agent, assistant, solo] = await Promise.all([
    signIn(DEMO_ACCOUNTS.owner.email),
    signIn(DEMO_ACCOUNTS.agent.email),
    signIn(DEMO_ACCOUNTS.assistant.email),
    signIn("lakatos.dora@kulcs-demo.test"),
  ]);
  anon = createClient<Database>(url, anonKey, { auth: { persistSession: false } });
  const { data } = await owner.client.from("organizations").select("id").single();
  kapuOrgId = data!.id;
});

describe("tenant-izoláció", () => {
  it("a másik szervezet felhasználója semmit nem lát a Kapu Ingatlanirodából", async () => {
    const { data: orgs } = await solo.client.from("organizations").select("id, name");
    expect(orgs?.map((o) => o.id)).not.toContain(kapuOrgId);

    const { count: props } = await solo.client.from("properties").select("id", { count: "exact", head: true }).eq("organization_id", kapuOrgId);
    const { count: contacts } = await solo.client.from("contacts").select("id", { count: "exact", head: true }).eq("organization_id", kapuOrgId);
    expect(props).toBe(0);
    expect(contacts).toBe(0);
  });

  it("a Kapu irodavezetője sem látja az egyéni ügynök adatait", async () => {
    const { data } = await owner.client.from("properties").select("organization_id");
    expect(new Set(data?.map((p) => p.organization_id))).toEqual(new Set([kapuOrgId]));
  });

  it("bejelentkezés nélkül nincs adat", async () => {
    const { data } = await anon.from("properties").select("id").limit(1);
    expect(data ?? []).toHaveLength(0);
  });

  it("a névjegyzék-függvény idegen szervezetre üres", async () => {
    const { data } = await solo.client.rpc("contact_directory", { p_org: kapuOrgId });
    expect(data ?? []).toHaveLength(0);
  });
});

describe("szerepkörök az irodán belül", () => {
  it("az ügynök csak a saját ügyfeleit látja, az owner és az asszisztens mindet", async () => {
    const all = await owner.client.from("contacts").select("id, owner_agent_id");
    const mine = await agent.client.from("contacts").select("id, owner_agent_id");
    const backoffice = await assistant.client.from("contacts").select("id");

    expect(all.data!.length).toBeGreaterThan(mine.data!.length);
    expect(mine.data!.length).toBeGreaterThan(0);
    expect(mine.data!.every((c) => c.owner_agent_id === agent.userId)).toBe(true);
    expect(backoffice.data!.length).toBe(all.data!.length);
  });

  it("más ügynök ügyfeléről az ügynök csak nevet és felelőst kap (telefon, e-mail nélkül)", async () => {
    const { data } = await agent.client.rpc("contact_directory", { p_org: kapuOrgId, p_query: "Varga" });
    const varga = data?.find((c) => c.full_name === "Varga Bence");
    expect(varga).toBeDefined();
    expect(varga!.is_mine).toBe(false);
    expect(Object.keys(varga!)).not.toContain("phone");
    expect(Object.keys(varga!)).not.toContain("email");
  });

  it("az asszisztens nem lát jutalékadatot", async () => {
    const commissions = await assistant.client.from("commissions").select("id");
    const splits = await assistant.client.from("commission_splits").select("id");
    const terms = await assistant.client.from("property_commission_terms").select("property_id");
    expect(commissions.data ?? []).toHaveLength(0);
    expect(splits.data ?? []).toHaveLength(0);
    expect(terms.data ?? []).toHaveLength(0);
  });

  it("az ügynök csak a saját jutalékrészét látja", async () => {
    const { data } = await agent.client.from("commission_splits").select("agent_id");
    expect(data!.length).toBeGreaterThan(0);
    expect(data!.every((s) => s.agent_id === agent.userId)).toBe(true);
  });

  it("az ügynök nem módosíthatja más ügynök ingatlanát", async () => {
    const { data: target } = await owner.client
      .from("properties")
      .select("id, title, responsible_agent_id")
      .eq("responsible_agent_id", owner.userId)
      .limit(1)
      .single();
    const { data: updated } = await agent.client.from("properties").update({ title: "Feltört cím" }).eq("id", target!.id).select("id");
    expect(updated ?? []).toHaveLength(0);
    const { data: after } = await owner.client.from("properties").select("title").eq("id", target!.id).single();
    expect(after!.title).toBe(target!.title);
  });

  it("csak az owner törölhet ügyfelet", async () => {
    const { data: own } = await agent.client.from("contacts").select("id").limit(1).single();
    const { data: deleted } = await agent.client.from("contacts").delete().eq("id", own!.id).select("id");
    expect(deleted ?? []).toHaveLength(0);
  });

  it("szervezetet csak a create_organization() hozhat létre; tagságot csak owner adhat", async () => {
    const { error } = await agent.client.from("organizations").insert({ name: "Kalóz Kft.", type: "office", slug: "kaloz" });
    expect(error).not.toBeNull();
    const { error: memberError } = await agent.client
      .from("memberships")
      .insert({ organization_id: kapuOrgId, user_id: agent.userId, role: "owner" });
    expect(memberError).not.toBeNull();
  });
});

/** 1x1 pixeles PNG: a storage-tesztek apró, valódi képfájlt töltenek fel. */
const PIXEL_PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);

describe("ingatlan-média, storage és jutalékfeltétel jogosultságok (biztonsági átnézés, D-022)", () => {
  let ownerProperty: { id: string };
  let agentProperty: { id: string };
  const tempPaths: string[] = [];

  beforeAll(async () => {
    const { data: o } = await owner.client.from("properties").select("id").eq("responsible_agent_id", owner.userId).eq("visibility", "office").limit(1).single();
    ownerProperty = o!;
    const { data: a } = await agent.client.from("properties").select("id").eq("responsible_agent_id", agent.userId).limit(1).single();
    agentProperty = a!;
  });

  async function uploadAs(who: typeof owner, propertyId: string, upsert = false, name = `${crypto.randomUUID()}.png`) {
    const path = `${kapuOrgId}/${propertyId}/${name}`;
    const result = await who.client.storage.from("property-media").upload(path, PIXEL_PNG, { contentType: "image/png", upsert });
    if (!result.error) tempPaths.push(path);
    return { path, ...result };
  }

  afterAll(async () => {
    if (tempPaths.length > 0) await owner.client.storage.from("property-media").remove(tempPaths);
  });

  it("az ügynök nem tölthet fel fotót más ügynök ingatlanához, a felelős igen", async () => {
    const foreign = await uploadAs(agent, ownerProperty.id);
    expect(foreign.error).not.toBeNull();
    const own = await uploadAs(agent, agentProperty.id);
    expect(own.error).toBeNull();
  });

  it("az ügynök nem írhatja felül és nem törölheti más fotóját", async () => {
    const photo = await uploadAs(owner, ownerProperty.id);
    expect(photo.error).toBeNull();

    const overwrite = await agent.client.storage.from("property-media").upload(photo.path, PIXEL_PNG, { contentType: "image/png", upsert: true });
    expect(overwrite.error).not.toBeNull();

    const removed = await agent.client.storage.from("property-media").remove([photo.path]);
    expect(removed.data ?? []).toHaveLength(0);
    const still = await owner.client.storage.from("property-media").createSignedUrl(photo.path, 60);
    expect(still.error).toBeNull();
  });

  it("a másik szervezet felhasználója nem tölthet fel, és nem kérhet aláírt URL-t a Kapu fájljaira", async () => {
    const attempt = await uploadAs(solo, ownerProperty.id);
    expect(attempt.error).not.toBeNull();
    const photo = await uploadAs(owner, ownerProperty.id);
    const signed = await solo.client.storage.from("property-media").createSignedUrl(photo.path, 60);
    expect(signed.error).not.toBeNull();
  });

  it("az ügynök nem vehet fel, nem módosíthat és nem törölhet médiasort más ügynök ingatlanán", async () => {
    const photo = await uploadAs(owner, ownerProperty.id);
    const { data: row } = await owner.client
      .from("property_media")
      .insert({ organization_id: kapuOrgId, property_id: ownerProperty.id, storage_path: photo.path, kind: "photo", sort_order: 999 })
      .select("id")
      .single();
    expect(row).not.toBeNull();

    const insert = await agent.client
      .from("property_media")
      .insert({ organization_id: kapuOrgId, property_id: ownerProperty.id, storage_path: photo.path, kind: "photo", sort_order: 1000 });
    expect(insert.error).not.toBeNull();

    const update = await agent.client.from("property_media").update({ is_public: false }).eq("id", row!.id).select("id");
    expect(update.data ?? []).toHaveLength(0);
    const del = await agent.client.from("property_media").delete().eq("id", row!.id).select("id");
    expect(del.data ?? []).toHaveLength(0);

    const cleanup = await owner.client.from("property_media").delete().eq("id", row!.id).select("id");
    expect(cleanup.data).toHaveLength(1);
  });

  it("médiasor útvonala csak a saját szervezet mappájára mutathat", async () => {
    const { error } = await owner.client
      .from("property_media")
      .insert({ organization_id: kapuOrgId, property_id: ownerProperty.id, storage_path: "00000000-0000-0000-0000-000000000000/x/y.png", kind: "photo" });
    expect(error).not.toBeNull();
  });

  it("jutalékfeltételt az ügynök csak a saját ingatlanára hozhat létre, a másik szervezet sehova", async () => {
    const foreign = await agent.client.from("property_commission_terms").insert({ property_id: ownerProperty.id, organization_id: kapuOrgId, commission_pct: 1 });
    expect(foreign.error).not.toBeNull();
    const cross = await solo.client.from("property_commission_terms").insert({ property_id: ownerProperty.id, organization_id: kapuOrgId, commission_pct: 1 });
    expect(cross.error).not.toBeNull();
    const assistantWrite = await assistant.client.from("property_commission_terms").insert({ property_id: ownerProperty.id, organization_id: kapuOrgId, commission_pct: 1 });
    expect(assistantWrite.error).not.toBeNull();
  });

  it("a felelőst csak szervezeti ügynökre lehet váltani, és a váltás az owner vagy a felelős joga", async () => {
    const outsider = await owner.client.from("properties").update({ responsible_agent_id: solo.userId }).eq("id", ownerProperty.id).select("id");
    expect(outsider.error).not.toBeNull();

    const hijack = await assistant.client.from("properties").update({ responsible_agent_id: assistant.userId }).eq("id", ownerProperty.id).select("id");
    expect(hijack.error !== null || (hijack.data ?? []).length === 0).toBe(true);
    const { data: after } = await owner.client.from("properties").select("responsible_agent_id").eq("id", ownerProperty.id).single();
    expect(after!.responsible_agent_id).toBe(owner.userId);
  });

  it("a dokumentumok fájljai csak a documents sor láthatósága szerint listázhatók", async () => {
    const { data: files } = await agent.client.storage.from("documents").list(kapuOrgId);
    const { data: visibleDocs } = await agent.client.from("documents").select("storage_path").not("storage_path", "is", null);
    const visible = new Set((visibleDocs ?? []).map((d) => d.storage_path));
    for (const file of files ?? []) {
      if (file.id) expect(visible.has(`${kapuOrgId}/${file.name}`)).toBe(true);
    }
  });
});

describe("ügyfelek és gyerektáblák védelme (D-022)", () => {
  it("az ügyfél felelőse nem állítható szervezeten kívüli profilra", async () => {
    const { data: own } = await agent.client.from("contacts").select("id").eq("owner_agent_id", agent.userId).limit(1).single();
    const { error } = await agent.client.from("contacts").update({ owner_agent_id: solo.userId }).eq("id", own!.id);
    expect(error).not.toBeNull();
    const { data: after } = await owner.client.from("contacts").select("owner_agent_id").eq("id", own!.id).single();
    expect(after!.owner_agent_id).toBe(agent.userId);
  });

  it("az ügynök nem vehet át más ügynök ügyfelét", async () => {
    const { data: foreign } = await owner.client.from("contacts").select("id").eq("owner_agent_id", owner.userId).limit(1).single();
    const { data: updated } = await agent.client.from("contacts").update({ owner_agent_id: agent.userId }).eq("id", foreign!.id).select("id");
    expect(updated ?? []).toHaveLength(0);
  });

  it("keresési profil és ajánlás nem hivatkozhat másik szervezet ügyfelére vagy ingatlanára", async () => {
    const { data: kapuContact } = await owner.client.from("contacts").select("id").limit(1).single();
    const { data: soloProperty } = await solo.client.from("properties").select("id, organization_id").limit(1).single();
    const { data: soloContact } = await solo.client.from("contacts").select("id, organization_id").limit(1).single();

    const profile = await solo.client
      .from("search_profiles")
      .insert({ organization_id: soloContact!.organization_id, contact_id: kapuContact!.id, transaction_type: "sale" });
    expect(profile.error).not.toBeNull();

    const recommendation = await solo.client
      .from("property_recommendations")
      .insert({ organization_id: soloContact!.organization_id, contact_id: soloContact!.id, property_id: (await owner.client.from("properties").select("id").limit(1).single()).data!.id });
    expect(recommendation.error).not.toBeNull();
    expect(soloProperty).not.toBeNull();
  });

  it("az esemény nem hivatkozhat másik szervezet ügyfelére", async () => {
    const { data: kapuContact } = await owner.client.from("contacts").select("id").limit(1).single();
    const { data: soloContact } = await solo.client.from("contacts").select("organization_id").limit(1).single();
    const { error } = await solo.client
      .from("activities")
      .insert({ organization_id: soloContact!.organization_id, contact_id: kapuContact!.id, type: "note", title: "Kalóz" });
    expect(error).not.toBeNull();
  });
});

describe("leadek védelme (D-029)", () => {
  const created: string[] = [];
  const newLead = async (extra: Partial<Database["public"]["Tables"]["leads"]["Insert"]> = {}) => {
    const { data, error } = await owner.client
      .from("leads")
      .insert({ organization_id: kapuOrgId, full_name: "RLS Teszt Lead", phone: "+36301110000", ...extra })
      .select("id")
      .single();
    expect(error).toBeNull();
    created.push(data!.id);
    return data!.id;
  };
  afterAll(async () => {
    if (created.length > 0) await owner.client.from("leads").delete().in("id", created);
  });

  it("az ügynök a kiosztatlan leadet csak magához veheti, másnak nem oszthatja ki", async () => {
    const id = await newLead();
    const other = await agent.client.from("leads").update({ assigned_to: owner.userId }).eq("id", id).select("id");
    expect(other.error).not.toBeNull();

    const own = await agent.client.from("leads").update({ assigned_to: agent.userId }).eq("id", id).select("id");
    expect(own.error).toBeNull();
    expect(own.data).toHaveLength(1);
  });

  it("az ügynök nem látja és nem módosítja a másik ügynökhöz rendelt leadet", async () => {
    const id = await newLead({ assigned_to: owner.userId });
    const { data: visible } = await agent.client.from("leads").select("id").eq("id", id);
    expect(visible ?? []).toHaveLength(0);
    const { data: updated } = await agent.client.from("leads").update({ status: "spam" }).eq("id", id).select("id");
    expect(updated ?? []).toHaveLength(0);
  });

  it("az asszisztens kioszthat, de szervezeten kívüli profilra senki", async () => {
    const id = await newLead();
    const ok = await assistant.client.from("leads").update({ assigned_to: agent.userId }).eq("id", id).select("id");
    expect(ok.error).toBeNull();
    expect(ok.data).toHaveLength(1);

    const foreign = await owner.client.from("leads").update({ assigned_to: solo.userId }).eq("id", id).select("id");
    expect(foreign.error).not.toBeNull();
  });

  it("a lead szervezete nem módosítható, és nem hivatkozhat másik szervezet ingatlanára vagy ügyfelére", async () => {
    const id = await newLead();
    const { data: soloOrg } = await solo.client.from("organizations").select("id").single();
    const move = await owner.client.from("leads").update({ organization_id: soloOrg!.id }).eq("id", id).select("id");
    expect(move.error).not.toBeNull();

    const { data: soloProperty } = await solo.client.from("properties").select("id").limit(1).single();
    const { data: soloContact } = await solo.client.from("contacts").select("id").limit(1).single();
    const badProperty = await owner.client.from("leads").update({ property_id: soloProperty!.id }).eq("id", id).select("id");
    expect(badProperty.error).not.toBeNull();
    const badContact = await owner.client.from("leads").update({ contact_id: soloContact!.id }).eq("id", id).select("id");
    expect(badContact.error).not.toBeNull();
  });

  it("a másik szervezet nem lát Kapu-leadet és nem hozhat létre a Kapu nevében", async () => {
    const id = await newLead();
    const { data } = await solo.client.from("leads").select("id").eq("id", id);
    expect(data ?? []).toHaveLength(0);
    const insert = await solo.client.from("leads").insert({ organization_id: kapuOrgId, full_name: "Kalóz" }).select("id");
    expect(insert.error).not.toBeNull();
  });

  it("az átalakítás atomi, az átalakított lead nem állítható vissza, és idegen ügyfélhez nem köthető", async () => {
    const id = await newLead({ assigned_to: agent.userId });
    const done = await agent.client.rpc("convert_lead", { p_lead: id });
    expect(done.error).toBeNull();
    const contactId = done.data!;
    const back = await agent.client.from("leads").update({ status: "new" }).eq("id", id).select("id");
    expect(back.error).not.toBeNull();
    const again = await agent.client.rpc("convert_lead", { p_lead: id });
    expect(again.error).not.toBeNull();
    await owner.client.from("activities").delete().eq("contact_id", contactId);
    await owner.client.from("leads").delete().eq("id", id);
    await owner.client.from("contacts").delete().eq("id", contactId);
  });

  it("az ügynök nem köthet a leadhez más ügynök ügyfelét, és nem vehet fel ügyfelet más nevében", async () => {
    const id = await newLead({ assigned_to: agent.userId });
    const { data: foreign } = await owner.client.from("contacts").select("id").eq("owner_agent_id", owner.userId).limit(1).single();
    const link = await agent.client.from("leads").update({ contact_id: foreign!.id }).eq("id", id).select("id");
    expect(link.error).not.toBeNull();
    const conv = await agent.client.rpc("convert_lead", { p_lead: id, p_contact: foreign!.id });
    expect(conv.error).not.toBeNull();
    const created = await agent.client.from("contacts").insert({ organization_id: kapuOrgId, last_name: "Kalóz", owner_agent_id: owner.userId });
    expect(created.error).not.toBeNull();
  });
});


describe("ügyletek védelme (D-030)", () => {
  const created: string[] = [];
  afterAll(async () => {
    if (created.length > 0) await owner.client.from("deals").delete().in("id", created);
  });
  const base = () => ({ organization_id: kapuOrgId, side: "seller" as const, stage: "acquisition" as const, title: "RLS ügylet" });

  it("az ügynök csak a saját nevére vehet fel ügyletet, az asszisztens egyáltalán nem", async () => {
    const own = await agent.client.from("deals").insert({ ...base(), agent_id: agent.userId }).select("id").single();
    expect(own.error).toBeNull();
    created.push(own.data!.id);

    const other = await agent.client.from("deals").insert({ ...base(), agent_id: owner.userId });
    expect(other.error).not.toBeNull();

    const byAssistant = await assistant.client.from("deals").insert({ ...base(), agent_id: agent.userId });
    expect(byAssistant.error).not.toBeNull();
  });

  it("eladói ügylet nem köthető olyan ingatlanhoz, amit az ügynök nem szerkeszthet", async () => {
    const { data: foreign } = await owner.client.from("properties").select("id").neq("responsible_agent_id", agent.userId).limit(1).single();
    const res = await agent.client.from("deals").insert({ ...base(), agent_id: agent.userId, property_id: foreign!.id });
    expect(res.error).not.toBeNull();
  });

  it("az ügynök nem köthet ügylethez más ügynök ügyfelét", async () => {
    const { data: foreign } = await owner.client.from("contacts").select("id").eq("owner_agent_id", owner.userId).limit(1).single();
    const res = await agent.client.from("deals").insert({ ...base(), agent_id: agent.userId, contact_id: foreign!.id });
    expect(res.error).not.toBeNull();
  });

  it("az ügylet nem hivatkozhat másik szervezet ingatlanára vagy ügyfelére, és a szervezete nem módosítható", async () => {
    const { data: soloProperty } = await solo.client.from("properties").select("id").limit(1).single();
    const { data: soloContact } = await solo.client.from("contacts").select("id").limit(1).single();
    const bad1 = await owner.client.from("deals").insert({ ...base(), agent_id: owner.userId, property_id: soloProperty!.id });
    expect(bad1.error).not.toBeNull();
    const bad2 = await owner.client.from("deals").insert({ ...base(), agent_id: owner.userId, contact_id: soloContact!.id });
    expect(bad2.error).not.toBeNull();

    const ok = await owner.client.from("deals").insert({ ...base(), agent_id: owner.userId }).select("id").single();
    expect(ok.error).toBeNull();
    created.push(ok.data!.id);
    const { data: soloOrg } = await solo.client.from("organizations").select("id").single();
    const move = await owner.client.from("deals").update({ organization_id: soloOrg!.id }).eq("id", ok.data!.id).select("id");
    expect(move.error).not.toBeNull();
  });

  it("a másik szervezet nem hozhat létre ügyletet a Kapu nevében", async () => {
    const res = await solo.client.from("deals").insert({ ...base(), agent_id: solo.userId });
    expect(res.error).not.toBeNull();
  });

  it("az ügylet oldala nem fordítható át, hogy más ügynök ingatlanának státuszát átírják", async () => {
    const { data: foreign } = await owner.client.from("properties").select("id, status").neq("responsible_agent_id", agent.userId).limit(1).single();
    const buyer = await agent.client
      .from("deals")
      .insert({ ...base(), side: "buyer", stage: "offer", agent_id: agent.userId, property_id: foreign!.id })
      .select("id")
      .single();
    expect(buyer.error).toBeNull();
    created.push(buyer.data!.id);
    const flip = await agent.client.from("deals").update({ side: "seller", stage: "closed" }).eq("id", buyer.data!.id).select("id");
    expect(flip.error).not.toBeNull();
    const { data: after } = await owner.client.from("properties").select("status").eq("id", foreign!.id).single();
    expect(after!.status).toBe(foreign!.status);
  });

  it("az ügynök nem adhatja tovább az ügyletét, és nem tehet ajánlatot vagy bemutatót idegen ingatlanra", async () => {
    const own = await agent.client.from("deals").insert({ ...base(), agent_id: agent.userId }).select("id").single();
    created.push(own.data!.id);
    const handOver = await agent.client.from("deals").update({ agent_id: owner.userId }).eq("id", own.data!.id).select("id");
    expect(handOver.error).not.toBeNull();

    const { data: foreign } = await owner.client.from("properties").select("id").neq("responsible_agent_id", agent.userId).limit(1).single();
    const offer = await agent.client.from("offers").insert({ organization_id: kapuOrgId, property_id: foreign!.id, amount: 1000 });
    expect(offer.error).not.toBeNull();
    const showing = await agent.client
      .from("showings")
      .insert({ organization_id: kapuOrgId, property_id: foreign!.id, agent_id: owner.userId, starts_at: new Date().toISOString() });
    expect(showing.error).not.toBeNull();
  });

  it("a másik szervezet nem szúrhat be ajánlatot vagy bemutatót Kapu-rekordra", async () => {
    const { data: kapuProperty } = await owner.client.from("properties").select("id").limit(1).single();
    const { data: soloOrg } = await solo.client.from("organizations").select("id").single();
    const offer = await solo.client.from("offers").insert({ organization_id: soloOrg!.id, property_id: kapuProperty!.id, amount: 1000 });
    expect(offer.error).not.toBeNull();
    const showing = await solo.client
      .from("showings")
      .insert({ organization_id: soloOrg!.id, property_id: kapuProperty!.id, starts_at: new Date().toISOString() });
    expect(showing.error).not.toBeNull();
  });
});

describe("feladatok védelme (D-031)", () => {
  const created: string[] = [];
  afterAll(async () => {
    if (created.length > 0) await owner.client.from("tasks").delete().in("id", created);
  });
  const base = () => ({ organization_id: kapuOrgId, title: "RLS feladat" });

  it("az ügynök csak magának vehet fel feladatot, az irodavezető bárkinek", async () => {
    const own = await agent.client.from("tasks").insert({ ...base(), assignee_id: agent.userId }).select("id").single();
    expect(own.error).toBeNull();
    created.push(own.data!.id);
    const other = await agent.client.from("tasks").insert({ ...base(), assignee_id: owner.userId });
    expect(other.error).not.toBeNull();
    const byOwner = await owner.client.from("tasks").insert({ ...base(), assignee_id: agent.userId }).select("id").single();
    expect(byOwner.error).toBeNull();
    created.push(byOwner.data!.id);
  });

  it("idegen szervezet tagja nem lehet felelős, és idegen ügyfélre/ingatlanra sem hivatkozhat feladat", async () => {
    const { data: soloProperty } = await solo.client.from("properties").select("id").limit(1).single();
    const { data: soloContact } = await solo.client.from("contacts").select("id").limit(1).single();
    expect((await owner.client.from("tasks").insert({ ...base(), assignee_id: solo.userId })).error).not.toBeNull();
    expect((await owner.client.from("tasks").insert({ ...base(), property_id: soloProperty!.id })).error).not.toBeNull();
    expect((await owner.client.from("tasks").insert({ ...base(), contact_id: soloContact!.id })).error).not.toBeNull();
  });

  it("az ügynök nem köthet feladatot más ügynök ügyfeléhez, és a szervezet/létrehozó nem hamisítható", async () => {
    const { data: foreign } = await owner.client.from("contacts").select("id").eq("owner_agent_id", owner.userId).limit(1).single();
    expect((await agent.client.from("tasks").insert({ ...base(), assignee_id: agent.userId, contact_id: foreign!.id })).error).not.toBeNull();

    const forged = await agent.client.from("tasks").insert({ ...base(), assignee_id: agent.userId, created_by: owner.userId }).select("id, created_by").single();
    expect(forged.error).toBeNull();
    created.push(forged.data!.id);
    expect(forged.data!.created_by).toBe(agent.userId);

    const { data: soloOrg } = await solo.client.from("organizations").select("id").single();
    const move = await agent.client.from("tasks").update({ organization_id: soloOrg!.id }).eq("id", forged.data!.id).select("id");
    expect(move.error).not.toBeNull();
  });

  it("az elvégzés időpontja a státuszból következik", async () => {
    const task = await agent.client.from("tasks").insert({ ...base(), assignee_id: agent.userId }).select("id").single();
    created.push(task.data!.id);
    const done = await agent.client.from("tasks").update({ status: "done" }).eq("id", task.data!.id).select("completed_at").single();
    expect(done.data!.completed_at).not.toBeNull();
    const reopened = await agent.client.from("tasks").update({ status: "open" }).eq("id", task.data!.id).select("completed_at").single();
    expect(reopened.data!.completed_at).toBeNull();
  });

  it("az ügynök nem látja más feladatát, az irodavezető igen", async () => {
    const mine = await owner.client.from("tasks").insert({ ...base(), assignee_id: owner.userId }).select("id").single();
    created.push(mine.data!.id);
    const seen = await agent.client.from("tasks").select("id").eq("id", mine.data!.id);
    expect(seen.data).toHaveLength(0);
  });

  it("az ügynök nem köthet feladatot vagy bemutatót más ügynök magán-ingatlanához", async () => {
    const { data: priv } = await owner.client.from("properties").select("id").eq("visibility", "private").neq("responsible_agent_id", agent.userId).limit(1).maybeSingle();
    if (!priv) return; // a demóadatban nincs magán-ingatlan: nincs mit ellenőrizni
    expect((await agent.client.from("tasks").insert({ ...base(), assignee_id: agent.userId, property_id: priv.id })).error).not.toBeNull();
    expect((await agent.client.from("showings").insert({ organization_id: kapuOrgId, property_id: priv.id, agent_id: agent.userId, starts_at: new Date().toISOString() })).error).not.toBeNull();
  });

  it("bemutatóhoz az ügynök csak a saját ügyfelét köthet, a létrehozó nem hamisítható", async () => {
    const { data: office } = await owner.client.from("properties").select("id").eq("visibility", "office").limit(1).single();
    const { data: foreign } = await owner.client.from("contacts").select("id").eq("owner_agent_id", owner.userId).limit(1).single();
    const bad = await agent.client.from("showings").insert({ organization_id: kapuOrgId, property_id: office!.id, agent_id: agent.userId, buyer_contact_id: foreign!.id, starts_at: new Date().toISOString() });
    expect(bad.error).not.toBeNull();
    const ok = await agent.client
      .from("showings")
      .insert({ organization_id: kapuOrgId, property_id: office!.id, agent_id: agent.userId, starts_at: new Date().toISOString(), created_by: owner.userId })
      .select("id, created_by")
      .single();
    expect(ok.error).toBeNull();
    expect(ok.data!.created_by).toBe(agent.userId);
    await owner.client.from("showings").delete().eq("id", ok.data!.id);
  });

  it("a más ügynök bemutatóját az ügynök nem veheti át", async () => {
    const { data: office } = await owner.client.from("properties").select("id").eq("visibility", "office").eq("responsible_agent_id", agent.userId).limit(1).maybeSingle();
    if (!office) return;
    const theirs = await owner.client.from("showings").insert({ organization_id: kapuOrgId, property_id: office.id, agent_id: owner.userId, starts_at: new Date().toISOString() }).select("id").single();
    expect(theirs.error).toBeNull();
    const steal = await agent.client.from("showings").update({ agent_id: agent.userId }).eq("id", theirs.data!.id).select("id");
    expect(steal.error).not.toBeNull();
    await owner.client.from("showings").delete().eq("id", theirs.data!.id);
  });

  it("az elvégzett feladat időpontja nem írható vissza", async () => {
    const task = await agent.client.from("tasks").insert({ ...base(), assignee_id: agent.userId }).select("id").single();
    created.push(task.data!.id);
    const done = await agent.client.from("tasks").update({ status: "done" }).eq("id", task.data!.id).select("completed_at").single();
    const forged = await agent.client.from("tasks").update({ completed_at: "2020-01-01T00:00:00Z" }).eq("id", task.data!.id).select("completed_at").single();
    expect(forged.data!.completed_at).toBe(done.data!.completed_at);
  });

  it("az ismétlődő feladat elvégzésekor az eredeti létrehozóval jön a következő példány, akkor is, ha az ügynök zárja le", async () => {
    const { data: contact } = await owner.client.from("contacts").select("id").eq("owner_agent_id", owner.userId).limit(1).single();
    const title = `RLS ismétlődő ${Date.now()}`;
    const first = await owner.client
      .from("tasks")
      .insert({ ...base(), title, assignee_id: agent.userId, contact_id: contact!.id, due_at: new Date(Date.now() - 86_400_000).toISOString(), recurrence_rule: "FREQ=DAILY" })
      .select("id")
      .single();
    expect(first.error).toBeNull();
    const done = await agent.client.from("tasks").update({ status: "done" }).eq("id", first.data!.id).select("id");
    expect(done.error).toBeNull();
    const { data: rows } = await owner.client.from("tasks").select("id, status, created_by, contact_id, due_at").eq("title", title);
    created.push(...(rows ?? []).map((r) => r.id));
    expect(rows).toHaveLength(2);
    const next = rows!.find((r) => r.status === "open")!;
    expect(next.created_by).toBe(owner.userId);
    expect(next.contact_id).toBe(contact!.id);
    expect(new Date(next.due_at!).getTime()).toBeGreaterThan(Date.now());
  });
});

describe("nyilvános ingatlan-oldal (D-032)", () => {
  const slug = `rls-teszt-${Date.now().toString(36)}`;
  let propertyId: string;
  let original: { public_enabled: boolean; public_slug: string | null; address_visibility: "exact" | "street" | "area" };
  const leadIds: string[] = [];

  beforeAll(async () => {
    const { data } = await owner.client
      .from("properties")
      .select("id, public_enabled, public_slug, address_visibility, street, house_number")
      .eq("status", "active")
      .not("street", "is", null)
      .limit(1)
      .single();
    propertyId = data!.id;
    original = { public_enabled: data!.public_enabled, public_slug: data!.public_slug, address_visibility: data!.address_visibility };
    const res = await owner.client.from("properties").update({ public_enabled: true, public_slug: slug, address_visibility: "area" }).eq("id", propertyId);
    expect(res.error).toBeNull();
  });

  afterAll(async () => {
    await owner.client.from("properties").update(original).eq("id", propertyId);
    if (leadIds.length > 0) await owner.client.from("leads").delete().in("id", leadIds);
    await owner.client.from("leads").delete().eq("property_id", propertyId).eq("source", "public_page");
  });

  it("a névtelen látogató a táblákat közvetlenül nem olvashatja", async () => {
    for (const table of ["properties", "leads", "contacts", "property_media", "deals", "tasks"] as const) {
      const { data } = await anon.from(table).select("id").limit(1);
      expect(data ?? []).toHaveLength(0);
    }
  });

  it("a nyilvános lekérdezés csak a megosztásra szánt mezőket adja, a címet a láthatóság szerint", async () => {
    const { data } = await anon.rpc("get_public_property", { p_slug: slug });
    const p = data as Record<string, unknown>;
    expect(p.title).toBeTruthy();
    expect(p.street).toBeNull();
    expect(p.house_number).toBeNull();
    for (const secret of ["seller_contact_id", "responsible_agent_id", "organization_id", "mandate_type", "commission_pct", "lat", "lng", "id"]) {
      expect(p).not.toHaveProperty(secret);
    }
    await owner.client.from("properties").update({ address_visibility: "exact" }).eq("id", propertyId);
    const exact = (await anon.rpc("get_public_property", { p_slug: slug })).data as Record<string, unknown>;
    expect(exact.street).not.toBeNull();
  });

  it("kikapcsolt oldal, rossz szlag és piszkozat nem érhető el", async () => {
    expect((await anon.rpc("get_public_property", { p_slug: "nincs-ilyen-szlag" })).data).toBeNull();
    await owner.client.from("properties").update({ public_enabled: false }).eq("id", propertyId);
    expect((await anon.rpc("get_public_property", { p_slug: slug })).data).toBeNull();
    const off = await anon.rpc("submit_public_inquiry", { p_slug: slug, p_name: "Teszt Elek", p_phone: "", p_email: "teszt@example.com", p_message: "", p_consent: true });
    expect(off.data).toBe("not_found");
    await owner.client.from("properties").update({ public_enabled: true, status: "draft" }).eq("id", propertyId);
    expect((await anon.rpc("get_public_property", { p_slug: slug })).data).toBeNull();
    await owner.client.from("properties").update({ status: "active" }).eq("id", propertyId);
  });

  it("az érdeklődés leadként érkezik a felelőshöz, érvénytelen beküldést elutasít, és korlátoz", async () => {
    const email = `latogato${Date.now()}@example.com`;
    const ok = await anon.rpc("submit_public_inquiry", { p_slug: slug, p_name: "Teszt Látogató", p_phone: "", p_email: email, p_message: "Érdekel az ingatlan", p_consent: true });
    expect(ok.data).toBe("ok");
    const { data: lead } = await owner.client.from("leads").select("id, source, property_id, assigned_to, status").eq("email", email).single();
    leadIds.push(lead!.id);
    expect(lead).toMatchObject({ source: "public_page", property_id: propertyId, status: "new" });

    const noContact = await anon.rpc("submit_public_inquiry", { p_slug: slug, p_name: "Teszt Látogató", p_phone: "", p_email: "", p_message: "", p_consent: true });
    expect(noContact.data).toBe("invalid");
    const badEmail = await anon.rpc("submit_public_inquiry", { p_slug: slug, p_name: "Teszt Látogató", p_phone: "", p_email: "nem-email", p_message: "", p_consent: true });
    expect(badEmail.data).toBe("invalid");

    // Ugyanarról az e-mail-címről óránként legfeljebb 3 beküldés.
    await anon.rpc("submit_public_inquiry", { p_slug: slug, p_name: "Teszt Látogató", p_phone: "", p_email: email, p_message: "2", p_consent: true });
    await anon.rpc("submit_public_inquiry", { p_slug: slug, p_name: "Teszt Látogató", p_phone: "", p_email: email, p_message: "3", p_consent: true });
    const fourth = await anon.rpc("submit_public_inquiry", { p_slug: slug, p_name: "Teszt Látogató", p_phone: "", p_email: email, p_message: "4", p_consent: true });
    expect(fourth.data).toBe("rate_limited");
  });

  it("a névtelen látogató csak a nyilvános jelölésű fotót érheti el, és csak bekapcsolt oldalnál", async () => {
    // A demó fotói közös fájlokra mutatnak, ezért saját, egyedi fájlt töltünk fel.
    const path = `${kapuOrgId}/${propertyId}/rls-public-${Date.now()}.png`;
    const up = await owner.client.storage.from("property-media").upload(path, PIXEL_PNG, { contentType: "image/png" });
    expect(up.error).toBeNull();
    const media = await owner.client
      .from("property_media")
      .insert({ organization_id: kapuOrgId, property_id: propertyId, kind: "photo", storage_path: path, is_public: false, sort_order: 999 })
      .select("id")
      .single();
    expect(media.error).toBeNull();
    try {
      // Nem nyilvános jelölésű fotó: nem érhető el.
      expect((await anon.storage.from("property-media").createSignedUrl(path, 60)).error).not.toBeNull();
      await owner.client.from("property_media").update({ is_public: true }).eq("id", media.data!.id);
      expect((await anon.storage.from("property-media").createSignedUrl(path, 60)).error).toBeNull();
      // Kikapcsolt oldalnál a nyilvános jelölésű fotó sem érhető el.
      await owner.client.from("properties").update({ public_enabled: false }).eq("id", propertyId);
      expect((await anon.storage.from("property-media").createSignedUrl(path, 60)).error).not.toBeNull();
    } finally {
      await owner.client.from("property_media").delete().eq("id", media.data!.id);
      await owner.client.storage.from("property-media").remove([path]);
      await owner.client.from("properties").update({ public_enabled: true }).eq("id", propertyId);
    }
  });

  it("a média útvonala nem hivatkozhat másik ingatlan mappájára", async () => {
    const { data: other } = await owner.client.from("properties").select("id").neq("id", propertyId).limit(1).single();
    const bad = await owner.client
      .from("property_media")
      .insert({ organization_id: kapuOrgId, property_id: propertyId, kind: "photo", storage_path: `${kapuOrgId}/${other!.id}/x.jpg`, is_public: true });
    expect(bad.error).not.toBeNull();
  });

  it("az érdeklődés csak névtelenül, hozzájárulással küldhető; a telefonszám egységes alakja az adatbázisban készül", async () => {
    const noConsent = await anon.rpc("submit_public_inquiry", { p_slug: slug, p_name: "Teszt Elek", p_phone: "", p_email: "hozzajarulas@example.com", p_message: "", p_consent: false });
    expect(noConsent.data).toBe("invalid");
    const asUser = await owner.client.rpc("submit_public_inquiry", { p_slug: slug, p_name: "Teszt Elek", p_phone: "", p_email: "bejelentkezett@example.com", p_message: "", p_consent: true });
    expect(asUser.error).not.toBeNull();
    const direct = await anon.from("leads").insert({ organization_id: kapuOrgId, source: "public_page", full_name: "Közvetlen" });
    expect(direct.error).not.toBeNull();

    const ok = await anon.rpc("submit_public_inquiry", { p_slug: slug, p_name: "Telefonos Teszt", p_phone: "06 30 123 4567", p_email: "", p_message: "", p_consent: true });
    expect(ok.data).toBe("ok");
    const { data: lead } = await owner.client.from("leads").select("id, phone_normalized, consent_at").eq("full_name", "Telefonos Teszt").single();
    leadIds.push(lead!.id);
    expect(lead!.phone_normalized).toBe("+36301234567");
    expect(lead!.consent_at).not.toBeNull();
  });
});

describe("értesítések (D-033)", () => {
  const createdTasks: string[] = [];
  const admin = () => createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });

  afterAll(async () => {
    if (createdTasks.length > 0) await admin().from("tasks").delete().in("id", createdTasks);
  });

  const seedNote = async (title: string, link: string | null = "/feladatok") => {
    const { data, error } = await admin()
      .from("notifications")
      .insert({ organization_id: kapuOrgId, user_id: agent.userId, type: "lead", title, link })
      .select("id")
      .single();
    return { id: data?.id, error };
  };

  it("értesítést kliens nem hozhat létre, és a tartalmát sem írhatja át, csak az olvasottságot", async () => {
    const forged = await agent.client
      .from("notifications")
      .insert({ organization_id: kapuOrgId, user_id: agent.userId, type: "lead", title: "Hamis" });
    expect(forged.error).not.toBeNull();

    const note = await seedNote("Védelmi teszt");
    try {
      const edit = await agent.client.from("notifications").update({ title: "Átírt" }).eq("id", note.id!);
      expect(edit.error).not.toBeNull();
      const del = await agent.client.from("notifications").delete().eq("id", note.id!).select();
      expect(del.data ?? []).toHaveLength(0);
      const stillThere = await admin().from("notifications").select("title").eq("id", note.id!).single();
      expect(stillThere.data?.title).toBe("Védelmi teszt");
    } finally {
      await admin().from("notifications").delete().eq("id", note.id!);
    }
  });

  it("más értesítését senki nem látja és nem módosítja", async () => {
    const note = await seedNote("Titkos értesítés");
    try {
      for (const other of [owner, assistant, solo]) {
        const seen = await other.client.from("notifications").select("id").eq("id", note.id!);
        expect(seen.data ?? []).toHaveLength(0);
        const upd = await other.client.from("notifications").update({ read_at: new Date().toISOString() }).eq("id", note.id!).select();
        expect(upd.data ?? []).toHaveLength(0);
      }
    } finally {
      await admin().from("notifications").delete().eq("id", note.id!);
    }
  });

  it("a link csak biztonságos belső útvonal lehet, a belső függvény kliensről nem hívható", async () => {
    for (const bad of ["//evil.com", "/" + String.fromCharCode(92) + "evil.com", "/" + String.fromCharCode(9) + "/evil.com", "https://evil.com", "javascript:alert(1)"]) {
      const res = await seedNote("Rossz link", bad);
      if (res.id) await admin().from("notifications").delete().eq("id", res.id);
      expect(res.error, bad).not.toBeNull();
    }
    const good = await seedNote("Jó link", `/naptar/${crypto.randomUUID()}`);
    expect(good.error).toBeNull();
    await admin().from("notifications").delete().eq("id", good.id!);

    const direct = await agent.client.rpc("notify" as never, {} as never);
    expect(direct.error).not.toBeNull();
  });

  it("a másnak kiosztott feladat értesítést hoz létre a címzettnek, a magadnak kiosztott nem", async () => {
    const title = `Értesítés teszt ${Date.now()}`;
    const mineTask = await owner.client
      .from("tasks")
      .insert({ organization_id: kapuOrgId, title: `${title} saját`, assignee_id: owner.userId })
      .select("id")
      .single();
    const forAgent = await owner.client
      .from("tasks")
      .insert({ organization_id: kapuOrgId, title, assignee_id: agent.userId })
      .select("id")
      .single();
    expect(forAgent.error).toBeNull();
    createdTasks.push(mineTask.data!.id, forAgent.data!.id);

    const { data: got } = await agent.client.from("notifications").select("type, title, body, link").eq("body", title);
    expect(got).toHaveLength(1);
    expect(got![0]).toMatchObject({ type: "task_assigned", link: "/feladatok" });

    const { data: self } = await owner.client.from("notifications").select("id").eq("body", `${title} saját`);
    expect(self ?? []).toHaveLength(0);

    // olvasottra állítás: a saját során működik
    const { data: row } = await agent.client.from("notifications").select("id").eq("body", title).single();
    const read = await agent.client.from("notifications").update({ read_at: new Date().toISOString() }).eq("id", row!.id).select("read_at");
    expect(read.data?.[0]?.read_at).not.toBeNull();
    await admin().from("notifications").delete().eq("id", row!.id);
  });

  it("a nyilvános oldalról érkezett érdeklődés értesíti az ingatlan felelősét", async () => {
    const svc = admin();
    const { data: property } = await svc
      .from("properties")
      .select("id, public_enabled, public_slug, responsible_agent_id")
      .eq("status", "active")
      .not("responsible_agent_id", "is", null)
      .limit(1)
      .single();
    const original = { public_enabled: property!.public_enabled, public_slug: property!.public_slug };
    const slug = `ertesites-teszt-${Date.now()}`;
    const name = `Értesítős Teszt ${Date.now()}`;
    await svc.from("properties").update({ public_enabled: true, public_slug: slug }).eq("id", property!.id);
    try {
      const res = await anon.rpc("submit_public_inquiry", { p_slug: slug, p_name: name, p_phone: "", p_email: "ertesites@example.com", p_message: "", p_consent: true });
      expect(res.data).toBe("ok");
      const { data: notes } = await svc
        .from("notifications")
        .select("id, type, user_id")
        .eq("body", name);
      expect(notes).toHaveLength(1);
      expect(notes![0]).toMatchObject({ type: "public_inquiry", user_id: property!.responsible_agent_id });
      await svc.from("notifications").delete().eq("body", name);
    } finally {
      await svc.from("leads").delete().eq("full_name", name);
      await svc.from("properties").update(original).eq("id", property!.id);
    }
  });
});

// A tesztek által (kiváltókon át) létrejött értesítések takarítása, hogy a demó fiókok csengője tiszta maradjon.
afterAll(async () => {
  const svc = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  await svc.from("notifications").delete().or("body.like.RLS %,body.like.Értesítés teszt%,body.like.E2E%,title.like.RLS %,body.eq.Teszt Látogató,body.eq.Telefonos Teszt,body.like.Értesítős Teszt%");
});

describe("idővonal-bejegyzés láthatósága (D-035)", () => {
  it("az ügynök csak olyan ügyfélhez vehet fel bejegyzést, amelyet lát", async () => {
    const { data: mine } = await agent.client.from("contacts").select("id").limit(1).single();
    const { data: all } = await owner.client.from("contacts").select("id, owner_agent_id").neq("owner_agent_id", agent.userId).limit(1).single();

    const foreign = await agent.client
      .from("activities")
      .insert({ organization_id: kapuOrgId, contact_id: all!.id, type: "note", title: "Idegen ügyfél", actor_id: agent.userId });
    expect(foreign.error).not.toBeNull();

    const own = await agent.client
      .from("activities")
      .insert({ organization_id: kapuOrgId, contact_id: mine!.id, type: "note", title: "Saját ügyfél", actor_id: agent.userId })
      .select("id")
      .single();
    expect(own.error).toBeNull();
    await owner.client.from("activities").delete().eq("id", own.data!.id);
  });

  it("az ügynök másnak nem írhat a nevében bejegyzést", async () => {
    const { data: mine } = await agent.client.from("contacts").select("id").limit(1).single();
    const forged = await agent.client
      .from("activities")
      .insert({ organization_id: kapuOrgId, contact_id: mine!.id, type: "note", title: "Hamis szerző", actor_id: owner.userId });
    expect(forged.error).not.toBeNull();
  });
});

describe("1. fázis záró szigorítás (D-036)", () => {
  const svc = () => createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });

  it("az owner sem írhatja a csomagot, a kreditet és a próbaidőt, de a nevét igen", async () => {
    const { data: before } = await owner.client.from("organizations").select("name, plan, ai_credit_balance").single();
    const plan = await owner.client.from("organizations").update({ plan: "office" }).eq("id", kapuOrgId);
    expect(plan.error).not.toBeNull();
    const credit = await owner.client.from("organizations").update({ ai_credit_balance: 999999 }).eq("id", kapuOrgId);
    expect(credit.error).not.toBeNull();
    const trial = await owner.client.from("organizations").update({ trial_ends_at: "2099-01-01T00:00:00Z" }).eq("id", kapuOrgId);
    expect(trial.error).not.toBeNull();
    const { data: after } = await owner.client.from("organizations").select("plan, ai_credit_balance").single();
    expect(after).toEqual({ plan: before!.plan, ai_credit_balance: before!.ai_credit_balance });

    const rename = await owner.client.from("organizations").update({ name: before!.name }).eq("id", kapuOrgId);
    expect(rename.error).toBeNull();
  });

  it("másik szervezet ownere nem vehet fel aktív tagot, csak meghívhat; a meghívást maga a meghívott fogadja el", async () => {
    const { data: soloOrg } = await solo.client.from("organizations").select("id").single();
    const active = await solo.client.from("memberships").insert({ organization_id: soloOrg!.id, user_id: agent.userId, role: "owner", status: "active" });
    expect(active.error).not.toBeNull();

    const invite = await solo.client.from("memberships").insert({ organization_id: soloOrg!.id, user_id: agent.userId, role: "agent", status: "invited" });
    try {
      expect(invite.error).toBeNull();
      // az owner nem aktiválhatja a meghívást a meghívott helyett
      const forced = await solo.client.from("memberships").update({ status: "active" }).eq("organization_id", soloOrg!.id).eq("user_id", agent.userId);
      expect(forced.error).not.toBeNull();
      // a meghívott a saját meghívását látja, és elfogadhatja
      const accepted = await agent.client.rpc("accept_invitation", { p_org: soloOrg!.id });
      expect(accepted.data).toBe(true);
    } finally {
      await svc().from("memberships").delete().eq("organization_id", soloOrg!.id).eq("user_id", agent.userId);
    }
  });

  it("az utolsó aktív owner nem fokozható le és nem törölhető", async () => {
    const demote = await owner.client.from("memberships").update({ role: "agent" }).eq("organization_id", kapuOrgId).eq("user_id", owner.userId);
    expect(demote.error).not.toBeNull();
    const remove = await owner.client.from("memberships").delete().eq("organization_id", kapuOrgId).eq("user_id", owner.userId).select();
    expect(remove.error !== null || (remove.data ?? []).length === 0).toBe(true);
    const { data: still } = await owner.client.from("memberships").select("role").eq("user_id", owner.userId).eq("organization_id", kapuOrgId).single();
    expect(still!.role).toBe("owner");
  });

  it("a kollégák havi jutalékcélja nem olvasható, a sajátod igen", async () => {
    const others = await assistant.client.from("profiles").select("id, monthly_commission_goal");
    expect(others.error).not.toBeNull();
    const own = await agent.client.rpc("my_commission_goal");
    expect(own.error).toBeNull();
  });

  it("az ügynök nem vehet fel ingatlant más nevére, és a nyilvános mezők felvételkor nem állíthatók", async () => {
    const base = { organization_id: kapuOrgId, code: "", title: "Védelmi teszt ingatlan", property_type: "flat" as const, price: 1, city: "Budapest" };
    const foreign = await agent.client.from("properties").insert({ ...base, responsible_agent_id: owner.userId });
    expect(foreign.error).not.toBeNull();

    const own = await agent.client
      .from("properties")
      .insert({ ...base, responsible_agent_id: agent.userId, public_enabled: true, public_slug: "kamu-link-teszt-123", status: "active" })
      .select("id, public_enabled, public_slug")
      .single();
    try {
      expect(own.error).toBeNull();
      expect(own.data!.public_enabled).toBe(false);
      expect(own.data!.public_slug).toBeNull();
      expect((await anon.rpc("get_public_property", { p_slug: "kamu-link-teszt-123" })).data).toBeNull();
    } finally {
      if (own.data) await svc().from("properties").delete().eq("id", own.data.id);
    }
  });

  it("a dokumentum nem mutathat idegen fájlra, és a naptáresemény nem vehető fel más nevére", async () => {
    const docPath = await agent.client
      .from("documents")
      .insert({ organization_id: kapuOrgId, kind: "other" as never, title: "Kalóz", storage_path: `${kapuOrgId}/${crypto.randomUUID()}/titkos.pdf` });
    expect(docPath.error).not.toBeNull();

    const event = await agent.client
      .from("calendar_events")
      .insert({ organization_id: kapuOrgId, title: "Hamis esemény", starts_at: new Date().toISOString(), owner_id: owner.userId });
    expect(event.error).not.toBeNull();
  });

  it("a lead eredete és hozzájárulása kliensről nem hamisítható; az audit-naplóba kliens nem írhat", async () => {
    const forged = await agent.client.from("leads").insert({ organization_id: kapuOrgId, source: "public_page", full_name: "Hamis lead" });
    expect(forged.error).not.toBeNull();
    const audit = await agent.client.rpc("write_audit", { p_org: kapuOrgId, p_action: "role_change", p_entity_type: "membership", p_entity_id: agent.userId });
    expect(audit.error).not.toBeNull();
  });

  it("névtelenül csak a két nyilvános függvény hívható", async () => {
    const cover = await anon.rpc("set_property_cover", { p_property: crypto.randomUUID(), p_media: crypto.randomUUID() } as never);
    expect(cover.error).not.toBeNull();
    const unknownSlug = await anon.rpc("get_public_property", { p_slug: "nincs-ilyen-link-12345" });
    expect(unknownSlug.error).toBeNull();
  });
});

describe("csomagok, kredit és fizetés (D-037…D-040)", () => {
  const svc = () => createClient<Database>(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });

  it("a csomag, a kredit és a próbaidő oszlopait az owner sem írhatja", async () => {
    for (const patch of [{ plan: "office" }, { ai_credit_balance: 99999 }, { ai_credit_purchased: 99999 }, { ai_credit_monthly: 99999 }, { trial_plan: "office" }, { trial_ends_at: "2099-01-01T00:00:00Z" }, { ai_credit_period_granted: 0 }]) {
      const res = await owner.client.from("organizations").update(patch as never).eq("id", kapuOrgId);
      expect(res.error, JSON.stringify(patch)).not.toBeNull();
    }
    const name = await owner.client.from("organizations").update({ settings: {} }).eq("id", kapuOrgId).select("id");
    expect(name.error).toBeNull();
  });

  it("az előfizetést csak az owner olvashatja, és senki nem írhatja kliensről", async () => {
    const forOwner = await owner.client.from("subscriptions").select("id");
    expect(forOwner.error).toBeNull();
    for (const c of [agent, assistant, solo]) {
      const res = await c.client.from("subscriptions").select("id").eq("organization_id", kapuOrgId);
      expect(res.data ?? []).toHaveLength(0);
    }
    const write = await owner.client.from("subscriptions").insert({ organization_id: kapuOrgId, plan: "office", provider: "mock", status: "active" });
    expect(write.error).not.toBeNull();
  });

  it("a számlázási események kliensről nem érhetők el", async () => {
    for (const c of [owner, agent]) {
      const res = await c.client.from("billing_events").select("id");
      expect(res.error).not.toBeNull();
    }
  });

  it("a kreditnaplóba és az AI-naplóba kliens nem írhat", async () => {
    const ledger = await owner.client.from("credit_ledger").insert({ organization_id: kapuOrgId, delta: 1000, reason: "adjustment" });
    expect(ledger.error).not.toBeNull();
    const usage = await owner.client.from("ai_usage").insert({ organization_id: kapuOrgId, feature: "ai.listing_writer", credits: 0 });
    expect(usage.error).not.toBeNull();
  });

  it("a kredit- és csomagfüggvények kliensről nem hívhatók (owner, ügynök, névtelen sem)", async () => {
    for (const c of [owner.client, agent.client, anon]) {
      const spend = await c.rpc("spend_credits", { p_org: kapuOrgId, p_amount: 1, p_feature: "ai.listing_writer", p_user: owner.userId });
      expect(spend.error).not.toBeNull();
      const grant = await c.rpc("grant_credits", { p_org: kapuOrgId, p_amount: 500, p_reason: "purchase", p_ref_id: crypto.randomUUID() });
      expect(grant.error).not.toBeNull();
      const plan = await c.rpc("apply_plan_change", { p_org: kapuOrgId, p_plan: "office", p_interval: "month", p_seats: 1, p_status: "active", p_provider: "mock" });
      expect(plan.error).not.toBeNull();
      const monthly = await c.rpc("grant_monthly_credits_if_due", { p_org: kapuOrgId });
      expect(monthly.error).not.toBeNull();
      const config = await c.rpc("billing_plan_config");
      expect(config.error).not.toBeNull();
    }
  });

  it("az SQL-ben tükrözött limitek és keretek egyeznek a TS-konfiggal", async () => {
    const { PLAN_LIMITS } = await import("@/config/plans");
    const { data, error } = await svc().rpc("billing_plan_config");
    expect(error).toBeNull();
    for (const row of data!) {
      expect(row.active_listing_limit).toBe(PLAN_LIMITS[row.plan as PlanTier].activeListings);
      expect(row.monthly_credits_per_seat).toBe(PLAN_LIMITS[row.plan as PlanTier].aiCreditsMonthly);
    }
  });

  it("Starton a 16. aktív ingatlan nem vehető fel, a piszkozat igen, fizetős csomagnál nincs limit", async () => {
    const admin = svc();
    const { data: org } = await admin
      .from("organizations")
      .insert({ name: "Limit teszt iroda", type: "individual", slug: `limit-teszt-${Date.now()}`, plan: "start" })
      .select("id")
      .single();
    try {
      const base = { organization_id: org!.id, title: "Limit teszt", property_type: "flat" as const, price: 1, city: "Budapest" };
      const rows = Array.from({ length: 15 }, (_, i) => ({ ...base, code: `L-${i}`, status: "active" as const }));
      expect((await admin.from("properties").insert(rows)).error).toBeNull();

      const sixteenth = await admin.from("properties").insert({ ...base, code: "L-16", status: "active" });
      expect(sixteenth.error?.message).toBe("plan_limit_reached");

      const draft = await admin.from("properties").insert({ ...base, code: "L-17", status: "draft" }).select("id").single();
      expect(draft.error).toBeNull();
      const activate = await admin.from("properties").update({ status: "active" }).eq("id", draft.data!.id);
      expect(activate.error?.message).toBe("plan_limit_reached");

      const upgrade = await admin.rpc("apply_plan_change", { p_org: org!.id, p_plan: "pro", p_interval: "month", p_seats: 1, p_status: "active", p_provider: "mock" });
      expect(upgrade.error).toBeNull();
      expect((await admin.from("properties").update({ status: "active" }).eq("id", draft.data!.id)).error).toBeNull();
    } finally {
      await admin.from("organizations").delete().eq("id", org!.id);
    }
  });

  it("a kredit nem megy negatívba, az ismételt vásárlás és költés idempotens, a napló egyezik az egyenleggel", async () => {
    const admin = svc();
    const { data: org } = await admin
      .from("organizations")
      .insert({ name: "Kredit teszt iroda", type: "individual", slug: `kredit-teszt-${Date.now()}`, plan: "pro", ai_credit_balance: 10, ai_credit_monthly: 50, ai_credit_period_granted: 50 })
      .select("id")
      .single();
    try {
      const id = org!.id;
      const ref = crypto.randomUUID();
      const first = await admin.rpc("grant_credits", { p_org: id, p_amount: 200, p_reason: "purchase", p_ref_id: ref });
      const second = await admin.rpc("grant_credits", { p_org: id, p_amount: 200, p_reason: "purchase", p_ref_id: ref });
      expect([first.data, second.data]).toEqual([true, false]);

      const tooMuch = await admin.rpc("spend_credits", { p_org: id, p_amount: 9999, p_feature: "ai.listing_writer", p_user: null as never });
      expect(tooMuch.error?.message).toBe("insufficient_credits");

      const spendRef = crypto.randomUUID();
      const a = await admin.rpc("spend_credits", { p_org: id, p_amount: 30, p_feature: "ai.listing_writer", p_user: null as never, p_ref_id: spendRef });
      const b = await admin.rpc("spend_credits", { p_org: id, p_amount: 30, p_feature: "ai.listing_writer", p_user: null as never, p_ref_id: spendRef });
      expect(a.data![0].replayed).toBe(false);
      expect(b.data![0].replayed).toBe(true);
      // Előbb a havi zseb fogy (10), a maradék a vásárolt zsebből.
      expect(a.data![0]).toMatchObject({ monthly_left: 0, purchased_left: 180 });

      // A napló összege a nyitó egyenleg (10) és a mozgások után egyezik a két zseb összegével.
      const { data: now } = await admin.from("organizations").select("ai_credit_balance, ai_credit_purchased").eq("id", id).single();
      const { data: ledger } = await admin.from("credit_ledger").select("delta, delta_purchased").eq("organization_id", id);
      expect(ledger!.reduce((sum, r) => sum + r.delta, 0) + 10).toBe(now!.ai_credit_balance + now!.ai_credit_purchased);
      expect(ledger!.reduce((sum, r) => sum + r.delta_purchased, 0)).toBe(now!.ai_credit_purchased);
    } finally {
      await admin.from("organizations").delete().eq("id", org!.id);
    }
  });

  it("csomagváltás: idegen előfizetés, második élő előfizetés, elavult esemény és fel-le-fel váltás", async () => {
    const admin = svc();
    const mk = async (slug: string) =>
      (await admin.from("organizations").insert({ name: `Váltás ${slug}`, type: "individual", slug: `${slug}-${Date.now()}`, plan: "start", ai_credit_balance: 10, ai_credit_monthly: 10, ai_credit_period_granted: 10 }).select("id").single()).data!.id;
    const a = await mk("a");
    const b = await mk("b");
    try {
      const change = (org: string, plan: "pro" | "pro_ai", extra: Record<string, unknown> = {}) =>
        admin.rpc("apply_plan_change", { p_org: org, p_plan: plan, p_interval: "month", p_seats: 1, p_status: "active", p_provider: "stripe", p_provider_subscription_id: `sub_${org}`, ...extra } as never);
      expect((await change(a, "pro")).error).toBeNull();

      // egy másik szervezet nem hivatkozhat az előfizetésre
      const mismatch = await admin.rpc("apply_plan_change", { p_org: b, p_plan: "pro", p_interval: "month", p_seats: 1, p_status: "active", p_provider: "stripe", p_provider_subscription_id: `sub_${a}` });
      expect(mismatch.error?.message).toBe("subscription_org_mismatch");

      // második élő előfizetés ugyanarra a szervezetre
      const second = await admin.rpc("apply_plan_change", { p_org: a, p_plan: "pro_ai", p_interval: "month", p_seats: 1, p_status: "active", p_provider: "stripe", p_provider_subscription_id: "sub_masodik" });
      expect(second.error?.message).toBe("subscription_conflict");

      // elavult (régebbi) esemény nem írja felül az újabbat
      expect((await change(a, "pro_ai", { p_synced_at: "2030-01-02T00:00:00Z" })).error).toBeNull();
      expect((await change(a, "pro", { p_synced_at: "2030-01-01T00:00:00Z" })).error).toBeNull();
      expect((await admin.from("organizations").select("plan").eq("id", a).single()).data!.plan).toBe("pro_ai");

      // fel-le-fel váltás ugyanabban a hónapban nem gyűjt további kreditet
      const afterUp = (await admin.from("organizations").select("ai_credit_balance").eq("id", a).single()).data!.ai_credit_balance;
      await change(a, "pro", { p_synced_at: "2030-01-03T00:00:00Z" });
      await change(a, "pro_ai", { p_synced_at: "2030-01-04T00:00:00Z" });
      const afterRound = (await admin.from("organizations").select("ai_credit_balance").eq("id", a).single()).data!.ai_credit_balance;
      expect(afterRound).toBeLessThanOrEqual(afterUp);
    } finally {
      await admin.from("organizations").delete().in("id", [a, b]);
    }
  });

  it("az ügynök sem a kreditnaplót, sem a csomagváltás audit-sorát nem olvassa", async () => {
    const ledger = await agent.client.from("credit_ledger").select("id");
    expect(ledger.data ?? []).toHaveLength(0);
    const audit = await agent.client.from("audit_log").select("id").eq("action", "plan_change");
    expect(audit.data ?? []).toHaveLength(0);
  });

  it("felhasználónként egyetlen próba, szervezetszám-korlát, a trial_claims kliensről semmilyen úton nem érhető el (D-041)", async () => {
    const admin = svc();
    const email = `trial-${Date.now()}@kulcs-demo.test`;
    const { data: created } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    const userId = created.user!.id;
    const { client } = await signIn(email);
    const orgIds: string[] = [];
    try {
      expect((await client.rpc("my_trial_available")).data).toBe(true);

      // Párhuzamos hívás: pontosan egy szervezet kaphat próbát.
      const [first, second] = await Promise.all([
        client.rpc("create_organization", { p_name: "Próba teszt egy", p_type: "individual" }),
        client.rpc("create_organization", { p_name: "Próba teszt kettő", p_type: "individual" }),
      ]);
      expect(first.error).toBeNull();
      expect(second.error).toBeNull();
      orgIds.push(first.data!, second.data!);
      const { data: orgs } = await admin.from("organizations").select("id, trial_plan, ai_credit_balance, ai_credit_purchased, plan").in("id", orgIds);
      expect(orgs!.filter((o) => o.trial_plan === "pro_ai")).toHaveLength(1);
      const noTrial = orgs!.find((o) => o.trial_plan === null)!;
      expect(noTrial).toMatchObject({ ai_credit_balance: 10, plan: "start" });
      expect((await client.rpc("my_trial_available")).data).toBe(false);

      // A próba nélküli szervezeten a lusta havi jóváírás nem ír dupla, és a napló egyezik az egyenleggel.
      expect((await admin.rpc("grant_monthly_credits_if_due", { p_org: noTrial.id })).data).toBe(false);
      const { data: ledger } = await admin.from("credit_ledger").select("delta, reason").eq("organization_id", noTrial.id);
      expect(ledger!.filter((l) => l.reason === "monthly_grant")).toHaveLength(1);
      expect(ledger!.reduce((sum, l) => sum + l.delta, 0)).toBe(noTrial.ai_credit_balance + noTrial.ai_credit_purchased);

      // Legfeljebb 3 szervezet.
      const third = await client.rpc("create_organization", { p_name: "Próba teszt három", p_type: "individual" });
      expect(third.error).toBeNull();
      orgIds.push(third.data!);
      const fourth = await client.rpc("create_organization", { p_name: "Próba teszt négy", p_type: "individual" });
      expect(fourth.error?.message).toBe("org_limit");

      // Párhuzamos hívásokkal sem léphető át a korlát.
      await admin.from("organizations").delete().in("id", orgIds.splice(0));
      const burst = await Promise.all(
        Array.from({ length: 6 }, (_, i) => client.rpc("create_organization", { p_name: `Próba roham ${i}`, p_type: "individual" })),
      );
      orgIds.push(...burst.filter((r) => !r.error).map((r) => r.data!));
      expect(orgIds).toHaveLength(3);
      expect(burst.filter((r) => r.error).every((r) => r.error!.message === "org_limit")).toBe(true);

      // A trial_claims kliensről (bejelentkezve és névtelenül) semmilyen művelettel nem érhető el: jogosultsági hiba (42501).
      for (const c of [client, anon]) {
        const t = c.from("trial_claims" as never);
        expect((await t.select("*")).error?.code).toBe("42501");
        expect((await t.insert({ user_id: userId } as never)).error?.code).toBe("42501");
        expect((await t.update({ claimed_at: new Date().toISOString() } as never).eq("user_id", userId)).error?.code).toBe("42501");
        expect((await t.delete().eq("user_id", userId)).error?.code).toBe("42501");
      }
    } finally {
      if (orgIds.length) await admin.from("organizations").delete().in("id", orgIds);
      await admin.auth.admin.deleteUser(userId);
      await admin.from("trial_claims" as never).delete().eq("user_id", userId);
    }
  });
});
