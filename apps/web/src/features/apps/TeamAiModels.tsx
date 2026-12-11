/**
 * Which models everyone picks from in Crewtavo's AI chat, for owners and admins under Settings → AI
 * assistants: every model the company's AI apps offer (new ones included), only the ones ticked here
 * (settings.assistants.models, core chatModelsAllowed), or the company's own names for a few of them
 * ("Tavo" for Sonnet: settings.assistants.aliases, core chatAliases), which are then all anyone sees.
 * The API holds the menu, the full list and every question to it, owners' included
 * (services/assistantChat.ts).
 */
import { CHAT_ALIASES_MOST, chatAliases, chatModelsAllowed, type ChatAlias, type ChatModel } from "@crewtavo/core/assistantChat";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Icon } from "@/components/ui/Icon";
import { Select } from "@/components/ui/Select";
import { supabase, unwrap } from "@/lib/api";
import { loadSettings } from "@/lib/companySettings";
import { useSession } from "@/lib/session";
import { assistantKeys, modelContext, modelPrice, useAllModels } from "../assistant/data";
import { makerOf } from "../assistant/ModelBrowser";
import styles from "../assistant/assistant.module.css";
import { dotted, kit, Row } from "./PanelKit";

/** Whose app a model comes through, for a row found by searching. */
const THROUGH: Record<ChatModel["service"], string> = { claude: "Claude", chatgpt: "ChatGPT", ollama: "Ollama", openrouter: "OpenRouter", plan: "Your ChatGPT plan" };

