/**
 * Which models everyone picks from in Crewtavo's AI chat, for owners and admins under Settings → AI
 * assistants: every model the company's AI apps offer (new ones included), or only the ones ticked
 * here. Kept as settings.assistants.models, a list of model ids (core chatModelsAllowed); the API
 * holds the menu, the full list and every question to it, owners' included (services/assistantChat.ts).
 */
import { chatModelsAllowed, type ChatModel } from "@crewtavo/core/assistantChat";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Icon } from "@/components/ui/Icon";
import { supabase, unwrap } from "@/lib/api";
import { loadSettings } from "@/lib/companySettings";
import { useSession } from "@/lib/session";
import { assistantKeys, modelContext, modelPrice, useAllModels } from "../assistant/data";
import { makerOf } from "../assistant/ModelBrowser";
import styles from "../assistant/assistant.module.css";
import { dotted, kit, Row } from "./PanelKit";

/** Whose app a model comes through, for a row found by searching. */
const THROUGH: Record<ChatModel["service"], string> = { claude: "Claude", chatgpt: "ChatGPT", ollama: "Ollama", openrouter: "OpenRouter" };

export function TeamAiModels() {
  const session = useSession();
  const queryClient = useQueryClient();
  const { company } = session;
  const saved = chatModelsAllowed((company.settings as { assistants?: { models?: unknown } } | null)?.assistants);
  const [open, setOpen] = useState(false);
  const [only, setOnly] = useState(false);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  // Read with the page, to name the chosen ones in the row.
  const models = useAllModels(true);
  const all = models.data ?? [];

  const begin = () => {
    setOnly(Boolean(saved));
    setChosen(new Set(saved ?? []));
    setQuery("");
    setOpen(true);
  };
  const save = useMutation({
    scope: { id: `settings:${company.id}` },
    meta: { inline: true },
    mutationFn: async () => {
      const s = await loadSettings(company.id);
      const { models: _was, ...rest } = (s.assistants ?? {}) as { models?: unknown };
      unwrap(await supabase().from("companies").update({ settings: { ...s, assistants: only ? { ...rest, models: [...chosen] } : rest } as never }).eq("id", company.id));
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
  const names = saved ? saved.flatMap((id) => all.find((m) => m.id === id)?.name ?? []) : [];
  return (
    <>
      <div className={kit.rows}>
        <Row
          title={saved ? (saved.length === 1 ? "1 model" : `${saved.length} models`) : "Every model"}
          sub={saved ? (names.length ? `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}` : "Only the ones you chose") : "Whatever your AI apps offer, new ones included"}
          end={<Button size="sm" onClick={begin}>Choose</Button>}
        />
      </div>
      <Dialog open={open} onClose={() => setOpen(false)} title="Models your team can pick" description="In Crewtavo's AI chat, for everyone, owners included." className={styles.modelsDialog}>
        <div className={`dialog-body ${styles.models}`}>
          <fieldset className={kit.choices}>
            <legend className="sr-only">Which models</legend>
            <label className={kit.choice}>
              <input type="radio" name="team-models" checked={!only} onChange={() => setOnly(false)} />
              <span className={kit.rowText}>
                <span className={kit.rowTitle}><span>Every model</span></span>
                <span className={kit.rowSub}>Whatever your AI apps offer, new ones included.</span>
              </span>
            </label>
            <label className={kit.choice}>
              <input type="radio" name="team-models" checked={only} onChange={() => setOnly(true)} />
              <span className={kit.rowText}>
                <span className={kit.rowTitle}><span>Only the ones you choose</span></span>
                <span className={kit.rowSub}>A chat that was using another model asks with one of these from then on.</span>
              </span>
            </label>
          </fieldset>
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
            <span>{only ? (chosen.size ? `${chosen.size} chosen` : "Choose at least one") : ""}</span>
            <Button variant="primary" loading={save.isPending} disabled={only && !chosen.size} onClick={() => save.mutate()}>Save</Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
