/**
 * Ollama's setup on its app page: where it runs (Ollama's cloud, with a key, or a computer of the
 * business's own, by its address) and the one thing each needs. The API checks it before saving
 * (routes/apps.ts PUT /apps/ollama/server): the key with Ollama, a server by listing its models.
 */
import { useMutation } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { Section } from "@/components/ui/Section";
import { api } from "@/lib/api";
import type { AppRow } from "./catalog";
import { kit } from "./PanelKit";

const KEYS = "https://ollama.com/settings/keys";

export function OllamaPanel({ app, onSaved }: { app: AppRow; onSaved: () => void }) {
  const saved = app.status === "connected" ? app.ollama : null;
  const [where, setWhere] = useState<"cloud" | "own">(saved && !saved.cloud ? "own" : "cloud");
  const [key, setKey] = useState("");
  const [address, setAddress] = useState(saved?.address?.replace(/^http:\/\//, "") ?? "");
  const save = useMutation({
    meta: { inline: true, success: "Ollama saved" },
    mutationFn: () => api.put("/apps/ollama/server", where === "cloud" ? { where, api_key: key.trim() } : { where, address: address.trim(), ...(key.trim() ? { api_key: key.trim() } : {}) }),
    onSuccess: () => {
      setKey("");
      onSaved();
    },
  });
  const ready = where === "cloud" ? key.trim().length >= 10 : address.trim().length > 0;
  const pick = (next: "cloud" | "own") => {
    setWhere(next);
    setKey("");
    save.reset();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ready) save.mutate();
  };

  return (
    <Section className={kit.panel} id="app-setup" title="Where Ollama runs">
      <form className={kit.form} onSubmit={submit}>
        <fieldset className={kit.choices}>
          <legend className="sr-only">Where Ollama runs</legend>
          <label className={kit.choice}>
            <input type="radio" name="ollama-where" checked={where === "cloud"} onChange={() => pick("cloud")} />
            <span className={kit.rowText}>
              <span className={kit.rowTitle}><span>Ollama Cloud</span></span>
              <span className={kit.rowSub}>Ollama runs the models. You need an Ollama account and a key; what's asked counts against your Ollama plan.</span>
            </span>
          </label>
          <label className={kit.choice}>
            <input type="radio" name="ollama-where" checked={where === "own"} onChange={() => pick("own")} />
            <span className={kit.rowText}>
              <span className={kit.rowTitle}><span>Your own computer or server</span></span>
              <span className={kit.rowSub}>A computer of yours runs the models, at no cost for each answer. What's asked goes to it and nowhere else.</span>
            </span>
          </label>
        </fieldset>
        {where === "own" && (
          <Field label="Address" hint="Where Ollama answers, as the server Echo Glass runs on reaches it. Ollama's own port is 11434.">
            <input className="input" inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="192.168.1.20:11434" value={address} maxLength={300} onChange={(e) => { setAddress(e.target.value); save.reset(); }} />
          </Field>
        )}
        <Field
          label={where === "cloud" ? "Ollama key" : "Key (only if your server asks for one)"}
          hint={where === "cloud" ? <><a href={KEYS} target="_blank" rel="noreferrer">Get a key from Ollama</a>. It's stored encrypted and never shown again.</> : "Ollama itself asks for none. A proxy in front of it might."}
        >
          <input className="input" type="password" autoComplete="off" spellCheck={false} placeholder={saved && saved.cloud === (where === "cloud") && where === "cloud" ? "Paste a new key to replace it" : where === "cloud" ? "Paste your key" : "No key"} value={key} maxLength={500} onChange={(e) => { setKey(e.target.value); save.reset(); }} />
        </Field>
        {save.error && <span className="field-error">{(save.error as Error).message}</span>}
        <div className={kit.actions}>
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!ready}>{saved ? "Save" : "Connect"}</Button>
          {saved && app.account_label && <span className="muted small">Saved: {app.account_label}.</span>}
        </div>
      </form>
      {where === "own" ? (
        <p className={kit.note}>
          The address has to be one Echo Glass's server can reach: an Ollama on your desk isn't reachable from an app hosted somewhere else. On your own network (localhost, 192.168.x.x), whoever runs Echo Glass allows the address first, with the CREWTAVO_OLLAMA_PRIVATE_HOSTS setting. The Assistant gives a model about 150 tools to work with, so it needs a model that can use tools and a computer with room for a long conversation: larger models answer better.
        </p>
      ) : (
        <p className={kit.note}>The Assistant offers Ollama's cloud models that can use tools. What it looks up to answer someone goes to Ollama, and stays held to that person's role.</p>
      )}
    </Section>
  );
}