export function TeamAiModels() {
  const session = useSession();
  const queryClient = useQueryClient();
  const { company } = session;
  const assistants = (company.settings as { assistants?: { models?: unknown; aliases?: unknown } } | null)?.assistants;
  const named = chatAliases(assistants);
  // Names stand in for a list of models: with any, the API offers those and nothing else.
  const saved = named.length ? null : chatModelsAllowed(assistants);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"every" | "only" | "names">("every");
  const only = mode === "only";
  const [names, setNames] = useState<ChatAlias[]>([]);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  // Read with the page, to name the chosen ones in the row.
  const models = useAllModels(true);
  const all = models.data ?? [];

  const begin = () => {
    setMode(named.length ? "names" : saved ? "only" : "every");
    setChosen(new Set(saved ?? []));
    setNames(named.length ? named : [blankName()]);
    setQuery("");
    setOpen(true);
  };
  const save = useMutation({
    scope: { id: `settings:${company.id}` },
    meta: { inline: true },
    mutationFn: async () => {
      const s = await loadSettings(company.id);
      const { models: _models, aliases: _aliases, ...rest } = (s.assistants ?? {}) as { models?: unknown; aliases?: unknown };
      const kept = mode === "only" ? { models: [...chosen] } : mode === "names" ? { aliases: names.map((a) => ({ ...a, name: a.name.trim(), about: a.about.trim() })) } : {};
      unwrap(await supabase().from("companies").update({ settings: { ...s, assistants: { ...rest, ...kept } } as never }).eq("id", company.id));
    },
    onSuccess: async () => {
      await session.refresh();
      // Everyone's model menu and full list follow.
      queryClient.invalidateQueries({ queryKey: assistantKeys.all(company.id) });
      setOpen(false);
    },
  });

  const groups = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const found = terms.length ? all.filter((m) => terms.every((t) => `${THROUGH[m.service]} ${makerOf(m)} ${m.name} ${m.id}`.toLowerCase().includes(t))) : all;
    // The chosen ones first, then each maker's, as the model picker lists them.
    const by = new Map<string, ChatModel[]>();
    if (!terms.length && saved) by.set("Chosen now", all.filter((m) => saved.includes(m.id)));
    for (const m of found) by.set(makerOf(m), [...(by.get(makerOf(m)) ?? []), m]);
    return [...by].filter(([, list]) => list.length);
  }, [all, query, saved?.join()]); // eslint-disable-line react-hooks/exhaustive-deps -- the saved list by what's in it

  const toggle = (id: string) => setChosen((was) => { const next = new Set(was); if (!next.delete(id)) next.add(id); return next; });
  const nameOf = (id: string) => all.find((m) => m.id === id)?.name ?? id;
  const listed = (list: string[]) => `${list.slice(0, 3).join(", ")}${list.length > 3 ? ` and ${list.length - 3} more` : ""}`;
  const picked = saved ? saved.flatMap((id) => all.find((m) => m.id === id)?.name ?? []) : [];
  const change = (key: string, part: Partial<ChatAlias>) => setNames((was) => was.map((a) => (a.key === key ? { ...a, ...part } : a)));
  // Every maker's models, as the list above groups them, for the menu beside each name.
  const byMaker = useMemo(() => {
    const by = new Map<string, ChatModel[]>();
    for (const m of all) by.set(makerOf(m), [...(by.get(makerOf(m)) ?? []), m]);
    return [...by];
  }, [all]);
  const namesReady = names.length > 0 && names.every((a) => a.name.trim() && a.model);
  return (
    <>
      <div className={kit.rows}>
        <Row
          title={named.length ? (named.length === 1 ? "1 name" : `${named.length} names`) : saved ? (saved.length === 1 ? "1 model" : `${saved.length} models`) : "Every model"}
          sub={named.length ? listed(named.map((a) => `${a.name} → ${nameOf(a.model)}`)) : saved ? (picked.length ? listed(picked) : "Only the ones you chose") : "Whatever your AI apps offer, new ones included"}
          end={<Button size="sm" onClick={begin}>Choose</Button>}
        />
      </div>
      <Dialog open={open} onClose={() => setOpen(false)} title="Models your team can pick" description="In Echo Glass's AI chat, for everyone, owners included." className={styles.modelsDialog}>
        <div className={`dialog-body ${styles.models}`}>
          <fieldset className={kit.choices}>
            <legend className="sr-only">Which models</legend>
            <label className={kit.choice}>
              <input type="radio" name="team-models" checked={mode === "every"} onChange={() => setMode("every")} />
              <span className={kit.rowText}>
                <span className={kit.rowTitle}><span>Every model</span></span>
                <span className={kit.rowSub}>Whatever your AI apps offer, new ones included.</span>
              </span>
            </label>
            <label className={kit.choice}>
              <input type="radio" name="team-models" checked={only} onChange={() => setMode("only")} />
              <span className={kit.rowText}>
                <span className={kit.rowTitle}><span>Only the ones you choose</span></span>
                <span className={kit.rowSub}>A chat that was using another model asks with one of these from then on.</span>
              </span>
            </label>
            <label className={kit.choice}>
              <input type="radio" name="team-models" checked={mode === "names"} onChange={() => setMode("names")} />
              <span className={kit.rowText}>
                <span className={kit.rowTitle}><span>Your own names for them</span></span>
                <span className={kit.rowSub}>Everyone picks from your names, like Echo Assistant and Echo Assistant Quick. Point a name at another model and everyone using it moves too.</span>
              </span>
            </label>
          </fieldset>
          {mode === "names" && (
            <div className={styles.aliases}>
              {names.map((a, i) => (
                <div key={a.key} className={styles.alias} role="group" aria-label={a.name.trim() || `Name ${i + 1}`}>
                  <input className="input" value={a.name} maxLength={40} placeholder={i ? "Echo Assistant Quick" : "Echo Assistant"} aria-label="Name" autoComplete="off" onChange={(e) => change(a.key, { name: e.target.value })} />
                  <Select className="input" value={a.model} aria-label="Model" onChange={(e) => change(a.key, { model: e.target.value })} disabled={models.isLoading}>
                    <option value="" disabled>{models.isLoading ? "Getting the models…" : "Choose a model"}</option>
                    {a.model && !all.some((m) => m.id === a.model) && <option value={a.model}>{a.model} (not offered now)</option>}
                    {byMaker.map(([maker, list]) => (
                      <optgroup key={maker} label={maker}>
                        {list.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                      </optgroup>
                    ))}
                  </Select>
                  <button type="button" className="icon-btn" aria-label={`Remove ${a.name.trim() || "this name"}`} onClick={() => setNames((was) => was.filter((o) => o.key !== a.key))}><Icon name="x" size={16} /></button>
                  <input className="input" value={a.about} maxLength={120} placeholder="What it's for (optional)" aria-label="What it's for" autoComplete="off" onChange={(e) => change(a.key, { about: e.target.value })} />
                </div>
              ))}
              {names.length < CHAT_ALIASES_MOST && <Button size="sm" variant="ghost" icon="plus" onClick={() => setNames((was) => [...was, blankName()])}>Add a name</Button>}
              <p className={styles.aliasesNote}>In the chat, everyone, owners included, sees only the name, as if it were a model. Use names of your own, not another company's: nothing like GPT, Claude, Sonnet or Gemini.</p>
              {models.error && <span className="field-error">{models.error.message}</span>}
            </div>
          )}
          {only && (
            <>
              <label className={styles.modelSearch}>
                <Icon name="search" size={16} />
                <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by model, maker or app" aria-label="Search models" autoComplete="off" spellCheck={false} />
              </label>
              <div className={styles.modelList}>
                {models.isLoading ? (
                  <p className={styles.modelsNote} role="status">Getting the models…</p>
                ) : models.error ? (
                  <div className={styles.modelsNote}>
                    <p>{models.error.message}</p>
                    <Button size="sm" onClick={() => void models.refetch()}>Try again</Button>
                  </div>
                ) : !groups.length ? (
                  <p className={styles.modelsNote}>{query.trim() ? `No model matches "${query.trim()}".` : "Your AI apps offer no models just now."}</p>
                ) : (
                  groups.map(([title, list]) => (
                    <div key={title} role="group" aria-label={title}>
                      <div className={styles.modelGroup} aria-hidden="true">
                        <span>{title}</span>
                        <span>{list.length}</span>
                      </div>
                      {list.map((m) => (
                        <label key={m.id} className={styles.modelRow}>
                          <input type="checkbox" checked={chosen.has(m.id)} onChange={() => toggle(m.id)} />
                          <span className={styles.modelName}>
                            <strong>{m.name}</strong>
                            <span>{dotted(m.service === "openrouter" ? `${m.maker ?? "Other"} on OpenRouter` : m.about || THROUGH[m.service], modelContext(m.context) && `${modelContext(m.context)} context`)}</span>
                          </span>
                          <span className={styles.modelPrice} data-free={modelPrice(m) === "Free" || undefined}>{modelPrice(m)}</span>
                        </label>
                      ))}
                    </div>
                  ))
                )}
              </div>
            </>
          )}
          {save.error && <span className="field-error">{(save.error as Error).message}</span>}
          <div className={styles.modelsFoot}>
            <span>{only ? (chosen.size ? `${chosen.size} chosen` : "Choose at least one") : mode === "names" && !namesReady ? "Give each name a model" : ""}</span>
            <Button variant="primary" loading={save.isPending} disabled={(only && !chosen.size) || (mode === "names" && !namesReady)} onClick={() => save.mutate()}>Save</Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}

const blankName = (): ChatAlias => ({ key: crypto.randomUUID().slice(0, 8), name: "", about: "", model: "" });
