/**
 * Every model OpenRouter and Ollama offer, hundreds of them, one search away from the model menu:
 * the ones this person picked before, OpenRouter's most used, then each maker's. Typing narrows
 * them by name or maker; each shows how much conversation it takes and what it costs.
 */
import type { ChatModel } from "@crewtavo/core/assistantChat";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Icon } from "@/components/ui/Icon";
import { modelContext, modelPrice, useRouterModels } from "./data";
import styles from "./assistant.module.css";

const POPULAR = 8;

interface Group {
  title: string;
  /** Said beside the title: how many. */
  count?: number;
  models: ChatModel[];
  /** Each row names its maker (they're mixed here). */
  mixed: boolean;
}

/** Whose a model is, where its maker isn't named: Ollama's are its own group. */
export const makerOf = (m: ChatModel) => m.maker ?? ({ claude: "Claude", chatgpt: "ChatGPT", ollama: "Ollama", openrouter: "Other", plan: "ChatGPT" } as const)[m.service];

/** The list as it shows: found ones when searching, else recent, most used, then by maker (the makers with the most used models first). */
export function modelGroups(all: ChatModel[], recent: ChatModel[], query: string): Group[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length) {
    const found = all.filter((m) => {
      const words = `${makerOf(m)} ${m.name} ${m.id}`.toLowerCase();
      return terms.every((t) => words.includes(t));
    });
    return found.length ? [{ title: found.length === 1 ? "1 model" : `${found.length} models`, models: found, mixed: true }] : [];
  }
  const known = new Map(all.map((m) => [m.id, m]));
  const groups: Group[] = [];
  // A recent one as it is now (its price may have changed); one no longer offered is left out.
  const again = recent.flatMap((m) => known.get(m.id) ?? []);
  if (again.length) groups.push({ title: "Recent", models: again, mixed: true });
  // OpenRouter sends its own most used first.
  const routed = all.filter((m) => m.service === "openrouter");
  if (routed.length > POPULAR) groups.push({ title: "Most used this week", models: routed.slice(0, POPULAR), mixed: true });
  const makers = new Map<string, ChatModel[]>();
  for (const m of all) makers.set(makerOf(m), [...(makers.get(makerOf(m)) ?? []), m]);
  for (const [maker, models] of makers) groups.push({ title: maker, count: models.length, models, mixed: false });
  return groups;
}

export function ModelBrowser({ open, onClose, current, recent, onPick }: { open: boolean; onClose: () => void; current: string | null; recent: ChatModel[]; onPick: (model: ChatModel) => void }) {
  const models = useRouterModels(open);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const groups = useMemo(() => modelGroups(models.data ?? [], recent, query), [models.data, recent, query]);
  // One run of rows for the arrow keys, whatever group each is in.
  const rows = useMemo(() => groups.flatMap((g) => g.models), [groups]);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => setActive(0), [query, open]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-row="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const pick = (model: ChatModel) => {
    onPick(model);
    onClose();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((was) => Math.max(0, Math.min(rows.length - 1, was + (e.key === "ArrowDown" ? 1 : -1))));
    } else if (e.key === "Enter" && rows[active]) {
      e.preventDefault();
      pick(rows[active]);
    }
  };

  let at = 0;
  return (
    <Dialog open={open} onClose={onClose} onExited={() => setQuery("")} title="All models" description="Every model your AI apps offer. A price is per million tokens read and written." className={styles.modelsDialog}>
      <div className={`dialog-body ${styles.models}`}>
        <label className={styles.modelSearch}>
          <Icon name="search" size={16} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search by model or maker"
            aria-label="Search models"
            role="combobox"
            aria-expanded="true"
            aria-controls="assistant-models"
            aria-activedescendant={rows[active] ? `assistant-model-${active}` : undefined}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <div className={styles.modelList} id="assistant-models" role="listbox" aria-label="Models" ref={list}>
          {models.isLoading ? (
            <p className={styles.modelsNote} role="status">Getting the models…</p>
          ) : models.error ? (
            <div className={styles.modelsNote}>
              <p>{models.error.message}</p>
              <Button size="sm" onClick={() => void models.refetch()}>Try again</Button>
            </div>
          ) : !rows.length ? (
            <p className={styles.modelsNote}>{query.trim() ? `No model matches "${query.trim()}".` : "The models couldn't be listed just now. Try again in a moment."}</p>
          ) : (
            groups.map((group) => (
              <div key={group.title} role="group" aria-label={group.title}>
                <div className={styles.modelGroup} aria-hidden="true">
                  <span>{group.title}</span>
                  {group.count !== undefined && <span>{group.count}</span>}
                </div>
                {group.models.map((model) => {
                  const index = at++;
                  // An Ollama model says its size and where it runs; OpenRouter's, who made it.
                  const sub = [model.service === "ollama" ? model.about : group.mixed ? model.maker : null, modelContext(model.context) && `${modelContext(model.context)} context`].filter(Boolean).join(" · ");
                  return (
                    <button
                      key={`${group.title}-${model.id}`}
                      type="button"
                      id={`assistant-model-${index}`}
                      className={styles.modelRow}
                      role="option"
                      aria-selected={index === active}
                      data-row={index}
                      tabIndex={-1}
                      onMouseMove={() => index !== active && setActive(index)}
                      onClick={() => pick(model)}
                    >
                      <span className={styles.modelName}>
                        <strong>{model.name}</strong>
                        {sub && <span>{sub}</span>}
                      </span>
                      <span className={styles.modelPrice} data-free={modelPrice(model) === "Free" || undefined}>{modelPrice(model)}</span>
                      <span className={styles.modelPicked}>{model.id === current && <Icon name="check" size={16} />}</span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </div>
    </Dialog>
  );
}
